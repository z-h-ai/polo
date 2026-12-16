import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { lstat, realpath } from 'node:fs/promises'
import type {
  AppDecisionRequest,
  ChatTransferProgressEvent,
  ChatTransferResultPayload,
  ProjectContextFacade,
  ProjectContextGrepHit,
  ProjectContextGrepResult,
  ProjectContextLineFileRef,
  ProjectContextReadLinesResult,
  ProjectContextReadResult,
  ProjectContextSearchHit,
  ProposeProjectSkillDraftInput,
  ProposeProjectSkillResult,
  ProposeProjectPromptDraftInput,
  ProposeProjectPromptResult,
  ProjectSkillInspectResult,
  ProjectSkillInstallResult,
  UploadProjectFilesResult,
} from '@polo-ai/session-tools-core'
import { PROJECT_CONTEXT_READ_LINES_MAX_LINES } from '@polo-ai/session-tools-core'
import type {
  PcAssetListResponse,
  PcEntryMutationResponse,
  PcReadPageResponse,
  PcScopedSearchResponse,
} from '@polo-ai/shared/admin/project-context-contract'
import { PC_LIST_LIMIT_MAX } from '@polo-ai/shared/admin/project-context-contract'
import type { ProjectPromptDraftProposedEvent, ProjectSkillDraftProposedEvent } from '@polo-ai/shared/protocol'
import { CreateProjectPromptInputSchema, PROJECT_PROMPT_BODY_MAX_BYTES, deriveProjectPromptDescription } from '@polo-ai/shared/protocol'
import type { RequestContext } from '@polo-ai/server-core/transport'
import {
  APP_DECISION_FILE_CONFLICT_MULTI_OPTIONS,
  APP_DECISION_FILE_CONFLICT_SINGLE_OPTIONS,
  APP_DECISION_NOTE_MAX_CHARS,
  APP_DECISION_RENAME_MAX_CHARS,
  APP_DECISION_SKILL_CONFLICT_OPTIONS,
  APP_DECISION_UPLOAD_CONFIRM_OPTIONS,
} from '@polo-ai/session-tools-core'
import { randomUUID as randomDecisionId } from 'node:crypto'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { ISessionManager } from '../handlers/session-manager-interface'
import { getWorkspaceAllowedDirs, isSensitiveFilePath, validateFilePath } from '../handlers/utils'
import {
  chatTransferUploadOneFile,
  isProjectSessionAuthorizedNow,
  pcCapabilities,
  pcFetchProjectFile,
  pcGetAsset,
  pcGetEntry,
  pcListAssets,
  pcReadAsset,
  pcSearchAssets,
} from './service'
import {
  installProjectSkillFromLocal,
  inspectLocalSkillPackageSummary,
  stageProjectSkillDraft,
  type ProjectSkillChatInstallInput,
} from '../project-skills/service'
import { registerAppDecisionToken } from '../project-skills/decision-registry'
import {
  collectUserAttachmentIndex,
  fetchSameNameAssetIndex,
  fileConflictsOf,
  getRunningChatTransferJobForSession,
  judgeUserAttachment,
  manifestItemsOf,
  matchSameNameConflicts,
  registerChatTransferJob,
  registerUploadDecisionToken,
  CHAT_TRANSFER_REGISTRATION_TTL_MS,
  type ChatTransferItem,
  type ChatTransferJob,
  type ChatTransferScope,
} from './chat-transfer-registry'
import {
  abandonChatTransferJob,
  buildUploadResultPayload,
  progressEventOf,
  runChatTransferJob,
  settleChatTransferJob,
  terminalStatusOf,
  uploadResultFirstLine,
} from './chat-transfer-upload'
import { scanFolderBatch } from './batch-source'
import { isSessionLocalArtifact } from './session-dir-containment'
import { getProjectFileLineText } from './line-text'
import { lookupProjectFileLocal } from './local-files'

/**
 * POO-385: the local-copy text page size, in characters — the SAME page
 * budget the admin text read serves (`PC_BLOCK_TOTAL_BYTES`), so a paged
 * local read and a paged admin read feel identical to the model. Offsets
 * are JS string code units on both paths.
 */
const PC_LOCAL_READ_PAGE_CHARS = 16_000

/**
 * POO-196 — the per-call re-authorized facade the session tools ride.
 *
 * The factory runs the cheap SYNCHRONOUS session-authorization pre-check once
 * (session exists + bound to a project + that project IS the committed active
 * space for the trusted account + the session carries its immutable projectId
 * binding, POO-205) and returns null otherwise — the host then never
 * registers the tools' backing facade. EVERY search/read re-runs the FULL
 * `requireProjectContextScope` gate (fresh trusted token, fence binding,
 * account resolution, workspace binding, requested-space equality) plus the
 * post-call scope CAS — no cached authorization anywhere (D7). Failures never
 * throw through: search degrades to "no hits", read reports a stable pc_*
 * error the handler relays verbatim.
 */

/** The stable pc_* codes a read failure may report — nothing else escapes. */
type PcReadErrorCode = 'pc_not_found' | 'pc_content_not_indexed' | 'pc_service_unavailable' | 'pc_signin_required' | 'pc_local_file_failed'

/**
 * POO-376 line-tool bounds. A no-assetId grep examines at most this many
 * files (conversions ride the shared worker pipeline, so the bound keeps the
 * worst-case call finite); hit collection stops at this many so a query
 * matching thousands of lines cannot balloon memory — the handler reports the
 * true total and its own output cap on top.
 *
 * Review P1-1 (coverage honesty): the bound is now REPORTED, not silent — the
 * facade pages the whole asset list to count it (`filesTotal`) and answers
 * `hasMore` whenever list files went unexamined, so the handler can state
 * 「已检索 X / 共 Y 个文件」 instead of implying every file was searched.
 */
const PC_LINE_TOOLS_MAX_FILES = 20
const PC_LINE_TOOLS_MAX_COLLECTED_HITS = 500
/**
 * Review P2 (r2) — the whole-list COUNT rides pages of PC_LIST_LIMIT_MAX and
 * stops for real at this page cap (20 pages = 2000 entries): a project big
 * enough to fill it answers its count as an honest floor「N+」.
 */
const PC_LINE_TOOLS_LIST_PAGE_CAP = 20

/**
 * Review P2-3 (r2 裁决·方案一) — the ONLY per-file failure that stays
 * isolated is `pc_not_found`: the file was deleted from the library between
 * the listing and its fetch (the one sane single-file outcome). EVERYTHING
 * else — admin-wide transport failures the service boundary collapses to
 * pc_local_file_failed / pc_service_unavailable, the scope/authorization
 * classes, ordinary Errors — fails the WHOLE call with the honest pc_* code,
 * exactly like read_lines answers the same outage; an admin-wide failure must
 * not burn through every candidate with a doomed request each.
 */
function isLineToolFileGoneError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'pc_not_found'
}

function stableReadErrorCode(error: unknown): PcReadErrorCode {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'pc_not_found') return 'pc_not_found'
  if (code === 'pc_content_not_indexed') return 'pc_content_not_indexed'
  if (code === 'pc_signin_required') return 'pc_signin_required'
  // POO-261 C6: the original-file fetch's own local boundary (D10) — the
  // model gets the honest "could not save to this device" outcome.
  if (code === 'pc_local_file_failed') return 'pc_local_file_failed'
  // Everything else — lost fence, revoked membership, workspace mismatch,
  // admin outage, scope CAS drift — collapses to the generic unavailable code.
  // Fail closed: never leak WHICH fence condition failed.
  return 'pc_service_unavailable'
}

/**
 * Minimal RequestContext for the service path: `currentWorkspaceId(ctx, deps)`
 * only reads `ctx.workspaceId` when set, so a workspace-bound facade needs no
 * renderer client. The workspace binding itself is still verified against the
 * session manager (`getBoundWorkspace`).
 */
function facadeRequestContext(workspaceId: string): RequestContext {
  return { clientId: 'session-tool-project-context', workspaceId, webContentsId: null }
}

/**
 * POO-205: the immutable project binding the runtime session record carries
 * (stamped by the SessionManager at creation). Read structurally until the
 * protocol Session DTO catches up with the SessionManager wiring.
 */
type ProjectBoundSessionRecord = {
  id: string
  productSpaceId?: string
  projectId?: string
  origin?: string
  /** Session display title (the 「来自对话：<title>」 source note). */
  name?: string
  /** POO-205: the committed project identity snapshot (name at minimum). */
  projectContext?: { name?: string }
}

