/**
 * BROWSER-08 — 窗口缩到 <768px：自动出现独立窗口（且主窗口仍有焦点）；拉宽后自动收回。
 *
 * The narrow signal is the shell CONTAINER width, exactly like production
 * AppShell: the fixture host page measures its shell row and drives the
 * PRODUCTION `useBrowserAreaNarrowLayout` hook. Narrowing below the threshold
 * must NOT steal focus — the carrier is revealed `showInactive()` only
 * (decision H), asserted by `host.isFocused()`. Widening returns the AUTO
 * carrier to the pane.
 * r1 (review M2): the AUTO pop-out is edge-only — a carrier the USER closes
 * while narrow does NOT re-pop out, the area collapses instead (popout stays
 * null, collapsed true); the narrow entry click is a MANUAL pop-out and its
 * carrier survives widening.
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

      // 2. The carrier appears AUTOMATICALLY, WITHOUT focus (decision H). The
      //    reveal happens on the carrier renderer's ready-to-show — record the
      //    reveal calls while it loads, then wait for visibility.
      //    NOTE on focus: the harness app runs as an activation-policy
      //    accessory (dock hidden) on a desktop that belongs to other apps —
      //    NO window of this app ever holds OS key focus here
      //    (`host.focus()` does not flip `isFocused()`), so "the main window
      //    keeps focus" is asserted through the MAIN-PROCESS reveal path:
      //    an AUTO carrier must be revealed via `showInactive` ONLY — a
      //    `show()` / `focus()` call on the carrier would steal focus. The
      //    real-desktop UX stays in the manual smoke checklist.
      await until(() => areaManager.getPopoutWindows().length === 1, 20000)
      const carrier = areaManager.getPopoutWindows()[0]!
      const revealCalls: string[] = []
      const originalShow = carrier.show.bind(carrier)
      const originalFocus = carrier.focus.bind(carrier)
      const originalShowInactive = carrier.showInactive.bind(carrier)
      ;(carrier as unknown as { show: () => void }).show = () => { revealCalls.push('show'); originalShow() }
      ;(carrier as unknown as { focus: () => void }).focus = () => { revealCalls.push('focus'); originalFocus() }
      ;(carrier as unknown as { showInactive: () => void }).showInactive = () => { revealCalls.push('showInactive'); originalShowInactive() }
      await until(() => carrier.isVisible(), 20000)
      const popped = await state()
      ctx.check('narrow: the carrier appeared automatically and is AUTO (manual:false)', popped.popout !== null && (popped.popout as { manual: boolean }).manual === false, popped.popout)
      ctx.check('narrow: the carrier window is visible (revealed without activation)', carrier.isVisible(), { visible: carrier.isVisible() })
      ctx.check('narrow: the reveal path never steals focus (showInactive only — never show()/focus())',
        !carrier.isFocused() && revealCalls.includes('showInactive') && !revealCalls.includes('show') && !revealCalls.includes('focus'), { revealCalls, carrierFocused: carrier.isFocused() })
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

      // 5. r1 (review M2): NARROW again — the user closes the carrier
      //    (red traffic light path). NO auto re-pop-out: the area COLLAPSES
      //    (popout stays null, collapsed true, tabs kept).
      host.setContentSize(NARROW_WIDTH, original[1]!)
      await until(async () => (await state()).compact === true, 15000)
      manualCarrier.close()
      await until(async () => (await state()).popout === null, 15000)
      await delay(800) // settle — a (wrong) auto pop-out would surface here
      const afterClose = await state()
      ctx.check('narrow: closing the carrier does NOT re-pop out (popout stays null, no carrier window)',
        afterClose.popout === null && areaManager.getPopoutWindows().length === 0, afterClose)
      await until(async () => (await state()).collapsed === true, 15000)
      ctx.check('narrow: the closed carrier COLLAPSED the area (tabs kept, entry chip)',
        (await state()).collapsed === true && (await state()).tabs.length >= 1, await state())

      // 6. r1 (review M2): the narrow entry click (globe) is a MANUAL pop-out
      //    (focused; collapse cleared).
      const entryClicked = await hostJs(`window.__harness.clickEntry()`)
      await until(async () => {
        const s = await state()
        return s.popout !== null && (s.popout as { manual: boolean }).manual === true
      }, 20000)
      await until(() => areaManager.getPopoutWindows().length === 1, 15000)
      const manualRepop = areaManager.getPopoutWindows()[0]!
      const repopped = await state()
      ctx.check('narrow: the entry click pops out MANUALLY (manual:true, collapse cleared)',
        entryClicked === true && (repopped.popout as { manual: boolean }).manual === true && repopped.collapsed === false, repopped)

      // 7. r1 (review M2): widening leaves the entry-click MANUAL carrier alone.
      host.setContentSize(WIDE_WIDTH, original[1]!)
      await until(async () => (await state()).compact === false, 15000)
      await delay(500) // let any (wrong) auto-return settle
      const afterManualWide = await state()
      ctx.check('wide: the entry-click MANUAL carrier is NOT auto-returned',
        afterManualWide.popout !== null && (afterManualWide.popout as { manual: boolean }).manual === true && areaManager.getPopoutWindows().length === 1 && !manualRepop.isDestroyed(), afterManualWide.popout)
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
