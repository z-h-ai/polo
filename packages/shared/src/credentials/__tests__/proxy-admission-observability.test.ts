import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { enableDiagLog, disableDiagLog, flushCoalescedDiagEvents } from '../../diagnostics/diag-log'
import { startInvocationCredentialProxy } from '../invocation-credential-proxy'

// POO-409 W0: one managed model request carries one admission-timing record —
// the monotonic beforeSend→send duration (and the machine errorCode when the
// admission fails). Counts, durations and codes only: never the request body,
// the model name or any credential.
const dirs: string[] = []
afterEach(() => {
  disableDiagLog()
  dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }))
})

function diagLines(): string[] {
  return dirs.flatMap(dir => {
    try { return readFileSync(join(dir, 'logs', 'diag.log'), 'utf8').split('\n').filter(Boolean) } catch { return [] }
  })
}

async function withUpstream(): Promise<{ url: string; close: () => Promise<void> }> {
  const upstream = createServer((_req, res) => { res.setHeader('content-type', 'text/event-stream'); res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'); res.end() })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address() as { port: number }
  return { url: `http://127.0.0.1:${address.port}/v1`, close: () => new Promise(resolve => upstream.close(() => resolve())) }
}

const send = (proxy: { url: string; capability: string }, body: Record<string, unknown>) =>
  fetch(`${proxy.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${proxy.capability}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'allowed-model', stream: true, ...body }),
  }).then(res => res.text())

test('a managed request records the beforeSend→send duration once it is sent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-proxy-observability-')); dirs.push(dir)
  enableDiagLog({ filePath: join(dir, 'logs', 'diag.log') })
  const upstream = await withUpstream()
  try {
    const proxy = await startInvocationCredentialProxy({ upstreamBaseUrl: upstream.url, credential: 'fixture-private-key', credentialHeaders: [{ name: 'authorization', format: 'bearer' }] }, {
      billing: { async beforeSend() {
        return { providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) }, assertCurrent() {}, async stage() {}, async settle() {} }
      } },
    })
    await send(proxy, { messages: [] })
    await proxy.close()
    const record = diagLines().map(line => JSON.parse(line) as Record<string, unknown>).find(row => row.event === 'credential_proxy_admission')
    expect(record).toBeDefined()
    expect(record!.ok).toBe(true)
    expect(typeof record!.durationMs).toBe('number')
    expect((record!.durationMs as number) >= 0).toBe(true)
    // POO-409 review L1: the durable stage, the response end and the network
    // settle each stamped epoch ms — numeric-only, ordered, so the end→settle
    // latency is derivable per recorded request.
    for (const field of ['stageAt', 'endedAt', 'settledAt']) {
      expect(typeof record![field]).toBe('number')
      expect(Number.isFinite(record![field])).toBe(true)
      expect(Number.isInteger(record![field])).toBe(true)
    }
    expect(record!.settledAt as number).toBeGreaterThanOrEqual(record!.endedAt as number)
    expect(record!.endedAt as number).toBeGreaterThanOrEqual(record!.stageAt as number)
    expect(JSON.stringify(record)).not.toContain('allowed-model')
    expect(JSON.stringify(record)).not.toContain('fixture-private-key')
  } finally { await proxyClose(upstream) }
}, 15000)

test('a failed admission records its error code without payload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-proxy-observability-fail-')); dirs.push(dir)
  enableDiagLog({ filePath: join(dir, 'logs', 'diag.log') })
  const upstream = await withUpstream()
  try {
    const proxy = await startInvocationCredentialProxy({ upstreamBaseUrl: upstream.url, credential: 'fixture-private-key', credentialHeaders: [{ name: 'authorization', format: 'bearer' }] }, {
      billing: { async beforeSend() { throw Object.assign(new Error('No credit'), { errorCode: 'insufficient_credit' }) } },
    })
    const body = await send(proxy, { messages: [] })
    expect(body).toContain('POLO_INSUFFICIENT_CREDIT')
    await proxy.close()
    const record = diagLines().map(line => JSON.parse(line) as Record<string, unknown>).find(row => row.event === 'credential_proxy_admission')
    expect(record).toBeDefined()
    expect(record!.ok).toBe(false)
    expect(record!.errorCode).toBe('insufficient_credit')
    // The chain failed before send: no completion timeline exists.
    expect(record!.stageAt).toBeUndefined()
    expect(record!.endedAt).toBeUndefined()
    expect(record!.settledAt).toBeUndefined()
    expect(JSON.stringify(record)).not.toContain('fixture-private-key')
  } finally { await proxyClose(upstream) }
}, 15000)

async function proxyClose(upstream: { close: () => Promise<void> }): Promise<void> { await upstream.close() }

// POO-409 review M1: the admission record rides only the trusted billing
// chain and only un-aborted requests, and its successes coalesce so a long
// agent session cannot push failure history out of the support-report tail.

const admissionRecords = () => diagLines()
  .map(line => JSON.parse(line) as Record<string, unknown>)
  .filter(row => row.event === 'credential_proxy_admission')

const lease = () => ({
  providerCorrelation: { header: 'X-Polo-Request-Id' as const, nonce: 'a'.repeat(32) },
  assertCurrent() {},
  async stage() {},
  async settle() {},
})

test('a caller without the billing option writes no admission record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-proxy-observability-nobilling-')); dirs.push(dir)
  enableDiagLog({ filePath: join(dir, 'logs', 'diag.log') })
  const upstream = await withUpstream()
  try {
    // The plain credential proxy (no `billing`) serves the same traffic —
    // every proxied request used to land an admission line here.
    const proxy = await startInvocationCredentialProxy({ upstreamBaseUrl: upstream.url, credential: 'fixture-private-key', credentialHeaders: [{ name: 'authorization', format: 'bearer' }] })
    const body = await send(proxy, { messages: [] })
    expect(body).toContain('ok')
    await proxy.close()
    expect(admissionRecords()).toEqual([])
  } finally { await proxyClose(upstream) }
}, 15000)

test('a request aborted by the client writes no admission record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-proxy-observability-abort-')); dirs.push(dir)
  enableDiagLog({ filePath: join(dir, 'logs', 'diag.log') })
  const upstream = await withUpstream()
  try {
    // A lease that honours the abort signal exactly like the trusted one:
    // the client cancel rejects the pending admission instead of hanging it.
    const proxy = await startInvocationCredentialProxy({ upstreamBaseUrl: upstream.url, credential: 'fixture-private-key', credentialHeaders: [{ name: 'authorization', format: 'bearer' }] }, {
      billing: { beforeSend: (_facts, context) => new Promise((_resolve, reject) => {
        context?.signal?.addEventListener('abort', () => reject(new Error('client cancelled during admission')), { once: true })
      }) },
    })
    const controller = new AbortController()
    const pending = fetch(`${proxy.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${proxy.capability}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'allowed-model', stream: true, messages: [] }),
      signal: controller.signal,
    }).then(res => res.text()).catch(() => '')
    controller.abort()
    await pending
    await proxy.close()
    expect(admissionRecords()).toEqual([])
  } finally { await proxyClose(upstream) }
}, 15000)

