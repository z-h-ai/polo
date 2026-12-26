import { afterEach, describe, expect, it, mock } from 'bun:test';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';

/**
 * POO-534 — 出场① 的系统兜底提示：判定纯函数（judgeBatchDelegateNudge，
 * shared — Pi 通道的工具包装层追加点与 Claude 通道的 PreToolUse
 * additionalContext 共用同一判定与同一字节文案）。
 *
 * Card contracts pinned here (plan §3.6):
 *  - 不同路径数达门槛才提示（DELEGATE_RUNTIME.batchThreshold）;
 *  - 每轮最多一次（alreadyNudged）;
 *  - 已调用过 delegate 不提示;
 *  - delegate 不可用不提示.
 */

const FLAGS_DEFAULTS = { ...TURN_RUNTIME_FLAGS };
const flags = { ...TURN_RUNTIME_FLAGS };
mock.module('../../../shared/src/turn-runtime-flags.ts', () => ({ TURN_RUNTIME_FLAGS: flags }));

afterEach(() => { Object.assign(flags, FLAGS_DEFAULTS); });

const { judgeBatchDelegateNudge, BATCH_DELEGATE_NUDGE_TEXT } = await import('../../../shared/src/agent/delegate/batch-nudge.ts');
const { resolveDelegateRuntimeParams, resetDelegateRuntimeParamsCacheForTests } = await import('../../../shared/src/agent/delegate/runtime-params.ts');

const baseInput = {
  distinctReadPaths: 3,
  delegateCalled: false,
  delegateAvailable: true,
  batchThreshold: 3,
  alreadyNudged: false,
};

describe('POO-534 — 出场① 判定 (judgeBatchDelegateNudge)', () => {
  it('不同路径数达门槛才提示：恰好等于门槛提示，低于门槛不提示', () => {
    expect(judgeBatchDelegateNudge({ ...baseInput, distinctReadPaths: 3 })).toBe(true);
    expect(judgeBatchDelegateNudge({ ...baseInput, distinctReadPaths: 2 })).toBe(false);
    expect(judgeBatchDelegateNudge({ ...baseInput, distinctReadPaths: 10 })).toBe(true);
  });

  it('每轮最多一次：alreadyNudged 后不再提示', () => {
    expect(judgeBatchDelegateNudge({ ...baseInput, alreadyNudged: true })).toBe(false);
  });

  it('已调用过 delegate 不提示', () => {
    expect(judgeBatchDelegateNudge({ ...baseInput, delegateCalled: true })).toBe(false);
  });

  it('delegate 不可用不提示（fail closed——旗标关/无策略/工具未注册都算不可用）', () => {
    expect(judgeBatchDelegateNudge({ ...baseInput, delegateAvailable: false })).toBe(false);
  });

  it('门槛 ≤ 0 视为判定关闭', () => {
    expect(judgeBatchDelegateNudge({ ...baseInput, batchThreshold: 0 })).toBe(false);
    expect(judgeBatchDelegateNudge({ ...baseInput, batchThreshold: -1 })).toBe(false);
  });

  it('门槛消费 DELEGATE_RUNTIME.batchThreshold 的解析值（默认 3；环境覆盖随之取值）', () => {
    resetDelegateRuntimeParamsCacheForTests();
    expect(resolveDelegateRuntimeParams().batchThreshold).toBe(3);
    // An env override flows through (the same params the wrapper reads).
    process.env.POLO_DELEGATE_RUNTIME_PARAMS = JSON.stringify({ batchThreshold: 5 });
    try {
      resetDelegateRuntimeParamsCacheForTests();
      expect(resolveDelegateRuntimeParams().batchThreshold).toBe(5);
      expect(judgeBatchDelegateNudge({ ...baseInput, distinctReadPaths: 4, batchThreshold: 5 })).toBe(false);
      expect(judgeBatchDelegateNudge({ ...baseInput, distinctReadPaths: 5, batchThreshold: 5 })).toBe(true);
    } finally {
      delete process.env.POLO_DELEGATE_RUNTIME_PARAMS;
      resetDelegateRuntimeParamsCacheForTests();
    }
  });

  it('固定文案是确定性字节（两通道共用；无时间/计数/会话状态）', () => {
    expect(BATCH_DELEGATE_NUDGE_TEXT.startsWith('<system-reminder>')).toBe(true);
    expect(BATCH_DELEGATE_NUDGE_TEXT.endsWith('</system-reminder>')).toBe(true);
    expect(BATCH_DELEGATE_NUDGE_TEXT).toContain('tier "gatekeeper"');
    expect(BATCH_DELEGATE_NUDGE_TEXT).toContain('tier "runner"');
    expect(BATCH_DELEGATE_NUDGE_TEXT).toContain('`delegate`');
  });
});
