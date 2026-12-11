/**
 * POO-326 U7: the admin-entries display gates (contract C6) for the three
 * embedded console entries, read through the trusted local RPC
 * (`admin:listAdminEntries`). One instance lives in App and is shared via
 * AppShellContext — the readers are the TopBar/menu gates; the refresh
 * triggers are login-ready, window focus, menu open, leaving an embedded
 * console tab (all throttled), a forced read after a creation, and one
 * forced read after a `creator_qualification_required` refusal.
 *
 * Failure semantics: a failed read keeps the last cache (gates stay as they
 * were); a failed read with NO cache hides the creator-center and
 * create-enterprise gates (fail closed). The enterprise-admin gate keeps its
 * existing space/role condition and is computed by the caller, so a read
 * failure never touches it. `canCreate` and `consoleHandoff` are interpreted
 * by the capability/gate helpers in `lib/admin-console-session.ts` — a
 * missing or malformed value degrades that one gate only.
 *
 * POO-326 review 阻塞4: the cache, the 60s throttle clock and the single
 * flight are bound to the ACCOUNT — any account change (login, switch,
 * logout) drops the previous account's gates and clock and forces one read,
 * so a 60s-window account switch can never show the previous account's
 * eligibility, and a new account's failed read cannot keep riding the old
 * cache. The same account-generation guard strands an in-flight read of the
 * outgoing account so a late answer cannot repopulate the cache.
 */
import { useCallback, useEffect, useInsertionEffect, useRef, useState } from 'react'
import type { AdminEntries } from '@polo-ai/shared/admin/types'

/** Minimum spacing between two throttled entries reads (rule 08 cadence). */
export const ADMIN_ENTRIES_MIN_INTERVAL_MS = 60_000

export interface AdminEntriesController {
  /** Last successfully normalized payload, or the pre-failure cache, or null. */
  entries: AdminEntries | null
  /**
   * False after a failed read with no cache: the creator-center and
   * create-enterprise gates must hide (fail closed) while the cache is empty.
   */
  usable: boolean
  /**
   * Throttled read: skipped while a read is in flight or within 60s of the
   * last successful one. Safe to call from high-frequency triggers.
   */
  refreshIfStale: () => void
  /**
   * Unthrottled read (creation success, qualification refusal). Still
   * single-flight.
   */
  refreshNow: () => void
}

export function useAdminEntries(accountId: string | null): AdminEntriesController {
  const [entries, setEntries] = useState<AdminEntries | null>(null)
  const [usable, setUsable] = useState(false)
  const inFlightRef = useRef(false)
  const lastSuccessAtRef = useRef(0)
  const entriesRef = useRef<AdminEntries | null>(null)
  useInsertionEffect(() => {
    entriesRef.current = entries
  })

  // Account generation: bumped on every account change; a read whose answer
  // lands under a stale generation is discarded whole (blocked single-flight
  // is freed so the NEW account's forced read can start).
  const generationRef = useRef(0)

  // The account identity mirror (set by the effect below BEFORE any read can
  // run) — reads answer "is this account still the one?" and refuse to mint
  // an RPC while signed out.
  const accountRef = useRef<string | null | undefined>(undefined)

  const read = useCallback(async () => {
    // No entries RPC for a signed-out account (阻塞4: the gates are dead
    // while the identity is gone; a trigger leaking past the callers must
    // not mint a doomed read).
    if (!accountRef.current) return
    if (inFlightRef.current) return
    inFlightRef.current = true
    const generation = generationRef.current
    try {
      const result = await window.electronAPI.adminListEntries()
      if (generation !== generationRef.current) return // account changed mid-flight
      if (result.success) {
        const { success: _success, ...payload } = result
        setEntries(payload)
        setUsable(true)
        lastSuccessAtRef.current = Date.now()
      } else {
        // Keep the cache; only the empty-cache gate state flips to hidden.
        setUsable(entriesRef.current !== null)
      }
    } catch {
      if (generation !== generationRef.current) return
      setUsable(entriesRef.current !== null)
    } finally {
      if (generation === generationRef.current) inFlightRef.current = false
    }
  }, [])

  // 阻塞4: any account change clears the cache, the clock and the single
  // flight, then forces ONE read (undefined sentinel → the first effect run
  // counts as a change, which is the login-ready read itself).
  useEffect(() => {
    if (accountRef.current === accountId) return
    accountRef.current = accountId
    generationRef.current += 1
    inFlightRef.current = false
    lastSuccessAtRef.current = 0
    setEntries(null)
    setUsable(false)
    entriesRef.current = null
    if (accountId) void read()
  }, [accountId, read])

  const refreshIfStale = useCallback(() => {
    if (inFlightRef.current) return
    if (Date.now() - lastSuccessAtRef.current < ADMIN_ENTRIES_MIN_INTERVAL_MS) return
    void read()
  }, [read])

  const refreshNow = useCallback(() => {
    void read()
  }, [read])

  return { entries, usable, refreshIfStale, refreshNow }
}
