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
      ctx.check('popOut: the chip appears on the conversation header (「独立窗口中 · 收回」)', popped.entry.popout === true && popped.entry.toggle === false, popped.entry)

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
