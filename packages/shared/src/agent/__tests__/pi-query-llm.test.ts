/**
 * Tests for PiAgent.queryLlm — the subprocess RPC that powers `call_llm`.
 *
 * These tests are the drift guard for issue #596. The main-process side used to
 * route queryLlm through the mini_completion envelope which only carried `prompt`,
 * silently dropping model/systemPrompt/outputSchema/etc. The round-trip invariant
 * test below ensures the full request shape propagates end-to-end and fails loudly
 * if someone adds a new LLMQueryRequest field and forgets to plumb it through.
 */
import { describe, expect, it, mock } from 'bun:test';
import type { BackendConfig } from '../backend/types.ts';
import type { LLMQueryRequest, LLMQueryResult } from '../llm-tool.ts';

// 终审 2：桩一个带档位的策略——没有策略时「点名透传」与「走了档位解析」
// 都原样返回，用例钉不住修复。必须在导入 pi-agent（及其 storage 依赖）前
// 注册 mock。
const TIERED_POLICY = {
  version: 1 as const,
  tiers: { runner: { defaultModel: 'tier-default-model', models: ['tier-default-model'] } },
};
const actualStorage = await import('../../config/storage.ts');
mock.module('../../config/storage.ts', () => ({
  ...actualStorage,
  getAdminDelegatePolicy: () => TIERED_POLICY,
}));
const piAgentModule = await import('../pi-agent.ts');
const PiAgent = piAgentModule.PiAgent;
type PiAgent = import('../pi-agent.ts').PiAgent;

function createConfig(overrides: Partial<BackendConfig> = {}): BackendConfig {
  return {
    provider: 'pi',
    workspace: {
      id: 'ws-test',
      name: 'Test Workspace',
      rootPath: '/tmp/polo-ai-test',
    } as any,
    session: {
      id: 'session-test',
      workspaceRootPath: '/tmp/polo-ai-test',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    } as any,
    isHeadless: true,
    ...overrides,
  };
}

/**
 * Install a minimal subprocess stub so ensureSubprocess() resolves immediately
 * and send() captures outbound messages without hitting real stdin.
 */
function installFakeSubprocess(agent: PiAgent): { sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  (agent as any).ensureSubprocess = async () => {};
  (agent as any).send = (cmd: Record<string, unknown>) => {
    sent.push(cmd);
  };
  return { sent };
}

