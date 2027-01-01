import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight } from 'lucide-react'

/**
 * POO-260 U-C12 — the 「参考了 N 条记忆」 row (D9/U-C7 口径＝本轮所用条目：
 * 预召回注入 ∪ memory_search 工具命中).
 *
 * 真实槽位在 TurnCard 的项目上下文引用行（ProjectReferencesRow）之后，紧邻
 * 排布；数据由 ChatDisplay 按 turn 传 props（注入集来自服务端盖在最终答复
 * 消息上的 memoryReferences——takeMemoryReferencesForTurn 的生产调用；工具
 * 命中由 TurnCard 从 memory_search 工具消息并集）。空数据渲染 nothing。
 *
 * 回链（D5/U-C12 Proof）：
 * - 条目（无 sourceSessionId）→ onOpenMemoryEntry 跳管理页对应条目；
 * - 历史提炼（带 sourceSessionId）→ 本机存在该会话则 onOpenHistorySession
 *   （导航回链＋视口顶对齐该用户消息，原则 22）；本机无该会话 → 行内提示
 *   memory.history.notOnDevice（如实告知，不静默当成功）。
 */

export interface MemoryReferenceItem {
  id: string
  /** 条目标题（无标题时正文前缀）。 */
  title?: string
  /** 来源：预召回注入 / 工具检索命中。 */
  via: 'injected' | 'tool_hit'
  category?: string
  /** 历史提炼的来源会话（本机 id）；有值＝可尝试回链。 */
  sourceSessionId?: string
  /** 批 3 复查 P1-4：历史提炼的发生时刻（ms）——回链定位「该用户消息」用
   * （原则 22：视口顶对齐 occurredAt 前最近的一条用户消息）。 */
  occurredAt?: number
}

export interface MemoryReferencesLineProps {
  items: MemoryReferenceItem[]
  /** 点击条目 → 跳管理页对应条目（无 handler 时为纯文本）。 */
  onOpenMemoryEntry?: (entryId: string, item: MemoryReferenceItem) => void
  /**
   * 点击历史提炼 → 回链来源会话。返回 true（或 resolve true）＝已打开
   * （导航完成）；false／缺省 handler＝本机无该会话 → 行内 notOnDevice
   * 提示。批 3 复查 P1-5：host 允许异步（内存 atom 没有时读存储再定位）。
   */
  onOpenHistorySession?: (item: MemoryReferenceItem) => boolean | Promise<boolean>
}

export function MemoryReferencesLine({ items, onOpenMemoryEntry, onOpenHistorySession }: MemoryReferencesLineProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = React.useState(false)
  const [notOnDeviceId, setNotOnDeviceId] = React.useState<string | null>(null)
  if (items.length === 0) return null

  const openItem = (item: MemoryReferenceItem): void => {
    if (item.sourceSessionId) {
      // 历史提炼：本机有该会话 → 回链；没有 → 行内如实提示（不静默）。
      // P1-5：host 可异步（先内存后存储）。
      void Promise.resolve(onOpenHistorySession?.(item))
        .then(opened => { setNotOnDeviceId(opened === true ? null : item.id) })
        .catch(() => { setNotOnDeviceId(item.id) })
      return
    }
    setNotOnDeviceId(null)
    onOpenMemoryEntry?.(item.id, item)
  }

  return (
    <div className="mt-1" data-testid="memory-refs-row">
      <button
        type="button"
        onClick={() => setExpanded(value => !value)}
        aria-expanded={expanded}
        data-testid="memory-refs-toggle"
        className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {expanded
          ? <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
          : <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />}
        {t('memory.references.title', { count: items.length })}
      </button>
      {expanded && (
        <ul className="mt-0.5 ml-1 space-y-0.5" data-testid="memory-refs-list">
          {items.map(item => {
            const clickable = typeof onOpenMemoryEntry === 'function' || typeof onOpenHistorySession === 'function'
            const label = item.title ?? item.id
            const isHistory = item.sourceSessionId !== undefined
            return (
              <li key={`${item.via}:${item.id}`}>
                <button
                  type="button"
                  disabled={!clickable}
                  onClick={() => openItem(item)}
                  className="group flex min-w-0 max-w-full items-center gap-1 rounded-sm px-1 py-0.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-muted/50 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default"
                  data-testid={`memory-refs-item-${item.id}`}
                >
                  <span className="truncate text-accent group-hover:underline">{label}</span>
                  {isHistory && (
                    <span className="shrink-0 text-[11px] opacity-70">{t('memory.references.historyBadge')}</span>
                  )}
                </button>
                {notOnDeviceId === item.id && (
                  <p className="ml-1 px-1 py-0.5 text-[11px] text-muted-foreground" data-testid="memory-refs-not-on-device">
                    {t('memory.history.notOnDevice')}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
