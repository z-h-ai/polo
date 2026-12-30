/**
 * BROWSER-02 — 点 HTML 文件：出现文件标签页，地址栏为路径，同目录 css 生效，
 * 页面内链接可点（顶层 / 本地 iframe / srcdoc 三处一致，iframe 不变错误页）；
 * 白名单外的远程图片不加载；脚本导航 / 弹窗 / meta refresh 全部被拦；
 * 越出子树的子框架加载被取消；网页标签页加载 file: 被拒。
 *
 * 前半（文件标签页本体）经 U8a 的 harness 测试入口 `ctx.browserArea.openFile`
 * 直接开标签页；后半（对话里的文件链接分流）走宿主页的生产路径——共享的
 * lib/chat-link-routing file 分支 → `browserArea.openFile`（与 App.tsx 桌面
 * 分流同一实现）。可信点击用 CDP Input.dispatchMouseEvent（P4 的机制——
 * sendInputEvent 到不了子框架内容；isTrusted:true），脚本导航类行为由夹具页自己触发。
 *
 * U8.md「测试」：夹具 local-html（index.html + style.css + /remote/leak.png
 * 白名单外远程图片，夹具服务计数）；guest 的 CSP console error 经
 * ctx.guestConsoleErrors() 正向断言；截图留证据。白名单内 CDN 的真实联网
 * 冒烟是独立场景 SMOKE-CDN（失败不阻塞）。
 * 实现单元：U8b。
 *
 * 已知（U8a 评审，2026-12-04）： Major 1 —— 可信点击的 IPC 接收器把
 * webContents id 当实例 id 传下去，点击被主进程丢弃；Major 2 —— 子树内
 * 敏感文件（.env 等）可被 fetch / 子资源读到。两条都由 U8a 修复轮修复；
 * 在修复合入前，本场景的 C1–C4（可信点击）与 D5（敏感文件）check 会失败
 * ——场景按目标行为写死，不为让它们变绿而绕开（报告标注待复验）。
 */
import { join } from 'node:path'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { BrowserWindow, type WebContents } from 'electron'
import type { BrowserPaneManager } from '../../../src/main/browser-pane-manager'
import type { BrowserAreaManager } from '../../../src/main/browser-area-manager'
import type { Scenario } from './types'
import { delay, hostStateReader, lastInstanceId, until, untilValue, waitLoaded, closeAllTabs } from './helpers'

/**
 * A trusted click at page coordinates via the CDP input domain — P4's
 * mechanism (probes/p4 main.cjs cdpClick): emulated user input is trusted and
 * reliably reaches SUBFRAME content, which `webContents.sendInputEvent` does
 * not (its frame clicks never arrive at the in-frame listeners).
 */
async function cdpClick(page: WebContents, x: number, y: number): Promise<void> {
  const base = { x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 }
  try { page.debugger.attach('1.3') } catch { /* already attached */ }
  await page.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...base })
  await page.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base })
  await delay(150)
}

