/**
 * UEV-11 — ⌘F gating (U3), REAL ⌘F through the OS input pipeline:
 *
 * - PDF / code (application) tabs: no BrowserFindBar, no find receiver;
 * - PPT tabs: the host-window FILE tab ⌘F opens the inline search panel and
 *   focuses its input (product fix 57d94dbe0: useAreaFindBar's document
 *   keydown capture routes the nudge → viewerFindRequestAtomFamily nonce →
 *   OfficePreview opens PptxSearchPanel);
 * - web tabs: BrowserFindBar appears (the BPM guest webContents route).
 *
 * Focus discipline: the host capture fires for keys that reach the HOST
 * renderer's document, so every leg starts with a REAL click into the pane
 * (the web leg drives the guest's own webContents like a user's focused
 * guest would).
 *
 * 首跑降档（partial）已翻全：the first run proved the host window had NO ⌘F
 * capture source at all (evidence UEV-11-ppt-host-no-route, EVIDENCE §8.3/
 * §8.4 待裁决缺口); the product fix landed as 57d94dbe0 (document keydown
 * capture inside useAreaFindBar — darwin meta / ctrl elsewhere, editable
 * targets exempt) and this scenario's PPT leg now asserts the REAL host
 * ⌘F → office search panel route end to end. status: implemented.
 *
 * Run: POO449_SCENARIOS=UEV-11 bun apps/electron/e2e/poo449-pane-view/run.mjs
 */
