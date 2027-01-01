// POO-260 U-C12 — the memory chat face in isolation:
// - MemoryNoticeLine: the 「已记住：……」 line renders same-form first and later
//   (M6/终案), collapses/expands, the disclosure layer carries the 四样＋三来源
//   ＋不回填 facts and the manage entry; empty message renders nothing.
// - MemoryReferencesLine: entry items ride onOpenMemoryEntry; history items
//   (sourceSessionId) ride onOpenHistorySession — the handler returning false
//   shows the notOnDevice hint (不静默), returning true does not; a badge marks
//   history items.
// - parseMemoryRefs: merges the injected set with memory_search tool hits
//   (MEMORY_SEARCH_RESULT_V1 trailing JSON), dedupes by id (tool hit's title
//   wins), ignores malformed bodies and non-memory_search tools, caps at 100.
import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()
// The zh literals (「已记住」/「参考了 N 条记忆」/notOnDevice 原文) ARE the Spec
// strings under test — pin the locale (same discipline as ProjectReferencesRow).
i18n.changeLanguage('zh-Hans')

const { render, screen, fireEvent, cleanup, waitFor } = await import('@testing-library/react')
const { MemoryNoticeLine } = await import('../MemoryNoticeLine')
const { MemoryReferencesLine } = await import('../MemoryReferencesLine')
const { parseMemoryRefs } = await import('../memory-refs')

function tree(component: React.ComponentType<Record<string, unknown>>, props: Record<string, unknown>) {
  return createElement(I18nextProvider, { i18n }, createElement(component, props))
}

afterEach(() => {
  cleanup()
  i18n.changeLanguage('zh-Hans')
})

describe('U-C12 MemoryNoticeLine（已记住行）', () => {
  it('同一形态的一行；点开层含四样＋三来源＋不回填；管理入口在位；收起＝关闭', () => {
    const { container } = render(tree(MemoryNoticeLine as unknown as React.ComponentType<Record<string, unknown>>, {
      message: '已记住：沟通风格：简洁直接',
      detail: { appliedTitles: ['沟通风格：简洁直接'], unchangedCount: 0, digestWritten: false },
      onOpenManage: () => {},
    }))
    // 提示行本体（首次与后续同一形态——组件不看任何「首次」状态）。
    expect(screen.getByTestId('memory-notice-text').textContent).toBe('已记住：沟通风格：简洁直接')
    // 点开层默认收起。
    expect(screen.queryByTestId('memory-notice-disclosure')).toBeNull()
    fireEvent.click(screen.getByTestId('memory-notice-toggle'))
    const disclosure = screen.getByTestId('memory-notice-disclosure')
    const text = disclosure.textContent ?? ''
    // 四样。
    expect(text).toContain('会记什么')
    expect(text).toContain('在哪看')
    expect(text).toContain('怎么删')
    expect(text).toContain('数据存哪')
    // 三来源＋不回填（如实交底两句边界）。
    expect(text).toContain('三类本机备注来源')
    expect(text).toContain('从现在开始记')
    // 管理入口。
    expect(screen.getByTestId('memory-notice-open-manage')).toBeTruthy()
    // 收起＝关闭（可关闭＝收起提示，M6）。
    fireEvent.click(screen.getByTestId('memory-notice-toggle'))
    expect(screen.queryByTestId('memory-notice-disclosure')).toBeNull()
    void container
  })

  it('空 message 渲染 nothing（无数据不占位）', () => {
    const { container } = render(tree(MemoryNoticeLine as unknown as React.ComponentType<Record<string, unknown>>, {
      message: '',
    }))
    expect(container.querySelector('[data-testid="memory-notice-line"]')).toBeNull()
  })
})

