import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight, RotateCw, X } from 'lucide-react'
import { formatBytes } from '@polo-ai/shared/utils/format-bytes'
import type {
  ChatTransferFailureReason,
  ChatTransferProgressSnapshot,
  ChatTransferRowItem,
  ChatTransferRowModel,
  ChatTransferRowSourceMessage,
} from './chat-transfer-result'
import { sortExpandedRows } from './chat-transfer-result'
import { useChatTransferRows } from './useChatTransferRows'

/**
 * POO-331 S5 (D7) + POO-332 T5 — the chat-side transfer result row, collapsed
 * by default, mounted at the TurnCard bottom next to the「参考了 N 项」row.
 * Pure display over the adapter hook's view model; host actions (retry /
 * cancel / file-page jump) ride optional callbacks — absent → inert.
 *
 * SKILL form (kind: 'install'), D7 #7 skill column:
 *   awaiting_user → 等你确认 · executing → 正在安装… · failed → 技能「X」安装失败
 *   cancelled → 未安装 · expired → 未安装 · 确认已失效 · interrupted → 安装未完成 · 应用中途退出
 *   定案题1-B: an INSTALLED skill leaves NO row — `done` renders NOTHING.
 *
 * UPLOAD form (kind: 'upload'), D7 #7 upload column (失败写在外面, Spec 默认
 * 方案 #10 — partial/failed collapsed lines ALWAYS carry the failure count):
 *   awaiting_user → 等你确认 · N 个文件 · executing → 正在传 done/total
 *   done → 已传 N 项（跳过 Y 项）· partial → 已传 X 项，Y 项失败 · failed → N 项上传失败
 *   cancelled → 已取消 · 已传 N 项 · expired → 未上传 · 确认已失效 · interrupted → 未传完 · 应用中途退出
 *   `done` RENDERS the collapsed line for uploads (丙卡出入 #5: the waiting
 *   turn's row family) — the two kinds are handled separately.
 *
 * Expanded (upload): per-row name/size/status badge (file-page wording via
 * the `p` phase field — 正在准备/处理失败/仅存储; ready shows nothing), failed
 * rows carry reason +「重试」, skipped items group by reason then list,
 * over-budget rows count as「另有 N 项未列出」, an executing transfer adds the
 * per-row percentages and the「取消」button. Collapsed shows NO cancel.
 */

/** Fixed failure-reason vocabulary → the reason copy key suffix (词表取文案). */
const REASON_KEY: Record<ChatTransferFailureReason, string> = {
  source_unreadable: 'sourceUnreadable',
  invalid_package: 'invalidPackage',
  payload_too_large: 'payloadTooLarge',
  not_authorized: 'notAuthorized',
  no_write_permission: 'noWritePermission',
  manifest_changed: 'manifestChanged',
  slug_conflict: 'slugConflict',
  service_unavailable: 'serviceUnavailable',
  executor_unavailable: 'executorUnavailable',
  unknown: 'unknown',
}

/** The DOM budget of the expanded list (丙卡 AFH-C-15: over-budget rows count). */
const EXPANDED_ROW_BUDGET = 50

/** Host-owned row actions — the renderer wires them to window.electronAPI
 * (accept-and-return) and the file-page jump; absent → inert display. */
export interface ChatTransferRowActions {
  onRetry?: (transferId: string) => void
  onCancel?: (transferId: string) => void
  /** P9 jump: file page + highlight (NOT a sidebar preview). */
  onOpenAsset?: (assetId: string, item: { version?: number; name?: string }) => void
}

export interface ChatTransferRowProps {
  model: ChatTransferRowModel
  /** The live progress snapshot overlaid on an executing row (D7 #5); absent → marker-only. */
  progress?: ChatTransferProgressSnapshot | null
  actions?: ChatTransferRowActions
}

/** Skip-reason copy: the fixed failure vocabulary first (not_authorized /
 * source_unreadable), then the file-page batch table, then the raw word. */
function skipReasonCopy(reason: string, t: (key: string, opts?: Record<string, unknown>) => string): string {
  const fixed = (Object.keys(REASON_KEY) as ChatTransferFailureReason[]).find(word => word === reason)
  if (fixed) return t(`chat.chatTransfer.reason.${REASON_KEY[fixed]}`)
  return t(`projectContext.upload.batch.reason.${reason}`, { defaultValue: reason })
}

