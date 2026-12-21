/**
 * POO-433 (BUG-002) review fix 2 — an EXTERNAL new-session link WITHOUT a
 * usable mode used to inherit the permission resolution chain, whose factory
 * default is full access (`allow-all`): a webpage link could open a session
 * into 完全访问 without ever naming a mode. The fix keeps the USER'S OWN
 * default but caps it at `ask` (the same target an explicit allow-all already
 * gets from the main-process clamp); `safe` users are unaffected.
 *
 * Proven contracts (against the REAL NavigationProvider, through the REAL
 * `onDeepLinkNavigate` listener → navigate() → handleActionNavigation path):
 * - payload origin 'external' + no mode + workspace default allow-all →
 *   onCreateSession receives permissionMode 'ask';
 * - origin 'external' + no mode + workspace default safe → 'safe';
 * - origin 'external' + mode=yolo (unparseable) → treated like no mode → 'ask';
 * - origin 'external' + no mode + getWorkspaceSettings throws → 'ask' (fail safe);
 * - origin 'internal' + no mode → permissionMode UNSET (resolution chain);
 * - legacy payload WITHOUT an origin field → treated as external → 'ask';
 * - in-app dispatch (navigate() without deeplinkOrigin) → permissionMode
 *   UNSET — the app's own ⌘N keeps the user's full default.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
GlobalRegistrator.register()
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'

setupI18n()
await i18n.changeLanguage('zh-Hans')

const toastErrorMessages: string[] = []
mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => { toastErrorMessages.push(String(args[0])) },
    success: () => {},
  },
}))

let activeContextValue: Record<string, unknown> = {}

mock.module('@/context/ProductSpaceContext', () => ({
  useProductSpaceContext: () => activeContextValue,
  useOptionalProductSpaceContext: () => activeContextValue,
  ProductSpaceProvider: ({ children }: { children: unknown }) => children,
}))

const { cleanup, render } = await import('@testing-library/react')
const { createElement } = await import('react')
const { NavigationProvider } = await import('../NavigationContext')
const { navigate } = await import('@/lib/navigate')
const { committedSpaceKindAtom, activeTabIdAtom, openTabsAtom } = await import('@/atoms/tab-browser')
const { projectEmptyPrefillAtom } = await import('@/atoms/project-entry')

let createSessionCalls: Array<{ workspaceId: string; options: Record<string, unknown> }> = []
let deepLinkNavListener: ((nav: Record<string, unknown>) => void) | null = null
let receipts: Array<Record<string, unknown>> = []
let sessionCommandCalls: Array<{ sessionId: string; command: Record<string, unknown> }> = []
/** Set by mountProvider when it renders with isReady:false — flips the SAME
 * provider instance back to ready (the pending-navigation replay). */
let rerenderReadyRef: (() => void) | null = null

function mountProvider(options?: {
  getWorkspaceSettings?: () => Promise<unknown>
  isReady?: boolean
}): ReturnType<typeof getDefaultStore> {
  const store = getDefaultStore()
  createSessionCalls = []
  deepLinkNavListener = null
  receipts = []
  sessionCommandCalls = []
  rerenderReadyRef = null
  window.electronAPI = {
    ...window.electronAPI,
    onDeepLinkNavigate: (cb: (nav: Record<string, unknown>) => void) => {
      deepLinkNavListener = cb
      return () => {}
    },
    sendDeepLinkActionResult: (result: Record<string, unknown>) => { receipts.push(result) },
    sessionCommand: (sessionId: string, command: Record<string, unknown>) => {
      sessionCommandCalls.push({ sessionId, command })
      return Promise.resolve()
    },
    getSessions: async () => [],
    getWorkspaceSettings: options?.getWorkspaceSettings ?? (async () => ({ permissionMode: 'allow-all' })),
    sendMessage: mock(async () => {}),
  } as unknown as typeof window.electronAPI
  const onCreateSession = async (workspaceId: string, createOptions?: Record<string, unknown>) => {
    createSessionCalls.push({ workspaceId, options: createOptions ?? {} })
    return { id: 'session-new' } as never
  }
  // UN-committed space: only here does the legacy direct creation run.
  store.set(committedSpaceKindAtom, null)
  store.set(activeTabIdAtom, 'some-other-tab')
  const isReady = options?.isReady ?? true
  const providerElement = (ready: boolean) => createElement(I18nextProvider, {
    i18n,
    children: createElement(NavigationProvider, {
      workspaceId: 'ws-1',
      workspaceSlug: 'ws',
      onCreateSession: onCreateSession as never,
      isReady: ready,
      children: null,
    }),
  })
  const { rerender } = render(providerElement(isReady))
  if (!isReady) {
    // L-C③: the SAME mounted provider flips to ready — the queued deep link
    // replays through the pending-navigation effect with its options intact.
    rerenderReadyRef = () => rerender(providerElement(true))
  }
  return store
}

function newSessionNav(nav: Record<string, unknown>): Record<string, unknown> {
  return { action: 'new-session', ...nav }
}

async function dispatchNav(nav: Record<string, unknown>, waitMs = 80): Promise<void> {
  const { act } = await import('@testing-library/react')
  await act(async () => {
    deepLinkNavListener?.(nav)
    await new Promise(resolve => setTimeout(resolve, waitMs))
  })
}

