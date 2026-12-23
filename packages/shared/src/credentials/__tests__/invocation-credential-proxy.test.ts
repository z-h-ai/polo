import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  disableDiagLog,
  enableDiagLog,
  flushCoalescedDiagEvents,
  getDiagCoalesceStatsForTests,
  resetDiagCoalesceStateForTests,
} from '../../diagnostics/diag-log.ts'
import {
  startInvocationCredentialProxy,
  type InvocationCredentialProxy,
} from '../invocation-credential-proxy.ts'

const proxies: InvocationCredentialProxy[] = []
const servers: Server[] = []
const diagTempDirs: string[] = []

afterEach(async () => {
  // A test that enabled the diag log must not leak it into the next one.
  disableDiagLog()
  resetDiagCoalesceStateForTests()
  await Promise.all(proxies.splice(0).map(proxy => proxy.close()))
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
  for (const dir of diagTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function startUpstream(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('upstream did not bind')
  return `http://127.0.0.1:${address.port}/v1`
}

async function requestProxy(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string; headers: IncomingMessage['headers'] }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { headers }, response => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(Buffer.from(chunk)))
      response.once('end', () => resolve({
        status: response.statusCode || 0,
        body: Buffer.concat(chunks).toString('utf-8'),
        headers: response.headers,
      }))
    })
    request.once('error', reject)
    request.end()
  })
}

/** Enable the diag writer against a throwaway temp file (never ~/.polo-ai). */
function enableTempDiagLog(): string {
  const dir = mkdtempSync(join(tmpdir(), 'polo-cred-proxy-diag-'))
  diagTempDirs.push(dir)
  const filePath = join(dir, 'diag.log')
  enableDiagLog({ filePath, maxFileBytes: 1024 * 1024 })
  return filePath
}

