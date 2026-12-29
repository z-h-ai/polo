/**
 * POO-590 — session tool usage counters: exposure / load / call.
 *
 * TU-01 exposure: one event per tool ACTUALLY in the per-turn <tool_catalog>
 * (native AND dispatcher), full field set, resident three never appear.
 * TU-02 load: load_tools SUCCESSFUL delivery only — native counts
 * newlyActivated, dispatcher counts the markSchemaDelivered(loaded) list,
 * alreadyActive never counts, use_tool produces the INNER tool's call event
 * instead of any load.
 * TU-03 failure semantics: every event rides the injectable sink; the
 * production sink appends one JSONL line to <sessionDir>/tool-usage.jsonl
 * (delegate-log precedent); a THROWING sink never breaks the session's main
 * path; the use_tool Zod gate records 'invalid_request' without executing.
 *
 * No real network, no real subprocess: the agent is constructed from the
 * shared mock config and its private surface is exercised directly (same
 * harness as pi-use-tool-dispatcher.test.ts / pi-on-demand-tools.test.ts;
 * temp-dir file writes follow session-tool-arg-diagnostics.test.ts).
 * LOCAL-ONLY counters by plan hard boundary: nothing here touches any
 * outbound channel.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMockBackendConfig, createMockWorkspace } from './test-utils.ts';
import { buildToolCatalog, USE_TOOL_TOOL_NAME_PREFIXED } from '@polo-ai/session-tools-core';
import type { ToolUsageEvent, ToolUsageSink } from '../tool-usage-log.ts';

const { PiAgent } = await import('../pi-agent.ts');
type PiAgentType = import('../pi-agent.ts').PiAgent;

const PREFIX = 'mcp__session__';
const USE_TOOL = USE_TOOL_TOOL_NAME_PREFIXED;

const PI_AGENT_SOURCE = readFileSync(join(import.meta.dir, '..', 'pi-agent.ts'), 'utf-8');
const SINK_SOURCE = readFileSync(join(import.meta.dir, '..', 'tool-usage-log.ts'), 'utf-8');

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Recorder {
  events: ToolUsageEvent[];
  sink: ToolUsageSink;
}

function makeRecorder(): Recorder {
  const events: ToolUsageEvent[] = [];
  return {
    events,
    sink: {
      record: (event: ToolUsageEvent) => {
        events.push(event);
      },
    },
  };
}

/** Swap the production JSONL sink for the recorder (the TU-03 seam). */
function installSink(agent: PiAgentType, sink: ToolUsageSink): void {
  (agent as unknown as { toolUsageSink: ToolUsageSink }).toolUsageSink = sink;
}

function makeAgent(
  sessionId: string,
  onDemandActive: boolean,
  dispatcherActive: boolean = onDemandActive,
  sessionDir?: string,
  ownerToken?: string,
): PiAgentType {
  const config = createMockBackendConfig({
    provider: 'pi' as any,
    isHeadless: true,
    workspace: createMockWorkspace({ rootPath: '/tmp/pi-tool-usage-test' }),
    ...(sessionDir ? { sessionDir } : {}),
    ...(ownerToken ? { sessionCallbackOwnerToken: ownerToken } : {}),
    session: {
      id: sessionId,
      workspaceRootPath: '/tmp/pi-tool-usage-test',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    } as any,
  });
  const agent = new PiAgent(config) as PiAgentType;
  // P1-1 (POO-590 review): the production counter resolves the mode through
  // resolveCurrentOnDemandMode() ONCE per event/turn — so the harness pins
  // THAT single seam. The derived gates (isOnDemandContextActive /
  // isUseToolDispatcherActive) stay real methods over it, keeping every
  // consumer (defs build, chatImpl gate, counter mode field) on ONE value.
  const mode: 'off' | 'native' | 'dispatcher' = !onDemandActive
    ? 'off'
    : dispatcherActive ? 'dispatcher' : 'native';
  (agent as unknown as { resolveCurrentOnDemandMode: () => 'off' | 'native' | 'dispatcher' })
    .resolveCurrentOnDemandMode = () => mode;
  return agent;
}

