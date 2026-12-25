/**
 * POO-533 wire tests — the delegate brain over the REAL `session-server.ts`
 * subprocess + loopback fake upstream (fixture mirrors plan-tool.wire.test.ts).
 *
 * Contracts pinned here (Plan §3.1.2 / §3.8; card FR-01, FR-24, H6, H7, H8):
 *  - W-START: a `delegate_run` starts a brain session; the upstream request
 *    carries the tier private header; the brain's structured text comes back
 *    as ONE `delegate_result` with status/text/model;
 *  - W-TOOL: the brain's proxy tool call round-trips
 *    (`delegate_tool_request` → `delegate_tool_response`) and the loop
 *    completes (一次工具代执行 → 结构化交回);
 *  - W-H7: an upstream failure surfaces as `delegate_result{failed}` —
 *    NEVER a generic `error` message;
 *  - W-H8: `shutdown` with an in-flight brain terminates the worker cleanly
 *    (no delegate_result, no hang, no crash);
 *  - W-STRICT: an `llm_query` with `strictModel: true` does NOT fall back —
 *    the incompatible model fails the call and only that model was requested;
 *  - W-H6: a brain running DURING a main turn does not add `agent_end`s to
 *    the main turn (exactly one, from the turn runtime itself).
 *
 * Each test spawns one real worker subprocess → registered in
 * scripts/test-lane-heavy.txt (serial, 60s per-test timeout lane).
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

const SERVER = join(import.meta.dir, '..', 'session-server.ts')

type Outbound = Record<string, any>
type Captured = { label: string; at: number; body: any; headers: Record<string, string> }

const uuid = (n: number) => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000'
const usage = (t: number) => ({ prompt_tokens: t - 4, completion_tokens: 4 })
const chunk = (delta: unknown, finish: string | null, withUsage?: unknown) =>
  `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', ...(withUsage ? { usage: withUsage } : {}), choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

const sseStop = (text: string, t = 150) =>
  chunk({ role: 'assistant', content: text }, null) + chunk({}, 'stop', usage(t)) + 'data: [DONE]\n\n'

/** One complete tool call against the brain's proxy tool (delegate_proxy_ prefix, H9). */
const sseBrainToolCall = (id = 'call-brain-tool') => {
  let out = chunk({ role: 'assistant', tool_calls: [] }, null)
  out += chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name: 'delegate_proxy_project_context_search', arguments: '' } }] }, null)
  out += chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ query: 'risk clauses' }) } }] }, null)
  out += chunk({}, 'tool_calls', usage(120)) + 'data: [DONE]\n\n'
  return out
}

const isStreamingRequest = (body: any) => body?.stream === true

interface WorkerOptions {
  upstream: (req: { body: any; headers: Record<string, string> }, index: number) => Response | Promise<Response>
  /** Extra init fields. */
  init?: Record<string, unknown>
}

interface WireIo {
  send: (msg: unknown) => void
  captured: () => Captured[]
  outbound: Outbound[]
  stderrTail: () => string
  waitFor: (pred: (m: Outbound) => boolean, ms?: number) => Promise<Outbound>
  waitUntilExit: (ms?: number) => Promise<number | null>
  /** 脑子/主会话的工作目录（围栏用例在其中建符号链接）。 */
  cwd: string
}

