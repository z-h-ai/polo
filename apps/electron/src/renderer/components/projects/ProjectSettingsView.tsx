import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { AlertCircle, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  clientWorkbenchButtonClassName,
  clientWorkbenchPrimaryClassName,
} from '@/components/ui/client-workbench'
import { useProductSpaceContext } from '@/context/ProductSpaceContext'
import { PROJECT_INSTRUCTIONS_MAX_CHARS, PROJECT_NAME_MAX_CHARS, PROJECT_PURPOSE_MAX_CHARS } from '@polo-ai/shared/protocol'
import type { PersonalProjectSummary, PmPersonalScopeInput, PmOrganizationScopeInput, ProjectFileEditPolicy, ProjectSummaryWithOptionalPolicy } from '@polo-ai/shared/protocol'
import { updateProjectInput, projectActionErrorKeyOf } from './projects-api'

/**
 * POO-205 项目设置 view (settings视图) — edit the project's name / purpose /
 * instructions (PATCH semantics via `pm:updateProject`: absent fields stay
 * unchanged; clearing purpose/instructions sends the empty string and the
 * server normalizes it to absent). Owner/manager authority is decided by
 * polo-admin on the wire — the view still only offers the form to roles that
 * can plausibly save, and a `prj_*` answer surfaces through the shared
 * pm error mapping instead of a silent no-op.
 *
 * C8 (R8): the dialog was REDONE for the project-tab sidebar entry —
 * per-field length counters (256/2000/8192, the contract constants), a
 * success toast on a landed save, and a MEMBER face that is a real READ-ONLY
 * view of the full instructions (the R7 adjudication: 成员角色打开时指令只读
 * 视图可见全文) instead of the old forbidden dead-end. The caller supplies
 * `canManage` from the member-panel source (the roster's viewer role); the
 * tab-carried `myRole` only fills in before the roster has spoken.
 *
 * POO-322: the view follows the workbench dialog composition — the caller
 * renders it as a DIRECT DialogContent child (no scroll wrapper). The body
 * (`project-settings-view`) and the read-only root carry px-[20px] to line up
 * with the title and scroll themselves (max-h-[60vh]); the actions moved OUT
 * of the scroll body into a sibling DialogFooter, which only gets the
 * border-t / px-[20px] / py-[13px] rhythm as a direct DialogContent child —
 * so the footer stays visible while the body scrolls.
 */

