/**
 * POO-260 U-C12 — the 「参考了 N 条记忆」注入集的读面（批 3 复查 P1-3 抽出
 * 纯函数可测）。
 *
 * 服务端把预召回注入集盖在**最终答复消息**上（takeMemoryReferencesForTurn
 * 生产调用）；渲染层按键＝message.id 建 map，查＝turn.response.messageId
 * （turn-utils 给 response 标注底层消息 id）。此前按 turn.turnId 建键——
 * turn.turnId 取轮内首条消息 id（Claude 每 API 消息一个新 id），含工具调用
 * 轮重载后查不到。
 */

import type { MemoryReferenceItem } from '@polo-ai/ui'

interface StampedMessageShape {
  id?: string
  role?: string
  turnId?: string
  memoryReferences?: Array<{ id: string; title?: string }>
}

/** 纯函数：把盖章消息按 message.id 折叠成注入集 map（同 id 去重、via=注入）。 */
export function buildStampedMemoryReferenceMap(
  messages: ReadonlyArray<StampedMessageShape> | undefined | null,
): Record<string, MemoryReferenceItem[]> {
  const map: Record<string, MemoryReferenceItem[]> = {}
  if (!messages) return map
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const refs = message.memoryReferences
    if (!Array.isArray(refs) || refs.length === 0 || !message.id) continue
    const list = map[message.id] ?? (map[message.id] = [])
    for (const ref of refs) {
      if (list.some(existing => existing.id === ref.id)) continue
      list.push({ id: ref.id, ...(ref.title ? { title: ref.title } : {}), via: 'injected' })
    }
  }
  return map
}
