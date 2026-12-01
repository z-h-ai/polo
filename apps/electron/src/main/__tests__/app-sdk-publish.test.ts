import { afterEach, describe, expect, test } from 'bun:test'
import { inflateRawSync } from 'node:zlib'
import { fromBuffer } from 'yauzl'
import { crc32, type ZipEntryInput } from '../app-sdk-zip'
import { AIRDROP_DEFAULT_BASE_URL, AppSdkPublish, AppSdkPublishError, PUBLISH_UPLOAD_CHUNK_BYTES, type PublishRequest, type PublishTokenRecord } from '../app-sdk-publish'
import type { PoloErrorCode } from '../../../../../packages/sdk/src/protocol'

const ACCOUNT = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const BASE = 'https://airdrop.example'
const TOKEN = 'airdrop_' + 'a1'.repeat(16)
const OTHER_TOKEN = 'airdrop_' + 'b2'.repeat(16)
const TICKET = 'T'.repeat(43)

interface Call { method: string; path: string; query: URLSearchParams; url: string; headers: Record<string, string>; body: Uint8Array; signal: AbortSignal; redirect: string }
type Answer = { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }>
type Router = (call: Call) => Answer
/** Scripted AirDrop: records every request and answers from the router. */
function airdrop(router: Router) {
  const calls: Call[] = []
  const fetch = async (url: string, request: PublishRequest): Promise<Response> => {
    const parsed = new URL(url)
    const call: Call = { method: request.method, path: parsed.pathname, query: parsed.searchParams, url, headers: request.headers, body: new Uint8Array(request.body ?? new Uint8Array(0)), signal: request.signal, redirect: request.redirect }
    calls.push(call)
    const answer = await router(call)
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { 'Content-Type': 'application/json' } })
  }
  return { calls, fetch }
}
const json = (call: Call): Record<string, unknown> => JSON.parse(new TextDecoder().decode(call.body))
const method = (call: Call) => `${call.method} ${call.path}${call.query.toString() ? `?${call.query}` : ''}`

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
const exchangeOk: Router = () => ({ body: { success: true, data: { token: TOKEN, user: { id: 'u1', name: 'Maker', email: 'maker@example.com' } } } })
const ME = { success: true, data: { user: { id: 'u1', name: 'Maker', email: 'maker@example.com' }, spaces: [{ id: 'u1', type: 'user' }] } }
const EXCHANGE = '/api/auth/polo/token'

async function failure(call: Promise<unknown>): Promise<AppSdkPublishError> {
  try { await call } catch (error) { expect(error).toBeInstanceOf(AppSdkPublishError); return error as AppSdkPublishError }
  throw new Error('expected the call to fail')
}

