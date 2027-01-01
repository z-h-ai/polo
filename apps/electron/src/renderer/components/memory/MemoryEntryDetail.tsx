import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { History, Link2, Loader2, Pencil, Trash2 } from 'lucide-react'
import type { MemoryEntryDto } from '@polo-ai/shared/admin/memory-admin-client'

/**
 * POO-260 U-C11 — the entry detail drawer (工作台 r1 定案：历史版本＋
 * 「相关的 N 条」默认展开；编辑＋删除（进回收站）同屏)。
 *
 * expectedRevision 乐观锁：保存冲突（409 pm_revision_conflict）按「内容已
 * 在别处更新」如实呈现——绝不静默覆盖他人修改。
 */

/** 版本行 kind → 本地化键（批 3 复查 P2-k；未知 kind 原样透传）。 */
const KIND_KEYS: Record<string, string> = {
  create: 'memory.manage.detail.kind.create',
  edit: 'memory.manage.detail.kind.edit',
  restore: 'memory.manage.detail.kind.restore',
  archive: 'memory.manage.detail.kind.archive',
  organize_merge: 'memory.manage.detail.kind.organize_merge',
  organize_archive: 'memory.manage.detail.kind.organize_archive',
}

interface DetailEntry {
  entry: MemoryEntryDto
  versions: { contentVersion?: number; items: Array<Record<string, unknown>> }
  related: MemoryEntryDto[]
}

function formatDate(value: string | number | undefined, locale: string): string {
  if (value === undefined) return ''
  const date = typeof value === 'number' ? new Date(value) : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString(locale, { month: '2-digit', day: '2-digit' })
}

