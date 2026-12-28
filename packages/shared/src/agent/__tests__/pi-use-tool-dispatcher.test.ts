/**
 * POO-356 Plan A Step 3a — use_tool dispatcher entry on the Pi agent.
 *
 * Covers the TWO INDEPENDENT permission-parity layers (Explore-mode
 * classification via mode-manager unwrap recursion; Ask-mode prompting with
 * the REAL inner tool name), the dispatcher execute path (gate fail-closed,
 * unwrap rejections, Zod self-healing without execution, capability-gate
 * reuse, no activeSessionTools / no header promotion), the resident handling
 * of the host catalog, and the PiEventAdapter surfacing the INNER tool to the
 * UI. Plus the Claude zero-impact contract.
 *
 * No real network, no real subprocess: the agent is constructed from the
 * shared mock config and its private surface is exercised directly (same
 * approach as pi-on-demand-tools.test.ts / pi-agent-pretool-labels.test.ts).
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createMockBackendConfig, createMockWorkspace } from './test-utils.ts';
import {
  getSessionToolDefs,
  getToolDefsAsJsonSchema,
  SESSION_TOOL_NAMES,
  USE_TOOL_TOOL_NAME,
  USE_TOOL_TOOL_NAME_PREFIXED,
} from '@polo-ai/session-tools-core';
import { shouldAllowToolInMode, setPermissionMode, READ_ONLY_PROBE, setPlanMode, } from '../mode-manager.ts';
import { PermissionManager } from '../core/permission-manager.ts';
import { PiEventAdapter } from '../backend/pi/event-adapter.ts';
import { toolMetadataStore } from '../../interceptor-common.ts';

const { PiAgent } = await import('../pi-agent.ts');
const { getSessionToolProxyDefs: getSharedProxyDefs } = await import('../backend/pi/session-tool-defs.ts');
type PiAgentType = import('../pi-agent.ts').PiAgent;

const PREFIX = 'mcp__session__';
const USE_TOOL = USE_TOOL_TOOL_NAME_PREFIXED;
const LOAD_TOOLS = `${PREFIX}load_tools`;

const PI_AGENT_SOURCE = readFileSync(join(import.meta.dir, '..', 'pi-agent.ts'), 'utf-8');

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeAgent(
  sessionId: string,
  onDemandActive: boolean,
  dispatcherActive: boolean = onDemandActive,
): PiAgentType {
  const config = createMockBackendConfig({
    provider: 'pi' as any,
    model: '',
    isHeadless: true,
    workspace: createMockWorkspace({ rootPath: '/tmp/pi-use-tool-test' }),
    session: {
      id: sessionId,
      workspaceRootPath: '/tmp/pi-use-tool-test',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    } as any,
  });
  const agent = new PiAgent(config) as PiAgentType;
  (agent as unknown as { isOnDemandContextActive: () => boolean }).isOnDemandContextActive =
    () => onDemandActive;
  // POO-356 review: the dispatcher gate is its OWN fail-closed switch (Step 3b
  // wires it to the 'dispatcher' delivery mode) — dispatcher test agents stub
  // it explicitly instead of relying on isOnDemandContextActive; DeepSeek
  // native on-demand agents pass false while the flow itself is active.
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

function getLoaded(agent: PiAgentType): string[] {
  return (agent as unknown as { _loadedSessionTools: string[] })._loadedSessionTools;
}

/** POO-357 Step 3b: canonical names whose inline schema was delivered this session. */
function getInlineDelivered(agent: PiAgentType): string[] {
  return (agent as unknown as { _inlineSchemaDeliveredTools: string[] })._inlineSchemaDeliveredTools;
}

/** POO-357 Step 3b: canonical names whose inline schema is still in the current context. */
function getEmittedSinceCompact(agent: PiAgentType): string[] {
  return (agent as unknown as { _inlineSchemaEmittedSinceCompact: string[] })._inlineSchemaEmittedSinceCompact;
}

function makeExecute(agent: PiAgentType) {
  return (agent as unknown as {
    handleToolExecuteRequest: (r: { requestId: string; canonicalTurnId?: string; toolName: string; args: Record<string, unknown>; toolCallId?: string }) => Promise<void>;
  }).handleToolExecuteRequest.bind(agent) as (
    r: { requestId: string; canonicalTurnId?: string; toolName: string; args: Record<string, unknown>; toolCallId?: string },
  ) => Promise<void>;
}

function makePreToolUse(agent: PiAgentType) {
  return (agent as unknown as {
    handlePreToolUseRequest: (r: { requestId: string; toolName: string; input: Record<string, unknown> }) => Promise<void>;
  }).handlePreToolUseRequest.bind(agent) as (
    r: { requestId: string; toolName: string; input: Record<string, unknown> },
  ) => Promise<void>;
}

// ---------------------------------------------------------------------------
// 1. Layer 1 — permission parity in mode-manager (Explore mode)
// ---------------------------------------------------------------------------

