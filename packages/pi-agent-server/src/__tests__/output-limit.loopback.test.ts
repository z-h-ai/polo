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
  type AgentSession,
} from '@mariozechner/pi-coding-agent'
import { createAssistantMessageEventStream, getOverflowPatterns } from '@mariozechner/pi-ai'
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  Api,
  SimpleStreamOptions,
} from '@mariozechner/pi-ai'
import type { StreamFn } from '@mariozechner/pi-agent-core'
import { startInvocationCredentialProxy, type InvocationCredentialProxy } from '../../../shared/src/credentials/invocation-credential-proxy.ts'
import { createPoloRetrySettingsManager } from '../retry-policy.ts'
import { createOutputLimitPolicy, installOutputLimitStream, isMaxTokensRejection, type OutputLimitHooks, type OutputLimitPolicy } from '../turn-runtime/output-limit.ts'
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
 *  - the production gateway rejection shape is an EMPTY-BODY 400 — openai-node
 *    surfaces it as "400 status code (no body)" — and it transparently resends
 *    at the first downgrade-ladder value strictly below the rejected one; the
 *    swallowed attempt never reaches the agent loop as an error;
 *  - the JSON-body 400 (the "http 400: " text was the probe script's own log
 *    prefix, not gateway content) stays covered: the classifier must accept
 *    both shapes;
 *  - rejected at the last rung → the ORIGINAL error surfaces (in production
 *    shape that error reads "400 status code (no body)" — overflow-shaped,
 *    see the handoff convention in turn-runtime/params.ts);
 *  - `TURN_RUNTIME_FLAGS.outputLimit === 'sdk_default'` rolls back to the
 *    SDK behaviour: min(registered, 32000) goes on the wire.
 *
 * The second describe block hosts direct unit tests over the policy/classifier
 * and the streamFn wrapper itself (no HTTP): the Cerebras-pattern exclusion
 * branch, hook-throw isolation, the strict-downgrade resend bound and the
 * setNextRequestMaxTokens override semantics.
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
  rejectShape: 'empty-body' | 'json-body' = 'empty-body',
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
          // The PRODUCTION gateway rejection shape (POO-479 probe, plan unit 5):
          // a bare 400 with NO body at all. openai-node surfaces that as the
          // message "400 status code (no body)" — which the SDK's own overflow
          // word list (Cerebras pattern) would classify as context overflow and
          // trigger engine auto-compaction; output-limit's exclusion table
          // filters that pattern out, so only POO-479's ladder reacts. (The
          // "http 400: " text in the probe logs was the probe script's own log
          // prefix, NOT gateway content — 'json-body' keeps that shape covered
          // so the classifier stays compatible with both forms.)
          if (rejectShape === 'json-body') {
            res.writeHead(400, { 'content-type': 'application/json', 'x-should-retry': 'false' })
            res.end(JSON.stringify({ error: { message: 'http 400: ', type: 'invalid_request_error' } }))
            return
          }
          res.writeHead(400)
          res.end()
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
  rejectShape: 'empty-body' | 'json-body' = 'empty-body',
) {
  const upstream = await startUpstreamServer(reject, rejectShape)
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

  it('OL-02 upstream rejects >16384 with the PRODUCTION empty-body 400: transparent resend 65536 → 32000 → 16384, then success', { timeout: 30000 }, async () => {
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

  it('OL-03 empty-body 400 rejects EVERYTHING: ladder runs out at 8192 ([65536, 32000, 16384, 8192]) and the ORIGINAL openai-node message surfaces', { timeout: 30000 }, async () => {
    const admissions: Array<{ model: string | undefined; maxOutputTokens: number }> = []
    await withProxyAndUpstream(() => true, admissions, async endpoint => {
      const s = await createLimitedSession({ baseUrl: endpoint.url, apiKey: endpoint.capability, modelId: 'registered-65536', maxTokens: 65_536 })
      try {
        await s.prompt()
        // Three cheap resends, then the original error propagates — no fifth
        // request (the ladder has no rung below 8192).
        expect(endpoint.attempts.map(a => a.cap)).toEqual([65_536, 32_000, 16_384, 8_192])
        expect(admissions.map(a => a.maxOutputTokens)).toEqual([65_536, 32_000, 16_384, 8_192])
        const last = s.lastAssistant()
        expect(last?.stopReason).toBe('error')
        // openai-node's format for a 400 with no body at all.
        expect(last?.errorMessage ?? '').toContain('400 status code (no body)')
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

  it('OL-05 JSON-body 400 (the probe-log shape, "http 400: ") is equally ladder-worthy: 32000 → 16384 → 8192, original error surfaces', { timeout: 30000 }, async () => {
    const admissions: Array<{ model: string | undefined; maxOutputTokens: number }> = []
    // The classifier must stay compatible with BOTH 400 shapes: production is
    // the empty body (OL-02/OL-03), this keeps the JSON body from the original
    // fixture covered (the "http 400: " prefix the probe script printed).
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
    }, 'json-body')
  })
})

/**
 * Direct unit tests over the output-limit policy/classifier and the streamFn
 * wrapper — no HTTP, no real SDK session. The wrapper is installed on a fake
 * session object ({ agent: { streamFn } }) so the SAME production seam is
 * exercised while the inner streamFn is a scripted stub.
 */
describe('POO-479 output-limit policy — direct unit tests (no HTTP)', () => {
  const stubModel = {
    id: 'probe-model',
    name: 'probe-model',
    api: 'openai-completions',
    provider: 'probe',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 65_536,
  } as unknown as Model<Api>

  function stubMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
    return {
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      api: 'openai-completions',
      provider: 'probe',
      model: 'probe-model',
      usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
      ...overrides,
    }
  }

  function startEvent(): AssistantMessageEvent {
    return { type: 'start', partial: stubMessage() }
  }

  function textDeltaEvent(): AssistantMessageEvent {
    return { type: 'text_delta', contentIndex: 0, delta: 'hi', partial: stubMessage() }
  }

  function doneEvent(): AssistantMessageEvent {
    return { type: 'done', reason: 'stop', message: stubMessage({ content: [{ type: 'text', text: 'hi' }] }) }
  }

  function errorEvent(errorMessage: string): AssistantMessageEvent {
    return {
      type: 'error',
      reason: 'error',
      error: stubMessage({ stopReason: 'error', errorMessage }),
    }
  }

  /**
   * Install the production wrapper on a fake session whose inner streamFn
   * replays the scripted events per attempt, recording the options each
   * attempt actually received (what would go on the wire).
   */
  function stubHarness(params: {
    attempts: AssistantMessageEvent[][]
    hooks?: OutputLimitHooks
    policy?: OutputLimitPolicy
  }) {
    let nextAttempt = 0
    const receivedOptions: Array<SimpleStreamOptions | undefined> = []
    const inner: StreamFn = (_model, _context, options) => {
      // The script is EXHAUSTIVE: a wrapper that asks for more attempts than
      // scripted is looping (e.g. a broken strict-downgrade guard) — fail
      // loudly instead of replaying the last event group forever (which would
      // hang the runner instead of going red).
      if (nextAttempt >= params.attempts.length) {
        throw new Error(`stub: attempt ${nextAttempt + 1} exceeds the ${params.attempts.length} scripted attempt(s)`)
      }
      const events = params.attempts[nextAttempt]!
      nextAttempt++
      receivedOptions.push(options)
      const stream = createAssistantMessageEventStream()
      for (const event of events) stream.push(event)
      return stream
    }
    const session = { agent: { streamFn: inner } } as unknown as AgentSession
    const policy = params.policy ?? createOutputLimitPolicy()
    installOutputLimitStream(session, policy, params.hooks ?? {})
    return {
      receivedOptions,
      policy,
      async run(): Promise<AssistantMessageEvent[]> {
        const outer = await (session.agent.streamFn as StreamFn)(stubModel, { messages: [] } as Context, {})
        const events: AssistantMessageEvent[] = []
        for await (const event of outer) events.push(event)
        return events
      },
    }
  }

  it('U-01 the empty-body 400 stays ladder-worthy even though the SDK overflow list matches it (Cerebras exclusion branch)', () => {
    const message = '400 status code (no body)'
    // Load-bearing precondition: the SDK's own Cerebras pattern DOES match the
    // production shape — isContextOverflow would call it a context overflow.
    expect(getOverflowPatterns().some(p => p.test(message))).toBe(true)
    // The exclusion table filters that pattern out, so the classifier treats
    // the same message as the max_tokens rejection, not overflow…
    expect(isMaxTokensRejection(message)).toBe(true)
    // …and the policy answers with a downgrade.
    const policy = createOutputLimitPolicy()
    expect(policy.onRejected(stubModel, 65_536)).toBe(32_000)
    // The other exclusion arms still hold: auth/rate-limit shapes are never
    // "fixed" silently, and the JSON-body 400 stays ladder-worthy.
    expect(isMaxTokensRejection('400 unauthorized')).toBe(false)
    expect(isMaxTokensRejection('429 too many requests')).toBe(false)
    expect(isMaxTokensRejection('400 http 400: ')).toBe(true)
  })

  it('U-02 a throwing hook never breaks the request, the streaming or the resend: the turn completes with its terminal event', async () => {
    let hookCalls = 0
    const poison: OutputLimitHooks = {}
    for (const key of ['onRequestIssued', 'onProviderEvent', 'onRequestEnd', 'onLimitChange'] as const) {
      poison[key] = () => {
        hookCalls++
        throw new Error(`hook bug in ${key}`)
      }
    }
    // First attempt is a ladder-worthy 400 (bare error event — like the real
    // providers, nothing was streamed before the rejection), second succeeds —
    // request, streaming and transparent resend all run with every hook
    // throwing.
    const h = stubHarness({
      attempts: [[errorEvent('400 status code (no body)')], [startEvent(), textDeltaEvent(), doneEvent()]],
      hooks: poison,
    })
    const events = await h.run()
    expect(hookCalls).toBeGreaterThan(0)
    expect(h.receivedOptions.map(o => o?.maxTokens)).toEqual([65_536, 32_000])
    expect(events.at(-1)?.type).toBe('done')
    expect(events.filter(e => e.type === 'text_delta')).toHaveLength(1)
  })

  it('U-03 the resend loop only follows STRICT downgrades: a policy answering with the same value stops the ladder and surfaces the ORIGINAL error', async () => {
    const rogue: OutputLimitPolicy = {
      ...createOutputLimitPolicy(),
      // A misbehaving/future policy (unit 7 territory): never below the
      // rejected value (echoes it, raise-shaped answers are the same class).
      // The wrapper must refuse to loop on it.
      onRejected: (_model, requested) => requested,
    }
    const h = stubHarness({
      attempts: [[errorEvent('400 status code (no body)')]],
      policy: rogue,
    })
    const events = await h.run()
    // Exactly ONE request — no resend, no infinite loop.
    expect(h.receivedOptions).toHaveLength(1)
    const terminal = events.at(-1)
    expect(terminal?.type).toBe('error')
    if (terminal?.type === 'error') {
      // The ORIGINAL error surfaces unchanged, not a synthetic one.
      expect(terminal.error.errorMessage).toBe('400 status code (no body)')
    }
  })

  it('U-04 setNextRequestMaxTokens reaches the wire for the next request', async () => {
    const h = stubHarness({ attempts: [[startEvent(), textDeltaEvent(), doneEvent()]] })
    h.policy.setNextRequestMaxTokens(4096)
    await h.run()
    expect(h.receivedOptions[0]?.maxTokens).toBe(4096)
  })

  it('U-05 the override is consumed ONCE: the following request is back to the registered value', async () => {
    const h = stubHarness({
      attempts: [[startEvent(), textDeltaEvent(), doneEvent()], [startEvent(), textDeltaEvent(), doneEvent()]],
    })
    h.policy.setNextRequestMaxTokens(4096)
    await h.run()
    await h.run()
    expect(h.receivedOptions[0]?.maxTokens).toBe(4096)
    expect(h.receivedOptions[1]?.maxTokens).toBe(65_536)
  })

  it('U-06 an override still consumed under sdk_default is DISCARDED — and never leaks onto a later registered request', async () => {
    const h = stubHarness({
      attempts: [[startEvent(), textDeltaEvent(), doneEvent()], [startEvent(), textDeltaEvent(), doneEvent()]],
    })
    h.policy.setNextRequestMaxTokens(4096)
    const previous = TURN_RUNTIME_FLAGS.outputLimit
    TURN_RUNTIME_FLAGS.outputLimit = 'sdk_default'
    try {
      await h.run()
    } finally {
      TURN_RUNTIME_FLAGS.outputLimit = previous
    }
    // sdk_default sends NO maxTokens at all — the override was consumed but
    // discarded with the feature rolled back.
    expect(h.receivedOptions[0]?.maxTokens).toBeUndefined()
    // And it must not leak onto the next request once the flag is restored.
    await h.run()
    expect(h.receivedOptions[1]?.maxTokens).toBe(65_536)
  })
})

describe('POO-480 unit 7 — the thinking-only raise ladder (policy unit tests, no HTTP)', () => {
  const registered32k = { id: 'm', name: 'm', api: 'openai-completions', provider: 'probe', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 32_000 } as unknown as Model<Api>

  it('RA-01 nextRaise: first thinkingRaiseLadder value strictly above the current effective value', () => {
    const policy = createOutputLimitPolicy()
    // First request at the registered value → lastEffective = 32000.
    expect(policy.effective(registered32k)).toBe(32_000)
    expect(policy.nextRaise(registered32k)).toBe(131_072)
  })

  it('RA-02 no higher rung: the ladder top already used → null (reminder-only retry)', () => {
    const policy = createOutputLimitPolicy()
    policy.effective(registered32k)
    policy.setNextRequestMaxTokens(262_144)
    expect(policy.effective(registered32k)).toBe(262_144)
    expect(policy.nextRaise(registered32k)).toBeNull()
  })

  it('RA-03 a rejected raise falls back to the pre-raise effective value and records the ceiling', () => {
    const policy = createOutputLimitPolicy()
    expect(policy.effective(registered32k)).toBe(32_000)
    // The runtime raises for the retry…
    policy.setNextRequestMaxTokens(131_072)
    expect(policy.effective(registered32k)).toBe(131_072)
    // …the gateway rejects it: the NEXT value is the pre-raise 32000 (not the
    // downgrade ladder's first-below of the rejected 131072 — same number here
    // by coincidence, but the ceiling is the difference that matters).
    expect(policy.onRejected(registered32k, 131_072)).toBe(32_000)
    expect(policy.nextRaise(registered32k)).toBeNull() // ceiling recorded
    // A higher ladder rung is ALSO above the ceiling → still null.
    expect(policy.effective(registered32k)).toBe(32_000)
    expect(policy.nextRaise(registered32k)).toBeNull()
  })

  it('RA-04 a registered-value rejection keeps the plain downgrade ladder (raise logic does not interfere)', () => {
    const policy = createOutputLimitPolicy()
    expect(policy.effective(registered32k)).toBe(32_000)
    expect(policy.onRejected(registered32k, 32_000)).toBe(16_384)
    expect(policy.onRejected(registered32k, 16_384)).toBe(8_192)
    expect(policy.onRejected(registered32k, 8_192)).toBeNull()
    // The raise ladder is independent of downgrades: from 8192 the raise
    // candidate is 131072 again — a rejected raise just falls back
    // transparently, so attempting it is safe.
    expect(policy.nextRaise(registered32k)).toBe(131_072)
  })

  it('RA-05 a raise above a REGISTERED 65536 falls back to 65536 (not the ladder); the rejected value becomes the ceiling', () => {
    const registered65k = { ...registered32k, maxTokens: 65_536 } as unknown as Model<Api>
    const policy = createOutputLimitPolicy()
    expect(policy.effective(registered65k)).toBe(65_536)
    policy.setNextRequestMaxTokens(131_072)
    expect(policy.effective(registered65k)).toBe(131_072)
    expect(policy.onRejected(registered65k, 131_072)).toBe(65_536)
    expect(policy.effective(registered65k)).toBe(65_536)
    // 131072 is now the ceiling (it was rejected) — a retry AT 131072 is as
    // pointless as a raise past it: the only remaining rung (262144) sits
    // above the ceiling → null.
    expect(policy.nextRaise(registered65k)).toBeNull()
  })
})
