/**
 * POO-486 U3 — the WeCom data plane bridge (Electron main only).
 *
 * The ONE WecomConnectorDriver instance is shared by:
 * - the connectors:* RPC handlers (the credential gate + the long connection),
 * - the session tools' ConnectorToolsDataPlane (search/fetch/connected
 *   verdict behind the per-call facade server-side).
 *
 * Credentials live in the encrypted credential store under the `connector`
 * key; the data plane re-reads them on EVERY call so a disconnect stops
 * resolving immediately.
 *
 * 读取边界 (说人话): the member-created smart robot's OFFICIAL document
 * interface is its MCP endpoint, which today exposes WRITE-side tools
 * (create_doc / edit_doc_content / smartsheet_*) — reading the COMPANY'S
 * existing docs requires an admin-configured app. The plane therefore calls
 * the official MCP surface for what it CAN read (bot-authorized sheets via
 * smartsheet_get_sheet) and answers with the explicit boundary sentence for
 * everything else — never fabricated content.
 */

import { readConnectorInstances } from '@polo-ai/shared/connectors/storage'
import { getCredentialManager } from '@polo-ai/shared/credentials'
import type { ConnectorToolsDataPlane } from '@polo-ai/server-core/project-context/connector-tools'
import { WecomConnectorDriver, parseWecomCredentialValue, type WecomCredentials } from './wecom-driver'

let driverInstance: WecomConnectorDriver | null = null

/** The process-wide driver (connect handlers + data plane share it). */
export function getWecomConnectorDriver(): WecomConnectorDriver {
  if (!driverInstance) driverInstance = new WecomConnectorDriver()
  return driverInstance
}

/**
 * Test seam: drop the shared instance so a test can inject a fake driver.
 * POO-577 U4: the options form builds the replacement WITH driver options
 * (fetch/now doubles for the QR pairing window tests); the bare form keeps
 * the default constructor.
 */
export function resetWecomConnectorDriverForTests(options: ConstructorParameters<typeof WecomConnectorDriver>[0] = {}): void {
  driverInstance = null
  if (Object.keys(options).length > 0) driverInstance = new WecomConnectorDriver(options)
}

/**
 * Is the WeCom instance of THIS account+space currently connected? A missing
 * scope or ANY read failure answers false — the eligibility gate fails
 * closed (probe failure reads NOT connected, never fail open).
 */
export function isWecomConnected(accountId: string, productSpaceId: string): boolean {
  if (!accountId || !productSpaceId) return false
  try {
    return readConnectorInstances(accountId, productSpaceId)
      .some(row => row.connectorId === 'wecom' && row.status === 'connected')
  } catch {
    return false
  }
}

/** The instance's stored credentials, or null when none/garbage (fail closed). */
async function readWecomCredentials(accountId: string, productSpaceId: string): Promise<WecomCredentials | null> {
  try {
    const stored = await getCredentialManager().get({
      type: 'connector',
      accountId,
      spaceId: productSpaceId,
      connectorId: 'wecom',
    })
    if (!stored?.value) return null
    return parseWecomCredentialValue(stored.value)
  } catch {
    return null
  }
}

/**
 * The server-core bridge. Every method re-reads the CURRENT store state and
 * credentials — nothing caches the connected verdict, so a disconnect
 * mid-session stops resolving on the next call. Returns only the WeCom HALF
 * of the plane — the boot composes it with the other halves.
 */
export function createWecomConnectorDataPlane(): Pick<
  ConnectorToolsDataPlane,
  'wecomConnected' | 'wecomSearch' | 'wecomFetchDocument'
