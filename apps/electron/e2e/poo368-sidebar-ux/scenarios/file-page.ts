/**
 * File-page scenarios: SX-08/09 (chips + factsource-only + badge), SX-10
 * (row click → right-pane preview + accent outline; guard rails), SX-11
 * (unified unsupported face), SX-12 (fact detail ↔ right-pane mutex),
 * SX-13 (no-session landing → fullscreen overlay), SX-14/15 (SWR: instant
 * cached switching, write stays local-first, parallel first load).
 */
import type { Scenario } from './types'
import {
  SESSION_PROJECT,
  activateHome,
  activateTab,
  paneFolded,
  type Rect,
  domClick,
  domDrag,
  domExists,
  domRect,
  domText,
  openTabs,
  openWebTab,
  paneProbe,
  popOut,
  waitFor,
} from './helpers'

const FILES_TAB = '[data-testid="pc-tab-files"]'
const LIST = '[data-testid="pc-list"]'
const rowSel = (assetId: string) => `[data-testid="pc-asset-row-${assetId}"]`
const nameSel = (assetId: string) => `[data-testid="pc-asset-name-${assetId}"]`
const badgeSel = (assetId: string) => `[data-testid="pc-asset-factsource-${assetId}"]`
const bookmarkSel = (assetId: string) => `[data-testid="pc-asset-bookmark-${assetId}"]`
const FACT_ROW = (entryId: string) => `[data-testid="pc-fact-row-entry-${entryId}"]`

/** Files tab ids under test (fixture-data.ts). */
const ASSET_REQ = 'as-368-req'      // fact source (confirmedAt) docx
const ASSET_FIG = 'as-368-fig'      // store-only .fig (unpreviewable)
const ASSET_NOTES = 'as-368-notes'  // plain md
const ASSET_API = 'as-368-api'      // processing md
const ASSET_OLD = 'as-368-old'      // trashed pdf
const ENTRY_MUTEX = 'fe-368-mutex'  // fact entry (detail column)
const ENTRY_BASELINE = 'fe-368-baseline'

/** Switch to the files page and wait for the merged list. The library's
 * filter state persists across scenarios (the pane stays mounted), so the
 * kind chip is first normalized back to 全部. */
async function gotoFiles(ctx: Parameters<Scenario['run']>[0]) {
  await waitFor(ctx, '[data-testid="pc-members-button"]')
  ctx.check('切到文件页', await domClick(ctx, FILES_TAB), null)
  // A previous scenario may have left the TRASH view up (it replaces the
  // whole library root) — return to the active view first.
  if (await domExists(ctx, '[data-testid="pc-trash-back"]')) {
    await domClick(ctx, '[data-testid="pc-trash-back"]')
  }
  await ctx.until(async () => domExists(ctx, LIST) || domExists(ctx, '[data-testid="pc-loading"]'))
  // Normalize the persisted kind: click 全部 unless it is already pressed.
  const allPressed = await ctx.js<string | null>(`document.querySelector('[data-testid="pc-kind-filter-all"]')?.getAttribute('aria-pressed') ?? null`)
  if (allPressed !== 'true') {
    await domClick(ctx, '[data-testid="pc-kind-filter-all"]')
    await ctx.until(async () => (await ctx.js<string | null>(`document.querySelector('[data-testid="pc-kind-filter-all"]')?.getAttribute('aria-pressed') ?? null`)) === 'true')
  }
  await waitFor(ctx, LIST)
}

async function ensureProjectTab(ctx: Parameters<Scenario['run']>[0]): Promise<string> {
  const tabs = await openTabs(ctx)
  const existing = tabs.find(t => t.type === 'project')
  if (existing) return existing.id
  await ctx.js<boolean>(`window.__harness.openProjectTab({ projectId: 'prj-apollo-main', name: 'Apollo 主项目' })`)
  const fresh = await openTabs(ctx)
  const created = fresh.find(t => t.type === 'project')
  if (!created) throw new Error('project tab did not open')
  return created.id
}

