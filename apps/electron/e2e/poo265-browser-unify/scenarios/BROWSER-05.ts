/**
 * BROWSER-05 — 标签 × 关闭该页；「＋」新建空白页；关最后一个后右栏关闭、🌐 消失。
 *
 * 本场景按派工单覆盖「不含快捷键部分」：⌘⇧T 恢复随 U7（恢复的主进程语义已
 * 由 U2 的 restoreClosedTab 单测覆盖；关最后一个标签后区域连同最近关闭栈一
 * 起删除——U2 报告偏差 5，恢复只对「还开着区域」的会话有意义）。
 * The × and ＋ run through the PRODUCTION strip buttons (U4a components).
 * 实现单元：U4b（快捷键部分 U7）。
 */
import type { Scenario } from './types'
import { hostStateReader, until, untilValue, waitLoaded, closeAllTabs, lastInstanceId } from './helpers'

export const browser05: Scenario = {
  id: 'BROWSER-05',
  title: '标签 × 关闭该页；「＋」新建空白页；关最后一个后右栏关闭、🌐 消失（⌘⇧T 随 U7）',
  unit: 'U4b',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer } = ctx
    const { hostJs, state } = hostStateReader(host)

    // The strip's op buttons (＋ / 弹出 / 收起) are the strip's DIRECT child
    // buttons in that order (tabs live inside the inner row div); their
    // aria-labels are TRANSLATED, so matching the i18n key would be wrong —
    // locate them positionally instead. ＋ = first.
    const clickStripPlus = () => hostJs(`(() => { const b = document.querySelector('[data-testid=browser-area-tab-strip] > button'); b && b.click(); return Boolean(b) })()`)

    try {
      // 1. Two tabs via the conversation links.
      const linksUrl = fixtureServer.url('/links.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(() => manager.listInstances().length > 0)
      const firstId = lastInstanceId(manager)
      await waitLoaded(manager.getInstance(firstId)!.pageView.webContents, linksUrl)
      const formUrl = fixtureServer.url('/form.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(formUrl)})`)
      await until(() => manager.listInstances().length === 2)
      const secondId = lastInstanceId(manager)
      await waitLoaded(manager.getInstance(secondId)!.pageView.webContents, formUrl)
      await untilValue(async () => {
        const s = await state()
        return s.tabs.length === 2 ? s : null
      })

      // 2. × closes the ACTIVE page (the second one) and selects a neighbor.
      //    A user tab's only inner button IS its × (the 「助手」 badge exists
      //    on agent tabs only), so the click is language-neutral.
      const closed = await hostJs<boolean>(`(() => { const tab = document.querySelector('[data-testid=browser-area-tab-${secondId}]'); const buttons = tab ? tab.querySelectorAll('button') : []; const x = buttons[buttons.length - 1]; x && x.click(); return Boolean(x) })()`)
      await until(() => manager.getInstance(secondId) === undefined)
      ctx.check('× closed the active tab through the strip', closed === true && manager.getInstance(secondId) === undefined, { closed, secondId })
      // The instance is gone Main-side; the host MIRROR follows via the REMOVED
      // broadcast — read it only once the tab count caught up (a bare state()
      // read raced the broadcast: 1-in-N runs saw both tabs still listed).
      const afterClose = await untilValue(async () => {
        const s = await state()
        return s.tabs.length === 1 ? s : null
      })
      ctx.check('after ×: one tab left, area still open, entry still present', afterClose.tabs.length === 1 && afterClose.hasArea && afterClose.entry.toggle && afterClose.activeTabId === firstId, afterClose)

      // 3. 「＋」 opens a fresh blank web tab and activates it.
      const plus = await clickStripPlus()
      await until(() => manager.listInstances().length === 2)
      const blankId = lastInstanceId(manager)
      const blankInfo = manager.getInstance(blankId)!
      await untilValue(async () => {
        const s = await state()
        return s.activeTabId === blankId ? s : null
      })
      // A fresh WebContents reports '' until the initial document commits —
      // r1 m5: wait on the page's own did-finish-load for the example card
      // (waitLoaded), not just a non-empty URL. The new-tab placeholder IS
      // the empty-state example card page (Spec D2「新标签页：沿用现有空白
      // 页示例卡」), not about:blank.
      await waitLoaded(blankInfo.pageView.webContents, 'browser-empty-state.html')
      const blankUrl = blankInfo.pageView.webContents.getURL()
      ctx.check('「＋」 created a blank user web tab (empty-state example card) and activated it', plus === true && blankUrl.includes('browser-empty-state.html') && (blankInfo as unknown as { role?: string }).role === 'user', { plus, blankId, url: blankUrl, role: (blankInfo as unknown as { role?: string }).role })
      await ctx.capture('browser-05-blank-tab', 'host')

      // 4. Close the remaining tabs one by one; the LAST close deletes the
      //    area, folds the right pane and removes the header 🌐.
      await closeAllTabs(host, ctx.session, manager)
      await until(async () => (await state()).hasArea === false)
      const end = await state()
      const entryCount = await hostJs<number>(`document.querySelectorAll('[data-testid=browser-area-entry-toggle], [data-testid=browser-area-entry-popout]').length`)
      const stripInDom = await hostJs<boolean>(`Boolean(document.querySelector('[data-testid=browser-area-tab-strip]'))`)
      ctx.check('closing the last tab deletes the area, 🌐 and the strip', end.hasArea === false && entryCount === 0 && stripInDom === false && manager.listInstances().length === 0, { mirror: end, entryCount, stripInDom })
      await ctx.capture('browser-05-closed-all', 'host')

      // 5. ⌘⇧T restore: U7 (the IPC path restoreClosedTab exists since U2 and
      //    is covered by the main-process unit tests; the region-level
      //    recently-closed stack dies with the area — U2 report deviation 5).
      //    r1 m5: recorded as EVIDENCE, not as a check — a constant-true
      //    check inflated the PASS count with an unexercised step.
      ctx.evidence('browser-05', { restoreShortcut: 'deferred to U7', reason: 'dispatch U4b covers BROWSER-05 without the shortcut part; region recentlyClosed dies with the area (U2 deviation 5)' })
    } finally {
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
    }
  },
}
