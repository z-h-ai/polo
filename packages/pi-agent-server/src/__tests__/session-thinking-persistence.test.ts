/**
 * POO-436 persistence guard: a `.pi-sessions` entry KEEPS its thinking block.
 *
 * The `.pi-sessions/*.jsonl` files are written by the Pi SDK (pi-coding-agent
 * SessionManager) and are the ONLY place historical thinking content lives —
 * it must keep being carried back to the model on the next request (THP-04).
 * This test writes an assistant entry with a thinking block through the real
 * SDK session manager into a temp session dir and asserts the block survives
 * on disk verbatim.
 *
 * The complement (thinking content never reaching Polo's own surfaces) is
 * guarded by packages/shared/src/agent/__tests__/thinking-content-guard.test.ts.
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// Root import is how session-server.ts consumes the SDK; SessionManager is
// re-exported from the package index.
import { SessionManager as PiSessionManager } from '@mariozechner/pi-coding-agent';
import type { AssistantMessage, UserMessage } from '@mariozechner/pi-ai';

const SECRET = 'CLASSIFIED-REASONING-persisted-on-purpose-7';

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('session thinking persistence (POO-436)', () => {
  it('a .pi-sessions entry keeps its thinking block on disk', () => {
    const root = mkdtempSync(join(tmpdir(), 'thinking-persist-'));
    tempRoots.push(root);
    const sessionDir = join(root, '.pi-sessions');
    mkdirSync(sessionDir, { recursive: true });

    const sm = PiSessionManager.create(root, sessionDir);
    sm.newSession();

    const now = Date.now();
    const userMessage: UserMessage = {
      role: 'user',
      content: 'Think about this.',
      timestamp: now,
    };
    const assistantMessage: AssistantMessage = {
      role: 'assistant',
      api: 'openai-completions',
      provider: 'polo-guard',
      model: 'guard-model',
      stopReason: 'stop',
      timestamp: now,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [
        { type: 'thinking', thinking: SECRET, thinkingSignature: 'reasoning_content' },
        { type: 'text', text: 'The answer.' },
      ],
    };
    sm.appendMessage(userMessage);
    // The SDK only flushes once an assistant entry exists (persist gate) —
    // appending the assistant entry is what materializes the file.
    sm.appendMessage(assistantMessage);

    const sessionFile = sm.getSessionFile();
    expect(sessionFile).toBeDefined();
    expect(existsSync(sessionFile!)).toBe(true);
    // The file lives in the .pi-sessions dir Polo points the SDK at.
    expect(sessionFile!.startsWith(sessionDir)).toBe(true);

    const lines = readFileSync(sessionFile!, 'utf-8')
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line));

    const assistantEntries = lines.filter(
      (entry: any) => entry.type === 'message' && entry.message?.role === 'assistant'
    );
    expect(assistantEntries).toHaveLength(1);

    const content = assistantEntries[0].message.content;
    const thinkingBlock = content.find((block: any) => block.type === 'thinking');
    expect(thinkingBlock).toBeDefined();
    // The thinking text survives verbatim — historical reasoning stays
    // available for carry-back on the next request.
    expect(thinkingBlock.thinking).toBe(SECRET);
    expect(thinkingBlock.thinkingSignature).toBe('reasoning_content');
    expect(JSON.stringify(lines)).toContain(SECRET);
  });
});
