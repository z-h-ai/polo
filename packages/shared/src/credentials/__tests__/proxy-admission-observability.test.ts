import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { enableDiagLog, disableDiagLog } from '../../diagnostics/diag-log'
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
    expect(JSON.stringify(record)).not.toContain('fixture-private-key')
  } finally { await proxyClose(upstream) }
}, 15000)

async function proxyClose(upstream: { close: () => Promise<void> }): Promise<void> { await upstream.close() }
