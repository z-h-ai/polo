import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { isToolConnectorId, type AnyConnectorId, type ConnectionInstance, type ConnectorConnectFailureReason, type ConnectorFailureDetail, type ConnectorId, type ToolConnectorId } from '@polo-ai/shared/connectors'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'

/**
 * POO-486 U0 — connector instance state for the market tab (「连接器」).
 *
 * Hook template: useMyApps (scope discipline without the wire scope). The
 * renderer never names the scope on the wire — the trusted side re-derives
 * account+ProductSpace from Main state on every `connectors:*` call; the
 * renderer-side scope tuple is used ONLY to route the `connectors:changed`
 * push (a window of ANOTHER account/space ignores it) and to re-read on a
 * scope switch. A missing ProductSpace context (legacy local-account window,
 * isolated test mounts) degrades to an empty idle view, never to fabricated
 * rows.
 *
 * POO-486: a failed connect rides the push's `lastConnectFailure` and
 * surfaces ONE explanatory toast — the card itself just returns to「未连接」.
 *
 * POO-577 U5: the failure toast carries a「再试一次」action (one click
 * re-issues the connect), stays 8 seconds, explains the coarse `detail`
 * bucket when the reason family has no sentence of its own, dedupes the
 * same connector+reason within 3 seconds — and a CANCEL surfaces nothing
 * (the card quietly returns to「+」).
 */
export interface ConnectorsApi {
  /** Non-idle instances of the CURRENT scope ('connecting'/'connected'). */
  instances: ConnectionInstance[]
  loading: boolean
  /** POO-578 U6: credential-free — wecom ALWAYS rides the QR pairing flow. */
  connect: (connectorId: ConnectorId) => Promise<void>
  /**
   * POO-635/636: the row id widened to AnyConnectorId — 应用连接 seats ride
   * the same disconnect (card C's confirm dialog calls it with a tool id).
   */
  disconnect: (connectorId: AnyConnectorId) => Promise<void>
  /**
   * POO-638 card C: the tool seat whose credential wizard is open (null =
   * closed). The host renders ToolConnectWizard from this + the seat below.
   */
  toolWizardConnectorId: ToolConnectorId | null
  /**
   * POO-638 card C: the last tool-connect failure the CHANGED push carried
   * (this scope). The wizard turns it into the inline bucket copy; tool
   * failures never surface the {{name}}-interpolated messaging toasts
   * (评审修订 4口径: no bare connector.bundle.<tool-id>.name keys).
   */
  lastToolFailure: ToolConnectFailure | null
  /** Opens the credential wizard for ONE tool seat (card or toast retry). */
  requestToolConnect: (connectorId: ToolConnectorId) => void
  /** Closes the credential wizard (clears the wizard seat; the recorded
   * failure view clears with the next open or a scope change). */
  dismissToolWizard: () => void
}

/**
 * POO-638 card C: the tool-connect failure as the wizard consumes it — a
 * narrowed snapshot of the CHANGED push's lastConnectFailure.
 */
export interface ToolConnectFailure {
  connectorId: string
  reason: ConnectorConnectFailureReason
  detail?: ConnectorFailureDetail
}

/**
 * POO-486 U3/U4: the failure-family → toast-key map (one honest sentence
 * per family). Unknown families fall through to the `detail` bucket's
 * sentence, then the generic key — never a fabricated success.
 * POO-577 U5: `user_cancelled` is GONE — a cancel is not a failure and
 * surfaces no toast at all.
 */
const FAILURE_TOAST_KEYS: Record<string, string> = {
  admin_pending: 'connector.dingtalk.fail.adminPending',
  cli_error: 'connector.fail.cliError',
  spawn_failed: 'connector.fail.spawnFailed',
  auth_failed: 'connector.wecom.fail.authFailed',
  network_error: 'connector.wecom.fail.networkError',
  // POO-512/513: the messaging channel's failure families (feishu channel).
  messaging_unavailable: 'connector.feishu.fail.messagingUnavailable',
  revoked: 'connector.feishu.fail.revoked',
  // POO-516 V11: the wecom channel's terminal states (人话提示).
  permission_denied: 'connector.card.wecomPermissionDenied',
  kicked: 'connector.card.wecomKicked',
  // POO-635/636 (卡 A 修复批): the tool-connector reason families ride their
  // OWN reason-specific sentences — no {{name}}, so a TOOL id never renders
  // the bare connector.bundle.<tool-id>.name key through them.
  tool_oauth_failed: 'connector.fail.reason.toolOauthFailed',
  auth_expired: 'connector.fail.reason.authExpired',

}

