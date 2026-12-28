/**
 * POO-579 U2 (WSID-05) — surface the「工作区已重置」notice.
 *
 * The local main process pushes `workspaces:recoveryNotice` when a broken
 * workspace config had to be replaced by a NEW identity despite recoverable
 * data on disk (`source: 'created'`). Silent recoveries
 * (`recovered_backup` / `claimed_anchors` / `claimed_unique`) restore the
 * original identities transparently and never reach this toast.
 *
 * Mounted ONCE per window at the AppShell layer; the main process parks the
 * notice until a renderer subscribes (bounded post-connect retries), so a
 * normal cold start does not race this subscription.
 */

import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

export function useWorkspaceRecoveryNotice(): void {
  const { t } = useTranslation()

  useEffect(() => {
    const cleanup = window.electronAPI?.onWorkspacesRecoveryNotice?.((notice) => {
      if (notice.source !== 'created') return
      toast.info(t('workspace.reset.notice'), { duration: 10_000 })
    })
    return () => cleanup?.()
  }, [t])
}
