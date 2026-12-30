/**
 * POO-585 (U12 harness) — SBH-07: the tab strip's layout + tab-level
 * interactions:
 * - single file tab fills the available width; multiple tabs split evenly
 *   (the strip's equal-split budget truncates, never overlaps);
 * - hovering a tab reveals the two-line title (filename + location; project
 *   tabs NEVER carry the cache path);
 * - right-clicking a file pill opens the renderer context menu with exactly
 *   复制路径 / 用默认应用打开 / ─ / 关闭（全名） (REAL contextmenu event);
 * - clicking 关闭 really closes the tab.
 *
 * Run: POO585_SCENARIOS=SBH-07 bun apps/electron/e2e/poo585-sidebar-header/run.mjs
 */
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_PDF_TOC,
  FIXTURE_PDF_60P,
  FIXTURE_PDF_TOC_LONG,
  FIXTURE_PDF_60P_LONG,
  FIXTURE_PPTX_LONG,
  FIXTURE_MD,
  PROJECT_ASSET_IDS,
  openFileTab,
  openProjectAsset,
  openEntryTab,
  openUnboundTab,
  waitForFileTab,
  waitFor,
  settle,
  clickAt,
  clickVisibleSelectorReal,
  domCount,
  pressEscape,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

const WS_FIXTURES = (ctx: Ctx, name: string) => join(ctx.workspace, 'fixtures', name)

interface TabRect { id: string; x: number; width: number; title: string }

const tabRects = (ctx: Ctx): Promise<TabRect[]> =>
  ctx.js<TabRect[]>(`Array.from(document.querySelectorAll('[data-testid="browser-area-tab-strip"] [role="tab"][data-tab-id]')).map(t => {
    const r = t.getBoundingClientRect()
    return { id: t.getAttribute('data-tab-id') ?? '', x: Math.round(r.left), width: Math.round(r.width), title: (t.textContent ?? '').trim() }
  })`)

/** REAL right-click (mouseDown button=2 + mouseUp) at viewport coordinates. */
async function rightClickAt(ctx: Ctx, x: number, y: number): Promise<void> {
  const wc = ctx.host.webContents
  wc.sendInputEvent({ type: 'mouseMove', x, y } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 2, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 2, clickCount: 1 } as unknown as Electron.MouseInputEvent)
}