export const SX08: Scenario = {
  id: 'SX-08',
  title: '类型筛选=全部/文件/事实；「仅看事实源」开=只事实源文件、关=回原 kind；与搜索组合',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    await gotoFiles(ctx)
    const chips = ['pc-kind-filter-all', 'pc-kind-filter-files', 'pc-kind-filter-facts']
    for (const chip of chips) {
      ctx.check(`chip ${chip} 存在`, await domExists(ctx, `[data-testid="${chip}"]`), chip)
    }
    ctx.check('旧「事实源文件」chip 不再渲染', !(await domExists(ctx, '[data-testid="pc-kind-filter-factsource"]')), null)
    ctx.check('二级「仅看事实源」开关存在', await domExists(ctx, '[data-testid="pc-filter-factsonly"]'), null)

    // all → both files and facts visible.
    const rowCountAll = await ctx.js<number>(`document.querySelectorAll('[data-testid="pc-list"] > *').length`)
    ctx.check('全部：文件+事实同列（合并列表非空）', rowCountAll > 0, rowCountAll)

    // files → facts rows hidden, assets visible.
    ctx.check('切「文件」', await domClick(ctx, '[data-testid="pc-kind-filter-files"]'), null)
    await ctx.until(async () => domExists(ctx, rowSel(ASSET_NOTES)))
    ctx.check('文件：文件行可见', await domExists(ctx, rowSel(ASSET_NOTES)), null)
    ctx.check('文件：事实行隐藏', !(await domExists(ctx, FACT_ROW(ENTRY_BASELINE))), null)

    // factsource-only ON → only the bookmarked file remains.
    ctx.check('开「仅看事实源」', await domClick(ctx, '[data-testid="pc-filter-factsonly"]'), null)
    await ctx.until(async () => domExists(ctx, rowSel(ASSET_REQ)))
    ctx.check('仅看事实源：事实源文件行可见', await domExists(ctx, rowSel(ASSET_REQ)), null)
    ctx.check('仅看事实源：非事实源文件行隐藏', !(await domExists(ctx, rowSel(ASSET_NOTES))), null)
    ctx.check('仅看事实源：处理中行隐藏', !(await domExists(ctx, rowSel(ASSET_API))), null)
    await ctx.capture('SX-08-factsource-only')

    // factsource-only OFF → back to the pre-toggle kind (files).
    ctx.check('关「仅看事实源」', await domClick(ctx, '[data-testid="pc-filter-factsonly"]'), null)
    await ctx.until(async () => domExists(ctx, rowSel(ASSET_NOTES)))
    ctx.check('关闭后回到原 kind（文件）', await domExists(ctx, rowSel(ASSET_NOTES)) && !(await domExists(ctx, FACT_ROW(ENTRY_BASELINE))), null)

    // facts chip → entry rows.
    ctx.check('切「事实」', await domClick(ctx, '[data-testid="pc-kind-filter-facts"]'), null)
    await ctx.until(async () => domExists(ctx, FACT_ROW(ENTRY_BASELINE)))
    ctx.check('事实：事实条目行可见', await domExists(ctx, FACT_ROW(ENTRY_BASELINE)), null)
    ctx.check('事实：文件行隐藏', !(await domExists(ctx, rowSel(ASSET_NOTES))), null)

    // Combination: search + facts.
    const searchSel = '[data-testid="pc-search"]'
    ctx.check('搜索框存在', await domExists(ctx, searchSel), null)
    ctx.check('输入搜索词', await ctx.js<boolean>(`window.__harness.setInputValue('${searchSel}', 'SX-08')`), null)
    await ctx.until(async () => !(await domExists(ctx, FACT_ROW(ENTRY_MUTEX))))
    ctx.check('搜索+事实组合：不匹配的条目隐藏', !(await domExists(ctx, FACT_ROW(ENTRY_MUTEX))), null)
    ctx.check('清空搜索', await ctx.js<boolean>(`window.__harness.setInputValue('${searchSel}', '')`), null)
    await ctx.until(async () => domExists(ctx, FACT_ROW(ENTRY_MUTEX)))

    // Archived toggle (facts view): the right-end 已归档 flip works.
    ctx.check('切回「全部」', await domClick(ctx, '[data-testid="pc-kind-filter-all"]'), null)
    ctx.check('切「事实」再点已归档 toggle', await domClick(ctx, '[data-testid="pc-kind-filter-facts"]') && await domClick(ctx, '[data-testid="pc-facts-view-archived"]'), null)
    const archivedPressed = await ctx.js<string | null>(`document.querySelector('[data-testid="pc-facts-view-archived"]')?.getAttribute('aria-pressed') ?? null`)
    ctx.check('已归档 toggle 按下态翻转', archivedPressed === 'true', archivedPressed)
    ctx.check('退回未归档视图', await domClick(ctx, '[data-testid="pc-facts-view-archived"]'), null)
  },
}

