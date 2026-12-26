/**
 * POO-534 — 出场① 的系统兜底提示（Plan §3.6）。
 *
 * 判定是纯函数，主进程与 worker 共用（Pi 通道在工具包装层追加点消费、
 * Claude 通道在 PreToolUse 的 additionalContext 消费；两处各自维护本回合
 * 的读取路径集合与 delegate 调用标记，判定本身无状态）。每轮最多提示
 * 一次由调用方的 alreadyNudged 标记承载。
 *
 * 判定（Plan §3.6 原文）：本轮主 agent 读取的不同路径数达到「够分量门槛
 * （一批）」（DELEGATE_RUNTIME.batchThreshold，默认 3），且尚未调用过
 * delegate，且 delegate 可用。
 *
 * 本模块不得依赖 pi-agent-server / server-core；固定文案确定（无时间、
 * 无会话可变状态），两通道消费同一字节。
 */

/** 出场① 的固定提示文案（Pi 工具包装层追加与 Claude additionalContext 同一字节）。 */
export const BATCH_DELEGATE_NUDGE_TEXT = [
  '<system-reminder>',
  'This turn is reading a countable batch of files or sources one by one.',
  'When a task amounts to a countable batch (one item per source/file), use the `delegate` tool instead of reading every item yourself:',
  'define the rule once (tier "gatekeeper"), then dispatch ONE `delegate` call per item (tier "runner", with the `item` field: index/total of the batch) asking for the relevant content WITH verbatim evidence and the uncertain items marked.',
  'Re-check uncertain or sampled items with the gatekeeper tier, then write the final synthesis yourself.',
  'If some items come back missing or incomplete, dispatch the missing ones (the per-turn budget gate may refuse) or do them yourself.',
  '</system-reminder>',
].join('\n');

/** 判定输入（调用方从本回合的追踪状态取值；本模块不追踪）。 */
export interface BatchNudgeJudgmentInput {
  /** 本轮主 agent 读取的不同路径数。 */
  distinctReadPaths: number;
  /** 本轮是否已经调用过 `delegate`。 */
  delegateCalled: boolean;
  /** `delegate` 工具本轮是否可用（已注册）。 */
  delegateAvailable: boolean;
  /** 够分量门槛（一批）——DELEGATE_RUNTIME.batchThreshold 的解析值。 */
  batchThreshold: number;
  /** 本轮是否已经提示过（每轮最多一次）。 */
  alreadyNudged: boolean;
}

/**
 * 出场① 兜底提示判定。全部条件同时成立才提示：
 * 未提示过 && delegate 可用 && 本轮没调用过 delegate && 不同路径数 ≥ 门槛。
 * 门槛 ≤ 0 视为判定关闭（不提示）。
 */
export function judgeBatchDelegateNudge(input: BatchNudgeJudgmentInput): boolean {
  if (input.alreadyNudged) return false;
  if (!input.delegateAvailable) return false;
  if (input.delegateCalled) return false;
  if (!(input.batchThreshold > 0)) return false;
  return input.distinctReadPaths >= input.batchThreshold;
}
