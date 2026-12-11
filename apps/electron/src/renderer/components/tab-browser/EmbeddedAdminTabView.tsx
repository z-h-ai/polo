/**
 * POO-326 U5: the embedded console tab controller, generalized from the
 * POO-259 payment view into one kind-driven component with a per-kind config
 * table. This first step is a PURE MOVE: the only kind is `payment`, the
 * behavior is byte-for-byte the old PaymentCenterView behavior (same probe
 * schedule, renewal budget, fencing, events, testids), and no admin-console
 * kind is mounted anywhere yet — TabContent still gates on `tab.paymentCenter`
 * exactly as before.
 *
 * State machine (unchanged from plan「PaymentCenterView 状态机」): the view
 * mounts as a plain loading placeholder. On FIRST activation — and only while
 * the live scope still matches `tab.paymentCenter` — it mirrors the renderer
 * theme into the `polo_theme` cookie (`paymentCenterSetTheme`), resolves the
 * entry (`paymentCenterResolveEntry`; `direct` uses Main's URL, `handoff`
 * mints a fresh ticket through `adminPaymentHandoff` with the same
 * account/space consistency checks `useAdminPaymentHandoff` applies) and
 * mounts the guest webview. The handoff URL (with its `#ticket` fragment)
 * lives ONLY in this component's state — never in an atom, never in
 * localStorage, never logged.
 *
 * After every load the session is probed (`lib/payment-center-session`):
 * `ok` closes the overlay — and refills the renewal budget only on a REAL
 * landing (never on the handoff page, which probes `ok` while still
 * expired); `expired` triggers at most ONE budgeted renewal per activation
 * segment (fresh entry + remount via `key` — never a src swap on an
 * attached webview); `unknown` (probe threw mid-navigation) does nothing. A
 * cancelled load (did-fail-load with ERR_ABORTED, e.g. after the X control)
 * and subframe failures are ignored; a guest that never attaches (Main
 * gate-blocked attach fires no event) fails via a 10s did-attach watchdog.
 * Theme flips rewrite the cookie and reload the guest. Leaving the tab
 * (deactivation or unmount-while-active) reports back through
 * `onPaymentCenterLeft` exactly once per activation; a background close is
 * silent.
 */
import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { useOptionalTheme } from '@/context/ThemeContext'
import { useTabShell, type WebAppNavigationControls } from '@/context/TabShellContext'
import { clientWorkbenchButtonClassName } from '@/components/ui/client-workbench'
import {
  PAYMENT_CENTER_HANDOFF_PATH,
  PAYMENT_CENTER_PROBE_SCRIPT,
  PaymentCenterProbeSchedule,
  PaymentCenterRenewBudget,
  classifyPaymentCenterProbe,
  parsePaymentCenterProbeSnapshot,
  realPaymentCenterTimerPort,
  type PaymentCenterProbeSnapshot,
  type PaymentCenterTimerPort,
} from '@/lib/payment-center-session'
import { adminConsoleSideForKind, type AdminConsoleTabKind } from '../../../shared/tab-browser-types'
import type { TabInstance } from '../../../shared/tab-browser-types'

/** How long a mounted guest element may stay un-attached before the view
 * fails (R2 review): a gate-blocked attach fires NO event at all. */
const PAYMENT_CENTER_ATTACH_WATCHDOG_MS = 10_000

export interface EmbeddedAdminTabViewProps {
  tab: TabInstance
  active: boolean
  /**
   * Injectable clock for the attach watchdog: production omits it (real
   * timers); tests pass a manual port and advance virtual time.
   */
  timerPort?: PaymentCenterTimerPort
}

/**
 * POO-326 U5: per-kind configuration. The payment kind drives the moved
 * POO-259 state machine. The three admin-console kinds are the BASE only:
 * this unit ships no visible entry and no entry resolution — an admin tab
 * renders its partition-aware placeholder, the guest mount (handoff ticket,
 * probe, renewal) and the per-kind flows arrive with the later POO-326
 * units. Only the user-visible seams (copy keys, testids) are configured
 * per kind.
 */
