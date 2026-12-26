/**
 * POO-486 U2 + U3 — the connector tools facade (server-core side).
 *
 * Assembles the per-call re-authorized `ConnectorToolsFacade` the session
 * tools ride:
 * - search/fetch forward to the host-provided `ConnectorToolsDataPlane`
 *   (the Electron main owns the Feishu driver — server-core never spawns the
 *   bundled CLI itself);
 * - put_to_library files content into the CURRENT project's library through
 *   the EXISTING pc pipeline: a document becomes a read-only markdown copy
 *   via `chatTransferUploadOneFile` (same-name conflict = new version on the
 *   existing asset, no stall — spec §5.4), a sheet/file becomes a
 *   `pcCreateEntry` placeholder with the「在飞书中查看」back-link.
 *
 * Fail-closed everywhere: null dataPlane, null scope, or a non-project
 * session degrades to an explicit human message — never a partial write.
 * The full `requireProjectContextScope` gate still re-runs inside every
 * pc* service call; this factory's checks are the cheap pre-check only.
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ConnectorFeishuSearchHit,
  ConnectorFeishuSearchResult,
  ConnectorFeishuFetchResult,
  ConnectorPutToLibraryResult,
  ConnectorToolsFacade,
} from '@polo-ai/session-tools-core'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { ISessionManager } from '../handlers/session-manager-interface'
import type { RequestContext } from '@polo-ai/server-core/transport'
import { chatTransferUploadOneFile, pcCreateEntry, pcListAssets } from './service'
import { fetchSameNameAssetIndex } from './chat-transfer-registry'

/**
 * The Electron-main-provided bridge: per-space connected state plus the two
 * read operations over the bundled lark-cli. Implemented in
 * apps/electron/src/main/connectors/{feishu,dingtalk,wecom}-data-plane.ts.
 */
export interface ConnectorToolsDataPlane {
  /** Per-turn visibility verdict: is Feishu connected for THIS space? */
  feishuConnected(input: { accountId: string; productSpaceId: string }): boolean
  /** `docs +search --as user` through the instance-isolated CLI home. */
  feishuSearch(input: { accountId: string; productSpaceId: string; query: string }): Promise<{
    ok: boolean
    hits?: ConnectorFeishuSearchHit[]
    error?: string
  }>
  /** `docs +fetch --doc <url|token> --doc-format markdown --as user`. */
  feishuFetchDocument(input: { accountId: string; productSpaceId: string; urlOrToken: string }): Promise<{
    ok: boolean
    title?: string
    url?: string
    markdown?: string
    error?: string
  }>
  /** POO-486 U3: is the DingTalk instance connected for THIS space? */
  dingtalkConnected(input: { accountId: string; productSpaceId: string }): boolean
  /** U3: `dws doc search --format json` through the instance-isolated CLI home. */
  dingtalkSearch(input: { accountId: string; productSpaceId: string; query: string }): Promise<{
    ok: boolean
    hits?: ConnectorFeishuSearchHit[]
    error?: string
  }>
  /** U3: `dws doc read --node <url|id> --format json`. */
  dingtalkFetchDocument(input: { accountId: string; productSpaceId: string; urlOrToken: string }): Promise<{
    ok: boolean
    title?: string
    url?: string
    markdown?: string
    error?: string
  }>
  /** POO-486 U3: is the WeCom robot connected for THIS space? */
  wecomConnected(input: { accountId: string; productSpaceId: string }): boolean
  /** U3: the robot channel's search surface (boundary-aware). */
  wecomSearch(input: { accountId: string; productSpaceId: string; query: string }): Promise<{
    ok: boolean
    hits?: ConnectorFeishuSearchHit[]
    error?: string
  }>
  /** U3: read ONE bot-authorized document through the official MCP surface. */
  wecomFetchDocument(input: { accountId: string; productSpaceId: string; urlOrToken: string }): Promise<{
    ok: boolean
    title?: string
    url?: string
    markdown?: string
    error?: string
  }>
}

export interface ConnectorToolsFacadeInput {
  deps: HandlerDeps<ISessionManager>
  /** Null = the host never wired a connector bridge → the facade is null. */
  dataPlane: ConnectorToolsDataPlane | null
  workspaceId: string
  /** Re-read at EVERY call so a mid-session space/account switch fails closed. */
  resolveScope: () => { accountId: string | null; productSpaceId: string | null; projectId: string | null }
}

/** The scope-triple message when the tools resolve outside a bound project. */
const NOT_IN_PROJECT_MESSAGE = '现在无法放进资料库：当前会话不在项目里。请在一个项目会话中再说一次，内容会落到这个项目的资料库。'

/**
 * POO-486 U2 (zero-cross-repo form): the「来自飞书」provenance rides the
 * EXISTING contract surface only — a 'file'-kind asset with note
 * 「来自飞书 · <url>」 and a「来自飞书」tag, and placeholder entries with a
 * null source whose body carries the back-link. The GENERATED admin contract
 * (owned by the polo-admin repo) only knows file|url|session, so no new kind
 * is introduced client-side; a dedicated kind would need a polo-admin-side
 * card first.
 */
