import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight } from 'lucide-react'

/**
 * POO-260 U-C6/U-C12 先位 — the 「参考了 N 条记忆」 row (D9/U-C7 口径＝本轮
 * 所用条目：预召回注入 ∪ memory_search 工具命中)。
 *
 * 真实槽位在 TurnCard 的项目上下文引用行（ProjectReferencesRow）之后，紧邻
 * 排布；数据由 ChatDisplay 按 turn 传 props（注入清单来自服务端每轮内部
 * 记录的注入集＋工具命中，经 RPC 到渲染层——批 2 先位接 props，批 3 U-C12
 * 补数据链与点击回链管理页）。空数据渲染 nothing。
 */

export interface MemoryReferenceItem {
  id: string
  /** 条目标题（无标题时正文前缀）。 */
  title?: string
  /** 来源：预召回注入 / 工具检索命中。 */
  via: 'injected' | 'tool_hit'
  category?: string
}

export interface MemoryReferencesLineProps {
  items: MemoryReferenceItem[]
  /** 点击跳管理页对应条目（U-C12 批 3 接线；无 handler 时为纯文本）。 */
  onOpenMemoryEntry?: (entryId: string, item: MemoryReferenceItem) => void
}

export function MemoryReferencesLine({ items, onOpenMemoryEntry }: MemoryReferencesLineProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = React.useState(false)
  if (items.length === 0) return null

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
            const clickable = typeof onOpenMemoryEntry === 'function'
            const label = item.title ?? item.id
            return (
              <li key={`${item.via}:${item.id}`}>
                {clickable ? (
                  <button
                    type="button"
                    onClick={() => onOpenMemoryEntry?.(item.id, item)}
                    className="group flex min-w-0 max-w-full items-center gap-1 rounded-sm px-1 py-0.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-muted/50 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    data-testid={`memory-refs-item-${item.id}`}
                  >
                    <span className="truncate text-accent group-hover:underline">{label}</span>
                  </button>
                ) : (
                  <span
                    className="flex min-w-0 max-w-full items-center gap-1 px-1 py-0.5 text-[12px] text-muted-foreground"
                    data-testid={`memory-refs-item-${item.id}`}
                  >
                    <span className="truncate">{label}</span>
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
