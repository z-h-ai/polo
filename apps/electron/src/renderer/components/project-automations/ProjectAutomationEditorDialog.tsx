/**
 * POO-497 PA-UI (D12) — the 三行轻编辑器: a pure-UI dialog (什么时候 / 做什么 /
 * 开启状态) that saves through automations:update; it never routes through
 * the AI. 什么时候 only carries the schedule Tabs (每天/每周/每月 + time +
 * weekday multi-select + month-day + 仅工作日) for SCHEDULED tasks — a
 * triggered task's「什么时候」is its condition, shown read-only (editing the
 * condition needs the label picker, which is not part of D12).
 *
 * Footer = 取消/保存 with the quiet outline-small pair (LarkConnectDialog
 * posture); the grey bottom line carries the C1-A catch-up promise
 * 「电脑没开时，下次打开补做最近一次」.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type {
  ProjectAutomationWithRecords,
  UpdateProjectAutomationInput,
} from '@polo-ai/shared/admin/project-automations-contract'
import { cn } from '@/lib/utils'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { describeTrigger, draftToSchedule, scheduleToDraft, type ProjectAutomationTriggerNameResolution, type ScheduleEditorDraft } from './project-automations-format'

export interface ProjectAutomationEditorDialogProps {
  open: boolean
  automation: ProjectAutomationWithRecords
  saving: boolean
  /** A FAILED save keeps the dialog open and shows the localized wire error. */
  errorMessage?: string | null
  /** POO-527 tri-state: the trigger's display name ({resolved}), a dead
   * labelAdd condition ({unresolved} → the 已失效 copy), or null when the
   * host cannot judge (config still loading → raw-value fallback). */
  resolveTriggerName?: (trigger: ProjectAutomationWithRecords['trigger']) => ProjectAutomationTriggerNameResolution | null
  onCancel: () => void
  /** The host performs updateAutomation + the 下一次 toast. */
  onSave: (input: UpdateProjectAutomationInput) => void
}

const WEEKDAYS: ReadonlyArray<{ iso: number }> = [1, 2, 3, 4, 5, 6, 7].map((iso) => ({ iso }))