export interface ProjectContextToolFacadeInput {
  deps: HandlerDeps<ISessionManager>
  sessionId: string
  workspaceId: string
  /**
   * POO-253: host-owned event emitter for `propose_project_skill` drafts.
   * Ephemeral — sends the structured draft to the renderer without writing
   * to disk or DB.
   */
  emitProjectSkillDraft?: (draft: ProjectSkillDraftProposedEvent) => void
  /**
   * POO-305: host-owned event emitter for `propose_project_prompt` drafts
   * (CMD-06) — same ephemeral discipline.
   */
  emitProjectPromptDraft?: (draft: ProjectPromptDraftProposedEvent) => void
  /**
   * POO-332 T3: host-owned emitter for the transient `chat_transfer_progress`
   * session event (D5). Same live-session guard discipline as the draft
   * emitters; the event is never persisted. The toolUseId rides the event
   * once the app-question landing wires it (D7 #5) — absent in this batch.
   */
  emitChatTransferProgress?: (event: ChatTransferProgressEvent) => void
}

/**
 * Builds the per-session project context facade for session tools, or null
 * when the session is not (or no longer) an authorized project session. The
 * host (SessionManager) closes over its HandlerDeps and calls this per agent
 * construction; the returned facade re-authorizes on every call.
 */

/**
 * POO-331 S2: map a thrown pskill/path error into the tools' structured
 * failure. The raw message keeps its human head but loses the machine
 * `[pskill-import …]` detail tail and any stack — the model never sees raw
 * server error innards (D8).
 */
function skillToolFailure(error: unknown): { ok: false; error: string; message?: string } {
  const code = (error as { code?: unknown } | null)?.code
  const raw = error instanceof Error ? error.message : String(error)
  const markerIndex = raw.lastIndexOf('[pskill-import ')
  const message = (markerIndex >= 0 ? raw.slice(0, markerIndex) : raw).trim()
  return {
    ok: false,
    error: typeof code === 'string' && code.length > 0 ? code : 'source_path_rejected',
    ...(message ? { message } : {}),
  }
}

/**
 * POO-332 T3: wraps the resolved items into a registered transfer job (the
 * per-session task table entry — bindings, abort controller, 24h TTL).
 */
function buildUploadJob(parts: {
  items: ChatTransferItem[]
  sessionId: string
  workspaceId: string
  productSpaceId: string
  projectId: string
  sessionTitle?: string
  transferId?: string
}): ChatTransferJob {
  const now = Date.now()
  return registerChatTransferJob({
    jobId: `ct-${randomUUID()}`,
    sessionId: parts.sessionId,
    workspaceId: parts.workspaceId,
    productSpaceId: parts.productSpaceId,
    projectId: parts.projectId,
    ...(parts.sessionTitle ? { sessionTitle: parts.sessionTitle } : {}),
    ...(parts.transferId ? { transferId: parts.transferId } : {}),
    items: parts.items,
    controller: new AbortController(),
    createdAt: now,
    expiresAt: now + CHAT_TRANSFER_REGISTRATION_TTL_MS,
    state: 'running',
  })
}
/* ───────────────────────────────────────────────────────────────────────────
 * POO-384 U6b — the search tool's best-effort 「未纳入内容检索」count.
 * One answer per project for 60s (the TTL cache below); the scan reads at
 * most 5 pages of 100 active rows and counts every row whose CURRENT
 * version is not `indexed` (still processing, or stored-only). Evidence of
 * more than 500 (a cursor still standing after 500 all-unindexed rows)
 * collapses to the 500+ sentinel; ANY failure — or the scan outliving its
 * 3s budget (F6 review fix) — answers null: the field is simply omitted
 * (and the omission negatively cached for 30s) and the search itself is
 * never degraded.
 * ─────────────────────────────────────────────────────────────────────────── */

const UNINDEXED_COUNT_TTL_MS = 60_000
const UNINDEXED_COUNT_SCAN_PAGES = 5
const UNINDEXED_COUNT_PAGE_LIMIT = 100
/** F6 review fix: the count scan rides ALONGSIDE the search but must never
 * hold the answer hostage — past this budget the scan is abandoned and the
 * field is simply omitted (the search answers normally). */
const UNINDEXED_COUNT_BUDGET_MS = 3_000
/** F6 review fix: a failed or timed-out scan is negatively cached for this
 * long, so a hanging list wire costs at most ONE budget per TTL window
 * instead of one per search. */
const UNINDEXED_COUNT_NEGATIVE_TTL_MS = 30_000
/** The sentinel the handler renders as 「500+」. */
export const PC_UNINDEXED_COUNT_CAP_EXCEEDED = 501
/** F6 review fix: `failedAt` marks a negative entry (the count failed or ran
 * out of budget) — it expires on its own, shorter TTL. */
const unindexedCountCache = new Map<string, { value: number; at: number; failedAt?: number }>()

/** Test seam: the TTL cache is module-level by design (per-project),
 * isolated tests reset it between cases. */
export function resetProjectContextUnindexedCountCacheForTests(): void {
  unindexedCountCache.clear()
}

