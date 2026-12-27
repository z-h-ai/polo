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

/**
 * POO-439 behavioural proof over a loopback fake upstream (no network):
 * the PINNED retry policy must hold on the REAL request path, where the
 * streamFn-stub tests cannot see it — the provider SDK's own retries live
 * inside pi-ai's openai-completions client.
 *
 * Contract (ruling 2026-12-20): model-call layer retries ON (≤2 SDK
 * retries → ≤3 requests, SDK default 0.5s doubling backoff, done well
 * within 5s), conversation layer OFF (no auto_retry events). The
 * in-flight-limit 409 must cost exactly ONE request — the credential proxy
 * stamps `x-should-retry: false` on its own 409 and the SDKs obey it.
 */

const PROBE_MODEL = {
  id: 'probe-model',
  name: 'Probe',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200000,
  maxTokens: 8192,
}

const IN_FLIGHT_LIMIT_BODY = 'POLO_IN_FLIGHT_LIMIT: Too many requests in progress. Please try again shortly.'

/** Minimal successful SSE completion (content 'hi', finish_reason stop). */
const SSE_STOP = [
  'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }] }),
  'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
  'data: [DONE]',
  '',
].join('\n\n')

function startUpstreamServer(
  respond: (response: http.ServerResponse) => void,
): Promise<{ server: http.Server; url: string; requests: number[]; bodies: Array<{ maxTokens?: number; maxCompletionTokens?: number }> }> {
  return new Promise((resolve, reject) => {
    const requests: number[] = []
    const bodies: Array<{ maxTokens?: number; maxCompletionTokens?: number }> = []
    const t0 = Date.now()
    const server = http.createServer((req, res) => {
      requests.push(Date.now() - t0)
      let raw = ''
      req.on('data', chunk => { raw += String(chunk) })
      req.on('end', () => {
        try {
          const body = JSON.parse(raw || '{}') as { max_tokens?: number; max_completion_tokens?: number }
          bodies.push({ maxTokens: body.max_tokens, maxCompletionTokens: body.max_completion_tokens })
        } catch {
          bodies.push({})
        }
        respond(res)
      })
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({ server, url: `http://127.0.0.1:${port}/v1`, requests, bodies })
    })
  })
}

