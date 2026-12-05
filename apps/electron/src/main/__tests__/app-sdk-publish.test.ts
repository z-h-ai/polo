import { afterEach, describe, expect, test } from 'bun:test'
import { inflateRawSync } from 'node:zlib'
import { fromBuffer } from 'yauzl'
import { crc32, type ZipEntryInput } from '../app-sdk-zip'
import { AIRDROP_DEFAULT_BASE_URL, AppSdkPublish, AppSdkPublishError, PUBLISH_UPLOAD_CHUNK_BYTES, type PublishRequest, type PublishTokenRecord, type PublishTokenStore } from '../app-sdk-publish'
import { AppSdkStorageError } from '../app-sdk-storage'
import { PUBLISH_MAX_FILE_BYTES, type PoloErrorCode } from '../../../../../packages/sdk/src/protocol'

const ACCOUNT = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const BASE = 'https://airdrop.example'
const TOKEN = 'airdrop_' + 'a1'.repeat(16)
const OTHER_TOKEN = 'airdrop_' + 'b2'.repeat(16)
const PASTED = 'airdrop_' + 'c3'.repeat(16)
const TICKET = 'T'.repeat(43)
const TOKEN_ID = '33333333-3333-4333-8333-333333333333'
const EXCHANGE = '/api/auth/polo/token'
const USER = { id: 'u1', name: 'Maker', email: 'maker@example.com' }
const ME = { success: true, data: { user: USER, spaces: [{ id: 'u1', type: 'user' }] } }
const FILES = [{ path: 'index.html', content: '<!doctype html><title>你好 😀</title>' }, { path: 'assets/app.js', content: 'console.log("hi")\n'.repeat(300) }, { path: 'README', content: '' }]
const GAME = { name: 'Game', files: FILES }

interface Call { method: string; path: string; query: URLSearchParams; url: string; headers: Record<string, string>; body: Uint8Array; signal: AbortSignal; redirect: string }
type Fault = { status?: number; body?: unknown } | { throws: unknown } | { hang: true }
interface Project { id: string; name: string; slug: string; isPrivate: boolean; currentVersionId: string | null; versions: number }
interface Upload { id: string; projectId: string; versionId: string; kind: 'new' | 'version'; received: number; aborted: boolean }
const UNAUTHORIZED = { status: 401, body: { success: false, error_code: 'UNAUTHORIZED', message: 'Authentication required' } }
const notFound = (what: string) => ({ status: 404, body: { success: false, error_code: 'NOT_FOUND', message: `${what} not found` } })
const json = (call: Call): Record<string, unknown> => JSON.parse(new TextDecoder().decode(call.body))
const method = (call: Call) => `${call.method} ${call.path}${call.query.toString() ? `?${call.query}` : ''}`
const slugOf = (projectId: string) => `slug-${projectId}`

/**
 * An in-memory AirDrop with the routes the adapter uses. Requests are checked
 * the way the real ones are (strict exchange body, token auth, upload
 * sessions), so a wrong sequence fails for the right reason. Any route can be
 * forced to answer otherwise through `faults`.
 */
function fakeAirdrop(seed: { projects?: Array<Pick<Project, 'id' | 'name' | 'slug' | 'isPrivate'> & Partial<Pick<Project, 'versions'>>>; tokens?: string[] } = {}) {
  const calls: Call[] = []
  const tokens = new Set(seed.tokens ?? [])
  const projects = new Map((seed.projects ?? []).map(project => [project.id, { versions: 0, ...project, currentVersionId: project.versions ? `v-${project.id}-old` : null }]))
  const uploads = new Map<string, Upload>()
  const faults = new Map<string, Fault>()
  const knobs = {
    chunkSize: PUBLISH_UPLOAD_CHUNK_BYTES,
    /** The create completion echoing a version number, which today's AirDrop does not. */
    createVersionNumber: false,
    /** The version completion leaving the number out. */
    omitVersionNumber: false,
    /** The project route carrying a numeric current version, which today's does not. */
    detailVersionNumber: false,
    relativeUrls: false,
    detail: {} as Record<string, unknown>,
    me: undefined as Record<string, unknown> | undefined,
  }
  const minted: string[] = []
  const aborted: string[] = []
  let tokenSequence = 0, projectSequence = 0, uploadSequence = 0

  const labelOf = (call: Call): string => {
    const { method, path } = call, s = path.split('/')
    if (method === 'POST' && path === EXCHANGE) return 'exchange'
    if (method === 'GET' && path === '/api/me') return 'me'
    if (method === 'POST' && path === '/api/projects/upload/start') return 'start-new'
    if (method === 'POST' && path === '/api/projects/upload/complete') return 'complete-new'
    if (s[2] === 'projects' && s[3] && s.length === 4) return method === 'GET' ? 'detail' : method === 'PATCH' ? 'patch' : 'unknown'
    if (s[2] === 'projects' && s[3] && s[4] === 'upload' && s.length === 6) {
      if (method === 'POST' && s[5] === 'start') return 'start'
      if (method === 'PUT' && s[5] === 'chunk') return 'chunk'
      if (method === 'POST' && s[5] === 'complete') return 'complete'
      if (method === 'POST' && s[5] === 'abort') return 'abort'
    }
    if (method === 'DELETE' && s[2] === 'user' && s[3] === 'tokens' && s[4]) return 'delete-token'
    return 'unknown'
  }
  const detail = (project: Project) => ({
    id: project.id, name: project.name, slug: project.slug, isPrivate: project.isPrivate, hasSharePassword: false, ownerType: 'user', ownerId: 'u1',
    currentVersionId: project.currentVersionId, createdAt: '2026-11-30T00:00:00.000Z', category: null,
    ...(knobs.detailVersionNumber ? { currentVersionNumber: project.versions } : {}), ...knobs.detail,
  })
  const answer = (label: string, call: Call): { status?: number; body?: unknown } => {
    const { path, query } = call, id = path.split('/')[3]!
    switch (label) {
      case 'exchange': {
        // Strict: exactly one key, a non-empty `ticket`.
        if (Object.keys(json(call)).join() !== 'ticket') return { status: 400, body: { success: false, error_code: 'invalid_request', message: 'Bad request' } }
        const token = 'airdrop_' + (++tokenSequence).toString(16).padStart(32, '0')
        tokens.add(token); minted.push(token)
        return { body: { success: true, data: { token, user: USER } } }
      }
      case 'me': return { body: knobs.me ?? ME }
      case 'start-new':
      case 'start': {
        const body = json(call)
        const project = label === 'start' ? projects.get(id) : undefined
        if (label === 'start' && !project) return notFound('Project')
        while (projects.has(`p${projectSequence + 1}`)) projectSequence++
        const projectId = `p${projectSequence + 1}`
        const target = project ?? { id: projectId, name: String(body.name), slug: slugOf(projectId), isPrivate: typeof body.isPrivate === 'boolean' ? body.isPrivate : true, currentVersionId: null, versions: 0 }
        if (!project) { projectSequence++; projects.set(target.id, target) }
        const upload: Upload = { id: `up-${++uploadSequence}`, projectId: target.id, versionId: `v-${uploadSequence}`, kind: label === 'start' ? 'version' : 'new', received: 0, aborted: false }
        uploads.set(upload.id, upload)
        return { body: { ...(label === 'start' ? {} : { projectId: target.id }), versionId: upload.versionId, uploadId: upload.id, chunkSize: knobs.chunkSize, totalChunks: Math.max(1, Math.ceil(Number(body.fileSize) / knobs.chunkSize)), chunkUrls: [] } }
      }
      case 'chunk': {
        const upload = uploads.get(query.get('uploadId') ?? '')
        if (!upload || upload.projectId !== id) return notFound('Upload session')
        if (call.body.byteLength > knobs.chunkSize) return { status: 400, body: { error: 'VALIDATION_ERROR', message: 'Chunk size exceeds maximum allowed size' } }
        upload.received++
        return { body: { chunkNumber: Number(query.get('chunkNumber')), etag: 'etag', progress: { allChunksUploaded: false } } }
      }
      case 'complete-new':
      case 'complete': {
        const upload = uploads.get(String(json(call).uploadId))
        if (!upload) return notFound('Upload session')
        if (upload.aborted) return { status: 400, body: { error: 'BAD_REQUEST', message: 'Upload session is already aborted' } }
        const project = projects.get(upload.projectId)!
        project.versions++; project.currentVersionId = upload.versionId
        const origin = knobs.relativeUrls ? '' : new URL(call.url).origin
        if (label === 'complete-new') return { body: { projectId: project.id, versionId: upload.versionId, projectUrl: `${origin}/p/${project.slug}`, slug: project.slug, ...(knobs.createVersionNumber ? { version_number: project.versions } : {}) } }
        return { body: { success: true, data: { version_id: upload.versionId, ...(knobs.omitVersionNumber ? {} : { version_number: project.versions, version_label: `v${project.versions}-maker-20261130` }), project_url: `${origin}/p/${project.slug}`, status: 'success' } } }
      }
      case 'abort': {
        const upload = uploads.get(String(json(call).uploadId))
        if (!upload) return notFound('Upload session')
        upload.aborted = true; aborted.push(upload.id)
        return { body: { status: 'aborted', uploadId: upload.id, abortedAt: '2026-11-30T00:00:00.000Z' } }
      }
      case 'detail': { const project = projects.get(id); return project ? { body: { success: true, data: detail(project) } } : notFound('Project') }
      case 'patch': {
        const project = projects.get(id)
        if (!project) return notFound('Project')
        const body = json(call)
        if (typeof body.is_private !== 'boolean') return { status: 400, body: { success: false, error_code: 'VALIDATION_ERROR', message: 'No valid fields to update' } }
        project.isPrivate = body.is_private
        return { body: { success: true, data: { id: project.id, name: project.name, slug: project.slug, isPrivate: project.isPrivate, hasSharePassword: false } } }
      }
      case 'delete-token': tokens.delete(call.headers.Authorization!.slice('Bearer '.length)); return { body: { success: true, data: { success: true } } }
      default: return notFound('Route')
    }
  }
  const fetch = async (url: string, request: PublishRequest): Promise<Response> => {
    const parsed = new URL(url)
    const call: Call = { method: request.method, path: parsed.pathname, query: parsed.searchParams, url, headers: request.headers, body: new Uint8Array(request.body ?? new Uint8Array(0)), signal: request.signal, redirect: request.redirect }
    calls.push(call)
    const label = labelOf(call)
    const respond = (reply: { status?: number; body?: unknown }) => new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { 'Content-Type': 'application/json' } })
    const fault = faults.get(label)
    if (fault) {
      if ('hang' in fault) return new Promise((_, reject) => { call.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }) })
      if ('throws' in fault) throw fault.throws
      return respond(fault)
    }
    // Every route but the exchange is authenticated with a token AirDrop knows.
    const bearer = call.headers.Authorization?.slice('Bearer '.length)
    if (label !== 'exchange' && label !== 'unknown' && (!bearer || !tokens.has(bearer))) return respond(UNAUTHORIZED)
    return respond(await answer(label, call))
  }
  return { calls, fetch, faults, knobs, minted, aborted, projects, uploads, tokens }
}

