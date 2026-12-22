/**
 * RememberedGrantsSection (POO-425 U9, spec rule 08)
 *
 * Settings → Permissions →「已记住的授权」. Lists every persisted
 * "don't ask again" grant (all projects/workspaces in the file, not just the
 * active one), grouped by scope, with a per-row delete. Deleting a grant
 * makes Polo ask again the next time. Mounted at the end of
 * PermissionsSettingsPage; reuses the existing settings-page components.
 *
 * POO-474: the same card gains the「网站」group at the top — the CURRENT
 * account's website/localSite forever records (「始终允许」 on a website or
 * local-preview card), one row per 账号+网站(类别), via the dedicated
 * listWebsiteGrants/deleteWebsiteGrant channels. Rows show the remembered
 * ACTION CATEGORY in UI wording (发消息、发布、评论 / 上传文件 / 运行脚本 /
 * 本机页面), the site name, the origin and the remember time. Session-level
 * grants never appear here (they live in memory only). The section-level
 * 「全部清除」covers BOTH worlds in one allSettled round — website/localSite
 * rows through the dedicated delete channel, project/workspace location &
 * command records through the generic one (POO-474 review fix: the
 * group-level「清空」and its dialog are gone, they were not in the
 * 界面确认稿). Deleting a website row makes the authorization ask again
 * immediately (POO-472's query reads the same store).
 */