async function createSession(
  baseUrl: string,
  after: 'compaction' | 'setModel',
  apiKey = 'probe-key',
  modelOverride?: Partial<typeof PROBE_MODEL>,
) {
  const root = mkdtempSync(join(tmpdir(), 'pi-retry-loopback-'))
  const cwd = join(root, 'workspace')
  const agentDir = join(root, 'agent')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  // POO-569 B0: production shape — the manager reads the ACTIVE model through
  // the closure, so the summary request cap derives from PROBE_MODEL
  // (window 200000, maxTokens 8192 → summaryReserve 8192 → cap 6553).
  let activeModel: typeof PROBE_MODEL | undefined
  const settingsManager = createPoloRetrySettingsManager(cwd, agentDir, () => activeModel)
  const authStorage = AuthStorage.inMemory()
  const modelRegistry = ModelRegistry.create(authStorage, join(agentDir, 'models.json'))
  modelRegistry.registerProvider('probe', {
    baseUrl, api: 'openai-completions', apiKey, models: [{ ...PROBE_MODEL, ...modelOverride }],
  })
  const model = modelRegistry.find('probe', 'probe-model')!
  activeModel = model
  const { session } = await createAgentSession({
    cwd, agentDir, authStorage, modelRegistry, tools: [], noTools: 'all',
    sessionManager: PiSessionManager.inMemory(cwd), settingsManager, model,
  } as never)
  // POO-479 unit 2: set_auto_compaction has LEFT the production spawn
  // sequence (engine auto-compaction is pinned OFF on the settings manager);
  // only queryLlm's setModel remains. The 'compaction' variant stays as a
  // defensive check of the setter-driven save path.
  if (after === 'compaction') session.setAutoCompactionEnabled(true)
  if (after === 'setModel') await session.setModel(model)
  return {
    session,
    starts: [] as { attempt: number; delayMs: number }[],
    ends: [] as { success: boolean; finalError?: string }[],
    watch() {
      session.subscribe((ev: { type: string; attempt?: number; delayMs?: number; success?: boolean; finalError?: string }) => {
        if (ev.type === 'auto_retry_start') this.starts.push({ attempt: ev.attempt!, delayMs: ev.delayMs! })
        if (ev.type === 'auto_retry_end') this.ends.push({ success: ev.success!, finalError: ev.finalError })
      })
    },
    async prompt() {
      let promptError = ''
      try { await session.prompt('hi') } catch (e) { promptError = String((e as Error).message) }
      return promptError
    },
    cleanup() {
      session.dispose()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise(resolve => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

describe('POO-439 retry behaviour over a loopback upstream', () => {
  it('RTY-02 main session: a 503 costs exactly 3 requests (1 + 2 SDK retries), well under 5s, no auto_retry', { timeout: 30000 }, async () => {
    const upstream = await startUpstreamServer(res => {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'upstream overloaded', type: 'server_error' } }))
    })
    const s = await createSession(upstream.url, 'compaction')
    try {
      s.watch()
      const started = Date.now()
      await s.prompt()
      const elapsed = Date.now() - started
      expect(upstream.requests).toHaveLength(3)
      // The provider SDK's default backoff: ~0.5s then ~1s.
      expect(elapsed).toBeLessThan(5000)
      // The conversation layer stays silent: no retry events at all.
      expect(s.starts).toHaveLength(0)
      expect(s.ends).toHaveLength(0)
    } finally {
      s.cleanup()
      await closeServer(upstream.server)
    }
  })

  it('RTY-02 ephemeral (queryLlm) sequence: a 503 costs exactly 3 requests, no auto_retry', { timeout: 30000 }, async () => {
    const upstream = await startUpstreamServer(res => {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'upstream overloaded', type: 'server_error' } }))
    })
    const s = await createSession(upstream.url, 'setModel')
    try {
      s.watch()
      const started = Date.now()
      await s.prompt()
      const elapsed = Date.now() - started
      expect(upstream.requests).toHaveLength(3)
      expect(elapsed).toBeLessThan(5000)
      expect(s.starts).toHaveLength(0)
      expect(s.ends).toHaveLength(0)
    } finally {
      s.cleanup()
      await closeServer(upstream.server)
    }
  })

  it('RTY-03: an in-flight-limit 409 carrying x-should-retry: false costs exactly 1 request', { timeout: 30000 }, async () => {
    // Header-level proof with the REAL provider SDK: the openai client (and
    // the anthropic one alike) honours `x-should-retry: false` over its
    // default "retry 409 twice" — this is the mechanism the credential
    // proxy relies on.
    const upstream = await startUpstreamServer(res => {
      res.writeHead(409, { 'content-type': 'text/plain; charset=utf-8', 'x-should-retry': 'false' })
      res.end(IN_FLIGHT_LIMIT_BODY)
    })
    const s = await createSession(upstream.url, 'compaction')
    try {
      s.watch()
      const started = Date.now()
      await s.prompt()
      const elapsed = Date.now() - started
      expect(upstream.requests).toHaveLength(1)
      expect(elapsed).toBeLessThan(5000)
      expect(s.starts).toHaveLength(0)
    } finally {
      s.cleanup()
      await closeServer(upstream.server)
    }
  })

  it('POO-479: an overflow-shaped 400 costs exactly ONE request — no compact-and-retry, no engine continue', { timeout: 30000 }, async () => {
    // Pre-POO-479 the SDK classified the overflow error, ran its own compact
    // (the summary request = a SECOND HTTP request) and agent.continue()'d
    // (a third). With engine autonomy pinned OFF, the error takes the plain
    // error path: one request, no compaction events, no auto-retry. The
    // adversarial session.setAutoCompactionEnabled(true) in the fixture (the
    // old production spawn sequence) must stay pinned down.
    const upstream = await startUpstreamServer(res => {
      res.writeHead(400, { 'content-type': 'application/json', 'x-should-retry': 'false' })
      res.end(JSON.stringify({ error: { message: 'prompt is too long: 500000 tokens > 200000 maximum' } }))
    })
    const s = await createSession(upstream.url, 'compaction')
    try {
      s.watch()
      const compactionEvents: string[] = []
      s.session.subscribe((ev: { type: string }) => {
        if (ev.type === 'compaction_start' || ev.type === 'compaction_end') compactionEvents.push(ev.type)
      })
      expect(s.session.autoCompactionEnabled).toBe(false)
      const promptError = await s.prompt()
      expect(promptError).toBe('')
      expect(upstream.requests).toHaveLength(1)
      expect(compactionEvents).toEqual([])
      expect(s.starts).toHaveLength(0)
      expect(s.ends).toHaveLength(0)
      const messages = (s.session as unknown as { messages: Array<{ role: string; stopReason?: string; errorMessage?: string }> }).messages
      const lastError = [...messages].reverse().find(m => m.role === 'assistant' && m.stopReason === 'error')
      expect(lastError?.errorMessage ?? '').toContain('prompt is too long')
    } finally {
      s.cleanup()
      await closeServer(upstream.server)
    }
  })

  it('POO-479: a successful turn with usage over the compaction threshold fires NO summary request', { timeout: 30000 }, async () => {
    // 30010 context tokens against a 40000 declared window: the threshold
    // (40000 − 16384 = 23616) IS crossed — with the engine unpinned this
    // produced compaction_start + a summary HTTP request right after
    // agent_end. Pinned: the turn ends, exactly one request ever leaves.
    const finishedChunk = {
      id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 30000, completion_tokens: 10 },
    }
    const sse = [
      'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }] }),
      'data: ' + JSON.stringify(finishedChunk),
      'data: [DONE]',
      '',
    ].join('\n\n')
    const upstream = await startUpstreamServer(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse)
    })
    const s = await createSession(upstream.url, 'compaction', 'probe-key', { contextWindow: 40_000 })
    try {
      const compactionEvents: string[] = []
      s.session.subscribe((ev: { type: string }) => {
        if (ev.type === 'compaction_start' || ev.type === 'compaction_end') compactionEvents.push(ev.type)
      })
      await s.prompt()
      expect(upstream.requests).toHaveLength(1)
      expect(compactionEvents).toEqual([])
    } finally {
      s.cleanup()
      await closeServer(upstream.server)
    }
  })

  it('POO-479: manual /compact still works — the summary request goes out despite the pin', { timeout: 30000 }, async () => {
    // session.compact() is NOT affected by enabled:false (agent-session.js
    // manual path): it issues its own summary request whose cap comes from
    // the reserveTokens the pinned manager carries. POO-569 B0: that reserve
    // is the per-model DERIVED summary reserve (PROBE_MODEL: window 200000,
    // maxTokens 8192 → summaryReserve 8192, cap floor(0.8 × 8192) = 6553) —
    // proving the pin keeps the derived values live for the manual flow.
    const upstream = await startUpstreamServer(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(SSE_STOP)
    })
    const s = await createSession(upstream.url, 'compaction')
    try {
      await s.prompt()
      expect(upstream.requests).toHaveLength(1)
      const compactionEvents: string[] = []
      s.session.subscribe((ev: { type: string; reason?: string }) => {
        if (ev.type === 'compaction_start' || ev.type === 'compaction_end') compactionEvents.push(`${ev.type}:${ev.reason ?? ''}`)
      })
      const result = await s.session.compact()
      // The turn request + the summary request; nothing else.
      expect(upstream.requests).toHaveLength(2)
      expect(compactionEvents).toEqual(['compaction_start:manual', 'compaction_end:manual'])
      expect(result?.summary.length).toBeGreaterThan(0)
      // The summary request cap = floor(0.8 × the derived summaryReserve 8192).
      const summaryCap = upstream.bodies[1]!.maxTokens ?? upstream.bodies[1]!.maxCompletionTokens
      expect(summaryCap).toBe(6_553)
    } finally {
      s.cleanup()
      await closeServer(upstream.server)
    }
  })

  it('RTY-03 end to end: through the REAL credential proxy, the in-flight-limit 409 costs exactly 1 request', { timeout: 30000 }, async () => {
    // Full production shape: the proxy's own admission rejection (billing
    // beforeSend throws the in_flight_limit code) is answered by the proxy
    // itself — the upstream is never contacted — and the session SDK must
    // stop after that single 409.
    let upstreamContacts = 0
    let proxyRequests = 0
    const upstream = await startUpstreamServer(res => {
      upstreamContacts++
      res.end('unexpected')
    })
    const proxy = await startInvocationCredentialProxy(
      {
        upstreamBaseUrl: upstream.url,
        credential: 'managed-real-secret',
        credentialHeaders: [{ name: 'authorization', format: 'bearer' }],
      },
      {
        billing: {
          async beforeSend() {
            // Once per request that reaches the proxy (after body parsing) —
            // a retrying SDK would show up here as a second admission.
            proxyRequests++
            const error = new Error('in-flight ceiling reached')
            ;(error as { errorCode?: string }).errorCode = 'in_flight_limit'
            throw error
          },
        } as never,
      },
    )
    const s = await createSession(`${proxy.url}/v1`, 'compaction', proxy.capability)
    const proxies: InvocationCredentialProxy[] = [proxy]
    try {
      s.watch()
      const promptError = await s.prompt()
      // Exactly ONE HTTP request reached the proxy; the upstream (the real
      // model endpoint stand-in) was never contacted — the rejection is the
      // proxy's own admission answer.
      expect(proxyRequests).toBe(1)
      expect(upstream.requests).toHaveLength(0)
      expect(upstreamContacts).toBe(0)
      // The definitive rejection reaches the session with the sentinel (the
      // turn errors; prompt() resolves and the message carries the reason).
      const messages = (s.session as unknown as { messages: Array<{ role: string; stopReason?: string; errorMessage?: string }> }).messages
      const lastError = [...messages].reverse().find(m => m.role === 'assistant' && m.stopReason === 'error')
      expect(lastError?.errorMessage ?? promptError).toContain('POLO_IN_FLIGHT_LIMIT')
      // And the SDK did not retry (the proxy's 409 said "don't").
      expect(s.starts).toHaveLength(0)
    } finally {
      s.cleanup()
      await Promise.all(proxies.map(p => p.close()))
      await closeServer(upstream.server)
    }
  })
})
