/**
 * POO-497 PA-UI — pure formatting/computation helpers for 项目里的自动任务.
 *
 * Everything here is renderer-pure: no React, no electronAPI, no clock reads
 * (every function takes its reference instant). The wire schedule carries an
 * Asia/Shanghai wall-clock `time` (generated contract; no multi-timezone UI
 * in the first release) and the server evaluates it on that SAME fixed zone
 * (+08:00 — scheduler occurrence math and the contract's 时间表达式 are
 * Shanghai wall clock). Every wall-clock read/build here is therefore pinned
 * to Asia/Shanghai too — never the machine's local zone — so a task shows the
 * same 下次时间 and record times as the server's own evaluation on ANY
 * machine: reads shift the instant +8h and take UTC fields; builds go through
 * Date.UTC(...) minus the 8h offset. (The schedule's `time` string is already
 * Shanghai wall clock and never touches a Date for parsing.)
 *
 * Copy discipline (spec §2): the feature words are exactly 自动任务 /
 * 定时任务 / 触发任务 — the retired workspace vocabulary (and storage
 * concepts like 资料库) never appear in user-facing copy produced here.
 */
import type { TFunction } from 'i18next'
import type { LabelConfig } from '@polo-ai/shared/labels'
import type {
  ProjectAutomationPausedReason,
  ProjectAutomationRunRecord,
  ProjectAutomationSchedule,
  ProjectAutomationTrigger,
} from '@polo-ai/shared/admin/project-automations-contract'

/** Asia/Shanghai is a fixed +08:00 (no DST). */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000

/** The Asia/Shanghai wall-clock fields of an instant (POO-503: shift +8h,
 * read UTC — never the machine's local zone). */
function shanghaiFields(at: Date): { year: number; month: number; day: number; jsWeekday: number; hours: number; minutes: number } {
  const shifted = new Date(at.getTime() + SHANGHAI_OFFSET_MS)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    jsWeekday: shifted.getUTCDay(),
    hours: shifted.getUTCHours(),
    minutes: shifted.getUTCMinutes(),
  }
}

/** The instant of an Asia/Shanghai wall-clock moment (inverse of
 * {@link shanghaiFields}). */
function shanghaiInstant(year: number, month: number, day: number, hours = 0, minutes = 0): Date {
  return new Date(Date.UTC(year, month, day, hours, minutes, 0, 0) - SHANGHAI_OFFSET_MS)
}

// ---------------------------------------------------------------------------
// Wall-clock time text (12-hour copy per spec §2)
// ---------------------------------------------------------------------------

/** "09:05" → { hours12: 9, minutes: '05', isAm: true } */
function splitWallClock(time: string): { hours12: number; minutes: string; isAm: boolean } {
  const [h, m] = time.split(':')
  const hours = Number(h)
  return { hours12: hours % 12 === 0 ? 12 : hours % 12, minutes: m, isAm: hours < 12 }
}

/** "09:00" → 「上午 9:00」 (zh-Hans) / "9:00 AM" (en) — 12-hour copy. */
export function formatWallClockTime(time: string, t: TFunction): string {
  const { hours12, minutes, isAm } = splitWallClock(time)
  return t(isAm ? 'projectAutomations.time.am' : 'projectAutomations.time.pm', { time: `${hours12}:${minutes}` })
}

