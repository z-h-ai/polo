/**
 * BROWSER-08 — 窗口缩到 <768px：自动出现独立窗口（且主窗口仍有焦点）；拉宽后自动收回。
 *
 * The narrow signal is the shell CONTAINER width, exactly like production
 * AppShell: the fixture host page measures its shell row and drives the
 * PRODUCTION `useBrowserAreaNarrowLayout` hook. Narrowing below the threshold
 * must NOT steal focus — the carrier is revealed `showInactive()` only
 * (decision H), asserted by `host.isFocused()`. Widening returns the AUTO
 * carrier to the pane.
 * 实现单元：U6（E2E 改窗口尺寸 + 自动弹窗后主窗口仍有焦点 — Plan Proof 表）。
 */
import type { Scenario } from './types'
import { hostStateReader, until, closeAllTabs, delay } from './helpers'

export const browser08: Scenario = {
  id: 'BROWSER-08',
  title: '窗口缩到 <768px：自动出现独立窗口；拉宽后自动收回（主窗口保持焦点）',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer, browserArea: areaManager } = ctx
    const { hostJs, state } = hostStateReader(host)
    const NARROW_WIDTH = 640
    const WIDE_WIDTH = 1440
    let restored = false

    try {
      // 0. Record the original size and open a tab (the area exists).
      const original = host.getContentSize()
      restored = true
      const linksUrl = fixtureServer.url('/links.html')
      const opened = await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(() => manager.listInstances().length > 0)
      const id = manager.listInstances()[0]!.id
      await opened
      await until(async () => (await state()).entry.toggle === true)
      ctx.check('precondition: the area is open in the pane (wide layout)', (await state()).popout === null, await state())

      // 1. Narrow the window below the 768px threshold.
      host.setContentSize(NARROW_WIDTH, original[1]!)
      await until(async () => (await state()).compact === true, 15000)
      ctx.check('the host shell reports the narrow signal (<768px container)', (await state()).compact === true, await state())

      // 2. The carrier appears AUTOMATICALLY, WITHOUT focus (decision H).
      await until(() => areaManager.getPopoutWindows().length === 1, 20000)
      const carrier = areaManager.getPopoutWindows()[0]!
      const popped = await state()
      ctx.check('narrow: the carrier appeared automatically and is AUTO (manual:false)', popped.popout !== null && (popped.popout as { manual: boolean }).manual === false, popped.popout)
      ctx.check('narrow: the carrier window is visible (revealed without activation)', carrier.isVisible(), { visible: carrier.isVisible() })
      // The main window must STILL have focus — the auto pop-out never steals it.
      ctx.check('narrow: the MAIN window kept focus (showInactive only)', host.isFocused(), { hostFocused: host.isFocused(), carrierFocused: carrier.isFocused() })
      ctx.check('narrow: the chip reads 「在独立窗口中 · 显示」 (narrow spelling)', (await state()).entry.popout === true, await state())
      await ctx.capture('browser-08-narrow-host', 'host')
      await ctx.capture('browser-08-narrow-carrier', carrier.webContents)

      // 3. Widen again: the AUTO carrier returns to the pane automatically.
      host.setContentSize(WIDE_WIDTH, original[1]!)
      await until(async () => (await state()).compact === false, 15000)
      await until(async () => (await state()).popout === null, 20000)
      await until(() => areaManager.getPopoutWindows().length === 0, 15000)
      await until(() => Boolean((manager.getInstance(id)! as unknown as { embeddedViewsAttached?: boolean }).embeddedViewsAttached), 15000)
      const widened = await state()
      ctx.check('wide: the AUTO carrier returned to the pane (popout null, re-embedded)', widened.popout === null && !manager.getInstance(id)!.pageView.webContents.isDestroyed(), widened)
      ctx.check('wide: the same tab survived the round trip', !manager.getInstance(id)!.pageView.webContents.isDestroyed() && manager.listInstances().length === 1, { tabs: manager.listInstances().length })

      // 4. A MANUAL carrier is NOT auto-returned on widening (Spec D7 例外).
      await until(async () => (await state()).entry.toggle === true)
      await hostJs(`(() => { const b = document.querySelectorAll('[data-testid="browser-area-tab-strip"] > button')[1]; b?.click(); return Boolean(b) })()`)
      await until(async () => {
        const s = await state()
        return s.popout !== null && (s.popout as { manual: boolean }).manual === true
      }, 20000)
      await until(() => areaManager.getPopoutWindows().length === 1, 15000)
      const manualCarrier = areaManager.getPopoutWindows()[0]!
      host.setContentSize(NARROW_WIDTH, original[1]!)
      await until(async () => (await state()).compact === true, 15000)
      await delay(400) // let any (wrong) auto-return settle
      host.setContentSize(WIDE_WIDTH, original[1]!)
      await until(async () => (await state()).compact === false, 15000)
      await delay(400)
      const afterWide = await state()
      ctx.check('a MANUAL carrier survives the narrow→wide cycle (only AUTO carriers auto-return)',
        afterWide.popout !== null && (afterWide.popout as { manual: boolean }).manual === true && areaManager.getPopoutWindows().length === 1 && !manualCarrier.isDestroyed(), afterWide.popout)
    } finally {
      if (restored) {
        try { host.setContentSize(1440, 900) } catch { /* host may be dying */ }
      }
      await delay()
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
    }
  },
}
