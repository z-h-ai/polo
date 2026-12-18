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

/** Key strings only — resolved via t() inside render (no module-level i18n). */
const KIND_LABEL_KEYS: Record<RememberedGrantKind, string> = {
  app_folder: 'settings.permissions.rememberedGrants.kindAppFolder',
  project_files: 'settings.permissions.rememberedGrants.kindProjectFiles',
  file: 'settings.permissions.rememberedGrants.kindFile',
  command_prefix: 'settings.permissions.rememberedGrants.kindCommand',
  mcp_tool: 'settings.permissions.rememberedGrants.kindMcpTool',
}

export default function RememberedGrantsSection() {
  const { t } = useTranslation()

  // null = still loading; [] = loaded and empty.
  const [groups, setGroups] = useState<RememberedGrantGroup[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [deletingKey, setDeletingKey] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const list = await window.electronAPI?.listRememberedGrants?.()
      setGroups(Array.isArray(list) ? list : [])
      setLoadFailed(false)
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

  return (
    <SettingsSection
      title={t('settings.permissions.rememberedGrants.title')}
      description={t('settings.permissions.rememberedGrants.description')}
    >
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
                    disabled={deletingKey !== null}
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
    </SettingsSection>
  )
}