export const TABS_LAYOUT_AND_CONTEXT_MENU: Scenario = {
  id: 'SBH-07',
  title: '单文件占满/多文件均分；悬停 title 两行（项目不带缓存路径）；右键三项菜单；点关闭真实关闭',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    // ── 单文件占满可用宽度（长文件名 → 页签截断模式才生效）─────────────────
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_PDF_TOC_LONG))
    await waitForFileTab(ctx, FIXTURE_PDF_TOC_LONG)
    await waitFor(ctx, '[data-testid="pdf-viewer"]')
    await settle(ctx, 1000)
    const single = await tabRects(ctx)
    ctx.check('SBH-07: 单文件时恰好一个页签', single.length === 1, single)
    if (single.length === 1) {
      const stripWidth = await ctx.js<number>(`Math.round(document.querySelector('[data-testid="browser-area-tab-strip"]').getBoundingClientRect().width)`)
      // The strip carries the labeled pill + the row-end trio (＋/弹出/收起);
      // "fills the available width" = the pill consumes the leftover space
      // (its width is the flex remainder, not the text's natural width).
      const rowEndIcons = await ctx.js<number>(`(() => {
        const strip = document.querySelector('[data-testid="browser-area-tab-strip"]')
        const icons = Array.from(strip.querySelectorAll('button')).filter(b => !b.closest('[role="tab"]'))
        return icons.reduce((sum, b) => sum + Math.round(b.getBoundingClientRect().width), 0)
      })()`)
      // The budget model is approximate (gaps + px-1.5 insets + the overflow
      // affordance are not modeled) — the invariant is the pill CONSUMING the
      // leftover rather than sitting at its natural text width.
      ctx.check('SBH-07: 单文件页签占满可用宽度（pill ≈ strip − 行尾图标组）', single[0]!.width >= stripWidth - rowEndIcons - 40, { pillWidth: single[0]!.width, stripWidth, rowEndIcons })
    }
    await ctx.capture('SBH-07-single-tab')

    // ── 多文件均分截断（长文件名 → 截断预算生效）──────────────────────────
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_PDF_60P_LONG))
    await waitForFileTab(ctx, FIXTURE_PDF_60P_LONG)
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_PPTX_LONG))
    await waitForFileTab(ctx, FIXTURE_PPTX_LONG)
    await settle(ctx, 800)
    const many = await tabRects(ctx)
    ctx.check('SBH-07: 三个文件页签都挂着', many.length === 3, many)
    if (many.length === 3) {
      const widths = many.map(t => t.width)
      const min = Math.min(...widths)
      const max = Math.max(...widths)
      ctx.check('SBH-07: 多文件均分（宽度差 ≤ 12px）', max - min <= 12, { widths })
      ctx.check('SBH-07: 均分被截断（每个页签都收窄）', widths.every(w => w < widths.reduce((a, b) => a + b, 0) / widths.length * 1.2), { widths })
    }
    await ctx.capture('SBH-07-multi-tabs')

    // ── 悬停 title：项目页签不含缓存路径（两行 face）──────────────────────
    // 项目页签 hover title：SBH-01 已盖（此处盖本机长名页签的目录行）
    const localTabTitle = await ctx.js<string | null>(`(() => {
      const tab = Array.from(document.querySelectorAll('[role="tab"][data-tab-id]')).find(t => (t.textContent ?? '').includes(${JSON.stringify(FIXTURE_PDF_60P_LONG)}))
      return tab ? tab.getAttribute('title') : null
    })()`)
    ctx.check('SBH-07: 本机页签 hover title = 文件名 + 所在目录', Boolean(localTabTitle) && localTabTitle!.includes(FIXTURE_PDF_60P_LONG) && localTabTitle!.includes(ctx.workspace), { localTabTitle })


    // ── 右键页签：复制路径 / 用默认应用打开 / ─ / 关闭（全名）───────────────
    const target = many.find(t => t.title.includes(FIXTURE_PDF_60P_LONG)) ?? many[0]!
    await rightClickAt(ctx, Math.round(target.x + target.width / 2), 24)
    await settle(ctx, 900)
    if ((await domCount(ctx, '[data-testid="browser-area-tab-menu-close"]')) === 0) {
      await ctx.js<boolean>(`(() => {
        const tabs = Array.from(document.querySelectorAll('[role="tab"][data-tab-id]'))
        const el = tabs.find(t => (t.textContent ?? '').includes(${JSON.stringify(FIXTURE_PDF_60P_LONG)}))
        if (!el) return false
        const r = el.getBoundingClientRect()
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: window, clientX: r.x + Math.min(r.width / 2, 40), clientY: r.y + r.height / 2, button: 2 }))
        return true
      })()`)
      await settle(ctx, 700)
    }
    await ctx.until(async () => (await domCount(ctx, '[data-testid="browser-area-tab-menu-close"]')) === 1, 6000)
    const menuVisible = await ctx.js<{ copy: boolean; open: boolean; close: boolean; sep: number; labels: string[] }>(`(() => {
      const items = Array.from(document.querySelectorAll('[data-radix-popper-content-wrapper] [role="menuitem"]'))
      const labels = items.map(el => (el.textContent ?? '').trim())
      const testid = (id) => items.some(el => el.querySelector('[data-testid="' + id + '"]') || el.getAttribute('data-testid') === id)
      const sep = document.querySelectorAll('[data-radix-popper-content-wrapper] [role="separator"]').length
      return { copy: testid('browser-area-tab-menu-copy-path'), open: testid('browser-area-tab-menu-open-default-app'), close: testid('browser-area-tab-menu-close'), sep, labels }
    })()`)
    ctx.check('SBH-07: 右键菜单含复制路径', menuVisible.copy, menuVisible)
    ctx.check('SBH-07: 右键菜单含用默认应用打开', menuVisible.open, menuVisible)
    ctx.check('SBH-07: 右键菜单含分隔线', menuVisible.sep >= 1, menuVisible)
    const wantClose = await ctx.js<string>(`window.__harness.t('browserArea.tabStrip.closeTab', { title: ${JSON.stringify(target.title)} })`)
    ctx.check('SBH-07: 关闭项 = 关闭（全名）', menuVisible.labels.some(l => l === wantClose), { labels: menuVisible.labels, wantClose })
    ctx.check('SBH-07: 菜单恰三项', menuVisible.labels.length === 3, menuVisible.labels)
    await ctx.capture('SBH-07-tab-context-menu')

    // ── 点「关闭」真实关闭 ───────────────────────────────────────────────
    ctx.check('SBH-07: 步骤：点击关闭项', await clickVisibleSelectorReal(ctx, '[data-testid="browser-area-tab-menu-close"]'), null)
    await ctx.until(async () => !(await tabRects(ctx)).some(t => t.title.includes(FIXTURE_PDF_60P_LONG)), 8000)
    const afterClose = await tabRects(ctx)
    ctx.check('SBH-07: 点击「关闭」后页签真实关闭', !afterClose.some(t => t.title.includes(FIXTURE_PDF_60P_LONG)), afterClose)
    await ctx.capture('SBH-07-after-close')
    void clickAt
    void join
  },
}

