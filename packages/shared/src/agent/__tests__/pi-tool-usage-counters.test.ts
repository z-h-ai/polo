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
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
): PiAgentType {
  const config = createMockBackendConfig({
    provider: 'pi' as any,
    isHeadless: true,
    workspace: createMockWorkspace({ rootPath: '/tmp/pi-tool-usage-test' }),
    ...(sessionDir ? { sessionDir } : {}),
    session: {
      id: sessionId,
      workspaceRootPath: '/tmp/pi-tool-usage-test',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    } as any,
  });
  const agent = new PiAgent(config) as PiAgentType;
  // Same stubbing contract as the dispatcher/on-demand suites: every
  // consumer (defs build, exposure mode, counter mode field) reads these
  // instance methods.
  (agent as unknown as { isOnDemandContextActive: () => boolean }).isOnDemandContextActive =
    () => onDemandActive;
  (agent as unknown as { isUseToolDispatcherActive: () => boolean }).isUseToolDispatcherActive =
    () => dispatcherActive;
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

  it('chatImpl wiring: the catalog block and the exposure counter share ONE getOnDemandCatalogTools() snapshot', () => {
    // The chatImpl-side wiring is a two-line hand-off; pin it at the source
    // (same convention as pi-on-demand-tools assembly-order assertions).
    expect(PI_AGENT_SOURCE).toContain('const catalogTools = this.getOnDemandCatalogTools();');
    expect(PI_AGENT_SOURCE).toContain('onDemandCatalogBlock = buildToolCatalog(\n          catalogTools,');
    expect(PI_AGENT_SOURCE).toContain('this.recordCatalogExposure(onDemandCatalogBlock, catalogTools);');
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