const CONNECTOR_SOURCE_TAG = '来自飞书'
const CONNECTOR_SOURCE_NOTE = '来自飞书'

/** Minimal RequestContext for the service path (same discipline as tool-facade). */
function connectorRequestContext(workspaceId: string): RequestContext {
  return { clientId: 'session-tool-connector', workspaceId, webContentsId: null }
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Documents without an extension get .md so the import classifies as markdown. */
function ensureMarkdownName(name: string): string {
  const trimmed = name.trim()
  return /\.[A-Za-z0-9]{1,12}$/.test(trimmed) ? trimmed : `${trimmed}.md`
}

export function createConnectorToolsFacade(input: ConnectorToolsFacadeInput): ConnectorToolsFacade | null {
  const { deps, dataPlane, workspaceId } = input
  if (!dataPlane) return null

  const scopeGuard = (): { accountId: string; productSpaceId: string } | null => {
    const scope = input.resolveScope()
    if (!scope.accountId || !scope.productSpaceId) return null
    return { accountId: scope.accountId, productSpaceId: scope.productSpaceId }
  }

  return {
    async feishuSearch(query: string): Promise<ConnectorFeishuSearchResult> {
      const scope = scopeGuard()
      if (!scope) return { ok: false, hits: [], error: '当前会话的空间还没有连接飞书。' }
      try {
        const result = await dataPlane.feishuSearch({ ...scope, query })
        if (!result.ok) return { ok: false, hits: [], error: result.error || '飞书搜索暂时不可用，请稍后再试。' }
        return { ok: true, hits: result.hits ?? [] }
      } catch (error) {
        return { ok: false, hits: [], error: error instanceof Error ? error.message : '飞书搜索暂时不可用。' }
      }
    },

    async feishuFetch(urlOrToken: string): Promise<ConnectorFeishuFetchResult> {
      const scope = scopeGuard()
      if (!scope) return { ok: false, error: '当前会话的空间还没有连接飞书。' }
      try {
        return await dataPlane.feishuFetchDocument({ ...scope, urlOrToken })
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : '飞书文档读取暂时不可用。' }
      }
    },

    async putToLibrary(put): Promise<ConnectorPutToLibraryResult> {
      const scope = scopeGuard()
      if (!scope) return { ok: false, message: '当前会话的空间还没有连接飞书。' }
      const { projectId } = input.resolveScope()
      if (!projectId) return { ok: false, message: NOT_IN_PROJECT_MESSAGE }

      // Documents: full read-only markdown copy through the upload pipeline.
      if (put.kind === 'document') {
        let fetched: { ok: boolean; title?: string; url?: string; markdown?: string; error?: string }
        try {
          fetched = await dataPlane.feishuFetchDocument({ ...scope, urlOrToken: put.sourceRef })
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : '飞书文档读取暂时不可用，请稍后再试。' }
        }
        if (!fetched.ok || !fetched.markdown || !fetched.markdown.trim()) {
          return { ok: false, message: fetched.error || '没能读取这份飞书文档的内容，请确认链接后重试。' }
        }

        const name = ensureMarkdownName(put.name)
        const tempDir = mkdtempSync(join(tmpdir(), 'polo-connector-'))
        const filePath = join(tempDir, 'document.md')
        writeFileSync(filePath, fetched.markdown, 'utf-8')
        try {
          const sizeBytes = statSync(filePath).size
          const checksumSha256 = sha256File(filePath)
          // 同名冲突按「新版本覆盖+记录」处理（spec §5.4）——exact name match
          // on the CURRENT asset list re-points the upload at that asset
          // (mode replace = a new version, no confirmation card, no stall).
          const sameName = await fetchSameNameAssetIndex(async (pageQuery) => {
            const page = await pcListAssets(deps, connectorRequestContext(workspaceId), {
              workspaceId,
              productSpaceId: scope.productSpaceId,
              projectId,
              ...pageQuery,
            })
            const payload = page as { assets?: Array<{ id: string; name: string; revision: number }>; nextCursor?: string | null }
            return {
              assets: (payload.assets ?? []).map(asset => ({ id: asset.id, name: asset.name, revision: asset.revision })),
              nextCursor: payload.nextCursor ?? undefined,
            }
          })
          const binding = sameName.get(name)
          const result = await chatTransferUploadOneFile(
            deps as Parameters<typeof chatTransferUploadOneFile>[0],
            connectorRequestContext(workspaceId),
            {
              workspaceId,
              productSpaceId: scope.productSpaceId,
              projectId,
              filePath,
              name,
              sizeBytes,
              checksumSha256,
              mime: 'text/markdown',
              // A brand-new connector-sourced asset rides the EXISTING
              // 'file' source kind — note「来自飞书 · <回源链接>」 plus the
              //「来自飞书」tag carry the provenance (no contract change).
              ...(binding
                ? { mode: 'replace' as const, assetId: binding.assetId, expectedRevision: binding.revision }
                : {
                  mode: 'create' as const,
                  assetSourceKind: 'file' as const,
                  sourceNote: `${CONNECTOR_SOURCE_NOTE} · ${put.sourceRef}`,
                  tags: [CONNECTOR_SOURCE_TAG],
                }),
            },
          )
          if (!result.ok) {
            return { ok: false, message: connectorUploadFailureMessage(result.reason) }
          }
          return {
            ok: true,
            assetId: result.assetId,
            message: binding
              ? `已把《${name}》放进资料库：同名文件已有新版本覆盖（记录自飞书）。`
              : `已把《${name}》放进资料库，标记为来自飞书，团队现在都能读了。`,
          }
        } finally {
          try {
            rmSync(tempDir, { recursive: true, force: true })
          } catch {
            // Temp cleanup is best-effort; the upload already succeeded.
          }
        }
      }

      // Sheets / attachments: a placeholder entry with the back-link — the
      // content stays in Feishu (spec §5.4 second form). Zero-cross-repo:
      // the entry source stays null (the GENERATED contract knows only
      // session|asset); the「来自飞书」label and the back-link live in the
      // body, back-link on the first line.
      const body = `${put.sourceRef}\n来自飞书 · 在飞书中查看`
      try {
        const result = await pcCreateEntry(
          deps as Parameters<typeof pcCreateEntry>[0],
          connectorRequestContext(workspaceId),
          {
            workspaceId,
            productSpaceId: scope.productSpaceId,
            projectId,
            input: {
              title: put.name,
              body,
              source: null,
            },
          },
        )
        const payload = result as { entry?: { id?: unknown } } | null
        const entryId = typeof payload?.entry?.id === 'string' ? payload.entry.id : undefined
        return {
          ok: true,
          ...(entryId ? { entryId } : {}),
          message: `已在资料库为《${put.name}》建了占位条目，正文带「在飞书中查看」的回源链接。`,
        }
      } catch {
        return { ok: false, message: '暂时无法写入资料库，请稍后再试。' }
      }
    },

    // --------------------------------------------------------------
    // POO-486 U3: the DingTalk + WeCom read pairs. Same fail-closed
    // discipline — the data plane re-judges the connected verdict on EVERY
    // call; this facade only re-checks the cheap scope pre-conditions.
    // --------------------------------------------------------------

    async dingtalkSearch(query: string): Promise<ConnectorFeishuSearchResult> {
      const scope = scopeGuard()
      if (!scope) return { ok: false, hits: [], error: '当前会话的空间还没有连接钉钉。' }
      try {
        const result = await dataPlane.dingtalkSearch({ ...scope, query })
        if (!result.ok) return { ok: false, hits: [], error: result.error || '钉钉搜索暂时不可用，请稍后再试。' }
        return { ok: true, hits: result.hits ?? [] }
      } catch (error) {
        return { ok: false, hits: [], error: error instanceof Error ? error.message : '钉钉搜索暂时不可用。' }
      }
    },

    async dingtalkFetch(urlOrToken: string): Promise<ConnectorFeishuFetchResult> {
      const scope = scopeGuard()
      if (!scope) return { ok: false, error: '当前会话的空间还没有连接钉钉。' }
      try {
        return await dataPlane.dingtalkFetchDocument({ ...scope, urlOrToken })
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : '钉钉文档读取暂时不可用。' }
      }
    },

    async wecomSearch(query: string): Promise<ConnectorFeishuSearchResult> {
      const scope = scopeGuard()
      if (!scope) return { ok: false, hits: [], error: '当前会话的空间还没有连接企业微信。' }
      try {
        const result = await dataPlane.wecomSearch({ ...scope, query })
        if (!result.ok) return { ok: false, hits: [], error: result.error || '企业微信搜索暂时不可用，请稍后再试。' }
        return { ok: true, hits: result.hits ?? [] }
      } catch (error) {
        return { ok: false, hits: [], error: error instanceof Error ? error.message : '企业微信搜索暂时不可用。' }
      }
    },

    async wecomFetch(urlOrToken: string): Promise<ConnectorFeishuFetchResult> {
      const scope = scopeGuard()
      if (!scope) return { ok: false, error: '当前会话的空间还没有连接企业微信。' }
      try {
        return await dataPlane.wecomFetchDocument({ ...scope, urlOrToken })
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : '企业微信文档读取暂时不可用。' }
      }
    },
  }
}

/** Map the fixed upload-failure vocabulary onto human sentences (no codes). */
function connectorUploadFailureMessage(reason: string): string {
  switch (reason) {
    case 'source_unreadable':
      return '没能读取这份飞书文档的内容，请确认链接后重试。'
    case 'payload_too_large':
      return '这份文档太大了，资料库放不下。可以先只把需要的部分放进一个新文档。'
    case 'not_authorized':
      return '现在无法写资料库：登录状态可能过期了，请重新登录后再试。'
    case 'no_write_permission':
      return '你在当前项目里没有写入资料库的权限，请联系项目管理员。'
    default:
      return '暂时无法写入资料库，请稍后再试。'
  }
}
