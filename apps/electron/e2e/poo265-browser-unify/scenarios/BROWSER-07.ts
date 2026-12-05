/**
 * BROWSER-07 — 助手操作：桌面段（右栏原生浮层 · 接管 · 停止）。
 *
 * Scope (U3b r2 遗留, U9): the ISOLATION part is U1b's local cases and the
 * SERVER gating is U3a's `browser-control.isolated.ts` (Plan Proof); the U4a
 * DOM visuals (badge menu / graying / entry pulse) have isolated coverage.
 * This scenario drives the REAL desktop state machine (Main
 * `setAgentControl` / `setAgentControlState`) on a mounted agent area tab in
 * the visible host and asserts the NATIVE overlay — the page page that Main
 * composites above the renderer, so its styles are read INSIDE the overlay
 * webContents, not from the host DOM's `ring` classes (which the native view
 * paints over):
 *  - operating: full-page overlay at the page rect, accent outline drawn in
 *    the overlay page, chip + capsule + 停止 visible, input lock ON, page
 *    bounds unchanged;
 *  - taken_over: the overlay shrinks into the page rect's BOTTOM BAND (the
 *    capsule strip), the page rect is unchanged, the shield stops blocking
 *    (page unlocked, `lockState.active` false), the stop button disappears,
 *    the primary action becomes hand-back, the badge stays visible;
 *  - stopped: the overlay hides (zero bounds) and the badge disappears.
 * The user tab never grows an overlay or a badge.
 *
 * NOT covered (one-time manual verification, per dispatch): 「接管后在页面中部
 * 点击聚焦」 — CDP `Input.dispatchMouseEvent` does not route through the
 * native view hit-testing, so automation cannot honestly click the native
 * page view beneath the overlay; this scenario does not pretend to.
 * 实现单元：U3b 遗留桌面段（U9 落地）。
 */
import type { Scenario } from './types'
import { hostStateReader, until, untilValue, waitLoaded, closeAllTabs, lastInstanceId } from './helpers'

const OVERLAY_STRIP_HEIGHT = 56 // OVERLAY_CAPSULE_STRIP_HEIGHT (BPM)

