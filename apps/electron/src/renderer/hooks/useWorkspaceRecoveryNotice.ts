/**
 * POO-579 U2 (WSID-05) — surface the「工作区已重置」notice.
 *
 * The local main process parks a `WorkspacesRecoveryNotice` when a broken
 * workspace config had to be replaced by a NEW identity despite recoverable
 * data on disk (`source: 'created'`). Silent recoveries
 * (`recovered_backup` / `claimed_anchors` / `claimed_unique`) restore the
 * original identities transparently and never reach this toast.
 *
 * POO-579 review 2: the notice is PULLED, not pushed — mount-time invoke of
 * `workspaces:recoveryTake` (one-shot; main clears it on take). Pull has no
 * race: however slowly this React tree mounts, the notice waits; the old
 * push + retimer schedule dropped it whenever the renderer booted slower
 * than 5s. Mounted ONCE per window at the AppShell layer — the first window
 * to take it shows the toast, the rest get null.
 */

import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

export function useWorkspaceRecoveryNotice(): void {
  const { t } = useTranslation()

  useEffect(() => {
    let canceled = false
    void window.electronAPI?.takeWorkspacesRecoveryNotice?.().then((notice) => {
      if (canceled || !notice) return
      if (notice.source !== 'created') return
      toast.info(t('toast.workspaceResetNotice'), { duration: 10_000 })
    }).catch(() => {
      // Best-effort surface — a failed pull must not break startup.
    })
    return () => {
      canceled = true
    }
  }, [t])
}