/**
 * POO-577 U5: the shared `detail` bucket → the i18n key suffix (camelCase,
 * U0's connector.fail.detail.* keys; same-name string mapping). POO-638
 * card C exports it — the credential wizard picks its inline copy from the
 * SAME family (connector.fail.detail.*).
 */
export const DETAIL_KEY_SUFFIX: Record<ConnectorFailureDetail, string> = {
  not_confirmed: 'notConfirmed',
  network: 'network',
  permission_missing: 'permissionMissing',
  tool_error: 'toolError',
  path_too_long: 'pathTooLong',
  qr_expired: 'qrExpired',
  // POO-635/636: the application-connection「密钥无效/过期」bucket.
  key_invalid: 'keyInvalid',
}

/**
 * POO-638 card C (评审修订 4口径): the tool reasons whose toast carries a
 * reason-specific sentence. Every OTHER tool failure surfaces ONLY in the
 * wizard's inline error (the toast falls to the name-free generic) — the
 * connector.fail.detail.* sentences interpolate {{name}}, which would need
 * the bare connector.bundle.<tool-id>.name key for a tool seat.
 */
const TOOL_FAILURE_REASON_KEYS = new Set<string>(['tool_oauth_failed', 'auth_expired'])

/** POO-577 U5: the failure toast stays 8s (default 4s is too fast for a toast with an action). */
const FAILURE_TOAST_DURATION_MS = 8_000
/** POO-577 U5: the same connector+reason(+detail) toasts only once within this window. */
const FAILURE_TOAST_DEDUPE_MS = 3_000

/**
 * POO-577 复审 11 testability seam: the dedupe window (production 3s). The
 * renderer lane runs many suites in one process — the "3s 后同因可再弹" case
 * shrinks the window instead of waiting on real timers; production never
 * calls the setter.
 */
let failureToastDedupeMs = FAILURE_TOAST_DEDUPE_MS
export function setFailureToastDedupeMsForTests(ms: number | null): void {
  failureToastDedupeMs = ms ?? FAILURE_TOAST_DEDUPE_MS
}

/**
 * POO-577 U5: module-level dedupe map (key → last toast timestamp). Module
 * state on purpose: the hook re-mounts per view, the dedupe must not reset
 * with it. Pruned on every push so it never grows unbounded.
 */
const recentFailureToasts = new Map<string, number>()

/**
 * POO-486 U4: WeChat maps the SAME shared families to its own copy — the
 * default map points auth/network at the WeCom keys, whose copy names the
 * WeCom robot and would be wrong on a WeChat card.
 */
const WECHAT_FAILURE_TOAST_KEYS: Record<string, string> = {
  timeout: 'connector.wechat.fail.timeout',
  auth_failed: 'connector.wechat.fail.authFailed',
  network_error: 'connector.wechat.fail.networkError',
}

