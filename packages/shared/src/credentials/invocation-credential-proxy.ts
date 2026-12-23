import { setupI18n } from '../i18n'
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createHash, randomBytes } from 'node:crypto'
import { ManagedBillingObservation, newManagedHostRequestId, readManagedRequest, type ManagedBillingHooks, type ManagedBillingLease } from './managed-billing-observation'
import { parseProviderCorrelation } from '../admin/provider-observation'
import { isInsufficientCreditCode, isInFlightLimitCode } from './insufficient-credit-codes'
import { writeDiagEvent } from '../diagnostics/diag-log'
import { pathlessDiagSummary, scrubDiagString } from '../diagnostics/sanitize'

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const CREDENTIAL_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
])

const REDACTION = Buffer.from('[REDACTED]')

export interface InvocationCredentialHeader {
  name: string
  format: 'raw' | 'bearer'
}

export interface InvocationCredentialProxyTarget {
  upstreamBaseUrl: string
  /**
   * The only child request header locations in which the capability is
   * accepted. Credentials are replaced as a whole value, never as a substring.
   */
  credentialHeaders: readonly InvocationCredentialHeader[]
  /**
   * Generic providers keep their SDK-selected credential header and replace
   * the exact opaque capability value with this credential.
   */
  credential?: string
  /**
   * Providers with a fixed auth contract strip child credential headers and
   * inject these exact upstream headers.
   */
  headers?: Record<string, string>
}

export interface InvocationCredentialProxy {
  readonly url: string
  readonly capability: string
  updateTarget(target: InvocationCredentialProxyTarget): void
  close(): Promise<void>
}

export interface InvocationCredentialProxyOptions {
  assertExecutionCurrent?: () => void
  billing?: ManagedBillingHooks
  /** Desktop managed gateways accept only this fixed OpenAI route/model set. */
  managedPolicy?: { allowedModels: readonly string[] }
  /**
   * Some provider SDKs parse non-secret routing claims from their auth value
   * before sending a request. Callers may supply an opaque, short-lived alias
   * with the required shape while keeping the real credential in the runtime.
   */
  capability?: string
}

function normalizeTarget(
  target: InvocationCredentialProxyTarget,
): InvocationCredentialProxyTarget {
  const upstream = new URL(target.upstreamBaseUrl)
  if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') {
    throw new Error('Credential proxy upstream must use http or https')
  }
  const credentialHeaders = target.credentialHeaders.map((header) => {
    const name = header.name.trim().toLowerCase()
    if (!name || !CREDENTIAL_HEADERS.has(name)) {
      throw new Error(`Unsupported credential proxy header: ${header.name}`)
    }
    return { name, format: header.format }
  })
  if (credentialHeaders.length === 0) {
    throw new Error('Credential proxy requires at least one explicit credential header')
  }
  const headers = target.headers ? { ...target.headers } : undefined
  for (const name of Object.keys(headers ?? {})) {
    if (!CREDENTIAL_HEADERS.has(name.toLowerCase())) {
      throw new Error(`Unsupported upstream credential header: ${name}`)
    }
  }
  return {
    upstreamBaseUrl: upstream.toString(),
    credentialHeaders,
    credential: target.credential,
    headers,
  }
}

function formatCredential(header: InvocationCredentialHeader, value: string): string {
  return header.format === 'bearer' ? `Bearer ${value}` : value
}

function headerValues(request: IncomingMessage, name: string): string[] {
  const value = request.headers[name]
  if (typeof value === 'string') return [value]
  return Array.isArray(value) ? value : []
}

function capabilityWasPresented(
  request: IncomingMessage,
  capability: string,
  credentialHeaders: readonly InvocationCredentialHeader[],
): boolean {
  return credentialHeaders.some((header) => {
    const expected = formatCredential(header, capability)
    return headerValues(request, header.name).some((value) => value === expected)
  })
}

