/**
 * POO-578 U7 / 复审 P1 — the pairing-prompt state machine behind
 * ConnectorPairingDialog.
 *
 * Owns THREE concerns for its host (ConnectorMarketView AND FirstRunSetupDialog
 * mount their own instance — PAIR-11: the first-run window prompts the same way):
 *
 * 1. AUTO-RAISE (一次性): a connector row observed crossing 非 connected →
 *    connected WITH a messaging package and NO owner opens that connector's
 *    pairing dialog once per instance key per app session. The trigger is the
 *    OBSERVED transition — a freshly mounted hook that only ever sees an
 *    already-connected row (app restart, boot-restored binding) stays quiet.
 *    BOTH the prompted keys and the last-seen statuses live at MODULE level
 *    (the useConnectors failure-toast dedupe precedent): the two hosts mount
 *    simultaneously (the connector tab is persistent, the first-run window
 *    keeps its hook alive while dismissed), so a per-instance Set would let
 *    BOTH dialogs open on the same transition. With the shared state, the
 *    second host's effect runs after the first in the same commit, sees the
 *    key taken, and skips — exactly one dialog, exactly one paired toast.
 * 2. THE CODE: while a dialog is open the ONE-TIME claim code is fetched over
 *    `connectorsClaimCode` — expiresAt drives the refresh timer, every
 *    instances rewrite (the connectors:changed push replaces the array)
 *    re-requests, and a null answer schedules a bounded retry (same cadence
 *    as the store's create interval) so a transient miss recovers instead of
 *    dead-ending on the unavailable line. The main-side handler answers the
 *    STILL-LIVE code on re-requests (peek first), so these refetches are
 *    idempotent — they never invalidate the code the user is about to send.
 * 3. SETTLE: the owner appearing (the pushed row carries `owner`) closes the
 *    dialog and toasts the paired confirmation; a vanished row (disconnect
 *    mid-pairing) closes quietly.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { CONNECTOR_PACKAGES, type ConnectionInstance, type ConnectorId } from '@polo-ai/shared/connectors'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'

/** How often a null (unavailable) answer is retried while the dialog stays open. */
export const PAIRING_CODE_RETRY_MS = 5_000

/**
 * PAIR-01 微信修正（真机 e2e C11）：how long after `connectedAt` a FIRST-SEEN
 * connected row still counts as "just connected". WeChat's row is written
 * ONLY on the gateway's 'connected' event (no observable connecting phase —
 * reconcileWechatInstanceFromEvent), so the transition trigger below can
 * never fire for a fresh WeChat connect; a first sight of a row whose
 * connectedAt is inside this window IS the completed connect. Missing or
 * older connectedAt (restart-restored rows, PAIR-09) stays quiet.
 */
export const PAIRING_FRESH_CONNECT_MS = 60_000

/**
 * POO-578 复审 P1: MODULE-level pairing state — shared by every hook instance
 * in the app session (the double-host double-dialog fix). Module state on
 * purpose: the hosts re-mount per view, the once-per-key promise must not
 * reset with them.
 */
const promptedKeys = new Set<string>()
/** The last SEEN status per instance key — the auto-raise needs a TRANSITION. */
const lastSeenStatus = new Map<string, string>()

/** Testability seam: the null-retry cadence (production 5s). */
let pairingCodeRetryMs = PAIRING_CODE_RETRY_MS
export function setPairingCodeRetryMsForTests(ms: number | null): void {
  pairingCodeRetryMs = ms ?? PAIRING_CODE_RETRY_MS
}

/** Testability seam: the wall clock for the fresh-connect judgement (production Date.now). */
let pairingNow: () => number = () => Date.now()
export function setPairingPromptNowForTests(now: (() => number) | null): void {
  pairingNow = now ?? (() => Date.now())
}

/**
 * Testability seam: wipe the module-level pairing state between tests (a real
 * app session never resets it — that is the point).
 */
export function __resetPairingPromptStateForTests(): void {
  promptedKeys.clear()
  lastSeenStatus.clear()
}

export interface ConnectorPairingPromptApi {
  /** The connector whose pairing dialog should render; null = closed. */
  activeConnectorId: ConnectorId | null
  /** The live six-digit code; null while unavailable (never fabricated). */
  code: string | null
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

