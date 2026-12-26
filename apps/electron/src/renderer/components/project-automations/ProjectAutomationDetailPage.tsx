/**
 * POO-497 PA-UI — the 自动任务 detail page (content-panel overlay, same
 * posture as ProjectPromptDetailPage): the three blocks 什么时候运行 /
 * 要做什么 / 运行记录, the technical face (time expression / timezone /
 * permission profile) collapsed under 高级, 立即运行 in the top bar, and the
 * run-record list (one row per run: time · status · one-line result ·
 * credits · 去看).
 *
 * W5-a: a record row with a session opens THAT conversation through the
 * host's session pathway (onOpenRecord); the host toasts when the session is
 * not on this machine. 无 session 的行（失败/等待）renders the human reason
 * instead of a link. POO-499 (PA-NOTIFY): a FAILED row carries 「重跑这一次」
 * — the host runs the task again through runNow and speaks the toasts; the
 * click must not bubble into onOpenRecord.
 *
 * Records page from recentRecords (first summary page, newest first) and
 * page further back through the automations:listRecords channel.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, ChevronDown, ChevronRight, Loader2 } from 'lucide-react'

import type {
  ProjectAutomationRunRecord,
  ProjectAutomationWithRecords,
} from '@polo-ai/shared/admin/project-automations-contract'
import { cn } from '@/lib/utils'
import { useCompensateForStoplight, STOPLIGHT_LEFT_INSET } from '@/context/StoplightContext'
import { Button } from '@/components/ui/button'
import {
  describeNextRun,
  describePausedReason,
  describeRecordLine,
  describeRecordStatus,
  describeRecordTime,
  describeSchedule,
  describeScheduleCron,
  describeTrigger,
  type ProjectAutomationTriggerNameResolution,
} from './project-automations-format'

export interface ProjectAutomationDetailPageProps {
  automation: ProjectAutomationWithRecords
  isCompact?: boolean
  /** 返回对话 — closes the whole view (host). */
  onBack: () => void
  /** 返回列表 — clears the selection only (compact). */
  onBackToList: () => void
  /** POO-527 tri-state: the trigger's display name ({resolved}), a dead
   * labelAdd condition ({unresolved} → the 已失效 copy), or null when the
   * host cannot judge (config still loading → raw-value fallback). */
  resolveTriggerName?: (trigger: ProjectAutomationWithRecords['trigger']) => ProjectAutomationTriggerNameResolution | null
  onEdit: () => void
  /** 立即运行 — host calls runNow + toasts; `runStarting` disables the button. */
  onRunNow: () => void
  runStarting?: boolean
  /** Record row / 去看 — host opens the record's session (or toasts). */
  onOpenRecord: (record: ProjectAutomationRunRecord) => void
  /** POO-499 PA-NOTIFY: 「重跑这一次」 on a failed row — host calls runNow,
   *  toasts the outcome and refreshes the records; `rerunStartingRecordId`
   *  disables that row's button while the run starts. */
  onRerunRecord: (record: ProjectAutomationRunRecord) => void
  rerunStartingRecordId?: string | null
  /** Paged record read (automations:listRecords via useProjectAutomations). */
  loadRecords: (automationId: string, query?: { limit?: number; beforeTs?: string }) => Promise<{ records: ProjectAutomationRunRecord[]; hasMore: boolean }>
  /** Injectable clock — tests pin this; production uses the render instant. */
  now?: Date
}

const RECORD_PAGE_SIZE = 20

