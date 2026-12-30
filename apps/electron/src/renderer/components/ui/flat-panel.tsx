/**
 * POO-402 — the flat panel building blocks shared by the three composer
 * floats (「+」 / `$` / `/`).
 *
 * Structure (Q1-A/Q2/Q3/Q7 定案): section headers + single-line 32px rows +
 * one footer hint line. A section header renders only when the panel carries
 * MORE than one section (ZCode's rule); rows are icon + name + a grey
 * description clamped into the remaining width (C4: description follows the
 * name). Styling uses the existing Polo float tokens (rounded-lg /
 * shadow-modal-small / bg-background); the selected row keeps the panel
 * family's `bg-foreground/5`.
 *
 * The keyboard contract is host-driven through `useFlatPanelKeyboard` (rule
 * 08): one cross-section highlight index, ↑↓ walk the SELECTABLE rows in
 * flat order, Enter / Tab / Space pick, Esc closes via the host's own
 * onOpenChange, and IME-composing keys never route. Hover and the keyboard
 * highlight share the same index (FlatPanel reports hovers back to the host).
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Zap } from 'lucide-react'

import { cn } from '@/lib/utils'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'

/** 面板底边与输入框上沿的间距（规则 01 的 4px）。 */
export const FLAT_GAP = 4
/** 列表区最高 440，超出内部滚动（底部提示行不计入，规则 04）。 */
export const FLAT_LIST_MAX_HEIGHT = 440

export const FLAT_PANEL = 'overflow-hidden rounded-lg bg-background text-foreground shadow-modal-small'
const SECTION_HEADER = 'flex h-8 items-center px-3 text-[13px] font-medium text-muted-foreground'
const ROW = 'flex h-8 w-full cursor-pointer select-none items-center rounded-md px-3 text-left text-[14px] outline-none transition-colors'
const ROW_SELECTED = 'bg-foreground/5'
const STATUS_ROW = 'flex h-8 w-full items-center gap-2 px-3 text-left text-[13px] text-muted-foreground'

/**
 * POO-620 PSH-02 — how long after a keyboard navigation key (↑↓/Enter) a row
 * hover is NOT written back to the host. While the window is live the mouse
 * may sit still on a row the user is steering PAST with the keyboard; the
 * hover must not steal the highlight. Rows report through onMouseMove: the
 * mouse arriving inside the window is swallowed, and a real move after the
 * window expires restores hover-following — including on the row the pointer
 * never left (POO-620 审查 P2). Implementation detail of the hover contract —
 * the duration was left open by the card.
 */
export const FLAT_KEYBOARD_HOVER_SUPPRESS_MS = 600

/** Emoji 渲染为文本；http(s)/data URL 渲染为图片；其余回退 Zap（沿用
 *  POO-306 技能行的图标规则，随页签面板退役迁入本文件）。 */
export function FlatSkillIcon({ icon }: { icon: string | null | undefined }) {
  if (icon && /^(https?:\/\/|data:image\/)/.test(icon)) {
    return <img src={icon} alt="" className="h-4 w-4 rounded-xs shrink-0 object-cover" />
  }
  if (icon) {
    return <span className="h-4 w-4 flex items-center justify-center text-[14px] leading-none shrink-0">{icon}</span>
  }
  return <Zap className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden="true" />
}

/**
 * 行内「空间」小标签的 i18n 键：空间技能带「空间」、内置系统技能带「系统」
 * （POO-403 U4），项目技能不带。
 */
export function skillSourceTagKey(source: ProjectCallableSkill['source']): string | undefined {
  switch (source) {
    case 'space':
      return 'chat.skillPicker.spaceTag'
    case 'system':
      return 'chat.skillPicker.systemTag'
    default:
      return undefined
  }
}