export function MemoryEntryDetail({ detail, localeTag, onChanged, onClose }: {
  detail: DetailEntry
  localeTag: string
  /** 条目被改/删后由页面刷新列表。 */
  onChanged: () => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const entry = detail.entry
  const [editing, setEditing] = React.useState(false)
  const [titleDraft, setTitleDraft] = React.useState(entry.title ?? '')
  const [bodyDraft, setBodyDraft] = React.useState(entry.body)
  const [saving, setSaving] = React.useState(false)
  // 批 3 复查 P1-6：detail 被页面重取（fresh revision）后同步草稿与冲突态——
  // 否则保存后抽屉仍显旧正文、409 后没有可重试的现值。
  // 批 3 终轮 P2-d：冲突横幅在挂时**不覆盖草稿**（用户的编辑不因重取丢失，
  // 横幅保留）；应用服务端现值必须显式（「采用当前内容」按钮）。
  React.useEffect(() => {
    if (conflict) return
    setTitleDraft(entry.title ?? '')
    setBodyDraft(entry.body)
  }, [entry.id, entry.revision, entry.title, entry.body])

  // 终轮 P2-d：冲突态（横幅保留＋草稿不覆盖＋显式采用现值）。
  const [conflict, setConflict] = React.useState(false)
  const currentRevision = entry.revision
  const fail = (code: string, message: string): void => {
    if (code === 'pm_revision_conflict') {
      setConflict(true)
      return
    }
    toast.error(t('memory.manage.unavailable'), { description: message })
  }

  const save = async (): Promise<void> => {
    setSaving(true)
    setConflict(false)
    try {
      const outcome = await window.electronAPI.memoryUpdateEntry({
        entryId: entry.id,
        ...(titleDraft.trim().length > 0 ? { title: titleDraft.trim() } : {}),
        body: bodyDraft,
        expectedRevision: currentRevision,
      })
      if (!outcome.ok) {
        fail(outcome.code, outcome.message)
        // 批 3 复查 P1-6：冲突时也刷新——409 响应后的抽屉拿服务端当前值
        // （新 revision＋现正文），「请重试」成为活路。
        if (outcome.code === 'pm_revision_conflict') onChanged()
        return
      }
      toast.success(t('memory.manage.detail.saved'))
      setEditing(false)
      onChanged()
    } finally {
      setSaving(false)
    }
  }

  const trash = async (): Promise<void> => {
    const outcome = await window.electronAPI.memoryTrashEntry({ entryId: entry.id, expectedRevision: currentRevision })
    if (!outcome.ok) {
      fail(outcome.code, outcome.message)
      return
    }
    toast.success(t('memory.manage.detail.delete'))
    onClose()
    onChanged()
  }

  const restoreVersion = async (version: number): Promise<void> => {
    const outcome = await window.electronAPI.memoryRestoreEntryVersion({
      entryId: entry.id,
      version,
      expectedRevision: currentRevision,
    })
    if (!outcome.ok) {
      fail(outcome.code, outcome.message)
      return
    }
    toast.success(t('memory.manage.detail.restoreVersion'))
    onChanged()
  }

  const sourceLabel = (source: MemoryEntryDto['sourceKind']): string => {
    switch (source) {
      case 'session': return t('memory.manage.entry.source.session')
      case 'insight': return t('memory.manage.entry.source.insight')
      case 'migration': return t('memory.manage.entry.source.migration')
      case 'user_message': return t('memory.manage.entry.source.user_message')
      default: return t('memory.manage.entry.source.none')
    }
  }

  return (
    <aside
      className="flex h-full min-h-0 w-[400px] flex-none flex-col gap-[12px] overflow-y-auto border-l border-border bg-surface p-[20px]"
      data-testid="memory-entry-detail"
      aria-label={t('memory.manage.detail.title')}
    >
      <div className="flex items-start justify-between gap-[8px]">
        <div className="min-w-0 flex-1">
          <h2 className="m-0 truncate text-[16px] font-bold leading-[1.35]">{entry.title ?? entry.id}</h2>
          <p className="m-0 mt-[4px] text-[12px] text-muted-foreground" data-testid="memory-entry-detail-meta">
            {t('memory.manage.entry.version', { version: entry.contentVersion ?? entry.revision })}
            {' · '}
            {t('memory.manage.entry.updatedAt', { date: formatDate(entry.updatedAt, localeTag) })}
            {' · '}
            {t('memory.manage.entry.sourcePrefix', { source: sourceLabel(entry.sourceKind) })}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg px-[8px] py-[4px] text-[13px] text-muted-foreground hover:bg-foreground-5"
        >
          {t('common.close')}
        </button>
      </div>

      {editing ? (
        <div className="space-y-[8px]">
          {conflict && (
            <div className="space-y-[6px] rounded-lg bg-warning-10 px-[10px] py-[8px]" data-testid="memory-entry-detail-conflict">
              <p className="m-0 text-[12px] text-foreground-70">{t('memory.manage.detail.conflict')}</p>
              {/* 终轮 P2-d：显式采用服务端现值（草稿不因重取被悄悄覆盖）。 */}
              <button
                type="button"
                onClick={() => {
                  setConflict(false)
                  setTitleDraft(entry.title ?? '')
                  setBodyDraft(entry.body)
                }}
                className="rounded-md border border-border bg-surface px-[8px] py-[3px] text-[12px] text-accent hover:bg-foreground-5"
                data-testid="memory-entry-detail-conflict-adopt"
              >
                {t('memory.manage.detail.conflictAdopt')}
              </button>
            </div>
          )}
          <input
            value={titleDraft}
            onChange={event => setTitleDraft(event.target.value)}
            className="w-full rounded-lg border border-border bg-background px-[10px] py-[8px] text-[13px] outline-none focus:border-accent"
            aria-label={t('memory.manage.detail.editTitle')}
            data-testid="memory-entry-detail-title-input"
          />
          <textarea
            value={bodyDraft}
            onChange={event => setBodyDraft(event.target.value)}
            rows={6}
            className="w-full resize-y rounded-lg border border-border bg-background px-[10px] py-[8px] text-[13px] outline-none focus:border-accent"
            aria-label={t('memory.manage.detail.editBody')}
            data-testid="memory-entry-detail-body-input"
          />
          <div className="flex gap-[8px]">
            <button
              type="button"
              onClick={() => { void save() }}
              disabled={saving || bodyDraft.trim().length === 0}
              className="inline-flex items-center gap-[6px] rounded-lg bg-accent px-[12px] py-[6px] text-[13px] font-medium text-white disabled:opacity-60"
              data-testid="memory-entry-detail-save"
            >
              {saving ? <Loader2 className="size-[14px] animate-spin" aria-hidden="true" /> : null}
              {t('memory.manage.detail.save')}
            </button>
            <button
              type="button"
              onClick={() => { setEditing(false); setConflict(false); setTitleDraft(entry.title ?? ''); setBodyDraft(entry.body) }}
              className="rounded-lg px-[12px] py-[6px] text-[13px] text-muted-foreground hover:bg-foreground-5"
            >
              {t('memory.manage.detail.cancel')}
            </button>
          </div>
        </div>
      ) : (
        <>
          <blockquote className="m-0 rounded-xl border border-border/60 bg-background px-[12px] py-[10px] text-[13px] leading-[1.6] text-foreground-70">
            {entry.body}
          </blockquote>
          <div className="flex gap-[8px]">
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="inline-flex items-center gap-[6px] rounded-lg border border-border px-[12px] py-[6px] text-[13px] hover:bg-foreground-5"
              data-testid="memory-entry-detail-edit"
            >
              <Pencil className="size-[14px]" aria-hidden="true" />
              {t('memory.manage.detail.edit')}
            </button>
            <button
              type="button"
              onClick={() => { void trash() }}
              className="inline-flex items-center gap-[6px] rounded-lg border border-border px-[12px] py-[6px] text-[13px] text-muted-foreground hover:bg-foreground-5"
              data-testid="memory-entry-detail-trash"
            >
              <Trash2 className="size-[14px]" aria-hidden="true" />
              {t('memory.manage.detail.delete')}
            </button>
          </div>
        </>
      )}

      {/* 历史版本（新→旧；旧内容不改写——恢复＝旧内容作为新版本行回来） */}
      <section className="space-y-[6px]">
        <h3 className="m-0 flex items-center gap-[6px] text-[13px] font-semibold">
          <History className="size-[14px] text-muted-foreground" aria-hidden="true" />
          {t('memory.manage.detail.versionsTitle')}
          {detail.versions.contentVersion !== undefined && (
            <span className="text-[12px] font-normal text-muted-foreground">
              {t('memory.manage.entry.version', { version: detail.versions.contentVersion })}
            </span>
          )}
        </h3>
        {detail.versions.items.length === 0 ? (
          <p className="m-0 text-[12px] text-muted-foreground">{t('memory.manage.detail.versionsEmpty')}</p>
        ) : (
          <ul className="m-0 list-none space-y-[4px] p-0" data-testid="memory-entry-detail-versions">
            {detail.versions.items.map((version, index) => {
              const row = version as { version?: unknown; title?: unknown; body?: unknown; kind?: unknown; createdAt?: unknown }
              const versionNumber = typeof row.version === 'number'
                ? row.version
                : detail.versions.contentVersion !== undefined
                  ? detail.versions.contentVersion - index
                  : index + 1
              const kindKey = typeof row.kind === 'string' && KIND_KEYS[row.kind]
                ? KIND_KEYS[row.kind]
                : null
              return (
                <li key={versionNumber} className="rounded-lg border border-border/60 px-[10px] py-[6px]" data-testid={`memory-entry-detail-version-${versionNumber}`}>
                  <div className="flex items-center justify-between gap-[8px]">
                    <span className="min-w-0 flex-1 truncate text-[12px] text-foreground-70">
                      {t('memory.manage.entry.version', { version: versionNumber })}
                      {kindKey ? ` · ${t(kindKey)}` : typeof row.kind === 'string' ? ` · ${row.kind}` : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => { void restoreVersion(versionNumber) }}
                      className="shrink-0 rounded-md px-[8px] py-[2px] text-[12px] text-accent hover:bg-foreground-5"
                      data-testid={`memory-entry-detail-restore-version-${versionNumber}`}
                    >
                      {t('memory.manage.detail.restoreVersion')}
                    </button>
                  </div>
                  {/* 批 3 复查 P2-k：旧值可回看（MEM-13）——版本行带标题＋正文预览 */}
                  {(typeof row.title === 'string' && row.title.length > 0) || typeof row.body === 'string' ? (
                    <div className="mt-[4px] min-w-0" data-testid={`memory-entry-detail-version-preview-${versionNumber}`}>
                      {typeof row.title === 'string' && row.title.length > 0 && (
                        <p className="m-0 truncate text-[12px] font-medium">{row.title}</p>
                      )}
                      {typeof row.body === 'string' && row.body.length > 0 && (
                        <p className="m-0 line-clamp-2 text-[12px] text-muted-foreground">{row.body}</p>
                      )}
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {/* 相关的 N 条（默认展开；上限 10 服务端算） */}
      <section className="space-y-[6px]">
        <h3 className="m-0 flex items-center gap-[6px] text-[13px] font-semibold">
          <Link2 className="size-[14px] text-muted-foreground" aria-hidden="true" />
          {t('memory.manage.detail.relatedTitle', { count: detail.related.length })}
        </h3>
        {detail.related.length === 0 ? (
          <p className="m-0 text-[12px] text-muted-foreground">{t('memory.manage.detail.relatedEmpty')}</p>
        ) : (
          <ul className="m-0 list-none space-y-[4px] p-0" data-testid="memory-entry-detail-related">
            {detail.related.map(related => (
              <li key={related.id} className="rounded-lg border border-border/60 px-[10px] py-[6px]">
                <p className="m-0 truncate text-[12px] font-medium">{related.title ?? related.id}</p>
                <p className="m-0 line-clamp-2 text-[12px] text-muted-foreground">{related.body}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  )
}
