import { createReadStream } from 'node:fs'
import { lstat, mkdir, realpath, stat, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { Readable, Transform } from 'node:stream'
import path from 'node:path'

import { AdminClient, AdminError } from '@polo-ai/shared/admin'
import { getAdminUrl } from '@polo-ai/shared/config'
import { getCredentialManager, type CredentialManager } from '@polo-ai/shared/credentials'
import type {
  PcAssetVersionsResponse,
  PcCompleteUploadResponse,
  PcCreateAssetInput,
  PcCreateEntryInput,
  PcCreateUploadInput,
  PcDeleteEntryInput,
  PcDigestResponse,
  PcDownloadResponse,
  PcEditLeaseReleaseResponse,
  PcEditLeaseResponse,
  PcEntryMutationResponse,
  PcEntryRevisionInput,
  PcEntryVersionResponse,
  PcEntryVersionsResponse,
  PcFactsResponse,
  PcMutationResponse,
  PcPreviewResponse,
  PcReadPageResponse,
  PcReadResponse,
  PcRelatedEntriesRequest,
  PcRelatedEntriesResponse,
  PcRestoreEntryVersionInput,
  PcRestoreInput,
  PcScopedSearchResponse,
  PcSearchResponse,
  PcSetConfirmedInput,
  PcSetPinnedInput,
  PcSummaryResponse,
  PcUpdateAssetInput,
  PcUpdateEntryInput,
  PcUploadGrantResponse,
} from '@polo-ai/shared/admin/project-context-contract'
// POO-215 U6: the compat projection lives at the RPC boundary layer, not in
// the GENERATED contract (which keeps `parsing` required to mirror the new
// admin verbatim).
import type { PcCapabilitiesCompat } from '@polo-ai/shared/protocol'

/**
 * The project-context admin adapter (adjudication D3.4).
 *
 * The Polo client NEVER holds project storage credentials. This module is the
 * server-side bridge that: resolves the signed-in member's admin Bearer
 * (CredentialManager — the same token the KB admin mode already rides),
 * issues the admin control-plane calls, and performs the two byte channels —
 * streaming a local file straight to the granted upload URL (headers bound by
 * the grant, NO admin Bearer attached), and streaming a granted download URL
 * to a local path. The URLs are short-lived single-object capabilities.
 *
 * Failure shape: admin-unreachable / signed-out resolves per-call — the RPC
 * layer turns them into stable pc_* codes; nothing here invents fallbacks.
 */

const PC_REQUEST_TIMEOUT_MS = 15_000

/**
 * POO-205: the project (inside the organization space) owns the asset scope —
 * every adapter method addresses BOTH the committed organization space and
 * the `projectId` inside it; the admin route validates
 * project ⊆ organization ⊕ membership.
 */
export interface ProjectContextAdmin {
  capabilities(productSpaceId: string, projectId: string): Promise<PcCapabilitiesCompat>
  /** POO-215 U5: re-queue the index pipeline for ONE failed asset. */
  indexRetry(productSpaceId: string, projectId: string, assetId: string): Promise<{ jobId: string }>
  summary(productSpaceId: string, projectId: string): Promise<PcSummaryResponse>
  listAssets(productSpaceId: string, projectId: string, query: {
    view?: string
    tag?: string
    pinned?: string
    processing?: string
    /** POO-261 r1: `"true"` keeps only files whose CURRENT version is a fact
     * source; `"false"` filters nothing (same as absent). */
    factSource?: string
    q?: string
    limit?: number
    cursor?: string
  }): Promise<{ assets: PcMutationResponse['asset'][]; nextCursor?: string; canManage: boolean }>
  /** POO-450 U3 (POL-403): `includeEditLease` rides the optional query
   * parameter — the response is the frozen shape plus `editLease` (present
   * only when the parameter rode the request). */
  getAsset(productSpaceId: string, projectId: string, assetId: string, options?: { includeEditLease?: boolean }): Promise<PcMutationResponse>
  /** POO-450 U3 (POL-403): the edit lease commands — acquire / renew answer
   * `{ lease }`, release answers `{ released }` (idempotent false when nothing
   * of ours was held). A 409 refusal surfaces as AdminError
   * `pc_edit_lease_held` with the valid holder in `details.editLease`. */
  acquireEditLease(productSpaceId: string, projectId: string, assetId: string): Promise<PcEditLeaseResponse>
  renewEditLease(productSpaceId: string, projectId: string, assetId: string): Promise<PcEditLeaseResponse>
  releaseEditLease(productSpaceId: string, projectId: string, assetId: string): Promise<PcEditLeaseReleaseResponse>
  createAsset(productSpaceId: string, projectId: string, input: PcCreateAssetInput): Promise<PcUploadGrantResponse>
  createUpload(productSpaceId: string, projectId: string, assetId: string, input: PcCreateUploadInput): Promise<PcUploadGrantResponse>
  completeUpload(productSpaceId: string, projectId: string, assetId: string, uploadId: string): Promise<PcCompleteUploadResponse>
  updateAsset(productSpaceId: string, projectId: string, assetId: string, input: PcUpdateAssetInput): Promise<PcMutationResponse>
  setConfirmed(productSpaceId: string, projectId: string, assetId: string, input: PcSetConfirmedInput): Promise<PcMutationResponse>
  setPinned(productSpaceId: string, projectId: string, assetId: string, input: PcSetPinnedInput): Promise<PcMutationResponse>
  trashAsset(productSpaceId: string, projectId: string, assetId: string, expectedRevision: number): Promise<PcMutationResponse>
  restoreAsset(productSpaceId: string, projectId: string, assetId: string, input: PcRestoreInput): Promise<PcMutationResponse>
  getDownload(productSpaceId: string, projectId: string, assetId: string, version?: number): Promise<PcDownloadResponse>
  /** POO-261 r1: `offset` present = paged read (PcReadPageResponse); absent =
   * the frozen legacy read shape. The admin client branches the parse on it. */
  getRead(productSpaceId: string, projectId: string, assetId: string, version?: number, offset?: number): Promise<PcReadResponse | PcReadPageResponse>
  getPreview(productSpaceId: string, projectId: string, assetId: string, version?: number): Promise<PcPreviewResponse>
  /** POO-261 r1: `scope` present = scoped response (asset|entry hits); absent =
   * the frozen legacy tag-bearing shape. */
  search(productSpaceId: string, projectId: string, query: { q: string; tag?: string; scope?: string; limit?: number }): Promise<PcSearchResponse | PcScopedSearchResponse>
  rebuild(productSpaceId: string, projectId: string): Promise<{ jobId: string }>

  /* POO-261 r1 (C2): fact sources, entry family, facts page and digest. The
   * scope gate and error mapping live in the service layer; this adapter only
   * addresses the admin control plane. */
  /** Version history of ONE asset, newest first. */
  listAssetVersions(productSpaceId: string, projectId: string, assetId: string): Promise<PcAssetVersionsResponse>
  /** The unified facts page (entries + fact-source files). */
  listFacts(productSpaceId: string, projectId: string, query: {
    view?: string
    kind?: string
    q?: string
    limit?: number
    cursor?: string
  }): Promise<PcFactsResponse>
  /** Cached project digest (`ready=false` while the library organizes). */
  getDigest(productSpaceId: string, projectId: string): Promise<PcDigestResponse>
  createEntry(productSpaceId: string, projectId: string, input: PcCreateEntryInput): Promise<PcEntryMutationResponse>
  getEntry(productSpaceId: string, projectId: string, entryId: string): Promise<PcEntryMutationResponse>
  updateEntry(productSpaceId: string, projectId: string, entryId: string, input: PcUpdateEntryInput): Promise<PcEntryMutationResponse>
  deleteEntry(productSpaceId: string, projectId: string, entryId: string, input: PcDeleteEntryInput): Promise<PcEntryMutationResponse>
  listEntryVersions(productSpaceId: string, projectId: string, entryId: string): Promise<PcEntryVersionsResponse>
  getEntryVersion(productSpaceId: string, projectId: string, entryId: string, version: number): Promise<PcEntryVersionResponse>
  restoreEntryVersion(productSpaceId: string, projectId: string, entryId: string, input: PcRestoreEntryVersionInput): Promise<PcEntryMutationResponse>
  archiveEntry(productSpaceId: string, projectId: string, entryId: string, input: PcEntryRevisionInput): Promise<PcEntryMutationResponse>
  unarchiveEntry(productSpaceId: string, projectId: string, entryId: string, input: PcEntryRevisionInput): Promise<PcEntryMutationResponse>
  restoreEntry(productSpaceId: string, projectId: string, entryId: string, input: PcEntryRevisionInput): Promise<PcEntryMutationResponse>
  relatedEntries(productSpaceId: string, projectId: string, input: PcRelatedEntriesRequest): Promise<PcRelatedEntriesResponse>
}

export class ProjectContextAdminUnavailableError extends Error {
  readonly code: 'pc_admin_unreachable' | 'pc_signed_out'
  constructor(code: 'pc_admin_unreachable' | 'pc_signed_out', message: string) {
    super(message)
    this.name = 'ProjectContextAdminUnavailableError'
    this.code = code
  }
}

/** The admin error's stable pc_* wire code, when one rode the response. */
export function projectContextErrorCodeOf(error: unknown): string | null {
  if (error instanceof AdminError) {
    const code = (error as unknown as { errorCode?: unknown }).errorCode
    if (typeof code === 'string' && code.startsWith('pc_')) return code
  }
  return null
}

async function withAdmin<T>(run: (client: AdminClient, accessToken: string) => Promise<T>): Promise<T> {
  const adminUrl = getAdminUrl()
  if (!adminUrl) {
    throw new ProjectContextAdminUnavailableError('pc_admin_unreachable', 'No admin server is configured')
  }
  let session: Awaited<ReturnType<CredentialManager['getAdminTokens']>> = null
  try {
    session = await getCredentialManager().getAdminTokens()
  } catch {
    session = null
  }
  if (!session) {
    throw new ProjectContextAdminUnavailableError('pc_signed_out', 'No signed-in admin session is available')
  }
  // The PC surface MUST ride the same 401 → refresh → retry contract as every
  // other admin client: admin access tokens live 15 minutes, and a client
  // without a tokenStore turned every routine lapse into a raw 401 that the
  // caller can only report as "project file service unavailable". The stored
  // account id anchors the refresh — a token that drifted to another account
  // (workspace switch mid-call) is never reused or persisted.
  const accountId = session.userId
  const client = new AdminClient(adminUrl, {
    requestTimeoutMs: PC_REQUEST_TIMEOUT_MS,
    // POO-382: opt-in wire retry (read-optimized budget; first non-GET
    // attempt keeps full T) within the 24s budget (RPC 30s − 6s headroom).
    retryBudgetMs: 24_000,
    // POO-496 B2: `pc_feature_disabled` is a DETERMINISTIC configuration
    // state — the admin answers it with this machine code on every
    // project-context route of the whole deployment. Retrying it burned the
    // whole 24s budget per call (the send-path write probe paid it on every
    // turn); it must surface after ONE attempt. Genuine transients
    // (`pc_library_not_ready`, plain 5xx, TIMEOUT/NETWORK_ERROR, 429) keep
    // every retry rule above.
    noRetryErrorCodes: ['pc_feature_disabled'],
    tokenStore: {
      async getRefreshToken() {
        const current = await getCredentialManager().getAdminTokens()
        if (!current || current.userId !== accountId) return null
        return current.refreshToken
      },
      // POO-382 review F5: same shape as the pm / my-apps adapters — a late
      // 401 retries directly with the token another channel's single-flight
      // refresh just minted, without a second refresh call.
      async getAccessToken() {
        const current = await getCredentialManager().getAdminTokens()
        if (!current || current.userId !== accountId) return null
        return current.accessToken
      },
      async onTokensRefreshed(refreshed) {
        const current = await getCredentialManager().getAdminTokens()
        if (!current || current.userId !== accountId) {
          throw new Error('Admin session changed during project-context token refresh')
        }
        await getCredentialManager().setAdminTokens({
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken,
          expiresAt: Date.now() + refreshed.expiresIn * 1000,
          userId: current.userId,
          username: current.username,
          displayName: current.displayName,
          role: current.role,
          groupIds: current.groupIds,
        })
      },
    },
  })
  return run(client, session.accessToken)
}

/** The live adapter used by RPC handlers and the send path. */
export function getProjectContextAdmin(): ProjectContextAdmin {
  const encoded = (productSpaceId: string) => encodeURIComponent(productSpaceId)
  const query = (params: Record<string, string | number | undefined>): string => {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== '') search.set(key, String(value))
    }
    const encodedQuery = search.toString()
    return encodedQuery ? `?${encodedQuery}` : ''
  }
  return {
    capabilities: (productSpaceId, projectId) =>
      withAdmin((client, token) =>
        client.getProjectContextCapabilities(token, productSpaceId, projectId)),
    summary: (productSpaceId, projectId) =>
      withAdmin((client, token) =>
        client.getProjectContextSummary(token, productSpaceId, projectId)),
    listAssets: (productSpaceId, projectId, listQuery) =>
      withAdmin((client, token) =>
        client.listProjectContextAssets(token, productSpaceId, projectId, listQuery)),
    getAsset: (productSpaceId, projectId, assetId, options) =>
      withAdmin((client, token) =>
        client.getProjectContextAsset(token, productSpaceId, projectId, assetId, options)),
    // POO-450 U3 (POL-403): the edit lease commands, passthrough verbatim.
    acquireEditLease: (productSpaceId, projectId, assetId) =>
      withAdmin((client, token) =>
        client.acquireProjectContextEditLease(token, productSpaceId, projectId, assetId)),
    renewEditLease: (productSpaceId, projectId, assetId) =>
      withAdmin((client, token) =>
        client.renewProjectContextEditLease(token, productSpaceId, projectId, assetId)),
    releaseEditLease: (productSpaceId, projectId, assetId) =>
      withAdmin((client, token) =>
        client.releaseProjectContextEditLease(token, productSpaceId, projectId, assetId)),
    createAsset: (productSpaceId, projectId, input) =>
      withAdmin((client, token) =>
        client.createProjectContextAsset(token, productSpaceId, projectId, input)),
    createUpload: (productSpaceId, projectId, assetId, input) =>
      withAdmin((client, token) =>
        client.createProjectContextUpload(token, productSpaceId, projectId, assetId, input)),
    completeUpload: (productSpaceId, projectId, assetId, uploadId) =>
      withAdmin((client, token) =>
        client.completeProjectContextUpload(token, productSpaceId, projectId, assetId, uploadId)),
    updateAsset: (productSpaceId, projectId, assetId, input) =>
      withAdmin((client, token) =>
        client.updateProjectContextAsset(token, productSpaceId, projectId, assetId, input)),
    setConfirmed: (productSpaceId, projectId, assetId, input) =>
      withAdmin((client, token) =>
        client.setProjectContextConfirmed(token, productSpaceId, projectId, assetId, input)),
    setPinned: (productSpaceId, projectId, assetId, input) =>
      withAdmin((client, token) =>
        client.setProjectContextPinned(token, productSpaceId, projectId, assetId, input)),
    trashAsset: (productSpaceId, projectId, assetId, expectedRevision) =>
      withAdmin((client, token) =>
        client.trashProjectContextAsset(token, productSpaceId, projectId, assetId, expectedRevision)),
    restoreAsset: (productSpaceId, projectId, assetId, input) =>
      withAdmin((client, token) =>
        client.restoreProjectContextAsset(token, productSpaceId, projectId, assetId, input)),
    getDownload: (productSpaceId, projectId, assetId, version) =>
      withAdmin((client, token) =>
        client.getProjectContextDownload(token, productSpaceId, projectId, assetId, version)),
    getRead: (productSpaceId, projectId, assetId, version, offset) =>
      withAdmin((client, token) =>
        client.getProjectContextRead(token, productSpaceId, projectId, assetId, version, offset)),
    getPreview: (productSpaceId, projectId, assetId, version) =>
      withAdmin((client, token) =>
        client.getProjectContextPreview(token, productSpaceId, projectId, assetId, version)),
    search: (productSpaceId, projectId, searchQuery) =>
      withAdmin((client, token) =>
        client.searchProjectContextAssets(token, productSpaceId, projectId, searchQuery)),
    rebuild: (productSpaceId, projectId) =>
      withAdmin((client, token) =>
        client.rebuildProjectContext(token, productSpaceId, projectId)),
    indexRetry: (productSpaceId, projectId, assetId) =>
      withAdmin((client, token) =>
        client.retryProjectContextIndex(token, productSpaceId, projectId, assetId)),
    // POO-261 r1 (C2): fact sources, entry family, facts page and digest.
    listAssetVersions: (productSpaceId, projectId, assetId) =>
      withAdmin((client, token) =>
        client.getProjectContextAssetVersions(token, productSpaceId, projectId, assetId)),
    listFacts: (productSpaceId, projectId, factsQuery) =>
      withAdmin((client, token) =>
        client.listProjectContextFacts(token, productSpaceId, projectId, factsQuery)),
    getDigest: (productSpaceId, projectId) =>
      withAdmin((client, token) =>
        client.getProjectContextDigest(token, productSpaceId, projectId)),
    createEntry: (productSpaceId, projectId, input) =>
      withAdmin((client, token) =>
        client.createProjectContextEntry(token, productSpaceId, projectId, input)),
    getEntry: (productSpaceId, projectId, entryId) =>
      withAdmin((client, token) =>
        client.getProjectContextEntry(token, productSpaceId, projectId, entryId)),
    updateEntry: (productSpaceId, projectId, entryId, input) =>
      withAdmin((client, token) =>
        client.updateProjectContextEntry(token, productSpaceId, projectId, entryId, input)),
    deleteEntry: (productSpaceId, projectId, entryId, input) =>
      withAdmin((client, token) =>
        client.deleteProjectContextEntry(token, productSpaceId, projectId, entryId, input)),
    listEntryVersions: (productSpaceId, projectId, entryId) =>
      withAdmin((client, token) =>
        client.listProjectContextEntryVersions(token, productSpaceId, projectId, entryId)),
    getEntryVersion: (productSpaceId, projectId, entryId, version) =>
      withAdmin((client, token) =>
        client.getProjectContextEntryVersion(token, productSpaceId, projectId, entryId, version)),
    restoreEntryVersion: (productSpaceId, projectId, entryId, input) =>
      withAdmin((client, token) =>
        client.restoreProjectContextEntryVersion(token, productSpaceId, projectId, entryId, input)),
    archiveEntry: (productSpaceId, projectId, entryId, input) =>
      withAdmin((client, token) =>
        client.archiveProjectContextEntry(token, productSpaceId, projectId, entryId, input)),
    unarchiveEntry: (productSpaceId, projectId, entryId, input) =>
      withAdmin((client, token) =>
        client.unarchiveProjectContextEntry(token, productSpaceId, projectId, entryId, input)),
    restoreEntry: (productSpaceId, projectId, entryId, input) =>
      withAdmin((client, token) =>
        client.restoreProjectContextEntry(token, productSpaceId, projectId, entryId, input)),
    relatedEntries: (productSpaceId, projectId, input) =>
      withAdmin((client, token) =>
        client.listRelatedProjectContextEntries(token, productSpaceId, projectId, input)),
  }
}