/**
 * queryLlm awaits ensureSubprocess() before it calls send(), so a microtask
 * has to drain before the outbound envelope is captured.
 */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('PiAgent.queryLlm — subprocess RPC round-trip', () => {
  it('propagates the full LLMQueryRequest shape over the llm_query RPC unchanged', async () => {
    const agent = new PiAgent(createConfig());
    const { sent } = installFakeSubprocess(agent);

    const request: LLMQueryRequest = {
      prompt: 'Summarize this transcript',
      systemPrompt: 'You are a concise summarizer.',
      model: 'pi/gpt-5-mini',
      maxTokens: 512,
      temperature: 0.3,
      outputSchema: { type: 'object', properties: { title: { type: 'string' } } },
    };

    // Start the query and complete it by injecting a result for the captured id.
    const pending = agent.queryLlm(request);
    await flushMicrotasks();

    expect(sent).toHaveLength(1);
    const outbound = sent[0]!;
    expect(outbound.type).toBe('llm_query');
    expect(typeof outbound.id).toBe('string');

    // DRIFT GUARD: the outbound envelope must carry the entire request shape
    // byte-for-byte. If someone adds a field to LLMQueryRequest but doesn't
    // propagate it, this fails — prompting them to revisit queryLlm.
    expect(JSON.stringify(outbound.request)).toBe(JSON.stringify(request));

    // Resolve the pending query so the test doesn't hang.
    (agent as any).handleLine(JSON.stringify({
      type: 'llm_query_result',
      id: outbound.id,
      result: { text: 'ok', model: 'pi/gpt-5-mini' },
    }));

    const result = await pending;
    expect(result).toEqual({ text: 'ok', model: 'pi/gpt-5-mini' });

    agent.destroy();
  });

  it('resolves queryLlm with the exact returned text and model', async () => {
    const agent = new PiAgent(createConfig());
    const { sent } = installFakeSubprocess(agent);

    const pending = agent.queryLlm({ prompt: 'hi' });
    await flushMicrotasks();
    const id = sent[0]!.id as string;

    const expected: LLMQueryResult = {
      text: 'hello world',
      model: 'pi/gpt-5-mini',
      inputTokens: 7,
      outputTokens: 3,
    };

    (agent as any).handleLine(JSON.stringify({
      type: 'llm_query_result',
      id,
      result: expected,
    }));

    const result = await pending;
    expect(result).toEqual(expected);
    expect((agent as any).pendingLlmQueries.size).toBe(0);

    agent.destroy();
  });

  it('rejects queryLlm and fires refreshAndPushTokens on auth errors for OAuth connections', async () => {
    const agent = new PiAgent(createConfig({ authType: 'oauth' }));
    const { sent } = installFakeSubprocess(agent);

    // Stub refreshAndPushTokens so we can observe the auth-refresh attempt.
    let refreshAttempts = 0;
    (agent as any).refreshAndPushTokens = async () => {
      refreshAttempts++;
    };

    const pending = agent.queryLlm({ prompt: 'hi' });
    await flushMicrotasks();
    expect(sent).toHaveLength(1);

    // Simulate the subprocess dual-emit: generic `error` first (triggers
    // centralized auth refresh), then the targeted `llm_query_result` that
    // rejects the specific promise.
    (agent as any).handleLine(JSON.stringify({
      type: 'error',
      code: 'llm_query_error',
      message: 'HTTP 401: Unauthorized',
    }));

    // The generic error loop already rejected the pending query, so the targeted
    // result handler is a no-op. That's fine — the dual-emit is defense-in-depth.
    let rejection: Error | null = null;
    try {
      await pending;
    } catch (err) {
      rejection = err as Error;
    }

    expect(rejection).not.toBeNull();
    expect(rejection!.message).toContain('401');

    // Yield once so the async refresh closure schedules.
    await new Promise((r) => setTimeout(r, 0));
    expect(refreshAttempts).toBe(1);
    expect((agent as any).pendingLlmQueries.size).toBe(0);

    agent.destroy();
  });

  it('rejects queryLlm with a timeout message when no result arrives in time', async () => {
    const agent = new PiAgent(createConfig());
    installFakeSubprocess(agent);

    // Shrink the wait so we don't actually block for 120s in the test.
    // The implementation uses LLM_QUERY_TIMEOUT_MS via setTimeout; we intercept
    // setTimeout to fire the timer synchronously-ish.
    const originalSetTimeout = globalThis.setTimeout;
    (globalThis as any).setTimeout = ((fn: () => void) => {
      return originalSetTimeout(fn, 1);
    }) as typeof setTimeout;

    try {
      let rejection: Error | null = null;
      try {
        await agent.queryLlm({ prompt: 'hi' });
      } catch (err) {
        rejection = err as Error;
      }

      expect(rejection).not.toBeNull();
      expect(rejection!.message).toMatch(/timed out/i);
      expect((agent as any).pendingLlmQueries.size).toBe(0);
    } finally {
      (globalThis as any).setTimeout = originalSetTimeout;
    }

    agent.destroy();
  });

  it('rejects all pending queryLlm calls when the subprocess exits', async () => {
    const agent = new PiAgent(createConfig());
    installFakeSubprocess(agent);

    const p1 = agent.queryLlm({ prompt: 'one' });
    const p2 = agent.queryLlm({ prompt: 'two' });
    await flushMicrotasks();

    expect((agent as any).pendingLlmQueries.size).toBe(2);

    // Simulate subprocess death (the exit handler clears pending queries).
    // POO-247 review: handleSubprocessExit is (child, code, signal) — pass the
    // live handle so the stale-child guard does not ignore the event.
    (agent as any).handleSubprocessExit((agent as any).subprocess, 1, null);

    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('rejected');
    expect((r1 as PromiseRejectedResult).reason.message).toMatch(/subprocess exited/i);
    expect((r2 as PromiseRejectedResult).reason.message).toMatch(/subprocess exited/i);
    expect((agent as any).pendingLlmQueries.size).toBe(0);

    agent.destroy();
  });

  // POO-533（审查测试缺口）：信封两字段 thinkingLevel / strictModel 完整
  // 透传；LLMQueryRequest 形状保持不变（漂移守卫同款）。
  it('propagates thinkingLevel and strictModel on the RPC envelope without touching the request shape', async () => {
    const agent = new PiAgent(createConfig());
    const { sent } = installFakeSubprocess(agent);

    const request: LLMQueryRequest = { prompt: 'hello', model: 'tier-default-model' };
    const pending = agent.queryLlm(request, { thinkingLevel: 'high', strictModel: true });
    await flushMicrotasks();

    expect(sent).toHaveLength(1);
    const outbound = sent[0]!;
    expect(outbound.type).toBe('llm_query');
    expect(outbound.thinkingLevel).toBe('high');
    expect(outbound.strictModel).toBe(true);
    // 请求体形状不变：信封字段不渗入 LLMQueryRequest。
    expect(JSON.stringify(outbound.request)).toBe(JSON.stringify(request));

    (agent as any).handleLine(JSON.stringify({
      type: 'llm_query_result',
      id: outbound.id,
      result: { text: 'ok', model: 'tier-default-model' },
    }));
    expect(await pending).toEqual({ text: 'ok', model: 'tier-default-model' });

    // 缺省调用不带这两个字段（旧行为逐字节）。
    const plain = agent.queryLlm({ prompt: 'plain' });
    await flushMicrotasks();
    const plainOutbound = sent[1]!;
    expect('thinkingLevel' in plainOutbound).toBe(false);
    expect('strictModel' in plainOutbound).toBe(false);
    (agent as any).handleLine(JSON.stringify({
      type: 'llm_query_result',
      id: plainOutbound.id,
      result: { text: 'ok', model: 'm' },
    }));
    await plain;

    agent.destroy();
  });

  // POO-533（审查阻塞 2）：call_llm 显式点名的型号不被档位默认静默替换
  // ——「显式点名不改」与 queryLlm 的 honor request.model 契约。
  it('call_llm with a named model keeps request.model unchanged through tier resolution', async () => {
    const agent = new PiAgent(createConfig());
    const { sent } = installFakeSubprocess(agent);
    // 模拟武装：allowDelegate=true（档位解析路径激活）。
    (agent as any).allowDelegate = true;

    const executeSessionTool = (agent as any).executeSessionTool.bind(agent) as (
      toolName: string, args: Record<string, unknown>,
    ) => Promise<{ content: string; isError: boolean }>;
    const pending = executeSessionTool('call_llm', { prompt: 'do a focused subtask', model: 'named-model-X' });
    await flushMicrotasks();

    // 走了 llm_query 且 request.model 仍是点名的 X（策略在位——修复前的
    // 代码会把它静默替换成 tier-default-model）。
    const outbound = sent.find((m: any) => m.type === 'llm_query') as any;
    expect(outbound).toBeDefined();
    expect(outbound.request.model).toBe('named-model-X');
    expect(outbound.strictModel).toBeUndefined();

    (agent as any).handleLine(JSON.stringify({
      type: 'llm_query_result',
      id: outbound.id,
      result: { text: 'named ok', model: 'named-model-X' },
    }));
    const toolResult = await pending;
    expect(toolResult.isError).toBe(false);
    expect(toolResult.content).toContain('named ok');

    // 对照：省略型号时档位解析填入档默认 + strictModel（高 9 的另一半；
    // 策略在位——这正是「走了档位解析」的判别）。
    const pending2 = executeSessionTool('call_llm', { prompt: 'subtask without a model' });
    await flushMicrotasks();
    const outbound2 = sent.find((m: any) => m.type === 'llm_query' && m.request.prompt === 'subtask without a model') as any;
    expect(outbound2).toBeDefined();
    expect(outbound2.request.model).toBe('tier-default-model');
    expect(outbound2.strictModel).toBe(true);

    (agent as any).handleLine(JSON.stringify({
      type: 'llm_query_result',
      id: outbound2.id,
      result: { text: 'ok', model: 'm' },
    }));
    await pending2;

    agent.destroy();
  });
});
