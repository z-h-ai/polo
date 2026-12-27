/**
 * POO-516 V14 — the suggestions card (建议卡) on the home strip. ≤3 entries;
 * clicking 「开始」 creates a session and sends the suggestion as the first
 * message (SETUP-04: 点一条能直接开始). close hides the card.
 */
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowRight, X } from 'lucide-react'
import type { FirstRunSuggestion } from '@polo-ai/shared/config/first-run'

export function FirstSuggestionsCard({ onDismissed, onStart }: {
  onDismissed?: () => void
  /**
   * POO-516 V16: the caller wires the session-creation + send flow.
   * R2 P2: resolves false on failure — the entry then STAYS on the card
   * (dismiss only on success); `void` counts as success.
   */
  onStart?: (suggestion: FirstRunSuggestion) => Promise<boolean | void>
} = {}) {
  const { t } = useTranslation()
  const [suggestions, setSuggestions] = useState<FirstRunSuggestion[]>([])
  const [visible, setVisible] = useState(false)

  const refresh = useCallback((): void => {
    void window.electronAPI?.getFirstRunSuggestions?.().then(rows => {
      if (rows.length > 0) setVisible(true)
      setSuggestions(rows)
    }).catch(() => {})
  }, [])

  useEffect(() => { refresh() }, [refresh])

  // R3 P2 (SETUP-04): the suggestions land AFTER the run finishes — the card
  // appears on the progress terminal state WITHOUT a Home remount.
  useEffect(() => {
    const cleanup = window.electronAPI?.onInsightProgress?.((p: { state: string }) => {
      if (p.state === 'done' || p.state === 'capped' || p.state === 'empty') refresh()
    })
    return cleanup
  }, [refresh])

  const handleDismiss = async (): Promise<void> => {
    setVisible(false)
    onDismissed?.()
  }

  const handleStart = async (suggestion: FirstRunSuggestion): Promise<void> => {
    setVisible(false)
    // POO-516 V16 (SETUP-04): the click creates a session + sends the
    // suggestion text as the first message (the host wires it).
    // R2 P2: the suggestion is DISMISSED ONLY ON SUCCESS — a failed start
    // (createSession refused / send failed) keeps the entry on the card so
    // the user can retry; the failure surfaces as a toast from the host.
    let started = true
    if (onStart) {
      try {
        started = (await onStart(suggestion)) !== false
      } catch {
        started = false
      }
    }
    if (started) {
      // Dismiss THIS suggestion only (SETUP-04: 点过的不再出).
      await window.electronAPI?.dismissFirstRunSuggestion?.(suggestion.id)
      onDismissed?.()
    } else {
      // The start failed — bring the card back so the entry stays actionable.
      setVisible(true)
    }
  }

  if (!visible || suggestions.length === 0) return null

  return (
    <section
      data-testid='first-suggestions-card'
      className='mb-[32px] rounded-2xl border border-border bg-surface p-[16px] client-material-card'
    >
      <div className='flex items-start justify-between gap-[12px]'>
        <p className='m-0 text-[16px] font-bold leading-[1.35] tracking-[-0.01em]'>
          {t('home.insight.suggest.title')}
        </p>
        <button
          type='button'
          data-testid='first-suggestions-card-close'
          className='grid size-[24px] shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:text-foreground'
          aria-label={t('home.insight.suggest.close')}
          onClick={() => { void handleDismiss() }}
        >
          <X className='size-[14px]' />
        </button>
      </div>
      <div className='mt-[10px] space-y-[6px]'>
        {suggestions.map(s => (
          <button
            key={s.id}
            type='button'
            data-testid={`first-suggestion-${s.id}`}
            className='flex w-full items-center gap-[8px] rounded-lg border border-border px-[12px] py-[8px] text-left text-[13px] leading-[1.5] text-foreground transition-colors hover:border-accent hover:bg-accent/5'
            onClick={() => { void handleStart(s) }}
          >
            <span className='flex-1'>{s.text}</span>
            <span className='flex items-center gap-[4px] text-[11px] text-accent'>
              {t('home.insight.suggest.start')}
              <ArrowRight className='size-[12px]' />
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}