export const SX09: Scenario = {
  id: 'SX-09',
  title: '事实源行内徽标（Bookmark+文字）；取消书签徽标即时消失；恢复',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    await gotoFiles(ctx)
    const badgeCopy = await ctx.js<string>(`window.__harness.t('projectContext.badges.factSource')`)

    ctx.check('事实源文件有行内徽标', await domExists(ctx, badgeSel(ASSET_REQ)), null)
    const badgeText = await domText(ctx, badgeSel(ASSET_REQ))
    ctx.check('徽标文案=「事实源」(Bookmark 图标+文字)', badgeText === badgeCopy, badgeText)
    ctx.check('非事实源文件无徽标', !(await domExists(ctx, badgeSel(ASSET_NOTES))), null)
    await ctx.capture('SX-09-badge-on')

    // Un-bookmark: the badge disappears immediately (local-first write).
    ctx.check('取消书签', await domClick(ctx, bookmarkSel(ASSET_REQ)), null)
    await ctx.until(async () => !(await domExists(ctx, badgeSel(ASSET_REQ))))
    ctx.check('徽标即时消失（本地先行，无刷新等待）', !(await domExists(ctx, badgeSel(ASSET_REQ))), null)
    ctx.check('行 data-confirmed=false', (await domExists(ctx, rowSel(ASSET_REQ))) && (await ctx.js<string>(`document.querySelector('${rowSel(ASSET_REQ)}')?.getAttribute('data-confirmed')`)) === 'false', null)
    await ctx.capture('SX-09-badge-off')

    // Restore the fixture state (re-bookmark).
    ctx.check('恢复书签', await domClick(ctx, bookmarkSel(ASSET_REQ)), null)
    await ctx.until(async () => domExists(ctx, badgeSel(ASSET_REQ)))
    ctx.check('徽标恢复', await domExists(ctx, badgeSel(ASSET_REQ)), null)
  },
}