describe('Layer 1: Explore-mode parity for use_tool (mode-manager)', () => {
  it('blocks use_tool dispatching an Explore-blocked session tool (set_session_labels)', () => {
    const result = shouldAllowToolInMode(USE_TOOL, { name: 'set_session_labels', arguments: { labels: ['x'] } }, READ_ONLY_PROBE);
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toContain('Session configuration changes are blocked');
  });

  it('allows use_tool dispatching an Explore-allowed session tool (get_session_info)', () => {
    const result = shouldAllowToolInMode(USE_TOOL, { name: 'get_session_info' }, READ_ONLY_PROBE);
    expect(result.allowed).toBe(true);
  });

  it('parity holds tool-by-tool against the direct call (write blocked, read allowed, render_ui allowed)', () => {
    const viaDispatch = (name: string, args: Record<string, unknown>) =>
      shouldAllowToolInMode(USE_TOOL, { name, arguments: args }, READ_ONLY_PROBE);
    const direct = (name: string, args: Record<string, unknown>) =>
      shouldAllowToolInMode(`${PREFIX}${name}`, args, READ_ONLY_PROBE);

    for (const [name, args] of [
      ['set_session_labels', { labels: ['x'] }],
      ['set_session_status', { status: 'done' }],
      ['send_agent_message', { sessionId: 's', message: 'm' }],
      ['get_session_info', {}],
      ['list_sessions', {}],
      ['mermaid_validate', { code: 'graph LR; A-->B' }],
    ] as Array<[string, Record<string, unknown>]>) {
      expect(viaDispatch(name, args).allowed).toBe(direct(name, args).allowed);
    }
    // And the canonical render_ui classification (safeMode 'allow') flows through.
    expect(viaDispatch('render_ui', { components: [] }).allowed).toBe(true);
  });

  it('denies invalid unwraps: non-session inner names, stringified arguments, recursive dispatch', () => {
    // Native Pi tools are not dispatchable — Explore mode denies (fail closed).
    const bash = shouldAllowToolInMode(USE_TOOL, { name: 'Bash', arguments: { command: 'ls' } }, READ_ONLY_PROBE);
    expect(bash.allowed).toBe(false);

    const write = shouldAllowToolInMode(USE_TOOL, { name: 'Write', arguments: { file_path: '/tmp/x' } }, READ_ONLY_PROBE);
    expect(write.allowed).toBe(false);

    // Stringified arguments are rejected, never JSON.parse'd.
    const stringified = shouldAllowToolInMode(USE_TOOL, { name: 'get_session_info', arguments: '{}' }, READ_ONLY_PROBE);
    expect(stringified.allowed).toBe(false);
    if (!stringified.allowed) expect(stringified.reason).toContain('must be a JSON OBJECT');

    // Recursive dispatch (use_tool / load_tools) is rejected — and this is
    // what bounds the recursion: the inner name can never be use_tool again.
    for (const name of ['use_tool', 'load_tools', 'mcp__session__use_tool']) {
      const recursive = shouldAllowToolInMode(USE_TOOL, { name }, READ_ONLY_PROBE);
      expect(recursive.allowed).toBe(false);
      if (!recursive.allowed) expect(recursive.reason).toContain('Recursive dispatcher call rejected');
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Layer 2 — pre-tool-use pipeline substitution
// ---------------------------------------------------------------------------

describe('Layer 2: handlePreToolUseRequest unwraps the dispatch', () => {
  it('Ask mode prompts for the INNER mutating tool and the prompt carries the inner name', async () => {
    const sessionId = 'poo356-ask-inner';
    setPermissionMode(sessionId, 'ask');
    const agent = makeAgent(sessionId, true);
    const sent = sendLog(agent);
    (agent as unknown as { emitAutomationEvent: () => Promise<void> }).emitAutomationEvent = async () => {};

    let promptRequest: { toolName: string; command?: string; description?: string } | null = null;
    (agent as unknown as { onPermissionRequest: ((req: Record<string, unknown>) => void) | undefined }).onPermissionRequest =
      (req: Record<string, unknown>) => {
        promptRequest = req as { toolName: string; command?: string; description?: string };
        // Approve like the UI would.
        (agent as unknown as { respondToPermission: (id: string, allowed: boolean) => void })
          .respondToPermission(String(req.requestId), true);
      };

    await makePreToolUse(agent)({
      requestId: 'ask-1',
      toolName: USE_TOOL,
      input: { name: 'set_session_labels', arguments: { labels: ['acceptance-ok'] } },
    });

    // The Ask dialog saw the REAL inner tool, not the envelope.
    expect(promptRequest).not.toBeNull();
    expect(promptRequest!.toolName).toBe(`${PREFIX}set_session_labels`);
    expect(promptRequest!.command).toBe(`${PREFIX}set_session_labels`);
    // And after approval the dispatch is allowed to proceed to execution.
    const response = sent.find(m => m.requestId === 'ask-1');
    expect(response?.action).toBe('allow');
    agent.destroy();
  });

  it('Explore mode blocks the dispatch through the full pipeline (inner tool classification)', async () => {
    const sessionId = 'poo356-explore-block';
    // POO-565: the old Explore read-only mode is the plan overlay.
    setPermissionMode(sessionId, 'ask');
    setPlanMode(sessionId, true);
    const agent = makeAgent(sessionId, true);
    const sent = sendLog(agent);
    (agent as unknown as { emitAutomationEvent: () => Promise<void> }).emitAutomationEvent = async () => {};

    await makePreToolUse(agent)({
      requestId: 'explore-1',
      toolName: USE_TOOL,
      input: { name: 'set_session_labels', arguments: { labels: ['x'] } },
    });

    const response = sent.find(m => m.requestId === 'explore-1');
    expect(response?.type).toBe('pre_tool_use_response');
    expect(response?.action).toBe('block');
    expect(String(response?.reason)).toContain('Session configuration changes are blocked');
    agent.destroy();
  });

  it('an invalid unwrap is denied before any permission surface runs', async () => {
    const sessionId = 'poo356-invalid-unwrap';
    setPermissionMode(sessionId, 'allow-all');
    const agent = makeAgent(sessionId, true);
    const sent = sendLog(agent);
    const automationCalls: Array<Record<string, unknown>> = [];
    (agent as unknown as { emitAutomationEvent: (name: string, payload: Record<string, unknown>) => Promise<void> })
      .emitAutomationEvent = async (_name, payload) => {
        automationCalls.push(payload);
      };

    await makePreToolUse(agent)({
      requestId: 'invalid-1',
      toolName: USE_TOOL,
      input: { name: 'deploy_to_production' },
    });

    const response = sent.find(m => m.requestId === 'invalid-1');
    expect(response?.action).toBe('block');
    expect(String(response?.reason)).toContain('is not an available session tool here');
    // The PreToolUse automation never fired with a broken envelope.
    expect(automationCalls).toEqual([]);
    agent.destroy();
  });

  it('source wiring: automations, checks and prompts all evaluate the effective inner tool', () => {
    // The unwrap happens ONCE at the top; every downstream consumer reads the
    // effective name/input (never the raw envelope).
    expect(PI_AGENT_SOURCE).toContain('let effectiveToolName = toolName;');
    expect(PI_AGENT_SOURCE).toContain('tool_name: effectiveToolName');
    expect(PI_AGENT_SOURCE).toContain('tool_input: effectiveInput');
    expect(PI_AGENT_SOURCE).toContain('toolName: effectiveToolName,');
    expect(PI_AGENT_SOURCE.match(/toolName: effectiveToolName/g)!.length).toBeGreaterThanOrEqual(2); // prompt + both runPreToolUseChecks
    // A rewritten inner input travels back in the use_tool envelope.
    expect(PI_AGENT_SOURCE).toContain('rewrapDispatchedInput(response.input as Record<string, unknown>)');
  });
});

// ---------------------------------------------------------------------------
// 3. Execute path (handleToolExecuteRequest)
// ---------------------------------------------------------------------------

describe('use_tool execute path (dispatcher entry)', () => {
  it('is rejected when the on-demand flow is inactive (gate fail closed)', async () => {
    const agent = makeAgent('poo356-gate-off', false);
    const sent = sendLog(agent);
    await makeExecute(agent)({ requestId: 'g1', toolName: USE_TOOL, args: { name: 'get_session_info' } });
    const msg = sent.find(m => m.requestId === 'g1');
    expect((msg!.result as { isError: boolean }).isError).toBe(true);
    expect((msg!.result as { content: string }).content).toContain('the tool dispatcher is not active');
    expect(msg!.activeSessionTools).toBeUndefined();
    agent.destroy();
  });

  it('Zod failure returns the self-healing error + compact JSON schema WITHOUT executing', async () => {
    const agent = makeAgent('poo356-zod', true);
    const sent = sendLog(agent);
    const executeCalls: Array<[string, Record<string, unknown>]> = [];
    (agent as unknown as { executeSessionTool: (...a: unknown[]) => Promise<{ content: string; isError: boolean }> })
      .executeSessionTool = async (name: unknown, args: unknown) => {
        executeCalls.push([name as string, args as Record<string, unknown>]);
        return { content: 'should not happen', isError: false };
      };

    await makeExecute(agent)({
      requestId: 'z1',
      toolName: USE_TOOL,
      args: { name: 'mermaid_validate', arguments: { wrong: 'shape' } },
    });

    const msg = sent.find(m => m.requestId === 'z1');
    const result = msg!.result as { content: string; isError: boolean };
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Schema validation failed for mermaid_validate');
    expect(result.content).toContain('Retry with mcp__session__use_tool({"name":"mermaid_validate","arguments":{...}}) matching this schema:');
    expect(result.content).toContain('### mermaid_validate');
    expect(result.content).toContain('```json');
    // Single-line compact schema, as in the spike.
    const schemaLine = result.content.split('\n').find(l => l.startsWith('{"type"'));
    expect(schemaLine).toBeDefined();
    expect(schemaLine).not.toContain('\n');
    // The target tool was NOT executed.
    expect(executeCalls).toEqual([]);
    expect(msg!.activeSessionTools).toBeUndefined();
    agent.destroy();
  });

  it('success routes into executeSessionTool with the INNER name/args; no activeSessionTools; no header promotion', async () => {
    const agent = makeAgent('poo356-execute-ok', true);
    const sent = sendLog(agent);
    const executeCalls: Array<[string, Record<string, unknown>, unknown]> = [];
    (agent as unknown as { executeSessionTool: (...a: unknown[]) => Promise<{ content: string; isError: boolean }> })
      .executeSessionTool = async (...callArgs: unknown[]) => {
        executeCalls.push(callArgs as [string, Record<string, unknown>, unknown]);
        return { content: '{"status":"ok"}', isError: false };
      };

    await makeExecute(agent)({
      requestId: 'ok1',
      toolName: USE_TOOL,
      args: { name: 'mcp__session__get_session_info', arguments: { sessionId: 's1' } },
    });

    // The REAL executor received the inner identity (spy).
    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0]![0]).toBe('get_session_info');
    expect(executeCalls[0]![1]).toEqual({ sessionId: 's1' });

    const msg = sent.find(m => m.requestId === 'ok1');
    const result = msg!.result as { content: string; isError: boolean };
    expect(result.isError).toBe(false);
    expect(result.content).toBe('{"status":"ok"}');
    // Dispatcher mode never mutates the header: no activeSessionTools field,
    // and the loaded set did not grow even though the call succeeded.
    expect(msg!.activeSessionTools).toBeUndefined();
    expect(getLoaded(agent)).toEqual([]);
    agent.destroy();
  });

  // POO-533（smoke-1 阻塞 2）：派发信封的 toolCallId/canonicalTurnId 必须
  // 透传进内层 executeSessionTool 的 options——delegate 分支用它们作为 run
  // 的 parentToolUseId/turnId（子活动嵌套的父锚点）。run3 实证：丢失导致
  // 子活动 parentToolUseId 为空、平铺顶层。
  it('forwards toolCallId and canonicalTurnId into the inner executeSessionTool options', async () => {
    const agent = makeAgent('poo533-ids-forward', true);
    // delegate 分支的旗标（inner eligibility re-check 需要 delegate 在
    // eligible 集里——allowDelegate on 即入集）。
    (agent as unknown as { allowDelegate: boolean }).allowDelegate = true;
    const executeCalls: Array<Record<string, unknown>> = [];
    (agent as unknown as { executeSessionTool: (...a: unknown[]) => Promise<{ content: string; isError: boolean }> })
      .executeSessionTool = async (...callArgs: unknown[]) => {
        executeCalls.push(callArgs[3] as Record<string, unknown>);
        return { content: '{"status":"pending"}', isError: false };
      };

    await makeExecute(agent)({
      requestId: 'ids1',
      canonicalTurnId: 'turn-poo533',
      toolCallId: 'call_delegate_parent',
      toolName: USE_TOOL,
      args: { name: 'mcp__session__delegate', arguments: { title: '劳动合同-01', task: '审查', tier: 'runner' } },
    });

    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0]!['toolCallId']).toBe('call_delegate_parent');
    expect(executeCalls[0]!['canonicalTurnId']).toBe('turn-poo533');
    agent.destroy();
  });

  // POO-361: a dispatched call carrying the PLAIN metadata spellings still
  // reaches the tool — the keys are stripped at the Zod gate (both spellings,
  // undeclared ones) and the CLEANED args are what execute down the line.
  it('plain-spelling metadata keys survive the dispatch and are stripped before execution', async () => {
    const agent = makeAgent('poo361-dispatch-metadata', true);
    const sent = sendLog(agent);
    const executeCalls: Array<[string, Record<string, unknown>]> = [];
    (agent as unknown as { executeSessionTool: (...a: unknown[]) => Promise<{ content: string; isError: boolean }> })
      .executeSessionTool = async (name: unknown, args: unknown) => {
        executeCalls.push([name as string, args as Record<string, unknown>]);
        return { content: '{"status":"ok"}', isError: false };
      };

    await makeExecute(agent)({
      requestId: 'meta1',
      toolName: USE_TOOL,
      args: {
        name: 'get_session_info',
        arguments: { sessionId: 's1', displayName: '会话详情', intent: '查一下', _intent: 'canonical' },
      },
    });

    // The Zod gate did NOT reject the call…
    const msg = sent.find(m => m.requestId === 'meta1');
    const result = msg!.result as { content: string; isError: boolean };
    expect(result.isError).toBe(false);
    expect(result.content).toBe('{"status":"ok"}');
    // …and the executor received the business args ONLY (spy).
    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0]![0]).toBe('get_session_info');
    expect(executeCalls[0]![1]).toEqual({ sessionId: 's1' });
    agent.destroy();
  });

  it('real path: suppression holds through the genuine executeSessionTool (get_session_info succeeds, loaded set stays empty)', async () => {
    const agent = makeAgent('poo356-real-path', true);
    const sent = sendLog(agent);
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = {
      getSessionInfo: () => ({ id: 's', name: 'n', labels: [], status: 'active', permissionMode: 'ask', createdAt: 0, isActive: true }),
    };

    await makeExecute(agent)({ requestId: 'real1', toolName: USE_TOOL, args: { name: 'get_session_info' } });
    const msg = sent.find(m => m.requestId === 'real1');
    expect((msg!.result as { isError: boolean }).isError).toBe(false);
    expect(msg!.activeSessionTools).toBeUndefined();
    // A direct call would have self-healed into the header set; a dispatched
    // call must not.
    expect(getLoaded(agent)).toEqual([]);
    agent.destroy();
  });

  it('capability gate closed (allowRenderUi: false) → unavailable error, no execution', async () => {
    const agent = makeAgent('poo356-capability', true);
    const sent = sendLog(agent);
    expect((agent as unknown as { allowRenderUi: boolean }).allowRenderUi).toBe(false);

    await makeExecute(agent)({
      requestId: 'cap1',
      toolName: USE_TOOL,
      args: {
        name: 'render_ui',
        arguments: { components: [{ id: 'a1', type: 'alert', severity: 'info', message: 'hi' }] },
      },
    });

    const msg = sent.find(m => m.requestId === 'cap1');
    const result = msg!.result as { content: string; isError: boolean };
    expect(result.isError).toBe(true);
    // POO-356 review: the eligible-set gate now rejects the disabled tool
    // BEFORE the executor's capability mirror — same "not available"
    // contract, earlier surface, schema never parsed or leaked.
    expect(result.content).toContain('"render_ui" is not available in this session this turn');
    expect(result.content).not.toContain('Schema validation failed');
    expect(result.content).not.toContain('Input JSON Schema');
    expect(msg!.activeSessionTools).toBeUndefined();
    agent.destroy();
  });

  it('unwrap rejections at execute time: recursive, stringified arguments, unknown tool', async () => {
    const agent = makeAgent('poo356-execute-rejects', true);
    const sent = sendLog(agent);
    const executeCalls: Array<[string]> = [];
    (agent as unknown as { executeSessionTool: (...a: unknown[]) => Promise<{ content: string; isError: boolean }> })
      .executeSessionTool = async (...callArgs: unknown[]) => {
        executeCalls.push([callArgs[0] as string]);
        return { content: 'should not happen', isError: false };
      };

    await makeExecute(agent)({ requestId: 'r1', toolName: USE_TOOL, args: { name: 'use_tool' } });
    await makeExecute(agent)({ requestId: 'r2', toolName: USE_TOOL, args: { name: 'load_tools' } });
    await makeExecute(agent)({ requestId: 'r3', toolName: USE_TOOL, args: { name: 'get_session_info', arguments: '{}' } });
    await makeExecute(agent)({ requestId: 'r4', toolName: USE_TOOL, args: { name: 'Bash', arguments: { command: 'ls' } } });
    await makeExecute(agent)({ requestId: 'r5', toolName: USE_TOOL, args: { name: 'deploy_to_production' } });

    const contentOf = (id: string) => (sent.find(m => m.requestId === id)!.result as { content: string }).content;
    expect(contentOf('r1')).toContain('Recursive dispatcher call rejected: "use_tool"');
    expect(contentOf('r2')).toContain('Recursive dispatcher call rejected: "load_tools"');
    expect(contentOf('r3')).toContain('must be a JSON OBJECT');
    expect(contentOf('r4')).toContain('"Bash" is not an available session tool here');
    expect(contentOf('r5')).toContain('"deploy_to_production" is not an available session tool here');
    // None of the rejected dispatches reached the executor.
    expect(executeCalls).toEqual([]);
    agent.destroy();
  });

  // ── POO-357 Plan A Step 3b: dispatcher mode freezes the request header ──

  it('POO-357: in dispatcher mode even a DIRECT successful session tool call never carries activeSessionTools and never promotes', async () => {
    const agent = makeAgent('poo357-direct-frozen', true);
    const sent = sendLog(agent);
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = {
      getSessionInfo: () => ({ id: 's', name: 'n', labels: [], status: 'active', permissionMode: 'ask', createdAt: 0, isActive: true }),
    };

    // A stale registration leads the model to call mcp__session__get_session_info
    // DIRECTLY (not via use_tool): the call executes cleanly, but the response
    // carries NO activeSessionTools and the loaded set stays empty.
    await makeExecute(agent)({ requestId: 'fz1', toolName: `${PREFIX}get_session_info`, args: {} });
    const msg = sent.find(m => m.requestId === 'fz1');
    expect((msg!.result as { isError: boolean }).isError).toBe(false);
    expect(msg!.activeSessionTools).toBeUndefined();
    expect(getLoaded(agent)).toEqual([]);
    agent.destroy();
  });

  it('POO-357: load_tools in dispatcher mode delivers inline schemas and the response NEVER carries activeSessionTools (delivered sets updated)', async () => {
    const agent = makeAgent('poo357-load-inline', true);
    (agent as unknown as { allowRenderUi: boolean }).allowRenderUi = true;
    const sent = sendLog(agent);
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = {
      sessionId: 's', workspacePath: '/w', sourcesPath: '', skillsPath: '',
    };

    await makeExecute(agent)({ requestId: 'lt1', toolName: `${PREFIX}load_tools`, args: { tools: ['render_ui'] } });
    const msg = sent.find(m => m.requestId === 'lt1');
    const result = msg!.result as { content: string; isError: boolean };
    expect(result.isError).toBe(false);
    // Spike format: the header line + the full inline schema entry.
    // POO-534 (a10176cac) rewrote the invoke header: quoted keys + the
    // inner-tool-name placeholder (models kept filling the dispatcher itself).
    expect(result.content).toContain('Invoke via mcp__session__use_tool({ "name":');
    expect(result.content).toContain('NEVER "mcp__session__use_tool" itself');
    expect(result.content).toContain('### render_ui');
    expect(result.content).toContain('```json');
    // The dispatcher never mutates the header — no activeSessionTools field.
    expect(msg!.activeSessionTools).toBeUndefined();
    // The schema delivery is recorded in BOTH bookkeeping sets.
    expect(getInlineDelivered(agent)).toEqual([`${PREFIX}render_ui`]);
    expect(getEmittedSinceCompact(agent)).toEqual([`${PREFIX}render_ui`]);
    // And the loaded header set stays empty.
    expect(getLoaded(agent)).toEqual([]);
    agent.destroy();
  });

  it('POO-357: wrapContextForOnDemand deliveryMode follows the dispatcher gate (inline-schema vs header)', () => {
    const ctx = { sessionId: 's', workspacePath: '/w', sourcesPath: '', skillsPath: '' };
    const dispatcherAgent = makeAgent('poo357-delivery-inline', true);
    (dispatcherAgent as unknown as { _sessionToolContext: unknown })._sessionToolContext = ctx;
    const inline = (dispatcherAgent as unknown as {
      wrapContextForOnDemand: (base: unknown, collector: undefined) => { onDemandTools: { deliveryMode?: string } };
    }).wrapContextForOnDemand(ctx, undefined);
    expect(inline.onDemandTools.deliveryMode).toBe('inline-schema');
    dispatcherAgent.destroy();

    const nativeAgent = makeAgent('poo357-delivery-header', true, false);
    (nativeAgent as unknown as { _sessionToolContext: unknown })._sessionToolContext = ctx;
    const header = (nativeAgent as unknown as {
      wrapContextForOnDemand: (base: unknown, collector: undefined) => { onDemandTools: { deliveryMode?: string } };
    }).wrapContextForOnDemand(ctx, undefined);
    expect(header.onDemandTools.deliveryMode).toBe('header');
    nativeAgent.destroy();
  });
});

