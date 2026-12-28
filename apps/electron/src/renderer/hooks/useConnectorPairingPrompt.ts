/**
 * POO-578 U7 — the pairing-prompt state machine behind ConnectorPairingDialog.
 *
 * Owns THREE concerns for its host (ConnectorMarketView AND FirstRunSetupDialog
 * mount their own instance — PAIR-11: the first-run window prompts the same way):
 *
 * 1. AUTO-RAISE (一次性): a connector row observed crossing 非 connected →
 *    connected WITH a messaging package and NO owner opens that connector's
 *    pairing dialog once per instance key per app session. The trigger is the
 *    OBSERVED transition — a freshly mounted hook that only ever sees an
 *    already-connected row (app restart, boot-restored binding) stays quiet,
 *    and the per-key Set keeps a manual close from ever being followed by a
 *    surprise re-raise. The card's amber button can always re-open it.
 * 2. THE CODE: while a dialog is open the ONE-TIME claim code is fetched over
 *    `connectorsClaimCode` — expiresAt drives the refresh timer, and every
 *    instances rewrite (the connectors:changed push replaces the array)
 *    re-requests, so a voided code is replaced instead of dead-locking the
 *    dialog (the ConnectCard seat's N4 discipline, migrated).
 * 3. SETTLE: the owner appearing (the pushed row carries `owner`) closes the
 *    dialog and toasts the paired confirmation; a vanished row (disconnect
 *    mid-pairing) closes quietly.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { CONNECTOR_PACKAGES, type ConnectionInstance, type ConnectorId } from '@polo-ai/shared/connectors'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'

export interface ConnectorPairingPromptApi {
  /** The connector whose pairing dialog should render; null = closed. */
  activeConnectorId: ConnectorId | null
  /** The live six-digit code; null while unavailable (never fabricated). */
  code: string | null
  /** ISO expiry of `code` (drives the refresh; the dialog paints no countdown). */
  expiresAt: string | null
  /** The card's amber button — opens the dialog for that connector. */
  openPairing: (connectorId: ConnectorId) => void
  /** 稍后再发 / × / Esc / settle — closes the dialog. */
  closePairing: () => void
}

export function useConnectorPairingPrompt(instances: ConnectionInstance[]): ConnectorPairingPromptApi {
  const { t } = useTranslation()
  const spaceContext = useOptionalProductSpaceContext()
  const accountId = spaceContext?.accountId ?? null
  const productSpaceId = spaceContext?.activeProductSpaceId ?? null

  const [activeConnectorId, setActiveConnectorId] = useState<ConnectorId | null>(null)
  const [code, setCode] = useState<string | null>(null)
  const [expiresAt, setExpiresAt] = useState<string | null>(null)

  /** 本次应用会话内已弹过的实例键（auto AND manual — the user has seen it). */
  const promptedKeysRef = useRef(new Set<string>())
  /** The last SEEN status per instance key — the auto-raise needs a TRANSITION. */
  const lastStatusRef = useRef(new Map<string, string>())

  const scopeKey = useCallback((connectorId: ConnectorId): string => {
    return accountId && productSpaceId ? `${accountId}::${productSpaceId}::${connectorId}` : connectorId
  }, [accountId, productSpaceId])

  // 1. Auto-raise on the observed 非 connected → connected(unclaimed, messaging) transition.
  useEffect(() => {
    for (const pkg of CONNECTOR_PACKAGES) {
      if (!pkg.components.messaging) continue
      const row = instances.find(candidate => candidate.connectorId === pkg.id)
      const key = scopeKey(pkg.id)
      if (!row) {
        // An ABSENT row carries no transition evidence — forget the last
        // status, so the mount-time empty list (useConnectors' async GET)
        // never reads as idle→connected on the first fill.
        lastStatusRef.current.delete(key)
        continue
      }
      const previous = lastStatusRef.current.get(key)
      lastStatusRef.current.set(key, row.status)
      if (row.status !== 'connected' || row.owner !== undefined) continue
      // First sight (undefined previous) is NOT a transition — a restart or a
      // freshly mounted hook never auto-raises on boot-restored rows.
      if (previous === undefined || previous === 'connected') continue
      if (promptedKeysRef.current.has(key)) continue
      promptedKeysRef.current.add(key)
      setActiveConnectorId(pkg.id)
    }
  }, [instances, scopeKey])

  // 3. Settle: owner appears → close + the paired toast; row gone → close quietly.
  useEffect(() => {
    if (!activeConnectorId) return
    const row = instances.find(candidate => candidate.connectorId === activeConnectorId)
    if (row?.status === 'connected' && row.owner !== undefined) {
      setActiveConnectorId(null)
      toast.success(t('connector.pair.paired'))
      return
    }
    if (!row) setActiveConnectorId(null)
  }, [instances, activeConnectorId, t])

  // 2. The code for the OPEN connector — expiresAt-driven refresh; every
  // instances rewrite re-requests (a voided code is replaced, not dead-locked).
  useEffect(() => {
    if (!activeConnectorId) {
      setCode(null)
      setExpiresAt(null)
      return
    }
    let cancelled = false
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    const fetchCode = async (): Promise<void> => {
      try {
        const claimed = await window.electronAPI?.connectorsClaimCode?.(activeConnectorId)
        if (cancelled) return
        if (claimed?.code) {
          setCode(claimed.code)
          setExpiresAt(claimed.expiresAt)
          const expiresIn = Math.max(0, new Date(claimed.expiresAt).getTime() - Date.now())
          refreshTimer = setTimeout(() => { void fetchCode() }, expiresIn)
        } else {
          setCode(null)
          setExpiresAt(null)
        }
      } catch {
        if (!cancelled) {
          setCode(null)
          setExpiresAt(null)
        }
      }
    }
    void fetchCode()
    return () => {
      cancelled = true
      if (refreshTimer !== undefined) clearTimeout(refreshTimer)
    }
  }, [activeConnectorId, instances])

  const openPairing = useCallback((connectorId: ConnectorId): void => {
    // Marking here too: once the user has been shown (or opened) the dialog
    // for this instance this session, the auto-raise never nags again — the
    // amber button remains the way back.
    promptedKeysRef.current.add(scopeKey(connectorId))
    setActiveConnectorId(connectorId)
  }, [scopeKey])

  const closePairing = useCallback((): void => {
    setActiveConnectorId(null)
  }, [])

  return { activeConnectorId, code, expiresAt, openPairing, closePairing }
}