import { Fragment, useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type {
  RememberedGrant,
  RememberedGrantGroup,
  RememberedGrantKind,
  WebsiteGrantCategory,
} from '@polo-ai/shared/agent/core/remembered-grants'
import type { WebsiteGrantRecord } from '@polo-ai/shared/agent/core/remembered-grants-store'
import { SettingsSection, SettingsCard } from '@/components/settings'
import { Button } from '@/components/ui/button'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'

/** Key strings only — resolved via t() inside render (no module-level i18n).
 *  POO-472/473: the `website`/`localSite` kinds are listed only from POO-474
 *  (the store's project/workspace `list()` never returns those scopes, so the
 *  labels are unreachable in the project/workspace groups — the keys exist for
 *  type exhaustiveness; `localSite` doubles as the category-less row badge in
 *  the「网站」group). */
const KIND_LABEL_KEYS: Record<RememberedGrantKind, string> = {
  app_folder: 'settings.permissions.rememberedGrants.kindAppFolder',
  project_files: 'settings.permissions.rememberedGrants.kindProjectFiles',
  file: 'settings.permissions.rememberedGrants.kindFile',
  command_prefix: 'settings.permissions.rememberedGrants.kindCommand',
  mcp_tool: 'settings.permissions.rememberedGrants.kindMcpTool',
  website: 'settings.permissions.rememberedGrants.kindWebsite',
  localSite: 'settings.permissions.rememberedGrants.kindLocalSite',
}

// POO-474: the website grant's remembered ACTION CATEGORY as the row badge,
// in UI wording (474-body 交付物 1; the localSite badge uses KIND_LABEL_KEYS).
// Partial because `WebsiteGrantCategory` is TYPE-level the model's full
// BlacklistItem union (RECORDABLE_ITEMS is annotated `readonly BlacklistItem[]`)
// while its RUNTIME values are exactly the three recordable categories — the
// store's write validation rejects everything else, and an out-of-map value
// (unreachable today) falls back to the kind label instead of crashing.
const WEBSITE_CATEGORY_KEYS: Partial<Record<WebsiteGrantCategory, string>> = {
  outbound: 'settings.permissions.rememberedGrants.websiteCategory.outbound',
  upload: 'settings.permissions.rememberedGrants.websiteCategory.upload',
  script: 'settings.permissions.rememberedGrants.websiteCategory.script',
}

export default function RememberedGrantsSection() {
  const { t } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()

  // null = still loading; [] = loaded and empty.
  const [groups, setGroups] = useState<RememberedGrantGroup[] | null>(null)
  // POO-474: the「网站」group rows — website + localSite forever records of
  // the current account, null = still loading, [] = none.
  const [websiteRows, setWebsiteRows] = useState<WebsiteGrantRecord[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [deletingKey, setDeletingKey] = useState<string | null>(null)
  // POO-391 U7: grants a「全部清除」round failed to remove (kept in the list),
  // null = no failed round to report.
  const [clearFailedCount, setClearFailedCount] = useState<number | null>(null)
  const [clearingAll, setClearingAll] = useState(false)

  const refresh = useCallback(async () => {
    try {
      // Both channels resolve the account server-side; one combined load —
      // a partial failure fails the card visibly instead of silently hiding
      // the「网站」group.
      const [list, websites] = await Promise.all([
        window.electronAPI?.listRememberedGrants?.(),
        window.electronAPI?.listWebsiteGrants?.(),
      ])
      setGroups(Array.isArray(list) ? list : [])
      setWebsiteRows(Array.isArray(websites) ? websites : [])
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

  // POO-474 (review fix): unique per account row — kind + origin + remembered
  // category. One site can hold e.g. a 发消息 and a 运行脚本 record side by
  // side; the key must not collapse them (React duplicate keys would also
  // mis-route the group failure set).
  const websiteRowKey = useCallback(
    (record: WebsiteGrantRecord) =>
      `website|${record.kind}|${record.origin}|${record.category ?? ''}`,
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

  // POO-474: revoke one website/localSite record through its dedicated
  // store path, then refresh both lists. The next same-category action on
  // the site asks again (the authorization's grant query reads the store).
  const handleWebsiteDelete = useCallback(
    async (record: WebsiteGrantRecord) => {
      setDeletingKey(websiteRowKey(record))
      try {
        await window.electronAPI?.deleteWebsiteGrant?.(record.kind, record.origin, record.category)
        await refresh()
      } catch (error) {
        console.error('[RememberedGrantsSection] website delete failed:', error)
        toast.error(t('settings.permissions.rememberedGrants.deleteFailed'))
      } finally {
        setDeletingKey(null)
      }
    },
    [refresh, t, websiteRowKey],
  )

  // POO-391 U7 / POO-474 review fix: clear EVERYTHING in one go, named for
  // what it now does — website and localSite records through the dedicated
  // channel, project/workspace location & command grants through the generic
  // one. Confirm first, then fire every delete in parallel (Promise.allSettled
  // — no per-row serial waits); rows whose delete failed stay in the list and
  // the failure is counted across both channels.
  const handleClearAll = useCallback(async () => {
    const oldSnapshot = groups ?? []
    const websiteSnapshot = websiteRows ?? []
    if (oldSnapshot.length === 0 && websiteSnapshot.length === 0) return
    const confirmed = await requestConfirm({
      testId: 'remembered-grants-clear-all-confirm',
      title: t('settings.permissions.rememberedGrants.clearAllTitle'),
      description: t('settings.permissions.rememberedGrants.clearAllBody'),
      confirmLabel: t('settings.permissions.rememberedGrants.clearAllConfirm'),
      destructive: true,
    })
    if (!confirmed) return
    const entries = oldSnapshot.flatMap((group) =>
      group.grants.map((grant) => ({ group, grant })),
    )
    setClearingAll(true)
    setClearFailedCount(null)
    try {
      const results = await Promise.allSettled([
        ...entries.map(({ group, grant }) =>
          window.electronAPI?.deleteRememberedGrant?.(group.scopeKey, grant.kind, grant.pattern),
        ),
        ...websiteSnapshot.map((record) =>
          window.electronAPI?.deleteWebsiteGrant?.(record.kind, record.origin, record.category),
        ),
      ])
      const failedKeys = new Set(
        entries
          .filter((_entry, index) => results[index]?.status === 'rejected')
          .map(({ group, grant }) => grantKey(group, grant)),
      )
      const failedWebsiteKeys = new Set(
        websiteSnapshot
          .filter((_record, index) => results[entries.length + index]?.status === 'rejected')
          .map(websiteRowKey),
      )
      const failedCount = failedKeys.size + failedWebsiteKeys.size
      if (failedCount === 0) {
        setGroups([])
        setWebsiteRows([])
      } else {
        // Keep exactly the rows that failed; drop the emptied groups.
        setGroups(
          oldSnapshot
            .map((group) => ({
              ...group,
              grants: group.grants.filter((grant) => failedKeys.has(grantKey(group, grant))),
            }))
            .filter((group) => group.grants.length > 0),
        )
        setWebsiteRows(
          websiteSnapshot.filter((record) => failedWebsiteKeys.has(websiteRowKey(record))),
        )
        setClearFailedCount(failedCount)
      }
    } finally {
      setClearingAll(false)
    }
  }, [groups, grantKey, requestConfirm, t, websiteRowKey, websiteRows])

  const websiteDeleteDisabled = deletingKey !== null || clearingAll

  return (
    <SettingsSection
      title={t('settings.permissions.rememberedGrants.title')}
      description={t('settings.permissions.rememberedGrants.description')}
      action={
        <Button
          variant="outline"
          size="sm"
          data-testid="remembered-grants-clear-all"
          disabled={
            clearingAll ||
            ((groups === null || groups.length === 0) &&
              (websiteRows === null || websiteRows.length === 0))
          }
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
        ) : groups === null || websiteRows === null ? (
          <div className="px-4 py-3.5 text-sm text-muted-foreground">
            {t('common.loading')}
          </div>
        ) : groups.length === 0 && websiteRows.length === 0 ? (
          <div className="p-8 text-center text-muted-foreground">
            <p className="text-sm">{t('settings.permissions.rememberedGrants.empty')}</p>
          </div>
        ) : (
          <>
            {/* POO-474: the「网站」group sits at the top of the SAME card —
                same row structure, same delete interaction (界面确认稿).
                Review fix: no group-level「清空」— the section-level
                「全部清除」covers these rows too. */}
            {websiteRows.length > 0 && (
              <Fragment>
                <div
                  className="px-4 py-2 text-xs font-semibold text-muted-foreground bg-muted/30"
                  data-testid="remembered-grant-group"
                >
                  {t('settings.permissions.rememberedGrants.groupWebsite')}
                </div>
                {websiteRows.map((record) => (
                  <div
                    key={websiteRowKey(record)}
                    className="flex items-center gap-3 px-4 py-3"
                    data-testid="remembered-grant-row"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-sm">
                        {/* The badge is the remembered ACTION CATEGORY in UI
                            wording; the site name takes the label slot, the
                            origin stays in the mono pattern line. Today's
                            write path fixes the label to the origin itself —
                            in that case the label span is skipped so the
                            origin is not rendered twice. */}
                        <span className="text-xs font-mono text-muted-foreground bg-muted px-2 py-0.5 rounded shrink-0">
                          {record.kind === 'website' && record.category !== undefined
                            ? t(WEBSITE_CATEGORY_KEYS[record.category] ?? KIND_LABEL_KEYS.website)
                            : t(KIND_LABEL_KEYS[record.kind])}
                        </span>
                        {record.label !== record.origin && (
                          <span className="truncate">{record.label}</span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 mt-0.5">
                        <span className="text-xs text-muted-foreground font-mono truncate">
                          {record.origin}
                        </span>
                        <span className="text-xs text-foreground/40 whitespace-nowrap shrink-0">
                          {t('settings.permissions.rememberedGrants.allowedAt', {
                            date: new Date(record.createdAt).toLocaleString(),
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
                      disabled={websiteDeleteDisabled}
                      onClick={() => void handleWebsiteDelete(record)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
              </Fragment>
            )}
            {groups.map((group) => (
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
            ))}
          </>
        )}
      </SettingsCard>
      {/* Clear-all confirmation — rendered through the shared dialog. */}
      {confirmElement}
    </SettingsSection>
  )
}