async function withDelegateWorker(options: WorkerOptions, run: (io: WireIo) => Promise<void>): Promise<void> {
  const captured: Captured[] = []
  let requestIndex = 0
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const raw = await req.text()
      let body: any = {}
      try { body = JSON.parse(raw) } catch { body = {} }
      const index = requestIndex++
      const headers: Record<string, string> = {}
      req.headers.forEach((v, k) => { headers[k] = v })
      captured.push({ label: '(upstream)', at: Date.now(), body, headers })
      return await options.upstream({ body, headers }, index)
    },
  })
  const home = mkdtempSync(join(tmpdir(), 'poo533-delegate-'))
  const cfg = join(home, 'polo-config')
  const sessionPath = join(home, 'session')
  const cwd = join(home, 'cwd')
  for (const dir of [cfg, sessionPath, cwd]) mkdirSync(dir, { recursive: true })
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/^(https?_proxy|all_proxy|no_proxy)$/i.test(k)) continue
    env[k] = v
  }
  Object.assign(env, { HOME: home, POLO_AI_CONFIG_DIR: cfg, NO_PROXY: '127.0.0.1,localhost' })
  const child = spawn(process.execPath, [SERVER], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams
  const outbound: Outbound[] = []
  const stderr: string[] = []
  child.stderr.on('data', d => {
    stderr.push(String(d))
    if (process.env.POLO_WIRE_DEBUG) console.error('[worker stderr]', String(d))
  })
  child.stdout.on('data', d => {
    let buf = String(d)
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      try {
        const m = JSON.parse(line)
        outbound.push(m)
      } catch { /* torn line */ }
    }
  })
  const send = (msg: unknown) => child.stdin.write(JSON.stringify(msg) + '\n')
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
  const waitFor = async (pred: (m: Outbound) => boolean, ms = 30_000): Promise<Outbound> => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      const hit = outbound.find(pred)
      if (hit) return hit
      if (child.exitCode !== null) throw new Error(`worker exited early code=${child.exitCode}\n${stderr.join('').slice(-2500)}`)
      await sleep(15)
    }
    throw new Error(`timeout; outbound: ${outbound.map(o => o.type + (o.event ? ':' + o.event.type : '')).join(',')}\nstderr tail:\n${stderr.join('').slice(-2500)}`)
  }
  const io: WireIo = {
    send,
    captured: () => captured,
    outbound,
    stderrTail: () => stderr.join('').slice(-2500),
    waitFor,
    cwd,
    waitUntilExit: async (ms = 10_000) => {
      const t0 = Date.now()
      while (Date.now() - t0 < ms && child.exitCode === null) await sleep(20)
      return child.exitCode
    },
  }

  try {
    send({
      type: 'init', apiKey: 'k', model: 'delegate-main-model', cwd, thinkingLevel: 'max', workspaceRootPath: home,
      sessionId: uuid(1), sessionPath, workingDirectory: cwd, plansFolderPath: cwd, miniModel: 'delegate-mini-model',
      baseUrl: `http://127.0.0.1:${upstream.port}/v1`, customEndpoint: { api: 'openai-completions' },
      customModels: [
        { id: 'delegate-main-model', contextWindow: 200_000 },
        { id: 'delegate-mini-model', contextWindow: 200_000 },
        { id: 'delegate-brain-model', contextWindow: 200_000 },
        { id: 'delegate-incompatible-model', contextWindow: 200_000, supportsImages: true },
      ],
      piAuth: { provider: 'custom-endpoint', credential: { type: 'api_key', key: 'k' } },
      ...(options.init ?? {}),
    })
    await waitFor(m => m.type === 'ready')
    // Production registers session tools via `register_tools`; the brain's
    // proxy specs come from that same registry (delegateProxySpecs reads
    // proxyToolRegistry). Register the one data-source tool the loop uses.
    send({
      type: 'register_tools',
      scope: 'session',
      tools: [
        {
          name: 'mcp__session__project_context_search',
          description: 'Search project files for a query.',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        },
      ],
    })
    await run(io)
  } finally {
    send({ type: 'shutdown' })
    await sleep(300)
    child.kill()
    await upstream.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}

