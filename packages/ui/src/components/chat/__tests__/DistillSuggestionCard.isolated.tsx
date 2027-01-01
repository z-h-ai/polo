// POO-215 U1/U3, POO-261 C5 — the distillation checklist card, in isolation:
// nothing is written until the user ticks entries and confirms (Q5 — model
// suggests, user disposes), the checklist follows the POO-210 batch semantics
// (default all-selected, rows lock while submitting, outcomes stay listed), a
// failed row retries alone, and a host without an onConfirm handler renders
// the card inert instead of promising a deposit it cannot make.
// POO-261: no tags anywhere, and each suggestion carries the open-time
// related-facts precheck — the badge shows only a ready non-zero answer and
// never blocks confirming; the comparison area fetches full text on demand.
import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

const { render, screen, fireEvent, cleanup, act } = await import('@testing-library/react')
const {
  DistillSuggestionCard,
  parseDistillSuggestions,
  isDistillCapableActivity,
  isDistillSuggestToolName,
} = await import('../DistillSuggestionCard')

const SUGGESTIONS = [
  { id: 's1', title: '部署 SOP', body: '# 部署 SOP\n\n1. 构建\n2. 发布' },
  { id: 's2', title: '结论记录', body: '## 结论\n采用 B 计划' },
  { id: 's3', title: '会议要点', body: '- A 提案通过' },
]

const NEAR_S1 = [
  { entryId: 'e-a', title: '旧版部署 SOP', snippet: '旧的构建步骤……' },
  { entryId: 'e-b', title: '发布清单', snippet: '发布前检查……' },
]

interface CardHandlers {
  onConfirm?: (entries: typeof SUGGESTIONS) => Promise<Array<Record<string, unknown>>>
  onLoadRelated?: (entry: typeof SUGGESTIONS[number]) => Promise<{ count: number; items: Array<{ entryId: string; title: string; snippet: string }> }>
  onLoadRelatedEntry?: (entryId: string) => Promise<{ title: string; body: string }>
}

function card(handlers: CardHandlers = {}, writeDisabled = false) {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(DistillSuggestionCard, {
      suggestions: SUGGESTIONS,
      onConfirm: handlers.onConfirm,
      onLoadRelated: handlers.onLoadRelated,
      onLoadRelatedEntry: handlers.onLoadRelatedEntry,
      // POO-358 (rule 16): the historical card on a managers-only member's
      // view renders inert with the reason line.
      writeDisabled,
    }),
  )
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
async function settle(work: () => void): Promise<void> {
  await act(async () => { work(); await flush() })
  await act(async () => { await flush() })
}

afterEach(() => {
  cleanup()
  i18n.changeLanguage('en')
})