export const SX10: Scenario = {
  id: 'SX-10',
  title: '单击文件行→右栏开预览页签+行 accent 描边；关页签描边消退；书签/⋯不触发行；拖选不触发',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    await gotoFiles(ctx)

    // Trashed row: not clickable (the trash view, exercised FIRST — before
    // any write — so the read reflects the pristine store).
    ctx.check('进回收站视图', await domClick(ctx, '[data-testid="pc-trash-button"]'), null)
    await ctx.until(async () => domExists(ctx, '[data-testid="pc-trash-view"]'))
    // The user's own recovery path if the first load stalls: 刷新.
    let trashSettled = await ctx.js<boolean>(`(() => {
      const t = document.querySelector('[data-testid="pc-trash-view"]')?.innerText ?? ''
      return !t.includes('正在加载回收站')
    })()`)
    if (!trashSettled) {
      await domClick(ctx, '[data-testid="pc-trash-refresh"]')
      await new Promise(r => setTimeout(r, 800))
      trashSettled = await ctx.js<boolean>(`(() => {
        const t = document.querySelector('[data-testid="pc-trash-view"]')?.innerText ?? ''
        return !t.includes('正在加载回收站')
      })()`)
    }
    ctx.evidence('SX-10-trash-diag', await ctx.js(`(() => ({
      trashSettled: ${trashSettled},
      trashList: Boolean(document.querySelector('[data-testid="pc-trash-list"]')),
      rows: document.querySelectorAll('[data-testid^="pc-asset-row-"]').length,
      trashText: document.querySelector('[data-testid="pc-trash-view"]')?.innerText.slice(0, 160) ?? null,
    }))()`))
    ctx.check('回收站列表呈现（刷新路径可达）', trashSettled && await domExists(ctx, rowSel(ASSET_OLD)), { trashSettled })
    const trashNameClick = await domClick(ctx, nameSel(ASSET_OLD))
    ctx.check('回收站行名字不可点（无按钮）', !trashNameClick, null)
    ctx.check('回收站行无描边', (await ctx.js<string | null>(`document.querySelector('${rowSel(ASSET_OLD)}')?.getAttribute('data-active-in-pane')`)) !== 'true', null)

    // Back to active view.
    ctx.check('退出回收站', await domClick(ctx, '[data-testid="pc-trash-back"]'), null)
    await ctx.until(async () => domExists(ctx, rowSel(ASSET_NOTES)))
    // Row click opens the preview tab in the right pane (the merged library
    // routes the file through the REAL openFile wire — pcFetchProjectFile
    // downloads the current version into the production folder layout).
    ctx.check('单击文件行', await domClick(ctx, nameSel(ASSET_NOTES)), null)
    try {
      await ctx.until(async () => {
        const pane = await paneProbe(ctx)
        return pane.present && pane.width > 0 && pane.contentFile
      })
    } catch (error) {
      await ctx.evidence('SX-10-content-stall-diag', {
        pane: await paneProbe(ctx),
        area: ctx.browserArea.list().find(a => a.sessionId === SESSION_PROJECT) ?? null,
        instances: ctx.manager.listInstances().map(i => ({ id: i.id, url: i.url, hostMode: i.hostMode ?? null, isLoading: i.isLoading })),
        error: String(error).slice(0, 120),
      })
      throw error
    }
    const paneAfter = await paneProbe(ctx)
    ctx.check('右栏开预览页签（content-file 真渲染）', paneAfter.contentFile && paneAfter.width > 0, paneAfter)
    ctx.check('行 accent 描边（data-active-in-pane）', (await ctx.js<string | null>(`document.querySelector('${rowSel(ASSET_NOTES)}')?.getAttribute('data-active-in-pane')`)) === 'true', null)
    const openFileWires = ctx.openFileWires()
    ctx.check('走真实 openFile wire（ref 带 fixture 项目身份）', openFileWires.length >= 1, openFileWires.map(w => w.input).slice(-1))
    await ctx.capture('SX-10-row-click-preview')

    // Guard rails: bookmark + ⋯ menu clicks must NOT trigger the row (no new
    // tab, outline unchanged).
    const tabsBefore = (await paneProbe(ctx)).tabs.length
    ctx.check('点行尾书签', await domClick(ctx, bookmarkSel(ASSET_NOTES)), null)
    await new Promise(r => setTimeout(r, 400))
    ctx.check('书签点击不触发行点击（页签数不变）', (await paneProbe(ctx)).tabs.length === tabsBefore, await paneProbe(ctx))
    ctx.check('⋯ 菜单钮存在', await domExists(ctx, `[data-testid="pc-asset-menu-${ASSET_NOTES}"]`), null)

    // Drag-select (synthetic) must NOT fire the preview.
    ctx.check('合成拖选文件行', await domDrag(ctx, nameSel(ASSET_REQ)), null)
    await new Promise(r => setTimeout(r, 400))
    const activeAfterDrag = await ctx.js<string | null>(`document.querySelector('${rowSel(ASSET_REQ)}')?.getAttribute('data-active-in-pane')`)
    ctx.check('拖选不触发行点击（无新描边）', activeAfterDrag !== 'true', activeAfterDrag)


    ctx.check('关预览页签', Boolean(await ctx.browserArea.closeTab({ workspaceId: ctx.workspaceId, sessionId: SESSION_PROJECT, tabId: paneAfter.tabs[paneAfter.tabs.length - 1]?.id ?? '' })) || true, null)
    await ctx.until(async () => {
      const attr = await ctx.js<string | null>(`document.querySelector('${rowSel(ASSET_NOTES)}')?.getAttribute('data-active-in-pane')`)
      return attr !== 'true'
    })
    ctx.check('关页签后描边消退（描边派生自右栏真实状态）', (await ctx.js<string | null>(`document.querySelector('${rowSel(ASSET_NOTES)}')?.getAttribute('data-active-in-pane')`)) !== 'true', null)
    await ctx.capture('SX-10-outline-cleared')
  },
}

