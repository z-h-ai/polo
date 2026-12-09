/**
 * POO-304 (D8 / Spec 第四节) — the Office TEXT VERSION (退回链的终点之一).
 *
 * - NO header (定案 Q5-A 备注: the text version drops the header entirely —
 *   the vertical order the tab host renders is address row → THIS notice bar
 *   → body);
 * - a DISMISSIBLE notice bar 「文字提取结果，排版可能与原文件不同」 with the
 *   「用默认应用打开」 action inside it;
 * - the body is the read-only minimal Markdown (the same layout the file
 *   preview pane's markdown branch uses).
 */

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ExternalLink, Info, X } from 'lucide-react'
import { Markdown } from '../markdown/Markdown'
import { cn } from '../../lib/utils'

export interface OfficeTextVersionProps {
  /** The extracted document text (already truncated by the extractor). */
  text: string
  /** The host's default-app open action for the SAME file. */
  onOpenExternal?: () => void
}

export function OfficeTextVersion({ text, onOpenExternal }: OfficeTextVersionProps) {
  const { t } = useTranslation()
  const [dismissed, setDismissed] = useState(false)

  return (
    <div className="flex h-full min-h-0 w-full flex-col" data-testid="office-text-version">
      {!dismissed && (
        <div
          role="status"
          data-testid="office-text-version-notice"
          className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-[12px]"
        >
          {/* The ⓘ marker — same left-edge treatment as the version/unverified
              notice bars (final-q5-a-text vs final-q3-a consistency). */}
          <Info className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1">{t('browserArea.file.textVersionNotice')}</span>
          {onOpenExternal && (
            <button
              type="button"
              data-testid="office-text-version-open-external"
              onClick={onOpenExternal}
              className={cn(
                'flex h-6 shrink-0 items-center gap-1.5 rounded-[6px] border px-2 text-[12px]',
                'hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              )}
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              {t('browserArea.file.openWithDefaultApp')}
            </button>
          )}
          <button
            type="button"
            aria-label={t('common.close')}
            data-testid="office-text-version-dismiss"
            onClick={() => setDismissed(true)}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground/70 hover:text-foreground hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto p-4" data-testid="office-text-version-body">
        <Markdown mode="minimal">{text}</Markdown>
      </div>
    </div>
  )
}