function resolveUpstreamUrl(baseUrl: string, requestUrl: string): URL {
  const base = new URL(baseUrl)
  const incoming = new URL(requestUrl, 'http://127.0.0.1')
  const basePath = base.pathname.replace(/\/+$/, '')
  const incomingPath = incoming.pathname.startsWith('/')
    ? incoming.pathname
    : `/${incoming.pathname}`
  base.pathname =
    basePath
    && basePath !== '/'
    && !incomingPath.startsWith(`${basePath}/`)
    && incomingPath !== basePath
      ? `${basePath}${incomingPath}`
      : incomingPath
  base.search = incoming.search
  base.hash = ''
  return base
}

function buildUpstreamHeaders(
  request: IncomingMessage,
  capability: string,
  target: InvocationCredentialProxyTarget,
): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {}
  for (const [name, rawValue] of Object.entries(request.headers)) {
    const lowerName = name.toLowerCase()
    if (
      HOP_BY_HOP_HEADERS.has(lowerName)
      || CREDENTIAL_HEADERS.has(lowerName)
      || lowerName === 'content-length'
      || lowerName === 'accept-encoding'
      || lowerName === 'x-polo-request-id'
    ) {
      continue
    }
    const values = Array.isArray(rawValue)
      ? rawValue
      : rawValue === undefined
        ? []
        : [rawValue]
    if (values.length > 0) headers[name] = values.join(', ')
  }

  if (target.credential) {
    for (const credentialHeader of target.credentialHeaders) {
      const expected = formatCredential(credentialHeader, capability)
      if (
        headerValues(request, credentialHeader.name).some(
          (value) => value === expected,
        )
      ) {
        headers[credentialHeader.name] = formatCredential(
          credentialHeader,
          target.credential,
        )
      }
    }
  }

  for (const [name, value] of Object.entries(target.headers ?? {})) {
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing]
    }
    headers[name] = value
  }
  return headers
}

function requestUpstream(
  upstreamUrl: URL,
  incoming: IncomingMessage,
  headers: OutgoingHttpHeaders,
  body?: Buffer,
  downstream?: ServerResponse,
  signal?: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = (upstreamUrl.protocol === 'https:' ? httpsRequest : httpRequest)(
      upstreamUrl,
      { method: incoming.method, headers, signal },
      resolve,
    )
    request.once('error', reject)
    const cancel = () => { if (!downstream?.writableEnded) request.destroy(new Error('Original downstream closed')) }
    downstream?.once('close', cancel)
    const downstreamSocket = incoming.socket
    downstreamSocket?.once('close', cancel)
    request.once('close', () => { downstream?.off('close', cancel); downstreamSocket?.off('close', cancel) })
    if (downstream?.destroyed) { cancel(); return }
    incoming.once('aborted', () => request.destroy())
    if (body) request.end(body)
    else incoming.pipe(request)
  })
}

function credentialSecrets(target: InvocationCredentialProxyTarget): Buffer[] {
  const secrets = new Set<string>()
  if (target.credential) secrets.add(target.credential)
  for (const [name, value] of Object.entries(target.headers ?? {})) {
    if (!CREDENTIAL_HEADERS.has(name.toLowerCase())) continue
    secrets.add(value)
    const match = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value)
    if (match?.[1]) secrets.add(match[1])
  }
  return [...secrets]
    .filter((secret) => secret.length > 0)
    .sort((a, b) => b.length - a.length)
    .map((secret) => Buffer.from(secret))
}

function redactString(value: string, secrets: readonly Buffer[]): string {
  let redacted = value
  for (const secret of secrets) {
    redacted = redacted.split(secret.toString()).join(REDACTION.toString())
  }
  return redacted
}

class StreamingCredentialRedactor {
  private pending = Buffer.alloc(0)
  private readonly maxSecretLength: number

  constructor(private readonly secrets: readonly Buffer[]) {
    this.maxSecretLength = Math.max(0, ...secrets.map((secret) => secret.length))
  }

