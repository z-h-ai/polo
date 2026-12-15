/**
 * POO-172 — ChatDisplay citation-source routing.
 *
 * Locks the channel split the implementation plan requires, through the REAL
 * ChatDisplay render tree:
 * - an assistant-markdown citation link routes to the dedicated
 *   `onOpenSourceUrl` channel (built-in browser), never to the business
 *   `onOpenUrl` channel
 * - a plain-text citation reference (`[Source 1]()`) renders as
 *   non-interactive text (CITE-02) and fires nothing
 * - a user-message link still routes to the business channel
 * - a same-screen error-card `open_url` (even https) still routes to the
 *   business channel
 * - swapping `onOpenSourceUrl` re-renders memoized bubbles via a REAL rerender
 *   (the comparator must not cache the old callback)
 * - a middle-click (auxclick button=1) routes through the same SOURCE channel
 *   instead of Electron's default external-open path, and the href-less URL
 *   fallback anchor is keyboard-activatable (R1 fix)
 *
 * Isolated happy-dom render (shared-process pattern, see
 * TopBar.app-menu.isolated.ts). Run per-file:
 *   bun test --isolate ./apps/electron/src/renderer/components/app-shell/__tests__/ChatDisplay.source-url-routing.isolated.ts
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

// --- DOM stubs the render tree needs (motion/react, overlays) ---------------

if (typeof window.matchMedia !== 'function') {
  ;(window as any).matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })
}
if (typeof (globalThis as any).ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}
if (typeof (globalThis as any).IntersectionObserver === 'undefined') {
  ;(globalThis as any).IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
}

// --- Fake jotai (provider-store topology: context store for readers, a
// separate default store for out-of-tree writes — the POO-135 r3 discipline) --

function fakeAtom(readOrInit?: unknown, write?: unknown): any {
  if (typeof readOrInit === 'function' && write === undefined) return { read: readOrInit }
  return { init: readOrInit, write }
}
function makeFakeStore() {
  const values = new Map<object, unknown>()
  const get = (a: any): unknown => {
    // Derived atoms (read functions) cannot be computed by this fake — seed
    // an EMPTY ARRAY default (the only derived atom in this harness graph,
    // browserInstancesAtom, is a list; `undefined` crashed the filter in
    // ToolbarStatusSlot once file-link cases started mounting that tree).
    if (!values.has(a)) values.set(a, typeof a.read === 'function' ? [] : a.init)
    return values.get(a)
  }
  const set = (a: any, ...args: unknown[]): unknown => {
    if (typeof a.write === 'function') {
      a.write((x: any) => get(x), (x: any, v: unknown) => set(x, v), ...args)
      return undefined
    }
    values.set(a, args[0])
    return args[0]
  }
  return { values, get, set }
}
const defaultStore = makeFakeStore()
const contextStore = makeFakeStore()

mock.module('jotai', () => ({
  atom: fakeAtom,
  getDefaultStore: () => defaultStore,
  useStore: () => contextStore,
  useAtomValue: (a: any) => contextStore.get(a),
  useSetAtom: (a: any) => (...args: unknown[]) => contextStore.set(a, ...args),
  useAtom: (a: any) => [contextStore.get(a), (...args: unknown[]) => contextStore.set(a, ...args)],
}))
mock.module('jotai/utils', () => ({
  atomFamily: (factory: (key: string) => any) => {
    const cache = new Map<string, any>()
    return (key: string) => {
      if (!cache.has(key)) cache.set(key, factory(key))
      return cache.get(key)
    }
  },
}))

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: 'en' } }),
  Trans: ({ children }: any) => children,
}))

const toastError = mock((_msg: string, _opts?: unknown) => {})
const toastSuccess = mock((_msg: string, _opts?: unknown) => {})
const toastWarning = mock((_msg: string, _opts?: unknown) => {})
const toastInfo = mock((_msg: string, _opts?: unknown) => {})
mock.module('sonner', () => ({
  toast: { success: toastSuccess, error: toastError, warning: toastWarning, info: toastInfo },
}))

// @polo-ai/ui's markdown tree pulls pdf.js via Vite's `?url` suffix.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))
mock.module('react-pdf', () => ({
  Document: () => null,
  Page: () => null,
  pdfjs: { GlobalWorkerOptions: { workerSrc: '' } },
}))

mock.module('@/components/app-shell/input/focus-input-events', () => ({
  queuePendingFocusForSession: () => {},
  dispatchFocusInputEvent: () => {},
  consumePendingFocusForSession: () => false,
  clearPendingFocusForSession: () => {},
  __resetPendingFocusForTests: () => {},
}))

// Bun does not execute Vite import.meta.glob in the theme loader (same trick
// as MembershipTransitionBanner.interaction.isolated.ts).
mock.module('@/context/ThemeContext', () => ({
  ThemeProvider: ({ children }: any) => children,
  useTheme: () => ({
    theme: 'system',
    resolvedTheme: { colors: {} },
    shikiTheme: 'github-light',
    shikiConfig: {},
    presetTheme: null,
    isDark: false,
    isScenic: false,
  }),
  useOptionalTheme: () => undefined,
}))

// The routing under test does not depend on shell state; a minimal context
// keeps the real ChatDisplay render tree mountable outside AppShellProvider.
mock.module('@/context/AppShellContext', () => ({
  AppShellProvider: ({ children }: any) => children,
  // File-link clicks toggle the radix context menu → the input toolbar
  // re-renders and reads the workspace list — provide the fields it needs.
  useAppShellContext: () => ({ isFocusedPanel: true, activeWorkspaceId: null, workspaces: [] }),
  useOptionalAppShellContext: () => ({ isFocusedPanel: true, activeWorkspaceId: null, workspaces: [] }),
  useSession: () => null,
  useActiveWorkspace: () => null,
  usePendingPermission: () => undefined,
  usePendingCredential: () => undefined,
  usePendingQuestion: () => undefined,
  useSessionOptionsFor: () => ({}),
}))

const navigationCalls: Array<{ path: string; options?: unknown }> = []
mock.module('@/contexts/NavigationContext', () => ({
  NavigationProvider: ({ children }: any) => children,
  useNavigation: () => ({
    navigate: (path: string, options?: unknown) => navigationCalls.push({ path, options }),
    goBack: () => {},
    canGoBack: false,
    currentPath: '/',
  }),
  useNavigationState: () => ({ currentPath: '/' }),
}))

const noop = () => {}
const emptyRef = { current: null }
mock.module('@/hooks/keyboard', () => ({
  useFocusZone: () => ({
    zoneRef: emptyRef,
    isFocused: true,
    shouldMoveDOMFocus: false,
    intent: null,
    focus: noop,
  }),
}))

mock.module('@/context/EscapeInterruptContext', () => ({
  EscapeInterruptProvider: ({ children }: any) => children,
  useEscapeInterrupt: () => ({
    showEscapeOverlay: false,
    handleEscapePress: () => true,
    dismissOverlay: noop,
  }),
}))

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    isChannelAvailable: () => false,
    getRuntimeEnvironment: () => 'electron',
    readPreferences: async () => ({ content: {} }),
    onPreferencesChanged: () => () => {},
    searchFiles: async () => [],
    getSendMessageKey: async () => 'Enter',
    // Input-settings loader (runs on ChatInputZone mount in the real tree).
    getAutoCapitalisation: async () => false,
    getSpellCheckEnabled: async () => false,
  },
})

const { render, cleanup, fireEvent } = await import('@testing-library/react')
const React = await import('react')
const { ChatDisplay } = await import('../ChatDisplay')
const { createChatLinkOpener } = await import('@/lib/chat-link-routing')
// File-link anchors wrap in the radix context menu whose trigger carries a
// Tooltip — production mounts one above ChatDisplay (App), the harness does
// the same (修复批 P1-3: these are the first FILE-link cases in this file).
const { TooltipProvider } = await import('@polo-ai/ui')

// --- Channel capture ---------------------------------------------------------

const calls = {
  business: [] as string[],
  source: [] as string[],
  file: [] as string[],
  /** POO-366: the FULL click payload (path + opts) for wire-shape assertions. */
  fileClicks: [] as Array<{ path: string; opts?: { relativeToSession?: boolean; rawPath?: string } }>,
}