  const scopeKey = useCallback((connectorId: ConnectorId): string => {
    return accountId && productSpaceId ? `${accountId}::${productSpaceId}::${connectorId}` : connectorId
  }, [accountId, productSpaceId])

  // 1. Auto-raise on the observed 非 connected → connected(unclaimed, messaging)
  // transition — OR, for rows written straight into 'connected' (WeChat: the
  // gateway only writes the row on its 'connected' event, so there is no
  // observable connecting phase), on a FIRST SIGHT of a row whose connectedAt
  // is fresh (PAIRING_FRESH_CONNECT_MS). Restart-restored rows (old or missing
  // connectedAt) stay quiet — PAIR-09, the amber button is the way back. The
  // shared module state makes the SECOND host's effect (same commit, runs
  // after the first) see the key taken and skip.
  useEffect(() => {
    for (const pkg of CONNECTOR_PACKAGES) {
      if (!pkg.components.messaging) continue
      const row = instances.find(candidate => candidate.connectorId === pkg.id)
      const key = scopeKey(pkg.id)
      if (!row) {
        // An ABSENT row carries no transition evidence — forget the last
        // status, so the mount-time empty list (useConnectors' async GET)
        // never reads as idle→connected on the first fill.
        lastSeenStatus.delete(key)
        continue
      }
      const previous = lastSeenStatus.get(key)
      lastSeenStatus.set(key, row.status)
      if (row.status !== 'connected' || row.owner !== undefined) continue
      if (promptedKeys.has(key)) continue
      const isTransition = previous !== undefined && previous !== 'connected'
      const isFreshFirstSight = previous === undefined
        && typeof row.connectedAt === 'string'
        && pairingNow() - new Date(row.connectedAt).getTime() < PAIRING_FRESH_CONNECT_MS
      if (!isTransition && !isFreshFirstSight) continue
      promptedKeys.add(key)
      setActiveConnectorId(pkg.id)
    }
  }, [instances, scopeKey])

  // 3. Settle: owner appears → close + the paired toast; row gone → close quietly.
  // Only the host whose dialog is actually open acts — the shared auto-raise
  // state keeps the sibling host's activeConnectorId null, so the paired toast
  // fires exactly once.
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
  // instances rewrite re-requests (a voided code is replaced, not dead-locked;
  // the main-side peek keeps the LIVE code stable across those refetches); a
  // null answer retries on a bounded cadence instead of dead-ending.
  useEffect(() => {
    if (!activeConnectorId) {
      setCode(null)
      setExpiresAt(null)
      return
    }
    let cancelled = false
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const schedule = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
      const timer = setTimeout(fn, ms)
      timer.unref?.()
      return timer
    }
    const fetchCode = async (): Promise<void> => {
      try {
        const claimed = await window.electronAPI?.connectorsClaimCode?.(activeConnectorId)
        if (cancelled) return
        if (claimed?.code) {
          setCode(claimed.code)
          setExpiresAt(claimed.expiresAt)
          const expiresIn = Math.max(0, new Date(claimed.expiresAt).getTime() - Date.now())
          refreshTimer = schedule(() => { void fetchCode() }, expiresIn)
        } else {
          setCode(null)
          setExpiresAt(null)
          retryTimer = schedule(() => { void fetchCode() }, pairingCodeRetryMs)
        }
      } catch {
        if (cancelled) return
        setCode(null)
        setExpiresAt(null)
        retryTimer = schedule(() => { void fetchCode() }, pairingCodeRetryMs)
      }
    }
    void fetchCode()
    return () => {
      cancelled = true
      if (refreshTimer !== undefined) clearTimeout(refreshTimer)
      if (retryTimer !== undefined) clearTimeout(retryTimer)
    }
  }, [activeConnectorId, instances])

  const openPairing = useCallback((connectorId: ConnectorId): void => {
    // Marking here too: once the user has been shown (or opened) the dialog
    // for this instance this session, the auto-raise never nags again — the
    // amber button remains the way back.
    promptedKeys.add(scopeKey(connectorId))
    setActiveConnectorId(connectorId)
  }, [scopeKey])

  const closePairing = useCallback((): void => {
    setActiveConnectorId(null)
  }, [])

  return { activeConnectorId, code, openPairing, closePairing }
}
