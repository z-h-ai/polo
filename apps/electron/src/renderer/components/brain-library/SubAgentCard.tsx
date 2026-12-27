/**
 * POO-562 (脑库卡 G) — one sub-agent card of the brain library management
 * plane (「脑库」tab body).
 *
 * Card = 名字（沉淀条目）或 i18n 标签（内置条目，labelKey —— Plan §3 管理面
 * 约束：内置的「探查」「通用」是引用标识符，绝不直接渲染 name）＋能力徽标
 * ＋一行说明（内置走 i18n 描述；沉淀走证据文案二选一＋≤3 样例标题）。
 *
 * 管理面硬规则（卡 F 移交的界面须知）：
 * - 能力徽标只到工具面粒度（只读/可写/可执行，语义同
 *   subAgentCapabilityLabel 但经 i18n 键映射，不渲染 catalog 英文）；
 * - 界面任何位置不出现 tier / 型号 / 费用（SubAgentSummary 本就不含）；
 * - 内置条目没有删除入口（BUILTIN_UNDELETABLE）；沉淀条目的删除只在悬停
 *   /键盘聚焦时露出，点击只**请求**删除——确认对话框与 RPC 在视图层
 *   （BrainLibraryView 的 useConfirmDialog），失败对话框不关（确认框组件
 *   的既有契约）。
 * - 层内顺序 service 层已降序，卡片不自行排序。
 */

import { useTranslation } from 'react-i18next'
import { Trash2 } from 'lucide-react'
import type { BrainLibraryAgentSummary, BrainLibraryBuiltinSummary, BrainLibraryDepositSummary } from '../../../shared/brain-library-types'
import { normalizeDelegateCapability } from '@polo-ai/shared/agent/delegate/contract'

/** 内置条目的 i18n 键（与 Main 侧 BUILTIN_LABEL_KEYS 的键面一致——键是契约）。 */
const BUILTIN_DESC_KEYS: ReadonlyMap<string, string> = new Map([
  ['builtin:scout', 'brainLibrary.builtin.scoutDesc'],
  ['builtin:general', 'brainLibrary.builtin.generalDesc'],
])

/**
 * 证据文案二选一（Plan §3 管理面）：batch = 同回合同键批次；repeat = 跨会话
 * 窗口累计。宽容读可能剥掉坏形状的证据——缺证据时只少一行说明，不造数。
 */
function evidenceLine(entry: BrainLibraryDepositSummary, t: (key: string, values?: Record<string, unknown>) => string): string | null {
  const evidence = entry.evidence
  if (!evidence) return null
  if (evidence.trigger === 'batch') {
    return t('brainLibrary.evidence.batch', { count: evidence.completedCount })
  }
  return t('brainLibrary.evidence.repeat', {
    days: evidence.windowDays,
    sessions: evidence.sessionCount ?? 0,
    count: evidence.completedCount,
  })
}

export function SubAgentCard({ entry, onDeleteRequest }: {
  entry: BrainLibraryAgentSummary
  /** 沉淀条目的删除请求（内置条目不传——不渲染删除入口）。 */
  onDeleteRequest?: (entry: BrainLibraryDepositSummary) => void
}) {
  const { t } = useTranslation()
  const isBuiltin = entry.layer === 'builtin'
  const builtin = isBuiltin ? (entry as BrainLibraryBuiltinSummary) : null
  const deposit = isBuiltin ? null : (entry as BrainLibraryDepositSummary)
  // 能力徽标经 i18n 键映射（normalizeDelegateCapability 把脏数据回落
  // read——渲染端不为目录外的形状造新文案）。
  const capability = normalizeDelegateCapability(entry.capability)
  const title = builtin ? t(builtin.labelKey) : deposit!.name
  // POO-563 P2（脑库真机首验缺陷 #1）：内置说明的 i18n 键必须过 t()——
  // 直接渲染键字面量会在所有语言显示 `brainLibrary.builtin.*' 原文。
  // 键面查不到时保持 null（不渲染说明行，不造文案）。
  const builtinDescKey = builtin ? BUILTIN_DESC_KEYS.get(builtin.id) : undefined
  const description = builtin
    ? (builtinDescKey ? t(builtinDescKey) : null)
    : evidenceLine(deposit!, t)
  const sampleTitles = deposit?.evidence?.sampleTitles?.slice(0, 3) ?? []

  return (
    <article
      data-testid={`brain-library-card-${entry.id}`}
      data-brain-layer={entry.layer}
      className="group relative flex h-full flex-col gap-[10px] rounded-2xl border border-border bg-surface client-material-card p-[16px]"
    >
      <div className="flex min-w-0 items-start justify-between gap-[8px]">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-[8px] gap-y-[2px]">
          <h3 className="m-0 min-w-0 truncate text-[15px] font-bold leading-[1.4]">{title}</h3>
          <span
            data-testid={`brain-library-capability-${entry.id}`}
            className="shrink-0 rounded-md bg-foreground/[0.06] px-[6px] py-0 text-[11px] font-semibold leading-[18px] text-muted-foreground"
          >
            {t(`brainLibrary.capability.${capability}`)}
          </span>
        </div>
        {deposit && onDeleteRequest ? (
          <button
            type="button"
            data-testid={`brain-library-delete-${entry.id}`}
            aria-label={t('brainLibrary.deleteAction')}
            title={t('brainLibrary.deleteAction')}
            className="grid size-[26px] shrink-0 place-items-center rounded-lg text-muted-foreground outline-none opacity-0 transition-opacity duration-150 hover:bg-foreground-5 hover:text-destructive focus-visible:bg-foreground-5 focus-visible:text-destructive focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
            onClick={() => onDeleteRequest(deposit)}
          >
            <Trash2 className="size-[15px]" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {description ? (
        <p className="m-0 line-clamp-2 text-[13px] leading-[1.5] text-muted-foreground">
          {description}
        </p>
      ) : null}
      {sampleTitles.length > 0 ? (
        <ul
          data-testid={`brain-library-samples-${entry.id}`}
          className="m-0 flex min-w-0 list-none flex-col gap-[2px] p-0"
        >
          {sampleTitles.map((sample, index) => (
            <li
              key={`${entry.id}-sample-${index}`}
              className="truncate text-[12px] leading-[1.5] text-muted-foreground/80"
              title={sample}
            >
              {sample}
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  )
}
