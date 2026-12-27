import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { ConnectionInstance, ConnectorId } from '@polo-ai/shared/connectors'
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
 */
export interface ConnectorsApi {
  /** Non-idle instances of the CURRENT scope ('connecting'/'connected'). */
  instances: ConnectionInstance[]
  loading: boolean
  /** U3: wecom passes the modal's Test→Save credentials via options.wecomCredentials. */
  connect: (connectorId: ConnectorId, options?: { wecomCredentials?: { botId: string; secret: string; docMcpUrl?: string } }) => Promise<void>
  disconnect: (connectorId: ConnectorId) => Promise<void>
}

/**
 * POO-486 U3/U4: the failure-family → toast-key map (one honest sentence
 * per family). Unknown families degrade to the generic key — never a
 * fabricated success.
 */
const FAILURE_TOAST_KEYS: Record<string, string> = {
  user_cancelled: 'connector.fail.userCancelled',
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

  // Live sync: only THIS scope's transitions are applied. A connect that
  // failed surfaces one honest toast.
  useEffect(() => {
    const off = window.electronAPI?.onConnectorsChanged?.((update) => {
      const scope = scopeRef.current
      if (!scope) return
      if (update.accountId !== scope.accountId || update.productSpaceId !== scope.productSpaceId) return
      setInstances(Array.isArray(update.instances) ? update.instances : [])
      const failure = update.lastConnectFailure
      if (failure) {
        // POO-486 U1/U3/U4: one honest toast per failure family — the card
        // itself just returns to「未连接」. WeChat gets its own copy of the
        // shared families (see WECHAT_FAILURE_TOAST_KEYS).
        const keys = failure.connectorId === 'wechat' ? WECHAT_FAILURE_TOAST_KEYS : FAILURE_TOAST_KEYS
        const key = keys[failure.reason] ?? 'connector.fail.generic'
        toast.error(t(key))
      }
    })
    return off
  }, [t])

  const connect = useCallback(async (connectorId: ConnectorId, options?: { wecomCredentials?: { botId: string; secret: string; docMcpUrl?: string } }): Promise<void> => {
    if (!scopeRef.current) return
    // The transition itself arrives via connectors:changed (and the direct
    // return value is only a same-tick backstop for a dropped push).
    const instance = await window.electronAPI.connectorsConnect(connectorId, options)
    const scope = scopeRef.current
    if (instance && scope) {
      setInstances(current => {
        const others = current.filter(row => row.connectorId !== connectorId)
        return [...others, instance]
      })
    }
  }, [])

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
