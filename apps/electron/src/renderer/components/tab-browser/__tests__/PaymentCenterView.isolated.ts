/** POO-259 U5: PaymentCenterView controller behavior on an isolated mount —
 * fake electronAPI + mocked shell/theme/space contexts (harness pattern from
 * TopBar.product-space-menu.isolated.ts). Covers: no guest before first
 * activation; activation = theme cookie write + entry resolution + webview
 * mount (right partition/src); expired probes trigger exactly ONE budgeted
 * renewal and persistent expiry never loops; first ok closes the overlay;
 * theme flip = setTheme + reload; leaving reports onPaymentCenterLeft once
 * per activation while a background close stays silent; the reload control
 * refills the renewal budget, the stop control stops instead of
 * reload-and-refill, a resolving control click never double-mints, a
 * main-frame did-fail-load routes to the error placeholder while a
 * cancelled (-3) load does not, a gate-blocked attach fails via the
 * injected-clock did-attach watchdog; the handoff ticket never reaches
 * localStorage or the tab model. The real probe/budget logic from
 * lib/payment-center-session drives the guest `<webview>` stub. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { PAYMENT_CENTER_TAB_ID, type TabInstance } from '../../../../shared/tab-browser-types'
import type { PaymentCenterTimerPort } from '../../../lib/payment-center-session'

// Bun's native timers must be captured BEFORE GlobalRegistrator: happy-dom's
// setTimeout fires the probe schedule's 0ms sample ~1s late under bun, which
// races RTL waitFor's 1s timeout. Both the view's probe schedule and RTL's
// polls resolve bare `setTimeout` at call time, so restoring the natives
// globally puts every timer back on the real clock.
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis)
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis)

GlobalRegistrator.register()
globalThis.setTimeout = nativeSetTimeout as unknown as typeof setTimeout
globalThis.clearTimeout = nativeClearTimeout as unknown as typeof clearTimeout
setupI18n()

const PARTITION = 'persist:payment-center-testscope'
// POO-281: the bare payment home `/pay/<psid>` is what Main's
// resolvePaymentCenterEntry returns for the direct mode now.
const DIRECT_URL = 'https://admin.example.com/pay/ps-1'
const TICKET = 'A'.repeat(43)
const HANDOFF_URL = `https://admin.example.com/pay/handoff#ticket=${TICKET}`

// Mutable fixture state, reset per test.
let isDark = false
let themeWrites: ('dark' | 'light')[]
let resolveEntryImpl!: () => Promise<{ mode: 'direct', url: string } | { mode: 'handoff' }>
let resolveCalls: number
let handoffImpl!: () => Promise<unknown>
let handoffCalls: number
let tabInfoWrites: Record<string, unknown>[]
let leftCalls: number
let toastErrors: number
let probeAnswer: unknown
let latestControls: { reloadOrStop: () => void } | null

const liveSpace = {
  accountId: 'account-a',
  activeProductSpaceId: 'ps-1',
  activeProductSpace: { kind: 'personal' as const },
  contextVersion: 1,
  pendingSwitch: null,
}

mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => ({ isDark, resolvedMode: isDark ? 'dark' : 'light' }),
}))
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({
    onPaymentCenterLeft: () => { leftCalls += 1 },
  }),
}))
mock.module('@/context/ProductSpaceContext', () => ({
  useOptionalProductSpaceContext: () => liveSpace,
}))
mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    paymentCenterPartition: PARTITION,
    updateTabInfo: (update: Record<string, unknown>) => { tabInfoWrites.push(update) },
    registerWebAppNavigation: (_tabId: string, controls: { reloadOrStop: () => void } | null) => {
      if (controls) latestControls = controls
    },
  }),
}))
mock.module('sonner', () => ({
  toast: {
    error: () => { toastErrors += 1 },
    success: () => {},
    info: () => {},
  },
}))
mock.module('@/components/ui/client-workbench', () => ({
  clientWorkbenchButtonClassName: 'test-payment-retry-button',
}))

const { render, screen, cleanup, act, waitFor } = await import('@testing-library/react')
const { PaymentCenterView } = await import('../PaymentCenterView')

const paymentTab: TabInstance = {
  id: PAYMENT_CENTER_TAB_ID,
  appId: PAYMENT_CENTER_TAB_ID,
  type: 'webapp',
  title: '积分与用量',
  isLoading: false,
  paymentCenter: { accountId: 'account-a', productSpaceId: 'ps-1' },
}

function paymentTabWith(isLoading: boolean): TabInstance {
  return { ...paymentTab, isLoading }
}

/** Guest probe answers. */
const okConsumption = { expired: false, path: '/pay/ps-1', hash: '' }
const expiredGuest = { expired: true, path: '/pay/ps-1', hash: '' }
const expiredOnHandoff = { expired: true, path: '/pay/handoff', hash: '' }
const handoffWithTicket = { expired: false, path: '/pay/handoff', hash: `#ticket=${TICKET}` }
const bareHandoff = { expired: false, path: '/pay/handoff', hash: '' }

