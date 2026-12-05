/**
 * POO-229: `polo.publish` adapter for provider `airdrop`.
 *
 * Talks to the same production HTTP API as the AirDrop CLI, from Main. The
 * AirDrop API token never enters an App page: it lives in the injected token
 * store (the encrypted credential store in production) under the Polo
 * `accountId` that bound it, and every call names that account explicitly.
 *
 * `fetch`, the token store, the ticket issuer, deflation and the clock are
 * injected, so the whole adapter is unit-testable without Electron or network.
 * Nothing is ever retried: a failed upload is aborted best-effort and surfaced.
 * `bind` is idempotent (a stored token AirDrop still accepts is kept), and an
 * AirDrop 401 always means `publish_unbound` with the stored token dropped.
 *
 * Errors are `AppSdkPublishError` with a stable `PoloErrorCode`. Messages carry
 * the upstream HTTP status and error code only — never a token, ticket, body or
 * upstream message text.
 */
import { Buffer } from 'node:buffer'
import {
  PUBLISH_MAX_FILE_BYTES, PUBLISH_MAX_TOTAL_BYTES, validPublishDeployInput, validPublishToken, validPublishVisibilityInput,
} from '../../../../packages/sdk/src/protocol'
import type {
  PoloErrorCode, PublishBindResult, PublishDeployInput, PublishDeployResult, PublishProvider, PublishStatus,
  PublishVisibilityResult,
} from '../../../../packages/sdk/src/protocol'
import { buildZip } from './app-sdk-zip'

export const PUBLISH_PROVIDER: PublishProvider = 'airdrop'
export const AIRDROP_DEFAULT_BASE_URL = 'https://airdrop.z-h-ai.com'
/** AirDrop's multipart chunk size; chunks are uploaded sequentially and never larger. */
export const PUBLISH_UPLOAD_CHUNK_BYTES = 5 * 1024 * 1024
const VERIFY_URL_TIMEOUT_MS = 10_000
const VERIFY_URL_MAX_REDIRECTS = 3
/** The upload endpoint dispatches on the `.zip` extension; the name itself is never shown. */
const UPLOAD_FILENAME = 'polo-deploy.zip'
const MAX_RESPONSE_BYTES = 1024 * 1024
const DEFAULT_TIMEOUT_MS = 60_000
/** Opaque ids are only ever placed in a URL path when they cannot alter it. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,200}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SAFE_ERROR_CODE = /^[A-Za-z0-9_-]{1,64}$/

export class AppSdkPublishError extends Error {
  constructor(readonly code: PoloErrorCode, detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'AppSdkPublishError'
  }
}

export interface PublishAccount { id: string; name: string }
export interface PublishTokenRecord { token: string; tokenId?: string; account: PublishAccount }
/** Main-owned token store; production is the encrypted credential manager (`publish_token`). */
export interface PublishTokenStore {
  get(accountId: string): Promise<PublishTokenRecord | null>
  set(accountId: string, record: PublishTokenRecord): Promise<void>
  delete(accountId: string): Promise<void>
}
/**
 * Result of asking the trusted Admin session owner for a single sign-on
 * ticket. Structural mirror of server-core's `PublishTicketOutcome`, so this
 * module stays free of Electron and of any other workspace package.
 */
export type PublishTicketOutcome =
  | { ok: true; ticket: string }
  /** No current trusted Polo session for that account (signed out, switched, ended). */
  | { ok: false; reason: 'session_unavailable' }
  /** polo-admin refused or could not be reached; `errorCode` is content-free. */
  | { ok: false; reason: 'failed'; errorCode: string }
export type PublishTicketIssuer = (accountId: string) => Promise<PublishTicketOutcome>
/** The request handed to `fetch`; API calls keep `redirect: 'error'` so the Bearer never follows a redirect. */
export interface PublishRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'
  headers: Record<string, string>
  body?: Uint8Array
  signal: AbortSignal
  redirect: 'error' | 'manual'
}
export type PublishFetch = (url: string, request: PublishRequest) => Promise<Response>

export interface PublishDeployOptions {
  /** Reads a sandbox-relative file for `{ path, storagePath }` entries. */
  readStorageFile?: (storagePath: string) => Promise<Uint8Array>
}