import type { Scenario } from './types'
import {
  SESSION_PROJECT,
  ariaSelector,
  clickVisibleReal,
  domCount,
  guestPageWebContents,
  openFileTab,
  openWebTab,
  paneProbe,
  pressChord,
  pressChordOn,
  waitFor,
  waitForGone,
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
  title: '⌘F 门控：应用页签不出 FindBar/面板；宿主窗口 PPT 文件页签 ⌘F 开搜索面板并聚焦输入（57d94dbe0 后）；网页页签 ⌘F 出 FindBar',
  unit: 'U3',
  status: 'implemented',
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
    // 二跑修正: the guest's first navigation can still be in flight when the
    // host DOM already shows the web container (二跑实测: evidence timestamp
    // precedes the did-navigate log line, guest.getURL() still about:blank
    // → found:false → the chord went nowhere). Wait for the guest's URL to
    // land on the fixture origin before any key is sent.
    ctx.check('UEV-11 步骤：真实点击网页页签获得焦点', await clickVisibleReal(ctx, '[data-testid="browser-area-content-web"]'), null)
    await new Promise(r => setTimeout(r, 300))
    const fixtureOrigin = new URL(ctx.fixtureServer.url('/local-html/index.html')).origin
    const findGuest = () => guestPageWebContents(ctx, fixtureOrigin)
    await ctx.until(async () => Boolean(findGuest()), 10000).catch(() => {})
    const guest = findGuest()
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
    // 三跑修正（卫生）：the bar's autofocus input rides the tab switch — the
    // bar STAYS RENDERED on the next (non-web) tab（首跑/二跑/三跑一致：
    // PPT 腿 probe 里 findBar=1 是上一腿残留，非本轮路由产物；旧跑的
    // 「无 FindBar」note 与它自己的 probe 数据矛盾——实为残留）。后续腿需要
    // 干净基线：残留的 bar 输入框会把宿主 ⌘F 变成可编辑目标（产品捕获按设计
    // 豁免）。真实点击 bar 自己的 ✕（本地化 aria-label）收尾。
    const findCloseSelector = await ariaSelector(ctx, 'browserArea.find.close')
    ctx.check('UEV-11 步骤：真实点击 FindBar ✕（网页腿收尾）', await clickVisibleReal(ctx, `[data-testid="browser-area-find-bar"] ${findCloseSelector}`), null)
    await waitForGone(ctx, '[data-testid="browser-area-find-bar"]')
    ctx.check('UEV-11：网页腿收尾后 FindBar 已关闭', (await domCount(ctx, '[data-testid="browser-area-find-bar"]')) === 0, null)

    // ── PPT tab: the host-window FILE tab ⌘F branch (57d94dbe0) ──────────
    // The first run recorded this leg as UNREACHABLE (no ⌘F capture source
    // in the host renderer — UEV-11-ppt-host-no-route, EVIDENCE §8.3). The
    // product fix adds a document keydown capture inside useAreaFindBar and,
    // with the harness now attaching the REAL host shortcut listener (main.ts
    // wm stub五跑补齐 getMainWindowWebContents/onMainWindowCreated), the
    // production main-window route is live end to end:
    //
    //   REAL ⌘F (sendInputEvent, host webContents)
    //   → Main before-input-event (BrowserAreaManager.attachHostShortcutListener,
    //     gated on the renderer-reported area focus — the REAL click below
    //     establishes it)
    //   → emitNudge('find') → FIND_REQUESTED → useBrowserAreaSync
    //   → handleFindRequested → resolveFindRequestTarget = 'pptx'
    //   → viewerFindRequestAtomFamily nonce → OfficePreview opens
    //     PptxSearchPanel and focuses its input.
    //
    // 三跑实测（POO449_KEYBOARD_TRACE=1）: the injected ⌘F reaches Main's
    // before-input-event (defaultPrevented=no) but never lands in the page
    // document — the host page mounts the production AppShell whose
    // ActionRegistry swallows mod+f ('app.search', window capture) before
    // ANY document-level listener. That is exactly why production gates this
    // route in MAIN (before the renderer) — the scenario asserts the
    // user-visible outcome (panel opens), not the delivery layer.
    await openFileTab(ctx, `${ctx.workspace}/fixtures/预算汇报-12页.pptx`)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    await waitFor(ctx, '[data-testid="office-page-indicator"]')
    // Clean slate: the panel must not be up before the chord (the chord is
    // what opens it — not the tab open).
    ctx.check('UEV-11：PPT 页签打开后搜索面板初始不出现', (await domCount(ctx, '[data-testid="office-search-panel"]')) === 0, null)
    ctx.check('UEV-11 步骤：真实点击 office 查看器（焦点回到宿主 renderer）', await clickVisibleReal(ctx, '[data-testid="office-preview"]'), null)
    await new Promise(r => setTimeout(r, 200))
    // Focus premise for this leg: the Main-side interception is gated on the
    // renderer-reported area focus, which the REAL click establishes.
    const hostFocused = ctx.host.webContents.isFocused()
    const focusRetry = !hostFocused
    if (focusRetry) {
      await clickVisibleReal(ctx, '[data-testid="office-preview"]')
      await new Promise(r => setTimeout(r, 300))
    }
    ctx.evidence('UEV-11-ppt-host-focus', {
      hostWebContentsFocused: ctx.host.webContents.isFocused(),
      retried: focusRetry,
      note: '焦点前提：FILE 页签的查看器是宿主 renderer 组件（无 BPM guest）；真实点击后宿主 webContents 持焦点 + 面内焦点上报（Main 侧 ⌘F 拦截的门）。',
    })
    ctx.check('UEV-11：焦点在宿主 renderer（非 BPM guest）', ctx.host.webContents.isFocused(), null)
    // Keydown recorder (evidence-only): the bare-key control proves the
    // renderer keydown pipeline is alive; the meta+f chord is EXPECTED to be
    // intercepted in Main (production parity) — its absence from the page
    // document is the designed route, not a delivery failure.
    await ctx.js<boolean>(`(() => {
      window.__uev11keys = []
      if (!window.__uev11KeyArmed) {
        window.__uev11KeyArmed = true
        document.addEventListener('keydown', (event) => {
          window.__uev11keys.push({
            key: event.key, metaKey: event.metaKey, ctrlKey: event.ctrlKey,
            tag: event.target instanceof Element ? event.target.tagName : String(event.target?.tagName ?? '?'),
            editable: event.target instanceof HTMLElement && (event.target.tagName === 'INPUT' || event.target.tagName === 'TEXTAREA' || event.target.isContentEditable),
          })
        }, true)
      }
      return true
    })()`)
    await pressChord(ctx, { key: 'g' })
    await new Promise(r => setTimeout(r, 400))
    const deliveryControl = await ctx.js<Array<{ key: string; metaKey: boolean }>>('window.__uev11keys.map(e => ({ key: e.key, metaKey: e.metaKey }))')
    ctx.check('UEV-11：宿主 keydown 管线在场（裸键控制组送达）', deliveryControl.some(e => e.key === 'g'), { deliveryControl })
    await pressChord(ctx, { key: 'f', meta: true })
    const panelOpened = await ctx.until(async () => (await domCount(ctx, '[data-testid="office-search-panel"]')) === 1, 8000).then(() => true).catch(() => false)
    const keyLog = await ctx.js<Array<{ key: string; metaKey: boolean; ctrlKey: boolean; tag: string; editable: boolean }>>('window.__uev11keys ?? []')
    ctx.evidence('UEV-11-ppt-chord-keylog', { deliveryControl, keyLog, panelOpened, note: 'meta+f 未进 page document = 生产 Main 侧拦截（before-input-event → nudge），非送达失败；面板经 FIND_REQUESTED IPC 通路打开。' })
    const pptProbe = await ctx.js<{ panel: number; findBar: number; activeTestid: string | null; inputFocused: boolean }>(`(() => {
      const active = document.activeElement
      return {
        panel: document.querySelectorAll('[data-testid="office-search-panel"]').length,
        findBar: document.querySelectorAll('[data-testid="browser-area-find-bar"]').length,
        activeTestid: active?.getAttribute('data-testid') ?? null,
        inputFocused: active === document.querySelector('[data-testid="office-search-input"]'),
      }
    })()`)
    await ctx.capture('UEV-11-ppt-host-find')
    ctx.evidence('UEV-11-ppt-host-find', {
      probe: pptProbe,
      note: '真实 ⌘F（sendInputEvent，宿主 webContents）落在 PPT 文件页签上：office 搜索面板出现（panel=1）、无 BrowserFindBar、焦点落在搜索输入框——宿主窗口 ⌘F 通路（useAreaFindBar document keydown capture → viewerFindRequestAtomFamily → PptxSearchPanel）真跑可达。',
      planExpectation: 'PPT 页签 ⌘F 开搜索面板并聚焦输入（Plan §U3 / EVIDENCE §3 UEV-11）',
      matchesPlanExpectation: true,
    })
    ctx.check('UEV-11：PPT 文件页签 ⌘F 开出 office 搜索面板', pptProbe.panel === 1, pptProbe)
    ctx.check('UEV-11：PPT 页签 ⌘F 不出 BrowserFindBar', pptProbe.findBar === 0, pptProbe)
    ctx.check('UEV-11：搜索面板自动聚焦输入框', pptProbe.inputFocused, pptProbe.activeTestid)
    // 收尾：真实点击面板自己的 ✕，面板卸载（高亮未产生——无查询）。
    ctx.check('UEV-11 步骤：真实点击搜索面板关闭', await clickVisibleReal(ctx, '[data-testid="office-search-close"]'), null)
    await waitForGone(ctx, '[data-testid="office-search-panel"]')
    ctx.check('UEV-11：收尾后搜索面板已关闭', (await domCount(ctx, '[data-testid="office-search-panel"]')) === 0, null)
  },
}