/** Date → "12-28" (month-day on the Asia/Shanghai wall clock). */
export function formatMonthDay(date: Date): string {
  const { month, day } = shanghaiFields(date)
  return `${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** ISO weekday 1..7 → 「周一」…「周日」 / "Mon"…". */
export function formatWeekday(isoWeekday: number, t: TFunction): string {
  return t(`projectAutomations.weekday.${isoWeekday}`)
}

/** JS weekday (0=Sun) → ISO weekday (1=Mon…7=Sun) on the Asia/Shanghai wall
 * clock. */
export function isoWeekdayOf(date: Date): number {
  const { jsWeekday } = shanghaiFields(date)
  return jsWeekday === 0 ? 7 : jsWeekday
}

// ---------------------------------------------------------------------------
// Schedule → human line (什么时候做)
// ---------------------------------------------------------------------------

/** 「每天 上午 9:00」／「每周一、每周四 上午 9:00」／「每月 1 号 上午 9:00」／「每个工作日 上午 9:00」。 */
export function describeSchedule(schedule: ProjectAutomationSchedule, t: TFunction): string {
  const time = formatWallClockTime(schedule.time, t)
  if (schedule.freq === 'daily') {
    return t(schedule.workdayOnly ? 'projectAutomations.schedule.dailyWorkday' : 'projectAutomations.schedule.daily', { time })
  }
  if (schedule.freq === 'weekly') {
    const days = (schedule.weekdays ?? []).slice().sort((a, b) => a - b).map((wd) => t('projectAutomations.schedule.weeklyDay', { day: formatWeekday(wd, t) }))
    return t('projectAutomations.schedule.weekly', { days: days.join(t('projectAutomations.listJoiner')), time })
  }
  return t('projectAutomations.schedule.monthly', { day: schedule.monthDay ?? 1, time })
}

/** 高级 · 时间表达式 — the cron projection of the schedule (technical face,
 * collapsed by default; the cron copy itself is a wire fact, not UI copy). */
export function describeScheduleCron(schedule: ProjectAutomationSchedule): string {
  const [h, m] = schedule.time.split(':').map(Number)
  if (schedule.freq === 'daily') return `${m} ${h} * * ${schedule.workdayOnly ? '1-5' : '*'}`
  if (schedule.freq === 'weekly') return `${m} ${h} * * ${(schedule.weekdays ?? []).slice().sort((a, b) => a - b).join(',')}`
  return `${m} ${h} ${schedule.monthDay ?? 1} * *`
}

// ---------------------------------------------------------------------------
// Trigger → human line (条件人话)
// ---------------------------------------------------------------------------

/** POO-527: the host's trigger-target resolution, now TRI-STATE.
 * - resolved — the ref matched an existing target (label id / legacy name /
 *   session status) → speak its display name;
 * - unresolved — labelAdd only: the ref matches NEITHER the id NOR the name
 *   of any configured label → the condition is dead (the legacy name was
 *   never healed) and gets the dedicated 已失效 copy;
 * - null — cannot judge (no trigger, blank field, status list miss, or the
 *   label config has not loaded yet) → the OLD raw-value fallback applies,
 *   never a false 已失效 while the config loads. */
export type ProjectAutomationTriggerNameResolution =
  | { kind: 'resolved'; name: string }
  | { kind: 'unresolved' }

/** Everything the trigger-name resolver judges with — facts the host
 * (AppShell) already holds, so the function stays pure and testable without
 * AppShell (POO-527 审查误报门). */
export interface AutomationTriggerNameInput {
  /** The ACTIVE workspace's flattened label list (useLabels().flatLabels). */
  labels: LabelConfig[]
  /** The label config is still loading — an empty tree cannot distinguish
   * 已失效 from 还没读到. */
  labelsLoading: boolean
  /** The label-config read FAILED — the (possibly stale/empty) tree cannot
   * be trusted either. */
  labelsError: string | null
  /** The active workspace id — with none there is no config to judge with. */
  activeWorkspaceId: string | null
  /** sessionStatus triggers delegate here; a status the effective list does
   * not know stays null (the old raw-value fallback). */
  resolveSessionStatus: (status: string) => ProjectAutomationTriggerNameResolution | null
}

/** POO-527: the host's TRI-STATE trigger-target resolver as ONE pure
 * function (AppShell used to inline it and gated only on `loading`; a failed
 * read or a missing workspace leaves an equally empty tree, and a NAME
 * shared by several labels was silently resolved to the first while the
 * backend refuses the ambiguity).
 *
 * Returns:
 * - {resolved, name} — the ref matched a live target: exact label id first,
 *   then exactly ONE case/whitespace-insensitive name match (same
 *   precedence — and same same-name refusal — as the backend
 *   resolveTriggerLabel), or a known session status;
 * - {unresolved} — labelAdd only, gates passed, and the ref matched neither
 *   any label id nor exactly one label name (zero = the legacy name was
 *   never self-healed; several = ambiguous like the backend) → the
 *   condition is dead;
 * - null — cannot judge: no trigger, blank ref, config still loading, read
 *   failed, no active workspace, or an unknown session status (the
 *   raw-value fallback applies — never a false 已失效). */
export function resolveAutomationTriggerName(
  trigger: ProjectAutomationTrigger | null,
  input: AutomationTriggerNameInput,
): ProjectAutomationTriggerNameResolution | null {
  if (!trigger) return null
  if (trigger.event !== 'labelAdd') {
    if (!trigger.status) return null
    return input.resolveSessionStatus(trigger.status)
  }
  if (!trigger.labelId) return null
  // The misfire gates: each of these leaves the tree empty or untrustworthy,
  // and an empty tree cannot tell 已失效 from 还没读到.
  if (input.labelsLoading) return null
  if (input.labelsError) return null
  if (!input.activeWorkspaceId) return null
  const ref = trigger.labelId.trim()
  if (ref === '') return null
  const byId = input.labels.find((l) => l.id === ref)
  if (byId) return { kind: 'resolved', name: byId.name }
  const lower = ref.toLowerCase()
  const byName = input.labels.filter((l) => l.name.trim().toLowerCase() === lower)
  if (byName.length === 1) return { kind: 'resolved', name: byName[0]!.name }
  // Zero matches (dead ref) and several same-name matches (ambiguous — the
  // backend resolveTriggerLabel refuses those too) both read 已失效.
  return { kind: 'unresolved' }
}

/** 「会话打上『已完成』标签时」／「会话状态变为「已完成」时」— the label/status
 * display name resolves through the host's live lists; a vanished target
 * falls back to its raw id (never a blank line).
 * POO-527: a labelAdd trigger whose ref matches no existing label id or name
 * is DEAD (the stored legacy name was never self-healed) — instead of echoing
 * the raw ref like a working condition, the line says 触发条件已失效 with the
 * original value. */
export function describeTrigger(
  trigger: ProjectAutomationTrigger,
  resolve: (trigger: ProjectAutomationTrigger) => ProjectAutomationTriggerNameResolution | null,
  t: TFunction,
): string {
  const resolution = resolve(trigger)
  if (trigger.event === 'labelAdd' && resolution?.kind === 'unresolved') {
    return t('projectAutomations.trigger.labelAddInvalid', { label: trigger.labelId ?? '' })
  }
  const name = resolution?.kind === 'resolved' ? resolution.name : (trigger.labelId ?? trigger.status ?? '')
  if (trigger.event === 'labelAdd') {
    return t('projectAutomations.trigger.labelAdd', { label: name })
  }
  return t('projectAutomations.trigger.sessionStatus', { status: name })
}

// ---------------------------------------------------------------------------
// Next occurrence computation (下次 …)
// ---------------------------------------------------------------------------

/** `date`'s Asia/Shanghai wall-clock day, at the Shanghai wall-clock `time`
 * ("HH:mm" — already Shanghai wall clock), as an instant. */
function wallClockOn(date: Date, time: string): Date {
  const [h, m] = time.split(':').map(Number)
  const { year, month, day } = shanghaiFields(date)
  return shanghaiInstant(year, month, day, h, m)
}

function isWorkday(date: Date): boolean {
  const iso = isoWeekdayOf(date)
  return iso <= 5
}

/** Next matching occurrence of `schedule` strictly AFTER `from` (Asia/Shanghai
 * wall clock — the server's evaluation zone). `monthly` skips months without
 * the requested day (contract rule); returns null only for an unsatisfiable
 * weekly set (empty weekdays — the wire schema already forbids that). */
export function computeNextRunOccurrence(schedule: ProjectAutomationSchedule, from: Date): Date | null {
  if (schedule.freq === 'daily') {
    let candidate = wallClockOn(from, schedule.time)
    if (candidate.getTime() <= from.getTime()) {
      candidate = new Date(candidate.getTime() + 24 * 60 * 60 * 1000)
      candidate = wallClockOn(candidate, schedule.time)
    }
    if (!schedule.workdayOnly) return candidate
    for (let i = 0; i < 7; i++) {
      if (isWorkday(candidate)) return candidate
      candidate = wallClockOn(new Date(candidate.getTime() + 24 * 60 * 60 * 1000), schedule.time)
    }
    return null
  }
  if (schedule.freq === 'weekly') {
    const weekdays = (schedule.weekdays ?? []).slice().sort((a, b) => a - b)
    if (weekdays.length === 0) return null
    let best: Date | null = null
    for (const wd of weekdays) {
      // Days ahead from `from`'s weekday (0 = today).
      let ahead = (wd - isoWeekdayOf(from) + 7) % 7
      let candidate = wallClockOn(new Date(from.getTime() + ahead * 24 * 60 * 60 * 1000), schedule.time)
      if (candidate.getTime() <= from.getTime()) {
        ahead += 7
        candidate = wallClockOn(new Date(from.getTime() + ahead * 24 * 60 * 60 * 1000), schedule.time)
      }
      if (!best || candidate.getTime() < best.getTime()) best = candidate
    }
    return best
  }
  // monthly — walk forward month by month on the Shanghai wall clock; months
  // without the day skip.
  const day = schedule.monthDay ?? 1
  const start = shanghaiFields(from)
  let cursorYear = start.year
  let cursorMonth = start.month
  const [h, m] = schedule.time.split(':').map(Number)
  for (let i = 0; i < 12; i++) {
    const lastDay = new Date(Date.UTC(cursorYear, cursorMonth + 1, 0)).getUTCDate()
    if (day <= lastDay) {
      const candidate = shanghaiInstant(cursorYear, cursorMonth, day, h, m)
      if (candidate.getTime() > from.getTime()) return candidate
    }
    cursorMonth += 1
    if (cursorMonth > 11) {
      cursorMonth = 0
      cursorYear += 1
    }
  }
  return null
}

/** 「下次 12-28（周一）」 — null schedule (triggered kind) never calls this. */
export function describeNextRun(schedule: ProjectAutomationSchedule, from: Date, t: TFunction): string {
  const next = computeNextRunOccurrence(schedule, from)
  if (!next) return t('projectAutomations.nextRun.unavailable')
  return t('projectAutomations.nextRun.at', { date: formatMonthDay(next), weekday: formatWeekday(isoWeekdayOf(next), t) })
}

// ---------------------------------------------------------------------------
// Records → one-line state copy (上次结果 / 记录行)
// ---------------------------------------------------------------------------

function recordDay(record: ProjectAutomationRunRecord): string {
  return formatMonthDay(new Date(record.ts))
}

/** List card's 上次结果: 「上次 12-22 做成」／「上次 12-22 没做成」／「正在做」…; no record → 「还没运行过」. */
export function describeLastResult(records: readonly ProjectAutomationRunRecord[], t: TFunction): string {
  const last = records[0]
  if (!last) return t('projectAutomations.lastResult.never')
  if (last.status === 'running') return t('projectAutomations.recordStatus.running')
  if (last.status === 'waiting') return t('projectAutomations.recordStatus.waitingShort')
  if (last.status === 'failed') return t('projectAutomations.lastResult.failedAt', { date: recordDay(last) })
  if (last.status === 'skipped') return t('projectAutomations.lastResult.skippedAt', { date: recordDay(last) })
  return t('projectAutomations.lastResult.okAt', { date: recordDay(last) })
}

/** Record row state chip copy: 做成／没做成／跳过／正在做／等你处理. */
export function describeRecordStatus(status: ProjectAutomationRunRecord['status'], t: TFunction): string {
  if (status === 'ok') return t('projectAutomations.recordStatus.ok')
  if (status === 'failed') return t('projectAutomations.recordStatus.failed')
  if (status === 'skipped') return t('projectAutomations.recordStatus.skipped')
  if (status === 'running') return t('projectAutomations.recordStatus.running')
  return t('projectAutomations.recordStatus.waiting')
}

/** Record row one-liner: the model's sentence for ok, the human reason for
 * failed/skipped, the waiting copy otherwise; a catch-up run prefixes 补做. */
export function describeRecordLine(record: ProjectAutomationRunRecord, t: TFunction): string {
  const base = record.result ?? record.reason ?? describeRecordStatus(record.status, t)
  return record.makeupOf ? t('projectAutomations.record.makeupLine', { line: base }) : base
}

/** Record row time: 「12-22 上午 9:00」 — the record's ISO instant rendered on
 * the Asia/Shanghai wall clock (the server's zone), never the machine's. */
export function describeRecordTime(record: ProjectAutomationRunRecord, t: TFunction): string {
  const { hours, minutes } = shanghaiFields(new Date(record.ts))
  return t('projectAutomations.record.time', { date: formatMonthDay(new Date(record.ts)), time: formatWallClockTime(`${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`, t) })
}

/** pausedReason → card/detail grey tag copy. */
export function describePausedReason(pausedReason: ProjectAutomationPausedReason, t: TFunction): string {
  if (pausedReason === 'consecutiveFailures') return t('projectAutomations.paused.consecutiveFailures')
  if (pausedReason === 'projectArchived') return t('projectAutomations.paused.projectArchived')
  return t('projectAutomations.paused.user')
}

// ---------------------------------------------------------------------------
// Editor (D12) draft plumbing
// ---------------------------------------------------------------------------

/** The dialog's schedule draft — always populated so every Tab is directly
 * editable (the inactive Tab's values ride along harmlessly: the update only
 * sends the active freq's payload). */
export interface ScheduleEditorDraft {
  freq: 'daily' | 'weekly' | 'monthly'
  time: string
  weekdays: number[]
  monthDay: number
  workdayOnly: boolean
}

export function scheduleToDraft(schedule: ProjectAutomationSchedule | null | undefined): ScheduleEditorDraft {
  return {
    freq: schedule?.freq ?? 'daily',
    time: schedule?.time ?? '09:00',
    weekdays: schedule?.freq === 'weekly' ? (schedule.weekdays ?? []).slice().sort((a, b) => a - b) : [1],
    monthDay: schedule?.freq === 'monthly' ? (schedule.monthDay ?? 1) : 1,
    workdayOnly: schedule?.workdayOnly ?? false,
  }
}

/** The active Tab's schedule payload — undefined signals a form error (the
 * dialog disables 保存); every valid result matches the wire schema exactly. */
export function draftToSchedule(draft: ScheduleEditorDraft): ProjectAutomationSchedule | undefined {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.time)) return undefined
  if (draft.freq === 'weekly') {
    if (draft.weekdays.length === 0) return undefined
    const schedule: ProjectAutomationSchedule = { freq: 'weekly', time: draft.time, weekdays: [...draft.weekdays].sort((a, b) => a - b) }
    if (draft.workdayOnly) schedule.workdayOnly = true
    return schedule
  }
  if (draft.freq === 'monthly') {
    if (!Number.isInteger(draft.monthDay) || draft.monthDay < 1 || draft.monthDay > 31) return undefined
    return { freq: 'monthly', time: draft.time, monthDay: draft.monthDay }
  }
  if (draft.workdayOnly) return { freq: 'daily', time: draft.time, workdayOnly: true }
  return { freq: 'daily', time: draft.time }
}