/**
 * Streams a local file DIRECTLY to the granted upload URL. The grant's
 * requiredHeaders travel verbatim; no admin credential is ever attached to
 * this request. Completion (admin verification + publish) is a separate
 * call the service composes after this resolves.
 *
 * POO-332 T1: optional `onProgress` (called once per streamed block with the
 * running byte total) and `signal` (an external abort — the chat-transfer
 * cancel path). The external abort is merged with the internal timeout: both
 * abort the same request.
 */
export async function putProjectContextFile(input: {
  grant: PcUploadGrantResponse
  filePath: string
  timeoutMs?: number
  onProgress?: (sentBytes: number) => void
  signal?: AbortSignal
}): Promise<void> {
  const fileStat = await stat(input.filePath)
  if (!fileStat.isFile()) {
    // POO-255: the coded shapes the upload diag event classifies
    // (`project_file_upload_failed` in the service layer).
    throw Object.assign(new Error(`Not a file: ${input.filePath}`), { code: 'not_a_file' })
  }
  const announced = input.grant.requiredHeaders['content-length']
  if (announced !== undefined && Number(announced) !== fileStat.size) {
    // The grant is bound to the announced size; a drifted file must not be
    // uploaded (the storage-side size check would reject it anyway).
    throw Object.assign(new Error('Local file size no longer matches the announced upload'), { code: 'size_drift' })
  }
  if (input.signal?.aborted) {
    throw Object.assign(new Error('Upload aborted before it started'), { code: 'aborted' })
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 30 * 60_000)
  // POO-332 T1: merge the caller's signal with the timeout — either aborts
  // the fetch, and the listener is always removed so a long-lived caller
  // signal never leaks into this module.
  const onExternalAbort = () => controller.abort()
  input.signal?.addEventListener('abort', onExternalAbort, { once: true })
  let response: Response
  try {
    let sent = 0
    const counting = new Transform({
      transform(chunk: Buffer, _enc, callback) {
        sent += chunk.length
        try {
          input.onProgress?.(sent)
        } catch {
          // A progress observer must never break the byte channel.
        }
        callback(null, chunk)
      },
    })
    const stream = Readable.toWeb(createReadStream(input.filePath).pipe(counting)) as unknown as ReadableStream
    response = await fetch(input.grant.uploadUrl, {
      method: input.grant.method,
      headers: input.grant.requiredHeaders,
      body: stream,
      signal: controller.signal,
      duplex: 'half',
    } as RequestInit)
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener('abort', onExternalAbort)
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    throw Object.assign(new Error(`Upload was rejected (${response.status})`), {
      code: 'put_rejected',
      status: response.status,
    })
  }
  void response.body?.cancel().catch(() => {})
}

