/**
 * POO-585 (U12 harness) — SBH-05/06/24: the file tab's 「⋯」 menu per tab
 * kind — the GROUPED order with hairline separators (① open/OS →
 * ② project/entry → ③ history/source), items exactly the production set:
 * - project (bound): ① 用默认应用打开/在 Finder 中显示/复制路径 → ② 在文件页
 *   中显示 — 「保存到资料库」 no longer first (the old POO-367 ruling);
 * - local: ① trio → ② 保存到资料库 → ③ 历史版本 (+ 查看源码 for rendered
 *   documents); rendered docs append 「查看源码」 LAST (the 「其余」 slot);
 * - entry: single 「查看这条事实」;
 * - unbound reference: single 「在文件页中显示」;
 * - missing: single 「复制路径」.
 * The item label copy is resolved through the page i18n (production copy is
 * the assertion target). Menu opening is a REAL mouse click on the trigger
 * (FP-22: the wrapper owns the toggle).
 *
 * Run: POO585_SCENARIOS=SBH-05 bun apps/electron/e2e/poo585-sidebar-header/run.mjs
 */
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_PDF_TOC,
  FIXTURE_PDF_60P,
  FIXTURE_HTML,
  PROJECT_ASSET_IDS,
  openFileTab,
  openProjectAsset,
  openEntryTab,
  openUnboundTab,
  waitForFileTab,
  settle,
  clickVisibleSelectorReal,
  domCount,
  pressEscape,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

const WS_FIXTURES = (ctx: Ctx, name: string) => join(ctx.workspace, 'fixtures', name)

interface MenuSnapshot {
  items: Array<{ text: string; testid: string | null }>
  separators: number
}

/** Open the ⋯ menu for real and snapshot its items + separators in order.
 * 首跑修正 (poo450 history.ts 同款): the file ⋯ menu is the SimpleDropdown
 * family — the portal is a plain `div.fixed.z-50` body child, the items carry
 * `data-simple-dropdown-item` and NO role=menuitem, so a role-based matcher
 * matches nothing (首跑实测：菜单其实已打开，等 role=menu 超时). */
async function openMenuSnapshot(ctx: Ctx): Promise<MenuSnapshot> {
  ctx.check('⋯ 步骤：真实点击触发器', await clickVisibleSelectorReal(ctx, '[data-testid="browser-area-file-menu"]'), null)
  await ctx.until(async () => (await domCount(ctx, '[data-simple-dropdown-item="true"]')) >= 1, 6000)
  const snap = await ctx.js<MenuSnapshot>(`(() => {
    const first = document.querySelector('[data-simple-dropdown-item="true"]')
    const menu = first ? first.closest('div.fixed.z-50') : null
    if (!menu) return { items: [], separators: 0 }
    const items = Array.from(menu.querySelectorAll('[data-simple-dropdown-item="true"]')).map(el => {
      const inner = el.querySelector('[data-testid]')
      return { text: (el.textContent ?? '').trim(), testid: inner ? inner.getAttribute('data-testid') : null }
    })
    return { items, separators: menu.querySelectorAll('[role="separator"]').length }
  })()`)
  // Close the menu before the next leg (Esc through the harness bridge).
  await pressEscape(ctx)
  await settle(ctx, 300)
  return snap
}

/** Translate a set of i18n keys to their production labels (order-sensitive).
 * The reveal key carries the {{fileManager}} interpolation — production
 * resolves it through lib/platform (Finder on macOS, where this harness
 * runs), so the expected list interpolates with the same name. */
async function labelsFor(ctx: Ctx, keys: string[]): Promise<string[]> {
  return Promise.all(keys.map(key => ctx.js<string>(
    `window.__harness.t(${JSON.stringify(key)}, ${JSON.stringify(key === 'browserArea.file.revealInFolder' ? { fileManager: 'Finder' } : {})})`,
  )))
}

