/**
 * POO-498 (PA-CHAT) — the automations_* session-tool result pill (spec §3
 * 任务药丸): the conversation-flow result card for the three project
 * automation tools.
 *
 * States (spec §3 wording):
 * - running: Spinner + 「{{name}} · 正在做第一次」
 * - completed: green dot + 「{{name}} · 已设好 · 下次 12-28（周一）」 + purple
 *   「编辑」 link (opens the automation detail page through the shell-level
 *   `poloai:open-project-automation` event — PA-UI's mounted view)
 * - failed: red human-language reason
 *
 * The pill parses the SAME tool-result text the model sees (a JSON payload
 * emitted by handlers/project-automations.ts) — no separate wire, no new
 * shell: it renders inside the existing ActivityRow pipeline.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'
import { Spinner } from '../ui/LoadingIndicator'

/** The bare automations_* tool names (Pi wires them `mcp__session__`-prefixed). */
const AUTOMATIONS_TOOL_BARE_NAMES = new Set(['automations_create', 'automations_update', 'automations_set_enabled'])

export function isProjectAutomationsActivityToolName(toolName: string | undefined): boolean {
  if (!toolName) return false
  if (AUTOMATIONS_TOOL_BARE_NAMES.has(toolName)) return true
  return toolName.startsWith('mcp__session__') && AUTOMATIONS_TOOL_BARE_NAMES.has(toolName.slice('mcp__session__'.length))
}

/** Shape of the JSON payload the shared handlers emit on success. */
export interface AutomationsToolResultPayload {
  ok?: boolean
  automationId?: string
  name?: string
  kind?: string
  enabled?: boolean
  nextRunAt?: string | null
  firstRunStarted?: boolean
  sessionId?: string
  firstRunNote?: string
  /** POO-503: the first attempt's outcome text (the model relays it as a
   * normal message; the pill does not render it inline). */
  firstRunResult?: string
  /** POO-503: why the first attempt was rejected (mirrors firstRunNote). */
  firstRunReason?: string
  /** POO-503: the conversation stopped waiting while the first run was still
   * going — the outcome will show up in the task's run records. */
  firstRunPending?: boolean
}

/** Parses the tool result text; null when it is not a parseable payload
 * (plain errors carry the text through `errorText` instead). */
export function parseAutomationToolResult(content: string | undefined): { payload: AutomationsToolResultPayload | null; errorText: string | null } {
  if (!content) return { payload: null, errorText: null }
  const text = content.trim()
  // Strip the model-facing error prefix (response.ts errorResponse).
  const errorText = text.startsWith('[ERROR]') ? text.slice('[ERROR]'.length).trim() : null
  try {
    const start = text.indexOf('{')
    if (start >= 0) {
      const parsed = JSON.parse(text.slice(start)) as AutomationsToolResultPayload
      if (parsed && typeof parsed === 'object') return { payload: parsed, errorText }
    }
  } catch {
    // Not JSON — the error text (if any) still renders.
  }
  return { payload: null, errorText }
}

/** ISO instant → 「12-28（周一）」 (date + weekday only, no 下次 prefix — the
 * completed state wraps it in `pill.nextRun` itself; prefixing here too
 * doubled the word). Evaluated on the Asia/Shanghai wall clock — the SAME
 * zone the server schedule is fixed to (+08:00; contract §时间表达式 and the
 * server-side occurrence math) — never the machine's local zone: read the
 * UTC fields of the instant shifted +8h. */
export function formatAutomationNextRun(nextRunAt: string | undefined | null, t: (key: string, options?: Record<string, unknown>) => string): string | null {
  if (!nextRunAt) return null
  const at = new Date(nextRunAt)
  if (Number.isNaN(at.getTime())) return null
  const shifted = new Date(at.getTime() + 8 * 60 * 60 * 1000)
  const date = `${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`
  const jsWeekday = shifted.getUTCDay()
  const isoWeekday = jsWeekday === 0 ? 7 : jsWeekday
  return t('projectAutomations.nextRun.date', { date, weekday: t(`projectAutomations.weekday.${isoWeekday}`) })
}