function sendLog(agent: PiAgentType): Array<Record<string, unknown>> {
  const log: Array<Record<string, unknown>> = [];
  (agent as unknown as { send: (cmd: unknown) => void }).send = (cmd: unknown) => {
    log.push(cmd as Record<string, unknown>);
  };
  return log;
}

function makeExecute(agent: PiAgentType) {
  return (agent as unknown as {
    handleToolExecuteRequest: (r: { requestId: string; canonicalTurnId?: string; toolName: string; args: Record<string, unknown>; toolCallId?: string }) => Promise<void>;
  }).handleToolExecuteRequest.bind(agent) as (
    r: { requestId: string; canonicalTurnId?: string; toolName: string; args: Record<string, unknown>; toolCallId?: string },
  ) => Promise<void>;
}

function getLoaded(agent: PiAgentType): string[] {
  return (agent as unknown as { _loadedSessionTools: string[] })._loadedSessionTools;
}

interface OnDemandView {
  onDemandTools: {
    activateTools: (n: readonly string[]) => { newlyActivated: string[]; alreadyActive: string[] };
    markSchemaDelivered?: (n: readonly string[]) => void;
  };
}

/** Bind the request-local on-demand wrapper (same as pi-on-demand-tools). */
function wrapOnDemand(agent: PiAgentType): (
  base: unknown,
  collector: { newlyActivated: string[] } | undefined,
) => OnDemandView {
  return (agent as unknown as {
    wrapContextForOnDemand: (base: unknown, collector: { newlyActivated: string[] } | undefined) => OnDemandView;
  }).wrapContextForOnDemand.bind(agent);
}

function recordCatalogExposure(agent: PiAgentType, block: string, tools: ReadonlyArray<{ name: string }>): void {
  (agent as unknown as {
    recordCatalogExposure: (block: string, tools: ReadonlyArray<{ name: string }>) => void;
  }).recordCatalogExposure(block, tools);
}

function getOnDemandCatalogTools(agent: PiAgentType): Array<{ name: string; description: string }> {
  return (agent as unknown as { getOnDemandCatalogTools: () => Array<{ name: string; description: string }> })
    .getOnDemandCatalogTools();
}

const SESSION_INFO_CTX = {
  getSessionInfo: () => ({ id: 's', name: 'n', labels: [], status: 'active', permissionMode: 'ask', createdAt: 0, isActive: true }),
};

/** The production sink appends ASYNC (delegate-log precedent) — wait for it. */
async function waitForFileLineCount(path: string, expectedLines: number): Promise<string[]> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (existsSync(path)) {
      const lines = readFileSync(path, 'utf8').split('\n').filter(l => l.length > 0);
      if (lines.length >= expectedLines) return lines;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(l => l.length > 0) : [];
}

/** Poll an async-settled condition (the sink's append failure lands on a microtask/next tick). */
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/**
 * The bare tool names of the `- <name>:` lines inside the system prompt's
 * <tool_catalog> block — the same lines the exposure counter must mirror.
 */
function catalogLineNames(systemPrompt: string): string[] {
  const block = systemPrompt.match(/<tool_catalog>([\s\S]*?)<\/tool_catalog>/);
  if (!block) return [];
  return [...block[1]!.matchAll(/^- (.+?):/gm)].map(m => m[1]!);
}

// ---------------------------------------------------------------------------
// TU-01 — exposure
// ---------------------------------------------------------------------------