export type FlatRow =
  /** 可点选的条目：图标 + 名称（+ 标签）+ 灰色描述。 */
  | {
      kind: 'item'
      id: string
      icon: React.ReactNode
      name: string
      description?: string
      /** 名称后的行内小标签（空间技能的「空间」）。 */
      tag?: React.ReactNode
      /** 行尾附加内容。 */
      trailing?: React.ReactNode
      /** 悬停原生提示的全文（「名称 — 描述」）。 */
      title?: string
      run: () => void
      testid?: string
    }
  /** 组尾动作行（添加技能到项目… / 新建常用提示词…）；无 run = 置灰。 */
  | { kind: 'tail'; id: string; icon: React.ReactNode; name: string; run?: () => void; testid?: string }
  /** 加载中 / 加载失败 / 空态说明；`retryLabel` 必填（调用方传 i18n 文案），
   *  与 `retry` 同给时渲染重试按钮；`retryTestid` 可选——缺省由 `testid`
   *  派生（`-retry` 后缀），动作名与「重试」不同时显式给（POO-618 P3-12：
   *  空货架的出口按钮是「查看全部资料」，不是重试）。 */
  | { kind: 'status'; id: string; text: string; retryLabel: string; retry?: () => void; testid?: string; retryTestid?: string }

export interface FlatSection {
  id: string
  title: string
  rows: FlatRow[]
}

/** 键盘遍历的行类型：`isSelectableRow` 为真的行（item，或带 run 的 tail）。 */
export type FlatSelectableRow =
  | Extract<FlatRow, { kind: 'item' }>
  | (Extract<FlatRow, { kind: 'tail' }> & { run: () => void })

export function isSelectableRow(row: FlatRow): row is FlatSelectableRow {
  return row.kind === 'item' || (row.kind === 'tail' && !!row.run)
}

/** 名称 + 描述的单行排法（C4：描述紧跟名称，占满剩余宽度后截断）。 */
export function FlatNameDesc({
  name,
  description,
  tag,
}: {
  name: string
  description?: string
  tag?: React.ReactNode
}) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <span className="flex min-w-0 shrink items-center gap-1.5">
        <span className="min-w-0 truncate font-medium">{name}</span>
        {tag}
      </span>
      {description && (
        <span className="mt-px min-w-0 flex-1 truncate text-[12px] text-muted-foreground">{description}</span>
      )}
    </span>
  )
}