function resetCalls() {
  calls.business.length = 0
  calls.source.length = 0
  calls.file.length = 0
  calls.fileClicks.length = 0
}

// --- Fixtures ----------------------------------------------------------------

function makeSession(messages: any[]): any {
  return {
    id: 'sess-1',
    workspaceId: 'ws-1',
    name: 'Session 1',
    messages,
    enabledSourceSlugs: [],
    llmConnection: null,
    createdAt: 0,
    updatedAt: 0,
    sessionStatus: 'todo',
  }
}

function Harness({ messages, onOpenSourceUrl, onOpenUrl }: { messages: any[]; onOpenSourceUrl: (url: string) => void; onOpenUrl?: (url: string) => void }) {
  return React.createElement(
    TooltipProvider as unknown as (props: { children?: React.ReactNode }) => React.ReactNode,
    {},
    React.createElement(ChatDisplay, {
      session: makeSession(messages),
      onSendMessage: () => {},
      onOpenFile: (path: string, opts?: { relativeToSession?: boolean; rawPath?: string }) => {
        calls.file.push(path)
        calls.fileClicks.push({ path, opts })
      },
      onOpenUrl: onOpenUrl ?? ((url: string) => calls.business.push(url)),
      onOpenSourceUrl,
      currentModel: 'test-model',
    }),
  )
}

