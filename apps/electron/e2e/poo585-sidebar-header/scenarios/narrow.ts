/**
 * POO-585 (U12 harness) — SBH-14/15: the narrow widths against the d8 定案图
 * (docs/plans/poo585-ui-alignment/shots/wb/d8-{240,300,400}.png) and the
 * assistant-change marker's yield behavior.
 *
 * Widths are driven with REAL sash keys (poo449 UEV-15 / poo450 UEE-23
 * discipline — window setSize folds the pane outright via the POO-398 yield
 * chain). End states per §2.3's ladder (all measurable in the DOM):
 * - 400 → full cluster: source label shown, 目录 chip + page pill WITH total
 *   (‹ 1 / 8 ›) + full zoom (适合宽度) — d8-400;
 * - 300 → compact: NO toggles, page pill WITHOUT total (‹ 1 ›), compact zoom
 *   (bare percent), no source — d8-300;
 * - 240 → mini: NO toggles, pill without total, MINI zoom (bare −+, no menu
 *   button), no source — d8-240;
 * - SBH-15: with 3 injected assistant-change records, the marker appears at
 *   the DEFAULT 430 width (badge + 数字, still clickable) and at 240 the
 *   marker COMPACTS to badge + bare number — never clipped anywhere.
 *
 * Run: POO585_SCENARIOS=SBH-14 bun apps/electron/e2e/poo585-sidebar-header/run.mjs
 */
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_PDF_TOC,
  PROJECT_ASSET_IDS,
  openProjectAsset,
  openFileTab,
  waitForFileTab,
  waitFor,
  settle,
  translate,
  domText,
  domCount,
  setPaneWidth,
  paneWidth,
  restorePaneWidth,
  injectChangeRecords,
  collapseSessionListByDrag,
  dragPaneToWidth,
  sessionListHandleX,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

interface Row2State {
  sourceVisible: boolean
  toggles: number
  pillHasTotal: boolean
  pillPresent: boolean
  zoomMenuButton: boolean
  zoomPresent: boolean
  marker: string | null
  markerCompact: boolean
  clipped: number
  children: number
}

const row2State = (ctx: Ctx): Promise<Row2State> =>
  ctx.js<Row2State>(`(() => {
    const row = document.querySelector('[data-testid="browser-area-nav-row"]')
    const outlet = document.querySelector('[data-testid="browser-area-row2-controls"]')
    if (!row) return { sourceVisible: false, toggles: -1, pillHasTotal: false, pillPresent: false, zoomMenuButton: false, zoomPresent: false, marker: null, markerCompact: false, clipped: -1, children: -1 }
    const rr = row.getBoundingClientRect()
    const label = document.querySelector('[data-testid="browser-area-address-readonly"]')
    const lr = label ? label.getBoundingClientRect() : null
    // The page pill is per-viewer: pdf = the page-input's nav container,
    // office = office-page-indicator (SBH-14 首跑修正: the pdf pill has NO
    // container testid of its own).
    const pill = (outlet
      ? outlet.querySelector('[data-testid="office-page-indicator"]')
        ?? (outlet.querySelector('[data-testid="pdf-page-input"]')?.parentElement ?? null)
      : null)
    const pr = pill ? pill.getBoundingClientRect() : null
    const marker = outlet ? outlet.querySelector('[data-testid="file-editor-quiet-marker"]') : null
    const markerLabel = marker ? marker.querySelector('[data-testid="file-editor-quiet-marker-label"]') : null
    let clipped = 0
    if (outlet) for (const el of Array.from(outlet.querySelectorAll('*'))) {
      const r = el.getBoundingClientRect()
      if (r.width > 0 && (r.right > rr.right + 1 || r.left < rr.left - 1)) clipped++
    }
    return {
      sourceVisible: Boolean(lr && lr.width > 4 && (label.textContent ?? '').length > 0),
      toggles: outlet ? outlet.querySelectorAll('[data-testid="office-thumbs-toggle"], [data-testid="office-search-toggle"], [data-testid="markdown-outline-toggle"], [data-testid="pdf-toc-toggle"]').length : -1,
      pillPresent: Boolean(pill && pr && pr.width > 0),
      pillHasTotal: pill
        ? (pill.textContent ?? '').includes('/') || Boolean(pill.querySelector('[data-testid="pdf-page-total"]'))
        : false,
      zoomMenuButton: Boolean(outlet && outlet.querySelector('[data-testid="viewer-zoom-menu-toggle"]')),
      zoomPresent: Boolean(outlet && outlet.querySelector('[data-testid="viewer-zoom"]')),
      marker: marker ? (markerLabel ? (markerLabel.textContent ?? '').trim() : '') : null,
      markerCompact: Boolean(marker && markerLabel && /^\\d+$/.test((markerLabel.textContent ?? '').trim())),
      clipped,
      children: outlet ? outlet.querySelectorAll('*').length : -1,
    }
  })()`)