interface EmbeddedTabKindConfig {
  kind: 'payment' | AdminConsoleTabKind
  /** Loading overlay testid (e2e + isolated tests assert on it). */
  overlayTestId: string
  /** Copy key for resolve/renewal failures and the error placeholder. */
  errorCopyKey: string
  /** Retry button testid on the error placeholder. */
  retryTestId: string
}

const EMBEDDED_TAB_KINDS: Record<'payment' | AdminConsoleTabKind, EmbeddedTabKindConfig> = {
  payment: {
    kind: 'payment',
    overlayTestId: 'payment-center-overlay',
    errorCopyKey: 'topbar.account.paymentError',
    retryTestId: 'payment-center-retry',
  },
  'enterprise-console': {
    kind: 'enterprise-console',
    overlayTestId: 'admin-console-overlay',
    errorCopyKey: 'common.error',
    retryTestId: 'admin-console-retry',
  },
  'creator-center': {
    kind: 'creator-center',
    overlayTestId: 'admin-console-overlay',
    errorCopyKey: 'common.error',
    retryTestId: 'admin-console-retry',
  },
  'create-enterprise': {
    kind: 'create-enterprise',
    overlayTestId: 'admin-console-overlay',
    errorCopyKey: 'common.error',
    retryTestId: 'admin-console-retry',
  },
}

/** The webview element surface this view needs (Electron `<webview>`). */
type PaymentWebviewElement = HTMLElement & {
  executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>
  canGoBack?: () => boolean
  canGoForward?: () => boolean
  goBack?: () => void
  goForward?: () => void
  reload?: () => void
  stop?: () => void
}

function readWebviewBoolean(webview: PaymentWebviewElement, method: 'canGoBack' | 'canGoForward'): boolean {
  try {
    return Boolean(webview[method]?.())
  } catch {
    return false
  }
}

function callWebviewMethod(webview: PaymentWebviewElement | null, method: 'goBack' | 'goForward' | 'reload' | 'stop') {
  try {
    webview?.[method]?.()
  } catch {
    // Electron webview methods can throw when the guest is not ready or was destroyed.
  }
}

/** The visible ProductSpace tuple, narrowed to what scope checks need. */
interface LiveScopeSnapshot {
  accountId: string
  activeProductSpaceId: string
  contextVersion: number
  pendingSwitch: unknown
}

type PaymentLoadPhase = 'idle' | 'resolving' | 'guest' | 'error'