async function dispatchInAppRoute(route: string, waitMs = 80): Promise<void> {
  const { act } = await import('@testing-library/react')
  await act(async () => {
    navigate(route as never)
    await new Promise(resolve => setTimeout(resolve, waitMs))
  })
}

function createdPermissionMode(): unknown {
  expect(createSessionCalls).toHaveLength(1)
  return createSessionCalls[0]!.options.permissionMode
}

describe('external new-session links without a mode are capped at ask (POO-433 review fix 2)', () => {
  beforeEach(() => {
    const store = getDefaultStore()
    store.set(projectEmptyPrefillAtom, null)
    store.set(openTabsAtom, [])
    activeContextValue = {}
  })

  afterEach(() => {
    cleanup()
  })

  it('external + no mode + workspace default allow-all → permissionMode ask', async () => {
    mountProvider() // default mock: { permissionMode: 'allow-all' }

    await dispatchNav(newSessionNav({ actionParams: { input: 'hi' }, origin: 'external' }))

    expect(createdPermissionMode()).toBe('ask')
  })

  it('external + no mode + workspace default safe → permissionMode safe (own default kept)', async () => {
    mountProvider({ getWorkspaceSettings: async () => ({ permissionMode: 'safe' }) })

    await dispatchNav(newSessionNav({ actionParams: { input: 'hi' }, origin: 'external' }))

    expect(createdPermissionMode()).toBe('safe')
  })

  it('external + mode=yolo (unparseable) → same as no mode → ask', async () => {
    mountProvider()

    await dispatchNav(newSessionNav({ actionParams: { input: 'hi', mode: 'yolo' }, origin: 'external' }))

    expect(createdPermissionMode()).toBe('ask')
  })

  it('external + no mode + getWorkspaceSettings throws → ask (fail safe)', async () => {
    mountProvider({
      getWorkspaceSettings: mock(async () => { throw new Error('rpc down') }),
    })

    await dispatchNav(newSessionNav({ actionParams: { input: 'hi' }, origin: 'external' }))

    expect(createdPermissionMode()).toBe('ask')
  })

  it('external + explicit mode (wire shape mode=ask after main clamped allow-all) → ask, default not consulted', async () => {
    mountProvider({ getWorkspaceSettings: async () => ({ permissionMode: 'safe' }) })

    // What main actually sends for `?mode=allow-all` on an external source:
    // the URL was rewritten to mode=ask before the payload.
    await dispatchNav(newSessionNav({ actionParams: { input: 'hi', mode: 'ask' }, origin: 'external' }))

    expect(createdPermissionMode()).toBe('ask')
  })

  it('internal + no mode → permissionMode UNSET (resolution chain applies)', async () => {
    mountProvider() // default allow-all would be picked up if the chain ran unchecked

    await dispatchNav(newSessionNav({ actionParams: { input: 'hi' }, origin: 'internal' }))

    expect(createdPermissionMode()).toBeUndefined()
  })

  it('legacy payload WITHOUT an origin field → treated as external → ask', async () => {
    mountProvider()

    await dispatchNav(newSessionNav({ actionParams: { input: 'hi' } }))

    expect(createdPermissionMode()).toBe('ask')
  })

  it('in-app dispatch (navigate() without deeplinkOrigin) → permissionMode UNSET', async () => {
    mountProvider()

    await dispatchInAppRoute('action/new-session?input=hi')

    expect(createdPermissionMode()).toBeUndefined()
  })

  it('external + callbackId + NO mode → permissionMode ask AND the session ack (review L-C②)', async () => {
    mountProvider()

    await dispatchNav(newSessionNav({
      actionParams: { input: 'hi', callbackId: 'cb-12345678' },
      origin: 'external',
    }))

    // The clamp applies in the callbackId branch too…
    expect(createdPermissionMode()).toBe('ask')
    // …and the action still reports its session.
    expect(receipts).toEqual([{ callbackId: 'cb-12345678', sessionId: 'session-new' }])
  })

  it('set-mode via a clamped NAVIGATE payload lands setPermissionMode ask (POO-433 hotfix wiring)', async () => {
    mountProvider()

    // The LIVE OPEN_URL path (server-core) now clamps chat-content
    // set-mode links to mode=ask and tags origin before pushing — this is
    // the payload the renderer receives.
    await dispatchNav(newSessionNav({ action: 'set-mode', actionParams: { id: 'session-9', mode: 'ask' }, origin: 'external' }), 100)

    expect(createSessionCalls).toHaveLength(0)
    expect(sessionCommandCalls).toEqual([
      { sessionId: 'session-9', command: { type: 'setPermissionMode', mode: 'ask' } },
    ])
  })

  it('external + no mode arriving BEFORE the renderer is ready: the pending replay keeps the origin (review L-C③)', async () => {
    mountProvider({ isReady: false })

    await dispatchNav(newSessionNav({ actionParams: { input: 'hi' }, origin: 'external' }), 60)
    // Not ready yet — the deep link is QUEUED, nothing created.
    expect(createSessionCalls).toHaveLength(0)

    // The same mounted provider becomes ready; the queued entry replays.
    rerenderReadyRef!()
    await new Promise(resolve => setTimeout(resolve, 120))

    // If the replay dropped the origin, this would be undefined (no clamp) —
    // 'ask' proves the 'external' marker survived the pending round-trip.
    expect(createdPermissionMode()).toBe('ask')
  })
})