/** In-memory token store with failure switches. */
function tokenStore(initial: Record<string, PublishTokenRecord> = {}) {
  const records = new Map(Object.entries(initial))
  const state = { failGet: false, failSet: false, failDelete: false, deleted: [] as string[] }
  const store = {
    async get(accountId: string) { if (state.failGet) throw new Error('store unreadable'); return records.get(accountId) ?? null },
    async set(accountId: string, record: PublishTokenRecord) { if (state.failSet) throw new Error('store unwritable'); records.set(accountId, record) },
    async delete(accountId: string) { if (state.failDelete) throw new Error('store undeletable'); state.deleted.push(accountId); records.delete(accountId) },
  }
  return { store, records, state }
}
const bound = (account = { id: 'u1', name: 'Maker' }): PublishTokenRecord => ({ token: TOKEN, account })
const noTicket = async (): Promise<never> => { throw new Error('must not issue a ticket') }
/** A publish adapter for an account that already holds `TOKEN`, which AirDrop knows. */
function newPublish(api: ReturnType<typeof fakeAirdrop>, extra: { store?: PublishTokenStore; ticketIssuer?: ConstructorParameters<typeof AppSdkPublish>[0]['ticketIssuer']; deflate?: boolean; baseUrl?: string; timeoutMs?: number; log?: (line: string) => void } = {}) {
  const tokens = extra.store ?? tokenStore({ [ACCOUNT]: bound() }).store
  return new AppSdkPublish({
    baseUrl: extra.baseUrl ?? BASE, tokenStore: tokens, ticketIssuer: extra.ticketIssuer ?? noTicket, fetch: api.fetch,
    ...(extra.deflate === false ? {} : { deflate }), ...(extra.timeoutMs ? { timeoutMs: extra.timeoutMs } : {}), ...(extra.log ? { log: extra.log } : {}),
  })
}
async function failure(call: Promise<unknown>): Promise<AppSdkPublishError> {
  try { await call } catch (error) { expect(error).toBeInstanceOf(AppSdkPublishError); return error as AppSdkPublishError }
  throw new Error('expected the call to fail')
}
const deflate = async (data: Uint8Array) => new Uint8Array((await import('node:zlib')).deflateRawSync(data, { level: 9 }))
const reassembled = (calls: Call[]) => {
  const chunks = calls.filter(call => call.method === 'PUT').sort((a, b) => Number(a.query.get('chunkNumber')) - Number(b.query.get('chunkNumber')))
  const joined = new Uint8Array(chunks.reduce((sum, call) => sum + call.body.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) { joined.set(chunk.body, offset); offset += chunk.body.byteLength }
  return joined
}

/** Reads the archive back from its central directory, independently of the writer. */
function parseZip(zip: Uint8Array): Array<{ name: string; method: number; text: string; size: number }> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  let eocd = -1
  for (let i = zip.byteLength - 22; i >= 0; i--) if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  expect(eocd).toBeGreaterThanOrEqual(0)
  expect(view.getUint16(eocd + 4, true)).toBe(0)
  const total = view.getUint16(eocd + 10, true), size = view.getUint32(eocd + 12, true), offset = view.getUint32(eocd + 16, true)
  expect(view.getUint16(eocd + 20, true)).toBe(0)
  expect(eocd + 22).toBe(zip.byteLength)
  expect(offset + size).toBe(eocd)
  const entries: Array<{ name: string; method: number; text: string; size: number }> = []
  let position = offset
  for (let index = 0; index < total; index++) {
    expect(view.getUint32(position, true)).toBe(0x02014b50)
    const flags = view.getUint16(position + 8, true), compression = view.getUint16(position + 10, true)
    const checksum = view.getUint32(position + 16, true), compressed = view.getUint32(position + 20, true), uncompressed = view.getUint32(position + 24, true)
    const nameLength = view.getUint16(position + 28, true), extraLength = view.getUint16(position + 30, true), commentLength = view.getUint16(position + 32, true)
    expect(view.getUint32(position + 38, true) >>> 16).toBe(0o100644)
    const local = view.getUint32(position + 42, true)
    const name = new TextDecoder('utf-8', { fatal: true }).decode(zip.subarray(position + 46, position + 46 + nameLength))
    // The local header agrees with the central directory and uses no data descriptor.
    expect(view.getUint32(local, true)).toBe(0x04034b50)
    expect(view.getUint16(local + 6, true)).toBe(flags)
    expect(flags & 0x0008).toBe(0)
    expect(flags & 0x0800).toBe(0x0800)
    expect(view.getUint16(local + 8, true)).toBe(compression)
    expect(view.getUint32(local + 14, true)).toBe(checksum)
    expect(view.getUint32(local + 18, true)).toBe(compressed)
    expect(view.getUint32(local + 22, true)).toBe(uncompressed)
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true)
    const data = zip.subarray(start, start + compressed)
    const content = compression === 8 ? inflateRawSync(data) : data
    expect(compression === 0 || compression === 8).toBe(true)
    expect(content.byteLength).toBe(uncompressed)
    expect(independentCrc32(content)).toBe(checksum)
    expect(crc32(content)).toBe(checksum)
    entries.push({ name, method: compression, text: new TextDecoder().decode(content), size: uncompressed })
    position += 46 + nameLength + extraLength + commentLength
  }
  expect(position).toBe(eocd)
  return entries
}
function independentCrc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) { crc ^= byte; for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)) }
  return (crc ^ 0xffffffff) >>> 0
}
/** Extracts with the library AirDrop's server uses and returns name → text. */
async function extractedByYauzl(zip: Uint8Array): Promise<Array<{ name: string; text: string }>> {
  return new Promise((resolve, reject) => {
    fromBuffer(Buffer.from(zip), { lazyEntries: true }, (error, zipFile) => {
      if (error || !zipFile) return reject(error ?? new Error('no zip'))
      const found: Array<{ name: string; text: string }> = []
      zipFile.on('error', reject)
      zipFile.on('end', () => resolve(found))
      zipFile.on('entry', entry => {
        zipFile.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) return reject(streamError ?? new Error(`unreadable entry ${entry.fileName}`))
          const chunks: Buffer[] = []
          stream.on('data', (chunk: Buffer) => chunks.push(chunk))
          stream.on('error', reject)
          stream.on('end', () => { found.push({ name: entry.fileName, text: Buffer.concat(chunks).toString('utf8') }); zipFile.readEntry() })
        })
      })
      zipFile.readEntry()
    })
  })
}
const asFiles = (entries: Array<{ name: string; text: string }>) => entries.map(entry => ({ path: entry.name, content: entry.text })).sort((a, b) => a.path < b.path ? -1 : 1)
const sortedFiles = (files: typeof FILES) => [...files].sort((a, b) => a.path < b.path ? -1 : 1)