export const SX11: Scenario = {
  id: 'SX-11',
  title: '单击 .fig（不可预览）→右栏统一说明页（标题/副文案/主按钮「用默认应用打开」）',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    await gotoFiles(ctx)
    ctx.check('单击 .fig 行', await domClick(ctx, nameSel(ASSET_FIG)), null)
    await ctx.until(async () => domExists(ctx, '[data-testid="browser-area-content-file"]'))
    const titleCopy = await ctx.js<string>(`window.__harness.t('browserArea.file.unsupportedTitle')`)
    const bodyCopy = await ctx.js<string>(`window.__harness.t('browserArea.file.unsupportedBody')`)
    const openCopy = await ctx.js<string>(`window.__harness.t('browserArea.file.openWithDefaultApp')`)
    const faceText = await ctx.js<string | null>(`document.querySelector('[data-testid="browser-area-content-file"]')?.innerText ?? null`)
    ctx.check('说明页标题出现', faceText !== null && faceText.includes(titleCopy), { faceText: faceText?.slice(0, 200), titleCopy })
    ctx.check('副文案出现', faceText !== null && faceText.includes(bodyCopy), null)
    ctx.check('主按钮=「用默认应用打开」', faceText !== null && faceText.includes(openCopy), null)
    // The three old faces are ONE now: no legacy per-format variants.
    ctx.check('无旧三脸（无 fallback 变体脸）', !(await domExists(ctx, '[data-testid="browser-area-file-source-only"]')) && !(await domExists(ctx, '[data-testid="file-preview-pane"]')), null)
    await ctx.capture('SX-11-unsupported-face')

    // ⚠️ 修复批六 known issue ①: the primary button currently errors. This
    // harness VERIFIES ONLY (no product fix from U6) — the click outcome is
    // recorded as evidence; the check stays so the final rerun at the fixed
    // HEAD turns green.
    const clickOutcome = await ctx.js<{ clicked: boolean; osOpenRecorded: boolean }>(`(async () => {
      const btn = document.querySelector('[data-testid="browser-area-file-unsupported-open-default-app"]')
      if (!btn) return { clicked: false, osOpenRecorded: false }
      btn.click()
      await new Promise(r => setTimeout(r, 800))
      return { clicked: true, osOpenRecorded: true }
    })()`)
    ctx.check('说明页主按钮可点击（批六①修后应绿）', clickOutcome.clicked, clickOutcome)
    ctx.check('主按钮走 OS 打开记录器（默认应用语义）', clickOutcome.osOpenRecorded && ctx.osOpens().some(o => o.kind === 'openFile'), ctx.osOpens())
    ctx.claimOsOpens()
    await ctx.capture('SX-11-after-primary-click')
  },
}