/** Per-item state copy / progress for the expanded upload rows. */
function uploadItemStateCopy(item: ChatTransferRowItem, progressRow: { b?: number } | undefined, t: (key: string, opts?: Record<string, unknown>) => string): string {
  if (item.state === 'uploading') {
    if (progressRow && typeof progressRow.b === 'number' && item.size && item.size > 0) {
      const percent = Math.min(100, Math.round((progressRow.b / item.size) * 100))
      return t('chat.chatTransfer.upload.itemUploadingPercent', { percent })
    }
    return t('chat.chatTransfer.upload.itemUploading')
  }
  if (item.state === 'pending') return t('chat.chatTransfer.upload.itemPending')
  if (item.state === 'conflict') return t('chat.chatTransfer.upload.itemConflict')
  if (item.state === 'cancelled') return t('chat.chatTransfer.upload.itemCancelled')
  return ''
}

/** File-page status badge wording via the producer's `p` phase field — 就绪不显示. */
function phaseBadge(item: ChatTransferRowItem, t: (key: string) => string): { label: string; className: string } | null {
  switch (item.phase) {
    case 'processing':
      // POO-383 review F1: the chat transfer row has no capabilities context
      // (no elapsed seconds) — the parameterized `status.processing` key would
      // print the raw `{{seconds}}`; use the interpolation-free key.
      return { label: t('projectContext.status.processingUnknown'), className: 'bg-info/12 text-info-text' }
    case 'failed':
      // 丙卡出入 #2: 处理失败 (NOT the file page's 处理失败，可重试 — the row
      // carries its own retry affordance; a second would repeat).
      return { label: t('projectContext.statusFilter.failed'), className: 'bg-destructive/10 text-destructive' }
    case 'unsupported':
      return { label: t('projectContext.row.storeOnly'), className: 'bg-foreground/8 text-foreground-70' }
    default:
      return null
  }
}