/* ------------------------------------------------------------------ */
/* Download destination (main-process authority)                       */
/* ------------------------------------------------------------------ */

/** The ONLY directory downloads may land in — decided by THIS process, never
 * by the renderer. Same convention as the app's other attachment downloads:
 * the OS Downloads folder. */
let downloadRootOverride: string | null = null

/** Test seam: pin the download root so containment/symlink behavior is
 * observable without touching the user's real Downloads folder. */
export function setProjectContextDownloadRootForTests(root: string | null): void {
  downloadRootOverride = root
}

/** Resolved REAL root: a parent-chain symlink (macOS /tmp → /private/tmp, or
 * a user-replaced Downloads entry) must not widen the writable set. */
async function projectContextDownloadRoot(): Promise<string> {
  const requested = downloadRootOverride ?? path.join(homedir(), 'Downloads')
  await mkdir(requested, { recursive: true })
  return realpath(requested)
}

/** The caller's targetPath contributes a FILE NAME at most — every directory
 * component (`..`, absolute paths, separators) is discarded before any
 * filesystem call ever sees it. */
function downloadFileNameOf(requestedPath: string): string {
  const base = path.basename(requestedPath ?? '').trim()
  if (!base || base === '.' || base === '..' || base === path.sep) {
    throw new Error('A download file name is required')
  }
  return base
}

