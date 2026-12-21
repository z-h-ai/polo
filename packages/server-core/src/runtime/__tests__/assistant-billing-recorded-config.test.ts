import { afterEach, expect, test } from 'bun:test'
import { createServer } from 'node:http'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdminClient } from '@polo-ai/shared/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import { AssistantBillingCoordinator } from '../assistant-billing'
import { createAssistantBillingTransport } from '../assistant-billing-transport'

// POO-409 review H2: the coordinator is fed by the RECORDED real Admin
// /api/auth/config payload (POO-408 dev track) over real HTTP. The real
// server advertises preparation and settlement and NEVER
// assistantRecoveryVersion — so the deferred `admitted/` journal protocol
// must stay dormant even though this coordinator owns an admitted/ outbox:
// the client keeps the legacy journal timing (intent already in the ROOT
// directory when the prepare request arrives) and never journals into
// admitted/.
const RECORDED_ADMIN_CONFIG = { phoneAuthEnabled: false, assistantPreparationVersion: 1, assistantSettlementVersion: 1, selfRegistrationEnabled: true, browserLoginEnabled: true }

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))

test('the recorded real Admin config keeps the deferred journal dormant (legacy timing, root directory)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-recorded-config-')); dirs.push(dir)
  const admittedDir = join(dir, 'admitted')
  const unexpectedHops: string[] = []
  let journaledAtPrepare = -1
  let prepareBody: { runId?: string } | undefined
  let settleBody: { usage?: { runId?: string }; status?: string } | undefined
  let configHits = 0
  const server = createServer(async (req, res) => {
    let text = ''; for await (const b of req) text += b
    const input = text ? JSON.parse(text) : {}
    const path = req.url || '/'
    const json = (status: number, body: unknown) => { if (!res.destroyed) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) } }
    if (req.method === 'GET' && path === '/api/auth/config') { configHits += 1; return json(200, RECORDED_ADMIN_CONFIG) }
    if (req.method === 'POST' && path === '/api/billing/assistant-requests') {
      prepareBody = input
      // The intent must already be durably staged in the ROOT journal at the
      // moment the prepare hits the wire (legacy timing, review H2).
      journaledAtPrepare = readdirSync(dir).filter(n => n.endsWith('.json')).length
      return json(201, { request: { requestId: input.admission.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false, runId: input.runId })
    }
    if (req.method === 'POST' && /^\/api\/billing\/assistant-requests\/[^/]+\/settlement$/.test(path)) {
      settleBody = input
      return json(200, { receipt: { requestId: input.usage.requestId }, recorded: true, idempotent: false, settlement: 'confirmed' })
    }
    // The recorded config must drive the v2 journey end to end: any legacy
    // hop here (fallback start/admit/report/finish) fails the assertions.
    unexpectedHops.push(`${req.method} ${path}`)
    json(500, { error: 'fixture_unexpected' })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: origin }
    const client = new AdminClient(origin)
    // The recorded payload resolves exactly preparation+settlement, recovery
    // dormant — asserted through the real client before the journey runs.
    expect(await client.getAssistantBillingCapabilities()).toEqual({ preparation: true, recovery: false, settlement: true })
    const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
    const admitted = new BillingOutbox<AssistantBillingJournalScope>(admittedDir)
    const transport = createAssistantBillingTransport(async original => {
      if (original.accountId !== scope.accountId || original.adminOrigin !== origin) throw new Error('wrong original scope')
      return { client, accessToken: 'recorded-config-token' }
    })
    const coordinator = new AssistantBillingCoordinator(outbox, () => transport, Date.now, Math.random, admitted)
    const facts = { model: 'recorded-model', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'b'.repeat(64) }
    const result = { inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, provenance: 'provider_final' as const, outputDisposition: 'usable' as const, actualModel: 'recorded-model', providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'provider-request', responseStatus: 200 } }
    const lease = await coordinator.hooks(scope, () => true).beforeSend(facts)
    expect(journaledAtPrepare).toBe(1)
    expect(prepareBody?.runId).toBe(lease.runId)
    await lease.stage(result)
    await lease.settle()
    // The negotiated settlement contract answered the one combined settle;
    // no legacy report/finish hop was ever needed.
    expect(settleBody?.usage?.runId).toBe(lease.runId)
    expect(settleBody?.status).toBe('completed')
    expect(unexpectedHops).toEqual([])
    // Nothing ever entered the deferred admitted/ journal, and the root
    // entry retired cleanly after the settle.
    expect(admitted.entries(scope.accountId, origin)).toHaveLength(0)
    expect(outbox.entries(scope.accountId, origin)).toHaveLength(0)
    expect(readdirSync(dir).filter(n => n.endsWith('.json'))).toHaveLength(0)
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
