import path from 'node:path'

import { getProductSpaceContextStorage } from '@polo-ai/shared/config'
import { pathlessDiagSummary, writeDiagEvent } from '@polo-ai/shared/diagnostics'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type {
  PcScanFolderInput,
  PcScanFolderResponse,
  PcStageZipBatchInput,
  PcStagedZipBatchResponse,
  ProjectAssetReference,
} from '@polo-ai/shared/protocol'
import { isTextClassFile, mimeFromName } from '@polo-ai/shared/protocol'
import type { PcDigestResponse } from '@polo-ai/shared/admin/project-context-contract'
import {
  PcCreateAssetInputSchema,
  PcCreateEntryInputSchema,
  PcCreateUploadInputSchema,
  PcDeleteEntryInputSchema,
  PcEntryRevisionInputSchema,
  PcRelatedEntriesRequestSchema,
  PcRestoreEntryVersionInputSchema,
  PcUpdateAssetInputSchema,
  PcUpdateEntryInputSchema,
  PcSetConfirmedInputSchema,
  PcSetPinnedInputSchema,
  PcRestoreInputSchema,
} from '@polo-ai/shared/admin/project-context-contract'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { ISessionManager } from '../handlers/session-manager-interface'
import { getBoundWorkspace, currentWorkspaceId } from '../handlers/rpc/skills'
import {
  captureCompleteTrustedSessionScopeToken,
  isTrustedSessionScopeTokenCurrent,
  resolveTrustedProductSpaceAccountId,
  type TrustedSessionScopeToken,
} from '../handlers/rpc/trusted-product-space-account'
import {
  getRuntimeActiveProductSpace,
  isRuntimeFenceBoundToAccount,
  isRuntimeOfflineReadOnly,
  isRuntimeProductSpaceRestricted,
} from '../runtime/product-space-executions'
import {
  ProjectContextAdminUnavailableError,
  getProjectContextAdmin,
  projectContextErrorCodeOf,
  putProjectContextFile,
  downloadProjectContextFile,
  type ProjectContextAdmin,
} from './admin-client'
import { AdminError } from '@polo-ai/shared/admin'
import { cleanupStagedBatch, stageZipBatch } from './batch-staging'
import { scanFolderBatch } from './batch-source'
import { resolveProjectContext } from '../project-members/project-context-resolver'
import { fetchProjectFileToLocal, lookupProjectFileLocal, registerProjectFileLocalCopy, trustedProjectNameOf } from './local-files'
import { getProjectFileLineText } from './line-text'
import { attachPcUploadControl, releasePcUploadControl } from './upload-engine'

/**
 * POO-196 project-context service — the client-side composition layer
 * (adjudication D3.4).
 *
 * Every entry derives its authorization from the SAME trusted-scope fence as
 * the KB surface (admin session + committed enterprise ProductSpace + bound
 * workspace), enforces that the requested `productSpaceId` IS the committed
 * space and that a non-blank `projectId` rides the call (POO-205: the
 * project — not the space — owns the shared-file area; the admin route
 * re-validates project ⊆ organization ⊕ membership), and maps every admin
 * outcome onto the stable pc_* wire codes. The admin API is the ONLY
 * authority: no client-side cache ever decides membership or role (D7), and
 * no project credential or transfer capability ever reaches the renderer —
 * the upload grant lives entirely inside this process (grant → direct PUT →
 * complete in one RPC).
 */

/** Stable business-RPC error for an uncommitted runtime fence (KB 同款). */
export const PC_PRODUCT_SPACE_CONTEXT_REQUIRED = 'PRODUCT_SPACE_CONTEXT_REQUIRED'

/** The send-path resolution wall clock (same budget discipline as the KB). */
export const PC_SEND_RESOLVE_TIMEOUT_MS = 4_000

/** Block budgets mirroring the KB model-context discipline. */
const PC_BLOCK_TOTAL_BYTES = 16_000
const PC_REF_SECTION_BYTES = 4_000
/** Explicit @ references accepted per send — a bounded input is a bounded
 * resolution. */
const PC_REFS_PER_SEND_MAX = 10
/**
 * POO-261 C7: the not-ready header lists at most this many file names from
 * the digest (the admin already caps `fileNames` at 100; the header keeps
 * the block small and appends 「等」 instead of listing everything).
 */
const PC_HEADER_FILE_NAMES_MAX = 20
/**
 * POO-261 C7: margin reserved inside `PC_BLOCK_TOTAL_BYTES` for the
 * `<project-context>` wrapper tags and the section join newlines, so an
 * overview truncated against the remaining budget can never push the
 * assembled header section past the total by itself (the final block still
 * passes through `boundedUtf8` as the byte-safe last guard).
 */
const PC_HEADER_WRAPPER_MARGIN_BYTES = 48

export function pcError(code: string, message?: string): Error {
  return Object.assign(new Error(message ?? code), { code })
}

export interface ProjectContextScope {
  workspace: { id: string; rootPath: string; name: string; remoteServer?: unknown }
  /** POO-269 D7: the committed space of either kind — personal projects serve
   * the same asset surface (the admin route stays responsible for authority). */
  space: TrustedProductSpaceSummary
  canManage: boolean
  accountId: string
  token: TrustedSessionScopeToken
}

type ActiveProductSpaceReader = (
  accountId: string,
  productSpaceId: string,
) => TrustedProductSpaceSummary | null

const defaultActiveProductSpaceReader: ActiveProductSpaceReader = (accountId, productSpaceId) => {
  const verified = getProductSpaceContextStorage(accountId)?.verifiedContext
  if (!verified || verified.activeProductSpaceId !== productSpaceId) return null
  return verified.list.productSpaces.find(space => space.id === productSpaceId) ?? null
}

let activeProductSpaceReader: ActiveProductSpaceReader = defaultActiveProductSpaceReader

/** Test seam: pin the active-space reader for one file. */
export function setProjectContextActiveProductSpaceReaderForTests(reader: ActiveProductSpaceReader | null): void {
  activeProductSpaceReader = reader ?? defaultActiveProductSpaceReader
}

export function resetProjectContextActiveProductSpaceReaderForTests(): void {
  activeProductSpaceReader = defaultActiveProductSpaceReader
}

let sendResolveTimeoutMs = PC_SEND_RESOLVE_TIMEOUT_MS

/** Test seam: shrink the send-path wall clock so expiry is observable. */
export function setProjectContextSendResolveTimeoutForTests(ms: number): void {
  sendResolveTimeoutMs = ms
}

export function resetProjectContextSendResolveTimeoutForTests(): void {
  sendResolveTimeoutMs = PC_SEND_RESOLVE_TIMEOUT_MS
}

/** Admin adapter seam for tests. */
let adminAdapter: ProjectContextAdmin | null = null

export function setProjectContextAdminForTests(admin: ProjectContextAdmin | null): void {
  adminAdapter = admin
}

export function resetProjectContextAdminForTests(): void {
  adminAdapter = null
}

/**
 * POO-304 (P1 review): 「admin 不可达」 — the OFFLINE fallback's trigger. The
 * synthetic `ProjectContextAdminUnavailableError` is only ever thrown for a
 * missing admin address / a missing sign-in session; a REAL outage surfaces
 * as `AdminError` with a transport code (`NETWORK_ERROR` / `TIMEOUT`),
 * a server-side 5xx, or the service-unavailable volume code — none of which
 * used to count, so real断网 never reached the local-copy fallback and got
 * misreported as a local save failure. A definitive 401/4xx is NOT
 * unreachable: the network answered, the fallback must not run.
 */
function isAdminUnreachableFailure(error: unknown): boolean {
  if (error instanceof ProjectContextAdminUnavailableError) return true
  if (!(error instanceof AdminError)) return false
  if (error.errorCode === 'NETWORK_ERROR' || error.errorCode === 'TIMEOUT' || error.errorCode === 'SERVER_ERROR') return true
  if (typeof error.status === 'number' && error.status >= 500) return true
  return error.errorCode === 'pc_service_unavailable'
}

function theAdmin(): ProjectContextAdmin {
  return adminAdapter ?? getProjectContextAdmin()
}

/** Maps any admin-side failure onto the stable pc_* wire codes (D7). */
function mapAdminFailure(error: unknown): Error {
  if (error instanceof ProjectContextAdminUnavailableError) {
    return pcError(error.code === 'pc_signed_out' ? 'pc_signin_required' : 'pc_service_unavailable')
  }
  const code = projectContextErrorCodeOf(error)
  if (code) return pcError(code)
  // A 401 that survived the client's refresh-and-retry pass means the admin
  // session itself is gone — tell the member to sign in again instead of the
  // misleading "check your network" service-unavailable copy.
  if ((error as { status?: unknown })?.status === 401) {
    return pcError('pc_signin_required')
  }
  // POO-383 U5 (PFR-49): a genuine transport loss is NOT a server outage —
  // 断网 says 「连不上服务器」, a 5xx keeps saying 「服务暂时不可用」, and the
  // two must never share one sentence. A 5xx arrives as AdminError
  // SERVER_ERROR (or a status), which falls through to the
  // pc_service_unavailable fallback below.
  if (error instanceof AdminError && (error.errorCode === 'NETWORK_ERROR' || error.errorCode === 'TIMEOUT')) {
    return pcError('pc_network_unreachable')
  }
  return pcError('pc_service_unavailable', error instanceof Error ? error.message : undefined)
}