function readDiagLines(filePath: string): Array<Record<string, unknown>> {
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('invocation credential proxy', () => {
  it('keeps the real credential in the runtime and injects it upstream', async () => {
    const realSecret = 'sk-real-runtime-only-secret'
    let upstreamAuthorization = ''
    let upstreamPath = ''
    const upstream = await startUpstream((request, response) => {
      upstreamAuthorization = String(request.headers.authorization || '')
      upstreamPath = request.url || ''
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: first\n\n')
      response.end('data: done\n\n')
    })
    const proxy = await startInvocationCredentialProxy({
      upstreamBaseUrl: upstream,
      headers: { Authorization: `Bearer ${realSecret}` },
      credentialHeaders: [{ name: 'x-api-key', format: 'raw' }],
    })
    proxies.push(proxy)

    expect(proxy.capability).not.toContain(realSecret)
    const response = await requestProxy(
      `${proxy.url}/messages?stream=true`,
      { 'x-api-key': proxy.capability },
    )

    expect(response.status).toBe(200)
    expect(response.body).toBe('data: first\n\ndata: done\n\n')
    expect(upstreamAuthorization).toBe(`Bearer ${realSecret}`)
    expect(upstreamPath).toBe('/v1/messages?stream=true')
  })

  it('rejects callers without the opaque capability', async () => {
    const upstream = await startUpstream((_request, response) => response.end('unexpected'))
    const proxy = await startInvocationCredentialProxy({
      upstreamBaseUrl: upstream,
      credential: 'real-secret',
      credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
    })
    proxies.push(proxy)

    const response = await requestProxy(`${proxy.url}/messages`)
    expect(response.status).toBe(401)
  })

  it('replaces provider-selected credential headers without exposing the secret', async () => {
    let upstreamKey = ''
    const upstream = await startUpstream((request, response) => {
      upstreamKey = String(request.headers['x-goog-api-key'] || '')
      response.end('ok')
    })
    const proxy = await startInvocationCredentialProxy({
      upstreamBaseUrl: upstream,
      credential: 'google-real-secret',
      credentialHeaders: [{ name: 'x-goog-api-key', format: 'raw' }],
    })
    proxies.push(proxy)

    const response = await requestProxy(
      `${proxy.url}/models`,
      { 'x-goog-api-key': proxy.capability },
    )
    expect(response.body).toBe('ok')
    expect(upstreamKey).toBe('google-real-secret')
  })

  it('supports provider-shaped opaque capabilities without forwarding them upstream', async () => {
    const shapedCapability = [
      Buffer.from('{"alg":"none"}').toString('base64url'),
      Buffer.from('{"routing_claim":"local-only"}').toString('base64url'),
      crypto.randomUUID().replaceAll('-', ''),
    ].join('.')
    let upstreamAuthorization = ''
    const upstream = await startUpstream((request, response) => {
      upstreamAuthorization = String(request.headers.authorization || '')
      response.end('ok')
    })
    const proxy = await startInvocationCredentialProxy({
      upstreamBaseUrl: upstream,
      credential: 'real-provider-token',
      credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
    }, {
      capability: shapedCapability,
    })
    proxies.push(proxy)

    const response = await requestProxy(`${proxy.url}/models`, {
      Authorization: `Bearer ${shapedCapability}`,
    })
    expect(response.status).toBe(200)
    expect(upstreamAuthorization).toBe('Bearer real-provider-token')
    expect(upstreamAuthorization).not.toContain(shapedCapability)
  })

  it('rejects capability substrings outside the dedicated exact credential header', async () => {
    let upstreamRequests = 0
    const upstream = await startUpstream((_request, response) => {
      upstreamRequests++
      response.end('unexpected')
    })
    const proxy = await startInvocationCredentialProxy({
      upstreamBaseUrl: upstream,
      credential: 'real-secret',
      credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
    })
    proxies.push(proxy)

    const invalidHeaders: Array<Record<string, string>> = [
      { 'x-echo': proxy.capability },
      { authorization: `prefix-${proxy.capability}` },
      { authorization: `Bearer ${proxy.capability}-suffix` },
    ]
    for (const headers of invalidHeaders) {
      const response = await requestProxy(`${proxy.url}/models`, headers)
      expect(response.status).toBe(401)
    }
    expect(upstreamRequests).toBe(0)
  })

  it('never substitutes credentials in unrelated headers', async () => {
    let upstreamEcho = ''
    const upstream = await startUpstream((request, response) => {
      upstreamEcho = String(request.headers['x-echo'] || '')
      response.end('ok')
    })
    const proxy = await startInvocationCredentialProxy({
      upstreamBaseUrl: upstream,
      credential: 'real-provider-secret',
      credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
    })
    proxies.push(proxy)

    const response = await requestProxy(`${proxy.url}/models`, {
      authorization: `Bearer ${proxy.capability}`,
      'x-echo': `opaque-${proxy.capability}-value`,
    })
    expect(response.status).toBe(200)
    expect(upstreamEcho).toBe(`opaque-${proxy.capability}-value`)
    expect(upstreamEcho).not.toContain('real-provider-secret')
  })

  it('redacts reflected credentials across response headers and stream chunks', async () => {
    const apiKey = 'sk-real-reflected-api-key'
    const oauthToken = 'oauth-real-reflected-token'
    const upstream = await startUpstream((_request, response) => {
      const body = `visible:${apiKey}:${oauthToken}:done`
      response.writeHead(200, {
        authorization: `Bearer ${oauthToken}`,
        'x-reflection': `prefix-${apiKey}-suffix-${oauthToken}`,
        'content-length': String(Buffer.byteLength(body)),
      })
      response.write(`visible:${apiKey.slice(0, 9)}`)
      response.write(apiKey.slice(9))
      response.write(`:${oauthToken.slice(0, 11)}`)
      response.end(`${oauthToken.slice(11)}:done`)
    })
    const proxy = await startInvocationCredentialProxy({
      upstreamBaseUrl: upstream,
      headers: {
        'x-api-key': apiKey,
        authorization: `Bearer ${oauthToken}`,
      },
      credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
    })
    proxies.push(proxy)

    const response = await requestProxy(`${proxy.url}/messages`, {
      authorization: `Bearer ${proxy.capability}`,
    })
    const visibleSurface = JSON.stringify(response)
    expect(response.status).toBe(200)
    expect(response.body).toContain('[REDACTED]')
    expect(response.headers.authorization).toBeUndefined()
    expect(response.headers['content-length']).toBeUndefined()
    expect(visibleSurface).not.toContain(apiKey)
    expect(visibleSurface).not.toContain(oauthToken)
    expect(visibleSurface).not.toContain('Bearer oauth-real')
  })

  it('fails closed on encoded responses that cannot be inspected for credential reflection', async () => {
    const realSecret = 'encoded-real-secret'
    const upstream = await startUpstream((_request, response) => {
      response.writeHead(200, { 'content-encoding': 'gzip' })
      response.end(realSecret)
    })
    const proxy = await startInvocationCredentialProxy({
      upstreamBaseUrl: upstream,
      credential: realSecret,
      credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
    })
    proxies.push(proxy)
    const filePath = enableTempDiagLog()
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await requestProxy(`${proxy.url}/models`, {
        authorization: `Bearer ${proxy.capability}`,
      })
      expect(response.status).toBe(502)
      expect(JSON.stringify(response)).not.toContain(realSecret)
      // POO-288: the silent 502 is observed like every other local rejection —
      // one console line plus a diag record, both with the fixed reason (the
      // upstream body is by definition unreadable here).
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(String(errorSpy.mock.calls[0]![0])).toBe('[credential-proxy] request failed (HTTP 502): rejected encoded upstream response')
      const [line] = readDiagLines(filePath)
      expect(line).toMatchObject({ event: 'credential_proxy_rejected', status: 502, reason: 'rejected encoded upstream response' })
    } finally { errorSpy.mockRestore() }
  })
})