describe('app-sdk-publish: binding', () => {
  test('status reports the cached account without touching the network', async () => {
    const api = airdrop(() => ({ status: 500 }))
    const { store } = tokenStore()
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: store, ticketIssuer: async () => ({ ok: true, ticket: TICKET }), fetch: api.fetch })
    expect(await publish.status(ACCOUNT)).toEqual({ bound: false, provider: 'airdrop' })
    await store.set(ACCOUNT, { token: TOKEN, account: { id: 'u1', name: 'Maker' } })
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

  test('bind runs single sign-on: a polo-admin ticket is exchanged at AirDrop and the token is stored under the account', async () => {
    const issued: string[] = []
    const api = airdrop(call => call.path === EXCHANGE ? exchangeOk(call) : { status: 500 })
    const { store, records } = tokenStore()
    const logs: string[] = []
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: store, ticketIssuer: async accountId => { issued.push(accountId); return { ok: true, ticket: TICKET } }, fetch: api.fetch, log: line => logs.push(line) })
    const result = await publish.bind(ACCOUNT)
    expect(result).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } })
    expect(issued).toEqual([ACCOUNT])
    expect(api.calls.map(method)).toEqual([`POST ${EXCHANGE}`])
    expect(api.calls[0]!.headers.Authorization).toBeUndefined()
    expect(api.calls[0]!.headers['Content-Type']).toBe('application/json')
    expect(json(api.calls[0]!)).toEqual({ ticket: TICKET })
    expect(records.get(ACCOUNT)).toEqual({ token: TOKEN, account: { id: 'u1', name: 'Maker' } })
    // The exchange response also answers without the envelope.
    api.calls.length = 0
    await publish.bind(OTHER)
    expect(records.get(OTHER)?.account.id).toBe('u1')
    expect(await publish.status(ACCOUNT)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } })
    for (const line of logs) { expect(line).not.toContain(TICKET); expect(line).not.toContain(TOKEN) }
  })

  test('bind fails honestly: a gone Polo session is host_auth_failed, every other failure is publish_bind_failed, and nothing is stored or retried', async () => {
    const scenarios: Array<{ issuer: () => Promise<unknown>; router?: Router; code: PoloErrorCode; detail: string }> = [
      { issuer: async () => ({ ok: false, reason: 'session_unavailable' }), code: 'host_auth_failed', detail: 'session' },
      { issuer: async () => ({ ok: false, reason: 'failed', errorCode: 'FORBIDDEN' }), code: 'publish_bind_failed', detail: 'ticket: FORBIDDEN' },
      { issuer: async () => { throw new Error('Admin URL is not configured') }, code: 'publish_bind_failed', detail: 'ticket: LOCAL_ERROR' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), router: () => ({ status: 401, body: { success: false, error_code: 'UNAUTHORIZED', message: 'secret ticket detail' } }), code: 'publish_bind_failed', detail: 'HTTP 401 UNAUTHORIZED' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), router: () => ({ status: 503, body: { error: 'SERVICE_UNAVAILABLE' } }), code: 'publish_bind_failed', detail: 'HTTP 503 SERVICE_UNAVAILABLE' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), router: () => { throw new TypeError('fetch failed') }, code: 'publish_bind_failed', detail: 'NETWORK' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), router: () => ({ body: 'not json' }), code: 'publish_bind_failed', detail: 'malformed' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), router: () => ({ body: { success: true, data: { token: 'not-an-airdrop-token', user: { id: 'u1' } } } }), code: 'publish_bind_failed', detail: 'malformed' },
      { issuer: async () => ({ ok: true, ticket: TICKET }), router: () => ({ body: { success: true, data: { token: TOKEN } } }), code: 'publish_bind_failed', detail: 'malformed' },
      { issuer: async () => ({ ok: true, ticket: '' }), code: 'publish_bind_failed', detail: 'empty' },
    ]
    for (const [index, scenario] of scenarios.entries()) {
      const api = airdrop(scenario.router ?? (() => ({ status: 500 })))
      const { store, records } = tokenStore()
      let asked = 0
      const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: store, ticketIssuer: async () => { asked++; return scenario.issuer() as never }, fetch: api.fetch })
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
    const api = airdrop(exchangeOk)
    const { store, state } = tokenStore()
    state.failSet = true
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: store, ticketIssuer: async () => ({ ok: true, ticket: TICKET }), fetch: api.fetch })
    expect((await failure(publish.bind(ACCOUNT))).code).toBe('publish_unavailable')
    state.failSet = false; state.failGet = true
    expect((await failure(publish.status(ACCOUNT))).code).toBe('publish_unavailable')
  })

  test('bindWithToken validates the shape without a request, verifies the token with GET /api/me, and stores it', async () => {
    const api = airdrop(() => ({ body: ME }))
    const { store, records } = tokenStore()
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: store, ticketIssuer: async () => { throw new Error('must not issue a ticket') }, fetch: api.fetch })
    for (const bad of ['', 'airdrop_', 'airdrop_' + 'a'.repeat(31), 'airdrop_' + 'a'.repeat(33), 'airdrop_' + 'A'.repeat(32), 'airdrop_' + 'g'.repeat(32), ` ${TOKEN}`, `${TOKEN}\n`, 42, null, undefined]) {
      expect((await failure(publish.bindWithToken(ACCOUNT, bad))).code).toBe('publish_invalid_input')
    }
    expect(api.calls).toHaveLength(0)
    expect(await publish.bindWithToken(ACCOUNT, TOKEN)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } })
    expect(api.calls.map(method)).toEqual(['GET /api/me'])
    expect(api.calls[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(records.get(ACCOUNT)).toEqual({ token: TOKEN, account: { id: 'u1', name: 'Maker' } })
    // A bare /api/me body is accepted too.
    api.calls.length = 0
    await publish.bindWithToken(OTHER, OTHER_TOKEN)
    expect(records.get(OTHER)?.account).toEqual({ id: 'u1', name: 'Maker' })
  })

  test('bindWithToken rejects a token AirDrop refuses, and never forwards an email or phone number to the App', async () => {
    let answer: Router = () => ({ status: 401, body: { success: false, error_code: 'UNAUTHORIZED', message: '登录凭证无效或已过期。' } })
    const api = airdrop(call => answer(call))
    const { store, records } = tokenStore()
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: api.fetch })
    const denied = await failure(publish.bindWithToken(ACCOUNT, TOKEN))
    expect(denied.code).toBe('publish_bind_failed')
    expect(denied.message).toContain('HTTP 401 UNAUTHORIZED')
    expect(api.calls).toHaveLength(1)
    expect(records.size).toBe(0)
    answer = () => ({ body: { success: true, data: { user: { id: 'u9', name: null, email: 'phone_13800000000@phone.placeholder' } } } })
    const anonymous = await publish.bindWithToken(ACCOUNT, TOKEN)
    expect(anonymous).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u9', name: 'AirDrop user' } })
    expect(JSON.stringify(anonymous)).not.toContain('13800000000')
    expect(JSON.stringify(anonymous)).not.toContain('phone.placeholder')
    answer = () => ({ body: { success: true, data: { user: { email: 'x@example.com' } } } })
    expect((await failure(publish.bindWithToken(OTHER, OTHER_TOKEN))).code).toBe('publish_bind_failed')
  })
})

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
const deflate = async (data: Uint8Array) => new Uint8Array((await import('node:zlib')).deflateRawSync(data, { level: 9 }))
const FIXED_DATE = () => new Date(2026, 10, 30, 12, 0, 0)
const START = { projectId: 'p1', versionId: 'v1', uploadId: 'up-1', chunkSize: PUBLISH_UPLOAD_CHUNK_BYTES, totalChunks: 1, chunkUrls: [] }
const COMPLETE = { projectId: 'p1', versionId: 'v1', projectUrl: 'https://airdrop.example/p/abc123', slug: 'abc123' }
function uploadRouter(options: { start?: unknown; complete?: unknown; chunkStatus?: number } = {}): Router {
  return call => {
    if (call.path === '/api/projects/upload/start') return options.start === undefined ? { body: START } : { status: 500, body: options.start }
    if (call.path === '/api/projects/upload/complete') return { body: COMPLETE }
    if (call.path.endsWith('/upload/chunk')) return options.chunkStatus ? { status: options.chunkStatus, body: { error: 'UPLOAD_EXPIRED', message: 'chunk detail' } } : { body: { chunkNumber: 1, etag: 'e', progress: {} } }
    return { status: 404, body: { success: false, error_code: 'NOT_FOUND', message: 'x' } }
  }
}
const FILES = [{ path: 'index.html', content: '<!doctype html><title>你好 😀</title>' }, { path: 'assets/app.js', content: 'console.log("hi")\n'.repeat(300) }, { path: 'README', content: '' }]
const reassembled = (calls: Call[]) => {
  const chunks = calls.filter(call => call.path.endsWith('/upload/chunk')).sort((a, b) => Number(a.query.get('chunkNumber')) - Number(b.query.get('chunkNumber')))
  const total = chunks.reduce((sum, call) => sum + call.body.byteLength, 0)
  const joined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { joined.set(chunk.body, offset); offset += chunk.body.byteLength }
  return joined
}