describe('TU-01: exposure counts what actually appears in the catalog', () => {
  it('native: one exposure event per catalog tool, full field set', () => {
    const agent = makeAgent('poo590-tu01-native', true, false);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);

    recordCatalogExposure(
      agent,
      buildToolCatalog([{ name: 'render_ui', description: 'Render UI.' }, { name: 'transform_data', description: 'Transform data.' }]),
      [{ name: 'render_ui' }, { name: 'transform_data' }],
    );

    expect(recorder.events).toHaveLength(2);
    expect(recorder.events.map(e => e.tool).sort()).toEqual(['render_ui', 'transform_data']);
    for (const event of recorder.events) {
      expect(event.kind).toBe('exposure');
      expect(event.outcome).toBe('ok');
      expect(event.sessionId).toBe('poo590-tu01-native');
      expect(event.model).toBe('test-model');
      expect(event.onDemandMode).toBe('native');
      expect(event.backend).toBe('pi');
      expect(typeof event.ts).toBe('number');
      // Bare names only — never the prefixed registration name.
      expect(event.tool.startsWith(PREFIX)).toBe(false);
    }
    agent.destroy();
  });

  it('dispatcher: same counting, onDemandMode dispatcher', () => {
    const agent = makeAgent('poo590-tu01-dispatcher', true, true);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);

    recordCatalogExposure(agent, '<tool_catalog>…</tool_catalog>', [{ name: 'render_ui' }]);

    expect(recorder.events).toHaveLength(1);
    expect(recorder.events[0]).toMatchObject({
      kind: 'exposure',
      tool: 'render_ui',
      outcome: 'ok',
      sessionId: 'poo590-tu01-dispatcher',
      onDemandMode: 'dispatcher',
      backend: 'pi',
    });
    agent.destroy();
  });

  it('every send counts: loaded tools stay exposed, replays count again', () => {
    const agent = makeAgent('poo590-tu01-replay', true, false);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);
    const block = buildToolCatalog([{ name: 'render_ui', description: 'Render UI.' }]);
    const tools = [{ name: 'render_ui' }];

    recordCatalogExposure(agent, block, tools);
    recordCatalogExposure(agent, block, tools);

    expect(recorder.events).toHaveLength(2);
    expect(recorder.events.every(e => e.kind === 'exposure' && e.tool === 'render_ui')).toBe(true);
    agent.destroy();
  });

  it('empty catalog block (no on-demand tools this turn) contributes nothing', () => {
    const agent = makeAgent('poo590-tu01-empty', true, false);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);

    recordCatalogExposure(agent, '', [{ name: 'render_ui' }]);

    expect(recorder.events).toEqual([]);
    agent.destroy();
  });

  it('resident three (load_tools / use_tool / request_user_input) never enter the exposure set', () => {
    const agent = makeAgent('poo590-tu01-residents', true, false);
    // render_ui needs the per-turn capability bit to be eligible at all.
    (agent as unknown as { allowRenderUi: boolean }).allowRenderUi = true;

    const catalogTools = getOnDemandCatalogTools(agent);
    const names = catalogTools.map(t => t.name);
    expect(names).toContain('render_ui');
    expect(names).not.toContain('load_tools');
    expect(names).not.toContain('use_tool');
    expect(names).not.toContain('request_user_input');

    // The counted set IS the catalog content: what buildToolCatalog renders
    // from this set is byte-identical to what the system prompt carries.
    const block = buildToolCatalog(catalogTools);
    expect(block).toContain('- render_ui:');
    expect(block).not.toContain('- load_tools:');
    expect(block).not.toContain('- use_tool:');
    expect(block).not.toContain('- request_user_input:');
    agent.destroy();
  });

  it('P1-1: the exposure loop resolves the mode ONCE per turn, not once per event', () => {
    // The perf defect this pins: the mode resolution re-reads the on-disk
    // config per call — the old shape resolved TWICE per EVENT (a 60-tool
    // catalog = 120 sync disk reads per turn). Now: exactly ONE resolution
    // for the whole catalog, passed down pre-resolved.
    const agent = makeAgent('poo590-p11-once', true, false);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);
    let resolutions = 0;
    (agent as unknown as { resolveCurrentOnDemandMode: () => 'native' }).resolveCurrentOnDemandMode = () => {
      resolutions++;
      return 'native';
    };
    const tools = Array.from({ length: 60 }, (_, i) => ({ name: `tool_${i}` }));
    recordCatalogExposure(
      agent,
      buildToolCatalog(tools.map(t => ({ name: t.name, description: 'd' }))),
      tools,
    );

    expect(recorder.events).toHaveLength(60);
    expect(resolutions).toBe(1);
    agent.destroy();
  });

  it('chatImpl wiring: the catalog block and the exposure counter share ONE tool snapshot (P3-7: derived from the turn eligibleDefs, no second build)', () => {
    // The chatImpl-side wiring is a two-line hand-off; pin it at the source
    // (same convention as pi-on-demand-tools assembly-order assertions).
    // P3-7 (POO-590 review): the catalog is derived from the SAME
    // eligibleDefs snapshot the header/mention scan already built — the old
    // second this.buildSessionToolDefs() inside getOnDemandCatalogTools() is
    // gone (defect shape asserted absent, not just the new line present).
    expect(PI_AGENT_SOURCE).toContain('const catalogTools = PiAgent.catalogToolsFromEligibleDefs(eligibleDefs);');
    expect(PI_AGENT_SOURCE).not.toContain('const catalogTools = this.getOnDemandCatalogTools();');
    expect(PI_AGENT_SOURCE).toContain('onDemandCatalogBlock = buildToolCatalog(\n          catalogTools,');
    expect(PI_AGENT_SOURCE).toContain('this.recordCatalogExposure(onDemandCatalogBlock, catalogTools);');
  });

  it('BEHAVIOR (P1-2): a real agent.chat() send exposes exactly the sent <tool_catalog> line set; the next send counts again', async () => {
    // Full chatImpl wiring (the hand-rolled recordCatalogExposure calls above
    // never exercise it): BaseAgent.chat → chatImpl assembly → the prompt
    // send. send is stubbed (no subprocess); the first yielded event is the
    // prompt_dispatched the chatImpl enqueues right AFTER the send, so one
    // next() proves the assembly — and the exposure inside it — ran.
    const agent = makeAgent('poo590-chat-pin', true, false, undefined, 'poo590-chat-owner');
    (agent as unknown as { allowRenderUi: boolean }).allowRenderUi = true;
    (agent as unknown as { ensureSubprocess: () => Promise<void> }).ensureSubprocess = async () => undefined;
    const sent = sendLog(agent);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);

    const sentSystemPrompts: string[] = [];
    const runTurn = async (userText: string): Promise<void> => {
      const turn = agent.chat(userText);
      try {
        const first = await turn.next();
        expect(first.done).toBe(false);
        expect((first.value as { type?: string }).type).toBe('prompt_dispatched');
        const prompt = sent.filter(m => m.type === 'prompt').at(-1);
        expect(prompt).toBeDefined();
        sentSystemPrompts.push(prompt!.systemPrompt as string);
      } finally {
        await turn.return(undefined as never);
      }
    };

    await runTurn('你好');
    const firstCatalog = catalogLineNames(sentSystemPrompts[0]!);
    expect(firstCatalog.length).toBeGreaterThan(0);
    expect(firstCatalog).toContain('render_ui');
    expect(firstCatalog).not.toContain('load_tools');
    expect(firstCatalog).not.toContain('request_user_input');
    const firstExposure = recorder.events.filter(e => e.kind === 'exposure');
    // The counted set IS the sent catalog's `- <name>:` line set — no more, no less.
    expect(firstExposure.map(e => e.tool).sort()).toEqual([...firstCatalog].sort());
    expect(firstExposure.every(e => e.onDemandMode === 'native' && e.outcome === 'ok')).toBe(true);
    // The resident three are registered but never exposed (absent from the
    // catalog above → absent from the events).
    expect(recorder.events.some(e => ['load_tools', 'use_tool', 'request_user_input'].includes(e.tool))).toBe(false);

    // A SECOND send on the SAME agent: same eligibility → same catalog, and
    // every tool is exposed AGAIN (replays/re-entries each count).
    await runTurn('第二轮');
    expect(catalogLineNames(sentSystemPrompts[1]!)).toEqual(firstCatalog);
    const exposureAfterSecond = recorder.events.filter(e => e.kind === 'exposure');
    expect(exposureAfterSecond.length).toBe(firstExposure.length * 2);
    expect(recorder.events.every(e => e.kind === 'exposure')).toBe(true);
    agent.destroy();
  });
});