  transform(chunk: Buffer, final = false): Buffer {
    if (this.secrets.length === 0) return chunk
    this.pending = Buffer.concat([this.pending, chunk])
    const emitUntil = final
      ? this.pending.length
      : Math.max(0, this.pending.length - this.maxSecretLength + 1)
    if (emitUntil === 0) return Buffer.alloc(0)

    const output: Buffer[] = []
    let cursor = 0
    while (cursor < emitUntil) {
      let matchOffset = -1
      let matchSecret: Buffer | undefined
      for (const secret of this.secrets) {
        const offset = this.pending.indexOf(secret, cursor)
        if (offset < 0 || offset >= emitUntil) continue
        if (matchOffset < 0 || offset < matchOffset) {
          matchOffset = offset
          matchSecret = secret
        }
      }
      if (matchOffset < 0 || !matchSecret) {
        output.push(this.pending.subarray(cursor, emitUntil))
        cursor = emitUntil
        break
      }
      if (matchOffset > cursor) {
        output.push(this.pending.subarray(cursor, matchOffset))
      }
      output.push(REDACTION)
      cursor = matchOffset + matchSecret.length
    }
    this.pending = this.pending.subarray(cursor)
    return Buffer.concat(output)
  }
}

async function proxyResponse(
  upstream: IncomingMessage,
  response: ServerResponse,
  secrets: readonly Buffer[],
  observation?: ManagedBillingObservation,
  stage?: (ended: boolean) => Promise<void>,
  settle?: () => Promise<void>,
  /** POO-409 review L1: stamps the response-end epoch marker. */
  markEnded?: () => void,
): Promise<void> {
  const contentEncoding = upstream.headers['content-encoding']
  if (
    secrets.length > 0
    && typeof contentEncoding === 'string'
    && contentEncoding.toLowerCase() !== 'identity'
  ) {
    upstream.resume()
    // POO-288: this local rejection used to be silent as well; observe it like
    // the catch-block rejections (fixed reason — the upstream body is by
    // definition unreadable here).
    console.error('[credential-proxy] request failed (HTTP 502): rejected encoded upstream response')
    writeDiagEvent({ event: 'credential_proxy_rejected', status: 502, reason: 'rejected encoded upstream response' })
    response.writeHead(502, {
      'content-type': 'text/plain; charset=utf-8',
    })
    response.end('Credential proxy rejected an encoded upstream response')
    return
  }
  response.statusCode = upstream.statusCode || 502
  for (const [name, value] of Object.entries(upstream.headers)) {
    const lowerName = name.toLowerCase()
    if (
      HOP_BY_HOP_HEADERS.has(lowerName)
      || CREDENTIAL_HEADERS.has(lowerName)
      || lowerName === 'content-length'
      || lowerName === 'x-polo-request-id'
      || value === undefined
    ) {
      continue
    }
    response.setHeader(
      name,
      Array.isArray(value)
        ? value.map((item) => redactString(item, secrets))
        : redactString(value, secrets),
    )
  }

  const redactor = new StreamingCredentialRedactor(secrets)
  for await (const chunk of upstream) {
    if (response.destroyed) throw new Error('Original downstream closed')
    observation?.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const safe = redactor.transform(
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
    )
    if (safe.length > 0 && !response.write(safe)) {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => { response.off('drain', drained); response.off('close', closed); response.off('error', failed) }
        const drained = () => { cleanup(); resolve() }
        const closed = () => { cleanup(); reject(new Error('Original downstream closed')) }
        const failed = (error: Error) => { cleanup(); reject(error) }
        response.once('drain', drained); response.once('close', closed); response.once('error', failed)
        if (response.destroyed) closed()
      })
    }
  }
  const final = redactor.transform(Buffer.alloc(0), true)
  observation?.push(Buffer.alloc(0), true)
  // POO-409 W6: the durable stage lands BEFORE the last write, the child's
  // response ends, and only then does the network settle run — the consumer
  // never waits on the billing channel for output it already paid for.
  await stage?.(true)
  if (final.length > 0) response.write(final)
  response.end()
  markEnded?.()
  await settle?.()
}