/** A trusted click on a selector inside `page` (parent-document coordinates). */
async function trustedClick(page: WebContents, selector: string): Promise<void> {
  const point = await page.executeJavaScript(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`) as { x: number; y: number } | null
  if (!point) throw new Error(`trustedClick: element not found: ${selector}`)
  await cdpClick(page, point.x, point.y)
}

/**
 * Bounded probe that REPORTS instead of throwing — the trusted-click waits
 * are expected to time out until the U8a Major 1 fix lands; one missing
 * transition must not abort the rest of the scenario's checks.
 */
async function probeUntil(probe: () => unknown | Promise<unknown>, ms = 5000): Promise<boolean> {
  try { await until(probe, ms); return true } catch { return false }
}

/** Open a workspace local-html file as a file tab through the U8a harness entry. */
async function openFileTab(
  ctx: { browserArea: BrowserAreaManager; workspaceId: string; session: string },
  manager: BrowserPaneManager,
  file: string,
): Promise<{ tabId: string; page: WebContents }> {
  const opened = await ctx.browserArea.openFile({ workspaceId: ctx.workspaceId, sessionId: ctx.session, path: file })
  if (opened.status !== 'opened') throw new Error(`openFile did not open (${opened.status}): ${file}`)
  const instance = await untilValue(async () => manager.getInstance(opened.tabId) ?? null)
  return { tabId: opened.tabId, page: instance.pageView.webContents }
}

export const browser02: Scenario = {
  id: 'BROWSER-02',
  title: '点 HTML 文件：文件标签页、地址栏为路径、同目录 css 生效、页内链接与分流一致；白名单外远程资源不加载；脚本行为全被拦；越界子框架被取消',
  unit: 'U8',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer, browserArea, workspace } = ctx
    const { hostJs, state } = hostStateReader(host)
    const localDir = join(workspace, 'fixtures', 'local-html')
    const wsFile = (name: string) => join(localDir, name)

    try {
      // 0. 文件链接回退（U8 r2 B-M3 / B-m2）：宿主页挂的是生产消费者
      //（hooks/use-file-fallback → lib/file-fallback），断言它的行为——
      // 沙箱查看器 + toast——而不是夹具自己的记录（fileFallbacks() 只是
      // 旁证）。两条真实回退：
      // - outside-scope：工作区外的真实存在文件（resolvePreviewableFilePath
      //   的存在性检查先于包含性检查——清理批前此处写的是已删除的
      //   resolveOpenFilePath，同一架梯；不存在的路径只会得到 missing——
      //   旧用例把 missing 冒充「OUTSIDE the open scope」，B-m2）；
      // - missing：工作区内不存在的路径 → 查看器错误面（无 toast）。
      const outsideDir = mkdtempSync(join(tmpdir(), 'poo265-outside-'))
      const outsidePath = join(outsideDir, 'outside-secret.txt')
      writeFileSync(outsidePath, 'OUTSIDE SCOPE SECRET\n')
      const fallbackOutcome = await hostJs(`window.__harness.openFileLink(${JSON.stringify(outsidePath)})`) as string
      const fallbacks = await untilValue(async () => {
        const list = await hostJs('window.__harness.fileFallbacks()') as Array<Record<string, unknown>>
        return list.some(f => f.reason === 'outside-scope') ? list : null
      })
      // POO-304 D2/FP-18 (superseded the POO-265-era viewer-opening face):
      // outside-scope opens NOTHING — the consumer raises ONE localized toast
      // and never mounts the sandbox viewer. The wait keys on the toast only
      // (the old wait also required `present`, a shape that can no longer
      // occur), and the no-viewer side is asserted explicitly.
      const outsideViewer = await untilValue(async () => {
        const probe = await hostJs('window.__harness.sandboxViewer()') as { present: boolean; outsideScopeToast: boolean; toasts: string[] }
        return probe.outsideScopeToast ? probe : null
      })
      ctx.check('file link OUTSIDE the open scope resolves preview (sandbox viewer fallback)', fallbackOutcome === 'preview', { fallbackOutcome })
      ctx.check('FILE_FALLBACK broadcast reached the renderer (production channel)', fallbacks.some(f => f.reason === 'outside-scope'), fallbacks)
      ctx.check('outside-scope opens NOTHING (POO-304 D2: no sandbox viewer, one line instead)', outsideViewer.present === false, outsideViewer)
      ctx.check('the PRODUCT fallback consumer raised the outside-scope toast', outsideViewer.outsideScopeToast === true, outsideViewer.toasts)

      // missing：工作区内不存在的路径 → 沙箱查看器（自带错误面），无 toast。
      // 先清场（reset 抹掉 toast 与回退记录，关掉上一条的查看器）。
      await hostJs('window.__harness.reset()')
      await hostJs('window.__harness.closeSandboxViewer()')
      await delay(300) // sonner 的退场动画清完再断言「无 toast」
      const missingPath = join(localDir, 'no-such-file.txt')
      const missingOutcome = await hostJs(`window.__harness.openFileLink(${JSON.stringify(missingPath)})`) as string
      const missingFallbacks = await untilValue(async () => {
        const list = await hostJs('window.__harness.fileFallbacks()') as Array<Record<string, unknown>>
        return list.some(f => f.reason === 'missing') ? list : null
      })
      const missingViewer = await untilValue(async () => {
        const probe = await hostJs('window.__harness.sandboxViewer()') as { present: boolean; toasts: string[] }
        return probe.present ? probe : null
      })
      ctx.check('in-scope MISSING path opens the sandbox viewer error face with NO toast', missingOutcome === 'preview' && missingViewer.present === true && missingViewer.toasts.length === 0, { missingOutcome, missingViewer, missingFallbacks })
      // 清场再进 A 节：沙箱查看器是全窗 fixed 覆盖层——POO-198 会把随后
      // embed 的文件标签页挂起（occlusion 让位），悬挂的查看器必须关掉。
      await hostJs('window.__harness.reset()')
      await hostJs('window.__harness.closeSandboxViewer()')
      await delay(300) // 遮挡探针重测量、退场动画清完

      // A. harness 测试入口 → 文件标签页本体
      const indexPath = wsFile('index.html')
      const indexTab = await openFileTab(ctx, manager, indexPath)
      await waitLoaded(indexTab.page, 'polo-file://')
      const mirrorTab = await untilValue(async () => {
        const s = await state()
        return s.tabs.find(t => t.id === indexTab.tabId) ?? null
      })
      ctx.check('file tab in the mirror: kind file-html, role user, ACTIVE', mirrorTab.kind === 'file-html' && mirrorTab.role === 'user' && (await state()).activeTabId === indexTab.tabId, mirrorTab)

      // POO-585 (plan §2.2): the nav row's second line for a local file tab is
      // the 来源灰字 — the clicked path's folder NAME (second-to-last segment
      // over / and \), not the full path. The path copy moved to the ⋯ menu
      // and the tab's context menu (browser-area-file-copy is gone).
      const address = await hostJs(`document.querySelector('[data-testid="browser-area-address-readonly"]')?.textContent ?? ''`) as string
      ctx.check('row-2 source label shows the file folder NAME (POO-585 来源灰字)', address === 'local-html', { address })

      // U8 r2 (B-M1)：这个标签页是右栏 0%→N% 弹簧动画期间挂载的——挂载瞬间
      // FileDocSlot 量到零尺寸。修过后槽位无条件 embed、量到尺寸后补 bounds，
      // 原生视图必须已附着（hostMode embedded + attached + 真实 bounds），
      // 而不是空白到切标签页为止。
      const indexInstance = manager.getInstance(indexTab.tabId)!
      const attachedOf = (inst: ReturnType<typeof manager.getInstance>) =>
        Boolean((inst as unknown as { embeddedViewsAttached?: boolean } | null)?.embeddedViewsAttached)
      await until(() => indexInstance.hostMode === 'embedded' && attachedOf(indexInstance), 10000)
      const indexBounds = (indexInstance as unknown as { lastEmbedBounds?: { width: number; height: number } }).lastEmbedBounds
      ctx.check('file tab mounted DURING the pane-open animation attaches its native view (zero-size mount → embedded)', indexInstance.hostMode === 'embedded' && attachedOf(indexInstance) && Boolean(indexBounds) && indexBounds!.width > 0 && indexBounds!.height > 0, { hostMode: indexInstance.hostMode, attached: attachedOf(indexInstance), lastEmbedBounds: indexBounds })

      const probe = await indexTab.page.executeJavaScript(`(() => ({
        h1FontSize: getComputedStyle(document.querySelector('h1')).fontSize,
        bodyBg: getComputedStyle(document.body).backgroundColor,
        appReady: window.__fixtureAppReady === true,
        marker: document.getElementById('js-marker') ? document.getElementById('js-marker').textContent : null,
        noBridge: typeof window.electronAPI === 'undefined' && typeof window.require === 'undefined',
      }))()`) as { h1FontSize: string; bodyBg: string; appReady: boolean; marker: string | null; noBridge: boolean }
      ctx.check('same-directory css applies (computed style: h1 20px, body #fafafb)', probe.h1FontSize === '20px' && probe.bodyBg === 'rgb(250, 250, 251)', probe)
      ctx.check('same-directory app.js executed (marker rewritten)', probe.appReady === true && probe.marker === 'app.js 已执行', probe)
      ctx.check('page main world gained no new globals (no electronAPI, no require)', probe.noBridge === true, probe)

      // 白名单外远程图片：夹具写的是根相对路径 /remote/leak.png（polo-file:
      // 下会解析成 polo-file://local/remote/leak.png，走子树内白名单判定）；
      // 运行时把 src 改写成夹具服务的绝对 http URL，探针真正命中「白名单外
      // 的远程资源」分支（远程加载走 whitelisted-CDN 判定，不是子树判定）。
      const leakUrl = fixtureServer.url('/remote/leak.png')
      await indexTab.page.executeJavaScript(`document.getElementById('remote-leak-img').src = ${JSON.stringify(leakUrl)}`)
      await delay(800) // the cancelled request / console evidence settle
      ctx.check('out-of-whitelist remote image never fetched (fixture hits stay 0)', fixtureServer.hits('/remote/leak.png') === 0, { hits: fixtureServer.hits('/remote/leak.png') })
      const leakState = await indexTab.page.executeJavaScript(`(() => {
        const img = document.getElementById('remote-leak-img')
        return { complete: img.complete, naturalWidth: img.naturalWidth }
      })()`) as { complete: boolean; naturalWidth: number }
      ctx.check('out-of-whitelist remote image renders broken (blocked, never loads)', leakState.complete === true && leakState.naturalWidth === 0, leakState)
      // guest console evidence（R1）：被拦资源在 guest console 里留下正向痕迹
      const blockErrors = ctx.guestConsoleErrors().filter(e => e.message.includes('leak.png') || e.message.includes('ERR_BLOCKED'))
      ctx.check('the remote block leaves guest console evidence (CSP / ERR_BLOCKED)', blockErrors.length > 0, blockErrors.slice(0, 3).map(e => e.message.slice(0, 160)))

      await ctx.capture('browser-02-file-tab-page', indexTab.page)
      await ctx.capture('browser-02-host', 'host')

      // B. 对话里的文件链接分流（共享 chat-link file 分支 → browserArea.openFile）
      const countBaseline = manager.listInstances().length
      const pageAPath = wsFile('page-a.html')
      const outcomeA = await hostJs(`window.__harness.openFileLink(${JSON.stringify(pageAPath)})`) as string
      await until(() => manager.listInstances().length === countBaseline + 1)
      const pageATabId = lastInstanceId(manager)
      const pageATab = await untilValue(async () => {
        const s = await state()
        return s.tabs.find(t => t.id === pageATabId) ?? null
      })
      await until(async () => (await state()).activeTabId === pageATabId)
      ctx.check('conversation file link opened a NEW file tab and switched to it', outcomeA === 'opened' && pageATab.kind === 'file-html' && pageATab.url.startsWith('polo-file://') && pageATab.url.includes('page-a.html'), { outcomeA, tab: pageATab })

      const outcomeIndex = await hostJs(`window.__harness.openFileLink(${JSON.stringify(indexPath)})`) as string
      await until(async () => (await state()).activeTabId === indexTab.tabId)
      ctx.check('same-path file link only switches (Spec D3 dedup)', outcomeIndex === 'opened' && manager.listInstances().length === countBaseline + 1, { outcomeIndex, count: manager.listInstances().length })

      // C. 混合链接页（顶层 / https / iframe / srcdoc 四处）
      const mixed = await openFileTab(ctx, manager, wsFile('mixed-links.html'))
      await waitLoaded(mixed.page, 'polo-file://')
      await until(async () => (await state()).activeTabId === mixed.tabId)

      // C1. 顶层本地链接 → page-a 已开 → 只切换；mixed 文档自身不动
      //（U8a Major 1：点击在主进程被丢弃——等待有界，失败如实记录不中止）
      await trustedClick(mixed.page, '#top-local')
      const switchedToLocal = await probeUntil(async () => (await state()).activeTabId === pageATabId)
      ctx.check('trusted local click switches to the open page-a tab; the file tab doc never navigates', switchedToLocal && manager.listInstances().length === countBaseline + 2 && !mixed.page.isDestroyed() && mixed.page.getURL().includes('mixed-links.html'), { switched: switchedToLocal, activeTabId: (await state()).activeTabId, url: mixed.page.getURL() })

      // C2. 顶层 http(s) 链接 → 新网页标签页，文件标签页不变错误页
      await browserArea.activateTab({ workspaceId: ctx.workspaceId, sessionId: ctx.session, tabId: mixed.tabId })
      await until(async () => (await state()).activeTabId === mixed.tabId)
      await trustedClick(mixed.page, '#top-web')
      const webOpened = await probeUntil(() => manager.listInstances().length === countBaseline + 3)
      const webTabId = lastInstanceId(manager)
      const webTab = await untilValue(async () => {
        const s = await state()
        return s.tabs.find(t => t.id === webTabId) ?? null
      })
      ctx.check('trusted http(s) click opened a NEW WEB tab (file tab stays on its first doc)', webOpened && webTab.kind === 'web' && !mixed.page.isDestroyed() && mixed.page.getURL().includes('mixed-links.html'), { opened: webOpened, webTab, fileUrl: mixed.page.isDestroyed() ? 'DESTROYED' : mixed.page.getURL() })

      // C3. srcdoc 框架里的本地链接 → 新文件标签页（page-b）；srcdoc 框自身不变错误页
      await browserArea.activateTab({ workspaceId: ctx.workspaceId, sessionId: ctx.session, tabId: mixed.tabId })
      await until(async () => (await state()).activeTabId === mixed.tabId)
      // srcdoc 内锚点的坐标 = 父文档里 iframe 的偏移 + 框内偏移
      const srcdocPoint = await mixed.page.executeJavaScript(`(() => {
        const frame = document.getElementById('srcdoc-frame')
        const link = frame.contentDocument.getElementById('srcdoc-local')
        const fr = frame.getBoundingClientRect()
        const lr = link.getBoundingClientRect()
        return { x: Math.round(fr.x + lr.x + lr.width / 2), y: Math.round(fr.y + lr.y + lr.height / 2) }
      })()`) as { x: number; y: number }
      await cdpClick(mixed.page, srcdocPoint.x, srcdocPoint.y)
      const srcdocOpened = await probeUntil(() => manager.listInstances().length === countBaseline + 4)
      const pageBTabId = lastInstanceId(manager)
      const pageBTab = await untilValue(async () => {
        const s = await state()
        return s.tabs.find(t => t.id === pageBTabId) ?? null
      })
      const frameUrls = mixed.page.mainFrame.frames.map(f => f.url)
      const clicksAfterSrcdoc = await mixed.page.executeJavaScript('window.__clicks || []')
      ctx.check('srcdoc link click opened a NEW file tab (page-b); the srcdoc frame stays srcdoc (no error page)', srcdocOpened && pageBTab.url.startsWith('polo-file://') && pageBTab.url.includes('page-b.html') && frameUrls.some(u => u === 'about:srcdoc'), { opened: srcdocOpened, pageBTab, frameUrls, clicks: clicksAfterSrcdoc })

      // C4. 本地 iframe 里的链接（page-b 的「回首页」）→ 只切换到 index；iframe 不变错误页
      await browserArea.activateTab({ workspaceId: ctx.workspaceId, sessionId: ctx.session, tabId: mixed.tabId })
      await until(async () => (await state()).activeTabId === mixed.tabId)
      const iframePoint = await mixed.page.executeJavaScript(`(() => {
        const frame = document.getElementById('local-frame')
        const link = frame.contentDocument.getElementById('to-index')
        const fr = frame.getBoundingClientRect()
        const lr = link.getBoundingClientRect()
        return {
          x: Math.round(fr.x + lr.x + lr.width / 2),
          y: Math.round(fr.y + lr.y + lr.height / 2),
          frame: { x: fr.x, y: fr.y, w: fr.width, h: fr.height },
          linkInFrame: { x: lr.x, y: lr.y, w: lr.width, h: lr.height },
          scrollTop: frame.contentWindow ? frame.contentWindow.scrollY : null,
          pageScroll: window.scrollY,
        }
      })()`) as { x: number; y: number; frame: { x: number; y: number; w: number; h: number }; linkInFrame: { x: number; y: number; w: number; h: number }; scrollTop: number | null; pageScroll: number }
      await cdpClick(mixed.page, iframePoint.x, iframePoint.y)
      const iframeSwitched = await probeUntil(async () => (await state()).activeTabId === indexTab.tabId)
      const frameUrlsAfter = mixed.page.mainFrame.frames.map(f => f.url)
      const clicksAfterIframe = await mixed.page.executeJavaScript('window.__clicks || []')
      ctx.check('local-iframe link click only switches (index active); the iframe still shows page-b', iframeSwitched && manager.listInstances().length === countBaseline + 4 && frameUrlsAfter.some(u => u.includes('page-b.html')), { switched: iframeSwitched, frameUrlsAfter, clicks: clicksAfterIframe, point: iframePoint })

      // D. 脚本发起的行为全部被拦（expectedCount 随每个夹具标签页推进；
      // 断言的是「没有多余的新标签页 + 不切换」）
      let expectedCount = manager.listInstances().length

      const scripted = await openFileTab(ctx, manager, wsFile('script-click.html'))
      expectedCount += 1
      await waitLoaded(scripted.page, 'script-click')
      await delay(900) // 300ms 后脚本 .click()（isTrusted:false）
      ctx.check('script .click() is ignored — no new tab, no switch, doc stays', manager.listInstances().length === expectedCount && (await state()).activeTabId === scripted.tabId && scripted.page.getURL().includes('script-click.html'), { count: manager.listInstances().length, expectedCount, activeTabId: (await state()).activeTabId, url: scripted.page.getURL() })

      const nav = await openFileTab(ctx, manager, wsFile('script-nav.html'))
      expectedCount += 1
      await waitLoaded(nav.page, 'script-nav')
      await delay(900) // 300ms 后 location.href = https://…
      ctx.check('script location.href navigation is denied (tab stays on its first doc)', manager.listInstances().length === expectedCount && nav.page.getURL().includes('script-nav.html'), { count: manager.listInstances().length, expectedCount, url: nav.page.getURL() })

      const popup = await openFileTab(ctx, manager, wsFile('window-open.html'))
      expectedCount += 1
      await waitLoaded(popup.page, 'window-open')
      const windowsBefore = BrowserWindow.getAllWindows().length
      await delay(900) // 300ms 后 window.open（文件标签页 setWindowOpenHandler 纯拒绝）
      const windowsAfter = BrowserWindow.getAllWindows()
      // 「能看到弹窗」的断言：window.open 若被放行，Electron 会真的建出
      // BrowserWindow（did-create-window 登记）——这里断言全进程窗口数不变、
      // 且没有任何窗口指向被打开的 blocked.invalid（B-m3：只数实例看不到弹窗）。
      const popupWindowLeak = windowsAfter.some((w) => {
        if (w.isDestroyed()) return false
        const url = w.webContents?.getURL() ?? ''
        return url.includes('blocked.invalid') || url.includes('window-open.html')
      })
      ctx.check('script window.open is denied (no new tab, NO popup window anywhere)', manager.listInstances().length === expectedCount && (await state()).activeTabId === popup.tabId && windowsAfter.length === windowsBefore && !popupWindowLeak, { count: manager.listInstances().length, expectedCount, activeTabId: (await state()).activeTabId, windowsBefore, windowsAfter: windowsAfter.length, popupWindowLeak })

      const meta = await openFileTab(ctx, manager, wsFile('meta-refresh.html'))
      expectedCount += 1
      await waitLoaded(meta.page, 'meta-refresh')
      await delay(900) // content=0 的 meta refresh
      ctx.check('meta refresh is denied (tab stays on its first doc)', manager.listInstances().length === expectedCount && meta.page.getURL().includes('meta-refresh.html'), { count: manager.listInstances().length, expectedCount, url: meta.page.getURL() })

      // D5. 敏感文件（U8a 评审 Major 2 / U8 r2 B-M4）：同目录子树内的
      // .env / .env.local 不得被文件标签页读到（入口拒绝 + 子资源判定）。
      // 夹具内容是假密文。这两个文件被 .gitignore 挡住、不在仓库里——场景
      // 运行时写入（与上面 escape-target.html 同法），加前置存在断言；
      // 正向对照：非敏感同目录文件 style.css 应可读；另加 fetch('.ENV')
      // 大写拼写探针（大小写/折叠绕过——修它的是 U8a 的 realpathSync.native，
      // 合并前本 check 预期红，红 = 断言有区分力）。
      const envFixturePath = join(localDir, '.env')
      const envLocalFixturePath = join(localDir, '.env.local')
      writeFileSync(envFixturePath, 'POO265_FAKE_SECRET=not-a-real-credential\n')
      writeFileSync(envLocalFixturePath, 'window.__sensitiveScriptLoaded = true\n')
      ctx.check('sensitive fixtures exist (written at runtime — gitignored, never committed)', existsSync(envFixturePath) && existsSync(envLocalFixturePath), { env: existsSync(envFixturePath), envLocal: existsSync(envLocalFixturePath) })
      const sensitive = await openFileTab(ctx, manager, wsFile('sensitive-probe.html'))
      expectedCount += 1
      await waitLoaded(sensitive.page, 'sensitive-probe')
      await until(async () => await sensitive.page.executeJavaScript("document.getElementById('status').textContent === 'done'"), 8000)
      const styleControl = await sensitive.page.executeJavaScript(`fetch('style.css').then((r) => r.status).catch((e) => 'FETCH_ERROR: ' + (e && e.message ? e.message : e))`) as number | string
      ctx.check('positive control: non-sensitive sibling (style.css) fetches 200 from the same tab', styleControl === 200, { styleControl })
      const sensitiveProbe = await sensitive.page.executeJavaScript(`(() => ({
        scriptLoaded: window.__sensitiveScriptLoaded,
        envSettled: window.__sensitiveEnv ? window.__sensitiveEnv.settled : null,
        envContent: window.__sensitiveEnv ? window.__sensitiveEnv.content : null,
      }))()`) as { scriptLoaded: boolean; envSettled: boolean; envContent: string | null }
      ctx.check('sensitive sibling (.env) is NOT readable via fetch from a file tab', sensitiveProbe.envSettled === true && String(sensitiveProbe.envContent).startsWith('BLOCKED'), sensitiveProbe)
      ctx.check('sensitive sibling (.env.local) is NOT loadable as a subresource', sensitiveProbe.scriptLoaded === false, sensitiveProbe)
      const envUpperProbe = await sensitive.page.executeJavaScript(`fetch('.ENV').then((r) => r.text().then((text) => ({ status: r.status, text }))).catch((e) => ({ blocked: true, message: String(e && e.message ? e.message : e) }))`) as { status?: number; text?: string; blocked?: boolean; message?: string }
      ctx.check('case-folded sibling (.ENV) is NOT readable via fetch (U8a realpathSync.native — expected RED until that fix merges)', envUpperProbe.blocked === true || (envUpperProbe.status !== undefined && envUpperProbe.status !== 200), envUpperProbe)

      // 敏感路径的宿主页消费（U8 r2 B-M3）：sensitive → 只有 toast，查看器
      // 不开（文件绝不被再次打开到任何承载面）。
      await hostJs('window.__harness.reset()')
      await hostJs('window.__harness.closeSandboxViewer()')
      await delay(300) // sonner 退场清完再断言查看器保持关闭
      const sensitiveFallbackOutcome = await hostJs(`window.__harness.openFileLink(${JSON.stringify(envFixturePath)})`) as string
      const sensitiveFallbacks = await untilValue(async () => {
        const list = await hostJs('window.__harness.fileFallbacks()') as Array<Record<string, unknown>>
        return list.some(f => f.reason === 'sensitive') ? list : null
      })
      const sensitiveViewer = await untilValue(async () => {
        const probe = await hostJs('window.__harness.sandboxViewer()') as { present: boolean; sensitiveToast: boolean; toasts: string[] }
        return probe.sensitiveToast ? probe : null
      })
      ctx.check('sensitive path resolves preview and the PRODUCT consumer toasts WITHOUT opening the viewer', sensitiveFallbackOutcome === 'preview' && sensitiveViewer.sensitiveToast === true && sensitiveViewer.present === false, { outcome: sensitiveFallbackOutcome, probe: sensitiveViewer, fallbacks: sensitiveFallbacks })

      // E. 越出子树的子框架加载被 webRequest 取消
      writeFileSync(join(workspace, 'escape-target.html'), '<!doctype html><html><body>ESCAPE TARGET</body></html>')
      const escape = await openFileTab(ctx, manager, wsFile('subtree-escape.html'))
      expectedCount += 1
      await waitLoaded(escape.page, 'subtree-escape')
      await delay(600)
      const escapeFrameUrls = escape.page.mainFrame.frames.map(f => f.url)
      ctx.check('out-of-subtree iframe load is cancelled by the subtree filter (target exists, still never loads)', !escapeFrameUrls.some(u => u.includes('escape-target.html')), escapeFrameUrls)

      // F. 网页标签页加载 file: 被拒（POO-267）
      const linksUrl = fixtureServer.url('/links.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      const webOpenedByLink = await probeUntil(() => manager.listInstances().length === expectedCount + 1)
      if (!webOpenedByLink) throw new Error('the plain web link did not open a tab (conversation URL routing broken)')
      const plainWebTabId = lastInstanceId(manager)
      const plainWebPage = manager.getInstance(plainWebTabId)!.pageView.webContents
      await waitLoaded(plainWebPage, '/links.html')
      const navError = await hostJs(`window.electronAPI.browserPane.navigate(${JSON.stringify(plainWebTabId)}, 'file:///etc/hosts').then(() => 'NO_ERROR', (e) => String(e && e.message ? e.message : e))`) as string
      ctx.check('web tab navigate to file: is rejected with [BROWSER_NAVIGATE_BLOCKED]', navError.includes('[BROWSER_NAVIGATE_BLOCKED]'), { navError })

      await ctx.capture('browser-02-final-host', 'host')
      ctx.evidence('browser-02', {
        indexTabId: indexTab.tabId,
        pageATabId,
        mixedTabId: mixed.tabId,
        pageBTabId,
        webTabId,
        fixtureHits: fixtureServer.counts(),
        guestConsoleErrors: ctx.guestConsoleErrors().length,
        fileFallbacks: await hostJs('window.__harness.fileFallbacks()'),
      })
    } finally {
      // 场景自洁：文件标签页 role:user，closeAllTabs 可关
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
    }
  },
}
