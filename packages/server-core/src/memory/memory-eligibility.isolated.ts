/**
 * POO-260 U-C3 — computeMemoryEligibility 真值表（D12 入口矩阵）。
 *
 * 覆盖：五种 invocationSource × 用户开关 × hidden × isMini × 空间围栏 ×
 * 运营开关 × 登录态 × 自动任务运行来源。全部输入注入——无运行时依赖。
 * 与 computeProjectContextEligibility 的关键差异单独钉住：messaging 合格。
 */
import { describe, expect, it } from 'bun:test';
import { computeMemoryEligibility, isMemoryEligibleTurnSource, memoryEligibilityReason, type MemoryEligibilityInput } from './eligibility.ts';

const BASE: MemoryEligibilityInput = {
  operationsEnabled: true,
  userSwitchEnabled: true,
  accountId: 'acc-1',
  sessionProductSpaceId: 'space-1',
  activeProductSpaceId: 'space-1',
  activeTurnSource: 'desktop',
  hidden: false,
  isMini: false,
  automationRun: false,
};

function given(overrides: Partial<MemoryEligibilityInput>): MemoryEligibilityInput {
  return { ...BASE, ...overrides };
}

describe('computeMemoryEligibility — 真值表', () => {
  it('五种 invocationSource：desktop/messaging 合格，automation/headless/internal 不合格', () => {
    expect(computeMemoryEligibility(given({ activeTurnSource: 'desktop' }))).toBe(true);
    // 与项目上下文矩阵相反——messaging 合格（D12 明令不复用那个函数）。
    expect(computeMemoryEligibility(given({ activeTurnSource: 'messaging' }))).toBe(true);
    expect(computeMemoryEligibility(given({ activeTurnSource: 'automation' }))).toBe(false);
    expect(computeMemoryEligibility(given({ activeTurnSource: 'headless' }))).toBe(false);
    expect(computeMemoryEligibility(given({ activeTurnSource: 'internal' }))).toBe(false);
    // 缺省语义 'internal'（sendMessage 未显式带源）：undefined 不合格。
    expect(computeMemoryEligibility(given({ activeTurnSource: undefined }))).toBe(false);
  });

  it('用户开关关（服务端权威；pm_disabled 同样不合格）→ 不合格', () => {
    expect(computeMemoryEligibility(given({ userSwitchEnabled: false }))).toBe(false);
  });

  it('运营开关关 → 不合格（运营不配即关）', () => {
    expect(computeMemoryEligibility(given({ operationsEnabled: false }))).toBe(false);
  });

  it('未登录（accountId 空）→ 不合格', () => {
    expect(computeMemoryEligibility(given({ accountId: null }))).toBe(false);
    expect(computeMemoryEligibility(given({ accountId: undefined }))).toBe(false);
    expect(computeMemoryEligibility(given({ accountId: '' }))).toBe(false);
  });

  it('空间围栏：会话空间必须等于当前已提交空间；无空间 fail closed', () => {
    expect(computeMemoryEligibility(given({ sessionProductSpaceId: 'space-2' }))).toBe(false);
    expect(computeMemoryEligibility(given({ activeProductSpaceId: null }))).toBe(false);
    expect(computeMemoryEligibility(given({ sessionProductSpaceId: null }))).toBe(false);
    expect(computeMemoryEligibility(given({ sessionProductSpaceId: undefined }))).toBe(false);
  });

  it('hidden / isMini / automationRun → 不合格；子智能体不因 desktop 来源豁免', () => {
    expect(computeMemoryEligibility(given({ hidden: true }))).toBe(false);
    expect(computeMemoryEligibility(given({ isMini: true }))).toBe(false);
    expect(computeMemoryEligibility(given({ automationRun: true }))).toBe(false);
    expect(computeMemoryEligibility(given({ isMini: true, activeTurnSource: 'desktop' }))).toBe(false);
  });

  it('undefined 的 hidden/isMini/automationRun 读作未设（≠ true）→ 仍按其余条件判定', () => {
    expect(computeMemoryEligibility(given({ hidden: undefined, isMini: undefined, automationRun: undefined }))).toBe(true);
  });

  it('全条件同时满足才合格（与门语义）', () => {
    expect(computeMemoryEligibility(BASE)).toBe(true);
    // desktop + 一项不满足即翻 false。
    expect(computeMemoryEligibility(given({ operationsEnabled: false, userSwitchEnabled: false }))).toBe(false);
  });
});

describe('isMemoryEligibleTurnSource — 类型收窄面', () => {
  it('仅 desktop/messaging 为真', () => {
    expect(isMemoryEligibleTurnSource('desktop')).toBe(true);
    expect(isMemoryEligibleTurnSource('messaging')).toBe(true);
    expect(isMemoryEligibleTurnSource('automation')).toBe(false);
    expect(isMemoryEligibleTurnSource('headless')).toBe(false);
    expect(isMemoryEligibleTurnSource('internal')).toBe(false);
    expect(isMemoryEligibleTurnSource(undefined)).toBe(false);
  });
});

describe('P2 审查：switch 缓存无行（unknown）如实透传', () => {
  it('userSwitchEnabled undefined → 不合格且 reason=switch:unknown（不折写成 off）', () => {
    const input = {
      operationsEnabled: true,
      userSwitchEnabled: undefined,
      accountId: 'acc',
      sessionProductSpaceId: 'space',
      activeProductSpaceId: 'space',
      activeTurnSource: 'desktop' as const,
      hidden: false,
      isMini: false,
    };
    expect(computeMemoryEligibility(input)).toBe(false);
    expect(memoryEligibilityReason(input)).toBe('switch:unknown');
    // 显式 false → switch:off。
    expect(memoryEligibilityReason({ ...input, userSwitchEnabled: false })).toBe('switch:off');
  });
});
