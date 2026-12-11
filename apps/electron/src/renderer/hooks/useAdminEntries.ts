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
 */
import { useCallback, useInsertionEffect, useRef, useState } from 'react'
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

export function useAdminEntries(): AdminEntriesController {
  const [entries, setEntries] = useState<AdminEntries | null>(null)
  const [usable, setUsable] = useState(false)
  const inFlightRef = useRef(false)
  const lastSuccessAtRef = useRef(0)
  const entriesRef = useRef<AdminEntries | null>(null)
  useInsertionEffect(() => {
    entriesRef.current = entries
  })

  const read = useCallback(async () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    try {
      const result = await window.electronAPI.adminListEntries()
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
      setUsable(entriesRef.current !== null)
    } finally {
      inFlightRef.current = false
    }
  }, [])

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
