/**
 * POO-260 U-C12 — 「参考了」行注入集的盖章判定（批 3 复查 P1-1 抽出可测）。
 *
 * 只读走注入槽的消息形状＝**主链终稿**：
 * - isIntermediate === true → 中间分段，不是终稿；
 * - parentToolUseId 存在 → 子智能体旁链终稿（claude event-adapter 发
 *   isIntermediate:false + parentToolUseId）——旁链先到若也读槽，会把注入集
 *   清空、主终稿拿不到（复查真实 processEvent 复现）。与 SessionManager
 *   text_complete 处理器内两处先例同口径（!event.parentToolUseId 才算主链）。
 */

export interface StampableMessageShape {
  isIntermediate?: boolean
  parentToolUseId?: string
}

export function isFinalMainlineMessage(message: StampableMessageShape): boolean {
  return message.isIntermediate !== true
    && (message.parentToolUseId === undefined || message.parentToolUseId === null)
}