async function requireProjectContextScope(
  ctx: RequestContext,
  workspaceId: string,
  deps: HandlerDeps,
): Promise<ProjectContextScope> {
  const callerWorkspaceId = currentWorkspaceId(ctx, deps)
  const token = captureCompleteTrustedSessionScopeToken(callerWorkspaceId)
  if (!token) throw pcError(PC_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No trusted caller scope is available')
  const trustedAccountId = await resolveTrustedProductSpaceAccountId()
  // Post-await CAS: the account/space/fence state may have moved while the
  // trusted account was being resolved.
  if (!isTrustedSessionScopeTokenCurrent(token)) {
    throw pcError(PC_PRODUCT_SPACE_CONTEXT_REQUIRED, 'The trusted scope changed during the operation')
  }
  if (!trustedAccountId) {
    throw pcError(PC_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No trusted Admin session is available')
  }
  const activeProductSpaceId = getRuntimeActiveProductSpace()
  if (!activeProductSpaceId || !isRuntimeFenceBoundToAccount(trustedAccountId)) {
    throw pcError(PC_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No committed ProductSpace is active for this account')
  }
  const space = activeProductSpaceReader(trustedAccountId, activeProductSpaceId)
  if (!space || space.id !== activeProductSpaceId) {
    throw pcError(PC_PRODUCT_SPACE_CONTEXT_REQUIRED, 'The active ProductSpace is not resolvable for this account')
  }
  // POO-269 D7: the gate opens to a committed PERSONAL space too — the
  // personal project owns the same shared-file surface (PSP-07). Authority is
  // still admin-side; the personal space has no `role` field at all, and the
  // signed-in account is its single owner.
  const workspace = getBoundWorkspace(ctx, workspaceId, deps)
  if (!workspace) throw pcError('workspace_context_mismatch', 'Workspace context mismatch')
  return {
    workspace: workspace as ProjectContextScope['workspace'],
    space: space as ProjectContextScope['space'],
    canManage: space.kind === 'enterprise'
      ? space.role === 'owner' || space.role === 'manager'
      : true,
    accountId: trustedAccountId,
    token,
  }
}

function assertScopeCurrent(scope: ProjectContextScope): void {
  if (!isTrustedSessionScopeTokenCurrent(scope.token)) {
    throw pcError(PC_PRODUCT_SPACE_CONTEXT_REQUIRED, 'The trusted scope changed during the operation')
  }
}

/** Test-only observer over the REAL scope gate (the resolver module's
 * `__…ForTests` naming precedent): lets unit tests pin the produced scope —
 * per-space-kind `canManage` — without an RPC surface. */
export const __requireProjectContextScopeForTests = requireProjectContextScope

/**
 * POO-196 tool-facade seam: the SYNCHRONOUS half of the session-authorization
 * judgment, exported so `createProjectContextToolFacade` (tool-facade.ts) can
 * pre-gate a facade construction without re-deriving the reader/fence logic —
 * the reader stays internal to this module's closure. This is only the cheap
 * fail-closed pre-check: EVERY facade search/read still re-runs the full
 * `requireProjectContextScope` gate per call.
 */
export function isProjectSessionAuthorizedNow(input: {
  workspaceId: string
  sessionProductSpaceId: string | null | undefined
  sessionProjectId?: string | null | undefined
}): boolean {
  if (!input.sessionProductSpaceId) return false
  // POO-205: without the session's immutable project binding nothing can
  // address the project asset scope — fail closed at construction time.
  if (!input.sessionProjectId || input.sessionProjectId.trim().length === 0) return false
  const token = captureCompleteTrustedSessionScopeToken(input.workspaceId)
  if (!token || !isTrustedSessionScopeTokenCurrent(token)) return false
  const activeProductSpaceId = getRuntimeActiveProductSpace()
  if (!activeProductSpaceId || activeProductSpaceId !== input.sessionProductSpaceId) return false
  if (!isRuntimeFenceBoundToAccount(token.accountId)) return false
  const space = activeProductSpaceReader(token.accountId, activeProductSpaceId)
  // POO-269 D7: a committed personal space with a project binding authorizes
  // the facade the same way an enterprise space does.
  return Boolean(space && space.id === input.sessionProductSpaceId)
}

/** The committed fence is the ONLY space an entry may address. */
function assertRequestedSpace(scope: ProjectContextScope, productSpaceId: string): void {
  if (productSpaceId !== scope.space.id) {
    throw pcError('pc_forbidden', 'The requested project is not the active one')
  }
}

/**
 * POO-205: every asset call must name the project inside the committed space.
 * Only the non-blank bound is checked here (the wire schema already bounds
 * the format); the admin route re-validates project ⊆ organization ⊕
 * membership, so no local remote call duplicates that judgment — this is the
 * transport-consistency passthrough for direct (non-RPC) callers.
 */
function assertRequestedProject(projectId: string): void {
  if (typeof projectId !== 'string' || projectId.trim().length === 0) {
    throw pcError('VALIDATION_ERROR', 'A non-blank projectId is required for project assets')
  }
}

function assertWritable(scope: ProjectContextScope): void {
  if (isRuntimeOfflineReadOnly()) {
    throw pcError('OFFLINE_READ_ONLY', 'The offline read-only view cannot modify project files')
  }
  if (scope.space.accessMode !== 'active' || isRuntimeProductSpaceRestricted(scope.space.id)) {
    throw pcError('pc_read_only', 'This project is read-only right now')
  }
}

export function parsePcInput<T>(schema: { safeParse(input: unknown): { success: boolean; data?: T } }, raw: unknown): T {
  const input = schema.safeParse(raw)
  if (!input.success || input.data === undefined) throw pcError('VALIDATION_ERROR')
  return input.data
}

/* ------------------------------------------------------------------ */
/* Handler-facing operations                                           */
/* ------------------------------------------------------------------ */

export async function pcCapabilities(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().capabilities(input.productSpaceId, input.projectId)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/* ------------------------------------------------------------------ */
/* POO-358: the trusted process's shared "can this viewer write" probe  */
/* ------------------------------------------------------------------ */

/** The probe cache TTL (POO-358): the file page probe (the per-send agent
 * visibility + the upload path) shares ONE answer per project for this
 * long. A policy switch lands on the next expiry or the next invalidation
 * (a pc_forbidden write refusal invalidates; see
 * `invalidateProjectFilesWritable`). */
export const PC_WRITE_PROBE_CACHE_TTL_MS = 60_000

/** POO-358 review fix (m3): a FAILED probe's fail-open verdict is kept for
 * THIS long only — short enough that a recovered admin is trusted again in
 * seconds, long enough that a burst of sends while the admin is unreachable
 * shares ONE failed read instead of stacking one full timeout per turn.
 * (The renderer's capability read keeps its no-negative-cache discipline:
 * page refreshes there are user-triggered.) */
export const PC_WRITE_PROBE_FAILURE_TTL_MS = 5_000

/** POO-496 B2: how long ONE probe caller may wait for the capabilities read.
 * The only caller is the per-turn send path (SessionManager), which awaits
 * the probe before EVERY project message — "visibility is only visibility"
 * means the send must never be hostage to a slow/hanging admin read or the
 * admin client's retry budget behind it. The underlying request still flies
 * and fills the cache normally (success → full TTL, failure → the negative
 * TTL); a capped caller answers from the LAST KNOWN cache conclusion (even
 * an expired one) or — with no conclusion at all — the fail-open `true`,
 * and the cap path itself never writes the cache. A later caller that finds
 * the request still in flight is capped the same way. */
export const PC_WRITE_PROBE_WAIT_MS = 3_000

/** POO-496 B2 test seam: shorten the wait cap (null restores
 * `PC_WRITE_PROBE_WAIT_MS`). */
let writeProbeWaitCapOverrideMs: number | null = null

export function setProjectWriteProbeWaitCapForTests(ms: number | null): void {
  writeProbeWaitCapOverrideMs = ms
}

interface WriteProbeCacheEntry {
  writable: boolean
  expiresAt: number
}

const writeProbeCache = new Map<string, WriteProbeCacheEntry>()
const writeProbeInflight = new Map<string, Promise<boolean>>()

function writeProbeKeyOf(accountId: string | undefined, productSpaceId: string, projectId: string): string {
  // POO-358 review fix (m1): the account id partitions the probe cache — an
  // account switch inside one trusted process never adopts the previous
  // account's still-fresh verdict. The session context supplies the id
  // (ManagedSession.accountId on the per-turn probe; the resolved trusted
  // scope on the write-refusal invalidation); a legacy record without one
  // reads the '' bucket exactly as before.
  return `${accountId ?? ''}::${productSpaceId}::${projectId}`
}

/** POO-358 (PFC-09/10): drop ONE project's cached write verdict — the
 * callers are the pc_* write surface (a pc_forbidden refusal means the
 * policy switched under us). The account id must match the one the verdict
 * was probed under. */
export function invalidateProjectFilesWritable(productSpaceId: string, projectId: string, accountId?: string): void {
  writeProbeCache.delete(writeProbeKeyOf(accountId, productSpaceId, projectId))
}

/** Test seam: clear the whole probe cache. */
export function resetProjectFilesWritableProbeForTests(): void {
  writeProbeCache.clear()
  writeProbeInflight.clear()
}

/**
 * POO-358 (rule 17): "can THIS signed-in viewer write THIS project's files &
 * facts right now" — one admin capabilities read per project per TTL, keyed
 * by (account, space, project). Answers:
 * - `caps.canShare === true` → writable (the `everyone` policy, a project
 *   manager, or a personal project);
 * - anything else → not writable (the `managers` policy + a plain member);
 * - ANY failure (admin unreachable, signin, parse) → WRITABLE: the probe
 *   only shapes tool VISIBILITY, the admin re-judges every call, and a
 *   flaky read must never hide a manager's upload entry. POO-358 review fix
 *   (m3): the fail-open verdict rides the SHORT failure TTL (one shared
 *   failed read per burst), never the full TTL — recovery lands within
 *   seconds.
 */
export async function probeProjectFilesWritable(productSpaceId: string, projectId: string, accountId?: string): Promise<boolean> {
  const key = writeProbeKeyOf(accountId, productSpaceId, projectId)
  const cached = writeProbeCache.get(key)
  if (cached && Date.now() < cached.expiresAt) return cached.writable
  let pending = writeProbeInflight.get(key)
  if (!pending) {
    // Review round 2 (N2): only the request that OWNS the in-flight slot may
    // clear it — a superseded completion must never delete a sibling's
    // registration (same discipline as the renderer store).
    const own: { request?: Promise<boolean> } = {}
    const request = (async () => {
      // Review round 3 (N2 residual): yield before any awaitable work so the
      // registration below is always in place first — a synchronous throw or
      // a re-entrant probe during the prelude can never start a rival read
      // (or wedge the slot on a dead promise).
      await Promise.resolve()
      try {
        const caps = await theAdmin().capabilities(productSpaceId, projectId)
        const writable = caps.canShare === true
        writeProbeCache.set(key, { writable, expiresAt: Date.now() + PC_WRITE_PROBE_CACHE_TTL_MS })
        return writable
      } catch {
        // Failure → writable (the visibility layer fails open; the admin's
        // per-call gate stays the authority). The negative cache below only
        // deduplicates the NEXT few probes during the outage — it expires
        // before a recovered admin could be mistakenly trusted for long.
        writeProbeCache.set(key, { writable: true, expiresAt: Date.now() + PC_WRITE_PROBE_FAILURE_TTL_MS })
        return true
      } finally {
        if (writeProbeInflight.get(key) === own.request) writeProbeInflight.delete(key)
      }
    })()
    own.request = request
    writeProbeInflight.set(key, request)
    pending = request
  }
  // POO-496 B2: cap THIS caller's wait. The send path must never stand still
  // on a slow/hanging read: when the cap fires first, answer from the last
  // known cache conclusion (even an expired one) or the fail-open `true`,
  // write nothing, and let the underlying request keep flying — it still
  // fills the cache with the real verdict when it lands.
  const waitCapMs = writeProbeWaitCapOverrideMs ?? PC_WRITE_PROBE_WAIT_MS
  let waitTimer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<boolean>(resolve => {
        waitTimer = setTimeout(() => {
          resolve(writeProbeCache.get(key)?.writable ?? true)
        }, waitCapMs)
      }),
    ])
  } finally {
    if (waitTimer !== undefined) clearTimeout(waitTimer)
  }
}

export async function pcSummary(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().summary(input.productSpaceId, input.projectId)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function pcListAssets(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: {
    workspaceId: string
    productSpaceId: string
    projectId: string
    view?: string
    tag?: string
    pinned?: string
    processing?: string
    /** POO-261 r1: `"true"` keeps only fact-source files; `"false"` and
     * absent filter nothing. Pure passthrough — the response shape is
     * unchanged. */
    factSource?: string
    q?: string
    limit?: number
    cursor?: string
  },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().listAssets(input.productSpaceId, input.projectId, {
      view: input.view,
      tag: input.tag,
      pinned: input.pinned,
      processing: input.processing,
      factSource: input.factSource,
      q: input.q,
      limit: input.limit,
      cursor: input.cursor,
    })
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function pcGetAsset(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: {
    workspaceId: string
    productSpaceId: string
    projectId: string
    assetId: string
    /** POO-450 U3 (POL-403): `true` rides the admin's optional query parameter
     * so the response asset carries its `editLease` key. Absent = the frozen
     * old shape is requested (no parameter on the wire, PEL-08). */
    includeEditLease?: true
  },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().getAsset(input.productSpaceId, input.projectId, input.assetId, {
      includeEditLease: input.includeEditLease === true ? true : undefined,
    })
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/* ------------------------------------------------------------------ */
/* POO-450 U3 — the asset edit lease ("正在编辑") channel               */
/* ------------------------------------------------------------------ */

export interface PcEditLeaseInput {
  workspaceId: string
  productSpaceId: string
  projectId: string
  assetId: string
  op: 'acquire' | 'renew' | 'release'
}

/**
 * POO-450 U3 (POL-403): maps a failed lease command onto the Plan interface E
 * structured outcome. Expected outcomes are RETURNED, never thrown with
 * details (the Electron context bridge strips custom error properties), so
 * the renderer can always branch without touching HTTP codes:
 * - 200 acquire/renew → `{ status: 'held', lease }`; 200 release → `{ released }`;
 * - 409 `pc_edit_lease_held` → held-by-other (lease from `details.editLease`,
 *   null when the annex is missing/off-contract); release → `{ released: false }`;
 * - 403 → forbidden (also the pc 404 "not your file" refusal — a definite
 *   cannot, distinct from an unknown feature state);
 * - 404 WITHOUT a pc_* body code → `{ status: 'unavailable', reason:
 *   'not-deployed' }` (the backend predates POL-403 — errorCodeForStatus's
 *   NOT_FOUND fallback, `codeFromStatus`);
 * - 503 `pc_feature_disabled` → unavailable / feature-disabled;
 * - transport loss (NETWORK_ERROR / TIMEOUT) and a configured-but-signed-out
 *   environment → unavailable / network (the renderer keeps its last state
 *   and retries — UEE-34: unavailable NEVER blocks editing).
 * Returns null for anything else — the caller falls through to the shared
 * pc_* error mapping (401 → pc_signin_required, other 5xx → pc_service_unavailable).
 */
function mapEditLeaseFailure(error: unknown, op: PcEditLeaseInput['op']): unknown | null {
  if (error instanceof ProjectContextAdminUnavailableError) {
    // No admin URL configured = this deployment has no admin plane at all;
    // signed-out is an environment state that can recover, same bucket as a
    // transport loss.
    if (error.code === 'pc_admin_unreachable') {
      return { status: 'unavailable', reason: 'not-deployed' }
    }
    return { status: 'unavailable', reason: 'network' }
  }
  if (!(error instanceof AdminError)) return null
  const pcCode = projectContextErrorCodeOf(error)
  if (error.errorCode === 'pc_edit_lease_held' || (error.status === 409 && pcCode === 'pc_edit_lease_held')) {
    if (op === 'release') return { released: false }
    const lease = error.details?.editLease ?? null
    return { status: 'held-by-other', lease }
  }
  if (error.status === 403) return { status: 'forbidden' }
  if (error.status === 404 && !pcCode) {
    return { status: 'unavailable', reason: 'not-deployed' }
  }
  if (error.status === 404 && pcCode) {
    return { status: 'forbidden' }
  }
  if (error.errorCode === 'pc_feature_disabled') {
    return { status: 'unavailable', reason: 'feature-disabled' }
  }
  if (error.errorCode === 'NETWORK_ERROR' || error.errorCode === 'TIMEOUT') {
    return { status: 'unavailable', reason: 'network' }
  }
  return null
}

/**
 * POO-450 U3 (POL-403): the `pc:editLease` service entry — acquire / renew /
 * release the asset's edit lease through the admin wrapper, answering the
 * Plan interface E structured outcome. This layer does NO orchestration
 * (when to hold / renew / release is U12's renderer policy); it only gates
 * the scope and translates the backend verdict.
 */
export async function pcEditLease(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: PcEditLeaseInput,
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const admin = theAdmin()
    if (input.op === 'release') {
      const result = await admin.releaseEditLease(input.productSpaceId, input.projectId, input.assetId)
      assertScopeCurrent(scope)
      return { released: result.released }
    }
    const result = input.op === 'acquire'
      ? await admin.acquireEditLease(input.productSpaceId, input.projectId, input.assetId)
      : await admin.renewEditLease(input.productSpaceId, input.projectId, input.assetId)
    assertScopeCurrent(scope)
    return { status: 'held', lease: result.lease }
  } catch (error) {
    const mapped = mapEditLeaseFailure(error, input.op)
    if (mapped !== null) return mapped
    throw mapAdminFailure(error)
  }
}

export interface PcUploadFileInput {
  workspaceId: string
  productSpaceId: string
  projectId: string
  mode: 'create' | 'replace'
  filePath: string
  name: string
  tags: string[]
  source?: { kind: 'file' | 'url' | 'session'; note?: string }
  sizeBytes: number
  mime?: string
  checksumSha256: string
  assetId?: string
  expectedRevision?: number
  /**
   * POO-385: the token a `pc:prepareUpload` registered — attaches the
   * throttled progress push and the cancel signal to THIS call's byte
   * stream. A cancel mid-PUT fails the call with the stable
   * `pc_upload_cancelled` code. Absent = the legacy shape, unchanged.
   */
  uploadToken?: string
  /**
   * POO-450 (U5): the bytes come from the project's registered local copy
   * edited in place — advance that record's version instead of
   * re-registering the copy. Mirrors the wire schema's optional key.
   */
  editedInPlace?: true
}

/** POO-255: the pcUploadFile failure phases the diag event distinguishes. */
type ProjectFileUploadStage = 'read_file' | 'put_object'

/** The codes `putProjectContextFile` attaches to its own failure shapes. */
const PROJECT_FILE_PUT_CODES: ReadonlySet<string> = new Set(['not_a_file', 'size_drift', 'put_rejected'])

/**
 * POO-255: map one non-admin pcUploadFile failure onto its diag stage and
 * code. Pure, judged from shape only: Node errno errors (`ENOENT`, …) are
 * local-file reads; the coded errors from `putProjectContextFile`, an
 * aborted request or a fetch transport failure are PUT-phase. Everything
 * else is `unknown`, still on the phase the call failed in.
 */
function classifyProjectFileUploadFailure(error: unknown): { stage: ProjectFileUploadStage; errorCode: string } {
  const errnoCode = typeof (error as NodeJS.ErrnoException | null)?.code === 'string'
    ? (error as NodeJS.ErrnoException).code
    : undefined
  if (errnoCode !== undefined && PROJECT_FILE_PUT_CODES.has(errnoCode)) {
    return { stage: 'put_object', errorCode: errnoCode }
  }
  if (error instanceof Error && (error.name === 'AbortError' || errnoCode === 'ABORT_ERR')) {
    return { stage: 'put_object', errorCode: 'timeout' }
  }
  if (error instanceof TypeError) {
    return { stage: 'put_object', errorCode: 'network_error' }
  }
  if (error instanceof Error && error.message === 'fetch failed') {
    return { stage: 'put_object', errorCode: 'network_error' }
  }
  if (errnoCode !== undefined) {
    return { stage: 'read_file', errorCode: errnoCode.toLowerCase() }
  }
  return { stage: 'put_object', errorCode: 'unknown' }
}

/**
 * POO-385 (登记即复制): registers a JUST-PUBLISHED upload's local bytes as
 * the project's on-device copy, so the file's first read answers from this
 * machine instead of a download. The identity comes from the complete
 * response (`asset.id` / `asset.name` / `asset.currentVersion`); the project
 * name from {@link trustedProjectNameOf} (the same source the fetch flow's
 * session record carries).
 *
 * 上传失败永不因登记而失败: every skip and every unexpected error is ONE
 * log line — the upload's own result (already published server-side) is
 * returned untouched. A response shape without a usable asset record (older
 * admin, test stub) simply registers nothing.
 */
async function registerPublishedUploadLocalCopy(
  deps: HandlerDeps,
  input: {
    productSpaceId: string
    projectId: string
    spaceName: string
    filePath: string
    checksumSha256: string
    asset?: unknown
  },
): Promise<void> {
  try {
    const asset = (input.asset ?? null) as { id?: unknown; name?: unknown; currentVersion?: unknown; current?: { confirmedAt?: unknown } } | null
    const assetId = typeof asset?.id === 'string' ? asset.id : ''
    const assetName = typeof asset?.name === 'string' ? asset.name : ''
    const version = typeof asset?.currentVersion === 'number' ? asset.currentVersion : 0
    if (!assetId || !assetName || !Number.isInteger(version) || version < 1) return
    // POO-385 review F7: the layer comes from the published version's own
    // confirmation state (same derivation the fetch flow uses).
    const layer = asset?.current?.confirmedAt != null ? 'fact' as const : 'material' as const
    const result = await registerProjectFileLocalCopy({
      productSpaceId: input.productSpaceId,
      projectId: input.projectId,
      spaceName: input.spaceName,
      projectName: trustedProjectNameOf(deps, input.productSpaceId, input.projectId),
      assetId,
      version,
      fileName: assetName,
      sourcePath: input.filePath,
      checksumSha256: input.checksumSha256,
      layer,
    })
    if (result.status === 'skipped') {
      deps.platform.logger?.warn(`PC_LOCAL_REGISTER: skipped (${result.reason}) asset=${assetId}`)
    }
  } catch (error) {
    deps.platform.logger?.warn(
      `PC_LOCAL_REGISTER: failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * The whole upload flow in one RPC: the grant is requested, the bytes are
 * streamed to the granted URL, and the admin verifies + publishes. The
 * renderer sees only the final asset snapshot — never the grant, the URL or
 * any header (adjudication D3.4: the transfer lives in server-core).
 */
export async function pcUploadFile(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: PcUploadFileInput,
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const mime = input.mime ?? 'application/octet-stream'
  // POO-385: the uploadToken's control (registered by pc:prepareUpload)
  // supplies the throttled progress push and the cancel signal. No token =
  // the legacy single-RPC shape with neither.
  const control = input.uploadToken
    ? attachPcUploadControl(input.uploadToken, input.sizeBytes)
    : null
  // POO-255: the byte channel's failure is classified at the origin, so the
  // catch below records which phase failed without re-guessing. Admin-side
  // failures (grant / complete) never set it and never reach the diag write.
  let putFailure: { stage: ProjectFileUploadStage; errorCode: string } | undefined
  try {
    const grant = input.mode === 'create'
      ? await theAdmin().createAsset(input.productSpaceId, input.projectId, parsePcInput(PcCreateAssetInputSchema, {
        name: input.name,
        tags: input.tags,
        source: input.source,
        sizeBytes: input.sizeBytes,
        mime,
        checksumSha256: input.checksumSha256,
      }))
      : await theAdmin().createUpload(
        input.productSpaceId,
        input.projectId,
        input.assetId ?? '',
        parsePcInput(PcCreateUploadInputSchema, {
          expectedRevision: input.expectedRevision ?? 0,
          sizeBytes: input.sizeBytes,
          mime,
          checksumSha256: input.checksumSha256,
        }),
      )
    try {
      await putProjectContextFile({
        grant,
        filePath: input.filePath,
        ...(control ? { onProgress: control.onProgress, signal: control.signal } : {}),
      })
    } catch (error) {
      putFailure = classifyProjectFileUploadFailure(error)
      throw error
    }
    const result = await theAdmin().completeUpload(input.productSpaceId, input.projectId, grant.assetId, grant.uploadId)
    assertScopeCurrent(scope)
    // POO-385 (登记即复制): the just-published bytes ARE on this machine —
    // register them as the project's local copy so the very first read of
    // this file needs no download. AWAITED, but never allowed to fail the
    // upload: skips and errors are log-only (see the helper).
    // Review F9-1 fix: the helper consumes the ASSET object — the complete
    // response WRAPS it (`{ published, asset }`), so the registration used
    // to see `asset.id === undefined` and silently skip on EVERY upload.
    if (input.editedInPlace) {
      // POO-450 (U5): the bytes came from the registered local copy edited in
      // place — advance the record (version/layer/name) instead of
      // re-registering the copy (which would answer `same_file` and leave
      // the record stale). Log-only failures, same posture as the register.
      try {
        const asset = (result as { asset?: unknown } | null | undefined)?.asset as
          | { id?: unknown; name?: unknown; currentVersion?: unknown; current?: { confirmedAt?: unknown } }
          | null
        const assetId = typeof asset?.id === 'string' ? asset.id : input.assetId ?? ''
        const version = typeof asset?.currentVersion === 'number' ? asset.currentVersion : 0
        const layer = asset?.current?.confirmedAt != null ? 'fact' as const : 'material' as const
        const { bumpProjectFileLocalVersionRecord } = await import('./local-files')
        const bumped = await bumpProjectFileLocalVersionRecord({
          productSpaceId: input.productSpaceId,
          projectId: input.projectId,
          assetId,
          version,
          checksumSha256: input.checksumSha256,
          ...(typeof asset?.name === 'string' && asset.name ? { name: asset.name } : {}),
          layer,
        })
        if (!bumped.bumped) {
          deps.platform.logger?.warn(`PC_LOCAL_BUMP: no record for asset=${assetId}`)
        }
      } catch (error) {
        deps.platform.logger?.warn(
          `PC_LOCAL_BUMP: failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      return result
    }
    await registerPublishedUploadLocalCopy(deps, {
      productSpaceId: input.productSpaceId,
      projectId: input.projectId,
      spaceName: scope.space.name,
      filePath: input.filePath,
      checksumSha256: input.checksumSha256,
      asset: (result as { asset?: unknown } | null | undefined)?.asset,
    })
    return result
  } catch (error) {
    // POO-385: a caller-cancelled upload (pc:cancelUpload) is a decision,
    // not a failure family — it answers its own stable code and writes no
    // failure diag (the existing timeout/abort classification stays for
    // every non-token path, unchanged).
    if (control?.signal.aborted) {
      throw pcError('pc_upload_cancelled', 'The upload was cancelled')
    }
    if (error instanceof ProjectContextAdminUnavailableError || projectContextErrorCodeOf(error)) {
      throw mapAdminFailure(error)
    }
    // Local file problems (missing, drifted size, unreadable) are the
    // caller's to fix: a validation-grade failure, not a service outage.
    if (putFailure) {
      // POO-255: one structured record — phase and code only. A message that
      // carries a path separator is omitted wholesale (a path outside the
      // home directory survives the scrubbing rules verbatim); errno/syscall
      // tokens survive for triage. Path-free messages keep the path/name
      // replacements.
      const message = error instanceof Error ? error.message : String(error)
      const pathless = pathlessDiagSummary(message, error)
      let errorSummary = pathless
      if (pathless === message) {
        if (input.filePath) errorSummary = errorSummary.split(input.filePath).join('[path]')
        if (input.name) errorSummary = errorSummary.split(input.name).join('[name]')
      }
      writeDiagEvent({
        event: 'project_file_upload_failed',
        stage: putFailure.stage,
        errorCode: putFailure.errorCode,
        errorSummary,
      })
    }
    deps.platform.logger?.warn(`PC_UPLOAD: ${error instanceof Error ? error.message : String(error)}`)
    // POO-383 U5 + review F3: split the byte channel's failure by PHASE. A
    // `read_file` failure is the file's problem (「无法读取这个文件」); a
    // `put_object` failure belongs to the transport, not the file — a network
    // loss / timeout says the network is unreachable (NOT 「读不到这个文件」),
    // and a server-side rejection (or an unclassified PUT failure) stays the
    // validation-grade fallback. The 413 case never needs a local guess: the
    // server already answers `pc_upload_too_large` through mapAdminFailure.
    let uploadFailureCode: string = 'pc_validation_error'
    if (putFailure) {
      if (putFailure.stage === 'read_file') {
        uploadFailureCode = 'pc_file_unreadable'
      } else if (putFailure.errorCode === 'network_error' || putFailure.errorCode === 'timeout') {
        uploadFailureCode = 'pc_network_unreachable'
      }
    }
    throw pcError(uploadFailureCode, 'The file could not be uploaded')
  } finally {
    // POO-385: the control dies with the call (any outcome) — a later
    // pc:cancelUpload under the same token then answers cancelled:false.
    releasePcUploadControl(input.uploadToken)
  }
}

export interface ChatTransferUploadOneInput {
  workspaceId: string
  productSpaceId: string
  projectId: string
  /** Absolute local path the bytes stream from (original image when compressed). */
  filePath: string
  /** The asset name this upload creates/replaces. */
  name: string
  sizeBytes: number
  checksumSha256: string
  mime?: string
  mode: 'create' | 'replace'
  assetId?: string
  expectedRevision?: number
  /** POO-332: the「来自对话：<title>」 source note (share-dialog source shape). */
  sourceNote?: string
  /**
   * POO-486 U2 (zero-cross-repo form): up to 8 tags stamped onto a NEW
   * (mode 'create') asset — the connector tools pass ['来自飞书']. The
   * PcCreateAssetInputSchema already carries tags, so no contract change.
   */
  tags?: string[]
  /**
   * POO-486 U2 (zero-cross-repo form): the provenance kind stamped onto a
   * NEW (mode 'create') asset. Default stays 'session' (the chat-transfer
   * share shape); the connector tools pass 'file' with a sourceNote — the
   * GENERATED admin contract only knows file|url|session and is owned by the
   * polo-admin repo, so no new kind is introduced client-side. Replace-mode
   * uploads carry no source at all (the asset keeps its own).
   */
  assetSourceKind?: 'file' | 'session'
  onProgress?: (sentBytes: number, totalBytes: number) => void
  signal?: AbortSignal
}

export type ChatTransferUploadOneResult =
  | { ok: true; assetId: string; version: number; name: string }
  | { ok: false; reason: 'source_unreadable' | 'payload_too_large' | 'not_authorized' | 'no_write_permission' | 'service_unavailable' | 'unknown'; cancelled?: boolean }

/**
 * POO-332 T1 — one chat-transfer file upload: grant → streaming PUT (progress
 * + abort) → complete. The FULL `requireProjectContextScope` gate re-runs on
 * EVERY call (D6 — the retry path re-authorizes per file too); failures map
 * onto the fixed reason vocabulary, never raw server innards (D8).
 */
export async function chatTransferUploadOneFile(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ChatTransferUploadOneInput,
): Promise<ChatTransferUploadOneResult> {
  let scope: ProjectContextScope
  try {
    scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
    assertRequestedSpace(scope, input.productSpaceId)
    assertRequestedProject(input.projectId)
    assertWritable(scope)
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (code === 'OFFLINE_READ_ONLY' || code === 'pc_read_only' || code === 'pc_signin_required' || code === 'not_authorized') {
      return { ok: false, reason: 'not_authorized' }
    }
    if (code === 'PRODUCT_SPACE_CONTEXT_REQUIRED' || code === 'workspace_context_mismatch') {
      return { ok: false, reason: 'not_authorized' }
    }
    return { ok: false, reason: 'service_unavailable' }
  }
  // POO-373: the tool path's callers (facade, RPC retry, app-decision
  // upload) pass no mime — infer it from the name with the SAME table the
  // UI entry points use, so the backend classifies the import instead of
  // filing it「仅存储」. An explicit mime still wins.
  const mime = input.mime ?? mimeFromName(input.name)
  const source: { kind: 'file' | 'url' | 'session'; note?: string } = {
    kind: input.assetSourceKind ?? 'session',
    ...(input.sourceNote ? { note: input.sourceNote.slice(0, 512) } : {}),
  }
  const aborted = (error: unknown): boolean => {
    const code = (error as { code?: unknown }).code
    if (code === 'aborted') return true
    if (error instanceof Error && (error.name === 'AbortError' || (error as NodeJS.ErrnoException).code === 'ABORT_ERR')) return true
    return false
  }
  try {
    const grant = input.mode === 'replace'
      ? await theAdmin().createUpload(
        input.productSpaceId,
        input.projectId,
        input.assetId ?? '',
        parsePcInput(PcCreateUploadInputSchema, {
          expectedRevision: input.expectedRevision ?? 0,
          sizeBytes: input.sizeBytes,
          mime,
          checksumSha256: input.checksumSha256,
        }),
      )
      : await theAdmin().createAsset(input.productSpaceId, input.projectId, parsePcInput(PcCreateAssetInputSchema, {
        name: input.name,
        tags: input.tags ?? [],
        source,
        sizeBytes: input.sizeBytes,
        mime,
        checksumSha256: input.checksumSha256,
      }))
    try {
      await putProjectContextFile({
        grant,
        filePath: input.filePath,
        onProgress: input.onProgress ? sent => input.onProgress?.(sent, input.sizeBytes) : undefined,
        signal: input.signal,
      })
    } catch (putError) {
      if (aborted(putError)) return { ok: false, reason: 'service_unavailable', cancelled: true }
      throw putError
    }
    const result = await theAdmin().completeUpload(input.productSpaceId, input.projectId, grant.assetId, grant.uploadId)
    assertScopeCurrent(scope)
    // POO-385 (登记即复制): same registration discipline as pcUploadFile —
    // awaited, log-only on skip/failure, never allowed to fail the upload
    // result that already published.
    await registerPublishedUploadLocalCopy(deps, {
      productSpaceId: input.productSpaceId,
      projectId: input.projectId,
      spaceName: scope.space.name,
      filePath: input.filePath,
      checksumSha256: input.checksumSha256,
      asset: result as { asset?: unknown } | null | undefined,
    })
    return { ok: true, assetId: result.asset.id, version: result.asset.currentVersion, name: result.asset.name }
  } catch (error) {
    if (aborted(error)) return { ok: false, reason: 'service_unavailable', cancelled: true }
    const code = (error as { code?: unknown }).code
    if (code === 'not_a_file' || code === 'size_drift') return { ok: false, reason: 'source_unreadable' }
    const errno = (error as NodeJS.ErrnoException | null)?.code
    if (typeof errno === 'string' && ['ENOENT', 'EACCES', 'EPERM', 'EISDIR'].includes(errno)) {
      return { ok: false, reason: 'source_unreadable' }
    }
    if (error instanceof ProjectContextAdminUnavailableError) {
      return { ok: false, reason: error.code === 'pc_signed_out' ? 'not_authorized' : 'service_unavailable' }
    }
    const pcCode = projectContextErrorCodeOf(error)
    if (pcCode === 'pc_signin_required') return { ok: false, reason: 'not_authorized' }
    // POO-383 U5: the contract's code name is `pc_upload_too_large` — the old
    // `pc_payload_too_large` spelling was never a contract code, so the check
    // never matched and an oversized conversation upload fell through to
    // 服务不可用.
    if (pcCode === 'pc_upload_too_large') return { ok: false, reason: 'payload_too_large' }
    // POO-358 (rule 18): the policy refused the write — the result line says
    // 没有权限 (never 服务不可用), and the cached write verdict is dropped so
    // the NEXT turn's tool visibility follows the new policy immediately.
    // Review fix (m1): under the probed account's own key.
    if (pcCode === 'pc_forbidden') {
      invalidateProjectFilesWritable(input.productSpaceId, input.projectId, scope.accountId)
      return { ok: false, reason: 'no_write_permission' }
    }
    if (pcCode) return { ok: false, reason: 'service_unavailable' }
    const status = (error as { status?: unknown }).status
    if (status === 413) return { ok: false, reason: 'payload_too_large' }
    deps.platform.logger?.warn(`PC_CHAT_UPLOAD: ${error instanceof Error ? error.message : String(error)}`)
    return { ok: false, reason: 'service_unavailable' }
  }
}

export async function pcUpdateAsset(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; assetId: string; input: unknown },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const payload = parsePcInput(PcUpdateAssetInputSchema, input.input)
  try {
    const result = await theAdmin().updateAsset(input.productSpaceId, input.projectId, input.assetId, payload)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function pcSetConfirmed(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; assetId: string; input: unknown },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const payload = parsePcInput(PcSetConfirmedInputSchema, input.input)
  try {
    const result = await theAdmin().setConfirmed(input.productSpaceId, input.projectId, input.assetId, payload)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function pcSetPinned(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; assetId: string; input: unknown },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const payload = parsePcInput(PcSetPinnedInputSchema, input.input)
  try {
    const result = await theAdmin().setPinned(input.productSpaceId, input.projectId, input.assetId, payload)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function pcTrashAsset(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; assetId: string; expectedRevision: number },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  try {
    const result = await theAdmin().trashAsset(input.productSpaceId, input.projectId, input.assetId, input.expectedRevision)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function pcRestoreAsset(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; assetId: string; input: unknown },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const payload = parsePcInput(PcRestoreInputSchema, input.input)
  try {
    const result = await theAdmin().restoreAsset(input.productSpaceId, input.projectId, input.assetId, payload)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function pcDownloadAsset(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; assetId: string; version?: number; targetPath: string },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const grant = await theAdmin().getDownload(input.productSpaceId, input.projectId, input.assetId, input.version)
    const savedPath = await downloadProjectContextFile({ url: grant.url, targetPath: input.targetPath })
    assertScopeCurrent(scope)
    return { savedPath }
  } catch (error) {
    if (error instanceof ProjectContextAdminUnavailableError || projectContextErrorCodeOf(error)) {
      throw mapAdminFailure(error)
    }
    deps.platform.logger?.warn(`PC_DOWNLOAD: ${error instanceof Error ? error.message : String(error)}`)
    // Review R-6: a local disk failure (missing file name, containment
    // refusal, broken stream) is not the admin service being down — it gets
    // its own code so the renderer shows "download failed" copy, and a real
    // admin outage keeps pc_service_unavailable.
    throw pcError('pc_download_failed', 'The download failed')
  }
}

export async function pcReadAsset(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: {
    workspaceId: string
    productSpaceId: string
    projectId: string
    assetId: string
    version?: number
    /** POO-261 r1: present = paged read (PcReadPageResponse shape); absent =
     * the frozen legacy read shape. Pure passthrough — the admin client
     * branches the response parse on it. */
    offset?: number
  },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().getRead(input.productSpaceId, input.projectId, input.assetId, input.version, input.offset)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function pcGetPreviewUrl(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; assetId: string; version?: number },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().getPreview(input.productSpaceId, input.projectId, input.assetId, input.version)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function pcSearchAssets(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: {
    workspaceId: string
    productSpaceId: string
    projectId: string
    q: string
    tag?: string
    /** POO-261 r1: present = scoped response (asset|entry hits); absent = the
     * frozen legacy tag-bearing shape. Pure passthrough. */
    scope?: string
    limit?: number
  },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().search(input.productSpaceId, input.projectId, {
      q: input.q,
      tag: input.tag,
      scope: input.scope,
      limit: input.limit,
    })
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function pcRebuild(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  try {
    const result = await theAdmin().rebuild(input.productSpaceId, input.projectId)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/**
 * POO-215 U5: retry the index pipeline for ONE failed asset. Same gate set
 * as the project-wide rebuild — the admin side owns the per-asset state
 * check (a non-`failed` asset refuses with the stable `pc_validation_error`).
 */
export async function pcIndexRetry(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; assetId: string },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  try {
    const result = await theAdmin().indexRetry(input.productSpaceId, input.projectId, input.assetId)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/* ------------------------------------------------------------------ */
/* POO-261 r1 (C2): fact sources, entry family, facts page, digest     */
/*                                                                     */
/* Same gate set as the asset surface: trusted fence per call, the      */
/* requested space must BE the committed one, a non-blank projectId     */
/* must ride the call, and every WRITE (the entry family is all-write   */
/* except its reads) passes the writable gate. Admin failures map onto  */
/* the stable pc_* wire codes through mapAdminFailure — the generated   */
/* contract owns the enum, so pc_revision_conflict / pc_trash_expired   */
/* / pc_library_not_ready ride the same mechanism (no local mapping     */
/* table to keep in sync).                                              */
/* ------------------------------------------------------------------ */

/** `GET …/assets/{assetId}/versions` — version history, newest first (read). */
export async function pcListAssetVersions(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; assetId: string },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().listAssetVersions(input.productSpaceId, input.projectId, input.assetId)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `GET /facts` — the unified facts page (read; contract defaults apply
 * server-side, so every filter here is optional). */
export async function pcListFacts(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: {
    workspaceId: string
    productSpaceId: string
    projectId: string
    view?: 'active' | 'archived' | 'trash'
    kind?: 'all' | 'entries' | 'files'
    q?: string
    limit?: number
    cursor?: string
  },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().listFacts(input.productSpaceId, input.projectId, {
      view: input.view,
      kind: input.kind,
      q: input.q,
      limit: input.limit,
      cursor: input.cursor,
    })
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `GET /digest` — cached project digest (read; `ready=false` degrades to
 * file names on the client). */
export async function pcGetDigest(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().getDigest(input.productSpaceId, input.projectId)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `POST /entries` — create a fact entry (write). */
export async function pcCreateEntry(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; input: unknown },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const payload = parsePcInput(PcCreateEntryInputSchema, input.input)
  try {
    const result = await theAdmin().createEntry(input.productSpaceId, input.projectId, payload)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `GET /entries/{entryId}` — the full entry (read). */
export async function pcGetEntry(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; entryId: string },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().getEntry(input.productSpaceId, input.projectId, input.entryId)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `PATCH /entries/{entryId}` — whole-replacement edit with CAS (write). */
export async function pcUpdateEntry(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; entryId: string; input: unknown },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const payload = parsePcInput(PcUpdateEntryInputSchema, input.input)
  try {
    const result = await theAdmin().updateEntry(input.productSpaceId, input.projectId, input.entryId, payload)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `DELETE /entries/{entryId}` — move to the trash with CAS (write). */
export async function pcDeleteEntry(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; entryId: string; input: unknown },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const payload = parsePcInput(PcDeleteEntryInputSchema, input.input)
  try {
    const result = await theAdmin().deleteEntry(input.productSpaceId, input.projectId, input.entryId, payload)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `GET /entries/{entryId}/versions` — entry history, newest first (read). */
export async function pcListEntryVersions(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; entryId: string },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().listEntryVersions(input.productSpaceId, input.projectId, input.entryId)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `GET /entries/{entryId}/versions/{version}` — one history row with the
 * full body (read). */
export async function pcGetEntryVersion(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; entryId: string; version: number },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  try {
    const result = await theAdmin().getEntryVersion(input.productSpaceId, input.projectId, input.entryId, input.version)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `POST /entries/{entryId}/restore-version` — bring an old version back by
 * writing a NEW restore history row (write). */
export async function pcRestoreEntryVersion(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; entryId: string; input: unknown },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const payload = parsePcInput(PcRestoreEntryVersionInputSchema, input.input)
  try {
    const result = await theAdmin().restoreEntryVersion(input.productSpaceId, input.projectId, input.entryId, payload)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `POST /entries/{entryId}/archive` — archived entries are read-only (write). */
export async function pcArchiveEntry(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; entryId: string; input: unknown },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const payload = parsePcInput(PcEntryRevisionInputSchema, input.input)
  try {
    const result = await theAdmin().archiveEntry(input.productSpaceId, input.projectId, input.entryId, payload)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `POST /entries/{entryId}/unarchive` (write). */
export async function pcUnarchiveEntry(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; entryId: string; input: unknown },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const payload = parsePcInput(PcEntryRevisionInputSchema, input.input)
  try {
    const result = await theAdmin().unarchiveEntry(input.productSpaceId, input.projectId, input.entryId, payload)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `POST /entries/{entryId}/restore` — out of the trash back to
 * `preTrashStatus`; the admin answers 410 `pc_trash_expired` past the
 * retention window (write). */
export async function pcRestoreEntry(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; entryId: string; input: unknown },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const payload = parsePcInput(PcEntryRevisionInputSchema, input.input)
  try {
    const result = await theAdmin().restoreEntry(input.productSpaceId, input.projectId, input.entryId, payload)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/** `POST /entries/related` — the save-time precheck (read; the admin answers
 * 503 `pc_library_not_ready` while the library organizes and the caller
 * degrades quietly). */
export async function pcRelatedEntries(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string; input: unknown },
): Promise<unknown> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  const payload = parsePcInput(PcRelatedEntriesRequestSchema, input.input)
  try {
    const result = await theAdmin().relatedEntries(input.productSpaceId, input.projectId, payload)
    assertScopeCurrent(scope)
    return result
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

/* ------------------------------------------------------------------ */
/* Send path: @ reference resolution + bounded project header          */
/* ------------------------------------------------------------------ */

export interface ResolvedSessionProjectContext {
  references: ProjectAssetReference[]
  modelContext?: { block: string; docs: number; bytes: number }
}

function raceSendDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  onTimeout: () => T,
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      setTimeout(() => resolve(onTimeout()), Math.max(0, deadline - Date.now()))
    }),
  ])
}

/** UTF-8-safe bounded slice (KB 同款：按字节预算截断，不劈代理对）。 */
function boundedUtf8(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.byteLength <= maxBytes) return text
  let sliced = buffer.subarray(0, maxBytes).toString('utf8')
  // A cut inside a multi-byte sequence yields U+FFFD — drop the tail garbage.
  while (sliced.endsWith('\uFFFD') && sliced.length > 0) {
    sliced = sliced.slice(0, -1)
  }
  return sliced
}

function buildProjectModelContextBlock(input: {
  headerLines: string[]
  references: Array<ProjectAssetReference & { content?: string }>
}): { block: string; docs: number; bytes: number } | null {
  const sections: string[] = []
  if (input.headerLines.length > 0) {
    sections.push(
      ['<project-context>', ...input.headerLines, '</project-context>'].join('\n'),
    )
  }
  let docs = 0
  for (const reference of input.references) {
    if (reference.status !== 'ok') continue
    docs += 1
    const body = boundedUtf8(reference.content ?? '', PC_REF_SECTION_BYTES)
    sections.push(
      [
        `<project-file id="${reference.assetId}" version="${reference.version}" name="${reference.name}">`,
        body,
        '</project-file>',
      ].join('\n'),
    )
  }
  if (sections.length === 0) return null
  const joined = sections.join('\n\n')
  const block = boundedUtf8(joined, PC_BLOCK_TOTAL_BYTES)
  const bytes = Buffer.byteLength(block, 'utf8')
  return { block, docs, bytes }
}

/**
 * POO-261 C7: the honest one-line degrade for the first-turn header when the
 * digest call itself fails (transport error, timeout). It names the failure
 * instead of folding it into 「没有文件」 (交接红线④ in spirit: a lookup
 * failure is never a confident negative), and it never retries — the
 * first-turn-only injection semantics ARE the no-retry; the on-demand tools
 * remain the recovery path.
 */
export const PC_HEADER_DIGEST_UNAVAILABLE_LINE = '项目文件暂时无法读取摘要'

/**
 * POO-261 C7 (D9): the fact-lookup hint appended to the ready overview.
 * A zh literal on purpose — model-facing header text does not ride `t()`
 * (D14), and the existing injection mechanism (the send-path block inside
 * the one-shot system-reminder wrapper) is unchanged. It carries NO entry
 * titles or bodies (交接红线⑧) — only counts and the verification discipline.
 */
export function buildProjectFactsHint(factCount: number): string {
  return `本项目有 ${factCount} 条事实，涉及需求、设计这类问题先去查证；资料层内容未经验证，引用时请说明。`
}

/**
 * Character-safe truncation of the overview against a UTF-8 byte budget so
 * the whole header stays inside `PC_BLOCK_TOTAL_BYTES`. JS chars cap at 3
 * UTF-8 bytes each (a surrogate pair is 2 chars / 4 bytes), so slicing at
 * `floor(budget / 3)` chars can never exceed the budget; the ellipsis rides
 * inside a 3-byte reservation. The hint line is always preserved.
 */
function fitOverviewToBudget(overview: string, hint: string, maxHeaderBytes: number): string {
  const hintBytes = Buffer.byteLength(hint, 'utf8')
  const budget = maxHeaderBytes - hintBytes - 1 /* section newline */
  if (budget <= 3) return ''
  if (Buffer.byteLength(overview, 'utf8') <= budget) return overview
  // Over budget → character slice + an explicit 「…」 (never a raw byte cut,
  // which could split a surrogate pair into U+FFFD garbage).
  return `${overview.slice(0, Math.floor((budget - 3) / 3))}…`
}

/**
 * POO-261 C7: the first-turn project header content from the digest.
 *
 * - ready → the admin-assembled overview (≤4000 chars server-side, further
 *   character-truncated here with 「…」 when the whole block budget would
 *   overflow) + the fact-lookup hint line. NO entry titles or bodies ride
 *   the header ever (交接红线⑧): the overview is project-level prose and the
 *   hint is counts + discipline;
 * - not ready → one line naming the file count and up to 20 recent file
 *   names (「等」 on overflow), no hint — there is nothing verified to point
 *   at yet.
 *
 * Tool on-demand guidance keeps riding the reminder wrapper (SessionManager),
 * not the header, so it also reaches later header-less turns.
 */
export function buildProjectHeaderLines(input: {
  digest: PcDigestResponse
}): string[] {
  const digest = input.digest
  if (!digest.ready) {
    const names = digest.fileNames.slice(0, PC_HEADER_FILE_NAMES_MAX)
    const more = digest.fileNames.length > PC_HEADER_FILE_NAMES_MAX
    const listing = names.join('、')
    return [`项目文件（${digest.fileCount} 个，内容还在整理中）：${listing}${more ? ' 等' : ''}`]
  }
  const hint = buildProjectFactsHint(digest.factCount)
  const overview = fitOverviewToBudget(digest.overview, hint, PC_BLOCK_TOTAL_BYTES - PC_HEADER_WRAPPER_MARGIN_BYTES)
  const lines: string[] = []
  if (overview.trim().length > 0) lines.push(overview)
  lines.push(hint)
  return lines
}

/** Was the session's first user message already persisted? A session whose
 * JSONL carries any user turn — in memory OR in the lazy header preview —
 * has had its first-turn injection, so the header must not ride again. */
function hasEarlierUserTurn(session: { messages?: Array<{ role: string }>; preview?: string } | null): boolean {
  if (!session) return false
  if ((session.messages ?? []).some(message => message.role === 'user')) return true
  // Lazy-loaded sessions keep a JSONL-header signature of the first user
  // message even when the body array is still empty — trust it as a
  // conservative "not first" signal (a false positive only skips a header;
  // a false negative would re-inject every turn, the old behavior).
  return typeof session.preview === 'string' && session.preview.length > 0
}

/**
 * The send-path resolution (adjudication D8/D7 + R8b; POO-215 Q7/U7):
 *
 * - a session bound to the committed project gets a bounded project header
 *   injected ONCE — on the send that carries the session's FIRST user
 *   message. Later sends inject no header at all: the model falls back to
 *   the on-demand `project_context_search`/`project_context_read` tools.
 *   A failed/timed-out first header is not retried (one-shot semantics; the
 *   tools remain the recovery path);
 * - explicit @ references are resolved ONE BY ONE against the admin read
 *   path — every reference carries its outcome (`ok` / `missing` /
 *   `stale` / `failed`) in the persisted snapshot, so the renderer can tell
 *   the user exactly which reference did not make it (never a silent drop).
 *   This per-send resolution is UNCHANGED by the first-turn convergence;
 * - the whole resolution is raced against one wall clock and NEVER blocks a
 *   send longer than its budget: on timeout the references still persist
 *   (marked per outcome) and the header is skipped.
 *
 * POO-205: the asset scope is 「committed space + projectId」 — the
 * session's immutable project binding rides in as `sessionProjectId` (the
 * caller reads it off the session record). A session without the binding
 * cannot address any project asset, so the resolution fails closed exactly
 * like a lost fence: nothing is injected and no references persist.
 * POO-269 U2 (D14): a committed PERSONAL space rides the same flow — its
 * branch re-proves the session's project through the resolver's personal
 * branch (D4) before any admin read.
 */
export async function resolveSessionProjectContext(
  deps: HandlerDeps<ISessionManager>,
  sessionId: string,
  assetRefs: Array<{ assetId: string; version: number; name: string }> | undefined,
  callerWorkspaceId?: string | null,
  entryScopeToken?: TrustedSessionScopeToken | null,
  sessionProjectId?: string | null,
): Promise<ResolvedSessionProjectContext | undefined> {
  try {
    const indexed = deps.sessionManager
      .getSessions()
      .find(candidate => candidate.id === sessionId)
    const sessionSpaceId = indexed?.productSpaceId ?? null
    // POO-205: the record's immutable projectId decides — a caller-supplied
    // value is only a consistency assertion, never the source of truth.
    const projectId = (typeof sessionProjectId === 'string' && sessionProjectId.trim().length > 0
      ? sessionProjectId
      : indexed?.projectId) ?? null
    const normalizedRefs = (assetRefs ?? []).slice(0, PC_REFS_PER_SEND_MAX)
    if (!projectId) return undefined
    if (!sessionSpaceId && normalizedRefs.length === 0) return undefined

    const token = entryScopeToken
      ?? captureCompleteTrustedSessionScopeToken(callerWorkspaceId ?? indexed?.workspaceId ?? null)
    if (!token || !isTrustedSessionScopeTokenCurrent(token)) return undefined

    // The session's bound space must still be the committed active space —
    // a send must never inject content for a space the fence no longer
    // authorizes (post-switch stale session, revoked membership).
    const trustedAccountId = await resolveTrustedProductSpaceAccountId()
    if (!trustedAccountId) return undefined
    const activeProductSpaceId = getRuntimeActiveProductSpace()
    if (!activeProductSpaceId || !isRuntimeFenceBoundToAccount(trustedAccountId)) return undefined
    const space = activeProductSpaceReader(trustedAccountId, activeProductSpaceId)
    // POO-269 U2 (D14): the send-path resolution opens to a committed PERSONAL
    // space as well — a personal project session gets the same bounded header
    // and @ reference injection an enterprise project session gets. The
    // personal branch re-proves the session's project through the resolver's
    // personal branch (POO-269 D4): same discrimination, same
    // `personal:{productSpaceId}` cache segment, `ProjectMembersAdmin`
    // personal list as the authority. The three outcomes branch below.
    if (!space || (space.kind !== 'enterprise' && space.kind !== 'personal') || space.id !== sessionSpaceId) return undefined
    // The send-path budget starts BEFORE the personal re-proof so the proof
    // can only consume part of it — never stack on top (the resolver's own
    // list timeout is 3s; unbounded stacking would starve the references).
    const deadline = Date.now() + sendResolveTimeoutMs
    // POO-269 U2 (D14): a committed PERSONAL space re-proves the session's
    // project through the resolver's personal branch — same discrimination,
    // same `personal:{productSpaceId}` cache segment, `ProjectMembersAdmin`
    // personal list as the authority. The three outcomes diverge:
    // - `member`      → the full flow below (header + references);
    // - `not_member`  → the session's project is gone from the account's
    //   list — fail closed to `undefined`; the sendMessage re-proof owns
    //   the `prj_not_found` refusal;
    // - `unavailable` — which is what the pre-A2 `pm_personal_projects_
    //   unsupported` stub collapses into — must NOT silently drop the
    //   composer's explicit @ references (this function's own invariant:
    //   an explicit reference never vanishes). The header is skipped, the
    //   references are still resolved one by one and each carries its
    //   outcome (`ok`/`failed`) into the persisted snapshot — exactly how
    //   the enterprise branch rides out the same backend failure.
    let personalProjectUnknown = false
    if (space.kind === 'personal') {
      const proof = await raceSendDeadline(
        resolveProjectContext({
          accountId: trustedAccountId,
          productSpaceId: sessionSpaceId as string,
          projectId,
        }),
        deadline,
        () => ({ status: 'unavailable' as const }),
      )
      if (proof.status === 'not_member') return undefined
      personalProjectUnknown = proof.status === 'unavailable'
    }

    const admin = theAdmin()

    // POO-215 Q7: the header is a FIRST-USER-MESSAGE injection. Reads the
    // session's message history (ensureMessagesLoaded makes lazy sessions
    // authoritative here) — after this send persists, the header never rides
    // again. The admin calls below are therefore skipped entirely on every
    // later send of the session.
    const firstTurnSession = await deps.sessionManager.getSession(sessionId).catch(() => null)
    // Unreadable session state = header SKIPPED (fail-closed): guessing
    // "first turn" here could re-flood an old session with its header. The
    // personal branch's `unavailable` outcome also skips the header (the
    // re-proof is not authoritative) while the references still resolve.
    const isFirstProjectHeaderTurn = !personalProjectUnknown
      && firstTurnSession !== null
      && !hasEarlierUserTurn(firstTurnSession)

    // The bounded header (first turn only; skipped on timeout and never
    // retried). POO-261 C7: the digest is the header's only source — its own
    // failure degrades to the one honest 「暂时无法读取摘要」 line (a lookup
    // failure is never folded into 「没有文件」), it never sinks the header
    // or the @ references, and the one-shot first-turn semantics mean the
    // failure is not retried on later sends.
    const headerPromise: Promise<string[]> = isFirstProjectHeaderTurn
      ? (async (): Promise<string[]> => {
        let digest: PcDigestResponse
        try {
          digest = await admin.getDigest(sessionSpaceId as string, projectId)
        } catch (error) {
          deps.platform.logger?.warn(`PC_SEND_HEADER_DIGEST: unavailable: ${error instanceof Error ? error.message : String(error)}`)
          return [PC_HEADER_DIGEST_UNAVAILABLE_LINE]
        }
        return buildProjectHeaderLines({ digest })
      })()
      : Promise.resolve([])

    // The explicit references, one authorized read each — POO-385: a file
    // with a registered LOCAL copy answers from this machine first (same
    // version only; the local read is near-free against the 4s budget and
    // NEVER triggers a download), the admin read path stays the authority
    // for everything else.
    const referencePromise = (async (): Promise<Array<ProjectAssetReference & { content?: string }>> => {
      const resolved: Array<ProjectAssetReference & { content?: string }> = []
      for (const ref of normalizedRefs) {
        try {
          const local = await lookupProjectFileLocal(sessionSpaceId as string, projectId, ref.assetId).catch(() => null)
          // POO-385 review F6: ONLY a pure-text extension answers locally —
          // the UTF-8 direct read costs nothing against the 4s send budget
          // and never queues a converter. A binary format (docx/pdf/…) would
          // need the one-at-a-time worker conversion INSIDE the budget: a
          // couple of concurrent references queue and every one of them
          // times out — so binary keeps the admin read (already converted,
          // cached server-side).
          if (local && local.version === ref.version && isTextClassFile(local.path)) {
            const localText = await getProjectFileLineText({
              path: local.path,
              version: local.version,
              logger: deps.platform.logger,
            }).catch(() => null)
            if (localText && localText.lines.length > 0) {
              const content = localText.lines.join('\n')
              resolved.push({
                assetId: ref.assetId,
                version: ref.version,
                name: ref.name,
                status: 'ok',
                // Same consumption semantics as the admin read: the renderer
                // sees the bounded snippet, the model context the body.
                snippet: content.slice(0, 200),
                content,
              })
              continue
            }
            // An unreadable local copy falls through to the admin read —
            // never a fabricated empty answer.
          }
          const read = await admin.getRead(sessionSpaceId as string, projectId, ref.assetId, ref.version)
          resolved.push({
            assetId: ref.assetId,
            version: ref.version,
            name: ref.name,
            status: 'ok',
            snippet: read.content.slice(0, 200),
            content: read.content,
          })
        } catch (error) {
          const code = projectContextErrorCodeOf(error)
          const status: ProjectAssetReference['status']
            = code === 'pc_not_found' ? 'missing'
              : code === 'pc_content_not_indexed' ? 'stale'
                : 'failed'
          resolved.push({
            assetId: ref.assetId,
            version: ref.version,
            name: ref.name,
            status,
            snippet: null,
          })
        }
      }
      return resolved
    })()

    const [headerLines, references] = await Promise.all([
      raceSendDeadline<string[]>(headerPromise, deadline, () => []),
      raceSendDeadline<Array<ProjectAssetReference & { content?: string }>>(referencePromise, deadline, () => {
        // On deadline: persist the refs as failed so the UI can surface
        // them — an explicit reference never silently vanishes (D7).
        return normalizedRefs.map(ref => ({
          assetId: ref.assetId,
          version: ref.version,
          name: ref.name,
          status: 'failed' as const,
          snippet: null,
        }))
      }),
    ])

    if (references.length === 0 && headerLines.length === 0) return undefined
    const modelContext = buildProjectModelContextBlock({ headerLines, references }) ?? undefined
    const cleanReferences: ProjectAssetReference[] = references.map(({ content: _body, ...rest }) => rest)
    return {
      references: cleanReferences,
      ...(modelContext ? { modelContext } : {}),
    }
  } catch (error) {
    deps.platform.logger?.warn(`PC_SEND_REFERENCES: resolution failed: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/* ------------------------------------------------------------------ */
/* POO-261 r1 (C6/D10): the on-device project folder                   */
/* ------------------------------------------------------------------ */

/** The result both the `pc:fetchProjectFile` RPC and the Agent read tool
 * (`original: true`) consume. `layer` follows the CURRENT version's
 * fact-source state so the tool's reference line needs no extra call.
 *
 * POO-304 (D5): the shape is now a UNION — the saved shape (optionally
 * `unverified: true` when the copy came from the offline registry fallback),
 * or the oversized gate's `needsConfirm` answer (nothing written, the caller
 * re-asks with `largeFileConfirmed: true`). */
export type PcFetchProjectFileResult = {
  path: string
  version: number
  name: string
  reused: boolean
  layer: 'fact' | 'material'
  /** 收口 (rule 15 盲区门): the REUSED copy's byte size on disk — present
   * exactly when `reused` answered from the registry (a fresh download has
   * no stat'd size here; its grant size already drove the confirm gate). */
  sizeBytes?: number
  /** POO-304 (D5): set ONLY by the offline registry fallback — the copy is
   * present but its currency could not be checked against the server. */
  unverified?: true
} | {
  needsConfirm: true
  sizeBytes: number
  version: number
  name: string
}

/**
 * The session record fields the fetch flow needs, read structurally like the
 * facade does: the immutable project binding plus the project identity
 * snapshot whose `name` names the local folder (D10 — 项目名=会话记录
 * `projectContext.name`).
 */
interface ProjectNamedSessionRecord {
  id: string
  productSpaceId?: string
  projectId?: string
  projectContext?: { name?: string }
}

/**
 * Fetches ONE asset's current version into the on-device project folder
 * (`~/Polo/项目文件/<空间>/<项目>/`).
 *
 * Every path component is decided HERE on the trusted side (红线⑦): the
 * space name rides the committed fence (`scope.space.name`), the project
 * name is read from the session record's projectContext snapshot, and the
 * caller's payload contributes only ids. The `sessionId` binding is checked
 * against the requested project — a session (or an unbound caller) can never
 * pull another project's files into its folder. Admin failures keep their
 * mapped pc_* codes; registry/disk failures are the client's OWN boundary
 * and get the dedicated `pc_local_file_failed` code (D10).
 */
export async function pcFetchProjectFile(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: {
    workspaceId: string
    productSpaceId: string
    projectId: string
    sessionId?: string
    assetId: string
    /** POO-304 (D5): the >50 MB confirmation already happened upstream. */
    largeFileConfirmed?: boolean
    /** POO-304 (D5): fall back to the local registry copy when the admin is
     * unreachable (the tab content flow only; the row menu and the tool keep
     * the strict error). */
    offlineFallback?: boolean
  },
): Promise<PcFetchProjectFileResult> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  // POO-261 真机发现（复查跟进）：files pane 的「下载到本机」在项目还没有任何
  // 会话时也要可用（拍板点 2 的人类入口）。sessionId 缺席时不借会话名，
  // 走 D10 的 id 兜底；登记表把文件夹分配固定在首次取用，此后会话出现也
  // 不会迁移。有 sessionId 时仍走会话绑定校验（改名后以会话记录为准）。
  let projectName: string
  if (input.sessionId) {
    const session = deps.sessionManager
      .getSessions()
      .find(candidate => candidate.id === input.sessionId) as ProjectNamedSessionRecord | undefined
    if (!session || session.projectId !== input.projectId) {
      throw pcError('pc_forbidden', 'The session is not bound to the requested project')
    }
    projectName = session.projectContext?.name?.trim() ?? ''
    if (!projectName) {
      throw pcError('pc_local_file_failed', 'The session carries no project name to name the local folder')
    }
  } else {
    projectName = `project-${input.projectId.slice(-8)}`
  }
  try {
    // The asset record is the authority for the current version, the display
    // name and the version checksum — one call feeds the whole flow.
    const assetResponse = await theAdmin().getAsset(input.productSpaceId, input.projectId, input.assetId) as { asset: { name: string; current: { version: number; checksumSha256: string | null; confirmedAt: string | null } } }
    const asset = assetResponse.asset
    assertScopeCurrent(scope)
    const fetched = await fetchProjectFileToLocal({
      productSpaceId: input.productSpaceId,
      projectId: input.projectId,
      spaceName: scope.space.name,
      projectName,
      assetId: input.assetId,
      version: asset.current.version,
      fileName: asset.name,
      checksumSha256: asset.current.checksumSha256,
      // POO-385 review F7: the version's layer rides INTO the registry so a
      // local-first read answers it without another admin round trip.
      layer: asset.current.confirmedAt !== null ? 'fact' : 'material',
      // POO-304 (D5): the gate rides the caller's confirmation — the tab flow
      // leaves it absent so the first oversized ask returns needsConfirm.
      largeFileConfirmed: input.largeFileConfirmed === true,
      fetchDownload: async () => {
        const grant = await theAdmin().getDownload(input.productSpaceId, input.projectId, input.assetId)
        assertScopeCurrent(scope)
        return grant
      },
    })
    if (fetched.status === 'needs-confirm') {
      return { needsConfirm: true, sizeBytes: fetched.sizeBytes, version: asset.current.version, name: asset.name }
    }
    return {
      path: fetched.path,
      version: asset.current.version,
      name: asset.name,
      reused: fetched.reused,
      // 收口 (rule 15 盲区门): the reused copy's statSync size rides out so
      // the render gates see registered oversized copies too.
      ...(fetched.sizeBytes !== undefined ? { sizeBytes: fetched.sizeBytes } : {}),
      layer: asset.current.confirmedAt !== null ? 'fact' : 'material',
    }
  } catch (error) {
    // POO-304 (D5 + P1 review): the OFFLINE fallback — the asset record or
    // the download grant is unreachable (the synthetic unavailable class, or
    // a REAL transport failure: NETWORK_ERROR / TIMEOUT / SERVER_ERROR /
    // 5xx / the pc_service_unavailable volume code), the caller asked for
    // it, and a registered copy is present on disk. Read-only, lock-free,
    // network-free; the copy answers with the REGISTERED version and the
    // `unverified` marker. Without a usable copy the truth is 「服务不可达」
    // — mapped pc_service_unavailable, never the misleading local-save
    // failure. A definitive 4xx (401 included) is not unreachable and keeps
    // its strict mapping below.
    if (isAdminUnreachableFailure(error) && input.offlineFallback === true) {
      const local = await lookupProjectFileLocal(input.productSpaceId, input.projectId, input.assetId).catch(() => null)
      if (local) {
        return {
          path: local.path,
          version: local.version,
          // POO-385 review F7: the registered name/layer (pre-F7 records
          // degrade to the on-disk basename / 'material' inside the lookup).
          name: local.name,
          reused: true,
          layer: local.layer,
          unverified: true,
        }
      }
      throw mapAdminFailure(error)
    }
    if (error instanceof ProjectContextAdminUnavailableError || projectContextErrorCodeOf(error)) {
      throw mapAdminFailure(error)
    }
    deps.platform.logger?.warn(`PC_LOCAL_FILE: ${error instanceof Error ? error.message : String(error)}`)
    throw pcError('pc_local_file_failed', 'The file could not be saved to the project folder')
  }
}

/* ------------------------------------------------------------------ */
/* POO-210 batch upload staging                                        */
/* ------------------------------------------------------------------ */

/**
 * The zip unpack + folder scan that build the batch upload entry list, and
 * the cleanup for the staging they write.
 *
 * Transport-layer only: nothing here touches the PC admin contract — these
 * are LOCAL channels whose error codes (`pc_stage_*`) are a CLIENT-side
 * vocabulary mapped to copy in the renderer, NOT new PC_ERROR_CODES entries
 * (that list governs the admin HTTP surface and stays untouched).
 *
 * The scope gate matches the upload it feeds: same trusted fence, requested
 * space/project must be current, and the space must be writable — staging
 * exists solely to produce upload candidates.
 */

const BATCH_MAX_ENTRY_BYTES_CEILING = 10 * 1024 * 1024 * 1024

function batchMaxEntryBytes(requested: unknown): number {
  const value = typeof requested === 'number' && Number.isFinite(requested) ? Math.floor(requested) : 0
  if (value < 1) throw pcError('pc_validation_error', 'maxEntryBytes must be a positive integer')
  return Math.min(value, BATCH_MAX_ENTRY_BYTES_CEILING)
}

/** The staging failure → LOCAL pc_stage_* code. These codes live in
 * `PC_LOCAL_ERROR_CODES` (the client's own boundary list) — the admin wire
 * contract is untouched. */
function batchSourceError(failure: string): Error {
  const codeOf: Record<string, string> = {
    zip_too_large: 'pc_stage_zip_too_large',
    zip_bomb: 'pc_stage_zip_bomb',
    not_a_zip: 'pc_stage_zip_invalid',
    read_failed: 'pc_stage_read_failed',
    stage_failed: 'pc_stage_write_failed',
  }
  return pcError(codeOf[failure] ?? 'pc_stage_read_failed')
}

export async function pcStageZipBatch(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: PcStageZipBatchInput,
): Promise<PcStagedZipBatchResponse> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const result = await stageZipBatch(input.zipPath, { maxEntryBytes: batchMaxEntryBytes(input.maxEntryBytes) })
  if (!result.ok) {
    deps.platform.logger?.warn(`PC_STAGE_ZIP: ${result.failure} (${input.zipPath})`)
    throw batchSourceError(result.failure)
  }
  return result.batch
}

export async function pcScanFolder(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: PcScanFolderInput,
): Promise<PcScanFolderResponse> {
  const scope = await requireProjectContextScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertRequestedProject(input.projectId)
  assertWritable(scope)
  const result = await scanFolderBatch(input.folderPath, { maxEntryBytes: batchMaxEntryBytes(input.maxEntryBytes) })
  if (!result.ok) {
    deps.platform.logger?.warn(`PC_SCAN_FOLDER: ${result.failure} (${input.folderPath})`)
    throw batchSourceError(result.failure)
  }
  return {
    // Folder scans stage nothing: the upload RPC streams straight from the
    // original file, so stagedPath IS the source path (same contract as zip
    // staging, where it points at the generated staging file instead).
    entries: result.entries.map((entry) => ({ ...entry, entryId: `${entry.sourcePath}:${entry.sizeBytes}`, stagedPath: entry.sourcePath })),
    truncated: result.truncated,
  }
}

export async function pcStageCleanup(
  _deps: HandlerDeps,
  _ctx: RequestContext,
  input: { batchId: string },
): Promise<{ cleaned: boolean }> {
  // Deliberately scope-free: a batchId only ever names a directory INSIDE
  // the staging root (format-checked in cleanupStagedBatch), so the worst a
  // stale or foreign caller can do is remove its own temp debris.
  const cleaned = await cleanupStagedBatch(input.batchId)
  return { cleaned }
}
