/**
 * POO-326: the embedded console tab controller — one kind-driven component
 * with a per-kind config table. U5 moved the POO-259 payment view here as a
 * pure move (same probe schedule, renewal budget, fencing, events, testids);
 * U7 adds the three admin-console kinds on the console-handoff contract
 * (polo-admin POL-353).
 *
 * Payment kind (byte-identical U5 behavior): mounts as a plain loading
 * placeholder. On FIRST activation — and only while the live scope still
 * matches `tab.paymentCenter` — it mirrors the renderer theme into the
 * `polo_theme` cookie (`paymentCenterSetTheme`), resolves the entry
 * (`paymentCenterResolveEntry`; `direct` uses Main's URL, `handoff` mints a
 * fresh ticket through `adminPaymentHandoff` with the same account/space
 * consistency checks `useAdminPaymentHandoff` applies) and mounts the guest.
 *
 * Admin-console kinds (U7): the tab mounts ONLY through a freshly minted
 * console-handoff ticket (`adminConsoleHandoff({ target, landing })`; no
 * direct state). The landing path comes from a fresh entries read's
 * `consoleHandoff` capability; without it the kind degrades to the
 * system-browser fallback (click-originated) or the error placeholder
 * (restart-restored). The probe uses the console classifier
 * (`lib/admin-console-session.ts`): expired marker, login-page paths,
 * `signedOut=1`, the landed-back-to-bare-landing rule. A
 * `phone_verification_required` refusal is remembered per (account, kind) in
 * the APP-level memory (`adminConsoleRejectionMemory` — 裁决1: closing the
 * tab does not lift the memory) —
 * the tab then mounts that side's ticket-free page (enterprise login /
 * enterprise create) with no overlay and never auto-renews until the guest
 * leaves the login path or the user reloads. `creator_qualification_required`
 * closes the tab and re-reads the entries once. Any other handoff refusal on
 * a click-originated tab closes it and opens the fallback in the system
 * browser; a restart-restored tab keeps its error placeholder with retry;
 * automatic renewals give up for the segment with one toast and keep the
 * tab. The create-enterprise kind additionally watches navigations for the
 * create→`/enterprise/<new id>/…` transition and reports the fresh id once
 * (rule 07) — and, because the staging backend STAYS on the「企业已创建」
 * success panel instead of navigating (预发实测), it also polls the guest's
 * success panel through a second probe script on the same executeJavaScript
 * channel while the guest sits on the create page; the panel's creation
 * receipt feeds the tracker with the same one-shot/dedupe semantics and the
 * same downstream chain (第二信号). Page titles and favicons are never
 * written back for admin kinds — the tab title/icon stay the per-kind
 * constants. The handoff URL (with its `#ticket` fragment) lives ONLY in
 * this component's state — never in an atom, never in localStorage, never
 * logged.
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
import {
  AdminConsoleCreationTracker,
  ADMIN_CONSOLE_CREATE_PANEL_PROBE_SCRIPT,
  ADMIN_CONSOLE_ENTERPRISE_CREATE_PATH,
  ADMIN_CONSOLE_PROBE_SCRIPT,
  adminConsoleLoginPathForSide,
  adminConsoleRejectionMemory,
  classifyAdminConsoleProbe,
  consoleHandoffCapabilityForTarget,
  parseAdminConsoleCreatePanelProbe,
  parseAdminConsoleProbeSnapshot,
  wasAdminConsoleClickRecent,
  type AdminConsoleProbeSnapshot,
  type AdminConsoleRejectionMemory,
} from '@/lib/admin-console-session'
import { adminConsoleSideForKind, type AdminConsoleTabKind } from '../../../shared/tab-browser-types'
import type { TabInstance } from '../../../shared/tab-browser-types'
import { createCreatorCenterUrl } from '@/lib/enterprise-workflow-url'
import type { AdminEntries } from '@polo-ai/shared/admin/types'
import type { ProductSpaceSummary } from '@polo-ai/shared/product-spaces'

/** How long a mounted guest element may stay un-attached before the view
 * fails (R2 review): a gate-blocked attach fires NO event at all. */
const PAYMENT_CENTER_ATTACH_WATCHDOG_MS = 10_000