function mount(messages: any[], onOpenSourceUrl: (url: string) => void = (url) => calls.source.push(url), onOpenUrl?: (url: string) => void) {
  return render(React.createElement(Harness, { messages, onOpenSourceUrl, onOpenUrl }))
}

afterEach(() => {
  cleanup()
  resetCalls()
  defaultStore.values.clear()
  contextStore.values.clear()
  toastError.mockClear()
  toastSuccess.mockClear()
})

describe('ChatDisplay citation-source routing (POO-172)', () => {
  it('routes an assistant markdown citation link to the SOURCE channel only', async () => {
    mount([
      {
        id: 'a1',
        role: 'assistant',
        content: 'See [the source](https://example.com/src) for details.',
        createdAt: 1,
      },
    ])

    const link = await screen_findLink('the source')
    expect(link).toBeTruthy()
    fireEvent.click(link!)

    expect(calls.source).toEqual(['https://example.com/src'])
    expect(calls.business).toEqual([])
  })

  it('复查裁决 (2026-12-09): a plain-text citation reference renders as PLAIN TEXT — no anchor, no menu, no channel fires (POO-172/CITE-02)', async () => {
    // The U1 interim resolved bare anchor text as a session-relative FILE
    // (a fake link with a reveal/copy context menu). The locked revision
    // restores POO-172: an empty-href anchor may only stand in for a
    // genuinely openable web target — no file-link fallback from bare text.
    const { container } = mount([
      {
        id: 'a2',
        role: 'assistant',
        content: 'Backed by [Source 1]() and nothing else.',
        createdAt: 2,
      },
    ])

    await waitForMarkdown()
    expect(container.textContent).toContain('Source 1')
    // Plain text: NO anchor element at all — so there is no href-less fake
    // link, no radix context-menu wrap around it (the input toolbar's own
    // popover triggers also carry data-state, but they are not anchors), and
    // the rendered node is literally the plain <span>.
    expect(container.querySelector('a')).toBeNull()
    expect(container.innerHTML).toContain('<span>Source 1</span>')
    // Right-click on the plain text is NOT hijacked: no menu node appears.
    const textNode = Array.from(container.querySelectorAll('span, p'))
      .find((el) => (el.textContent || '').includes('Source 1'))
    if (textNode) fireEvent.contextMenu(textNode)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(document.querySelector('[role="menu"]')).toBeNull()
    // No channel fired — including the file channel (the U1 interim landed
    // there; the ruling closes it).
    expect(calls.file).toEqual([])
    expect(calls.source).toEqual([])
    expect(calls.business).toEqual([])
  })

  it('POO-304 修复批 P1-3: a Windows drive-letter file link reaches the file channel with the RAW path (ChatDisplay-level routing)', async () => {
    // Production chain: markdown anchor → ChatDisplay onFileClick → the
    // ChatPage opener. ChatDisplay must forward the CLASSIFIER's path
    // untouched — the working-directory prefixing happens downstream in
    // ChatPage.handleOpenFile (lib/chat-open-file-path, unit-owned), never
    // here. This is the REAL click chain the FP-03 unified-entry test misses.
    // (Forward-slash drive form, ASCII: markdown destinations percent-encode
    // literal backslashes AND non-ASCII segments — a CommonMark property
    // outside this card's scope; the pinned classifier contract passes the
    // href through untouched.)
    const { container } = mount([
      {
        id: 'a8',
        role: 'assistant',
        content: '脚本已生成：[setup.cmd](C:/Users/me/docs/setup.cmd)，请运行。',
        createdAt: 11,
      },
    ])

    const link = await screen_findLink('setup.cmd')
    expect(link).toBeTruthy()
    // The classifier gives drive-letter paths a file target — ChatDisplay
    // passes the raw path through.
    fireEvent.click(link!)
    expect(calls.file).toEqual(['C:/Users/me/docs/setup.cmd'])
    expect(calls.source).toEqual([])
    expect(calls.business).toEqual([])
    expect(container.textContent).toContain('请运行')
  })

  it('POO-366: an encoded Chinese/space file link forwards the DECODED path WITH the click opts (relativeToSession + rawPath)', async () => {
    // The P2 hop: the click payload opts (relativeToSession / rawPath from
    // classifier steps ③④) must reach the onOpenFile callback INTACT —
    // ChatPage.handleOpenFile rebases rawPath onto the working directory
    // downstream; a dropped opts here breaks the main-surface rawPath retry.
    const { container } = mount([
      {
        id: 'a10',
        role: 'assistant',
        content: '结果见 [报告 v2](%E6%8A%A5%E5%91%8A%20v2.md)。',
        createdAt: 13,
      },
    ])

    const link = await screen_findLink('报告 v2')
    expect(link).toBeTruthy()
    fireEvent.click(link!)
    expect(calls.fileClicks).toEqual([
      {
        path: '报告 v2.md',
        opts: { relativeToSession: true, rawPath: '%E6%8A%A5%E5%91%8A%20v2.md' },
      },
    ])
    expect(calls.source).toEqual([])
    expect(container.textContent).toContain('结果见')
  })

  it('POO-304 修复批 P1-3: a raw HTML anchor with a backslash drive path routes the RAW path through the file channel', async () => {
    // Raw-HTML hrefs are NOT percent-encoded by the markdown parser, so the
    // literal backslash form arrives intact and must keep routing as a file
    // (before the fix it was prefixed with the working directory).
    mount([
      {
        id: 'a9',
        role: 'assistant',
        content: '脚本：<a href="C:\\Users\\me\\文档\\setup.cmd">setup.cmd</a>',
        createdAt: 12,
      },
    ])

    const link = await screen_findLink('setup.cmd')
    expect(link).toBeTruthy()
    fireEvent.click(link!)
    expect(calls.file).toEqual(['C:\\Users\\me\\文档\\setup.cmd'])
  })

  it('routes a user-message link to the BUSINESS channel', async () => {
    mount([
      {
        id: 'u1',
        role: 'user',
        content: 'open [policy](https://example.com/biz) please',
        createdAt: 3,
      },
    ])

    const link = await screen_findLink('policy')
    expect(link).toBeTruthy()
    fireEvent.click(link!)

    expect(calls.business).toEqual(['https://example.com/biz'])
    expect(calls.source).toEqual([])
  })

  it('the business channel IS the production chat-link opener: desktop http(s) lands in browserArea.openUrl (POO-265 U4b r1 M5)', async () => {
    // End-to-end through the real ChatDisplay tree: a user link handed to
    // App's openUrl (lib/chat-link-routing) must reach the area bridge — the
    // old inline branch had no automated coverage.
    const areaCalls: Array<{ sessionId: string; url: string }> = []
    const opener = createChatLinkOpener({
      getSessionId: () => 'sess-1',
      t: (key: string) => key,
      bridges: {
        area: { openUrl: async (req) => { areaCalls.push(req); return null } },
        openExternal: async () => {},
      },
    })
    mount([
      {
        id: 'u2',
        role: 'user',
        content: 'see [the area doc](https://example.com/area-doc) next',
        createdAt: 10,
      },
    ], undefined, opener)

    const link = await screen_findLink('the area doc')
    expect(link).toBeTruthy()
    fireEvent.click(link!)

    expect(areaCalls).toEqual([{ sessionId: 'sess-1', url: 'https://example.com/area-doc' }])
  })

  it('routes a same-screen error-card open_url to the BUSINESS channel even for https', async () => {
    mount([
      {
        id: 'e1',
        role: 'error',
        content: 'Billing problem',
        errorTitle: 'Billing',
        errorActions: [
          { key: 'open-billing', action: 'open_url', label: 'Open billing', url: 'https://example.com/billing' },
        ],
        createdAt: 4,
      },
    ])

    await waitForMarkdown()
    const button = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('Open billing')
    )
    expect(button).toBeTruthy()
    fireEvent.click(button!)

    expect(calls.business).toEqual(['https://example.com/billing'])
    expect(calls.source).toEqual([])
  })

  it('re-renders memoized content when onOpenSourceUrl identity changes (REAL rerender)', async () => {
    const routedToSecond: string[] = []
    const firstHandler = (url: string) => calls.source.push(url)
    const messages = [
      {
        id: 'a3',
        role: 'assistant',
        content: 'Cite [the source](https://example.com/again).',
        createdAt: 5,
      },
    ]
    const { rerender } = mount(messages, firstHandler)

    const link = await screen_findLink('the source')
    expect(link).toBeTruthy()
    fireEvent.click(link!)
    expect(calls.source).toEqual(['https://example.com/again'])

    // REAL rerender with a brand-new callback identity and unchanged
    // content/session/props (what ChatPage does when the workspace/handler
    // changes): the memo comparators must let the new callback through. A
    // comparator that silently keeps the cached tree would keep dispatching
    // to firstHandler, failing the assertions below.
    rerender(
      React.createElement(Harness, {
        messages,
        onOpenSourceUrl: (url: string) => routedToSecond.push(url),
      })
    )
    const linkAfter = await screen_findLink('the source')
    expect(linkAfter).toBeTruthy()
    fireEvent.click(linkAfter!)
    expect(routedToSecond).toEqual(['https://example.com/again'])
    expect(calls.source).toEqual(['https://example.com/again'])
  })

  // --- POO-172 R1 fix: middle-click and keyboard parity (CITE-01) ------------

  it('routes a middle-click (auxclick button=1) to the SOURCE channel and prevents the default', async () => {
    mount([
      {
        id: 'a4',
        role: 'assistant',
        content: 'See [the source](https://example.com/src) for details.',
        createdAt: 6,
      },
    ])

    const link = await screen_findLink('the source')
    expect(link).toBeTruthy()
    // jsdom/happy-dom never synthesize auxclick — dispatch the real event the
    // way a Chromium middle-click does.
    const event = new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })
    link!.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(calls.source).toEqual(['https://example.com/src'])
    expect(calls.business).toEqual([])
  })

  it('leaves non-middle auxclicks alone (right-click keeps its default behavior)', async () => {
    mount([
      {
        id: 'a5',
        role: 'assistant',
        content: 'See [the source](https://example.com/src) for details.',
        createdAt: 7,
      },
    ])

    const link = await screen_findLink('the source')
    expect(link).toBeTruthy()
    const event = new MouseEvent('auxclick', { button: 2, bubbles: true, cancelable: true })
    link!.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(false)
    expect(calls.source).toEqual([])
    expect(calls.business).toEqual([])
  })

  it('activates a href citation with Enter and routes it to the SOURCE channel', async () => {
    mount([
      {
        id: 'a6',
        role: 'assistant',
        content: 'See [the source](https://example.com/src) for details.',
        createdAt: 8,
      },
    ])

    const link = await screen_findLink('the source')
    expect(link).toBeTruthy()
    fireEvent.keyDown(link!, { key: 'Enter' })

    expect(calls.source).toEqual(['https://example.com/src'])
    expect(calls.business).toEqual([])
  })

  it('gives the URL-fallback anchor real link semantics: focusable, Enter and Space route to the SOURCE channel', async () => {
    mount([
      {
        id: 'a7',
        role: 'assistant',
        content: 'Read [https://example.com/fallback]() next.',
        createdAt: 9,
      },
    ])

    const link = await screen_findLink('https://example.com/fallback')
    expect(link).toBeTruthy()
    // href-less fallback anchor: focusable + link role so keyboard users can
    // reach and activate it.
    expect(link!.getAttribute('href')).toBeNull()
    expect(link!.getAttribute('tabindex')).toBe('0')
    expect(link!.getAttribute('role')).toBe('link')

    fireEvent.keyDown(link!, { key: 'Enter' })
    expect(calls.source).toEqual(['https://example.com/fallback'])

    fireEvent.keyDown(link!, { key: ' ' })
    expect(calls.source).toEqual(['https://example.com/fallback', 'https://example.com/fallback'])
    expect(calls.business).toEqual([])
  })
})

/// -- helpers -----------------------------------------------------------------

async function waitForMarkdown(): Promise<void> {
  const { waitFor } = await import('@testing-library/react')
  await waitFor(() => {
    if (!document.querySelector('p, span, button')) throw new Error('markdown not ready')
  })
}

async function screen_findLink(text: string): Promise<HTMLAnchorElement | null> {
  const { waitFor } = await import('@testing-library/react')
  let found: HTMLAnchorElement | null = null
  await waitFor(() => {
    const anchors = Array.from(document.querySelectorAll('a'))
    found = anchors.find((a) => (a.textContent || '').includes(text)) as HTMLAnchorElement | null
    if (!found) throw new Error(`link "${text}" not rendered yet`)
  })
  return found
}
