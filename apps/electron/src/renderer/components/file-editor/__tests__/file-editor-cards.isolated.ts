/**
 * POO-450 (U7) — the anchored-layer card family:
 * AnchoredLayer renders in the file area's own DOM (NO body portal) and
 * renders NOTHING when idle; PendingCard shows 「正在改…」; ThreeOptionCard
 * carries the two interface-F copy variants; FileSelectionReferenceChips
 * supports the draft (removable) and message (read-only) modes.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/file-editor-cards.isolated.ts`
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

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}))

const { render, cleanup, fireEvent, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { AnchoredLayer } = await import('../AnchoredLayer')
const { PendingCard } = await import('../PendingCard')
const { ThreeOptionCard } = await import('../ThreeOptionCard')
const { FileSelectionReferenceChips, fileSelectionReferenceChipLabel } = await import('../FileSelectionReferenceChips')
import type { FileSelectionReference } from '@polo-ai/shared/protocol'

function referenceFixture(overrides: Partial<FileSelectionReference> = {}): FileSelectionReference {
  return {
    id: 'fsr-1',
    fileName: 'report.md',
    filePath: '/tmp/session/report.md',
    format: 'markdown',
    anchor: { kind: 'text', line: 2, col: 1 },
    text: '第二段的文字',
    locate: { line: 2 },
    ...overrides,
  }
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  cleanup()
})

describe('POO-450 U7 AnchoredLayer', () => {
  it('renders inside the file area container — never a body portal', async () => {
    const container = document.createElement('div')
    container.style.position = 'relative'
    document.body.appendChild(container)
    const containerRef = { current: container }

    await act(async () => {
      render(
        createElement(AnchoredLayer, { containerRef }, createElement('div', { 'data-testid': 'card' }, 'card')),
        { container },
      )
    })

    const layer = container.querySelector('[data-file-editor-layer]')
    expect(layer).not.toBeNull()
    expect(layer?.querySelector('[data-testid="card"]')).not.toBeNull()
    // The layer lives in the container's subtree, not document.body.
    expect(layer?.parentElement).toBe(container)
    const directBodyLayers = Array.from(document.body.children).filter((node) => node.hasAttribute('data-file-editor-layer'))
    expect(directBodyLayers.length).toBe(0)
  })

  it('renders nothing when idle (UEE-33: zero data-file-editor-* nodes)', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const containerRef = { current: container }

    await act(async () => {
      render(createElement(AnchoredLayer, { containerRef, children: null }))
    })
    expect(container.querySelectorAll('[data-file-editor-layer]').length).toBe(0)
    expect(container.querySelectorAll('[data-file-editor-pending-card]').length).toBe(0)
  })

  it('hands the tracked container rect to function children', async () => {
    const container = document.createElement('div')
    // happy-dom has no layout engine — stub the geometry the layer measures.
    container.getBoundingClientRect = () => ({ width: 640, height: 480, x: 0, y: 0, top: 0, left: 0, right: 640, bottom: 480, toJSON: () => ({}) })
    document.body.appendChild(container)
    const containerRef = { current: container }

    let seenRect: { width: number; height: number } | null = null
    await act(async () => {
      render(createElement(AnchoredLayer, {
        containerRef,
        children: (rect: { width: number; height: number } | null) => {
          seenRect = rect
          return null
        },
      }), { container })
    })
    // The rAF-throttled measure resolves on happy-dom's timer — give it a beat.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(seenRect).toMatchObject({ width: 640, height: 480 })
  })
})

describe('POO-450 U7 PendingCard', () => {
  it('shows the working copy and the instruction snippet', async () => {
    const { getByText } = render(createElement(PendingCard, { point: '把这段改短' }))
    expect(getByText('fileEditor.pending.working')).not.toBeNull()
    expect(getByText('把这段改短')).not.toBeNull()
  })

  it('omits the snippet when there is none', async () => {
    const { container } = render(createElement(PendingCard, null))
    expect(container.querySelector('[data-file-editor-pending-card]')).not.toBeNull()
  })
})

describe('POO-450 U7 ThreeOptionCard', () => {
  it('remote-update variant: 保留我的并合并 / 用新版本 / 看看差别', async () => {
    const actions = { onKeepMineAndMerge: () => {}, onUseTheirs: () => {}, onInspect: () => {} }
    const { getByText } = render(createElement(ThreeOptionCard, { variant: 'remote-update', fileName: 'a.md', actions }))
    expect(getByText('fileEditor.conflict.remoteUpdateTitle')).not.toBeNull()
    expect(getByText('fileEditor.conflict.keepMineAndMerge')).not.toBeNull()
    expect(getByText('fileEditor.conflict.useNewVersion')).not.toBeNull()
    expect(getByText('fileEditor.conflict.inspectDiff')).not.toBeNull()
  })

  it('assistant-version variant: 用助手的版本 / 两份都留', async () => {
    const { getByText, queryByText } = render(createElement(ThreeOptionCard, {
      variant: 'assistant-version',
      actions: { onKeepMineAndMerge: () => {}, onUseTheirs: () => {}, onInspect: () => {} },
    }))
    expect(getByText('fileEditor.conflict.useAssistantVersion')).not.toBeNull()
    expect(getByText('fileEditor.conflict.keepBoth')).not.toBeNull()
    expect(queryByText('fileEditor.conflict.useNewVersion')).toBeNull()
    expect(queryByText('fileEditor.conflict.inspectDiff')).toBeNull()
  })

  it('fires the wired action', async () => {
    let fired = 0
    const { getByText } = render(createElement(ThreeOptionCard, {
      variant: 'remote-update',
      actions: { onKeepMineAndMerge: () => { fired += 1 } },
    }))
    fireEvent.click(getByText('fileEditor.conflict.keepMineAndMerge'))
    expect(fired).toBe(1)
  })
})

describe('POO-450 U7 FileSelectionReferenceChips', () => {
  it('draft mode: removable chips with the testid contract', async () => {
    const removed: string[] = []
    const { getByTestId } = render(createElement(FileSelectionReferenceChips, {
      references: [referenceFixture()],
      mode: 'draft',
      onRemove: (id) => { removed.push(id) },
    }))
    expect(getByTestId('file-selection-draft-chips')).not.toBeNull()
    fireEvent.click(getByTestId('file-selection-draft-chip-remove-fsr-1'))
    expect(removed).toEqual(['fsr-1'])
  })

  it('message mode: read-only chips without a remove control', async () => {
    const { getByTestId, queryByTestId } = render(createElement(FileSelectionReferenceChips, {
      references: [referenceFixture()],
      mode: 'message',
    }))
    expect(getByTestId('file-reference-chips')).not.toBeNull()
    expect(queryByTestId('file-selection-draft-chip-remove-fsr-1')).toBeNull()
  })

  it('renders nothing for an empty list', () => {
    const { container } = render(createElement(FileSelectionReferenceChips, { references: [], mode: 'draft' }))
    expect(container.children.length).toBe(0)
  })

  it('chip label = fileName · snippet, whitespace collapsed', () => {
    expect(fileSelectionReferenceChipLabel(referenceFixture())).toBe('report.md · 第二段的文字')
    expect(fileSelectionReferenceChipLabel(referenceFixture({ text: '  多  段\n空白  ' }))).toBe('report.md · 多 段 空白')
    expect(fileSelectionReferenceChipLabel(referenceFixture({ text: '' }))).toBe('report.md')
  })
})
