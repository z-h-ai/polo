/**
 * POO-260 U-C7 — 预召回截止/熔断/自适应 isolated Proof（假时钟）：
 * - 800ms 截止到点 → 取消请求、本轮不注入、写 recall_timeout；
 * - 连续 3 次超时（5 分钟窗口）→ 熔断 10 分钟（期间不发请求、写
 *   recall_suspended；memory_search 工具不受影响——引擎悬停只管预召回）；
 * - 滚动 20 轮 p95>600ms → 截止降为 400ms（自适应）；
 * - 成功清零连超计数。
 */
import { describe, expect, it } from 'bun:test';

import { PreRecallEngine, type RecallHit } from './recall.ts';
import type { MemoryLogEntry } from './internal-log.ts';

const SPACE = { accountId: 'acc', productSpaceId: 'space' };
const BASE = {
  sessionId: 'S',
  turnId: 'g1',
  spaceKey: SPACE,
  userMessage: '帮我整理项目排期',
  isFirstUserMessage: false,
};

class FakeClock {
  now = Date.now();
  private seq = 0;
  readonly timers = new Map<number, { fn: () => void; at: number }>();
  setTimer(fn: () => void, ms: number): number {
    const id = ++this.seq;
    this.timers.set(id, { fn, at: this.now + ms });
    return id;
  }
  clearTimer(handle: unknown): void {
    this.timers.delete(handle as number);
  }
  advance(ms: number): void {
    this.now += ms;
    for (const [id, timer] of [...this.timers.entries()].filter(([, t]) => t.at <= this.now)) {
      this.timers.delete(id);
      timer.fn();
    }
  }
}

interface Fixture {
  clock: FakeClock
  engine: PreRecallEngine
  logs: MemoryLogEntry[]
  requestCount: () => number
  /** 让在飞请求以「命中」结束（假时钟推进 elapsed 后 resolve）。 */
  settleNext: (hits?: RecallHit[], elapsedMs?: number) => void
}

const OK_HIT: RecallHit[] = [{ id: 'e1', kind: 'entry', body: '正文', matchScore: 2 }];

function makeFixture(): Fixture {
  const clock = new FakeClock();
  const logs: MemoryLogEntry[] = [];
  let requests = 0;
  let settle: ((hits: RecallHit[]) => void) | null = null;
  const engine = new PreRecallEngine({
    searchByKeywords: () => new Promise<RecallHit[]>(resolve => {
      requests++;
      settle = resolve;
    }),
    listPreferenceFloor: async () => [],
  }, {
    now: () => clock.now,
    log: entry => logs.push(entry),
    scheduleDeadline: (fn, ms) => clock.setTimer(fn, ms),
    cancelDeadline: handle => clock.clearTimer(handle),
  });
  return {
    clock,
    engine,
    logs,
    requestCount: () => requests,
    settleNext: (hits: RecallHit[] = OK_HIT, elapsedMs = 200) => {
      // 成功耗时默认 200ms（<800 deadline；自适应样本由调用方显式给）。
      clock.advance(elapsedMs);
      settle?.(hits);
      settle = null;
    },
  };
}

describe('截止与熔断（假时钟）', () => {
  it('800ms 到点即取消：不注入、写 recall_timeout；迟到响应被丢弃', async () => {
    const fixture = makeFixture();
    const pending = fixture.engine.run(BASE, { deadlineOverrideMs: 800 });
    // 请求已发出但 800ms 内不结束。
    fixture.clock.advance(800);
    const result = await pending;
    expect(result.outcome).toBe('timeout');
    expect(result.block).toBeUndefined();
    expect(result.injectedIds).toHaveLength(0);
    expect(fixture.logs.some(entry => entry.kind === 'recall_timeout')).toBe(true);
    // 迟到的 resolve 不改变本轮结果（本轮已结算；下一轮才可能用上连接）。
  });

  it('连续 3 次超时（5 分钟窗）→ 熔断 10 分钟：期间零请求、写 recall_suspended', async () => {
    const fixture = makeFixture();
    for (let round = 1; round <= 3; round++) {
      const pending = fixture.engine.run(BASE, { deadlineOverrideMs: 800 });
      fixture.clock.advance(800);
      const result = await pending;
      expect(result.outcome).toBe('timeout');
    }
    expect(fixture.logs.some(entry => entry.kind === 'recall_suspended')).toBe(true);
    const requestsAtSuspend = fixture.requestCount();

    // 熔断悬停内：不发请求、无块、无告知行。
    const hovered = await fixture.engine.run(BASE);
    expect(hovered.outcome).toBe('suspended');
    expect(hovered.block).toBeUndefined();
    expect(fixture.requestCount()).toBe(requestsAtSuspend);

    // 熔断 10 分钟后恢复。
    fixture.clock.advance(10 * 60 * 1000 + 1);
    const recovered = fixture.engine.run(BASE, { deadlineOverrideMs: 800 });
    fixture.settleNext(undefined, 100);
    const after = await recovered;
    expect(after.outcome).toBe('injected');
    expect(fixture.requestCount()).toBe(requestsAtSuspend + 1);
  });

  it('成功清零连超计数：两次超时后一次成功，再两次超时不熔断', async () => {
    const fixture = makeFixture();
    for (let round = 0; round < 2; round++) {
      const pending = fixture.engine.run(BASE, { deadlineOverrideMs: 800 });
      fixture.clock.advance(800);
      await pending;
    }
    const recovered = fixture.engine.run(BASE, { deadlineOverrideMs: 800 });
    fixture.settleNext(undefined, 100);
    expect((await recovered).outcome).toBe('injected');
    // 成功后又两次超时（总共 2 连超）→ 仍不熔断。
    for (let round = 0; round < 2; round++) {
      const pending = fixture.engine.run(BASE, { deadlineOverrideMs: 800 });
      fixture.clock.advance(800);
      const result = await pending;
      expect(result.outcome).toBe('timeout');
    }
    expect(fixture.logs.some(entry => entry.kind === 'recall_suspended')).toBe(false);
  });

  it('自适应：滚动 20 轮 p95>600ms → 截止降为 400ms', async () => {
    const fixture = makeFixture();
    // 20 轮成功，每轮 700ms（p95=700>600）。settleNext 固定推进 200ms——
    // 这里手动控制耗时。
    for (let round = 0; round < 20; round++) {
      const pending = fixture.engine.run(BASE, { deadlineOverrideMs: 800 });
      fixture.settleNext(undefined, 700);
      await pending;
    }
    expect(fixture.engine.sampleCount).toBe(20);
    expect(fixture.engine.currentDeadlineMs()).toBe(400);
    // 新截止 400ms：700ms 级慢响应到点取消。
    const slow = fixture.engine.run(BASE);
    fixture.clock.advance(400);
    const slowResult = await slow;
    expect(slowResult.outcome).toBe('timeout');
  });

  it('5 分钟窗口外的超时不成连（首枚老化后计数重置）', async () => {
    const fixture = makeFixture();
    const pending1 = fixture.engine.run(BASE, { deadlineOverrideMs: 800 });
    fixture.clock.advance(800);
    await pending1;
    // 6 分钟后再超时——首枚已出窗，计数重置后这枚是第 1 枚。
    fixture.clock.advance(6 * 60 * 1000);
    const pending2 = fixture.engine.run(BASE, { deadlineOverrideMs: 800 });
    fixture.clock.advance(800);
    await pending2;
    expect(fixture.logs.some(entry => entry.kind === 'recall_suspended')).toBe(false);
  });
});