test('six successes inside the window coalesce; a rejection among them always lands verbatim', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-proxy-observability-coalesce-')); dirs.push(dir)
  enableDiagLog({ filePath: join(dir, 'logs', 'diag.log') })
  const upstream = await withUpstream()
  try {
    let failNext = false
    const proxy = await startInvocationCredentialProxy({ upstreamBaseUrl: upstream.url, credential: 'fixture-private-key', credentialHeaders: [{ name: 'authorization', format: 'bearer' }] }, {
      billing: { async beforeSend() {
        if (failNext) throw Object.assign(new Error('No credit'), { errorCode: 'insufficient_credit' })
        return lease()
      } },
    })
    for (let index = 0; index < 6; index += 1) await send(proxy, { messages: [] })
    // Six successes: the first three land verbatim, the rest fold into one
    // window closure on the next flush (3 + closure < 6 lines).
    flushCoalescedDiagEvents()
    const successes = admissionRecords().filter(row => row.ok === true)
    expect(successes).toHaveLength(4)
    const closures = successes.filter(row => typeof row.suppressedCount === 'number')
    expect(closures).toEqual([expect.objectContaining({ ok: true, suppressedCount: 3 })])
    // Now one rejection: it is never sampled away, even amid folded successes.
    failNext = true
    const body = await send(proxy, { messages: [] })
    expect(body).toContain('POLO_INSUFFICIENT_CREDIT')
    flushCoalescedDiagEvents()
    const failures = admissionRecords().filter(row => row.ok === false)
    expect(failures).toEqual([expect.objectContaining({ ok: false, errorCode: 'insufficient_credit' })])
    await proxy.close()
  } finally { await proxyClose(upstream) }
}, 20000)

test('four rejections in one coalescing window all land verbatim (never folded, never budget-sampled)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-proxy-observability-failures-')); dirs.push(dir)
  enableDiagLog({ filePath: join(dir, 'logs', 'diag.log') })
  const upstream = await withUpstream()
  try {
    const proxy = await startInvocationCredentialProxy({ upstreamBaseUrl: upstream.url, credential: 'fixture-private-key', credentialHeaders: [{ name: 'authorization', format: 'bearer' }] }, {
      billing: { async beforeSend() { throw Object.assign(new Error('No credit'), { errorCode: 'insufficient_credit' }) } },
    })
    // POO-409 re-review N3: a burst of ok:false admission records through the
    // real proxy — every one lands verbatim while the ok:true family folds.
    for (let index = 0; index < 4; index += 1) {
      const body = await send(proxy, { messages: [] })
      expect(body).toContain('POLO_INSUFFICIENT_CREDIT')
    }
    flushCoalescedDiagEvents()
    const failures = admissionRecords().filter(row => row.ok === false)
    expect(failures).toHaveLength(4)
    expect(failures.every(row => typeof row.suppressedCount !== 'number')).toBe(true)
    expect(failures.every(row => row.errorCode === 'insufficient_credit')).toBe(true)
    await proxy.close()
  } finally { await proxyClose(upstream) }
}, 20000)