export const MENUS_PROJECT_LOCAL_ENTRY: Scenario = {
  id: 'SBH-05',
  title: '项目/本机/渲染文档「更多」菜单：分组顺序、分隔线、条目与现状合集一致不增不减',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    // ── SBH-05: 项目文件（已绑定）菜单 = ① OS 三件 → ② 在文件页中显示 ─────
    await openProjectAsset(ctx, PROJECT_ASSET_IDS.toc)
    await waitForFileTab(ctx, FIXTURE_PDF_TOC)
    await settle(ctx, 1000)
    const wantProject = await labelsFor(ctx, [
      'browserArea.file.openWithDefaultApp',
      'browserArea.file.revealInFolder',
      'browserArea.file.copyPath',
      'browserArea.file.showInFilesPage',
    ])
    const projectMenu = await openMenuSnapshot(ctx)
    ctx.check('SBH-05: 项目菜单条目 = 现状合集（4 项，不增不减）', projectMenu.items.length === 4, projectMenu)
    ctx.check('SBH-05: 项目菜单文字顺序 = 打开类在最前', projectMenu.items.map(i => i.text).join('|') === wantProject.join('|'), { got: projectMenu.items.map(i => i.text), want: wantProject })
    ctx.check('SBH-05: 项目菜单分隔线 = 1（两组）', projectMenu.separators === 1, projectMenu)
    ctx.check('SBH-05: 「保存到资料库」不再占据首项（甚至不在项目菜单）', !projectMenu.items.some(i => i.testid === 'browser-area-file-menu-upload-to-project'), projectMenu.items)
    await ctx.capture('SBH-05-project-menu')

    // ── SBH-06: 本机文件菜单 = ① OS 三件 → ② 保存到资料库 → ③ 历史版本 ────
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_PDF_60P))
    await waitForFileTab(ctx, FIXTURE_PDF_60P)
    await settle(ctx, 1000)
    const wantLocal = await labelsFor(ctx, [
      'browserArea.file.openWithDefaultApp',
      'browserArea.file.revealInFolder',
      'browserArea.file.copyPath',
      'projectContext.saveToProject.entryMenu',
      'fileEditor.history.title',
    ])
    const localMenu = await openMenuSnapshot(ctx)
    ctx.check('SBH-06: 本机菜单条目 = 现状合集（5 项）', localMenu.items.length === 5, localMenu)
    ctx.check('SBH-06: 本机菜单顺序 = 分组定义', localMenu.items.map(i => i.text).join('|') === wantLocal.join('|'), { got: localMenu.items.map(i => i.text), want: wantLocal })
    ctx.check('SBH-06: 本机菜单分隔线 = 2（三组）', localMenu.separators === 2, localMenu)
    ctx.check('SBH-06: 上传项是保存到资料库的 testid 载体', localMenu.items[3]?.testid === 'browser-area-file-menu-upload-to-project', localMenu.items)
    await ctx.capture('SBH-06-local-menu')

    // ── SBH-06 渲染文档: 查看源码追加在「其余」组末尾 ─────────────────────
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_HTML))
    await waitForFileTab(ctx, FIXTURE_HTML)
    await settle(ctx, 1000)
    const wantHtml = await labelsFor(ctx, [
      'browserArea.file.openWithDefaultApp',
      'browserArea.file.revealInFolder',
      'browserArea.file.copyPath',
      'projectContext.saveToProject.entryMenu',
      'fileEditor.history.title',
      'browserPane.sidebar.viewSource',
    ])
    const htmlMenu = await openMenuSnapshot(ctx)
    ctx.check('SBH-06: 渲染文档菜单条目 = 6 项（+查看源码）', htmlMenu.items.length === 6, htmlMenu)
    ctx.check('SBH-06: 查看源码在最后', htmlMenu.items.map(i => i.text).join('|') === wantHtml.join('|'), { got: htmlMenu.items.map(i => i.text), want: wantHtml })
    ctx.check('SBH-06: 渲染文档菜单分隔线 = 2', htmlMenu.separators === 2, htmlMenu)
    await ctx.capture('SBH-06-html-menu')
  },
}

export const MENUS_UNBOUND_MISSING: Scenario = {
  id: 'SBH-24',
  title: '未绑定引用「更多」只有「在文件页中显示」；missing 只有「复制路径」；条目只有「查看这条事实」',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    // ── 未绑定引用: 单项「在文件页中显示」 ────────────────────────────────
    await openUnboundTab(ctx)
    await settle(ctx, 1200)
    const wantShow = await ctx.js<string>(`window.__harness.t('browserArea.file.showInFilesPage')`)
    const unboundMenu = await openMenuSnapshot(ctx)
    ctx.check('SBH-24: 未绑定菜单 = 单项「在文件页中显示」', unboundMenu.items.length === 1 && unboundMenu.items[0]!.text === wantShow, { got: unboundMenu.items.map(i => i.text), wantShow })
    ctx.check('SBH-24: 未绑定菜单无分隔线', unboundMenu.separators === 0, unboundMenu)
    await ctx.capture('SBH-24-unbound-menu')

    // ── missing: 单项「复制路径」 ─────────────────────────────────────────
    await openFileTab(ctx, join(ctx.workspace, 'fixtures', 'missing-夹具-已删除.pdf'))
    await settle(ctx, 1200)
    const wantCopy = await ctx.js<string>(`window.__harness.t('browserArea.file.copyPath')`)
    const missingMenu = await openMenuSnapshot(ctx)
    ctx.check('SBH-24: missing 菜单 = 单项「复制路径」', missingMenu.items.length === 1 && missingMenu.items[0]!.text === wantCopy, { got: missingMenu.items.map(i => i.text), wantCopy })
    await ctx.capture('SBH-24-missing-menu')

    // ── 条目: 单项「查看这条事实」 ────────────────────────────────────────
    await openEntryTab(ctx, 'fe-585-baseline', '编辑器验收口径')
    await waitForFileTab(ctx, '编辑器验收口径')
    await settle(ctx, 1000)
    const wantFact = await ctx.js<string>(`window.__harness.t('browserArea.file.viewFactEntry')`)
    const entryMenu = await openMenuSnapshot(ctx)
    ctx.check('SBH-24: 条目菜单 = 单项「查看这条事实」', entryMenu.items.length === 1 && entryMenu.items[0]!.text === wantFact, { got: entryMenu.items.map(i => i.text), wantFact })
    await ctx.capture('SBH-24-entry-menu')
    void FIXTURE_PDF_TOC
  },
}