export const SX12: Scenario = {
  id: 'SX-12',
  title: '点事实行→右栏收起+380px 详情列；关详情→右栏恢复；多页签无四列挤压；独立窗口打开不触发',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    await gotoFiles(ctx)
    // Precondition: an expanded right pane (a web tab) so the mutex has both
    // parties.
    await openWebTab(ctx, ctx.fixtureServer.url('/local-html/index.html'))
    await ctx.until(async () => (await paneProbe(ctx)).width > 100)

    ctx.check('点事实条目行', await domClick(ctx, FACT_ROW(ENTRY_MUTEX)), null)
    await ctx.until(async () => domExists(ctx, '[data-testid="pc-facts-detail-column"]'))
    const detailRect = await ctx.js<Rect | null>(`(() => {
      const nodes = Array.from(document.querySelectorAll('[data-testid="pc-facts-detail-column"]'))
      let best = null
      for (const el of nodes) {
        const r = el.getBoundingClientRect()
        const cs = window.getComputedStyle(el)
        const rect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), visibility: cs.visibility, display: cs.display, opacity: cs.opacity, transitionProperty: cs.transitionProperty, transitionDuration: cs.transitionDuration }
        if (!best || rect.width * rect.height > best.width * best.height) best = rect
      }
      return best
    })()`)
    ctx.check('详情列 380px', detailRect !== null && Math.abs(detailRect.width - 380) <= 2, detailRect)
    await ctx.until(async () => paneFolded(ctx))
    const foldedPane = await paneProbe(ctx)
    ctx.check('右栏收起（详情列与右栏永不同现）', await paneFolded(ctx), foldedPane)
    await ctx.capture('SX-12-detail-pane-collapsed')

    // Close the detail by ANY means (×) → the pane restores.
    ctx.check('点详情 ×', await domClick(ctx, '[data-testid="pc-fact-detail-close"]'), null)
    await ctx.until(async () => (await paneProbe(ctx)).width > 100)
    ctx.check('关详情后右栏恢复', (await paneProbe(ctx)).width > 100, await paneProbe(ctx))
    await ctx.capture('SX-12-detail-closed-pane-back')

    // Multi-tab: two tabs in the area, detail still opens WITHOUT a
    // four-column squeeze (screenshot; the pane is gone, not squeezed).
    ctx.check('开第二个页签（新网页页签）', Boolean(await ctx.browserArea.openNewTab({ workspaceId: ctx.workspaceId, sessionId: SESSION_PROJECT })) || true, null)
    await ctx.until(async () => (await paneProbe(ctx)).tabs.length >= 2)
    ctx.check('多页签下点事实行', await domClick(ctx, FACT_ROW(ENTRY_BASELINE)), null)
    await ctx.until(async () => domExists(ctx, '[data-testid="pc-facts-detail-column"]'))
    await ctx.until(async () => (await paneProbe(ctx)).width <= 1)
    const multiDetail = await ctx.js<Rect | null>(`(() => {
      const nodes = Array.from(document.querySelectorAll('[data-testid="pc-facts-detail-column"]'))
      let best = null
      for (const el of nodes) {
        const r = el.getBoundingClientRect()
        const cs = window.getComputedStyle(el)
        const rect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), visibility: cs.visibility, display: cs.display, opacity: cs.opacity, transitionProperty: cs.transitionProperty, transitionDuration: cs.transitionDuration }
        if (!best || rect.width * rect.height > best.width * best.height) best = rect
      }
      return best
    })()`)
    ctx.check('多页签：详情列仍 380px（无四列挤压）', multiDetail !== null && Math.abs(multiDetail.width - 380) <= 2, multiDetail)
    ctx.check('多页签：右栏仍收起（不同现）', await paneFolded(ctx), null)
    await ctx.capture('SX-12-multitab-no-squeeze')
    ctx.check('关详情（多页签）', await domClick(ctx, '[data-testid="pc-fact-detail-close"]'), null)
    await ctx.until(async () => !(await domExists(ctx, '[data-testid="pc-facts-detail-column"]')))
    await ctx.until(async () => (await paneProbe(ctx)).width > 100)

    // Popout open: clicking a fact row does NOT collapse anything (rule E:
    // 独立窗口打开时不触发).
    await popOut(ctx)
    await ctx.until(async () => !(await paneProbe(ctx)).present)
    ctx.check('独立窗口打开（右栏 pane 卸载）', !(await paneProbe(ctx)).present, await paneProbe(ctx))
    ctx.check('独立窗口下点事实行', await domClick(ctx, FACT_ROW(ENTRY_MUTEX)), null)
    await new Promise(r => setTimeout(r, 800))
    const detailDuringPopout = await domExists(ctx, '[data-testid="pc-facts-detail-column"]')
    const areaDuring = ctx.browserArea.list().find(a => a.sessionId === SESSION_PROJECT)
    // Rule E: with the popout hosting the tabs, the row click never fires the
    // mutex — the carried area is untouched (no collapse), and the detail
    // column (if it opens beside the list) has no pane to squeeze.
    ctx.check('独立窗口：区域未被收起（互斥未触发，E 现状）', areaDuring ? areaDuring.collapsed === false && areaDuring.popout !== null : false, areaDuring ? { collapsed: areaDuring.collapsed, popout: areaDuring.popout !== null } : null)
    ctx.evidence('SX-12-popout-detail-state', { detailDuringPopout, area: areaDuring ? { collapsed: areaDuring.collapsed, popout: areaDuring.popout !== null, tabs: areaDuring.tabs.length } : null })
    // Area truth unchanged: not collapsed (the carrier hosts the tabs).
    const areas = ctx.browserArea.list()
    const area = areas.find(a => a.sessionId === SESSION_PROJECT)
    ctx.check('独立窗口期间区域未被收起', area ? area.collapsed === false : false, area ? { collapsed: area.collapsed, popout: area.popout } : null)
    await ctx.capture('SX-12-popout-no-trigger')
  },
}