// ---------------------------------------------------------------------------
// TU-02 — load
// ---------------------------------------------------------------------------

describe('TU-02: load counts successful delivery only', () => {
  it('native: one load event per newlyActivated tool; alreadyActive NOT counted', () => {
    const agent = makeAgent('poo590-tu02-native', true, false);
    (agent as unknown as { allowRenderUi: boolean }).allowRenderUi = true;
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = {
      sessionId: 's', workspacePath: '/w', sourcesPath: '', skillsPath: '',
    };
    const wrap = wrapOnDemand(agent);

    const collectorA = { newlyActivated: [] as string[] };
    const ctxA = wrap((agent as unknown as { _sessionToolContext: unknown })._sessionToolContext, collectorA);
    expect(ctxA.onDemandTools.activateTools(['transform_data', 'render_ui']))
      .toEqual({ newlyActivated: ['transform_data', 'render_ui'], alreadyActive: [] });
    expect(recorder.events.map(e => `${e.kind}:${e.tool}`)).toEqual(['load:transform_data', 'load:render_ui']);
    expect(recorder.events.every(e => e.outcome === 'ok' && e.onDemandMode === 'native')).toBe(true);

    // Second delivery of an already-active name: no event.
    const collectorB = { newlyActivated: [] as string[] };
    const ctxB = wrap((agent as unknown as { _sessionToolContext: unknown })._sessionToolContext, collectorB);
    expect(ctxB.onDemandTools.activateTools(['transform_data']))
      .toEqual({ newlyActivated: [], alreadyActive: ['transform_data'] });
    expect(recorder.events).toHaveLength(2);
    agent.destroy();
  });

  it('dispatcher: one load event per delivered schema (markSchemaDelivered loaded list)', () => {
    const agent = makeAgent('poo590-tu02-dispatcher', true, true);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = {
      sessionId: 's', workspacePath: '/w', sourcesPath: '', skillsPath: '',
    };
    const wrap = wrapOnDemand(agent);

    const ctx = wrap((agent as unknown as { _sessionToolContext: unknown })._sessionToolContext, undefined);
    // The load_tools handler calls markSchemaDelivered with exactly the
    // `loaded` list it delivered — one event per delivered tool.
    ctx.onDemandTools.markSchemaDelivered!(['render_ui', 'transform_data']);
    // A repeated delivery is a fresh load_tools delivery in dispatcher mode
    // (schemas ride per-turn blocks) — each DELIVERED list entry counts once.
    ctx.onDemandTools.markSchemaDelivered!(['transform_data']);

    expect(recorder.events.map(e => `${e.kind}:${e.tool}`)).toEqual([
      'load:render_ui',
      'load:transform_data',
      'load:transform_data',
    ]);
    expect(recorder.events.every(e => e.outcome === 'ok' && e.onDemandMode === 'dispatcher')).toBe(true);
    // Dispatcher delivery never touches the header set.
    expect(getLoaded(agent)).toEqual([]);
    agent.destroy();
  });

  it('use_tool dispatch produces the INNER tool call event, not a load', async () => {
    const agent = makeAgent('poo590-tu02-use-tool', true, true);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);
    const sent = sendLog(agent);
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = SESSION_INFO_CTX;

    await makeExecute(agent)({ requestId: 'tu02ut', toolName: USE_TOOL, args: { name: 'get_session_info', arguments: { sessionId: 's1' } } });

    const msg = sent.find(m => m.requestId === 'tu02ut');
    expect((msg!.result as { isError: boolean }).isError).toBe(false);
    expect(recorder.events).toHaveLength(1);
    expect(recorder.events[0]).toMatchObject({
      kind: 'call',
      tool: 'get_session_info',
      outcome: 'ok',
      onDemandMode: 'dispatcher',
    });
    expect(recorder.events.some(e => e.kind === 'load')).toBe(false);
    agent.destroy();
  });
});

