import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AuditLine, PairRecord, PairRequestedEvent } from '@polo-ai/shared/protocol'
import { extAccessErrorI18nKey } from '@polo-ai/shared/protocol/external-access-codes'
import { readRpcErrorCode } from '../../shared/rpc-error-bridge'

/**
 * POO-670 C3 — the data seam of the「外部访问」settings page (and of nothing
 * else: the AppShell overlays ride the push atoms, the directory bridge rides
 * its own subscription). Everything goes through the C0 invokeCoded sextet +
 * push listeners; this hook never invents a channel.
 *
 * Re-read discipline: the page holds no writable mirror — every push
 * (`extAccess:changed` on any pair-store mutation, `pairRequested`/
 * `pairResolved` on the lifecycle, `confirmResolved` for fresh audit rows)
 * triggers a fresh `listPairs`/`auditTail` read, so two windows converge on
 * the same truth and a revoke in window A empties the list in window B.
 *
 * The audit FILE PATH is display-only (never a channel; the block offers
 * path + copy, no「打开」bridge by plan 裁决 3). POO-670 review P2-4: the
 * SERVER is the path authority — `auditTail` may carry `filePath` (optional
 * contract field, the real CONFIG_DIR derivation that honors
 * `POLO_AI_CONFIG_DIR`); when the response carries it, it wins. The
 * renderer-side `<home>/.polo-ai/external-access/audit.jsonl` inference is
 * only the fallback for a server that predates the field (and a failed home
 * read leaves the path unset rather than fabricated).
 */

/** The audit block shows the most recent tail; the server caps at 200. */
export const EXT_ACCESS_AUDIT_TAIL_LIMIT = 200

/** Coded failure → i18n key: EXT_ACCESS_* codes have per-code copy, the rest
 * fall to the page's generic action-failed sentence. */
export function extAccessActionErrorKey(error: unknown): string {
  const code = readRpcErrorCode(error)
  if (code && code.startsWith('EXT_ACCESS_')) return extAccessErrorI18nKey(code)
  return 'settings.externalAccess.actionFailed'
}

/** Remaining ms until `iso` (negative once past); null when there is no deadline. */
export function remainingMs(iso: string | undefined, now: number): number | null {
  if (!iso) return null
  const deadline = Date.parse(iso)
  if (Number.isNaN(deadline)) return null
  return deadline - now
}

/** `m:ss` countdown label; clamps at 0:00 for an already-past deadline. */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

/**
 * A once-per-second `now` tick while `active` — the countdown faces re-render
 * without any store churn. Pauses when nothing is pending.
 */
export function useNowTick(active: boolean, tickMs = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), tickMs)
    return () => clearInterval(timer)
  }, [active, tickMs])
  return now
}

export interface ExternalAccessController {
  /** The global kill switch as the server currently holds it. */
  enabled: boolean
  /** Pending requests, soonest deadline first. */
  pendingPairs: PairRecord[]
  /**
   * The `pairRequested` push payloads seen by THIS renderer, by pairId. The
   * pending card's PID / CLI version ride these (the PairRecord contract
   * carries neither — they are requester self-reported push facts); a page
   * opened after the push renders '—' for the missing fields.
   */
  requestedPairEvents: Record<string, PairRequestedEvent>
  /** Approved pairings, most recently approved first. */
  authorizedPairs: PairRecord[]
  /** Recent audit tail (server-capped 200), newest first. */
  auditLines: AuditLine[]
  /** Display-only audit file path — the auditTail response's server-authoritative
   * `filePath` when carried, else the home-dir inference (null until one lands). */
  auditFilePath: string | null
  loading: boolean
  /** i18n key of the load failure (null while fine). */
  errorKey: string | null
  /** Bumps on every successful write — drives the busy faces. */
  acting: boolean
  refresh: () => void
  setEnabled: (next: boolean) => Promise<boolean>
  respondPair: (pairId: string, allow: boolean) => Promise<boolean>
  revokePair: (pairId: string) => Promise<boolean>
  clearError: () => void
}

