/**
 * POO-304 修复批 P2-5 — reference links inside the tool-output overlay are
 * LIVE. Before the fix `polo-file://project/…` links in a Write-tool markdown
 * card rendered as inert anchors (the overlay only forwarded onUrlClick /
 * onFileClick), so the click did nothing. Now the reference callbacks ride
 * through and the click fires the host's opener.
 * Run per-file: `bun test ./packages/ui/src/components/overlay/__tests__/activity-cards-reference-links.test.tsx`
 */

import { describe, it, expect, afterEach, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

// Guarded like simple-dropdown.interaction.isolated.ts: when another suite in
// the same bun process already registered the global DOM, reuse it instead of
// throwing (whole-directory runs are polluted by the unguarded registrants —
// pre-existing; per-file runs are the convention).
if (typeof window === 'undefined') GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))
mock.module('react-pdf', () => ({
  Document: () => null,
  Page: () => null,
  pdfjs: { GlobalWorkerOptions: { workerSrc: '' } },
}))

const React = await import('react')
const { render, fireEvent, cleanup } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const i18next = (await import('i18next')).default
const { TooltipProvider } = await import('../../tooltip')

const { ActivityCardsOverlay } = await import('../ActivityCardsOverlay')
const { DocumentFormattedMarkdownOverlay } = await import('../DocumentFormattedMarkdownOverlay')

const i18n = i18next.createInstance({ initImmediate: false })
i18n.init({ lng: 'zh-Hans', resources: {}, interpolation: { escapeValue: false } })

afterEach(cleanup)

function docCard(content: string) {
  return {
    id: 'output',
    label: '需求说明.md',
    data: { type: 'document' as const, content, filePath: '需求说明.md', toolName: 'Write' },
  }
}

function renderOverlay(ui: React.ReactElement) {
  return render(React.createElement(
    I18nextProvider,
    { i18n },
    React.createElement(TooltipProvider as never, {}, ui),
  ))
}

describe('ActivityCardsOverlay reference links (修复批 P2-5)', () => {
  it('a polo-file project link fires onProjectFileClick with the asset id and title', async () => {
    const onProjectFileClick = mock((_id: string, _v: string | null, _title?: string) => {})
    const onFactEntryClick = mock((_id: string, _v: string | null, _title?: string) => {})

    const { findByText } = renderOverlay(React.createElement(ActivityCardsOverlay, {
      isOpen: true,
      onClose: () => {},
      cards: [docCard('详见 [需求说明 **v2**](polo-file://project/ast_9?v=3)。')],
      title: '工具输出',
      onProjectFileClick,
      onFactEntryClick,
    }))

    // P3③ regression companion: the title carries the BOLD segment's text.
    fireEvent.click(await findByText('v2'))
    expect(onProjectFileClick).toHaveBeenCalledTimes(1)
    expect(onProjectFileClick.mock.calls[0]?.[0]).toBe('ast_9')
    expect(onProjectFileClick.mock.calls[0]?.[1]).toBe('3')
    expect(onProjectFileClick.mock.calls[0]?.[2]).toBe('需求说明 v2')
    expect(onFactEntryClick).not.toHaveBeenCalled()
  })

  it('a fact-entry link fires onFactEntryClick; a plain file link still goes to onOpenFile', async () => {
    const onProjectFileClick = mock((_id: string, _v: string | null, _title?: string) => {})
    const onFactEntryClick = mock((_id: string, _v: string | null, _title?: string) => {})
    const onOpenFile = mock((_path: string) => {})

    const { findByText } = renderOverlay(React.createElement(ActivityCardsOverlay, {
      isOpen: true,
      onClose: () => {},
      cards: [docCard('条目 [来源 A](polo-file://entry/e_2) 与 [报告](/tmp/report.md)。')],
      title: '工具输出',
      onOpenFile,
      onProjectFileClick,
      onFactEntryClick,
    }))

    fireEvent.click(await findByText('来源 A'))
    expect(onFactEntryClick).toHaveBeenCalledTimes(1)
    expect(onFactEntryClick.mock.calls[0]?.[0]).toBe('e_2')
    expect(onProjectFileClick).not.toHaveBeenCalled()
  })
})

describe('DocumentFormattedMarkdownOverlay reference links (修复批 P2-5)', () => {
  it('a polo-file link fires onProjectFileClick in the fullscreen document view', async () => {
    const onProjectFileClick = mock((_id: string, _v: string | null, _title?: string) => {})

    const { findByText } = renderOverlay(React.createElement(DocumentFormattedMarkdownOverlay, {
      content: '方案见 [规格书](polo-file://project/spec_1)。',
      isOpen: true,
      onClose: () => {},
      onProjectFileClick,
    }))

    fireEvent.click(await findByText('规格书'))
    expect(onProjectFileClick).toHaveBeenCalledTimes(1)
    expect(onProjectFileClick.mock.calls[0]?.[0]).toBe('spec_1')
    expect(onProjectFileClick.mock.calls[0]?.[2]).toBe('规格书')
  })
})
