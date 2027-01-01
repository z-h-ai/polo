import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Loader2, RotateCcw } from 'lucide-react'
import type { MemoryEntryDto } from '@polo-ai/shared/admin/memory-admin-client'

/**
 * POO-260 U-C11 — the trash section (回收站常驻入口；30 天可恢复).
 * 数据经 memoryListEntries({status:'trashed'})；恢复走 expectedRevision
 * 乐观锁；到期物理删在服务端 worker。
 */

export function MemoryTrash({ onChanged, onBack }: {
  onChanged: () => void
  onBack: () => void
}) {
  const { t } = useTranslation()
  const [items, setItems] = React.useState<MemoryEntryDto[] | null>(null)
  const [error, setError] = React.useState<{ code: string; message: string } | null>(null)
  const [total, setTotal] = React.useState<number | undefined>(undefined)
  const [loading, setLoading] = React.useState(false)
  const [restoringId, setRestoringId] = React.useState<string | null>(null)

  const load = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const outcome = await window.electronAPI.memoryListEntries({ status: 'trashed', limit: 100 })
      if (!outcome.ok) {
        setError({ code: outcome.code, message: outcome.message })
        return
      }
      setItems(outcome.data.items)
      // 批 3 终轮 P2-k：回收站截断提示（P2-e 唯一例外补齐）。
      setTotal(outcome.data.total)
    } finally {
      setLoading(false)
    }
  }, [])

  React.useEffect(() => { void load() }, [load])

  const restore = async (entry: MemoryEntryDto): Promise<void> => {
    setRestoringId(entry.id)
    try {
      const outcome = await window.electronAPI.memoryRestoreEntry({ entryId: entry.id, expectedRevision: entry.revision })
      if (!outcome.ok) {
        toast.error(t('memory.manage.unavailable'), { description: outcome.message })
        return
      }
      toast.success(t('memory.manage.trash.restoreDone'))
      onChanged()
      void load()
    } finally {
      setRestoringId(null)
    }
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-[12px]" data-testid="memory-trash">
      <div className="flex items-center justify-between gap-[8px]">
        <h2 className="m-0 text-[15px] font-bold">{t('memory.manage.trash.title')}</h2>
        <button
          type="button"
          onClick={onBack}
          className="rounded-lg px-[10px] py-[4px] text-[13px] text-accent hover:bg-foreground-5"
          data-testid="memory-trash-back"
        >
          {t('memory.manage.trash.back')}
        </button>
      </div>
      <p className="m-0 text-[12px] text-muted-foreground">{t('memory.manage.trash.retention')}</p>
      {loading && items === null ? (
        <div className="flex items-center gap-[8px] py-[20px] text-[13px] text-muted-foreground">
          <Loader2 className="size-[14px] animate-spin" aria-hidden="true" />
        </div>
      ) : error ? (
        // 失败三分：显式错误态＋重试——绝不把故障折叠成空列表。
        <div className="rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center" data-testid="memory-trash-error">
          <p className="m-0 text-[13px] text-muted-foreground">{t('memory.manage.error')}</p>
          <button
            type="button"
            onClick={() => { void load() }}
            className="mt-[8px] rounded-lg border border-border px-[12px] py-[6px] text-[13px] text-accent hover:bg-foreground-5"
          >
            {t('memory.manage.retry')}
          </button>
        </div>
      ) : (items?.length ?? 0) === 0 ? (
        <p className="m-0 rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center text-[13px] text-muted-foreground" data-testid="memory-trash-empty">
          {t('memory.manage.trash.empty')}
        </p>
      ) : (
        <>
          {total !== undefined && total > items!.length && (
            <p className="m-0 text-[12px] text-muted-foreground" data-testid="memory-trash-truncated">
              {t('memory.manage.truncated', { shown: items!.length, total })}
            </p>
          )}
          <ul className="m-0 min-h-0 list-none space-y-[8px] overflow-y-auto p-0">
          {items!.map(entry => (
            <li key={entry.id} className="rounded-2xl border border-border bg-surface px-[16px] py-[12px]">
              <div className="flex items-start justify-between gap-[12px]">
                <div className="min-w-0 flex-1">
                  <p className="m-0 truncate text-[14px] font-semibold">{entry.title ?? entry.id}</p>
                  <p className="m-0 line-clamp-2 text-[12px] text-muted-foreground">{entry.body}</p>
                </div>
                <button
                  type="button"
                  onClick={() => { void restore(entry) }}
                  disabled={restoringId === entry.id}
                  className="inline-flex shrink-0 items-center gap-[6px] rounded-lg border border-border px-[12px] py-[6px] text-[13px] text-accent hover:bg-foreground-5 disabled:opacity-60"
                  data-testid={`memory-trash-restore-${entry.id}`}
                >
                  {restoringId === entry.id
                    ? <Loader2 className="size-[14px] animate-spin" aria-hidden="true" />
                    : <RotateCcw className="size-[14px]" aria-hidden="true" />}
                  {t('memory.manage.trash.restore')}
                </button>
              </div>
            </li>
          ))}
          </ul>
        </>
      )}
    </section>
  )
}
