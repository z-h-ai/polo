import { afterEach, expect, test } from 'bun:test'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdminClient } from '@polo-ai/shared/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '../../../../shared/src/admin/billing-outbox'
import { AssistantBillingCoordinator } from '../assistant-billing'
import { createAssistantBillingTransport } from '../assistant-billing-transport'

// POO-409 re-review N2: a hung `/api/auth/config` used to hold every admission
// on the full request deadline. The interface-discovery probe is now raced
// against a short deadline — a lost race is treated exactly like a failed
// probe (all-false capabilities → the legacy two-step) and is negatively
// cached for a short window, so subsequent admissions skip the wait entirely.
// Real HTTP against an endpoint that never answers.

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))

const facts = { model: 'probe-timeout-model', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'b'.repeat(64) }
const result = { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, provenance: 'provider_final' as const, outputDisposition: 'usable' as const, actualModel: 'probe-timeout-model', providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'provider-request', responseStatus: 200 } }

test('a hanging config endpoint loses the probe race, rides the legacy two-step, and is negatively cached', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-probe-timeout-'))
  dirs.push(dir)
  let configHits = 0
  const unexpected: string[] = []
  const server = createServer(async (req, res) => {
    const path = req.url || '/'
    if (req.method === 'GET' && path === '/api/auth/config') { configHits += 1; return /* hang forever */ }
    let text = ''; for await (const b of req) text += b
    const input = text ? JSON.parse(text) : {}
    const json = (status: number, body: unknown) => { if (!res.destroyed) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) } }
    if (req.method === 'POST' && path === '/api/billing/runs') return json(201, { run: { runId: input.runId, status: 'running' }, idempotent: false })
    if (req.method === 'POST' && /\/requests$/.test(path)) return json(201, { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false })
    if (req.method === 'POST' && path === '/api/billing/usage') return json(200, { receipt: { requestId: input.requestId }, recorded: true, idempotent: false, settlement: 'confirmed' })
    if (req.method === 'PATCH' && /^\/api\/billing\/runs\/[^/]+$/.test(path)) { const runId = path.split('/')[4]!; return json(200, { run: { runId, status: input.status }, idempotent: false }) }
    unexpected.push(`${req.method} ${path}`)
    json(500, { error: 'fixture_unexpected' })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: origin }
    const transport = createAssistantBillingTransport(async original => {
      if (original.accountId !== scope.accountId || original.adminOrigin !== origin) throw new Error('wrong original scope')
      return { client: new AdminClient(origin), accessToken: 'probe-timeout-token' }
    })
    const coordinator = new AssistantBillingCoordinator(new BillingOutbox<AssistantBillingJournalScope>(dir), () => transport)
    // First admission: the probe waits at most the short race deadline, never
    // the transport's full request deadline, then the legacy two-step runs.
    const startedAt = Date.now()
    const lease = await coordinator.hooks(scope, () => true).beforeSend(facts)
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeGreaterThanOrEqual(2_000) // the race actually waited
    expect(elapsed).toBeLessThan(10_000) // far below the 15s request deadline
    expect(configHits).toBe(1)
    await lease.stage(result)
    await lease.settle() // legacy report + finish over the real chain
    // Second admission inside the negative-cache window: no new probe request
    // is sent and no probe wait is paid.
    const secondStartedAt = Date.now()
    const second = await coordinator.hooks(scope, () => true).beforeSend(facts)
    expect(Date.now() - secondStartedAt).toBeLessThan(2_000)
    expect(configHits).toBe(1)
    await second.stage(result)
    await second.settle()
    expect(unexpected).toEqual([])
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}, 30000)
