import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { enableDebug } from '../../../../shared/src/utils/debug'
import type { AssistantBillingJournalScope } from '../../../../shared/src/admin/billing-outbox'
import type { AdminClient } from '../../../../shared/src/admin'
import { createAssistantBillingTransport } from '../assistant-billing-transport'

// POO-409 W0: every trusted billing HTTP hop carries one bounded observability
// line — monotonic duration and the machine errorCode only. No token, no
// request body, no receipt content and no path may ever ride these lines.
const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: 'https://admin.example' }
const admitted = { request: { requestId: 'a'.repeat(32), state: 'admitted' as const, providerCorrelation: { header: 'X-Polo-Request-Id' as const, nonce: 'a'.repeat(32) } }, idempotent: false }

afterEach(() => { process.stderr.write = originalWrite })
const originalWrite = process.stderr.write.bind(process.stderr)

function capture(calls: { client: Partial<AdminClient> } ): { lines: string[]; transport: ReturnType<typeof createAssistantBillingTransport> } {
  const lines: string[] = []
  enableDebug()
  process.stderr.write = (chunk: unknown) => { lines.push(String(chunk)); return true }
  const transport = createAssistantBillingTransport(async () => ({ client: calls.client as AdminClient, accessToken: 'fixture-token' }))
  return { lines, transport }
}

test('every billing hop logs phase, monotonic duration and error code without payload', async () => {
  const { lines, transport } = capture({
    client: {
      startAssistantRun: async () => ({ run: { runId: '0'.repeat(32), status: 'running' as const } }),
      admitAppRequest: async () => admitted,
      recordAppUsage: async () => { throw new AdminFailure('Usage refused', 'insufficient_credit', 402) },
    },
  })
  await transport.start(scope, { subjectKind: 'polo_assistant', productSpaceId: scope.productSpaceId, runId: '0'.repeat(32) })
  await transport.admit(scope, '0'.repeat(32), await admissionInput())
  await expect(transport.report(scope, await usageInput())).rejects.toThrow()
  const started = lines.filter(line => line.includes('[assistant-billing]'))
  expect(started.length).toBe(3)
  expect(started.some(line => line.includes('"phase":"start"') && line.includes('"ok":true'))).toBe(true)
  expect(started.some(line => line.includes('"phase":"admit"') && line.includes('"ok":true'))).toBe(true)
  const failed = started.find(line => line.includes('"phase":"report"') && line.includes('"ok":false'))
  expect(failed).toBeDefined()
  expect(failed).toContain('"errorCode":"insufficient_credit"')
  // Durations are monotonic-clock readings, not wall timestamps.
  expect(started.every(line => /"durationMs":\d+(\.\d+)?/.test(line))).toBe(true)
  // Privacy: the access token and the receipt/model payload never leave this boundary.
  const joined = started.join('')
  expect(joined).not.toContain('fixture-token')
  expect(joined).not.toContain('deepseek-chat')
  expect(joined).not.toContain(scope.accountId)
  expect(joined).not.toContain(scope.productSpaceId)
})

class AdminFailure extends Error {
  constructor(message: string, readonly errorCode: string, readonly status?: number) { super(message) }
}

async function admissionInput() {
  return {
    productSpaceId: scope.productSpaceId,
    requestId: 'a'.repeat(32),
    model: 'deepseek-chat',
    hostRequestId: `host-${randomUUID()}`,
    transportBaseUrl: 'https://provider.example/v1',
    credentialFingerprint: 'b'.repeat(64),
  }
}

async function usageInput() {
  return {
    productSpaceId: scope.productSpaceId,
    runId: '0'.repeat(32),
    requestId: 'a'.repeat(32),
    inputTokens: 10,
    outputTokens: 2,
    outputDisposition: 'usable' as const,
    provenance: 'provider_final' as const,
    providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'provider-request', responseStatus: 200 },
  }
}
