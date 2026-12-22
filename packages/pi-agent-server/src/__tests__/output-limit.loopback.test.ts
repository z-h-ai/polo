import { describe, expect, it } from 'bun:test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AuthStorage,
  createAgentSession,
  ModelRegistry,
  SessionManager as PiSessionManager,
} from '@mariozechner/pi-coding-agent'
import { startInvocationCredentialProxy, type InvocationCredentialProxy } from '../../../shared/src/credentials/invocation-credential-proxy.ts'
import { createPoloRetrySettingsManager } from '../retry-policy.ts'
import { createOutputLimitPolicy, installOutputLimitStream, type OutputLimitHooks } from '../turn-runtime/output-limit.ts'
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts'

/**
 * POO-479 unit 1 — wire assertions over the REAL request path (no network):
 * real pi-coding-agent SDK session + real pi-ai provider stack + in-process
 * admission proxy + fake upstream, mirroring the POO-439 loopback fixture
 * (retry-loopback-behaviour.test.ts). A streamFn stub cannot prove this —
 * the point is what pi-ai actually puts on the wire.
 *
 * Contract (plan Q1):
 *  - every request explicitly sends the REGISTERED limit; the proxy's
 *    requestBounds.maxOutputTokens (the billing reservation) equals it too;
 *  - a gateway 400 (non-overflow/auth/rate-limit shape) transparently resends
 *    at the first downgrade-ladder value strictly below the rejected one —
 *    the swallowed attempt never reaches the agent loop as an error;
 *  - rejected at the last rung → the ORIGINAL error surfaces;
 *  - `TURN_RUNTIME_FLAGS.outputLimit === 'sdk_default'` rolls back to the
 *    SDK behaviour: min(registered, 32000) goes on the wire.
 */

const SSE_BODY = [
  'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }] }),
  'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
  'data: [DONE]',
  '',
].join('\n\n')

interface UpstreamAttempt {
  maxTokens: number | undefined
  maxCompletionTokens: number | undefined
  /** pi-ai picks the wire field per compat detection (max_tokens vs max_completion_tokens). */
  cap: number | undefined
}

