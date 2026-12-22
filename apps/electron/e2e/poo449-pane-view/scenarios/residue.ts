/**
 * U0 reproduction matrix (Plan §3 U0), REVIEW P1-4 upgrade: the five residue
 * paths are ZERO-RESIDUE GATES on the patched tree. The pre-fix baseline was
 * never captured (the U0 worker was cut off before the matrix ran — recorded
 * in EVIDENCE.md), so the 修后口径 is the contract here: after every surface
 * switch the body-layer audit MUST be empty (`ctx.check` — the run fails on
 * residue now, it is not merely recorded). The mechanical steps (layer
 * opened, chord landed, surface switched) stay hard-asserted as before, and
 * the full bodyLayers() digests stay in the evidence JSON.
 *
 * Path map (修后 expectation → scenario):
 * - P1  REPRO-P1  PPT 页签 ⋯菜单开着 → 真实 ⌘1     → 零残留
 * - P2a REPRO-P2A 重命名 Radix Dialog 开着 → 真实点击顶栏首页
 *        （第一次点击落在遮罩上只关对话框，第二次才切页）→ 零残留
 * - P2b REPRO-P2B 重命名开着、焦点在对话框内非输入元素 → 真实 ⌘1
 *        → 零残留（修后：owner 的 SurfaceLeaveDismiss 收掉 Dialog）
 * - P3  REPRO-P3  输入框「+」面板开着 → 真实 ⌘1     → 零残留（owner 收掉面板）
 * - P4  REPRO-P4  弹出独立窗口 → 焦点在区域外 → 真实 ⌘W → 回首页；零残留
 * - P5  REPRO-P5  文件页 AssetRow ⋯ 菜单（非受控 DropdownMenu 家族）开着 →
 *        真实 ⌘1 → 零残留（复查 P1-1/P1-4 补路径：包裹层 open 镜像 + nonce）
 *
 * NOTE (recorded deviation, see EVIDENCE.md): the plan's P2a/P2b says
 * 「项目文件页打开重命名」— the files page itself has NO rename entry on
 * this baseline (the library rows offer no rename). The equivalent Radix
 * Dialog that IS reachable from the project surface (same AppShell subtree,
 * same portal-to-body family, registered in ModalContext) is the session
 * RenameDialog (重命名会话), opened through the session row ⋯ menu.
 */
