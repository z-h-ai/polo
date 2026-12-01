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
 *
 * Errors are `AppSdkPublishError` with a stable `PoloErrorCode`. Messages carry
 * the upstream HTTP status and error code only — never a token, ticket, body or
 * upstream message text.
 */
import {
  validPublishDeployInput, validPublishProjectId, validPublishToken, validPublishVisibilityInput,
} from '../../../../packages/sdk/src/protocol'
import type {
  PoloErrorCode, PublishBindResult, PublishDeployInput, PublishDeployResult, PublishProvider, PublishStatus, PublishVisibilityResult,
} from '../../../../packages/sdk/src/protocol'
import { buildZip } from './app-sdk-zip'

export const PUBLISH_PROVIDER: PublishProvider = 'airdrop'
export const AIRDROP_DEFAULT_BASE_URL = 'https://airdrop.z-h-ai.com'
/** AirDrop's multipart chunk size; chunks are uploaded sequentially and never larger. */
export const PUBLISH_UPLOAD_CHUNK_BYTES = 5 * 1024 * 1024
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
/** The request handed to `fetch`; `redirect: 'error'` keeps the Bearer off any redirect target. */
export interface PublishRequest { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; headers: Record<string, string>; body?: Uint8Array; signal: AbortSignal; redirect: 'error' }
export type PublishFetch = (url: string, request: PublishRequest) => Promise<Response>

export interface AppSdkPublishOptions {
  tokenStore: PublishTokenStore
  ticketIssuer: PublishTicketIssuer
  /** AirDrop API origin. Defaults to `POLO_AIRDROP_API_URL` (tests/dev), then production. */
  baseUrl?: string
  fetch?: PublishFetch
  deflate?: (data: Uint8Array) => Promise<Uint8Array>
  now?: () => Date
  timeoutMs?: number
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

export class AppSdkPublish {
  private readonly baseUrl: string
  private readonly fetch: PublishFetch | undefined
  private readonly deflate: ((data: Uint8Array) => Promise<Uint8Array>) | undefined
  private readonly now: () => Date
  private readonly timeoutMs: number

  constructor(private readonly options: AppSdkPublishOptions) {
    const raw = (options.baseUrl ?? process.env.POLO_AIRDROP_API_URL ?? AIRDROP_DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
    let origin = ''
    try { const url = new URL(raw); if (url.protocol === 'https:' || url.protocol === 'http:') origin = url.origin } catch { /* stays unavailable */ }
    this.baseUrl = origin
    this.fetch = options.fetch
    this.deflate = options.deflate
    this.now = options.now ?? (() => new Date())
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  private fail(code: PoloErrorCode, detail: string): never { throw new AppSdkPublishError(code, detail) }
  private requireOrigin(): string {
    if (!this.baseUrl || !this.fetch) return this.fail('publish_unavailable', 'AirDrop API is not configured')
    return this.baseUrl
  }
  private async stored<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation() } catch { return this.fail('publish_unavailable', 'token store is unavailable') }
  }
  private async bound(accountId: string): Promise<string> {
    const record = await this.stored(() => this.options.tokenStore.get(accountId))
    if (!record || typeof record.token !== 'string' || !record.token) return this.fail('publish_unbound', 'no token for this account')
    return record.token
  }

  /** One request, bounded in time and size; never follows a redirect with the Bearer. */
  private async call(args: { token?: string; method: HttpMethod; path: string; json?: Envelope; raw?: Uint8Array; failure: PoloErrorCode }): Promise<unknown> {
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
      if (!response.ok) return this.fail(args.failure, `${args.method} ${args.path}: HTTP ${response.status} ${errorCode(parsed)}`)
      return parsed
    } catch (error) {
      if (error instanceof AppSdkPublishError) throw error
      const reason = error instanceof ResponseTooLargeError ? 'RESPONSE_TOO_LARGE' : controller.signal.aborted ? 'TIMEOUT' : 'NETWORK'
      return this.fail(args.failure, `${args.method} ${args.path}: ${reason}`)
    } finally { clearTimeout(timer) }
  }

  async status(accountId: string): Promise<PublishStatus> {
    const record = await this.stored(() => this.options.tokenStore.get(accountId))
    const account = record?.account
    // A record without a usable token is not a binding.
    return typeof record?.token === 'string' && !!record.token && text(account?.id) && typeof account?.name === 'string'
      ? { bound: true, provider: PUBLISH_PROVIDER, account: { id: account.id, name: account.name } }
      : { bound: false, provider: PUBLISH_PROVIDER }
  }

  /** Single sign-on: a polo-admin ticket issued for the signed-in account is exchanged at AirDrop. */
  async bind(accountId: string): Promise<PublishBindResult> {
    this.requireOrigin()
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
    const body = unwrap(await this.call({ token, method: 'GET', path: '/api/me', failure: 'publish_bind_failed' }))
    const user = isRecord(body.user) ? body.user : body, userId = text(user.id)
    if (!userId) return this.fail('publish_bind_failed', 'me: malformed response')
    const account: PublishAccount = { id: userId, name: displayName(user) }
    await this.stored(() => this.options.tokenStore.set(accountId, { token, account }))
    return { bound: true, provider: PUBLISH_PROVIDER, account }
  }