function slotPath(fileName: string, ordinal: number): string {
  if (ordinal === 0) return fileName
  const ext = path.extname(fileName)
  const stem = ext ? fileName.slice(0, -ext.length) : fileName
  return `${stem} (${ordinal + 1})${ext}`
}

/** Finder-style naming: an existing entry is never silently overwritten, the
 * next free `name (2).ext` ordinal is used instead. */
async function firstFreeOrdinal(root: string, fileName: string): Promise<number> {
  for (let ordinal = 0; ordinal < 100; ordinal += 1) {
    try {
      await lstat(path.join(root, slotPath(fileName, ordinal)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ordinal
      throw error
    }
  }
  throw new Error(`No free download slot for ${fileName}`)
}

/** Bridges a granted response body to a node readable we own. Pumping the
 * reader by hand (instead of Readable.fromWeb) matters because a mid-transfer
 * failure must REJECT the write pipeline — fromWeb leaves the node side
 * stalled forever on some runtimes when the web stream errors, which would
 * hang this call and leave the temp file in place. */
function projectContextBodyStream(body: ReadableStream<Uint8Array>): Readable {
  const reader = body.getReader()
  return new Readable({
    read(this: Readable) {
      void reader.read().then(
        (chunk) => {
          if (chunk.done) this.push(null)
          else this.push(chunk.value)
        },
        (error: unknown) => {
          this.destroy(error instanceof Error ? error : new Error(String(error)))
        },
      )
    },
    destroy(this: Readable, error: Error | null, callback: (error?: Error | null) => void) {
      void reader.cancel().catch(() => {})
      callback(error)
    },
  })
}

/**
 * Streams a granted download URL to the downloads directory THIS process
 * owns. The URL is a short-lived attachment capability — no admin credential
 * is attached.
 *
 * Destination discipline (consensus S-04+X9): the renderer's targetPath only
 * ever supplies the file name; the directory is fixed here, re-checked for
 * containment, and the final entry is created by an atomic no-clobber
 * `link()` from a private temp file in the same directory — a failed or
 * interrupted download can never leave a half-written file at the visible
 * name, and an existing file (or a planted symlink) is never overwritten.
 */
export async function downloadProjectContextFile(input: {
  url: string
  targetPath: string
  timeoutMs?: number
}): Promise<string> {
  const root = await projectContextDownloadRoot()
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep
  const fileName = downloadFileNameOf(input.targetPath)
  // Defense in depth: even after basename-only narrowing, prove containment.
  const resolved = path.resolve(root, fileName)
  if (resolved !== root && !resolved.startsWith(rootWithSep)) {
    throw new Error('Download destination escaped the downloads directory')
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 30 * 60_000)
  let response: Response
  try {
    response = await fetch(input.url, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {})
    throw new Error(`Download failed (${response.status})`)
  }

  let ordinal = await firstFreeOrdinal(root, fileName)
  let targetPath = path.join(root, slotPath(fileName, ordinal))
  const tempPath = path.join(root, `.${fileName}.${randomUUID()}.part`)
  let placed = false
  // Identity of the bytes THIS download wrote (review R-5): the temp copy is
  // hard-linked into place, so the published entry shares its device/inode. A
  // third party that swaps the name between publish and the post-publish
  // realpath re-check must not lose their file to our cleanup.
  let writtenIdentity: { dev: number; ino: number } | null = null
  try {
    const { pipeline } = await import('node:stream/promises')
    const { createWriteStream } = await import('node:fs')
    const { link, stat } = await import('node:fs/promises')
    const nodeStream = projectContextBodyStream(response.body as ReadableStream<Uint8Array>)
    await pipeline(nodeStream, createWriteStream(tempPath, { flags: 'wx' }))
    const written = await stat(tempPath)
    writtenIdentity = { dev: written.dev, ino: written.ino }
    // Atomic no-clobber publish: EEXIST means a concurrent download claimed
    // the name between the probe and here — fall through to the next ordinal
    // instead of ever replacing an entry this download did not write.
    for (let guard = 0; guard < 100; guard += 1) {
      try {
        await link(tempPath, targetPath)
        placed = true
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        ordinal += 1
        targetPath = path.join(root, slotPath(fileName, ordinal))
      }
    }
    if (!placed) throw new Error(`No free download slot for ${fileName}`)
  } catch (error) {
    void response.body?.cancel().catch(() => {})
    throw error
  } finally {
    // The temp copy is either published (hard-linked) or dead weight.
    await unlink(tempPath).catch(() => {})
  }

  // Post-publish proof: the saved entry resolves back inside the real root.
  const savedPath = await realpath(targetPath)
  if (!savedPath.startsWith(rootWithSep)) {
    // Remove the entry only if it is STILL the file this download wrote
    // (review R-5): unlinking blind could delete a file a third party swapped
    // in after our publish. Skipping cleanup is the safe failure mode — the
    // call still rejects.
    if (writtenIdentity && (await isSameFile(targetPath, writtenIdentity))) {
      await unlink(targetPath).catch(() => {})
    }
    throw new Error('The saved download resolved outside the downloads directory')
  }
  return savedPath
}

/** True when `targetPath` still names the very file this download wrote —
 *  same device + inode as the temp copy it was hard-linked from. */
async function isSameFile(
  targetPath: string,
  identity: { dev: number; ino: number },
): Promise<boolean> {
  try {
    const current = await stat(targetPath)
    return current.dev === identity.dev && current.ino === identity.ino
  } catch {
    return false
  }
}
