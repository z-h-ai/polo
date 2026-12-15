/**
 * BROWSER-06 — 弹出：全部标签页出现在原生标题栏窗口；右栏收起；头部出现胶囊；
 * 关闭窗口后回到右栏且页面状态保留（表单输入不丢）。
 *
 * The whole flow runs the PRODUCTION surfaces: the strip's 「弹出」 button
 * (RightSidebarPane → BrowserAreaManager.popOut, manual), the carrier window
 * hosting the production browser-area entry (its chrome shows the SAME tabs),
 * and the return through the carrier's close button (Main intercepts `close`
 * → returnToSidebar). The move must keep the SAME WebContents alive (Spec D6)
 * — asserted by instance id + the form input value the page keeps in its JS
 * heap, which only survives when the WebContents was never rebuilt.
 * r1 (review M4, E2E 补画布段): a CANVAS tab rides the independent window —
 * the narrow auto pop-out carries the Main-side canvas view into the carrier
 * window, the widen auto-return re-embeds it, and the guest + its state
 * survive the whole cycle (BROWSER-09's carrier-readiness / guest-eval
 * discipline; the real carrier is waited for, never the DOM placeholder).
 * 实现单元：U6（BROWSER-06 只由 E2E 证明 — Plan Proof 表）。
 */
import type { Scenario } from './types'
import { hostStateReader, until, waitLoaded, closeAllTabs, delay } from './helpers'

interface CarrierProbe {
  visible: boolean
  focused: boolean
  title: string | null
  hasChrome: boolean
  tabCount: number
  url: string | null
}