describe('U-C12 MemoryReferencesLine（参考行回链）', () => {
  const entryItem = { id: 'e-1', title: '沟通风格', via: 'injected' }
  const historyItem = { id: 'd-1', title: '我们上周定过接口方案', via: 'tool_hit', sourceSessionId: 'S-other' }

  it('条目点击 → onOpenMemoryEntry（跳管理页）', () => {
    const opened: string[] = []
    render(tree(MemoryReferencesLine as unknown as React.ComponentType<Record<string, unknown>>, {
      items: [entryItem],
      onOpenMemoryEntry: (entryId: string) => { opened.push(entryId) },
    }))
    fireEvent.click(screen.getByTestId('memory-refs-toggle'))
    fireEvent.click(screen.getByTestId('memory-refs-item-e-1'))
    expect(opened).toEqual(['e-1'])
  })

  it('历史项：handler 返回 false → 行内 notOnDevice 提示（本机无会话不静默）', async () => {
    render(tree(MemoryReferencesLine as unknown as React.ComponentType<Record<string, unknown>>, {
      items: [historyItem],
      onOpenHistorySession: () => false,
    }))
    fireEvent.click(screen.getByTestId('memory-refs-toggle'))
    expect(screen.queryByTestId('memory-refs-not-on-device')).toBeNull()
    fireEvent.click(screen.getByTestId('memory-refs-item-d-1'))
    // P1-5：回链 handler 允许异步——notOnDevice 提示经微任务落定。
    const hint = await waitFor(() => screen.getByTestId('memory-refs-not-on-device'))
    expect(hint.textContent).toContain('来自另一台设备上的会话')
    // 历史项带「历史」角标。
    expect(screen.getByTestId('memory-refs-item-d-1').textContent).toContain('历史')
  })

  it('历史项：handler 返回 true（已回链）→ 不显示 notOnDevice', async () => {
    render(tree(MemoryReferencesLine as unknown as React.ComponentType<Record<string, unknown>>, {
      items: [historyItem],
      onOpenHistorySession: () => true,
    }))
    fireEvent.click(screen.getByTestId('memory-refs-toggle'))
    fireEvent.click(screen.getByTestId('memory-refs-item-d-1'))
    // P1-5：微任务落定后仍无提示（已回链）。
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(screen.queryByTestId('memory-refs-not-on-device')).toBeNull()
  })
})

describe('U-C12 parseMemoryRefs（注入 ∪ 工具命中）', () => {
  const envelope = JSON.stringify({
    marker: 'MEMORY_SEARCH_RESULT_V1',
    count: 2,
    message: '检索到 2 条记忆。',
    hits: [
      { id: 'd-1', kind: 'digest', body: '摘要正文', sourceSessionId: 'S-other' },
      { id: 'e-1', kind: 'entry', title: '工具侧标题', body: '正文' },
    ],
  })

  it('工具命中并入注入集：去重按 id（工具 title 胜）、via 保留 injected、digest 带 sourceSessionId', () => {
    const messages = [
      { type: 'tool', toolName: 'memory_search', status: 'completed', content: `前缀… ${envelope}` },
    ]
    const items = parseMemoryRefs(messages, [{ id: 'e-1', title: '注入侧标题' }])
    expect(items.map(item => item.id)).toEqual(['e-1', 'd-1'])
    expect(items[0]!.title).toBe('工具侧标题') // 工具命中的 title 胜
    expect(items[0]!.via).toBe('injected') // 注入的 provenance 保留
    expect(items[1]!.sourceSessionId).toBe('S-other')
    expect(items[1]!.via).toBe('tool_hit')
  })

  it('非 memory_search 工具／流式中／损坏体不产出；截断 100 条上限', () => {
    const messages = [
      { type: 'tool', toolName: 'project_context_search', status: 'completed', content: envelope },
      { type: 'tool', toolName: 'memory_search', status: 'running', content: envelope },
      { type: 'tool', toolName: 'memory_search', status: 'completed', content: 'MEMORY_SEARCH_RESULT_V1 {broken' },
    ]
    expect(parseMemoryRefs(messages)).toEqual([])
    // 上限：注入 100 条后工具命中不再进。
    const injected = Array.from({ length: 100 }, (_, i) => ({ id: `x-${i}` }))
    const capped = parseMemoryRefs(
      [{ type: 'tool', toolName: 'memory_search', status: 'completed', content: envelope }],
      injected,
    )
    expect(capped).toHaveLength(100)
    expect(capped.some(item => item.id === 'd-1')).toBe(false)
  })

  it('空输入 → 空列表（行不渲染由组件处理）', () => {
    expect(parseMemoryRefs(undefined)).toEqual([])
    expect(parseMemoryRefs([], [])).toEqual([])
  })
})
