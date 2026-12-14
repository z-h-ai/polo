/**
 * POO-349 U2b — Pi on-demand tool loading host logic.
 *
 * Covers: mention preloading (including the real BaseAgent.chat assembly and
 * the system-injected-block strip), Pi API resolution + interceptor support
 * gating, session-tool registration drift (switch toggle / model change),
 * per-request activation isolation, CTX-05 self-healing (success promotes —
 * registry tools AND backend-executed tools — failure/permission-block never
 * promotes; resident tools never bookkept), eligibility revocation and
 * compaction persistence of the loaded set, the fullSystemPrompt assembly
 * order, permission-mode allowlisting of load_tools, and the Claude
 * zero-impact contract.
 *
 * No real network, no real subprocess: the agent is constructed from the
 * shared mock config and its private surface is exercised directly (the same
 * approach pi-question-tool-switching.test.ts uses). The real-assembly tests
 * substitute the two Generative UI gates exactly like
 * create-app-skill-discovery.test.ts does.
 */

import { describe, expect, it, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Substitute the two Generative UI gates exactly like
// prompts/__tests__/system-generative-ui.test.ts does, so the bundled
// polo-create-app Skill (whose description names render_ui / generate_app) is
// deterministically advertised in the discovery block of the real-assembly
// tests below.
let inlineEnabled = true;
let canvasEnabled = true;
mock.module('../../config/generative-ui.ts', () => ({
  GenerativeUiCapabilitySchema: {
    safeParse: (value: unknown) => ({ success: true as const, data: value }),
    parse: (value: unknown) => value,
  },
  setGenerativeUiRemoteCapability: () => {},
  isGenerativeUiRemoteInlineDisabled: () => false,
  isGenerativeUiRemoteCanvasDisabled: () => false,
  isGenerativeUiInlineEnabled: () => inlineEnabled,
  isGenerativeUiCanvasEnabled: () => canvasEnabled,
}));

import { TestAgent, createMockBackendConfig, createMockWorkspace } from './test-utils.ts';
import { clearBundledAssetsRoot, getBundledAssetsRoot, setBundledAssetsRoot } from '../../utils/paths.ts';
import { invalidateSkillsCache } from '../../skills/storage.ts';
import { isPiApiSupportedByInterceptor } from '../../pi-context-registry.ts';
import {
  getSessionToolDefs,
  getSessionToolNames,
  ON_DEMAND_RESIDENT_TOOL_NAMES,
} from '@polo-ai/session-tools-core';
import { shouldAllowToolInMode } from '../mode-manager.ts';
import { shouldPromptInAskMode } from '../core/pre-tool-use.ts';
import { PermissionManager } from '../core/permission-manager.ts';
import { getModels } from '@mariozechner/pi-ai';

const { PiAgent, resolvePiModelApi, resolveContextOnDemandForModel, extractMentionedSessionTools, extractPreloadScannableText, formatActiveToolsHint, buildTurnUserMessage } = await import('../pi-agent.ts');
type PiAgentType = import('../pi-agent.ts').PiAgent;
type PiRuntimeModelApiHint = import('../pi-agent.ts').PiRuntimeModelApiHint;
type ContextOnDemandSetting = import('../../config/storage.ts').ContextOnDemandSetting;

const PI_AGENT_SOURCE = readFileSync(join(import.meta.dir, '..', 'pi-agent.ts'), 'utf-8');
const BASE_AGENT_SOURCE = readFileSync(join(import.meta.dir, '..', 'base-agent.ts'), 'utf-8');

const PREFIX = 'mcp__session__';
const LOAD_TOOLS = `${PREFIX}load_tools`;
const REQUEST_USER_INPUT = `${PREFIX}request_user_input`;

// ---------------------------------------------------------------------------
// Agent fixture
// ---------------------------------------------------------------------------

function makeAgent(onDemandActive: boolean): PiAgentType {
  const config = createMockBackendConfig({
    provider: 'pi' as any,
    model: '',
    isHeadless: true,
    workspace: createMockWorkspace({ rootPath: '/tmp/pi-on-demand-test' }),
  });
  const agent = new PiAgent(config) as PiAgentType;
  // Simulate the switch + supported-model state without touching the real
  // user config file: every consumer (buildSessionToolDefs, drift sync,
  // executeSessionTool) reads this instance method.
  (agent as unknown as { isOnDemandContextActive: () => boolean }).isOnDemandContextActive =
    () => onDemandActive;
  return agent;
}

function setLoaded(agent: PiAgentType, names: string[]): void {
  (agent as unknown as { _loadedSessionTools: string[] })._loadedSessionTools = [...names];
}

function getLoaded(agent: PiAgentType): string[] {
  return (agent as unknown as { _loadedSessionTools: string[] })._loadedSessionTools;
}

function sendLog(agent: PiAgentType): Array<Record<string, unknown>> {
  const log: Array<Record<string, unknown>> = [];
  (agent as unknown as { send: (cmd: unknown) => void }).send = (cmd: unknown) => {
    log.push(cmd as Record<string, unknown>);
  };
  return log;
}

// ---------------------------------------------------------------------------
// 1. Mention preloading
// ---------------------------------------------------------------------------

describe('extractMentionedSessionTools', () => {
  const CATALOG = ['render_ui', 'transform_data', 'get_session_info'];

  it('matches bare names glued to CJK text, spaces and backticks', () => {
    const hits = extractMentionedSessionTools([
      '用render_ui画个卡片',
      'also load `transform_data` please',
      'get_session_info afterwards',
    ], CATALOG);
    expect(hits).toEqual([`${PREFIX}render_ui`, `${PREFIX}transform_data`, `${PREFIX}get_session_info`]);
  });

  it('matches the mcp__session__-prefixed form as a mention of the same tool', () => {
    expect(extractMentionedSessionTools(['call mcp__session__render_ui now'], CATALOG))
      .toEqual([`${PREFIX}render_ui`]);
  });

  it('rejects word-extended neighbors (render_ui_extra, xrender_ui, prefixed tails)', () => {
    expect(extractMentionedSessionTools(['render_ui_extra is not it'], CATALOG)).toEqual([]);
    expect(extractMentionedSessionTools(['xrender_ui is not it either'], CATALOG)).toEqual([]);
    // And a prefixed name with a longer tail does not match the bare name.
    expect(extractMentionedSessionTools(['mcp__session__render_ui_old'], CATALOG)).toEqual([]);
    // Hyphen/space/backtick ARE boundaries (English/CJK-adjacent prose).
    expect(extractMentionedSessionTools(['try render_ui quickly'], CATALOG)).toEqual([`${PREFIX}render_ui`]);
  });

  it('never matches names outside the catalog and never echoes them', () => {
    expect(extractMentionedSessionTools(['use render_ui and deploy_to_prod'], CATALOG))
      .toEqual([`${PREFIX}render_ui`]);
  });

  it('returns canonical names in stable catalog order, deduplicated across texts', () => {
    const hits = extractMentionedSessionTools(
      ['transform_data first', 'render_ui and transform_data again'],
      [...CATALOG].reverse(), // catalog order wins over text order
    );
    expect(hits).toEqual([`${PREFIX}get_session_info`, `${PREFIX}transform_data`, `${PREFIX}render_ui`]
      .filter(name => name !== `${PREFIX}get_session_info`));
  });

  it('the host wires mentions straight into prompt.activeSessionTools — no <preloaded_tools> block exists', () => {
    // The U2b-revision contract: preloaded tools ride the prompt message's
    // activeSessionTools field (header filtering), never a fabricated
    // message block.
    expect(PI_AGENT_SOURCE).not.toContain('<preloaded_tools>');
    // Review item 2: the scanner receives the explicitly provided scan texts
    // (user text + explicit skill directive/bodies), each defensively
    // stripped of system-injected blocks — never the raw assembled message.
    expect(PI_AGENT_SOURCE).toContain('extractMentionedSessionTools(scanTexts, catalogBareNames)');
    expect(PI_AGENT_SOURCE).toContain('options?.mentionScanTexts?.length');
    expect(PI_AGENT_SOURCE).toContain('.map(text => extractPreloadScannableText(text))');
    expect(PI_AGENT_SOURCE).toContain('...(promptActiveSessionTools ? { activeSessionTools: promptActiveSessionTools } : {})');
  });

  it('CTX-04 follow-up: the host appends a NAME-ONLY <active_tools> hint for tools already in this turn\'s header', () => {
    // The U2b-revision contract still holds: definitions ride the header only.
    expect(PI_AGENT_SOURCE).not.toContain('<preloaded_tools>');

    const hint = formatActiveToolsHint([`${PREFIX}render_ui`, `${PREFIX}generate_app`]);
    // Exactly four lines: open tag, the "already loaded" sentence, the
    // "everything else still needs loading" sentence, close tag. Nothing else
    // can ride along (no description text, no schema).
    expect(hint.split('\n')).toHaveLength(4);
    expect(hint.startsWith('<active_tools>\n')).toBe(true);
    expect(hint.endsWith('\n</active_tools>')).toBe(true);
    // The model is told, per turn, exactly which callables are loaded and
    // that load_tools is a wasted round trip for them.
    expect(hint).toContain('do NOT call load_tools for them: mcp__session__render_ui, mcp__session__generate_app');
    // The "not loaded" half is scoped to the START of the turn, so a tool the
    // model loads mid-turn (load_tools → tool_result) never contradicts it.
    expect(hint).toContain('At the start of this turn no other <tool_catalog> tool was loaded; load any other tool you need with load_tools first.');
    // Names only — never a schema/definition smuggled into the message.
    expect(hint).not.toContain('"type"');
    expect(hint).not.toContain('parameters');
    // Nothing active on demand → no block at all (absent, never an empty tag).
    expect(formatActiveToolsHint([])).toBe('');

    // It is derived from the same header set the prompt sends — one source of truth.
    expect(PI_AGENT_SOURCE).toContain('onDemandActiveToolsHint = this.computeTurnActiveToolsHint(promptActiveSessionTools);');
    // Inactive turns never compute it: the ONLY assignment sits inside the
    // `if (onDemandActive) { … } else {` gate (an assignment moved above the
    // gate would make the OFF path grow a block it must never carry).
    expect(PI_AGENT_SOURCE.match(/onDemandActiveToolsHint = this\.computeTurnActiveToolsHint\(/g)).toHaveLength(1);
    const declarationIndex = PI_AGENT_SOURCE.indexOf("let onDemandActiveToolsHint = '';");
    const gateStart = PI_AGENT_SOURCE.indexOf('if (onDemandActive) {');
    expect(declarationIndex).toBeGreaterThan(0);
    expect(gateStart).toBeGreaterThan(declarationIndex);
    const gateEnd = PI_AGENT_SOURCE.indexOf('} else {', gateStart);
    expect(gateEnd).toBeGreaterThan(gateStart);
    expect(PI_AGENT_SOURCE.slice(gateStart, gateEnd)).toContain('onDemandActiveToolsHint = this.computeTurnActiveToolsHint(');
    expect(PI_AGENT_SOURCE.slice(declarationIndex, gateStart)).not.toContain('onDemandActiveToolsHint = this.');
    // The identifier occurs exactly three times: the declaration, the gated
    // assignment and the hand-off into the user-message builder.
    expect(PI_AGENT_SOURCE.match(/onDemandActiveToolsHint/g)).toHaveLength(3);
    expect(PI_AGENT_SOURCE).toContain('const userMessage = buildTurnUserMessage(attachmentParts, message, onDemandActiveToolsHint);');
  });

  it('CTX-04 follow-up: the turn user message carries the hint LAST, and an empty hint contributes no bytes', () => {
    const hint = formatActiveToolsHint([`${PREFIX}render_ui`]);
    // OFF / nothing loaded on demand: byte-identical to the pre-fix assembly —
    // no separator, no trailing newline.
    expect(buildTurnUserMessage([], '你好', '')).toBe('你好');
    expect(buildTurnUserMessage(['[Attached image: a.png]'], '你好', '')).toBe('[Attached image: a.png]\n\n你好');
    expect(buildTurnUserMessage([], '你好', formatActiveToolsHint([]))).toBe('你好');

    // ON with a loaded tool: attachments → message → hint, one blank line
    // between each, and the message body itself is untouched.
    const withHint = buildTurnUserMessage(['[Attached image: a.png]'], '用 render_ui 画卡片', hint);
    expect(withHint).toBe(`[Attached image: a.png]\n\n用 render_ui 画卡片\n\n${hint}`);
    expect(withHint.endsWith(hint)).toBe(true);
    expect(withHint.endsWith('\n')).toBe(false);
    expect(withHint.split('\n\n').at(-1)).toBe(hint);
  });

  it('BaseAgent.chat passes only user text + explicit skill texts as mentionScanTexts (review item 2)', () => {
    expect(BASE_AGENT_SOURCE).toContain('const mentionScanTexts = [directive, cleanMessage, invokedSkillsContext]');
    // POO-350 U3: the same spread now also carries the on-demand skill
    // snapshot (onDemandSkills / onDemandLocalSkillsAllowed) — the scan texts
    // still ride explicitly, and the skill hints never join this list.
    expect(BASE_AGENT_SOURCE).toContain('{ ...options, mentionScanTexts, onDemandSkills: effectiveSkills, onDemandLocalSkillsAllowed: allowLocal }');
    // The system-injected blocks stay OUT of the scan list.
    expect(BASE_AGENT_SOURCE).not.toContain('mentionScanTexts = [branchSeedContext');
    expect(BASE_AGENT_SOURCE).not.toContain('mentionScanTexts = [discovery');
  });
});

// ---------------------------------------------------------------------------
// 2. Pi API resolution + interceptor support gating
// ---------------------------------------------------------------------------

describe('resolvePiModelApi + isPiApiSupportedByInterceptor', () => {
  it('a custom endpoint api wins outright, without any catalog lookup', () => {
    expect(resolvePiModelApi({ customEndpoint: { api: 'openai-completions' } }, 'any-model'))
      .toBe('openai-completions');
    // Even when the model id cannot be found anywhere.
    expect(resolvePiModelApi(
      { customEndpoint: { api: 'anthropic-messages' }, piAuthProvider: 'anthropic' },
      'definitely-not-a-real-model',
    )).toBe('anthropic-messages');
  });

  it('standard Pi provider: strips the pi/ prefix and resolves via the SDK catalog by id', () => {
    const model = getModels('anthropic')[0]!;
    expect(resolvePiModelApi({ piAuthProvider: 'anthropic' }, `pi/${model.id}`)).toBe(model.api);
    // Bare id (no prefix) works too.
    expect(resolvePiModelApi({ piAuthProvider: 'anthropic' }, model.id)).toBe(model.api);
  });

  it('standard Pi provider: resolves by display name as a fallback', () => {
    const model = getModels('anthropic').find(m => m.name !== m.id) ?? getModels('anthropic')[0]!;
    expect(resolvePiModelApi({ piAuthProvider: 'anthropic' }, `pi/${model.name}`)).toBe(model.api);
  });

  it('google / bedrock providers resolve to APIs the interceptor does not support', () => {
    const googleApi = resolvePiModelApi({ piAuthProvider: 'google' }, 'gemini-2.5-pro');
    expect(isPiApiSupportedByInterceptor(googleApi)).toBe(false);
    const bedrockApi = resolvePiModelApi({ piAuthProvider: 'amazon-bedrock' }, 'anthropic.claude-sonnet-4-5');
    expect(isPiApiSupportedByInterceptor(bedrockApi)).toBe(false);
  });

  it('unknown models / missing providers resolve to undefined (never accidentally supported)', () => {
    expect(resolvePiModelApi({ piAuthProvider: 'anthropic' }, 'pi/not-a-model')).toBeUndefined();
    expect(resolvePiModelApi({ piAuthProvider: 'totally-unknown-provider' }, 'pi/x')).toBeUndefined();
    expect(resolvePiModelApi({}, 'pi/claude-sonnet-4-5')).toBeUndefined();
    expect(resolvePiModelApi(undefined, 'pi/claude-sonnet-4-5')).toBeUndefined();
    expect(isPiApiSupportedByInterceptor(undefined)).toBe(false);
  });

  it('the instance gate routes the tri-state through resolveContextOnDemandForModel (POO-354)', () => {
    // makeAgent patches isOnDemandContextActive itself; the real wiring is
    // covered by the POO-354 composition: the resolved tri-state setting plus
    // the current runtime/model feed the pure provider-aware router.
    expect(PI_AGENT_SOURCE).toContain('setting: getContextOnDemandSetting(),');
    expect(PI_AGENT_SOURCE).toMatch(/isOnDemandContextActive\(\): boolean \{\s*\n\s*return resolveContextOnDemandForModel\(\{\s*\n\s*setting: getContextOnDemandSetting\(\),\s*\n\s*runtime: getBackendRuntime\(this\.config\),\s*\n\s*modelId: this\.getModel\(\),\s*\n\s*\}\);/);
  });
});

// ---------------------------------------------------------------------------
// 2b. POO-354 — provider-aware tri-state routing (pure unit tests)
// ---------------------------------------------------------------------------

describe('resolveContextOnDemandForModel (POO-354 provider-aware routing)', () => {
  /** polo-space-style managed runtime: one custom endpoint, openai auth provider. */
  const managed = (api = 'openai-completions'): PiRuntimeModelApiHint => ({
    customEndpoint: { api },
    piAuthProvider: 'openai',
    baseUrl: 'http://127.0.0.1:12345/v1',
  });

  it('setting gate: only true / "auto" may proceed', () => {
    expect(resolveContextOnDemandForModel({ setting: false, runtime: managed(), modelId: 'deepseek-chat' })).toBe(false);
    expect(resolveContextOnDemandForModel({ setting: false, runtime: { piAuthProvider: 'deepseek' }, modelId: 'pi/deepseek-v4-pro' })).toBe(false);
    expect(resolveContextOnDemandForModel({ setting: null as unknown as ContextOnDemandSetting, runtime: managed(), modelId: 'deepseek-chat' })).toBe(false);
  });

  it('interceptor-API gate applies to BOTH true and "auto" (google / bedrock never activate)', () => {
    expect(resolveContextOnDemandForModel({ setting: true, runtime: { piAuthProvider: 'google' }, modelId: 'pi/gemini-2.5-pro' })).toBe(false);
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: { piAuthProvider: 'google' }, modelId: 'pi/gemini-2.5-pro' })).toBe(false);
    // A REAL catalog-resolvable bedrock model (so the gate — not an
    // unresolvable id — is what rejects it): every amazon-bedrock model speaks
    // bedrock-converse-stream, which the interceptor does not support.
    const bedrockModel = getModels('amazon-bedrock')[0]!.id;
    expect(resolvePiModelApi({ piAuthProvider: 'amazon-bedrock' }, `pi/${bedrockModel}`)).toBe('bedrock-converse-stream');
    expect(isPiApiSupportedByInterceptor('bedrock-converse-stream')).toBe(false);
    expect(resolveContextOnDemandForModel({ setting: true, runtime: { piAuthProvider: 'amazon-bedrock' }, modelId: `pi/${bedrockModel}` })).toBe(false);
  });

  it('polo-space-* managed connection: verified DeepSeek leaves are on under "auto"', () => {
    for (const model of ['deepseek-chat', 'deepseek-flash', 'deepseek-reasoner', 'deepseek-v4-pro']) {
      expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: managed(), modelId: model })).toBe(true);
    }
  });

  it('polo-space-* managed connection: GLM family, unlisted ids and distilled variants fail closed', () => {
    for (const model of [
      'glm-5.3-flash',
      'glm-5.3-flashx',
      'glm-5.3',
      'chatglm-6b',
      'unlisted-model',
      'gpt-5',
      'claude-sonnet-4-5',
      'deepseek-r1-distill-llama-70b',
    ]) {
      expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: managed(), modelId: model })).toBe(false);
    }
  });

  it('pi_compat custom endpoint: deepseek/deepseek-chat is on for both endpoint APIs', () => {
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: managed('anthropic-messages'), modelId: 'deepseek/deepseek-chat' })).toBe(true);
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: managed('openai-completions'), modelId: 'deepseek/deepseek-chat' })).toBe(true);
  });

  it('pi_compat custom endpoint: GLM vendor paths, multi-segment unverified ids, MiniMax and Claude fail closed', () => {
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: managed('anthropic-messages'), modelId: 'z-ai/glm-5.3-flash' })).toBe(false);
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: managed('openai-completions'), modelId: 'accounts/fireworks/models/deepseek-v3' })).toBe(false);
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: managed('anthropic-messages'), modelId: 'MiniMax-M2.7' })).toBe(false);
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: managed('anthropic-messages'), modelId: 'claude-sonnet-4-5' })).toBe(false);
  });

  it('standard Pi connection: deepseek auth provider + a catalog-resolvable verified DeepSeek model is on', () => {
    // pi/deepseek-v4-pro / deepseek-v4-flash resolve to openai-completions via
    // the SDK catalog — the real catalog-backed DeepSeek models.
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: { piAuthProvider: 'deepseek' }, modelId: 'pi/deepseek-v4-pro' })).toBe(true);
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: { piAuthProvider: 'deepseek' }, modelId: 'deepseek-v4-flash' })).toBe(true);
  });

  it('standard Pi connection: a DeepSeek leaf the SDK catalog cannot resolve fails closed at the interceptor gate', () => {
    // 'deepseek-chat' is NOT in the @mariozechner/pi-ai catalog for provider
    // 'deepseek' (only deepseek-v4-pro / deepseek-v4-flash), so the Pi API is
    // unresolvable and the interceptor gate — which applies to both true and
    // 'auto' — fails closed, even though the leaf name itself looks verified.
    expect(resolvePiModelApi({ piAuthProvider: 'deepseek' }, 'pi/deepseek-chat')).toBeUndefined();
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: { piAuthProvider: 'deepseek' }, modelId: 'pi/deepseek-chat' })).toBe(false);
  });

  it('standard Pi connection: anthropic / openrouter / zai providers fail closed', () => {
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: { piAuthProvider: 'anthropic' }, modelId: 'pi/claude-sonnet-4-5' })).toBe(false);
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: { piAuthProvider: 'openrouter' }, modelId: 'pi/deepseek/deepseek-chat' })).toBe(false);
    // glm-5.1 DOES resolve to openai-completions in the zai catalog, so this
    // fails closed via the Step-5 GLM denylist, not an unresolvable API.
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: { piAuthProvider: 'zai' }, modelId: 'pi/glm-5.1' })).toBe(false);
  });

  it('Branch A aligns strictly with resolvePiModelApi: a customEndpoint without an api falls through to Branch B', () => {
    // resolvePiModelApi only honors customEndpoint when `api` is set; here the
    // openrouter catalog resolves the model (gate passes), so Branch B — not
    // Branch A — must decide: provider 'openrouter' is not 'deepseek' → off.
    expect(resolvePiModelApi({ customEndpoint: { api: undefined }, piAuthProvider: 'openrouter' }, 'deepseek/deepseek-chat')).toBe('openai-completions');
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: { customEndpoint: { api: undefined }, piAuthProvider: 'openrouter' }, modelId: 'deepseek/deepseek-chat' })).toBe(false);
  });

  it('explicit true overrides the GLM denylist on an interceptor-supported API', () => {
    expect(resolveContextOnDemandForModel({ setting: true, runtime: managed(), modelId: 'glm-5.3-flash' })).toBe(true);
    // pi/glm-5.1 resolves via the zai catalog (glm-4.5 itself is not in it,
    // so `pi/glm-4.5` fails closed at the interceptor gate even with true).
    expect(resolveContextOnDemandForModel({ setting: true, runtime: { piAuthProvider: 'zai' }, modelId: 'pi/glm-5.1' })).toBe(true);
    expect(resolveContextOnDemandForModel({ setting: true, runtime: { piAuthProvider: 'zai' }, modelId: 'pi/glm-4.5' })).toBe(false);
  });

  it('malformed model ids fail closed under "auto"', () => {
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: managed(), modelId: '' })).toBe(false);
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: managed(), modelId: 'deepseek//chat' })).toBe(false);
    expect(resolveContextOnDemandForModel({ setting: 'auto', runtime: managed(), modelId: 'pi/' })).toBe(false);
  });

  it('model-id normalization boundaries (customEndpoint under "auto")', () => {
    // Branch A (custom endpoint) answers after the interceptor gate, so these
    // expectations are pure Steps 4-6 (normalization / denylist / allowlist).
    const route = (modelId: string) =>
      resolveContextOnDemandForModel({ setting: 'auto', runtime: managed(), modelId });

    // On: case-insensitive `pi/` strip + lowercase normalization, 2 segments.
    expect(route('PI/DeepSeek/DeepSeek-Chat')).toBe(true);
    // On: digit boundary of the DeepSeek leaf pattern (`deepseek` + digit).
    expect(route('deepseek2')).toBe(true);

    // Off: only ONE `pi/` transport prefix is stripped — the second `pi`
    // segment is an unverified vendor, not part of the prefix.
    expect(route('pi/pi/deepseek')).toBe(false);
    // Off: empty segments are malformed.
    expect(route('deepseek-chat/')).toBe(false);
    expect(route('/deepseek-chat')).toBe(false);
    // Off: GLM leaf inside an otherwise DeepSeek-shaped path — denylist wins.
    expect(route('deepseek/glm-5')).toBe(false);
    // Off: GLM vendor prefix beats a DeepSeek leaf (denylist before allowlist).
    expect(route('z-ai/deepseek')).toBe(false);
    expect(route('zhipu/deepseek-chat')).toBe(false);
    expect(route('zhipuai/deepseek-chat')).toBe(false);
    // Off: GLM leaf digit boundary (`glm` + digit).
    expect(route('glm5')).toBe(false);
    // Off: the DeepSeek leaf must START the leaf segment.
    expect(route('my-deepseek')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2c. POO-354 — mid-session GLM ↔ DeepSeek switching on one PiAgent instance
// ---------------------------------------------------------------------------

describe('mid-session model switching under setting "auto" (POO-354)', () => {
  /** polo-space-style managed runtime: DeepSeek and GLM share one endpoint. */
  const AUTO_RUNTIME: PiRuntimeModelApiHint = {
    customEndpoint: { api: 'openai-completions' },
    piAuthProvider: 'openai',
    baseUrl: 'http://127.0.0.1:12345/v1',
  };

  function makeAutoAgent(model: string): PiAgentType {
    const config = createMockBackendConfig({
      provider: 'pi' as any,
      model,
      isHeadless: true,
      workspace: createMockWorkspace({ rootPath: '/tmp/pi-on-demand-auto-switch' }),
    });
    const agent = new PiAgent(config) as PiAgentType;
    // Same stubbing contract as makeAgent, but the instance gate runs the REAL
    // POO-354 router with the setting pinned to 'auto' against the agent's
    // live model id — only the config READ is pinned (the storage resolution
    // of 'auto' is covered by the subprocess probes in
    // system-stable-prefix.test.ts).
    (agent as unknown as { isOnDemandContextActive: () => boolean }).isOnDemandContextActive = () =>
      resolveContextOnDemandForModel({ setting: 'auto', runtime: AUTO_RUNTIME, modelId: agent.getModel() });
    return agent;
  }

  it('deepseek → glm re-registers without load_tools (header drops), glm → deepseek re-registers with load_tools and keeps the loaded set', () => {
    const agent = makeAutoAgent('pi/deepseek-chat');
    // Pretend the subprocess is up so setModel forwards + syncs exactly like
    // production; send() itself is stubbed by sendLog.
    (agent as unknown as { subprocess: unknown }).subprocess = {} as never;
    const sent = sendLog(agent);
    const gate = agent as unknown as { isOnDemandContextActive: () => boolean };

    // The constructor's cold-start registration ran BEFORE the gate patch, so
    // its includeLoadTools snapshot reflects a real config read, not our
    // pinned 'auto'. Establish the DeepSeek-phase baseline explicitly: this
    // registers WITH load_tools and updates the drift snapshot.
    (agent as unknown as { sendSessionToolRegistration: () => void }).sendSessionToolRegistration();

    // Tools loaded during the DeepSeek phase (load_tools / mention preload).
    const deepseekPhaseTools = [`${PREFIX}render_ui`, `${PREFIX}transform_data`];
    setLoaded(agent, deepseekPhaseTools);
    expect(gate.isOnDemandContextActive()).toBe(true);
    const registrationsBaseline = sent.filter(m => m.type === 'register_tools' && m.scope === 'session');
    expect(registrationsBaseline).toHaveLength(1);
    expect((registrationsBaseline[0]!.tools as Array<{ name: string }>).map(t => t.name)).toContain(LOAD_TOOLS);

    // Switch to GLM: drift → exactly one re-registration WITHOUT load_tools.
    agent.setModel('pi/glm-5.3-flash');
    expect(gate.isOnDemandContextActive()).toBe(false);
    const registrationsAfterGlm = sent.filter(m => m.type === 'register_tools' && m.scope === 'session');
    expect(registrationsAfterGlm).toHaveLength(2);
    const glmNames = (registrationsAfterGlm[1]!.tools as Array<{ name: string }>).map(t => t.name);
    expect(glmNames).not.toContain(LOAD_TOOLS);
    // With the gate off, the turn header source (buildSessionToolDefs) drops
    // load_tools too — chatImpl leaves prompt.activeSessionTools undefined,
    // so the next prompt carries no activeSessionTools key at all.
    expect((agent as unknown as { buildSessionToolDefs: () => Array<{ name: string }> }).buildSessionToolDefs().map(d => d.name))
      .not.toContain(LOAD_TOOLS);

    // Switch back to DeepSeek: drift → exactly one more re-registration WITH
    // load_tools; the previously loaded session tools survive the GLM gap
    // (_loadedSessionTools is never wholesale-cleared).
    agent.setModel('pi/deepseek-chat');
    expect(gate.isOnDemandContextActive()).toBe(true);
    const registrations = sent.filter(m => m.type === 'register_tools' && m.scope === 'session');
    expect(registrations).toHaveLength(3); // baseline + the two flips — no stale extra registrations
    expect((registrations[2]!.tools as Array<{ name: string }>).map(t => t.name)).toContain(LOAD_TOOLS);
    expect(getLoaded(agent)).toEqual(deepseekPhaseTools);
    // Both model changes were forwarded exactly once.
    expect(sent.filter(m => m.type === 'set_model').map(m => m.model)).toEqual(['pi/glm-5.3-flash', 'pi/deepseek-chat']);
  });
});

// ---------------------------------------------------------------------------
// 3. Registration drift (switch toggle / model change)
// ---------------------------------------------------------------------------

describe('syncSessionToolRegistration includeLoadTools drift', () => {
  it('registers load_tools only while the on-demand flow is active, and re-registers on flips', () => {
    const agent = makeAgent(false);
    const sent = sendLog(agent);

    const register = (active: boolean) => {
      (agent as unknown as { isOnDemandContextActive: () => boolean }).isOnDemandContextActive = () => active;
      (agent as unknown as { syncSessionToolRegistration: () => void }).syncSessionToolRegistration();
    };

    // A fresh agent already ran the cold-start registration with the state
    // it was constructed in — register(false) here is drift-free → no send.
    register(false);
    register(true); // switch flipped on → re-register WITH load_tools
    register(true); // no drift → no extra registration
    register(false); // flipped back off → re-register WITHOUT load_tools

    const registrations = sent.filter(m => m.type === 'register_tools' && m.scope === 'session');
    expect(registrations).toHaveLength(2); // only the two flips — no no-op re-registrations

    const names = (msg: Record<string, unknown>) =>
      (msg.tools as Array<{ name: string }>).map(t => t.name);
    expect(names(registrations[0]!)).toContain(LOAD_TOOLS);
    expect(names(registrations[1]!)).not.toContain(LOAD_TOOLS);
  });

  it('buildSessionToolDefs follows the on-demand state at call time', () => {
    const agent = makeAgent(true);
    const defs = (agent as unknown as { buildSessionToolDefs: () => Array<{ name: string }> }).buildSessionToolDefs();
    expect(defs.map(d => d.name)).toContain(LOAD_TOOLS);

    (agent as unknown as { isOnDemandContextActive: () => boolean }).isOnDemandContextActive = () => false;
    const defsOff = (agent as unknown as { buildSessionToolDefs: () => Array<{ name: string }> }).buildSessionToolDefs();
    expect(defsOff.map(d => d.name)).not.toContain(LOAD_TOOLS);
  });

  it('setModel and updateRuntimeConfig trigger the sync (source wiring)', () => {
    // chatImpl (per turn) + setModel + updateRuntimeConfig all sync.
    const callSites = PI_AGENT_SOURCE.match(/this\.syncSessionToolRegistration\(\);/g) ?? [];
    expect(callSites.length).toBeGreaterThanOrEqual(3);
    // setModel: sync guarded inside the subprocess branch, after the forward.
    const setModelBody = PI_AGENT_SOURCE.slice(
      PI_AGENT_SOURCE.indexOf('override setModel(model: string): void'),
      PI_AGENT_SOURCE.indexOf('override setThinkingLevel'),
    );
    expect(setModelBody).toContain('this.syncSessionToolRegistration();');
    expect(setModelBody.indexOf("this.send({ type: 'set_model', model });"))
      .toBeLessThan(setModelBody.indexOf('this.syncSessionToolRegistration();'));
    // updateRuntimeConfig: sync after the runtime update resolves.
    const updateBody = PI_AGENT_SOURCE.slice(
      PI_AGENT_SOURCE.indexOf('async updateRuntimeConfig(update: BackendRuntimeUpdate)'),
      PI_AGENT_SOURCE.indexOf('override setModel(model: string): void'),
    );
    expect(updateBody).toContain('this.syncSessionToolRegistration();');
    expect(updateBody.indexOf('requestRuntimeConfigUpdate('))
      .toBeLessThan(updateBody.indexOf('this.syncSessionToolRegistration();'));
  });
});

// ---------------------------------------------------------------------------
// 4. Turn assembly: resident core + eligibility revocation + compaction
// ---------------------------------------------------------------------------

describe('turn activeSessionTools assembly', () => {
  const ELIGIBLE_DESKTOP = new Set([
    LOAD_TOOLS,
    REQUEST_USER_INPUT,
    `${PREFIX}render_ui`,
    `${PREFIX}transform_data`,
  ]);
  const ELIGIBLE_MESSAGING = new Set([
    LOAD_TOOLS,
    `${PREFIX}transform_data`,
  ]);

  it('resident core is always first; loaded tools follow in load order', () => {
    const agent = makeAgent(true);
    setLoaded(agent, [`${PREFIX}transform_data`, `${PREFIX}render_ui`]);
    const active = (agent as unknown as {
      computeTurnActiveSessionTools: (e: ReadonlySet<string>, rui: boolean) => string[];
    }).computeTurnActiveSessionTools(ELIGIBLE_DESKTOP, true);
    expect(active).toEqual([LOAD_TOOLS, REQUEST_USER_INPUT, `${PREFIX}transform_data`, `${PREFIX}render_ui`]);
  });

  it('eligibility revocation: desktop → messaging drops request_user_input and revoked tools, loaded set is retained', () => {
    const agent = makeAgent(true);
    setLoaded(agent, [REQUEST_USER_INPUT, `${PREFIX}render_ui`, `${PREFIX}transform_data`]);

    const helper = (agent as unknown as {
      computeTurnActiveSessionTools: (e: ReadonlySet<string>, rui: boolean) => string[];
    });

    const desktop = helper.computeTurnActiveSessionTools(ELIGIBLE_DESKTOP, true);
    expect(desktop).toEqual([LOAD_TOOLS, REQUEST_USER_INPUT, `${PREFIX}render_ui`, `${PREFIX}transform_data`]);

    // Next turn switches to a messaging source: request_user_input loses its
    // capability bit and render_ui is no longer eligible — neither is sent,
    // and the catalog excludes them too (buildToolCatalog filters residents).
    const messaging = helper.computeTurnActiveSessionTools(ELIGIBLE_MESSAGING, false);
    expect(messaging).toEqual([LOAD_TOOLS, `${PREFIX}transform_data`]);
    expect(messaging).not.toContain(REQUEST_USER_INPUT);
    expect(messaging).not.toContain(`${PREFIX}render_ui`);

    // The loaded set itself survives for later turns.
    expect(getLoaded(agent)).toEqual([REQUEST_USER_INPUT, `${PREFIX}render_ui`, `${PREFIX}transform_data`]);
  });

  it('compaction never clears the loaded set (only the field initializer assigns)', () => {
    // Exactly ONE initialization exists (the private-field declaration) and
    // there is NO wholesale reset anywhere: no `_loadedSessionTools = [...]`
    // and no `.length = 0`. Auto-compaction and the manual /compact RPC path
    // never touch it, so loaded tools survive both.
    expect(PI_AGENT_SOURCE.match(/_loadedSessionTools:\s*string\[\]\s*=\s*\[\]/g) ?? []).toHaveLength(1);
    expect(PI_AGENT_SOURCE.match(/_loadedSessionTools\s*=\s*\[/g)).toBeNull();
    expect(PI_AGENT_SOURCE.match(/_loadedSessionTools\.length\s*=\s*0/g)).toBeNull();
    expect(PI_AGENT_SOURCE).toContain('this._loadedSessionTools.push');
  });

  it('CTX-04 follow-up: the hint names exactly the non-resident active tools, in header order, and is empty without them', () => {
    const agent = makeAgent(true);
    const helper = (agent as unknown as {
      computeTurnActiveToolsHint: (active: readonly string[] | undefined) => string;
    });

    // Nothing to tell: no header set, an empty one, or the resident core alone.
    expect(helper.computeTurnActiveToolsHint(undefined)).toBe('');
    expect(helper.computeTurnActiveToolsHint([])).toBe('');
    expect(helper.computeTurnActiveToolsHint([LOAD_TOOLS, REQUEST_USER_INPUT])).toBe('');

    // Eligibility-revoked tools are already dropped out of the header set by
    // computeTurnActiveSessionTools, so a tool the model may NOT call this
    // turn is never advertised as loaded.
    setLoaded(agent, [REQUEST_USER_INPUT, `${PREFIX}render_ui`, `${PREFIX}transform_data`]);
    const messagingHeader = (agent as unknown as {
      computeTurnActiveSessionTools: (e: ReadonlySet<string>, rui: boolean) => string[];
    }).computeTurnActiveSessionTools(ELIGIBLE_MESSAGING, false);
    const messagingHint = helper.computeTurnActiveToolsHint(messagingHeader);
    expect(messagingHint).toContain(': mcp__session__transform_data');
    expect(messagingHint).not.toContain('render_ui');
    expect(messagingHint).not.toContain('request_user_input');

    // Header order is preserved; the resident core never appears.
    const hint = helper.computeTurnActiveToolsHint([LOAD_TOOLS, `${PREFIX}generate_app`, REQUEST_USER_INPUT, `${PREFIX}render_ui`]);
    expect(hint.split('\n')[1]).toContain('do NOT call load_tools for them: mcp__session__generate_app, mcp__session__render_ui');
    expect(hint).not.toContain('mcp__session__request_user_input');
    expect(hint).not.toContain('mcp__session__load_tools');
  });
});

// ---------------------------------------------------------------------------
// 5. Per-request activation isolation + CTX-05 self-healing
// ---------------------------------------------------------------------------

describe('request-local onDemandTools + CTX-05', () => {
  it('activateTools appends only eligible names and reports new vs already-active', () => {
    const agent = makeAgent(true);
    // render_ui needs the per-turn capability bit to be eligible at all.
    (agent as unknown as { allowRenderUi: boolean }).allowRenderUi = true;
    const ctx = { sessionId: 's', workspacePath: '/w', sourcesPath: '', skillsPath: '' };
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = ctx;

    const wrap = (agent as unknown as {
      wrapContextForOnDemand: (
        base: unknown,
        collector: { newlyActivated: string[] } | undefined,
      ) => { onDemandTools: { activateTools: (n: readonly string[]) => { newlyActivated: string[]; alreadyActive: string[] } } };
    }).wrapContextForOnDemand.bind(agent) as (
      base: unknown,
      collector: { newlyActivated: string[] } | undefined,
    ) => { onDemandTools: { activateTools: (n: readonly string[]) => { newlyActivated: string[]; alreadyActive: string[] } } };

    const collectorA = { newlyActivated: [] as string[] };
    const ctxA = wrap(ctx, collectorA);
    expect(ctxA.onDemandTools.activateTools(['transform_data', 'render_ui']))
      .toEqual({ newlyActivated: ['transform_data', 'render_ui'], alreadyActive: [] });
    expect(collectorA.newlyActivated).toEqual([`${PREFIX}transform_data`, `${PREFIX}render_ui`]);

    const collectorB = { newlyActivated: [] as string[] };
    const ctxB = wrap(ctx, collectorB);
    expect(ctxB.onDemandTools.activateTools(['transform_data', 'get_session_info']))
      .toEqual({ newlyActivated: ['get_session_info'], alreadyActive: ['transform_data'] });
    // Collector B only carries ITS request's activations — no bleed from A.
    expect(collectorB.newlyActivated).toEqual([`${PREFIX}get_session_info`]);

    // Ineligible names are silently skipped (fail closed, never activated).
    const collectorC = { newlyActivated: [] as string[] };
    expect(wrap(ctx, collectorC).onDemandTools.activateTools(['deploy_to_prod', 'request_user_input']))
      .toEqual({ newlyActivated: [], alreadyActive: [] });
    expect(collectorC.newlyActivated).toEqual([]);
  });

  it('CTX-05: a direct successful call promotes the tool; failure and unknown tools never promote', async () => {
    const agent = makeAgent(true);
    const sent = sendLog(agent);
    // Stub the cached context: get_session_info succeeds with getSessionInfo.
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = {
      getSessionInfo: () => ({ id: 's', name: 'n', labels: [], status: 'active', permissionMode: 'ask', createdAt: 0, isActive: true }),
    };

    const execute = (agent as unknown as {
      handleToolExecuteRequest: (r: { requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<void>;
    }).handleToolExecuteRequest.bind(agent) as (
      r: { requestId: string; toolName: string; args: Record<string, unknown> },
    ) => Promise<void>;

    // 1. Direct use of an unloaded eligible session tool → success promotes
    //    it and the response atomically carries activeSessionTools.
    await execute({ requestId: 'r1', toolName: `${PREFIX}get_session_info`, args: {} });
    expect(getLoaded(agent)).toEqual([`${PREFIX}get_session_info`]);
    const ok = sent.find(m => m.requestId === 'r1');
    expect((ok!.result as { isError: boolean }).isError).toBe(false);
    expect(ok!.activeSessionTools).toEqual([`${PREFIX}get_session_info`]);

    // 2. Second successful call: already loaded → no activeSessionTools field.
    await execute({ requestId: 'r2', toolName: `${PREFIX}get_session_info`, args: {} });
    const repeat = sent.find(m => m.requestId === 'r2');
    expect(repeat!.activeSessionTools).toBeUndefined();

    // 3. A failing eligible tool (unknown name) → isError, never promotes.
    await execute({ requestId: 'r3', toolName: `${PREFIX}deploy_to_prod`, args: {} });
    const failed = sent.find(m => m.requestId === 'r3');
    expect((failed!.result as { isError: boolean }).isError).toBe(true);
    expect(failed!.activeSessionTools).toBeUndefined();
    expect(getLoaded(agent)).toEqual([`${PREFIX}get_session_info`]);
  });

  it('CTX-05 does not run while the on-demand flow is inactive (no field ever)', async () => {
    const agent = makeAgent(false);
    const sent = sendLog(agent);
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = {
      getSessionInfo: () => ({ id: 's', name: 'n', labels: [], status: 'active', permissionMode: 'ask', createdAt: 0, isActive: true }),
    };

    const execute = (agent as unknown as {
      handleToolExecuteRequest: (r: { requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<void>;
    }).handleToolExecuteRequest.bind(agent) as (
      r: { requestId: string; toolName: string; args: Record<string, unknown> },
    ) => Promise<void>;

    await execute({ requestId: 'r1', toolName: `${PREFIX}get_session_info`, args: {} });
    const msg = sent.find(m => m.requestId === 'r1');
    expect((msg!.result as { isError: boolean }).isError).toBe(false);
    expect(msg!.activeSessionTools).toBeUndefined();
    expect(getLoaded(agent)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 6. Permission modes: load_tools allowed in Explore, no Ask prompt
// ---------------------------------------------------------------------------

describe('permission modes for mcp__session__load_tools', () => {
  it('Explore (safe) mode allows load_tools via the canonical safe-allow set', () => {
    expect(getSessionSafeAllowedIncludeLoadTools().has(LOAD_TOOLS)).toBe(true);
    const result = shouldAllowToolInMode(LOAD_TOOLS, {}, 'safe');
    expect(result.allowed).toBe(true);
  });

  it('Ask mode never prompts for load_tools (classified read-only like its safeMode metadata)', () => {
    const pm = new PermissionManager({
      workspaceId: 'test-workspace',
      sessionId: 'poo349-ask-mode',
      workingDirectory: '/test/workspace',
      plansFolderPath: '/test/workspace/plans',
    });
    expect(shouldPromptInAskMode(LOAD_TOOLS, {}, pm, pm.getPermissionsContext(), '/test/workspace/plans')).toBeNull();
  });

  it('mutating session tools still prompt in Ask mode (guard against over-permissive classification)', () => {
    const pm = new PermissionManager({
      workspaceId: 'test-workspace',
      sessionId: 'poo349-ask-mode',
      workingDirectory: '/test/workspace',
      plansFolderPath: '/test/workspace/plans',
    });
    const prompt = shouldPromptInAskMode(`${PREFIX}update_user_preferences`, {}, pm, pm.getPermissionsContext(), '/test/workspace/plans');
    expect(prompt).not.toBeNull();
  });
});

/** The exact lookup the mode-manager performs (classification is permission, not visibility). */
function getSessionSafeAllowedIncludeLoadTools(): Set<string> {
  const { getSessionSafeAllowedToolNames } = require('@polo-ai/session-tools-core') as {
    getSessionSafeAllowedToolNames: (o?: Record<string, unknown>) => Set<string>;
  };
  return getSessionSafeAllowedToolNames({
    prefix: 'mcp__session__',
    allowRequestUserInput: true,
    allowRenderUi: true,
    allowGenerateApp: true,
    allowProjectContext: true,
    includeLoadTools: true,
  });
}

// ---------------------------------------------------------------------------
// 7. Claude zero-impact contract
// ---------------------------------------------------------------------------

describe('Claude zero impact', () => {
  it('the Claude-facing default views never contain load_tools', () => {
    // The Claude adapter (session-scoped-tools.ts) calls getSessionToolDefs /
    // getSessionToolProxyDefs WITHOUT includeLoadTools — default false.
    expect(getSessionToolDefs({ includeDeveloperFeedback: false }).map(d => d.name))
      .not.toContain('load_tools');
    expect(getSessionToolNames({ includeDeveloperFeedback: false }).has('load_tools')).toBe(false);
    expect([...ON_DEMAND_RESIDENT_TOOL_NAMES]).toEqual(expect.arrayContaining(['load_tools']));
  });

  it('Pi proxy defs pass includeLoadTools through so both backends derive from one filter', () => {
    expect(PI_AGENT_SOURCE).toContain('includeLoadTools: this.isOnDemandContextActive()');
  });
});

// ---------------------------------------------------------------------------
// 8. CTX-05 covers BACKEND-executed session tools (review item 1)
// ---------------------------------------------------------------------------

describe('CTX-05 backend-executed session tools (review item 1)', () => {
  const makeExecute = (agent: PiAgentType) => (agent as unknown as {
    handleToolExecuteRequest: (r: { requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<void>;
  }).handleToolExecuteRequest.bind(agent) as (
    r: { requestId: string; toolName: string; args: Record<string, unknown> },
  ) => Promise<void>;

  it('a successful direct call_llm promotes it; a failure never promotes', async () => {
    const agent = makeAgent(true);
    const sent = sendLog(agent);
    // Stub the shared pre-execution pipeline (protected on BaseAgent).
    (agent as unknown as { preExecuteCallLlm: (args: Record<string, unknown>) => Promise<{ text: string }> })
      .preExecuteCallLlm = async () => ({ text: 'fast model answer' });

    // 1. Success → promoted into the loaded set and the response atomically
    //    carries activeSessionTools (the old code early-returned around it).
    await makeExecute(agent)({ requestId: 'llm1', toolName: `${PREFIX}call_llm`, args: { prompt: 'hi' } });
    expect(getLoaded(agent)).toEqual([`${PREFIX}call_llm`]);
    const ok = sent.find(m => m.requestId === 'llm1');
    expect((ok!.result as { isError: boolean }).isError).toBe(false);
    expect(ok!.activeSessionTools).toEqual([`${PREFIX}call_llm`]);

    // 2. Failure → isError, never promotes.
    (agent as unknown as { preExecuteCallLlm: (args: Record<string, unknown>) => Promise<{ text: string }> })
      .preExecuteCallLlm = async () => { throw new Error('boom'); };
    await makeExecute(agent)({ requestId: 'llm2', toolName: `${PREFIX}call_llm`, args: { prompt: 'hi' } });
    const failed = sent.find(m => m.requestId === 'llm2');
    expect((failed!.result as { isError: boolean }).isError).toBe(true);
    expect(failed!.activeSessionTools).toBeUndefined();
    expect(getLoaded(agent)).toEqual([`${PREFIX}call_llm`]);
  });

  it('every backend branch routes through the shared promotion helper (source wiring)', () => {
    // call_llm / spawn_session / host tools / browser_tool / registry tools
    // all promote via maybePromoteSelfHealedSessionTool; the helper enforces
    // the unified ON_DEMAND_RESIDENT_TOOL_NAMES exclusion (review item 5).
    const promoteCalls = PI_AGENT_SOURCE.match(/this\.maybePromoteSelfHealedSessionTool\(/g) ?? [];
    expect(promoteCalls.length).toBe(5); // call_llm, spawn_session, host tools, browser_tool, registry path
    expect(PI_AGENT_SOURCE).toContain('ON_DEMAND_RESIDENT_TOOL_NAMES.has(toolName)');
    expect(PI_AGENT_SOURCE).not.toContain('toolName !== LOAD_TOOLS_TOOL_NAME');
  });
});

// ---------------------------------------------------------------------------
// 9. Resident request_user_input (review item 5)
// ---------------------------------------------------------------------------

describe('resident request_user_input (review item 5)', () => {
  it('a successful direct request_user_input call never enters _loadedSessionTools', async () => {
    const agent = makeAgent(true);
    (agent as unknown as { allowRequestUserInput: boolean }).allowRequestUserInput = true;
    const sent = sendLog(agent);
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = {
      callbacks: { onQuestionRequested: async () => {} },
    };
    const execute = (agent as unknown as {
      handleToolExecuteRequest: (r: { requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<void>;
    }).handleToolExecuteRequest.bind(agent) as (
      r: { requestId: string; toolName: string; args: Record<string, unknown> },
    ) => Promise<void>;

    await execute({
      requestId: 'rui1',
      toolName: `${PREFIX}request_user_input`,
      args: {
        questions: [{
          id: 'q1',
          header: 'Pick one',
          question: 'Which color do you prefer?',
          options: [
            { id: 'red', label: 'Red', description: 'The red one' },
            { id: 'blue', label: 'Blue', description: 'The blue one' },
          ],
        }],
      },
    });

    const msg = sent.find(m => m.requestId === 'rui1');
    expect((msg!.result as { isError: boolean }).isError).toBe(false);
    // The call succeeded, but the tool is resident: never booked into the
    // loaded set and never sent back as newly-activated activeSessionTools.
    expect(getLoaded(agent)).toEqual([]);
    expect(msg!.activeSessionTools).toBeUndefined();
  });

  it('the on-demand catalog excludes the residents and activateTools treats them as already active', () => {
    const agent = makeAgent(true);
    (agent as unknown as { allowRequestUserInput: boolean }).allowRequestUserInput = true;

    // The catalog served to load_tools never lists the residents — so
    // load_tools({ query: "user" }) cannot burn quota on request_user_input.
    const catalogNames = (agent as unknown as {
      getOnDemandCatalogTools: () => Array<{ name: string }>;
    }).getOnDemandCatalogTools().map(t => t.name);
    expect(catalogNames).not.toContain('request_user_input');
    expect(catalogNames).not.toContain('load_tools');

    // Explicitly naming the eligible resident tool: acknowledged as already
    // active, never written into _loadedSessionTools nor the collector.
    const ctx = { sessionId: 's', workspacePath: '/w', sourcesPath: '', skillsPath: '' };
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = ctx;
    const collector = { newlyActivated: [] as string[] };
    const wrapped = (agent as unknown as {
      wrapContextForOnDemand: (
        base: unknown,
        collector: { newlyActivated: string[] } | undefined,
      ) => { onDemandTools: { activateTools: (n: readonly string[]) => { newlyActivated: string[]; alreadyActive: string[] } } };
    }).wrapContextForOnDemand(ctx, collector);
    expect(wrapped.onDemandTools.activateTools(['request_user_input']))
      .toEqual({ newlyActivated: [], alreadyActive: ['request_user_input'] });
    expect(getLoaded(agent)).toEqual([]);
    expect(collector.newlyActivated).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 10. fullSystemPrompt assembly order (review item 3)
// ---------------------------------------------------------------------------

describe('fullSystemPrompt assembly order (review item 3)', () => {
  it('<tool_catalog> sits directly after systemPrompt and BEFORE the volatile contextParts', () => {
    const start = PI_AGENT_SOURCE.indexOf('const fullSystemPrompt = [');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = PI_AGENT_SOURCE.indexOf('].filter(Boolean).join', start);
    expect(end).toBeGreaterThan(start);
    const assembly = PI_AGENT_SOURCE.slice(start, end);
    const systemPromptIndex = assembly.indexOf('systemPrompt,');
    const catalogIndex = assembly.indexOf('onDemandCatalogBlock,');
    const contextPartsIndex = assembly.indexOf('...contextParts,');
    expect(systemPromptIndex).toBeGreaterThanOrEqual(0);
    expect(catalogIndex).toBeGreaterThan(systemPromptIndex);
    expect(contextPartsIndex).toBeGreaterThan(catalogIndex);
    // POO-349 CTX-04 follow-up: the per-turn <active_tools> hint is volatile
    // (it changes whenever a tool gets loaded) — it must NEVER enter the
    // stable-prefix assembly, or every load would invalidate the whole cache.
    expect(assembly).not.toContain('onDemandActiveToolsHint');
    expect(assembly).not.toContain('active_tools');
  });
});

// ---------------------------------------------------------------------------
// 11. Mention preload scanning (review item 2)
// ---------------------------------------------------------------------------

describe('mention preload scanning (review item 2)', () => {
  const MENTION_CATALOG = ['render_ui', 'generate_app', 'transform_data'];

  /** Enterprise-space config: discovery reads the bundled tier directly. */
  function enterpriseConfig(workspaceRoot: string) {
    return createMockBackendConfig({
      workspace: createMockWorkspace({ rootPath: workspaceRoot }),
      canonicalSkills: { allowLocalSkills: async () => false, load: async () => [], authorize: async () => {}, finish: async () => {} },
    });
  }

  /** Point the bundled assets root at the real shipped builtin-skills directory. */
  const ASSETS = join(import.meta.dir, '..', '..', '..', '..', '..', 'apps', 'electron');

  it('extractPreloadScannableText strips every system-injected block', () => {
    const stripped = extractPreloadScannableText([
      '<branch_seed_context>[User]: use generate_app please</branch_seed_context>',
      '<session_transfer_summary>earlier render_ui work</session_transfer_summary>',
      '<native_skill_discovery>[{"alias":"polo-create-app","description":"cards (render_ui) and apps (generate_app)"}]</native_skill_discovery>',
      '<skill_catalog>render_ui lives here</skill_catalog>',
      formatActiveToolsHint([`${PREFIX}render_ui`, `${PREFIX}generate_app`]),
      '<conversation_recovery>[Assistant]: generate_app was built</conversation_recovery>',
      '<session_recovery_context>render_ui again</session_recovery_context>',
      '你好',
    ].join('\n\n'));
    expect(stripped).not.toContain('render_ui');
    expect(stripped).not.toContain('generate_app');
    expect(stripped).toContain('你好');
  });

  it('a discovery block advertising render_ui/generate_app never preloads on "你好" — explicit user text still does', () => {
    // The REAL bundled polo-create-app description names both tools; any
    // message carrying the discovery block used to false-positive.
    const discoveryBlock = '<native_skill_discovery>\n'
      + '[{"alias":"polo-create-app","description":"when to use UI cards (render_ui) versus a self-contained HTML app (generate_app)"}]\n'
      + '</native_skill_discovery>';
    const assembled = `${discoveryBlock}\n\n你好`;

    // Proof the raw assembled message WOULD preload (the bug being fixed):
    expect(extractMentionedSessionTools([assembled], MENTION_CATALOG))
      .toEqual([`${PREFIX}render_ui`, `${PREFIX}generate_app`]);
    // The fix: strip before scanning → no preload.
    expect(extractMentionedSessionTools([extractPreloadScannableText(assembled)], MENTION_CATALOG))
      .toEqual([]);

    // A genuine user mention still preloads exactly the named tool.
    expect(extractMentionedSessionTools([extractPreloadScannableText('用 render_ui 画一张卡片')], MENTION_CATALOG))
      .toEqual([`${PREFIX}render_ui`]);
    // Branch-seed replay of past transcript never preloads either.
    expect(extractMentionedSessionTools(
      [extractPreloadScannableText('<branch_seed_context>[Assistant]: built with generate_app</branch_seed_context>\n\n你好')],
      MENTION_CATALOG,
    )).toEqual([]);
  });

  it('real BaseAgent.chat assembly: scan texts carry only the user text, never the discovery block', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'pi-mention-preload-ws-'));
    const savedAssetsRoot = getBundledAssetsRoot();
    try {
      setBundledAssetsRoot(ASSETS);
      const agent = new TestAgent(enterpriseConfig(workspaceRoot));
      const turn = agent.chat('你好');
      try {
        await turn.next();
        const call = agent.chatCalls[0]!;
        // The assembled model input DOES carry the discovery block whose
        // bundled polo-create-app description names render_ui / generate_app…
        expect(call.message).toContain('<native_skill_discovery>');
        expect(call.message).toContain('render_ui');
        expect(call.message).toContain('你好');
        // …but the explicit scan texts carry exactly the user text.
        expect(call.options?.mentionScanTexts).toEqual(['你好']);
        // Old behavior (scanning the assembled message) would preload both
        // tools on a bare greeting; the fix must not:
        expect(extractMentionedSessionTools(call.options!.mentionScanTexts!, MENTION_CATALOG)).toEqual([]);
        expect(extractMentionedSessionTools([call.message], MENTION_CATALOG))
          .toEqual([`${PREFIX}render_ui`, `${PREFIX}generate_app`]);
      } finally {
        await turn.return(undefined as never);
      }

      // An explicit user mention rides the scan texts verbatim → preloads.
      const agent2 = new TestAgent(enterpriseConfig(workspaceRoot));
      const turn2 = agent2.chat('用 render_ui 画一张卡片');
      try {
        await turn2.next();
        const call2 = agent2.chatCalls[0]!;
        expect(call2.options?.mentionScanTexts).toEqual(['用 render_ui 画一张卡片']);
        expect(extractMentionedSessionTools(call2.options!.mentionScanTexts!, MENTION_CATALOG))
          .toEqual([`${PREFIX}render_ui`]);
      } finally {
        await turn2.return(undefined as never);
      }
    } finally {
      canvasEnabled = true;
      inlineEnabled = true;
      invalidateSkillsCache();
      if (savedAssetsRoot === undefined) clearBundledAssetsRoot();
      else setBundledAssetsRoot(savedAssetsRoot);
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
});
