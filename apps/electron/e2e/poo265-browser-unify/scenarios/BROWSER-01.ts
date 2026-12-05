/**
 * BROWSER-01 — 对话里点第 2 个链接：出现新标签页，第 1 个标签页内容不变；
 * 再点同一链接只切换不新开。
 *
 * Spec D3: every conversation link is a USER tab (never the assistant tab);
 * a URL that differs only by fragment switches and navigates in place; an
 * identical URL only switches. Main-process parts (create / dedup / never
 * reuse the assistant tab) are covered by the U2 unit tests.
 * 实现单元：U4b。链接走宿主页的生产路径 browserArea.openUrl。
 */
import type { Scenario } from './types'
import { hostStateReader, lastInstanceId, until, untilValue, waitLoaded, closeAllTabs } from './helpers'

export const browser01: Scenario = {
  id: 'BROWSER-01',
  title: '对话里点第 2 个链接：新标签页、原标签页不变；同链接只切换不新开',
  unit: 'U4b',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer } = ctx
    const { hostJs, state } = hostStateReader(host)

    try {
      // 1. First link → first USER tab.
      const linksUrl = fixtureServer.url('/links.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(() => manager.listInstances().length > 0)
      const firstId = lastInstanceId(manager)
      const firstPage = manager.getInstance(firstId)!.pageView.webContents
      await waitLoaded(firstPage, linksUrl)
      // r1 m5: capture the webContents id BEFORE the second link — the old
      // `firstPage.id === firstPage.id` comparison could never fail.
      const firstWebContentsId = firstPage.id
      await firstPage.executeJavaScript('window.__poo265Tab1 = { marker: "first-page-live" }; true')
      const firstMarker = await firstPage.executeJavaScript('window.__poo265Tab1.marker') as string

      // 2. Second link (a different page) → a NEW tab; the first page is
      //    untouched (same webContents, same URL, JS state intact).
      const formUrl = fixtureServer.url('/form.html')
      const before = manager.listInstances().length
      await hostJs(`window.__harness.openLink(${JSON.stringify(formUrl)})`)
      await until(() => manager.listInstances().length > before)
      const secondId = lastInstanceId(manager)
      const secondPage = manager.getInstance(secondId)!.pageView.webContents
      await waitLoaded(secondPage, formUrl)
      ctx.check('second link opened a NEW tab', secondId !== firstId && manager.listInstances().length === before + 1, { firstId, secondId, instances: manager.listInstances().length })
      const firstUrl = firstPage.getURL()
      const firstMarkerAfter = firstPage.isDestroyed() ? 'DESTROYED' : await firstPage.executeJavaScript('window.__poo265Tab1 ? window.__poo265Tab1.marker : "gone"') as string
      ctx.check('first tab untouched: same webContents, same URL, page state live', !firstPage.isDestroyed() && firstPage.id === firstWebContentsId && firstUrl.startsWith(linksUrl) && firstMarkerAfter === firstMarker, { firstUrl, firstMarkerAfter, expectedMarker: firstMarker, webContentsId: firstPage.id, expectedWebContentsId: firstWebContentsId })

      // The mirror shows two user tabs with the SECOND active.
      const mirrored = await untilValue(async () => {
        const s = await state()
        return s.tabs.length === 2 && s.activeTabId === secondId && s.tabs.every(t => t.role === 'user') ? s : null
      })
      ctx.check('mirror: two USER tabs, second one active', Boolean(mirrored), mirrored)

      // r1 m8: the two-tabs screenshot belongs to THIS state (second tab
      // active) — it used to fire after the switch back to the first tab,
      // mid-transition. The active-page capture follows in step 3.
      await ctx.capture('browser-01-two-tabs', 'host')

      // 3. Same link again → only switches, nothing new opens.
      await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(async () => (await state()).activeTabId === firstId)
      const afterCount = manager.listInstances().length
      ctx.check('same link only switches (active tab back to the first), no new tab', afterCount === before + 1 && !firstPage.isDestroyed(), { afterCount, expected: before + 1 })

      // The first page kept its live document across the switch (no reload).
      const markerAfterSwitch = await firstPage.executeJavaScript('window.__poo265Tab1 ? window.__poo265Tab1.marker : "gone"') as string
      ctx.check('switching back does not reload the first page', markerAfterSwitch === firstMarker, { markerAfterSwitch })

      await ctx.capture('browser-01-active-first-page', firstPage)
      ctx.evidence('browser-01', { firstId, secondId, tabs: (await state()).tabs })
    } finally {
      // 场景自洁：自己开的标签页在 finally 里关（助手标签页会弹确认框，本场景没有）。
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
    }
  },
}