describe('app-sdk-publish: deploy, visibility and forget', () => {
  test('deploying a new project uploads a valid in-memory ZIP through the CLI pipeline and returns an absolute public URL', async () => {
    const api = airdrop(uploadRouter())
    const logs: string[] = []
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: api.fetch, deflate, now: FIXED_DATE, log: line => logs.push(line) })
    const result = await publish.deploy(ACCOUNT, { name: 'My game 你好', files: FILES })
    expect(result).toEqual({ provider: 'airdrop', projectId: 'p1', slug: 'abc123', url: 'https://airdrop.example/p/abc123', version: 1, isPublic: true })
    expect(api.calls.map(method)).toEqual(['POST /api/projects/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/upload/complete'])
    for (const call of api.calls) {
      expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`)
      expect(call.redirect).toBe('error')
    }
    const archive = reassembled(api.calls)
    expect(json(api.calls[0]!)).toEqual({ filename: 'polo-deploy.zip', fileSize: archive.byteLength, fileCount: 3, isPrivate: false, name: 'My game 你好' })
    expect(api.calls[1]!.headers['Content-Type']).toBe('application/octet-stream')
    expect(api.calls[1]!.body.byteLength).toBeLessThanOrEqual(PUBLISH_UPLOAD_CHUNK_BYTES)
    expect(json(api.calls[2]!)).toEqual({ uploadId: 'up-1' })
    // The archive is a conforming ZIP with the files at its root.
    const entries = parseZip(archive)
    expect(entries.map(entry => entry.name)).toEqual(['index.html', 'assets/app.js', 'README'])
    expect(entries.map(entry => entry.text)).toEqual(FILES.map(file => file.content))
    expect(entries.map(entry => entry.method)).toEqual([8, 8, 0])
    // The same output is byte-for-byte reproducible for the same input and clock.
    await publish.deploy(ACCOUNT, { name: 'My game 你好', files: FILES })
    expect(reassembled(api.calls.slice(3)).slice(0)).toEqual(archive)
    // AirDrop extracts uploads with yauzl (the library its server uses): it must read the same archive.
    const extracted = await new Promise<Array<{ name: string; text: string }>>((resolve, reject) => {
      fromBuffer(Buffer.from(archive), { lazyEntries: true }, (error, zipFile) => {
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
    expect(extracted).toEqual(FILES.map(file => ({ name: file.path, text: file.content })))
    for (const line of logs) { expect(line).not.toContain(TOKEN); expect(line).toContain('-> 200') }
  })

  test('a large archive is sent in sequential chunks of at most 5 MiB, honouring a smaller server chunk size', async () => {
    const files = [{ path: 'big.bin', content: '0'.repeat(6 * 1024 * 1024) }]
    expect(Buffer.byteLength(files[0]!.content)).toBeGreaterThan(5 * 1024 * 1024)
    const api = airdrop(uploadRouter())
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: api.fetch })
    // No deflation: the stored archive is larger than one chunk.
    await publish.deploy(ACCOUNT, { name: 'Big', files })
    const chunks = api.calls.filter(call => call.path.endsWith('/upload/chunk'))
    expect(chunks.map(call => Number(call.query.get('chunkNumber')))).toEqual([1, 2])
    expect(chunks[0]!.body.byteLength).toBe(PUBLISH_UPLOAD_CHUNK_BYTES)
    expect(reassembled(api.calls).byteLength).toBeGreaterThan(PUBLISH_UPLOAD_CHUNK_BYTES)
    expect(parseZip(reassembled(api.calls))[0]).toMatchObject({ name: 'big.bin', method: 0, size: 6 * 1024 * 1024 })
    // The server announces a smaller chunk size: it is honoured, never exceeded.
    const small = airdrop(call => call.path === '/api/projects/upload/start' ? { body: { ...START, chunkSize: 512 } } : uploadRouter()(call))
    const bySmall = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: small.fetch })
    await bySmall.deploy(ACCOUNT, { name: 'Small', files: FILES })
    const smallChunks = small.calls.filter(call => call.path.endsWith('/upload/chunk'))
    expect(smallChunks.length).toBeGreaterThan(1)
    expect(smallChunks.every(call => call.body.byteLength <= 512)).toBe(true)
    expect(smallChunks.map(call => call.method)).toEqual(smallChunks.map(() => 'PUT'))
    parseZip(reassembled(small.calls))
    // An oversized or missing server chunk size falls back to 5 MiB.
    api.calls.length = 0
    const odd = airdrop(call => call.path === '/api/projects/upload/start' ? { body: { ...START, chunkSize: 50_000_000 } } : uploadRouter()(call))
    const byOdd = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: odd.fetch })
    await byOdd.deploy(ACCOUNT, { name: 'Odd', files: FILES })
    expect(odd.calls.filter(call => call.path.endsWith('/upload/chunk')).every(call => call.body.byteLength <= PUBLISH_UPLOAD_CHUNK_BYTES)).toBe(true)
  })

  test('deploying to an existing project adds a version on top of its current version', async () => {
    const api = airdrop(call => {
      if (call.path === '/api/projects/p1' && call.method === 'GET') return { body: { success: true, data: { id: 'p1', name: 'My game', slug: 'abc123', isPrivate: true, currentVersionId: 'v3' } } }
      if (call.path === '/api/projects/p1/versions/deploy-code') return { status: 201, body: { success: true, data: { version_id: 'v4', version_number: 4, project_url: '/p/abc123', status: 'success' } } }
      return { status: 404, body: { success: false, error_code: 'NOT_FOUND', message: 'x' } }
    })
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: api.fetch, deflate })
    const result = await publish.deploy(ACCOUNT, { name: 'ignored for updates', files: [...FILES, { path: 'index.html', content: '<h1>last wins</h1>' }], projectId: 'p1' })
    expect(result).toEqual({ provider: 'airdrop', projectId: 'p1', slug: 'abc123', url: 'https://airdrop.example/p/abc123', version: 4, isPublic: false })
    expect(api.calls.map(method)).toEqual(['GET /api/projects/p1', 'POST /api/projects/p1/versions/deploy-code'])
    expect(json(api.calls[1]!)).toEqual({ files: { 'index.html': '<h1>last wins</h1>', 'assets/app.js': FILES[1]!.content, README: '' }, base_version_id: 'v3' })
    // The camelCase spelling of the URL is accepted as well.
    api.calls.length = 0
    const camel = airdrop(call => call.path.endsWith('/versions/deploy-code') ? { body: { project_url: '/p/abc123', version_number: 5 } } : { body: { slug: 'abc123', isPrivate: false, currentVersionId: 'v4' } })
    const next = new AppSdkPublish({ baseUrl: 'https://airdrop.example/', tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: camel.fetch })
    expect(await next.deploy(ACCOUNT, { name: 'x', files: FILES, projectId: 'p1' })).toEqual({ provider: 'airdrop', projectId: 'p1', slug: 'abc123', url: 'https://airdrop.example/p/abc123', version: 5, isPublic: true })
    // A project without a current version cannot receive an incremental version.
    const empty = airdrop(() => ({ body: { success: true, data: { slug: 'abc123', isPrivate: false, currentVersionId: null } } }))
    const stale = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: empty.fetch })
    expect((await failure(stale.deploy(ACCOUNT, { name: 'x', files: FILES, projectId: 'p1' }))).message).toContain('no current version')
    expect(empty.calls).toHaveLength(1)
  })

  test('setVisibility PATCHes is_private with the opposite value and reports what the server confirms', async () => {
    const api = airdrop(call => call.path === '/api/projects/p1' && call.method === 'PATCH' ? { body: { success: true, data: { id: 'p1', name: 'My game', slug: 'abc123', isPrivate: false } } } : { status: 500 })
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: api.fetch })
    expect(await publish.setVisibility(ACCOUNT, 'p1', true)).toEqual({ provider: 'airdrop', projectId: 'p1', isPublic: true })
    expect(api.calls.map(method)).toEqual(['PATCH /api/projects/p1'])
    expect(json(api.calls[0]!)).toEqual({ is_private: false })
    api.calls.length = 0
    await publish.setVisibility(ACCOUNT, 'p1', false)
    expect(json(api.calls[0]!)).toEqual({ is_private: true })
  })

  test('forget drops the local binding and revokes the AirDrop-side token when its record id is known', async () => {
    const api = airdrop(() => ({ body: { success: true, data: { success: true } } }))
    const tokenId = '33333333-3333-4333-8333-333333333333'
    const { store, records, state } = tokenStore({ [ACCOUNT]: { token: TOKEN, tokenId, account: { id: 'u1', name: 'Maker' } }, [OTHER]: bound({ id: 'u2', name: 'Other' }) })
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: api.fetch })
    expect(await publish.forget(ACCOUNT)).toEqual({ bound: false })
    expect(records.has(ACCOUNT)).toBe(false)
    expect(records.has(OTHER)).toBe(true)
    expect(state.deleted).toEqual([ACCOUNT])
    expect(api.calls.map(method)).toEqual([`DELETE /api/user/tokens/${tokenId}`])
    expect(api.calls[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    // Without a record id the token is only dropped locally.
    expect(await publish.forget(OTHER)).toEqual({ bound: false })
    expect(api.calls).toHaveLength(1)
    expect(await publish.forget(ACCOUNT)).toEqual({ bound: false })
    expect(api.calls).toHaveLength(1)
    // A failed remote revoke never blocks the local result; a failed local delete is unavailable.
    api.calls.length = 0
    await store.set(ACCOUNT, { token: TOKEN, tokenId, account: { id: 'u1', name: 'Maker' } })
    const broken = airdrop(() => ({ status: 500 }))
    const unreachable = new AppSdkPublish({ baseUrl: BASE, tokenStore: store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: broken.fetch })
    expect(await unreachable.forget(ACCOUNT)).toEqual({ bound: false })
    expect(broken.calls).toHaveLength(1)
    await store.set(OTHER, bound({ id: 'u2', name: 'Other' }))
    state.failDelete = true
    expect((await failure(publish.forget(OTHER))).code).toBe('publish_unavailable')
    // The binding is still reported: a delete that could not be confirmed is not "forgotten".
    expect(await publish.status(OTHER)).toEqual({ bound: true, provider: 'airdrop', account: { id: 'u2', name: 'Other' } })
  })

  test('an unbound account, an invalid input or an unusable store never reaches AirDrop', async () => {
    const api = airdrop(() => ({ status: 500 }))
    const { store, state } = tokenStore({ [OTHER]: bound() })
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: api.fetch })
    const input = { name: 'Game', files: FILES }
    expect((await failure(publish.deploy(ACCOUNT, input))).code).toBe('publish_unbound')
    expect((await failure(publish.setVisibility(ACCOUNT, 'p1', true))).code).toBe('publish_unbound')
    // The binding of another account is never used for this one.
    expect((await failure(publish.deploy(ACCOUNT, { ...input, projectId: 'p1' }))).code).toBe('publish_unbound')
    expect(api.calls).toHaveLength(0)
    for (const bad of [null, 'x', {}, { name: '', files: FILES }, { name: 'x'.repeat(201), files: FILES }, { name: 'ok', files: [] }, { ...input, url: 'https://evil.example' },
      { ...input, files: [{ path: '../x', content: 'y' }] }, { ...input, files: [{ path: 'index.html', content: 'bad \ud800' }] }, { ...input, files: Array.from({ length: 201 }, () => ({ path: 'a', content: 'b' })) }]) {
      expect((await failure(publish.deploy(OTHER, bad as never))).code).toBe('publish_invalid_input')
    }
    // A project id is an opaque id: it may not alter the request target.
    for (const projectId of ['..', '../p1', 'a/b', 'p1?x=1', 'p1#f', 'p1%2f', ' p1', 'p1\n', 'p'.repeat(201)]) {
      expect((await failure(publish.deploy(OTHER, { ...input, projectId }))).code).toBe('publish_invalid_input')
      expect((await failure(publish.setVisibility(OTHER, projectId, true))).code).toBe('publish_invalid_input')
    }
    for (const args of [['', true], ['p1', 'true'], ['p1', 1], [42, true]] as Array<[unknown, unknown]>) {
      expect((await failure(publish.setVisibility(OTHER, args[0] as string, args[1] as boolean))).code).toBe('publish_invalid_input')
    }
    expect(api.calls).toHaveLength(0)
    state.failGet = true
    expect((await failure(publish.deploy(OTHER, input))).code).toBe('publish_unavailable')
    const noFetch = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: true, ticket: TICKET }) })
    expect((await failure(noFetch.deploy(ACCOUNT, input))).code).toBe('publish_unavailable')
    expect((await failure(noFetch.bind(ACCOUNT))).code).toBe('publish_unavailable')
    const badOrigin = new AppSdkPublish({ baseUrl: 'file:///etc/passwd', tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: true, ticket: TICKET }), fetch: api.fetch })
    expect((await failure(badOrigin.bindWithToken(ACCOUNT, TOKEN))).code).toBe('publish_unavailable')
  })
})

describe('app-sdk-publish: failures, retries and secrecy', () => {
  test('AirDrop failures surface as publish_failed with the upstream status and code, are never retried, and abort the upload once', async () => {
    const cases: Array<{ router: Router; calls: string[]; detail: string }> = [
      { router: uploadRouter({ start: { error: 'FILE_TOO_LARGE' } }), calls: ['POST /api/projects/upload/start'], detail: 'HTTP 500 FILE_TOO_LARGE' },
      { router: () => ({ status: 413, body: { error: 'FILE_TOO_LARGE', message: '上传文件不能超过 50MB' } }), calls: ['POST /api/projects/upload/start'], detail: 'HTTP 413 FILE_TOO_LARGE' },
      { router: () => ({ status: 401, body: { error: 'UNAUTHORIZED' } }), calls: ['POST /api/projects/upload/start'], detail: 'HTTP 401 UNAUTHORIZED' },
      { router: () => ({ status: 403, body: { success: false, error_code: 'FORBIDDEN', message: 'no' } }), calls: ['POST /api/projects/upload/start'], detail: 'HTTP 403 FORBIDDEN' },
      { router: call => call.path.endsWith('/upload/chunk') ? { status: 400, body: { error: 'VALIDATION_ERROR', message: 'private detail' } } : uploadRouter()(call), calls: ['POST /api/projects/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/p1/upload/abort'], detail: 'HTTP 400 VALIDATION_ERROR' },
      { router: uploadRouter({ chunkStatus: 502 }), calls: ['POST /api/projects/upload/start', 'PUT /api/projects/p1/upload/chunk?uploadId=up-1&chunkNumber=1', 'POST /api/projects/p1/upload/abort'], detail: 'HTTP 502 UPLOAD_EXPIRED' },
      { router: () => { throw new TypeError('fetch failed') }, calls: ['POST /api/projects/upload/start'], detail: 'NETWORK' },
    ]
    for (const scenario of cases) {
      const api = airdrop(scenario.router)
      const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: api.fetch, deflate })
      const error = await failure(publish.deploy(ACCOUNT, { name: 'Game', files: FILES }))
      expect(error.code).toBe('publish_failed')
      expect(error.message).toContain(scenario.detail)
      expect(error.message).not.toContain('private detail')
      expect(error.message.length).toBeLessThan(120)
      expect(api.calls.map(method)).toEqual(scenario.calls)
      const abort = api.calls.find(call => call.path.endsWith('/upload/abort'))
      if (abort) expect(json(abort)).toEqual({ uploadId: 'up-1' })
    }
    // A failed update or visibility change makes exactly one request.
    const update = airdrop(call => call.path.endsWith('/versions/deploy-code') ? { status: 400, body: { success: false, error_code: 'VALIDATION_ERROR', message: 'File a contains potentially unsafe code' } } : { body: { slug: 'abc123', isPrivate: false, currentVersionId: 'v3' } })
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: update.fetch, deflate })
    const error = await failure(publish.deploy(ACCOUNT, { name: 'Game', files: FILES, projectId: 'p1' }))
    expect(error.code).toBe('publish_failed')
    expect(error.message).toContain('HTTP 400 VALIDATION_ERROR')
    expect(update.calls.map(method)).toEqual(['GET /api/projects/p1', 'POST /api/projects/p1/versions/deploy-code'])
    const patch = airdrop(() => ({ status: 404, body: { success: false, error_code: 'NOT_FOUND', message: 'Project not found' } }))
    const hidden = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: patch.fetch })
    expect((await failure(hidden.setVisibility(ACCOUNT, 'missing', true))).message).toContain('HTTP 404 NOT_FOUND')
    expect(patch.calls).toHaveLength(1)
  })

  test('a request that exceeds the time budget fails once with TIMEOUT', async () => {
    const api = airdrop(call => new Promise((_, reject) => { call.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }) }))
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: api.fetch, timeoutMs: 20 })
    const error = await failure(publish.setVisibility(ACCOUNT, 'p1', true))
    expect(error.code).toBe('publish_failed')
    expect(error.message).toContain('TIMEOUT')
    expect(api.calls).toHaveLength(1)
  })

  test('the token and ticket never appear in returned data, error messages or logs', async () => {
    const api = airdrop(call => {
      if (call.path === EXCHANGE) return exchangeOk(call)
      if (call.path === '/api/me') return { body: ME }
      return uploadRouter({ chunkStatus: 500 })(call)
    })
    const logs: string[] = []
    const { store } = tokenStore()
    const publish = new AppSdkPublish({ baseUrl: BASE, tokenStore: store, ticketIssuer: async () => ({ ok: true, ticket: TICKET }), fetch: api.fetch, deflate, log: line => logs.push(line) })
    const dumped: string[] = []
    const record = async (call: Promise<unknown>) => { try { const value = await call; dumped.push(JSON.stringify(value)) } catch (error) { dumped.push(String((error as Error).message)); dumped.push(String((error as Error).stack)) } }
    await record(publish.bind(ACCOUNT))
    await record(publish.status(ACCOUNT))
    await record(publish.bindWithToken(ACCOUNT, OTHER_TOKEN))
    await record(publish.deploy(ACCOUNT, { name: 'Game', files: FILES }))
    await record(publish.deploy(ACCOUNT, { name: 'Game', files: FILES, projectId: 'p1' }))
    await record(publish.setVisibility(ACCOUNT, 'p1', true))
    await record(publish.forget(ACCOUNT))
    await record(publish.bindWithToken(ACCOUNT, 'airdrop_' + 'f'.repeat(32)))
    expect(dumped.join('\n')).not.toContain(TOKEN)
    expect(dumped.join('\n')).not.toContain(OTHER_TOKEN)
    expect(dumped.join('\n')).not.toContain(TICKET)
    expect(dumped.join('\n')).not.toContain('maker@example.com')
    expect(logs.join('\n')).not.toContain(TOKEN)
    expect(logs.join('\n')).not.toContain(OTHER_TOKEN)
    expect(logs.join('\n')).not.toContain(TICKET)
    expect(logs.length).toBeGreaterThan(5)
    // The token is sent to AirDrop only, as a Bearer header.
    for (const call of api.calls) {
      expect(call.url.startsWith(BASE)).toBe(true)
      expect(call.url).not.toContain(TOKEN)
      expect(call.url).not.toContain(TICKET)
      if (call.path !== EXCHANGE) expect(call.headers.Authorization).toMatch(/^Bearer airdrop_[0-9a-f]{32}$/)
    }
  })

  test('the API origin defaults to production, is overridden by POLO_AIRDROP_API_URL, and resolves relative project URLs', async () => {
    expect(AIRDROP_DEFAULT_BASE_URL).toBe('https://airdrop.z-h-ai.com')
    const previous = process.env.POLO_AIRDROP_API_URL
    delete process.env.POLO_AIRDROP_API_URL
    // An update whose answer carries the relative `/p/<slug>` form.
    const via = async () => {
      const api = airdrop(call => call.method === 'GET' ? { body: { slug: 'x', isPrivate: true, currentVersionId: 'v1' } } : { body: { project_url: '/p/x', version_number: 2 } })
      const publish = new AppSdkPublish({ tokenStore: tokenStore({ [ACCOUNT]: bound() }).store, ticketIssuer: async () => ({ ok: false, reason: 'session_unavailable' }), fetch: api.fetch })
      return { result: await publish.deploy(ACCOUNT, { name: 'Game', files: FILES, projectId: 'p1' }), requested: api.calls[0]!.url }
    }
    try {
      expect(await via()).toEqual({
        result: { provider: 'airdrop', projectId: 'p1', slug: 'x', url: 'https://airdrop.z-h-ai.com/p/x', version: 2, isPublic: false },
        requested: 'https://airdrop.z-h-ai.com/api/projects/p1',
      })
      // A trailing slash on the override is tolerated.
      process.env.POLO_AIRDROP_API_URL = 'http://127.0.0.1:4555/'
      expect(await via()).toEqual({
        result: { provider: 'airdrop', projectId: 'p1', slug: 'x', url: 'http://127.0.0.1:4555/p/x', version: 2, isPublic: false },
        requested: 'http://127.0.0.1:4555/api/projects/p1',
      })
    } finally {
      if (previous === undefined) delete process.env.POLO_AIRDROP_API_URL; else process.env.POLO_AIRDROP_API_URL = previous
    }
  })

  test('the ZIP writer itself: CRC-32 reference value, UTF-8 names and deterministic output', async () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926)
    const entries: ZipEntryInput[] = [{ name: 'index.html', data: new TextEncoder().encode('<h1>标题</h1>') }, { name: 'empty', data: new Uint8Array(0) }, { name: '随机.bin', data: new Uint8Array(256).map((_, i) => i) }]
    const { buildZip } = await import('../app-sdk-zip')
    const first = await buildZip(entries, { deflate, now: FIXED_DATE }), second = await buildZip(entries, { deflate, now: FIXED_DATE })
    expect(first).toEqual(second)
    const parsed = parseZip(first)
    expect(parsed.map(entry => entry.name)).toEqual(['index.html', 'empty', '随机.bin'])
    expect(parsed[0]!.text).toBe('<h1>标题</h1>')
    expect(parsed[1]).toMatchObject({ method: 0, size: 0 })
    expect(parsed[2]).toMatchObject({ method: 0, size: 256 })
    const stored = await buildZip(entries, { now: FIXED_DATE })
    expect(parseZip(stored).map(entry => entry.method)).toEqual([0, 0, 0])
  })
})

afterEach(() => { delete process.env.POLO_AIRDROP_API_URL })