export function ProjectSettingsView({ project, canManage, onSaved, onDirtyChange, onSavingChange, autoFocusName }: {
  /** POO-269: a wire summary of either shape — the r1/r3 enterprise summary
   * or the r2 personal one (the view reads only the shared fields).
   * POL-379 (POO-358): an r3 summary carries `fileEditPolicy`; an r1 one has
   * no such key, which reads as "unknown / old backend" and hides the
   * policy field (rule 20). */
  project: ProjectSummaryWithOptionalPolicy | PersonalProjectSummary
  /** Edit authority, resolved by the CALLER from the live member roster
   * (the member-panel source). False renders the read-only view. When
   * omitted the view falls back to the summary's own role. */
  canManage?: boolean
  /** Success continuation — the fresh summary (name/purpose/fileEditPolicy
   * may have changed; the nav list re-reads on next mount). */
  onSaved: (project: ProjectSummaryWithOptionalPolicy | PersonalProjectSummary) => void
  /** POO-393 U4: optional dirty mirror — fires whenever the draft's dirtiness
   * FLIPS (clean→dirty and dirty→clean). The host (ProjectTabSidebar's
   * settings dialog) uses it to decide whether closing the dialog needs a
   * 放弃未保存的修改 confirmation. Behavior-neutral when unset. */
  onDirtyChange?: (dirty: boolean) => void
  /** POO-393 review (C): optional saving mirror, the dirty mirror's twin —
   * fires whenever the in-flight-save state FLIPS. The host freezes the
   * dialog's close paths (X / Esc / outside click) while a save is in flight,
   * so the window cannot vanish under a pending write. Behavior-neutral when
   * unset. */
  onSavingChange?: (saving: boolean) => void
  /** POO-430 Fix-B (review): focus the NAME input on mount — the home card
   * ⋯ menu's「重命名」opens the dialog through this hint (项目设置 leaves
   * the focus alone). A member (read-only face) simply has no input to
   * focus — the hint is inert there. */
  autoFocusName?: boolean
}) {
  const { t } = useTranslation()
  const space = useProductSpaceContext()
  const committed = space.activeProductSpace
  // POO-269 U7a (PSP-09): the update scope is either committed space — the
  // organization envelope (r1) or the committed personal scope (r2); the
  // personal branch carries no organizationEnterpriseId key (strict wire).
  const orgScope: PmOrganizationScopeInput | PmPersonalScopeInput | null = !committed
    ? null
    : committed.kind === 'enterprise'
      ? {
        accountId: space.accountId,
        productSpaceId: committed.id,
        organizationEnterpriseId: committed.enterpriseId,
      }
      : {
        accountId: space.accountId,
        productSpaceId: committed.id,
      }

  const effectiveCanManage = canManage ?? (project.myRole === 'owner' || project.myRole === 'manager')
  const [name, setName] = useState(project.name)
  const [purpose, setPurpose] = useState(project.purpose ?? '')
  const [instructions, setInstructions] = useState(project.instructions ?? '')
  // POL-379 (POO-358): the file edit policy the WIRE answered for this
  // project. `null` = unknown (a personal project, or an old backend whose
  // r1 answer has no key) — the field stays hidden and the save never
  // carries it (rule 13 / rule 20).
  const wirePolicy: ProjectFileEditPolicy | null = 'organizationEnterpriseId' in project && 'fileEditPolicy' in project
    ? project.fileEditPolicy ?? null
    : null
  const [fileEditPolicy, setFileEditPolicy] = useState<ProjectFileEditPolicy | null>(wirePolicy)
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; purpose?: string; instructions?: string }>({})
  const [errorKey, setErrorKey] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // POO-393 review (C): generation guard — every save() attempt takes a
  // number; after the await, toast / onSaved / state writes only apply while
  // that number is still CURRENT, so a stale answer never overreaches: a
  // 还原 (reset) or a project switch (the [project.id] effect above) bumps
  // the generation and invalidates the in-flight attempt's callbacks. If the
  // dialog vanishes mid-save for a system reason, a LANDED save's onSaved
  // still fires once (correct — the write did land; the host refreshes) and
  // the guard keeps it from double-firing after a newer attempt took over.
  // The sidebar additionally freezes every close path while saving
  // (onSavingChange), so the normal flow never unmounts mid-flight at all.
  const generationRef = useRef(0)

  // POO-430 Fix-B (review): the「重命名」entry lands with the caret in the
  // name field. The view remounts fresh for every dialog open (Radix
  // unmounts the content), so a mount-time effect is the whole mechanism;
  // a no-focus open never runs it. The ref stays null on the read-only
  // member face — no input, no focus, no crash.
  const nameInputRef = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    if (autoFocusName) nameInputRef.current?.focus()
  }, [autoFocusName])

  // A different project's settings must never inherit this form's draft.
  useEffect(() => {
    generationRef.current += 1
    setName(project.name)
    setPurpose(project.purpose ?? '')
    setInstructions(project.instructions ?? '')
    setFileEditPolicy('organizationEnterpriseId' in project && 'fileEditPolicy' in project
      ? project.fileEditPolicy ?? null
      : null)
    setFieldErrors({})
    setErrorKey(null)
    setSaving(false)
  }, [project.id]) // eslint-disable-line react-hooks/exhaustive-deps -- the draft resets on the PROJECT identity, not on every summary refresh

  const dirty = useMemo(() => (
    name !== project.name
    || purpose !== (project.purpose ?? '')
    || instructions !== (project.instructions ?? '')
    || (fileEditPolicy !== null && fileEditPolicy !== wirePolicy)
  ), [fileEditPolicy, instructions, name, project.instructions, project.name, project.purpose, purpose, wirePolicy])

  // POO-393 U4: report dirtiness FLIPS to the host (a settings dialog that
  // must ask 放弃未保存的修改 on X / Esc / outside click). Mounted after the
  // dirty memo — hook order is unaffected; the host owns the decision, the
  // view's own behavior is untouched.
  useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])

  // POO-393 review (C): mirror the saving state up, the same way dirty is —
  // the host owns the close-freeze decision; the view's own behavior is
  // untouched. Mounted after the `saving` state — hook order is unaffected.
  useEffect(() => {
    onSavingChange?.(saving)
  }, [saving, onSavingChange])

  const save = useCallback(async () => {
    if (!orgScope || saving) return
    const errors: typeof fieldErrors = {}
    const trimmedName = name.trim()
    if (!trimmedName) errors.name = 'createProject.error.nameRequired'
    setFieldErrors(errors)
    if (Object.values(errors).some(Boolean)) return
    const generation = ++generationRef.current
    setSaving(true)
    setErrorKey(null)
    try {
      const response = await window.electronAPI.pmUpdateProject(updateProjectInput(orgScope, project.id, {
        // PATCH semantics: empty string clears; only CHANGED fields travel.
        ...(trimmedName !== project.name ? { name: trimmedName } : {}),
        ...(purpose !== (project.purpose ?? '') ? { purpose } : {}),
        ...(instructions !== (project.instructions ?? '') ? { instructions } : {}),
        // POL-379: the policy travels only when the draft differs from what
        // the wire answered (absent = unchanged; the personal scope never
        // sends it — the field is null there and this branch cannot fire).
        ...(fileEditPolicy !== null && fileEditPolicy !== wirePolicy ? { fileEditPolicy } : {}),
      }))
      if (generation !== generationRef.current) return
      toast.success(t('projectSettings.saved'))
      onSaved(response.project)
    } catch (error) {
      if (generation !== generationRef.current) return
      // C8: pm wire codes map through the shared pm presentation — never a
      // raw code, and a prj_forbidden is exactly what it says.
      setErrorKey(projectActionErrorKeyOf(error))
    } finally {
      if (generation === generationRef.current) setSaving(false)
    }
  }, [fileEditPolicy, instructions, name, onSaved, orgScope, project.id, project.instructions, project.name, project.purpose, purpose, saving, t, wirePolicy])

  // C8 R7: a member sees the project as it IS — every field, instructions in
  // full — with no editing affordance. The advisory names the authority, it
  // never hides the content.
  if (!effectiveCanManage) {
    return (
      <div className="flex min-h-0 max-h-[60vh] flex-col gap-[12px] overflow-y-auto px-[20px] pb-[20px]" data-testid="project-settings-readonly">
        <p
          role="note"
          data-testid="project-settings-readonly-hint"
          className="m-0 flex items-start gap-[8px] rounded-xl bg-foreground-5 px-[12px] py-[10px] text-[12px] leading-[1.55] text-muted-foreground"
        >
          <AlertCircle className="mt-[2px] size-[14px] shrink-0" aria-hidden="true" />
          <span>{t('poo205.settings.forbidden')}</span>
        </p>
        <ReadOnlyField label={t('createProject.field.nameLabel')} value={project.name} testId="project-settings-readonly-name" />
        {project.purpose ? (
          <ReadOnlyField label={t('createProject.field.purposeOptional')} value={project.purpose} testId="project-settings-readonly-purpose" />
        ) : null}
        <ReadOnlyField
          label={t('poo205.settings.instructionsLabel')}
          value={project.instructions ?? ''}
          testId="project-settings-readonly-instructions"
          multiline={true}
          emptyText={t('poo205.settings.instructionsHint')}
        />
        {/* POL-379 (POO-358): a member READS the current file-edit mode
            (rule 13) — hidden entirely when the wire never spoke r3. */}
        {wirePolicy !== null && (
          <ReadOnlyField
            label={t('projectSettings.fileEditPolicy.label')}
            value={t(wirePolicy === 'everyone'
              ? 'projectSettings.fileEditPolicy.option.everyone'
              : 'projectSettings.fileEditPolicy.option.managers')}
            testId="project-settings-readonly-file-edit-policy"
          />
        )}
      </div>
    )
  }

  // POO-322: TWO sibling nodes — the body scrolls itself; the DialogFooter
  // (sibling, direct DialogContent child at the call site) keeps the actions
  // visible below the scroll area with the border-t composition rhythm.
  return (
    <>
      <div className="flex min-h-0 max-h-[60vh] flex-col gap-[12px] overflow-y-auto px-[20px] pb-[6px]" data-testid="project-settings-view">
        {errorKey ? (
          <div
            role="alert"
            data-testid="project-settings-error"
            className="flex items-start gap-[8px] rounded-xl bg-[var(--destructive-soft)] px-[12px] py-[10px] text-[12px] leading-[1.55] text-destructive"
          >
            <AlertCircle className="mt-[2px] size-[14px] shrink-0" aria-hidden="true" />
            <span>{t(errorKey)}</span>
          </div>
        ) : null}

        <label className="block shrink-0">
          <span className="mb-[5px] flex items-baseline justify-between gap-[8px]">
            <span className="text-[12px] font-medium text-foreground">
              {t('createProject.field.nameLabel')}
            </span>
            <CharCounter value={name.length} max={PROJECT_NAME_MAX_CHARS} testId="project-settings-name-count" />
          </span>
          <Input
            ref={nameInputRef}
            data-testid="project-settings-name"
            value={name}
            maxLength={PROJECT_NAME_MAX_CHARS}
            disabled={saving}
            onChange={event => setName(event.target.value)}
            aria-invalid={Boolean(fieldErrors.name)}
          />
          <span className="mt-[4px] block text-[11px] leading-[1.45] text-foreground-50">
            {fieldErrors.name ? t(fieldErrors.name) : ''}
          </span>
        </label>

        <label className="block shrink-0">
          <span className="mb-[5px] flex items-baseline justify-between gap-[8px]">
            <span className="text-[12px] font-medium text-foreground">
              {t('createProject.field.purposeOptional')}
            </span>
            <CharCounter value={purpose.length} max={PROJECT_PURPOSE_MAX_CHARS} testId="project-settings-purpose-count" />
          </span>
          <Textarea
            data-testid="project-settings-purpose"
            value={purpose}
            maxLength={PROJECT_PURPOSE_MAX_CHARS}
            rows={3}
            disabled={saving}
            placeholder={t('poo205.settings.purposePlaceholder')}
            onChange={event => setPurpose(event.target.value)}
          />
        </label>

        <label className="block shrink-0">
          <span className="mb-[5px] flex items-baseline justify-between gap-[8px]">
            <span className="text-[12px] font-medium text-foreground">
              {t('poo205.settings.instructionsLabel')}
            </span>
            <CharCounter value={instructions.length} max={PROJECT_INSTRUCTIONS_MAX_CHARS} testId="project-settings-instructions-count" />
          </span>
          <Textarea
            data-testid="project-settings-instructions"
            value={instructions}
            maxLength={PROJECT_INSTRUCTIONS_MAX_CHARS}
            rows={6}
            disabled={saving}
            placeholder={t('poo205.settings.instructionsPlaceholder')}
            onChange={event => setInstructions(event.target.value)}
          />
          <span className="mt-[4px] block text-[11px] leading-[1.45] text-foreground-50">
            {t('poo205.settings.instructionsHint')}
          </span>
        </label>

        {/* POO-514 V8: 「不让前台看」 — the messaging front desk excludes
            this project when the toggle is on (ROUTE-15). Reads/writes
            frontDeskExcludedProjects via the device preferences. */}
        <FrontDeskExcludeToggle projectId={project.id} />

        {/* POL-379 (POO-358): 「文件权限」 — two radio options, committed with
            the same 保存 (rule 13). Hidden for a personal project and when
            the backend never spoke r3 (wirePolicy null). */}
        {wirePolicy !== null && (
          <fieldset className="block shrink-0 border-0 p-0" data-testid="project-settings-file-edit-policy">
            <span className="mb-[5px] block text-[12px] font-medium text-foreground">
              {t('projectSettings.fileEditPolicy.label')}
            </span>
            <div role="radiogroup" aria-label={t('projectSettings.fileEditPolicy.label')} className="flex flex-col gap-[6px]">
              <PolicyRadio
                testId="project-settings-file-edit-policy-everyone"
                checked={fileEditPolicy === 'everyone'}
                disabled={saving}
                onCheck={() => setFileEditPolicy('everyone')}
              >
                {t('projectSettings.fileEditPolicy.option.everyone')}
              </PolicyRadio>
              <PolicyRadio
                testId="project-settings-file-edit-policy-managers"
                checked={fileEditPolicy === 'managers'}
                disabled={saving}
                onCheck={() => setFileEditPolicy('managers')}
              >
                {t('projectSettings.fileEditPolicy.option.managers')}
              </PolicyRadio>
            </div>
          </fieldset>
        )}
      </div>

      <DialogFooter data-testid="project-settings-footer">
        {saving ? (
          <span className="mr-auto inline-flex items-center gap-[6px] text-[12px] text-muted-foreground" data-testid="project-settings-saving">
            <Loader2 className="size-[13px] shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            {t('projectSettings.saving')}
          </span>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          className={clientWorkbenchButtonClassName}
          data-testid="project-settings-reset"
          disabled={saving || !dirty}
          onClick={() => {
            generationRef.current += 1
            setName(project.name)
            setPurpose(project.purpose ?? '')
            setInstructions(project.instructions ?? '')
            setFileEditPolicy(wirePolicy)
            setFieldErrors({})
            setErrorKey(null)
          }}
        >
          {t('poo205.settings.reset')}
        </Button>
        <Button
          type="button"
          className={clientWorkbenchPrimaryClassName}
          data-testid="project-settings-save"
          disabled={saving || !dirty}
          onClick={() => { void save() }}
        >
          {t('poo205.settings.save')}
        </Button>
      </DialogFooter>
    </>
  )
}

/** POL-379 (POO-358): one radio option of the 「文件权限」 group — the same
 * border-box visual language as the read-only face's fields, one 12px line. */
function PolicyRadio({ testId, checked, disabled, onCheck, children }: {
  testId: string
  checked: boolean
  disabled?: boolean
  onCheck: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      onClick={onCheck}
      data-testid={testId}
      className="flex min-h-[32px] w-full items-center gap-[8px] rounded-xl border border-border px-[12px] py-[8px] text-left text-[13px] leading-[1.6] text-foreground transition-colors hover:bg-foreground-5 focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60"
    >
      <span
        aria-hidden="true"
        className={
          checked
            ? 'grid size-[14px] shrink-0 place-items-center rounded-full border-[1.5px] border-accent'
            : 'size-[14px] shrink-0 rounded-full border-[1.5px] border-muted-foreground/40'
        }
      >
        {checked ? <span className="size-[6px] rounded-full bg-accent" /> : null}
      </span>
      <span className="min-w-0 flex-1">{children}</span>
    </button>
  )
}

/** C8: the per-field 「n / max」 counter — contract constants, not literals. */
function CharCounter({ value, max, testId }: { value: number; max: number; testId: string }) {
  const { t } = useTranslation()
  return (
    <span
      data-testid={testId}
      aria-live="off"
      className="shrink-0 text-[11px] leading-[1.45] tabular-nums text-foreground-50"
    >
      {t('projectSettings.charCount', { count: value, max })}
    </span>
  )
}

/** The read-only face's field: the value in full (pre-wrap for the
 * instructions), an explicit 「未设置」 for absent optionals. */
function ReadOnlyField({ label, value, testId, multiline = false, emptyText }: {
  label: string
  value: string
  testId: string
  multiline?: boolean
  emptyText?: string
}) {
  const { t } = useTranslation()
  return (
    <div className="shrink-0" data-testid={testId}>
      <span className="mb-[5px] block text-[12px] font-medium text-foreground">{label}</span>
      {value ? (
        <p className={
          multiline
            ? 'm-0 whitespace-pre-wrap break-words rounded-xl border border-border px-[12px] py-[10px] text-[13px] leading-[1.6] text-foreground'
            : 'm-0 break-words rounded-xl border border-border px-[12px] py-[10px] text-[13px] leading-[1.6] text-foreground'
        }>
          {value}
        </p>
      ) : (
        <p className="m-0 rounded-xl border border-border px-[12px] py-[10px] text-[13px] leading-[1.6] text-muted-foreground">
          {emptyText ?? t('projectSettings.notSet')}
        </p>
      )}
    </div>
  )
}


/** POO-514 V8 (ROUTE-15): 「不让前台看」 toggle — reads/writes the device
 * preferences' frontDeskExcludedProjects for the current scope. */
function FrontDeskExcludeToggle({ projectId }: { projectId: string }) {
  const { t } = useTranslation()
  const [excluded, setExcluded] = useState(false)
  useEffect(() => {
    void window.electronAPI?.getFrontDeskExcludedProjects?.().then(ids => {
      setExcluded(ids.includes(projectId))
    }).catch(() => {})
  }, [projectId])
  return (
    <label className='block shrink-0' data-testid='project-settings-front-desk-exclude'>
      <span className='mb-[5px] block text-[12px] font-medium text-foreground'>
        {t('project.settings.frontDesk.title')}
      </span>
      <label className='flex cursor-pointer items-center gap-[8px]'>
        <input
          type='checkbox'
          checked={excluded}
          onChange={event => {
            const next = event.target.checked
            setExcluded(next)
            void window.electronAPI?.getFrontDeskExcludedProjects?.().then(ids => {
              const updated = next
                ? [...new Set([...ids, projectId])]
                : ids.filter(id => id !== projectId)
              return window.electronAPI?.setFrontDeskExcludedProjects?.(updated)
            }).catch(() => {
              // Rollback on failure.
              setExcluded(!next)
            })
          }}
        />
        <span className='text-[12px] leading-[1.5] text-foreground'>
          {t('project.settings.frontDesk.exclude')}
        </span>
      </label>
      <span className='mt-[4px] block text-[11px] leading-[1.45] text-foreground-50'>
        {t('project.settings.frontDesk.excludeHint')}
      </span>
    </label>
  )
}
