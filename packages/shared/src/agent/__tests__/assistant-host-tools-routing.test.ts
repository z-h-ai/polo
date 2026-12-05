/**
 * POO-286 U2: routing/wiring coverage for the three main-assistant host tools
 * (polo_image_generate / polo_image_batch / polo_publish_airdrop).
 *
 * Contract (plan D1/D2/D16):
 * - Fail-closed visibility: neither backend advertises the tools unless the
 *   desktop host installed the executor (`assistantHostToolsAvailable()`,
 *   process-level static). CLI / remote / headless surfaces and all existing
 *   tests keep their tool set unchanged.
 * - Backend parity: both adapters list the three names in their backend parity
 *   sets, so the fail-fast session-start guards never throw.
 * - Single execution path: both adapters delegate to `executeAssistantHostTool`,
 *   which fails closed with an explicit "not available" text when the session's
 *   `executeHostTool` callback is missing.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { getSessionToolDefs, getSessionSafeAllowedToolNames } from '@polo-ai/session-tools-core';
import { getSessionToolProxyDefs } from '../backend/pi/session-tool-defs.ts';
import { PI_BACKEND_SESSION_TOOL_NAMES } from '../pi-agent.ts';
import {
  CLAUDE_BACKEND_SESSION_TOOL_NAMES,
  cleanupSessionScopedTools,
  getSessionScopedTools,
  invalidateAllSessionToolsCaches,
  registerSessionScopedToolCallbacks,
  unregisterSessionScopedToolCallbacks,
} from '../session-scoped-tools.ts';
import {
  ASSISTANT_HOST_TOOL_NAMES,
  assistantHostToolsAvailable,
  executeAssistantHostTool,
  setAssistantHostToolsAvailable,
  type HostToolText,
} from '../assistant-host-tools.ts';

const HOST_TOOL_SESSION = 'assistant-host-tools-routing-session';
const HOST_TOOL_OWNER = 'assistant-host-tools-routing-owner';
const PREFIXED = ASSISTANT_HOST_TOOL_NAMES.map(name => `mcp__session__${name}`);

function names(defs: Array<{ name: string }>): Set<string> {
  return new Set(defs.map(d => d.name));
}

let availabilityBackup: boolean;

beforeEach(() => {
  availabilityBackup = assistantHostToolsAvailable();
});

afterEach(() => {
  unregisterSessionScopedToolCallbacks(HOST_TOOL_SESSION);
  cleanupSessionScopedTools(HOST_TOOL_SESSION);
  invalidateAllSessionToolsCaches();
  setAssistantHostToolsAvailable(availabilityBackup);
});

describe('host tool backend parity lists', () => {
  it('Pi parity list contains all three host tools (fail-fast guard passes)', () => {
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(PI_BACKEND_SESSION_TOOL_NAMES.has(name)).toBe(true);
    }
  });

  it('Claude parity list contains all three host tools (fail-fast guard passes)', () => {
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(CLAUDE_BACKEND_SESSION_TOOL_NAMES.has(name)).toBe(true);
    }
  });
});

describe('canonical visibility (fail closed by default)', () => {
  it('excludes the host tools when allowHostTools is unset/false', () => {
    const defaultNames = names(getSessionToolDefs({ includeDeveloperFeedback: false }));
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(defaultNames.has(name)).toBe(false);
    }
    const falseNames = names(getSessionToolDefs({ allowHostTools: false, includeDeveloperFeedback: false }));
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(falseNames.has(name)).toBe(false);
    }
  });

  it('exposes exactly the host tools when allowHostTools is set, and they are safe-mode allowed', () => {
    const allowed = names(getSessionToolDefs({ allowHostTools: true, includeDeveloperFeedback: false }));
    const denied = names(getSessionToolDefs({ includeDeveloperFeedback: false }));
    const delta = [...allowed].filter(name => !denied.has(name));
    expect(new Set(delta)).toEqual(new Set(ASSISTANT_HOST_TOOL_NAMES));

    const safeAllowed = getSessionSafeAllowedToolNames({ allowHostTools: true, includeDeveloperFeedback: false });
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      // safeMode 'allow' (plan D3): Ask/Explore mode must not add a per-call
      // confirmation on top of the tool call.
      expect(safeAllowed.has(name)).toBe(true);
    }
  });
});

describe('Pi proxy defs follow the same filter', () => {
  it('hides the prefixed host tools by default', () => {
    const proxyNames = names(getSessionToolProxyDefs());
    for (const prefixed of PREFIXED) {
      expect(proxyNames.has(prefixed)).toBe(false);
    }
  });

  it('exposes exactly the three prefixed host tools when allowHostTools is set', () => {
    const allowed = names(getSessionToolProxyDefs({ allowHostTools: true }));
    const denied = names(getSessionToolProxyDefs());
    const delta = [...allowed].filter(name => !denied.has(name));
    expect(new Set(delta)).toEqual(new Set(PREFIXED));
  });
});

describe('shared execution entry (both adapters delegate here)', () => {
  it('fails closed with an explicit "not available" text when the callback is missing', async () => {
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      const result = await executeAssistantHostTool(HOST_TOOL_SESSION, name, {});
      expect(result.isError).toBe(true);
      expect(result.content).toContain(name);
      expect(result.content).toContain('not available');
    }
  });

  it('routes tool name and args to the session executeHostTool callback', async () => {
    const calls: Array<{ toolName: string; args: Record<string, unknown> }> = [];
    const ok: HostToolText = { content: '{"ok":true,"files":["out/a.png"]}', isError: false };
    registerSessionScopedToolCallbacks(HOST_TOOL_SESSION, {
      executeHostTool: async (toolName, args) => {
        calls.push({ toolName, args });
        return ok;
      },
    }, HOST_TOOL_OWNER);

    const args = { prompt: 'a cat', n: 2 };
    const result = await executeAssistantHostTool(HOST_TOOL_SESSION, 'polo_image_generate', args);
    expect(result).toBe(ok);
    expect(calls).toEqual([{ toolName: 'polo_image_generate', args }]);
  });
});

describe('Claude adapter toolset wiring', () => {
  // The SDK MCP server is opaque; the installed SDK version keeps the
  // registered tools on `instance._registeredTools` keyed by tool name.
  interface RegisteredSdkTool {
    description?: string;
    handler?: (args: Record<string, unknown>) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
  }
  const registeredTools = (server: unknown): Record<string, RegisteredSdkTool> => {
    const instance = (server as { instance?: { _registeredTools?: Record<string, RegisteredSdkTool> } }).instance;
    return instance?._registeredTools ?? {};
  };

  it('does not register the host tools when the executor is not installed', () => {
    setAssistantHostToolsAvailable(false);
    const tools = registeredTools(
      getSessionScopedTools(HOST_TOOL_SESSION, '/tmp/host-tools-workspace', 'host-tools-workspace'),
    );
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(tools[name]).toBeUndefined();
    }
  });

  it('registers thin wrappers once the executor is installed (cache key host-1 rebuild)', () => {
    // First build with the executor absent — this entry lands in the host-0
    // cache bucket and must not leak into the host-1 build below.
    setAssistantHostToolsAvailable(false);
    const before = registeredTools(
      getSessionScopedTools(HOST_TOOL_SESSION, '/tmp/host-tools-workspace', 'host-tools-workspace'),
    );
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(before[name]).toBeUndefined();
    }

    setAssistantHostToolsAvailable(true);
    invalidateAllSessionToolsCaches();
    const after = registeredTools(
      getSessionScopedTools(HOST_TOOL_SESSION, '/tmp/host-tools-workspace', 'host-tools-workspace'),
    );
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(typeof after[name]?.handler).toBe('function');
    }
  });

  it('thin wrapper routes to executeAssistantHostTool and fails closed without callbacks', async () => {
    setAssistantHostToolsAvailable(true);
    invalidateAllSessionToolsCaches();
    const tools = registeredTools(
      getSessionScopedTools(HOST_TOOL_SESSION, '/tmp/host-tools-workspace', 'host-tools-workspace'),
    );
    const wrapper = tools.polo_image_generate;
    expect(wrapper).toBeDefined();

    const result = await wrapper!.handler!({});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('not available');
  });

  it('thin wrapper forwards name and args through to the session callback', async () => {
    const calls: Array<{ toolName: string; args: Record<string, unknown> }> = [];
    registerSessionScopedToolCallbacks(HOST_TOOL_SESSION, {
      executeHostTool: async (toolName, args) => {
        calls.push({ toolName, args });
        return { content: `deployed ${String((args as { name?: string }).name)}`, isError: false };
      },
    }, HOST_TOOL_OWNER);

    setAssistantHostToolsAvailable(true);
    invalidateAllSessionToolsCaches();
    const tools = registeredTools(
      getSessionScopedTools(HOST_TOOL_SESSION, '/tmp/host-tools-workspace', 'host-tools-workspace'),
    );

    const result = await tools.polo_publish_airdrop!.handler!({ name: 'demo-site' });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toBe('deployed demo-site');
    expect(calls).toEqual([{ toolName: 'polo_publish_airdrop', args: { name: 'demo-site' } }]);
  });
});