function tree(active: boolean, tab: TabInstance = paymentTab, timerPort?: PaymentCenterTimerPort) {
  return createElement(I18nextProvider, { i18n }, createElement(PaymentCenterView, { tab, active, timerPort }))
}

/** Controllable clock for the attach-watchdog tests (same shape as the lib
 * tests' manualTimers): the watchdog is armed with the injected port, so
 * virtual time decides when it fires. */
function manualClock(startAt = 10_000) {
  let now = startAt
  let seq = 0
  const pending = new Map<number, { at: number; handler: () => void }>()
  const port: PaymentCenterTimerPort = {
    setTimer(handler, timeoutMs) {
      const id = ++seq
      pending.set(id, { at: now + timeoutMs, handler })
      return id
    },
    clearTimer(handle) {
      pending.delete(handle as number)
    },
    now: () => now,
  }
  return {
    port,
    advance(ms: number) {
      now += ms
      const due = [...pending.entries()].filter(([, timer]) => timer.at <= now)
      for (const [id, timer] of due) {
        pending.delete(id)
        timer.handler()
      }
    },
  }
}

function guestOf(container: HTMLElement): HTMLElement | null {
  return container.querySelector('webview')
}

/** Installs the probe/exec surface on the (happy-dom) webview stub. */
function wireGuest(container: HTMLElement): HTMLElement {
  const guest = guestOf(container)
  if (!guest) throw new Error('no webview mounted')
  const holder = guest as unknown as Record<string, unknown>
  holder.executeJavaScript = async () => (typeof probeAnswer === 'function' ? probeAnswer() : probeAnswer)
  return guest
}

async function fireGuest(guest: HTMLElement, type: string) {
  await act(async () => {
    guest.dispatchEvent(new Event(type))
  })
}

/** Flushes pending passive effects: the guest <webview> (and its listeners)
 * may become visible in the DOM one tick before React runs the wiring
 * effect, so every guest lookup is followed by a flush. */
async function flushEffects() {
  await act(async () => {})
}

/** Resolves once the container's guest has its listeners flush-completed. */
async function awaitWiredGuest(container: HTMLElement): Promise<HTMLElement> {
  await waitFor(() => expect(guestOf(container)).not.toBeNull(), PATIENT)
  await flushEffects()
  return wireGuest(container)
}