/** The d8 widths need the workbench geometry: with the session-list column
 * visible the pane's 0.25 ratio floor is 360px at 1440 and 300/240 are
 * unreachable. Collapse the left columns (REAL drag, POO-398 rule 07), then
 * per target: size the window so the ratio floor sits below the target
 * (shell ≤ 4 × target), and REAL-drag the pane sash to the exact width. */
async function drivePaneToD8Width(ctx: Ctx, target: number): Promise<number> {
  const shell = Math.min(1440, Math.max(target + 560 + 60, target * 4))
  const size = ctx.host.getSize()
  ctx.host.setSize(shell, size[1] ?? 900)
  await settle(ctx, 700)
  const width = await dragPaneToWidth(ctx, target)
  await settle(ctx, 700)
  return width
}

export const NARROW_END_STATES: Scenario = {
  id: 'SBH-14',
  title: '400/300/240 终态对 d8 定案图：来源、页码总数、缩放形态、开关依次让位；全程无裁切',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    await openProjectAsset(ctx, PROJECT_ASSET_IDS.toc)
    await waitForFileTab(ctx, FIXTURE_PDF_TOC)
    await waitFor(ctx, '[data-testid="pdf-viewer"]')
    await settle(ctx, 2000)
    const originalSize = ctx.host.getSize()

    // 收起左侧列（真实拖拽，POO-398 rule 07）——d8 定案图的工作台几何。
    await collapseSessionListByDrag(ctx)
    await settle(ctx, 600)
    const listX = await sessionListHandleX(ctx)
    ctx.check('SBH-14: 步骤：会话列表列已收窄（手柄 <60px）', listX >= 0 && listX < 60, { listX })

    // ── 400 (d8-400): 全量（目录 chip + 1/8 + 适合宽度 + 来源灰字）──────────
    const width400 = await drivePaneToD8Width(ctx, 404)
    ctx.check('SBH-14: 400 档实际面板宽 ≈ 404±12（400 档带来源余量）', Math.abs(width400 - 404) <= 12, { width400 })
    await settle(ctx, 600)
    let s = await row2State(ctx)
    ctx.check('SBH-14@400: 来源灰字可见（可截断）', s.sourceVisible, s)
    ctx.check('SBH-14@400: 目录/缩略图等开关仍在', s.toggles >= 1, s)
    ctx.check('SBH-14@400: 页码胶囊带总数（1 / 8）', s.pillPresent && s.pillHasTotal, s)
    ctx.check('SBH-14@400: 合并缩放全量形态（有档位菜单键）', s.zoomPresent && s.zoomMenuButton, s)
    ctx.check('SBH-14@400: 无裁切', s.clipped === 0, s)
    await ctx.capture('SBH-14-width-400')

    // ── 300 (d8-300): 紧凑（开关隐藏、页码去总数、缩放紧凑、来源让位）──────
    const width300 = await drivePaneToD8Width(ctx, 300)
    ctx.check('SBH-14: 300 档实际面板宽 ≈ 300±14', Math.abs(width300 - 300) <= 14, { width300 })
    await settle(ctx, 600)
    s = await row2State(ctx)
    ctx.check('SBH-14@300: 来源灰字让位（不显示）', !s.sourceVisible, s)
    ctx.check('SBH-14@300: 开关已让位隐藏', s.toggles === 0, s)
    ctx.check('SBH-14@300: 页码胶囊去总数（‹ 1 ›）', s.pillPresent && !s.pillHasTotal, s)
    ctx.check('SBH-14@300: 缩放紧凑形态（有菜单键）', s.zoomPresent && s.zoomMenuButton, s)
    ctx.check('SBH-14@300: 无裁切', s.clipped === 0, s)
    await ctx.capture('SBH-14-width-300')

    // ── 240 (d8-240): 迷你（− +，无菜单键）───────────────────────────────
    const width240 = await drivePaneToD8Width(ctx, 240)
    ctx.check('SBH-14: 240 档实际面板宽 ≈ 240±14', Math.abs(width240 - 240) <= 14, { width240 })
    await settle(ctx, 600)
    s = await row2State(ctx)
    ctx.check('SBH-14@240: 来源灰字让位（不显示）', !s.sourceVisible, s)
    ctx.check('SBH-14@240: 开关仍隐藏', s.toggles === 0, s)
    ctx.check('SBH-14@240: 页码胶囊去总数', s.pillPresent && !s.pillHasTotal, s)
    ctx.check('SBH-14@240: 缩放迷你形态（仅 −+，菜单键消失）', s.zoomPresent && !s.zoomMenuButton, s)
    ctx.check('SBH-14@240: 无裁切', s.clipped === 0, s)
    ctx.check('SBH-14@240: 全程无换行（两行行高稳定）', await ctx.js<boolean>(`(() => {
      const rows = document.querySelectorAll('[data-testid="browser-area-tab-strip"], [data-testid="browser-area-nav-row"]')
      return Array.from(rows).every(r => Math.round(r.getBoundingClientRect().height) <= 40)
    })()`), null)
    await ctx.capture('SBH-14-width-240')

    // 收尾：还原窗口与面板宽（ratio 持久在 profile 的 localStorage）。
    ctx.host.setSize(originalSize[0] ?? 1440, originalSize[1] ?? 900)
    await settle(ctx, 800)
    await restorePaneWidth(ctx)
    void domText
  },
}

