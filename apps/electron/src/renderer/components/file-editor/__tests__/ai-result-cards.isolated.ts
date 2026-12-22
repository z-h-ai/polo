/**
 * POO-450 U9 — ai-result-cards.isolated: the result-position surfaces' visual
 * contracts.
 *
 * - AiResultCard: 「改好了，1 处」 vs 「改好了，第 i 处，共 N 处」+ ‹ › bounds,
 *   对照 / 撤销 actions, the embedded AiAskCard (note bubble + 回答助手…
 *   sending the reply);
 * - AiComparePanel: 原来 → 现在 with ONLY the changed words colored
 *   (splitDiffParts), 撤销 this place, 没问题 collapses, ‹ › browse;
 * - AiReviewPanel: opens all-checked, unchecking two flips the primary button
 *   to （2）, a row click reveals, truncated rows are disabled + explained,
 *   30 rows scroll internally with the count intact, undo outcomes explain
 *   the rows that changed since;
 * - AiFailureCard: what/why/what-now copy + 重试.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/ai-result-cards.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

const stubT = (key: string, values?: Record<string, unknown>) => {
  if (!values || Object.keys(values).length === 0) return key
  const parts = Object.entries(values).map(([name, value]) => `${name}:${String(value)}`)
  return `${key}{${parts.join('|')}}`
}
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}))

const { render, cleanup, fireEvent, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { AiResultCard, AiFailureCard } = await import('../AiResultCard')
const { AiComparePanel } = await import('../AiComparePanel')
const { AiReviewPanel } = await import('../AiReviewPanel')
const { AiAskCard } = await import('../AiAskCard')
import type { FileEditChangeRecord } from '@polo-ai/shared/protocol'
import type { UndoOutcome } from '../ai-change-undo'

function record(id: string, overrides: Partial<FileEditChangeRecord> = {}): FileEditChangeRecord {
  return {
    id,
    anchor: { kind: 'pptx', slideIndex: 0, shapeId: `shape-${id}` },
    before: '2026',
    after: '2027',
    op: 'replace-text',
    locate: { slideIndex: 0, shapeName: '标题' },
    ...overrides,
  }
}

const appliedOutcome = (undone: string[] = []): UndoOutcome => ({
  status: 'applied', undoneIds: undone, notDone: [], skipped: [],
})

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  cleanup()
})

describe('POO-450 U9 AiResultCard', () => {
  it('one place: 「改好了，1 处」 + 对照 + 撤销, no ‹ ›', () => {
    const { getByTestId, queryByTestId, queryByText } = render(createElement(AiResultCard, {
      changes: [record('r1')],
      activeIndex: 0,
      onNavigate: () => {},
      onCompare: () => {},
      onUndoCurrent: async () => true,
      onAnswer: () => {},
    }))
    expect(getByTestId('file-editor-ai-result-title').textContent).toBe('fileEditor.result.doneOne')
    expect(queryByTestId('file-editor-ai-result-nav')).toBeNull()
    expect(queryByText('fileEditor.result.compare')).not.toBeNull()
    expect(queryByText('fileEditor.result.undo')).not.toBeNull()
  })

  it('several places: 「改好了，第 i 处，共 N 处」 with ‹ › navigation that clamps', () => {
    const navigated: { index: number | null } = { index: null }
    const { getByTestId } = render(createElement(AiResultCard, {
      changes: [record('r1'), record('r2'), record('r3')],
      activeIndex: 1,
      onNavigate: (index) => { navigated.index = index },
      onCompare: () => {},
      onUndoCurrent: async () => true,
      onAnswer: () => {},
    }))
    expect(getByTestId('file-editor-ai-result-title').textContent).toBe('fileEditor.result.doneIndexed{index:2|count:3}')
    const buttons = getByTestId('file-editor-ai-result-nav').querySelectorAll('button')
    fireEvent.click(buttons[1]!) // ›
    expect(navigated.index).toBe(2)
    fireEvent.click(buttons[0]!) // ‹
    expect(navigated.index).toBe(0)
    // Disabled at the bounds.
    expect(buttons[0]!.disabled).toBe(false)
    expect(buttons[1]!.disabled).toBe(false)
  })

  it('‹ › is disabled at the first/last place', () => {
    const { getByTestId, rerender } = render(createElement(AiResultCard, {
      changes: [record('r1'), record('r2')],
      activeIndex: 0,
      onNavigate: () => {},
      onCompare: () => {},
      onUndoCurrent: async () => true,
      onAnswer: () => {},
    }))
    expect((getByTestId('file-editor-ai-result-nav').querySelectorAll('button')[0] as HTMLButtonElement).disabled).toBe(true)
    rerender(createElement(AiResultCard, {
      changes: [record('r1'), record('r2')],
      activeIndex: 1,
      onNavigate: () => {},
      onCompare: () => {},
      onUndoCurrent: async () => true,
      onAnswer: () => {},
    }))
    expect((getByTestId('file-editor-ai-result-nav').querySelectorAll('button')[1] as HTMLButtonElement).disabled).toBe(true)
  })

  it('note + needsReply embed the ask block; the reply goes through onAnswer', async () => {
    const answers: string[] = []
    const { getByTestId } = render(createElement(AiResultCard, {
      changes: [record('r1')],
      note: '「换字体」会动到整份版式，要先改吗？',
      needsReply: true,
      activeIndex: 0,
      onNavigate: () => {},
      onCompare: () => {},
      onUndoCurrent: async () => true,
      onAnswer: (text) => { answers.push(text) },
    }))
    expect(getByTestId('file-editor-ai-ask-note').textContent).toBe('「换字体」会动到整份版式，要先改吗？')
    const textarea = getByTestId('file-editor-ai-ask').querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '改吧' } })
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(answers).toEqual(['改吧'])
  })
})

describe('POO-450 U9 AiComparePanel (单处对照)', () => {
  it('原来 → 现在 with only the changed middle colored; 撤销 + 没问题 fire', async () => {
    let undone = 0
    let dismissed = 0
    const { getByTestId } = render(createElement(AiComparePanel, {
      record: record('r1'),
      count: 1,
      activeIndex: 0,
      onNavigate: () => {},
      onClose: () => {},
      onUndo: async () => {
        undone += 1
        return true
      },
      onDismiss: () => { dismissed += 1 },
    }))
    const before = getByTestId('file-editor-ai-compare-before')
    const after = getByTestId('file-editor-ai-compare-after')
    expect(before.textContent).toBe('2026')
    expect(after.textContent).toBe('2027')
    // Only the changed middle carries the marker attribute.
    const marked = after.querySelectorAll('[data-file-editor-ai-diff]')
    expect(marked.length).toBe(1)
    expect(marked[0]!.textContent).toBe('7')
    fireEvent.click(getByTestId('file-editor-ai-compare-undo'))
    await act(async () => {})
    expect(undone).toBe(1)
    fireEvent.click(getByTestId('file-editor-ai-compare-ok'))
    expect(dismissed).toBe(1)
  })

  it('browses places with ‹ › when the turn changed several', () => {
    const navigated: { index: number | null } = { index: null }
    const { getByTestId } = render(createElement(AiComparePanel, {
      record: record('r2'),
      count: 3,
      activeIndex: 1,
      onNavigate: (index) => { navigated.index = index },
      onClose: () => {},
      onUndo: async () => true,
      onDismiss: () => {},
    }))
    expect(getByTestId('file-editor-ai-compare-nav')).not.toBeNull()
    const buttons = getByTestId('file-editor-ai-compare-nav').querySelectorAll('button')
    fireEvent.click(buttons[1]!)
    expect(navigated.index).toBe(2)
  })
})

describe('POO-450 U9 AiReviewPanel (勾选式清单, 定案 R-C)', () => {
  const six = Array.from({ length: 6 }, (_, index) => record(`r${index + 1}`, {
    after: index === 0 ? '2027' : `新文案 ${index + 1}`,
    before: index === 0 ? '2026' : `旧文案 ${index + 1}`,
    locate: { slideIndex: index, shapeName: `标题 ${index + 1}` },
  }))

  it('opens with EVERY row checked; 撤销未勾选的 is disabled at (0)', () => {
    const { getByTestId } = render(createElement(AiReviewPanel, {
      records: six,
      activeIndex: 0,
      onReveal: () => {},
      onUndo: async () => appliedOutcome(),
      onDismiss: () => {},
    }))
    expect(getByTestId('file-editor-ai-review-title').textContent).toBe('fileEditor.review.title{count:6}')
    const checks = Array.from(getByTestId('file-editor-ai-review-rows').querySelectorAll('[role="checkbox"]')) as HTMLButtonElement[]
    expect(checks.length).toBe(6)
    expect(checks.every((check) => check.getAttribute('aria-checked') === 'true')).toBe(true)
    expect((getByTestId('file-editor-ai-review-undo-selected') as HTMLButtonElement).disabled).toBe(true)
  })

  it('取消两处 → the button reads （2） and enables; re-checking restores it to disabled', () => {
    const { getByTestId } = render(createElement(AiReviewPanel, {
      records: six,
      activeIndex: 0,
      onReveal: () => {},
      onUndo: async () => appliedOutcome(),
      onDismiss: () => {},
    }))
    const rows = Array.from(getByTestId('file-editor-ai-review-rows').querySelectorAll('[data-testid="file-editor-ai-review-row"]'))
    fireEvent.click(rows[1]!.querySelector('[role="checkbox"]')!)
    fireEvent.click(rows[4]!.querySelector('[role="checkbox"]')!)
    const undoSelected = getByTestId('file-editor-ai-review-undo-selected') as HTMLButtonElement
    expect(undoSelected.disabled).toBe(false)
    expect(undoSelected.textContent).toContain('fileEditor.review.undoUnchecked{count:2}')
    // The other rows keep their check (其余保留).
    const checks = Array.from(getByTestId('file-editor-ai-review-rows').querySelectorAll('[role="checkbox"]')) as HTMLButtonElement[]
    expect(checks[0]!.getAttribute('aria-checked')).toBe('true')
    expect(checks[2]!.getAttribute('aria-checked')).toBe('true')
    // Re-check one — the count follows.
    fireEvent.click(rows[1]!.querySelector('[role="checkbox"]')!)
    expect(undoSelected.textContent).toContain('fileEditor.review.undoUnchecked{count:1}')
  })

  it('撤销未勾选的 sends exactly the unchecked records in one batch', async () => {
    const batches: string[][] = []
    const { getByTestId } = render(createElement(AiReviewPanel, {
      records: six,
      activeIndex: 0,
      onReveal: () => {},
      onUndo: async (targets) => {
        batches.push(targets.map((entry) => entry.id))
        return appliedOutcome()
      },
      onDismiss: () => {},
    }))
    const rows = Array.from(getByTestId('file-editor-ai-review-rows').querySelectorAll('[data-testid="file-editor-ai-review-row"]'))
    fireEvent.click(rows[2]!.querySelector('[role="checkbox"]')!)
    fireEvent.click(getByTestId('file-editor-ai-review-undo-selected'))
    await act(async () => {})
    expect(batches).toEqual([['r3']])
  })

  it('全部撤销 sends everything; rows that changed since explain inline', async () => {
    const { getByTestId } = render(createElement(AiReviewPanel, {
      records: six,
      activeIndex: 0,
      onReveal: () => {},
      onUndo: async (): Promise<UndoOutcome> => ({
        status: 'partial',
        undoneIds: ['r1', 'r2'],
        notDone: [{ point: 'r3', reason: 'anchor_not_found' }],
        skipped: [],
      }),
      onDismiss: () => {},
    }))
    fireEvent.click(getByTestId('file-editor-ai-review-undo-all'))
    await act(async () => {})
    const explanations = getByTestId('file-editor-ai-review-rows').querySelectorAll('[data-testid="file-editor-ai-review-row-notdone"]')
    expect(explanations.length).toBe(1)
    expect(explanations[0]!.textContent).toBe('fileEditor.undo.rowChangedSince')
  })

  it('点行 → reveal; truncated rows are disabled with the explanation', () => {
    const revealed: { index: number | null } = { index: null }
    const withTruncated = [...six.slice(0, 2), record('r-truncated', { truncated: true, before: '很长的一段被截断的文本', after: '也很长' })]
    const { getByTestId } = render(createElement(AiReviewPanel, {
      records: withTruncated,
      activeIndex: 0,
      onReveal: (index) => { revealed.index = index },
      onUndo: async () => appliedOutcome(),
      onDismiss: () => {},
    }))
    const rows = Array.from(getByTestId('file-editor-ai-review-rows').querySelectorAll('[data-testid="file-editor-ai-review-row"]'))
    fireEvent.click(rows[1]!)
    expect(revealed.index).toBe(1)
    const truncatedRow = rows[2]!
    const truncatedCheck = truncatedRow.querySelector('[role="checkbox"]') as HTMLButtonElement
    expect(truncatedCheck.getAttribute('aria-disabled')).toBe('true')
    // Toggling a truncated row does nothing — it ships checked and stays.
    fireEvent.click(truncatedCheck)
    expect(truncatedCheck.getAttribute('aria-checked')).toBe('true')
    expect(getByTestId('file-editor-ai-review-rows').querySelectorAll('[data-testid="file-editor-ai-review-row-truncated"]').length).toBe(1)
  })

  it('30 places: every row renders, the count reads 30, and the list scrolls (capped at 60% of the area)', () => {
    const thirty = Array.from({ length: 30 }, (_, index) => record(`r-${index}`))
    const { getByTestId } = render(createElement(AiReviewPanel, {
      records: thirty,
      activeIndex: 0,
      areaHeight: 600,
      onReveal: () => {},
      onUndo: async () => appliedOutcome(),
      onDismiss: () => {},
    }))
    expect(getByTestId('file-editor-ai-review-title').textContent).toBe('fileEditor.review.title{count:30}')
    expect(getByTestId('file-editor-ai-review-rows').querySelectorAll('[data-testid="file-editor-ai-review-row"]').length).toBe(30)
    const rows = getByTestId('file-editor-ai-review-rows') as HTMLElement
    expect(rows.style.maxHeight).toBe('360px') // 60% of 600
    expect(rows.className).toContain('overflow-y-auto')
  })

  it('没问题 dismisses; the undo failure surfaces the inline copy', async () => {
    let dismissed = 0
    const { getByTestId } = render(createElement(AiReviewPanel, {
      records: six.slice(0, 2),
      activeIndex: 0,
      onReveal: () => {},
      onUndo: async () => ({ status: 'failed' as const, undoneIds: [], notDone: [], skipped: [], failure: { kind: 'conflict' as const } }),
      onDismiss: () => { dismissed += 1 },
    }))
    fireEvent.click(getByTestId('file-editor-ai-review-ok'))
    expect(dismissed).toBe(1)
    fireEvent.click(getByTestId('file-editor-ai-review-undo-all'))
    await act(async () => {})
    expect(getByTestId('file-editor-ai-review-error').textContent).toBe('fileEditor.undo.failed')
  })
})

describe('POO-450 U9 AiAskCard + AiFailureCard', () => {
  it('AiAskCard renders nothing without a note or a reply request', () => {
    const { container } = render(createElement(AiAskCard, { note: '', needsReply: false, onAnswer: () => {} }))
    expect(container.querySelector('[data-file-editor-ai-ask]')).toBeNull()
  })

  it('IME composition never sends the reply; the send button works', () => {
    const answers: string[] = []
    const { getByTestId } = render(createElement(AiAskCard, { note: '', needsReply: true, onAnswer: (text) => { answers.push(text) } }))
    const textarea = getByTestId('file-editor-ai-ask').querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '好的' } })
    fireEvent.compositionStart(textarea)
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(answers).toEqual([])
    fireEvent.compositionEnd(textarea)
    fireEvent.click(getByTestId('file-editor-ai-ask-send'))
    expect(answers).toEqual(['好的'])
  })

  it('AiFailureCard: what/why/what-now + 重试', () => {
    let retried = 0
    const { getByTestId } = render(createElement(AiFailureCard, { onRetry: () => { retried += 1 } }))
    expect(getByTestId('file-editor-ai-failed-card').textContent).toContain('fileEditor.failed.title')
    expect(getByTestId('file-editor-ai-failed-card').textContent).toContain('fileEditor.failed.body')
    fireEvent.click(getByTestId('file-editor-ai-failed-retry'))
    expect(retried).toBe(1)
  })

  it('P2: the failure card says WHY when the event carries a reason', () => {
    const cases: Array<[string | undefined, string]> = [
      ['not_the_named_file', 'fileEditor.failed.reason.notNamed'],
      ['grant-required', 'fileEditor.failed.reason.grantRequired'],
      ['policy_forbidden', 'fileEditor.failed.reason.managersOnly'],
      ['lease-timeout', 'fileEditor.failed.reason.leaseTimeout'],
      [undefined, 'fileEditor.failed.body'],
      ['refused:out-of-scope', 'fileEditor.failed.body'],
    ]
    for (const [reason, label] of cases) {
      const { getByTestId, unmount } = render(createElement(AiFailureCard, { onRetry: () => {}, reason }))
      expect(getByTestId('file-editor-ai-failed-card').textContent).toContain(label)
      unmount()
    }
  })
})
