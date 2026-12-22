/**
 * POO-450 (U7): the 「正在改…」 card shown in the anchored layer after a
 * point-and-say send until the `file_edit_result` event settles it. U9 owns
 * the three closing rules; this component is the visual itself.
 */

import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'

export function PendingCard({ point, className }: {
  /** The instruction snippet the card is waiting on (optional). */
  point?: string
  className?: string
}) {
  const { t } = useTranslation()
  return (
    <div
      data-file-editor-pending-card=""
      className={`pointer-events-auto flex max-w-[400px] items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-[14px] text-foreground shadow-minimal ${className ?? ''}`}
    >
      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" aria-hidden="true" />
      <span className="shrink-0">{t('fileEditor.pending.working')}</span>
      {point ? <span className="min-w-0 truncate text-muted-foreground">{point}</span> : null}
    </div>
  )
}
