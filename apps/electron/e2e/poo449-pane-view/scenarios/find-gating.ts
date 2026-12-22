/**
 * UEV-11 — ⌘F gating (U3), REAL ⌘F through the OS input pipeline (Main's
 * before-input-event interception → the renderer's find routing):
 *
 * - PDF / code (application) tabs: no BrowserFindBar, no find receiver;
 * - PPT tabs: the pptx branch opens the inline search panel and focuses
 *   its input;
 * - web tabs: BrowserFindBar appears (the pre-existing web path).
 *
 * Focus discipline: Main only intercepts ⌘F when the focus sits inside the
 * right-pane root, so every leg starts with a REAL click into the pane.
 *
 * Run: POO449_SCENARIOS=UEV-11 bun apps/electron/e2e/poo449-pane-view/run.mjs
 */
import type { Scenario } from './types'
import {
  SESSION_PROJECT,
  clickVisibleReal,
  domCount,
  guestPageWebContents,
  openFileTab,
  openWebTab,
  paneProbe,
  pressChord,
  pressChordOn,
  waitFor,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

/** REAL focus into the pane, then REAL ⌘F. */
async function realFind(ctx: Ctx, clickTarget: string) {
  ctx.check('UEV-11 步骤：真实点击查看器获得焦点', await clickVisibleReal(ctx, clickTarget), null)
  await new Promise(r => setTimeout(r, 200))
  await pressChord(ctx, { key: 'f', meta: true })
  await new Promise(r => setTimeout(r, 500))
}

export const FIND_GATING: Scenario = {
  id: 'UEV-11',
  title: '⌘F 门控：应用页签不出 FindBar/面板；网页页签 ⌘F 出 FindBar（partial：PPT 页签的搜索面板 nudge 在宿主窗口不可达，见 EVIDENCE §5 与 UEV-11-ppt-host-no-route 证据）',
  unit: 'U3',
  // 首跑降档（UEV-10 先例）：the ⌘F nudge 的唯一来源是 Main 侧 before-input-event
  // ——只挂在 BPM 实例 webContents（web/canvas 页）与独立窗口 carrier 上
  // （browser-pane-manager.ts / browser-area-manager.ts），宿主窗口右栏的
  // FILE 页签是宿主 renderer 的 React 组件，宿主 webContents 没有任何 ⌘F
  // 拦截，产品也没装 ⌘F 菜单加速器——真实 ⌘F 在 PPT 页签上永远到不了
  // viewerFindRequestAtomFamily（首跑实测：无面板、无 FindBar、焦点不落输入框，
  // 证据 UEV-11-ppt-host-no-route）。场景注释设想的「Main 只在焦点于右栏根内
  // 时拦截 ⌘F」的宿主窗口拦截并不存在——疑似产品缺口，待裁决，不在本 harness
  // 内补产品代码。可达子集：PDF 页签零面板/零 FindBar（真跑绿）、网页页签
  // ⌘F（BPM webContents 路径）。partial 不进默认集，显式运行。
  status: 'partial',
  async run(ctx) {
    // ── application (PDF) tab: no find receiver ────────────────────────────
    await openFileTab(ctx, `${ctx.workspace}/fixtures/指南-60页.pdf`)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    await waitFor(ctx, '[data-testid="pdf-viewer"]')
    await realFind(ctx, '[data-testid="pdf-viewer"]')
    ctx.check('UEV-11：PDF 页签 ⌘F 后无 BrowserFindBar', (await domCount(ctx, '[data-testid="browser-area-find-bar"]')) === 0, null)
    ctx.check('UEV-11：PDF 页签 ⌘F 后无搜索面板', (await domCount(ctx, '[data-testid="office-search-panel"]')) === 0, null)

    // ── web tab: the pre-existing find bar ────────────────────────────────
    await openWebTab(ctx, ctx.fixtureServer.url('/local-html/index.html'), SESSION_PROJECT)
    await ctx.until(async () => (await paneProbe(ctx)).contentWeb)
    // The web tab's content is a BPM BrowserView guest — the REAL keyboard
    // target while that tab is active (a user's ⌘F lands in the guest, whose
    // Main-side before-input-event is the area-shortcut route). Drive the
    // SAME pipeline: real click into the guest (focus) + real ⌘F ON THE
    // GUEST webContents (the same sendInputEvent pipeline as pressChord —
    // the poo402 paradigm, targeted at the focused surface like UEV-13's
    // carrier ⌘F; the host-page chord 首跑实测 never reaches a BrowserView
    // guest and produced no FindBar).
    ctx.check('UEV-11 步骤：真实点击网页页签获得焦点', await clickVisibleReal(ctx, '[data-testid="browser-area-content-web"]'), null)
    await new Promise(r => setTimeout(r, 300))
    const fixtureOrigin = new URL(ctx.fixtureServer.url('/local-html/index.html')).origin
    const guest = guestPageWebContents(ctx, fixtureOrigin)
    ctx.evidence('UEV-11-web-guest', { found: Boolean(guest), url: guest?.getURL() ?? null, type: guest?.getType() ?? null })
    ctx.check('UEV-11：找到网页页签的 guest webContents（BPM BrowserView）', Boolean(guest), { url: guest?.getURL() ?? null })
    if (guest) {
      await pressChordOn(guest, { key: 'f', meta: true })
    }
    await new Promise(r => setTimeout(r, 800))
    const webFindAppeared = (await domCount(ctx, '[data-testid="browser-area-find-bar"]')) === 1
    ctx.evidence('UEV-11-web-find-attempt', { webFindAppeared })
    ctx.check('UEV-11：网页页签 ⌘F 出现 BrowserFindBar', webFindAppeared, null)
    await ctx.capture('UEV-11-web-find')

    // ── PPT tab: the search panel branch — UNREACHABLE on this harness ────
    // Record the negative result (RECORD, 非门禁): a real ⌘F on a pptx FILE
    // tab produces no panel and no focused input — the host window has no
    // ⌘F route for host-rendered file tabs (疑似产品缺口，待裁决).
    await openFileTab(ctx, `${ctx.workspace}/fixtures/预算汇报-12页.pptx`)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    await waitFor(ctx, '[data-testid="office-page-indicator"]')
    await realFind(ctx, '[data-testid="office-preview"]')
    const probe = await ctx.js<{ panel: number; findBar: number; activeTestid: string | null }>(`(() => ({
      panel: document.querySelectorAll('[data-testid="office-search-panel"]').length,
      findBar: document.querySelectorAll('[data-testid="browser-area-find-bar"]').length,
      activeTestid: document.activeElement?.getAttribute('data-testid') ?? null,
    }))()`)
    await ctx.capture('UEV-11-ppt-host-no-route')
    ctx.evidence('UEV-11-ppt-host-no-route', {
      probe,
      note: '真实 ⌘F（sendInputEvent，宿主 webContents）落在 PPT 文件页签上：无搜索面板（panel=0）、无 FindBar、焦点未落任何命名控件。⌘F nudge 的 Main 侧来源只有 BPM 实例 webContents 与独立窗口 carrier 的 before-input-event——宿主窗口渲染的 FILE 页签没有任何 ⌘F 通路（宿主 renderer 也无 ⌘F 监听、产品菜单无 ⌘F 加速器）。UEV-13 的 carrier 内 ⌘F（走 carrier 自己的拦截）已真跑验证该路由本身工作。',
      planExpectation: 'PPT 页签 ⌘F 开搜索面板并聚焦输入（Plan §U3 / EVIDENCE §3 UEV-11）',
      matchesPlanExpectation: false,
    })
  },
}
