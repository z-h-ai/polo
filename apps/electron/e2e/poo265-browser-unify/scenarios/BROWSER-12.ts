/**
 * BROWSER-12 — POO-198 遮挡场景回归（多标签）。
 *
 * Only the ACTIVE area tab is embedded (the others are parked), so the DOM
 * cover yields exactly that tab's view and brings it back at its last bounds;
 * switching tabs while covered hands the occlusion state to the newly active
 * tab (the parked predecessor needs no message — U1a). The per-tab rule's
 * decision logic is covered by use-native-pane-occlusion.isolated.ts (U4b);
 * this scenario proves the real native hand-off.
 * 实现单元：U4b。
 */
import type { Scenario } from './types'
import type { WebContents } from 'electron'
import { hostStateReader, until, untilValue, waitLoaded, closeAllTabs, lastInstanceId, delay } from './helpers'

type BpmInstance = {
  pageView: { webContents: WebContents; getBounds(): { x: number; y: number; width: number; height: number } }
  hostMode: string
  embeddedViewsAttached: boolean
  embedOccluded: boolean
}

export const browser12: Scenario = {
  id: 'BROWSER-12',
  title: 'POO-198 遮挡回归：遮挡让位、解除复位；多标签下只有活动标签页让位，切标签后遮挡态跟随',
  unit: 'U4b',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer } = ctx
    const { hostJs, state } = hostStateReader(host)

    const displayStateOf = (id: string) => (manager as unknown as { displayState(id: string): string }).displayState(id)
    const inst = (id: string) => manager.getInstance(id)! as unknown as BpmInstance

    try {
      // 1. First tab: the occlusion fixture page (tall enough to fill the slot).
      const occlusionUrl = fixtureServer.url('/occlusion.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(occlusionUrl)})`)
      await until(() => manager.listInstances().length > 0)
      const firstId = lastInstanceId(manager)
      await waitLoaded(inst(firstId).pageView.webContents, occlusionUrl)
      await until(() => inst(firstId).hostMode === 'embedded' && inst(firstId).embeddedViewsAttached)
      ctx.check('single active tab embedded', displayStateOf(firstId) === 'attached', { displayState: displayStateOf(firstId) })
      // U6 merge determinism fix: the pane width ANIMATES (motion spring) —
      // read boundsBefore only once the view bounds stopped changing, never
      // mid-flight (a 14px drift between before/after was observed under load
      // and failed the equality below for animation reasons, not occlusion ones).
      let boundsBefore = inst(firstId).pageView.getBounds()
      for (let settle = 0; settle < 30; settle++) {
        await delay(100)
        const next = inst(firstId).pageView.getBounds()
        if (next.x === boundsBefore.x && next.y === boundsBefore.y && next.width === boundsBefore.width && next.height === boundsBefore.height) break
        boundsBefore = next
      }

      // 2. Cover the pane with window DOM → the active tab yields (POO-198).
      await hostJs(`window.__harness.coverPane(true)`)
      await until(() => displayStateOf(firstId) === 'occluded')
      ctx.check('covering DOM yields the active tab (occluded)', displayStateOf(firstId) === 'occluded', { displayState: displayStateOf(firstId) })
      await ctx.capture('browser-12-covered-host', 'host')

      // 3. Uncover → back at the last bounds.
      await hostJs(`window.__harness.coverPane(false)`)
      await until(() => displayStateOf(firstId) === 'attached')
      const boundsAfter = await untilValue(() => {
        const b = inst(firstId).pageView.getBounds()
        return b.width > 0 && b.height > 0 ? b : null
      })
      ctx.check('uncover restores the active tab at its bounds', boundsAfter.width === boundsBefore.width && boundsAfter.height === boundsBefore.height, { boundsBefore, boundsAfter })

      // 4. Multi-tab: open a second page (it becomes the ACTIVE embedded tab;
      //    the first is parked).
      const linksUrl = fixtureServer.url('/links.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(() => manager.listInstances().length === 2)
      const secondId = lastInstanceId(manager)
      await waitLoaded(inst(secondId).pageView.webContents, linksUrl)
      await untilValue(async () => {
        const s = await state()
        return s.activeTabId === secondId ? s : null
      })
      await until(() => inst(secondId).hostMode === 'embedded' && inst(secondId).embeddedViewsAttached)
      ctx.check('second tab is the embedded active tab, first parked', displayStateOf(secondId) === 'attached' && displayStateOf(firstId) === 'parked' && !inst(firstId).pageView.webContents.isDestroyed(), { first: displayStateOf(firstId), second: displayStateOf(secondId) })

      // 5. Cover again → only the ACTIVE (second) tab yields.
      await hostJs(`window.__harness.coverPane(true)`)
      await until(() => displayStateOf(secondId) === 'occluded')
      ctx.check('cover yields only the active (second) tab', displayStateOf(secondId) === 'occluded' && displayStateOf(firstId) === 'parked' && !inst(secondId).pageView.webContents.isDestroyed() && !inst(firstId).pageView.webContents.isDestroyed(), { first: displayStateOf(firstId), second: displayStateOf(secondId) })

      // 6. Uncover → the active tab comes back.
      await hostJs(`window.__harness.coverPane(false)`)
      await until(() => displayStateOf(secondId) === 'attached')
      ctx.check('uncover restores the second tab', displayStateOf(secondId) === 'attached' && displayStateOf(firstId) === 'parked', { first: displayStateOf(firstId), second: displayStateOf(secondId) })

      // 7. Switch the ACTIVE tab back to the first (via activateTab) while
      //    UNCOVERED, then cover: the NEW active tab yields — the state
      //    follows the active tab, not the window.
      await hostJs(`window.electronAPI.browserArea.activateTab({ sessionId: ${JSON.stringify(ctx.session)}, tabId: ${JSON.stringify(firstId)} })`)
      await untilValue(async () => {
        const s = await state()
        return s.activeTabId === firstId ? s : null
      })
      await until(() => inst(firstId).hostMode === 'embedded' && inst(firstId).embeddedViewsAttached)
      await hostJs(`window.__harness.coverPane(true)`)
      await until(() => displayStateOf(firstId) === 'occluded')
      ctx.check('after a tab switch, covering yields the NEW active tab', displayStateOf(firstId) === 'occluded' && displayStateOf(secondId) === 'parked', { first: displayStateOf(firstId), second: displayStateOf(secondId) })
      await hostJs(`window.__harness.coverPane(false)`)
      await until(() => displayStateOf(firstId) === 'attached')

      // 8. r1 m5: switch the active tab WHILE COVERED — the occlusion state
      //    must follow the newly active tab immediately (the embed swap parks
      //    the predecessor), not wait for the cover to clear.
      await hostJs(`window.__harness.coverPane(true)`)
      await until(() => displayStateOf(firstId) === 'occluded')
      await hostJs(`window.electronAPI.browserArea.activateTab({ sessionId: ${JSON.stringify(ctx.session)}, tabId: ${JSON.stringify(secondId)} })`)
      await untilValue(async () => {
        const s = await state()
        return s.activeTabId === secondId ? s : null
      })
      // U6 merge determinism fix: with the cover still ON the swapped-in tab
      // settles at 'occluded' (the occlusion scan detaches it right after the
      // embed swap) — waiting for the transient attached window races the
      // scan under load. The check below asserts the same behavior.
      await until(() => displayStateOf(secondId) === 'occluded' || (inst(secondId).hostMode === 'embedded' && inst(secondId).embeddedViewsAttached))
      ctx.check('switching the active tab WHILE COVERED yields the new tab immediately', displayStateOf(secondId) === 'occluded' && displayStateOf(firstId) === 'parked', { first: displayStateOf(firstId), second: displayStateOf(secondId) })
      await hostJs(`window.__harness.coverPane(false)`)
      await until(() => displayStateOf(secondId) === 'attached')
      await ctx.capture('browser-12-restored', 'host')
      ctx.evidence('browser-12', { firstId, secondId, finalStates: { first: displayStateOf(firstId), second: displayStateOf(secondId) } })
    } finally {
      // The cover must never survive into the next scenario.
      await hostJs(`window.__harness.coverPane(false)`).catch(() => {})
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
    }
  },
}