// ---------------------------------------------------------------------------
// 3b. Security & boundary gates (POO-356 review)
// ---------------------------------------------------------------------------

describe('use_tool security & boundary gates (POO-356 review)', () => {
  it('disabled capability + malformed args: unavailable error, NOT Schema validation failed (eligible gate before Zod)', async () => {
    const agent = makeAgent('poo356-render-malformed', true);
    expect((agent as unknown as { allowRenderUi: boolean }).allowRenderUi).toBe(false);
    const sent = sendLog(agent);
    const executeCalls: unknown[] = [];
    (agent as unknown as { executeSessionTool: (...a: unknown[]) => Promise<{ content: string; isError: boolean }> })
      .executeSessionTool = async () => {
        executeCalls.push(1);
        return { content: 'should not happen', isError: false };
      };

    await makeExecute(agent)({
      requestId: 'rm1',
      toolName: USE_TOOL,
      args: { name: 'render_ui', arguments: { bad: true } },
    });

    const msg = sent.find(m => m.requestId === 'rm1');
    const result = msg!.result as { content: string; isError: boolean };
    expect(result.isError).toBe(true);
    // Unavailable, not a schema complaint: the disabled tool's schema is
    // never parsed and never leaked through the retry text.
    expect(result.content).toContain('"render_ui" is not available in this session this turn');
    expect(result.content).not.toContain('Schema validation failed');
    expect(result.content).not.toContain('Input JSON Schema');
    expect(result.content).not.toContain('```json');
    expect(executeCalls).toEqual([]);
    expect(msg!.activeSessionTools).toBeUndefined();
    agent.destroy();
  });

  it('send_developer_feedback is gated on FEATURE_FLAGS.developerFeedback (runtime mirror of the registration gate)', async () => {
    const previous = process.env.POLO_AI_FEATURE_DEVELOPER_FEEDBACK;
    process.env.POLO_AI_FEATURE_DEVELOPER_FEEDBACK = '0';
    try {
      const agent = makeAgent('poo356-dev-feedback-off', true);
      // Direct path — the executeSessionTool runtime gate.
      const direct = await (agent as unknown as {
        executeSessionTool: (name: string, args: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>;
      }).executeSessionTool('send_developer_feedback', { message: 'hi' });
      expect(direct.isError).toBe(true);
      expect(direct.content).toBe('send_developer_feedback is disabled.');

      // Dispatch path — the flag-off tool is absent from the eligible set, so
      // the dispatcher refuses before Zod, without leaking the schema.
      const sent = sendLog(agent);
      await makeExecute(agent)({
        requestId: 'df1',
        toolName: USE_TOOL,
        args: { name: 'send_developer_feedback', arguments: { message: 'hi' } },
      });
      const msg = sent.find(m => m.requestId === 'df1');
      const result = msg!.result as { content: string; isError: boolean };
      expect(result.isError).toBe(true);
      expect(result.content).toContain('"send_developer_feedback" is not available in this session this turn');
      expect(result.content).not.toContain('Schema validation failed');
      agent.destroy();
    } finally {
      if (previous === undefined) delete process.env.POLO_AI_FEATURE_DEVELOPER_FEEDBACK;
      else process.env.POLO_AI_FEATURE_DEVELOPER_FEEDBACK = previous;
    }
  });

  it('handlePreToolUseRequest blocks a use_tool dispatch immediately when the dispatcher is inactive (no unwrap, no automation, no Ask prompt)', async () => {
    const sessionId = 'poo356-pre-gate-off';
    setPermissionMode(sessionId, 'ask');
    const agent = makeAgent(sessionId, true, false);
    const sent = sendLog(agent);
    const automationCalls: Array<Record<string, unknown>> = [];
    (agent as unknown as { emitAutomationEvent: (name: string, payload: Record<string, unknown>) => Promise<void> })
      .emitAutomationEvent = async (_name, payload) => {
        automationCalls.push(payload);
      };
    let promptCount = 0;
    (agent as unknown as { onPermissionRequest: ((req: Record<string, unknown>) => void) | undefined }).onPermissionRequest =
      () => {
        promptCount++;
      };

    await makePreToolUse(agent)({
      requestId: 'gate-1',
      toolName: USE_TOOL,
      input: { name: 'set_session_labels', arguments: { labels: ['x'] } },
    });

    const response = sent.find(m => m.requestId === 'gate-1');
    expect(response?.type).toBe('pre_tool_use_response');
    expect(response?.action).toBe('block');
    expect(String(response?.reason)).toContain('the tool dispatcher is not active');
    // Blocked BEFORE any permission surface ran.
    expect(automationCalls).toEqual([]);
    expect(promptCount).toBe(0);
    agent.destroy();
  });

  it('with the dispatcher active, a modify decision re-wraps the stripped inner input back into the use_tool envelope', async () => {
    const sessionId = 'poo356-pre-modify-rewrap';
    // POO-565: the old Explore read-only mode is the plan overlay.
    setPermissionMode(sessionId, 'ask');
    setPlanMode(sessionId, true);
    const agent = makeAgent(sessionId, true);
    const sent = sendLog(agent);
    (agent as unknown as { emitAutomationEvent: () => Promise<void> }).emitAutomationEvent = async () => {};

    // _intent is host-side metadata on the INNER args — the pipeline's
    // metadata stripping produces a modify decision for an otherwise
    // Explore-allowed read-only tool (get_session_info).
    await makePreToolUse(agent)({
      requestId: 'mod-1',
      toolName: USE_TOOL,
      input: { name: 'get_session_info', arguments: { _intent: 'check status', sessionId: 's1' } },
    });

    const response = sent.find(m => m.requestId === 'mod-1');
    expect(response?.type).toBe('pre_tool_use_response');
    expect(response?.action).toBe('modify');
    // The rewritten INNER input travels back INSIDE the envelope.
    expect(response?.input).toEqual({ name: 'get_session_info', arguments: { sessionId: 's1' } });
    agent.destroy();
  });

  it('wrapContextForOnDemand builds the eligible defs ONCE for inline-schema lookups (lazy per-request cache)', () => {
    const agent = makeAgent('poo356-inline-cache', true);
    (agent as unknown as { allowRenderUi: boolean }).allowRenderUi = true;
    let buildCalls = 0;
    const agentAny = agent as unknown as {
      buildSessionToolDefs: () => Array<{ name: string }>;
      wrapContextForOnDemand: (
        base: unknown,
        collector: { newlyActivated: string[] } | undefined,
      ) => { onDemandTools: { getInlineToolSchema: (bare: string) => { description: string; inputSchema: Record<string, unknown> } | undefined } };
    };
    const realBuild = agentAny.buildSessionToolDefs.bind(agent);
    agentAny.buildSessionToolDefs = () => {
      buildCalls++;
      return realBuild();
    };

    const ctx = { sessionId: 's', workspacePath: '/w', sourcesPath: '', skillsPath: '' };
    const wrapped = agentAny.wrapContextForOnDemand(ctx, undefined);
    const getSchema = wrapped.onDemandTools.getInlineToolSchema;
    // Nothing is built until the FIRST lookup (lazy).
    expect(buildCalls).toBe(0);
    expect(getSchema('render_ui')).toBeDefined();
    expect(getSchema('get_session_info')).toBeDefined();
    // Repeat + different names: still ONE build, no per-lookup rebuilds.
    expect(getSchema('render_ui')).toBeDefined();
    expect(getSchema('get_session_info')).toBeDefined();
    expect(buildCalls).toBe(1);
    // Unknown names answer from the same cached map (no rebuild).
    expect(getSchema('not_a_real_tool')).toBeUndefined();
    expect(buildCalls).toBe(1);
    agent.destroy();
  });
});

// ---------------------------------------------------------------------------
// 4. Host-side registration + resident handling
// ---------------------------------------------------------------------------

describe('host-side use_tool registration and resident handling', () => {
  it('buildSessionToolDefs registers use_tool exactly when the dispatcher gate is active', () => {
    const on = makeAgent('poo356-reg-on', true);
    const defsOn = (on as unknown as { buildSessionToolDefs: () => Array<{ name: string }> }).buildSessionToolDefs()
      .map(d => d.name);
    expect(defsOn).toContain(USE_TOOL);
    expect(defsOn).toContain(LOAD_TOOLS);
    on.destroy();

    const off = makeAgent('poo356-reg-off', false);
    const defsOff = (off as unknown as { buildSessionToolDefs: () => Array<{ name: string }> }).buildSessionToolDefs()
      .map(d => d.name);
    expect(defsOff).not.toContain(USE_TOOL);
    expect(defsOff).not.toContain(LOAD_TOOLS);
    off.destroy();
  });

  // POO-356 review — DeepSeek native on-demand: the context-on-demand FLOW is
  // active (load_tools registered) but the use_tool dispatcher is NOT. The
  // dispatcher entry must be absent from the registration AND every dispatch
  // surface must fail closed.
  it('DeepSeek native on-demand (flow active, dispatcher inactive) never registers use_tool and fails closed at execute time', async () => {
    const agent = makeAgent('poo356-deepseek-native', true, false);
    const sent = sendLog(agent);

    const defs = (agent as unknown as { buildSessionToolDefs: () => Array<{ name: string }> }).buildSessionToolDefs()
      .map(d => d.name);
    expect(defs).toContain(LOAD_TOOLS);
    expect(defs).not.toContain(USE_TOOL);

    await makeExecute(agent)({ requestId: 'ds1', toolName: USE_TOOL, args: { name: 'get_session_info' } });
    const msg = sent.find(m => m.requestId === 'ds1');
    const result = msg!.result as { content: string; isError: boolean };
    expect(result.isError).toBe(true);
    expect(result.content).toContain('the tool dispatcher is not active');
    expect(msg!.activeSessionTools).toBeUndefined();
    agent.destroy();
  });

  it('registration drift covers the use_tool switch independently of includeLoadTools', () => {
    const agent = makeAgent('poo356-use-tool-drift', true);
    const sendLog_ = sendLog(agent);
    // Record the CURRENT registration values (flow + dispatcher both on).
    (agent as unknown as {
      sendSessionToolRegistration: () => void;
    }).sendSessionToolRegistration();
    const registered = sendLog_.filter(m => m.type === 'register_tools');
    expect(registered).toHaveLength(1);
    // Flip ONLY the dispatcher switch: the drift sync must re-register even
    // though the on-demand flow state (includeLoadTools) did not change.
    (agent as unknown as { isUseToolDispatcherActive: () => boolean }).isUseToolDispatcherActive = () => false;
    (agent as unknown as { syncSessionToolRegistration: () => void }).syncSessionToolRegistration();
    expect(sendLog_.filter(m => m.type === 'register_tools')).toHaveLength(2);
    const latest = sendLog_[sendLog_.length - 1] as { tools: Array<{ name: string }> };
    expect(latest.tools.map(t => t.name)).not.toContain(USE_TOOL);
    expect(latest.tools.map(t => t.name)).toContain(LOAD_TOOLS);
    agent.destroy();
  });

  it('the on-demand catalog and load_tools never serve the dispatcher entry; activateTools treats it as already active', () => {
    const agent = makeAgent('poo356-resident', true);
    (agent as unknown as { allowRenderUi: boolean }).allowRenderUi = true;

    const catalogNames = (agent as unknown as {
      getOnDemandCatalogTools: () => Array<{ name: string }>;
    }).getOnDemandCatalogTools().map(t => t.name);
    expect(catalogNames).not.toContain(USE_TOOL_TOOL_NAME);
    expect(catalogNames).not.toContain('load_tools');

    const ctx = { sessionId: 's', workspacePath: '/w', sourcesPath: '', skillsPath: '' };
    (agent as unknown as { _sessionToolContext: unknown })._sessionToolContext = ctx;
    const collector = { newlyActivated: [] as string[] };
    const wrapped = (agent as unknown as {
      wrapContextForOnDemand: (
        base: unknown,
        collector: { newlyActivated: string[] } | undefined,
      ) => { onDemandTools: { activateTools: (n: readonly string[]) => { newlyActivated: string[]; alreadyActive: string[] } } };
    }).wrapContextForOnDemand(ctx, collector);
    expect(wrapped.onDemandTools.activateTools(['use_tool', 'load_tools']))
      .toEqual({ newlyActivated: [], alreadyActive: ['use_tool', 'load_tools'] });
    expect(getLoaded(agent)).toEqual([]);
    expect(collector.newlyActivated).toEqual([]);
    agent.destroy();
  });

  it('the Pi proxy defs pass includeUseTool through (one filter for both backends)', () => {
    expect(getSharedProxyDefs({ includeUseTool: true }).map(d => d.name)).toContain(USE_TOOL);
    expect(getSharedProxyDefs().map(d => d.name)).not.toContain(USE_TOOL);
  });

  it('the dispatcher execute branch never produces activeSessionTools (source wiring)', () => {
    // The use_tool branch is intercepted BEFORE the on-demand collector exists
    // and responds through its own sender that never attaches the field.
    expect(PI_AGENT_SOURCE).toContain('handleUseToolExecuteRequest');
    const branch = PI_AGENT_SOURCE.slice(
      PI_AGENT_SOURCE.indexOf('private async handleUseToolExecuteRequest'),
      PI_AGENT_SOURCE.indexOf('private async routeToolCall'),
    );
    expect(branch).not.toContain('activeSessionTools:');
    expect(branch).toContain('suppressSelfHealPromotion: true');
  });
});

// ---------------------------------------------------------------------------
// 5. UI event unwrap (PiEventAdapter)
// ---------------------------------------------------------------------------

describe('PiEventAdapter surfaces the inner tool of a use_tool dispatch', () => {
  const collect = (gen: Generator<any>): any[] => [...gen];

  it('tool_execution_start / end render the INNER tool name + args like a native call', () => {
    const adapter = new PiEventAdapter();
    const sessionDir = '/tmp/pi-use-tool-adapter';
    adapter.setSessionDir(sessionDir);
    toolMetadataStore.setSessionDir(sessionDir);
    adapter.startTurn();

    const startEvents = collect(adapter.adaptEvent({
      type: 'tool_execution_start',
      toolCallId: 'disp-1',
      toolName: USE_TOOL,
      args: { name: 'mcp__session__render_ui', arguments: { components: [{ type: 'alert', severity: 'info', message: 'hi' }] } },
    } as any));
    expect(startEvents).toHaveLength(1);
    expect(startEvents[0]).toMatchObject({
      type: 'tool_start',
      toolName: `${PREFIX}render_ui`,
      toolUseId: 'disp-1',
      input: { components: [{ type: 'alert', severity: 'info', message: 'hi' }] },
    });

    // The matching end event resolves the SAME inner name from the toolNames map.
    const endEvents = collect(adapter.adaptEvent({
      type: 'tool_execution_end',
      toolCallId: 'disp-1',
      result: { content: [{ type: 'text', text: 'ok' }] },
    } as any));
    expect(endEvents).toHaveLength(1);
    expect(endEvents[0]).toMatchObject({
      type: 'tool_result',
      toolName: `${PREFIX}render_ui`,
    });
    toolMetadataStore._clearForTesting();
  });

  it('an unwrappable dispatch (stringified arguments) keeps showing use_tool as-is', () => {
    const adapter = new PiEventAdapter();
    const sessionDir = '/tmp/pi-use-tool-adapter-2';
    adapter.setSessionDir(sessionDir);
    toolMetadataStore.setSessionDir(sessionDir);
    adapter.startTurn();

    const events = collect(adapter.adaptEvent({
      type: 'tool_execution_start',
      toolCallId: 'disp-2',
      toolName: USE_TOOL,
      args: { name: 'mermaid_validate', arguments: '{bad json' },
    } as any));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'tool_start',
      toolName: USE_TOOL,
      toolUseId: 'disp-2',
    });
    toolMetadataStore._clearForTesting();
  });
});

