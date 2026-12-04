/**
 * SMOKE-01 — harness skeleton smoke (this file, H0). Must pass on today's
 * code (baseline 25ad3cfdf, i.e. before U1a).
 *
 * Steps: 1440×900 window → open a webpage tab of the fixture server's
 * links.html through the production OPEN_REQUESTED path (renderer
 * openBrowserLink → create/focus → Main requestSidebarOpen → host renderer
 * useSidebarBrowserSync → embed) → the right pane shows the browser area and
 * the page finishes loading (did-finish-load) → screenshots (host
 * capturePage + the browser page captured separately, never composited) →
 * read the fixture page title via executeJavaScript → hide the right pane →
 * show it again → the page keeps the same webContents id and its JS/scroll
 * state → close the tab.
 */
import type { Scenario } from './types'
import type { WebContents } from 'electron'
import { screen } from 'electron'

const delay = (ms = 150) => new Promise<void>(r => setTimeout(r, ms))
async function until(probe: () => unknown | Promise<unknown>, ms = 15000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (await probe()) return } catch {}
    await delay(80)
  }
  throw new Error(`Timeout after ${ms}ms waiting for: ${probe.toString().slice(0, 120)}`)
}
async function untilValue<T>(probe: () => T | null | undefined | Promise<T | null | undefined>, ms = 15000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      const value = await probe()
      if (value) return value
    } catch {}
    await delay(80)
  }
  throw new Error(`Timeout after ${ms}ms waiting for: ${probe.toString().slice(0, 120)}`)
}

/** Resolves on the page's own did-finish-load for the target URL; the poll
 * fallback covers the case where the load finished before we subscribed. */
function waitLoaded(wc: WebContents, urlPrefix: string, ms = 20000): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearInterval(poll)
      clearTimeout(timer)
      resolve()
    }
    const fail = (message: string) => {
      if (settled) return
      settled = true
      clearInterval(poll)
      clearTimeout(timer)
      reject(new Error(message))
    }
    const timer = setTimeout(() => fail(`did-finish-load timeout for ${urlPrefix}`), ms)
    const poll = setInterval(() => {
      if (wc.isDestroyed()) { fail('page webContents destroyed while loading'); return }
      if (!wc.isLoading() && wc.getURL().startsWith(urlPrefix)) done()
    }, 60)
    const arm = () => {
      wc.once('did-finish-load', () => {
        if (wc.getURL().startsWith(urlPrefix)) done()
        else arm() // an intermediate document (e.g. empty state) finished first
      })
    }
    arm()
  })
}

