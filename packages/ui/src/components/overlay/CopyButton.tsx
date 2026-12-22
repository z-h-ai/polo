/**
 * CopyButton - Reusable copy-to-clipboard button with feedback
 *
 * Shows "Copy" initially; a successful copy flips to a checkmark with a
 * visible 「已复制」 label for 2 seconds (aria-live, POO-449 U4 / D-GPC-04);
 * a failure surfaces the unified clipboard toast (D-GPC-05) and optionally
 * the host's `onError`. All writes ride the shared clipboard helper.
 */

import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, Check } from 'lucide-react'
import { copyTextWithFeedback } from '../../lib/clipboard'
import { cn } from '../../lib/utils'

export interface CopyButtonProps {
  /** Content to copy to clipboard */
  content: string
  /** Optional label (default: "Copy") */
  label?: string
  /** Optional tooltip for the button */
  title?: string
  /** Optional className override */
  className?: string
  /** Optional data-testid (default: none) */
  testId?: string
  /** POO-449 U4: called when the clipboard write fails (after the unified toast) */
  onError?: () => void
}

export function CopyButton({ content, title, className, testId, onError }: CopyButtonProps) {
  const { t } = useTranslation()
  const resolvedTitle = title ?? t('common.copy')
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current)
  }, [])

  const handleCopy = useCallback(async () => {
    const ok = await copyTextWithFeedback(content)
    if (!ok) {
      onError?.()
      return
    }
    setCopied(true)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setCopied(false), 2000)
  }, [content, onError])

  return (
    <div className="flex items-center gap-1">
      <span
        aria-live="polite"
        className={cn(
          'text-xs text-success transition-opacity',
          copied ? 'opacity-100' : 'pointer-events-none w-0 overflow-hidden opacity-0'
        )}
      >
        {t('common.copied')}
      </span>
      <button
        onClick={handleCopy}
        data-testid={testId}
        className={cn(
          'flex items-center justify-center w-7 h-7 rounded-[6px] transition-colors shrink-0 select-none',
          copied
            ? 'text-success'
            : 'text-muted-foreground hover:text-foreground hover:bg-foreground/5',
          'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
          className
        )}
        title={copied ? t('common.copied') : resolvedTitle}
      >
        {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
      </button>
    </div>
  )
}