function FlatRowView({
  row,
  selected,
  optionId,
  onHover,
}: {
  row: FlatRow
  selected: boolean
  /** POO-620 PSH-01 — DOM id for aria-activedescendant pointing (only when
   *  the host gave the panel a `listId`). */
  optionId?: string
  onHover: () => void
}) {
  if (row.kind === 'status') {
    return (
      <div className={STATUS_ROW} data-testid={row.testid}>
        <span className="min-w-0 flex-1 truncate">{row.text}</span>
        {row.retry && (
          <button
            type="button"
            data-testid={row.retryTestid ?? `${row.testid ?? 'flat-status'}-retry`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={row.retry}
            className="shrink-0 rounded-md px-2 py-0.5 text-[13px] font-medium text-foreground hover:bg-foreground/5"
          >
            {row.retryLabel}
          </button>
        )}
      </div>
    )
  }
  const disabled = row.kind === 'tail' && !row.run
  return (
    <div
      role="option"
      id={optionId}
      aria-selected={selected}
      aria-disabled={disabled || undefined}
      data-selected={selected}
      data-testid={row.testid}
      title={row.kind === 'item' ? row.title : undefined}
      // Chromium focuses a div on pointer-down; keep focus where the host put it.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => row.run?.()}
      // POO-620 审查 P2 — hover rides onMouseMove (not onMouseEnter): a pointer
      // that entered during the keyboard window and STAYED on the row never
      // fires enter again, so only a move can restore the highlight once the
      // window expires. Repeats are cheap — a same-index write-back is a
      // no-op setState in the host (React bails out).
      onMouseMove={() => {
        if (!disabled) onHover()
      }}
      className={cn(ROW, selected && ROW_SELECTED, disabled && 'cursor-not-allowed opacity-50')}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground" aria-hidden="true">
        {row.icon}
      </span>
      {row.kind === 'item' ? (
        <FlatNameDesc name={row.name} description={row.description} tag={row.tag} />
      ) : (
        <span className="min-w-0 truncate text-[13px] text-muted-foreground">{row.name}</span>
      )}
      {row.kind === 'item' && row.trailing}
    </div>
  )
}

export interface FlatPanelProps {
  sections: FlatSection[]
  /** 跨组连续的键盘高亮序号（按可选行计，与宿主的键盘遍历同源）。 */
  selectedIndex: number
  onHoverIndex: (index: number) => void
  footer?: React.ReactNode
  panelRef?: React.Ref<HTMLDivElement>
  listRef?: React.Ref<HTMLDivElement>
  testid?: string
  /** 承载容器：面板在本容器里按可用宽度渲染。 */
  className?: string
  style?: React.CSSProperties
  listMaxHeight?: number
  /**
   * POO-620 PSH-01 — the listbox's DOM id. Set by composer floats whose
   * input points here through `aria-controls`/`aria-activedescendant`; also
   * gives every selectable row the deterministic id
   * `` `${listId}-opt-${rowIndex}` `` the descendant attribute points at.
   * Absent (non-composer panels) → no ids, markup unchanged.
   */
  listId?: string
}

export function FlatPanel({
  sections,
  selectedIndex,
  onHoverIndex,
  footer,
  panelRef,
  listRef,
  testid,
  className,
  style,
  listMaxHeight = FLAT_LIST_MAX_HEIGHT,
  listId,
}: FlatPanelProps) {
  // ZCode 规则：只有一个组时不显示组标题。
  const showHeaders = sections.length > 1
  // POO-620 PSH-02 — hover write-back pauses inside the keyboard window (see
  // FLAT_KEYBOARD_HOVER_SUPPRESS_MS). One document-level listener here covers
  // every host family (mention / label / slash / $ / plus / drawer): the
  // stamp refreshes on each ↑↓/Enter, so held keys keep the window open, and
  // pure mouse movement (no recent key) never defers.
  const hoverSuspendedUntilRef = React.useRef(0)
  React.useEffect(() => {
    const markKeyboardNavigation = (e: KeyboardEvent) => {
      if (e.isComposing) return
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Enter') {
        hoverSuspendedUntilRef.current = Date.now() + FLAT_KEYBOARD_HOVER_SUPPRESS_MS
      }
    }
    document.addEventListener('keydown', markKeyboardNavigation)
    return () => document.removeEventListener('keydown', markKeyboardNavigation)
  }, [])
  let index = 0
  return (
    <div
      ref={panelRef}
      // H1 (POO-402 R2): the panel registers as an overlay so the global
      // keybinding layer stands down while it is open — `nav.nextZone`'s
      // enabled checks `[role="dialog"]` (Tab reaches the panel's own rule-08
      // router and PICKS instead of jumping zones), and `chat.stopProcessing`
      // / the subview Esc paths go through hasOpenOverlay()'s same selector,
      // so Esc closes the panel FIRST. Non-modal float: no aria-modal, and
      // the role="listbox" rows keep their own semantics inside.
      role="dialog"
      data-testid={testid}
      data-flat-panel="true"
      tabIndex={-1}
      className={cn('flex flex-col outline-none', FLAT_PANEL, className)}
      style={style}
    >
      <div
        ref={listRef}
        role="listbox"
        id={listId}
        className="min-h-0 overflow-y-auto px-1 py-1"
        style={{ maxHeight: listMaxHeight }}
      >
        {sections.map((section) => (
          <React.Fragment key={section.id}>
            {showHeaders && section.title.trim().length > 0 && (
              <div className={SECTION_HEADER} data-flat-section={section.id}>
                {section.title}
              </div>
            )}
            {section.rows.map((row) => {
              const selectable = isSelectableRow(row)
              const rowIndex = selectable ? index++ : -1
              return (
                <FlatRowView
                  key={row.id}
                  row={row}
                  selected={selectable && rowIndex === selectedIndex}
                  optionId={selectable && listId ? `${listId}-opt-${rowIndex}` : undefined}
                  onHover={() => {
                    if (rowIndex >= 0 && Date.now() >= hoverSuspendedUntilRef.current) {
                      onHoverIndex(rowIndex)
                    }
                  }}
                />
              )
            })}
          </React.Fragment>
        ))}
      </div>
      {footer}
    </div>
  )
}