export const smoke01: Scenario = {
  id: 'SMOKE-01',
  title: '骨架冒烟：生产 OPEN_REQUESTED 开网页标签 → 右栏浏览器区域 → 截图 → 隐藏/显示状态保留 → 关闭',
  unit: 'H0',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer } = ctx
    const hostJs = <T = unknown>(expr: string): Promise<T> => host.webContents.executeJavaScript(expr) as Promise<T>

    // 1. The window is created at 1440×900 (frame:false + useContentSize).
    //    The OS clamps the visible bounds into the display workArea — on the
    //    capture machine (1440×900 display) that yields 1440×841, and the
    //    page runs at the display's DPR (2). m1: this is an environment
    //    RECORD, not an assertion — a check against the clamped size can
    //    never fail, so it proves nothing. The numbers go into evidence.
    const contentBounds = host.getContentBounds()
    const workArea = screen.getPrimaryDisplay().workArea
    const viewport = await hostJs<[number, number]>('[window.innerWidth, window.innerHeight]')
    const dpr = await hostJs<number>('devicePixelRatio')
    ctx.evidence('smoke-01-viewport', { requested: { width: 1440, height: 900 }, contentBounds, workArea, viewport, dpr })

    // 2. Open links.html through the production chat-link path: renderer
    //    openBrowserLink (create + focus + navigate) → Main OPEN_REQUESTED →
    //    host renderer useSidebarBrowserSync → embed.
    const linksUrl = fixtureServer.url('/links.html')
    const title = 'POO265 多链接夹具'
    const openPromise = hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
    await until(() => manager.listInstances().length > 0)
    const info = manager.listInstances()[manager.listInstances().length - 1]!
    const id = info.id
    const inst = () => manager.getInstance(id)!
    const page = inst().pageView.webContents
    ctx.check('instance bound to fixture session and workspace', info.ownerSessionId === ctx.session && info.workspaceId === ctx.workspaceId, { id, ownerSessionId: info.ownerSessionId, workspaceId: info.workspaceId })

    await waitLoaded(page, linksUrl)
    await openPromise // surface openBrowserLink errors, if any

    // 3. The right pane presents the browser area over the embedded view.
    await until(() => inst().hostMode === 'embedded')
    await until(() => Boolean((inst() as unknown as { embeddedViewsAttached?: boolean }).embeddedViewsAttached))
    const bounds = await untilValue(() => {
      const rect = inst().pageView.getBounds()
      return rect.width > 0 && rect.height > 0 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null
    }, 10000)
    const paneWidth = await hostJs<number>(`document.querySelector('[data-right-sidebar-pane]')?.getBoundingClientRect().width ?? 0`)
    const containerInDom = await hostJs<boolean>(`Boolean(document.querySelector('[data-testid=sidebar-browser-embedded-container]'))`)
    ctx.check('right pane shows the browser area', containerInDom && paneWidth > 0, { paneWidth, containerInDom })
    ctx.check('browser area embeds the page view with real bounds', Boolean(bounds) && bounds.width > 0 && bounds.height > 0, { bounds, hostMode: inst().hostMode })
    const webContentsIdBefore = page.id
    await until(() => Boolean((inst() as unknown as { toolbarReady?: boolean }).toolbarReady), 20000)
    ctx.check('toolbar became ready', Boolean((inst() as unknown as { toolbarReady?: boolean }).toolbarReady))

    // 4. Screenshots: host window capturePage + the browser page from its own
    //    webContents — captured separately, never composited.
    const hostShot = await ctx.capture('smoke-01-host', 'host')
    const pageShot = await ctx.capture('smoke-01-browser-page', page)
    ctx.check('screenshots captured', Boolean(hostShot) && Boolean(pageShot), { hostShot, pageShot })

    // 5. Execute JS in the fixture page: read the title.
    const pageTitle = await page.executeJavaScript('document.title') as string
    ctx.check('fixture page title readable via executeJavaScript', pageTitle === title, { pageTitle, expected: title })
    await page.executeJavaScript('window.__poo265Smoke = { kept: true }; window.scrollTo(0, 40); true')
    const scrollBefore = await page.executeJavaScript('window.scrollY') as number
    // m1: assert the scroll actually happened — the earlier version only
    // compared scrollBefore/After, which both stayed 0 on a page shorter
    // than the view, so the "kept" assertion held trivially. links.html is
    // tall enough now; if it ever isn't, this check fails first.
    ctx.check('fixture page scrolled to y=40 (page taller than the view)', scrollBefore === 40, { scrollBefore })
    ctx.evidence('smoke-01', {
      instanceId: id,
      webContentsId: webContentsIdBefore,
      viewport,
      dpr,
      url: page.getURL(),
      pageTitle,
      scrollBefore,
      fixtureHits: fixtureServer.counts(),
    })

    // 6. Hide the right pane, then show it again: same webContents, state kept.
    await hostJs('window.__harness.hide()')
    await until(() => !(inst() as unknown as { embeddedViewsAttached?: boolean }).embeddedViewsAttached, 10000)
    ctx.check('hide detaches the embedded view without destroying it', !page.isDestroyed() && page.id === webContentsIdBefore, { webContentsId: page.id })

    await hostJs('window.__harness.show()')
    await until(() => Boolean((inst() as unknown as { embeddedViewsAttached?: boolean }).embeddedViewsAttached), 10000)
    // Wait for the pane width animation to settle before the restored capture.
    let lastWidth = -1
    await until(() => {
      const width = inst().pageView.getBounds().width
      const settled = width > 0 && width === lastWidth
      lastWidth = width
      return settled
    }, 10000)
    const idAfter = page.id
    const keptState = await page.executeJavaScript('window.__poo265Smoke.kept ? "kept" : "lost"') as string
    const scrollAfter = await page.executeJavaScript('window.scrollY') as number
    ctx.check('webContents id unchanged across hide/show', idAfter === webContentsIdBefore, { before: webContentsIdBefore, after: idAfter })
    ctx.check('page JS state kept across hide/show', keptState === 'kept', { keptState })
    ctx.check('scroll position kept across hide/show', scrollAfter === scrollBefore, { scrollBefore, scrollAfter })
    await ctx.capture('smoke-01-restored-page', page)

    // 7. Close the tab through the production destroy path.
    await hostJs(`window.__harness.destroyBrowser(${JSON.stringify(id)})`)
    await until(() => manager.getInstance(id) === undefined)
    await until(() => manager.listInstances().length === 0)
    const containerAfterClose = await hostJs<boolean>(`Boolean(document.querySelector('[data-testid=sidebar-browser-embedded-container]'))`)
    ctx.check('close removes the instance and the browser area', !containerAfterClose, { containerAfterClose, instances: manager.listInstances().length })
  },
}