import type { Scenario } from './types'
import {
  FIXTURE_PPTX,
  SESSION_PROJECT,
  activeElementInfo,
  activeTabId,
  activeTabType,
  bodyLayers,
  carrierClosed,
  carrierProbe,
  clickAt,
  clickSelectorReal,
  clickVisibleReal,
  domClick,
  hoverSelectorReal,
  openFileTab,
  openTabs,
  paneExpanded,
  paneProbe,
  popOut,
  popoutWindows,
  pressChord,
  settleForAudit,
  toasts,
  visibleRectOf,
  waitFor,
  waitForGone,
  waitNativeParked,
  type BodyLayerRecord,
  type PaneProbe,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

const PROJECT_NAME = 'Apollo 主项目'

/** Ensure a project tab exists and is active (the polo surface the matrix
 * drives), on the fixture project session. */
async function ensureProjectSurface(ctx: Ctx): Promise<string> {
  const tabs = await openTabs(ctx)
  const existing = tabs.find(t => t.type === 'project')
  if (!existing) {
    await ctx.js<boolean>(`window.__harness.openProjectTab({ projectId: 'prj-apollo-main', name: ${JSON.stringify(PROJECT_NAME)} })`)
  }
  const tabsNow = await openTabs(ctx)
  const projectTab = tabsNow.find(t => t.type === 'project')
  if (!projectTab) throw new Error('project tab did not open')
  if (await activeTabId(ctx) !== projectTab.id) {
    await ctx.js<boolean>(`window.__harness.activateTab(${JSON.stringify(projectTab.id)})`)
  }
  await ctx.js<boolean>(`window.__harness.gotoSession(${JSON.stringify(SESSION_PROJECT)})`)
  await ctx.until(async () => (await activeTabType(ctx)) === 'project')
  await waitFor(ctx, '[data-testid="chat-input"], [data-testid="pc-members-button"]')
  return projectTab.id
}

/** Snapshot the 「离开前」 state the later units must restore (pane width,
 * tab list, active tab facts). */
async function surfaceSnapshot(ctx: Ctx, label: string) {
  const pane = await paneProbe(ctx)
  return {
    label,
    pane: {
      present: pane.present,
      width: pane.width,
      visibility: pane.visibility,
      tabStripPresent: pane.tabStripPresent,
      contentFile: pane.contentFile,
      contentWeb: pane.contentWeb,
      tabs: pane.tabs,
    },
    activeTabType: await activeTabType(ctx),
    bodyLayers: await bodyLayers(ctx),
  }
}

/** The session-row ⋯ reveal + the Radix DropdownMenu + the RenameDialog.
 * REAL input only: hover the row, click the ⋯ trigger, click 重命名. */
async function openRenameDialog(ctx: Ctx): Promise<void> {
  const rowSel = `[data-session-id="${SESSION_PROJECT}"]`
  const hovered = await hoverSelectorReal(ctx, rowSel)
  if (!hovered) throw new Error(`session row ${rowSel} not found for real hover`)
  await new Promise(r => setTimeout(r, 250))
  // The ⋯ affordance is the DropdownMenuTrigger child of the row's
  // [data-touch-reveal] container (entity-row.tsx).
  const triggerSel = `${rowSel} [data-touch-reveal="true"] > div`
  const clicked = await clickSelectorReal(ctx, triggerSel)
  if (!clicked) {
    // Some builds render the trigger as a button (compact variant); retry
    // against any clickable child of the reveal container.
    const fallback = await clickSelectorReal(ctx, `${rowSel} [data-touch-reveal="true"] > *`)
    if (!fallback) throw new Error('session-row ⋯ trigger not clickable (real click)')
  }
  // The Radix menu portals to body; the rename item is the menuitem labeled
  // 重命名 (production copy via common.rename).
  const renameItemSel = '[role="menuitem"]'
  await ctx.until(async () => {
    const items = await ctx.js<Array<string>>(`Array.from(document.querySelectorAll('[role="menuitem"]')).map(el => (el.textContent ?? '').trim())`)
    return items.some(text => text.includes('重命名'))
  }, 8000)
  // Click the menu item whose label is exactly the rename entry.
  const clickedRename = await ctx.js<{ x: number; y: number } | null>(`(() => {
    const items = Array.from(document.querySelectorAll('[role="menuitem"]'))
    const el = items.find(n => (n.textContent ?? '').trim().includes('重命名'))
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (!clickedRename) throw new Error('重命名 menu item vanished before the real click')
  await clickAt(ctx, clickedRename.x, clickedRename.y)
  // handleRenameClick opens the dialog on the NEXT animation frame.
  await waitFor(ctx, '[role="dialog"] input', 8000)
  await new Promise(r => setTimeout(r, 300))
}

/** Best-effort post-records cleanup: real Esc until the body layer
 * allowlist is clean again (the next scenario's reset only handles the
 * settings overlays). */
async function cleanupBodyLayers(ctx: Ctx, label: string): Promise<void> {
  for (let i = 0; i < 4; i++) {
    if ((await bodyLayers(ctx)).length === 0) return
    await pressChord(ctx, { key: 'Escape' })
    await new Promise(r => setTimeout(r, 350))
    // Radix DropdownMenu/Dialog close on Esc; SimpleDropdown too.
  }
  const leftover = await bodyLayers(ctx)
  if (leftover.length > 0) {
    console.warn(`  [cleanup:${label}] body layers still present after Esc ×4: ${JSON.stringify(leftover.slice(0, 3))}`)
  }
}

/** Summarize body layers for the evidence table (full records stay in the
 * evidence JSON; the console/table gets a compact digest). Defensive: the
 * BODY_POINTER_EVENTS_NONE synthetic row carries only {tag, className,
 * state}. */
const digestLayers = (layers: BodyLayerRecord[]) => layers.map(l => ({
  tag: l.tag,
  role: l.role ?? null,
  testid: l.testid ?? null,
  cls: String(l.className ?? '').slice(0, 60),
  state: l.dataState ?? l.state ?? null,
  z: l.zIndex,
  rect: l.rect ?? null,
  visible: l.visible,
  text: String(l.text ?? '').slice(0, 40),
}))

/* ── P1: PPT 页签 ⋯ 菜单开着 → 真实 ⌘1 ─────────────────────────────────── */

export const REPRO_P1: Scenario = {
  id: 'REPRO-P1',
  title: 'U0-P1 PPT 页签：⋯菜单开着 → 真实 ⌘1（修后口径：零残留）',
  unit: 'U0-REPRO',
  status: 'implemented',
  async run(ctx) {
    const workspacePath = `${ctx.workspace}/fixtures/${FIXTURE_PPTX}`
    await ensureProjectSurface(ctx)

    // The pane mounts with the AREA's first tab — assert expansion AFTER the
    // file tab opens (at scenario start there is no tab, so the pane is
    // legitimately absent).
    await openFileTab(ctx, workspacePath)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    await waitFor(ctx, '[data-testid="browser-area-file-menu"]')
    ctx.check('P1 前置：右栏展开（页签打开后）', await paneExpanded(ctx), (await paneProbe(ctx)).tabs)
    const before = await surfaceSnapshot(ctx, '离开前（项目面，页签未开菜单）')
    // Let the office viewer + chrome fully settle before opening the menu.
    await new Promise(r => setTimeout(r, 1500))
    const withTab = await surfaceSnapshot(ctx, 'pptx 页签打开后')

    const menuClicked = await clickSelectorReal(ctx, '[data-testid="browser-area-file-menu"]')
    ctx.check('P1 步骤：真实点击页签 ⋯ 菜单', menuClicked, null)
    // The SimpleDropdown portal lands on body; the trigger flips aria-expanded.
    await ctx.until(async () => {
      const expanded = await ctx.js<string | null>(`document.querySelector('[data-testid="browser-area-file-menu"]')?.getAttribute('aria-expanded') ?? null`)
      return expanded === 'true'
    }, 8000)
    await new Promise(r => setTimeout(r, 400))
    const menuOpenLayers = await bodyLayers(ctx)
    const menuOpen = menuOpenLayers.some(l => l.className.includes('z-50') || (l.text.length > 0 && l.visible))
    ctx.check('P1 步骤：菜单在 body 层打开（探针可见）', menuOpen, digestLayers(menuOpenLayers))
    const menuOpenSnapshot = await surfaceSnapshot(ctx, '⋯ 菜单开着（⌘1 前）')
    await ctx.capture('REPRO-P1-menu-open')

    await pressChord(ctx, { key: '1', meta: true })
    await ctx.until(async () => (await activeTabType(ctx)) === 'home', 10000)
    await waitNativeParked(ctx)
    await settleForAudit(ctx)
    const after = await surfaceSnapshot(ctx, '真实 ⌘1 切首页后（settle 600ms）')
    await ctx.capture('REPRO-P1-after-cmd1')

    const residue = after.bodyLayers
    console.log(`  [P1 RESULT] bodyLayers after ⌘1: ${residue.length} layer(s) — 修后口径 零残留: ${residue.length === 0 ? '达标' : 'FAIL'}`)
    if (residue.length > 0) console.log(`  [P1 RESIDUE] ${JSON.stringify(digestLayers(residue))}`)

    ctx.evidence('REPRO-P1', {
      windowSize: ctx.host.getSize(),
      viewport: await ctx.js<[number, number]>('[window.innerWidth, window.innerHeight]'),
      fixture: workspacePath,
      planExpectation: '零残留（BrowserAreaChrome 整体卸载，SimpleDropdown portal 随之移除；非受控菜单家族已登记）',
      before,
      withTab,
      menuOpenSnapshot: { ...menuOpenSnapshot, layersDigest: digestLayers(menuOpenLayers) },
      after,
      afterLayersDigest: digestLayers(residue),
      zeroResidue: residue.length === 0,
      timings: { settleAfterSwitchMs: 600, menuOpenWaitMs: 400 },
    })

    ctx.check('P1 步骤：⌘1 落地（首页激活）', (await activeTabType(ctx)) === 'home', null)
    // Review P1-4: the zero-residue GATE (was: recorded-only).
    ctx.check('P1 零残留：⌘1 切首页后 body 层为空', residue.length === 0, digestLayers(residue))
    await cleanupBodyLayers(ctx, 'P1')
  },
}

/* ── P2a: 重命名 Dialog 开着 → 真实点击顶栏首页 ─────────────────────────── */

export const REPRO_P2A: Scenario = {
  id: 'REPRO-P2A',
  title: 'U0-P2a 重命名 Radix Dialog：真实点击顶栏首页（第一次点击只关对话框，第二次切页；修后口径：零残留）',
  unit: 'U0-REPRO',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectSurface(ctx)
    const before = await surfaceSnapshot(ctx, '离开前（项目面）')

    await openRenameDialog(ctx)
    ctx.check('P2a 步骤：重命名 Radix Dialog 打开（真实键鼠链）', await domDialogOpen(ctx), null)
    await new Promise(r => setTimeout(r, 400))
    const dialogSnapshot = await surfaceSnapshot(ctx, '重命名对话框开着')
    await ctx.capture('REPRO-P2A-dialog-open')

    // First REAL click on the top bar home entry — the Radix overlay
    // (--z-modal: 200) sits above the TopBar (--z-panel: 50), so the click
    // should land on the overlay and merely dismiss the dialog.
    const firstClick = await clickSelectorReal(ctx, '[data-testid="topbar-home-tab"]')
    ctx.check('P2a 步骤：第一次真实点击顶栏首页', firstClick, null)
    await new Promise(r => setTimeout(r, 700))
    const typeAfterFirst = await activeTabType(ctx)
    const dialogGoneAfterFirst = !(await domDialogOpen(ctx))
    const afterFirstLayers = await bodyLayers(ctx)
    await ctx.capture('REPRO-P2A-after-first-click')

    // Second REAL click — with the dialog (and its overlay) gone this one
    // reaches the actual home button.
    const secondClick = await clickSelectorReal(ctx, '[data-testid="topbar-home-tab"]')
    ctx.check('P2a 步骤：第二次真实点击顶栏首页', secondClick, null)
    await ctx.until(async () => (await activeTabType(ctx)) === 'home', 10000)
    await waitNativeParked(ctx)
    await settleForAudit(ctx)
    const after = await surfaceSnapshot(ctx, '切首页后（settle 600ms）')
    await ctx.capture('REPRO-P2A-after-home')

    const residue = after.bodyLayers
    const twoClickSemantics = typeAfterFirst === 'project' && dialogGoneAfterFirst
    console.log(`  [P2a RESULT] firstClickClosedDialogOnly=${twoClickSemantics} (typeAfterFirst=${typeAfterFirst}, dialogGone=${dialogGoneAfterFirst}); residue=${residue.length} — 修后口径 零残留: ${residue.length === 0 ? '达标' : 'FAIL'}`)
    if (residue.length > 0) console.log(`  [P2a RESIDUE] ${JSON.stringify(digestLayers(residue))}`)

    ctx.evidence('REPRO-P2A', {
      windowSize: ctx.host.getSize(),
      viewport: await ctx.js<[number, number]>('[window.innerWidth, window.innerHeight]'),
      planExpectation: '首次真实点击落在 Radix 遮罩（z-modal:200 > TopBar z-panel:50）只关对话框不切页；第二次点击切首页；零残留',
      dialogNote: '生产代码事实：文件页无重命名入口；用项目面可达的会话 RenameDialog（同 AppShell 子树 Radix Dialog 家族）复现',
      before,
      dialogSnapshot,
      afterFirstClick: { activeTabType: typeAfterFirst, dialogGone: dialogGoneAfterFirst, layersDigest: digestLayers(afterFirstLayers), rawLayers: afterFirstLayers },
      after,
      afterLayersDigest: digestLayers(residue),
      twoClickSemantics,
      zeroResidue: residue.length === 0,
      timings: { settleAfterFirstClickMs: 700, settleAfterSwitchMs: 600 },
    })

    ctx.check('P2a 语义：第一次点击只关对话框（仍 project）', twoClickSemantics, { typeAfterFirst, dialogGoneAfterFirst })
    ctx.check('P2a 步骤：第二次点击切首页', (await activeTabType(ctx)) === 'home', null)
    // Review P1-4: the zero-residue GATE.
    ctx.check('P2a 零残留：切首页后 body 层为空', residue.length === 0, digestLayers(residue))
    await cleanupBodyLayers(ctx, 'P2a')
  },
}

async function domDialogOpen(ctx: Ctx): Promise<boolean> {
  return ctx.js<boolean>(`Boolean(document.querySelector('[role="dialog"][data-state="open"], [role="dialog"] input'))`)
}

/* ── P2b: 重命名开着、焦点移出输入框 → 真实 ⌘1 ─────────────────────────── */

export const REPRO_P2B: Scenario = {
  id: 'REPRO-P2B',
  title: 'U0-P2b 重命名开着：焦点移到对话框内非输入元素 → 真实 ⌘1（修后口径：owner 收掉对话框，零残留）',
  unit: 'U0-REPRO',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectSurface(ctx)
    const before = await surfaceSnapshot(ctx, '离开前（项目面）')

    await openRenameDialog(ctx)
    ctx.check('P2b 步骤：重命名 Radix Dialog 打开', await domDialogOpen(ctx), null)

    // Move focus OFF the auto-focused input WITHOUT closing the dialog: a
    // REAL Tab keypress (input → next tabbable inside the dialog). The
    // focus target is recorded; if Tab cannot escape the input (trap), a
    // real click on a non-interactive spot of the dialog TITLE is the
    // fallback (an inside click never dismisses a Radix dialog).
    const focusBeforeTab = await activeElementInfo(ctx)
    await pressChord(ctx, { key: 'Tab' })
    await new Promise(r => setTimeout(r, 300))
    let focusInfo = await activeElementInfo(ctx)
    let focusMethod = 'real Tab from the input'
    if (!focusInfo || focusInfo.tag === 'input' || !focusInfo.inDialog) {
      const clickedTitle = await ctx.js<{ x: number; y: number } | null>(`(() => {
        const dialog = document.querySelector('[role="dialog"]')
        if (!dialog) return null
        const h = dialog.querySelector('h2, [data-dialog-title], header')
        const target = h ?? dialog
        const r = target.getBoundingClientRect()
        return { x: Math.round(r.x + Math.min(40, r.width / 2)), y: Math.round(r.y + r.height / 2) }
      })()`)
      if (clickedTitle) {
        await clickAt(ctx, clickedTitle.x, clickedTitle.y)
        await new Promise(r => setTimeout(r, 300))
        focusInfo = await activeElementInfo(ctx)
        focusMethod = 'real click on dialog title area (Tab could not leave the input)'
      }
    }
    const focusNonEditable = Boolean(focusInfo && focusInfo.tag !== 'input' && focusInfo.inDialog)
    ctx.check('P2b 步骤：焦点在对话框内非输入元素', focusNonEditable, { focusInfo, method: focusMethod })
    const dialogSnapshot = await surfaceSnapshot(ctx, '对话框开着、焦点非输入（⌘1 前）')
    await ctx.capture('REPRO-P2B-before-cmd1')

    await pressChord(ctx, { key: '1', meta: true })
    await ctx.until(async () => (await activeTabType(ctx)) === 'home', 10000)
    await settleForAudit(ctx)
    const after = await surfaceSnapshot(ctx, '真实 ⌘1 切首页后（settle 600ms）')
    await ctx.capture('REPRO-P2B-after-cmd1')

    const residue = after.bodyLayers
    // 修后口径 (review P1-4): the pre-fix baseline recorded 残留 (the Dialog
    // portal stayed); the patched tree's owner (SurfaceLeaveDismiss) must
    // dismiss it — zero residue is now the GATE, the observed leftovers
    // (which would be a regression) stay recorded in the evidence.
    console.log(`  [P2b RESULT] residue=${residue.length} layer(s) — 修后口径 零残留: ${residue.length === 0 ? '达标' : 'FAIL'}`)
    if (residue.length > 0) console.log(`  [P2b RESIDUE] ${JSON.stringify(digestLayers(residue))}`)

    ctx.evidence('REPRO-P2B', {
      windowSize: ctx.host.getSize(),
      viewport: await ctx.js<[number, number]>('[window.innerWidth, window.innerHeight]'),
      planExpectation: '零残留（修前基线为残留：Dialog portal 在 body 且 ⌘1 放行；修后 owner 的 SurfaceLeaveDismiss 在离开 polo 面时收掉它）',
      before,
      focus: { beforeTab: focusBeforeTab, after: focusInfo, method: focusMethod, nonEditable: focusNonEditable },
      dialogSnapshot,
      after,
      afterLayersDigest: digestLayers(residue),
      rawResidue: residue,
      zeroResidue: residue.length === 0,
      timings: { settleAfterTabMs: 300, settleAfterSwitchMs: 600 },
    })

    ctx.check('P2b 步骤：⌘1 落地（首页激活）', (await activeTabType(ctx)) === 'home', null)
    // Review P1-4: the zero-residue GATE (the pre-fix behavior WAS residue).
    ctx.check('P2b 零残留：⌘1 切首页后 body 层为空（owner 收掉对话框）', residue.length === 0, digestLayers(residue))
    await cleanupBodyLayers(ctx, 'P2b')
  },
}

/* ── P3: 输入框「+」面板开着 → 真实 ⌘1 ─────────────────────────────────── */

export const REPRO_P3: Scenario = {
  id: 'REPRO-P3',
  title: 'U0-P3 输入框「+」面板开着 → 真实 ⌘1（修后口径：owner 收掉面板，零残留）',
  unit: 'U0-REPRO',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectSurface(ctx)
    const before = await surfaceSnapshot(ctx, '离开前（项目面）')

    const plusClicked = await clickVisibleReal(ctx, '[data-testid="composer-plus-button"]')
    ctx.check('P3 步骤：真实点击输入框「+」', plusClicked, null)
    await waitFor(ctx, '[data-testid="composer-plus-panel"]', 8000)
    await new Promise(r => setTimeout(r, 400))
    const panelRect = await visibleRectOf(ctx, '[data-testid="composer-plus-panel"]')
    const panelSnapshot = await surfaceSnapshot(ctx, '「+」面板开着（⌘1 前）')
    ctx.check('P3 步骤：面板在 body 层打开（ViewportPortal）', Boolean(panelRect) && panelSnapshot.bodyLayers.length > 0, { panelRect, layers: digestLayers(panelSnapshot.bodyLayers) })
    await ctx.capture('REPRO-P3-panel-open')

    await pressChord(ctx, { key: '1', meta: true })
    await ctx.until(async () => (await activeTabType(ctx)) === 'home', 10000)
    await settleForAudit(ctx)
    const after = await surfaceSnapshot(ctx, '真实 ⌘1 切首页后（settle 600ms）')
    const panelAfter = await visibleRectOf(ctx, '[data-testid="composer-plus-panel"]')
    await ctx.capture('REPRO-P3-after-cmd1')

    const residue = after.bodyLayers
    // 修后口径 (review P1-4): the panel rides the composer's open state —
    // the owner's dismiss runs onOpenChange(false) and the panel unmounts.
    console.log(`  [P3 RESULT] panelStillOpenAfterHome=${Boolean(panelAfter)}, residue=${residue.length} — 修后口径 零残留: ${residue.length === 0 ? '达标' : 'FAIL'}`)
    if (residue.length > 0) console.log(`  [P3 RESIDUE] ${JSON.stringify(digestLayers(residue))}`)

    ctx.evidence('REPRO-P3', {
      windowSize: ctx.host.getSize(),
      viewport: await ctx.js<[number, number]>('[window.innerWidth, window.innerHeight]'),
      planExpectation: '零残留（修前基线为残留：面板根 role="dialog" tabIndex={-1} 非可编辑目标 ⌘1 放行、ViewportPortal 落 body；修后 owner 关闭其 open 状态）',
      before,
      panelSnapshot: { ...panelSnapshot, panelRect },
      after,
      panelAfterHome: panelAfter,
      afterLayersDigest: digestLayers(residue),
      rawResidue: residue,
      zeroResidue: residue.length === 0,
      timings: { settleAfterSwitchMs: 600 },
    })

    ctx.check('P3 步骤：⌘1 落地（首页激活）', (await activeTabType(ctx)) === 'home', null)
    // Review P1-4: the zero-residue GATE.
    ctx.check('P3 零残留：⌘1 切首页后 body 层为空（owner 收掉面板）', residue.length === 0, digestLayers(residue))
    await cleanupBodyLayers(ctx, 'P3')
  },
}

/* ── P4: 弹出独立窗口 → 焦点在区域外 → 真实 ⌘W ─────────────────────────── */

export const REPRO_P4: Scenario = {
  id: 'REPRO-P4',
  title: 'U0-P4 弹出独立窗口：焦点在区域外 → 真实 ⌘W（预期：回首页 + 「已收回」toast；检查其余 body 层）',
  unit: 'U0-REPRO',
  status: 'implemented',
  async run(ctx) {
    const workspacePath = `${ctx.workspace}/fixtures/${FIXTURE_PPTX}`
    await ensureProjectSurface(ctx)

    await openFileTab(ctx, workspacePath)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    await new Promise(r => setTimeout(r, 1200))

    await popOut(ctx)
    await ctx.until(async () => (await carrierProbe(ctx)).row1Buttons.length >= 2, 20000)
    const carrierDuring = await carrierProbe(ctx)
    ctx.check('P4 步骤：独立窗口已弹出（carrier Row1 就绪）', !carrierDuring.closed, carrierDuring)
    await ctx.capture('REPRO-P4-popout-open')
    const before = await surfaceSnapshot(ctx, '独立窗口开着（⌘W 前）')

    // 「焦点在区域外」: focus the HOST window (the carrier owns OS focus
    // after popOut; hand it back before the real ⌘W).
    ctx.host.focus()
    await new Promise(r => setTimeout(r, 400))
    const hostFocused = ctx.host.isFocused()

    await pressChord(ctx, { key: 'w', meta: true })
    // TabShell's ⌘W branch closes the ACTIVE tab (⌘W ignores input focus
    // and runs before the modal gate only when a modal is open — none here).
    await ctx.until(async () => (await activeTabType(ctx)) === 'home', 12000)
    await waitNativeParked(ctx)
    await settleForAudit(ctx)

    const carrierAfter = await carrierProbe(ctx)
    let toastSeen = false
    let toastTexts: Array<{ text: string }> = []
    try {
      await ctx.until(async () => {
        toastTexts = await toasts(ctx)
        return toastTexts.some(t => t.text.includes('已收回'))
      }, 8000)
      toastSeen = true
    } catch {
      toastTexts = await toasts(ctx)
    }
    const after = await surfaceSnapshot(ctx, '真实 ⌘W 后（settle 600ms）')
    await ctx.capture('REPRO-P4-after-cmdW')

    const residue = after.bodyLayers
    console.log(`  [P4 RESULT] hostFocused=${hostFocused}, carrierClosed=${carrierAfter.closed}, toastSeen=${toastSeen}, residue=${residue.length} — 修后口径 零残留: ${residue.length === 0 ? '达标' : 'FAIL'}`)
    console.log(`  [P4 TOASTS] ${JSON.stringify(toastTexts)}`)
    if (residue.length > 0) console.log(`  [P4 RESIDUE] ${JSON.stringify(digestLayers(residue))}`)

    ctx.evidence('REPRO-P4', {
      windowSize: ctx.host.getSize(),
      viewport: await ctx.js<[number, number]>('[window.innerWidth, window.innerHeight]'),
      planExpectation: '回首页；零残留（toast 语义按实测记录：⌘W 只回首页、carrier 存活，「已收回」toast 出现在 carrier 真正关闭时——见 REPRO-P4-carrier-close）',
      before,
      hostFocusedBeforeCmdW: hostFocused,
      carrierDuring: carrierDuring,
      carrierAfter: carrierAfter,
      toastSeen,
      toasts: toastTexts,
      after,
      afterLayersDigest: digestLayers(residue),
      zeroResidue: residue.length === 0,
      timings: { focusWaitMs: 400, toastWaitMs: 8000, settleAfterSwitchMs: 600 },
    })

    ctx.check('P4 步骤：⌘W 落地（宿主页回首页）', (await activeTabType(ctx)) === 'home', null)
    // Review P1-4: the zero-residue GATE.
    ctx.check('P4 零残留：⌘W 回首页后 body 层为空', residue.length === 0, digestLayers(residue))

    // Baseline finding (recorded, not asserted): after ⌘W the carrier is
    // ALIVE on this tree — the toast only fires when the carrier actually
    // CLOSES. Complete the chain the way SX-07 does (carrier.close() ≈ the
    // red traffic light) and record the toast for U1's owner design.
    if (!carrierAfter.closed) {
      const carrier = popoutWindows(ctx)[0]
      if (carrier) carrier.close()
      await ctx.until(async () => (await carrierProbe(ctx)).closed, 10000)
      await waitNativeParked(ctx)
      try {
        await ctx.until(async () => {
          toastTexts = await toasts(ctx)
          return toastTexts.some(t => t.text.includes('已收回'))
        }, 8000)
        toastSeen = true
      } catch {
        toastTexts = await toasts(ctx)
      }
      const afterClose = await surfaceSnapshot(ctx, '独立窗口被关闭后（红叉同义，首页上）')
      console.log(`  [P4-续 RESULT] carrierClosed → toastSeen=${toastSeen}, residue=${afterClose.bodyLayers.length}`)
      await ctx.capture('REPRO-P4-after-carrier-close')
      ctx.evidence('REPRO-P4-carrier-close', {
        planExpectation: '⌘W 后独立窗口收回 + toast（与实测不符，实测为：⌘W 只回首页、carrier 存活；toast 出现在 carrier 关闭时）',
        toastSeen,
        toasts: toastTexts,
        afterClose,
        afterCloseLayersDigest: digestLayers(afterClose.bodyLayers),
      })
    }

    await cleanupBodyLayers(ctx, 'P4')
  },
}

/* ── P5: 文件页 AssetRow ⋯ 菜单（非受控 DropdownMenu 家族）开着 → 真实 ⌘1 ── */

/** 复查 P1-1/P1-4 补路径: the matrix had NO path that really opens the
 * UNCONTROLLED DropdownMenu family (the wrapped `@/components/ui/dropdown-menu`
 * root — mirror + key nonce) before a surface switch. The project files
 * page's AssetRow ⋯ menu is one such caller, reachable on the fixture
 * project. Real click opens it, real ⌘1 leaves the page, zero residue. */
export const REPRO_P5: Scenario = {
  id: 'REPRO-P5',
  title: 'U0-P5 文件页 AssetRow ⋯ 菜单（非受控 DropdownMenu）开着 → 真实 ⌘1（修后口径：零残留）',
  unit: 'U0-REPRO',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectSurface(ctx)
    const before = await surfaceSnapshot(ctx, '离开前（项目面）')

    // Switch to the files page (the merged library) — a navigation click; the
    // MENU open below stays a REAL click (the matrix discipline).
    ctx.check('P5 步骤：切到文件页', await domClick(ctx, '[data-testid="pc-tab-files"]'), null)
    await waitFor(ctx, '[data-testid="pc-library"]', 15000)
    await waitFor(ctx, '[data-testid="pc-asset-menu-as-449-notes"]', 15000)

    const menuClicked = await clickVisibleReal(ctx, '[data-testid="pc-asset-menu-as-449-notes"]')
    ctx.check('P5 步骤：真实点击文件行 ⋯ 菜单', menuClicked, null)
    // The Radix content portals to body; its items are role=menuitem.
    await ctx.until(async () => (await ctx.js<number>(`document.querySelectorAll('[role="menuitem"]').length`)) > 0, 8000)
    await new Promise(r => setTimeout(r, 400))
    const menuOpenLayers = await bodyLayers(ctx)
    ctx.check('P5 步骤：非受控 DropdownMenu 在 body 层打开（探针可见）', menuOpenLayers.length > 0, digestLayers(menuOpenLayers))
    const menuOpenSnapshot = await surfaceSnapshot(ctx, '⋯ 菜单开着（⌘1 前）')
    await ctx.capture('REPRO-P5-menu-open')

    await pressChord(ctx, { key: '1', meta: true })
    await ctx.until(async () => (await activeTabType(ctx)) === 'home', 10000)
    await waitNativeParked(ctx)
    await settleForAudit(ctx)
    const after = await surfaceSnapshot(ctx, '真实 ⌘1 切首页后（settle 600ms）')
    await ctx.capture('REPRO-P5-after-cmd1')

    const residue = after.bodyLayers
    console.log(`  [P5 RESULT] bodyLayers after ⌘1: ${residue.length} layer(s) — 修后口径 零残留: ${residue.length === 0 ? '达标' : 'FAIL'}`)
    if (residue.length > 0) console.log(`  [P5 RESIDUE] ${JSON.stringify(digestLayers(residue))}`)

    ctx.evidence('REPRO-P5', {
      windowSize: ctx.host.getSize(),
      viewport: await ctx.js<[number, number]>('[window.innerWidth, window.innerHeight]'),
      fixture: 'pc-asset-menu-as-449-notes（文件页 AssetRow，包裹层非受控 DropdownMenu：open 镜像 + key nonce）',
      planExpectation: '零残留（非受控家族已登记：owner 的强制关闭镜像 false 并重挂 Root，⌘1 切首页时 ChatPage 卸载/Radix portal 随之移除）',
      before,
      menuOpenSnapshot: { ...menuOpenSnapshot, layersDigest: digestLayers(menuOpenLayers) },
      after,
      afterLayersDigest: digestLayers(residue),
      zeroResidue: residue.length === 0,
      timings: { settleAfterSwitchMs: 600, menuOpenWaitMs: 400 },
    })

    ctx.check('P5 步骤：⌘1 落地（首页激活）', (await activeTabType(ctx)) === 'home', null)
    ctx.check('P5 零残留：⌘1 切首页后 body 层为空', residue.length === 0, digestLayers(residue))
    await cleanupBodyLayers(ctx, 'P5')
  },
}

export const REPRO_SCENARIOS: Scenario[] = [REPRO_P1, REPRO_P2A, REPRO_P2B, REPRO_P3, REPRO_P4, REPRO_P5]