/**
 * POO-286 U5: an already-located deploy file. `deploy` parses the three wire
 * forms (`content` | `contentBase64` | `storagePath`) into these entries; the
 * main-assistant executor hands binary readers over directly, so deep
 * Next-export paths never round-trip through base64.
 */
export interface PublishDeployFileEntry {
  path: string
  read: () => Promise<Uint8Array>
}
/** Deploy input for already-located entries (same fields as `PublishDeployInput` minus the file forms). */
export interface PublishDeployFilesInput {
  name: string
  projectId?: string
  verifyUrl?: boolean
}

export interface AppSdkPublishOptions {
  tokenStore: PublishTokenStore
  ticketIssuer: PublishTicketIssuer
  /** AirDrop API origin. Defaults to `POLO_AIRDROP_API_URL` (tests/dev), then production. */
  baseUrl?: string
  fetch?: PublishFetch
  deflate?: (data: Uint8Array) => Promise<Uint8Array>
  now?: () => Date
  timeoutMs?: number
  verifyTimeoutMs?: number
  /** Diagnostics sink: method, path and status only. */
  log?: (message: string) => void
}

type HttpMethod = PublishRequest['method']
type Envelope = Record<string, unknown>

const isRecord = (value: unknown): value is Envelope => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined
/** AirDrop answers `{ success: true, data }` on some routes and a bare object on others. */
function unwrap(body: unknown): Envelope {
  const record = isRecord(body) ? body : {}
  return record.success === true && isRecord(record.data) ? record.data : record
}
function errorCode(body: unknown): string {
  if (!isRecord(body)) return 'ERROR'
  for (const key of ['error_code', 'error', 'code']) {
    const value = body[key]
    if (typeof value === 'string' && SAFE_ERROR_CODE.test(value)) return value
  }
  return 'ERROR'
}
class ResponseTooLargeError extends Error {}

async function readBody(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) { void reader.cancel().catch(() => {}); throw new ResponseTooLargeError() }
    chunks.push(value)
  }
  const joined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength }
  return new TextDecoder('utf-8').decode(joined)
}
/** AirDrop has no display name for some accounts; their email or phone is never forwarded to an App. */
function displayName(user: Envelope): string {
  return text(user.name) ?? 'AirDrop user'
}

/**
 * A version number as AirDrop reports it: `version_number` on upload/complete,
 * or a current-version number should the project route ever carry one.
 * Anything else (missing, not a positive integer) reads as unknown.
 */
function versionNumber(...bodies: Array<Envelope | undefined>): number | undefined {
  for (const body of bodies) {
    for (const key of ['version_number', 'versionNumber', 'current_version_number', 'currentVersionNumber']) {
      const value = body?.[key]
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value
    }
  }
  return undefined
}
export class AppSdkPublish {
  private readonly baseUrl: string
  private readonly fetch: PublishFetch | undefined
  private readonly deflate: ((data: Uint8Array) => Promise<Uint8Array>) | undefined
  private readonly now: () => Date
  private readonly timeoutMs: number
  private readonly verifyTimeoutMs: number