describe('POO-288: rejection tracing without request content', () => {
  const correlation = { header: 'X-Polo-Request-Id' as const, nonce: 'c'.repeat(32) }

  /** Managed-gate proxy whose upstream is never supposed to be contacted. */
  async function startManagedFixture(
    billing: Record<string, unknown>,
    extraOptions: Record<string, unknown> = {},
  ): Promise<{ proxy: InvocationCredentialProxy; upstreamContacts: () => number }> {
    let contacts = 0
    const upstream = await startUpstream((_request, response) => {
      contacts++
      response.end('unexpected')
    })
    const proxy = await startInvocationCredentialProxy(
      {
        upstreamBaseUrl: upstream,
        credential: 'managed-real-secret',
        credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
      },
      {
        managedPolicy: { allowedModels: ['allowed-model'] },
        billing: billing as any,
        ...extraOptions,
      },
    )
    return { proxy, upstreamContacts: () => contacts }
  }

  async function postBody(
    url: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const request = httpRequest(url, { method: 'POST', headers }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(Buffer.from(chunk)))
        response.once('end', () => resolve({
          status: response.statusCode || 0,
          body: Buffer.concat(chunks).toString('utf-8'),
        }))
      })
      request.once('error', reject)
      request.end(body)
    })
  }

  const authHeaders = (proxy: InvocationCredentialProxy): Record<string, string> => ({
    authorization: `Bearer ${proxy.capability}`,
    'content-type': 'application/json',
  })

  it('logs exactly one safe line when a managed request is genuinely refused', async () => {
    let admissions = 0
    const { proxy, upstreamContacts } = await startManagedFixture({
      async beforeSend() { admissions++; throw new Error('unexpected admission') },
    })
    proxies.push(proxy)
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await postBody(
        `${proxy.url}/v1/chat/completions`,
        authHeaders(proxy),
        JSON.stringify({
          model: 'allowed-model',
          messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/private.png' } }] }],
        }),
      )
      expect(response.status).toBe(502)
      expect(response.body).not.toContain('example.invalid')
      expect(admissions).toBe(0)
      expect(upstreamContacts()).toBe(0)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const logged = String(errorSpy.mock.calls[0]![0])
      expect(logged.startsWith('[credential-proxy] request failed (HTTP 502):')).toBe(true)
      expect(logged).toContain('Managed reservation requires bounded text input')
    } finally { errorSpy.mockRestore() }
  })

  it('stays silent when the client aborts before a response is sent', async () => {
    let gateChecks = 0
    const { proxy, upstreamContacts } = await startManagedFixture(
      {
        async beforeSend() { throw new Error('unexpected admission') },
      },
      { assertExecutionCurrent: () => { gateChecks++ } },
    )
    proxies.push(proxy)
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      // Abort mid-upload, like a real quick-decision timeout: the managed gate
      // starts reading the body and the transport dies before any response.
      const abortController = new AbortController()
      let slices = 0
      const slowBody = new ReadableStream({
        async pull(controller) {
          await new Promise(resolve => setTimeout(resolve, 5))
          if (++slices > 32) { controller.close(); return }
          controller.enqueue(Buffer.from('x'.repeat(64 * 1024)))
        },
      })
      const upload = fetch(`${proxy.url}/v1/chat/completions`, {
        method: 'POST',
        headers: authHeaders(proxy),
        body: slowBody as any,
        signal: abortController.signal,
      }).catch(() => 'aborted' as const)
      // Bun dispatches the server handler lazily; wait until the managed gate
      // actually saw the request and abort then, instead of guessing a delay:
      // a fixed 50 ms can fire before the handler even starts (racing the
      // test) or after the body already drained (losing the mid-upload abort).
      const deadline = Date.now() + 2000
      while (gateChecks === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
      expect(gateChecks).toBe(1)
      abortController.abort()
      await upload
      await proxy.close()
      expect(upstreamContacts()).toBe(0)
      expect(errorSpy).not.toHaveBeenCalled()
    } finally { errorSpy.mockRestore() }
  })

  it('logs the real HTTP 200 status when an admitted stream breaks after headers were sent', async () => {
    const upstream = await startUpstream((request, response) => {
      request.resume()
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
      setTimeout(() => { response.socket?.destroy() }, 30)
    })
    const proxy = await startInvocationCredentialProxy(
      {
        upstreamBaseUrl: upstream,
        credential: 'managed-real-secret',
        credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
      },
      {
        managedPolicy: { allowedModels: ['allowed-model'] },
        billing: { async beforeSend() { return { providerCorrelation: correlation, assertCurrent() {}, async stage() {}, async settle() {} } } } as any,
      },
    )
    proxies.push(proxy)
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await new Promise<void>(resolve => {
        const request = httpRequest(
          `${proxy.url}/v1/chat/completions`,
          { method: 'POST', headers: authHeaders(proxy) },
          response => { response.resume(); response.once('close', resolve) },
        )
        request.once('error', () => resolve())
        request.end(JSON.stringify({ model: 'allowed-model', stream: true, messages: [] }))
      })
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const logged = String(errorSpy.mock.calls[0]![0])
      expect(logged.startsWith('[credential-proxy] request failed (HTTP 200):')).toBe(true)
      expect(logged).not.toContain('HTTP 502')
    } finally { errorSpy.mockRestore() }
  })

  it('never echoes malformed request bodies into the rejection log', async () => {
    let admissions = 0
    const { proxy, upstreamContacts } = await startManagedFixture({
      async beforeSend() { admissions++; throw new Error('unexpected admission') },
    })
    proxies.push(proxy)
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      // The marker must be short enough that the engine's own JSON.parse error
      // quotes it whole (JSC echoes the offending identifier, V8 a `"S3CR3T`
      // prefix): with the former 22-char marker the engine only echoed its
      // first 6 chars, so the not.toContain below could never have failed.
      const malformed = 'S3CR3T {"model":"allowed-model","messages":[]}'
      // Positive control: prove the marker really is inside the raw engine
      // error, so the assertions below CAN fail if the boundary ever leaks the
      // engine text into the log again.
      let engineMessage = ''
      try { JSON.parse(malformed) } catch (engineError) { engineMessage = String((engineError as Error).message) }
      expect(engineMessage).toContain('S3CR3T')
      const response = await postBody(`${proxy.url}/v1/chat/completions`, authHeaders(proxy), malformed)
      expect(response.status).toBe(502)
      expect(admissions).toBe(0)
      expect(upstreamContacts()).toBe(0)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const logged = String(errorSpy.mock.calls[0]![0])
      expect(logged.startsWith('[credential-proxy] request failed (HTTP 502):')).toBe(true)
      expect(logged).toContain('Managed request is not valid JSON')
      expect(logged).not.toContain('S3CR3T')
      // And neither the quoted prefix the engine echo is shaped as.
      expect(logged).not.toContain('"S3CR3T')
    } finally { errorSpy.mockRestore() }
  })

  const validChatBody = JSON.stringify({
    model: 'allowed-model',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })
  const CONSOLE_PREFIX = '[credential-proxy] request failed (HTTP 502): '

  it('sanitises a thrown Error: no key, no local path, no newline, bounded length (POO-288)', async () => {
    const apiKey = `sk-proj-${'a'.repeat(20)}-${'b'.repeat(20)}`
    const localPath = '/Users/alice/Library/Application Support/x/y.json'
    const { proxy } = await startManagedFixture({
      // Shaped like the leaks the old ad-hoc regex missed: a hyphenated key
      // (the old `[A-Za-z0-9+/=]{24,}` never matched across `-`), a local path
      // and a ZodError-style multi-line body.
      async beforeSend() {
        throw new Error(`admission failed for ${apiKey}\n    "detail": "${localPath}"\n  at handler`)
      },
    })
    proxies.push(proxy)
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await postBody(`${proxy.url}/v1/chat/completions`, authHeaders(proxy), validChatBody)
      expect(response.status).toBe(502)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const logged = String(errorSpy.mock.calls[0]![0])
      expect(logged.startsWith(CONSOLE_PREFIX)).toBe(true)
      const message = logged.slice(CONSOLE_PREFIX.length)
      for (const fragment of [apiKey, 'sk-proj-', 'alice', '/Users', 'y.json', 'Application Support', 'admission failed']) {
        expect(message).not.toContain(fragment)
      }
      expect(message).not.toContain('\n')
      expect(message.length).toBeLessThanOrEqual(200)
    } finally { errorSpy.mockRestore() }
  })

  it('scrubs key-shaped runs and collapses newlines when the message carries no path (POO-288)', async () => {
    const apiKey = `sk-proj-${'c'.repeat(20)}-${'d'.repeat(20)}`
    const { proxy } = await startManagedFixture({
      async beforeSend() {
        throw new Error(`ZodError-style validation failed for ${apiKey}:\n    {\n      "expected": "string",\n      "received": "number"\n    }`)
      },
    })
    proxies.push(proxy)
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await postBody(`${proxy.url}/v1/chat/completions`, authHeaders(proxy), validChatBody)
      expect(response.status).toBe(502)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const logged = String(errorSpy.mock.calls[0]![0])
      expect(logged.startsWith(CONSOLE_PREFIX)).toBe(true)
      const message = logged.slice(CONSOLE_PREFIX.length)
      expect(message).not.toContain(apiKey)
      expect(message).not.toContain('sk-proj-')
      expect(message).not.toContain('\n')
      expect(message.length).toBeLessThanOrEqual(200)
      expect(message).toContain('ZodError-style validation failed for [REDACTED_KEY]:')
    } finally { errorSpy.mockRestore() }
  })

  it('logs the fixed unknown-failure text when a non-Error is thrown (POO-288)', async () => {
    const { proxy } = await startManagedFixture({
      async beforeSend() { throw { message: 'non-error-SECRET-marker', shape: 'plain object' } },
    })
    proxies.push(proxy)
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await postBody(`${proxy.url}/v1/chat/completions`, authHeaders(proxy), validChatBody)
      expect(response.status).toBe(502)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(String(errorSpy.mock.calls[0]![0])).toBe(`${CONSOLE_PREFIX}Unknown credential-proxy failure`)
    } finally { errorSpy.mockRestore() }
  })

  it('still answers 502 when a thrown Error carries a non-string message (POO-288 regression)', async () => {
    const { proxy } = await startManagedFixture({
      // The old logging did `error.message.replace(...)`, which raised
      // `replace is not a function` BEFORE writeHead/end — the 502 became a
      // hang. String(...) plus the fail-safe wrapper keep the response flowing.
      async beforeSend() {
        const error = new Error('placeholder')
        error.message = 41800 as unknown as string
        throw error
      },
    })
    proxies.push(proxy)
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    const rejections: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => { rejections.push(reason) }
    process.on('unhandledRejection', onUnhandledRejection)
    try {
      const response = await postBody(`${proxy.url}/v1/chat/completions`, authHeaders(proxy), validChatBody)
      expect(response.status).toBe(502)
      expect(response.body).toBe('Credential proxy upstream request failed')
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(String(errorSpy.mock.calls[0]![0])).toBe(`${CONSOLE_PREFIX}41800`)
      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandledRejection)
      errorSpy.mockRestore()
    }
  })

  it('records credential_proxy_rejected in diag.log and coalesces identical rejections (POO-288)', async () => {
    const { proxy } = await startManagedFixture({
      async beforeSend() { throw new Error('unexpected admission') },
    })
    proxies.push(proxy)
    const filePath = enableTempDiagLog()
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (let index = 0; index < 5; index += 1) {
        const response = await postBody(`${proxy.url}/v1/chat/completions`, authHeaders(proxy), validChatBody)
        expect(response.status).toBe(502)
      }
      // Same (status, reason) signature: only the pass-through records land.
      // (Each request also writes its W0 admission `ok:false` record before
      // the rejection — read only the rejection family here.)
      const lines = readDiagLines(filePath).filter(line => line.event === 'credential_proxy_rejected')
      expect(lines).toHaveLength(3)
      for (const line of lines) {
        expect(line).toMatchObject({ event: 'credential_proxy_rejected', status: 502, reason: 'unexpected admission' })
      }
      expect(getDiagCoalesceStatsForTests()).toEqual({
        buckets: 1,
        suppressed: 2,
        budgetUsed: 3,
        budgetUsedByEvent: { credential_proxy_rejected: 3 },
      })
      flushCoalescedDiagEvents()
      const flushed = readDiagLines(filePath).filter(line => line.event === 'credential_proxy_rejected')
      expect(flushed).toHaveLength(4)
      expect(flushed[3]).toEqual({
        ts: expect.any(String),
        event: 'credential_proxy_rejected',
        status: 502,
        reason: 'unexpected admission',
        suppressedCount: 2,
      })
    } finally { errorSpy.mockRestore() }
  })

  it('keeps the image-reference rejection reason visible instead of [omitted] (POO-288)', async () => {
    const { proxy, upstreamContacts } = await startManagedFixture({
      async beforeSend() { throw new Error('unexpected admission') },
    })
    proxies.push(proxy)
    const filePath = enableTempDiagLog()
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await postBody(
        `${proxy.url}/v1/images/generations`,
        authHeaders(proxy),
        JSON.stringify({ model: 'allowed-model', prompt: 'sunset', image: ['https://evil.example/a.png'] }),
      )
      expect(response.status).toBe(502)
      expect(upstreamContacts()).toBe(0)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      // The only fixed readManagedRequest message that used to carry a "/"
      // (data:image/ URLs): pathlessDiagSummary would have reduced it to
      // "[omitted]", hiding what was actually rejected. The reworded fixed
      // text stays whole on both surfaces.
      const logged = String(errorSpy.mock.calls[0]![0])
      expect(logged).toBe(`${CONSOLE_PREFIX}Managed image references must be inline data URLs (data:image media type)`)
      // The W0 admission failure record precedes the rejection record; the
      // fixed-text assertion below reads the rejection family only.
      const [line] = readDiagLines(filePath).filter(row => row.event === 'credential_proxy_rejected')
      expect(line).toEqual({
        ts: expect.any(String),
        event: 'credential_proxy_rejected',
        status: 502,
        reason: 'Managed image references must be inline data URLs (data:image media type)',
      })
    } finally { errorSpy.mockRestore() }
  })
})