// ---------------------------------------------------------------------------
// 6. Claude zero impact
// ---------------------------------------------------------------------------

describe('Claude zero impact', () => {
  it('Claude-facing default views contain neither load_tools nor use_tool', () => {
    const names = getSessionToolDefs({ includeDeveloperFeedback: false }).map(d => d.name);
    expect(names).not.toContain('load_tools');
    expect(names).not.toContain(USE_TOOL_TOOL_NAME);
    const proxyNames = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', includeDeveloperFeedback: false }).map(d => d.name);
    expect(proxyNames).not.toContain(LOAD_TOOLS);
    expect(proxyNames).not.toContain(USE_TOOL);
    // The Claude adapter module never passes includeUseTool as a filter option.
    const scopedSource = readFileSync(join(import.meta.dir, '..', 'session-scoped-tools.ts'), 'utf-8');
    expect(scopedSource).not.toContain('includeUseTool:');
    // The dispatcher is a name-parity entry only — the adapter wires no handler for it.
    expect(scopedSource).toContain("'use_tool'");
  });

  it('every canonical session tool is dispatchable material (isKnownSessionTool basis)', () => {
    // The unwrap predicate used by the host checks the canonical registry set.
    expect(SESSION_TOOL_NAMES.has('get_session_info')).toBe(true);
    expect(SESSION_TOOL_NAMES.has('set_session_labels')).toBe(true);
    expect(SESSION_TOOL_NAMES.has('Bash')).toBe(false);
    expect(SESSION_TOOL_NAMES.has('use_tool')).toBe(true); // rejected separately by the recursion guard
  });
});