/**
 * 预发实测适配 (第二信号): the backend's create page can stay on the「企业已创建」
 * success panel without navigating, so the in-page submit produces NO load
 * events — the shipped probe burst ([0, 300, 1000]ms after did-stop-loading)
 * ends long before the user finishes the form. While the create-enterprise
 * guest sits on the create page, a dedicated light poll keeps sampling the
 * success panel through the same executeJavaScript channel; it stops once the
 * guest leaves the create page, the panel fires, or the guest is torn down.
 */
const ADMIN_CONSOLE_CREATE_PANEL_POLL_MS = 1_500
/** Consecutive thrown panel probes tolerated before the poll stands down (a
 * later load or activation re-arms it). */
const ADMIN_CONSOLE_CREATE_PANEL_POLL_MAX_THROWS = 3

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
 * Per-kind configuration. The payment kind drives the moved POO-259 state
 * machine; the three admin-console kinds drive the console-handoff flows.
 * Only the user-visible seams (copy keys, testids) and the per-side
 * handoff/fallback facts are configured per kind.
 */
interface EmbeddedTabKindConfig {
  kind: 'payment' | AdminConsoleTabKind
  /** Loading overlay testid (e2e + isolated tests assert on it). */
  overlayTestId: string
  /** Copy key for resolve/renewal failures and the error placeholder. */
  errorCopyKey: string
  /** Retry button testid on the error placeholder. */
  retryTestId: string
  /** Admin kinds: which console side the handoff ticket is minted for. */
  adminSide?: 'enterprise' | 'creator'
  /** Admin kinds: the create-enterprise kind watches for the creation jump. */
  tracksCreation?: boolean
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
    errorCopyKey: 'topbar.account.adminConsoleError',
    retryTestId: 'admin-console-retry',
    adminSide: 'enterprise',
  },
  'creator-center': {
    kind: 'creator-center',
    overlayTestId: 'admin-console-overlay',
    errorCopyKey: 'topbar.account.adminConsoleError',
    retryTestId: 'admin-console-retry',
    adminSide: 'creator',
  },
  'create-enterprise': {
    kind: 'create-enterprise',
    overlayTestId: 'admin-console-overlay',
    errorCopyKey: 'topbar.account.adminConsoleError',
    retryTestId: 'admin-console-retry',
    adminSide: 'enterprise',
    tracksCreation: true,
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
  /**
   * Enterprise ids of the last visible read (creation-tracker pre-jump
   * snapshot) — the backend's console URLs carry `Enterprise.id`, NOT the
   * ProductSpace.id (POO-326 review 阻塞1).
   */
  enterpriseIds: string[]
}

type PaymentLoadPhase = 'idle' | 'resolving' | 'guest' | 'error'

/** Internal flow error: carries the machine code the error face branches on. */
class AdminEntryFlowError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** Codes that degrade to "close tab + system browser" on a click-originated tab. */
function isAdminFallbackCode(code: string): boolean {
  return code !== 'phone_verification_required'
    && code !== 'creator_qualification_required'
    && code !== 'unauthorized'
    && code !== 'token_revoked'
    && code !== 'UNAUTHORIZED'
    && code !== 'TOKEN_REVOKED'
    && code !== 'ACCOUNT_CHANGED'
    && code !== 'HANDOFF_MISMATCH'
    && code !== 'REJECTED_PHONE'
    && code !== 'EMBEDDED_NOT_CAPABLE'
}

/**
 * 建议6: the 429 / 5xx / network row of the 错误面 contract says the automatic
 * renewal just「放弃这一轮」— no toast (the one-shot「提示一次」belongs to the
 * 403/401-source/404 row only). Codes are the envelope's own spellings
 * (registered `rate_limited`, status-derived SERVER_ERROR, transport
 * failures).
 */
function isTransientRenewalGiveUpCode(code: string): boolean {
  return code === 'rate_limited' || code === 'RATE_LIMITED'
    || code === 'SERVER_ERROR' || code === 'NETWORK_ERROR' || code === 'TIMEOUT'
}

/**
 * POO-326 裁决2: React's built-in webview typings declare `allowpopups` a
 * boolean, but React DOM only WRITES non-standard attributes from a string
 * (a boolean `true` is dropped with a dev warning) and Electron keys popup
 * enabling on attribute PRESENCE. The cast is the seam between the two —
 * the DOM carries `allowpopups="true"` exactly as the attribute contract
 * needs.
 */
