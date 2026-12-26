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

/** 出场① 的固定提示文案（Pi 工具包装层追加与 Claude additionalContext 同一字节）。
 * MS-01 真机修正（strong-directive form）：真机上模型收到旧文案后无视并继续
 * 自读——改为强指令形态（MUST / 禁止自读＋正例调用），文案保持确定性。 */
export const BATCH_DELEGATE_NUDGE_TEXT = [
  '<system-reminder>',
  'STOP reading the files yourself. This turn is processing a countable batch (one item per source/file), and the `delegate` tool is the ONLY way to work a batch like this: reading the items one by one yourself is NOT acceptable batch processing.',
  'You MUST dispatch ONE `delegate` call PER ITEM now — all the calls together in your NEXT message so they run in parallel:',
  'delegate({ "title": "<short item label, e.g. 劳动合同-02>", "task": "Read /workspace/劳动合同-02.md. Extract: the two parties, key dates, salary/amounts, termination and liability clauses. For EVERY finding quote the original text verbatim and cite the file path. Mark anything you could not verify in `uncertain`.", "tier": "runner", "item": { "batchId": "batch-1", "index": 2, "total": 12 } })',
  'Rules for the dispatch:',
  '- tier "runner" for per-item reading/extraction; set `item` {batchId, index, total} for EVERY call of the batch.',
  '- NEVER re-read an item yourself after dispatching it — the sub-brain reads it; you consume its structured result.',
  '- After the results: re-check uncertain or sampled items with tier "gatekeeper", then write the final synthesis yourself from the returned conclusions + evidence.',
  '- If some items come back missing or incomplete, dispatch the missing ones (the per-turn budget gate may refuse) or do them yourself.',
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