/**
 * The flat panels' shared keyboard contract (rule 08), extracted so the 「+」
 * panel, its compact drawer and the `$` panel drive the SAME router: ↑↓ walk
 * the SELECTABLE rows in flat order (skipping nothing — the caller passes an
 * already-filtered list), Enter / Tab / Space pick the highlighted row, Esc
 * closes through the host's onOpenChange, and IME-composing keys never route.
 * The highlight index lives here so hover (FlatPanel's onHoverIndex) and the
 * keyboard walk the same list.
 *
 * `rows` must be the selectable rows only (`sections.flatMap(s =>
 * s.rows.filter(isSelectableRow))`). `spaceActivates` is off for panels that
 * float while the user TYPES into the composer (`$`): there a space belongs
 * to the draft, not to the panel.
 */
export function useFlatPanelKeyboard({
  open,
  rows,
  onClose,
  spaceActivates = true,
}: {
  open: boolean
  rows: FlatSelectableRow[]
  onClose: () => void
  /** Space also picks (rule 08 for the 「+」 surfaces); `$` runs with it off. */
  spaceActivates?: boolean
}): {
  selectedIndex: number
  setSelectedIndex: React.Dispatch<React.SetStateAction<number>>
} {
  const [selectedIndex, setSelectedIndex] = React.useState(0)

  // 打开：高亮回到第一行（宿主再负责把焦点交还/交给面板）。
  React.useEffect(() => {
    if (open) setSelectedIndex(0)
  }, [open])

  React.useEffect(() => {
    if (!open) return

    // 面板里只剩「加载失败 + 重试」这类不可选行（rows.length === 0）时，
    // Esc 仍要能关面板——只挂 Esc，不让 ↑↓/Enter 落到不存在的行上。
    if (rows.length === 0) {
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.isComposing) return
        if (e.key === 'Escape') {
          e.preventDefault()
          onClose()
        }
      }
      document.addEventListener('keydown', onKeyDown)
      return () => document.removeEventListener('keydown', onKeyDown)
    }

    const onKeyDown = (e: KeyboardEvent) => {
      // 输入法组字期间的按键属于输入法，不路由（规则 08）。
      if (e.isComposing) return
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault()
          setSelectedIndex(prev => (prev + 1) % rows.length)
          break
        case 'ArrowUp':
          e.preventDefault()
          setSelectedIndex(prev => (prev - 1 + rows.length) % rows.length)
          break
        case 'Enter':
        case 'Tab':
        case ' ': {
          if (e.key === ' ' && !spaceActivates) return
          // L4: 修饰键组合属于应用/系统快捷键（⌘Enter 提交、⌘Tab 切换等），
          // 不路由成「选中」——否则「+」面板里 ⌘Enter 会执行第 0 行。
          if (e.metaKey || e.ctrlKey || e.altKey) return
          // POO-619 COR-03: Shift+Enter 在草稿里换行（Shift+Tab 是焦点遍历），
          // 不路由成「选中」。空格激活不受影响（shift+space 仍按面板口径）。
          if (e.key !== ' ' && e.shiftKey) return
          e.preventDefault()
          e.stopPropagation()
          rows[selectedIndex]?.run?.()
          break
        }
        case 'Escape':
          e.preventDefault()
          onClose()
          break
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, rows, selectedIndex, onClose, spaceActivates])

  return { selectedIndex, setSelectedIndex }
}

