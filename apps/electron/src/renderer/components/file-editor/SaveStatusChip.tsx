/**
 * POO-450 (U10, interface F): the header/strip save status — 「保存中…」
 * (revealed only after 300ms so quick saves never flash) → 「已保存」 (the
 * registry's 3s flash, hidden after) → 「未保存」 (a failed write, persistent
 * until the next attempt settles). The state machine itself lives in U7's
 * registry/useAutoSave; this chip only mirrors it. Nothing renders while the
 * file is clean.
 */

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAutoSave } from './useAutoSave'
import { cn } from '@/lib/utils'

/** 「保存中…」 stays hidden until the write outlives this long (头部状态). */
const SAVING_REVEAL_DELAY_MS = 300

export function SaveStatusChip({ realPath, className }: { realPath: string; className?: string }) {
  const { t } = useTranslation()
  const snapshot = useAutoSave(realPath)
  const [revealSaving, setRevealSaving] = useState(false)

  useEffect(() => {
    if (snapshot?.savePhase !== 'saving') {
      setRevealSaving(false)
      return
    }
    const timer = window.setTimeout(() => setRevealSaving(true), SAVING_REVEAL_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [snapshot?.savePhase])

  if (!snapshot) return null
  if (snapshot.failure) {
    return (
      <span
        data-testid="file-editor-save-status"
        data-save-state="unsaved"
        className={cn('text-[11px] text-destructive', className)}
      >
        {t('fileEditor.save.unsaved')}
      </span>
    )
  }
  if (snapshot.savePhase === 'saving' && revealSaving) {
    return (
      <span
        data-testid="file-editor-save-status"
        data-save-state="saving"
        className={cn('text-[11px] text-muted-foreground', className)}
      >
        {t('fileEditor.save.saving')}
      </span>
    )
  }
  if (snapshot.savedFlashVisible) {
    return (
      <span
        data-testid="file-editor-save-status"
        data-save-state="saved"
        className={cn('text-[11px] text-muted-foreground', className)}
      >
        {t('fileEditor.save.saved')}
      </span>
    )
  }
  return null
}
