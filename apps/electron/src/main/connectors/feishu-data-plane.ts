/**
 * POO-486 U2 — the Feishu data plane bridge (Electron main only).
 *
 * The ONE FeishuConnectorDriver instance is shared by:
 * - the connectors:* RPC handlers (the device-code connect flow), and
 * - the session tools' ConnectorToolsDataPlane (search/fetch/connected
 *   verdict behind the per-call facade server-side).
 *
 * The data plane is what server-core's SessionManager holds (set once at
 * boot via setConnectorToolsDataPlane) — server-core never spawns the CLI
 * itself and never reads the connector store directly; every authorization
 * judgment about instance state stays in this main-process module.
 */

import { readConnectorInstances } from '@polo-ai/shared/connectors/storage'
import type { ConnectorToolsDataPlane } from '@polo-ai/server-core/project-context/connector-tools'
import { FeishuConnectorDriver, type FeishuDriverOptions, type FeishuSearchHit } from './feishu-driver'

let driverInstance: FeishuConnectorDriver | null = null
/** POO-576 U3: options the next lazily-built singleton carries (tests only). */
let driverOptionsForTests: FeishuDriverOptions | null = null

/** The process-wide driver (connect handlers + data plane share it). */
export function getFeishuConnectorDriver(): FeishuConnectorDriver {
  if (!driverInstance) driverInstance = new FeishuConnectorDriver(driverOptionsForTests ?? {})
  return driverInstance
}

/**
 * Test seam: drop the shared instance so a test can inject a fake-CLI
 * driver. POO-576 U3: the optional options are stored and handed to the
 * NEXT lazily-constructed singleton; a no-arg call keeps the previous
 * behavior exactly (plain singleton drop).
 */
export function resetFeishuConnectorDriverForTests(options?: FeishuDriverOptions): void {
  driverOptionsForTests = options ?? null
  driverInstance = null
}

/**
 * Is the Feishu instance of THIS account+space currently connected? A missing
 * scope or ANY read failure answers false — the eligibility gate fails closed
 * (probe failure reads NOT connected, never fail open).
 */
export function isFeishuConnected(accountId: string, productSpaceId: string): boolean {
  if (!accountId || !productSpaceId) return false
  try {
    return readConnectorInstances(accountId, productSpaceId)
      .some(row => row.connectorId === 'feishu' && row.status === 'connected')
  } catch {
    return false
  }
}

/** 说人话 fail-closed answers for a NOT-connected instance (P1-4). */
export const FEISHU_NOT_CONNECTED_MESSAGE = '当前会话的空间还没有连接飞书。你可以在连接器页面点击飞书卡片完成连接，连接后再试一次。'

/**
 * The server-core bridge. Every method re-reads the CURRENT store state —
 * nothing caches the connected verdict, so a disconnect mid-session stops
 * resolving on the next call. POO-486 P1-4: EVERY data method re-judges the
 * connected row FIRST — a visible-but-not-connected call answers the human
 * connect hint and NEVER spawns the CLI. Returns only the Feishu HALF of the
 * plane — the boot composes it with the DingTalk/WeCom halves.
 */
export function createFeishuConnectorDataPlane(): Pick<
  ConnectorToolsDataPlane,
  'feishuConnected' | 'feishuSearch' | 'feishuFetchDocument'
> {
  const driver = getFeishuConnectorDriver()
  return {
    feishuConnected: ({ accountId, productSpaceId }) => isFeishuConnected(accountId, productSpaceId),

    async feishuSearch({ accountId, productSpaceId, query }) {
      if (!isFeishuConnected(accountId, productSpaceId)) return { ok: false, error: FEISHU_NOT_CONNECTED_MESSAGE }
      try {
        const result = await driver.search(accountId, productSpaceId, query)
        return { ok: true, hits: result.hits }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : '飞书搜索暂时不可用，请稍后再试。' }
      }
    },

    async feishuFetchDocument({ accountId, productSpaceId, urlOrToken }) {
      if (!isFeishuConnected(accountId, productSpaceId)) return { ok: false, error: FEISHU_NOT_CONNECTED_MESSAGE }
      try {
        const result = await driver.fetchDocument(accountId, productSpaceId, urlOrToken)
        return {
          ok: !!result.markdown.trim(),
          ...(result.title ? { title: result.title } : {}),
          ...(result.url ? { url: result.url } : {}),
          markdown: result.markdown,
          ...(!result.markdown.trim() ? { error: '没能读取这份飞书文档的内容，请确认链接后重试。' } : {}),
        }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : '飞书文档读取暂时不可用，请稍后再试。' }
      }
    },
  }
}

export type { FeishuSearchHit }
