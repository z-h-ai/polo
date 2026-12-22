/**
 * RememberedGrantsSection (POO-425 U9, spec rule 08)
 *
 * Settings → Permissions →「已记住的授权」. Lists every persisted
 * "don't ask again" grant (all projects/workspaces in the file, not just the
 * active one), grouped by scope, with a per-row delete. Deleting a grant
 * makes Polo ask again the next time. Mounted at the end of
 * PermissionsSettingsPage; reuses the existing settings-page components.
 */

import { Fragment, useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type {
  RememberedGrant,
  RememberedGrantGroup,
  RememberedGrantKind,
} from '@polo-ai/shared/agent/core/remembered-grants'
import { SettingsSection, SettingsCard } from '@/components/settings'
import { Button } from '@/components/ui/button'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'

/** Key strings only — resolved via t() inside render (no module-level i18n).
 *  POO-472: the `website` kind is listed only from POO-474 (the store's
 *  project/workspace `list()` never returns website scopes today, so the
 *  label is unreachable until then — the key exists for type exhaustiveness
 *  and 474's 网站分组 reuses it). */
const KIND_LABEL_KEYS: Record<RememberedGrantKind, string> = {
  app_folder: 'settings.permissions.rememberedGrants.kindAppFolder',
  project_files: 'settings.permissions.rememberedGrants.kindProjectFiles',
  file: 'settings.permissions.rememberedGrants.kindFile',
  command_prefix: 'settings.permissions.rememberedGrants.kindCommand',
  mcp_tool: 'settings.permissions.rememberedGrants.kindMcpTool',
  website: 'settings.permissions.rememberedGrants.kindWebsite',
  // POO-473: the 本机预览页 grant kind — like `website`, listed only from
  // POO-474's 网站分组 (the key exists for type exhaustiveness and 474's
  // rendering; the store already persists and lists the records).
  localSite: 'settings.permissions.rememberedGrants.kindLocalSite',
}

export default function RememberedGrantsSection() {
  const { t } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()

  // null = still loading; [] = loaded and empty.
  const [groups, setGroups] = useState<RememberedGrantGroup[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [deletingKey, setDeletingKey] = useState<string | null>(null)
  // POO-391 U7: grants a「全部清除」round failed to remove (kept in the list),
  // null = no failed round to report.
  const [clearFailedCount, setClearFailedCount] = useState<number | null>(null)
  const [clearingAll, setClearingAll] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const list = await window.electronAPI?.listRememberedGrants?.()
      setGroups(Array.isArray(list) ? list : [])
      setLoadFailed(false)
      setClearFailedCount(null)
    } catch (error) {
      console.error('[RememberedGrantsSection] load failed:', error)
      setLoadFailed(true)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const grantKey = useCallback(
    (group: RememberedGrantGroup, grant: RememberedGrant) =>
      `${group.scopeKey}|${grant.kind}|${grant.pattern}`,
    [],
  )

  const handleDelete = useCallback(
    async (group: RememberedGrantGroup, grant: RememberedGrant) => {
      setDeletingKey(grantKey(group, grant))
      try {
        await window.electronAPI?.deleteRememberedGrant?.(group.scopeKey, grant.kind, grant.pattern)
        await refresh()
      } catch (error) {
        console.error('[RememberedGrantsSection] delete failed:', error)
        toast.error(t('settings.permissions.rememberedGrants.deleteFailed'))
      } finally {
        setDeletingKey(null)
      }
    },
    [grantKey, refresh, t],
  )

  // POO-391 U7: clear everything in one go. Confirm first, then fire every
  // delete in parallel (Promise.allSettled — no per-row serial waits); grants
  // whose delete failed stay in the list and the failure is counted.
  const handleClearAll = useCallback(async () => {
    if (!groups || groups.length === 0) return
    const confirmed = await requestConfirm({
      testId: 'remembered-grants-clear-all-confirm',
      title: t('settings.permissions.rememberedGrants.clearAllTitle'),
      description: t('settings.permissions.rememberedGrants.clearAllBody'),
      confirmLabel: t('settings.permissions.rememberedGrants.clearAllConfirm'),
      destructive: true,
    })
    if (!confirmed) return
    const snapshot = groups
    const entries = snapshot.flatMap((group) =>
      group.grants.map((grant) => ({ group, grant })),
    )
    setClearingAll(true)
    setClearFailedCount(null)
    try {
      const results = await Promise.allSettled(
        entries.map(({ group, grant }) =>
          window.electronAPI?.deleteRememberedGrant?.(group.scopeKey, grant.kind, grant.pattern),
        ),
      )
      const failedKeys = new Set(
        entries
          .filter((_entry, index) => results[index]?.status === 'rejected')
          .map(({ group, grant }) => grantKey(group, grant)),
      )
      if (failedKeys.size === 0) {
        setGroups([])
      } else {
        // Keep exactly the grants that failed; drop the emptied groups.
        setGroups(
          snapshot
            .map((group) => ({
              ...group,
              grants: group.grants.filter((grant) => failedKeys.has(grantKey(group, grant))),
            }))
            .filter((group) => group.grants.length > 0),
        )
        setClearFailedCount(failedKeys.size)
      }
    } finally {
      setClearingAll(false)
    }
  }, [groups, grantKey, requestConfirm, t])

  return (
    <SettingsSection
      title={t('settings.permissions.rememberedGrants.title')}
      description={t('settings.permissions.rememberedGrants.description')}
      action={
        <Button
          variant="outline"
          size="sm"
          data-testid="remembered-grants-clear-all"
          disabled={clearingAll || groups === null || groups.length === 0}
          onClick={() => void handleClearAll()}
        >
          {t('settings.permissions.rememberedGrants.clearAll')}
        </Button>
      }
    >
      {clearFailedCount !== null && (
        <p data-testid="remembered-grants-clear-failed" className="pl-1 text-sm text-destructive">
          {t('settings.permissions.rememberedGrants.clearAllPartialFailed', { count: clearFailedCount })}
        </p>
      )}
      <SettingsCard className="p-0">
        {loadFailed ? (
          <div className="px-4 py-3.5 text-sm text-muted-foreground">
            {t('settings.permissions.rememberedGrants.loadFailed')}
          </div>
        ) : groups !== null && groups.length === 0 ? (
          <div className="p-8 text-center text-muted-foreground">
            <p className="text-sm">{t('settings.permissions.rememberedGrants.empty')}</p>
          </div>
        ) : groups === null ? (
          <div className="px-4 py-3.5 text-sm text-muted-foreground">
            {t('common.loading')}
          </div>
        ) : (
          groups.map((group) => (
            <Fragment key={group.scopeKey}>
              <div
                className="px-4 py-2 text-xs font-semibold text-muted-foreground bg-muted/30"
                data-testid="remembered-grant-group"
              >
                {group.scopeKind === 'project'
                  ? t('settings.permissions.rememberedGrants.groupProject', { name: group.label })
                  : t('settings.permissions.rememberedGrants.groupWorkspace', { name: group.label })}
              </div>
              {group.grants.map((grant) => (
                <div
                  key={`${group.scopeKey}|${grant.kind}|${grant.pattern}`}
                  className="flex items-center gap-3 px-4 py-3"
                  data-testid="remembered-grant-row"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-sm">
                      <span className="text-xs font-mono text-muted-foreground bg-muted px-2 py-0.5 rounded shrink-0">
                        {t(KIND_LABEL_KEYS[grant.kind])}
                      </span>
                      <span className="truncate">{grant.label}</span>
                    </div>
                    <div className="flex items-center gap-2 mt-0.5">
                      <span className="text-xs text-muted-foreground font-mono truncate">
                        {grant.pattern}
                      </span>
                      <span className="text-xs text-foreground/40 whitespace-nowrap shrink-0">
                        {t('settings.permissions.rememberedGrants.allowedAt', {
                          date: new Date(grant.createdAt).toLocaleString(),
                        })}
                      </span>
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive"
                    aria-label={t('settings.permissions.rememberedGrants.deleteOne')}
                    title={t('common.delete')}
                    disabled={deletingKey !== null || clearingAll}
                    onClick={() => void handleDelete(group, grant)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
            </Fragment>
          ))
        )}
      </SettingsCard>
      {/* Clear-all confirmation — rendered through the shared dialog. */}
      {confirmElement}
    </SettingsSection>
  )
}
