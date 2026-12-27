/**
 * POO-516 V12 — the first-run SETUP window's state hook.
 *
 * The display condition is the MAIN-side `preferences:shouldShowSetup`
 * (SETUP-01/05/06/12: shown until the user skips it or any connector has
 * ever reached 'connected' in this space — the connectedOnceAt backfill is
 * main-side, see handlers/connectors.ts). The hook resolves it once per
 * mount; while unresolved the window renders nothing (no flash on slow
 * IPC). Every exit — 点外部 / Esc / × / 〔继续〕 — is the SAME exit
 * (dismissFirstRunSetup) and never auto-opens again (the home entry can
 * still reopen it).
 */
import { useCallback, useEffect, useState } from 'react'

export interface UseFirstRunSetupResult {
  /** null = still resolving (render nothing); true = show; false = stay closed. */
  open: boolean | null
  /** The one exit: records the dismissal and closes. */
  dismiss: () => Promise<void>
}

export function useFirstRunSetup(): UseFirstRunSetupResult {
  const [open, setOpen] = useState<boolean | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const shouldShow = await window.electronAPI?.shouldShowFirstRunSetup?.()
        if (!cancelled) setOpen(shouldShow === true)
      } catch {
        // A failed check must never wedge the window open (fail closed).
        if (!cancelled) setOpen(false)
      }
    })()
    return () => { cancelled = true }
  }, [])

  const dismiss = useCallback(async (): Promise<void> => {
    setOpen(false)
    try {
      await window.electronAPI?.dismissFirstRunSetup?.()
    } catch {
      // The window is already closed; a failed write surfaces on the next
      // mount's check instead of blocking this exit.
    }
  }, [])

  return { open, dismiss }
}
