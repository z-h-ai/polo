/**
 * POO-265 U8 — the file-tab preload (Plan decision F "可信点击").
 *
 * Covers:
 *  - the bridge SHAPE: no `contextBridge.exposeInMainWorld` call at all —
 *    the page's main world gains no new global (Spec D9); the ONLY electron
 *    surface used is `ipcRenderer.send` on one channel;
 *  - the trusted-click JUDGMENT: capture-phase listeners for `click` +
 *    `auxclick`; only `isTrusted` events on http(s)/`polo-file:` anchors are
 *    preventDefault'ed and reported ({url, occurredAt, frameUrl}); middle
 *    button (auxclick 1) behaves like a plain click; modifier clicks
 *    (⌘/Ctrl) behave like a plain click; right button (button 2) is ignored
 *    (context menu); script .click() (isTrusted:false) is ignored;
 *    javascript:/mailto:/data: hrefs are ignored; non-anchor clicks are
 *    ignored; relative hrefs resolve against the frame location.
 */

import { describe, expect, mock, test } from 'bun:test'

const sent: Array<{ channel: string; payload: unknown }> = []
const addedListeners: Array<{ type: string; handler: (event: MouseEvent) => void; capture?: boolean }> = []

mock.module('electron', () => ({
  ipcRenderer: {
    send: (channel: string, payload: unknown) => {
      sent.push({ channel, payload })
    },
  },
  contextBridge: {
    // The test fails if the preload EVER calls exposeInMainWorld.
    exposeInMainWorld: () => {
      throw new Error('browser-file-tab preload must not expose any global')
    },
  },
}))

function listenerFor(type: string): (event: MouseEvent) => void {
  const entry = addedListeners.find((l) => l.type === type)
  if (!entry) throw new Error(`no ${type} listener registered`)
  return entry.handler
}

function makeEvent(overrides: Partial<Record<string, unknown>> = {}): MouseEvent {
  const base: Record<string, unknown> = {
    button: 0,
    isTrusted: true,
    target: null,
    ...overrides,
  }
  return base as unknown as MouseEvent
}

function anchor(href: string): EventTarget {
  return {
    closest: (selector: string) => {
      if (selector !== 'a[href]') return null
      return { getAttribute: (name: string) => (name === 'href' ? href : null) }
    },
  } as unknown as EventTarget
}

// The preload registers its listeners at module import time (top level) in
// the renderer's window — stub the window (and `document.baseURI`, which the
// r2 B-M2 fix resolves anchor hrefs against) BEFORE importing.
;(globalThis as unknown as { window: unknown }).window = {
  addEventListener: (type: string, handler: (event: MouseEvent) => void, capture?: boolean) => {
    addedListeners.push({ type, handler, capture })
  },
  location: { href: 'polo-file://local/tmp/site/index.html' },
}
;(globalThis as unknown as { document: unknown }).document = {
  // The engine's per-frame base URL: the frame's own URL for ordinary
  // documents, the embedding document's base for srcdoc/about:blank frames.
  baseURI: 'polo-file://local/tmp/site/index.html',
}

const { TRUSTED_CLICK_CHANNEL } = await import('../browser-file-tab')

describe('browser-file-tab preload — bridge shape', () => {
  test('registers capture-phase click + auxclick listeners and NOTHING else', () => {
    const types = addedListeners.map((l) => l.type).sort()
    expect(types).toEqual(['auxclick', 'click'])
    for (const l of addedListeners) expect(l.capture).toBe(true)
  })

  test('the main world gains no global (no exposeInMainWorld, only ipcRenderer.send)', () => {
    // Importing the module above would have thrown if exposeInMainWorld was
    // called; assert the only channel used so far is the trusted-click one.
    for (const entry of sent) expect(entry.channel).toBe('browser-file-tab:trusted-click')
    expect(TRUSTED_CLICK_CHANNEL).toBe('browser-file-tab:trusted-click')
  })
})

