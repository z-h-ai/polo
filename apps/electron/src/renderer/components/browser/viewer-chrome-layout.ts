/**
 * POO-585 (plan §2.3) — the second chrome row's BREAKPOINT LADDER, pure.
 *
 * The host measures the row width, then walks the yield stages (让位顺序)
 * 0→5 and takes the FIRST stage whose controls cluster fits the budget.
 * All nominal widths are px at the 15px root font; they come from the
 * workbench-signed d8-{240,300,400} 定案图 and §2.3's table — do not tune
 * them per-viewer here (viewers keep their own thresholds ONLY for their
 * self-headered mode, which this module never sees).
 *
 * End states the ladder must reproduce (§2.3, all with a labeled outline
 * toggle + page nav + zoom caps):
 * - 240 → [‹1›][−+][⋯]        (stage 5: pill no total, zoom mini, toggles gone)
 * - 300 → [‹1›][− 45%⌄+][⋯]   (stage 4: zoom compact, toggles/save gone)
 * - 400 → 项目… [目录][‹1/8›][− 适合宽度⌄+][⋯] (stage 0: everything full, source shown)
 * - 430 + marker → [助 3][目录][‹1/8›][− 适合宽度⌄+][⋯] (stage 1: marker badge+number,
 *   source yields — its leftover drops below the 28px floor; plan §7 keeps the
 *   marker clickable even at the narrowest tier)
 */

import type { ViewerChromeCapabilities, ViewerChromeLayout } from '@polo-ai/ui'

/** Row inline width = pane width − both side insets (px-1.5 ×2 at 15px root). */
const ROW_INLINE_INSET = 11.25
/** The row-end 「⋯」 icon button box (h-7 w-6 ⇒ 22.5px at 15px root). */
const MORE_WIDTH = 22.5
/** gap-1 — inside the controls cluster AND between the cluster and 「⋯」. */
const GAP = 3.75

/** 助手改动标记: full = badge + number + label, compact = badge + number (still clickable). */
const MARKER_FULL = 118
const MARKER_COMPACT = 38
/** 合并缩放: full = − 适合宽度⌄+, compact = − 45%⌄+, mini = −+. */
const ZOOM_FULL = 138.5
const ZOOM_COMPACT = 110.5
const ZOOM_MINI = 53.5
/** 页码胶囊: with 「/ N」 total, without. */
const PILL_FULL = 118
const PILL_NO_TOTAL = 90
/** Outline/TOC toggle: icon-only vs labeled chip. */
const TOGGLE_ICON = 26.25
const TOGGLE_LABELED = 66.4
/** 编辑开关 (WYSIWYG/source): full labeled vs icon-only. */
const EDIT_TOGGLE_FULL = 121
const EDIT_TOGGLE_ICON = 50
/** 编辑状态芯片: save chip, sync chip (compact form from stage 3). */
const SAVE_CHIP = 40
const SYNC_CHIP_FULL = 110
const SYNC_CHIP_COMPACT = 70

/** 来源灰字 shows only with real room: pane at least this wide AND this much leftover. */
const SOURCE_MIN_WIDTH = 340
const SOURCE_MIN_LEFTOVER = 28

export type ViewerChromeStage = 0 | 1 | 2 | 3 | 4 | 5

/**
 * The yield stages (§2.3): 0 全量 → 1 标记标签→徽标+数字 → 2 页码去总数 →
 * 3 缩放→紧凑 (sync chip compact too) → 4 开关隐藏/编辑开关仅图标/保存芯片
 * 隐藏 → 5 缩放→迷你.
 */
export function clusterWidthAtStage(stage: ViewerChromeStage, caps: ViewerChromeCapabilities): number {
  const items: number[] = []
  if (caps.marker) items.push(stage >= 1 ? MARKER_COMPACT : MARKER_FULL)
  if (stage < 4 && caps.toggleCount > 0) {
    for (let index = 0; index < caps.toggleCount; index += 1) items.push(caps.toggleLabeled ? TOGGLE_LABELED : TOGGLE_ICON)
  }
  if (caps.editToggle) items.push(stage >= 4 ? EDIT_TOGGLE_ICON : EDIT_TOGGLE_FULL)
  if (caps.pageNav) items.push(stage >= 2 ? PILL_NO_TOTAL : PILL_FULL)
  if (caps.zoom) items.push(stage >= 5 ? ZOOM_MINI : stage >= 3 ? ZOOM_COMPACT : ZOOM_FULL)
  if (caps.editChips) {
    if (stage < 4) items.push(SAVE_CHIP)
    items.push(stage >= 3 ? SYNC_CHIP_COMPACT : SYNC_CHIP_FULL)
  }
  const sum = items.reduce((total, item) => total + item, 0)
  return items.length > 0 ? sum + GAP * (items.length - 1) : 0
}

/** The controls cluster's budget: row inline width minus 「⋯」 and its gap. */
export function controlsBudgetForWidth(width: number): number {
  return width - ROW_INLINE_INSET - MORE_WIDTH - GAP
}

/**
 * First stage whose cluster fits the budget; stage 5 is the floor (best
 * effort — the cluster may still overflow a pathologically narrow pane).
 */
export function resolveViewerChromeStage(width: number, caps: ViewerChromeCapabilities): ViewerChromeStage {
  const budget = controlsBudgetForWidth(width)
  for (const stage of [0, 1, 2, 3, 4, 5] as ViewerChromeStage[]) {
    if (clusterWidthAtStage(stage, caps) <= budget) return stage
  }
  return 5
}

/** §2.3 — budget-driven layout ladder. Pure: same inputs → same layout. */
export function computeViewerChromeLayout(width: number, caps: ViewerChromeCapabilities): ViewerChromeLayout {
  const stage = resolveViewerChromeStage(width, caps)
  const leftover = controlsBudgetForWidth(width) - clusterWidthAtStage(stage, caps)
  return {
    showSource: width >= SOURCE_MIN_WIDTH && leftover >= SOURCE_MIN_LEFTOVER,
    showToggles: stage < 4,
    showPageTotal: stage < 2,
    zoomForm: stage >= 5 ? 'mini' : stage >= 3 ? 'compact' : 'full',
    markerForm: stage >= 1 ? 'compact' : 'full',
    editToggleForm: stage >= 4 ? 'icon' : 'full',
    showSaveStatus: stage < 4,
    syncChipCompact: stage >= 3,
  }
}
