/**
 * POO-349 U2b — Pi on-demand tool loading host logic.
 *
 * Covers: mention preloading, Pi API resolution + interceptor support
 * gating, session-tool registration drift (switch toggle / model change),
 * per-request activation isolation, CTX-05 self-healing (success promotes,
 * failure/permission-block never promotes), eligibility revocation and
 * compaction persistence of the loaded set, permission-mode allowlisting of
 * load_tools, and the Claude zero-impact contract.
 *
 * No real network, no real subprocess: the agent is constructed from the
 * shared mock config and its private surface is exercised directly (the same
 * approach pi-question-tool-switching.test.ts uses).
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMockBackendConfig, createMockWorkspace } from './test-utils.ts';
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

const { PiAgent, resolvePiModelApi, extractMentionedSessionTools } = await import('../pi-agent.ts');
type PiAgentType = import('../pi-agent.ts').PiAgent;

const PI_AGENT_SOURCE = readFileSync(join(import.meta.dir, '..', 'pi-agent.ts'), 'utf-8');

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
    expect(PI_AGENT_SOURCE).toContain('extractMentionedSessionTools([message], catalogBareNames)');
    expect(PI_AGENT_SOURCE).toContain('...(promptActiveSessionTools ? { activeSessionTools: promptActiveSessionTools } : {})');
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

  it('the instance gate combines switch + supported API', () => {
    // makeAgent patches isOnDemandContextActive itself; the real wiring is
    // covered by the composition: getContextOnDemandEnabled() &&
    // isPiApiSupportedByInterceptor(resolveCurrentPiModelApi()). Assert the
    // source keeps both conjuncts wired.
    expect(PI_AGENT_SOURCE).toContain('getContextOnDemandEnabled()');
    expect(PI_AGENT_SOURCE).toMatch(/isOnDemandContextActive\(\): boolean \{\s*\n\s*return getContextOnDemandEnabled\(\)\s*\n\s*&& isPiApiSupportedByInterceptor\(this\.resolveCurrentPiModelApi\(\)\);/);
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