describe('app-sdk-publish: binding', () => {
  test('status reports the cached account without touching the network', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN, OTHER_TOKEN] })
    const { store } = tokenStore()
    const publish = newPublish(api, { store })
    expect(await publish.status(ACCOUNT)).toEqual({ bound: false, provider: 'airdrop' })
    await store.set(ACCOUNT, bound())
    await store.set(OTHER, { token: OTHER_TOKEN, account: { id: 'u2', name: 'Other' } })
    expect(await publish.status(ACCOUNT)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } })
    expect(await publish.status(OTHER)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u2', name: 'Other' } })
    // A record without a usable token is not a binding.
    await store.set(ACCOUNT, { token: '', account: { id: 'u1', name: 'Maker' } })
    expect(await publish.status(ACCOUNT)).toEqual({ bound: false, provider: 'airdrop' })
    await store.delete(ACCOUNT)
    expect(await publish.status(ACCOUNT)).toEqual({ bound: false, provider: 'airdrop' })
    expect(api.calls).toHaveLength(0)
  })

  test('bind mints through single sign-on when the account has no token: the ticket is exchanged at AirDrop and the token stored under the account', async () => {
    const issued: string[] = []
    const api = fakeAirdrop()
    const { store, records } = tokenStore()
    const logs: string[] = []
    const publish = newPublish(api, { store, log: line => logs.push(line), ticketIssuer: async accountId => { issued.push(accountId); return { ok: true, ticket: TICKET } } })
    const result = await publish.bind(ACCOUNT)
    const minted = api.minted[0]!
    expect(minted).toMatch(/^airdrop_[0-9a-f]{32}$/)
    expect(result).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } })
    expect(issued).toEqual([ACCOUNT])
    expect(api.calls.map(method)).toEqual([`POST ${EXCHANGE}`])
    expect(api.calls[0]!.headers.Authorization).toBeUndefined()
    expect(api.calls[0]!.headers['Content-Type']).toBe('application/json')
    expect(json(api.calls[0]!)).toEqual({ ticket: TICKET })
    expect(records.get(ACCOUNT)).toEqual({ token: minted, account: { id: 'u1', name: 'Maker' } })
    // Other accounts bind independently.
    await publish.bind(OTHER)
    expect(api.minted).toHaveLength(2)
    expect(records.get(OTHER)!.token).toBe(api.minted[1])
    expect(await publish.status(ACCOUNT)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } })
    for (const line of logs) { expect(line).not.toContain(TICKET); expect(line).not.toContain(minted) }
  })

  test('bind is idempotent: a stored token AirDrop still accepts is kept and reported, and no new token is minted', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN] })
    const { records } = tokenStore({ [ACCOUNT]: bound() })
    const publish = newPublish(api)   // its ticket issuer throws if ever asked
    for (let round = 0; round < 5; round++) {
      expect(await publish.bind(ACCOUNT)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } })
    }
    expect(api.calls.map(method)).toEqual(Array.from({ length: 5 }, () => 'GET /api/me'))
    for (const call of api.calls) expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(api.minted).toHaveLength(0)
    expect(records.get(ACCOUNT)).toEqual(bound())
  })

  test('bind re-verifies the stored token against AirDrop and keeps the cached account current', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN] })
    const { store, records } = tokenStore({ [ACCOUNT]: { token: TOKEN, tokenId: TOKEN_ID, account: { id: 'u1', name: 'Old name' } } })
    const publish = newPublish(api, { store })
    api.knobs.me = { success: true, data: { user: { id: 'u1', name: 'Renamed', email: 'maker@example.com' } } }
    expect(await publish.bind(ACCOUNT)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Renamed' } })
    expect(await publish.status(ACCOUNT)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Renamed' } })
    // Only the display name changed: the token record id is preserved and nothing was minted.
    expect(records.get(ACCOUNT)).toEqual({ token: TOKEN, tokenId: TOKEN_ID, account: { id: 'u1', name: 'Renamed' } })
    expect(api.minted).toHaveLength(0)
    // A record without an account is completed the same way.
    await store.set(OTHER, { token: TOKEN } as PublishTokenRecord)
    expect(await publish.bind(OTHER)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Renamed' } })
    expect(records.get(OTHER)).toEqual({ token: TOKEN, account: { id: 'u1', name: 'Renamed' } })
    // Failing to refresh the cache never undoes a verified binding.
    const flaky = tokenStore({ [ACCOUNT]: { token: TOKEN, account: { id: 'u1', name: 'Old name' } } })
    flaky.state.failSet = true
    expect(await newPublish(api, { store: flaky.store }).bind(ACCOUNT)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Renamed' } })
  })

  test('bind mints again only when AirDrop rejects the stored token, and the fresh token then works', async () => {
    const api = fakeAirdrop()   // TOKEN is unknown here: AirDrop has revoked or expired it.
    const asked: string[] = []
    const { store, state, records } = tokenStore({ [ACCOUNT]: bound(), [OTHER]: { token: OTHER_TOKEN, account: { id: 'u2', name: 'Other' } } })
    const publish = newPublish(api, { store, ticketIssuer: async accountId => { asked.push(accountId); return { ok: true, ticket: TICKET } } })
    expect(await publish.status(ACCOUNT)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } })
    expect(await publish.bind(ACCOUNT)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } })
    // The rejected token was dropped first, then exactly one single sign-on ran.
    expect(api.calls.map(method)).toEqual(['GET /api/me', `POST ${EXCHANGE}`])
    expect(api.calls[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(api.calls[1]!.headers.Authorization).toBeUndefined()
    expect(state.deleted).toEqual([ACCOUNT])
    expect(records.get(ACCOUNT)!.token).toBe(api.minted[0])
    expect(asked).toEqual([ACCOUNT])
    expect(api.minted).toHaveLength(1)
    // The other account's record was not touched.
    expect(records.get(OTHER)!.token).toBe(OTHER_TOKEN)
    // The fresh token is what AirDrop accepts now.
    const deployed = await publish.deploy(ACCOUNT, GAME)
    expect(deployed.isPublic).toBe(true)
    expect(api.calls.at(-1)!.headers.Authorization).toBe(`Bearer ${api.minted[0]}`)
    // And a later bind is idempotent on the new token.
    await publish.bind(ACCOUNT)
    expect(api.minted).toHaveLength(1)
    expect(api.calls.at(-1)!.path).toBe('/api/me')
  })

  test('bind does not mint when the stored token merely cannot be verified right now', async () => {
    const cases: Array<{ fault: Fault; detail: string; prepare?: (api: ReturnType<typeof fakeAirdrop>) => void }> = [
      { fault: { status: 503, body: { success: false, error_code: 'SERVICE_UNAVAILABLE', message: 'down' } }, detail: 'HTTP 503 SERVICE_UNAVAILABLE' },
      { fault: { status: 500, body: { success: false, error_code: 'INTERNAL_ERROR', message: 'boom' } }, detail: 'HTTP 500 INTERNAL_ERROR' },
      { fault: { status: 429, body: { success: false, error_code: 'RATE_LIMITED' } }, detail: 'HTTP 429 RATE_LIMITED' },
      { fault: { throws: new TypeError('fetch failed') }, detail: 'NETWORK' },
      { fault: { hang: true }, detail: 'TIMEOUT' },
      { fault: { status: 200, body: { success: true, data: { user: { email: 'x@example.com' } } } }, detail: 'me: malformed response' },
    ]
    for (const scenario of cases) {
      const api = fakeAirdrop({ tokens: [TOKEN] })
      api.faults.set('me', scenario.fault)
      const { records } = tokenStore({ [ACCOUNT]: bound() })
      let asked = 0
      const publish = newPublish(api, { ticketIssuer: async () => { asked++; return { ok: true, ticket: TICKET } }, ...(scenario.fault && 'hang' in scenario.fault ? { timeoutMs: 20 } : {}) })
      const error = await failure(publish.bind(ACCOUNT))
      expect(error.code).toBe('publish_bind_failed')
      expect(error.message).toContain(scenario.detail)
      expect(asked).toBe(0)
      expect(api.calls.map(method)).toEqual(['GET /api/me'])
      expect(api.minted).toHaveLength(0)
      // The token is intact: it was not rejected, only unverifiable.
      expect(records.get(ACCOUNT)).toEqual(bound())
    }
  })

  test('bind falls straight back to single sign-on when the stored record has no usable token', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN] })
    const { store, state } = tokenStore({ [ACCOUNT]: { token: '', account: { id: 'u1', name: 'Maker' } } })
    const publish = newPublish(api, { store, ticketIssuer: async () => ({ ok: true, ticket: TICKET }) })
    expect(await publish.bind(ACCOUNT)).toMatchObject({ bound: true })
    expect(api.calls.map(method)).toEqual([`POST ${EXCHANGE}`])
    expect(api.minted).toHaveLength(1)
    expect(state.deleted).toEqual([])
  })

  test('bind fails honestly: a gone Polo session is host_auth_failed, every other failure is publish_bind_failed, and nothing is stored or retried', async () => {
    const scenarios: Array<{ issuer: () => Promise<unknown>; setup?: (api: ReturnType<typeof fakeAirdrop>) => void; code: PoloErrorCode; detail: string }> = [
      { issuer: async () => ({ ok: false, reason: 'session_unavailable' }), code: 'host_auth_failed', detail: 'session' },
      { issuer: async () => ({ ok: false, reason: 'failed', errorCode: 'FORBIDDEN' }), code: 'publish_bind_failed', detail: 'ticket: FORBIDDEN' },
      { issuer: async () => { throw new Error('Admin URL is not configured') }, code: 'publish_bind_failed', detail: 'ticket: LOCAL_ERROR' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), setup: api => api.faults.set('exchange', { status: 401, body: { success: false, error_code: 'invalid_ticket', message: 'secret ticket detail' } }), code: 'publish_bind_failed', detail: 'HTTP 401 invalid_ticket' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), setup: api => api.faults.set('exchange', { status: 410, body: { success: false, error_code: 'account_disabled', message: 'disabled' } }), code: 'publish_bind_failed', detail: 'HTTP 410 account_disabled' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), setup: api => api.faults.set('exchange', { status: 429, body: { success: false, error_code: 'RATE_LIMITED', message: 'Too many requests' } }), code: 'publish_bind_failed', detail: 'HTTP 429 RATE_LIMITED' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), setup: api => api.faults.set('exchange', { status: 503, body: { success: false, error_code: 'sso_not_configured', message: 'off' } }), code: 'publish_bind_failed', detail: 'HTTP 503 sso_not_configured' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), setup: api => api.faults.set('exchange', { throws: new TypeError('fetch failed') }), code: 'publish_bind_failed', detail: 'NETWORK' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), setup: api => api.faults.set('exchange', { status: 200, body: 'not json' }), code: 'publish_bind_failed', detail: 'malformed' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), setup: api => api.faults.set('exchange', { status: 200, body: { success: true, data: { token: 'not-an-airdrop-token', user: { id: 'u1' } } } }), code: 'publish_bind_failed', detail: 'malformed' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), setup: api => api.faults.set('exchange', { status: 200, body: { success: true, data: { token: TOKEN } } }), code: 'publish_bind_failed', detail: 'malformed' },
      { issuer: async () => ({ ok: true, ticket: '' }), code: 'publish_bind_failed', detail: 'empty' },
    ]
    for (const [index, scenario] of scenarios.entries()) {
      const api = fakeAirdrop()
      scenario.setup?.(api)
      const { store, records } = tokenStore()
      let asked = 0
      const publish = newPublish(api, { store, ticketIssuer: async () => { asked++; return scenario.issuer() as never } })
      const error = await failure(publish.bind(ACCOUNT))
      expect(error.code).toBe(scenario.code)
      expect(error.message).toContain(scenario.detail)
      expect(asked).toBeLessThanOrEqual(1)
      // One exchange attempt at most: a denial or a 5xx is never retried.
      expect(api.calls.length).toBeLessThanOrEqual(1)
      expect(records.size).toBe(0)
      expect(await publish.status(ACCOUNT)).toEqual({ bound: false, provider: 'airdrop' })
      expect(error.message).not.toContain('secret ticket detail')
      expect(error.message).not.toContain(TOKEN)
      if (index === 0) expect(api.calls).toHaveLength(0)
    }
  })

  test('a token store failure during bind is publish_unavailable', async () => {
    const api = fakeAirdrop()
    const { store, state } = tokenStore()
    state.failSet = true
    const publish = newPublish(api, { store, ticketIssuer: async () => ({ ok: true, ticket: TICKET }) })
    expect((await failure(publish.bind(ACCOUNT))).code).toBe('publish_unavailable')
    state.failSet = false; state.failGet = true
    expect((await failure(publish.status(ACCOUNT))).code).toBe('publish_unavailable')
    expect((await failure(publish.bind(ACCOUNT))).code).toBe('publish_unavailable')
    expect(api.minted).toHaveLength(1)
  })

  test('bindWithToken validates the shape without a request, verifies the token with GET /api/me, and stores it', async () => {
    const api = fakeAirdrop({ tokens: [PASTED] })
    const { store, records } = tokenStore({ [ACCOUNT]: bound() })
    const publish = newPublish(api, { store })
    for (const bad of ['', 'airdrop_', 'airdrop_' + 'a'.repeat(31), 'airdrop_' + 'a'.repeat(33), 'airdrop_' + 'A'.repeat(32), 'airdrop_' + 'g'.repeat(32), ` ${PASTED}`, `${PASTED}\n`, 42, null, undefined]) {
      expect((await failure(publish.bindWithToken(ACCOUNT, bad))).code).toBe('publish_invalid_input')
    }
    expect(api.calls).toHaveLength(0)
    expect(await publish.bindWithToken(ACCOUNT, PASTED)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } })
    expect(api.calls.map(method)).toEqual(['GET /api/me'])
    expect(api.calls[0]!.headers.Authorization).toBe(`Bearer ${PASTED}`)
    expect(records.get(ACCOUNT)).toEqual({ token: PASTED, account: { id: 'u1', name: 'Maker' } })
    // A bare /api/me body is accepted too.
    api.knobs.me = { user: { id: 'u1', name: 'Maker', email: 'maker@example.com' } }
    await publish.bindWithToken(OTHER, PASTED)
    expect(records.get(OTHER)?.account).toEqual({ id: 'u1', name: 'Maker' })
  })

  test('bindWithToken answers publish_unbound for a token AirDrop refuses, and never drops a different stored token', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN] })   // PASTED is not known to AirDrop.
    const { store, records, state } = tokenStore({ [ACCOUNT]: bound(), [OTHER]: bound({ id: 'u2', name: 'Other' }) })
    const publish = newPublish(api, { store })
    api.knobs.me = { success: true, data: { user: { id: 'u9', name: null, email: 'phone_13800000000@phone.placeholder' } } }
    const denied = await failure(publish.bindWithToken(ACCOUNT, PASTED))
    expect(denied.code).toBe('publish_unbound')
    expect(denied.message).toContain('HTTP 401 UNAUTHORIZED')
    expect(api.calls).toHaveLength(1)
    // The account's own, different token is untouched.
    expect(records.get(ACCOUNT)).toEqual(bound())
    expect(state.deleted).toEqual([])
    // When the pasted token IS the stored one, the rejected binding is dropped.
    await store.set(OTHER, { token: PASTED, account: { id: 'u9', name: 'AirDrop user' } })
    expect((await failure(publish.bindWithToken(OTHER, PASTED))).code).toBe('publish_unbound')
    expect(await publish.status(OTHER)).toEqual({ bound: false, provider: 'airdrop' })
    // A token AirDrop accepts is stored, and an account without a display name never leaks its email or phone.
    api.tokens.add(PASTED)
    const anonymous = await publish.bindWithToken(OTHER, PASTED)
    expect(anonymous).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u9', name: 'AirDrop user' } })
    expect(JSON.stringify(anonymous)).not.toContain('13800000000')
    expect(JSON.stringify(anonymous)).not.toContain('phone.placeholder')
    expect(records.get(OTHER)).toEqual({ token: PASTED, account: { id: 'u9', name: 'AirDrop user' } })
    // Any other refusal of the pasted token stays a failed bind.
    await store.set(OTHER, { token: PASTED, account: { id: 'u9', name: 'AirDrop user' } })
    api.faults.set('me', { status: 500, body: { success: false, error_code: 'INTERNAL_ERROR', message: 'x' } })
    expect((await failure(publish.bindWithToken(OTHER, PASTED))).code).toBe('publish_bind_failed')
    expect(records.get(OTHER)).toEqual({ token: PASTED, account: { id: 'u9', name: 'AirDrop user' } })
  })
})

