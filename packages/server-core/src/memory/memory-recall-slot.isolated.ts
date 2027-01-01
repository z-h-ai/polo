/**
 * POO-260 顺带①（第三轮 review P2）— 预召回结果槽位机制直接单元测试。
 *
 * 批 3 更新：`takeMemoryReferencesForTurn` 的生产接线已落地（SessionManager
 * text_complete 经 stampMemoryReferencesOnFinalMessage 调用——本文件含其
 * 旁链/中间消息盖章门用例）。本文件直接实例化 SessionManager（构造轻量），
 * 把两处 scope 解析（trusted scope／资格输入）换成受控桩——被测对象是
 * SessionManager 的槽位生命周期（memoryRecallResultBySession）：
 * - begin：发起预召回 promise；结果落独立槽位（await 不消费它）；
 * - await：取回预召回块后清 memoryRecallBySession 装配条目（finally）——
 *   结果槽位独立仍在；
 * - take：从槽位读 injectedIds（读后清）；
 * - 下轮 begin：先清上一轮未消费残留（结果绝不串轮）；
 * - 批 3 复查 P1-1：盖章只认主链终稿（旁链/中间消息不读槽）。
 */
import { describe, expect, it } from 'bun:test';
import { SessionManager } from '../sessions/SessionManager.ts';
import type { MemoryEligibilityInput } from './eligibility.ts';
import type { PreRecallResult } from './recall.ts';

/** 参数类型从公开方法上取（ManagedSession 未导出）。 */
type ManagedLike = Parameters<SessionManager['takeMemoryReferencesForTurn']>[0];

const ELIGIBLE: MemoryEligibilityInput = {
  operationsEnabled: true,
  userSwitchEnabled: true,
  accountId: 'acc',
  sessionProductSpaceId: 'space',
  activeProductSpaceId: 'space',
  activeTurnSource: 'desktop',
  hidden: false,
  isMini: false,
};

const injected = (ids: string[]): PreRecallResult => ({
  outcome: 'injected',
  injectedIds: ids,
  block: `<system-reminder>记忆块（${ids.join(',')}）</system-reminder>`,
  keywords: ['关键词'],
  elapsedMs: 1,
});

interface Internals {
  memoryRecallBySession: Map<string, { promise: Promise<string | null> }>
  memoryRecallResultBySession: Map<string, PreRecallResult>
  preRecallEngineOnce: { run(): Promise<PreRecallResult> } | null
  memoryEligibilityInput: () => MemoryEligibilityInput
  memorySpaceKeyFor: () => { accountId: string; productSpaceId: string } | null
  beginMemoryPreRecall: (managed: ManagedLike, message: string, source: string) => void
  awaitMemoryPreRecall: (managed: ManagedLike) => Promise<string | null>
  stampMemoryReferencesOnFinalMessage: (managed: ManagedLike, message: { isIntermediate?: boolean; parentToolUseId?: string; memoryReferences?: Array<{ id: string }> }) => void
}

function makeHarness(): {
  sm: SessionManager
  internals: Internals
  managed: ManagedLike
  nextResult: (result: PreRecallResult | Error) => void
} {
  const sm = new SessionManager();
  const internals = sm as unknown as Internals;
  // scope 解析两处换成受控桩（被测对象是槽位机制，不是 trusted scope/资格）。
  internals.memoryEligibilityInput = () => ELIGIBLE;
  internals.memorySpaceKeyFor = () => ({ accountId: 'acc', productSpaceId: 'space' });
  let script: PreRecallResult | Error = { outcome: 'no_hits', injectedIds: [], keywords: [], elapsedMs: 0 };
  // 引擎桩：getter 见 preRecallEngineOnce 非空即用，不建真引擎/真 client。
  internals.preRecallEngineOnce = {
    run: async () => {
      if (script instanceof Error) throw script;
      return script;
    },
  };
  const managed = {
    id: 'S',
    messages: [{ id: 'S-m1', role: 'user', timestamp: 1 }],
    processingGeneration: 1,
  } as unknown as ManagedLike;
  return { sm, internals, managed, nextResult: result => { script = result; } };
}