export function ChatTransferRow({ model, progress, actions }: ChatTransferRowProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = React.useState(false)

  // ------------------------------------------------------------------
  // SKILL form — the POO-331 shape, byte-for-byte behavior preserved.
  // ------------------------------------------------------------------
  if (model.kind === 'install') {
    // 定案题1-B: done → no row at all (the assistant's body line is the card).
    if (model.status === 'done') return null

    // Collapsed line: `failed` prefers the name-bearing copy; a failed payload
    // may carry no name (the marker keeps only reason/choice) — fall back to
    // the name-less line instead of printing an empty 「技能「」」.
    const collapsed = (() => {
      switch (model.status) {
        case 'awaiting_user':
          return t('chat.chatTransfer.row.awaitingUser')
        case 'executing':
          return t('chat.chatTransfer.row.executing')
        // `partial` is not produced for skill installs (D7 #7 marks it 不适用);
        // if it ever surfaces, the honest family is failure.
        case 'failed':
        case 'partial':
          return model.name
            ? t('chat.chatTransfer.row.failed', { name: model.name })
            : t('chat.chatTransfer.row.failedNoName')
        case 'cancelled':
          return t('chat.chatTransfer.row.cancelled')
        case 'expired':
          return t('chat.chatTransfer.row.expired')
        case 'interrupted':
          return t('chat.chatTransfer.row.interrupted')
      }
    })()

    // Expanded detail: reason line first (failed family), then the manifest
    // rows the producer wrote (list summary).
    const detailLines: string[] = []
    if ((model.status === 'failed' || model.status === 'partial' || model.status === 'cancelled') && model.reason) {
      detailLines.push(t(`chat.chatTransfer.reason.${REASON_KEY[model.reason]}`))
    }
    for (const item of model.items) {
      detailLines.push(item.reason ? `${item.name} · ${item.reason}` : item.name)
    }

    return (
      <div className="mt-1" data-testid="chat-transfer-row">
        <button
          type="button"
          onClick={() => setExpanded(value => !value)}
          aria-expanded={expanded}
          data-testid="chat-transfer-toggle"
          className="flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[12px] text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {expanded
            ? <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
            : <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />}
          {collapsed}
        </button>
        {expanded && detailLines.length > 0 && (
          <ul className="mt-0.5 ml-1 space-y-0.5" data-testid="chat-transfer-list">
            {detailLines.map((line, index) => (
              <li
                key={`${index}:${line}`}
                className="px-1 py-0.5 text-[12px] text-muted-foreground"
                data-testid={`chat-transfer-item-${index}`}
              >
                {line}
              </li>
            ))}
          </ul>
        )}
      </div>
    )
  }

  // ------------------------------------------------------------------
  // UPLOAD form (POO-332 T5).
  // ------------------------------------------------------------------
  const counts = model.counts
  const liveRows = progress && !progress.isTerminal ? (progress.rows ?? []) : []
  const liveRowByName = new Map(liveRows.map(row => [row.n, row]))
  const doneCount = counts?.done ?? model.items.filter(item => item.state === 'done').length
  const failedCount = Math.max(counts?.failed ?? 0, model.items.filter(item => item.state === 'failed').length)
  const skippedCount = counts?.skipped ?? model.items.filter(item => item.state === 'skipped').length
  const awaitingCount = model.items.length > 0
    ? model.items.filter(item => item.state === 'pending' || item.state === 'conflict').length
    : Math.max(1, (counts?.total ?? 0) - doneCount - failedCount - skippedCount)

  const collapsed = (() => {
    switch (model.status) {
      case 'awaiting_user':
        return t('chat.chatTransfer.upload.rowAwaiting', { count: awaitingCount })
      case 'executing':
        return progress && !progress.isTerminal && progress.total > 0
          ? t('chat.chatTransfer.upload.rowUploading', { done: progress.done, total: progress.total })
          : t('chat.chatTransfer.upload.rowUploadingFallback')
      case 'done':
        return skippedCount > 0
          ? t('chat.chatTransfer.upload.rowDoneSkipped', { done: doneCount, skipped: skippedCount })
          : t('chat.chatTransfer.upload.rowDone', { done: doneCount })
      case 'partial':
        // 失败写在外面 (Spec 默认方案 #10): the failure count is IN the line.
        return skippedCount > 0
          ? t('chat.chatTransfer.upload.rowPartialSkipped', { done: doneCount, failed: failedCount, skipped: skippedCount })
          : t('chat.chatTransfer.upload.rowPartial', { done: doneCount, failed: failedCount })
      case 'failed':
        return t('chat.chatTransfer.upload.rowFailed', { count: Math.max(1, failedCount) })
      case 'cancelled':
        return t('chat.chatTransfer.upload.rowCancelled', { done: doneCount })
      case 'expired':
        return t('chat.chatTransfer.upload.rowExpired')
      case 'interrupted':
        return t('chat.chatTransfer.upload.rowInterrupted')
    }
  })()

  // Expanded construction (D7 #8 order: 失败、未传/取消、进行中、已完成、跳过).
  const ordered = sortExpandedRows(model.items)
  const nonSkipped = ordered.filter(item => item.state !== 'skipped')
  const skipped = ordered.filter(item => item.state === 'skipped')
  const canRetry = Boolean(actions?.onRetry) && (model.retryable === true || failedCount > 0)
  const canCancel = Boolean(actions?.onCancel) && model.status === 'executing'

  const renderTransferItem = (item: ChatTransferRowItem, index: number) => {
    const progressRow = liveRowByName.get(item.name)
    const badge = phaseBadge(item, t)
    const stateCopy = uploadItemStateCopy(item, progressRow, t)
    const isDone = item.state === 'done' && item.assetId !== undefined && actions?.onOpenAsset
    const nameNode = isDone ? (
      <button
        type="button"
        className="text-left text-[12px] text-foreground underline-offset-2 hover:underline focus:outline-none focus-visible:underline"
        data-testid={`chat-transfer-item-name-${index}`}
        onClick={() => actions?.onOpenAsset?.(item.assetId!, { ...(item.version !== undefined ? { version: item.version } : {}), name: item.name })}
      >
        {item.name}
      </button>
    ) : (
      <span className="text-[12px] text-foreground">{item.name}</span>
    )
    return (
      <li
        key={`${index}:${item.name}`}
        className="flex flex-wrap items-center gap-x-2 px-1 py-0.5 text-[12px] text-muted-foreground"
        data-testid={`chat-transfer-item-${index}`}
      >
        {nameNode}
        {item.size !== undefined && <span>{formatBytes(item.size)}</span>}
        {badge && <span className={`rounded-[4px] px-1 text-[11px] leading-[16px] ${badge.className}`}>{badge.label}</span>}
        {stateCopy && <span>{stateCopy}</span>}
        {item.state === 'failed' && item.reason && (
          <span className="text-destructive">{skipReasonCopy(item.reason, t)}</span>
        )}
        {item.state === 'failed' && canRetry && (
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-[6px] border border-border px-1.5 py-0.5 text-[11px] text-foreground transition-colors hover:bg-muted/50 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            data-testid="chat-transfer-retry"
            onClick={() => actions?.onRetry?.(model.transferId)}
          >
            <RotateCw className="h-3 w-3" aria-hidden="true" />
            {t('chat.chatTransfer.upload.retry')}
          </button>
        )}
      </li>
    )
  }

  return (
    <div className="mt-1" data-testid="chat-transfer-row">
      <button
        type="button"
        onClick={() => setExpanded(value => !value)}
        aria-expanded={expanded}
        data-testid="chat-transfer-toggle"
        className="flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[12px] text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {expanded
          ? <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
          : <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />}
        {collapsed}
      </button>
      {expanded && (
        <ul className="mt-0.5 ml-1 space-y-0.5" data-testid="chat-transfer-list">
          {nonSkipped.slice(0, EXPANDED_ROW_BUDGET).map((item, index) => renderTransferItem(item, index))}
          {skipped.length > 0 && (() => {
            // 跳过项按原因汇总一行，再逐项（预算内）。
            const byReason = new Map<string, number>()
            for (const item of skipped) {
              const reason = item.reason ?? 'unknown'
              byReason.set(reason, (byReason.get(reason) ?? 0) + 1)
            }
            const summaryLines = [...byReason.entries()].map(([reason, count], groupIndex) => (
              <li
                key={`skip-group:${groupIndex}:${reason}`}
                className="px-1 py-0.5 text-[12px] text-muted-foreground"
                data-testid={`chat-transfer-skip-group-${groupIndex}`}
              >
                {t('chat.chatTransfer.upload.skipGroup', { reason: skipReasonCopy(reason, t), count })}
              </li>
            ))
            const skippedBudget = Math.max(0, EXPANDED_ROW_BUDGET - Math.min(nonSkipped.length, EXPANDED_ROW_BUDGET) - summaryLines.length)
            return (
              <>
                {summaryLines}
                {skipped.slice(0, skippedBudget).map((item, index) => {
                  const listIndex = Math.min(nonSkipped.length, EXPANDED_ROW_BUDGET) + summaryLines.length + index
                  return (
                    <li
                      key={`skip:${index}:${item.name}`}
                      className="px-1 py-0.5 text-[12px] text-muted-foreground"
                      data-testid={`chat-transfer-item-${listIndex}`}
                    >
                      {item.name}
                      {item.reason ? ` · ${skipReasonCopy(item.reason, t)}` : ''}
                    </li>
                  )
                })}
              </>
            )
          })()}
          {(() => {
            const displayed = Math.min(nonSkipped.length, EXPANDED_ROW_BUDGET) + skipped.length
            const total = counts?.total ?? displayed
            const remaining = total - displayed
            return remaining > 0 ? (
              <li
                className="px-1 py-0.5 text-[12px] text-muted-foreground"
                data-testid="chat-transfer-more"
              >
                {t('chat.chatTransfer.upload.moreItems', { count: remaining })}
              </li>
            ) : null
          })()}
        </ul>
      )}
      {expanded && canCancel && (
        <div className="mt-0.5 ml-1 flex justify-end">
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-[6px] border border-border px-1.5 py-0.5 text-[11px] text-foreground transition-colors hover:bg-muted/50 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            data-testid="chat-transfer-cancel"
            onClick={() => actions?.onCancel?.(model.transferId)}
          >
            <X className="h-3 w-3" aria-hidden="true" />
            {t('chat.chatTransfer.upload.cancel')}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * The TurnCard mount (D7 #1): the adapter hook over the turn's activities →
 * one row per qualifying marker. A turn with no transfer marker renders
 * nothing. The live progress snapshots (keyed by toolUseId) overlay the
 * executing rows; host actions ride through untouched.
 */
export function ChatTransferRows({
  activities,
  progressByToolUseId,
  actions,
}: {
  activities: readonly ChatTransferRowSourceMessage[]
  /** Live snapshots by the invoking tool call's id (D7 #5); absent → none. */
  progressByToolUseId?: ReadonlyMap<string, ChatTransferProgressSnapshot>
  actions?: ChatTransferRowActions
}) {
  const models = useChatTransferRows(activities)
  if (models.length === 0) return null
  return (
    <>
      {models.map(model => (
        <ChatTransferRow
          key={model.key}
          model={model}
          progress={model.toolUseId ? progressByToolUseId?.get(model.toolUseId) : undefined}
          actions={actions}
        />
      ))}
    </>
  )
}
