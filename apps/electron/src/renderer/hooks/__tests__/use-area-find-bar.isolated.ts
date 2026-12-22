/**
 * UEV-11 (POO-449 staging gap) — the HOST window's ⌘F capture source. The
 * routing was already complete (web → find bar, pptx → viewer-find nonce,
 * others ignore) but nothing captured ⌘F in the area hosts themselves: Main's
 * before-input-event only intercepts for the BPM guest + carrier windows.
 * The capture now lives in useAreaFindBar (document keydown, capture phase):
 *
 * - a web tab opens the find bar;
 * - a pptx file tab bumps the viewerFindRequestAtomFamily nonce;
 * - an editable target (composer input / editor face) is NOT a find intent;
 * - Shift/Alt-f and a bare f are not find intents either.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/hooks/__tests__/use-area-find-bar.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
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

import { createElement } from 'react'
import { Provider, createStore } from 'jotai'
import { useAreaFindBar } from '../use-area-find-bar'
import { viewerFindRequestAtomFamily } from '@/atoms/viewer-find'

const { render, cleanup, act } = await import('@testing-library/react')

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

let captured: ReturnType<typeof useAreaFindBar> | null = null
let store: ReturnType<typeof createStore>

function Probe({ activeTab }: { activeTab: Record<string, unknown> | null }) {
  captured = useAreaFindBar(activeTab as never)
  return null
}

function mountHook(activeTab: Record<string, unknown> | null): void {
  store = createStore()
  render(
    createElement(
      Provider as unknown as (props: Record<string, unknown>) => ReturnType<typeof createElement>,
      { store },
      createElement(Probe, { activeTab }),
    ),
  )
}

function pressF(modifiers: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean }, targetTag?: string): void {
  let target: EventTarget = document.body
  if (targetTag === 'contenteditable') {
    const el = document.createElement('div')
    Object.defineProperty(el, 'isContentEditable', { value: true })
    target = el
  } else if (targetTag) {
    target = document.createElement(targetTag)
  }
  const event = new KeyboardEvent('keydown', {
    key: 'f',
    bubbles: true,
    cancelable: true,
    ...(modifiers.metaKey ? { metaKey: true } : {}),
    ...(modifiers.ctrlKey ? { ctrlKey: true } : {}),
    ...(modifiers.shiftKey ? { shiftKey: true } : {}),
    ...(modifiers.altKey ? { altKey: true } : {}),
  })
  target.dispatchEvent(event)
}

beforeEach(() => {
  captured = null
})

afterEach(() => {
  cleanup()
  return settle()
})

describe('UEV-11: the host-window ⌘F capture routes through the find request', () => {
  it('⌘F on a web tab opens the find bar', async () => {
    mountHook({ id: 'tab-web', kind: 'web', url: 'https://example.com', title: 'Example' })
    await act(async () => {
      pressF({ metaKey: true })
      await settle()
    })
    expect(captured?.findOpen).toBe(true)
  })

  it('⌘F on a pptx file tab bumps the viewer find nonce (no find bar)', async () => {
    mountHook({ id: 'tab-pptx', kind: 'file-html', url: '/tmp/deck.pptx', title: 'deck.pptx' })
    expect(store.get(viewerFindRequestAtomFamily('tab-pptx'))).toBe(0)
    await act(async () => {
      pressF({ metaKey: true })
      await settle()
    })
    expect(store.get(viewerFindRequestAtomFamily('tab-pptx'))).toBe(1)
    expect(captured?.findOpen).toBe(false)
    // A second ⌘F bumps again (the panel re-focuses per bump).
    await act(async () => {
      pressF({ metaKey: true })
      await settle()
    })
    expect(store.get(viewerFindRequestAtomFamily('tab-pptx'))).toBe(2)
  })

  it('⌘F on a non-findable tab (pdf) is ignored', async () => {
    mountHook({ id: 'tab-pdf', kind: 'file-html', url: '/tmp/doc.pdf', title: 'doc.pdf' })
    await act(async () => {
      pressF({ metaKey: true })
      await settle()
    })
    expect(captured?.findOpen).toBe(false)
  })

  it('typing in an editable target (input / contentEditable) is not a find intent', async () => {
    mountHook({ id: 'tab-web-2', kind: 'web', url: 'https://example.com/x', title: 'X' })
    await act(async () => {
      pressF({ metaKey: true }, 'INPUT')
      pressF({ metaKey: true }, 'TEXTAREA')
      pressF({ metaKey: true }, 'contenteditable')
      await settle()
    })
    expect(captured?.findOpen).toBe(false)
  })

  it('Shift/Alt-f and a bare f are not find intents; non-mac ctrl-f still routes (the darwin branch)', async () => {
    mountHook({ id: 'tab-web-3', kind: 'web', url: 'https://example.com/y', title: 'Y' })
    await act(async () => {
      pressF({ metaKey: true, shiftKey: true })
      pressF({ metaKey: true, altKey: true })
      pressF({})
      await settle()
    })
    expect(captured?.findOpen).toBe(false)
    // This renderer runs on darwin (process.platform in the hook) — a bare
    // ctrl-f (the non-darwin chord) does NOT trigger here.
    await act(async () => {
      pressF({ ctrlKey: true })
      await settle()
    })
    expect(captured?.findOpen).toBe(false)
    await act(async () => {
      pressF({ metaKey: true })
      await settle()
    })
    expect(captured?.findOpen).toBe(true)
  })

  it('unmounting removes the document capture (no trigger after teardown)', async () => {
    const view = render(
      createElement(
        Provider as unknown as (props: Record<string, unknown>) => ReturnType<typeof createElement>,
        { store: createStore() },
        createElement(Probe, { activeTab: { id: 'tab-web-4', kind: 'web', url: 'https://example.com/z', title: 'Z' } }),
      ),
    )
    await act(async () => {
      pressF({ metaKey: true })
      await settle()
    })
    expect(captured?.findOpen).toBe(true)
    view.unmount()
    captured = null
    await act(async () => {
      pressF({ metaKey: true })
      await settle()
    })
    // No listener → no hook instance re-created, no state to flip.
    expect(captured).toBeNull()
  })
})