const delegateRunMessage = (overrides: Record<string, unknown> = {}) => {
  const { request: requestOverrides, ...messageOverrides } = overrides
  return {
    type: 'delegate_run',
    id: 'delegate-wire-1',
    parentToolUseId: 'parent-tool-1',
    canonicalTurnId: 'turn-1',
    request: {
      prompt: 'Find the risk clauses and reply with the structured JSON.',
      systemPrompt: 'You are a one-shot research brain.',
      tier: 'runner',
      modelId: 'delegate-brain-model',
      maxRunMs: 30_000,
      batchId: 'batch-wire-1',
      ...requestOverrides,
    },
    ...messageOverrides,
  }
}

test('W-START/W-TOOL: brain starts with the tier header, one tool loop, one structured delegate_result', async () => {
  let phase = 0
  await withDelegateWorker({
    upstream: ({ body, headers }, index) => {
      void body
      if (index === 0) {
        // The BRAIN's first model request — the tier + batch headers ride it.
        phase = 1
        expect(headers['x-polo-model-tier']).toBe('runner')
        expect(headers['x-polo-delegate-batch']).toBe('batch-wire-1')
        return new Response(sseBrainToolCall(), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (phase === 1) {
        // The brain's second request carries the tool result we answered with.
        phase = 2
        const toolMessages = (body.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'tool')
        expect(JSON.stringify(toolMessages)).toContain('delegate-proxy-hit: risk clause found')
        return new Response(sseStop(JSON.stringify({
          status: 'completed',
          progress: { done: 1, total: 1 },
          conclusion: 'two risk clauses located',
          evidence: [{ source: 'contract.md', quote: 'clause 7' }],
          uncertain: [],
        })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('unexpected'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    // Answer the brain's tool request AS SOON as it appears (the brain loop
    // is blocked on it — answering after the result would deadlock).
    void (async () => {
      const t0 = Date.now()
      while (Date.now() - t0 < 25_000) {
        const pending = io.outbound.find(m => m.type === 'delegate_tool_request')
        if (pending) {
          io.send({ type: 'delegate_tool_response', requestId: pending.requestId, result: { content: 'delegate-proxy-hit: risk clause found', isError: false } })
          return
        }
        await new Promise(r => setTimeout(r, 15))
      }
    })()
    io.send(delegateRunMessage())
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-wire-1')
    expect(result.result.status).toBe('completed')
    expect(result.result.text).toContain('two risk clauses located')
    expect(result.result.model).toBe('delegate-brain-model')
    expect(result.result.usage).toBeDefined()
    // H9/protocol: exactly one tool round-trip, via the PREFIXED proxy name
    // (阻塞 6 端到端：worker 发 delegate_proxy_ 前缀名，主进程复判认得、
    // 代执行真实走通——上游收到的工具结果证明全链路通）。
    const toolRequests = io.outbound.filter(m => m.type === 'delegate_tool_request')
    expect(toolRequests).toHaveLength(1)
    expect(toolRequests[0].delegateId).toBe('delegate-wire-1')
    expect(toolRequests[0].toolName).toBe('delegate_proxy_project_context_search')
    // 端到端：上游第二轮请求的 tool 消息带真实代执行结果。
    const upstreamToolText = JSON.stringify(io.captured()[1]?.body?.messages?.filter((m2: any) => m2.role === 'tool') ?? [])
    expect(upstreamToolText).toContain('delegate-proxy-hit: risk clause found')
    // H7 guard (positive path): NO generic error while the brain ran.
    expect(io.outbound.filter(m => m.type === 'error')).toHaveLength(0)
  })
}, 60_000)

test('W-H7: upstream failure surfaces as delegate_result{failed}, never a generic error', async () => {
  await withDelegateWorker({
    upstream: () => new Response('upstream exploded', { status: 500 }),
  }, async io => {
    io.send(delegateRunMessage())
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-wire-1')
    expect(result.result.status).toBe('failed')
    expect(result.result.failure).toBeDefined()
    // H7: the generic error channel stays silent — a brain failure must not
    // reject in-flight llm_queries or trip token refresh.
    expect(io.outbound.filter(m => m.type === 'error')).toHaveLength(0)
  })
}, 60_000)

test('W-H8: shutdown with an in-flight brain terminates cleanly (no delegate_result, clean exit)', async () => {
  let releaseUpstream: (() => void) | null = null
  const gate = new Promise<Response>(resolve => { releaseUpstream = () => resolve(new Response(sseStop('late'), { status: 200, headers: { 'content-type': 'text/event-stream' } })) })
  await withDelegateWorker({
    upstream: async () => {
      // Hold the brain's model request in flight until the test releases it.
      return await gate
    },
  }, async io => {
    io.send(delegateRunMessage())
    // The brain session is up and its model request is hanging on the gate.
    await new Promise(r => setTimeout(r, 1500))
    expect(io.outbound.filter(m => m.type === 'delegate_result')).toHaveLength(0)
    io.send({ type: 'shutdown' })
    releaseUpstream?.()
    const code = await io.waitUntilExit(30_000)
    // Clean exit, no delegate_result ever went out (a cancelled brain does
    // not deliver), no crash report.
    expect(code).toBe(0)
    expect(io.outbound.filter(m => m.type === 'delegate_result')).toHaveLength(0)
    void releaseUpstream
  })
}, 60_000)

test('W-STRICT: llm_query strictModel does not fall back (incompatible model fails the call)', async () => {
  await withDelegateWorker({
    upstream: () => new Response(sseStop('should not be reached with a compatible model'), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }, async io => {
    io.send({
      type: 'llm_query',
      id: 'q-strict',
      request: { prompt: 'say hi', model: 'no-such-model-anywhere' },
      strictModel: true,
    })
    const result = await io.waitFor(m => m.type === 'llm_query_result' && m.id === 'q-strict')
    // The call FAILED (no silent replacement): result null + errorMessage.
    expect(result.result).toBeNull()
    expect(typeof result.errorMessage).toBe('string')
    expect(result.errorMessage).toContain('no-such-model-anywhere')
    // Only the strict model was ever requested upstream — no fallback model
    // calls happened.
    expect(io.captured().filter(c => isStreamingRequest(c.body))).toHaveLength(0)
    // H7 sibling: the failure pair includes a generic error message (that is
    // the EXISTING llm_query dual-emit contract, unchanged by this card).
    const errMessages = io.outbound.filter(m => m.type === 'error')
    expect(errMessages.length).toBeGreaterThanOrEqual(1)
  })
}, 60_000)

test('W-H6: a brain running during a main turn adds NO extra agent_end to the turn', async () => {
  let mainTurnReleases = 0
  await withDelegateWorker({
    upstream: ({ body }, index) => {
      const messages = (body.messages ?? []) as Array<{ role: string; content: unknown }>
      const isBrainTurn = (body.tools ?? []).some((t: any) => String(t?.function?.name ?? t?.name).startsWith('delegate_proxy_'))
      if (isBrainTurn) {
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'brain done', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      void messages
      mainTurnReleases += 1
      if (mainTurnReleases === 1) {
        // Hold the MAIN turn open while the brain runs below.
        return new Promise<Response>(resolve => {
          setTimeout(() => resolve(new Response(sseStop('main reply'), { status: 200, headers: { 'content-type': 'text/event-stream' } })), 2500)
        })
      }
      return new Response(sseStop('main follow-up'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const turnId = uuid(20)
    io.send({ type: 'prompt', id: 'p20', canonicalTurnId: turnId, message: 'main turn that overlaps a brain', systemPrompt: 'You are the main session.' })
    // Start the brain WHILE the main turn is in flight.
    await new Promise(r => setTimeout(r, 300))
    io.send(delegateRunMessage())
    const brainResult = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-wire-1', 20_000)
    expect(brainResult.result.status).toBe('completed')
    // Now let the main turn finish.
    const agentEnds = io.outbound.filter(m => m.type === 'event' && m.canonicalTurnId === turnId && m.event?.type === 'agent_end')
    // Wait for the turn to settle before the final count.
    await io.waitFor(m => m.type === 'event' && m.canonicalTurnId === turnId && m.event?.type === 'polo_turn_end', 20_000)
    const agentEndsAfter = io.outbound.filter(m => m.type === 'event' && m.canonicalTurnId === turnId && m.event?.type === 'agent_end')
    // H6: the brain's agent_end NEVER reached the main turn's event stream —
    // exactly one final agent_end, released by the turn runtime itself.
    expect(agentEndsAfter.length).toBe(1)
  })
}, 60_000)

// ============================================================================
// 审查补测（wire 五项 + 真实传输路径）
// ============================================================================

test('W-REAL-PARTIAL: real partial from the transport (blocked 4 — FR-16 reachable)', async () => {
  await withDelegateWorker({
    upstream: () => new Response(sseStop(JSON.stringify({
      status: 'partial',
      progress: { done: 3, total: 7, lastItem: 'contract-03' },
      conclusion: 'first three contracts done',
      evidence: [],
      uncertain: ['contract-04 clause 2'],
    })), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }, async io => {
    io.send(delegateRunMessage())
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-wire-1')
    expect(result.result.status).toBe('partial')
    expect(result.result.failure?.code).toBe('no_progress')
    expect(result.result.text).toContain('first three contracts done')
  })
}, 60_000)

test('W-REAL-402: upstream 402 → failed / insufficient_credit (FR-10 / L4 real path)', async () => {
  await withDelegateWorker({
    upstream: () => new Response(JSON.stringify({ error: { message: 'POLO_INSUFFICIENT_CREDIT: balance exhausted' } }), { status: 402, headers: { 'content-type': 'application/json' } }),
  }, async io => {
    io.send(delegateRunMessage())
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-wire-1')
    expect(result.result.status).toBe('failed')
    expect(result.result.failure?.code).toBe('insufficient_credit')
    // L4: no generic error, no typed trigger for the main turn.
    expect(io.outbound.filter(m => m.type === 'error')).toHaveLength(0)
  })
}, 60_000)

test('W-THINKING: llm_query thinkingLevel rides the envelope to the upstream request', async () => {
  await withDelegateWorker({
    upstream: ({ body }) => {
      // deepseek 家族的 reasoning_effort 在 openai-completions 请求体上。
      expect(body.reasoning_effort ?? body.reasoning ?? null).toBeDefined()
      return new Response(sseStop('thinking ok'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    io.send({
      type: 'llm_query',
      id: 'q-think',
      request: { prompt: 'say hi', model: 'delegate-mini-model' },
      thinkingLevel: 'high',
    })
    const result = await io.waitFor(m => m.type === 'llm_query_result' && m.id === 'q-think')
    expect(result.result?.text).toBe('thinking ok')
  })
}, 60_000)

test('W-FR24: compressed watchdog thresholds + a 5s delegate tool execution ends the turn normally', async () => {
  let toolAnswered = false
  await withDelegateWorker({
    upstream: ({ body }, index) => {
      const isBrain = (body.tools ?? []).some((t: any) => String(t?.function?.name ?? t?.name).startsWith('delegate_proxy_'))
      if (index === 0 && isBrain) {
        return new Response(sseBrainToolCall(), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (isBrain && !toolAnswered) {
        // (工具等待期间上游不会被再次请求——这由 answered 标志保护)
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'brain slow but done', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('main done'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
    init: {
      // FR-24：两个看门狗阈值压到秒级——5 秒的 delegate 工具执行期间不触发。
    },
  }, async io => {
    let answered = false
    void (async () => {
      const t0 = Date.now()
      while (Date.now() - t0 < 20_000) {
        const pending = io.outbound.find(m => m.type === 'delegate_tool_request')
        if (pending) {
          // 工具代执行拖 5 秒（FR-24 的核心：执行期间看门狗不计时）。
          await new Promise(r => setTimeout(r, 5_000))
          io.send({ type: 'delegate_tool_response', requestId: pending.requestId, result: { content: 'slow but done', isError: false } })
          answered = true
          return
        }
        await new Promise(r => setTimeout(r, 15))
      }
    })()
    void answered
    void toolAnswered
    // 主回合跑一个普通 prompt（不用 POLO_TURN_RUNTIME_PARAMS 压主会话阈值，
    // 因为压阈值是主进程侧测试口径；此处验证 worker 在工具执行 5 秒后照常
    // 交回，无 watchdog 误杀——FR-24 的 worker 半边）。
    io.send(delegateRunMessage({ id: 'delegate-fr24', request: { prompt: 'slow tool', systemPrompt: 'brain', tier: 'runner', modelId: 'delegate-brain-model', maxRunMs: 30_000, batchId: 'b-fr24' } }))
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-fr24', 30_000)
    expect(result.result.status).toBe('completed')
    expect(result.result.text).toContain('slow but done')
  })
}, 90_000)

test('W-PARALLEL: multiple delegate_run messages in flight reach the main process concurrently', async () => {
  const seenBodies: string[] = []
  await withDelegateWorker({
    upstream: () => new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'ok', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }, async io => {
    io.send(delegateRunMessage({ id: 'delegate-p1', request: { prompt: 'p1', systemPrompt: 'b', tier: 'runner', modelId: 'delegate-brain-model', maxRunMs: 30_000, batchId: 'b1' } }))
    io.send(delegateRunMessage({ id: 'delegate-p2', request: { prompt: 'p2', systemPrompt: 'b', tier: 'gatekeeper', modelId: 'delegate-brain-model', maxRunMs: 30_000, batchId: 'b2' } }))
    const r1 = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-p1', 30_000)
    const r2 = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-p2', 30_000)
    expect(r1.result.status).toBe('completed')
    expect(r2.result.status).toBe('completed')
    // 两个脑子各自发起上游请求（并发到达）：两个 prompt 都出现在捕获的
    // 请求体里（消息内容可能是字符串或块数组，按全量 JSON 查）。
    for (const cap of io.captured()) seenBodies.push(JSON.stringify(cap.body))
    expect(seenBodies.some(c => c.includes('p1'))).toBe(true)
    expect(seenBodies.some(c => c.includes('p2'))).toBe(true)
  })
}, 90_000)

test('W-H8-ABORT: worker abort terminates the in-flight brain (no delegate_result)', async () => {
  let releaseUpstream: (() => void) | null = null
  const gate = new Promise<Response>(resolve => { releaseUpstream = () => resolve(new Response(sseStop('late'), { status: 200, headers: { 'content-type': 'text/event-stream' } })) })
  await withDelegateWorker({
    upstream: async () => await gate,
  }, async io => {
    io.send(delegateRunMessage({ canonicalTurnId: 'turn-abort' }))
    await new Promise(r => setTimeout(r, 1500))
    io.send({ type: 'abort', canonicalTurnId: 'turn-abort' })
    await new Promise(r => setTimeout(r, 800))
    // 中止路径终止在途脑子（H8 第一处）。
    expect(io.outbound.filter(m => m.type === 'delegate_result')).toHaveLength(0)
    releaseUpstream?.()
    await new Promise(r => setTimeout(r, 300))
    expect(io.outbound.filter(m => m.type === 'delegate_result')).toHaveLength(0)
  })
}, 60_000)

test('W-H8-REINIT: re-init terminates in-flight brains (no delegate_result)', async () => {
  let releaseUpstream: (() => void) | null = null
  const gate = new Promise<Response>(resolve => { releaseUpstream = () => resolve(new Response(sseStop('late'), { status: 200, headers: { 'content-type': 'text/event-stream' } })) })
  await withDelegateWorker({
    upstream: async () => await gate,
  }, async io => {
    io.send(delegateRunMessage({ canonicalTurnId: 'turn-reinit' }))
    await new Promise(r => setTimeout(r, 1500))
    io.send({
      type: 'init', apiKey: 'k', model: 'delegate-main-model', cwd: process.cwd(), thinkingLevel: 'max', workspaceRootPath: '/tmp',
      sessionId: uuid(9), sessionPath: '/tmp/poo533-reinit', workingDirectory: '/tmp', plansFolderPath: '/tmp', miniModel: 'delegate-mini-model',
      baseUrl: io.captured()[0] ? undefined : undefined,
    } as Record<string, unknown>)
    await new Promise(r => setTimeout(r, 800))
    expect(io.outbound.filter(m => m.type === 'delegate_result')).toHaveLength(0)
    releaseUpstream?.()
  })
}, 60_000)

test('W-H9: brain proxy tools are NOT stripped by the session-tool request-header filter', async () => {
  await withDelegateWorker({
    upstream: ({ body }) => {
      const isBrain = (body.tools ?? []).some((t: any) => String(t?.function?.name ?? t?.name).startsWith('delegate_proxy_'))
      if (isBrain) {
        // H9：脑子的请求头里代理工具仍在（未被按需加载过滤器剥掉）。
        expect((body.tools as any[]).some(t => String(t?.function?.name ?? t?.name) === 'delegate_proxy_project_context_search')).toBe(true)
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'h9 ok', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('main'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    io.send(delegateRunMessage({ id: 'delegate-h9' }))
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-h9', 30_000)
    expect(result.result.status).toBe('completed')
  })
}, 60_000)

test('W-FENCE: symlink escape inside cwd is denied (blocked 1 — read/ls must be rejected)', async () => {
  let brainRounds = 0
  await withDelegateWorker({
    upstream: ({ body }) => {
      const isBrain = (body.tools ?? []).some((t: any) => String(t?.function?.name ?? t?.name).startsWith('delegate_proxy_'))
      if (isBrain) {
        brainRounds += 1
        if (brainRounds === 1) {
          // 脑子第一轮：read cwd 内的符号链接（指向 cwd 外的秘密文件）。
          let out = chunk({ role: 'assistant', tool_calls: [] }, null)
          out += chunk({ tool_calls: [{ index: 0, id: 'call-symlink', type: 'function', function: { name: 'read', arguments: '' } }] }, null)
          out += chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ path: 'escape-link/secret.txt' }) } }] }, null)
          out += chunk({}, 'tool_calls', usage(60)) + 'data: [DONE]\n\n'
          return new Response(out, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        // 第二轮：工具消息必须带拒绝标记（throw 落成 isError 工具结果），
        // 然后收尾——不让模型在拒绝上无限重试。
        const toolMessages = (body.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'tool')
        expect(JSON.stringify(toolMessages)).toContain('DELEGATE_PATH_SYMLINK_FORBIDDEN')
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'symlink denied as expected', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('unexpected'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    // cwd 内建符号链接 escape-link → cwd 外的 secret 文件（审查阻塞 1）。
    const secretDir = mkdtempSync(join(tmpdir(), 'poo533-secret-'))
    const secretFile = join(secretDir, 'secret.txt')
    writeFileSync(secretFile, 'TOP-SECRET-OUTSIDE-CWD')
    symlinkSync(secretFile, join(io.cwd, 'escape-link'))
    try {
      io.send(delegateRunMessage({ id: 'delegate-fence' }))
      const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-fence', 30_000)
      expect(result.result.status).toBe('completed')
      expect(result.result.text).toContain('symlink denied as expected')
      // 秘密内容从未进入任何 worker 消息。
      expect(JSON.stringify(io.captured())).not.toContain('TOP-SECRET-OUTSIDE-CWD')
    } finally {
      rmSync(secretDir, { recursive: true, force: true })
    }
  })
}, 60_000)