describe('DistillSuggestionCard (POO-215 U1/U3, POO-261 C5)', () => {
  it('defaults to all-selected and submits exactly the checked entries', async () => {
    const submitted: Array<string[]> = []
    render(card({ onConfirm: async (entries) => {
      submitted.push(entries.map(e => e.id))
      return entries.map(e => ({ id: e.id, status: 'success' }))
    } }))
    expect((screen.getByTestId('pc-distill-selection-count')).textContent).toBe('3 entries selected')
    const checkboxes = ['s1', 's2', 's3'].map(id => screen.getByTestId(`pc-distill-entry-check-${id}`) as HTMLInputElement)
    expect(checkboxes.every(box => box.checked)).toBe(true)

    await settle(() => fireEvent.click(screen.getByTestId('pc-distill-entry-check-s2')))
    expect((screen.getByTestId('pc-distill-selection-count')).textContent).toBe('2 entries selected')

    await settle(() => fireEvent.click(screen.getByTestId('pc-distill-confirm')))
    await act(async () => { await flush() })
    expect(submitted).toEqual([['s1', 's3']])
    // Settled rows stay listed with their outcome; the summary counts them.
    expect(screen.getByTestId('pc-distill-entry-s1').getAttribute('data-status')).toBe('success')
    expect(screen.getByTestId('pc-distill-entry-s3').getAttribute('data-status')).toBe('success')
    expect((screen.getByTestId('pc-distill-selection-count')).textContent).toBe('2 entries saved as facts')
    // Successful rows are locked — a settled deposit is never re-sent.
    expect((screen.getByTestId('pc-distill-entry-check-s1') as HTMLInputElement).disabled).toBe(true)
  })

  it('keeps a failed row listed with its mapped copy and retries ONLY the failures', async () => {
    const submitted: Array<string[]> = []
    let secondRoundSucceeds = false
    render(card({ onConfirm: async (entries) => {
      submitted.push(entries.map(e => e.id))
      return entries.map(e => (e.id === 's2' && !secondRoundSucceeds)
        ? { id: e.id, status: 'failed', errorKey: 'projectContext.errors.uploadFailed' }
        : { id: e.id, status: 'success' })
    } }))
    await settle(() => fireEvent.click(screen.getByTestId('pc-distill-confirm')))
    await act(async () => { await flush() })
    expect(submitted).toEqual([['s1', 's2', 's3']])
    expect(screen.getByTestId('pc-distill-entry-s2').getAttribute('data-status')).toBe('failed')
    expect(screen.getByTestId('pc-distill-entry-error-s2').textContent).toBe('The upload failed. Please try again.')
    expect(screen.getByTestId('pc-distill-selection-count').textContent).toBe('2 entries saved as facts')

    // The retry re-runs the failed row alone and it settles as distilled.
    await settle(() => { secondRoundSucceeds = true })
    await settle(() => fireEvent.click(screen.getByTestId('pc-distill-retry')))
    await act(async () => { await flush() })
    expect(submitted).toEqual([['s1', 's2', 's3'], ['s2']])
    expect(screen.getByTestId('pc-distill-entry-s2').getAttribute('data-status')).toBe('success')
    expect(screen.queryByTestId('pc-distill-retry')).toBeNull()
  })

  it('renders no tag chips anywhere (POO-261: facts have no tag vocabulary)', () => {
    const { container } = render(card())
    expect(container.textContent).not.toContain('tech')
    expect(container.textContent).not.toContain('meeting')
    expect(container.textContent).not.toContain('custom-x')
  })

  it('shows the related-facts badge for a ready non-zero precheck and expands the comparison area', async () => {
    const relatedCalls: string[] = []
    const entryFetches: string[] = []
    render(card({
      onLoadRelated: async (entry) => {
        relatedCalls.push(entry.id)
        return entry.id === 's1'
          ? { count: NEAR_S1.length, items: NEAR_S1 }
          : { count: 0, items: [] }
      },
      onLoadRelatedEntry: async (entryId) => {
        entryFetches.push(entryId)
        return { title: '旧版部署 SOP', body: '旧 SOP 全文，用于对照。' }
      },
    }))
    // The open-time precheck ran for every suggestion, in parallel.
    await settle(() => {})
    expect(relatedCalls.slice().sort()).toEqual(['s1', 's2', 's3'])
    expect(screen.getByTestId('pc-distill-related-badge-s1').textContent).toBe('Similar to 2 existing facts')

    // Zero or failed prechecks show NO badge — the check never blocks.
    expect(screen.queryByTestId('pc-distill-related-badge-s2')).toBeNull()

    await settle(() => fireEvent.click(screen.getByTestId('pc-distill-related-badge-s1')))
    const list = screen.getByTestId('pc-distill-related-list-s1')
    expect(list.textContent).toContain('旧版部署 SOP')
    expect(list.textContent).toContain('旧的构建步骤')

    // A comparison row expands on demand — the full body rides pcGetEntry.
    await settle(() => fireEvent.click(screen.getByTestId('pc-distill-related-toggle-s1-e-a')))
    expect(entryFetches).toEqual(['e-a'])
    const detail = screen.getByTestId('pc-distill-related-detail-s1-e-a')
    expect(detail.textContent).toContain('旧 SOP 全文，用于对照。')

    // The body preview and the comparison area coexist in the expanded row.
    const preview = screen.getByTestId('pc-distill-entry-s1').querySelector('pre')
    expect(preview?.textContent).toContain('1. 构建')
  })

  it('hides the badge when the precheck fails and confirming stays available', async () => {
    render(card({
      onConfirm: async (entries) => entries.map(e => ({ id: e.id, status: 'success' })),
      onLoadRelated: async () => { throw new Error('pc_related_timeout') },
    }))
    await settle(() => {})
    for (const id of ['s1', 's2', 's3']) {
      expect(screen.queryByTestId(`pc-distill-related-badge-${id}`)).toBeNull()
    }
    // The deposit path is untouched by the failed precheck.
    expect(screen.getByTestId('pc-distill-confirm')).toBeTruthy()
  })

  it('a parent re-render with FRESH props references does NOT re-send the precheck (F2)', async () => {
    let relatedCalls = 0
    const onLoadRelated = async (entry: typeof SUGGESTIONS[number]) => {
      relatedCalls += 1
      return entry.id === 's1' ? { count: NEAR_S1.length, items: NEAR_S1 } : { count: 0, items: [] }
    }
    // The host re-parses / re-maps its data on every render (fresh array and
    // object references each time, same content) — exactly what TurnCard does
    // while a turn's activities update.
    function Host({ nonce }: { nonce: number }) {
      void nonce
      return createElement(
        I18nextProvider,
        { i18n },
        createElement(DistillSuggestionCard, {
          suggestions: SUGGESTIONS.map(s => ({ ...s })),
          onLoadRelated: (...args: Parameters<typeof onLoadRelated>) => onLoadRelated(...args),
        }),
      )
    }
    const { rerender } = render(createElement(Host, { nonce: 1 }))
    await settle(() => {})
    // The precheck ran exactly once per suggestion.
    expect(relatedCalls).toBe(SUGGESTIONS.length)
    expect(screen.getByTestId('pc-distill-related-badge-s1')).toBeTruthy()

    // Two parent re-renders with all-new references: no additional volley.
    rerender(createElement(Host, { nonce: 2 }))
    await settle(() => {})
    rerender(createElement(Host, { nonce: 3 }))
    await settle(() => {})
    expect(relatedCalls).toBe(SUGGESTIONS.length)
    // The already-fetched answer survives the re-renders.
    expect(screen.getByTestId('pc-distill-related-badge-s1').textContent).toBe('Similar to 2 existing facts')
  })

  it('expands the per-entry body preview and hides everything on dismiss', async () => {
    render(card())
    expect(screen.queryByText('# 部署 SOP')).toBeNull()
    await settle(() => fireEvent.click(screen.getByTestId('pc-distill-entry-toggle-s1')))
    const preview = screen.getByTestId('pc-distill-entry-s1').querySelector('pre')
    expect(preview?.textContent).toContain('1. 构建')
    expect(preview?.textContent).toContain('2. 发布')

    await settle(() => fireEvent.click(screen.getByTestId('pc-distill-dismiss')))
    expect(screen.queryByTestId('pc-distill-card')).toBeNull()
  })

  it('renders inert without an onConfirm handler — no deposit is promised', () => {
    render(card())
    expect(screen.getByTestId('pc-distill-card')).toBeTruthy()
    expect(screen.queryByTestId('pc-distill-confirm')).toBeNull()
    // The rows are listed (the model's work is still visible) but checkable
    // rows keep their default selection and nothing can submit.
    expect(screen.getByTestId('pc-distill-entry-s1')).toBeTruthy()
  })
})

