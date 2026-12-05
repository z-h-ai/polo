/**
 * BROWSER-03 — 右栏为空时，对话头部与输入框均无浏览器入口。
 *
 * Scan scope (Plan Proof): the conversation header (production PanelHeader +
 * BrowserAreaEntry) AND the input toolbar (production ToolbarStatusSlot).
 * The entry three-state DOM rules themselves are covered by the U4a isolated
 * tests; this scenario proves the REAL host page shows nothing on a fresh
 * pane and that the header entry appears with a tab and disappears again with
 * the last one (Spec D5).
 * 实现单元：U4b。
 */
import type { Scenario } from './types'
import { hostStateReader, until, waitLoaded, closeAllTabs, lastInstanceId } from './helpers'

export const browser03: Scenario = {
  id: 'BROWSER-03',
  title: '右栏为空时，对话头部与输入框均无浏览器入口（DOM 查询 + 截图）',
  unit: 'U4b',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer } = ctx
    const { hostJs, state } = hostStateReader(host)

    try {
      // 1. Fresh pane (the harness reset already destroyed everything): scan
      //    both surfaces by DOM query.
      const empty = await state()
      const entryCount = await hostJs<number>(`document.querySelectorAll('[data-testid=browser-area-entry-toggle], [data-testid=browser-area-entry-popout]').length`)
      const toolbarButtons = await hostJs<number>(`document.querySelectorAll('[data-testid=input-toolbar-slot] button').length`)
      ctx.check('empty pane: no entry in the header (DOM query)', entryCount === 0 && !empty.hasArea, { entryCount, mirror: empty })
      ctx.check('empty pane: no entry in the input toolbar (DOM query)', toolbarButtons === 0, { toolbarButtons })
      await ctx.capture('browser-03-empty-no-entry', 'host')

      // 2. Open a tab → the header 🌐 appears; the input toolbar stays clean
      //    (area tabs are not legacy instances — ToolbarStatusSlot keeps its
      //    per-component behavior untouched, Plan decision D).
      const linksUrl = fixtureServer.url('/links.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(() => manager.listInstances().length > 0)
      const id = lastInstanceId(manager)
      await waitLoaded(manager.getInstance(id)!.pageView.webContents, linksUrl)
      await until(async () => (await state()).entry.toggle === true)
      const withArea = await state()
      const toolbarWithArea = await hostJs<number>(`document.querySelectorAll('[data-testid=input-toolbar-slot] button').length`)
      ctx.check('with a tab: header 🌐 present', withArea.entry.toggle === true, withArea.entry)
      ctx.check('with a tab: the input toolbar still carries no browser entry', toolbarWithArea === 0, { toolbarWithArea })
      await ctx.capture('browser-03-entry-present', 'host')

      // 3. Close the tab → the area and the entry disappear again.
      await closeAllTabs(host, ctx.session, manager)
      await until(async () => (await state()).hasArea === false)
      const after = await state()
      const entryAfter = await hostJs<number>(`document.querySelectorAll('[data-testid=browser-area-entry-toggle], [data-testid=browser-area-entry-popout]').length`)
      ctx.check('after closing the last tab: entry gone again', after.hasArea === false && entryAfter === 0 && after.toolbarButtons === 0, { entryAfter, mirror: after })
    } finally {
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
    }
  },
}
