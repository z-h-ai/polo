/**
 * POO-450 U9 — ai-result-surface.isolated: the anchored result-position
 * surfaces driven through the real FileEditorMount.
 *
 * - a send → the pending card; the applied event settles it into the result
 *   card (「改好了，1 处」), the change highlight goes live;
 * - ‹ › navigation moves the reveal index; 对照 opens the compare panel and
 *   ✕ comes back; 没问题 collapses card AND highlight (the file stays);
 * - the 6s auto-fade pauses on hover and dismisses on outside pointerdown /
 *   typing; card and highlight fade together over 300ms;
 * - the quiet marker counts 未撤销记录, opens the checklist, a batch undo
 *   updates the count; 30 rows scroll with the count intact;
 * - the failure card retries by re-sending the SAME words (不绕模型);
 * - plan (safe) mode swaps the pending card for the plan-mode card;
 * - the pending card closes per the three rules (result event / 5s no-result
 *   / fork open) and the fork opens as its own tab.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/ai-result-surface.isolated.ts`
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

import * as registry from '../fileEditorRegistry'
import { setFileEditorClockForTests } from '../fileEditorRegistry'
import { ManualClock } from './manual-clock'
import { dispatchFileEditorSessionEvent } from '../session-events'
import type { FileEditResultEvent } from '../session-events'
import type { FileEditChangeRecord } from '@polo-ai/shared/protocol'

const React = await import('react')
const { createElement } = React
const { render, cleanup, act, fireEvent } = await import('@testing-library/react')

const PATH = '/tmp/session/deck.pptx'
const REV = 'a'.repeat(64)
const REV2 = 'b'.repeat(64)

function record(id: string, overrides: Partial<FileEditChangeRecord> = {}): FileEditChangeRecord {
  return {
    id,
    anchor: { kind: 'pptx', slideIndex: 0, shapeId: `shape-${id}` },
    before: '2026',
    after: '2027',
    op: 'replace-text',
    locate: { slideIndex: 0, shapeName: `标题 ${id}` },
    ...overrides,
  }
}

interface ElectronCalls {
  applyEdits: Array<{ path: string; reason: string; edits: Array<{ point?: string }> }>
  openFile: Array<{ sessionId: string; path: string }>
}

let electronCalls: ElectronCalls
let applyEditsResult: unknown

function installElectronApi() {
  electronCalls = { applyEdits: [], openFile: [] }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      fileEdit: async (request: { op: string }) => {
        if (request.op === 'describe') {
          return {
            op: 'describe',
            result: { realPath: PATH, kind: 'binary', sizeBytes: 100, mtimeMs: 0, textEditable: false, writeScope: 'own', rev: REV },
          }
        }
        if (request.op === 'applyEdits') {
          electronCalls.applyEdits.push(request as never)
          return {
            op: 'applyEdits',
            result: applyEditsResult ?? { status: 'applied', rev: REV2, changes: [], notDone: [] },
          }
        }
        throw new Error(`unexpected op ${request.op}`)
      },
      onSessionEvent: () => () => {},
      browserArea: { openFile: async (input: { sessionId: string; path: string }) => { electronCalls.openFile.push(input) } },
      getSendMessageKey: async () => 'enter',
    },
  })
}

let shellOverride: Record<string, unknown> | null | undefined
let manualClock: ManualClock
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => (shellOverride === undefined ? null : shellOverride),
}))

const { FileEditorMount } = await import('../FileEditorMount')
const { useOptionalFileEditorContext } = await import('../FileEditorContext')
const { AiQuietMarker } = await import('../AiQuietMarker')

let captured: ReturnType<typeof useOptionalFileEditorContext> = null

function Probe() {
  captured = useOptionalFileEditorContext()
  return null
}

let sends: Array<{ sessionId: string; message: string; fileEditSend: Record<string, unknown> | undefined }>

async function renderMount(format: 'pptx' | 'pdf' = 'pptx', extraOptions: Record<string, unknown> = {}) {
  let view: Awaited<ReturnType<typeof render>> | null = null
  await act(async () => {
    view = render(createElement(FileEditorMount, {
      options: { realPath: PATH, fileName: 'deck.pptx', format, ...extraOptions },
      sessionId: 'session-1',
      children: [
        createElement(Probe, { key: 'probe' }),
        createElement('div', { key: 'marker-holder', 'data-testid': 'marker-holder' }, createElement(AiQuietMarker)),
      ],
    }))
  })
  return view!
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

async function sendInstruction(userText: string) {
  await act(async () => {
    captured!.setSelection({
      realPath: PATH,
      fileName: 'deck.pptx',
      format: 'pptx',
      anchor: { kind: 'whole-file' },
      text: '旧标题',
      truncated: false,
      locate: {},
    }, { rect: { left: 20, right: 200, top: 40, bottom: 60 } })
  })
  const textarea = document.querySelector('[data-file-editor-mini-input] textarea') as HTMLTextAreaElement
  await act(async () => {
    fireEvent.change(textarea, { target: { value: userText } })
  })
  await act(async () => {
    fireEvent.keyDown(textarea, { key: 'Enter' })
  })
  await settle()
}

function appliedEvent(changes: FileEditChangeRecord[], overrides: Partial<FileEditResultEvent> = {}): FileEditResultEvent {
  return {
    type: 'file_edit_result',
    sessionId: 'session-1',
    toolUseId: 'tu-1',
    path: PATH,
    status: 'applied',
    changes,
    notDone: [],
    rev: REV2,
    ...overrides,
  }
}

const resultCard = () => document.querySelector('[data-testid="file-editor-ai-result-card"]')
const pendingCard = () => document.querySelector('[data-file-editor-pending-card]')

beforeEach(() => {
  registry.__resetForTests()
  manualClock = new ManualClock()
  setFileEditorClockForTests(manualClock)
  installElectronApi()
  applyEditsResult = undefined
  shellOverride = {
    onSendMessage: (sessionId: string, message: string, ...rest: unknown[]) => {
      sends.push({ sessionId, message, fileEditSend: rest[5] as Record<string, unknown> | undefined })
    },
  }
  sends = []
  captured = null
})

afterEach(() => {
  cleanup()
  registry.__resetForTests()
  setFileEditorClockForTests(null)
  shellOverride = undefined
  captured = null
  // @ts-expect-error test cleanup
  delete window.electronAPI
})

describe('POO-450 U9 the result card (pending → result, navigation, compare, fade)', () => {
  it('a send shows the pending card; the applied event settles it into 「改好了，1 处」 with the highlight live', async () => {
    await renderMount()
    await settle()
    await sendInstruction('把标题里的年份改成 2027')
    expect(pendingCard()).not.toBeNull()
    expect(resultCard()).toBeNull()

    await act(async () => {
      dispatchFileEditorSessionEvent(appliedEvent([record('r1')]))
    })
    expect(pendingCard()).toBeNull()
    const card = resultCard()
    expect(card).not.toBeNull()
    expect(card!.textContent).toContain('fileEditor.result.doneOne')
    // The change highlight rides the controller for the viewer adapters.
    expect(captured!.changeHighlight).toMatchObject({ activeIndex: 0, fading: false })
    expect(captured!.changeHighlight!.records.map((entry) => entry.id)).toEqual(['r1'])
  })

  it('several places: 「改好了，第 i 处，共 N 处」; ‹ › moves the reveal index; 对照 opens the compare panel and ✕ comes back', async () => {
    await renderMount()
    await settle()
    await sendInstruction('全篇把 2026 换成 2027')
    await act(async () => {
      dispatchFileEditorSessionEvent(appliedEvent([record('r1'), record('r2'), record('r3')]))
    })
    expect(resultCard()!.textContent).toContain('fileEditor.result.doneIndexed{index:1|count:3}')

    const next = document.querySelector('[data-testid="file-editor-ai-result-nav"]')!.querySelectorAll('button')[1] as HTMLButtonElement
    await act(async () => { fireEvent.click(next) })
    expect(captured!.changeHighlight!.activeIndex).toBe(1)
    expect(resultCard()!.textContent).toContain('fileEditor.result.doneIndexed{index:2|count:3}')

    await act(async () => { fireEvent.click(document.querySelector('[data-testid="file-editor-ai-result-compare"]')!) })
    const compare = document.querySelector('[data-testid="file-editor-ai-compare-panel"]')
    expect(compare).not.toBeNull()
    expect(compare!.textContent).toContain('fileEditor.review.title{count:3}')
    // The compare shows the ACTIVE place (r2: before → after with the middle colored).
    expect(compare!.querySelector('[data-testid="file-editor-ai-compare-before"]')!.textContent).toBe('2026')
    expect(compare!.querySelectorAll('[data-file-editor-ai-diff]').length).toBe(1)

    await act(async () => { fireEvent.click(document.querySelector('[data-testid="file-editor-ai-compare-close"]')!) })
    expect(document.querySelector('[data-testid="file-editor-ai-result-card"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="file-editor-ai-compare-panel"]')).toBeNull()
  })

  it('对照 → 撤销 restores the compared place and the card collapses when nothing is left', async () => {
    await renderMount()
    await settle()
    await sendInstruction('改这一处')
    await act(async () => { dispatchFileEditorSessionEvent(appliedEvent([record('r1')])) })
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="file-editor-ai-result-compare"]')!) })
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="file-editor-ai-compare-undo"]')!) })
    await settle()
    expect(electronCalls.applyEdits.length).toBe(1)
    expect(electronCalls.applyEdits[0]!.reason).toBe('undo')
    expect(electronCalls.applyEdits[0]!.edits.map((edit) => edit.point)).toEqual(['r1'])
    // The record is marked undone → nothing left to present: the 300ms fade
    // starts and then the surface collapses.
    advanceClock(300)
    expect(document.querySelector('[data-testid="file-editor-ai-compare-panel"]')).toBeNull()
    expect(captured!.ai.surface.kind).toBe('none')
    expect(captured!.changeHighlight).toBeNull()
  })

  it('没问题 collapses the card AND clears the highlight (the file stays)', async () => {
    await renderMount()
    await settle()
    await sendInstruction('改')
    await act(async () => { dispatchFileEditorSessionEvent(appliedEvent([record('r1')])) })
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="file-editor-ai-result-compare"]')!) })
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="file-editor-ai-compare-ok"]')!) })
    // The 300ms fade pass starts — the highlight is fading, the panel dims…
    expect(captured!.ai.surface.kind).toBe('compare')
    expect(captured!.changeHighlight).toMatchObject({ fading: true })
    // …and both clear together.
    advanceClock(300)
    expect(document.querySelector('[data-testid="file-editor-ai-compare-panel"]')).toBeNull()
    expect(captured!.ai.surface.kind).toBe('none')
    expect(captured!.changeHighlight).toBeNull()
  })

  it('the 6s auto-fade runs on the registry clock; hover pauses it; the 300ms fade takes card and highlight together', async () => {
    await renderMount()
    await settle()
    await sendInstruction('改')
    await act(async () => { dispatchFileEditorSessionEvent(appliedEvent([record('r1')])) })
    expect(resultCard()).not.toBeNull()

    // Hover pauses the fade.
    await act(async () => { fireEvent.pointerOver(resultCard()!) })
    advanceClock(6000)
    expect(resultCard()).not.toBeNull()

    // Leave → the 6s restarts → fading starts (card dims, highlight fading).
    await act(async () => { fireEvent.pointerOut(resultCard()!) })
    advanceClock(6000)
    expect(captured!.changeHighlight).toMatchObject({ fading: true })
    expect(document.querySelector('[data-file-editor-ai-layer]')!.className).toContain('opacity-0')
    // 300ms later everything is gone.
    advanceClock(300)
    expect(resultCard()).toBeNull()
    expect(captured!.changeHighlight).toBeNull()
  })

  it('a pointerdown outside the card dismisses; typing dismisses too', async () => {
    await renderMount()
    await settle()
    await sendInstruction('改')
    await act(async () => { dispatchFileEditorSessionEvent(appliedEvent([record('r1')])) })
    await act(async () => {
      fireEvent.pointerDown(document.body, { bubbles: true })
    })
    advanceClock(300)
    expect(resultCard()).toBeNull()

    // Re-open (a fresh event) and dismiss by typing into an editable target.
    await act(async () => { dispatchFileEditorSessionEvent(appliedEvent([record('r9')], { toolUseId: 'tu-2' })) })
    expect(resultCard()).not.toBeNull()
    const editable = document.createElement('textarea')
    document.body.appendChild(editable)
    await act(async () => {
      fireEvent.keyDown(editable, { key: 'a', bubbles: true })
    })
    advanceClock(300)
    expect(resultCard()).toBeNull()
    editable.remove()
  })
})

describe('POO-450 U9 the quiet marker and the review checklist', () => {
  it('the marker counts 未撤销记录, opens the checklist, a batch undo updates the count', async () => {
    await renderMount()
    await settle()
    expect(document.querySelector('[data-testid="file-editor-quiet-marker"]')).toBeNull() // 0 → hidden

    await act(async () => {
      dispatchFileEditorSessionEvent(appliedEvent([record('r1'), record('r2')]))
    })
    const marker = document.querySelector('[data-testid="file-editor-quiet-marker"]')!
    expect(marker.textContent).toContain('fileEditor.quiet.label{count:2}')

    await act(async () => { fireEvent.click(marker) })
    const panel = document.querySelector('[data-testid="file-editor-ai-review-panel"]')
    expect(panel).not.toBeNull()
    expect(panel!.querySelectorAll('[data-testid="file-editor-ai-review-row"]').length).toBe(2)
    // Both rows checked; the highlight batch now covers the checklist records.
    expect(captured!.changeHighlight!.records.length).toBe(2)

    // 取消一处 → 撤销未勾选的（1） → the marker count follows the undo.
    const rows = Array.from(panel!.querySelectorAll('[data-testid="file-editor-ai-review-row"]'))
    await act(async () => { fireEvent.click(rows[0]!.querySelector('[role="checkbox"]')!) })
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="file-editor-ai-review-undo-selected"]')!) })
    await settle()
    expect(electronCalls.applyEdits.length).toBe(1)
    expect(electronCalls.applyEdits[0]!.edits.map((edit) => edit.point)).toEqual(['r1'])
    expect(document.querySelector('[data-testid="file-editor-quiet-marker"]')!.textContent).toContain('fileEditor.quiet.label{count:1}')
  })

  it('POO-585 U9: the tabbed host compact layout shows badge + bare count, still clickable', async () => {
    const { createViewerChromeRegistry, ViewerChromeProvider } = await import('@polo-ai/ui')
    const registryHandle = createViewerChromeRegistry()
    await act(async () => {
      registryHandle.setLayout({
        showSource: false,
        showToggles: true,
        showPageTotal: false,
        zoomForm: 'full',
        markerForm: 'compact',
        editToggleForm: 'full',
        showSaveStatus: true,
        syncChipCompact: false,
      })
    })
    await act(async () => {
      render(createElement(FileEditorMount, {
        options: { realPath: PATH, fileName: 'deck.pptx', format: 'pptx' },
        sessionId: 'session-1',
        children: [
          createElement(Probe, { key: 'probe' }),
          createElement(
            ViewerChromeProvider,
            {
              key: 'marker-chrome',
              registry: registryHandle,
              children: createElement('div', { 'data-testid': 'marker-holder' }, createElement(AiQuietMarker)),
            },
          ),
        ],
      }))
    })
    await settle()
    await act(async () => {
      dispatchFileEditorSessionEvent(appliedEvent([record('r1'), record('r2')]))
    })

    const marker = document.querySelector('[data-testid="file-editor-quiet-marker"]')!
    expect(marker).not.toBeNull()
    // Compact: the label span shows the BARE count — no label text.
    const label = marker.querySelector('[data-testid="file-editor-quiet-marker-label"]')!
    expect(label.textContent).toBe('2')
    // The accessible name stays the full localized label; still clickable.
    expect(marker.getAttribute('aria-label')).toBe('fileEditor.quiet.label{count:2}')
    await act(async () => { fireEvent.click(marker) })
    expect(document.querySelector('[data-testid="file-editor-ai-review-panel"]')).not.toBeNull()
  })

  it('30 places: the count reads 30 and the rows scroll inside the panel', async () => {
    await renderMount()
    await settle()
    const thirty = Array.from({ length: 30 }, (_, index) => record(`r-${index}`, {
      anchor: { kind: 'pptx', slideIndex: index % 10, shapeId: `shape-${index}` },
    }))
    await act(async () => { dispatchFileEditorSessionEvent(appliedEvent(thirty)) })
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="file-editor-quiet-marker"]')!) })
    const panel = document.querySelector('[data-testid="file-editor-ai-review-panel"]')!
    expect(panel.textContent).toContain('fileEditor.review.title{count:30}')
    expect(panel.querySelectorAll('[data-testid="file-editor-ai-review-row"]').length).toBe(30)
    const rows = panel.querySelector('[data-testid="file-editor-ai-review-rows"]') as HTMLElement
    expect(rows.className).toContain('overflow-y-auto')
    expect(rows.style.maxHeight).not.toBe('')
  })

  it('a row click reveals that place (the highlight index follows)', async () => {
    await renderMount()
    await settle()
    await act(async () => { dispatchFileEditorSessionEvent(appliedEvent([record('r1'), record('r2')])) })
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="file-editor-quiet-marker"]')!) })
    const rows = Array.from(document.querySelectorAll('[data-testid="file-editor-ai-review-row"]'))
    await act(async () => { fireEvent.click(rows[1]!) })
    expect(captured!.changeHighlight!.activeIndex).toBe(1)
  })
})

describe('POO-450 U9 the failure card and 重试 (不绕模型)', () => {
  it('a failed event opens the failure card; 重试 re-sends the SAME words as a fresh round', async () => {
    await renderMount()
    await settle()
    await sendInstruction('把标题改成中文')
    expect(sends.length).toBe(1)

    await act(async () => {
      dispatchFileEditorSessionEvent({
        type: 'file_edit_result', sessionId: 'session-1', toolUseId: 'tu-1', path: PATH, status: 'failed',
      })
    })
    const failed = document.querySelector('[data-testid="file-editor-ai-failed-card"]')
    expect(failed).not.toBeNull()
    expect(failed!.textContent).toContain('fileEditor.failed.title')
    expect(failed!.textContent).toContain('fileEditor.failed.body')

    await act(async () => { fireEvent.click(document.querySelector('[data-testid="file-editor-ai-failed-retry"]')!) })
    await settle()
    expect(sends.length).toBe(2)
    expect(sends[1]!.message).toBe('把标题改成中文')
    // The retry carried the same fileEdit target (again the 8th parameter).
    expect(sends[1]!.fileEditSend).toMatchObject({ fileEdit: { target: { path: PATH } } })
  })
})

describe('POO-450 U9 plan mode + the pending closing rules', () => {
  it('plan mode: the send swaps the pending card for the plan-mode card at once', async () => {
    await renderMount('pptx', { planMode: true })
    await settle()
    await sendInstruction('给个改法')
    expect(pendingCard()).toBeNull()
    const planCard = document.querySelector('[data-testid="file-editor-ai-plan-mode-card"]')
    expect(planCard).not.toBeNull()
    expect(planCard!.textContent).toContain('fileEditor.planMode.resultNotice')
    // No result event will ever come — the no-result rule must NOT fire over it.
    advanceClock(5000)
    expect(document.querySelector('[data-testid="file-editor-ai-no-result-card"]')).toBeNull()
    // 去对话里看 dismisses.
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="file-editor-ai-plan-mode-open"]')!) })
    advanceClock(300)
    expect(document.querySelector('[data-testid="file-editor-ai-plan-mode-card"]')).toBeNull()
  })

  it('rule 2: no event within 5s → 「助手没有改文件」, the pending card closes', async () => {
    await renderMount()
    await settle()
    await sendInstruction('改一下')
    expect(pendingCard()).not.toBeNull()
    advanceClock(4999)
    expect(pendingCard()).not.toBeNull()
    advanceClock(1)
    expect(pendingCard()).toBeNull()
    const notice = document.querySelector('[data-testid="file-editor-ai-no-result-card"]')
    expect(notice).not.toBeNull()
    expect(notice!.textContent).toContain('fileEditor.pending.noResult')
    // The notice lingers ~4s and clears itself.
    advanceClock(4000)
    expect(document.querySelector('[data-testid="file-editor-ai-no-result-card"]')).toBeNull()
  })

  it('rule 3 (fork via the applied event): the asked-on file shows 「已另出一份新文件」 and the fork opens as its own tab', async () => {
    await renderMount()
    await settle()
    await sendInstruction('翻译这份')
    await act(async () => {
      dispatchFileEditorSessionEvent({
        type: 'file_edit_result', sessionId: 'session-1', toolUseId: 'tu-1', path: '/tmp/session/deck（助手的版本）.pptx',
        status: 'applied', changes: [record('r1')], rev: REV2, forkedPath: '/tmp/session/deck（助手的版本）.pptx',
      })
    })
    expect(pendingCard()).toBeNull()
    const forkCard = document.querySelector('[data-testid="file-editor-ai-forked-card"]')
    expect(forkCard).not.toBeNull()
    expect(forkCard!.textContent).toContain('fileEditor.fork.opened')
    expect(electronCalls.openFile).toEqual([{ sessionId: 'session-1', path: '/tmp/session/deck（助手的版本）.pptx' }])
  })

  it('rule 3 (open_file_in_sidebar): a fork-named file closes the pending card with the notice and opens', async () => {
    await renderMount()
    await settle()
    await sendInstruction('另存一份')
    await act(async () => {
      dispatchFileEditorSessionEvent({ type: 'open_file_in_sidebar', sessionId: 'session-1', path: '/tmp/session/deck（助手的版本）.pptx' })
    })
    expect(pendingCard()).toBeNull()
    expect(document.querySelector('[data-testid="file-editor-ai-forked-card"]')).not.toBeNull()
    expect(electronCalls.openFile).toEqual([{ sessionId: 'session-1', path: '/tmp/session/deck（助手的版本）.pptx' }])
  })
})

describe('POO-450 U9 ⌘Z (文件区根 capture, 撤最近一个改动集)', () => {
  it('⌘Z undoes the LATEST change set through applyEdits(reason undo); a second ⌘Z takes the previous one', async () => {
    await renderMount()
    await settle()
    await act(async () => { dispatchFileEditorSessionEvent(appliedEvent([record('r1')], { toolUseId: 'tu-1' })) })
    await act(async () => { dispatchFileEditorSessionEvent(appliedEvent([record('r2')], { toolUseId: 'tu-2' })) })

    // The file-area root the capture listener rides = the AnchoredLayer's parent.
    const container = document.querySelector('[data-file-editor-layer]')!.parentElement as HTMLElement
    await act(async () => {
      fireEvent.keyDown(container, { key: 'z', metaKey: true, bubbles: true })
    })
    await settle()
    expect(electronCalls.applyEdits.length).toBe(1)
    expect(electronCalls.applyEdits[0]!.reason).toBe('undo')
    expect(electronCalls.applyEdits[0]!.edits.map((edit) => edit.point)).toEqual(['r2'])

    await act(async () => {
      fireEvent.keyDown(container, { key: 'z', metaKey: true, bubbles: true })
    })
    await settle()
    expect(electronCalls.applyEdits.length).toBe(2)
    expect(electronCalls.applyEdits[1]!.edits.map((edit) => edit.point)).toEqual(['r1'])
  })

  it('⌘Z in a textarea stays with the editor (自管 undo 不拦); nothing to undo passes through', async () => {
    await renderMount()
    await settle()
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'z', metaKey: true, bubbles: true })
    })
    await settle()
    expect(electronCalls.applyEdits.length).toBe(0)
    textarea.remove()
  })
})

/* ── helpers ── */

function advanceClock(ms: number): void {
  act(() => { manualClock.advance(ms) })
}
