import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Loader2, ShieldOff } from 'lucide-react'
import type { MemorySuppressionDto } from '@polo-ai/shared/admin/memory-admin-client'

/**
 * POO-260 U-C11 — the suppression list (已忘掉的内容；逐条「解除抑制」).
 * 契约：fingerprint 是 64 字摘要形态，匹配以 displayText 归一化为准——列表
 * 只展示 displayText（指纹不外显）。
 */

export function MemorySuppressionList() {
  const { t } = useTranslation()
  const [items, setItems] = React.useState<MemorySuppressionDto[] | null>(null)
  const [error, setError] = React.useState<{ code: string; message: string } | null>(null)
  const [releasingId, setReleasingId] = React.useState<string | null>(null)

  const load = React.useCallback(async (): Promise<void> => {
    // 批 3 复查 P2-f：重试入口复用同一 load（先清错误面）。
    setError(null)
    const outcome = await window.electronAPI.memoryListSuppressions()
    if (!outcome.ok) {
      setError({ code: outcome.code, message: outcome.message })
      return
    }
    setItems(outcome.data.filter(item => item.released !== true))
  }, [])

  React.useEffect(() => { void load() }, [load])

  const release = async (item: MemorySuppressionDto): Promise<void> => {
    setReleasingId(item.id)
    try {
      const outcome = await window.electronAPI.memoryReleaseSuppression({ suppressionId: item.id })
      if (!outcome.ok) {
        toast.error(t('memory.manage.unavailable'), { description: outcome.message })
        return
      }
      toast.success(t('memory.manage.suppressions.released'))
      void load()
    } finally {
      setReleasingId(null)
    }
  }

  return (
    <section className="space-y-[10px]" data-testid="memory-suppressions">
      <h3 className="m-0 flex items-center gap-[6px] text-[13px] font-semibold">
        <ShieldOff className="size-[14px] text-muted-foreground" aria-hidden="true" />
        {t('memory.manage.suppressions.title')}
      </h3>
      <p className="m-0 text-[12px] text-muted-foreground">{t('memory.manage.suppressions.hint')}</p>
      {error ? (
        <div className="space-y-[6px]" data-testid="memory-suppressions-error">
          <p className="m-0 text-[12px] text-muted-foreground">{t('memory.manage.error')}</p>
          <button type="button" onClick={() => { void load() }} className="rounded-lg border border-border px-[10px] py-[4px] text-[12px] text-accent hover:bg-foreground-5" data-testid="memory-suppressions-retry">
            {t('memory.manage.retry')}
          </button>
        </div>
      ) : items === null ? (
        <div className="py-[8px] text-muted-foreground"><Loader2 className="size-[14px] animate-spin" aria-hidden="true" /></div>
      ) : items.length === 0 ? (
        <p className="m-0 text-[12px] text-muted-foreground" data-testid="memory-suppressions-empty">{t('memory.manage.suppressions.empty')}</p>
      ) : (
        <ul className="m-0 list-none space-y-[6px] p-0">
          {items.map(item => (
            <li key={item.id} className="flex items-center justify-between gap-[10px] rounded-xl border border-border/60 bg-surface px-[14px] py-[8px]" data-testid="memory-suppression-item">
              <span className="min-w-0 flex-1 truncate text-[12px] text-foreground-70">{item.displayText}</span>
              <button
                type="button"
                onClick={() => { void release(item) }}
                disabled={releasingId === item.id}
                className="shrink-0 rounded-md px-[8px] py-[2px] text-[12px] text-accent hover:bg-foreground-5 disabled:opacity-60"
                data-testid={`memory-suppression-release-${item.id}`}
              >
                {releasingId === item.id
                  ? <Loader2 className="size-[12px] animate-spin" aria-hidden="true" />
                  : t('memory.manage.suppressions.release')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