> {
  const driver = getWecomConnectorDriver()

  return {
    wecomConnected: ({ accountId, productSpaceId }) => isWecomConnected(accountId, productSpaceId),

    async wecomSearch({ accountId, productSpaceId, query }) {
      // P1-4: the connected ROW is judged first — credentials alone (a
      // dropped connection keeps them) must not expose the tool surface.
      if (!isWecomConnected(accountId, productSpaceId)) return { ok: false, error: WECOM_NOT_CONNECTED_MESSAGE }
      const credentials = await readWecomCredentials(accountId, productSpaceId)
      if (!credentials) return { ok: false, error: WECOM_NOT_CONNECTED_MESSAGE }
      // The official robot channel has no document SEARCH tool today — say
      // the boundary instead of calling anything (the MCP surface stays
      // reachable for a future official search tool; the fetch tool below
      // reads what the robot actually can).
      void query
      void driver
      return { ok: false, error: WECOM_SEARCH_BOUNDARY_MESSAGE }
    },

    async wecomFetchDocument({ accountId, productSpaceId, urlOrToken }) {
      // P1-4: same row-first re-judgment as the search half above.
      if (!isWecomConnected(accountId, productSpaceId)) return { ok: false, error: WECOM_NOT_CONNECTED_MESSAGE }
      const credentials = await readWecomCredentials(accountId, productSpaceId)
      if (!credentials) return { ok: false, error: WECOM_NOT_CONNECTED_MESSAGE }
      if (!credentials.docMcpUrl) return { ok: false, error: WECOM_DOC_NOT_AUTHORIZED_MESSAGE }
      try {
        // The one officially readable surface: a bot-authorized smart sheet,
        // by its sheet id (docs path/101468 smartsheet_get_sheet).
        const content = await driver.callDocTool(credentials, 'smartsheet_get_sheet', {
          sheet_id: extractWecomSheetId(urlOrToken),
        })
        const markdown = composeMcpContentMarkdown(content)
        if (!markdown.trim()) return { ok: false, error: WECOM_FETCH_BOUNDARY_MESSAGE }
        return { ok: true, markdown, ...(extractWecomSheetId(urlOrToken) ? { url: urlOrToken } : {}) }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message === 'WECOM_DOC_MCP_NOT_CONFIGURED') return { ok: false, error: WECOM_DOC_NOT_AUTHORIZED_MESSAGE }
        if (message === 'WECOM_DOC_TOOL_FAILED') return { ok: false, error: WECOM_FETCH_BOUNDARY_MESSAGE }
        return { ok: false, error: WECOM_DOC_UNREACHABLE_MESSAGE }
      }
    },
  }
}

/** The plain boundary sentences (说人话 — never codes). */
export const WECOM_NOT_CONNECTED_MESSAGE = '当前会话的空间还没有连接企业微信。你可以在连接器页面点击企业微信卡片完成连接后再试一次。'
export const WECOM_SEARCH_BOUNDARY_MESSAGE = '企业微信机器人通道暂时没有搜索公司文档的接口：机器人只能读写它自己被授权的文档。公司已有文档需要管理员先在管理后台配置后才能读取。你可以在企业微信里把文档链接发给 Polo，我再看能不能直接读取。'
export const WECOM_DOC_NOT_AUTHORIZED_MESSAGE = '这个机器人还没有被授权「文档」权限：在企业微信客户端的智能机器人设置里给机器人授权文档（授权 7 天有效），把页面上的接口地址填进 Polo 后再试。读公司已有文档仍需管理员先配置。'
export const WECOM_FETCH_BOUNDARY_MESSAGE = '没能读到这份文档的内容：机器人通道只能读取它自己被授权（创建）的文档；公司已有文档需要管理员在管理后台配置后才能读取。'
export const WECOM_DOC_UNREACHABLE_MESSAGE = '企业微信文档接口暂时连不上，请稍后再试。'

/** A WeCom sheet link or raw sheet id — keep the id part only. */
function extractWecomSheetId(urlOrToken: string): string {
  const trimmed = urlOrToken.trim()
  if (!/^https?:\/\//.test(trimmed)) return trimmed
  const match = trimmed.match(/(?:sheet_id=|\/sheets\/)([A-Za-z0-9_-]+)/)
  return match?.[1] ?? trimmed
}

/** Compose the MCP tool-call content blocks into model-readable markdown. */
function composeMcpContentMarkdown(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) {
    return content ? JSON.stringify(content, null, 2) : ''
  }
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (typeof record['text'] === 'string' && record['text'].trim()) parts.push(record['text'])
    else if (record['type'] === 'resource' && record['resource']) parts.push(JSON.stringify(record['resource'], null, 2))
    else if (record['type'] === 'text' && typeof record['text'] === 'string' && record['text'].trim()) parts.push(record['text'])
  }
  return parts.join('\n\n')
}

export type { WecomCredentials }
