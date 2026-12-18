/**
 * POO-416 C6-② — the NavigationContext provider VALUE identity (C2).
 *
 * The value object is memoized with every member in the dependency list:
 *   (a) a provider re-render caused by UNRELATED state must keep the value
 *       identity (`===`) so useNavigation() consumers skip re-rendering;
 *   (b) when a member truly changes (prop flip, navigation, sidebar update,
 *       focused-route atom), the value identity MUST change.
 *
 * goBack / goForward / updateRightSidebar / toggleRightSidebar are identity-
 * stable by construction (useCallback with empty/stable deps) — no driver can
 * change them, and none exists. Note: every ATOM the provider subscribes to
 * (sessionMetaMap, sources, skills, focused route …) flows into navigate's
 * dependency chain via sessionMetas/resolveAutoSelection, so a genuine atom
 * write legitimately moves the value identity — the "unrelated" case is the
 * parent re-render with unchanged inputs, which the first test pins. The
 * streaming hot path stays quiet because C1 skips the metadata write.
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/contexts/__tests__/navigation-context-value.identity.isolated.ts`
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement as h } from 'react'

if (typeof window === 'undefined') GlobalRegistrator.register()

// Harness boundaries: i18n keys, the session store, the product-space scope
// and toasts are irrelevant to the identity contract under test. `t` MUST be
// a stable reference — the real react-i18next memoizes it, and it feeds
// useCallback dependency arrays in the provider (an unstable mock t would
// fake instability the app does not have).
const stableTranslate = (key: string) => key
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: stableTranslate, i18n: { language: 'en' } }) }))
mock.module('@/hooks/useSession', () => ({ useSession: () => [{}, () => {}] }))
mock.module('@/context/ProductSpaceContext', () => ({ useOptionalProductSpaceContext: () => null }))
mock.module('sonner', () => ({ toast: { error: () => {}, success: () => {}, info: () => {} } }))
// The provider registers several window.electronAPI listeners (deep links…).
// Any on* accessor becomes a subscribe-and-immediately-clean-up stub.
window.electronAPI = new Proxy({}, {
  get: (_target, prop) => {
    if (typeof prop === 'string' && (prop.startsWith('on') || prop.startsWith('get'))) return () => () => {}
    return undefined
  },
}) as unknown as typeof window.electronAPI

const React = await import('react')
const { render, cleanup, act } = await import('@testing-library/react')
const { Provider: JotaiProvider, createStore } = await import('jotai')

const { NavigationProvider, useNavigation, routes } = await import('../NavigationContext')
const { updateFocusedPanelRouteAtom } = await import('@/atoms/panel-stack')

type NavigationValue = ReturnType<typeof useNavigation>

const noop = () => {}
const baseProviderProps = {
  workspaceId: 'ws-a' as string | null,
  workspaceSlug: null as string | null,
  onCreateSession: async () => { throw new Error('onCreateSession must not be called by this test') },
  isReady: true,
  isSessionsReady: true,
}

/** Every render of Probe records the context value it observed. */
const seen: NavigationValue[] = []
function Probe() {
  seen.push(useNavigation())
  return null
}

/** Fresh jotai store per test — atom state must not leak between tests. */
let activeStore: ReturnType<typeof createStore> = createStore()
function Host({ tick, store, ...providerProps }: { tick: number; store: ReturnType<typeof createStore> } & Record<string, unknown>) {
  void tick // unrelated state: forces Host/Provider re-renders with identical inputs
  // The spread is assembled per-call from baseProviderProps + overrides; the
  // runtime shape always satisfies NavigationProviderProps.
  return h(JotaiProvider, { store }, h(NavigationProvider, providerProps as never, h(Probe)))
}

function mount() {
  // happy-dom's history/location (and localStorage) survive across tests in
  // this file — the URL restore logic would otherwise resurrect the previous
  // test's ?route=/?sidebar= params on the fresh store.
  window.history.replaceState(null, '', window.location.pathname)
  window.localStorage.clear()
  seen.length = 0
  activeStore = createStore()
  const view = render(h(Host, { tick: 0, store: activeStore, ...baseProviderProps }))
  return view
}

async function settle() {
  // Let mount effects (URL reconcile, project landing invariant) finish so
  // the baseline is a settled value.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
}

function lastSeen(): NavigationValue {
  return seen[seen.length - 1]!
}

afterEach(() => {
  cleanup()
  seen.length = 0
})

describe('POO-416 C2 NavigationContext value identity', () => {
  it('re-renders from unrelated parent state keep the value identity (===)', async () => {
    const view = mount()
    await settle()
    const baseline = lastSeen()
    seen.length = 0

    for (let tick = 1; tick <= 5; tick++) {
      view.rerender(h(Host, { tick, store: activeStore, ...baseProviderProps }))
    }
    expect(seen.length).toBeGreaterThan(0)
    for (const value of seen) expect(value).toBe(baseline)
  })

  it('the isReady prop flipping changes the value identity', async () => {
    const view = mount()
    await settle()
    const before = lastSeen()
    seen.length = 0

    view.rerender(h(Host, { tick: 1, store: activeStore, ...baseProviderProps, isReady: false }))
    expect(lastSeen()).not.toBe(before)
  })

  it('a workspaceId change flips navigate-dependent members → new value identity', async () => {
    const view = mount()
    await settle()
    const before = lastSeen()
    const navigateBefore = before.navigate
    seen.length = 0

    view.rerender(h(Host, { tick: 1, store: activeStore, ...baseProviderProps, workspaceId: 'ws-b' }))
    const after = lastSeen()
    expect(after).not.toBe(before)
    expect(after.navigate).not.toBe(navigateBefore)
  })

  it('updating the right sidebar changes the value identity (navigationState member)', async () => {
    const view = mount()
    await settle()
    const before = lastSeen()
    seen.length = 0

    await act(async () => { before.updateRightSidebar({ type: 'history' }) })
    await settle()

    expect(seen.length).toBeGreaterThan(0)
    expect(lastSeen()).not.toBe(before)
    expect(lastSeen().navigationState).not.toBe(before.navigationState)
  })

  it('a focusedPanelRouteAtom update changes the value identity', async () => {
    const view = mount()
    await settle()
    const before = lastSeen()
    seen.length = 0

    await act(async () => {
      // The mount-time landing already focused allSessions; a DIFFERENT route
      // makes the focused-route change observable.
      activeStore.set(updateFocusedPanelRouteAtom, routes.view.sources())
    })
    await settle()

    expect(seen.length).toBeGreaterThan(0)
    expect(lastSeen()).not.toBe(before)
    expect(lastSeen().navigationState).not.toBe(before.navigationState)
    // navigateToSource / navigateToSession read navigationState — they move too.
    expect(lastSeen().navigateToSource).not.toBe(before.navigateToSource)
    expect(lastSeen().navigateToSession).not.toBe(before.navigateToSession)
  })

  it('a real navigation flips canGoBack → new value identity', async () => {
    const view = mount()
    await settle()
    const before = lastSeen()
    expect(before.canGoBack).toBe(false)
    seen.length = 0

    // A real navigation to a route OTHER than the mount-time landing route.
    await act(async () => { await before.navigate(routes.view.sources()) })
    await settle()

    expect(seen.length).toBeGreaterThan(0)
    expect(lastSeen()).not.toBe(before)
    expect(lastSeen().canGoBack).toBe(true)
  })
})
