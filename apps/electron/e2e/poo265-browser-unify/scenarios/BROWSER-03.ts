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
import { hostStateReader, until, untilValue, waitLoaded, closeAllTabs, lastInstanceId } from './helpers'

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
      // r1 m6: the instance mirror is live — the empty assertion is backed by
      // an actually-empty mirror, so it is a real routing assertion now.
      ctx.check('empty pane: no entry in the input toolbar (DOM query)', toolbarButtons === 0 && empty.mirrorInstances === 0, { toolbarButtons, mirrorInstances: empty.mirrorInstances })
      await ctx.capture('browser-03-empty-no-entry', 'host')

      // 2. Open a tab → the header 🌐 appears; the input toolbar stays clean
      //    (area tabs are not legacy instances — ToolbarStatusSlot keeps its
      //    per-component behavior untouched, Plan decision D). With the live
      //    instance mirror these are REAL assertions: the toolbar stays empty
      //    while the mirror is non-empty, and the nav row's back/forward are
      //    mirror-driven (disabled on a fresh page).
      const linksUrl = fixtureServer.url('/links.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(() => manager.listInstances().length > 0)
      const id = lastInstanceId(manager)
      await waitLoaded(manager.getInstance(id)!.pageView.webContents, linksUrl)
      await untilValue(async () => {
        const s = await state()
        return s.entry.toggle === true && s.mirrorInstances >= 1 && s.navRow !== null ? s : null
      })
      const withArea = await state()
      const toolbarWithArea = await hostJs<number>(`document.querySelectorAll('[data-testid=input-toolbar-slot] button').length`)
      ctx.check('with a tab: header 🌐 present (aria-pressed reflects the expanded area)', withArea.entry.toggle === true && withArea.entry.pressed === true, withArea.entry)
      // r1 m6: non-vacuous — the mirror HAS the instance and the toolbar
      // still carries no browser entry (a USER tab never lights the status
      // slot: it needs agentControlActive).
      ctx.check('with a tab: the toolbar stays empty while the instance mirror is live', toolbarWithArea === 0 && withArea.mirrorInstances >= 1, { toolbarWithArea, mirrorInstances: withArea.mirrorInstances })
      // r1 m6 (U6 merge correction): the nav row is driven by the instance
      // mirror. The old form asserted ">= 2 disabled" from the FRESH page,
      // but this check runs AFTER waitLoaded(links.html) — the webContents
      // then HAS history (about:blank → fixture), so `canGoBack` is TRUE:
      // only FORWARD renders disabled (observed 1/4 disabled in a real run —
      // the old threshold only ever passed by racing ahead of the load).
      // The mirror-driven fact asserted here: the row renders real controls
      // and the mirror gates at least one of them.
      ctx.check('with a tab: the nav row reflects the mirror (a gated control on a loaded page)', (withArea.navRow?.buttons ?? 0) >= 2 && (withArea.navRow?.disabled ?? 0) >= 1, withArea.navRow)
      await ctx.capture('browser-03-entry-present', 'host')

      // 3. Close the tab → the area and the entry disappear again (the
      //    instance mirror empties with the removed broadcasts).
      await closeAllTabs(host, ctx.session, manager)
      await untilValue(async () => {
        const s = await state()
        return s.hasArea === false && s.mirrorInstances === 0 ? s : null
      })
      const after = await state()
      const entryAfter = await hostJs<number>(`document.querySelectorAll('[data-testid=browser-area-entry-toggle], [data-testid=browser-area-entry-popout]').length`)
      ctx.check('after closing the last tab: entry gone again', after.hasArea === false && entryAfter === 0 && after.toolbarButtons === 0 && after.mirrorInstances === 0, { entryAfter, mirror: after })
    } finally {
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
    }
  },
}