export const browser07: Scenario = {
  id: 'BROWSER-07',
  title: '助手操作：operating 原生浮层描边 + 禁点；接管后底带胶囊/页面解锁/徽标可见；停止后徽标消失（用户标签页不受影响）',
  unit: 'U3b/U4a（桌面段 U9）',
  status: 'implemented',
  async run(ctx) {
    const { host, manager } = ctx
    const { hostJs } = hostStateReader(host)

    const badgeInDom = () => hostJs<number>(`document.querySelectorAll('[data-testid^=browser-area-agent-badge-]').length`)

    try {
      // 1. The user tab first — the baseline surface that must stay untouched.
      const linksUrl = ctx.fixtureServer.url('/links.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(() => manager.listInstances().length > 0)
      const userId = lastInstanceId(manager)
      await waitLoaded(manager.getInstance(userId)!.pageView.webContents, linksUrl)
      ctx.check('user tab: no native overlay view and no badge while idle', (manager.getInstance(userId) as unknown as { nativeOverlayView: unknown }).nativeOverlayView === null && (await badgeInDom()) === 0)

      // 2. The assistant area tab for the fixture session, mounted and expanded
      //    through the production IPC (activate + collapse=false).
      const agentId = manager.getOrCreateForSession(ctx.session, { workspaceId: ctx.workspaceId })
      await hostJs(`window.electronAPI.browserArea.activateTab({ sessionId: ${JSON.stringify(ctx.session)}, tabId: ${JSON.stringify(agentId)} })`)
      await hostJs(`window.electronAPI.browserArea.setCollapsed({ sessionId: ${JSON.stringify(ctx.session)}, collapsed: false })`).catch(() => {})
      const agent = () => manager.getInstance(agentId)!
      await until(() => {
        const inst = agent() as unknown as { lastEmbedBounds: unknown }
        return inst.lastEmbedBounds != null
      }, 20000)
      // The page rect truth is `lastEmbedBounds` — the renderer-reported rect
      // (the SAME coordinates the overlay bounds are laid out in;
      // `pageView.getBounds()` carries a platform frame offset). integ-fix
      // discipline: the pane's width spring settles over a few hundred ms, so
      // the baseline must be a SETTLED snapshot — wait until the bounds hold.
      let stableRect: string | null = null
      let stableTicks = 0
      const pageRectBefore = await untilValue<string>(() => {
        const rect = (agent() as unknown as { lastEmbedBounds: { x: number; y: number; width: number; height: number } }).lastEmbedBounds
        const key = JSON.stringify(rect)
        if (key === stableRect) stableTicks += 1
        else { stableRect = key; stableTicks = 0 }
        return stableTicks >= 4 ? key : null
      }, 20000)
      ctx.check('agent tab mounted at a real page rect (bounds reported by the pane)', pageRectBefore !== null && JSON.parse(pageRectBefore).width > 100, pageRectBefore)

      // 3. OPERATING — full-size overlay with the accent outline.
      manager.setAgentControl(ctx.session, { displayName: 'Browser', intent: 'fixture' }, { workspaceId: ctx.workspaceId })
      const overlayReady = () => {
        const inst = agent() as unknown as { nativeOverlayView: { webContents: { isDestroyed(): boolean; executeJavaScript<T>(expr: string): Promise<T> } } | null; nativeOverlayReady?: boolean }
        return inst.nativeOverlayView && inst.nativeOverlayReady
      }
      await until(overlayReady, 20000)

      type OverlayRead = {
        border: string; shadow: string; chip: string; capsule: string
        stopDisplay: string; primaryDisplay: string; primaryAction: string
        shieldPointer: string; shieldCursor: string
      }
      const readOverlay = (): Promise<OverlayRead> => (agent() as unknown as { nativeOverlayView: { webContents: { executeJavaScript<T>(expr: string): Promise<T> } } }).nativeOverlayView.webContents.executeJavaScript<OverlayRead>(`
        (() => {
          const s = (id) => document.getElementById(id)
          const overlay = s('overlay'), chip = s('chip'), capsule = s('capsule')
          const stop = s('capsule-stop'), primary = s('capsule-primary'), shield = s('shield')
          const os = getComputedStyle(overlay)
          return {
            border: os.borderColor, shadow: os.boxShadow,
            chip: getComputedStyle(chip).display, capsule: getComputedStyle(capsule).display,
            stopDisplay: getComputedStyle(stop).display, primaryDisplay: getComputedStyle(primary).display,
            primaryAction: primary.dataset.action || '',
            shieldPointer: getComputedStyle(shield).pointerEvents, shieldCursor: getComputedStyle(shield).cursor,
          }
        })()
      `)

      await until(async () => {
        try { return (await readOverlay()).border !== 'transparent' } catch { return false }
      }, 15000)
      const operating = await readOverlay()
      const overlayBounds = (agent() as unknown as { nativeOverlayView: { getBounds(): { x: number; y: number; width: number; height: number } } }).nativeOverlayView.getBounds()
      const pageRectOperating = await untilValue<string>(() => {
        const rect = (agent() as unknown as { lastEmbedBounds: { x: number; y: number; width: number; height: number } }).lastEmbedBounds
        const key = JSON.stringify(rect)
        if (key === stableRect) stableTicks += 1
        else { stableRect = key; stableTicks = 0 }
        return stableTicks >= 4 ? key : null
      }, 20000)
      const rectOperating = JSON.parse(pageRectOperating) as { x: number; y: number; width: number; height: number }
      ctx.check('operating: overlay covers the full page rect', Math.abs(overlayBounds.x - rectOperating.x) <= 1 && Math.abs(overlayBounds.y - rectOperating.y) <= 1 && Math.abs(overlayBounds.width - rectOperating.width) <= 1 && Math.abs(overlayBounds.height - rectOperating.height) <= 1, { overlayBounds, rectOperating })
      ctx.check('operating: accent outline painted in the NATIVE overlay page (border + glow, not the DOM ring)', operating.border !== 'transparent' && operating.border !== 'rgba(0, 0, 0, 0)' && /inset/.test(operating.shadow), { border: operating.border, shadow: operating.shadow.slice(0, 80) })
      ctx.check('operating: chip + capsule + stop visible; shield blocks (not-allowed)', operating.chip !== 'none' && operating.capsule !== 'none' && operating.stopDisplay !== 'none' && operating.primaryAction === 'take-over' && operating.shieldPointer === 'auto' && operating.shieldCursor === 'not-allowed', operating)
      ctx.check('operating: Main-side input lock is ON', (agent() as unknown as { lockState: { active: boolean } }).lockState.active === true)
      ctx.check('operating: the page rect did not move (settled embed bounds)', pageRectOperating === pageRectBefore, { before: pageRectBefore, after: pageRectOperating })
      ctx.check('operating: the assistant badge is visible in the tab strip', (await badgeInDom()) === 1)
      ctx.check('operating: the user tab still has no overlay of its own', (manager.getInstance(userId) as unknown as { nativeOverlayView: unknown }).nativeOverlayView === null)
      await ctx.capture('browser-07-operating-overlay', 'host')

      // 4. TAKEN OVER — the overlay shrinks to the bottom capsule strip.
      manager.setAgentControlState(ctx.session, 'taken_over')
      await until(async () => {
        try {
          const read = await readOverlay()
          return read.primaryAction === 'hand-back' && read.stopDisplay === 'none'
        } catch { return false }
      }, 15000)
      const taken = await readOverlay()
      const strip = (agent() as unknown as { nativeOverlayView: { getBounds(): { x: number; y: number; width: number; height: number } } }).nativeOverlayView.getBounds()
      const pageRectAfterTakeover = JSON.parse(await untilValue<string>(() => {
        const rect = (agent() as unknown as { lastEmbedBounds: { x: number; y: number; width: number; height: number } }).lastEmbedBounds
        const key = JSON.stringify(rect)
        if (key === stableRect) stableTicks += 1
        else { stableRect = key; stableTicks = 0 }
        return stableTicks >= 4 ? key : null
      }, 20000)) as { x: number; y: number; width: number; height: number }
      ctx.check('taken_over: overlay is the bottom band INSIDE the unchanged page rect', strip.width === pageRectAfterTakeover.width && strip.height <= OVERLAY_STRIP_HEIGHT && strip.y + strip.height <= pageRectAfterTakeover.y + pageRectAfterTakeover.height + 1 && strip.y >= pageRectAfterTakeover.y && JSON.stringify(pageRectAfterTakeover) === pageRectOperating, { strip, pageRectAfterTakeover, operating: pageRectOperating })
      ctx.check('taken_over: no accent outline on the strip; shield released (page unlocked)', (taken.border === 'transparent' || taken.border === 'rgba(0, 0, 0, 0)') && taken.shadow === 'none' && taken.shieldPointer === 'none', taken)
      ctx.check('taken_over: Main-side input lock is OFF', (agent() as unknown as { lockState: { active: boolean } }).lockState.active === false)
      ctx.check('taken_over: the badge is STILL visible (the user holds the page)', (await badgeInDom()) === 1)
      await ctx.capture('browser-07-taken-over-strip', 'host')

      // 5. STOPPED — overlay gone, badge gone.
      manager.setAgentControlState(ctx.session, 'stopped')
      await until(() => {
        const b = (agent() as unknown as { nativeOverlayView: { getBounds(): { width: number; height: number } } }).nativeOverlayView.getBounds()
        return b.width === 0 && b.height === 0
      }, 15000)
      await until(async () => (await badgeInDom()) === 0, 15000)
      const stoppedBounds = (agent() as unknown as { nativeOverlayView: { getBounds(): { width: number; height: number } } }).nativeOverlayView.getBounds()
      ctx.check('stopped: overlay hidden (zero bounds) and the badge is gone', stoppedBounds.width === 0 && stoppedBounds.height === 0 && (await badgeInDom()) === 0, stoppedBounds)
      ctx.check('stopped: closing the tab does not ask again (control released the tab)', (agent() as unknown as { agentControl: { mode: string } }).agentControl.mode === 'stopped')
    } finally {
      manager.setAgentControlState(ctx.session, 'stopped')
      // U2's area-path confirm pops for ANY agent tab (the stopped exemption
      // lives in BPM.requestDestroy only) — answer CLOSE for the cleanup, then
      // restore the safe default.
      ctx.setDialogResponse(1)
      const instances = manager.listInstances()
      for (const inst of instances.filter(i => (i as unknown as { role?: string }).role === 'agent')) {
        await hostJs(`window.electronAPI.browserArea.closeTab({ sessionId: ${JSON.stringify(ctx.session)}, tabId: ${JSON.stringify(inst.id)} })`).catch(() => {})
      }
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 15000)
      ctx.setDialogResponse(0)
    }
  },
}
