/**
 * B13 应用标签页冒烟 — `_blank` 仍去系统浏览器，且不产生新标签页 / 子窗口。
 *
 * Coverage shape (U9, dispatch): the poo265 host is a REDUCED production
 * renderer — it has no TopBar and therefore no literal app tab (WebAppView).
 * What the smoke CAN exercise honestly is the production code the app tab's
 * `_blank` behavior rides on: webview-security's COMMON POPUP POLICY
 * (`setWindowOpenHandler` installed on every window / webview guest /
 * BrowserView webContents at `web-contents-created`) — the exact handler that
 * hands an app-tab `_blank` to `shell.openExternal` and denies in-guest
 * popups. The scenario mounts a harness-owned BrowserView guest on a fixture
 * page, clicks its `target=_blank` anchor, and asserts:
 *  1. the recorder received the handoff EXACTLY once (claimed, so the run-end
 *     guard passes it);
 *  2. no new area tab appeared and no new BrowserWindow / child view spawned
 *     (the popup is denied, never hosted);
 *  3. the guest itself stays on its document (no in-guest navigation).
 * The app-tab PARTITION attach gate is NOT exercised here (reduced host) —
 * that surface remains with the webview-security partition unit tests.
 * 实现单元：U9。
 */
import type { Scenario } from './types'
import { until, closeAllTabs } from './helpers'

export const smokeAppBlank: Scenario = {
  id: 'SMOKE-APP-BLANK',
  title: 'B13 冒烟：_blank 弹窗走系统浏览器（记录器收到一次），不产生新标签页 / 子窗口',
  unit: 'U9',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer } = ctx

    const instancesBefore = manager.listInstances().length
    const windowsBefore = countWindows()

    const { BrowserView } = require('electron') as { BrowserView: new () => { webContents: Electron.WebContents } }
    const guest = new BrowserView()
    try {
      const blankUrl = fixtureServer.url('/blank.html')
      await guest.webContents.loadURL(blankUrl)
      await until(async () => !guest.webContents.isLoading() && guest.webContents.getURL().includes('blank.html'))

      const windowsAtClick = countWindows()
      // Electron does not enable the popup blocker: a scripted window.open
      // from the guest reaches setWindowOpenHandler (the P4 probe's trusted
      // anchor click exercises the INPUT layer — BROWSER-02's territory; the
      // handoff under test here is the popup POLICY).
      const opened = (await guest.webContents.executeJavaScript(`(() => { const w = window.open('/links.html', '_blank'); return Boolean(w) })()`)) as boolean
      // The policy DENIES in-guest hosting — window.open resolves null —
      // while the URL still hands off to the system browser (recorded below).
      ctx.check('the popup is denied inside the guest (window.open resolves null)', opened === false, { opened })
      await until(() => ctx.externalOpens().length > 0, 15000)

      const opens = ctx.externalOpens()
      const expected = fixtureServer.url('/links.html')
      ctx.check('_blank handoff: the recorder received exactly one open, for the anchor target', opens.length === 1 && opens[0]!.url === expected, { opens })
      ctx.claimExternalOpens()

      await until(async () => !guest.webContents.isLoading(), 8000).catch(() => {})
      ctx.check('no new area tab and no new window spawned (the popup is denied, never hosted)', manager.listInstances().length === instancesBefore && countWindows() === windowsAtClick, { instances: manager.listInstances().length, before: instancesBefore, windows: countWindows(), windowsBefore })
      ctx.check('the guest stays on its own document (no in-guest navigation)', guest.webContents.getURL().includes('blank.html'), { url: guest.webContents.getURL() })
      void windowsBefore
    } finally {
      try { guest.webContents.close() } catch { /* already gone */ }
      await closeAllTabs(host, ctx.session, manager)
    }
  },
}

function countWindows(): number {
  const { BrowserWindow } = require('electron') as { BrowserWindow: { getAllWindows(): unknown[] } }
  return BrowserWindow.getAllWindows().length
}
