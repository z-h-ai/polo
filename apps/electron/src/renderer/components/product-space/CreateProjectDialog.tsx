import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  clientWorkbenchButtonClassName,
  clientWorkbenchDialogClassName,
  clientWorkbenchOverlayClassName,
  clientWorkbenchPrimaryClassName,
  useClientWorkbenchStyle,
} from '@/components/ui/client-workbench'
import { useProductSpaceContext } from '@/context/ProductSpaceContext'
import { useProjectLightweightEntry } from '../projects/enter-project'
import type { PersonalProjectSummary, ProjectSummary } from '@polo-ai/shared/protocol'
import { toLightweightProjectInput } from '../projects/projects-api'
import { useCreateProject } from './useCreateProject'
import type { PmProjectCommandScope } from '../projects/projects-api'

/**
 * POO-205 minimal create-project dialog (Spec Q1/Q3: a project is a
 * lightweight entity INSIDE an organization).
 *
 * One shared instance hosted by App next to the product-space switch dialog;
 * the home「项目」区域 is the only entry. The form is name (required,
 * autofocus) + optional purpose — NO owner name (the acting account owns the
 * project by construction), NO payment responsibility consent, NO phone
 * verification, NO idempotency key or receipt query (the whole POO-196
 * client-side-enterprise surface is retired; polo-admin decides authority).
 *
 * POO-269 (PSP-03): the command exists in EITHER committed space — an
 * organization space sends the r1 organization envelope; the committed
 * PERSONAL space sends the r2 strict personal scope (the account IS the
 * owner).
 *
 * POO-269 D15 (UI-3): the「前往组织空间」guidance face is GONE — the old
 * org-only rule no longer has a face to render, and an UN-COMMITTED window
 * (no active space; unreachable from the home entry in practice) shows the
 * inert header with a close button. The committed PERSONAL space additionally
 * gets the「指令」field (optional; only a non-empty value enters the command)
 * and its own description copy; the enterprise dialog renders exactly as
 * before.
 *
 * HIG (retained): single primary action; Enter submits only when the form
 * validates; an IME composition Enter (isComposing / keyCode 229) never
 * submits; Escape cannot dismiss an in-flight submit; errors sit next to
 * their field; success is the created PROJECT — the dialog closes and the
 * lightweight entry lands the project home (never a space switch here: the
 * organization is already the committed space).
 */