async function settle(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

/**
 * bun+happy-dom intermittently stalls the probe chain (~1s bursts)
 * between the stubbed executeJavaScript resolution and React's
 * re-render. The assertions are exact; only the harness patience is
 * environment-dependent, so every probe-driven wait gets a generous
 * ceiling instead of the 1s default.
 */
const PATIENT = { timeout: 10_000, interval: 50 } as const

function resetFixtures() {
  isDark = false
  themeWrites = []
  resolveCalls = 0
  handoffCalls = 0
  tabInfoWrites = []
  leftCalls = 0
  toastErrors = 0
  probeAnswer = okConsumption
  latestControls = null
  resolveEntryImpl = async () => {
    resolveCalls += 1
    return { mode: 'direct' as const, url: DIRECT_URL }
  }
  handoffImpl = async () => {
    handoffCalls += 1
    return { success: true, accountId: 'account-a', productSpaceId: 'ps-1', url: HANDOFF_URL }
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      paymentCenterSetTheme: async (theme: 'dark' | 'light') => { themeWrites.push(theme) },
      paymentCenterResolveEntry: () => resolveEntryImpl(),
      adminPaymentHandoff: async () => handoffImpl(),
      openUrl: async () => {},
    },
  })
  localStorage.clear()
}

beforeEach(() => {
  resetFixtures()
  void i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

describe('PaymentCenterView', () => {
  it('mounts only a placeholder before first activation — no guest, no calls', async () => {
    const view = render(tree(false))
    expect(guestOf(view.container)).toBeNull()
    expect(screen.queryByTestId('payment-center-overlay')).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('加载中')
    await settle(30)
    expect(resolveCalls).toBe(0)
    expect(themeWrites).toEqual([])
    expect(tabInfoWrites).toEqual([])
  })

  it('first activation writes the theme, resolves the entry and mounts the guest', async () => {
    const view = render(tree(false))
    view.rerender(tree(true))
    await waitFor(() => expect(guestOf(view.container)).not.toBeNull(), PATIENT)
    const guest = guestOf(view.container)!
    expect(themeWrites).toEqual(['light'])
    expect(resolveCalls).toBe(1)
    expect(guest.getAttribute('partition')).toBe(PARTITION)
    expect(guest.getAttribute('src')).toBe(DIRECT_URL)
    expect(guest.getAttribute('webpreferences')).toBe('contextIsolation=yes,nodeIntegration=no,sandbox=yes')
    // POO-326 裁决2: the PAYMENT webview stays WITHOUT allowpopups — its
    // popups keep the shipped layer-disabled behavior.
    expect(guest.hasAttribute('allowpopups')).toBe(false)
    // Overlay is up until the first ok.
    expect(screen.getByTestId('payment-center-overlay')).not.toBeNull()
    // Activation alone must not mint a ticket for a direct entry.
    expect(handoffCalls).toBe(0)
  })

  it('handoff mode mounts the ticketed handoff URL and never persists the ticket', async () => {
    resolveEntryImpl = async () => {
      resolveCalls += 1
      return { mode: 'handoff' as const }
    }
    const view = render(tree(true))
    await waitFor(() => expect(guestOf(view.container)).not.toBeNull(), PATIENT)
    expect(guestOf(view.container)!.getAttribute('src')).toBe(HANDOFF_URL)
    expect(handoffCalls).toBe(1)
    // The ticket stays in component state only.
    expect(localStorage.length).toBe(0)
    expect(JSON.stringify(tabInfoWrites)).not.toContain(TICKET)
    expect(JSON.stringify(sessionStorage.length)).not.toContain(TICKET)
  })

  it('first ok closes the overlay and mirrors page title/favicon into the tab', async () => {
    const view = render(tree(true))
    const guest = await awaitWiredGuest(view.container)
    // (event payloads ride the Event object, same as WebAppView reads them)
    const titleEvent = Object.assign(new Event('page-title-updated'), { title: '积分与用量' })
    await act(async () => { guest.dispatchEvent(titleEvent) })
    const faviconEvent = Object.assign(new Event('page-favicon-updated'), { favicons: ['https://admin.example.com/icon.svg'] })
    await act(async () => { guest.dispatchEvent(faviconEvent) })
    await fireGuest(guest, 'did-stop-loading')
    await waitFor(() => expect(screen.queryByTestId('payment-center-overlay')).toBeNull(), PATIENT)
    expect(tabInfoWrites.some((write) => write.id === PAYMENT_CENTER_TAB_ID && write.title === '积分与用量')).toBe(true)
    expect(tabInfoWrites.some((write) => write.id === PAYMENT_CENTER_TAB_ID && write.favicon === 'https://admin.example.com/icon.svg')).toBe(true)
  })

  it('re-activation never re-arms the overlay (r2 review 必修: payment keeps the POO-259 behavior)', async () => {
    // The overlay segment re-arm POO-326 added is the ADMIN kinds' renewal
    // need only. The reviewer measured the payment kind against the old
    // component: on a second activation segment the shipped behavior leaves
    // the overlay lifted — both while the probe has not answered yet and
    // after an expired probe whose renewal fails (the toast owns the
    // failure; the login card stays visible). This test locks that old
    // behavior against the re-cover regression.
    const view = render(tree(true))
    const guest = await awaitWiredGuest(view.container)
    await fireGuest(guest, 'did-stop-loading')
    await waitFor(() => expect(screen.queryByTestId('payment-center-overlay')).toBeNull(), PATIENT)
    // Second activation segment: an expired guest whose renewal fails must
    // stay UNCOVERED (probe unanswered / renewal failed ⇒ old false).
    view.rerender(tree(false))
    probeAnswer = expiredGuest
    resolveEntryImpl = async () => {
      resolveCalls += 1
      throw new Error('renewal failed')
    }
    view.rerender(tree(true))
    await settle(1250) // 0/300/1000ms samples all answer expired+failed
    expect(resolveCalls).toBe(2) // the renewal attempt actually ran
    expect(toastErrors).toBe(1)
    expect(screen.queryByTestId('payment-center-overlay')).toBeNull()
  })

  it('expired probe renews exactly once and persistent expiry never loops', async () => {
    resolveEntryImpl = async () => {
      resolveCalls += 1
      return { mode: 'handoff' as const }
    }
    probeAnswer = expiredOnHandoff
    const view = render(tree(true))
    // Bootstrap already consumed one handoff ticket; the guest lands on the
    // (stubbed) handoff page whose login card reports expired.
    let guest = await awaitWiredGuest(view.container)
    expect(handoffCalls).toBe(1)
    await fireGuest(guest, 'did-stop-loading')
    await waitFor(() => expect(handoffCalls).toBe(2), PATIENT)
    await waitFor(() => {
      const remounted = guestOf(view.container)
      expect(remounted).not.toBeNull()
      expect(remounted).not.toBe(guest)
      expect(remounted!.getAttribute('src')).toBe(HANDOFF_URL)
    }, PATIENT)
    guest = await awaitWiredGuest(view.container)
    // Every later probe (0/300/1000ms samples, navigations) must be denied.
    await fireGuest(guest, 'did-stop-loading')
    await settle(1250)
    expect(handoffCalls).toBe(2)
    await fireGuest(guest, 'did-navigate')
    await fireGuest(guest, 'did-navigate-in-page')
    await settle(50)
    expect(handoffCalls).toBe(2)
    // Still no ok → the overlay stays and the stop state holds.
    expect(screen.getByTestId('payment-center-overlay')).not.toBeNull()
  })

  it('handoff-page ok probes never refill the budget: persistent expiry stays at exactly one renewal', async () => {
    resolveEntryImpl = async () => {
      resolveCalls += 1
      return { mode: 'handoff' as const }
    }
    // Review P1, real-chain reproduction: the handoff page answers `ok`
    // (it never carries the expired marker) while the landed consumption
    // page answers `expired` — only the per-segment bound can stop the loop.
    probeAnswer = bareHandoff
    const view = render(tree(true))
    let guest = await awaitWiredGuest(view.container)
    expect(handoffCalls).toBe(1)
    await fireGuest(guest, 'did-stop-loading')
    await settle(1250) // 0/300/1000ms samples — all ok on the handoff page
    expect(resolveCalls).toBe(1) // ok on /pay/handoff must not refill anything

    // Navigate to the consumption page: expired → exactly ONE renewal.
    probeAnswer = expiredGuest
    await fireGuest(guest, 'did-navigate')
    await waitFor(() => expect(resolveCalls).toBe(2), PATIENT)
    guest = await awaitWiredGuest(view.container)

    // The renewal lands on the handoff page (ok again), then on the
    // still-expired consumption page: ≥3.2s and every later probe must stay
    // denied — the segment's single renewal is spent.
    probeAnswer = bareHandoff
    await fireGuest(guest, 'did-stop-loading')
    probeAnswer = expiredGuest
    await fireGuest(guest, 'did-navigate')
    await settle(3300)
    await fireGuest(guest, 'did-navigate-in-page')
    await fireGuest(guest, 'did-stop-loading')
    await settle(1250)
    expect(resolveCalls).toBe(2) // initial + exactly one renewal
    expect(handoffCalls).toBe(2)
  }, 20_000) // the required ≥3.2s real-time advance exceeds bun's 5s default

  it('did-navigate-in-page fragment erase before a landing is not a bounce-back', async () => {
    // U1 spike: the handoff page's own replaceState erases the fragment and
    // fires did-navigate-in-page — before any real landing that must NOT
    // count as "back on bare /pay/handoff".
    probeAnswer = handoffWithTicket
    const view = render(tree(true))
    const guest = await awaitWiredGuest(view.container)
    await fireGuest(guest, 'did-stop-loading')
    // bun+happy-dom occasionally stalls the probe chain ~1s; the assertion is
    // the overlay must go, only the patience is environment-dependent.
    await waitFor(() => expect(screen.queryByTestId('payment-center-overlay')).toBeNull(), PATIENT)
    probeAnswer = bareHandoff
    await fireGuest(guest, 'did-navigate-in-page')
    await settle(1150)
    expect(resolveCalls).toBe(1) // no renewal
    expect(guestOf(view.container)).toBe(guest)
    // After a REAL landing the same bare handoff IS an expiry → one renewal.
    probeAnswer = okConsumption
    await fireGuest(guest, 'did-navigate')
    await settle(30)
    probeAnswer = bareHandoff
    await fireGuest(guest, 'did-navigate-in-page')
    await waitFor(() => expect(resolveCalls).toBe(2), PATIENT)
  })

  it('theme flip rewrites the theme cookie and reloads the live guest', async () => {
    const view = render(tree(true))
    const guest = await awaitWiredGuest(view.container)
    await fireGuest(guest, 'did-stop-loading')
    await waitFor(() => expect(screen.queryByTestId('payment-center-overlay')).toBeNull(), PATIENT)
    const reloadCalls: number[] = []
    ;(guest as unknown as Record<string, unknown>).reload = () => { reloadCalls.push(1) }
    expect(themeWrites).toEqual(['light'])
    isDark = true
    view.rerender(tree(true))
    await waitFor(() => expect(themeWrites).toEqual(['light', 'dark']), PATIENT)
    await waitFor(() => expect(reloadCalls.length).toBe(1), PATIENT)
  })

  it('leaving fires onPaymentCenterLeft exactly once per activation', async () => {
    const view = render(tree(true))
    await awaitWiredGuest(view.container)
    expect(leftCalls).toBe(0)
    view.rerender(tree(false))
    await waitFor(() => expect(leftCalls).toBe(1), PATIENT)
    view.rerender(tree(true))
    view.rerender(tree(false))
    await waitFor(() => expect(leftCalls).toBe(2), PATIENT)
    // Unmount while inactive: a background close must NOT fire again.
    view.unmount()
    expect(leftCalls).toBe(2)
  })

  it('unmount while active reports the leave; background close never does', async () => {
    const view = render(tree(false))
    await settle(20)
    view.unmount()
    expect(leftCalls).toBe(0)
    const second = render(tree(true))
    await awaitWiredGuest(second.container)
    second.unmount()
    expect(leftCalls).toBe(1)
  })

  it('the reload control refills the renewal budget', async () => {
    probeAnswer = expiredGuest
    const view = render(tree(true))
    // Bootstrap: direct entry (resolveCalls=1). Expired → renewal (2).
    let guest = await awaitWiredGuest(view.container)
    await fireGuest(guest, 'did-stop-loading')
    await waitFor(() => expect(resolveCalls).toBe(2), PATIENT)
    // Still expired → denied.
    guest = await awaitWiredGuest(view.container)
    await fireGuest(guest, 'did-stop-loading')
    await settle(1150)
    expect(resolveCalls).toBe(2)
    // Manual reload refills the budget → the next expiry renews again.
    expect(latestControls).not.toBeNull()
    await act(async () => { latestControls!.reloadOrStop() })
    await fireGuest(guest, 'did-stop-loading')
    await waitFor(() => expect(resolveCalls).toBe(3), PATIENT)
  })

  it('the control stops a LOADING tab instead of reload-and-refill', async () => {
    probeAnswer = expiredGuest
    const view = render(tree(true, paymentTabWith(true)))
    let guest = await awaitWiredGuest(view.container)
    await fireGuest(guest, 'did-stop-loading')
    await waitFor(() => expect(resolveCalls).toBe(2), PATIENT) // initial + one renewal
    guest = await awaitWiredGuest(view.container)
    await fireGuest(guest, 'did-stop-loading')
    await settle(1150)
    expect(resolveCalls).toBe(2) // persistent expiry, segment bound denies

    // While isLoading the control is the X: stop — never reload (a reload
    // would refill the budget and re-arm the renewal).
    const reloadCalls: number[] = []
    const stopCalls: number[] = []
    const stubbed = guest as unknown as Record<string, unknown>
    stubbed.reload = () => { reloadCalls.push(1) }
    stubbed.stop = () => { stopCalls.push(1) }
    await act(async () => { latestControls!.reloadOrStop() })
    expect(stopCalls).toHaveLength(1)
    expect(reloadCalls).toHaveLength(0)
    // Probes after the stop stay denied — stopping did NOT refill the budget.
    await fireGuest(guest, 'did-stop-loading')
    await settle(50)
    expect(resolveCalls).toBe(2)

    // Real Electron: the stop CANCELS the streaming main-frame load, which
    // surfaces as did-fail-load {errorCode: -3} followed by
    // did-stop-loading. The cancel must NOT fail the tab (denied-renewal
    // toasts from the earlier probes may already exist — none may be ADDED).
    const toastsBeforeCancel = toastErrors
    await act(async () => {
      guest.dispatchEvent(Object.assign(new Event('did-fail-load'), { isMainFrame: true, errorCode: -3 }))
    })
    await settle(50)
    expect(screen.queryByTestId('payment-center-retry')).toBeNull()
    expect(guestOf(view.container)).not.toBeNull()
    expect(toastErrors).toBe(toastsBeforeCancel)
    await fireGuest(guest, 'did-stop-loading')
    await settle(50)
    expect(screen.queryByTestId('payment-center-retry')).toBeNull()
    expect(guestOf(view.container)).not.toBeNull()

    // Loading finished → the same control reloads and refills the budget.
    view.rerender(tree(true, paymentTabWith(false)))
    await act(async () => { latestControls!.reloadOrStop() })
    expect(reloadCalls).toHaveLength(1)
    expect(stopCalls).toHaveLength(1)
    await fireGuest(guest, 'did-stop-loading')
    await waitFor(() => expect(resolveCalls).toBe(3), PATIENT)
  })

  it('a control click while the bootstrap is resolving never mints a second ticket', async () => {
    let releaseResolve!: () => void
    const gate = new Promise<void>((resolve) => { releaseResolve = resolve })
    resolveEntryImpl = async () => {
      resolveCalls += 1
      await gate
      return { mode: 'direct' as const, url: DIRECT_URL }
    }
    const view = render(tree(true))
    await settle(50)
    expect(resolveCalls).toBe(1) // bootstrap resolution in flight
    // No guest yet + resolving: the reload/stop control must not race the
    // in-flight bootstrap with a second resolution.
    await act(async () => { latestControls!.reloadOrStop() })
    await settle(50)
    expect(resolveCalls).toBe(1)
    releaseResolve()
    await waitFor(() => expect(guestOf(view.container)).not.toBeNull(), PATIENT)
    expect(resolveCalls).toBe(1)
  })

  it('main-frame did-fail-load routes to the error placeholder; cancelled (-3) and subframe failures do not', async () => {
    const view = render(tree(true))
    const guest = await awaitWiredGuest(view.container)
    // A subframe failure is the page's own business — the tab stays up.
    await act(async () => {
      guest.dispatchEvent(Object.assign(new Event('did-fail-load'), { isMainFrame: false, errorCode: -105 }))
    })
    await settle(50)
    expect(screen.queryByTestId('payment-center-retry')).toBeNull()
    expect(guestOf(view.container)).not.toBeNull()
    // A CANCELLED main-frame load (real Electron fires did-fail-load with
    // ERR_ABORTED after window.stop(), a theme reload or a remount) is not a
    // failure: no error state, no toast, the guest stays up.
    await act(async () => {
      guest.dispatchEvent(Object.assign(new Event('did-fail-load'), { isMainFrame: true, errorCode: -3 }))
    })
    await settle(50)
    expect(screen.queryByTestId('payment-center-retry')).toBeNull()
    expect(guestOf(view.container)).not.toBeNull()
    expect(toastErrors).toBe(0)
    // A REAL main-frame failure (network broke): error placeholder + retry,
    // and no extra ticket minted by the failure itself.
    await act(async () => {
      guest.dispatchEvent(Object.assign(new Event('did-fail-load'), { isMainFrame: true, errorCode: -105 }))
    })
    await waitFor(() => expect(screen.getByTestId('payment-center-retry')).not.toBeNull(), PATIENT)
    expect(toastErrors).toBe(1)
    expect(resolveCalls).toBe(1)
  })

  it('a gate-blocked attach (no did-attach ever) fails via the watchdog after 10s', async () => {
    const clock = manualClock()
    const view = render(tree(true, paymentTab, clock.port))
    const guest = await awaitWiredGuest(view.container)
    // The gate preventDefaults will-attach-webview: NO event arrives at all
    // (no did-attach, no did-fail-load, no did-stop-loading) — the overlay
    // would show 加载中 forever without the watchdog.
    expect(screen.queryByTestId('payment-center-retry')).toBeNull()
    await act(async () => { clock.advance(9999) })
    expect(screen.queryByTestId('payment-center-retry')).toBeNull()
    // 10s since the element mounted: the watchdog routes to the failure path.
    await act(async () => { clock.advance(1) })
    await waitFor(() => expect(screen.getByTestId('payment-center-retry')).not.toBeNull(), PATIENT)
    expect(toastErrors).toBe(1)
    // The dead guest element is gone (error placeholder replaced it).
    expect(guestOf(view.container)).toBeNull()
  })

  it('did-attach clears the watchdog — a normally attached guest never hits it', async () => {
    const clock = manualClock()
    const view = render(tree(true, paymentTab, clock.port))
    const guest = await awaitWiredGuest(view.container)
    await act(async () => { guest.dispatchEvent(new Event('did-attach')) })
    // Far past the watchdog window: still no error, guest stays mounted.
    await act(async () => { clock.advance(60_000) })
    await settle(50)
    expect(screen.queryByTestId('payment-center-retry')).toBeNull()
    expect(guestOf(view.container)).not.toBeNull()
    expect(toastErrors).toBe(0)
  })
})
