import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  ASSISTANT_HOST_TOOL_NAMES,
  HostActionConfirmationGate,
  assistantHostToolsAvailable,
  executeAssistantHostTool,
  isAssistantHostToolName,
  setAssistantHostToolsAvailable,
  type HostToolText,
} from '../assistant-host-tools.ts';
import {
  registerSessionScopedToolCallbacks,
  unregisterSessionScopedToolCallbacks,
} from '../session-scoped-tool-callback-registry.ts';

const TEST_SESSION_ID = 'assistant-host-tools-test-session';
const TEST_OWNER_TOKEN = 'assistant-host-tools-test-owner';

let availabilityBackup: boolean;

beforeEach(() => {
  availabilityBackup = assistantHostToolsAvailable();
});

afterEach(() => {
  unregisterSessionScopedToolCallbacks(TEST_SESSION_ID);
  setAssistantHostToolsAvailable(availabilityBackup);
});

describe('host tool availability port', () => {
  it('starts closed and follows the setter', () => {
    // No other module in this test process has installed the executor, so the
    // module-level default must be false (fail closed).
    expect(assistantHostToolsAvailable()).toBe(false);
    setAssistantHostToolsAvailable(true);
    expect(assistantHostToolsAvailable()).toBe(true);
    setAssistantHostToolsAvailable(false);
    expect(assistantHostToolsAvailable()).toBe(false);
  });
});

describe('isAssistantHostToolName / ASSISTANT_HOST_TOOL_NAMES', () => {
  it('exposes exactly the three desktop host tools', () => {
    expect([...ASSISTANT_HOST_TOOL_NAMES]).toEqual([
      'polo_image_generate',
      'polo_image_batch',
      'polo_publish_airdrop',
    ]);
  });

  it('recognizes host tool names and rejects everything else', () => {
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(isAssistantHostToolName(name)).toBe(true);
    }
    expect(isAssistantHostToolName('browser_tool')).toBe(false);
    expect(isAssistantHostToolName('call_llm')).toBe(false);
    expect(isAssistantHostToolName('mcp__session__polo_image_generate')).toBe(false);
    expect(isAssistantHostToolName('')).toBe(false);
  });
});

describe('executeAssistantHostTool', () => {
  it('rejects unknown tool names with an isError text', async () => {
    const result = await executeAssistantHostTool(TEST_SESSION_ID, 'browser_tool', {});
    expect(result.isError).toBe(true);
    expect(result.content).toContain('not available');
  });

  it('returns an explicit "not available" text when the session has no callbacks', async () => {
    const result = await executeAssistantHostTool(TEST_SESSION_ID, 'polo_image_generate', {});
    expect(result.isError).toBe(true);
    expect(result.content).toContain('polo_image_generate');
    expect(result.content).toContain('not available');
  });

  it('returns an explicit "not available" text when executeHostTool is missing', async () => {
    registerSessionScopedToolCallbacks(TEST_SESSION_ID, {}, TEST_OWNER_TOKEN);
    const result = await executeAssistantHostTool(TEST_SESSION_ID, 'polo_image_generate', {});
    expect(result.isError).toBe(true);
    expect(result.content).toContain('not available');
  });

  it('routes the tool name and args to the session callback and passes the result through', async () => {
    const calls: Array<{ toolName: string; args: Record<string, unknown> }> = [];
    const success: HostToolText = { content: '{"ok":true}', isError: false };
    registerSessionScopedToolCallbacks(TEST_SESSION_ID, {
      executeHostTool: async (toolName, args) => {
        calls.push({ toolName, args });
        return success;
      },
    }, TEST_OWNER_TOKEN);

    const result = await executeAssistantHostTool(TEST_SESSION_ID, 'polo_image_batch', { items: [{ prompt: 'cat' }] });
    expect(result).toBe(success);
    expect(calls).toEqual([{ toolName: 'polo_image_batch', args: { items: [{ prompt: 'cat' }] } }]);
  });

  it('converts a thrown executor error into an isError text', async () => {
    registerSessionScopedToolCallbacks(TEST_SESSION_ID, {
      executeHostTool: async () => {
        throw new Error('billing admission rejected');
      },
    }, TEST_OWNER_TOKEN);

    const result = await executeAssistantHostTool(TEST_SESSION_ID, 'polo_publish_airdrop', { name: 'demo' });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('polo_publish_airdrop failed');
    expect(result.content).toContain('billing admission rejected');
  });

  it('reads the callback at call time (unregistering stops execution)', async () => {
    registerSessionScopedToolCallbacks(TEST_SESSION_ID, {
      executeHostTool: async () => ({ content: 'ok', isError: false }),
    }, TEST_OWNER_TOKEN);
    const before = await executeAssistantHostTool(TEST_SESSION_ID, 'polo_image_generate', {});
    expect(before.isError).toBe(false);

    unregisterSessionScopedToolCallbacks(TEST_SESSION_ID);
    const after = await executeAssistantHostTool(TEST_SESSION_ID, 'polo_image_generate', {});
    expect(after.isError).toBe(true);
    expect(after.content).toContain('not available');
  });
});