export function useExternalAccess(): ExternalAccessController {
  const [enabled, setEnabledState] = useState(true)
  const [pairs, setPairs] = useState<PairRecord[]>([])
  const [requestedPairEvents, setRequestedPairEvents] = useState<Record<string, PairRequestedEvent>>({})
  const [auditLines, setAuditLines] = useState<AuditLine[]>([])
  const [auditFilePath, setAuditFilePath] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [errorKey, setErrorKey] = useState<string | null>(null)
  const [acting, setActing] = useState(false)
  const generationRef = useRef(0)

  const refresh = useCallback(() => {
    const generation = ++generationRef.current
    // Both reads ride invokeCoded: a coded EXT_ACCESS_* failure lands as the
    // per-code copy; any other failure as the generic sentence. The previous
    // list stays on screen while a refresh is in flight.
    window.electronAPI.extAccessListPairs()
      .then((response) => {
        if (generation !== generationRef.current) return
        setEnabledState(response.enabled)
        setPairs(response.pairs)
        setErrorKey(null)
        setLoading(false)
      })
      .catch((error: unknown) => {
        if (generation !== generationRef.current) return
        setErrorKey(extAccessActionErrorKey(error))
        setLoading(false)
      })
    window.electronAPI.extAccessAuditTail(EXT_ACCESS_AUDIT_TAIL_LIMIT)
      .then((response) => {
        if (generation !== generationRef.current) return
        setAuditLines(response.lines)
        // P2-4 lenient read: prefer the server's authoritative path when the
        // response carries it (an empty/absent field keeps whatever the
        // home-dir inference already produced — never clobbered back to null).
        if (typeof response.filePath === 'string' && response.filePath.length > 0) {
          setAuditFilePath(response.filePath)
        }
      })
      .catch((error: unknown) => {
        if (generation !== generationRef.current) return
        setErrorKey(extAccessActionErrorKey(error))
      })
  }, [])

  // Initial read + the push-driven re-reads (see the header comment).
  useEffect(() => {
    refresh()
    const unsubs = [
      window.electronAPI.onExtAccessChanged(() => refresh()),
      window.electronAPI.onExtAccessPairRequested((event) => {
        // The pending card's PID / CLI version ride the push payload (not in
        // the PairRecord contract) — stash it alongside the re-read.
        setRequestedPairEvents(previous => ({ ...previous, [event.pairId]: event }))
        refresh()
      }),
      window.electronAPI.onExtAccessPairResolved(() => refresh()),
      window.electronAPI.onExtAccessConfirmResolved(() => refresh()),
    ]
    return () => { for (const unsub of unsubs) unsub() }
  }, [refresh])

  // Display-only audit path fallback (never a channel): <home>/.polo-ai/external-access/audit.jsonl.
  // Fills ONLY a still-unset path — whichever of this read and the auditTail
  // response lands first, the server's filePath (P2-4) keeps priority and this
  // inference never overwrites it.
  useEffect(() => {
    let cancelled = false
    window.electronAPI.getHomeDir()
      .then((homeDir) => {
        if (!cancelled && homeDir) {
          setAuditFilePath((current) => current ?? `${homeDir}/.polo-ai/external-access/audit.jsonl`)
        }
      })
      .catch(() => {
        // A failed home read leaves the path unset — the row renders without
        // a path instead of a fabricated one.
      })
    return () => { cancelled = true }
  }, [])

  const withActing = useCallback(async (write: () => Promise<unknown>): Promise<boolean> => {
    setActing(true)
    try {
      await write()
      setErrorKey(null)
      // The server pushes `extAccess:changed` on every pair-store mutation,
      // which re-reads through the listener above; the awaited refresh here
      // covers environments without pushes (isolated tests) deterministically.
      refresh()
      return true
    } catch (error) {
      setErrorKey(extAccessActionErrorKey(error))
      return false
    } finally {
      setActing(false)
    }
  }, [refresh])

  const setEnabled = useCallback((next: boolean) => (
    withActing(() => window.electronAPI.extAccessSetEnabled(next))
  ), [withActing])

  const respondPair = useCallback((pairId: string, allow: boolean) => (
    withActing(() => window.electronAPI.extAccessPairRespond(pairId, allow))
  ), [withActing])

  const revokePair = useCallback((pairId: string) => (
    withActing(() => window.electronAPI.extAccessRevokePair(pairId))
  ), [withActing])

  const pendingPairs = useMemo(() => (
    pairs
      .filter(pair => pair.status === 'pending')
      .sort((a, b) => Date.parse(a.expiresAt ?? a.createdAt) - Date.parse(b.expiresAt ?? b.createdAt))
  ), [pairs])

  const authorizedPairs = useMemo(() => (
    pairs
      .filter(pair => pair.status === 'approved')
      .sort((a, b) => Date.parse(b.approvedAt ?? b.createdAt) - Date.parse(a.approvedAt ?? a.createdAt))
  ), [pairs])

  const auditNewestFirst = useMemo(() => (
    [...auditLines].sort((a, b) => b.seq - a.seq)
  ), [auditLines])

  const clearError = useCallback(() => setErrorKey(null), [])

  return {
    enabled,
    pendingPairs,
    requestedPairEvents,
    authorizedPairs,
    auditLines: auditNewestFirst,
    auditFilePath,
    loading,
    errorKey,
    acting,
    refresh,
    setEnabled,
    respondPair,
    revokePair,
    clearError,
  }
}