export function ProjectAutomationEditorDialog({
  open,
  automation,
  saving,
  errorMessage,
  resolveTriggerName,
  onCancel,
  onSave,
}: ProjectAutomationEditorDialogProps) {
  const { t } = useTranslation()
  const scheduled = automation.kind === 'scheduled'
  const [draft, setDraft] = useState<ScheduleEditorDraft>(() => scheduleToDraft(automation.schedule))
  const [instruction, setInstruction] = useState(automation.instruction)
  const [enabled, setEnabled] = useState(automation.enabled)
  // Fresh dialog, fresh fields — keyed on the definition's identity; a
  // background list refresh re-creating the automation object must NOT wipe
  // what the user is typing (same posture as ProjectPromptEditorDialog P1-3).
  const lastResetKeyRef = useRef('')
  useEffect(() => {
    if (!open) {
      lastResetKeyRef.current = ''
      return
    }
    if (lastResetKeyRef.current === automation.id) return
    lastResetKeyRef.current = automation.id
    setDraft(scheduleToDraft(automation.schedule))
    setInstruction(automation.instruction)
    setEnabled(automation.enabled)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- identity, not the object reference
  }, [open, automation.id])

  // The update payload — only fields the wire accepts, only when valid.
  // A no-change save still sends instruction/enabled? NO: the contract rejects
  // an EMPTY update, so the payload always carries at least the switch state.
  const schedulePayload = useMemo(
    () => (scheduled ? draftToSchedule(draft) : undefined),
    [draft, scheduled],
  )
  const instructionValid = instruction.trim().length > 0
  const canSave = !saving && instructionValid && (!scheduled || schedulePayload !== undefined)

  const handleSave = () => {
    if (!canSave) return
    const input: UpdateProjectAutomationInput = { enabled }
    if (scheduled && schedulePayload) {
      input.schedule = schedulePayload
    }
    if (instruction.trim() !== automation.instruction) {
      input.instruction = instruction.trim()
    }
    onSave(input)
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!next && !saving) onCancel() }}
    >
      <DialogContent data-testid="project-automation-editor-dialog">
        <DialogHeader>
          <DialogTitle>{t('projectAutomations.editor.title', { name: automation.name })}</DialogTitle>
        </DialogHeader>
        {errorMessage ? (
          <p data-testid="project-automation-editor-error" role="alert" className="m-0 text-[12px] text-destructive">
            {errorMessage}
          </p>
        ) : null}
        <div className="space-y-3">
          {/* Row 1: 什么时候 — schedule Tabs (scheduled) / read-only condition (triggered) */}
          <div className="space-y-1.5">
            <div className="text-[12.5px] font-medium text-foreground">{t('projectAutomations.editor.when')}</div>
            {scheduled ? (
              <>
                <Tabs
                  value={draft.freq}
                  onValueChange={(freq) => setDraft((prev) => ({ ...prev, freq: freq as ScheduleEditorDraft['freq'] }))}
                >
                  <TabsList data-testid="project-automation-editor-freq-tabs">
                    <TabsTrigger value="daily" data-testid="project-automation-editor-freq-daily">{t('projectAutomations.editor.freqDaily')}</TabsTrigger>
                    <TabsTrigger value="weekly" data-testid="project-automation-editor-freq-weekly">{t('projectAutomations.editor.freqWeekly')}</TabsTrigger>
                    <TabsTrigger value="monthly" data-testid="project-automation-editor-freq-monthly">{t('projectAutomations.editor.freqMonthly')}</TabsTrigger>
                  </TabsList>
                </Tabs>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    data-testid="project-automation-editor-time"
                    type="time"
                    step={60}
                    value={draft.time}
                    disabled={saving}
                    onChange={(event) => setDraft((prev) => ({ ...prev, time: event.target.value }))}
                    className="w-[110px]"
                    aria-label={t('projectAutomations.editor.timeLabel')}
                  />
                  {draft.freq === 'weekly' && (
                    <div className="flex flex-wrap items-center gap-1" data-testid="project-automation-editor-weekdays">
                      {WEEKDAYS.map(({ iso }) => {
                        const selected = draft.weekdays.includes(iso)
                        return (
                          <button
                            key={iso}
                            type="button"
                            data-testid={`project-automation-editor-weekday-${iso}`}
                            data-selected={selected}
                            disabled={saving}
                            onClick={() => setDraft((prev) => ({
                              ...prev,
                              weekdays: selected
                                ? prev.weekdays.filter((wd) => wd !== iso)
                                : [...prev.weekdays, iso],
                            }))}
                            className={cn(
                              'h-7 min-w-9 rounded-md border px-1.5 text-[12px] transition-colors',
                              selected
                                ? 'border-foreground/25 bg-foreground/[0.07] font-medium text-foreground'
                                : 'border-border/70 bg-background text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground',
                            )}
                          >
                            {t(`projectAutomations.weekday.${iso}`)}
                          </button>
                        )
                      })}
                    </div>
                  )}
                  {draft.freq === 'monthly' && (
                    <label className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
                      {t('projectAutomations.editor.monthDayPrefix')}
                      <Input
                        data-testid="project-automation-editor-month-day"
                        type="number"
                        min={1}
                        max={31}
                        value={draft.monthDay}
                        disabled={saving}
                        onChange={(event) => setDraft((prev) => ({ ...prev, monthDay: Number(event.target.value) }))}
                        className="w-[72px]"
                      />
                      {t('projectAutomations.editor.monthDaySuffix')}
                    </label>
                  )}
                </div>
                {draft.freq === 'daily' && (
                  <label className="flex items-center gap-2 text-[12.5px] text-muted-foreground" data-testid="project-automation-editor-workday">
                    <Switch
                      data-testid="project-automation-editor-workday-switch"
                      checked={draft.workdayOnly}
                      disabled={saving}
                      onCheckedChange={(next) => setDraft((prev) => ({ ...prev, workdayOnly: next }))}
                    />
                    {t('projectAutomations.editor.workdayOnly')}
                  </label>
                )}
                {scheduled && schedulePayload === undefined && (
                  <p data-testid="project-automation-editor-schedule-issue" className="m-0 text-[11px] text-destructive">
                    {draft.freq === 'weekly' && draft.weekdays.length === 0
                      ? t('projectAutomations.editor.issue.weekdayRequired')
                      : draft.freq === 'monthly' && !(Number.isInteger(draft.monthDay) && draft.monthDay >= 1 && draft.monthDay <= 31)
                        ? t('projectAutomations.editor.issue.monthDayInvalid')
                        : t('projectAutomations.editor.issue.timeInvalid')}
                  </p>
                )}
              </>
            ) : automation.trigger ? (
              <div data-testid="project-automation-editor-trigger-readonly" className="rounded-lg bg-foreground/[0.03] px-2.5 py-2 text-[13px] text-foreground/80">
                {describeTrigger(automation.trigger, (trigger) => resolveTriggerName?.(trigger) ?? null, t)}
              </div>
            ) : null}
          </div>

          {/* Row 2: 做什么 — prefilled with the instruction */}
          <div className="space-y-1.5">
            <label htmlFor="project-automation-editor-instruction" className="text-[12.5px] font-medium text-foreground">
              {t('projectAutomations.editor.what')}
            </label>
            <Textarea
              id="project-automation-editor-instruction"
              data-testid="project-automation-editor-instruction"
              value={instruction}
              disabled={saving}
              rows={4}
              onChange={(event) => setInstruction(event.target.value)}
              placeholder={t('projectAutomations.editor.instructionPlaceholder')}
            />
            {!instructionValid && (
              <p data-testid="project-automation-editor-instruction-issue" className="m-0 text-[11px] text-destructive">
                {t('projectAutomations.editor.issue.instructionBlank')}
              </p>
            )}
          </div>

          {/* Row 3: 开启状态 */}
          <div className="flex items-center justify-between">
            <span className="text-[12.5px] font-medium text-foreground">{t('projectAutomations.editor.enabled')}</span>
            <Switch
              data-testid="project-automation-editor-enabled"
              checked={enabled}
              disabled={saving}
              onCheckedChange={setEnabled}
              aria-label={t('projectAutomations.editor.enabled')}
            />
          </div>
        </div>

        {/* C1-A catch-up promise — the grey one-liner. */}
        <p data-testid="project-automation-editor-catchup-note" className="m-0 text-[11.5px] text-muted-foreground">
          {t('projectAutomations.editor.catchupNote')}
        </p>

        <DialogFooter>
          <Button variant="outline" size="sm" data-testid="project-automation-editor-cancel" onClick={onCancel} disabled={saving}>
            {t('common.cancel')}
          </Button>
          <Button variant="outline" size="sm" data-testid="project-automation-editor-save" onClick={handleSave} disabled={!canSave}>
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
