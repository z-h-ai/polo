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

function startUpstreamServer(
  respond: (response: http.ServerResponse) => void,
): Promise<{ server: http.Server; url: string; requests: number[] }> {
  return new Promise((resolve, reject) => {
    const requests: number[] = []
    const t0 = Date.now()
    const server = http.createServer((_req, res) => {
      requests.push(Date.now() - t0)
      respond(res)
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({ server, url: `http://127.0.0.1:${port}/v1`, requests })
    })
  })
}

async function createSession(baseUrl: string, after: 'compaction' | 'setModel', apiKey = 'probe-key') {
  const root = mkdtempSync(join(tmpdir(), 'pi-retry-loopback-'))
  const cwd = join(root, 'workspace')
  const agentDir = join(root, 'agent')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const settingsManager = createPoloRetrySettingsManager(cwd, agentDir)
  const authStorage = AuthStorage.inMemory()
  const modelRegistry = ModelRegistry.create(authStorage, join(agentDir, 'models.json'))
  modelRegistry.registerProvider('probe', {
    baseUrl, api: 'openai-completions', apiKey, models: [PROBE_MODEL],
  })
  const model = modelRegistry.find('probe', 'probe-model')!
  const { session } = await createAgentSession({
    cwd, agentDir, authStorage, modelRegistry, tools: [], noTools: 'all',
    sessionManager: PiSessionManager.inMemory(cwd), settingsManager, model,
  } as never)
  // Production sequence: PiAgent.spawnSubprocess sends set_auto_compaction on
  // every spawn (main session); queryLlm additionally setModel (ephemeral).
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