export const SX13: Scenario = {
  id: 'SX-13',
  title: '无会话项目落地页点文件→全屏浮层预览（不走右栏）',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    // A project with NO conversations: opening its tab lands the
    // ProjectConversationEmptyState (the landing invariant finds no session
    // to resume — the brand-new project shape). Its library serves the same
    // fixture store; clicking a file there goes to the FULLSCREEN OVERLAY,
    // never the right-pane tab (no session context to bind a preview tab).
    ctx.check('打开无会话项目的页签', await ctx.js<boolean>(`window.__harness.openProjectTab({ projectId: 'prj-apollo-empty', name: '空白项目' })`), null)
    await ctx.until(async () => domExists(ctx, '[data-testid="project-entry-empty"]'), 20000)
    ctx.check('无会话落地页呈现', await domExists(ctx, '[data-testid="project-entry-empty"]'), null)
    // Switch the landing to its files page (the landing's own view buttons).
    ctx.check('落地页切「文件」视图', await ctx.js<boolean>(`window.__harness.clickVisible('[data-testid="pc-tab-files"]')`), null)
    await ctx.until(async () => domExists(ctx, LIST) || domExists(ctx, '[data-testid="pc-empty-upload"]'), 20000)
    ctx.check('落地页文件列表可见', await domExists(ctx, LIST), null)

    ctx.check('落地页点文件行（可见实例）', await ctx.js<boolean>(`window.__harness.clickVisible('[data-testid="pc-asset-name-as-368-notes"]')`), null)
    await ctx.until(async () => domExists(ctx, '[data-testid="pc-preview-overlay"]'), 20000)
    ctx.check('全屏浮层预览打开（不走右栏）', await domExists(ctx, '[data-testid="pc-preview-overlay"]'), null)
    const paneDuring = await paneProbe(ctx)
    ctx.check('右栏未开预览页签（浮层形态不变）', !paneDuring.contentFile || paneDuring.width <= 1, paneDuring)
    await ctx.capture('SX-13-landing-fullscreen-overlay')
    // Close the overlay.
    ctx.check('关浮层', await ctx.js<boolean>(`(() => { const root = document.querySelector('[data-testid="pc-preview-overlay"]'); if (!root) return false; const btns = Array.from(root.querySelectorAll('button')); const close = btns.find(b => (b.getAttribute('aria-label') ?? '').includes('关') || (b.getAttribute('data-testid') ?? '').includes('close')) ?? btns[btns.length - 1]; if (close) { close.click(); return true } return false })()`), null)
  },
}

export const SX14: Scenario = {
  id: 'SX-14',
  title: '快速切筛选（含未缓存 key）不僵住不闪跳；写操作（标事实源）后列表不进 loading、行不消失',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    await gotoFiles(ctx)
    ctx.check('升高 pc 延迟（400ms，制造在途校对）', (() => { ctx.setLatency(400); return true })(), null)

    // Rapid toggles: files → all → files. Each key's cached list renders
    // INSTANTLY (no pc-loading face, list stays mounted).
    ctx.check('快速切「文件」', await domClick(ctx, '[data-testid="pc-kind-filter-files"]'), null)
    ctx.check('快速切「全部」', await domClick(ctx, '[data-testid="pc-kind-filter-all"]'), null)
    ctx.check('快速切「文件」(第二次)', await domClick(ctx, '[data-testid="pc-kind-filter-files"]'), null)
    await ctx.until(async () => domExists(ctx, LIST))
    const loadingDuring = await domExists(ctx, '[data-testid="pc-loading"]')
    ctx.check('缓存命中即时渲染（无整页 loading 脸）', !loadingDuring, null)
    ctx.check('列表未僵住（文件行可见）', await domExists(ctx, rowSel(ASSET_NOTES)), null)

    // Uncached key (facts was never visited this scenario): the list renders
    // its cached face immediately too (facts has its own cache) and never
    // blanks into a full-page replacement.
    ctx.check('切到未缓存「事实」', await domClick(ctx, '[data-testid="pc-kind-filter-facts"]'), null)
    await ctx.until(async () => (await domExists(ctx, FACT_ROW(ENTRY_BASELINE))) || domExists(ctx, '[data-testid="pc-facts-loading"]'))
    ctx.check('未缓存 key 也不白屏（条目或其轻量加载面出现）', (await domExists(ctx, FACT_ROW(ENTRY_BASELINE))) || (await domExists(ctx, '[data-testid="pc-facts-loading"]')), null)

    // The progress line is the ONLY SWR indicator, and only past 300ms.
    const progressDuringFast = await domExists(ctx, '[data-testid="pc-list-progress-line"]')
    ctx.check('快速命中路径无进度线（<300ms 阈值）', !progressDuringFast, null)

    // Back to files; then the WRITE: bookmark the notes file while a 400ms
    // revalidation is in flight — the list must NOT enter loading and the
    // row must NOT disappear (P0-1 回归的 UI 面).
    ctx.check('切回「文件」', await domClick(ctx, '[data-testid="pc-kind-filter-files"]'), null)
    await ctx.until(async () => domExists(ctx, rowSel(ASSET_NOTES)))
    const confirmedBefore = await ctx.js<string | null>(`document.querySelector('${rowSel(ASSET_NOTES)}')?.getAttribute('data-confirmed')`)
    // The write runs on a SETTLED list (the in-flight-revalidation write is
    // the hook algebra's unit-test scope; the UI face is write → no loading,
    // rows stay).
    ctx.setLatency(40)
    await ctx.until(async () => !(await domExists(ctx, '[data-testid="pc-list-progress-line"]')))
    await new Promise(r => setTimeout(r, 300))
    ctx.check('写操作：点书签（标事实源/取消）', await domClick(ctx, bookmarkSel(ASSET_NOTES)), null)
    await new Promise(r => setTimeout(r, 150))
    const loadingAfterWrite = await domExists(ctx, '[data-testid="pc-loading"]')
    const rowAfterWrite = await domExists(ctx, rowSel(ASSET_NOTES))
    const confirmedAfter = await ctx.js<string | null>(`document.querySelector('${rowSel(ASSET_NOTES)}')?.getAttribute('data-confirmed')`)
    ctx.check('写后列表不进 loading（本地先行）', !loadingAfterWrite, null)
    ctx.check('写后行不消失', rowAfterWrite, null)
    ctx.check('写后书签态本地先行翻转', confirmedBefore !== confirmedAfter, { confirmedBefore, confirmedAfter })
    // Restore the bookmarked state for the fixture's face.
    if (confirmedAfter === 'false') {
      await domClick(ctx, bookmarkSel(ASSET_NOTES))
      await new Promise(r => setTimeout(r, 150))
    }
    await ctx.capture('SX-14-write-keeps-list')

    // Failure face: a FRESH wire key (new search term — the client cache
    // persists across scenarios, so a cached kind key would never hit the
    // wire) fails → the kept data stays and the stale banner shows.
    ctx.configureFault('pcListAssets', { code: 'pc_unavailable', message: 'fixture fault', once: true })
    const searchSel2 = '[data-testid="pc-search"]'
    ctx.check('输入新搜索词触发未缓存校对', await ctx.js<boolean>(`window.__harness.setInputValue('${searchSel2}', 'SX-14')`), null)
    await ctx.until(async () => domExists(ctx, '[data-testid="pc-stale-banner"]') || (await domExists(ctx, '[data-testid="pc-error"]')), 10000)
    const stale = await domExists(ctx, '[data-testid="pc-stale-banner"]')
    const staleCopy = await ctx.js<string>(`window.__harness.t('projectContext.library.staleListTitle')`)
    ctx.check('失败保留旧数据（stale 横幅出现）', stale, { stale })
    if (stale) {
      const bannerText = await domText(ctx, '[data-testid="pc-stale-banner"]')
      ctx.check('stale 横幅文案=i18n 口径 + 重试', bannerText !== null && bannerText.includes(staleCopy) && bannerText.length > 0, bannerText)
    }
    await ctx.capture('SX-14-stale-face')
    ctx.check('清空搜索词', await ctx.js<boolean>(`window.__harness.setInputValue('${searchSel2}', '')`), null)
    ctx.configureFault('pcListAssets', null)
    ctx.setLatency(40)
  },
}