export function createProjectContextToolFacade(input: ProjectContextToolFacadeInput): ProjectContextFacade | null {
  const { deps, sessionId, workspaceId } = input

  // Synchronous fail-closed pre-check (cheap; the authoritative gate re-runs
  // inside every pcSearchAssets/pcReadAsset call below).
  const session = deps.sessionManager
    .getSessions()
    .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
  if (!isProjectSessionAuthorizedNow({
    workspaceId,
    sessionProductSpaceId: session?.productSpaceId ?? null,
    sessionProjectId: session?.projectId ?? null,
  })) {
    return null
  }

  // POO-332 fix: the extra allowed dirs the tool path boundary judges with —
  // the workspace's own dirs (the files-channel parity of `rpc/files.ts`)
  // PLUS this session's store root. Chat attachments — a dropped skill zip,
  // a file the user attached — live under
  // `<storeRoot>/sessions/<id>/attachments/`, a legal per-session source the
  // boundary must allow EXPLICITLY, not by the coincidence of the store root
  // happening to fall under the home directory (separated-config installs
  // keep it anywhere). The sensitive-list verdict stays AFTER containment —
  // `validateFilePath`'s own order, unchanged. A missing seam (test mocks) or
  // a null root simply omits the store root: the fix never widens the
  // boundary by inventing a directory.
  const toolPathAllowedDirs = (): string[] => {
    const storeRoot = deps.sessionManager.getSessionStoreRoot?.(sessionId) ?? null
    return storeRoot
      ? [...getWorkspaceAllowedDirs(workspaceId), storeRoot]
      : getWorkspaceAllowedDirs(workspaceId)
  }

  /**
   * POO-384 U6b: the best-effort count behind `unindexedCount`. TTL-cached
   * per project; answers null on ANY failure (the field is omitted — never
   * a degraded search) and the 500+ sentinel when 500 scanned rows were all
   * unindexed and a cursor still stands. F6 review fix: the scan races a 3s
   * budget — a slow (or hung) listing is abandoned and the field omitted
   * instead of delaying every search by up to a full scan; a failure OR a
   * timeout is negatively cached for 30s so a dead list wire costs one
   * budget per window, not one per search.
   */
  const countUnindexedAssets = async (productSpaceId: string, projectId: string): Promise<number | null> => {
    // F8 review fix: the cache key carries the workspace dimension too
    // (aligned with the capabilities store's key shape; the facade has no
    // account id at this seam) — two workspaces can never share a verdict.
    const cacheKey = `${workspaceId}::${productSpaceId}::${projectId}`
    const cached = unindexedCountCache.get(cacheKey)
    if (cached) {
      if (cached.failedAt !== undefined) {
        if (Date.now() - cached.failedAt < UNINDEXED_COUNT_NEGATIVE_TTL_MS) return null
      } else if (Date.now() - cached.at < UNINDEXED_COUNT_TTL_MS) {
        return cached.value
      }
    }
    const scan = (async (): Promise<number> => {
      let cursor: string | undefined
      let unindexed = 0
      for (let page = 0; page < UNINDEXED_COUNT_SCAN_PAGES; page += 1) {
        const result = await pcListAssets(deps, facadeRequestContext(workspaceId), {
          workspaceId,
          productSpaceId,
          projectId,
          view: 'active',
          limit: UNINDEXED_COUNT_PAGE_LIMIT,
          ...(cursor ? { cursor } : {}),
        }) as PcAssetListResponse
        for (const row of result.assets) {
          if (row.current.processing !== 'indexed') unindexed += 1
        }
        cursor = result.nextCursor ?? undefined
        if (!cursor) break
      }
      // 5 × 100 rows scanned, all unindexed, and the listing still overflows:
      // honest 500+; fewer than 500 counted answers the (floored) count.
      return cursor !== undefined && unindexed >= UNINDEXED_COUNT_SCAN_PAGES * UNINDEXED_COUNT_PAGE_LIMIT
        ? PC_UNINDEXED_COUNT_CAP_EXCEEDED
        : unindexed
    })()
    // F6 review fix: the budget race. The scan promise never writes the
    // cache itself — only the race's WINNER does, so an abandoned scan that
    // settles late cannot clobber the negative entry.
    let budgetTimer: ReturnType<typeof setTimeout> | undefined
    const budget = new Promise<'timeout'>((resolve) => {
      budgetTimer = setTimeout(() => resolve('timeout'), UNINDEXED_COUNT_BUDGET_MS)
    })
    try {
      const outcome = await Promise.race([
        scan.then(
          (value) => ({ ok: true as const, value }),
          () => ({ ok: false as const }),
        ),
        budget.then(() => ({ ok: false as const, timeout: true as const })),
      ])
      if ('ok' in outcome && outcome.ok) {
        unindexedCountCache.set(cacheKey, { value: outcome.value, at: Date.now() })
        return outcome.value
      }
      // Failure or timeout: best-effort only — omit the field, and pin the
      // omission for 30s so the next search does not pay the budget again.
      unindexedCountCache.set(cacheKey, { value: 0, at: Date.now(), failedAt: Date.now() })
      return null
    } finally {
      if (budgetTimer !== undefined) clearTimeout(budgetTimer)
    }
  }

  return {
    async search({ query, scope, limit }): Promise<{ degraded: boolean; hits: ProjectContextSearchHit[]; unindexedCount?: number }> {
      try {
        // Re-read the session so a rebinding mid-turn is honored: the space +
        // project addressed are the session's CURRENT bindings, and the
        // service gate (`assertRequestedSpace`) refuses anything but the
        // committed active space.
        const current = deps.sessionManager
          .getSessions()
          .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
        const productSpaceId = current?.productSpaceId
        const projectId = current?.projectId
        if (!productSpaceId || !projectId) return { degraded: true, hits: [] }
        // POO-384 U6b: the 未纳入内容检索 count rides ALONGSIDE the search
        // (best-effort — its own failure only omits the field).
        const unindexedPromise = countUnindexedAssets(productSpaceId, projectId)
        const result = await pcSearchAssets(deps, facadeRequestContext(workspaceId), {
          workspaceId,
          productSpaceId,
          projectId,
          q: query,
          scope,
          limit,
        }) as PcScopedSearchResponse
        let unindexedCount: number | undefined
        try {
          const counted = await unindexedPromise
          if (counted !== null) unindexedCount = counted
        } catch {
          // Never degrades the search result.
        }
        return {
          degraded: result.degraded === true,
          hits: result.hits.map((hit) => hit.kind === 'asset'
            ? {
              kind: 'asset',
              id: hit.assetId,
              version: hit.version,
              name: hit.name,
              layer: hit.layer,
              text: hit.snippet,
              score: hit.score,
            }
            : {
              kind: 'entry',
              id: hit.entryId,
              version: hit.version,
              name: hit.title,
              layer: 'fact' as const,
              text: hit.body,
              score: hit.score,
            }),
          ...(unindexedCount !== undefined ? { unindexedCount } : {}),
        }
      } catch (error) {
        // Search has no error channel — every failure (gate, outage, scope
        // CAS) degrades to an empty, explicitly degraded result. Never throw
        // through, never fabricate hits.
        deps.platform.logger?.warn(
          `PC_TOOL_SEARCH: ${error instanceof Error ? error.message : String(error)}`,
        )
        return { degraded: true, hits: [] }
      }
    },

    async read({ assetId, entryId, version, offset, original }): Promise<ProjectContextReadResult> {
      try {
        const current = deps.sessionManager
          .getSessions()
          .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
        const productSpaceId = current?.productSpaceId
        const projectId = current?.projectId
        if (!productSpaceId || !projectId) return { ok: false, error: 'pc_service_unavailable' }
        const ctx = facadeRequestContext(workspaceId)

        // Fact entry: the database is the authority — title/body/source ride
        // the entry DTO verbatim (no parsed text involved).
        if (entryId) {
          const result = await pcGetEntry(deps, ctx, {
            workspaceId,
            productSpaceId,
            projectId,
            entryId,
          }) as PcEntryMutationResponse
          return {
            ok: true,
            kind: 'entry',
            version: result.entry.version,
            title: result.entry.title,
            body: result.entry.body,
            source: result.entry.source,
            // POO-261 review fix (F7): lifecycle state rides to the handler —
            // active reads normally, archived reads with a mark, trashed is
            // refused outright.
            status: result.entry.status,
          }
        }

        // Explicit original fetch, or the automatic fallback when the parsed
        // text cannot be served at all (unsupported/failed/processing → the
        // stable pc_content_not_indexed code). POO-304 (D5): the tool ALWAYS
        // passes `largeFileConfirmed: true` — the Agent read must never
        // stall on the renderer's size dialog (the >50 MB gate rides the
        // row-menu / tab flows only).
        const fetchOriginal = async (textUnavailable: boolean): Promise<ProjectContextReadResult> => {
          const fetched = await pcFetchProjectFile(deps, ctx, {
            workspaceId,
            productSpaceId,
            projectId,
            sessionId,
            assetId: assetId as string,
            largeFileConfirmed: true,
          })
          // Unreachable while `largeFileConfirmed: true` (the needsConfirm
          // branch only fires on an unconfirmed oversized grant) — narrowed
          // defensively so the union stays honest at the type level.
          if ('needsConfirm' in fetched) return { ok: false, error: 'pc_local_file_failed' }
          return {
            ok: true,
            kind: 'original',
            version: fetched.version,
            name: fetched.name,
            layer: fetched.layer,
            path: fetched.path,
            reused: fetched.reused,
            ...(textUnavailable ? { textUnavailable: true } : {}),
          }
        }
        if (original) return await fetchOriginal(false)

        // POO-385 (本机副本优先): a registered LOCAL copy at the requested
        // version answers the text directly from this machine — no admin
        // read, no download, offline-capable (判别 = 登记表 + the requested
        // version, no feature flag: works against old and new backends).
        // An EMPTY view (conversion failure/unsupported) falls through to
        // the admin read below, and its pc_content_not_indexed fallback
        // fetches the original — the chain is unchanged past this point.
        if (assetId) {
          const local = await lookupProjectFileLocal(productSpaceId, projectId, assetId).catch(() => null)
          // POO-385 review F5: an OMITTED version asks for the LATEST
          // (「Omit for the latest」) — a registered copy may be stale
          // (someone published v2 while this machine holds v1). One
          // lightweight `pcGetAsset` probe (a GET, no content read) proves
          // the registered version IS the remote current version before the
          // local bytes answer; a mismatch (or an unreachable probe) falls
          // through to the authoritative admin read, whose behavior is
          // unchanged. An EXPLICIT version keeps the strict equality.
          let versionMatches = false
          if (local) {
            if (version !== undefined) {
              versionMatches = local.version === version
            } else {
              const current = await pcGetAsset(deps, ctx, {
                workspaceId,
                productSpaceId,
                projectId,
                assetId,
              }).then(result => (result as { asset?: { currentVersion?: unknown } } | null)?.asset?.currentVersion).catch(() => null)
              versionMatches = current === local.version
            }
          }
          if (local && versionMatches) {
            const lineText = await getProjectFileLineText({
              path: local.path,
              version: local.version,
              logger: deps.platform.logger,
            }).catch(() => null)
            // POO-385 review F4: a `truncated` local view (POO-376 caps the
            // line text at 2_000_000 chars) is NOT the file — a local answer
            // would silently clip the page chain. Fall through to the admin
            // read (index text or the original-file fallback), which can
            // honestly continue past the cap.
            if (lineText && lineText.lines.length > 0 && !lineText.truncated) {
              // Character paging over the joined line view — the SAME
              // offset semantics the admin text pages use (code units; a
              // page ends on the 16_000th character, `nextOffset: null`
              // closes the file).
              const text = lineText.lines.join('\n')
              const start = Math.max(0, Math.min(offset ?? 0, text.length))
              const end = start + PC_LOCAL_READ_PAGE_CHARS
              return {
                ok: true,
                kind: 'text',
                version: local.version,
                // POO-385 review F7: the registry record now carries the
                // ASSET's name and the version's layer — the same metadata
                // the admin read would answer (pre-F7 records keep the
                // basename / 'material' stand-ins inside the lookup).
                name: local.name,
                layer: local.layer,
                content: text.slice(start, end),
                nextOffset: end < text.length ? end : null,
              }
            }
          }
        }

        try {
          // ALWAYS page (offset defaults to 0): the paged response carries the
          // name/layer/nextOffset the tool output needs — the legacy read
          // shape answers only when offset is absent, which the tool never
          // sends.
          const result = await pcReadAsset(deps, ctx, {
            workspaceId,
            productSpaceId,
            projectId,
            assetId: assetId as string,
            version,
            offset: offset ?? 0,
          }) as PcReadPageResponse
          return {
            ok: true,
            kind: 'text',
            version: result.version,
            name: result.name,
            layer: result.layer,
            content: result.content,
            nextOffset: result.nextOffset,
          }
        } catch (error) {
          if (stableReadErrorCode(error) !== 'pc_content_not_indexed') throw error
          // 文字拿不到 → 自动改给原文件并附说明 (D10). A failed original
          // fetch keeps its own code through the outer catch below.
          return await fetchOriginal(true)
        }
      } catch (error) {
        deps.platform.logger?.warn(
          `PC_TOOL_READ: ${error instanceof Error ? error.message : String(error)}`,
        )
        return { ok: false, error: stableReadErrorCode(error) }
      }
    },

    // ------------------------------------------------------------------
    // POO-376 — line-level grep + exact line-range read over the project's
    // file texts. The SAME per-call re-authorization as search/read: the
    // session's CURRENT bindings are re-read, the full trusted-scope gate
    // re-runs inside every pcFetchProjectFile/pcListAssets call, and the
    // scope CAS re-checks after each admin answer. The plain-text view comes
    // from line-text.ts (conversion + (path,version)-keyed cache fully
    // behind the facade — nothing about either ever reaches a tool result).
    // Read-only: no write of any kind, on any path.
    // ------------------------------------------------------------------

    async grepLines({ query, assetId, contextLines, limit }): Promise<ProjectContextGrepResult> {
      try {
        const current = deps.sessionManager
          .getSessions()
          .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
        const productSpaceId = current?.productSpaceId
        const projectId = current?.projectId
        if (!productSpaceId || !projectId) return { ok: false, error: 'pc_service_unavailable' }
        const ctx = facadeRequestContext(workspaceId)

        // The file set: ONE file, or (review P1-1) a paged pull of the
        // project's file list — the FIRST PC_LINE_TOOLS_MAX_FILES entries in
        // list order are the candidates, the whole list is counted so the
        // answer can state its own coverage honestly. Listing is cheap
        // metadata; only the candidates are ever fetched/converted.
        let candidateIds: string[]
        let filesTotal: number
        let filesTotalCapped: boolean
        if (assetId) {
          candidateIds = [assetId]
          filesTotal = 1
          filesTotalCapped = false
        } else {
          candidateIds = []
          filesTotal = 0
          // Review P2 (r2): pages of PC_LIST_LIMIT_MAX, a hard page cap, an
          // empty/repeated cursor and a mid-count admin failure all just stop
          // the COUNT — the call proceeds on the candidates counted so far,
          // with `filesTotalCapped` marking the count as an honest floor.
          let cursor: string | undefined
          let inventoryFloor = false
          for (let page = 0; page < PC_LINE_TOOLS_LIST_PAGE_CAP; page += 1) {
            let listed: PcAssetListResponse
            try {
              listed = await pcListAssets(deps, ctx, {
                workspaceId,
                productSpaceId,
                projectId,
                limit: PC_LIST_LIMIT_MAX,
                ...(cursor !== undefined ? { cursor } : {}),
              }) as PcAssetListResponse
            } catch (error) {
              // Review P1 (r3): a FIRST-page count failure is the common
              // admin-down shape (the list is the first admin call the grep
              // makes) — it must answer the honest pc_* code exactly like
              // read_lines does for the same outage, never an empty「0+ 个
              // 文件」grep. Only a LATER-page failure degrades to the floor.
              if (page === 0) throw error
              inventoryFloor = true
              deps.platform.logger?.warn(
                `PC_TOOL_GREP_LINES: asset-list count stopped early: ${error instanceof Error ? error.message : String(error)}`,
              )
              break
            }
            for (const asset of listed.assets) {
              if (candidateIds.length < PC_LINE_TOOLS_MAX_FILES) candidateIds.push(asset.id)
              filesTotal += 1
            }
            const next = listed.nextCursor
            if (next === undefined || next === '') break
            // Review P3 (r3 顺手): a REPEATED cursor means the server's
            // pagination is broken — stop counting and do NOT present the
            // count as exact.
            if (next === cursor) {
              inventoryFloor = true
              break
            }
            cursor = next
            if (page === PC_LINE_TOOLS_LIST_PAGE_CAP - 1) inventoryFloor = true
          }
          filesTotalCapped = inventoryFloor
        }

        const needle = query.toLowerCase()
        const before = Math.max(0, Math.min(contextLines ?? 1, 5))
        const fileRefs = new Map<string, ProjectContextLineFileRef>()
        const hits: ProjectContextGrepHit[] = []
        let totalMatches = 0
        let filesSearched = 0
        let filesSkipped = 0
        // Review 附加 (no silent auto-confirm): oversized files are NOT
        // downloaded for a grep — the >50 MB needs-confirm answer counts as
        // skipped (too large, pending the user's explicit download) and the
        // handler's coverage note reports it.
        let filesTooLarge = 0
        for (const candidateId of candidateIds) {
          if (hits.length >= PC_LINE_TOOLS_MAX_COLLECTED_HITS) break
          // Review P2-3 (r2 方案一): per-file isolation is ONLY the deleted-
          // since-listing case — see isLineToolFileGoneError above.
          try {
            const fetched = await pcFetchProjectFile(deps, ctx, {
              workspaceId,
              productSpaceId,
              projectId,
              sessionId,
              assetId: candidateId,
            })
            if ('needsConfirm' in fetched) {
              filesSkipped += 1
              filesTooLarge += 1
              continue
            }
            const lineText = await getProjectFileLineText({
              path: fetched.path,
              version: fetched.version,
              logger: deps.platform.logger,
            })
            if (!lineText) {
              // Unreadable text — skipped and counted, never fabricated (PFL-03:
              // no path, no conversion detail rides out).
              filesSkipped += 1
              continue
            }
            filesSearched += 1
            const fileRef: ProjectContextLineFileRef = {
              assetId: candidateId,
              version: fetched.version,
              name: fetched.name,
              layer: fetched.layer,
            }
            fileRefs.set(candidateId, fileRef)
            for (let index = 0; index < lineText.lines.length; index += 1) {
              if (!(lineText.lines[index] as string).toLowerCase().includes(needle)) continue
              totalMatches += 1
              if (hits.length < PC_LINE_TOOLS_MAX_COLLECTED_HITS) {
                const start = Math.max(0, index - before)
                const end = Math.min(lineText.lines.length, index + before + 1)
                hits.push({
                  line: index + 1,
                  snippet: lineText.lines.slice(start, end).join('\n'),
                  file: fileRef,
                })
              }
            }
          } catch (error) {
            if (!isLineToolFileGoneError(error)) throw error
            deps.platform.logger?.warn(
              `PC_TOOL_GREP_LINES: file deleted since the listing, skipped: ${candidateId}`,
            )
            filesSkipped += 1
          }
        }
        const requestedLimit = Math.max(1, Math.min(limit ?? 20, 100))
        const examined = filesSearched + filesSkipped
        return {
          ok: true,
          hits: hits.slice(0, requestedLimit),
          totalMatches,
          returned: Math.min(hits.length, requestedLimit),
          filesSearched,
          filesSkipped,
          filesTotal,
          filesTotalCapped,
          // A floored count means there are definitely unexamined files.
          hasMore: examined < filesTotal || filesTotalCapped,
          filesTooLarge,
        }
      } catch (error) {
        deps.platform.logger?.warn(
          `PC_TOOL_GREP_LINES: ${error instanceof Error ? error.message : String(error)}`,
        )
        return { ok: false, error: stableReadErrorCode(error) }
      }
    },

    async readLines({ assetId, start, limit }): Promise<ProjectContextReadLinesResult> {
      try {
        const current = deps.sessionManager
          .getSessions()
          .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
        const productSpaceId = current?.productSpaceId
        const projectId = current?.projectId
        if (!productSpaceId || !projectId) return { ok: false, error: 'pc_service_unavailable' }
        const ctx = facadeRequestContext(workspaceId)

        const fetched = await pcFetchProjectFile(deps, ctx, {
          workspaceId,
          productSpaceId,
          projectId,
          sessionId,
          assetId,
        })
        // Review 附加 (no silent auto-confirm): an oversized file is NOT
        // downloaded for a line read — the explicit too-large answer tells the
        // model to let the user download it from the file page first.
        if ('needsConfirm' in fetched) return { ok: false, error: 'pc_file_too_large' }
        const lineText = await getProjectFileLineText({
          path: fetched.path,
          version: fetched.version,
          logger: deps.platform.logger,
        })
        if (!lineText) return { ok: false, error: 'pc_content_not_indexed' }

        const totalLines = lineText.totalLines
        const requestedStart = Math.max(1, start ?? 1)
        if (requestedStart > totalLines) {
          // Beyond EOF: empty answer with the file's TRUE total — the handler
          // turns this into the honest re-anchor message (never an error).
          return {
            ok: true,
            file: { assetId, version: fetched.version, name: fetched.name, layer: fetched.layer },
            startLine: requestedStart,
            lines: [],
            totalLines,
            truncated: false,
            bodyTruncated: lineText.truncated,
          }
        }
        const cap = Math.max(1, Math.min(limit ?? 200, PROJECT_CONTEXT_READ_LINES_MAX_LINES))
        const lines = lineText.lines.slice(requestedStart - 1, requestedStart - 1 + cap)
        const truncated = requestedStart - 1 + lines.length < totalLines
        return {
          ok: true,
          file: { assetId, version: fetched.version, name: fetched.name, layer: fetched.layer },
          startLine: requestedStart,
          lines,
          totalLines,
          truncated,
          bodyTruncated: lineText.truncated,
        }
      } catch (error) {
        deps.platform.logger?.warn(
          `PC_TOOL_READ_LINES: ${error instanceof Error ? error.message : String(error)}`,
        )
        return { ok: false, error: stableReadErrorCode(error) }
      }
    },

    // POO-215 U1: the suggestion gate performs NO admin call and NO write —
    // the entries travel to the renderer via the tool_result for the user to
    // confirm (Q5). The gate re-reads the session's CURRENT bindings so a
    // mid-turn rebinding or a lost fence answers not-okay instead of raising
    // a suggestion card for a session that left the project.
    async suggest(): Promise<{ ok: true } | { ok: false; error: string }> {
      const current = deps.sessionManager
        .getSessions()
        .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
      if (!isProjectSessionAuthorizedNow({
        workspaceId,
        sessionProductSpaceId: current?.productSpaceId ?? null,
        sessionProjectId: current?.projectId ?? null,
      })) {
        return { ok: false, error: 'not_authorized' }
      }
      return { ok: true }
    },

    // POO-331 S2: read-only local package inspection. Re-verifies the
    // session's CURRENT project authorization, runs the shared path
    // validation (allowed dirs + sensitive list), then loads and validates
    // the package with the exact page-import gates. ZERO writes; the result
    // carries paths and sizes only, never file contents.
    async inspectProjectSkillPackage(input: { sourcePath: string }): Promise<ProjectSkillInspectResult> {
      const current = deps.sessionManager
        .getSessions()
        .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
      if (!isProjectSessionAuthorizedNow({
        workspaceId,
        sessionProductSpaceId: current?.productSpaceId ?? null,
        sessionProjectId: current?.projectId ?? null,
      })) {
        return { ok: false, error: 'not_authorized' }
      }
      try {
        await validateFilePath(input.sourcePath, toolPathAllowedDirs())
        const summary = await inspectLocalSkillPackageSummary(input.sourcePath)
        return {
          ok: true,
          name: summary.name,
          description: summary.description,
          ...(summary.icon ? { icon: summary.icon } : {}),
          files: summary.files,
          totalBytes: summary.totalBytes,
        }
      } catch (error) {
        return skillToolFailure(error)
      }
    },

    // POO-331 S2/S3: install a local skill package into the session's project.
    // Re-verifies authorization, runs the shared path validation, then rides
    // the chat-install orchestration (fresh/rename import mirrors the page
    // import). A same-slug skill is NOT an error and NOT an install: the
    // facade registers a decision token (D6 — session/space/project bound,
    // exact manifest, allowed options, one-shot, 24h) and returns the
    // DATA-ONLY AppDecisionRequest; the handler hands it to the host callback
    // and the app asks the user in the input box.
    // POO-331 S3 / D13 #12: Edit-Popover sessions are refused outright — the
    // popover's ChatDisplay can never render the result row's jump callback.
    async installProjectSkill(input: { sourcePath: string }): Promise<ProjectSkillInstallResult> {
      const current = deps.sessionManager
        .getSessions()
        .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
      const productSpaceId = current?.productSpaceId
      const projectId = current?.projectId
      if (current?.origin === 'edit-popover') {
        return { ok: false, error: 'popover_session_unsupported', message: '技能安装不支持在划词编辑浮层会话中使用' }
      }
      if (!isProjectSessionAuthorizedNow({
        workspaceId,
        sessionProductSpaceId: productSpaceId ?? null,
        sessionProjectId: projectId ?? null,
      }) || !productSpaceId || !projectId) {
        return { ok: false, error: 'not_authorized' }
      }
      try {
        await validateFilePath(input.sourcePath, toolPathAllowedDirs())
      } catch (error) {
        return skillToolFailure(error)
      }
      const installInput: ProjectSkillChatInstallInput = {
        workspaceId,
        productSpaceId,
        projectId,
        sourcePath: input.sourcePath,
      }
      try {
        const result = await installProjectSkillFromLocal(deps, facadeRequestContext(workspaceId), installInput)
        if (result.status === 'conflict') {
          const transferId = `dt-${randomDecisionId()}`
          // D6: the token — session + workspace + space + project + EXACT
          // manifest (source path, content hash, file count) + allowed
          // options + creation time. The model/renderer only ever see the
          // opaque transferId.
          registerAppDecisionToken({
            transferId,
            kind: 'skill_conflict',
            sessionId,
            workspaceId,
            productSpaceId,
            projectId,
            existingSkillId: result.existing.skillId,
            existingSkillVersion: result.existing.version,
            suggestedSlug: result.suggestedSlug,
            canDirectEdit: result.existing.canDirectEdit,
            allowedOptionIds: APP_DECISION_SKILL_CONFLICT_OPTIONS,
            manifest: {
              sourcePath: input.sourcePath,
              contentHash: result.contentHash,
              fileCount: result.fileCount,
              totalBytes: result.totalBytes,
              name: result.incomingName,
            },
            createdAt: Date.now(),
            expiresAt: Date.now() + 24 * 60 * 60 * 1000,
          })
          const decision: AppDecisionRequest = {
            appDecisionVersion: 1,
            kind: 'skill_conflict',
            transferId,
            projectName: current?.projectContext?.name || projectId,
            manifest: {
              kind: 'skill_package',
              name: result.incomingName,
              fileCount: result.fileCount,
              totalBytes: result.totalBytes,
            },
            allowedOptionIds: [...APP_DECISION_SKILL_CONFLICT_OPTIONS],
            canDirectEdit: result.existing.canDirectEdit,
            existingSkillName: result.existing.name,
            existingSkillVersion: result.existing.version,
            suggestedSlug: result.suggestedSlug,
            followUp: {
              // D13 #8: rename asks for a new display name (contract name cap);
              // a member without direct-edit rights must also fill a change
              // note for the pending proposal (page "submit local copy" rule).
              rename: { required: true, maxChars: APP_DECISION_RENAME_MAX_CHARS },
              ...(result.existing.canDirectEdit ? {} : { note: { required: true, maxChars: APP_DECISION_NOTE_MAX_CHARS } }),
            },
          }
          return {
            ok: true,
            status: 'conflict',
            skillName: result.incomingName,
            fileCount: result.fileCount,
            existingSkillName: result.existing.name,
            existingSkillVersion: result.existing.version,
            canDirectEdit: result.existing.canDirectEdit,
            suggestedSlug: result.suggestedSlug,
            decision,
          }
        }
        return { ok: true, status: 'installed', skillName: result.skill.name, fileCount: result.fileCount }
      } catch (error) {
        return skillToolFailure(error)
      }
    },

    // POO-332 T3: chat-to-project file upload. Resolves every path (folders
    // through scanFolderBatch; sensitive-list filter per included entry),
    // judges user attachments against the session's PERSISTED messages (the
    // ONLY免确认 basis — path + content-hash re-check, D6), runs ONE paged
    // same-name pull (exact case-sensitive), and either uploads the direct
    // case in-turn (all user attachments, no conflicts) or returns the
    // STRUCTURED pending decision (this batch stops before the app question;
    // the D13 landing consumes the token from the next batch on).
    async uploadProjectFiles(args: { paths: string[] }): Promise<UploadProjectFilesResult> {
      const current = deps.sessionManager
        .getSessions()
        .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
      const productSpaceId = current?.productSpaceId
      const projectId = current?.projectId
      if (current?.origin === 'edit-popover') {
        return { ok: false, error: 'popover_session_unsupported', message: '文件上传不支持在划词编辑浮层会话中使用' }
      }
      if (!isProjectSessionAuthorizedNow({
        workspaceId,
        sessionProductSpaceId: productSpaceId ?? null,
        sessionProjectId: projectId ?? null,
      }) || !productSpaceId || !projectId) {
        return { ok: false, error: 'not_authorized' }
      }
      // D5: the same session runs AT MOST ONE transfer job.
      if (getRunningChatTransferJobForSession(sessionId)) {
        return { ok: false, error: 'transfer_already_running', message: '这个会话已有一个上传任务在进行，等它结束后再试' }
      }

      // D6: the judgment index builds from the session's PERSISTED messages —
      // the jsonl on disk, which the model cannot write into this set.
      const sessionPath = deps.sessionManager.getSessionPath(sessionId)
      const userAttachmentIndex = sessionPath
        ? collectUserAttachmentIndex(join(sessionPath, 'session.jsonl'))
        : { files: new Map(), folders: new Map() }
      // PFU-14: the confirm-exemption boundary — EVERY directory the Agent
      // may write artifacts into (POO-373 F1): the session's project STORAGE
      // directory AND the legacy `{workspaceRoot}/sessions/{id}` layout the
      // backend falls back to when it never learns the storage dir. Each
      // root is judged on its REAL path (POO-373 review P2-1): when a root
      // (or the workspace above it) is reached THROUGH a symlink, the raw
      // spelling would never lexically contain the items' real paths and
      // the exemption would silently die. An absent seam (stale test
      // doubles) contributes no roots — everything fail-closed confirms.
      const artifactRoots: string[] = []
      for (const root of deps.sessionManager.getSessionArtifactRoots?.(sessionId) ?? []) {
        // Canonicalize ANCESTOR links only (POO-373 review P2-1): the parent
        // chain is realpath'd so a symlinked workspace above the root keeps
        // the exemption alive. The root's OWN final segment stays as
        // spelled — a root whose last segment is itself a symlink to
        // somewhere else must NOT import that elsewhere into the exemption
        // (fail closed, F1: the escape keeps confirming).
        const parent = dirname(root)
        const realParent = await realpath(parent).catch(() => parent)
        artifactRoots.push(join(realParent, basename(root)))
      }
      const sessionTitle = current?.name
      const sourceNote = `来自对话${sessionTitle ? `：${sessionTitle}` : ''}`

      // The library limits (per-file ceiling for the folder scan) — one call.
      let maxUploadBytes: number | undefined
      try {
        const ctx = facadeRequestContext(workspaceId)
        const capabilities = await pcCapabilities(deps, ctx, { workspaceId, productSpaceId, projectId }) as { limits?: { maxUploadBytes?: number } }
        maxUploadBytes = capabilities?.limits?.maxUploadBytes
      } catch (error) {
        const code = (error as { code?: unknown }).code
        if (code === 'pc_signin_required' || code === 'PRODUCT_SPACE_CONTEXT_REQUIRED') {
          return { ok: false, error: 'not_authorized', message: '项目文件库现在不可写，请登录并进入项目后再试' }
        }
        return { ok: false, error: 'service_unavailable', message: '项目文件库暂时不可达，请稍后再试' }
      }

      // ---- Item resolution: per-path stat / folder scan / sensitive filter ----
      const items: ChatTransferItem[] = []
      const makeItem = (partial: Omit<ChatTransferItem, 'id'>): ChatTransferItem => {
        const item: ChatTransferItem = { id: `it-${items.length + 1}`, ...partial }
        items.push(item)
        return item
      }
      const skipReasonOfValidationError = (error: unknown): string => {
        const message = error instanceof Error ? error.message : String(error)
        return /sensitive/i.test(message) ? 'not_authorized' : 'source_unreadable'
      }
      // The folder-position records the scan judged as user attachments (D6:
      // directory comparison — entries inherit免确认, no per-file hash basis).
      const userAttachmentFolders = new Set<string>()

      for (const requestedPath of args.paths) {
        let info
        try {
          info = await lstat(requestedPath)
        } catch {
          makeItem({ name: basename(requestedPath), sourcePath: requestedPath, status: 'failed', reason: 'source_unreadable', isUserAttachment: false })
          continue
        }
        if (info.isDirectory()) {
          // The folder POSITION judgment first (D6 — 按目录比对).
          let folderIsUserAttachment = false
          try {
            const judgment = await judgeUserAttachment(requestedPath, userAttachmentIndex)
            folderIsUserAttachment = judgment.isUserAttachment
          } catch { /* missing folder position — treated as not an attachment */ }
          if (folderIsUserAttachment) {
            try {
              userAttachmentFolders.add(await realpath(requestedPath))
            } catch { /* keep the raw spelling when realpath fails */ }
          }
          // Top-level folder path still passes the shared path boundary —
          // a folder OUTSIDE the allowed dirs (or sensitive) is refused even
          // when it matched a position (fail closed). POO-373 review P1-1:
          // the boundary's RETURN (the REAL path) is the scan root — the
          // model's raw spelling may traverse a symlink (`<sessionDir>/link/`
          // with a trailing slash lstats as a directory); scanning the
          // spelling would join entries LEXICALLY under the session dir and
          // hand outside files the exemption.
          let realRoot: string
          try {
            realRoot = await validateFilePath(requestedPath, toolPathAllowedDirs())
          } catch (error) {
            makeItem({ name: basename(requestedPath), sourcePath: requestedPath, status: 'skipped', reason: skipReasonOfValidationError(error), isUserAttachment: folderIsUserAttachment })
            continue
          }
          const scan = await scanFolderBatch(realRoot, { maxEntryBytes: maxUploadBytes ?? Number.MAX_SAFE_INTEGER })
          if (!scan.ok) {
            makeItem({ name: basename(requestedPath), sourcePath: requestedPath, status: 'failed', reason: 'source_unreadable', isUserAttachment: folderIsUserAttachment })
            continue
          }
          for (const entry of scan.entries) {
            if (!entry.included) {
              // Scanner exclusion — the stable scanner vocabulary rides verbatim (D5).
              makeItem({ name: entry.displayName, sourcePath: entry.sourcePath, sizeBytes: entry.sizeBytes, status: 'skipped', reason: entry.reason ?? 'hidden', isUserAttachment: folderIsUserAttachment })
              continue
            }
            // Tool-layer sensitive filter per included entry (D5/P10).
            let sensitive = false
            try {
              sensitive = isSensitiveFilePath(await realpath(entry.sourcePath))
            } catch { sensitive = false }
            if (sensitive) {
              makeItem({ name: entry.displayName, sourcePath: entry.sourcePath, sizeBytes: entry.sizeBytes, status: 'skipped', reason: 'not_authorized', isUserAttachment: folderIsUserAttachment })
              continue
            }
            makeItem({ name: entry.displayName, sourcePath: entry.sourcePath, sizeBytes: entry.sizeBytes, status: 'pending', isUserAttachment: folderIsUserAttachment })
          }
        } else if (info.isFile()) {
          let realPath: string
          try {
            realPath = await validateFilePath(requestedPath, toolPathAllowedDirs())
          } catch (error) {
            makeItem({ name: basename(requestedPath), sourcePath: requestedPath, status: 'skipped', reason: skipReasonOfValidationError(error), isUserAttachment: false })
            continue
          }
          // THE免确认 judgment (D6): path match + content-hash re-check; the
          // judgment also selects the upload source (original image first)
          // and computes the fresh sha256 the create grant binds.
          try {
            const judgment = await judgeUserAttachment(realPath, userAttachmentIndex)
            makeItem({
              // The attachment's ORIGINAL file name is the asset name — the
              // session-dir copy's name (…_small.png) is never user-visible.
              name: judgment.name ?? basename(requestedPath),
              sourcePath: judgment.uploadPath ?? realPath,
              status: 'pending',
              isUserAttachment: judgment.isUserAttachment,
              // The grant binds BOTH the fresh checksum and the CURRENT size
              // (the original image's size, not the stored copy's).
              ...(judgment.sha256 ? { sha256: judgment.sha256 } : {}),
              ...(judgment.size !== undefined ? { sizeBytes: judgment.size } : {}),
            })
          } catch {
            makeItem({ name: basename(requestedPath), sourcePath: realPath, status: 'pending', isUserAttachment: false })
          }
        } else {
          makeItem({ name: basename(requestedPath), sourcePath: requestedPath, status: 'failed', reason: 'source_unreadable', isUserAttachment: false })
        }
      }

      const pendingItems = items.filter(item => item.status === 'pending')
      if (pendingItems.length === 0) {
        // Nothing valid to upload — honest terminal snapshot with only skips/failures.
        const job = buildUploadJob({ items, sessionId, workspaceId, productSpaceId, projectId, sessionTitle })
        // POO-373 (追加3, leak A): the job registers as `running` but NO
        // executor pass will ever run for it — without settling here the
        // snapshot's own rows (all failed/skipped) would still hold the
        // per-session upload mutex until the 24h registry TTL, refusing
        // every later upload in the session (release-verify F2's second
        // trigger). The status MUST be the snapshot's own
        // terminalStatusOf(job) so it agrees with the payload's counts —
        // settledJobTerminalStatus would answer `cancelled` and contradict
        // an all-failed snapshot (which is `failed`).
        settleChatTransferJob(job, terminalStatusOf(job))
        const payload = buildUploadResultPayload(job)
        return { ok: true, status: 'uploaded', jobId: job.jobId, payload, firstLine: uploadResultFirstLine(payload) }
      }

      // ---- Same-name check: ONE paged full pull, exact case-sensitive (D5) ----
      const ctx = facadeRequestContext(workspaceId)
      let assetIndex: Map<string, { assetId: string; revision: number }>
      try {
        assetIndex = await fetchSameNameAssetIndex(async (query) => {
          const result = await pcListAssets(deps, ctx, {
            workspaceId,
            productSpaceId,
            projectId,
            limit: query.limit,
            ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
          }) as PcAssetListResponse
          return {
            assets: result.assets.map(asset => ({ id: asset.id, name: asset.name, revision: asset.revision })),
            ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}),
          }
        })
      } catch (error) {
        const code = (error as { code?: unknown }).code
        if (code === 'pc_signin_required' || code === 'PRODUCT_SPACE_CONTEXT_REQUIRED') {
          return { ok: false, error: 'not_authorized', message: '项目文件库现在不可写，请登录并进入项目后再试' }
        }
        return { ok: false, error: 'service_unavailable', message: '项目文件库暂时不可达，请稍后再试' }
      }
      const conflicts = matchSameNameConflicts(pendingItems, assetIndex)
      for (const { item, binding } of conflicts) {
        // The conflict item does NOT upload this call (D5); the frozen id +
        // revision bind the「替换为新版本」resolution at token time.
        item.replaceAssetId = binding.assetId
        item.replaceExpectedRevision = binding.revision
      }

      // ---- P5 batch split (r2 定案): the same call can carry three kinds of
      // valid items. 免确认 items WITHOUT a conflict upload in-turn right now
      // (用户附件立即传); non-attachment items and conflict items wait for
      // their app question. ----
      const uploadOneFor = (
        item: ChatTransferItem,
        signal: AbortSignal,
        onProgress: (sentBytes: number, totalBytes: number) => void,
        mode: 'create' | 'replace',
      ) => chatTransferUploadOneFile(deps, ctx, {
        workspaceId,
        productSpaceId,
        projectId,
        filePath: item.sourcePath,
        name: item.name,
        sizeBytes: item.sizeBytes ?? 1,
        checksumSha256: item.sha256 ?? '',
        mode,
        ...(mode === 'replace' && item.replaceAssetId !== undefined
          ? { assetId: item.replaceAssetId, expectedRevision: item.replaceExpectedRevision }
          : {}),
        sourceNote,
        signal,
        onProgress,
      })
      // POO-373 (restores the PFU-14 业务规则 4 posture POO-367's review had
      // narrowed to data/): EVERY artifact root is the Agent's scratch area
      // (F1: storage dir + legacy layout dir) — root-level generated files
      // (e.g. 方案R1.md) upload without the confirm card again. Runtime
      // INTERNAL positions never do (the authoritative list is the module
      // header of session-dir-containment.ts, and the registry test is the
      // registration point for new writers): top-level session.jsonl* /
      // api-error.json* / tool-metadata.json* prefixes (atomic-write temps
      // included), the exact host files notes.md / audit.jsonl /
      // browser-action-audit.jsonl, the host-owned subtrees meta//
      // attachments//long_responses//downloads//tmp/, and any hidden
      // (dot-prefixed) segment. item.sourcePath is the tool boundary's REAL
      // path, so a symlink parked inside an artifact root that points
      // outside confirms like any other escape. Same-name conflicts keep
      // their own question in every case.
      const isSessionGeneratedFile = (item: ChatTransferItem): boolean =>
        artifactRoots.some(root => isSessionLocalArtifact(item.sourcePath, root))
      const directItems = pendingItems.filter(item => (item.isUserAttachment || isSessionGeneratedFile(item)) && item.replaceAssetId === undefined)
      const confirmItems = pendingItems.filter(item => !item.isUserAttachment && !isSessionGeneratedFile(item) && item.replaceAssetId === undefined)
      const conflictItems = conflicts.map(({ item }) => item)
      const questionItems = [...confirmItems, ...conflictItems]

      const needsConfirm = confirmItems.length > 0
      const needsQuestion = questionItems.length > 0

      if (!needsQuestion) {
        // ---- Direct execution: every valid item is an unconflicted user
        // attachment — upload serially in-turn (D5 执行模型). ----
        const job = buildUploadJob({ items, sessionId, workspaceId, productSpaceId, projectId, sessionTitle })
        await runChatTransferJob(job, {
          toolUseId: '',
          emitProgress: (event) => {
            if (typeof input.emitChatTransferProgress === 'function') input.emitChatTransferProgress(event)
          },
          uploadOne: (item, signal, onProgress) => uploadOneFor(item, signal, onProgress, 'create'),
        })
        const payload = buildUploadResultPayload(job)
        return { ok: true, status: 'uploaded', jobId: job.jobId, payload, firstLine: uploadResultFirstLine(payload) }
      }

      // ---- Question path (D5/D6/D13). The JOB is registered FIRST so the
      // SessionManager's awaiting rewrite, the answer execution and the
      // lifecycle landings can all read the live items by the marker's
      // transferId — the already-uploaded direct items must survive every
      // rewrite. The per-session mutex treats the question as the live
      // transfer (a second upload call waits for it to settle). ----
      const kind = needsConfirm ? 'upload_confirm' as const : 'file_conflict' as const
      const allowedOptionIds = needsConfirm
        ? [...APP_DECISION_UPLOAD_CONFIRM_OPTIONS]
        : conflictItems.length === 1
          ? [...APP_DECISION_FILE_CONFLICT_SINGLE_OPTIONS]
          : [...APP_DECISION_FILE_CONFLICT_MULTI_OPTIONS]
      const transferId = `dt-${randomDecisionId()}`
      const scope: ChatTransferScope = { sessionId, workspaceId, productSpaceId, projectId }
      registerUploadDecisionToken({
        transferId,
        kind,
        sessionId,
        workspaceId,
        productSpaceId,
        projectId,
        allowedOptionIds,
        // The token binds EXACTLY the items the answer decides — the direct
        // items never ride it (they are already uploaded; D6 exact manifest).
        manifest: manifestItemsOf(questionItems),
        createdAt: Date.now(),
        expiresAt: Date.now() + CHAT_TRANSFER_REGISTRATION_TTL_MS,
      })
      const job = buildUploadJob({
        items,
        sessionId,
        workspaceId,
        productSpaceId,
        projectId,
        sessionTitle,
        transferId,
      })
      try {
        if (directItems.length > 0) {
          // P5: 免确认 items upload NOW — the question landing must not
          // interrupt them (D5 混合批次). The pass is scoped to exactly these
          // ids; the awaiting items keep `pending`.
          const directIds = new Set(directItems.map(item => item.id))
          await runChatTransferJob(job, {
            toolUseId: '',
            onlyItemIds: directIds,
            emitProgress: (event) => {
              if (typeof input.emitChatTransferProgress === 'function') input.emitChatTransferProgress(event)
            },
            uploadOne: (item, signal, onProgress) => uploadOneFor(item, signal, onProgress, 'create'),
          })
          // The pass is over but the transfer is NOT settled — the question is
          // about to land and the answer pass will run through THIS job again.
          job.state = 'running'
          job.terminalStatus = undefined
        }
        const decision: AppDecisionRequest = {
          appDecisionVersion: 1,
          kind,
          transferId,
          projectName: current?.projectContext?.name || projectId,
          manifest: {
            kind: 'file_batch',
            name: questionItems[0]?.name ?? 'files',
            fileCount: questionItems.length,
            totalBytes: questionItems.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0),
            sampleNames: questionItems.slice(0, 8).map(item => item.name),
          },
          allowedOptionIds,
          ...(conflictItems.length > 0 ? { conflicts: fileConflictsOf(conflictItems) } : {}),
        }
        const payload: ChatTransferResultPayload = {
          v: 1,
          transferId,
          kind: 'upload',
          status: 'awaiting_user',
          total: items.length,
          done: job.items.filter(item => item.status === 'done').length,
          failed: job.items.filter(item => item.status === 'failed').length,
          skipped: job.items.filter(item => item.status === 'skipped').length,
          decisionKind: kind,
          allowedOptionIds,
          ...(conflictItems.length > 0 ? { fileConflicts: fileConflictsOf(conflictItems) } : {}),
          rows: items.slice(0, 200).map(item => ({
            n: item.name,
            ...(item.sizeBytes !== undefined ? { s: item.sizeBytes } : {}),
            t: item.status === 'pending' && item.replaceAssetId !== undefined ? 'conflict' : item.status,
            ...(item.reason ? { r: item.reason } : {}),
            ...(item.assetId ? { a: item.assetId } : {}),
            ...(item.version !== undefined ? { av: item.version } : {}),
          })),
          ...(items.length > 200 ? { truncated: true } : {}),
        }
        const firstLine = needsConfirm
          ? `这次的清单里有 ${confirmItems.length} 个文件不是你在这场对话里附带的，应用已在输入区向你确认是否上传${directItems.length > 0 ? `（其余 ${directItems.length} 个你亲手附带的文件已在上传）` : ''}——本轮到此结束，不要重复调用本工具，也不要替用户决定或向用户复述这个确认。`
          : `项目文件库里已有 ${conflictItems.length} 个同名文件，应用已在输入区向你确认如何处理${directItems.length > 0 ? `（其余 ${directItems.length} 个你亲手附带的文件已在上传）` : ''}——本轮到此结束，不要重复调用本工具，也不要替用户决定或向用户复述这个确认。`
        return { ok: true, status: 'awaiting_user', transferId, decision, payload, firstLine }
      } catch (error) {
        // POO-373 (追加3, leak B3): the job is registered `running` for the
        // question — if ANYTHING here throws after registration (e.g. the
        // direct pass' progress callback), the holder exits without an
        // executor pass, and the job would hold the per-session upload
        // mutex until the 24h TTL. Abandon it, then surface the error.
        abandonChatTransferJob(job)
        throw error
      }
    },

    // POO-253 / POO-331 S6: stage a project skill draft from a LOCAL package.
    // Re-verifies the session's current project authorization, runs the shared
    // path validation, loads and validates the package with the exact
    // page-import gates (structural validation moved here from the tool
    // layer), registers the draft in main-process memory (24h), and emits the
    // draft event — paths + sizes and a bounded SKILL.md preview, never bytes.
    // NO DB write and NO disk write.
    async stageSkillDraft(draft: ProposeProjectSkillDraftInput): Promise<ProposeProjectSkillResult> {
      const current = deps.sessionManager
        .getSessions()
        .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
      const productSpaceId = current?.productSpaceId
      const projectId = current?.projectId
      if (!isProjectSessionAuthorizedNow({
        workspaceId,
        sessionProductSpaceId: productSpaceId ?? null,
        sessionProjectId: projectId ?? null,
      }) || !productSpaceId || !projectId) {
        return { ok: false, error: 'not_authorized' }
      }
      if (typeof input.emitProjectSkillDraft !== 'function') {
        return { ok: false, error: 'draft_channel_unavailable' }
      }
      try {
        await validateFilePath(draft.sourcePath, toolPathAllowedDirs())
      } catch (error) {
        return skillToolFailure(error)
      }
      let staged: Awaited<ReturnType<typeof stageProjectSkillDraft>>
      try {
        staged = await stageProjectSkillDraft({
          sessionId,
          workspaceId,
          productSpaceId,
          projectId,
          sourcePath: draft.sourcePath,
          name: draft.name,
          description: draft.description,
          ...(draft.icon ? { icon: draft.icon } : {}),
        })
      } catch (error) {
        return skillToolFailure(error)
      }
      const event: ProjectSkillDraftProposedEvent = {
        draftId: staged.draftId,
        sessionId,
        workspaceId,
        productSpaceId,
        projectId,
        name: draft.name,
        description: draft.description,
        ...(draft.icon ? { icon: draft.icon } : {}),
        skillMdPreview: staged.skillMdPreview,
        files: staged.files,
        createdAt: new Date().toISOString(),
      }
      input.emitProjectSkillDraft(event)
      return { ok: true, draftId: staged.draftId }
    },

    // POO-305 (CMD-06): emit a structured project prompt draft to the
    // renderer. NO DB write. The generated contract's field rules (name
    // pattern/length/reserved, description, body, NUL guard, UTF-8 byte
    // ceiling) re-validate here — server-core owns the contract import; the
    // dependency-free session-tools-core only carries the structural shape.
    async proposePrompt(draft: ProposeProjectPromptDraftInput): Promise<ProposeProjectPromptResult> {
      const current = deps.sessionManager
        .getSessions()
        .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
      const productSpaceId = current?.productSpaceId
      const projectId = current?.projectId
      if (!isProjectSessionAuthorizedNow({
        workspaceId,
        sessionProductSpaceId: productSpaceId ?? null,
        sessionProjectId: projectId ?? null,
      }) || !productSpaceId || !projectId) {
        return { ok: false, error: 'not_authorized' }
      }
      if (typeof input.emitProjectPromptDraft !== 'function') {
        return { ok: false, error: 'draft_channel_unavailable' }
      }

      // POO-324: the description is no longer required — an absent one
      // is derived from the body's first non-blank line (the same rule as
      // every other write path), then rides the contract check and the event.
      // An EXPLICIT blank/whitespace description falls back to the derivation
      // too (the tool schema trims; `''` would otherwise fail the contract's
      // nonBlank check where the old `.min(1)` used to reject it up front).
      const description = draft.description?.trim() || deriveProjectPromptDescription(draft.body)
      // A blank-only body derives an EMPTY description — the contract check
      // would name the description field ("Too small"), which reads as if the
      // optional description were the problem. Fail with a body reason first.
      if (draft.body.trim().length === 0) {
        return { ok: false, error: 'pprompt_validation_error: body must contain non-blank text — the summary is derived from its first line' }
      }
      const contractCheck = CreateProjectPromptInputSchema.safeParse({
        name: draft.name,
        description,
        body: draft.body,
      })
      if (!contractCheck.success) {
        const issue = contractCheck.error.issues[0]
        return { ok: false, error: `pprompt_validation_error: ${issue?.message ?? 'invalid prompt draft'}` }
      }
      if (new TextEncoder().encode(draft.body).byteLength > PROJECT_PROMPT_BODY_MAX_BYTES) {
        return { ok: false, error: 'pprompt_validation_error: body exceeds the 100KB byte ceiling' }
      }

      const draftId = randomUUID()
      const event: ProjectPromptDraftProposedEvent = {
        draftId,
        sessionId,
        workspaceId,
        productSpaceId,
        projectId,
        name: draft.name,
        description,
        body: draft.body,
        createdAt: new Date().toISOString(),
      }
      input.emitProjectPromptDraft(event)
      return { ok: true, draftId }
    },
  }
}