describe('HostActionConfirmationGate', () => {
  const makeGate = (overrides?: { timeoutMs?: number; assertCurrent?: () => void; signal?: () => AbortSignal | undefined }) =>
    new HostActionConfirmationGate({
      assertCurrent: overrides?.assertCurrent ?? (() => {}),
      signal: overrides?.signal,
      timeoutMs: overrides?.timeoutMs,
    });

  const REQUEST = { requestId: 'publish-1', description: 'Publish demo', detail: 'account: a\nfiles: 3' };

  it('presents the request and resolves true on approval', async () => {
    const gate = makeGate();
    const presented: unknown[] = [];
    const pending = gate.request(REQUEST, request => presented.push(request));
    gate.resolve('publish-1', true);
    expect(await pending).toBe(true);
    expect(presented).toEqual([REQUEST]);
  });

  it('resolves false on denial', async () => {
    const gate = makeGate();
    const pending = gate.request(REQUEST, () => {});
    gate.resolve('publish-1', false);
    expect(await pending).toBe(false);
  });

  it('times out to a denial', async () => {
    const gate = makeGate({ timeoutMs: 20 });
    const pending = gate.request(REQUEST, () => {});
    expect(await pending).toBe(false);
  });

  it('resolves false immediately when the abort signal already fired', async () => {
    const controller = new AbortController();
    controller.abort();
    const gate = makeGate({ signal: () => controller.signal });
    let presented = false;
    expect(await gate.request(REQUEST, () => { presented = true; })).toBe(false);
    expect(presented).toBe(false);
  });

  it('resolves false when the abort signal fires while waiting', async () => {
    const controller = new AbortController();
    const gate = makeGate({ signal: () => controller.signal, timeoutMs: 60_000 });
    const pending = gate.request(REQUEST, () => {});
    controller.abort();
    expect(await pending).toBe(false);
  });

  it('re-checks the scope on approval: a stale scope counts as a denial', async () => {
    let current = true;
    const gate = makeGate({ assertCurrent: () => { if (!current) throw new Error('scope changed'); } });
    const pending = gate.request(REQUEST, () => {});
    current = false; // user stopped the turn / switched account during the wait
    gate.resolve('publish-1', true);
    expect(await pending).toBe(false);
  });

  it('rejects when the scope is already stale at request time', async () => {
    const gate = makeGate({ assertCurrent: () => { throw new Error('scope changed'); } });
    let presented = false;
    let observed: unknown = undefined;
    try {
      await gate.request(REQUEST, () => { presented = true; });
    } catch (error) {
      observed = error;
    }
    expect((observed as Error | undefined)?.message).toBe('scope changed');
    expect(presented).toBe(false);
  });

  it('denies and rethrows when presenting the card throws', async () => {
    const gate = makeGate();
    let observed: unknown = undefined;
    try {
      await gate.request(REQUEST, () => { throw new Error('no interactive surface'); });
    } catch (error) {
      observed = error;
    }
    expect((observed as Error | undefined)?.message).toBe('no interactive surface');
    // The pending entry was consumed — a late resolve must not match anything.
    expect(gate.resolve('publish-1', true)).toBe(false);
  });

  it('consumes a request once: stale / duplicate resolves return false', async () => {
    const gate = makeGate();
    const pending = gate.request(REQUEST, () => {});
    expect(gate.resolve('publish-1', true)).toBe(true);
    expect(gate.resolve('publish-1', true)).toBe(false);
    expect(gate.resolve('unknown-id', true)).toBe(false);
    expect(await pending).toBe(true);
  });

  it('cancel denies every pending request', async () => {
    const gate = makeGate();
    const first = gate.request({ ...REQUEST, requestId: 'publish-a' }, () => {});
    const second = gate.request({ ...REQUEST, requestId: 'publish-b' }, () => {});
    gate.cancel();
    expect(await first).toBe(false);
    expect(await second).toBe(false);
    expect(gate.resolve('publish-a', true)).toBe(false);
  });

  it('supports parallel publishes: each requestId resolves independently', async () => {
    const gate = makeGate();
    const first = gate.request({ ...REQUEST, requestId: 'publish-a' }, () => {});
    const second = gate.request({ ...REQUEST, requestId: 'publish-b' }, () => {});
    gate.resolve('publish-b', true);
    gate.resolve('publish-a', false);
    expect(await first).toBe(false);
    expect(await second).toBe(true);
  });
});
