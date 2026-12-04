/**
 * SMOKE-01 — harness smoke on the U4b browser-area world.
 *
 * Steps: 1440×900 window → open a webpage tab of the fixture server's
 * links.html through the chat-link path (renderer browserArea.openUrl → Main
 * BrowserAreaManager.openUrl creates a USER web tab, expands the current
 * session's area and activates it) → the right pane shows the area (U4a
 * chrome + embed slot) and the page finishes loading (did-finish-load) →
 * screenshots (host capturePage + the browser page captured separately, never
 * composited) → read the fixture page title via executeJavaScript → collapse
 * through the PRODUCTION header entry (Spec D5 toggle → setCollapsed → the
 * embed is parked) → expand again through the entry → the page keeps the same
 * webContents id and its JS/scroll state → close the tab through
 * browserArea.closeTab → the area is deleted and the entry disappears.
 */
import type { Scenario } from './types'
import type { WebContents } from 'electron'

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

type HostState = {
  hasArea: boolean
  collapsed: boolean | null
  popout: unknown
  activeTabId: string | null
  tabs: Array<{ id: string; kind: string; role: string; url: string; title: string }>
  entry: { toggle: boolean; popout: boolean }
  toolbarButtons: number
}

export const smoke01: Scenario = {
  id: 'SMOKE-01',
  title: '骨架冒烟：对话链接 browserArea.openUrl → 右栏浏览器区域 → 截图 → 入口收起/展开状态保留 → 关标签页区域关闭',
  unit: 'H0',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer } = ctx
    const hostJs = <T = unknown>(expr: string): Promise<T> => host.webContents.executeJavaScript(expr) as Promise<T>
    const hostState = (): Promise<HostState> => hostJs('window.__harness.state()')

    // 1. The window is created at 1440×900 (frame:false + useContentSize).
    //    The OS clamps the visible bounds into the display workArea — that is
    //    an environment RECORD, not an assertion. The numbers go into evidence.
    const contentBounds = host.getContentBounds()
    const viewport = await hostJs<[number, number]>('[window.innerWidth, window.innerHeight]')
    const dpr = await hostJs<number>('devicePixelRatio')
    ctx.evidence('smoke-01-viewport', { requested: { width: 1440, height: 900 }, contentBounds, viewport, dpr })

    // 2. BROWSER-03 precondition on a fresh pane: no entry anywhere.
    const empty = await hostState()
    ctx.check('empty pane: no header entry and no toolbar entry', !empty.entry.toggle && !empty.entry.popout && empty.toolbarButtons === 0 && !empty.hasArea, empty)

    // 3. Open links.html through the chat-link path: renderer
    //    browserArea.openUrl → Main area manager (create USER web tab +
    //    expand + activate for the current session).
    const linksUrl = fixtureServer.url('/links.html')
    const title = 'POO265 多链接夹具'
    const openPromise = hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
    await until(() => manager.listInstances().length > 0)
    const id = manager.listInstances()[manager.listInstances().length - 1]!.id
    const inst = () => manager.getInstance(id)!
    const page = inst().pageView.webContents
    const info = manager.listInstances().find(i => i.id === id)!
    ctx.check('tab bound to fixture session and workspace as a USER tab', info.ownerSessionId === ctx.session && info.workspaceId === ctx.workspaceId && (info as unknown as { role?: string }).role === 'user', { id, ownerSessionId: info.ownerSessionId, workspaceId: info.workspaceId, role: (info as unknown as { role?: string }).role })

    await waitLoaded(page, linksUrl)
    await openPromise // surface openUrl errors, if any

    // 4. The right pane presents the area over the embedded view.
    await until(() => inst().hostMode === 'embedded')
    await until(() => Boolean((inst() as unknown as { embeddedViewsAttached?: boolean }).embeddedViewsAttached))
    const bounds = await untilValue(() => {
      const rect = inst().pageView.getBounds()
      return rect.width > 0 && rect.height > 0 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null
    }, 10000)
    const state = await untilValue(async () => {
      const s = await hostState()
      return s.hasArea && s.entry.toggle && s.activeTabId === id ? s : null
    })
    const paneWidth = await hostJs<number>(`document.querySelector('[data-right-sidebar-pane]')?.getBoundingClientRect().width ?? 0`)
    const slotInDom = await hostJs<boolean>(`Boolean(document.querySelector('[data-testid=browser-area-content-web]'))`)
    ctx.check('header entry appeared and the area is active in the mirror', Boolean(state) && state.entry.toggle && state.activeTabId === id, { entry: state.entry, activeTabId: state.activeTabId, tabs: state.tabs })
    ctx.check('right pane shows the area chrome and the embed slot', slotInDom && paneWidth > 0, { paneWidth, slotInDom })
    ctx.check('active tab embeds the page view with real bounds', Boolean(bounds) && bounds.width > 0 && bounds.height > 0, { bounds, hostMode: inst().hostMode })
    // NOTE (decision A, U1a): area tabs have NO toolbar page — `toolbarReady`
    // stays false by design; the nav row is the DOM chrome (U4a). The legacy
    // smoke's toolbarReady wait does not apply to the area world.
    const webContentsIdBefore = page.id

    // 5. Screenshots: host window capturePage + the browser page from its own
    //    webContents — captured separately, never composited.
    const hostShot = await ctx.capture('smoke-01-host', 'host')
    const pageShot = await ctx.capture('smoke-01-browser-page', page)
    ctx.check('screenshots captured', Boolean(hostShot) && Boolean(pageShot), { hostShot, pageShot })

    // 6. Execute JS in the fixture page: read the title, then leave state.
    const pageTitle = await page.executeJavaScript('document.title') as string
    ctx.check('fixture page title readable via executeJavaScript', pageTitle === title, { pageTitle, expected: title })
    await page.executeJavaScript('window.__poo265Smoke = { kept: true }; window.scrollTo(0, 40); true')
    const scrollBefore = await page.executeJavaScript('window.scrollY') as number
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

    // 7. Collapse through the production entry (Spec D5 toggle): the tab is
    //    parked — same webContents, detached from the window.
    const collapsed = await hostJs<boolean>(`window.__harness.clickEntry()`)
    ctx.check('the header entry was clickable for collapse', collapsed === true)
    await until(async () => (await hostState()).collapsed === true)
    await until(() => !(inst() as unknown as { embeddedViewsAttached?: boolean }).embeddedViewsAttached, 10000)
    ctx.check('collapse parks the embedded view without destroying it', !page.isDestroyed() && page.id === webContentsIdBefore, { webContentsId: page.id })

    // 8. Expand again through the entry: re-embedded, same webContents, state kept.
    await hostJs(`window.__harness.clickEntry()`)
    await until(async () => (await hostState()).collapsed === false)
    await until(() => Boolean((inst() as unknown as { embeddedViewsAttached?: boolean }).embeddedViewsAttached), 10000)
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
    ctx.check('webContents id unchanged across collapse/expand', idAfter === webContentsIdBefore, { before: webContentsIdBefore, after: idAfter })
    ctx.check('page JS state kept across collapse/expand', keptState === 'kept', { keptState })
    ctx.check('scroll position kept across collapse/expand', scrollAfter === scrollBefore, { scrollBefore, scrollAfter })
    await ctx.capture('smoke-01-restored-page', page)

    // 9. Close the tab through browserArea.closeTab: the area is deleted with
    //    its last tab and the header entry disappears (Spec D4 / D5).
    await hostJs(`window.electronAPI.browserArea.closeTab({ sessionId: ${JSON.stringify(ctx.session)}, tabId: ${JSON.stringify(id)} })`)
    await until(() => manager.getInstance(id) === undefined)
    await until(async () => (await hostState()).hasArea === false)
    const entryAfter = await hostState()
    ctx.check('closing the last tab removes the area and the entry', entryAfter.hasArea === false && entryAfter.entry.toggle === false && entryAfter.entry.popout === false && manager.listInstances().length === 0, { entry: entryAfter.entry, instances: manager.listInstances().length })
  },
}