  constructor(private readonly options: AppSdkPublishOptions) {
    const raw = (options.baseUrl ?? process.env.POLO_AIRDROP_API_URL ?? AIRDROP_DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
    let origin = ''
    try { const url = new URL(raw); if (url.protocol === 'https:' || url.protocol === 'http:') origin = url.origin } catch { /* stays unavailable */ }
    this.baseUrl = origin
    this.fetch = options.fetch
    this.deflate = options.deflate
    this.now = options.now ?? (() => new Date())
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.verifyTimeoutMs = options.verifyTimeoutMs ?? VERIFY_URL_TIMEOUT_MS
  }

  private fail(code: PoloErrorCode, detail: string): never { throw new AppSdkPublishError(code, detail) }
  private requireConfig(): void {
    if (!this.baseUrl || !this.fetch) this.fail('publish_unavailable', 'AirDrop API is not configured')
  }
  private async stored<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation() } catch { return this.fail('publish_unavailable', 'token store is unavailable') }
  }
  private async bound(accountId: string): Promise<string> {
    const record = await this.stored(() => this.options.tokenStore.get(accountId))
    if (!record || typeof record.token !== 'string' || !record.token) return this.fail('publish_unbound', 'no token for this account')
    return record.token
  }

  /**
   * Forgets a token AirDrop just rejected, when it is the one this account has
   * stored. Best effort: if the record survives, the next call is told again.
   */
  private async dropRejectedToken(accountId: string | undefined, rejected: string): Promise<void> {
    if (!accountId) return
    try {
      const current = await this.options.tokenStore.get(accountId)
      if (current?.token === rejected) await this.options.tokenStore.delete(accountId)
    } catch { /* Nothing else to do; the App is still told the binding is gone. */ }
  }

  /**
   * One request, bounded in time and size; never follows a redirect with the
   * Bearer. A 401 on a request that carried a token means AirDrop rejected
   * that very token: the stored one is dropped and the caller sees the single
   * actionable code `publish_unbound`, whatever operation it was performing.
   */
  private async call(args: { accountId?: string; token?: string; method: HttpMethod; path: string; json?: Envelope; raw?: Uint8Array; failure: PoloErrorCode }): Promise<unknown> {
    const base = this.baseUrl, fetch = this.fetch
    if (!base || !fetch) return this.fail('publish_unavailable', 'AirDrop API is not configured')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    const headers: Record<string, string> = { Accept: 'application/json', ...(args.token ? { Authorization: `Bearer ${args.token}` } : {}) }
    let body: Uint8Array | undefined
    if (args.raw) { headers['Content-Type'] = 'application/octet-stream'; body = args.raw }
    else if (args.json) { headers['Content-Type'] = 'application/json'; body = new TextEncoder().encode(JSON.stringify(args.json)) }
    try {
      const response = await fetch(`${base}${args.path}`, { method: args.method, headers, signal: controller.signal, redirect: 'error', ...(body ? { body } : {}) })
      // Diagnostics never influence the call: method, path and status only.
      try { this.options.log?.(`publish: ${args.method} ${args.path} -> ${response.status}`) } catch { /* A logging failure is not a request failure. */ }
      const raw = await readBody(response)
      let parsed: unknown = null
      if (raw) { try { parsed = JSON.parse(raw) } catch { /* a non-JSON body is reported through the status below */ } }
      if (!response.ok) {
        const rejected = response.status === 401 && !!args.token
        if (rejected) await this.dropRejectedToken(args.accountId, args.token!)
        return this.fail(rejected ? 'publish_unbound' : args.failure, `${args.method} ${args.path}: HTTP ${response.status} ${errorCode(parsed)}`)
      }
      return parsed
    } catch (error) {
      if (error instanceof AppSdkPublishError) throw error
      const reason = error instanceof ResponseTooLargeError ? 'RESPONSE_TOO_LARGE' : controller.signal.aborted ? 'TIMEOUT' : 'NETWORK'
      return this.fail(args.failure, `${args.method} ${args.path}: ${reason}`)
    } finally { clearTimeout(timer) }
  }

  /** `GET /api/me`: the user a token belongs to; verifies a token before it is stored or kept. */
  private async me(accountId: string, token: string, failure: PoloErrorCode): Promise<PublishAccount> {
    const body = unwrap(await this.call({ accountId, token, method: 'GET', path: '/api/me', failure }))
    const user = isRecord(body.user) ? body.user : body, id = text(user.id)
    if (!id) return this.fail(failure, 'me: malformed response')
    return { id, name: displayName(user) }
  }

  /** `GET /api/projects/{id}`: slug, visibility and current version of a project the token can reach. */
  private async project(accountId: string, token: string, projectId: string): Promise<Envelope> {
    if (!SAFE_ID.test(projectId)) return this.fail('publish_failed', 'project: unexpected projectId')
    return unwrap(await this.call({ accountId, token, method: 'GET', path: `/api/projects/${encodeURIComponent(projectId)}`, failure: 'publish_failed' }))
  }

  async status(accountId: string): Promise<PublishStatus> {
    const record = await this.stored(() => this.options.tokenStore.get(accountId))
    const account = record?.account
    // A record without a usable token is not a binding.
    return typeof record?.token === 'string' && !!record.token && text(account?.id) && typeof account?.name === 'string'
      ? { bound: true, provider: PUBLISH_PROVIDER, account: { id: account.id, name: account.name } }
      : { bound: false, provider: PUBLISH_PROVIDER }
  }

  /**
   * Binds the account to AirDrop. Idempotent: a stored token that AirDrop
   * still accepts is kept and reported, so repeated calls do not pile up
   * tokens on AirDrop. A new token is minted by single sign-on only when none
   * is stored or AirDrop rejected the stored one.
   */
  async bind(accountId: string): Promise<PublishBindResult> {
    this.requireConfig()
    const existing = await this.stored(() => this.options.tokenStore.get(accountId))
    if (typeof existing?.token === 'string' && existing.token) {
      try {
        const account = await this.me(accountId, existing.token, 'publish_bind_failed')
        // Keep the cached display name current; failing to do so does not undo a verified binding.
        if (!existing.account || existing.account.id !== account.id || existing.account.name !== account.name) {
          await this.options.tokenStore.set(accountId, { ...existing, account }).catch(() => {})
        }
        return { bound: true, provider: PUBLISH_PROVIDER, account }
      } catch (error) {
        // Only a rejected token falls through to a fresh single sign-on; an unreachable AirDrop must not mint.
        if (!(error instanceof AppSdkPublishError) || error.code !== 'publish_unbound') throw error
      }
    }
    let issued: PublishTicketOutcome
    try { issued = await this.options.ticketIssuer(accountId) } catch { issued = { ok: false, reason: 'failed', errorCode: 'LOCAL_ERROR' } }
    if (!issued?.ok) {
      return issued?.reason === 'session_unavailable'
        ? this.fail('host_auth_failed', 'the Polo session for this account is no longer current')
        : this.fail('publish_bind_failed', `ticket: ${issued?.reason === 'failed' ? issued.errorCode ?? 'FAILED' : 'UNAVAILABLE'}`)
    }
    if (typeof issued.ticket !== 'string' || !issued.ticket) return this.fail('publish_bind_failed', 'ticket: empty')
    const body = unwrap(await this.call({ method: 'POST', path: '/api/auth/polo/token', json: { ticket: issued.ticket }, failure: 'publish_bind_failed' }))
    const token = text(body.token), user = isRecord(body.user) ? body.user : undefined, userId = text(user?.id)
    if (!token || !validPublishToken(token) || !user || !userId) return this.fail('publish_bind_failed', 'exchange: malformed response')
    const previous = await this.stored(() => this.options.tokenStore.get(accountId))
    const account: PublishAccount = { id: userId, name: displayName(user) }
    const tokenId = [body.tokenId, body.token_id].find(value => typeof value === 'string' && UUID.test(value)) as string | undefined
    await this.stored(() => this.options.tokenStore.set(accountId, { token, ...(tokenId ? { tokenId } : {}), account }))
    // The replaced token is revoked when its record id is known; AirDrop never echoes it today.
    if (previous?.tokenId && UUID.test(previous.tokenId) && previous.token !== token) {
      await this.call({ token: previous.token, method: 'DELETE', path: `/api/user/tokens/${previous.tokenId}`, failure: 'publish_failed' }).catch(() => {})
    }
    return { bound: true, provider: PUBLISH_PROVIDER, account }
  }

  /** Manual fallback: an AirDrop token pasted by the user is verified before it is stored. */
  async bindWithToken(accountId: string, token: unknown): Promise<PublishBindResult> {
    if (!validPublishToken(token)) return this.fail('publish_invalid_input', 'token: unexpected shape')
    const account = await this.me(accountId, token, 'publish_bind_failed')
    await this.stored(() => this.options.tokenStore.set(accountId, { token, account }))
    return { bound: true, provider: PUBLISH_PROVIDER, account }
  }

  /**
   * Creates a project, or adds a version to an existing one. Both go through
   * the same ZIP chunk upload (see `uploadVersion` for what an update means).
   * Supports UTF-8 text (`content`), base64 binary (`contentBase64`), and
   * sandbox files (`storagePath`), plus optional bounded post-deploy `verifyUrl`.
   *
   * POO-286 U5: this method now only validates the wire input and parses the
   * three file forms into entries; the upload itself lives in `deployFiles`.
   */
  async deploy(accountId: string, input: PublishDeployInput, options?: PublishDeployOptions): Promise<PublishDeployResult> {
    if (!validPublishDeployInput(input)) return this.fail('publish_invalid_input', 'deploy: invalid input')
    const encoder = new TextEncoder()
    const files: PublishDeployFileEntry[] = []
    for (const file of input.files) {
      if ('content' in file) {
        const data = encoder.encode(file.content)
        files.push({ path: file.path, read: async () => data })
      } else if ('contentBase64' in file) {
        const data = file.contentBase64 === '' ? new Uint8Array(0) : new Uint8Array(Buffer.from(file.contentBase64, 'base64'))
        files.push({ path: file.path, read: async () => data })
      } else {
        if (!options?.readStorageFile) return this.fail('storage_unavailable', 'deploy: sandbox reader is unavailable')
        const read = options.readStorageFile
        files.push({ path: file.path, read: () => read(file.storagePath) })
      }
    }
    return this.deployFiles(
      accountId,
      {
        name: input.name,
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(input.verifyUrl !== undefined ? { verifyUrl: input.verifyUrl } : {}),
      },
      files,
    )
  }

  /**
   * POO-286 U5: deploys already-located entries. `deploy` delegates here after
   * parsing its three wire forms, and the main-assistant executor calls it
   * directly with binary readers — one seam for both, so the upload core
   * (chunked upload, new/versions, `verifyDeployedUrl`, never retried) stays
   * exactly the code the App surface has always run. Reads happen lazily and
   * only once per distinct path; a reader error propagates unchanged.
   */
  async deployFiles(accountId: string, input: PublishDeployFilesInput, files: ReadonlyArray<PublishDeployFileEntry>): Promise<PublishDeployResult> {
    if (files.length === 0) return this.fail('publish_invalid_input', 'deployFiles: no files')
    const projectId = input.projectId === undefined ? undefined : this.safeId(input.projectId)
    const token = await this.bound(accountId)
    // A repeated path keeps its first position and its last entry.
    const deduped = new Map<string, PublishDeployFileEntry>()
    for (const file of files) deduped.set(file.path, file)
    const entries: Array<{ name: string; data: Uint8Array }> = []
    let totalBytes = 0
    for (const [path, file] of deduped) {
      const data = await file.read()
      if (data.byteLength > PUBLISH_MAX_FILE_BYTES) return this.fail('publish_invalid_input', 'deploy: file exceeds 20 MiB limit')
      totalBytes += data.byteLength
      if (totalBytes > PUBLISH_MAX_TOTAL_BYTES) return this.fail('publish_invalid_input', 'deploy: total size exceeds 50 MiB limit')
      entries.push({ name: path, data })
    }
    const archive = await buildZip(entries, { deflate: this.deflate, now: this.now })
    const result = projectId
      ? await this.uploadVersion(accountId, token, projectId, entries.length, archive)
      : await this.uploadNew(accountId, token, input.name, entries.length, archive)
    if (input.verifyUrl) {
      const probe = await this.verifyDeployedUrl(result.url)
      return { ...result, verified: probe.verified, ...(probe.verifyStatus !== undefined ? { verifyStatus: probe.verifyStatus } : {}) }
    }
    return result
  }

  private isAllowedVerifyUrl(rawUrl: string): boolean {
    if (!this.baseUrl) return false
    try {
      const base = new URL(this.baseUrl)
      const target = new URL(rawUrl)
      if (target.protocol !== 'https:') return false
      if (target.username !== '' || target.password !== '') return false
      if (target.port !== '' && target.port !== base.port) return false
      const baseHost = base.hostname.toLowerCase()
      const targetHost = target.hostname.toLowerCase()
      return targetHost === baseHost || targetHost.endsWith(`.${baseHost}`)
    } catch {
      return false
    }
  }

  /**
   * Bounded post-deploy reachability probe: HEAD first (falling back to GET),
   * 10s timeout, at most 3 redirects, HTTPS + AirDrop host only, no credentials.
   * Never throws or alters deploy success.
   */
  private async verifyDeployedUrl(url: string): Promise<{ verified: boolean; verifyStatus?: number }> {
    const fetchFn = this.fetch
    if (!fetchFn || !this.isAllowedVerifyUrl(url)) return { verified: false }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.verifyTimeoutMs)
    const probeMethod = async (method: 'HEAD' | 'GET'): Promise<{ ok: boolean; status?: number }> => {
      let currentUrl = url
      for (let hop = 0; hop <= VERIFY_URL_MAX_REDIRECTS; hop++) {
        if (!this.isAllowedVerifyUrl(currentUrl)) return { ok: false }
        const response = await fetchFn(currentUrl, { method, headers: {}, signal: controller.signal, redirect: 'manual' })
        // Drain/cancel body immediately so GET probes never buffer large payloads.
        await response.body?.cancel().catch(() => {})
        const status = response.status
        if ([301, 302, 303, 307, 308].includes(status)) {
          const location = response.headers.get('location')
          if (!location || hop === VERIFY_URL_MAX_REDIRECTS) return { ok: false, status }
          try { currentUrl = new URL(location, currentUrl).toString() } catch { return { ok: false, status } }
          continue
        }
        return { ok: status >= 200 && status < 300, status }
      }
      return { ok: false }
    }
    try {
      const head = await probeMethod('HEAD').catch(() => ({ ok: false as const, status: undefined as number | undefined }))
      if (head.ok) return { verified: true, ...(head.status !== undefined ? { verifyStatus: head.status } : {}) }
      const get = await probeMethod('GET').catch(() => ({ ok: false as const, status: undefined as number | undefined }))
      return { verified: get.ok, ...(get.status !== undefined ? { verifyStatus: get.status } : head.status !== undefined ? { verifyStatus: head.status } : {}) }
    } catch {
      return { verified: false }
    } finally {
      clearTimeout(timer)
    }
  }

  /** Only an opaque id may enter a URL path: `..`, separators and queries are refused here. */
  private safeId(value: string): string {
    return SAFE_ID.test(value) ? value : this.fail('publish_invalid_input', 'projectId: unexpected shape')
  }

  /**
   * The AirDrop CLI's chunk upload, used for a new project and for a new
   * version alike: start, sequential chunks no larger than the server's size
   * (at most 5 MiB), complete. A failure once the session exists aborts it
   * once, best effort, without masking the original error.
   */
  private async chunkedUpload(args: { accountId: string; token: string; projectId?: string; startPath: string; start: Envelope; completePath: string; archive: Uint8Array }): Promise<{ projectId: string; completed: Envelope }> {
    const { accountId, token, archive } = args
    const started = unwrap(await this.call({ accountId, token, method: 'POST', path: args.startPath, failure: 'publish_failed', json: args.start }))
    const projectId = text(started.projectId) ?? args.projectId, uploadId = text(started.uploadId)
    if (!projectId || !uploadId) return this.fail('publish_failed', 'upload/start: missing projectId or uploadId')
    if (!SAFE_ID.test(projectId)) return this.fail('publish_failed', 'upload/start: unexpected projectId')
    const projectPath = `/api/projects/${encodeURIComponent(projectId)}`
    // The server decides the chunk size; it is honoured but never allowed above the documented 5 MiB.
    const chunkSize = Number.isSafeInteger(started.chunkSize) && (started.chunkSize as number) > 0
      ? Math.min(started.chunkSize as number, PUBLISH_UPLOAD_CHUNK_BYTES) : PUBLISH_UPLOAD_CHUNK_BYTES
    const total = Math.max(1, Math.ceil(archive.byteLength / chunkSize))
    try {
      for (let chunkNumber = 1; chunkNumber <= total; chunkNumber++) {
        const chunk = archive.subarray((chunkNumber - 1) * chunkSize, Math.min(chunkNumber * chunkSize, archive.byteLength))
        await this.call({ accountId, token, method: 'PUT', path: `${projectPath}/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&chunkNumber=${chunkNumber}`, raw: chunk, failure: 'publish_failed' })
      }
      const completed = unwrap(await this.call({ accountId, token, method: 'POST', path: args.completePath, failure: 'publish_failed', json: { uploadId } }))
      return { projectId, completed }
    } catch (error) {
      await this.call({ accountId, token, method: 'POST', path: `${projectPath}/upload/abort`, json: { uploadId }, failure: 'publish_failed' }).catch(() => {})
      throw error
    }
  }

  /**
   * New project, created public. The complete response echoes neither a
   * version number nor visibility, so the project is read back for both; the
   * project exists by then, and a failed read-back never fails the deploy.
   */
  private async uploadNew(accountId: string, token: string, name: string, fileCount: number, archive: Uint8Array): Promise<PublishDeployResult> {
    const { projectId, completed } = await this.chunkedUpload({
      accountId, token, archive, startPath: '/api/projects/upload/start', completePath: '/api/projects/upload/complete',
      start: { filename: UPLOAD_FILENAME, fileSize: archive.byteLength, fileCount, isPrivate: false, name },
    })
    const id = text(completed.projectId) ?? projectId, slug = text(completed.slug), projectUrl = text(completed.projectUrl)
    if (!slug || !projectUrl) return this.fail('publish_failed', 'upload/complete: incomplete response')
    if (!SAFE_ID.test(id)) return this.fail('publish_failed', 'upload/complete: unexpected projectId')
    const detail = await this.project(accountId, token, id).catch(() => undefined)
    return {
      provider: PUBLISH_PROVIDER, projectId: id, slug, url: this.absolute(projectUrl, slug),
      version: versionNumber(completed, detail) ?? 0,
      isPublic: typeof detail?.isPrivate === 'boolean' ? !detail.isPrivate : true,
    }
  }

  /**
   * Existing project: a new version holding exactly the files sent, through
   * the same upload, exactly like the CLI's `-p`. The project is resolved
   * first so an unknown id fails before anything is uploaded, and its
   * visibility is left untouched.
   */
  private async uploadVersion(accountId: string, token: string, projectId: string, fileCount: number, archive: Uint8Array): Promise<PublishDeployResult> {
    const detail = await this.project(accountId, token, projectId)
    const slug = text(detail.slug)
    if (!slug || typeof detail.isPrivate !== 'boolean') return this.fail('publish_failed', 'project: malformed response')
    const projectPath = `/api/projects/${encodeURIComponent(projectId)}`
    const { completed } = await this.chunkedUpload({
      accountId, token, projectId, archive, startPath: `${projectPath}/upload/start`, completePath: `${projectPath}/upload/complete`,
      start: { filename: UPLOAD_FILENAME, fileSize: archive.byteLength, fileCount },
    })
    const projectUrl = text(completed.project_url) ?? text(completed.projectUrl) ?? `/p/${slug}`
    // The version number is read back only when the complete response left it out.
    const version = versionNumber(completed)
      ?? versionNumber(await this.project(accountId, token, projectId).catch(() => undefined))
      ?? 0
    return { provider: PUBLISH_PROVIDER, projectId, slug, url: this.absolute(projectUrl, slug), version, isPublic: !detail.isPrivate }
  }

  /** AirDrop answers `/p/<slug>`; it is resolved against the configured origin. */
  private absolute(projectUrl: string, slug: string): string {
    try { return new URL(projectUrl, `${this.baseUrl}/p/${slug}`).toString() } catch { return `${this.baseUrl}/p/${slug}` }
  }

  async setVisibility(accountId: string, projectId: unknown, isPublic: unknown): Promise<PublishVisibilityResult> {
    if (typeof projectId !== 'string' || typeof isPublic !== 'boolean' || !validPublishVisibilityInput({ projectId, isPublic })) {
      return this.fail('publish_invalid_input', 'visibility: invalid input')
    }
    const token = await this.bound(accountId)
    const id = this.safeId(projectId)
    const project = unwrap(await this.call({ accountId, token, method: 'PATCH', path: `/api/projects/${encodeURIComponent(id)}`, failure: 'publish_failed', json: { is_private: !isPublic } }))
    if (typeof project.isPrivate !== 'boolean') return this.fail('publish_failed', 'project: malformed response')
    return { provider: PUBLISH_PROVIDER, projectId: id, isPublic: !project.isPrivate }
  }

  /** Drops the local binding; the AirDrop-side token is revoked only when its record id is known. */
  async forget(accountId: string): Promise<{ bound: false }> {
    const record = await this.options.tokenStore.get(accountId).catch(() => null)
    await this.stored(() => this.options.tokenStore.delete(accountId))
    if (record?.tokenId && UUID.test(record.tokenId) && typeof record.token === 'string') {
      await this.call({ accountId, token: record.token, method: 'DELETE', path: `/api/user/tokens/${record.tokenId}`, failure: 'publish_failed' }).catch(() => {})
    }
    return { bound: false }
  }
}