describe('browser-file-tab preload — trusted click judgment', () => {
  test('a plain trusted click on an https anchor is prevented and reported', () => {
    sent.length = 0
    const handler = listenerFor('click')
    let prevented = 0
    handler(makeEvent({ target: anchor('https://example.com/docs'), preventDefault: () => { prevented++ } }))
    expect(prevented).toBe(1)
    expect(sent).toHaveLength(1)
    expect((sent[0].payload as { url: string }).url).toBe('https://example.com/docs')
    expect(typeof (sent[0].payload as { occurredAt: number }).occurredAt).toBe('number')
    expect(typeof (sent[0].payload as { frameUrl: string }).frameUrl).toBe('string')
  })

  test('a polo-file: anchor is prevented and reported (local link → openFile)', () => {
    sent.length = 0
    const handler = listenerFor('click')
    let prevented = 0
    handler(makeEvent({ target: anchor('polo-file://local/tmp/other.html'), preventDefault: () => { prevented++ } }))
    expect(prevented).toBe(1)
    expect((sent[0].payload as { url: string }).url).toBe('polo-file://local/tmp/other.html')
  })

  test('a RELATIVE href resolves against the frame location before reporting', () => {
    sent.length = 0
    const handler = listenerFor('click')
    handler(makeEvent({ target: anchor('sub/page.html'), preventDefault: () => {} }))
    const frameUrl = (sent[0].payload as { frameUrl: string }).frameUrl
    expect(frameUrl).toBe('polo-file://local/tmp/site/index.html')
    expect((sent[0].payload as { url: string }).url).toBe('polo-file://local/tmp/site/sub/page.html')
  })

  test('a relative anchor in a srcdoc frame resolves against document.baseURI (BROWSER-02 r1 follow-up)', () => {
    sent.length = 0
    // A srcdoc frame's own location is `about:srcdoc` (no usable base of its
    // own); the HTML spec gives the document the EMBEDDING document's base
    // URL, which the engine exposes as `document.baseURI`.
    const win = (globalThis as unknown as { window: Record<string, unknown> }).window
    const doc = (globalThis as unknown as { document: Record<string, unknown> }).document
    const ownHref = win.location
    const ownBase = doc.baseURI
    win.location = { href: 'about:srcdoc' }
    doc.baseURI = 'polo-file://local/tmp/site/mixed.html'
    try {
      const handler = listenerFor('click')
      let prevented = 0
      handler(makeEvent({ target: anchor('page-b.html'), preventDefault: () => { prevented++ } }))
      expect(prevented).toBe(1)
      expect((sent[0].payload as { url: string }).url).toBe('polo-file://local/tmp/site/page-b.html')
      expect((sent[0].payload as { frameUrl: string }).frameUrl).toBe('about:srcdoc')
    } finally {
      win.location = ownHref
      doc.baseURI = ownBase
    }
  })

  test('a link inside an ordinary SUBDIRECTORY iframe resolves against ITS OWN url, not the parent\u2019s (r2 B-M2)', () => {
    sent.length = 0
    // `sub/frame/inner.html` embeds nothing itself; the OLD documentBase()
    // heuristic read the direct parent window's location for every
    // non-top-level frame, so `sibling.html` was resolved against the
    // parent's `sub/index.html` and reported as `sub/sibling.html`. With
    // document.baseURI the frame's own URL is the base.
    const win = (globalThis as unknown as { window: Record<string, unknown> }).window
    const doc = (globalThis as unknown as { document: Record<string, unknown> }).document
    const ownHref = win.location
    const ownBase = doc.baseURI
    win.location = { href: 'polo-file://local/tmp/site/sub/frame/inner.html' }
    doc.baseURI = 'polo-file://local/tmp/site/sub/frame/inner.html'
    try {
      const handler = listenerFor('click')
      let prevented = 0
      handler(makeEvent({ target: anchor('sibling.html'), preventDefault: () => { prevented++ } }))
      expect(prevented).toBe(1)
      expect((sent[0].payload as { url: string }).url).toBe('polo-file://local/tmp/site/sub/frame/sibling.html')
      expect((sent[0].payload as { frameUrl: string }).frameUrl).toBe('polo-file://local/tmp/site/sub/frame/inner.html')
    } finally {
      win.location = ownHref
      doc.baseURI = ownBase
    }
  })

  test('script .click() (isTrusted:false) is ignored — no preventDefault, no report', () => {
    sent.length = 0
    const handler = listenerFor('click')
    let prevented = 0
    handler(makeEvent({ isTrusted: false, target: anchor('https://example.com/x'), preventDefault: () => { prevented++ } }))
    expect(prevented).toBe(0)
    expect(sent).toHaveLength(0)
  })

  test('middle click (auxclick button 1) behaves like a plain click', () => {
    sent.length = 0
    const handler = listenerFor('auxclick')
    let prevented = 0
    handler(makeEvent({ button: 1, target: anchor('https://example.com/m'), preventDefault: () => { prevented++ } }))
    expect(prevented).toBe(1)
    expect(sent).toHaveLength(1)
  })

  test('right click (button 2) is ignored — the context menu keeps it', () => {
    sent.length = 0
    let prevented = 0
    const event = makeEvent({ button: 2, target: anchor('https://example.com/r'), preventDefault: () => { prevented++ } })
    listenerFor('click')(event)
    listenerFor('auxclick')(event)
    expect(prevented).toBe(0)
    expect(sent).toHaveLength(0)
  })

  test('⌘/Ctrl-click (click with modifiers) behaves like a plain click', () => {
    sent.length = 0
    const handler = listenerFor('click')
    let prevented = 0
    handler(makeEvent({ metaKey: true, ctrlKey: true, target: anchor('https://example.com/cmd'), preventDefault: () => { prevented++ } }))
    expect(prevented).toBe(1)
    expect(sent).toHaveLength(1)
  })

  test('non-reportable hrefs (javascript:, mailto:, data:) are ignored', () => {
    sent.length = 0
    const handler = listenerFor('click')
    for (const href of ['javascript:void(0)', 'mailto:x@y.z', 'data:text/html,<b>x</b>', 'poloai://open/session']) {
      let prevented = 0
      handler(makeEvent({ target: anchor(href), preventDefault: () => { prevented++ } }))
      expect(prevented).toBe(0)
    }
    expect(sent).toHaveLength(0)
  })

  test('clicks that are not on an anchor are ignored', () => {
    sent.length = 0
    const handler = listenerFor('click')
    let prevented = 0
    handler(makeEvent({ target: { closest: () => null }, preventDefault: () => { prevented++ } }))
    handler(makeEvent({ target: null, preventDefault: () => { prevented++ } }))
    expect(prevented).toBe(0)
    expect(sent).toHaveLength(0)
  })

  test('FRAGMENT-only targets are left to the engine; QUERY-only links are reported (r1 Minor2 narrowed by r2 A-m2)', () => {
    sent.length = 0
    const handler = listenerFor('click')
    let prevented = 0
    // The frame location is `polo-file://local/tmp/site/index.html` — an
    // in-page anchor (`#ch2`) must keep the engine's own scrolling: no
    // preventDefault, no report.
    handler(makeEvent({ target: anchor('#ch2'), preventDefault: () => { prevented++ } }))
    expect(prevented).toBe(0)
    expect(sent).toHaveLength(0)
    // The self link with an explicit fragment is the same document too.
    handler(makeEvent({ target: anchor('polo-file://local/tmp/site/index.html#top'), preventDefault: () => { prevented++ } }))
    expect(prevented).toBe(0)
    expect(sent).toHaveLength(0)
    // r2 A-m2: a QUERY-only difference is a cross-document navigation in the
    // engine — the old code stripped the query here, preventDefault'ed the
    // click and reported nothing, so `top.html?p=2`-style links were dead.
    // It must be reported like any other click.
    handler(makeEvent({ target: anchor('index.html?p=2'), preventDefault: () => { prevented++ } }))
    expect(prevented).toBe(1)
    expect(sent).toHaveLength(1)
    expect((sent[0].payload as { url: string }).url).toBe('polo-file://local/tmp/site/index.html?p=2')
    // …and a DIFFERENT document is still reported as before.
    sent.length = 0
    handler(makeEvent({ target: anchor('other.html#ch2'), preventDefault: () => {} }))
    expect(sent).toHaveLength(1)
    expect((sent[0].payload as { url: string }).url).toBe('polo-file://local/tmp/site/other.html#ch2')
  })
})
