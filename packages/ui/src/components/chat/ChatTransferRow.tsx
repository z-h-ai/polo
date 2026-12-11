import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { ChatTransferFailureReason, ChatTransferRowModel, ChatTransferRowSourceMessage } from './chat-transfer-result'
import { useChatTransferRows } from './useChatTransferRows'

/**
 * POO-331 S5 (D7) — the chat-side transfer result row (skill install form),
 * collapsed by default, mounted at the TurnCard bottom next to the
 * 「参考了 N 项」 row. Pure display over the adapter hook's view model.
 *
 * Collapsed copy per status (D7 #7, skill column):
 *   awaiting_user → 等你确认 · executing → 正在安装… · failed → 技能「X」安装失败
 *   cancelled → 未安装 · expired → 未安装 · 确认已失效 · interrupted → 安装未完成 · 应用中途退出
 *
 * 定案题1-B: an INSTALLED skill leaves NO card/row — the assistant's own line
 * carries the outcome. `done` therefore renders NOTHING here (null), even
 * though the view model still carries the installed data for hosts/tests.
 *
 * Expanded: `failed`/`cancelled` show the failure reason (fixed vocabulary,
 * D8 — never a raw message); the other states list the manifest rows the
 * producer wrote (often absent for skill installs). No retry button — the
 * install flow has none (P11's retry belongs to the upload form, POO-332).
 */

/** Fixed failure-reason vocabulary → the reason copy key suffix (词表取文案). */
const REASON_KEY: Record<ChatTransferFailureReason, string> = {
  source_unreadable: 'sourceUnreadable',
  invalid_package: 'invalidPackage',
  payload_too_large: 'payloadTooLarge',
  not_authorized: 'notAuthorized',
  manifest_changed: 'manifestChanged',
  slug_conflict: 'slugConflict',
  service_unavailable: 'serviceUnavailable',
  executor_unavailable: 'executorUnavailable',
  unknown: 'unknown',
}

export interface ChatTransferRowProps {
  model: ChatTransferRowModel
}

export function ChatTransferRow({ model }: ChatTransferRowProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = React.useState(false)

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

/**
 * The TurnCard mount (D7 #1): the adapter hook over the turn's activities →
 * one row per qualifying marker. A turn with no transfer marker renders
 * nothing. Rendered at the TurnCard bottom in the same slot as the
 * 「参考了 N 项」 row, so a turn without a response body keeps its row under
 * the activity bar.
 */
export function ChatTransferRows({ activities }: { activities: readonly ChatTransferRowSourceMessage[] }) {
  const models = useChatTransferRows(activities)
  if (models.length === 0) return null
  return (
    <>
      {models.map(model => (
        <ChatTransferRow key={model.key} model={model} />
      ))}
    </>
  )
}
