/**
 * POO-516 V14 — the insight pill (inline progress indicator on the home
 * strip). Subscribes to the insight:progress push (V2 channel) and renders
 * the six states using home.insight.pill.* copy. Auto-dismisses after
 * done/empty. The pill is purely transient — no persistence needed.
 */
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'

export function FirstInsightPill(): React.ReactNode {
  const { t } = useTranslation()
  const [state, setState] = useState<string | null>(null)
  const [source, setSource] = useState<string | undefined>(undefined)

  useEffect(() => {
    const cleanup = window.electronAPI?.onInsightProgress?.((p) => {
      setState(p.state)
      setSource(p.source)
    })
    return cleanup
  }, [])

  // Auto-hide after done/empty.
  useEffect(() => {
    if (state === 'done' || state === 'empty') {
      const timer = setTimeout(() => setState(null), 4000)
      return () => clearTimeout(timer)
    }
  }, [state])

  if (!state) return null

  const sourceName = source
    ? t(`label.source.${source}`, { defaultValue: source })
    : ''

  const copy = (() => {
    switch (state) {
      case 'reading': return t('home.insight.pill.reading', { name: sourceName })
      case 'thinking': return t('home.insight.pill.thinking')
      case 'capped': return t('home.insight.pill.capped')
      case 'empty': return t('home.insight.pill.capped')
      default: return null
    }
  })()

  if (!copy) return null

  return (
    <div
      data-testid='first-insight-pill'
      className='flex items-center gap-[8px] rounded-full border border-border bg-surface px-[14px] py-[6px] text-[12px] leading-[1.4] text-muted-foreground client-material-card'
    >
      {state === 'reading' || state === 'thinking' ? (
        <Loader2 className='size-[14px] animate-spin text-muted-foreground' />
      ) : null}
      <span>{copy}</span>
    </div>
  )
}
