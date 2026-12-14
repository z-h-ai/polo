/**
 * POO-356 review — browser_tool toggle security boundary for the use_tool
 * dispatcher.
 *
 * The built-in browser tool is storage-backed (`browserToolEnabled` in
 * config.json; `getBrowserToolEnabled()`). When it is disabled:
 * - `buildSessionToolDefs()` must hide `mcp__session__browser_tool`, so the
 *   dispatcher's eligible-set gate rejects a `use_tool` dispatch of it BEFORE
 *   Zod parsing — no schema leak, no browser runtime execution; and
 * - `executeSessionTool('browser_tool')` must refuse on its own runtime
 *   mirror (defense in depth against a stale registration).
 *
 * The toggle is swapped by mocking ONLY `getBrowserToolEnabled` over a spread
 * of the REAL config/storage module — the same pattern as
 * docs/__tests__/browser-guide-instance.isolated.ts. NOTHING is statically
 * imported here beyond bun:test and node builtins: the storage mock is
 * registered BEFORE the pi-agent graph loads (its dynamic imports below), and
 * the override is reset to the real module in `afterAll` so sibling files in a
 * shared-process run are unaffected.
 */

import { afterAll, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Redirect the config dir for THIS file's process so even the real-module
// fallback never reads or writes the developer's own ~/.polo-ai. Must happen
// before the storage module is first loaded in this file.
const savedConfigDir = process.env.POLO_AI_CONFIG_DIR;
const tempConfigDir = mkdtempSync(join(tmpdir(), 'poo356-browser-gate-'));
process.env.POLO_AI_CONFIG_DIR = tempConfigDir;

let browserToolEnabledOverride: boolean | null = null;
const actualStorage = await import('../../config/storage.ts');
mock.module('../../config/storage.ts', () => ({
  ...actualStorage,
  getBrowserToolEnabled: () => browserToolEnabledOverride ?? actualStorage.getBrowserToolEnabled(),
}));
afterAll(() => {
  browserToolEnabledOverride = null;
  mock.module('../../config/storage.ts', () => actualStorage);
  if (savedConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = savedConfigDir;
  rmSync(tempConfigDir, { recursive: true, force: true });
});

const { PiAgent } = await import('../pi-agent.ts');
type PiAgentType = import('../pi-agent.ts').PiAgent;
import { createMockBackendConfig, createMockWorkspace } from './test-utils.ts';
import { USE_TOOL_TOOL_NAME_PREFIXED } from '@polo-ai/session-tools-core';

const PREFIX = 'mcp__session__';
const USE_TOOL = USE_TOOL_TOOL_NAME_PREFIXED;
const LOAD_TOOLS = `${PREFIX}load_tools`;
const BROWSER_TOOL = `${PREFIX}browser_tool`;

function makeAgent(sessionId: string): PiAgentType {
  const config = createMockBackendConfig({
    provider: 'pi' as any,
    model: '',
    isHeadless: true,
    workspace: createMockWorkspace({ rootPath: '/tmp/pi-use-tool-browser-test' }),
    session: {
      id: sessionId,
      workspaceRootPath: '/tmp/pi-use-tool-browser-test',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    } as any,
  });
  const agent = new PiAgent(config) as PiAgentType;
  // Dispatcher mode active for this turn (Step 3b wiring stub, same as the
  // dispatcher suite).
  (agent as unknown as { isOnDemandContextActive: () => boolean }).isOnDemandContextActive = () => true;
  (agent as unknown as { isUseToolDispatcherActive: () => boolean }).isUseToolDispatcherActive = () => true;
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
    handleToolExecuteRequest: (r: { requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<void>;
  }).handleToolExecuteRequest.bind(agent) as (
    r: { requestId: string; toolName: string; args: Record<string, unknown> },
  ) => Promise<void>;
}

describe('browser_tool disabled in settings (POO-356 review boundary)', () => {
  it('use_tool dispatch of browser_tool is rejected with an unavailable error — no schema leak, no browser runtime', async () => {
    browserToolEnabledOverride = false;
    try {
      const agent = makeAgent('poo356-browser-off');
      const sent = sendLog(agent);

      // The hidden def never enters the turn's eligible set (while the rest of
      // the on-demand toolset is intact).
      const defs = (agent as unknown as { buildSessionToolDefs: () => Array<{ name: string }> }).buildSessionToolDefs()
        .map(d => d.name);
      expect(defs).not.toContain(BROWSER_TOOL);
      expect(defs).toContain(LOAD_TOOLS);
      expect(defs).toContain(USE_TOOL);

      // No browser pane callbacks are installed on the mock agent — if the
      // dispatch reached the browser runtime it would fail with a DIFFERENT
      // message. The eligible-set gate must reject BEFORE Zod and BEFORE any
      // runtime execution.
      const executeCalls: Array<[string]> = [];
      (agent as unknown as { executeSessionTool: (...a: unknown[]) => Promise<{ content: string; isError: boolean }> })
        .executeSessionTool = async (...callArgs: unknown[]) => {
          executeCalls.push([callArgs[0] as string]);
          return { content: 'should not happen', isError: false };
        };

      await makeExecute(agent)({
        requestId: 'b1',
        toolName: USE_TOOL,
        args: { name: 'browser_tool', arguments: { command: 'open https://example.com' } },
      });

      const msg = sent.find(m => m.requestId === 'b1');
      const result = msg!.result as { content: string; isError: boolean };
      expect(result.isError).toBe(true);
      expect(result.content).toContain('"browser_tool" is not available in this session this turn');
      // NOT the Zod self-healing text — the disabled tool's schema is never
      // parsed and never leaked through the retry hint.
      expect(result.content).not.toContain('Schema validation failed');
      expect(result.content).not.toContain('Input JSON Schema');
      expect(result.content).not.toContain('```json');
      // The browser runtime was never reached.
      expect(executeCalls).toEqual([]);
      // The dispatcher never mutates the request header.
      expect(msg!.activeSessionTools).toBeUndefined();
      agent.destroy();
    } finally {
      browserToolEnabledOverride = null;
    }
  });

  it("executeSessionTool refuses browser_tool directly while the toggle is off ('browser_tool is disabled in settings.')", async () => {
    browserToolEnabledOverride = false;
    try {
      const agent = makeAgent('poo356-browser-off-direct');
      const direct = await (agent as unknown as {
        executeSessionTool: (name: string, args: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>;
      }).executeSessionTool('browser_tool', { command: 'open https://example.com' });
      expect(direct.isError).toBe(true);
      expect(direct.content).toBe('browser_tool is disabled in settings.');
      agent.destroy();
    } finally {
      browserToolEnabledOverride = null;
    }
  });

  it('with the toggle ON the same dispatch passes eligibility and reaches the browser runtime boundary', async () => {
    browserToolEnabledOverride = true;
    try {
      const agent = makeAgent('poo356-browser-on');
      const sent = sendLog(agent);
      const defs = (agent as unknown as { buildSessionToolDefs: () => Array<{ name: string }> }).buildSessionToolDefs()
        .map(d => d.name);
      expect(defs).toContain(BROWSER_TOOL);

      await makeExecute(agent)({
        requestId: 'b2',
        toolName: USE_TOOL,
        args: { name: 'browser_tool', arguments: { command: 'open https://example.com' } },
      });
      const msg = sent.find(m => m.requestId === 'b2');
      const result = msg!.result as { content: string; isError: boolean };
      // Eligibility passed (no unavailable error) — the mock agent has no
      // browser pane callbacks, so the call fails at the RUNTIME boundary
      // instead, which is exactly the reachable surface here.
      expect(result.isError).toBe(true);
      expect(result.content).not.toContain('not available in this session this turn');
      expect(result.content).not.toContain('disabled in settings');
      agent.destroy();
    } finally {
      browserToolEnabledOverride = null;
    }
  });
});
