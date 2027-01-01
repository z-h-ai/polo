import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Brain, ChevronDown, ChevronRight } from 'lucide-react'

/**
 * POO-260 U-C12 — the 「已记住：……」 notice line (memory_notice info 消息).
 *
 * M6／交底终案（2026-12-31，卡内界面定案记录）：首次与后续**同一形态**——
 * 对话结尾一行安静提示「已记住：……」，可点开；不做特殊首提完整版、不做
 * 独立开启向导页、不进铃铛；「可关闭」＝收起提示。点开层＝全部说明（四样：
 * 会记什么／在哪看／怎么删／数据存哪＋三类备注来源上云如实交底＋不回填边界）
 * 与管理入口。数据由 ChatDisplay 从 info 消息（statusType 'memory_notice'）
 * 取来渲染；无数据渲染 nothing。
 *
 * 纯用户面：服务端从不把 memory_notice 注入模型上下文。
 */

export interface MemoryNoticeLineProps {
  /** 记忆提示文本（服务端 i18n 拼装后的 message 原文）。 */
  message: string
  /** 点开层补充（本轮批量沉淀的构成；缺省只渲染提示行）。 */
  detail?: {
    appliedTitles?: string[]
    unchangedCount?: number
    digestWritten?: boolean
    suppressedCount?: number
    sourceKinds?: string[]
  }
  /** 管理入口（点开层内「查看与管理」跳管理页；缺省不渲染入口）。 */
  onOpenManage?: () => void
}

export function MemoryNoticeLine({ message, detail, onOpenManage }: MemoryNoticeLineProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = React.useState(false)
  if (!message || message.trim().length === 0) return null
  const hasDetail = detail !== undefined && (
    (detail.appliedTitles?.length ?? 0) > 0
    || (detail.unchangedCount ?? 0) > 0
    || detail.digestWritten === true
  )
  return (
    <div className="mt-1" data-testid="memory-notice-line">
      <div className="flex items-start">
        <button
          type="button"
          onClick={() => setExpanded(value => !value)}
          aria-expanded={expanded}
          className="flex items-start gap-1.5 rounded-md px-1.5 py-0.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-muted/50 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          data-testid="memory-notice-toggle"
        >
          <Brain className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
          <span data-testid="memory-notice-text">{message}</span>
          {expanded
            ? <ChevronDown className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
            : <ChevronRight className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />}
        </button>
        {/* 批 3 复查 P3：digest 徽标与提示行同排（此前落到展开层下方独立行）。 */}
        {hasDetail && (
          <span className="shrink-0 self-center text-[11px] opacity-80" data-testid="memory-notice-detail">
            {t('memory.notice.digest')}
          </span>
        )}
      </div>
      {expanded && (
        <div className="ml-1 mt-0.5 space-y-1 border-l border-border/60 pl-2" data-testid="memory-notice-disclosure">
          {([
            'memory.notice.disclosure.what',
            'memory.notice.disclosure.where',
            'memory.notice.disclosure.delete',
            'memory.notice.disclosure.store',
          ] as const).map(key => (
            <p key={key} className="m-0 text-[12px] leading-[1.6] text-muted-foreground" data-testid="memory-notice-disclosure-item">
              {t(key)}
            </p>
          ))}
          <div className="space-y-1 rounded-lg bg-muted/40 px-2 py-1.5">
            {([
              'memory.notice.disclosure.sources',
              'memory.notice.disclosure.noBackfill',
            ] as const).map(key => (
              <p key={key} className="m-0 text-[11px] leading-[1.6] text-muted-foreground" data-testid="memory-notice-disclosure-boundary">
                {t(key)}
              </p>
            ))}
          </div>
          {onOpenManage && (
            <button
              type="button"
              onClick={onOpenManage}
              className="rounded-md px-1 py-0.5 text-[12px] text-accent hover:underline focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              data-testid="memory-notice-open-manage"
            >
              {t('memory.notice.openManage')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
