/**
 * POO-305 D7 (CMD-05) — the member-facing proposal dialog. A non-direct
 * editor proposes a full-replacement change (名称 / 描述 / 正文 prefilled
 * with the prompt's current content); the proposal rides
 * `ppromptSubmitProposal` with the prompt's current version as its base.
 * A FAILED submit keeps the dialog open (fields intact) with the localized
 * wire error inline — a stale base (409 pprompt_version_conflict) tells the
 * user the prompt changed and the proposal must be re-based.
 */
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ProjectPrompt } from '@polo-ai/shared/protocol'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { collectProjectPromptDraftIssues } from '@/lib/project-prompts'

export interface ProjectPromptSubmitDialogProps {
  open: boolean
  prompt: ProjectPrompt
  submitting: boolean
  errorMessage?: string | null
  onCancel: () => void
  onSubmit: (input: { name: string; description: string; body: string }) => void
}

export function ProjectPromptSubmitDialog({
  open,
  prompt,
  submitting,
  errorMessage,
  onCancel,
  onSubmit,
}: ProjectPromptSubmitDialogProps) {
  const { t } = useTranslation()
  const [name, setName] = useState(prompt.name)
  const [description, setDescription] = useState(prompt.description)
  const [body, setBody] = useState(prompt.body)

  // Prefill from the prompt's CURRENT content on every fresh open; a failed
  // submit keeps the dialog (and the typed fields) open. P1-3: the prefill
  // keys on the prompt's IDENTITY (id + version), never on the list-object
  // reference — a background directory refresh re-creates the `prompt`
  // object and must not wipe what the user is typing.
  useEffect(() => {
    if (!open) return
    if (errorMessage) return
    setName(prompt.name)
    setDescription(prompt.description)
    setBody(prompt.body)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- P1-3: identity
    // (id+version) is the reset trigger; the object reference is deliberately
    // not a dependency.
  }, [open, prompt?.id, prompt?.version, errorMessage])

  const issues = useMemo(
    () => (open ? collectProjectPromptDraftIssues({
      name,
      description,
      body,
      existingNames: [prompt.name],
      ignoreExistingName: prompt.name,
    }) : []),
    [open, name, description, body, prompt.name],
  )
  const canSubmit = issues.length === 0 && !submitting

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !submitting) onCancel() }}>
      <DialogContent data-testid="project-prompt-submit-dialog">
        <DialogHeader>
          <DialogTitle>{t('projectPrompts.submit.title')}</DialogTitle>
        </DialogHeader>
        <p data-testid="project-prompt-submit-hint" className="m-0 text-[12.5px] text-muted-foreground">
          {t('projectPrompts.submit.hint')}
        </p>
        {errorMessage ? (
          <p
            data-testid="project-prompt-submit-error"
            role="alert"
            className="m-0 text-[12px] text-destructive"
          >
            {errorMessage}
          </p>
        ) : null}
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="project-prompt-submit-name" className="text-[12.5px] font-medium text-foreground">
              {t('projectPrompts.nameLabel')}
            </label>
            <input
              id="project-prompt-submit-name"
              data-testid="project-prompt-submit-name"
              type="text"
              value={name}
              disabled={submitting}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-[8px] border border-border bg-background px-2.5 py-2 text-[13px] text-foreground outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="project-prompt-submit-description" className="text-[12.5px] font-medium text-foreground">
              {t('projectPrompts.descriptionLabel')}
            </label>
            <textarea
              id="project-prompt-submit-description"
              data-testid="project-prompt-submit-description"
              value={description}
              disabled={submitting}
              onChange={(e) => setDescription(e.target.value)}
              rows={2}
              className="w-full resize-none rounded-[8px] border border-border bg-background px-2.5 py-2 text-[13px] text-foreground outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="project-prompt-submit-body" className="text-[12.5px] font-medium text-foreground">
              {t('projectPrompts.bodyLabel')}
            </label>
            <textarea
              id="project-prompt-submit-body"
              data-testid="project-prompt-submit-body"
              value={body}
              disabled={submitting}
              onChange={(e) => setBody(e.target.value)}
              rows={8}
              className="w-full min-h-[160px] resize-y rounded-[8px] border border-border bg-background px-2.5 py-2 font-mono text-[13px] text-foreground outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
            />
          </div>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="project-prompt-submit-cancel"
            disabled={submitting}
            onClick={onCancel}
            className="h-8 px-3 rounded-[6px] text-[13px] text-muted-foreground hover:bg-foreground/[0.05] disabled:opacity-40"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            data-testid="project-prompt-submit-confirm"
            disabled={!canSubmit}
            onClick={() => onSubmit({ name: name.trim(), description: description.trim(), body })}
            className="h-8 px-3 rounded-[6px] text-[13px] font-medium bg-accent text-accent-foreground disabled:opacity-40 hover:opacity-90"
          >
            {t('projectPrompts.submit.confirm')}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