// POO-358 (POL-379 rule 16): a viewer that can no longer write project
// facts sees the HISTORICAL card kept but inert — every write affordance
// disabled and a note naming the reason.
describe('DistillSuggestionCard writeDisabled (POO-358 / PFC-07)', () => {
  it('keeps the card visible with the reason note and disables every write affordance', async () => {
    const confirmCalls: unknown[][] = []
    render(card({ onConfirm: async (entries) => {
      confirmCalls.push(entries)
      return []
    } }, true))

    // The card itself stays (history is not rewritten) with the note.
    expect(screen.getByTestId('pc-distill-card')).toBeTruthy()
    expect(screen.getByTestId('pc-distill-write-disabled')).toBeTruthy()

    // Checkboxes and the select-all/select-none row are inert.
    for (const id of ['s1', 's2', 's3']) {
      expect((screen.getByTestId(`pc-distill-entry-check-${id}`) as HTMLInputElement).disabled).toBe(true)
    }
    expect((screen.getByTestId('pc-distill-select-all')).disabled).toBe(true)
    expect((screen.getByTestId('pc-distill-select-none')).disabled).toBe(true)

    // The confirm button is disabled — clicking it does nothing.
    const confirm = screen.getByTestId('pc-distill-confirm')
    expect((confirm as HTMLButtonElement).disabled).toBe(true)
    await settle(() => fireEvent.click(confirm))
    expect(confirmCalls).toHaveLength(0)
  })

  it('a writable viewer renders without the note and everything stays enabled', () => {
    render(card({ onConfirm: async () => [] }))
    expect(screen.queryByTestId('pc-distill-write-disabled')).toBeNull()
    expect((screen.getByTestId('pc-distill-confirm') as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('parseDistillSuggestions + tool-name predicate', () => {
  const envelope = JSON.stringify({
    marker: 'PC_DISTILL_SUGGESTIONS_V1',
    accepted: 2,
    message: '已向用户展示 2 条沉淀建议',
    suggestions: SUGGESTIONS.slice(0, 2),
  })

  it('parses the marker-tagged envelope into card data', () => {
    expect(parseDistillSuggestions(envelope)).toEqual(SUGGESTIONS.slice(0, 2))
  })

  it('ignores legacy tag fields instead of failing the card', () => {
    const legacy = JSON.stringify({
      marker: 'PC_DISTILL_SUGGESTIONS_V1',
      accepted: 1,
      message: '已向用户展示 1 条沉淀建议',
      suggestions: [{ id: 's1', title: '部署 SOP', body: '# SOP', suggestedTags: ['tech'] }],
    })
    expect(parseDistillSuggestions(legacy)).toEqual([
      { id: 's1', title: '部署 SOP', body: '# SOP' },
    ])
  })

  // POO-260 review 修-B：update_user_preferences 的信封带前缀文本——前缀里
  // 有花括号（remember 指引 `remember:[{"text":"…"}]`）或记忆文本含花括号
  // 时，解析必须从 "marker" 之前最近的 { 起，而不是全文第一个 {。
  it('修-B：前缀含花括号（remember 指引）时仍解析出信封', () => {
    const prefix = '已记住：全局偏好\n备注（notes）已由个人记忆通道接管：本次未写入 notes；请改用 remember 数组保存要记住的内容（例：remember:[{"text":"…"}]）。'
    const envelope = JSON.stringify({
      marker: 'PC_DISTILL_SUGGESTIONS_V1',
      accepted: 1,
      message: '用户要求把 1 条内容共享进团队项目事实：已展示确认清单。',
      suggestions: [{ id: 's1', title: '团队约定', body: '周五发布' }],
    })
    const toolResult = `${prefix}\n${envelope}`
    expect(parseDistillSuggestions(toolResult)).toEqual([
      { id: 's1', title: '团队约定', body: '周五发布' },
    ])
  })

  it('修-B：记忆文本自身含花括号时仍解析出信封', () => {
    const prefix = '已转入项目共享事实的确认流程（等用户勾选确认，未直接写入）：{"not":"the envelope"}'
    const envelope = JSON.stringify({
      marker: 'PC_DISTILL_SUGGESTIONS_V1',
      accepted: 1,
      message: '已展示确认清单。',
      suggestions: [{ id: 's1', title: 'JSON 约定', body: '响应体一律 {"ok":true} 形状' }],
    })
    const toolResult = `${prefix}\n${envelope}`
    expect(parseDistillSuggestions(toolResult)).toEqual([
      { id: 's1', title: 'JSON 约定', body: '响应体一律 {"ok":true} 形状' },
    ])
  })

  it('POO-260 P0-6：update_user_preferences 携带信封 → isDistillCapableActivity 放行；无信封不放行', () => {
    const envelope = JSON.stringify({
      marker: 'PC_DISTILL_SUGGESTIONS_V1',
      accepted: 1,
      message: '已展示确认清单。',
      suggestions: [{ id: 's1', title: 't', body: 'b' }],
    })
    expect(isDistillCapableActivity('update_user_preferences', `已记住：x\n${envelope}`)).toBe(true)
    expect(isDistillCapableActivity('mcp__session__update_user_preferences', `x ${envelope}`)).toBe(true)
    expect(isDistillCapableActivity('update_user_preferences', '没有信封的普通结果')).toBe(false)
    expect(isDistillCapableActivity('memory_search', envelope)).toBe(false)
  })

  it('rejects anything that is not the envelope instead of rendering a broken card', () => {
    expect(parseDistillSuggestions(undefined)).toBeNull()
    expect(parseDistillSuggestions('')).toBeNull()
    expect(parseDistillSuggestions('plain model prose')).toBeNull()
    expect(parseDistillSuggestions('{"marker":"OTHER_V1","suggestions":[]}')).toBeNull()
    expect(parseDistillSuggestions('{"marker":"PC_DISTILL_SUGGESTIONS_V1","suggestions":"no"}')).toBeNull()
    expect(parseDistillSuggestions('{"marker":"PC_DISTILL_SUGGESTIONS_V1","suggestions":[{"id":"","title":"x","body":"y"}]}')).toBeNull()
    expect(parseDistillSuggestions('{"marker":"PC_DISTILL_SUGGESTIONS_V1","suggestions":[]}')).toBeNull()
    expect(parseDistillSuggestions('{oops')).toBeNull()
  })

  it('matches the bare name and the session MCP prefix, nothing else', () => {
    expect(isDistillSuggestToolName('project_context_suggest')).toBe(true)
    expect(isDistillSuggestToolName('mcp__session__project_context_suggest')).toBe(true)
    expect(isDistillSuggestToolName('project_context_search')).toBe(false)
    expect(isDistillSuggestToolName(undefined)).toBe(false)
  })
})