/** 把视口内的选中行滚进可视区（宿主在序号变化时调用，与现有面板同一契约）。 */
export function scrollFlatSelectionIntoView(list: HTMLDivElement | null) {
  if (!list) return
  const selected = list.querySelector('[data-selected="true"]')
  if (selected) selected.scrollIntoView({ block: 'nearest' })
}

/** 紧凑抽屉的固定竖向开销：抓手 mt-4+h-2 (24) + 页头 p-4 一行标题 (56) +
 *  底部提示行 (40) + 外层 pb-6 (24) + 列表自身 py-1 (8) ≈ 152。DrawerContent
 *  只有 max-h-[80vh] 且自身不滚动，列表若仍用 440 封顶，窗高 <727px 起内容
 *  从底部被裁掉（600px 高裁约 100px）——最后一行与底部提示行够不到。 */
export const FLAT_DRAWER_FIXED_RESERVE = 152

/** 抽屉列表高度：80vh 扣掉上述固定开销，再套用与浮面板相同的
 *  [120, FLAT_LIST_MAX_HEIGHT] 区间（FLAT-14 可滚动、可选：600px 高的
 *  窗口里最后一行与底部提示行仍可达）。纯函数，参数为视口高。 */
export function flatDrawerListMaxHeight(viewportHeight: number): number {
  const available = Math.round(viewportHeight * 0.8) - FLAT_DRAWER_FIXED_RESERVE
  return Math.max(120, Math.min(FLAT_LIST_MAX_HEIGHT, available))
}

/** 「@ 项目文件 · / 模式与提示词 · $ 技能」—— 三个面板同一行（Q7 / C3）。 */
export function FlatFooter() {
  const { t } = useTranslation()
  const items: Array<[string, string]> = [
    ['@', t('chat.flatPanel.hintFiles')],
    ['/', t('chat.flatPanel.hintModes')],
    ['$', t('chat.flatPanel.hintSkills')],
  ]
  return (
    <div
      data-testid="flat-footer"
      className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-foreground/5 px-3 py-2 text-[12px] text-muted-foreground"
    >
      {items.map(([key, label]) => (
        <span key={key} className="flex items-center gap-1.5">
          <kbd className="flex h-5 min-w-5 items-center justify-center rounded-sm bg-foreground/5 px-1 font-mono text-[12px] leading-none text-foreground">
            {key}
          </kbd>
          <span>{label}</span>
        </span>
      ))}
    </div>
  )
}

/** 列表可用高度：输入框顶边以上、留出边距的空间，封顶 FLAT_LIST_MAX_HEIGHT
 *  （最小窗口下列表收窄滚动，不顶出窗口，规则 09；`reserved` 是列表之外的
 *  高度——底部提示行——必须一起扣掉）。 */
export function flatListMaxHeight(top: number, reserved = 0): number {
  if (typeof window === 'undefined') return FLAT_LIST_MAX_HEIGHT
  const available = Math.round(top) - FLAT_GAP - 8 - reserved
  return Math.max(120, Math.min(FLAT_LIST_MAX_HEIGHT, available))
}

/** 底部提示行的高度预留（按渲染结果上取整）。 */
export const FLAT_FOOTER_RESERVE = 40

/** 面板贴输入框上沿时的纵向位置：底边 = 输入框顶边上方 FLAT_GAP（规则 01）。 */
export function flatBottomAbove(top: number): number {
  if (typeof window === 'undefined') return FLAT_GAP
  return Math.max(8, window.innerHeight - Math.round(top) + FLAT_GAP)
}

/** 面板左缘对齐输入框左缘，整体不出视口（规则 01）。 */
export function flatLeftAligned(left: number, width: number): number {
  if (typeof window === 'undefined') return Math.round(left)
  const margin = 8
  const max = Math.max(margin, window.innerWidth - width - margin)
  return Math.min(Math.max(Math.round(left), margin), max)
}