describe('app-sdk-publish: deploy', () => {
  test('without a projectId a public project is created through the chunk upload, and read back for visibility and version', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN] })
    const logs: string[] = []
    const publish = newPublish(api, { log: line => logs.push(line) })
    const result = await publish.deploy(ACCOUNT, { name: 'My game 你好', files: FILES })
    // Today's AirDrop echoes no version number anywhere for a new project: 0 means unknown.
    expect(result).toEqual({ provider: 'airdrop', projectId: 'p1', slug: slugOf('p1'), url: `${BASE}/p/${slugOf('p1')}`, version: 0, isPublic: true })
    expect(api.calls.map(method)).toEqual([
      'POST /api/projects/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/upload/complete', 'GET /api/projects/p1',
    ])
    for (const call of api.calls) { expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`); expect(call.redirect).toBe('error') }
    const archive = reassembled(api.calls)
    expect(json(api.calls[0]!)).toEqual({ filename: 'polo-deploy.zip', fileSize: archive.byteLength, fileCount: 3, isPrivate: false, name: 'My game 你好' })
    expect(api.calls[1]!.headers['Content-Type']).toBe('application/octet-stream')
    expect(api.calls[1]!.body.byteLength).toBeLessThanOrEqual(PUBLISH_UPLOAD_CHUNK_BYTES)
    expect(json(api.calls[2]!)).toEqual({ uploadId: 'up-1' })
    expect(api.projects.get('p1')).toMatchObject({ name: 'My game 你好', isPrivate: false, versions: 1, currentVersionId: 'v-1' })
    // The archive is a conforming ZIP with the files at its root.
    const entries = parseZip(archive)
    expect(entries.map(entry => entry.name)).toEqual(['index.html', 'assets/app.js', 'README'])
    expect(entries.map(entry => entry.text)).toEqual(FILES.map(file => file.content))
    expect(entries.map(entry => entry.method)).toEqual([8, 8, 0])
    expect(await extractedByYauzl(archive)).toEqual(entries.map(entry => ({ name: entry.name, text: entry.text })))
    // The same input and clock give byte-for-byte the same archive.
    await publish.deploy(ACCOUNT, { name: 'My game 你好', files: FILES })
    expect(reassembled(api.calls.slice(4))).toEqual(archive)
    for (const line of logs) { expect(line).not.toContain(TOKEN); expect(line).toContain('-> 200') }
  })

  test('the version of a new project is taken from the completion when AirDrop reports it, else from the project, else it is 0', async () => {
    const first = fakeAirdrop({ tokens: [TOKEN] })
    first.knobs.createVersionNumber = true
    expect((await newPublish(first).deploy(ACCOUNT, GAME)).version).toBe(1)
    const second = fakeAirdrop({ tokens: [TOKEN] })
    second.knobs.detailVersionNumber = true
    expect((await newPublish(second).deploy(ACCOUNT, GAME)).version).toBe(1)
    const third = fakeAirdrop({ tokens: [TOKEN] })
    expect((await newPublish(third).deploy(ACCOUNT, GAME)).version).toBe(0)
  })

  test('a new project reports the visibility AirDrop confirms; a failed read-back never fails the deploy', async () => {
    const overridden = fakeAirdrop({ tokens: [TOKEN] })
    overridden.knobs.detail = { isPrivate: true }
    expect(await newPublish(overridden).deploy(ACCOUNT, GAME)).toMatchObject({ isPublic: false, version: 0 })
    for (const fault of [{ status: 500, body: { success: false, error_code: 'INTERNAL_ERROR', message: 'x' } }, { throws: new TypeError('fetch failed') }, { status: 401, body: { error: 'UNAUTHORIZED' } }] as Fault[]) {
      const api = fakeAirdrop({ tokens: [TOKEN] })
      api.faults.set('detail', fault)
      const publish = newPublish(api)
      expect(await publish.deploy(ACCOUNT, GAME)).toMatchObject({ projectId: 'p1', isPublic: true, version: 0 })
      expect(api.projects.get('p1')!.versions).toBe(1)
    }
  })

  test('with a projectId the same chunk upload adds a version, exactly like the CLI: project resolved first, visibility untouched', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN], projects: [{ id: 'p1', name: 'My game', slug: 'abc123', isPrivate: true, versions: 3 }] })
    const publish = newPublish(api)
    const result = await publish.deploy(ACCOUNT, { name: 'ignored for updates', files: [...FILES, { path: 'index.html', content: '<h1>last wins</h1>' }], projectId: 'p1' })
    expect(result).toEqual({ provider: 'airdrop', projectId: 'p1', slug: 'abc123', url: `${BASE}/p/abc123`, version: 4, isPublic: false })
    expect(api.calls.map(method)).toEqual([
      'GET /api/projects/p1', 'POST /api/projects/p1/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/p1/upload/complete',
    ])
    for (const call of api.calls) expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    // Unlike a new project, a version upload sends no visibility and no name.
    const archive = reassembled(api.calls)
    expect(json(api.calls[1]!)).toEqual({ filename: 'polo-deploy.zip', fileSize: archive.byteLength, fileCount: 3 })
    expect(json(api.calls[3]!)).toEqual({ uploadId: 'up-1' })
    // The new version holds exactly the files sent (a repeated path keeps its last content).
    expect(asFiles(await extractedByYauzl(archive))).toEqual(asFiles(parseZip(archive)))
    expect(asFiles(parseZip(archive))).toEqual([{ path: 'README', content: '' }, { path: 'assets/app.js', content: FILES[1]!.content }, { path: 'index.html', content: '<h1>last wins</h1>' }])
    expect(api.projects.get('p1')).toMatchObject({ isPrivate: true, versions: 4, currentVersionId: 'v-1', name: 'My game' })
    expect(api.projects.size).toBe(1)
    expect(api.minted).toHaveLength(0)
    expect(api.calls.some(call => call.path.includes('deploy-code'))).toBe(false)
  })

  test('a public project stays public across an update', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN], projects: [{ id: 'p1', name: 'Site', slug: 'site', isPrivate: false }] })
    expect(await newPublish(api).deploy(ACCOUNT, { ...GAME, projectId: 'p1' })).toEqual({ provider: 'airdrop', projectId: 'p1', slug: 'site', url: `${BASE}/p/site`, version: 1, isPublic: true })
    expect(api.projects.get('p1')!.isPrivate).toBe(false)
  })

  test('the version of an update is read back from the project only when the completion leaves it out', async () => {
    const numbered = fakeAirdrop({ tokens: [TOKEN], projects: [{ id: 'p1', name: 'Site', slug: 'site', isPrivate: true, versions: 4 }] })
    numbered.knobs.omitVersionNumber = true
    const result = await newPublish(numbered).deploy(ACCOUNT, { ...GAME, projectId: 'p1' })
    expect(result.version).toBe(0)
    expect(numbered.calls.map(method)).toEqual(['GET /api/projects/p1', 'POST /api/projects/p1/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/p1/upload/complete', 'GET /api/projects/p1'])
    // The completion's number wins when present: no second read.
    const direct = fakeAirdrop({ tokens: [TOKEN], projects: [{ id: 'p1', name: 'Site', slug: 'site', isPrivate: true, versions: 4 }] })
    expect((await newPublish(direct).deploy(ACCOUNT, { ...GAME, projectId: 'p1' })).version).toBe(5)
    expect(direct.calls.filter(call => call.method === 'GET')).toHaveLength(1)
    // Should the project route ever carry the number, it is used.
    const carried = fakeAirdrop({ tokens: [TOKEN], projects: [{ id: 'p1', name: 'Site', slug: 'site', isPrivate: true, versions: 4 }] })
    carried.knobs.omitVersionNumber = true
    carried.knobs.detailVersionNumber = true
    expect((await newPublish(carried).deploy(ACCOUNT, { ...GAME, projectId: 'p1' })).version).toBe(5)
  })

  test('an unknown or malformed project fails before anything is uploaded', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN] })
    const error = await failure(newPublish(api).deploy(ACCOUNT, { ...GAME, projectId: 'missing' }))
    expect(error.code).toBe('publish_failed')
    expect(error.message).toContain('HTTP 404 NOT_FOUND')
    expect(api.calls.map(method)).toEqual(['GET /api/projects/missing'])
    expect(api.uploads.size).toBe(0)
    const malformed = fakeAirdrop({ tokens: [TOKEN], projects: [{ id: 'p1', name: 'Site', slug: 'site', isPrivate: true }] })
    malformed.knobs.detail = { isPrivate: 'yes' }
    expect((await failure(newPublish(malformed).deploy(ACCOUNT, { ...GAME, projectId: 'p1' }))).message).toContain('project: malformed response')
    expect(malformed.calls).toHaveLength(1)
    expect(malformed.uploads.size).toBe(0)
  })

  test('a large archive is sent in sequential chunks of at most 5 MiB, honouring a smaller server chunk size, for a new project and for a version alike', async () => {
    const files = [{ path: 'big.bin', content: '0'.repeat(6 * 1024 * 1024) }]
    for (const seeded of [false, true]) {
      const api = fakeAirdrop({ tokens: [TOKEN], ...(seeded ? { projects: [{ id: 'p1', name: 'Big', slug: 'big', isPrivate: false }] } : {}) })
      const publish = newPublish(api, { deflate: false })   // no deflation: the stored archive exceeds one chunk
      await publish.deploy(ACCOUNT, { name: 'Big', files, ...(seeded ? { projectId: 'p1' } : {}) })
      const chunks = api.calls.filter(call => call.method === 'PUT')
      expect(chunks.map(call => Number(call.query.get('chunkNumber')))).toEqual([1, 2])
      expect(chunks[0]!.body.byteLength).toBe(PUBLISH_UPLOAD_CHUNK_BYTES)
      expect(reassembled(api.calls).byteLength).toBeGreaterThan(PUBLISH_UPLOAD_CHUNK_BYTES)
      expect(parseZip(reassembled(api.calls))[0]).toMatchObject({ name: 'big.bin', method: 0, size: 6 * 1024 * 1024 })
      expect(api.projects.size).toBe(1)
    }
    // The server announces a smaller chunk size: it is honoured, never exceeded.
    const small = fakeAirdrop({ tokens: [TOKEN] })
    small.knobs.chunkSize = 512
    await newPublish(small, { deflate: false }).deploy(ACCOUNT, GAME)
    const smallChunks = small.calls.filter(call => call.method === 'PUT')
    expect(smallChunks.length).toBeGreaterThan(1)
    expect(smallChunks.every(call => call.body.byteLength <= 512 && call.method === 'PUT')).toBe(true)
    parseZip(reassembled(small.calls))
    // An oversized server chunk size falls back to 5 MiB.
    const odd = fakeAirdrop({ tokens: [TOKEN] })
    odd.knobs.chunkSize = 50_000_000
    await newPublish(odd).deploy(ACCOUNT, GAME)
    expect(odd.calls.filter(call => call.method === 'PUT').every(call => call.body.byteLength <= PUBLISH_UPLOAD_CHUNK_BYTES)).toBe(true)
  })
})

describe('app-sdk-publish: deployFiles (POO-286 U5)', () => {
  test('deploys lazily-read binary entries through the same upload core, dedupes by path, honours projectId and verifyUrl', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN], projects: [{ id: 'p1', name: 'Site', slug: 'site', isPrivate: true, versions: 2 }] })
    const publish = newPublish(api)
    const readOrder: string[] = []
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const result = await publish.deployFiles(
      ACCOUNT,
      { name: 'ignored for updates', projectId: 'p1', verifyUrl: true },
      [
        { path: 'index.html', read: async () => new TextEncoder().encode('<h1>first</h1>') },
        { path: 'logo.png', read: async () => { readOrder.push('logo.png'); return pngBytes } },
        // A repeated path keeps its first position and its last entry.
        { path: 'index.html', read: async () => new TextEncoder().encode('<h1>last wins</h1>') },
      ],
    )
    expect(result).toEqual({ provider: 'airdrop', projectId: 'p1', slug: 'site', url: `${BASE}/p/site`, version: 3, isPublic: false, verified: false, verifyStatus: 404 })
    // The fake cannot serve /p/<slug>: the HEAD->GET probe fails honestly without failing the deploy.
    expect(readOrder).toEqual(['logo.png'])
    expect(api.calls.map(method)).toEqual([
      'GET /api/projects/p1', 'POST /api/projects/p1/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/p1/upload/complete', 'HEAD /p/site', 'GET /p/site',
    ])
    const archive = reassembled(api.calls)
    const entries = parseZip(archive)
    expect(entries.map(entry => entry.name)).toEqual(['index.html', 'logo.png'])
    expect(entries[0]!.text).toBe('<h1>last wins</h1>')
    expect(entries[1]!.size).toBe(pngBytes.byteLength)
  })

  test('keeps the existing failure codes: empty input, malformed projectId, per-file limit, and reader errors propagate unchanged', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN] })
    const publish = newPublish(api)
    expect((await failure(publish.deployFiles(ACCOUNT, { name: 'Empty' }, []))).message).toContain('deployFiles: no files')
    // A projectId is an opaque id: it may not alter the request target.
    for (const projectId of ['..', '../p1', 'a/b', 'p1?x=1']) {
      const files = [{ path: 'index.html', read: async () => new Uint8Array(1) }]
      expect((await failure(publish.deployFiles(ACCOUNT, { name: 'Bad', projectId }, files))).code).toBe('publish_invalid_input')
    }
    expect(api.calls).toHaveLength(0)
    // An unbound account is still publish_unbound, before any reader runs.
    const unbound = newPublish(api, { store: tokenStore().store })
    expect((await failure(unbound.deployFiles(ACCOUNT, { name: 'Unbound' }, [{ path: 'index.html', read: async () => new Uint8Array(1) }]))).code).toBe('publish_unbound')
    // The 20 MiB per-file limit applies to reader output as well.
    const oversized = [{ path: 'big.bin', read: async () => new Uint8Array(PUBLISH_MAX_FILE_BYTES + 1) }]
    expect((await failure(publish.deployFiles(ACCOUNT, { name: 'Big' }, oversized))).message).toContain('deploy: file exceeds 20 MiB limit')
    // A reader error (e.g. a storage race) propagates unchanged — the executor maps it, not the adapter.
    const throwing = [{ path: 'gone.bin', read: async () => { throw new AppSdkStorageError('storage_not_found', 'ENOENT') } }]
    const error = await publish.deployFiles(ACCOUNT, { name: 'Gone' }, throwing).then(
      () => { throw new Error('expected the call to fail') },
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(AppSdkStorageError)
    expect((error as AppSdkStorageError).code).toBe('storage_not_found')
    expect(error).not.toBeInstanceOf(AppSdkPublishError)
  })
})

describe('app-sdk-publish: visibility, forget and refusals', () => {
  test('setVisibility PATCHes is_private with the opposite value and reports what the server confirms', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN], projects: [{ id: 'p1', name: 'My game', slug: 'abc123', isPrivate: true }] })
    const publish = newPublish(api)
    expect(await publish.setVisibility(ACCOUNT, 'p1', true)).toEqual({ provider: 'airdrop', projectId: 'p1', isPublic: true })
    expect(api.calls.map(method)).toEqual(['PATCH /api/projects/p1'])
    expect(json(api.calls[0]!)).toEqual({ is_private: false })
    expect(api.projects.get('p1')!.isPrivate).toBe(false)
    api.calls.length = 0
    await publish.setVisibility(ACCOUNT, 'p1', false)
    expect(json(api.calls[0]!)).toEqual({ is_private: true })
    expect((await failure(publish.setVisibility(ACCOUNT, 'missing', true))).message).toContain('HTTP 404 NOT_FOUND')
  })

  test('forget drops the local binding and revokes the AirDrop-side token when its record id is known', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN, OTHER_TOKEN] })
    const { store, records, state } = tokenStore({
      [ACCOUNT]: { token: TOKEN, tokenId: TOKEN_ID, account: { id: 'u1', name: 'Maker' } }, [OTHER]: { token: OTHER_TOKEN, account: { id: 'u2', name: 'Other' } },
    })
    const publish = newPublish(api, { store })
    expect(await publish.forget(ACCOUNT)).toEqual({ bound: false })
    expect(records.has(ACCOUNT)).toBe(false)
    expect(records.has(OTHER)).toBe(true)
    expect(state.deleted).toEqual([ACCOUNT])
    expect(api.calls.map(method)).toEqual([`DELETE /api/user/tokens/${TOKEN_ID}`])
    expect(api.calls[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(api.tokens.has(TOKEN)).toBe(false)
    // Without a record id the token is only dropped locally.
    expect(await publish.forget(OTHER)).toEqual({ bound: false })
    expect(api.calls).toHaveLength(1)
    expect(api.tokens.has(OTHER_TOKEN)).toBe(true)
    expect(await publish.forget(OTHER)).toEqual({ bound: false })
    expect(api.calls).toHaveLength(1)
    // A failed remote revoke never blocks the local result; a failed local delete is unavailable.
    await store.set(ACCOUNT, { token: OTHER_TOKEN, tokenId: TOKEN_ID, account: { id: 'u1', name: 'Maker' } })
    await store.set(OTHER, { token: OTHER_TOKEN, account: { id: 'u2', name: 'Other' } })
    api.faults.set('delete-token', { status: 500, body: { success: false, error_code: 'INTERNAL_ERROR', message: 'x' } })
    expect(await publish.forget(ACCOUNT)).toEqual({ bound: false })
    expect(api.calls).toHaveLength(2)
    state.failDelete = true
    expect((await failure(publish.forget(OTHER))).code).toBe('publish_unavailable')
    // The binding is still reported: a delete that could not be confirmed is not "forgotten".
    expect(await publish.status(OTHER)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u2', name: 'Other' } })
  })

  test('an unbound account, an invalid input or an unusable store never reaches AirDrop', async () => {
    const api = fakeAirdrop({ tokens: [OTHER_TOKEN] })
    const { store, state } = tokenStore({ [OTHER]: { token: OTHER_TOKEN, account: { id: 'u2', name: 'Other' } } })
    const publish = newPublish(api, { store })
    expect((await failure(publish.deploy(ACCOUNT, GAME))).code).toBe('publish_unbound')
    expect((await failure(publish.setVisibility(ACCOUNT, 'p1', true))).code).toBe('publish_unbound')
    // The binding of another account is never used for this one.
    expect((await failure(publish.deploy(ACCOUNT, { ...GAME, projectId: 'p1' }))).code).toBe('publish_unbound')
    expect(api.calls).toHaveLength(0)
    for (const bad of [null, 'x', {}, { name: '', files: FILES }, { name: 'x'.repeat(201), files: FILES }, { name: 'ok', files: [] }, { ...GAME, url: 'https://evil.example' },
      { ...GAME, files: [{ path: '../x', content: 'y' }] }, { ...GAME, files: [{ path: 'index.html', content: 'bad \ud800' }] }, { ...GAME, files: Array.from({ length: 501 }, () => ({ path: 'a', content: 'b' })) }]) {
      expect((await failure(publish.deploy(OTHER, bad as never))).code).toBe('publish_invalid_input')
    }
    // A project id is an opaque id: it may not alter the request target.
    for (const projectId of ['..', '../p1', 'a/b', 'p1?x=1', 'p1#f', 'p1%2f', ' p1', 'p1\n', 'p'.repeat(201)]) {
      expect((await failure(publish.deploy(OTHER, { ...GAME, projectId }))).code).toBe('publish_invalid_input')
      expect((await failure(publish.setVisibility(OTHER, projectId, true))).code).toBe('publish_invalid_input')
    }
    for (const args of [['', true], ['p1', 'true'], ['p1', 1], [42, true]] as Array<[unknown, unknown]>) {
      expect((await failure(publish.setVisibility(OTHER, args[0] as string, args[1] as boolean))).code).toBe('publish_invalid_input')
    }
    expect(api.calls).toHaveLength(0)
    state.failGet = true
    expect((await failure(publish.deploy(OTHER, GAME))).code).toBe('publish_unavailable')
    const noFetch = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: true, ticket: TICKET }) })
    expect((await failure(noFetch.deploy(ACCOUNT, GAME))).code).toBe('publish_unavailable')
    expect((await failure(noFetch.bind(ACCOUNT))).code).toBe('publish_unavailable')
    const badOrigin = new AppSdkPublish({ baseUrl: 'file:///etc/passwd', tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: true, ticket: TICKET }), fetch: api.fetch })
    expect((await failure(badOrigin.bindWithToken(ACCOUNT, PASTED))).code).toBe('publish_unavailable')
    expect((await failure(badOrigin.bind(ACCOUNT))).code).toBe('publish_unavailable')
  })
})

describe('app-sdk-publish: failures, retries and secrecy', () => {
  const seeded = () => fakeAirdrop({ tokens: [TOKEN], projects: [{ id: 'p1', name: 'My game', slug: 'abc123', isPrivate: true, versions: 2 }] })
  const UPDATE = { ...GAME, projectId: 'p1' }

  test('an AirDrop 401 on any authenticated call is publish_unbound, drops the stored token, and bind then mints again', async () => {
    const cases: Array<{ name: string; route: string; run: (publish: AppSdkPublish) => Promise<unknown>; calls: string[]; update: boolean }> = [
      { name: 'deploy (new project) at upload/start', route: 'start-new', run: publish => publish.deploy(ACCOUNT, GAME), calls: ['POST /api/projects/upload/start'], update: false },
      // A new project on the seeded fake gets the next free id, `p2`.
      { name: 'deploy (new project) at a chunk', route: 'chunk', run: publish => publish.deploy(ACCOUNT, GAME), calls: ['POST /api/projects/upload/start', 'PUT /api/projects/p2/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/p2/upload/abort'], update: false },
      { name: 'deploy (new project) at upload/complete', route: 'complete-new', run: publish => publish.deploy(ACCOUNT, GAME), calls: ['POST /api/projects/upload/start', 'PUT /api/projects/p2/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/upload/complete', 'POST /api/projects/p2/upload/abort'], update: false },
      { name: 'deploy (update) while resolving the project', route: 'detail', run: publish => publish.deploy(ACCOUNT, UPDATE), calls: ['GET /api/projects/p1'], update: true },
      { name: 'deploy (update) at upload/start', route: 'start', run: publish => publish.deploy(ACCOUNT, UPDATE), calls: ['GET /api/projects/p1', 'POST /api/projects/p1/upload/start'], update: true },
      { name: 'deploy (update) at upload/complete', route: 'complete', run: publish => publish.deploy(ACCOUNT, UPDATE), calls: ['GET /api/projects/p1', 'POST /api/projects/p1/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/p1/upload/complete', 'POST /api/projects/p1/upload/abort'], update: true },
      { name: 'setVisibility', route: 'patch', run: publish => publish.setVisibility(ACCOUNT, 'p1', true), calls: ['PATCH /api/projects/p1'], update: true },
    ]
    for (const scenario of cases) {
      const api = seeded()
      api.faults.set(scenario.route, { status: 401, body: { success: false, error_code: 'UNAUTHORIZED', message: 'Authentication required' } })
      const { store, state } = tokenStore({ [ACCOUNT]: bound(), [OTHER]: { token: OTHER_TOKEN, account: { id: 'u2', name: 'Other' } } })
      const publish = newPublish(api, { store, ticketIssuer: async () => ({ ok: true, ticket: TICKET }) })
      const error = await failure(scenario.run(publish))
      expect(error.code).toBe('publish_unbound')
      expect(error.message).toContain('HTTP 401 UNAUTHORIZED')
      // Each request was made once; the abort after a failed upload is the only extra call and is never retried either.
      expect(api.calls.map(method)).toEqual(scenario.calls)
      // The rejected token is gone, so status agrees with the error the App just saw.
      expect(state.deleted).toEqual([ACCOUNT])
      expect(await publish.status(ACCOUNT)).toEqual({ bound: false, provider: 'airdrop' })
      expect(await publish.status(OTHER)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u2', name: 'Other' } })
      // Nothing was left half-published: the seeded project still has its two versions, a new one was never completed.
      for (const project of api.projects.values()) expect(project.versions).toBe(project.id === 'p1' ? 2 : 0)
      // The documented recovery works: bind mints once, and the same operation then succeeds.
      api.faults.clear()
      expect(await publish.bind(ACCOUNT)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } })
      expect(api.minted).toHaveLength(1)
      await scenario.run(publish)
      expect(api.calls.at(-1)!.headers.Authorization).toBe(`Bearer ${api.minted[0]}`)
    }
  })

  test('a token AirDrop no longer knows fails the same way without any fault, for every authenticated call', async () => {
    const api = fakeAirdrop()   // knows neither TOKEN nor OTHER_TOKEN
    const { store } = tokenStore({ [ACCOUNT]: bound() })
    const publish = newPublish(api, { store })
    expect((await failure(publish.deploy(ACCOUNT, GAME))).code).toBe('publish_unbound')
    expect((await failure(publish.setVisibility(ACCOUNT, 'p1', true))).code).toBe('publish_unbound')
    expect(await publish.status(ACCOUNT)).toEqual({ bound: false, provider: 'airdrop' })
    expect((await failure(publish.bindWithToken(ACCOUNT, OTHER_TOKEN))).code).toBe('publish_unbound')
    // The first 401 dropped the token, so the later calls never reach AirDrop.
    expect(api.calls.map(method)).toEqual(['POST /api/projects/upload/start', 'GET /api/me'])
  })

  test('a delete that cannot be confirmed still reports publish_unbound, and the next bind replaces the dead token', async () => {
    const api = fakeAirdrop()   // TOKEN revoked
    const { store, state, records } = tokenStore({ [ACCOUNT]: bound() })
    state.failDelete = true
    const publish = newPublish(api, { store, ticketIssuer: async () => ({ ok: true, ticket: TICKET }) })
    expect((await failure(publish.setVisibility(ACCOUNT, 'p1', true))).code).toBe('publish_unbound')
    expect(await publish.status(ACCOUNT)).toMatchObject({ bound: true })
    state.failDelete = false
    expect(await publish.bind(ACCOUNT)).toMatchObject({ bound: true })
    expect(records.get(ACCOUNT)!.token).toBe(api.minted[0])
  })

  test('other AirDrop failures stay publish_failed with the upstream status and code, are never retried, and abort the upload once', async () => {
    const create: Array<{ route: string; fault: { status: number; body: unknown } | { throws: unknown }; calls: string[]; detail: string }> = [
      { route: 'start-new', fault: { status: 500, body: { error: 'INTERNAL_ERROR', message: 'x' } }, calls: ['POST /api/projects/upload/start'], detail: 'HTTP 500 INTERNAL_ERROR' },
      { route: 'start-new', fault: { status: 413, body: { error: 'FILE_TOO_LARGE', message: '上传文件不能超过 50MB' } }, calls: ['POST /api/projects/upload/start'], detail: 'HTTP 413 FILE_TOO_LARGE' },
      { route: 'start-new', fault: { status: 403, body: { success: false, error_code: 'FORBIDDEN', message: 'no' } }, calls: ['POST /api/projects/upload/start'], detail: 'HTTP 403 FORBIDDEN' },
      { route: 'start-new', fault: { status: 429, body: { success: false, error_code: 'QUOTA_EXCEEDED', message: 'q' } }, calls: ['POST /api/projects/upload/start'], detail: 'HTTP 429 QUOTA_EXCEEDED' },
      { route: 'chunk', fault: { status: 400, body: { error: 'VALIDATION_ERROR', message: 'private detail' } }, calls: ['POST /api/projects/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/p1/upload/abort'], detail: 'HTTP 400 VALIDATION_ERROR' },
      { route: 'chunk', fault: { status: 502, body: { error: 'UPLOAD_EXPIRED', message: 'x' } }, calls: ['POST /api/projects/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/p1/upload/abort'], detail: 'HTTP 502 UPLOAD_EXPIRED' },
      { route: 'complete-new', fault: { status: 409, body: { success: false, error_code: 'CONFLICT', message: 'x' } }, calls: ['POST /api/projects/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/upload/complete', 'POST /api/projects/p1/upload/abort'], detail: 'HTTP 409 CONFLICT' },
      { route: 'start-new', fault: { throws: new TypeError('fetch failed') }, calls: ['POST /api/projects/upload/start'], detail: 'NETWORK' },
      { route: 'start-new', fault: { status: 200, body: { unexpected: true } }, calls: ['POST /api/projects/upload/start'], detail: 'missing projectId or uploadId' },
    ]
    for (const scenario of create) {
      const api = fakeAirdrop({ tokens: [TOKEN] })
      api.faults.set(scenario.route, scenario.fault)
      const error = await failure(newPublish(api).deploy(ACCOUNT, GAME))
      expect(error.code).toBe('publish_failed')
      expect(error.message).toContain(scenario.detail)
      expect(error.message).not.toContain('private detail')
      expect(error.message.length).toBeLessThan(140)
      expect(api.calls.map(method)).toEqual(scenario.calls)
      const abort = api.calls.find(call => call.path.endsWith('/upload/abort'))
      if (abort) expect(json(abort)).toEqual({ uploadId: 'up-1' })
      expect(api.aborted.length).toBeLessThanOrEqual(1)
    }
    // The same for a version, resolved project first.
    const update: Array<{ route: string; fault: { status: number; body: unknown }; calls: string[]; detail: string }> = [
      { route: 'start', fault: { status: 403, body: { error: 'FORBIDDEN', message: 'x' } }, calls: ['GET /api/projects/p1', 'POST /api/projects/p1/upload/start'], detail: 'HTTP 403 FORBIDDEN' },
      { route: 'chunk', fault: { status: 400, body: { error: 'VALIDATION_ERROR', message: 'x' } }, calls: ['GET /api/projects/p1', 'POST /api/projects/p1/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/p1/upload/abort'], detail: 'HTTP 400 VALIDATION_ERROR' },
      { route: 'complete', fault: { status: 409, body: { success: false, error_code: 'CONFLICT', message: 'Version is already finalized' } }, calls: ['GET /api/projects/p1', 'POST /api/projects/p1/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/p1/upload/complete', 'POST /api/projects/p1/upload/abort'], detail: 'HTTP 409 CONFLICT' },
    ]
    for (const scenario of update) {
      const api = seeded()
      api.faults.set(scenario.route, scenario.fault)
      const { store, records } = tokenStore({ [ACCOUNT]: bound() })
      const error = await failure(newPublish(api, { store }).deploy(ACCOUNT, UPDATE))
      expect(error.code).toBe('publish_failed')
      expect(error.message).toContain(scenario.detail)
      expect(api.calls.map(method)).toEqual(scenario.calls)
      // The session is aborted only once it existed; a refused start leaves nothing to abort.
      expect(api.aborted).toHaveLength(scenario.calls.some(call => call.endsWith('/upload/abort')) ? 1 : 0)
      expect(api.projects.get('p1')!.versions).toBe(2)
      expect(records.get(ACCOUNT)).toEqual(bound())
    }
    // A failed visibility change makes exactly one request.
    const patch = seeded()
    patch.faults.set('patch', { status: 404, body: { success: false, error_code: 'NOT_FOUND', message: 'Project not found' } })
    expect((await failure(newPublish(patch).setVisibility(ACCOUNT, 'p1', true))).message).toContain('HTTP 404 NOT_FOUND')
    expect(patch.calls).toHaveLength(1)
  })

  test('a request that exceeds the time budget fails once with TIMEOUT', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN] })
    api.faults.set('patch', { hang: true })
    const error = await failure(newPublish(api, { timeoutMs: 20 }).setVisibility(ACCOUNT, 'p1', true))
    expect(error.code).toBe('publish_failed')
    expect(error.message).toContain('TIMEOUT')
    expect(api.calls).toHaveLength(1)
  })

  test('the token and ticket never appear in returned data, error messages or logs', async () => {
    const api = seeded()
    api.tokens.add(OTHER_TOKEN)
    api.faults.set('chunk', { status: 500, body: { success: false, error_code: 'INTERNAL_ERROR', message: 'x' } })
    const logs: string[] = []
    const { store } = tokenStore()
    const publish = newPublish(api, { store, log: line => logs.push(line), ticketIssuer: async () => ({ ok: true, ticket: TICKET }) })
    const dumped: string[] = []
    const record = async (call: Promise<unknown>) => { try { dumped.push(JSON.stringify(await call)) } catch (error) { dumped.push(String((error as Error).message)); dumped.push(String((error as Error).stack)) } }
    await record(publish.bind(ACCOUNT))
    await record(publish.bind(ACCOUNT))
    await record(publish.status(ACCOUNT))
    await record(publish.bindWithToken(ACCOUNT, OTHER_TOKEN))
    await record(publish.deploy(ACCOUNT, GAME))
    await record(publish.deploy(ACCOUNT, UPDATE))
    await record(publish.setVisibility(ACCOUNT, 'p1', true))
    await record(publish.forget(ACCOUNT))
    await record(publish.bindWithToken(ACCOUNT, PASTED))
    api.faults.set('me', { status: 401, body: { error: 'UNAUTHORIZED' } })
    await record(publish.bindWithToken(ACCOUNT, PASTED))
    const minted = api.minted[0]!
    for (const secret of [minted, OTHER_TOKEN, TICKET]) {
      expect(dumped.join('\n')).not.toContain(secret)
      expect(logs.join('\n')).not.toContain(secret)
    }
    expect(dumped.join('\n')).not.toContain('maker@example.com')
    expect(logs.length).toBeGreaterThan(10)
    // The token is sent to AirDrop only, as a Bearer header.
    for (const call of api.calls) {
      expect(call.url.startsWith(BASE)).toBe(true)
      expect(call.url).not.toContain(minted)
      expect(call.url).not.toContain(OTHER_TOKEN)
      expect(call.url).not.toContain(TICKET)
      if (call.path !== EXCHANGE) expect(call.headers.Authorization).toMatch(/^Bearer airdrop_[0-9a-f]{32}$/)
    }
  })

  test('the API origin defaults to production, is overridden by POLO_AIRDROP_API_URL, and resolves relative project URLs', async () => {
    expect(AIRDROP_DEFAULT_BASE_URL).toBe('https://airdrop.z-h-ai.com')
    const previous = process.env.POLO_AIRDROP_API_URL
    delete process.env.POLO_AIRDROP_API_URL
    // A version completion answering the relative `/p/<slug>` form.
    const via = async () => {
      const api = fakeAirdrop({ tokens: [TOKEN], projects: [{ id: 'p1', name: 'Site', slug: 'x', isPrivate: true }] })
      api.knobs.relativeUrls = true
      // No baseUrl: the default origin, or the environment override, applies.
      const publish = new AppSdkPublish({ tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: noTicket, fetch: api.fetch })
      const result = await publish.deploy(ACCOUNT, { ...GAME, projectId: 'p1' })
      return { result, requested: api.calls[0]!.url, completed: api.calls.at(-1)!.url }
    }
    try {
      expect(await via()).toEqual({
        result: { provider: 'airdrop', projectId: 'p1', slug: 'x', url: 'https://airdrop.z-h-ai.com/p/x', version: 1, isPublic: false },
        requested: 'https://airdrop.z-h-ai.com/api/projects/p1', completed: 'https://airdrop.z-h-ai.com/api/projects/p1/upload/complete',
      })
      // A trailing slash on the override is tolerated.
      process.env.POLO_AIRDROP_API_URL = 'http://127.0.0.1:4555/'
      expect(await via()).toEqual({
        result: { provider: 'airdrop', projectId: 'p1', slug: 'x', url: 'http://127.0.0.1:4555/p/x', version: 1, isPublic: false },
        requested: 'http://127.0.0.1:4555/api/projects/p1', completed: 'http://127.0.0.1:4555/api/projects/p1/upload/complete',
      })
    } finally {
      if (previous === undefined) delete process.env.POLO_AIRDROP_API_URL; else process.env.POLO_AIRDROP_API_URL = previous
    }
  })

  test('the ZIP writer itself: CRC-32 reference value, UTF-8 names and deterministic output', async () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926)
    const entries: ZipEntryInput[] = [{ name: 'index.html', data: new TextEncoder().encode('<h1>标题</h1>') }, { name: 'empty', data: new Uint8Array(0) }, { name: '随机.bin', data: new Uint8Array(256).map((_, i) => i) }]
    const { buildZip } = await import('../app-sdk-zip')
    const first = await buildZip(entries, { deflate, now: () => new Date(2026, 10, 30, 12, 0, 0) }), second = await buildZip(entries, { deflate, now: () => new Date(2026, 10, 30, 12, 0, 0) })
    expect(first).toEqual(second)
    const parsed = parseZip(first)
    expect(parsed.map(entry => entry.name)).toEqual(['index.html', 'empty', '随机.bin'])
    expect(parsed[0]!.text).toBe('<h1>标题</h1>')
    expect(parsed[1]).toMatchObject({ method: 0, size: 0 })
    expect(parsed[2]).toMatchObject({ method: 0, size: 256 })
    const stored = await buildZip(entries, { now: () => new Date(2026, 10, 30, 12, 0, 0) })
    expect(parseZip(stored).map(entry => entry.method)).toEqual([0, 0, 0])
  })

  test('POO-250: deploy packs content, contentBase64, and storagePath into one ZIP', async () => {
    const api = fakeAirdrop({ tokens: [TOKEN] })
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const storageBlob = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const readPaths: string[] = []
    const result = await newPublish(api).deploy(
      ACCOUNT,
      {
        name: 'Binary App',
        files: [
          { path: 'index.html', content: '<h1>hi</h1>' },
          { path: 'logo.png', contentBase64: pngBytes.toString('base64'), mimeType: 'image/png' },
          { path: 'assets/hero.png', storagePath: 'assets/generated-hero.png' },
        ],
      },
      {
        readStorageFile: async storagePath => {
          readPaths.push(storagePath)
          return storageBlob
        },
      },
    )
    expect(result).toMatchObject({ projectId: 'p1', slug: 'slug-p1' })
    expect(readPaths).toEqual(['assets/generated-hero.png'])
    const entries = parseZip(reassembled(api.calls))
    expect(entries.map(e => e.name)).toEqual(['index.html', 'logo.png', 'assets/hero.png'])
    expect(entries[0]!.text).toBe('<h1>hi</h1>')
    expect(entries[1]!.size).toBe(pngBytes.byteLength)
    expect(entries[2]!.size).toBe(storageBlob.byteLength)
  })

  test('POO-250: verifyUrl probes HEAD -> GET fallback, enforces <=3 redirects and https AirDrop host, and never fails deploy', async () => {
    // 1. HEAD 200 -> verified: true, verifyStatus: 200
    const api1 = fakeAirdrop({ tokens: [TOKEN] })
    const probed1: Array<{ method: string; url: string; auth?: string }> = []
    const pub1 = new AppSdkPublish({
      baseUrl: BASE,
      tokenStore: tokenStore({ [ACCOUNT]: bound() }).store,
      ticketIssuer: noTicket,
      fetch: async (url, req) => {
        if (new URL(url).pathname.startsWith('/p/')) {
          probed1.push({ method: req.method, url, auth: req.headers.Authorization })
          return new Response(null, { status: 200 })
        }
        return api1.fetch(url, req)
      },
    })
    const res1 = await pub1.deploy(ACCOUNT, { ...GAME, verifyUrl: true })
    expect(res1).toMatchObject({ projectId: 'p1', verified: true, verifyStatus: 200 })
    expect(probed1).toEqual([{ method: 'HEAD', url: `${BASE}/p/slug-p1`, auth: undefined }])

    // 2. HEAD 405 -> falls back to GET 200 with 1 redirect on AirDrop host
    const api2 = fakeAirdrop({ tokens: [TOKEN] })
    const probed2: Array<{ method: string; url: string }> = []
    const pub2 = new AppSdkPublish({
      baseUrl: BASE,
      tokenStore: tokenStore({ [ACCOUNT]: bound() }).store,
      ticketIssuer: noTicket,
      fetch: async (url, req) => {
        const pathname = new URL(url).pathname
        if (pathname.startsWith('/p/')) {
          probed2.push({ method: req.method, url })
          if (req.method === 'HEAD') return new Response(null, { status: 405 })
          if (pathname === '/p/slug-p1') return new Response(null, { status: 302, headers: { location: '/p/slug-p1/index.html' } })
          return new Response('ok', { status: 200 })
        }
        return api2.fetch(url, req)
      },
    })
    const res2 = await pub2.deploy(ACCOUNT, { ...GAME, verifyUrl: true })
    expect(res2).toMatchObject({ projectId: 'p1', verified: true, verifyStatus: 200 })
    expect(probed2).toEqual([
      { method: 'HEAD', url: `${BASE}/p/slug-p1` },
      { method: 'GET', url: `${BASE}/p/slug-p1` },
      { method: 'GET', url: `${BASE}/p/slug-p1/index.html` },
    ])

    // 3. Redirect to non-AirDrop host or network error -> deploy STILL succeeds with verified: false
    const api3 = fakeAirdrop({ tokens: [TOKEN] })
    const pub3 = new AppSdkPublish({
      baseUrl: BASE,
      tokenStore: tokenStore({ [ACCOUNT]: bound() }).store,
      ticketIssuer: noTicket,
      fetch: async (url, req) => {
        if (new URL(url).pathname.startsWith('/p/')) {
          return new Response(null, { status: 302, headers: { location: 'https://evil.other/phish' } })
        }
        return api3.fetch(url, req)
      },
    })
    const res3 = await pub3.deploy(ACCOUNT, { ...GAME, verifyUrl: true })
    expect(res3).toMatchObject({ projectId: 'p1', url: `${BASE}/p/slug-p1`, verified: false })

    // 4. Rejects userinfo, non-standard port, and >3 redirects (4 hops) without failing deploy
    for (const badRedirect of [
      'https://user:pass@airdrop.example/p/slug-p1/next',
      'https://airdrop.example:8443/p/slug-p1/next',
    ]) {
      const apiBad = fakeAirdrop({ tokens: [TOKEN] })
      const probedBad: string[] = []
      const pubBad = new AppSdkPublish({
        baseUrl: BASE,
        tokenStore: tokenStore({ [ACCOUNT]: bound() }).store,
        ticketIssuer: noTicket,
        fetch: async (url, req) => {
          if (new URL(url).pathname.startsWith('/p/')) {
            probedBad.push(url)
            return new Response(null, { status: 302, headers: { location: badRedirect } })
          }
          return apiBad.fetch(url, req)
        },
      })
      const resBad = await pubBad.deploy(ACCOUNT, { ...GAME, verifyUrl: true })
      expect(resBad).toMatchObject({ projectId: 'p1', verified: false })
      // Never followed the disallowed redirect target.
      expect(probedBad.every(u => u === `${BASE}/p/slug-p1`)).toBe(true)
    }

    // 4 redirects (exceeds max 3) -> verified: false
    const apiLoop = fakeAirdrop({ tokens: [TOKEN] })
    let probeCount = 0
    const pubLoop = new AppSdkPublish({
      baseUrl: BASE,
      tokenStore: tokenStore({ [ACCOUNT]: bound() }).store,
      ticketIssuer: noTicket,
      fetch: async (url, req) => {
        const parsed = new URL(url)
        if (parsed.pathname.startsWith('/p/')) {
          probeCount++
          const step = Number(parsed.searchParams.get('hop') ?? '0')
          if (step < 4) return new Response(null, { status: 302, headers: { location: `/p/slug-p1?hop=${step + 1}` } })
          return new Response('ok', { status: 200 })
        }
        return apiLoop.fetch(url, req)
      },
    })
    const resLoop = await pubLoop.deploy(ACCOUNT, { ...GAME, verifyUrl: true })
    expect(resLoop).toMatchObject({ projectId: 'p1', verified: false })
    // HEAD (4 fetches: hop 0..3) + GET (4 fetches: hop 0..3) = 8, never reaches hop=4.
    expect(probeCount).toBe(8)
  })
})

afterEach(() => { delete process.env.POLO_AIRDROP_API_URL })
