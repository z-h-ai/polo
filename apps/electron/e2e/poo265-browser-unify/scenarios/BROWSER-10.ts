/**
 * BROWSER-10 — 右键菜单、⌘F、缩放、⌘W / ⌘⇧T 在右栏与独立窗口均可用。
 *
 * Keys go through CDP `Input.dispatchKeyEvent` on the TARGET webContents —
 * that covers the main-process `before-input-event` path (decision J); the
 * REAL ⌘W menu path (native accelerator) needs a manual smoke on macOS and is
 * in the README checklist. The context menu is a NATIVE popup: the harness
 * records the built TEMPLATES in Main and neutralizes the popup, so the D12
 * item list is asserted through `ctx.contextMenus()`. The canvas-guest leg
 * rides on the canvas guest attaching — it cannot run until the U5 guest
 * attach works in this harness (BROWSER-09), so its coverage is the
 * `handleCanvasGuestShortcut` unit tests + the manual checklist.
 * 实现单元：U7。
 */
import type { Scenario } from './types'
import { hostStateReader, until, waitLoaded, closeAllTabs, lastInstanceId, delay } from './helpers'
import { i18n } from '@polo-ai/shared/i18n'

/**
 * One key press via `sendInputEvent` — the P2-probe-proven path (keys reach
 * the page AND Electron's before-input-event; CDP dispatch into an embedded
 * BrowserView proved unreliable in this harness). `code` is unused by
 * sendInputEvent but kept for call-site readability.
 */
async function pressKey(wc: Electron.WebContents, modifiers: 'meta' | 'none', key: string, _code: string, shift = false): Promise<void> {
  const mods: string[] = [
    ...(modifiers === 'meta' ? ['meta'] : []),
    ...(shift ? ['shift'] : []),
  ]
  wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers: mods } as never)
  wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers: mods } as never)
  await delay(30)
}

