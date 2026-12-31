import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Brain } from 'lucide-react'

/**
 * POO-260 U-C6/U-C12 先位 — the 「已记住：……」 notice line (memory_notice).
 *
 * 首次与后续同一形态（Spec 定案）：一行轻提示挂在回答之后；不进模型上下文
 * （服务端从不把 memory_notice 注入 effectiveMessage——纯用户面）。数据由
 * ChatDisplay 从 info 事件（statusType 'memory_notice'）取来传 props；
 * 无数据渲染 nothing（同一组件承接点开层的是 U-C12 批 3 的完整形态）。
 */

export interface MemoryNoticeLineProps {
  /** 记忆提示文本（服务端 i18n 拼装后的 message 原文）。 */
  message: string
  /** 点开层（U-C12 批 3）：本批先位为空——只渲染单行。 */
  detail?: {
    appliedTitles?: string[]
    unchangedCount?: number
    digestWritten?: boolean
    suppressedCount?: number
    sourceKinds?: string[]
  }
}

export function MemoryNoticeLine({ message, detail }: MemoryNoticeLineProps) {
  const { t } = useTranslation()
  if (!message || message.trim().length === 0) return null
  const hasDetail = detail !== undefined && (
    (detail.appliedTitles?.length ?? 0) > 0
    || (detail.unchangedCount ?? 0) > 0
    || detail.digestWritten === true
  )
  return (
    <div className="mt-1 flex items-start gap-1.5 px-1.5 py-0.5 text-[12px] text-muted-foreground" data-testid="memory-notice-line">
      <Brain className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
      <span data-testid="memory-notice-text">{message}</span>
      {hasDetail && (
        <span className="ml-1 shrink-0 text-[11px] opacity-80" data-testid="memory-notice-detail">
          {t('memory.notice.digest')}
        </span>
      )}
    </div>
  )
}