export function CreateProjectDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Success continuation — the lightweight project entry. Injected so the
   * production wiring and isolated tests share one surface; the dialog never
   * navigates on its own beyond handing the project over. */
  /** POO-269: the fresh wire summary of either contract (r1/r2). */
  onCreated?: (accountId: string, project: ProjectSummary | PersonalProjectSummary) => void
}) {
  const { t } = useTranslation()
  const workbenchStyle = useClientWorkbenchStyle()
  const space = useProductSpaceContext()
  const { enterProject } = useProjectLightweightEntry()
  const accountId = space.accountId

  // POO-269 U7a (PSP-03): the create scope is EITHER committed space — the
  // organization envelope (r1) or the committed personal scope (r2, strict:
  // no organizationEnterpriseId key).
  const committed = space.activeProductSpace
  const orgScope: PmProjectCommandScope | null = !committed
    ? null
    : committed.kind === 'enterprise'
      ? { accountId, productSpaceId: committed.id, organizationEnterpriseId: committed.enterpriseId }
      : { accountId, productSpaceId: committed.id }
  // POO-269 D15 (UI-3): the personal dialog adds the「指令」field and its own
  // description copy; the enterprise dialog stays byte-identical.
  const isPersonal = committed?.kind === 'personal'

  const creator = useCreateProject(orgScope)
  const { phase, values, fieldErrors, submitErrorKey } = creator

  const nameInputRef = useRef<HTMLInputElement>(null)

  const handleCreated = useCallback((project: ProjectSummary | PersonalProjectSummary) => {
    creator.reset()
    onOpenChange(false)
    if (onCreated) {
      onCreated(accountId, project)
      return
    }
    // POO-269 D11: the wire row enters renderer state through the ONE
    // normalization (a personal row has no organizationEnterpriseId to
    // carry; its scope stamp is the committed personal space).
    const committedSpaceId = committed?.id
    if (!committedSpaceId) return
    void enterProject(accountId, toLightweightProjectInput(project, committedSpaceId))
  }, [accountId, committed, creator, enterProject, onCreated, onOpenChange])

  const runSubmit = useCallback(() => {
    if (phase !== 'form') return
    void creator.submit().then(project => {
      if (project) handleCreated(project)
    })
  }, [creator, handleCreated, phase])

  const handleOpenChange = useCallback((next: boolean) => {
    if (!next) creator.reset()
    onOpenChange(next)
  }, [creator, onOpenChange])

  // D7 (retained): an Enter that only confirms an IME composition is text
  // input, not a submit intent.
  const handleFormKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.nativeEvent?.isComposing || event.nativeEvent.keyCode === 229)) {
      event.preventDefault()
    }
  }, [])

  // Fresh open → the name field, always (the form resets on close).
  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => nameInputRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [open])

  const formVisible = Boolean(orgScope) && phase === 'form'
  const submitting = phase === 'submitting'

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-testid="create-project-dialog"
        data-phase={phase}
        style={workbenchStyle}
        overlayStyle={workbenchStyle}
        overlayClassName={clientWorkbenchOverlayClassName}
        className={clientWorkbenchDialogClassName}
        onEscapeKeyDown={event => { if (submitting) event.preventDefault() }}
        onInteractOutside={event => { if (submitting) event.preventDefault() }}
        showCloseButton={!submitting}
        onOpenAutoFocus={event => {
          event.preventDefault()
          nameInputRef.current?.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle data-testid="create-project-title">{t('createProject.title')}</DialogTitle>
          <DialogDescription>
            {isPersonal ? t('createProject.descriptionPersonal') : t('createProject.description')}
          </DialogDescription>
        </DialogHeader>

        {orgScope ? (
          <form
            id="create-project-form"
            className="px-[20px] pb-[6px]"
            onKeyDown={handleFormKeyDown}
            onSubmit={event => {
              event.preventDefault()
              runSubmit()
            }}
            noValidate
          >
            {submitErrorKey ? (
              <div
                role="alert"
                data-testid="create-project-submit-error"
                className="mb-[12px] rounded-[10px] bg-[var(--destructive-soft)] px-[12px] py-[10px] text-[12px] leading-[1.55] text-destructive"
              >
                {t(submitErrorKey)}
              </div>
            ) : null}

            <div className="flex flex-col gap-[12px]">
              <label className="block">
                <span className="mb-[5px] block text-[12px] font-medium text-foreground">
                  {t('createProject.field.nameLabel')}
                </span>
                <Input
                  ref={nameInputRef}
                  data-testid="create-project-name-input"
                  value={values.name}
                  maxLength={creator.fieldLimits.nameMax}
                  placeholder={t('createProject.field.namePlaceholder')}
                  disabled={submitting}
                  onChange={event => creator.setField('name', event.target.value)}
                  aria-invalid={Boolean(fieldErrors.name)}
                  aria-describedby="create-project-name-hint"
                />
                <span id="create-project-name-hint" className="mt-[4px] block text-[11px] leading-[1.45] text-foreground-50">
                  {fieldErrors.name ? t(fieldErrors.name, { max: creator.fieldLimits.nameMax }) : ''}
                </span>
              </label>
              <label className="block">
                <span className="mb-[5px] block text-[12px] font-medium text-foreground">
                  {t('createProject.field.purposeOptional')}
                </span>
                <Textarea
                  data-testid="create-project-purpose-input"
                  value={values.purpose}
                  maxLength={creator.fieldLimits.purposeMax}
                  placeholder={t('createProject.field.purposePlaceholder')}
                  rows={2}
                  disabled={submitting}
                  onChange={event => creator.setField('purpose', event.target.value)}
                  aria-invalid={Boolean(fieldErrors.purpose)}
                  aria-describedby="create-project-purpose-hint"
                />
                <span id="create-project-purpose-hint" className="mt-[4px] block text-[11px] leading-[1.45] text-foreground-50">
                  {fieldErrors.purpose ? t(fieldErrors.purpose, { max: creator.fieldLimits.purposeMax }) : ''}
                </span>
              </label>
              {isPersonal ? (
                // POO-269 D15: the「指令」field is PERSONAL-only — it names the
                // requirements the assistant follows inside this project (the
                // same project context the settings view edits). Optional end
                // to end: an empty value never enters the command.
                <label className="block">
                  <span className="mb-[5px] block text-[12px] font-medium text-foreground">
                    {t('createProject.field.instructionsOptional')}
                  </span>
                  <Textarea
                    data-testid="create-project-instructions-input"
                    value={values.instructions}
                    maxLength={creator.fieldLimits.instructionsMax}
                    placeholder={t('createProject.field.instructionsPlaceholder')}
                    rows={3}
                    disabled={submitting}
                    onChange={event => creator.setField('instructions', event.target.value)}
                    aria-invalid={Boolean(fieldErrors.instructions)}
                    aria-describedby="create-project-instructions-hint"
                  />
                  <span id="create-project-instructions-hint" className="mt-[4px] block text-[11px] leading-[1.45] text-foreground-50">
                    {fieldErrors.instructions ? t(fieldErrors.instructions, { max: creator.fieldLimits.instructionsMax }) : ''}
                  </span>
                </label>
              ) : null}
            </div>
          </form>
        ) : null}

        {orgScope ? (
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              className={clientWorkbenchButtonClassName}
              data-testid="create-project-cancel"
              disabled={submitting}
              onClick={() => handleOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            {formVisible ? (
              <Button
                type="submit"
                form="create-project-form"
                className={clientWorkbenchPrimaryClassName}
                data-testid="create-project-submit"
                disabled={submitting}
              >
                {submitting
                  ? (
                    <span className="inline-flex items-center gap-[6px]">
                      <Loader2 className="size-[13px] shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      {t('createProject.submitting')}
                    </span>
                  )
                  : t('createProject.submit')}
              </Button>
            ) : null}
          </DialogFooter>
        ) : (
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              className={clientWorkbenchButtonClassName}
              data-testid="create-project-close"
              onClick={() => handleOpenChange(false)}
            >
              {t('common.close')}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