  async deploy(accountId: string, input: PublishDeployInput): Promise<PublishDeployResult> {
    if (!validPublishDeployInput(input)) return this.fail('publish_invalid_input', 'deploy: invalid input')
    const projectId = input.projectId === undefined ? undefined : this.safeId(input.projectId)
    const token = await this.bound(accountId)
    // A repeated path keeps its first position and its last content.
    const files = new Map<string, string>()
    for (const file of input.files) files.set(file.path, file.content)
    return projectId ? this.updateProject(token, projectId, files) : this.createProject(token, input.name, files)
  }

  /** Only an opaque id may enter a URL path: `..`, separators and queries are refused here. */
  private safeId(value: string): string {
    return SAFE_ID.test(value) ? value : this.fail('publish_invalid_input', 'projectId: unexpected shape')
  }

  /** New project: the CLI's chunk-upload pipeline over an in-memory ZIP with the files at its root. */
  private async createProject(token: string, name: string, files: Map<string, string>): Promise<PublishDeployResult> {
    const encoder = new TextEncoder()
    const archive = await buildZip([...files].map(([path, content]) => ({ name: path, data: encoder.encode(content) })), { deflate: this.deflate, now: this.now })
    const started = unwrap(await this.call({ token, method: 'POST', path: '/api/projects/upload/start', failure: 'publish_failed',
      json: { filename: UPLOAD_FILENAME, fileSize: archive.byteLength, fileCount: files.size, isPrivate: false, name } }))
    const projectId = text(started.projectId), uploadId = text(started.uploadId)
    if (!projectId || !uploadId) return this.fail('publish_failed', 'upload/start: missing projectId or uploadId')
    const projectPath = `/api/projects/${encodeURIComponent(this.safeId(projectId))}`
    // The server decides the chunk size; it is honoured but never allowed above the documented 5 MiB.
    const chunkSize = Number.isSafeInteger(started.chunkSize) && (started.chunkSize as number) > 0
      ? Math.min(started.chunkSize as number, PUBLISH_UPLOAD_CHUNK_BYTES) : PUBLISH_UPLOAD_CHUNK_BYTES
    const total = Math.max(1, Math.ceil(archive.byteLength / chunkSize))
    try {
      for (let chunkNumber = 1; chunkNumber <= total; chunkNumber++) {
        const chunk = archive.subarray((chunkNumber - 1) * chunkSize, Math.min(chunkNumber * chunkSize, archive.byteLength))
        await this.call({ token, method: 'PUT', path: `${projectPath}/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&chunkNumber=${chunkNumber}`, raw: chunk, failure: 'publish_failed' })
      }
      const completed = unwrap(await this.call({ token, method: 'POST', path: '/api/projects/upload/complete', failure: 'publish_failed', json: { uploadId } }))
      const slug = text(completed.slug), projectUrl = text(completed.projectUrl)
      if (!slug || !projectUrl) return this.fail('publish_failed', 'upload/complete: incomplete response')
      return { provider: PUBLISH_PROVIDER, projectId: text(completed.projectId) ?? projectId, slug, url: this.absolute(projectUrl, slug), version: 1, isPublic: true }
    } catch (error) {
      // The session exists server-side; release it best-effort without masking the original failure.
      await this.call({ token, method: 'POST', path: `${projectPath}/upload/abort`, json: { uploadId }, failure: 'publish_failed' }).catch(() => {})
      throw error
    }
  }

  /** Existing project: a multi-file version on top of the project's current version. */
  private async updateProject(token: string, projectId: string, files: Map<string, string>): Promise<PublishDeployResult> {
    const projectPath = `/api/projects/${encodeURIComponent(projectId)}`
    const project = unwrap(await this.call({ token, method: 'GET', path: projectPath, failure: 'publish_failed' }))
    const slug = text(project.slug), baseVersionId = text(project.currentVersionId)
    if (!slug || typeof project.isPrivate !== 'boolean') return this.fail('publish_failed', 'project: malformed response')
    if (!baseVersionId) return this.fail('publish_failed', 'project: no current version to build on')
    const version = unwrap(await this.call({ token, method: 'POST', path: `${projectPath}/versions/deploy-code`, failure: 'publish_failed',
      json: { files: Object.fromEntries(files), base_version_id: baseVersionId } }))
    const versionNumber = version.version_number, projectUrl = text(version.project_url) ?? text(version.projectUrl)
    if (typeof versionNumber !== 'number' || !Number.isSafeInteger(versionNumber) || versionNumber < 1 || !projectUrl) {
      return this.fail('publish_failed', 'versions/deploy-code: incomplete response')
    }
    return { provider: PUBLISH_PROVIDER, projectId, slug, url: this.absolute(projectUrl, slug), version: versionNumber, isPublic: !project.isPrivate }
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
    const project = unwrap(await this.call({ token, method: 'PATCH', path: `/api/projects/${encodeURIComponent(id)}`, failure: 'publish_failed', json: { is_private: !isPublic } }))
    if (typeof project.isPrivate !== 'boolean') return this.fail('publish_failed', 'project: malformed response')
    return { provider: PUBLISH_PROVIDER, projectId: id, isPublic: !project.isPrivate }
  }

  /** Drops the local binding; the AirDrop-side token is revoked only when its record id is known. */
  async forget(accountId: string): Promise<{ bound: false }> {
    const record = await this.options.tokenStore.get(accountId).catch(() => null)
    await this.stored(() => this.options.tokenStore.delete(accountId))
    if (record?.tokenId && UUID.test(record.tokenId) && typeof record.token === 'string') {
      await this.call({ token: record.token, method: 'DELETE', path: `/api/user/tokens/${record.tokenId}`, failure: 'publish_failed' }).catch(() => {})
    }
    return { bound: false }
  }
}
