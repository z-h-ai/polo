/**
 * POO-265 U8 r2 (review B-M1) — the file tab's rendered-document slot
 * (FileDocSlot) embed contract on a ZERO-SIZE mount.
 *
 * The pane's width springs 0%→N% (RightSidebarPane), so a file tab that is
 * active while the pane mounts (first tab, or expand from collapsed)
 * legitimately measures zero at mount. Like the web slot
 * (BrowserAreaContent), FileDocSlot must embed UNCONDITIONALLY at mount —
 * attaching the native view even at zero bounds — and move it into place
 * with the first measurable ResizeObserver report. The old measured-only
 * embed left the tab permanently blank until the next tab switch (Main
 * ignores setEmbedBounds for parked tabs, so a late measurable report could
 * never attach it).
 *
 * Isolated happy-dom coverage: zero-size mount → embed already called; a
 * later measurable size → setEmbedBounds with the real rect; re-measuring
 * the same size reports nothing further; the source-mode overlay withdraws
 * the view (unembed). Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/FileTabContent.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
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

if (typeof (globalThis as any).ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = class {
    callback: (entries: unknown[]) => void
    constructor(callback: (entries: unknown[]) => void) { this.callback = callback }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))
mock.module('@polo-ai/ui', () => {
  const passthrough = (tag: string) => ({ children }: any) => (createElement as any)(tag, null, children ?? null)
  return {
    CodeBlock: passthrough('pre'),
    FullscreenOverlayBaseHeader: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    ImagePreviewOverlay: passthrough('div'),
    JSONPreviewOverlay: passthrough('div'),
    PDFPreviewOverlay: passthrough('div'),
    Markdown: passthrough('div'),
    classifyFile: () => ({ canPreview: true, type: 'text' }),
    usePlatform: () => ({ onOpenFileExternal: () => {}, onRevealInFinder: () => {} }),
    // POO-304 (U4): the office renderer host + text version — this file's
    // cases never open an office tab; the stubs only satisfy the imports.
    OfficePreview: passthrough('div'),
    OfficeTextVersion: passthrough('div'),
  }
})

const paneCalls: Record<string, unknown[][]> = { embed: [], unembed: [], setEmbedBounds: [] }
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    browserPane: {
      embed: async (...args: unknown[]) => { paneCalls.embed.push(args); return undefined },
      unembed: async (...args: unknown[]) => { paneCalls.unembed.push(args); return undefined },
      setEmbedBounds: async (...args: unknown[]) => { paneCalls.setEmbedBounds.push(args); return undefined },
    },
  },
})

const { render, cleanup, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { FileTabContent } = await import('../FileTabContent')

const TAB = {
  id: 'tab-file-1',
  kind: 'file-html' as const,
  role: 'user' as const,
  title: 'index.html',
  url: 'polo-file://local/fixtures/local-html/index.html',
  path: '/tmp/ws/fixtures/local-html/index.html',
}

/** The slot's rect, controllable per test phase (happy-dom gives zero rects). */
let slotRect: { x: number; y: number; width: number; height: number } = { x: 0, y: 0, width: 0, height: 0 }
const realGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect
function stubSlotRect() {
  HTMLElement.prototype.getBoundingClientRect = function () {
    return { ...slotRect, top: slotRect.y, left: slotRect.x, right: slotRect.x + slotRect.width, bottom: slotRect.y + slotRect.height, toJSON: () => ({}) } as DOMRect
  }
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  HTMLElement.prototype.getBoundingClientRect = realGetBoundingClientRect
  slotRect = { x: 0, y: 0, width: 0, height: 0 }
  for (const record of [paneCalls]) for (const key of Object.keys(record)) record[key].length = 0
})

describe('FileDocSlot embed on a zero-size mount (U8 r2 B-M1)', () => {
  it('embeds UNCONDITIONALLY at mount even when the slot measures zero', () => {
    stubSlotRect()
    // Pane open animation: the slot measures 0×full at mount.
    slotRect = { x: 900, y: 0, width: 0, height: 600 }
    render(createElement(FileTabContent, { tab: TAB } as never))
    // The native view is attached despite the zero width (the web-slot
    // contract) — the tab is NOT left blank until the next tab switch.
    expect(paneCalls.embed.map((args) => args[0])).toEqual(['tab-file-1'])
  })

  it('moves the attached view into place with the first measurable report', async () => {
    stubSlotRect()
    slotRect = { x: 900, y: 0, width: 0, height: 600 }
    render(createElement(FileTabContent, { tab: TAB } as never))
    expect(paneCalls.setEmbedBounds).toEqual([]) // zero-size reports are guarded away

    // The spring opens: the slot now measures real bounds.
    slotRect = { x: 900, y: 0, width: 420, height: 600 }
    await act(async () => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(paneCalls.setEmbedBounds.length).toBe(1)
    const bounds = paneCalls.setEmbedBounds[0][1] as { x: number; y: number; width: number; height: number }
    expect(bounds.width).toBe(420)
    expect(bounds.height).toBe(600)
  })

  it('reports nothing further for an unchanged size', async () => {
    stubSlotRect()
    slotRect = { x: 0, y: 0, width: 420, height: 600 }
    render(createElement(FileTabContent, { tab: TAB } as never))
    await act(async () => {
      window.dispatchEvent(new Event('resize'))
    })
    const afterFirst = paneCalls.setEmbedBounds.length
    await act(async () => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(paneCalls.setEmbedBounds.length).toBe(afterFirst)
  })

  it('hands the view back on unmount (tab switch / source takeover)', async () => {
    stubSlotRect()
    slotRect = { x: 0, y: 0, width: 420, height: 600 }
    const view = render(createElement(FileTabContent, { tab: TAB } as never))
    expect(paneCalls.embed.length).toBe(1)
    view.unmount()
    expect(paneCalls.unembed.map((args) => args[0])).toContain('tab-file-1')
  })
})
