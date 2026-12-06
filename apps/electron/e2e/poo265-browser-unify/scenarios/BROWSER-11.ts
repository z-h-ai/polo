/**
 * BROWSER-11 — 敏感浏览器操作确认卡回归通过（Spec B14）。
 *
 * Two layers (dispatch / Plan Proof U9):
 * 1. THE DEEP REGRESSION is the existing `e2e/browser-authorization` harness —
 *    real SessionManager + production BrowserActionAuthorization + the REAL
 *    confirmation card (BrowserActionPermissionRequest): card appears, deny /
 *    allow / always-allow semantics, cross-session grant rejection, cancelled
 *    grants. U9 runs it against this tree and records the result in the unit
 *    report; this scenario carries the reference, it does not duplicate the
 *    harness.
 * 2. THIS scenario proves the DESKTOP side of the same contract in the poo265
 *    tree: `BrowserPaneManager.executeAuthorizedAction` — the only execution
 *    path an authorized browser action may take — still refuses everything
 *    that does not carry a LIVE native permission (missing handle, expired
 *    grant, bound to another browser). No helper may bypass it; that is the
 *    invariant the confirmation card feeds.
 * 实现单元：U9。
 */
import type { Scenario } from './types'
import { hostStateReader, until, waitLoaded, closeAllTabs, lastInstanceId } from './helpers'

export const browser11: Scenario = {
  id: 'BROWSER-11',
  title: '敏感浏览器操作确认卡回归（深流程由既有 browser-authorization harness 承接并另跑记录；本场景钉桌面授权门）',
  unit: 'U9',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer } = ctx
    const { hostJs } = hostStateReader(host)
    const bpm = manager as unknown as {
      executeAuthorizedAction(
        id: string, parts: string[], facts: Record<string, unknown>, method: string,
        args: unknown[], handle: string, expiresAt: number,
      ): Promise<unknown>
    }

    try {
      const linksUrl = fixtureServer.url('/links.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(() => manager.listInstances().length > 0)
      const id = lastInstanceId(manager)
      await waitLoaded(manager.getInstance(id)!.pageView.webContents, linksUrl)

      const facts = { browserId: id, zoomFactor: manager.getInstance(id)!.pageView.webContents.getZoomFactor() }
      const refuses = async (label: string, promise: Promise<unknown>, needle: string) => {
        try {
          await promise
          ctx.check(`authorized path refuses: ${label}`, false, { error: 'resolved — the gate let a request through' })
        } catch (error) {
          const message = String((error as Error)?.message ?? error)
          ctx.check(`authorized path refuses: ${label}`, message.includes('[BROWSER_PRE_DISPATCH]') && message.includes(needle), { message: message.slice(0, 220) })
        }
      }

      // 1. No native permission at all (the confirm card never answered).
      await refuses(
        'missing native permission handle',
        bpm.executeAuthorizedAction(id, ['navigate'], facts, 'navigate', ['https://example.com/'], 'not-a-uuid-handle', Date.now() + 30000),
        'Missing native permission',
      )

      // 2. An expired grant (the card answered, but the lease ran out).
      await refuses(
        'expired native permission',
        bpm.executeAuthorizedAction(id, ['navigate'], facts, 'navigate', ['https://example.com/'], 'a5f0b1c2-d3e4-4f56-87a9-b0c1d2e3f4a5', Date.now() - 1000),
        'expired',
      )

      // 3. A handle BOUND TO ANOTHER browser (and revoked): a live completed
      //    permit would replay its original promise, so the foreign-binding
      //    refusal is exercised through the production cancel path —
      //    cancelBrowserAction for the OTHER tab records a revoked permit
      //    under the handle, and re-using it for THIS tab must be refused.
      const otherUrl = fixtureServer.url('/form.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(otherUrl)})`)
      await until(() => manager.listInstances().length >= 2)
      const otherId = manager.listInstances().map(i => i.id).find(candidate => candidate !== id)!
      await waitLoaded(manager.getInstance(otherId)!.pageView.webContents, otherUrl)
      const cancel = manager as unknown as { cancelBrowserAction(instanceId: string, handle: string): void }
      const lease = 'a5f0b1c2-d3e4-4f56-87a9-b0c1d2e3f4a5'
      cancel.cancelBrowserAction(otherId, lease)
      await refuses(
        'permission bound to another browser (revoked under the other tab)',
        bpm.executeAuthorizedAction(id, ['navigate'], facts, 'navigate', ['https://example.com/'], lease, Date.now() + 30000),
        'permission cancelled',
      )

      await ctx.capture('browser-11-authorization-gate', 'host')
    } finally {
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
    }
  },
}