// ---------------------------------------------------------------------------
// TU-03 — failure semantics
// ---------------------------------------------------------------------------

describe('TU-03: sink is injectable and must never break the main path', () => {
  it('production sink appends one JSONL line per event to <sessionDir>/tool-usage.jsonl', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'polo-tool-usage-'));
    tempDirs.push(dir);
    const agent = makeAgent('poo590-tu03-file', true, false, dir);
    const logPath = join(dir, 'tool-usage.jsonl');

    recordCatalogExposure(agent, buildToolCatalog([{ name: 'render_ui', description: 'Render UI.' }]), [{ name: 'render_ui' }]);
    recordCatalogExposure(agent, buildToolCatalog([{ name: 'render_ui', description: 'Render UI.' }]), [{ name: 'render_ui' }]);

    const lines = await waitForFileLineCount(logPath, 2);
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(first).toMatchObject({
      kind: 'exposure',
      tool: 'render_ui',
      outcome: 'ok',
      sessionId: 'poo590-tu03-file',
      onDemandMode: 'native',
      backend: 'pi',
    });
    expect(typeof first.ts).toBe('number');
    agent.destroy();
  });

  it('no session directory → the sink skips silently', () => {
    const agent = makeAgent('poo590-tu03-nodir', true, false);
    (agent as unknown as { resolveSessionDir: () => string | undefined }).resolveSessionDir = () => undefined;

    expect(() =>
      recordCatalogExposure(agent, buildToolCatalog([{ name: 'render_ui', description: 'Render UI.' }]), [{ name: 'render_ui' }]),
    ).not.toThrow();
    agent.destroy();
  });

  it('a throwing sink never breaks the session main path (call still succeeds)', async () => {
    const agent = makeAgent('poo590-tu03-throw', true, true);
    const sent = sendLog(agent);
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = SESSION_INFO_CTX;
    installSink(agent, {
      record: () => {
        throw new Error('boom — sink storage failure');
      },
    });

    await makeExecute(agent)({ requestId: 'tu03throw', toolName: USE_TOOL, args: { name: 'get_session_info' } });

    const msg = sent.find(m => m.requestId === 'tu03throw');
    expect((msg!.result as { isError: boolean }).isError).toBe(false);
    // The real get_session_info payload came back — the throwing sink did not
    // degrade the tool result.
    const payload = JSON.parse((msg!.result as { content: string }).content) as { isActive?: boolean };
    expect(payload.isActive).toBe(true);

    // The agent keeps counting: a healthy sink installed afterwards receives
    // the next event.
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);
    await makeExecute(agent)({ requestId: 'tu03after', toolName: USE_TOOL, args: { name: 'get_session_info' } });
    expect(recorder.events.map(e => `${e.kind}:${e.tool}:${e.outcome}`)).toEqual(['call:get_session_info:ok']);
    agent.destroy();
  });

  it('use_tool Zod gate rejection records invalid_request WITHOUT executing the inner tool', async () => {
    const agent = makeAgent('poo590-tu03-zod', true, true);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);
    const sent = sendLog(agent);
    const executeCalls: Array<string> = [];
    (agent as unknown as { executeSessionTool: (...a: unknown[]) => Promise<{ content: string; isError: boolean }> })
      .executeSessionTool = async (...callArgs: unknown[]) => {
        executeCalls.push(callArgs[0] as string);
        return { content: 'should not happen', isError: false };
      };

    await makeExecute(agent)({
      requestId: 'tu03zod',
      toolName: USE_TOOL,
      args: { name: 'mermaid_validate', arguments: { wrong: 'shape' } },
    });

    const msg = sent.find(m => m.requestId === 'tu03zod');
    const result = msg!.result as { content: string; isError: boolean };
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Schema validation failed for mermaid_validate');
    // The retry hint is unchanged by the counter.
    expect(result.content).toContain('Retry with mcp__session__use_tool');
    // Exactly ONE event — the invalid_request; no ok/error call for the
    // never-executed inner tool.
    expect(executeCalls).toEqual([]);
    expect(recorder.events).toHaveLength(1);
    expect(recorder.events[0]).toMatchObject({
      kind: 'call',
      tool: 'mermaid_validate',
      outcome: 'invalid_request',
      onDemandMode: 'dispatcher',
      backend: 'pi',
    });
    agent.destroy();
  });

  it('hard boundary shape: events carry ONLY the whitelisted local-record fields', () => {
    const agent = makeAgent('poo590-tu03-shape', true, false);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);

    recordCatalogExposure(agent, '<tool_catalog>- render_ui: x</tool_catalog>', [{ name: 'render_ui' }]);

    // No args, no content, no timing/timing-sink fields, no event name that
    // any outbound channel would mirror — a plain local forensic record.
    expect(Object.keys(recorder.events[0]!).sort()).toEqual([
      'backend',
      'kind',
      'model',
      'onDemandMode',
      'outcome',
      'sessionId',
      'tool',
      'ts',
    ]);
    agent.destroy();
  });
});

