import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { isToolConnectorId, type AnyConnectorId, type ConnectionInstance, type ConnectorFailureDetail, type ConnectorId } from '@polo-ai/shared/connectors'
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
  disconnect: (connectorId: ConnectorId) => Promise<void>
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

}

/**
 * POO-577 U5: the shared `detail` bucket → the i18n key suffix (camelCase,
 * U0's connector.fail.detail.* keys; same-name string mapping).
 */
const DETAIL_TOAST_KEY_SUFFIX: Record<ConnectorFailureDetail, string> = {
  not_confirmed: 'notConfirmed',
  network: 'network',
  permission_missing: 'permissionMissing',
  tool_error: 'toolError',
  path_too_long: 'pathTooLong',
  qr_expired: 'qrExpired',
  // POO-635/636: the application-connection「密钥无效/过期」bucket.
  key_invalid: 'keyInvalid',
}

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

  // Reload on every scope change (primitive identity); a scope gap empties
  // the view.
  useEffect(() => {
    const generation = ++generationRef.current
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
  // POO-635/636 评审修订 2: the failure push's connectorId widened to
  // AnyConnectorId, so the param widens too — a TOOL id early-returns here
  // (tool seats never ride connectorsConnect; card C's wizard re-connects
  // them instead of this messaging retry path).
  const retryFromToast = useCallback((connectorId: AnyConnectorId): void => {
    if (isToolConnectorId(connectorId)) return
    if (instancesRef.current.some(row => row.connectorId === connectorId && row.status === 'connected')) return
    void connect(connectorId).catch(() => {
      if (connectorId === 'feishu') toast.error(t('connector.feishu.connectFailed'))
      else if (connectorId === 'dingtalk') toast.error(t('connector.dingtalk.connectFailed'))
      else if (connectorId === 'wecom') toast.error(t('connector.wecom.connectFailed'))
      else toast.error(t('connector.fail.generic'))
    })
  }, [connect, t])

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
      const detailSuffix = failure.detail ? DETAIL_TOAST_KEY_SUFFIX[failure.detail] : undefined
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

  const disconnect = useCallback(async (connectorId: ConnectorId): Promise<void> => {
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
  }), [connect, disconnect, instances, loading])
}
