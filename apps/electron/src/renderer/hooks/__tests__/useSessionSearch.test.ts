import { describe, it, expect } from 'bun:test'
import { startOfDay } from 'date-fns'
import { computeCollapsedPagination } from '../useSessionSearch'
import type { SessionMeta } from '@/atoms/sessions'

function makeSession(id: string, opts: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    workspaceId: 'ws-1',
    sessionStatus: 'in-progress',
    lastMessageAt: Date.parse('2026-03-05T10:00:00.000Z'),
    ...opts,
  }
}

describe('computeCollapsedPagination', () => {
  // 分组键＝本地零点的 ISO 串（startOfDay），随进程时区变化——用例里的折叠键
  // 统一按同源 startOfDay 动态构造，不再钉死字面 UTC 键（CNB runner
  // TZ=Asia/Shanghai 实录红，POO-628 run cnb-0vb-1kb45b5qn）。
  const absentKey = startOfDay(new Date(Date.parse('2026-03-05T10:00:00.000Z'))).toISOString()
  it('does not hide items when current view has only one group and that group is collapsed', () => {
    const sessions = [
      makeSession('s1'),
      makeSession('s2'),
    ]

    const result = computeCollapsedPagination(
      sessions,
      50,
      new Set([absentKey]),
      'date'
    )

    expect(result.paginatedItems.map(s => s.id)).toEqual(['s1', 's2'])
    expect(result.collapsedGroupsMeta).toEqual([])
    expect(result.hasMore).toBe(false)
  })

  it('still collapses normally when multiple groups exist', () => {
    const sessions = [
      makeSession('today', { lastMessageAt: Date.parse('2026-03-06T10:00:00.000Z') }),
      makeSession('yesterday', { lastMessageAt: Date.parse('2026-03-05T10:00:00.000Z') }),
      makeSession('older', { lastMessageAt: Date.parse('2026-03-04T10:00:00.000Z') }),
    ]

    // 分组键＝本地零点的 ISO 串（startOfDay），随进程时区变化——折叠键改为按
    // 「yesterday 的同源 startOfDay 键」动态构造，断言折叠机制语义（折叠/计数/
    // 其余展开）而不再钉死字面 UTC 键（CNB runner TZ=Asia/Shanghai 实录红，
    // POO-628 run cnb-0vb-1kb45b5qn）。
    const collapsedKey = startOfDay(new Date(Date.parse('2026-03-05T10:00:00.000Z'))).toISOString()

    const result = computeCollapsedPagination(
      sessions,
      50,
      new Set([collapsedKey]),
      'date'
    )

    expect(result.paginatedItems.map(s => s.id)).toEqual(['today', 'older'])
    expect(result.collapsedGroupsMeta).toEqual([{ key: collapsedKey, count: 1 }])
    expect(result.hasMore).toBe(false)
  })

  it('ignores collapsed keys that are not present in current view', () => {
    const sessions = [
      makeSession('a', { sessionStatus: 'in-progress' }),
      makeSession('b', { sessionStatus: 'done' }),
    ]

    const result = computeCollapsedPagination(
      sessions,
      50,
      new Set(['status-todo']),
      'status'
    )

    expect(result.paginatedItems.map(s => s.id)).toEqual(['a', 'b'])
    expect(result.collapsedGroupsMeta).toEqual([])
  })
})
