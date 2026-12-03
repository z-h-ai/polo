import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PROJECT_SKILL_CHANGE_NOTE_MAX_CHARS } from '@polo-ai/shared/protocol'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

/** Max chars of the "What changed" note — the CONTRACT constant, not a copy. */
const NOTE_MAX_CHARS = PROJECT_SKILL_CHANGE_NOTE_MAX_CHARS

export interface ProjectSkillSubmitDialogProps {
  open: boolean
  submitting: boolean
  /**
   * POO-253 v2 (render-review R1-7): a FAILED submit keeps the dialog open and
   * shows the localized wire error inline — the typed note is preserved.
   */
  errorMessage?: string | null
  onCancel: () => void
  onSubmit: (note: string) => void
}

/**
 * POO-253 v2 Q2 — the member-facing submit dialog.
 *
 * A non-direct-editor's local copy can only travel as a change proposal, and
 * the proposal MUST carry a non-blank "What changed" note (≤500 chars — the
 * reviewer reads this instead of a line-by-line diff). Blank/whitespace-only
 * notes keep the submit button disabled.
 */
export function ProjectSkillSubmitDialog({ open, submitting, errorMessage, onCancel, onSubmit }: ProjectSkillSubmitDialogProps) {
  const { t } = useTranslation()
  const [note, setNote] = useState('')

  // Fresh dialog, fresh note — a stale draft from a previous attempt must not
  // silently ride along with the next submission. (A FAILED attempt does NOT
  // reopen the dialog — it stays open, so the note survives R1-7.)
  useEffect(() => {
    if (open) setNote('')
  }, [open])

  const trimmed = note.trim()
  const canSubmit = trimmed.length > 0 && trimmed.length <= NOTE_MAX_CHARS && !submitting

  return (
    // POO-253 v2 (render-review R3-6/N5): while the submit travels, Esc and the
    // mask CANNOT close the dialog — closing mid-request would leave neither
    // the inline error (dialog gone) nor a toast. The buttons are already
    // disabled; this closes the keyboard/mask leak.
    <Dialog open={open} onOpenChange={(next) => { if (!next && !submitting) onCancel() }}>
      <DialogContent data-testid="project-skill-submit-dialog">
        <DialogHeader>
          <DialogTitle>{t('projectSkills.submitDialogTitle')}</DialogTitle>
        </DialogHeader>
        <p data-testid="project-skill-submit-dialog-hint" className="m-0 text-[12.5px] text-muted-foreground">
          {t('projectSkills.submitDialogHint')}
        </p>
        {errorMessage ? (
          <p
            data-testid="project-skill-submit-error"
            role="alert"
            className="m-0 text-[12px] text-destructive"
          >
            {errorMessage}
          </p>
        ) : null}
        <div className="space-y-1.5">
          <label
            htmlFor="project-skill-submit-note"
            className="text-[12.5px] font-medium text-foreground"
          >
            {t('projectSkills.submitDialogNoteLabel')}
          </label>
          <textarea
            id="project-skill-submit-note"
            data-testid="project-skill-submit-note"
            value={note}
            disabled={submitting}
            onChange={(e) => setNote(e.target.value.slice(0, NOTE_MAX_CHARS))}
            placeholder={t('projectSkills.submitDialogNoteRequired')}
            rows={4}
            className="w-full resize-none rounded-[8px] border border-border bg-background px-2.5 py-2 text-[13px] text-foreground outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
          />
          <div className="flex items-center justify-end gap-2">
            {trimmed.length === 0 && (
              <span
                data-testid="project-skill-submit-note-required"
                className="mr-auto text-[11px] text-muted-foreground"
              >
                {t('projectSkills.submitDialogNoteRequired')}
              </span>
            )}
            <span
              data-testid="project-skill-submit-note-counter"
              className="text-[11px] tabular-nums text-muted-foreground"
            >
              {note.length}/{NOTE_MAX_CHARS}
            </span>
          </div>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="project-skill-submit-cancel"
            disabled={submitting}
            onClick={onCancel}
            className="h-8 px-3 rounded-[6px] text-[13px] text-muted-foreground hover:bg-foreground/[0.05] disabled:opacity-40"
          >
            {t('projectSkills.detailCancel')}
          </button>
          <button
            type="button"
            data-testid="project-skill-submit-confirm"
            disabled={!canSubmit}
            onClick={() => onSubmit(trimmed)}
            className="h-8 px-3 rounded-[6px] text-[13px] font-medium bg-accent text-accent-foreground disabled:opacity-40 hover:opacity-90"
          >
            {t('projectSkills.submitUpdate')}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