function startUpstreamServer(
  shouldReject: (attempt: { cap?: number }) => boolean,
): Promise<{ server: http.Server; url: string; attempts: UpstreamAttempt[] }> {
  return new Promise((resolve, reject) => {
    const attempts: UpstreamAttempt[] = []
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', chunk => { raw += String(chunk) })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { max_tokens?: number; max_completion_tokens?: number }
        const attempt = {
          maxTokens: body.max_tokens,
          maxCompletionTokens: body.max_completion_tokens,
          cap: body.max_tokens ?? body.max_completion_tokens,
        }
        attempts.push(attempt)
        if (shouldReject(attempt)) {
          // The 400 body mirrors the REAL staging gateway shape probed for
          // POO-479 (plan §1): an opaque "http 400: " with no detail. openai-node
          // surfaces that as the message "400 http 400: ". A truly EMPTY body
          // would read as "400 status code (no body)" — which the SDK's own
          // overflow word list (Cerebras pattern) classifies as context overflow
          // and triggers engine auto-compaction; the probed gateway shape stays
          // out of every overflow list, so only POO-479's ladder reacts.
          res.writeHead(400, { 'content-type': 'application/json', 'x-should-retry': 'false' })
          res.end(JSON.stringify({ error: { message: 'http 400: ', type: 'invalid_request_error' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(SSE_BODY)
      })
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({ server, url: `http://127.0.0.1:${port}/v1`, attempts })
    })
  })
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise(resolve => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

function probeModel(id: string, maxTokens: number) {
  return {
    id,
    name: id,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens,
  }
}

/**
 * Production shape: real SDK session, pinned retry settings (a failed turn
 * must END — the SDK's conversation layer must not add requests behind our
 * back), output-limit wrapper installed right after creation.
 */
async function createLimitedSession(params: {
  baseUrl: string
  apiKey: string
  modelId: string
  maxTokens: number
  hooks?: OutputLimitHooks
}) {
  const root = mkdtempSync(join(tmpdir(), 'pi-output-limit-'))
  const cwd = join(root, 'workspace')
  const agentDir = join(root, 'agent')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const settingsManager = createPoloRetrySettingsManager(cwd, agentDir)
  const authStorage = AuthStorage.inMemory()
  const modelRegistry = ModelRegistry.create(authStorage, join(agentDir, 'models.json'))
  modelRegistry.registerProvider('probe', {
    baseUrl: params.baseUrl,
    api: 'openai-completions',
    apiKey: params.apiKey,
    models: [probeModel(params.modelId, params.maxTokens)],
  })
  const model = modelRegistry.find('probe', params.modelId)!
  const { session } = await createAgentSession({
    cwd, agentDir, authStorage, modelRegistry, tools: [], noTools: 'all',
    sessionManager: PiSessionManager.inMemory(cwd), settingsManager, model,
  } as never)
  installOutputLimitStream(session, createOutputLimitPolicy(), params.hooks ?? {})
  // session.prompt() returns BEFORE the SDK event queue drains (plan §1), so
  // message/state assertions must wait for the agent run to actually end.
  const turnEndPromise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for agent_end')), 15_000)
    session.subscribe((ev: { type: string }) => {
      if (ev.type !== 'agent_end') return
      clearTimeout(timer)
      resolve()
    })
  })
  return {
    session,
    async prompt() {
      let promptError = ''
      try { await session.prompt('hi') } catch (e) { promptError = String((e as Error).message) }
      await turnEndPromise
      return promptError
    },
    lastAssistant(): { stopReason?: string; errorMessage?: string; content?: Array<{ type: string; text?: string }> } | undefined {
      const messages = (session as unknown as { messages: Array<{ role: string; stopReason?: string; errorMessage?: string; content?: Array<{ type: string; text?: string }> }> }).messages
      return [...messages].reverse().find(m => m.role === 'assistant')
    },
    cleanup() {
      session.dispose()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/** Fake billing lease — the admission records requestBounds and waves it through. */
function recordingBilling(admissions: Array<{ model: string | undefined; maxOutputTokens: number }>) {
  return {
    async beforeSend(facts: { model: string; requestBounds: { maxOutputTokens: number } }) {
      admissions.push({ model: facts.model, maxOutputTokens: facts.requestBounds.maxOutputTokens })
      return {
        providerCorrelation: { header: 'X-Polo-Request-Id' as const, nonce: 'a'.repeat(32) },
        assertCurrent() {},
        stage: async () => {},
        settle: async () => {},
      }
    },
  }
}

async function withProxyAndUpstream(
  reject: (attempt: { cap?: number }) => boolean,
  admissions: Array<{ model: string | undefined; maxOutputTokens: number }>,
  run: (endpoint: { url: string; capability: string; attempts: UpstreamAttempt[] }) => Promise<void>,
) {
  const upstream = await startUpstreamServer(reject)
  const proxy = await startInvocationCredentialProxy(
    {
      upstreamBaseUrl: upstream.url,
      credential: 'managed-real-secret',
      credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
    },
    { billing: recordingBilling(admissions) as never },
  )
  try {
    await run({ url: `${proxy.url}/v1`, capability: proxy.capability, attempts: upstream.attempts })
  } finally {
    await proxy.close()
    await closeServer(upstream.server)
  }
}

describe('POO-479 output limit over a loopback upstream', () => {
  it('OL-01 registered values reach the wire AND the billing reservation (65536 / 131072 / out-of-table 32000)', { timeout: 30000 }, async () => {
    const admissions: Array<{ model: string | undefined; maxOutputTokens: number }> = []
    const issued: Array<{ model: string; maxTokens: number | undefined }> = []
    await withProxyAndUpstream(() => false, admissions, async endpoint => {
      for (const [modelId, maxTokens] of [
        ['registered-65536', 65_536],
        ['registered-131072', 131_072],
        ['out-of-table-32000', 32_000],
      ] as const) {
        const s = await createLimitedSession({
          baseUrl: endpoint.url,
          apiKey: endpoint.capability,
          modelId,
          maxTokens,
          hooks: { onRequestIssued: info => issued.push({ ...info }) },
        })
        try {
          const promptError = await s.prompt()
          expect(promptError).toBe('')
          // Upstream saw exactly the registered value as the request's output cap…
          expect(endpoint.attempts).toHaveLength(1)
          expect(endpoint.attempts[0]!.cap).toBe(maxTokens)
          // …and the proxy reserved exactly that output allowance.
          expect(admissions).toHaveLength(1)
          expect(admissions[0]!.maxOutputTokens).toBe(maxTokens)
          // The hook saw the request issued with the registered cap.
          expect(issued.at(-1)).toEqual({ model: modelId, maxTokens })
          admissions.length = 0
          endpoint.attempts.length = 0
        } finally {
          s.cleanup()
        }
      }
    })
  })

  it('OL-02 upstream rejects >16384 with an empty-body 400: transparent resend 65536 → 32000 → 16384, then success', { timeout: 30000 }, async () => {
    const admissions: Array<{ model: string | undefined; maxOutputTokens: number }> = []
    await withProxyAndUpstream(attempt => (attempt.cap ?? 0) > 16_384, admissions, async endpoint => {
      const s = await createLimitedSession({ baseUrl: endpoint.url, apiKey: endpoint.capability, modelId: 'registered-65536', maxTokens: 65_536 })
      try {
        const promptError = await s.prompt()
        expect(promptError).toBe('')
        // The rejected attempts never reach the agent loop: exactly ONE
        // successful assistant message, and the wire sequence is the ladder.
        expect(endpoint.attempts.map(a => a.cap)).toEqual([65_536, 32_000, 16_384])
        // Every attempt opened its own admission at the value it sent.
        expect(admissions.map(a => a.maxOutputTokens)).toEqual([65_536, 32_000, 16_384])
        const last = s.lastAssistant()
        expect(last?.stopReason).toBe('stop')
        expect(last?.content?.[0]?.text).toBe('hi')
      } finally {
        s.cleanup()
      }
    })
  })

  it('OL-03 out-of-table 32000 rejected: 32000 → 16384 → 8192, and the ORIGINAL error surfaces from 8192', { timeout: 30000 }, async () => {
    const admissions: Array<{ model: string | undefined; maxOutputTokens: number }> = []
    await withProxyAndUpstream(attempt => (attempt.cap ?? 0) > 0, admissions, async endpoint => {
      const s = await createLimitedSession({ baseUrl: endpoint.url, apiKey: endpoint.capability, modelId: 'out-of-table-32000', maxTokens: 32_000 })
      try {
        await s.prompt()
        // Two cheap resends, then the original error propagates — no fourth
        // request (the ladder has no rung below 8192).
        expect(endpoint.attempts.map(a => a.cap)).toEqual([32_000, 16_384, 8_192])
        expect(admissions.map(a => a.maxOutputTokens)).toEqual([32_000, 16_384, 8_192])
        const last = s.lastAssistant()
        expect(last?.stopReason).toBe('error')
        expect(last?.errorMessage ?? '').toContain('http 400')
      } finally {
        s.cleanup()
      }
    })
  })

  it('OL-04 outputLimit=sdk_default rolls back to the SDK cap: min(registered, 32000) on the wire', { timeout: 30000 }, async () => {
    const admissions: Array<{ model: string | undefined; maxOutputTokens: number }> = []
    const previous = TURN_RUNTIME_FLAGS.outputLimit
    TURN_RUNTIME_FLAGS.outputLimit = 'sdk_default'
    try {
      await withProxyAndUpstream(() => false, admissions, async endpoint => {
        const s = await createLimitedSession({ baseUrl: endpoint.url, apiKey: endpoint.capability, modelId: 'registered-65536', maxTokens: 65_536 })
        try {
          const promptError = await s.prompt()
          expect(promptError).toBe('')
          // No explicit cap from the wrapper: pi-ai's own fallback
          // min(model.maxTokens, 32000) = 32000 is what went out.
          expect(endpoint.attempts.map(a => a.cap)).toEqual([32_000])
          expect(admissions.map(a => a.maxOutputTokens)).toEqual([32_000])
          expect(s.lastAssistant()?.stopReason).toBe('stop')
        } finally {
          s.cleanup()
        }
      })
    } finally {
      TURN_RUNTIME_FLAGS.outputLimit = previous
    }
  })
})