// ---------------------------------------------------------------------------
// Review round — P1-3: outcome 'error' coverage
// ---------------------------------------------------------------------------

describe('call outcome: error paths (P1-3)', () => {
  it('a capability-gated rejection records outcome error (render_ui with the gate off)', async () => {
    const agent = makeAgent('poo590-p13-gate', true, false);
    // The mock default keeps the capability bit OFF — the runSessionToolExecution
    // gate branch answers an isError RESULT (the host-visible failure shape).
    (agent as unknown as { allowRenderUi: boolean }).allowRenderUi = false;
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);
    const sent = sendLog(agent);
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = SESSION_INFO_CTX;

    await makeExecute(agent)({ requestId: 'p13gate', toolName: `${PREFIX}render_ui`, args: {} });

    const msg = sent.find(m => m.requestId === 'p13gate');
    expect((msg!.result as { isError: boolean }).isError).toBe(true);
    expect((msg!.result as { content: string }).content).toContain('render_ui is not available');
    // The host-visible failure is counted — exactly ONE error call event.
    expect(recorder.events).toHaveLength(1);
    expect(recorder.events[0]).toMatchObject({
      kind: 'call',
      tool: 'render_ui',
      outcome: 'error',
      onDemandMode: 'native',
      backend: 'pi',
    });
    agent.destroy();
  });

  it('a throw escaping the inner execution records error and propagates the SAME error (main path unchanged)', async () => {
    const agent = makeAgent('poo590-p13-throw', true, false);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);
    const sentinel = new Error('host-visible failure escaping the inner body');
    const execute = (agent as unknown as {
      executeSessionTool: (n: string, a: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>;
    }).executeSessionTool.bind(agent) as (n: string, a: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>;
    (agent as unknown as { runSessionToolExecution: (...a: unknown[]) => Promise<never> })
      .runSessionToolExecution = async () => {
      throw sentinel;
    };

    // The error propagates UNCHANGED — the SAME instance, unrewrapped, so the
    // caller (tool_execute_response catch / delegate proxy) sees exactly what
    // the inner body threw.
    let caught: unknown = null;
    try {
      await execute('get_session_info', {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(sentinel);
    expect(recorder.events).toHaveLength(1);
    expect(recorder.events[0]).toMatchObject({ kind: 'call', tool: 'get_session_info', outcome: 'error' });

    // Main path unchanged: with a healthy inner body the SAME entry records
    // ok again — the throwing path left no stuck state.
    (agent as unknown as { runSessionToolExecution: (...a: unknown[]) => Promise<{ content: string; isError: boolean }> })
      .runSessionToolExecution = async () => ({ content: '{"isActive":true}', isError: false });
    await execute('get_session_info', {});
    expect(recorder.events).toHaveLength(2);
    expect(recorder.events[1]).toMatchObject({ kind: 'call', tool: 'get_session_info', outcome: 'ok' });
    agent.destroy();
  });
});

// ---------------------------------------------------------------------------
// Review round — P2-6: call attribution
// ---------------------------------------------------------------------------

describe('call attribution (P2-6)', () => {
  it('a delegate proxy call is attributed to the proxy target BARE name', async () => {
    const agent = makeAgent('poo590-p26-delegate', true, false);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = SESSION_INFO_CTX;

    const result = await agent.executeDelegateProxyTool('get_session_info', { sessionId: 's1' });
    expect(result.isError).toBe(false);
    expect(recorder.events).toHaveLength(1);
    expect(recorder.events[0]).toMatchObject({
      kind: 'call',
      tool: 'get_session_info',
      outcome: 'ok',
      onDemandMode: 'native',
    });
    // The funnel groups by bare name — never the prefixed registration name.
    expect(recorder.events[0]!.tool.startsWith(PREFIX)).toBe(false);
    agent.destroy();
  });

  it('an off session still records direct calls — onDemandMode off', async () => {
    const agent = makeAgent('poo590-p26-off', false, false);
    const recorder = makeRecorder();
    installSink(agent, recorder.sink);
    const sent = sendLog(agent);
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = SESSION_INFO_CTX;

    await makeExecute(agent)({ requestId: 'p26off', toolName: `${PREFIX}get_session_info`, args: { sessionId: 's1' } });

    const msg = sent.find(m => m.requestId === 'p26off');
    expect((msg!.result as { isError: boolean }).isError).toBe(false);
    // Off sessions have no exposure (no catalog) but their CALLS still count,
    // with the mode field explicitly 'off' so the funnel stays groupable.
    expect(recorder.events).toHaveLength(1);
    expect(recorder.events[0]).toMatchObject({
      kind: 'call',
      tool: 'get_session_info',
      outcome: 'ok',
      onDemandMode: 'off',
      backend: 'pi',
    });
    agent.destroy();
  });
});

// ---------------------------------------------------------------------------
// Review round — P2-5: write failures warn locally, once per reason
// ---------------------------------------------------------------------------

describe('write-failure warn-once (P2-5)', () => {
  it('a throwing sink warns ONCE through the local onDebug channel and never breaks the main path', async () => {
    const agent = makeAgent('poo590-p25-sync', true, false);
    const warnings: string[] = [];
    (agent as unknown as { onDebug: ((m: string) => void) | null }).onDebug = (m) => warnings.push(m);
    installSink(agent, {
      record: () => {
        throw new Error('boom — disk full');
      },
    });

    recordCatalogExposure(agent, '<tool_catalog>- render_ui: x</tool_catalog>', [{ name: 'render_ui' }]);
    recordCatalogExposure(agent, '<tool_catalog>- transform_data: x</tool_catalog>', [{ name: 'transform_data' }]);

    // Two failing events, ONE warning — same reason (same sink contract), deduped.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('disk full');
    expect(warnings[0]).toContain('tool-usage log');
    agent.destroy();
  });

  it('the production sink warns once per distinct reason when appendFile fails (unwritable target)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'polo-tool-usage-warn-'));
    tempDirs.push(dir);
    // A FILE sitting where the session dir should be → appendFile fails with
    // ENOTDIR on every event, same reason every time.
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a directory');
    const agent = makeAgent('poo590-p25-async', true, false);
    (agent as unknown as { resolveSessionDir: () => string | undefined }).resolveSessionDir = () => blocker;
    const warnings: string[] = [];
    (agent as unknown as { onDebug: ((m: string) => void) | null }).onDebug = (m) => warnings.push(m);

    recordCatalogExposure(agent, '<tool_catalog>- render_ui: x</tool_catalog>', [{ name: 'render_ui' }]);
    recordCatalogExposure(agent, '<tool_catalog>- render_ui: x</tool_catalog>', [{ name: 'render_ui' }]);

    // The append failure is async — wait for the first warn, give any
    // duplicate a chance to land, then pin the dedupe.
    await waitFor(() => warnings.length >= 1);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('write failed');
    agent.destroy();
  });

  it('hard boundary: the sink module imports ONLY node builtins — no diag-log, no outbound channel', () => {
    // The warn channel is the caller-injected onDebug (production: the
    // agent's sessionLog-family onDebug). The module itself cannot reach any
    // channel it was not handed: its ENTIRE import surface is the two node
    // builtins (appendFile + join) — any future outbound wiring would have
    // to add an import, and this pin goes red first.
    const imports = SINK_SOURCE.match(/^import .* from .*;/gm) ?? [];
    expect(imports).toHaveLength(2);
    expect(SINK_SOURCE).toContain("from 'node:fs/promises'");
    expect(SINK_SOURCE).toContain("from 'node:path'");
  });
});