export interface ProjectAutomationPillProps {
  toolName?: string
  toolInput?: Record<string, unknown>
  content?: string
  error?: string
  status: 'pending' | 'running' | 'completed' | 'error' | 'backgrounded'
}

/** Shell-level navigation: the「编辑」link asks AppShell (which owns the
 * automations view mount) to open THAT task's detail page. Hosts without the
 * listener simply do nothing. */
function dispatchOpenAutomation(automationId: string): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('poloai:open-project-automation', { detail: { automationId } }))
}

export function ProjectAutomationPill({ toolName, toolInput, content, error, status }: ProjectAutomationPillProps) {
  const { t } = useTranslation()
  const { payload, errorText } = parseAutomationToolResult(content)

  const bareName = toolName?.startsWith('mcp__session__') ? toolName.slice('mcp__session__'.length) : (toolName ?? '')
  const inputName = typeof toolInput?.name === 'string' && toolInput.name.trim().length > 0 ? toolInput.name.trim() : null
  const name = payload?.name ?? inputName ?? t('projectAutomations.pill.fallbackName')

  // Failure: the human reason (payload firstRunNote for a rejected first run,
  // the [ERROR] text otherwise, the activity error last).
  if (status === 'error') {
    const reason = payload?.firstRunNote || errorText || error || t('projectAutomations.pill.failedFallback')
    return (
      <span className={cn('truncate text-destructive')} data-testid="automation-pill-error">
        {name} · {reason}
      </span>
    )
  }

  if (status === 'completed') {
    const nextRun = formatAutomationNextRun(payload?.nextRunAt, t)
    // set_enabled(false) → 已暂停 (no next line); update → 已保存; create → 已设好.
    const stateCopy = bareName === 'automations_set_enabled' && payload?.enabled === false
      ? t('projectAutomations.pill.paused')
      : bareName === 'automations_create'
        ? t('projectAutomations.pill.ready')
        : t('projectAutomations.pill.updated')
    const automationId = payload?.automationId
    const showEdit = bareName !== 'automations_set_enabled' && !!automationId
    // The first-run note rides in the same line whenever the server sent one
    // (spec: 没做成一定告诉我): a rejected first run (firstRunStarted === false)
    // or a carried reason is a real failure → red; a still-running/pending
    // note is information, not an error → the neutral explanation color.
    const firstRunNote = payload?.firstRunNote ?? null
    const firstRunFailed = payload?.firstRunStarted === false
      || (typeof payload?.firstRunReason === 'string' && payload.firstRunReason.length > 0)
    return (
      <span className="inline-flex min-w-0 items-center gap-1.5" data-testid="automation-pill-done">
        <span className="truncate">
          {name} · {stateCopy}
          {nextRun && payload?.enabled !== false ? ` · ${t('projectAutomations.pill.nextRun', { next: nextRun })}` : ''}
        </span>
        {firstRunNote && (
          <span
            className={cn('shrink-0 truncate', firstRunFailed ? 'text-destructive' : 'text-muted-foreground')}
            data-testid="automation-pill-first-run-note"
          >
            {firstRunNote}
          </span>
        )}
        {showEdit && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              dispatchOpenAutomation(automationId!)
            }}
            className="shrink-0 text-accent hover:underline focus:outline-none"
            data-testid="automation-pill-edit"
          >
            {t('projectAutomations.pill.edit')}
          </button>
        )}
      </span>
    )
  }

  // pending / running / backgrounded — the first run is happening right now
  // (create) or the change is applying (update / set_enabled).
  const runningCopy = bareName === 'automations_create'
    ? t('projectAutomations.pill.firstRunRunning')
    : t('projectAutomations.pill.updating')
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" data-testid="automation-pill-running">
      <span className="flex shrink-0 items-center justify-center">
        <Spinner className="h-3.5 w-3.5" />
      </span>
      <span className="truncate">{name} · {runningCopy}</span>
    </span>
  )
}
