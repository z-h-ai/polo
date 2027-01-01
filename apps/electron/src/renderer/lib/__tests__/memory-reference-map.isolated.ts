/**
 * POO-260 批 3 复查 m⑤ — the ChatDisplay 读面契约 for the 「参考了 N 条记忆」
 * 注入集（buildStampedMemoryReferenceMap）：
 * - 键＝最终答复消息的 message.id（turn.response.messageId 正是它——
 *   turn-utils 给 response 标注底层消息 id），turn.turnId（轮内首条消息 id）
 *   **查不到**正是 P1-3 修的错键路径；
 * - 中间分段（isIntermediate）无盖章；旁链消息即便带盖章也按自己的 id 独立
 *   建键（盖章门在服务端 isFinalMainlineMessage——见 memory-recall-slot
 *   的旁链用例）；
 * - 同 message 内按 id 去重、via='injected'、title 透传；
 * - text_complete 事件透传（P1-2）让同一 map 在实时会话与重载两面同值。
 */
import { describe, expect, it } from 'bun:test'
import { buildStampedMemoryReferenceMap } from '../memory-reference-map'

describe('批 3 复查 m⑤ — 注入集读面（message.id 键）', () => {
  it('键＝message.id；turn.response.messageId 命中，turn.turnId（首条消息 id）不命中', () => {
    const messages = [
      // 含工具调用轮：首条 assistant 消息（turn.turnId 来源）没有盖章，
      // 最终答复消息（turn.response.messageId 来源）带注入集。
      { id: 'm-first', role: 'assistant', turnId: 'msg_first', isIntermediate: false },
      { id: 'm-final', role: 'assistant', turnId: 'msg_first', memoryReferences: [{ id: 'e1', title: '沟通风格' }] },
    ]
    const map = buildStampedMemoryReferenceMap(messages)
    expect(Object.keys(map)).toEqual(['m-final'])
    // turn.response.messageId = 'm-final' → 命中；turn.turnId = 'm-first' → undefined。
    expect(map['m-final']).toEqual([{ id: 'e1', title: '沟通风格', via: 'injected' }])
    expect(map['m-first']).toBeUndefined()
  })

  it('同 message 按 id 去重；无 id/无盖章/非 assistant 不建键', () => {
    const messages = [
      { id: 'm1', role: 'assistant', memoryReferences: [{ id: 'e1' }, { id: 'e1', title: '重复的' }, { id: 'e2', title: '第二条' }] },
      { id: 'm2', role: 'assistant', memoryReferences: [] },
      { role: 'assistant', memoryReferences: [{ id: 'e9' }] }, // 无 id
      { id: 'u1', role: 'user', memoryReferences: [{ id: 'e8' }] }, // 非 assistant
    ]
    const map = buildStampedMemoryReferenceMap(messages)
    expect(map['m1']).toEqual([{ id: 'e1', via: 'injected' }, { id: 'e2', title: '第二条', via: 'injected' }])
    expect(map['m2']).toBeUndefined()
    expect(Object.keys(map)).toEqual(['m1'])
  })

  it('空输入 → 空 map（行不渲染由组件处理）', () => {
    expect(buildStampedMemoryReferenceMap(undefined)).toEqual({})
    expect(buildStampedMemoryReferenceMap([])).toEqual({})
  })
})