export const browser06: Scenario = {
  id: 'BROWSER-06',
  title: '弹出：全部标签页出现在原生标题栏窗口；右栏收起；头部出现胶囊；关闭窗口后回到右栏且页面状态保留（表单输入不丢）',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer, browserArea: areaManager } = ctx
    const { hostJs, state } = hostStateReader(host)

    /** Language-neutral strip ops locator: the strip's DIRECT buttons are the ops (＋ · 弹出 · 收起). */
    const stripButton = (nth: number) =>
      hostJs(`(() => { const b = document.querySelectorAll('[data-testid="browser-area-tab-strip"] > button')[${nth}]; b?.click(); return Boolean(b) })()`)

    let carrier: Electron.BrowserWindow | null = null
    try {
      // 1. Open the form fixture and type into the page input.
      const formUrl = fixtureServer.url('/form.html')
      const opened = await hostJs(`window.__harness.openLink(${JSON.stringify(formUrl)})`)
      await until(() => manager.listInstances().length > 0)
      const id = manager.listInstances()[0]!.id
      const page = manager.getInstance(id)!.pageView.webContents
      await waitLoaded(page, formUrl)
      await opened
      await until(async () => (await state()).entry.toggle === true)
      await page.executeJavaScript(`(() => { const el = document.getElementById('draft'); el.value = '弹出后仍在'; el.dispatchEvent(new Event('input', { bubbles: true })); return el.value })()`)
      ctx.check('form fixture carries a typed draft before the move', await page.executeJavaScript(`document.getElementById('draft').value`) === '弹出后仍在')

      // 2. The strip's 「弹出」 (production button) pops the area out.
      const popClicked = await stripButton(1)
      ctx.check('the strip\'s 「弹出」 button was found and clicked', popClicked === true, { popClicked })
      await until(async () => {
        const s = await state()
        return s.popout !== null && (s.popout as { manual: boolean }).manual === true
      }, 20000)
      const popped = await state()
      const popout = popped.popout as { windowId: number; manual: boolean; bounds: unknown } | null
      ctx.check('popOut: the mirror carries the carrier state (manual:true)', popout !== null && popout.manual === true, popped.popout)
      ctx.check('popOut: the chip appears on the conversation header (「在独立窗口中 · 放回主窗口」)', popped.entry.popout === true && popped.entry.toggle === false, popped.entry)

      // 3. Right pane folded; the tab's embed host is now the CARRIER (the
      // bare attached flag says nothing about WHICH window hosts the view —
      // the carrier renderer re-embeds it as soon as its chrome mounts).
      const hostWindowIdOf = (tabId: string) => (manager.getInstance(tabId)! as unknown as { embeddedHostWindow?: { webContents: { id: number } } | null }).embeddedHostWindow?.webContents.id ?? null
      await until(() => hostWindowIdOf(id) === popout!.windowId, 20000)
      ctx.check('popOut: the right pane folds (the tab is embedded in the CARRIER, not the main window)', (await state()).hasArea && popout !== null && hostWindowIdOf(id) === popout!.windowId, await state())
      ctx.check('popOut: the SAME WebContents survived (nothing was rebuilt)', !page.isDestroyed() && manager.getInstance(id) !== undefined, { id, destroyed: page.isDestroyed() })

      // 4. The carrier: one window per conversation, native title bar, the
      //    production chrome and the SAME tabs; the form value rode along.
      await until(() => (areaManager.getPopoutWindows().length === 1), 15000)
      const carrierWindow = areaManager.getPopoutWindows()[0]!
      carrier = carrierWindow
      ctx.check('popOut: exactly one carrier window, and it is the mirrored windowId', carrierWindow.webContents.id === popout!.windowId, { carrierWc: carrierWindow.webContents.id, mirror: popout!.windowId })
      await until(async () => {
        const probe = await carrierWindow.webContents.executeJavaScript(`(() => ({
          hasChrome: Boolean(document.querySelector('[data-testid="browser-area-chrome"]')),
          host: document.querySelector('[data-testid="browser-area-chrome"]')?.getAttribute('data-host') ?? null,
          tabCount: document.querySelectorAll('[data-testid="browser-area-tab-row"] [role="tab"]').length,
          hasReturn: Boolean(document.querySelector('[data-testid="browser-area-return-to-sidebar"]')),
        }))()`).catch(() => null) as { hasChrome: boolean; host: string | null; tabCount: number; hasReturn: boolean } | null
        return probe !== null && probe.hasChrome && probe.tabCount >= 1
      }, 20000)
      const carrierDom = await carrierWindow.webContents.executeJavaScript(`(() => ({
        hasChrome: Boolean(document.querySelector('[data-testid="browser-area-chrome"]')),
        host: document.querySelector('[data-testid="browser-area-chrome"]')?.getAttribute('data-host') ?? null,
        tabCount: document.querySelectorAll('[data-testid="browser-area-tab-row"] [role="tab"]').length,
        hasReturn: Boolean(document.querySelector('[data-testid="browser-area-return-to-sidebar"]')),
      }))()`) as { hasChrome: boolean; host: string | null; tabCount: number; hasReturn: boolean }
      ctx.check('carrier hosts the production chrome (host=popout) with the tab and the return button',
        carrierDom.hasChrome && carrierDom.host === 'popout' && carrierDom.tabCount === 1 && carrierDom.hasReturn, carrierDom)
      ctx.check('carrier is a real window (native title bar policy: visible, frame present)', carrierWindow.isVisible() && carrierWindow.webContents.getURL().includes('browser-area.html'), { url: carrierWindow.webContents.getURL(), visible: carrierWindow.isVisible() })
      // Title follows the active tab (Spec D6): `"<tab title> — <app name>"`.
      await until(() => carrierWindow.getTitle().includes('POO265 表单夹具'), 10000).catch(() => {})
      ctx.check('carrier title follows the active tab title (Spec D6)', carrierWindow.getTitle().includes('POO265 表单夹具') && / — /.test(carrierWindow.getTitle()), { title: carrierWindow.getTitle() })
      ctx.check('the form draft survived the move (same WebContents)', await page.executeJavaScript(`document.getElementById('draft').value`) === '弹出后仍在')
      await ctx.capture('browser-06-carrier', carrierWindow.webContents)
      await ctx.capture('browser-06-host-folded', 'host')

      // 5. Opening another link while carried lands in the CARRIER (Spec D3):
      //    the mirror grows AND the carrier's own strip renders both tabs.
      const linksUrl = fixtureServer.url('/links.html')
      await carrierWindow.webContents.executeJavaScript('true') // keep carrier alive reference
      await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(async () => (await state()).tabs.length === 2, 15000)
      await until(async () => {
        const count = await carrierWindow.webContents.executeJavaScript(`document.querySelectorAll('[data-testid="browser-area-tab-row"] [role="tab"]').length`).catch(() => 0) as number
        return count === 2
      }, 15000)
      ctx.check('a link opened while carried lands in the carrier window (mirror + carrier strip both grow)', (await state()).tabs.length === 2 && popout !== null, await state())

      // 6. Closing the carrier (red traffic light path) RETURNS the area.
      carrierWindow.close()
      await until(async () => (await state()).popout === null, 15000)
      await until(() => areaManager.getPopoutWindows().length === 0, 15000)
      // Only the ACTIVE tab re-embeds into the pane (the same rule as
      // collapse/expand); the parked companions stay parked until activated.
      const returned = await state()
      const activeAfter = returned.activeTabId!
      await until(() => hostWindowIdOf(activeAfter) === host.webContents.id, 20000)
      ctx.check('closing the carrier returns the area to the pane (popout null, re-embedded)', returned.popout === null && returned.entry.popout === false, returned)
      ctx.check('the same WebContents came back — the form draft is STILL there', await page.executeJavaScript(`document.getElementById('draft').value`) === '弹出后仍在')
      await ctx.capture('browser-06-host-returned', 'host')

      // 7. r1 (review M4, E2E 补画布段): a CANVAS tab rides the independent
      //    window — narrow auto pop-out, widen auto return, guest + state
      //    survive the whole cycle.
      const originalSize = host.getContentSize()
      try {
        await hostJs(`window.__harness.openCanvas()`)
        await until(async () => {
          const s = await state()
          return (s.tabs as Array<{ kind: string }>).some(t => t.kind === 'canvas')
        }, 15000)
        // The REAL carrier (Main-side BrowserView + its guest) exists only
        // after the carrier page loaded — probe HERE, not at the DOM
        // placeholder (BROWSER-09's discipline).
        await until(() => ctx.canvasCarrierReady(), 30000)
        await until(async () => Boolean(await (ctx.canvasGuestEval(`document.getElementById('draft')`) as Promise<unknown>)), 15000)
        await (ctx.canvasGuestEval(`document.getElementById('draft').value = 'm4-survives'`) as Promise<unknown>)
        await until(async () => (await (ctx.canvasGuestEval(`document.getElementById('draft').value`) as Promise<string>)) === 'm4-survives', 10000)
        ctx.check('canvas guest accepted state in the pane', true)

        // Narrow: the canvas area AUTO pops out (wide → narrow edge) — the
        // canvas view moves into the carrier window (mountToHost rebinds the
        // owner to the carrier, r1 M4-a).
        host.setContentSize(640, originalSize[1]!)
        await until(async () => (await state()).compact === true, 15000)
        await until(() => areaManager.getPopoutWindows().length === 1, 20000)
        const carriedState = await state()
        ctx.check('narrow: the canvas area auto-popped out (AUTO carrier)', carriedState.popout !== null && (carriedState.popout as { manual: boolean }).manual === false, carriedState)
        // POO-341: the carrier PAGE hosts the app tab's carrier placeholder —
        // the bounds-reporting surface whose canvasPane.embed moves the
        // persistent view INTO this window (assertOwner accepts the registered
        // area popout window). The defect this pins: the slot rendered empty,
        // the view kept no mount point, the content area stayed blank. The
        // renderer-side poll alone is weak (r2 review Nit-1) — a placeholder
        // without a failure alert can pass before the async embed lands — so
        // the DECISIVE check is Main-side, like the web tab's
        // `embeddedHostWindow` above: the view's mount window IS the carrier.
        const carrierWcId = areaManager.getPopoutWindows()[0]!.webContents.id
        const canvasAppId = ctx.canvasApp().appId
        await until(() => ctx.canvasMountedIn(canvasAppId) === carrierWcId, 15000)
        ctx.check('Main-side: the canvas view is mounted IN the carrier window (mountedIn)', ctx.canvasMountedIn(canvasAppId) === carrierWcId, { mountedIn: ctx.canvasMountedIn(canvasAppId), carrierWcId })
        await until(async () => {
          const carried = areaManager.getPopoutWindows()[0]
          if (!carried) return false
          const probe = await carried.webContents.executeJavaScript(`(() => ({
            surface: Boolean(document.querySelector('[data-testid="native-canvas-surface"]')),
            failed: Boolean(document.querySelector('[data-testid="native-canvas-surface"] [role="alert"]')),
          }))()`).catch(() => null) as { surface: boolean; failed: boolean } | null
          return probe !== null && probe.surface && !probe.failed
        }, 15000)
        ctx.check('the carrier page renders the app carrier placeholder with no load failure alert', true)
        // The guest is reachable while carried — the view lives in the
        // CARRIER window now, and its state rode along (same webContents).
        const carriedDraft = await (ctx.canvasGuestEval(`document.getElementById('draft').value`) as Promise<string>)
        ctx.check('canvas view alive and stateful inside the standalone window', carriedDraft === 'm4-survives', { carriedDraft })
        await ctx.capture('browser-06-carrier-canvas', areaManager.getPopoutWindows()[0]!.webContents)

        // r2 (review Nit-2): the production UNEMBED gate — the MAIN window
        // (a stale host once the view moved) must be REJECTED by assertOwner
        // before the mounted-in guard is even reached, and the view stays in
        // the carrier. The host sends the same canvasPane.unembed call a late
        // sidebar cleanup would.
        const lateUnembed = await hostJs(`window.electronAPI.canvasPane.unembed(${JSON.stringify(ctx.session)}, ${JSON.stringify(canvasAppId)}).then(() => 'accepted', (e) => 'rejected: ' + String((e && e.message) || e))`) as string
        ctx.check('late unembed from the main window is REJECTED by the assertOwner gate', typeof lateUnembed === 'string' && lateUnembed.startsWith('rejected'), { lateUnembed })
        ctx.check('the rejected unembed left the view mounted in the carrier (mountedIn unchanged)', ctx.canvasMountedIn(canvasAppId) === carrierWcId, { mountedIn: ctx.canvasMountedIn(canvasAppId), carrierWcId })
        const afterLateUnembed = await (ctx.canvasGuestEval(`document.getElementById('draft').value`) as Promise<string>)
        ctx.check('the canvas guest is still alive and stateful after the rejected unembed', afterLateUnembed === 'm4-survives', { afterLateUnembed })

        // Widen: the AUTO carrier returns; the canvas view re-embeds into the
        // pane (carrierWentAway detached it alive and re-pointed the owner).
        host.setContentSize(originalSize[0]!, originalSize[1]!)
        await until(async () => (await state()).popout === null, 20000)
        await until(() => areaManager.getPopoutWindows().length === 0, 15000)
        ctx.check('wide: the canvas area auto-returned to the pane', (await state()).popout === null, await state())
        await until(() => ctx.canvasCarrierReady(), 20000)
        const backDraft = await (ctx.canvasGuestEval(`document.getElementById('draft').value`) as Promise<string>)
        ctx.check('canvas view survived the auto return with its guest state intact', backDraft === 'm4-survives', { backDraft })
      } finally {
        try { host.setContentSize(originalSize[0]!, originalSize[1]!) } catch { /* host may be dying */ }
      }
    } finally {
      if (carrier && !carrier.isDestroyed()) {
        try { carrier.destroy() } catch { /* teardown races are fine */ }
      }
      await delay()
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
    }
  },
}