describe('顺带①：预召回结果槽位机制（takeMemoryReferencesForTurn）', () => {
  it('awaitMemoryPreRecall 完成后 take 仍拿到 injectedIds（await 清的是装配条目，槽位仍在）；读后清', async () => {
    const { sm, internals, managed, nextResult } = makeHarness();
    nextResult(injected(['e1', 'e2']));
    internals.beginMemoryPreRecall(managed, '用户第一问', 'desktop');
    const block = await internals.awaitMemoryPreRecall(managed);
    expect(block).toContain('e1');
    // await 的 finally 已清 memoryRecallBySession 装配条目；结果槽位独立仍在。
    expect(internals.memoryRecallBySession.has('S')).toBe(false);
    expect(internals.memoryRecallResultBySession.has('S')).toBe(true);
    expect(sm.takeMemoryReferencesForTurn(managed)).toEqual([{ id: 'e1' }, { id: 'e2' }]);
    // 读后清：同轮再取为空，绝不重复产出「参考了」行。
    expect(sm.takeMemoryReferencesForTurn(managed)).toEqual([]);
  });

  it('下一轮 begin 清掉上一轮未消费的槽位残留（结果不串轮）', async () => {
    const { sm, internals, managed, nextResult } = makeHarness();
    nextResult(injected(['e1']));
    internals.beginMemoryPreRecall(managed, '用户第一问', 'desktop');
    await internals.awaitMemoryPreRecall(managed);
    expect(internals.memoryRecallResultBySession.get('S')?.injectedIds).toEqual(['e1']);
    // 第二轮 begin（上一轮 take 未被调用）：先清残留，再发起本轮。
    nextResult(injected(['e2']));
    internals.beginMemoryPreRecall(managed, '用户第二问', 'desktop');
    expect(internals.memoryRecallResultBySession.has('S')).toBe(false);
    await internals.awaitMemoryPreRecall(managed);
    expect(sm.takeMemoryReferencesForTurn(managed)).toEqual([{ id: 'e2' }]);
    expect(sm.takeMemoryReferencesForTurn(managed)).toEqual([]);
  });

  it('引擎故障轮：await 折 null、槽位被清、take 不产出', async () => {
    const { sm, internals, managed, nextResult } = makeHarness();
    nextResult(new Error('recall down'));
    internals.beginMemoryPreRecall(managed, '用户第一问', 'desktop');
    await expect(internals.awaitMemoryPreRecall(managed)).resolves.toBeNull();
    expect(internals.memoryRecallResultBySession.has('S')).toBe(false);
    expect(sm.takeMemoryReferencesForTurn(managed)).toEqual([]);
  });

  // 批 3 复查 A1：上轮注入未消费＋下轮不合格（spaceKey null）→ begin 语义
  // ＝每轮开始即清上一轮结果；不合格提前返回分支同样清槽位，take 返回空。
  // （修前实跑复现：残留 [old] 后下一轮 spaceKey=null，take 仍返回 [old]。）
  // 批 3 复查 P1-1：盖章只认主链终稿——旁链终稿（isIntermediate:false＋
  // parentToolUseId）不读槽。修前真实 processEvent 复现：旁链先到盖走
  // [e1,e2] 并清槽、主终稿 undefined。
  it('旁链先到：不读槽不清槽；随后主链终稿拿到完整注入集', async () => {
    const { sm, internals, managed, nextResult } = makeHarness();
    nextResult(injected(['e1', 'e2']));
    internals.beginMemoryPreRecall(managed, '用户第一问', 'desktop');
    // 预召回 promise 已结（结果落独立槽位——await 清的是装配条目，槽位仍在）。
    await internals.awaitMemoryPreRecall(managed);
    // 旁链终稿先到（claude event-adapter 形状）。
    const sidechain: { isIntermediate: boolean; parentToolUseId: string; memoryReferences?: Array<{ id: string }> } = { isIntermediate: false, parentToolUseId: 'side-1' };
    internals.stampMemoryReferencesOnFinalMessage(managed, sidechain);
    expect(sidechain.memoryReferences).toBeUndefined();
    // 槽位未被旁链读走。
    expect(internals.memoryRecallResultBySession.get('S')?.injectedIds).toEqual(['e1', 'e2']);
    // 主链终稿随后到——拿到完整注入集（读后清）。
    const mainline: { isIntermediate: boolean; memoryReferences?: Array<{ id: string }> } = { isIntermediate: false };
    internals.stampMemoryReferencesOnFinalMessage(managed, mainline);
    expect(mainline.memoryReferences).toEqual([{ id: 'e1' }, { id: 'e2' }]);
    expect(internals.memoryRecallResultBySession.has('S')).toBe(false);
  });

  it('中间分段与旁链一律不盖章；主链终稿盖（isFinalMainlineMessage 门）', async () => {
    const { sm, internals, managed, nextResult } = makeHarness();
    nextResult(injected(['e1']));
    internals.beginMemoryPreRecall(managed, '用户第一问', 'desktop');
    await internals.awaitMemoryPreRecall(managed);
    const intermediate: { isIntermediate: boolean; memoryReferences?: Array<{ id: string }> } = { isIntermediate: true };
    internals.stampMemoryReferencesOnFinalMessage(managed, intermediate);
    expect(intermediate.memoryReferences).toBeUndefined();
    expect(internals.memoryRecallResultBySession.get('S')?.injectedIds).toEqual(['e1']);
    const sidechainIntermediate: { isIntermediate: boolean; parentToolUseId: string; memoryReferences?: Array<{ id: string }> } = { isIntermediate: true, parentToolUseId: 'side-1' };
    internals.stampMemoryReferencesOnFinalMessage(managed, sidechainIntermediate);
    expect(sidechainIntermediate.memoryReferences).toBeUndefined();
    const mainline: { isIntermediate: boolean; parentToolUseId: undefined; memoryReferences?: Array<{ id: string }> } = { isIntermediate: false, parentToolUseId: undefined };
    internals.stampMemoryReferencesOnFinalMessage(managed, mainline);
    expect(mainline.memoryReferences).toEqual([{ id: 'e1' }]);
  });

  it('上轮注入未消费＋下轮不合格（spaceKey null）→ take 返回空（残留不跨轮泄漏）', async () => {
    const { sm, internals, managed, nextResult } = makeHarness();
    nextResult(injected(['old']));
    internals.beginMemoryPreRecall(managed, '用户第一问', 'desktop');
    await internals.awaitMemoryPreRecall(managed);
    expect(internals.memoryRecallResultBySession.get('S')?.injectedIds).toEqual(['old']);
    // 第二轮：空间围栏不过（spaceKey null）——提前返回分支；槽位必须已清。
    internals.memorySpaceKeyFor = () => null;
    nextResult(injected(['new']));
    internals.beginMemoryPreRecall(managed, '用户第二问', 'desktop');
    expect(internals.memoryRecallResultBySession.has('S')).toBe(false);
    expect(sm.takeMemoryReferencesForTurn(managed)).toEqual([]);
  });
});