export function useConnectors(): ConnectorsApi {
  const { t } = useTranslation()
  const spaceContext = useOptionalProductSpaceContext()
  const accountId = spaceContext?.accountId ?? null
  const productSpaceId = spaceContext?.activeProductSpaceId ?? null

  const [instances, setInstances] = useState<ConnectionInstance[]>([])
  const [loading, setLoading] = useState(false)
  // POO-638 card C: the open credential wizard's seat + the last tool
  // failure push. The wizard state lives HERE (the hook owns the CHANGED
  // push) so the toast's「再试一次」and the card's connect click drive the
  // same machine.
  const [toolWizardConnectorId, setToolWizardConnectorId] = useState<ToolConnectorId | null>(null)
  const [lastToolFailure, setLastToolFailure] = useState<ToolConnectFailure | null>(null)
  // The in-flight guard for the tool toast: a failure arriving while the
  // wizard holds the seat stays INLINE (no toast) — the ref avoids a stale
  // closure inside the push listener.
  const toolWizardConnectorIdRef = useRef<ToolConnectorId | null>(null)
  toolWizardConnectorIdRef.current = toolWizardConnectorId
  // Primitive scope identity for the push filter and the in-flight guards —
  // never the per-render object (useMyApps discipline).
  const scopeRef = useRef<{ accountId: string; productSpaceId: string } | null>(null)
  scopeRef.current = accountId && productSpaceId ? { accountId, productSpaceId } : null
  const generationRef = useRef(0)
  // POO-577 复审 8: the latest row list for the retry action's
  // already-connected guard (the toast's onClick closure would otherwise
  // read a stale render's rows).
  const instancesRef = useRef<ConnectionInstance[]>([])
  instancesRef.current = instances

  const refresh = useCallback(async (): Promise<void> => {
    const generation = ++generationRef.current
    try {
      const api = window.electronAPI?.connectorsGet
      if (typeof api !== 'function') {
        setInstances([])
        setLoading(false)
        return
      }
      setLoading(true)
      const rows = await api()
      if (generation !== generationRef.current) return
      setInstances(Array.isArray(rows) ? rows : [])
      setLoading(false)
    } catch {
      if (generation !== generationRef.current) return
      // A failed read deads the surface to the idle view (fail closed, same
      // posture as useMyApps) — never to stale or fabricated state.
      setInstances([])
      setLoading(false)
    }
  }, [])

  // POO-638 card C: open the credential wizard for ONE tool seat (card click
  // or toast retry). Any stale failure view is dropped with it.
  const requestToolConnect = useCallback((connectorId: ToolConnectorId): void => {
    setLastToolFailure(null)
    setToolWizardConnectorId(connectorId)
  }, [])

  const dismissToolWizard = useCallback((): void => {
    setToolWizardConnectorId(null)
  }, [])

  // Reload on every scope change (primitive identity); a scope gap empties
  // the view — and the transient tool surfaces ride THIS scope, so they go too.
  useEffect(() => {
    const generation = ++generationRef.current
    setToolWizardConnectorId(null)
    setLastToolFailure(null)
    if (!accountId || !productSpaceId) {
      setInstances([])
      setLoading(false)
      return
    }
    void refresh()
    return () => {
      if (generationRef.current === generation) generationRef.current += 1
    }
  }, [accountId, productSpaceId, refresh])

  const connect = useCallback(async (connectorId: ConnectorId): Promise<void> => {
    if (!scopeRef.current) return
    // The transition itself arrives via connectors:changed (and the direct
    // return value is only a same-tick backstop for a dropped push).
    const instance = await window.electronAPI.connectorsConnect(connectorId)
    const scope = scopeRef.current
    if (instance && scope) {
      setInstances(current => {
        const others = current.filter(row => row.connectorId !== connectorId)
        return [...others, instance]
      })
    }
  }, [])

  // POO-577 复审 8: the「再试一次」click — a mirror of the manual click path
  // (ConnectorMarketView.handleConnect): no RPC when the card is already
  // connected, and a rejected connect surfaces the SAME honest per-connector
  // copy instead of dying as an unhandled rejection.
  // POO-638 card C (评审修订 4): the failure push's connectorId widened to
  // AnyConnectorId — a TOOL id retries through the CREDENTIAL WIZARD now:
  // requesting it open replaces the old silent early-return (the wizard owns
  // the tool connect, never connectorsConnect).
  const retryFromToast = useCallback((connectorId: AnyConnectorId): void => {
    if (isToolConnectorId(connectorId)) {
      requestToolConnect(connectorId)
      return
    }
    if (instancesRef.current.some(row => row.connectorId === connectorId && row.status === 'connected')) return
    void connect(connectorId).catch(() => {
      if (connectorId === 'feishu') toast.error(t('connector.feishu.connectFailed'))
      else if (connectorId === 'dingtalk') toast.error(t('connector.dingtalk.connectFailed'))
      else if (connectorId === 'wecom') toast.error(t('connector.wecom.connectFailed'))
      else toast.error(t('connector.fail.generic'))
    })
  }, [connect, requestToolConnect, t])

  // Live sync: only THIS scope's transitions are applied. A connect that
  // failed surfaces one honest toast with a「再试一次」action — declared
  // AFTER `connect`, which the toast's action re-issues.
  useEffect(() => {
    const off = window.electronAPI?.onConnectorsChanged?.((update) => {
      const scope = scopeRef.current
      if (!scope) return
      if (update.accountId !== scope.accountId || update.productSpaceId !== scope.productSpaceId) return
      setInstances(Array.isArray(update.instances) ? update.instances : [])
      const failure = update.lastConnectFailure
      if (!failure) return
      // POO-577 U5-3: a CANCEL is not a failure — no toast at all (the card
      // quietly returns to「+」). Not in the key maps anymore either.
      if (failure.reason === 'user_cancelled') return
      // POO-638 card C (评审修订 4口径): a TOOL failure surfaces in the
      // credential wizard's inline error. Record the bucket for the wizard
      // FIRST (always — even when the toast below dedupes), then toast only
      // the reason-specific, {{name}}-free sentence — and only while the
      // wizard is NOT already holding this seat (no double surfacing).
      if (isToolConnectorId(failure.connectorId)) {
        setLastToolFailure({
          connectorId: failure.connectorId,
          reason: failure.reason,
          ...(failure.detail !== undefined ? { detail: failure.detail } : {}),
        })
        if (toolWizardConnectorIdRef.current === failure.connectorId) return
        const now = Date.now()
        for (const [key, at] of recentFailureToasts) {
          if (now - at >= failureToastDedupeMs) recentFailureToasts.delete(key)
        }
        const dedupeKey = `${failure.connectorId}::${failure.reason}::${failure.detail ?? ''}`
        const lastShownAt = recentFailureToasts.get(dedupeKey) ?? 0
        if (now - lastShownAt < failureToastDedupeMs) return
        recentFailureToasts.set(dedupeKey, now)
        const toolKey = TOOL_FAILURE_REASON_KEYS.has(failure.reason)
          ? FAILURE_TOAST_KEYS[failure.reason]!
          : 'connector.fail.generic'
        toast.error(t(toolKey), {
          action: {
            label: t('connector.fail.retry'),
            onClick: () => retryFromToast(failure.connectorId),
          },
          duration: FAILURE_TOAST_DURATION_MS,
        })
        return
      }
      // POO-577 U5-2: dedupe — the same connector+reason(+detail) toasts
      // only once within 3s (double pushes of the same death stay one toast).
      const now = Date.now()
      for (const [key, at] of recentFailureToasts) {
        if (now - at >= failureToastDedupeMs) recentFailureToasts.delete(key)
      }
      const dedupeKey = `${failure.connectorId}::${failure.reason}::${failure.detail ?? ''}`
      const lastShownAt = recentFailureToasts.get(dedupeKey) ?? 0
      if (now - lastShownAt < failureToastDedupeMs) return
      recentFailureToasts.set(dedupeKey, now)
      // POO-577 复审 4: copy selection — the detail bucket's sentence FIRST
      // (FROOT-06's path_too_long and the classification table's tool_error
      // must speak; the reason family is the FALLBACK), then the generic one.
      const keys = failure.connectorId === 'wechat' ? WECHAT_FAILURE_TOAST_KEYS : FAILURE_TOAST_KEYS
      const detailSuffix = failure.detail ? DETAIL_KEY_SUFFIX[failure.detail] : undefined
      const detailKey = detailSuffix ? `connector.fail.detail.${detailSuffix}` : null
      const key = detailKey ?? keys[failure.reason] ?? 'connector.fail.generic'
      const name = t(`connector.bundle.${failure.connectorId}.name`)
      // POO-577 U5-1: the「再试一次」action re-issues the SAME connect, and
      // the toast stays 8s.
      toast.error(t(key, { name }), {
        action: {
          label: t('connector.fail.retry'),
          onClick: () => retryFromToast(failure.connectorId),
        },
        duration: FAILURE_TOAST_DURATION_MS,
      })
    })
    return off
  }, [retryFromToast, t])

  const disconnect = useCallback(async (connectorId: AnyConnectorId): Promise<void> => {
    if (!scopeRef.current) return
    await window.electronAPI.connectorsDisconnect(connectorId)
    // The removal arrives via connectors:changed; nothing optimistic here —
    // a failed disconnect keeps the card connected.
  }, [])

  return useMemo(() => ({
    instances,
    loading,
    connect,
    disconnect,
    toolWizardConnectorId,
    lastToolFailure,
    requestToolConnect,
    dismissToolWizard,
  }), [connect, disconnect, dismissToolWizard, instances, lastToolFailure, loading, requestToolConnect, toolWizardConnectorId])
}