const WEBVIEW_ALLOWPOPUPS = 'true' as unknown as boolean

export function EmbeddedAdminTabView({ tab, active, timerPort }: EmbeddedAdminTabViewProps): JSX.Element | null {
  const { t } = useTranslation()
  // `paymentCenterPartition` is derived by TabShell from the CURRENT scope;
  // null means the scope is incomplete and the guest must never mount.
  const { paymentCenterPartition, adminConsolePartitionScope, registerWebAppNavigation, updateTabInfo, closeTab } = useTabShell()
  const appShell = useOptionalAppShellContext()
  const onPaymentCenterLeft = appShell?.onPaymentCenterLeft
  const onAdminConsoleLeft = appShell?.onAdminConsoleLeft
  const refreshAdminEntries = appShell?.refreshAdminEntries
  const onEnterpriseCreated = appShell?.onEnterpriseCreated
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
  const adminSide = config?.adminSide ?? null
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
  const rejectionMemoryRef = useRef<AdminConsoleRejectionMemory>(adminConsoleRejectionMemory())
  const creationTrackerRef = useRef<AdminConsoleCreationTracker | null>(null)
  if (!creationTrackerRef.current) creationTrackerRef.current = new AdminConsoleCreationTracker()
  // 预发实测适配 (第二信号): the create-success-panel poll — one pending timer
  // handle (null = idle) and the tick indirection that breaks the arm↔tick
  // callback cycle (the same pattern as probeRef above).
  const createPanelPollHandleRef = useRef<unknown>(null)
  const createPanelPollThrowsRef = useRef(0)
  const createPanelTickRef = useRef<() => void>(() => {})
  // The entries payload of the LATEST resolution attempt — the error face
  // reads the creator fallback address from it.
  const lastEntriesRef = useRef<AdminEntries | null>(null)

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
          // POO-326 review 阻塞1: the pre-jump exclusion list holds ENTERPRISE
          // ids — the create page's console URLs navigate to
          // /enterprise/<Enterprise.id>/…, a value disjoint from space ids.
          enterpriseIds: liveProductSpace.productSpaces
            ?.filter(space => space.kind === 'enterprise')
            .map(space => space.enterpriseId) ?? [],
        }
      : null
  })
  const onLeftRef = useRef(onPaymentCenterLeft)
  useInsertionEffect(() => {
    onLeftRef.current = onPaymentCenterLeft
  })
  const onAdminLeftRef = useRef(onAdminConsoleLeft)
  useInsertionEffect(() => {
    onAdminLeftRef.current = onAdminConsoleLeft
  })
  const refreshEntriesRef = useRef(refreshAdminEntries)
  useInsertionEffect(() => {
    refreshEntriesRef.current = refreshAdminEntries
  })
  const onCreatedRef = useRef(onEnterpriseCreated)
  useInsertionEffect(() => {
    onCreatedRef.current = onEnterpriseCreated
  })
  const spaceRefreshRef = useRef<((options?: { force?: boolean }) => void | Promise<ProductSpaceSummary[] | null>) | undefined>(undefined)
  useInsertionEffect(() => {
    spaceRefreshRef.current = liveProductSpace?.onRefreshProductSpacesIfStale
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
  const adminTab = tab.adminConsole ?? null
  const adminKind = adminTab?.kind ?? null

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

  /**
   * POO-326 U7: resolve an admin-console entry — always a fresh console
   * handoff ticket (决定 3a: no direct state). The landing path comes from a
   * FRESH entries read (a restart-restored tab cannot rely on the shared
   * cache being warm). Mid-flight ONLY the account is re-checked — the admin
   * fence is account-only by design (中途换账号防护, Plan 接口约定; review
   * 建议2: a pending switch during the handoff must not fail/close the
   * resident tab, only a real account change may).
   */
  const mintAdminEntryUrl = useCallback(async (): Promise<string> => {
    const admin = adminTab
    if (!admin || !adminSide) throw new AdminEntryFlowError('EMBEDDED_NOT_CAPABLE')
    const entriesResult = await window.electronAPI.adminListEntries().catch(() => null)
    const entries: AdminEntries | null = entriesResult && entriesResult.success
      ? {
          enterprise: entriesResult.enterprise,
          creator: entriesResult.creator,
          ...(entriesResult.consoleHandoff !== undefined ? { consoleHandoff: entriesResult.consoleHandoff } : {}),
        }
      : null
    lastEntriesRef.current = entries
    const liveAtStart = liveScopeRef.current
    if (liveAtStart && liveAtStart.accountId !== admin.accountId) throw new AdminEntryFlowError('ACCOUNT_CHANGED')
    const capability = entries ? consoleHandoffCapabilityForTarget(entries.consoleHandoff, adminSide) : null
    if (!capability) throw new AdminEntryFlowError('EMBEDDED_NOT_CAPABLE')
    if (rejectionMemoryRef.current.isRejected(admin.accountId, admin.kind)) {
      throw new AdminEntryFlowError('REJECTED_PHONE')
    }
    const result = await window.electronAPI.adminConsoleHandoff({ target: adminSide, landing: capability.landing })
    const liveNow = liveScopeRef.current
    if (!liveNow || liveNow.accountId !== admin.accountId) {
      throw new AdminEntryFlowError('ACCOUNT_CHANGED')
    }
    if (!result.success) throw new AdminEntryFlowError(result.errorCode)
    if (result.accountId !== admin.accountId || result.target !== adminSide) {
      throw new AdminEntryFlowError('HANDOFF_MISMATCH')
    }
    return result.url
  }, [adminTab, adminSide])

  /** The trusted admin origin + one in-site path (ticket-free pages and fallbacks). */
  const adminOriginUrl = useCallback(async (path: string): Promise<string | null> => {
    try {
      const status = await window.electronAPI.adminGetStatus()
      if (!status.loggedIn || !status.adminUrl) return null
      return new URL(path, new URL(status.adminUrl).origin).toString()
    } catch {
      return null
    }
  }, [])

  /** The side's ticket-free page: enterprise login for the console, the create page for create-enterprise. */
  const adminTicketFreeUrl = useCallback(async (): Promise<string | null> => {
    const path = adminKind === 'create-enterprise'
      ? '/enterprise/create'
      : adminConsoleLoginPathForSide(adminSide ?? 'enterprise')
    return adminOriginUrl(path)
  }, [adminKind, adminSide, adminOriginUrl])

  /** The system-browser fallback address for one admin kind (回落地址). */
  const adminFallbackUrl = useCallback(async (): Promise<string | null> => {
    if (adminKind === 'create-enterprise') return adminOriginUrl('/enterprise/create')
    if (adminKind === 'creator-center') {
      // POO-326 建议7: `createCreatorCenterUrl` owns the single-`/` in-site
      // validation (creator.entry contract) — no duplicate check here.
      const entry = lastEntriesRef.current?.creator.entry
      if (typeof entry !== 'string') return null
      try {
        const status = await window.electronAPI.adminGetStatus()
        if (!status.loggedIn || !status.adminUrl) return null
        return createCreatorCenterUrl(status.adminUrl, entry)
      } catch {
        return null
      }
    }
    if (adminKind === 'enterprise-console') {
      const active = liveProductSpace?.activeProductSpace
      const enterpriseId = active?.kind === 'enterprise' ? active.enterpriseId : null
      return enterpriseId ? adminOriginUrl(`/enterprise/${encodeURIComponent(enterpriseId)}/members`) : null
    }
    return null
  }, [adminKind, adminOriginUrl, liveProductSpace])

  /** Entry resolution failed — surface once, keep the guest (if any) visible. */
  const fail = useCallback((options?: { silent?: boolean }) => {
    setPhase('error')
    if (!options?.silent) toast.error(t(config?.errorCopyKey ?? 'topbar.account.paymentError'))
  }, [t, config])

  /**
   * POO-326 U7: the handoff error face (接口约定表). `stage` distinguishes the
   * user-click bootstrap from the automatic renewal; the table gives them
   * different columns.
   */
  const handleAdminEntryError = useCallback(async (error: unknown, stage: 'bootstrap' | 'renewal') => {
    const admin = adminTab
    if (!admin) {
      fail()
      return
    }
    const code = error instanceof AdminEntryFlowError ? error.code : 'UNKNOWN_ERROR'
    // Phone gate refused (remembered): mount the side's ticket-free page and
    // let the user finish verification in-tab — never an error, never a
    // renewal loop. The overlay comes off so the login page is visible.
    if (code === 'REJECTED_PHONE' || code === 'phone_verification_required') {
      if (code === 'phone_verification_required') {
        rejectionMemoryRef.current.markRejected(admin.accountId, admin.kind)
      }
      const ticketFree = await adminTicketFreeUrl()
      if (ticketFree) {
        landedRef.current = false
        setEntryUrl(ticketFree)
        setLoadKey(key => key + 1)
        setPhase('guest')
        setOverlaySeen(true)
        return
      }
      fail({ silent: stage === 'renewal' })
      return
    }
    // No creator qualification: the tab never opens; entries are re-read once.
    if (code === 'creator_qualification_required') {
      closeTab(tab.id)
      refreshEntriesRef.current?.({ force: true })
      return
    }
    // The desktop session itself is gone — the client's original 401 flow
    // owns this (session ended server-side); no toast, no fallback.
    if (code === 'unauthorized' || code === 'token_revoked'
      || code === 'UNAUTHORIZED' || code === 'TOKEN_REVOKED') {
      fail({ silent: true })
      return
    }
    // Account changed mid-flight, or the returned ticket binds another
    // account/target: fail closed by closing the tab (中途换账号防护).
    if (code === 'ACCOUNT_CHANGED' || code === 'HANDOFF_MISMATCH') {
      closeTab(tab.id)
      return
    }
    // Anything else — including "backend does not advertise this embedded
    // target" and 404 not-upgraded — is the system-browser fallback for a
    // click-originated tab, and a kept-tab error placeholder with retry for
    // a restart-restored one or an automatic renewal.
    if (stage === 'bootstrap'
      && (code === 'EMBEDDED_NOT_CAPABLE' || isAdminFallbackCode(code))
      && wasAdminConsoleClickRecent(admin.accountId, admin.kind)) {
      const fallback = await adminFallbackUrl()
      closeTab(tab.id)
      if (fallback) void window.electronAPI.openUrl(fallback)
      else toast.error(t(config?.errorCopyKey ?? 'topbar.account.adminConsoleError'))
      return
    }
    // Restored tab (or renewal): keep the tab, show the placeholder —
    // no system-browser window is popped at the user without a click. A
    // 429/5xx/network give-up during an automatic renewal stays SILENT (契约
    // 该行只写「放弃这一轮」; the one-shot toast belongs to the
    // 403/401-source/404 row) — 建议6.
    setOverlaySeen(true)
    fail({ silent: stage === 'renewal' && isTransientRenewalGiveUpCode(code) })
  }, [adminTab, adminTicketFreeUrl, adminFallbackUrl, closeTab, tab.id, fail, t, config])

  const startBootstrap = useCallback(() => {
    if (bootstrapStartedRef.current) return
    if (adminTab && adminSide) {
      // POO-326 U5/U7: the admin guest mounts on the account-derived
      // partition only; the account gate mirrors the Main process.
      if (!adminPartition) return
      const live = liveScopeRef.current
      if (live && (live.pendingSwitch || live.accountId !== adminTab.accountId)) {
        fail()
        return
      }
      bootstrapStartedRef.current = true
      setPhase('resolving')
      void (async () => {
        try {
          const url = await mintAdminEntryUrl()
          setEntryUrl(url)
          setPhase('guest')
        } catch (error) {
          await handleAdminEntryError(error, 'bootstrap')
        }
      })()
      return
    }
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
  }, [config, fail, liveScopeMatchesTab, mintEntryUrl, paymentCenterPartition, adminTab, adminSide, adminPartition, mintAdminEntryUrl, handleAdminEntryError])

  const retry = useCallback(() => {
    // A bootstrap is already in flight (its entry resolution may be minting
    // a handoff ticket): a retry here would race it and mint a second
    // ticket — no-op while resolving.
    if (phase === 'resolving') return
    if (adminTab) {
      // Manual retry re-runs entry resolution with cleared memories (决定 3e).
      rejectionMemoryRef.current.clearFor(adminTab.accountId, adminTab.kind)
      creationTrackerRef.current!.reset()
    }
    bootstrapStartedRef.current = false
    setPhase('idle')
    startBootstrap()
  }, [startBootstrap, phase, adminTab])

  /** One budgeted payment renewal: fresh entry (new ticket for handoff), remount via key. */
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

  /** One budgeted admin renewal, with the console error face on failure. */
  const attemptAdminRenewal = useCallback(async () => {
    const budget = budgetRef.current!
    const admin = adminTab
    if (!admin || !adminSide) return
    // A remembered phone rejection never renews — the guest sits on (or is
    // heading to) the ticket-free page; the overlay comes off instead.
    if (rejectionMemoryRef.current.isRejected(admin.accountId, admin.kind)) {
      setOverlaySeen(true)
      return
    }
    if (!budget.shouldRenew()) {
      // This segment will not renew again — the overlay must come off.
      setOverlaySeen(true)
      return
    }
    const completed = await budget.run(async () => {
      try {
        const url = await mintAdminEntryUrl()
        landedRef.current = false
        setEntryUrl(url)
        setLoadKey((key) => key + 1)
        return true
      } catch (error) {
        // The budget swallows attempt errors into `false`; route the flow
        // error through the error face here so a renewal-path refusal (a
        // fresh phone rejection, a qualification withdrawal, …) still gets
        // its contracted outcome.
        await handleAdminEntryError(error, 'renewal')
        return false
      }
    })
    if (completed) return
    // Whatever the flow decided (ticket-free page mounted, tab closed, or
    // kept placeholder), the overlay must never stay stuck on a page the
    // user has to act on.
    setOverlaySeen(true)
  }, [adminTab, adminSide, mintAdminEntryUrl, handleAdminEntryError])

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

  const applyAdminProbeSnapshot = useCallback((snapshot: AdminConsoleProbeSnapshot | null) => {
    const admin = adminTab
    if (!admin || !adminSide) return
    const state = classifyAdminConsoleProbe(snapshot, landedRef.current, adminSide)
    if (state === 'unknown') {
      // A thrown/unparseable probe never counts as expired — but the r2
      // review reproduced an activation whose probe throws (navigation in
      // flight): the segment re-armed cover would stay stuck ON. The admin
      // kinds take the cover off so the guest's own face stays reachable
      // (payment keeps its shipped behavior: unknown never moves the
      // overlay).
      setOverlaySeen(true)
      return
    }
    if (state === 'ok') {
      // A real console page: arm the landed-back rule and refill the budget
      // once the guest is OFF the landing path. Leaving the login path also
      // clears a remembered phone rejection (决定 3e: the user finished
      // verification in-tab).
      if (snapshot && snapshot.path !== adminConsoleLoginPathForSide(adminSide)) {
        rejectionMemoryRef.current.clearFor(admin.accountId, admin.kind)
      }
      if (snapshot && snapshot.path !== '/console/handoff') {
        landedRef.current = true
        budgetRef.current!.reset()
      }
      setOverlaySeen(true)
      return
    }
    if (state === 'signed-out') {
      // The user signed out inside the page: never renew, show the login page.
      setOverlaySeen(true)
      return
    }
    // expired: a remembered rejection suppresses the renewal; the overlay
    // comes off so the login page stays usable.
    if (rejectionMemoryRef.current.isRejected(admin.accountId, admin.kind)) {
      setOverlaySeen(true)
      return
    }
    void attemptAdminRenewal()
  }, [adminTab, adminSide, attemptAdminRenewal])

  // ── create-success-panel poll (第二信号, 预发实测适配) ────────────────────
  // The staging backend stays on the「企业已创建」success panel after the
  // in-page submit — no navigation, no load events, so the navigation signal
  // never fires there and the shipped probe burst ends long before the panel
  // exists. While the guest sits on the create page, this poll samples the
  // panel through the SAME executeJavaScript channel as the session probe and
  // feeds the tracker; a fire runs the SAME downstream chain as the
  // navigation signal (rule 08's forced space read + App's creation toast).

  const clearCreatePanelPoll = useCallback(() => {
    if (createPanelPollHandleRef.current === null) return
    watchdogTimers.clearTimer(createPanelPollHandleRef.current)
    createPanelPollHandleRef.current = null
  }, [watchdogTimers])

  const armCreatePanelPoll = useCallback(() => {
    if (createPanelPollHandleRef.current !== null) return
    createPanelPollHandleRef.current = watchdogTimers.setTimer(() => createPanelTickRef.current(), ADMIN_CONSOLE_CREATE_PANEL_POLL_MS)
  }, [watchdogTimers])

  const runCreatePanelProbeTick = useCallback(async () => {
    createPanelPollHandleRef.current = null
    const webview = webviewRef.current
    const tracker = creationTrackerRef.current
    if (!webview?.executeJavaScript || !tracker?.hasSeenCreatePage()) return
    let raw: unknown
    try {
      raw = await webview.executeJavaScript(ADMIN_CONSOLE_CREATE_PANEL_PROBE_SCRIPT)
      createPanelPollThrowsRef.current = 0
    } catch {
      // Navigation in flight or a torn-down guest: stand down after a few
      // consecutive failures — the next probe cycle or activation re-arms.
      createPanelPollThrowsRef.current += 1
      if (createPanelPollThrowsRef.current <= ADMIN_CONSOLE_CREATE_PANEL_POLL_MAX_THROWS) armCreatePanelPoll()
      return
    }
    const probe = parseAdminConsoleCreatePanelProbe(raw)
    if (!probe || !probe.onCreatePage) return // guest left the create page — poll stops
    if (!probe.panelPresent) {
      // Still on the form — the panel may appear after the slow in-page POST.
      armCreatePanelPoll()
      return
    }
    const createdId = tracker.noteCreatePanel(probe.enterpriseId)
    if (createdId) {
      void spaceRefreshRef.current?.({ force: true })
      onCreatedRef.current?.(createdId)
      return // fired — one creation per guest; the poll stands down
    }
    // Panel without a fireable id (unreadable/stale receipt): keep sampling
    // until the guest leaves the create page.
    armCreatePanelPoll()
  }, [armCreatePanelPoll])

  useInsertionEffect(() => {
    createPanelTickRef.current = () => { void runCreatePanelProbeTick() }
  })

  // The poll is segment-scoped machinery: it must never outlive the view.
  useEffect(() => () => clearCreatePanelPoll(), [clearCreatePanelPoll])

  const runProbe = useCallback(async () => {
    const webview = webviewRef.current
    if (!webview?.executeJavaScript) return
    const script = isPaymentView ? PAYMENT_CENTER_PROBE_SCRIPT : ADMIN_CONSOLE_PROBE_SCRIPT
    let raw: unknown
    try {
      raw = await webview.executeJavaScript(script)
    } catch {
      // navigation in flight / guest torn down → unknown
      if (isPaymentView) applyProbeSnapshot(null)
      else applyAdminProbeSnapshot(null)
      return
    }
    if (isPaymentView) {
      applyProbeSnapshot(parsePaymentCenterProbeSnapshot(raw))
      return
    }
    const snapshot = parseAdminConsoleProbeSnapshot(raw)
    applyAdminProbeSnapshot(snapshot)
    // The create page hosts the in-page creation: keep the success-panel poll
    // alive exactly while the guest sits there. A thrown probe (null) leaves
    // the poll as it is; a later did-stop-loading burst re-arms it anyway.
    if (config?.tracksCreation) {
      if (snapshot?.path === ADMIN_CONSOLE_ENTERPRISE_CREATE_PATH) armCreatePanelPoll()
      else clearCreatePanelPoll()
    }
  }, [applyProbeSnapshot, applyAdminProbeSnapshot, isPaymentView, config, armCreatePanelPoll, clearCreatePanelPoll])
  useInsertionEffect(() => {
    probeRef.current = () => void runProbe()
  })

  // Activation segment: fresh renewal budget, one probe (or the first boot).
  // POO-326 建议6 (r2 review 必修: gated per kind): the ADMIN kinds re-arm the
  // loading cover EVERY activation segment — `overlaySeen` was once-only, so
  // from the second segment on a renewal remounted the guest with no cover
  // and the login page could paint uncovered (场景 13「全程不出现登录页」
  // rides this). The probe's verdict (ok / signed-out / remembered refusal)
  // takes it off again. PAYMENT keeps the shipped POO-259 behavior exactly:
  // its overlay lifts once and never re-arms — the reviewer's probe
  // measurements showed a per-segment re-cover would hide the expired login
  // card on renewal failure there (不变项 1). The reset is keyed on the
  // active TRANSITION (not the effect's identity — startBootstrap renews when
  // the space context re-renders) so a mid-segment re-run never re-covers a
  // settled page.
  const overlaySegmentArmedRef = useRef(false)
  useEffect(() => {
    if (!active) {
      overlaySegmentArmedRef.current = false
      return
    }
    budgetRef.current!.beginSegment()
    if (!overlaySegmentArmedRef.current) {
      overlaySegmentArmedRef.current = true
      if (!isPaymentView) setOverlaySeen(false)
    }
    const webview = webviewRef.current
    if (webview) {
      probeRef.current()
      return
    }
    startBootstrap()
  }, [active, startBootstrap])

  // Theme flip: rewrite the cookie, then reload the live guest (the bootstrap
  // already applied the theme active at first load). Payment kind only — the
  // admin consoles keep the backend's own (light) theme this cycle.
  useEffect(() => {
    if (!bootstrapStartedRef.current || !isPaymentView) return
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
  }, [isDark, isPaymentView])

  // Leaving: deactivation or unmount-while-active reports exactly once per
  // activation; a background (inactive) close stays silent. Payment reports
  // onPaymentCenterLeft; admin consoles report onAdminConsoleLeft (rule 08's
  // leaving-the-console trigger).
  useEffect(() => {
    if (active) {
      wasActiveRef.current = true
      return
    }
    if (wasActiveRef.current) {
      wasActiveRef.current = false
      if (isPaymentView) onLeftRef.current?.()
      else onAdminLeftRef.current?.()
    }
  }, [active, isPaymentView])
  useEffect(() => () => {
    if (wasActiveRef.current) {
      if (isPaymentView) onLeftRef.current?.()
      else onAdminLeftRef.current?.()
    }
  }, [isPaymentView])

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
    const navigated = (event: Event) => {
      updateNavigationState()
      probeRef.current()
      // create-enterprise only: watch the create→`/enterprise/<new id>/…`
      // jump (full page AND in-page routes both land here). Any jump off the
      // create page is rule 08's forced space-list read (interval bypassed
      // inside the space context).
      if (config?.tracksCreation) {
        const rawUrl = (event as any).url
        if (typeof rawUrl === 'string') {
          try {
            const path = new URL(rawUrl).pathname
            const enterpriseIds = liveScopeRef.current?.enterpriseIds ?? []
            const outcome = creationTrackerRef.current!.notePath(path, enterpriseIds)
            if (outcome.leftCreatePage) {
              void spaceRefreshRef.current?.({ force: true })
            }
            if (outcome.createdId) onCreatedRef.current?.(outcome.createdId)
          } catch {
            // A non-URL navigation payload is ignored — never a creation.
          }
        }
      }
    }
    const titleUpdated = (event: Event) => {
      const title = (event as any).title as string | undefined
      // Admin tabs never take the page's title — the tab title stays the
      // per-kind constant (render-time resolved).
      if (title && isPaymentView) updateTabInfo({ id: tab.id, title })
    }
    const faviconUpdated = (event: Event) => {
      const favicons = (event as any).favicons as string[] | undefined
      if (favicons?.[0] && isPaymentView) updateTabInfo({ id: tab.id, favicon: favicons[0] })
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
      clearCreatePanelPoll()
    }
  }, [entryUrl, isPaymentView, loadKey, phase, tab.id, updateTabInfo, fail, watchdogTimers, config, clearCreatePanelPoll])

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
      if (adminTab) {
        // Admin manual reload re-runs entry resolution — never a plain
        // reload of the current page (决定 3e). Rejection memory and the
        // creation tracker reset with the fresh resolution.
        rejectionMemoryRef.current.clearFor(adminTab.accountId, adminTab.kind)
        creationTrackerRef.current!.reset()
        budgetRef.current!.resetAfterManualReload()
        bootstrapStartedRef.current = false
        setPhase('idle')
        startBootstrap()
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
  }, [retry, tab.isLoading, adminTab, startBootstrap])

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
          // POO-326 裁决2: WITHOUT `allowpopups` Electron's webview layer
          // silently swallows every `window.open` — Main's
          // setWindowOpenHandler (same-origin in-tab, cross-origin external,
          // other schemes denied) is never reached and rule 12 is dead code.
          // The admin kinds opt in (custom-element boolean attribute →
          // string); the PAYMENT kind is untouched (its popups stay
          // layer-disabled, the shipped behavior).
          allowpopups={isPaymentView ? undefined : WEBVIEW_ALLOWPOPUPS}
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