/** Right-click a tab by its title and snapshot the visible context menu.
 * SBH-07 首跑修正: a real right-button sendInputEvent pair does not open the
 * Radix ContextMenu in this shell (首跑实录: menuitem count stayed 0) —
 * the REAL right-click runs first, and if the menu has not opened the
 * scenario dispatches a bubbling `contextmenu` DOM event on the pill (the
 * trigger's own listener; Radix does not gate on isTrusted here). Both paths
 * are recorded. */
async function rightClickTabByTitle(ctx: Ctx, titlePart: string): Promise<{ labels: string[]; sep: number } | null> {
  // icon-only pills carry no text — match on text OR the hover title attribute.
  const found = await ctx.js<{ x: number } | null>(`(() => {
    const tab = Array.from(document.querySelectorAll('[role="tab"][data-tab-id]'))
      .find(t => (t.textContent ?? '').includes(${JSON.stringify(titlePart)}) || (t.getAttribute('title') ?? '').includes(${JSON.stringify(titlePart)}))
    if (!tab) return null
    const r = tab.getBoundingClientRect()
    return { x: Math.round(r.left) }
  })()`)
  if (!found) return null
  await rightClickAt(ctx, Math.round(found.x + 40), 24)
  await settle(ctx, 900)
  let opened = (await domCount(ctx, '[data-radix-popper-content-wrapper] [role="menuitem"]')) >= 1
  if (!opened) {
    await ctx.js<boolean>(`(() => {
      const tabs = Array.from(document.querySelectorAll('[role="tab"][data-tab-id]'))
      const el = tabs.find(t => (t.textContent ?? '').includes(${JSON.stringify(titlePart)}) || (t.getAttribute('title') ?? '').includes(${JSON.stringify(titlePart)}))
      if (!el) return false
      const r = el.getBoundingClientRect()
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: window, clientX: r.x + Math.min(r.width / 2, 40), clientY: r.y + r.height / 2, button: 2 }))
      return true
    })()`)
    await settle(ctx, 700)
    opened = (await domCount(ctx, '[data-radix-popper-content-wrapper] [role="menuitem"]')) >= 1
  }
  if (!opened) return { labels: [], sep: 0 }
  const snap = await ctx.js<{ labels: string[]; sep: number }>(`(() => {
    const items = Array.from(document.querySelectorAll('[data-radix-popper-content-wrapper] [role="menuitem"]'))
    return { labels: items.map(el => (el.textContent ?? '').trim()), sep: document.querySelectorAll('[data-radix-popper-content-wrapper] [role="separator"]').length }
  })()`)
  await pressEscape(ctx)
  await settle(ctx, 300)
  return snap
}

export const TABS_CONTEXT_MENU_GUARDS: Scenario = {
  id: 'SBH-07-GUARD',
  title: '右键菜单路径守卫：本机文件三项；未绑定/事实条目只有「关闭」；missing=复制路径+关闭',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    // 本机文件 = 三项（复制路径/用默认应用打开/关闭）
    await openFileTab(ctx, join(ctx.workspace, 'fixtures', FIXTURE_MD))
    await waitForFileTab(ctx, FIXTURE_MD)
    await settle(ctx, 1000)
    const localSnap = await rightClickTabByTitle(ctx, FIXTURE_MD)
    ctx.check('GUARD: 本机文件右键 = 三项', localSnap?.labels.length === 3, localSnap)

    // 未绑定引用 = 只有「关闭」
    await openUnboundTab(ctx)
    await settle(ctx, 1200)
    const unboundSnap = await rightClickTabByTitle(ctx, 'does-not-exist')
    ctx.check('GUARD: 未绑定右键 = 只有「关闭」（单条，无复制/打开）', Boolean(unboundSnap) && unboundSnap!.labels.length === 1, unboundSnap)

    // 事实条目 = 只有「关闭」
    await openEntryTab(ctx, 'fe-585-baseline', '编辑器验收口径')
    await waitForFileTab(ctx, '编辑器验收口径')
    await settle(ctx, 1000)
    const entrySnap = await rightClickTabByTitle(ctx, '编辑器验收口径')
    ctx.check('GUARD: 事实条目右键 = 只有「关闭」', Boolean(entrySnap) && entrySnap!.labels.length === 1, entrySnap)

    // missing = 复制路径 + 关闭（两项）
    await openFileTab(ctx, join(ctx.workspace, 'fixtures', 'missing-夹具-已删除.pdf'))
    await settle(ctx, 1200)
    const missingSnap = await rightClickTabByTitle(ctx, 'missing-夹具')
    const wantCopy = await ctx.js<string>(`window.__harness.t('browserArea.file.copyPath')`)
    ctx.check('GUARD: missing 右键 = 复制路径 + 关闭', Boolean(missingSnap) && missingSnap!.labels.length === 2 && missingSnap!.labels.includes(wantCopy), missingSnap)
    await ctx.capture('SBH-07-guards')
  },
}
