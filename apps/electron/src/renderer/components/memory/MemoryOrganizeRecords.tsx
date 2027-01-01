import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, NotebookPen } from 'lucide-react'
import type { MemoryOrganizeRunDto } from '@polo-ai/shared/admin/memory-admin-client'

/**
 * POO-260 U-C11 — the organize records section (M4 知情＝管理面整理记录区；
 * 不弹窗、不进铃铛)。run 列表（含 open 优先的待处理提醒）；提醒只展示
 * （ dismissing 不在契约路由内——展示为待处理状态，如实呈现）。
 */

export function MemoryOrganizeRecords() {
  const { t } = useTranslation()
  const [runs, setRuns] = React.useState<MemoryOrganizeRunDto[] | null>(null)
  const [error, setError] = React.useState<{ code: string; message: string } | null>(null)

  const load = React.useCallback(async (): Promise<void> => {
    // 批 3 复查 P2-f：重试入口复用同一 load（先清错误面）。
    setError(null)
    const outcome = await window.electronAPI.memoryListOrganizeRuns()
    if (!outcome.ok) {
      setError({ code: outcome.code, message: outcome.message })
      return
    }
    setRuns(outcome.data)
  }, [])

  React.useEffect(() => { void load() }, [load])

  return (
    <section className="space-y-[10px]" data-testid="memory-organize-records">
      <h3 className="m-0 flex items-center gap-[6px] text-[13px] font-semibold">
        <NotebookPen className="size-[14px] text-muted-foreground" aria-hidden="true" />
        {t('memory.manage.organize.title')}
      </h3>
      {error ? (
        <div className="space-y-[6px]" data-testid="memory-organize-error">
          <p className="m-0 text-[12px] text-muted-foreground">{t('memory.manage.error')}</p>
          <button type="button" onClick={() => { void load() }} className="rounded-lg border border-border px-[10px] py-[4px] text-[12px] text-accent hover:bg-foreground-5" data-testid="memory-organize-retry">
            {t('memory.manage.retry')}
          </button>
        </div>
      ) : runs === null ? (
        <div className="py-[8px] text-muted-foreground"><Loader2 className="size-[14px] animate-spin" aria-hidden="true" /></div>
      ) : runs.length === 0 ? (
        <p className="m-0 text-[12px] text-muted-foreground" data-testid="memory-organize-empty">{t('memory.manage.organize.empty')}</p>
      ) : (
        <ul className="m-0 list-none space-y-[8px] p-0">
          {runs.map(run => (
            <li key={run.id} className="rounded-xl border border-border/60 bg-surface px-[14px] py-[10px]" data-testid="memory-organize-run">
              <p className="m-0 text-[12px] text-foreground-70">
                {t('memory.manage.organize.runStats', {
                  merged: Number((run.stats as { merged?: unknown } | undefined)?.merged ?? 0),
                  archived: Number((run.stats as { archived?: unknown } | undefined)?.archived ?? 0),
                  reminders: Number((run.stats as { reminders?: unknown } | undefined)?.reminders ?? 0),
                })}
              </p>
              {(run.reminders ?? []).length > 0 && (
                <ul className="m-0 mt-[6px] list-none space-y-[4px] p-0">
                  {run.reminders!.map(reminder => (
                    <li key={reminder.id} className="flex items-start gap-[6px] text-[12px]" data-testid="memory-organize-reminder">
                      <span className="shrink-0 rounded-md bg-warning-10 px-[6px] py-[1px] text-[11px] text-foreground-70">
                        {reminder.kind === 'possible_duplicate'
                          ? t('memory.manage.organize.reminder.duplicate')
                          : t('memory.manage.organize.reminder.stale')}
                      </span>
                      <span className="min-w-0 flex-1 text-muted-foreground">{reminder.note}</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