describe('POO-439: the proxy-generated in-flight-limit 409 tells the model SDK not to retry', () => {
  /** Managed-gate proxy whose admission always throws the given error. */
  async function startBillingThrowFixture(beforeSend: () => Promise<never>) {
    const upstream = await startUpstream((_request, response) => {
      response.end('unexpected')
    })
    const proxy = await startInvocationCredentialProxy(
      {
        upstreamBaseUrl: upstream,
        credential: 'managed-real-secret',
        credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
      },
      { billing: { beforeSend } as never },
    )
    proxies.push(proxy)
    return proxy
  }

  async function postChatCompletion(
    url: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
    return new Promise((resolve, reject) => {
      const request = httpRequest(url, { method: 'POST', headers }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(Buffer.from(chunk)))
        response.once('end', () => resolve({
          status: response.statusCode || 0,
          body: Buffer.concat(chunks).toString('utf-8'),
          headers: response.headers,
        }))
      })
      request.once('error', reject)
      request.end(body)
    })
  }

  it('stamps x-should-retry: false on its own in-flight-limit 409 (POO-239 sentinel intact)', async () => {
    const proxy = await startBillingThrowFixture(async () => {
      const error = new Error('in-flight ceiling reached') as Error & { errorCode?: string }
      error.errorCode = 'in_flight_limit'
      throw error
    })
    const response = await postChatCompletion(
      `${proxy.url}/v1/chat/completions`,
      { authorization: `Bearer ${proxy.capability}`, 'content-type': 'application/json' },
      JSON.stringify({ model: 'any-model', messages: [{ role: 'user', content: 'hi' }] }),
    )

    // The definitive admission verdict, unchanged shape…
    expect(response.status).toBe(409)
    expect(response.body).toContain('POLO_IN_FLIGHT_LIMIT')
    // …plus the new "do not retry" marker the provider SDKs (openai 6.x,
    // @anthropic-ai/sdk 0.x) honour INSTEAD OF their default 409-retry-twice.
    expect(response.headers['x-should-retry']).toBe('false')
  })

  it('does NOT stamp the header on other locally generated rejections or upstream pass-throughs', async () => {
    // Local 502 (plain admission failure): no header.
    const failingProxy = await startBillingThrowFixture(async () => {
      throw new Error('unexpected admission')
    })
    const rejected = await postChatCompletion(
      `${failingProxy.url}/v1/chat/completions`,
      { authorization: `Bearer ${failingProxy.capability}`, 'content-type': 'application/json' },
      JSON.stringify({ model: 'any-model', messages: [{ role: 'user', content: 'hi' }] }),
    )
    expect(rejected.status).toBe(502)
    expect(rejected.headers['x-should-retry']).toBeUndefined()

    // Upstream pass-through 409: relayed untouched — the proxy must never
    // decide retry policy for a REAL upstream answer. (Plain proxy, no
    // billing: the request is relayed, not admitted.)
    const passThrough = await startUpstream((_request, response) => {
      response.writeHead(409, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('upstream says no')
    })
    const passingProxy = await startInvocationCredentialProxy({
      upstreamBaseUrl: passThrough,
      credential: 'managed-real-secret',
      credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
    })
    proxies.push(passingProxy)
    const relayed = await postChatCompletion(
      `${passingProxy.url}/v1/chat/completions`,
      { authorization: `Bearer ${passingProxy.capability}`, 'content-type': 'application/json' },
      JSON.stringify({ model: 'any-model', messages: [{ role: 'user', content: 'hi' }] }),
    )
    expect(relayed.status).toBe(409)
    expect(relayed.body).toBe('upstream says no')
    expect(relayed.headers['x-should-retry']).toBeUndefined()
  })
})

