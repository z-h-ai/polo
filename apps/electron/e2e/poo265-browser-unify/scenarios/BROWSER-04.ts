/**
 * BROWSER-04 — 浏览器有标签页时头部 🌐 出现；点击收起 / 展开；收起后点对话内容自动展开。
 *
 * The toggle runs through the PRODUCTION entry button (BrowserAreaEntry);
 * 「收起后点对话内容自动展开」is the D3 open orchestration: a link clicked in
 * the conversation while collapsed re-opens/expands the area (Main's openUrl
 * expand-and-activate for the current session). The three-state DOM rules are
 * covered by the U4a isolated tests.
 * 实现单元：U4b。
 */
import type { Scenario } from './types'
import { hostStateReader, until, untilValue, waitLoaded, closeAllTabs, lastInstanceId } from './helpers'

export const browser04: Scenario = {
  id: 'BROWSER-04',
  title: '有标签页时头部 🌐 出现；点击收起 / 展开；收起后点对话内容自动展开',
  unit: 'U4b',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer } = ctx
    const { hostJs, state } = hostStateReader(host)

    try {
      // 1. Open a tab through the conversation link → the 🌐 appears.
      const linksUrl = fixtureServer.url('/links.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(() => manager.listInstances().length > 0)
      const id = lastInstanceId(manager)
      const page = manager.getInstance(id)!.pageView.webContents
      await waitLoaded(page, linksUrl)
      await until(async () => (await state()).entry.toggle === true)
      const shown = await state()
      // r1 m5: the check now asserts the aria-pressed fact its name names
      // (the host reads the attribute off the production entry button).
      ctx.check('with a tab the header 🌐 appears (aria-pressed=expanded)', shown.entry.toggle === true && shown.entry.pressed === true && shown.collapsed === false, shown)

      // 2. Click 🌐 → collapse. Tabs stay alive (parked), entry stays (pressed=false).
      await hostJs(`window.__harness.clickEntry()`)
      await until(async () => (await state()).collapsed === true)
      await until(() => !(manager.getInstance(id)! as unknown as { embeddedViewsAttached?: boolean }).embeddedViewsAttached, 10000)
      const collapsedState = await state()
      ctx.check('collapse: entry stays, mirror collapsed, view parked', collapsedState.entry.toggle === true && collapsedState.entry.pressed === false && collapsedState.collapsed === true && !page.isDestroyed(), collapsedState)
      await ctx.capture('browser-04-collapsed', 'host')

      // 3. Click a conversation link while collapsed → the area auto-expands
      //    and the SAME tab becomes active again (openUrl orchestration).
      const opened = await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await untilValue(async () => {
        const s = await state()
        return s.collapsed === false && s.activeTabId === id ? s : null
      })
      await opened
      await until(() => Boolean((manager.getInstance(id)! as unknown as { embeddedViewsAttached?: boolean }).embeddedViewsAttached), 10000)
      const expanded = await state()
      ctx.check('clicking conversation content while collapsed auto-expands the area', expanded.collapsed === false && expanded.activeTabId === id, expanded)
      ctx.check('auto-expand did not open a second tab', manager.listInstances().length === 1, { instances: manager.listInstances().length })
      await ctx.capture('browser-04-reexpanded', 'host')

      // 4. Click 🌐 again → expand → collapse cycle closes with a final expand.
      await hostJs(`window.__harness.clickEntry()`)
      await until(async () => (await state()).collapsed === true)
      await hostJs(`window.__harness.clickEntry()`)
      await until(async () => (await state()).collapsed === false)
      await until(() => Boolean((manager.getInstance(id)! as unknown as { embeddedViewsAttached?: boolean }).embeddedViewsAttached), 10000)
      ctx.check('toggle round-trip ends expanded and re-embedded', (await state()).collapsed === false && !page.isDestroyed(), await state())
    } finally {
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
    }
  },
}
