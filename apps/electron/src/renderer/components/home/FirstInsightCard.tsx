/**
 * POO-516 V14 — the insight disclosure card (交底卡) on the home strip.
 * 3–5 entries, each editable/deletable (upsert/deleteUserNoteEntry); a meta
 * line with the update timestamp; close hides the entire card (dismissInsight
 * — 删掉不补). Reads from the device preferences via the front desk RPC.
 */
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Pencil, Trash2, X } from 'lucide-react'
import type { UserNoteEntry } from '@polo-ai/shared/config/first-run'

export function FirstInsightCard({ onDismissed }: { onDismissed?: () => void } = {}) {
  const { t } = useTranslation()
  const [entries, setEntries] = useState<UserNoteEntry[]>([])
  const [editing, setEditing] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const [visible, setVisible] = useState(false)

  const refresh = useCallback((): void => {
    void window.electronAPI?.getUserNoteEntries?.().then(rows => {
      const insight = rows.filter(r => r.source === 'insight')
      if (insight.length > 0) setVisible(true)
      setEntries(rows)
    }).catch(() => {})
  }, [])

  useEffect(() => { refresh() }, [refresh])

  // R3 P2 (SETUP-03): the run FINISHES while Home is open — the card must
  // appear WITHOUT a remount. Subscribe to the progress push and re-read the
  // store on the terminal states.
  useEffect(() => {
    const cleanup = window.electronAPI?.onInsightProgress?.((p: { state: string }) => {
      if (p.state === 'done' || p.state === 'capped' || p.state === 'empty') refresh()
    })
    return cleanup
  }, [refresh])

  const handleUpdate = async (id: string, text: string): Promise<void> => {
    const entry = entries.find(e => e.id === id)
    if (!entry || !text.trim()) return
    const updated = { ...entry, text: text.trim(), updatedAt: Date.now(), source: 'user' as const }
    const result = await window.electronAPI?.upsertUserNoteEntry?.(updated)
    if (result) setEntries(result)
    setEditing(null)
  }

  const handleDelete = async (id: string): Promise<void> => {
    const result = await window.electronAPI?.deleteUserNoteEntry?.(id)
    if (result) setEntries(result)
  }

  const handleDismiss = async (): Promise<void> => {
    setVisible(false)
    // R2 P2 (× 关闭持久): close = the insight entries leave the STORE (delete
    // each one) AND the ids land in the 删掉不补 ledger — otherwise the
    // entries would still be in notesByContext on the next mount and the
    // card would re-appear (close would only have been cosmetic).
    const insightEntries = entries.filter(e => e.source === 'insight')
    for (const entry of insightEntries) {
      try {
        await window.electronAPI?.deleteUserNoteEntry?.(entry.id)
      } catch {
        // Best-effort; the ledger below still prevents re-adding.
      }
    }
    try {
      await window.electronAPI?.dismissInsight?.(insightEntries.map(e => e.id))
    } catch {
      // Same posture.
    }
    onDismissed?.()
  }

  if (!visible || entries.filter(e => e.source === 'insight').length === 0) return null

  const newestAt = Math.max(...entries.map(e => e.updatedAt), 0)
  const metaLine = newestAt > 0
    ? t('home.insight.card.meta', { time: new Date(newestAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })
    : ''

  return (
    <section
      data-testid='first-insight-card'
      className='mb-[32px] rounded-2xl border border-border bg-surface p-[16px] client-material-card'
    >
      <div className='flex items-start justify-between gap-[12px]'>
        <div className='min-w-0'>
          <p className='m-0 text-[16px] font-bold leading-[1.35] tracking-[-0.01em]'>
            {t('home.insight.card.title')}
          </p>
          {metaLine && (
            <p className='m-0 mt-[2px] text-[11px] leading-[1.4] text-muted-foreground'>{metaLine}</p>
          )}
        </div>
        <button
          type='button'
          data-testid='first-insight-card-close'
          className='grid size-[24px] shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:text-foreground'
          aria-label={t('home.insight.card.close')}
          onClick={() => { void handleDismiss() }}
        >
          <X className='size-[14px]' />
        </button>
      </div>
      <ul className='mt-[10px] list-none p-0 m-0 space-y-[6px]'>
        {entries.filter(e => e.source === 'insight').map(entry => (
          <li key={entry.id} className='flex items-start gap-[8px] text-[13px] leading-[1.5]'>
            {editing === entry.id ? (
              <>
                <input
                  className='flex-1 rounded-md border border-border bg-transparent px-[8px] py-[4px] text-[13px] text-foreground outline-none focus:border-accent'
                  value={editText}
                  onChange={e => setEditText(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') void handleUpdate(entry.id, editText) }}
                  autoFocus
                />
                <button type='button' className='shrink-0 text-accent' onClick={() => void handleUpdate(entry.id, editText)}>
                  <Check className='size-[14px]' />
                </button>
              </>
            ) : (
              <>
                <span className='flex-1 text-foreground'>{entry.text}</span>
                <button
                  type='button'
                  className='shrink-0 text-muted-foreground hover:text-accent'
                  aria-label={t('home.insight.card.edit')}
                  onClick={() => { setEditing(entry.id); setEditText(entry.text) }}
                >
                  <Pencil className='size-[13px]' />
                </button>
                <button
                  type='button'
                  className='shrink-0 text-muted-foreground hover:text-destructive'
                  aria-label={t('home.insight.card.delete')}
                  onClick={() => void handleDelete(entry.id)}
                >
                  <Trash2 className='size-[13px]' />
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