describe('POO-488: the managed route whitelist admits /v1/tools/search', () => {
  it('admits the search route with a search pseudo-model and still rejects sibling paths and chat misuse', async () => {
    let upstreamContacts = 0
    let upstreamPath = ''
    const upstream = await startUpstream((request, response) => {
      upstreamContacts += 1
      upstreamPath = request.url || ''
      request.resume()
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ data: [{ url: 'https://example.com/r' }] }))
    })
    const proxy = await startInvocationCredentialProxy(
      {
        upstreamBaseUrl: upstream,
        credential: 'managed-real-secret',
        credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
      },
      {
        // Only the chat model is allowlisted: the search pseudo-model must
        // pass through the search-kind exemption, nothing else.
        managedPolicy: { allowedModels: ['polo-chat-model'] },
        billing: {
          async beforeSend() {
            return {
              providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'e'.repeat(32) },
              assertCurrent() {},
              async stage() {},
              async settle() {},
            }
          },
        },
      },
    )
    proxies.push(proxy)

    const post = (path: string, body: unknown) => fetch(`${proxy.url}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${proxy.capability}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

    const admitted = await post('/v1/tools/search', {
      model: 'deepseek-web-search',
      payload: { query: 'q', count: 5, need_content: false },
    })
    expect(admitted.status).toBe(200)
    await admitted.arrayBuffer()
    expect(upstreamContacts).toBe(1)
    expect(upstreamPath).toBe('/v1/tools/search')

    // A sibling tool path never reaches the upstream.
    const sibling = await post('/v1/tools/other', { model: 'deepseek-web-search', payload: { query: 'q' } })
    expect(sibling.status).toBe(502)
    await sibling.arrayBuffer()
    expect(upstreamContacts).toBe(1)

    // The search-kind exemption stays scoped: the pseudo-model on the chat
    // route is still outside the chat-model allowlist.
    const chatWithPseudoModel = await post('/v1/chat/completions', { model: 'deepseek-web-search', messages: [] })
    expect(chatWithPseudoModel.status).toBe(502)
    await chatWithPseudoModel.arrayBuffer()
    expect(upstreamContacts).toBe(1)
  })
})
