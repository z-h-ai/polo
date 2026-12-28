/**
 * POO-579 U2 (WSID-05) — surface the「工作区已重置」notice.
 *
 * The local main process parks a `WorkspacesRecoveryNotice` when a broken
 * workspace config had to be replaced by a NEW identity despite recoverable
 * data on disk (`source: 'created'`) AND the user did not deliberately reset
 * (`deliberateReset` outcomes never notify — review round 2). Silent
 * recoveries (`recovered_backup` / `claimed_anchors` / `claimed_unique`)
 * restore the original identities transparently and never reach this toast.
 *
 * POO-579 review 2: the notice is PULLED, not pushed — mount-time invoke of
 * `workspaces:recoveryTake` (one-shot; main clears it on take). Pull removes
 * the delivery race of the old push + retimer schedule, but the pull itself
 * is exactly-once Main-side: whoever invokes first drains the parked notice.
 * POO-579 review round 2: the effect therefore guards with a REF ("this
 * mount already handled it") instead of a cleanup-time `canceled` flag —
 * under React 18 StrictMode the effect runs mount→cleanup→mount and the
 * first invoke already drained the notice, so discarding its `.then` result
 * as "canceled" would silently DROP the toast. `toast.info` is an
 * imperative global call — firing it after unmount is harmless.
 * Mounted ONCE per window at the AppShell layer.
 */

import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

export function useWorkspaceRecoveryNotice(): void {
  const { t } = useTranslation()
  const handledRef = useRef(false)

  useEffect(() => {
    // One pull per MOUNTED INSTANCE: StrictMode's second effect run (and any
    // [t]-triggered rerun) must not re-invoke — the first invoke already
    // drained the notice and will still deliver its toast below.
    if (handledRef.current) return
    handledRef.current = true
    void window.electronAPI?.takeWorkspacesRecoveryNotice?.().then((notice) => {
      if (!notice) return
      if (notice.source !== 'created') return
      toast.info(t('toast.workspaceResetNotice'), { duration: 10_000 })
    }).catch(() => {
      // Best-effort surface — a failed pull must not break startup.
    })
  }, [t])
}