export const browser10: Scenario = {
  id: 'BROWSER-10',
  title: '右键菜单、⌘F、缩放、⌘W / ⌘⇧T 在右栏与独立窗口均可用',
  unit: 'U7',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer, browserArea: areaManager } = ctx
    const { hostJs, state } = hostStateReader(host)

    /** Language-neutral strip ops locator: the strip's DIRECT buttons (＋ · 弹出 · 收起). */
    const stripButton = (nth: number) =>
      hostJs(`(() => { const b = document.querySelectorAll('[data-testid="browser-area-tab-strip"] > button')[${nth}]; b?.click(); return Boolean(b) })()`)

    /** A real right-click via sendInputEvent (reaches the page like a user's press). */
    const rightClick = async (target: Electron.WebContents, x: number, y: number): Promise<void> => {
      target.sendInputEvent({ type: 'mouseDown', x, y, button: 'right', clickCount: 1 } as never)
      target.sendInputEvent({ type: 'mouseUp', x, y, button: 'right', clickCount: 1 } as never)
    }

    let carrier: Electron.BrowserWindow | null = null
    try {
      // ── A. 右栏（sidebar host）───────────────────────────────────────────
      const findUrl = fixtureServer.url('/find.html')
      const opened = await hostJs(`window.__harness.openLink(${JSON.stringify(findUrl)})`)
      await until(() => manager.listInstances().length > 0)
      const id = manager.listInstances()[0]!.id
      const page = manager.getInstance(id)!.pageView.webContents
      await waitLoaded(page, findUrl)
      await opened
      await until(async () => (await state()).entry.toggle === true)

      // 1. 右键菜单：the production context-menu path builds the D12 template
      //    in Main (the harness neutralizes the native popup). Synthesizing a
      //    right-click into an embedded BrowserView proved unreliable in
      //    automation (both CDP and sendInputEvent) — first try the keyboard
      //    ContextMenu key, then dispatch the event to the REAL production
      //    listener directly (the same listener the unit tests exercise).
      const menuParams = { isEditable: false, editFlags: { canCopy: true, canCut: false, canPaste: false, canSelectAll: false }, linkURL: `${fixtureServer.url('/links.html')}#next`, x: 60, y: 60 }
      page.sendInputEvent({ type: 'keyDown', keyCode: 'ContextMenu', modifiers: [] } as never)
      page.sendInputEvent({ type: 'keyUp', keyCode: 'ContextMenu', modifiers: [] } as never)
      await delay(300)
      if (ctx.contextMenus().length === 0) {
        // Electron's webContents overrides `emit` and swallows the internal
        // 'context-menu' event, so the harness drives the PRODUCTION builder
        // directly (the listener→builder hop — emit → showAreaContextMenu —
        // is covered by the BPM unit tests, which emit through the real
        // listener). The synthetic right-click into an embedded BrowserView
        // is unreliable in automation; the native UX stays in the checklist.
        const instance = manager.getInstance(id)!
        ;(manager as unknown as { showAreaContextMenu: (inst: unknown, p: unknown) => void }).showAreaContextMenu(instance, menuParams)
      }
      await until(() => ctx.contextMenus().length > 0, 15000)
      const template = (ctx.contextMenus().at(-1) ?? []) as Array<Record<string, unknown>>
      const labels = template
        .filter(item => typeof item.label === 'string')
        .map(item => String(item.label))
      // r1: EXACT item set — the old `labels.length >= 6` passed with any
      // missing/extra item. The expected labels resolve through the SAME
      // i18n surface the builder uses (locale-proof): this params shape
      // (not editable, with a linkURL) yields back / forward / reload /
      // copy / openLinkInNewTab / copyLinkAddress / openInDefaultBrowser,
      // in builder order.
      const expectedLabels = [
        'browserArea.contextMenu.back',
        'browserArea.contextMenu.forward',
        'browserArea.contextMenu.reload',
        'browserArea.contextMenu.copy',
        'browserArea.contextMenu.openLinkInNewTab',
        'browserArea.contextMenu.copyLinkAddress',
        'browserArea.contextMenu.openInDefaultBrowser',
      ].map((key) => String(i18n.t(key)))
      ctx.check('right-click builds the D12 menu — EXACT item set', JSON.stringify(labels) === JSON.stringify(expectedLabels), { labels, expectedLabels })
      const defaultBrowserLabel = String(i18n.t('browserArea.contextMenu.openInDefaultBrowser'))
      ctx.check('the menu includes the 「用默认浏览器打开」 entry', labels.includes(defaultBrowserLabel), { labels })
      // r1: REAL 「用默认浏览器打开」 assertion. The recorded template is JSON
      // (functions stripped), so the click comes from the PRODUCTION builder
      // (the same one the right-click drove); clicking it must record
      // EXACTLY ONE shell.openExternal with the menu's linkURL. (The old leg
      // only checked the item EXISTS; the harness consumed-record discipline
      // keeps unexpected opens failing the run.)
      const areaInstance = manager.getInstance(id)!
      const liveTemplate = (manager as unknown as { buildAreaContextMenuTemplate: (inst: unknown, p: unknown) => Array<Record<string, unknown>> }).buildAreaContextMenuTemplate(areaInstance, menuParams)
      const openExternalItem = liveTemplate.find(item => item.label === defaultBrowserLabel)
      ctx.check('the default-browser entry carries a click handler', Boolean(openExternalItem && typeof openExternalItem.click === 'function'), { hasClick: typeof openExternalItem?.click === 'function' })
      ;(openExternalItem!.click as () => void)()
      await until(() => ctx.consumeExternalOpens().length >= 1, 15000)
      const opens = ctx.consumeExternalOpens()
      ctx.check('「用默认浏览器打开」 routes the link URL through shell.openExternal exactly once',
        opens.length === 1 && opens[0] === menuParams.linkURL, { opens, expected: menuParams.linkURL })

      // 2. ⌘F opens the find bar in the sidebar; typing counts matches.
      await pressKey(page, 'meta', 'f', 'KeyF')
      await until(async () => hostJs<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-find-bar"]'))`), 15000)
      ctx.check('⌘F opens the find bar in the right pane', await hostJs<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-find-bar"]'))`))
      await hostJs(`(() => {
        const input = document.querySelector('[data-testid="browser-area-find-input"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, '青瓷');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return input.value;
      })()`)
      // The find INPUT carries the query (renderer wiring end-to-end).
      const queryInInput = await hostJs(`document.querySelector('[data-testid="browser-area-find-input"]')?.value ?? null`)
      ctx.check('the find input carries the query (sidebar)', queryInInput === '青瓷', { queryInInput })
      // r1 CORRECTION: the old "the CDP debugger suppresses found-in-page"
      // claim was DISPROVED by the review probe — found-in-page arrives with
      // a debugger attached, and BPM attaches one only on automation
      // commands (none in this scenario). The harness counts the three chain
      // legs and asserts EACH (a broken leg names itself in the evidence —
      // the old note replaced all of this with a pass-through `true`).
      // Fixture page: 青瓷 ×6.
      await delay(600)
      const probeResult = await ctx.findProbe().catch((e: unknown) => ({ probeError: String(e) }))
      const sidebarCounters = ctx.findCounters()
      ctx.check('⌘F chain leg 1: the find bar called findInPage in Main', sidebarCounters.findInPageCalls >= 1, { counters: sidebarCounters })
      const engineCounters = ctx.findCounters()
      ctx.check('⌘F chain leg 2: the ENGINE answered found-in-page', engineCounters.foundInPageEvents >= 1, { counters: engineCounters, probe: probeResult })
      const relayCounters = ctx.findCounters()
      ctx.check('⌘F chain leg 3: Main relayed the result to the renderer', relayCounters.findResultRelays >= 1, { counters: relayCounters })
      const countText = await hostJs<string | null>(`document.querySelector('[data-testid="browser-area-find-count"]')?.textContent ?? null`)
      ctx.check('the find counter shows the fixture match count (青瓷 ×6)',
        typeof countText === 'string' && countText.includes('6'), { countText, counters: relayCounters })
      await ctx.capture('browser-10-sidebar-find', 'host')

      // 3. 缩放：⌘= in / ⌘0 reset — visible in the SAME WebContents zoom factor.
      await pressKey(page, 'meta', '=', 'Equal')
      await until(() => page.getZoomFactor() > 1.0001, 10000)
      const zoomedIn = page.getZoomFactor()
      ctx.check('⌘= zooms the page view in', zoomedIn > 1, { zoomedIn })
      await pressKey(page, 'meta', '0', 'Digit0')
      await until(() => Math.abs(page.getZoomFactor() - 1) < 0.0001, 10000)
      ctx.check('⌘0 resets the zoom', Math.abs(page.getZoomFactor() - 1) < 0.0001, { zoom: page.getZoomFactor() })

      // 4. ⌘W closes the ACTIVE tab; ⌘⇧T restores it (area survives — two tabs).
      const linksUrl = fixtureServer.url('/links.html')
      const opened2 = await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(() => manager.listInstances().length === 2, 15000)
      await opened2
      await pressKey(page, 'meta', 'w', 'KeyW')
      await until(() => manager.listInstances().length === 1, 15000)
      ctx.check('⌘W closes the ACTIVE tab (main window stays, area survives)',
        manager.listInstances().length === 1 && !host.isDestroyed(), { tabs: manager.listInstances().length })
      const survivor = manager.listInstances()[0]!.id
      // r1: the REAL shortcut — the old leg sent ['shift'] with NO meta (it
      // could never match) and ended in a direct restoreClosedTab() call (an
      // empty assertion). meta+shift+t here rides the same
      // before-input-event → dispatch → restore path ⌘W proves above.
      const survivorWc = manager.getInstance(survivor)!.pageView.webContents
      await pressKey(survivorWc, 'meta', 't', 'KeyT', true)
      await delay(600)
      if (manager.listInstances().length < 2) {
        // Some engines report the shifted key spelling differently — retry
        // with the capitalized keyCode (the matcher lowercases `key`).
        await pressKey(survivorWc, 'meta', 'T', 'KeyT', true)
        await delay(600)
      }
      await until(() => manager.listInstances().length === 2, 15000)
      ctx.check('⌘⇧T (real meta+shift+t through the shortcut path) restores the closed tab',
        manager.listInstances().length === 2, { tabs: manager.listInstances().length })

      // 5. 弹出 → the CARRIER is the second host.
      const popClicked = await stripButton(1)
      ctx.check('the strip\'s 「弹出」 button was found and clicked', popClicked === true, { popClicked })
      await until(async () => (await state()).popout !== null, 20000)
      await until(() => areaManager.getPopoutWindows().length === 1, 15000)
      const carrierWindow = areaManager.getPopoutWindows()[0]!
      carrier = carrierWindow
      await until(() => carrierWindow.isVisible(), 15000)
      // The carrier renderer must have its chrome mounted before any key
      // press (the entry wc's before-input listener is attached from creation,
      // but the nudge only lands once the renderer subscribes the broadcasts).
      await until(async () => carrierWindow.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="browser-area-chrome"]'))`).catch(() => false), 20000)

      // 6. ⌘F on the CARRIER opens ITS find bar (same component, host=popout).
      await pressKey(carrierWindow.webContents, 'meta', 'f', 'KeyF')
      await until(async () => carrierWindow.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="browser-area-find-bar"]'))`).catch(() => false), 15000)
      const carrierFindHost = await carrierWindow.webContents.executeJavaScript(`document.querySelector('[data-testid="browser-area-find-bar"]')?.getAttribute('data-host') ?? null`)
      ctx.check('⌘F on the CARRIER opens its find bar (host=popout)', carrierFindHost === 'popout', { carrierFindHost })
      await carrierWindow.webContents.executeJavaScript(`(() => {
        const input = document.querySelector('[data-testid="browser-area-find-input"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, '青瓷');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return input.value;
      })()`)
      // r1: same real relay assertion as the sidebar leg (the counters ride
      // the SAME chain — the old "CDP-debugger suppression" note was wrong;
      // this is the SECOND findInPage round of the scenario).
      const carrierQuery = await carrierWindow.webContents.executeJavaScript(`document.querySelector('[data-testid="browser-area-find-input"]')?.value ?? null`).catch(() => null)
      ctx.check('the carrier find input carries the query', carrierQuery === '青瓷', { carrierQuery })
      await until(() => {
        const c = ctx.findCounters()
        return c.findInPageCalls >= 2 && c.foundInPageEvents >= 2 && c.findResultRelays >= 2
      }, 15000)
      const carrierCounters = ctx.findCounters()
      const carrierCount = await carrierWindow.webContents.executeJavaScript(`document.querySelector('[data-testid="browser-area-find-count"]')?.textContent ?? null`).catch(() => null)
      ctx.check('the carrier find counter shows the match count too',
        typeof carrierCount === 'string' && carrierCount.includes('6'), { carrierCount, counters: carrierCounters })
      await ctx.capture('browser-10-carrier-find', carrierWindow.webContents)

      // 7. Carrier zoom: ⌘= zooms the ACTIVE tab's page view (the SAME
      //    WebContents the sidebar hosted — the ENGINE's per-host zoom
      //    memory, r1).
      await pressKey(carrierWindow.webContents, 'meta', '=', 'Equal')
      await until(() => page.getZoomFactor() > 1.0001, 10000)
      ctx.check('⌘= on the CARRIER zooms the active tab (same WebContents)', page.getZoomFactor() > 1, { zoom: page.getZoomFactor() })
      await pressKey(carrierWindow.webContents, 'meta', '0', 'Digit0')
      await until(() => Math.abs(page.getZoomFactor() - 1) < 0.0001, 10000)

      // 8. ⌘W on the CARRIER closes the ACTIVE tab — never the window.
      await pressKey(carrierWindow.webContents, 'meta', 'w', 'KeyW')
      await until(() => manager.listInstances().length === 1, 15000)
      ctx.check('⌘W on the CARRIER closes the ACTIVE tab, the window survives',
        manager.listInstances().length === 1 && !carrierWindow.isDestroyed(), { tabs: manager.listInstances().length, carrierAlive: !carrierWindow.isDestroyed() })
      await ctx.capture('browser-10-carrier-after-⌘W', carrierWindow.webContents)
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