export const NARROW_MARKER_YIELD: Scenario = {
  id: 'SBH-15',
  title: '注入 3 条助手改动记录后：430 默认宽出现标记；240 最窄档压缩成徽标+数字仍可点开；不裁切',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    const path = join(ctx.workspace, 'fixtures', '大纲笔记.md')
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, '大纲笔记.md')
    await waitFor(ctx, '[data-testid="file-preview-pane"]')
    await settle(ctx, 1200)

    // 3 条助手改动记录（registry seam — poo450 的注入纪律）。
    await injectChangeRecords(ctx, path, [
      { id: 'rec-585-1', line: 3, before: '第一行管开着哪些文件与面板收起弹出，第二行管当前文件。', after: '两行分工：页签与文件工具。' },
      { id: 'rec-585-2', line: 6, before: '项目文件显示「项目资料库 · vN」，本机文件显示所在文件夹名。', after: '来源并入第二行灰字。' },
      { id: 'rec-585-3', line: 17, before: '⌘ 加号放大一档，⌘ 减号缩小一档，⌘ 0 复原。', after: '快捷键一次一档。' },
    ])
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-quiet-marker"]')) === 1, 10000)

    // ── 430（默认宽 + 目录开关）: 标记已是紧凑徽标 + 数字（方案 §7 备案的
    //    让位结果），来源灰字让位；标记仍在缩放左侧、仍可点开 ─────────────
    const width430 = await setPaneWidth(ctx, 430, 40, 24)
    ctx.check('SBH-15: 面板到达 430±24', Math.abs(width430 - 430) <= 24, { width430 })
    await settle(ctx, 600)
    let s = await row2State(ctx)
    ctx.check('SBH-15@430: 助手改动标记出现', s.marker !== null, s)
    ctx.check('SBH-15@430: compact 形态 = 徽标 + 裸数字（430 带目录开关的备案让位）', s.markerCompact && s.marker === '3', { marker: s.marker })
    ctx.check('SBH-15@430: 带标记时来源灰字让位', !s.sourceVisible, s)
    ctx.check('SBH-15@430: 标记在缩放控件左侧（DOM 序）', await ctx.js<boolean>(`(() => {
      const outlet = document.querySelector('[data-testid="browser-area-row2-controls"]')
      const marker = outlet?.querySelector('[data-testid="file-editor-quiet-marker"]')
      const zoom = outlet?.querySelector('[data-testid="viewer-zoom"]')
      if (!marker || !zoom) return false
      return marker.getBoundingClientRect().left < zoom.getBoundingClientRect().left
    })()`), null)
    ctx.check('SBH-15@430: 无裁切', s.clipped === 0, s)
    await ctx.capture('SBH-15-width-430-marker-full')

    // ── 240（最窄档）: compact 徽标 + 裸数字，仍可点开 ─────────────────────
    await collapseSessionListByDrag(ctx)
    await settle(ctx, 500)
    const listX15 = await sessionListHandleX(ctx)
    ctx.check('SBH-15: 步骤：会话列表列已收窄（手柄 <60px）', listX15 >= 0 && listX15 < 60, { listX: listX15 })
    const width240m = await drivePaneToD8Width(ctx, 240)
    ctx.check('SBH-15: 240 档实际面板宽 ≈ 240±16', Math.abs(width240m - 240) <= 16, { width240m })
    await settle(ctx, 600)
    s = await row2State(ctx)
    ctx.check('SBH-15@240: 标记仍在（裁决 4-A：最窄档压缩不消失）', s.marker !== null, s)
    ctx.check('SBH-15@240: compact 形态 = 徽标 + 裸数字', s.markerCompact && s.marker === '3', { marker: s.marker })
    ctx.check('SBH-15@240: 标记仍可点开（clickable button）', await ctx.js<boolean>(`(() => {
      const marker = document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="file-editor-quiet-marker"]')
      return Boolean(marker) && marker.tagName === 'BUTTON' && marker.getBoundingClientRect().width > 0
    })()`), null)
    ctx.check('SBH-15@240: 无裁切（图标不裁）', s.clipped === 0, s)
    await ctx.capture('SBH-15-width-240-marker-compact')

    ctx.host.setSize(1440, 900)
    await settle(ctx, 800)
    await restorePaneWidth(ctx)
    void paneWidth
    void setPaneWidth
  },
}