export function EmbeddedAdminTabView({ tab, active, timerPort }: EmbeddedAdminTabViewProps): JSX.Element | null {
  const { t } = useTranslation()
  // `paymentCenterPartition` is derived by TabShell from the CURRENT scope;
  // null means the scope is incomplete and the guest must never mount.
  const { paymentCenterPartition, adminConsolePartitionScope, registerWebAppNavigation, updateTabInfo } = useTabShell()
  const onPaymentCenterLeft = useOptionalAppShellContext()?.onPaymentCenterLeft
  const isDark = useOptionalTheme()?.isDark ?? false
  const liveProductSpace = useOptionalProductSpaceContext()

  // POO-326 U5: the mounted kind comes from the tab model. An admin tab
  // mounts the guest on the partition derived from the LIVE scope account
  // for its kind's side — only while the tab's account still matches the
  // live scope (a drifted tab can never mount a guest that would pass the
  // Main gate, which re-derives the partition from its trusted account).
  // Unavailable → the placeholder below, never the generic webapp view.
  const config = tab.paymentCenter
    ? EMBEDDED_TAB_KINDS.payment
    : tab.adminConsole
      ? EMBEDDED_TAB_KINDS[tab.adminConsole.kind]
      : null
  // POO-326 review: only the payment kind keeps the legacy webview-tag
  // `new-window` → external-open wiring (POO-259 behavior, byte-identical).
  // Electron 39's webview tag no longer fires that event, and the Plan closes
  // the always-external rule for the background console kinds — their popups
  // are decided entirely by Main's setWindowOpenHandler (same-origin in-tab,
  // cross-origin external), so the registration is dead code there.
  const isPaymentView = config?.kind === 'payment'
  const adminPartition = tab.adminConsole && adminConsolePartitionScope
    && adminConsolePartitionScope.accountId === tab.adminConsole.accountId
    ? adminConsolePartitionScope[adminConsoleSideForKind(tab.adminConsole.kind)]
    : null
  const embeddedPartition = tab.paymentCenter
    ? paymentCenterPartition
    : adminPartition

  const webviewRef = useRef<PaymentWebviewElement | null>(null)
  const probeRef = useRef<() => void>(() => {})
  const budgetRef = useRef<PaymentCenterRenewBudget | null>(null)
  if (!budgetRef.current) budgetRef.current = new PaymentCenterRenewBudget()
  const scheduleRef = useRef<PaymentCenterProbeSchedule | null>(null)
  if (!scheduleRef.current) scheduleRef.current = new PaymentCenterProbeSchedule(() => probeRef.current())
  const watchdogTimers = timerPort ?? realPaymentCenterTimerPort
  const landedRef = useRef(false)
  const wasActiveRef = useRef(false)
  const bootstrapStartedRef = useRef(false)
  const lastThemeRef = useRef<'dark' | 'light' | null>(null)

  const [phase, setPhase] = useState<PaymentLoadPhase>('idle')
  // The entry URL (handoff ones carry the `#ticket`) lives ONLY here — never
  // in an atom, localStorage or the tab model.
  const [entryUrl, setEntryUrl] = useState<string | null>(null)
  const [loadKey, setLoadKey] = useState(0)
  const [overlaySeen, setOverlaySeen] = useState(false)
  const [canGoBack, setCanGoBack] = useState(false)
  const [canGoForward, setCanGoForward] = useState(false)

  // Live-scope mirror for mid-flight fencing (same pattern as
  // useAdminPaymentHandoff's visible-scope ref).
  const liveScopeRef = useRef<LiveScopeSnapshot | null>(null)
  useInsertionEffect(() => {
    liveScopeRef.current = liveProductSpace
      ? {
          accountId: liveProductSpace.accountId,
          activeProductSpaceId: liveProductSpace.activeProductSpaceId,
          contextVersion: liveProductSpace.contextVersion,
          pendingSwitch: liveProductSpace.pendingSwitch,
        }
      : null
  })
  const onLeftRef = useRef(onPaymentCenterLeft)
  useInsertionEffect(() => {
    onLeftRef.current = onPaymentCenterLeft
  })
  const isDarkRef = useRef(isDark)
  useInsertionEffect(() => {
    isDarkRef.current = isDark
  })

  // Scope fields as primitives: tab objects are replaced on every
  // updateTabInfo, and keying the callbacks on the OBJECT would renew their
  // identities per render — retriggering the activation effect (and its
  // budget refill) on unrelated title/favicon writes.
  const scopeAccountId = tab.paymentCenter?.accountId
  const scopeSpaceId = tab.paymentCenter?.productSpaceId

  /**
   * The live scope must still be the scope the tab was opened for. Without a
   * live ProductSpace context (isolated/minimal mounts) the TabShell-derived
   * partition is the scope-completeness signal on its own.
   */
  const liveScopeMatchesTab = useCallback(() => {
    if (!scopeAccountId || !scopeSpaceId) return false
    const live = liveScopeRef.current
    if (!live) return true
    if (live.pendingSwitch) return false
    return live.accountId === scopeAccountId && live.activeProductSpaceId === scopeSpaceId
  }, [scopeAccountId, scopeSpaceId])

  /** True when the live scope drifted away from the snapshot taken pre-await. */
  const liveScopeDrifted = useCallback((snapshot: LiveScopeSnapshot | null) => {
    if (!snapshot) return false
    const live = liveScopeRef.current
    if (!live || live.pendingSwitch) return true
    return live.accountId !== snapshot.accountId
      || live.activeProductSpaceId !== snapshot.activeProductSpaceId
      || live.contextVersion !== snapshot.contextVersion
  }, [])

  /** Resolve the entry URL: direct when the partition cookie is alive, else a fresh handoff ticket. */
  const mintEntryUrl = useCallback(async (): Promise<string> => {
    const scopeAtStart = liveScopeRef.current
    const entry = await window.electronAPI.paymentCenterResolveEntry()
    if (liveScopeDrifted(scopeAtStart)) throw new Error('PAYMENT_CENTER_SCOPE_CHANGED')
    if (entry.mode === 'direct') return entry.url
    // Handoff: the same account/space consistency fences useAdminPaymentHandoff applies.
    const result = await window.electronAPI.adminPaymentHandoff()
    if (liveScopeDrifted(scopeAtStart)) throw new Error('PAYMENT_CENTER_SCOPE_CHANGED')
    const live = liveScopeRef.current
    const expectedAccountId = live?.accountId ?? scopeAccountId
    const expectedSpaceId = live?.activeProductSpaceId ?? scopeSpaceId
    if (!result.success || !expectedAccountId || !expectedSpaceId
      || result.accountId !== expectedAccountId || result.productSpaceId !== expectedSpaceId) {
      throw new Error('PAYMENT_CENTER_HANDOFF_MISMATCH')
    }
    return result.url
  }, [liveScopeDrifted, scopeAccountId, scopeSpaceId])

  /** Entry resolution failed — surface once, keep the guest (if any) visible. */
  const fail = useCallback(() => {
    setPhase('error')
    toast.error(t(config?.errorCopyKey ?? 'topbar.account.paymentError'))
  }, [t, config])

  const startBootstrap = useCallback(() => {
    if (bootstrapStartedRef.current) return
    // POO-326 U5: admin console kinds have NO entry resolution yet (the
    // handoff RPC and visible entries are later units) — they stay in the
    // pre-entry state and never run the payment bootstrap.
    if (config?.kind !== 'payment') return
    // Scope gate: the partition derives from the live scope; a mismatch means
    // this tab instance belongs to another account/space — fail closed.
    if (!paymentCenterPartition || !liveScopeMatchesTab()) {
      fail()
      return
    }
    bootstrapStartedRef.current = true
    const theme = isDarkRef.current ? 'dark' : 'light'
    lastThemeRef.current = theme
    setPhase('resolving')
    void (async () => {
      try {
        await window.electronAPI.paymentCenterSetTheme(theme)
        const url = await mintEntryUrl()
        setEntryUrl(url)
        setPhase('guest')
      } catch {
        fail()
      }
    })()
  }, [config, fail, liveScopeMatchesTab, mintEntryUrl, paymentCenterPartition])

  const retry = useCallback(() => {
    // A bootstrap is already in flight (its entry resolution may be minting
    // a handoff ticket): a retry here would race it and mint a second
    // ticket — no-op while resolving.
    if (phase === 'resolving') return
    bootstrapStartedRef.current = false
    setPhase('idle')
    startBootstrap()
  }, [startBootstrap, phase])

  /** One budgeted renewal: fresh entry (new ticket for handoff), remount via key. */
  const attemptRenewal = useCallback(async () => {
    const budget = budgetRef.current!
    if (!budget.shouldRenew()) return
    const completed = await budget.run(async () => {
      const url = await mintEntryUrl()
      // A fresh guest must land again before the bare-handoff rule applies.
      landedRef.current = false
      setEntryUrl(url)
      setLoadKey((key) => key + 1)
      return true
    })
    if (completed) return
    // Failed renewal: tell the user once; the stop rule prevents any repeat
    // until the next activation or manual reload.
    toast.error(t(config?.errorCopyKey ?? 'topbar.account.paymentError'))
  }, [mintEntryUrl, t, config])

  const applyProbeSnapshot = useCallback((snapshot: PaymentCenterProbeSnapshot | null) => {
    const state = classifyPaymentCenterProbe(snapshot, landedRef.current)
    if (state === 'unknown') return // a thrown/unparseable probe never counts as expired
    if (state === 'ok') {
      // Only a landing on a real payment page arms the bare-handoff-expired
      // rule AND refills the renewal budget. The handoff page ITSELF erases
      // its #ticket fragment via history.replaceState (U1 spike) — that must
      // not look like a bounce-back — and it never carries the expired
      // marker, so it answers `ok` while the session may still be expired:
      // an `ok` from the handoff page closes the overlay but must never
      // refill the budget (bare handoff shares the path, so it is excluded
      // by the same check).
      if (snapshot && snapshot.path !== PAYMENT_CENTER_HANDOFF_PATH) {
        landedRef.current = true
        budgetRef.current!.reset()
      }
      setOverlaySeen(true)
      return
    }
    void attemptRenewal()
  }, [attemptRenewal])

  const runProbe = useCallback(async () => {
    const webview = webviewRef.current
    if (!webview?.executeJavaScript) return
    let raw: unknown
    try {
      raw = await webview.executeJavaScript(PAYMENT_CENTER_PROBE_SCRIPT)
    } catch {
      applyProbeSnapshot(null) // navigation in flight / guest torn down → unknown
      return
    }
    applyProbeSnapshot(parsePaymentCenterProbeSnapshot(raw))
  }, [applyProbeSnapshot])
  useInsertionEffect(() => {
    probeRef.current = () => void runProbe()
  })

  // Activation segment: fresh renewal budget, one probe (or the first boot).
  useEffect(() => {
    if (!active) return
    budgetRef.current!.beginSegment()
    const webview = webviewRef.current
    if (webview) {
      probeRef.current()
      return
    }
    startBootstrap()
  }, [active, startBootstrap])

  // Theme flip: rewrite the cookie, then reload the live guest (the bootstrap
  // already applied the theme active at first load).
  useEffect(() => {
    if (!bootstrapStartedRef.current) return
    const theme = isDark ? 'dark' : 'light'
    if (lastThemeRef.current === theme) return
    lastThemeRef.current = theme
    void (async () => {
      try {
        await window.electronAPI.paymentCenterSetTheme(theme)
      } catch {
        return
      }
      callWebviewMethod(webviewRef.current, 'reload')
    })()
  }, [isDark])

  // Leaving: deactivation or unmount-while-active reports exactly once per
  // activation; a background (inactive) close stays silent.
  useEffect(() => {
    if (active) {
      wasActiveRef.current = true
      return
    }
    if (wasActiveRef.current) {
      wasActiveRef.current = false
      onLeftRef.current?.()
    }
  }, [active])
  useEffect(() => () => {
    if (wasActiveRef.current) onLeftRef.current?.()
  }, [])

  // Guest event wiring — re-attached per mount (key remounts included).
  // The element that has actually attached (`did-attach`): a re-run of this
  // effect for an already-attached guest must not re-arm the watchdog below.
  const attachedGuestRef = useRef<PaymentWebviewElement | null>(null)
  useEffect(() => {
    const webview = webviewRef.current
    if (!webview) return

    let isDomReady = false
    const updateNavigationState = () => {
      if (!isDomReady) {
        setCanGoBack(false)
        setCanGoForward(false)
        return
      }
      setCanGoBack(readWebviewBoolean(webview, 'canGoBack'))
      setCanGoForward(readWebviewBoolean(webview, 'canGoForward'))
    }
    const domReady = () => {
      isDomReady = true
      updateNavigationState()
    }
    const startLoading = () => updateTabInfo({ id: tab.id, isLoading: true })
    const stopLoading = () => {
      updateTabInfo({ id: tab.id, isLoading: false })
      updateNavigationState()
      scheduleRef.current!.scheduleAfterStopLoading()
    }
    const navigated = () => {
      updateNavigationState()
      probeRef.current()
    }
    const titleUpdated = (event: Event) => {
      const title = (event as any).title as string | undefined
      if (title) updateTabInfo({ id: tab.id, title })
    }
    const faviconUpdated = (event: Event) => {
      const favicons = (event as any).favicons as string[] | undefined
      if (favicons?.[0]) updateTabInfo({ id: tab.id, favicon: favicons[0] })
    }
    const newWindow = (event: Event) => {
      event.preventDefault()
      const url = (event as any).url as string | undefined
      if (url) void window.electronAPI.openUrl(url)
    }
    // Main-frame load failure: route to the failure path — error placeholder
    // + retry. Subframe failures (`isMainFrame === false`) are the page's own
    // business. errorCode -3 (ERR_ABORTED) is NOT a failure: did-fail-load
    // also fires when a load is CANCELLED — window.stop() (the X control), a
    // theme reload, a key remount — so a cancelled main-frame load is ignored
    // and the view keeps its pre-load state (a later reload still works).
    // A gate-blocked attach fires NO event at all (see the watchdog below).
    const failLoad = (event: Event) => {
      if ((event as any).isMainFrame === false) return
      if ((event as any).errorCode === -3) return
      fail()
    }
    // R2 review: a gate-blocked attach (Main preventDefaults
    // will-attach-webview) creates NO guest — no did-fail-load, no
    // did-stop-loading ever fires and the overlay would show 加载中 forever.
    // Arm a watchdog per FRESH guest element; did-attach, unmount or a key
    // remount clears it.
    let attachWatchdog: unknown = null
    const clearAttachWatchdog = () => {
      if (attachWatchdog !== null) {
        watchdogTimers.clearTimer(attachWatchdog)
        attachWatchdog = null
      }
    }
    const guestAttached = () => {
      attachedGuestRef.current = webview
      clearAttachWatchdog()
    }
    if (attachedGuestRef.current !== webview) {
      attachWatchdog = watchdogTimers.setTimer(() => {
        attachWatchdog = null
        fail()
      }, PAYMENT_CENTER_ATTACH_WATCHDOG_MS)
    }

    webview.addEventListener('dom-ready', domReady)
    webview.addEventListener('did-start-loading', startLoading)
    webview.addEventListener('did-stop-loading', stopLoading)
    webview.addEventListener('did-navigate', navigated)
    webview.addEventListener('did-navigate-in-page', navigated)
    webview.addEventListener('page-title-updated', titleUpdated)
    webview.addEventListener('page-favicon-updated', faviconUpdated)
    // Electron 39 no longer fires the webview-tag `new-window` event; the
    // payment kind keeps its (inert) registration untouched, the background
    // console kinds drop it entirely (see isPaymentView above).
    if (isPaymentView) webview.addEventListener('new-window', newWindow)
    webview.addEventListener('did-fail-load', failLoad)
    webview.addEventListener('did-attach', guestAttached)

    return () => {
      webview.removeEventListener('dom-ready', domReady)
      webview.removeEventListener('did-start-loading', startLoading)
      webview.removeEventListener('did-stop-loading', stopLoading)
      webview.removeEventListener('did-navigate', navigated)
      webview.removeEventListener('did-navigate-in-page', navigated)
      webview.removeEventListener('page-title-updated', titleUpdated)
      webview.removeEventListener('page-favicon-updated', faviconUpdated)
      if (isPaymentView) webview.removeEventListener('new-window', newWindow)
      webview.removeEventListener('did-fail-load', failLoad)
      webview.removeEventListener('did-attach', guestAttached)
      clearAttachWatchdog()
      scheduleRef.current!.cancel()
    }
  }, [entryUrl, isPaymentView, loadKey, phase, tab.id, updateTabInfo, fail, watchdogTimers])

  // Nav controls are registered ALWAYS (even before the guest exists), so the
  // top bar shows ←/→/reload for this tab from the start.
  const goBack = useCallback(() => {
    callWebviewMethod(webviewRef.current, 'goBack')
  }, [])
  const goForward = useCallback(() => {
    callWebviewMethod(webviewRef.current, 'goForward')
  }, [])
  const reloadOrStop = useCallback(() => {
    const webview = webviewRef.current
    if (webview) {
      // Mirrors WebAppView: while the tab is loading the control is the X —
      // it STOPS, never reloads. The stop cancels the streaming load, which
      // Electron surfaces as did-fail-load {errorCode: -3} — a cancel, not a
      // failure (ignored above). Stopping must not refill the renewal
      // budget; that is reserved for an explicit reload below.
      if (tab.isLoading) {
        callWebviewMethod(webview, 'stop')
        return
      }
      // Manual reload refills the renewal budget (explicit user retry).
      budgetRef.current!.resetAfterManualReload()
      callWebviewMethod(webview, 'reload')
      return
    }
    // No guest yet: bump the remount key and re-run entry resolution.
    setLoadKey((key) => key + 1)
    retry()
  }, [retry, tab.isLoading])

  const navigationControls = useMemo<WebAppNavigationControls>(() => ({
    canGoBack,
    canGoForward,
    isLoading: Boolean(tab.isLoading),
    goBack,
    goForward,
    reloadOrStop,
  }), [canGoBack, canGoForward, goBack, goForward, reloadOrStop, tab.isLoading])

  useEffect(() => {
    registerWebAppNavigation(tab.id, navigationControls)
    return () => registerWebAppNavigation(tab.id, null)
  }, [navigationControls, registerWebAppNavigation, tab.id])

  const guestMounted = phase === 'guest' && Boolean(entryUrl) && Boolean(embeddedPartition)
  // POO-326 U5: an admin console tab without its partition scope renders the
  // dedicated placeholder — NEVER the generic webapp view (TabContent routes
  // admin tabs here unconditionally) and never a guest on a wrong jar.
  const adminPartitionUnavailable = tab.adminConsole != null && !adminPartition

  return (
    // `isolate` gives the root its own stacking context, so the loading
    // overlay's var(--z-overlay) stays scoped inside this view instead of
    // covering dropdowns/modals of the surrounding stacking context.
    <div className="relative isolate h-full min-h-0 bg-background client-material-canvas">
      {guestMounted && (
        <webview
          key={loadKey}
          ref={webviewRef as RefObject<any>}
          src={entryUrl ?? ''}
          partition={embeddedPartition ?? undefined}
          webpreferences="contextIsolation=yes,nodeIntegration=no,sandbox=yes"
          className="h-full w-full"
        />
      )}
      {!guestMounted && adminPartitionUnavailable && (
        <div
          data-testid="admin-console-placeholder"
          role="status"
          className="flex h-full items-center justify-center p-6 text-muted-foreground"
        >
          {t('common.loading')}
        </div>
      )}
      {!guestMounted && !adminPartitionUnavailable && (phase === 'error'
        ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-muted-foreground" role="status">
              <span>{t(config?.errorCopyKey ?? 'topbar.account.paymentError')}</span>
              <button
                type="button"
                data-testid={config?.retryTestId ?? 'payment-center-retry'}
                onClick={retry}
                className={clientWorkbenchButtonClassName}
              >
                {t('common.retry')}
              </button>
            </div>
          )
        : (
            <div className="flex h-full items-center justify-center p-6 text-muted-foreground" role="status">
              {t('common.loading')}
            </div>
          ))}
      {phase !== 'idle' && phase !== 'error' && !overlaySeen && (
        <div
          data-testid={config?.overlayTestId ?? 'payment-center-overlay'}
          role="status"
          className="absolute inset-0 flex items-center justify-center p-6 text-muted-foreground bg-background client-material-canvas"
          style={{ zIndex: 'var(--z-overlay)' }}
        >
          {t('common.loading')}
        </div>
      )}
    </div>
  )
}