export async function startInvocationCredentialProxy(
  initialTarget: InvocationCredentialProxyTarget,
  options: InvocationCredentialProxyOptions = {},
): Promise<InvocationCredentialProxy> {
  let target = normalizeTarget(initialTarget)
  const capability =
    options.capability || `polo-cap-${randomBytes(32).toString('base64url')}`
  if (capability.length < 32 || /[\r\n]/.test(capability)) {
    throw new Error(
      'Credential proxy capability must be an opaque value of at least 32 characters',
    )
  }
  if (options.managedPolicy && !options.billing) throw new Error('Managed proxy requires billing')
  let closed = false
  let expectedHost = ''
  const pending = new Set<Promise<void>>()
  const controllers = new Set<AbortController>()
  const sockets = new Set<import('node:net').Socket>()

  const server = createServer(async (request, response) => {
    const controller = new AbortController()
    controllers.add(controller)
    const cancelAdmission = () => { if (!response.writableEnded) controller.abort() }
    response.once('close', cancelAdmission)
    request.once('aborted', cancelAdmission)
    let finishRequest!: () => void
    const finished = new Promise<void>(resolve => { finishRequest = resolve })
    pending.add(finished)
    const done = () => {
      response.off('close', cancelAdmission); request.off('aborted', cancelAdmission)
      // POO-409 review L1: the request is over — the ok:true record lands here
      // with whatever stage/end/settle markers the request produced (before
      // close() stops waiting, so the record is always on disk first).
      writeAdmissionRecord()
      controllers.delete(controller); pending.delete(finished); finishRequest()
    }
    let lease: ManagedBillingLease | undefined
    let observation: ManagedBillingObservation | undefined
    let staged = false
    let settled = false
    let privateCorrelation: string | undefined
    let admissionPending = false
    // POO-409 W0: the per-request beforeSend→send duration of the trusted
    // billing chain. Monotonic clock, exactly one record, no payload.
    // POO-409 W0 + review M1/L1: one admission record per request, and only
    // for the trusted billing chain — a plain proxied caller and a
    // client-cancelled request write nothing. The `ok:false` record (chain
    // failed before send) is written immediately; the `ok:true` record is
    // written once the request finishes so it can carry the durable-stage /
    // response-end / network-settle epoch-ms markers (review L1, the
    // end→settle latency). Codes, durations and epoch stamps only, never
    // content; `ok:true` records coalesce (review M1).
    const admissionStartedAt = performance.now()
    let admissionPayload: { ok: boolean; durationMs: number; errorCode?: string } | undefined
    let admissionWritten = false
    let stageAt: number | undefined
    let endedAt: number | undefined
    let settledAt: number | undefined
    const writeAdmissionRecord = () => {
      if (admissionWritten || admissionPayload === undefined || controller.signal.aborted) return
      admissionWritten = true
      writeDiagEvent({ event: 'credential_proxy_admission', ok: admissionPayload.ok, durationMs: admissionPayload.durationMs,
        ...(stageAt !== undefined ? { stageAt } : {}),
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(settledAt !== undefined ? { settledAt } : {}),
        ...(admissionPayload.errorCode !== undefined ? { errorCode: admissionPayload.errorCode } : {}) })
    }
    const noteAdmissionOnce = (sent: boolean, error: unknown) => {
      // An abort that landed before send surfaces through the
      // assertCurrent/cancel path instead — the record must not claim work
      // for a request the client cancelled.
      if (admissionPayload !== undefined || !options.billing || controller.signal.aborted) return
      const source = error as { errorCode?: unknown } | null
      const errorCode = typeof source?.errorCode === 'string' ? source.errorCode : undefined
      admissionPayload = { ok: sent, durationMs: Math.round((performance.now() - admissionStartedAt) * 1000) / 1000, ...(errorCode !== undefined ? { errorCode } : {}) }
      // A failed admission has no completion timeline: write it immediately.
      if (!sent) writeAdmissionRecord()
    }
    // POO-409 W6: exactly one stage attempt and one settle per request. The
    // flags are set before the awaited call so a failed stage is never retried
    // with different facts; a lease decides on its own whether a settle after
    // a failed stage is meaningful (the trusted lease no-ops it).
    const stage = async (ended: boolean) => {
      if (!lease || staged) return
      staged = true
      await lease.stage(observation?.result(ended) ?? { inputTokens: 0, outputTokens: 0, providerObservation: { version: 1, state: 'missing' }, outputDisposition: 'unknown', terminalReason: 'transport_not_observed' })
      // POO-409 review L1: the durable stage completed — epoch-ms marker.
      stageAt = Date.now()
    }
    const settle = async () => {
      if (!lease || settled) return
      settled = true
      // A settle failure after the response was already delivered cannot be
      // surfaced to a consumer that has gone; the journal and the recovery
      // sweep own the retry.
      await lease.settle().catch(() => {})
      // POO-409 review L1: the network settle finished (either terminal) —
      // end→settle latency is settledAt − endedAt.
      settledAt = Date.now()
    }
    const targetSnapshot = normalizeTarget(target)
    if (
      closed
      || !capabilityWasPresented(
        request,
        capability,
        targetSnapshot.credentialHeaders,
      )
    ) {
      response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('Unauthorized')
      done()
      return
    }
    try {
      if (options.managedPolicy && (request.headers.host !== expectedHost || request.headers.origin !== undefined
        || request.rawHeaders.filter((_, i) => i % 2 === 0 && request.rawHeaders[i]!.toLowerCase() === 'host').length !== 1
        || (request.url !== '/v1/chat/completions' && request.url !== '/v1/images/generations' && request.url !== '/v1/tools/search') || request.method !== 'POST')) throw new Error('POLO_MANAGED_REQUEST_REJECTED')
      options.assertExecutionCurrent?.()
      const upstreamUrl = resolveUpstreamUrl(
        targetSnapshot.upstreamBaseUrl,
        request.url || '/',
      )
      let body: Buffer | undefined
      let requestedModel: string | undefined
      let requestKind: 'text' | 'image' | 'search' | undefined
      const headers = buildUpstreamHeaders(request, capability, targetSnapshot)
      if (options.billing) {
        const parsed = await readManagedRequest(request, upstreamUrl)
        // Search pseudo-models (e.g. deepseek-web-search) select a gateway
        // channel + fixed price, never a chat model: the search branch of
        // readManagedRequest already constrains the name to the *-web-search
        // shape, and the gateway quote stays fail-closed on unknown names.
        if (options.managedPolicy && parsed.requestKind !== 'search' && !options.managedPolicy.allowedModels.includes(parsed.model)) throw new Error('POLO_MODEL_NOT_ALLOWED')
        body = parsed.body
        requestedModel = parsed.model
        requestKind = parsed.requestKind
        if (!targetSnapshot.credential) throw new Error('Managed upstream credential is unavailable')
        admissionPending = true
        lease = await options.billing.beforeSend({ model: parsed.model, requestBounds: parsed.requestBounds, hostRequestId: newManagedHostRequestId(), transportBaseUrl: targetSnapshot.upstreamBaseUrl.replace(/\/$/, ''), credentialFingerprint: createHash('sha256').update(targetSnapshot.credential).digest('hex') }, { signal: controller.signal })
        admissionPending = false
        const correlation = parseProviderCorrelation(lease.providerCorrelation)
        if (!correlation) throw new Error('Managed admission correlation is invalid')
        lease.assertCurrent()
        if (request.aborted || response.destroyed) throw new Error('Managed request was cancelled before send')
        headers[correlation.header] = correlation.nonce
        privateCorrelation = correlation.nonce
      }
      options.assertExecutionCurrent?.()
      const upstream = await requestUpstream(
        upstreamUrl,
        request,
        headers,
        body,
        response,
        controller.signal,
      )
      noteAdmissionOnce(true, undefined)
      if (lease) observation = new ManagedBillingObservation(upstream, requestedModel, requestKind)
      // Disposing/cancelling the child stops original transport, without
      // losing its already-admitted receipt or automatically resending it.
      const abortUpstream = () => { if (!response.writableEnded) upstream.destroy() }
      response.once('close', abortUpstream)
      const secrets = [...credentialSecrets(targetSnapshot), ...(privateCorrelation ? [Buffer.from(privateCorrelation)] : [])]
      try { await proxyResponse(upstream, response, secrets, observation, stage, settle, () => { endedAt = Date.now() }) }
      finally { response.off('close', abortUpstream); await stage(false); await settle() }
    } catch (error) {
      noteAdmissionOnce(false, error)
      await stage(false).catch(() => {})
      await settle()
      const code = (error as { errorCode?: string })?.errorCode
      const insufficientCredit = !!options.billing && isInsufficientCreditCode(code)
      // POO-239: the post-paid in-flight ceiling is its own definitive answer
      // (409 + POLO_IN_FLIGHT_LIMIT sentinel) — never folded into the 402
      // insufficient-credit lane and never a 429.
      const inFlightLimit = !!options.billing && isInFlightLimitCode(code)
      const admissionTimeout = admissionPending && code === 'TIMEOUT'
      const rejectionStatus = insufficientCredit ? 402 : inFlightLimit ? 409 : admissionTimeout ? 504 : 502
      // POO-288: local rejections used to be completely silent (the child only
      // saw a 502), which made failures like host_failed undebuggable. Log
      // exactly one line — but never for a plain client cancel (abort/timeout
      // is normal), with the real status (an admitted 200 stream that breaks
      // mid-flight must stay 200, not 502). The message cannot carry request
      // content because of sanitisation, not because every throw on this path
      // is fixed-text: readManagedRequest throws fixed messages, and anything
      // else is scrubbed of credential-shaped runs and replaced by a pathless
      // summary (a ZodError's multi-line JSON or a local path never survives)
      // before the single-line collapse and truncation. The whole step is
      // fail-safe: a non-Error throw (or an Error whose `message` is not a
      // string) must not prevent the 502 below from being written.
      if (!request.aborted && !response.destroyed) {
        try {
          const rawMessage = error instanceof Error ? String(error.message) : 'Unknown credential-proxy failure'
          const safeMessage = pathlessDiagSummary(scrubDiagString(rawMessage), error).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
          const status = response.headersSent ? response.statusCode : rejectionStatus
          console.error(`[credential-proxy] request failed (HTTP ${status}): ${safeMessage}`)
          // Reach diag.log in packaged builds, where the electron-log transports
          // are off outside debug mode and console.error alone is never bundled
          // into the feedback diagnostics.
          writeDiagEvent({ event: 'credential_proxy_rejected', status, reason: safeMessage })
        } catch { /* observation must never break the request path */ }
      }
      if (!response.headersSent) {
        response.writeHead(rejectionStatus, {
          'content-type': 'text/plain; charset=utf-8',
          // POO-439: the proxy's OWN in-flight-limit 409 is a definitive
          // admission verdict — but the model-call SDKs (openai 6.x,
          // @anthropic-ai/sdk 0.x) retry a 409 twice by default unless the
          // response says otherwise. `x-should-retry: false` makes the SDK
          // surface the rejection at once instead of re-occupying an
          // in-flight slot. Only stamped here, on the locally generated
          // answer; upstream pass-through responses (proxyResponse) are
          // relayed untouched.
          ...(inFlightLimit ? { 'x-should-retry': 'false' } : {}),
        })
      }
      response.end(insufficientCredit ? `POLO_INSUFFICIENT_CREDIT: ${setupI18n().t('billing.insufficientCredit')}` : inFlightLimit ? `POLO_IN_FLIGHT_LIMIT: ${setupI18n().t('billing.inFlightLimit')}` : admissionTimeout ? 'POLO_BILLING_ADMISSION_TIMEOUT' : 'Credential proxy upstream request failed')
    } finally { done() }
  })

  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Credential proxy did not bind a loopback TCP port')
  }

  expectedHost = `127.0.0.1:${address.port}`
  return {
    url: `http://127.0.0.1:${address.port}`,
    capability,
    updateTarget(nextTarget) {
      if (closed) throw new Error('Credential proxy is closed')
      target = normalizeTarget(nextTarget)
    },
    async close() {
      if (closed) return
      closed = true
      for (const controller of controllers) controller.abort()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
        server.closeAllConnections?.()
      })
      await Promise.all([...pending])
    },
  }
}