export function ProjectAutomationDetailPage({
  automation,
  isCompact = false,
  onBack,
  onBackToList,
  resolveTriggerName,
  onEdit,
  onRunNow,
  runStarting = false,
  onOpenRecord,
  onRerunRecord,
  rerunStartingRecordId = null,
  loadRecords,
  now,
}: ProjectAutomationDetailPageProps) {
  const { t } = useTranslation()
  const stoplightHook = useCompensateForStoplight()
  // The detail overlay mounts OUTSIDE the StoplightProvider today (same as
  // the prompts detail) — the hook reads false; the padding branch is kept as
  // the prompts page keeps its defensive leftover.
  const compensate = stoplightHook

  const [advancedOpen, setAdvancedOpen] = useState(false)
  // The record list: the definition's recentRecords summary is the first
  // page; 加载更多 walks the keyset cursor backwards.
  const [records, setRecords] = useState<ProjectAutomationRunRecord[]>(() => [...automation.recentRecords])
  const [hasMore, setHasMore] = useState<boolean | null>(null) // null = unknown yet
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  // The list resets when the definition's identity (or its record summary)
  // changes — a refresh landing new runs must not show a stale merge.
  const lastRecordsKeyRef = useRef('')
  const recordsKey = `${automation.id}:${automation.recentRecords.map((r) => r.id).join(',')}`
  useEffect(() => {
    if (lastRecordsKeyRef.current === recordsKey) return
    lastRecordsKeyRef.current = recordsKey
    setRecords([...automation.recentRecords])
    setHasMore(null)
    setLoadError(null)
  }, [recordsKey, automation.recentRecords])

  const handleLoadMore = useCallback(async () => {
    if (loadingMore) return
    const oldest = records[records.length - 1]
    if (!oldest) return
    setLoadingMore(true)
    setLoadError(null)
    try {
      const page = await loadRecords(automation.id, { limit: RECORD_PAGE_SIZE, beforeTs: oldest.ts })
      setRecords((prev) => [...prev, ...page.records.filter((r) => !prev.some((p) => p.id === r.id))])
      setHasMore(page.hasMore)
    } catch {
      setLoadError(t('projectAutomations.records.loadFailed'))
    } finally {
      setLoadingMore(false)
    }
  }, [automation.id, loadRecords, loadingMore, records, t])

  const scheduled = automation.kind === 'scheduled' && automation.schedule
  const paused = !automation.enabled

  return (
    <div data-testid="project-automation-detail-page" className="flex h-full min-h-0 flex-col bg-background">
      <div
        className="relative grid shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 border-b border-border/50 px-3 py-2"
        style={compensate ? { paddingLeft: STOPLIGHT_LEFT_INSET } : undefined}
      >
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="project-automation-detail-back"
            onClick={isCompact ? onBackToList : onBack}
            className="titlebar-no-drag inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            <span>{t(isCompact ? 'projectAutomations.backToList' : 'projectAutomations.backToChat')}</span>
          </button>
        </div>
        <span data-testid="project-automation-detail-title" className="truncate px-2 text-[13px] font-semibold text-foreground">
          {automation.name}
        </span>
        <div className="flex items-center justify-end gap-1.5">
          <Button
            variant="outline"
            size="sm"
            data-testid="project-automation-detail-run-now"
            onClick={onRunNow}
            disabled={runStarting}
          >
            {runStarting && <Loader2 className="mr-1 size-3 animate-spin" aria-hidden="true" />}
            {t('projectAutomations.runNow')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-testid="project-automation-detail-edit"
            onClick={onEdit}
          >
            {t('projectAutomations.edit')}
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[780px] flex-col gap-4 px-8 pb-7 pt-5">
          {/* Hero: name + paused tag */}
          <div className="flex min-w-0 items-start justify-between gap-4">
            <h2 data-testid="project-automation-detail-name" className={cn('m-0 truncate text-[18px] font-bold text-foreground', paused && 'opacity-50')}>
              {automation.name}
            </h2>
            {paused && automation.pausedReason && (
              <span data-testid="project-automation-detail-paused" className="shrink-0 rounded-md bg-foreground/[0.06] px-2 py-0.5 text-[12px] text-muted-foreground">
                {describePausedReason(automation.pausedReason, t)}
              </span>
            )}
          </div>

          {/* Block 1: 什么时候运行 */}
          <div className="rounded-xl bg-background p-3 shadow-minimal" data-testid="project-automation-detail-when">
            <div className="text-[12px] font-medium text-muted-foreground">{t('projectAutomations.block.when')}</div>
            {scheduled ? (
              <>
                <div data-testid="project-automation-detail-schedule" className={cn('mt-1 text-[13.5px] text-foreground', paused && 'opacity-50')}>
                  {describeSchedule(automation.schedule!, t)} · {describeNextRun(automation.schedule!, now ?? new Date(), t)}
                </div>
                {/* 触发任务才带的说明行 —— 定时任务的次行留给「高级」。 */}
                <button
                  type="button"
                  data-testid="project-automation-detail-advanced-toggle"
                  onClick={() => setAdvancedOpen((open) => !open)}
                  className="mt-1.5 inline-flex items-center gap-0.5 text-[12px] text-muted-foreground transition-colors hover:text-foreground"
                  aria-expanded={advancedOpen}
                >
                  {advancedOpen ? <ChevronDown className="size-3" aria-hidden="true" /> : <ChevronRight className="size-3" aria-hidden="true" />}
                  {t('projectAutomations.advanced.title')}
                </button>
                {advancedOpen && (
                  <div data-testid="project-automation-detail-advanced" className="mt-2 space-y-1 rounded-lg bg-foreground/[0.03] p-2.5 text-[12px] text-muted-foreground">
                    <div>
                      {t('projectAutomations.advanced.expression')}: <code data-testid="project-automation-detail-cron" className="font-mono text-[11.5px]">{describeScheduleCron(automation.schedule!)}</code>
                    </div>
                    <div>{t('projectAutomations.advanced.timezone')}: {t('projectAutomations.advanced.timezoneValue')}</div>
                    <div>{t('projectAutomations.advanced.permission')}: {t('projectAutomations.advanced.permissionValue')}</div>
                  </div>
                )}
              </>
            ) : automation.trigger ? (
              <>
                <div data-testid="project-automation-detail-trigger" className={cn('mt-1 text-[13.5px] text-foreground', paused && 'opacity-50')}>
                  {describeTrigger(automation.trigger, (trigger) => resolveTriggerName?.(trigger) ?? null, t)}
                </div>
                <div className="mt-1 text-[12px] text-muted-foreground">{t('projectAutomations.trigger.note')}</div>
              </>
            ) : null}
          </div>

          {/* Block 2: 要做什么 */}
          <div className="rounded-xl bg-background p-3 shadow-minimal" data-testid="project-automation-detail-what">
            <div className="text-[12px] font-medium text-muted-foreground">{t('projectAutomations.block.what')}</div>
            <div data-testid="project-automation-detail-instruction" className="mt-1 whitespace-pre-wrap break-words text-[13.5px] leading-[1.55] text-foreground">
              {automation.instruction}
            </div>
          </div>

          {/* Block 3: 运行记录 — one row per run */}
          <div className="rounded-xl bg-background p-3 shadow-minimal" data-testid="project-automation-detail-records">
            <div className="text-[12px] font-medium text-muted-foreground">{t('projectAutomations.block.records')}</div>
            {records.length === 0 ? (
              <div data-testid="project-automation-detail-records-empty" className="mt-1 text-[13px] text-muted-foreground">
                {t('projectAutomations.records.empty')}
              </div>
            ) : (
              <div className="mt-1.5 flex flex-col">
                {records.map((record) => (
                  <button
                    key={record.id}
                    type="button"
                    data-testid="project-automation-record-row"
                    data-status={record.status}
                    onClick={() => onOpenRecord(record)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-foreground/[0.04]"
                  >
                    <span
                      data-testid="project-automation-record-status"
                      className={cn(
                        'shrink-0 text-[12px]',
                        record.status === 'failed' ? 'text-destructive' : 'text-muted-foreground',
                      )}
                    >
                      {describeRecordStatus(record.status, t)}
                    </span>
                    <span className="shrink-0 text-[12px] text-muted-foreground/70">{describeRecordTime(record, t)}</span>
                    <span className="min-w-0 flex-1 truncate text-[13px] text-foreground/80" title={describeRecordLine(record, t)}>
                      {describeRecordLine(record, t)}
                    </span>
                    {typeof record.credits === 'number' && (
                      <span data-testid="project-automation-record-credits" className="shrink-0 text-[12px] text-muted-foreground">
                        {t('projectAutomations.record.credits', { count: record.credits })}
                      </span>
                    )}
                    {record.sessionId && (
                      <span className="shrink-0 text-[12px] font-medium text-muted-foreground underline decoration-border/60 underline-offset-2">
                        {t('projectAutomations.record.open')}
                      </span>
                    )}
                    {record.status === 'failed' && (
                      <span
                        role="button"
                        tabIndex={0}
                        data-testid="project-automation-record-rerun"
                        aria-disabled={rerunStartingRecordId === record.id}
                        onClick={(event) => {
                          // The row itself is a <button> routed to onOpenRecord —
                          // the rerun action must not open the (session-less)
                          // failed record behind it.
                          event.stopPropagation()
                          if (rerunStartingRecordId === record.id) return
                          onRerunRecord(record)
                        }}
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter' && event.key !== ' ') return
                          event.stopPropagation()
                          event.preventDefault()
                          if (rerunStartingRecordId === record.id) return
                          onRerunRecord(record)
                        }}
                        className={cn(
                          'shrink-0 text-[12px] font-medium underline decoration-border/60 underline-offset-2',
                          rerunStartingRecordId === record.id ? 'cursor-default opacity-50' : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {rerunStartingRecordId === record.id && <Loader2 className="mr-0.5 inline size-3 animate-spin" aria-hidden="true" />}
                        {t('projectAutomations.record.rerun')}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
            {loadError && (
              <div data-testid="project-automation-detail-records-error" className="mt-1 text-[12px] text-destructive">
                {loadError}
              </div>
            )}
            {(hasMore === null || hasMore) && records.length > 0 && (
              <button
                type="button"
                data-testid="project-automation-detail-records-more"
                onClick={() => { void handleLoadMore() }}
                disabled={loadingMore}
                className="mt-1.5 inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-foreground disabled:opacity-50"
              >
                {loadingMore && <Loader2 className="size-3 animate-spin" aria-hidden="true" />}
                {t('projectAutomations.records.loadMore')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