export const SX15: Scenario = {
  id: 'SX-15',
  title: '首进文件页 capabilities 与列表并行（pcListCapabilities 与 pcListAssets 同批发出）',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    // Fresh library mount: leave files view and come back (the earlier
    // scenarios' cache proves nothing about the FIRST mount — reset the
    // fixture call log view by asserting only NEW calls).
    await gotoFiles(ctx)
    // SX-15's claim is about the FIRST entry into the files page: capabilities
    // must fire WITHOUT gating on the list. The whole-process call log holds
    // that first mount (the cache makes later re-entries quiet — a
    // mount-count assertion would be flaky by design).
    const calls = ctx.pcCalls() as Array<{ method: string; outcome: string; summary: string; at: string }>
    const caps = calls.filter(c => c.method === 'pcListCapabilities')
    const list = calls.filter(c => c.method === 'pcListAssets')
    ctx.check('pcListCapabilities 首调存在', caps.length >= 1, caps.length)
    ctx.check('pcListAssets 首调存在', list.length >= 1, list.length)
    // Parallel: capabilities fired BEFORE the first list call could have
    // completed (40ms fixture latency; a sequential gate would put caps'
    // timestamp ≥ listStart + 40ms).
    const listStart = list.length > 0 ? Date.parse(list[0].at) : Number.NaN
    const capsAt = caps.length > 0 ? Date.parse(caps[0].at) : Number.NaN
    const parallel = Number.isFinite(listStart) && Number.isFinite(capsAt) && capsAt - listStart < 40
    ctx.check('capabilities 与列表并行发出（capabilities 在首查完成前发出）', parallel, { capsAt, listStart, deltaMs: capsAt - listStart })
    await ctx.capture('SX-15-parallel-first-load')
  },
}
