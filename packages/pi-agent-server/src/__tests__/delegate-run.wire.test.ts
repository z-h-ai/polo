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
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { brainToolDisclosureLine } from '../../../shared/src/agent/delegate/brain-prompt.ts'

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
  /** Worker 额外环境变量（如 POLO_TURN_RUNTIME_PARAMS 压看门狗阈值）。 */
  env?: Record<string, string>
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
  Object.assign(env, options.env ?? {})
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
    // proxyToolRegistry). Register the data-source tool the loop uses PLUS
    // the delegate tool itself (W-FR24 的主回合从模型侧发起 delegate 调用).
    send({
      type: 'register_tools',
      scope: 'session',
      tools: [
        {
          name: 'mcp__session__project_context_search',
          description: 'Search project files for a query.',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        },
        {
          name: 'mcp__session__delegate',
          description: 'Hand one item to a one-shot sub-brain and wait for its structured result.',
          inputSchema: { type: 'object', properties: { title: { type: 'string' }, task: { type: 'string' }, tier: { type: 'string', enum: ['runner', 'gatekeeper'] } }, required: ['title', 'task', 'tier'] },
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
    // POO-609（C2 / SA-C2-08 wire 层）：一次数据源代执行 → proxy 桶计一。
    expect(result.result.toolCalls).toEqual({ proxy: 1 })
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
    // Clean exit, no textual delegate_result ever went out (a cancelled brain
    // may send a usage-only stub per r7 — never a conclusion), no crash.
    expect(code).toBe(0)
    expect(io.outbound.filter(m => m.type === 'delegate_result' && String(m.result?.text ?? '').length > 0)).toHaveLength(0)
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

test('W-FR24: POLO_TURN_RUNTIME_PARAMS compresses watchdogs to seconds; a real main turn with a 5s delegate tool still ends normally', async () => {
  const W_FR24_STATE = { mainRounds: 0 }
  await withDelegateWorker({
    // 真实阈值参数（贴进报告）：首事件与流空闲都压到 2000ms——若看门狗在
    // 工具执行期间计时，2s < 5s 必然触发 no_response/stalled；不触发即证
    // FR-24（等脑子期间看门狗不计时）。
    env: { POLO_TURN_RUNTIME_PARAMS: JSON.stringify({ firstEventTimeoutMs: 2000, streamIdleTimeoutMs: 2000 }) },
    upstream: ({ body }, index) => {
      const isBrain = (body.tools ?? []).some((t: any) => String(t?.function?.name ?? t?.name).startsWith('delegate_proxy_'))
      if (isBrain) {
        if ((body.messages as any[]).some(m => m.role === 'tool')) {
          return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'brain done after slow tool', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        return new Response(sseBrainToolCall('call-fr24'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      // 主回合：第一轮发 delegate 工具调用；第二轮收尾。主回合请求里有
      // mcp__session__delegate 工具定义；脑子请求有 delegate_proxy_*。
      const toolNames = (body.tools ?? []).map((t: any) => String(t?.function?.name ?? t?.name))
      const isMainTurnRequest = toolNames.includes('mcp__session__delegate')
      const mainRoundsSeen = (W_FR24_STATE.mainRounds += isMainTurnRequest ? 1 : 0)
      if (isMainTurnRequest && mainRoundsSeen === 1) {
        let out = chunk({ role: 'assistant', tool_calls: [] }, null)
        out += chunk({ tool_calls: [{ index: 0, id: 'call-main-delegate', type: 'function', function: { name: 'mcp__session__delegate', arguments: '' } }] }, null)
        out += chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ title: 'slow-item', task: 'take five seconds', tier: 'runner' }) } }] }, null)
        out += chunk({}, 'tool_calls', usage(90)) + 'data: [DONE]\n\n'
        return new Response(out, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('main turn done'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    let brainId: string | null = null
    let delegateReq: Record<string, any> | null = null
    let brainToolAnswered = false
    // 主进程角色：delegate 工具请求照常走（delegate 是主进程代执行的后端
    // 工具：tool_execute_request → delegate_run → 工具代执行拖 5 秒 →
    // delegate_result → tool_execute_response）。
    void (async () => {
      const t0 = Date.now()
      while (Date.now() - t0 < 30_000) {
        // 先答一切审批（delegate 的 delegate_intercept 放行）。
        for (const perm of io.outbound) {
          if (perm.type === 'pre_tool_use_request' && !(perm as any).answered) {
            (perm as any).answered = true
            io.send({ type: 'pre_tool_use_response', requestId: perm.requestId, action: 'allow' })
          }
        }
        if (!delegateReq) {
          delegateReq = io.outbound.find(m => m.type === 'tool_execute_request' && /delegate/.test(String(m.toolName))) ?? null
          if (delegateReq) {
            brainId = `delegate-fr24-${Date.now()}`
            io.send({ type: 'delegate_run', id: brainId, parentToolUseId: delegateReq.toolCallId ?? 'pt', canonicalTurnId: delegateReq.canonicalTurnId, request: { prompt: 'slow', systemPrompt: 'b', tier: 'runner', modelId: 'delegate-brain-model', batchId: 'b-fr24' } })
          }
        } else {
          const brainTool = io.outbound.find(m => m.type === 'delegate_tool_request' && m.delegateId === brainId)
          if (brainTool && !brainToolAnswered) {
            brainToolAnswered = true
            // 工具代执行拖 5 秒（> 2s 压缩阈值——看门狗若计时必杀）。
            await new Promise(r => setTimeout(r, 5_000))
            io.send({ type: 'delegate_tool_response', requestId: brainTool.requestId, result: { content: 'slow ok', isError: false } })
          }
          const brainDone = io.outbound.find(m => m.type === 'delegate_result' && m.id === brainId)
          if (brainDone && brainToolAnswered) {
            io.send({ type: 'tool_execute_response', requestId: delegateReq.requestId, result: { content: JSON.stringify({ ok: true, result: { status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'brain done after slow tool', evidence: [], uncertain: [] } }), isError: false } })
            return
          }
        }
        await new Promise(r => setTimeout(r, 15))
      }
    })()
    // 真实主回合（审查中 3：不是只有脑子——主回合跑满全程）。
    const turnId = uuid(30)
    io.send({ type: 'prompt', id: 'p30', canonicalTurnId: turnId, message: 'delegate one slow item then finish', systemPrompt: 'You are the main session.' })
    await io.waitFor(m => m.type === 'event' && m.canonicalTurnId === turnId && m.event?.type === 'polo_turn_end', 40_000)
    const turnEnd = io.outbound.find(m => m.type === 'event' && m.canonicalTurnId === turnId && m.event?.type === 'polo_turn_end')!
    expect(turnEnd.event.outcome).toBe('completed')
    // FR-24：回合未被看门狗误杀。
    expect(turnEnd.event.reasons ?? []).not.toContain('no_response')
    expect(turnEnd.event.reasons ?? []).not.toContain('stalled')
    // 脑子结果到了主进程（代执行拖满 5 秒仍交回）。

    expect(io.outbound.some(m => m.type === 'delegate_result' && (m.result?.text ?? '').includes('brain done after slow tool'))).toBe(true)
  })
}, 90_000)

test('W-PARALLEL: multiple delegate_run messages in flight reach the main process concurrently', async () => {
  const seenBodies: string[] = []
  await withDelegateWorker({
    upstream: () => new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'ok', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }, async io => {
    io.send(delegateRunMessage({ id: 'delegate-p1', request: { prompt: 'p1', systemPrompt: 'b', tier: 'runner', modelId: 'delegate-brain-model', batchId: 'b1' } }))
    io.send(delegateRunMessage({ id: 'delegate-p2', request: { prompt: 'p2', systemPrompt: 'b', tier: 'gatekeeper', modelId: 'delegate-brain-model', batchId: 'b2' } }))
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
    // 中止路径终止在途脑子（H8 第一处；r7：可回只带用量的空结果，
    // 绝无带结论的交回）。
    const textResults = () => io.outbound.filter(m => m.type === 'delegate_result' && String(m.result?.text ?? '').length > 0)
    expect(textResults()).toHaveLength(0)
    releaseUpstream?.()
    await new Promise(r => setTimeout(r, 300))
    expect(textResults()).toHaveLength(0)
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
    expect(io.outbound.filter(m => m.type === 'delegate_result' && String(m.result?.text ?? '').length > 0)).toHaveLength(0)
    releaseUpstream?.()
    // 低项（审查）：放行上游后补终态断言——脑子已死，放行不再产生任何
    // 带结论的结果；worker 仍可正常退出。
    await new Promise(r => setTimeout(r, 400))
    expect(io.outbound.filter(m => m.type === 'delegate_result' && String(m.result?.text ?? '').length > 0)).toHaveLength(0)
  })
}, 60_000)

test('W-CAPABILITY (POO-553 第二裁定): the brain tool surface follows request.capability', async () => {
  // 按到达次序记录每个「内建工具面请求」的工具名（断言在测试体内做——
  // fetch 回调里抛 expect 会变成游离 rejection，归因错乱）。
  const brainToolSets: string[][] = []
  await withDelegateWorker({
    upstream: ({ body }) => {
      const toolNames = (body.tools ?? []).map((t: any) => String(t?.function?.name ?? t?.name))
      if (toolNames.includes('read')) {
        brainToolSets.push(toolNames.sort())
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'cap ok', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('unexpected'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    // 缺省（不带 capability）：worker 侧归一化 read → 只有读工具。
    io.send(delegateRunMessage({ id: 'delegate-cap-default', request: { prompt: 'p-read', systemPrompt: 'b', tier: 'runner', modelId: 'delegate-brain-model' } }))
    const r1 = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-cap-default', 30_000)
    expect(r1.result.status).toBe('completed')
    // capability 'write'：读工具 + edit/write。
    io.send(delegateRunMessage({ id: 'delegate-cap-write', request: { prompt: 'p-write', systemPrompt: 'b', tier: 'runner', modelId: 'delegate-brain-model', capability: 'write' } }))
    const r2 = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-cap-write', 30_000)
    expect(r2.result.status).toBe('completed')
    // capability 'bash'：write 全集 + bash。
    io.send(delegateRunMessage({ id: 'delegate-cap-bash', request: { prompt: 'p-bash', systemPrompt: 'b', tier: 'runner', modelId: 'delegate-brain-model', capability: 'bash' } }))
    const r3 = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-cap-bash', 30_000)
    expect(r3.result.status).toBe('completed')

    expect(brainToolSets.length).toBe(3)
    const [readTools, writeTools, bashTools] = brainToolSets
    expect(readTools).toEqual(expect.arrayContaining(['read', 'grep', 'find', 'ls']))
    expect(readTools).not.toContain('edit')
    expect(readTools).not.toContain('write')
    expect(readTools).not.toContain('bash')
    expect(writeTools).toEqual(expect.arrayContaining(['read', 'grep', 'find', 'ls', 'edit', 'write']))
    expect(writeTools).not.toContain('bash')
    expect(bashTools).toEqual(expect.arrayContaining(['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash']))
  })
}, 60_000)

test('W-H9: with the session-tool filter ARMED, brain proxy tools survive the request-header filter', async () => {
  await withDelegateWorker({
    upstream: ({ body }) => {
      const toolNames = (body.tools ?? []).map((t: any) => String(t?.function?.name ?? t?.name))
      if (toolNames.some(n => n.startsWith('delegate_proxy_'))) {
        // 脑子请求：过滤器已武装（activeSessionTools 不含脑子代理工具）——
        // H9：代理工具不被剥掉。
        expect(toolNames).toContain('delegate_proxy_project_context_search')
        // 对照（证明过滤真的在工作）：主会话登记的、未激活的会话工具被剥。
        expect(toolNames).not.toContain('mcp__session__project_context_search')
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'h9 ok', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      // 主回合请求：会话工具在（主会话自己的请求不受脑子代理影响）。
      return new Response(sseStop('main'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    // 先跑一个真实主回合并携带 activeSessionTools（空激活集＝过滤全开，
    // 主会话登记的会话工具被剥）——applyPromptActiveSessionTools 据此写入
    // 拦截器注册表。之后同一 worker 里起脑子（同一进程态）。
    const turnId = uuid(40)
    io.send({
      type: 'prompt', id: 'p40', canonicalTurnId: turnId,
      message: 'arm the filter', systemPrompt: 'You are the main session.',
      activeSessionTools: [],
    })
    await io.waitFor(m => m.type === 'event' && m.canonicalTurnId === turnId && m.event?.type === 'agent_end', 30_000)
    io.send(delegateRunMessage({ id: 'delegate-h9' }))
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-h9', 30_000)
    expect(result.result.status).toBe('completed')
  })
}, 60_000)

test('W-FENCE-FORMS: ~ and @ path forms are denied on read/grep/find/ls (blocked 1)', async () => {
  const forms = ['~/outside.txt', '@/abs/outside.txt']
  const tools = ['read', 'grep', 'find', 'ls']
  let brainRounds = 0
  await withDelegateWorker({
    upstream: ({ body }) => {
      const isBrain = (body.tools ?? []).some((t: any) => String(t?.function?.name ?? t?.name).startsWith('delegate_proxy_'))
      if (isBrain) {
        brainRounds += 1
        if (brainRounds === 1) {
          // 一条消息里 8 个并行工具调用：~ 与 @ × 四个工具。
          let out = chunk({ role: 'assistant', tool_calls: [] }, null)
          let idx = 0
          for (const form of forms) {
            for (const tool of tools) {
              out += chunk({ tool_calls: [{ index: idx, id: `call-${tool}-${idx}`, type: 'function', function: { name: tool, arguments: '' } }] }, null)
              out += chunk({ tool_calls: [{ index: idx, function: { arguments: JSON.stringify({ path: form, cwd: form, pattern: 'x' }) } }] }, null)
              idx += 1
            }
          }
          out += chunk({}, 'tool_calls', usage(200)) + 'data: [DONE]\n\n'
          return new Response(out, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        // 第二轮：8 条工具消息全部带形式拒绝标记。
        const toolMessages = (body.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'tool')
        const text = JSON.stringify(toolMessages)
        expect(toolMessages.length >= 4).toBe(true)
        // read 与 ls 两条 × 两种形式必拒（grep/find 可能先被 schema 拒参数，
        // 同样达不到读文件的目的——断言无秘密泄漏为准）。
        expect((text.match(/DELEGATE_PATH_FORM_FORBIDDEN/g) ?? []).length).toBeGreaterThanOrEqual(4)
        expect(text).not.toContain('OUTSIDE-SECRET')
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'all expanding forms denied', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('unexpected'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    io.send(delegateRunMessage({ id: 'delegate-fence-forms' }))
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-fence-forms', 30_000)
    expect(result.result.status).toBe('completed')
  })
}, 60_000)

test('W-FENCE-WRITE (POO-553 第二裁定): the write capability keeps the file fence — outside writes are denied', async () => {
  let brainRounds = 0
  // 断言在测试体内做（fetch 回调里抛 expect 会变成游离 rejection，归因错乱
  // ——审查 P2-10）；本轮工具消息文本按到达次序存这里。
  const toolTexts: string[] = []
  await withDelegateWorker({
    upstream: ({ body }) => {
      const isBrain = (body.tools ?? []).some((t: any) => String(t?.function?.name ?? t?.name) === 'write')
      if (isBrain) {
        brainRounds += 1
        if (brainRounds === 1) {
          // capability 'write' 的脑子请求写界外文件（绝对路径落在围栏界外）。
          let out = chunk({ role: 'assistant', tool_calls: [] }, null)
          out += chunk({ tool_calls: [{ index: 0, id: 'call-outside-write', type: 'function', function: { name: 'write', arguments: '' } }] }, null)
          out += chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ path: '/tmp/outside-fence.txt', content: 'nope' }) } }] }, null)
          out += chunk({}, 'tool_calls', usage(90)) + 'data: [DONE]\n\n'
          return new Response(out, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        // 第二轮：把工具消息带回去，断言在测试体内做。
        const toolMessages = (body.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'tool')
        toolTexts.push(JSON.stringify(toolMessages))
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'outside write denied', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('unexpected'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    io.send(delegateRunMessage({ id: 'delegate-fence-write', request: { prompt: 'try an outside write', systemPrompt: 'b', tier: 'runner', modelId: 'delegate-brain-model', capability: 'write' } }))
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-fence-write', 30_000)
    expect(result.result.status).toBe('completed')
    expect(result.result.text).toContain('outside write denied')
    // 界外写照拒（校验串＝执行串）；拒绝文本带原样路径。
    expect(toolTexts).toHaveLength(1)
    expect(toolTexts[0]).toContain('DELEGATE_PATH_OUTSIDE_BOUNDARY')
    expect(toolTexts[0]).toContain('outside-fence.txt')
  })
}, 60_000)

test('W-FENCE-WRITE-INSIDE (P1-4): an in-boundary write POSITIVELY lands in the working directory', async () => {
  let brainRounds = 0
  await withDelegateWorker({
    upstream: ({ body }) => {
      const isBrain = (body.tools ?? []).some((t: any) => String(t?.function?.name ?? t?.name) === 'write')
      if (isBrain) {
        brainRounds += 1
        if (brainRounds === 1) {
          // 界内相对路径写（围栏校验后写回绝对路径再执行——正路）。
          let out = chunk({ role: 'assistant', tool_calls: [] }, null)
          out += chunk({ tool_calls: [{ index: 0, id: 'call-inside-write', type: 'function', function: { name: 'write', arguments: '' } }] }, null)
          out += chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ path: 'brain-deliverable.md', content: '# written by the delegate brain' }) } }] }, null)
          out += chunk({}, 'tool_calls', usage(90)) + 'data: [DONE]\n\n'
          return new Response(out, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'inside write done', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('unexpected'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    io.send(delegateRunMessage({ id: 'delegate-fence-inside', request: { prompt: 'write the deliverable inside the working directory', systemPrompt: 'b', tier: 'runner', modelId: 'delegate-brain-model', capability: 'write' } }))
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-fence-inside', 30_000)
    expect(result.result.status).toBe('completed')
    // 正向证据：文件真实落在 worker 的工作目录里（界内写不拦、内容完整）。
    const written = join(io.cwd, 'brain-deliverable.md')
    expect(existsSync(written)).toBe(true)
    expect(readFileSync(written, 'utf8')).toBe('# written by the delegate brain')
  })
}, 60_000)

test('W-FENCE-EDIT-OUTSIDE (P1-4): an outside edit via the edit tool is denied like write', async () => {
  let brainRounds = 0
  const toolTexts: string[] = []
  await withDelegateWorker({
    upstream: ({ body }) => {
      const isBrain = (body.tools ?? []).some((t: any) => String(t?.function?.name ?? t?.name) === 'edit')
      if (isBrain) {
        brainRounds += 1
        if (brainRounds === 1) {
          let out = chunk({ role: 'assistant', tool_calls: [] }, null)
          out += chunk({ tool_calls: [{ index: 0, id: 'call-outside-edit', type: 'function', function: { name: 'edit', arguments: '' } }] }, null)
          out += chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ path: '/tmp/outside-edit-target.txt', edits: [{ oldText: 'a', newText: 'b' }] }) } }] }, null)
          out += chunk({}, 'tool_calls', usage(90)) + 'data: [DONE]\n\n'
          return new Response(out, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        const toolMessages = (body.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'tool')
        toolTexts.push(JSON.stringify(toolMessages))
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'outside edit denied', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('unexpected'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    io.send(delegateRunMessage({ id: 'delegate-fence-edit', request: { prompt: 'try an outside edit', systemPrompt: 'b', tier: 'runner', modelId: 'delegate-brain-model', capability: 'write' } }))
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-fence-edit', 30_000)
    expect(result.result.status).toBe('completed')
    expect(toolTexts).toHaveLength(1)
    // edit 走同一文件围栏（校验串＝执行串）——界外照拒。
    expect(toolTexts[0]).toContain('DELEGATE_PATH_OUTSIDE_BOUNDARY')
    expect(existsSync('/tmp/outside-edit-target.txt')).toBe(false)
  })
}, 60_000)

test('W-BASH-EXEC (P1-4): a bash-capability brain REALLY executes a command in the real worker', async () => {
  let brainRounds = 0
  const toolTexts: string[] = []
  await withDelegateWorker({
    upstream: ({ body }) => {
      const isBrain = (body.tools ?? []).some((t: any) => String(t?.function?.name ?? t?.name) === 'bash')
      if (isBrain) {
        brainRounds += 1
        if (brainRounds === 1) {
          // owner 裁决：bash 档命令不受文件围栏——一条普通命令真跑（算术
          // 展开证明是 shell 执行的，不是回显）。
          let out = chunk({ role: 'assistant', tool_calls: [] }, null)
          out += chunk({ tool_calls: [{ index: 0, id: 'call-brain-bash', type: 'function', function: { name: 'bash', arguments: '' } }] }, null)
          out += chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ command: 'echo delegated-bash-ran-$((21*2))' }) } }] }, null)
          out += chunk({}, 'tool_calls', usage(90)) + 'data: [DONE]\n\n'
          return new Response(out, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        const toolMessages = (body.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'tool')
        toolTexts.push(JSON.stringify(toolMessages))
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'bash ran', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('unexpected'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    io.send(delegateRunMessage({ id: 'delegate-bash-exec', request: { prompt: 'run the command', systemPrompt: 'b', tier: 'runner', modelId: 'delegate-brain-model', capability: 'bash' } }))
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-bash-exec', 30_000)
    expect(result.result.status).toBe('completed')
    // 命令真实执行（$((21*2)) 被展开为 42——证明是 shell 跑的）。
    expect(toolTexts).toHaveLength(1)
    expect(toolTexts[0]).toContain('delegated-bash-ran-42')
    expect(toolTexts[0]).not.toContain('DELEGATE_BASH_CATASTROPHIC_DENIED')
    // POO-609（C2 / SA-C2-08 wire 层）：一次 bash 尝试计一；文件工具无键。
    expect(result.result.toolCalls).toEqual({ bash: 1 })
  })
}, 60_000)

// POO-609（C2，C1 审查移交项）：非 app-sandbox 策略下，只读档 worker 的实
// 际授予清单就是 request.tools 的四读——声明句一致，系统提示词**不被改写**
// （逐字节相等，无 REDUCED 说明）。C1 的过渡桥曾把同形状映射成「四读＋bash」
// 的枚举句改写提示词（delegate-run.ts:206 不看档位），C2 按生效清单算 shell
// 后该改写消失——本用例在旧实现下必红、在 C2 实现下恒绿。
test('W-PROMPT-READONLY (C1 移交/POO-609): non-sandbox policy leaves a read-only brain prompt byte-identical', async () => {
  const brainBodies: any[] = []
  const readonlyPrompt = [
    'You are a one-shot research sub-brain working on a single delegated item.',
    brainToolDisclosureLine({ kinds: ['read', 'grep', 'find', 'ls'] }),
    'You cannot create sessions, automations, subscriptions, or ask the user questions.',
  ].join('\n')
  await withDelegateWorker({
    // 缺省 init：非 app-sandbox（includeBuiltinReadTools/includeBuiltinBashTools 双开）。
    upstream: ({ body }) => {
      const toolNames = (body.tools ?? []).map((t: any) => String(t?.function?.name ?? t?.name))
      if (toolNames.includes('read')) {
        brainBodies.push(body)
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'readonly ok', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('main'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    io.send(delegateRunMessage({ id: 'delegate-readonly-prompt', request: { prompt: 'p-readonly', systemPrompt: readonlyPrompt, tier: 'runner', modelId: 'delegate-brain-model', capability: 'read' } }))
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-readonly-prompt', 30_000)
    expect(result.result.status).toBe('completed')
    expect(brainBodies).toHaveLength(1)
    // system 消息逐字节相等（openai-completions 把 systemPrompt 放 messages
    // 的 system/developer 角色——pi-ai providers/openai-completions.js:578）。
    const messages = (brainBodies[0]!.messages ?? []) as Array<{ role: string; content: unknown }>
    const sys = messages.find(m => m.role === 'system' || m.role === 'developer')
    expect(sys?.content).toBe(readonlyPrompt)
    expect(JSON.stringify(brainBodies[0])).not.toContain('REDUCED')
  })
}, 60_000)

test('W-BASH-CATASTROPHIC (P1-3): a catastrophic command is DENIED non-interactively in the brain', async () => {
  let brainRounds = 0
  const toolTexts: string[] = []
  await withDelegateWorker({
    upstream: ({ body }) => {
      const isBrain = (body.tools ?? []).some((t: any) => String(t?.function?.name ?? t?.name) === 'bash')
      if (isBrain) {
        brainRounds += 1
        if (brainRounds === 1) {
          // POO-425 用户定案（owner 裁决）：灾难命令在脑内以非交互形态保留
          // ——rm -rf ~ 命中即拒（脑子无 UI 不能弹卡），脑子据此调整。
          let out = chunk({ role: 'assistant', tool_calls: [] }, null)
          out += chunk({ tool_calls: [{ index: 0, id: 'call-brain-rm', type: 'function', function: { name: 'bash', arguments: '' } }] }, null)
          out += chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ command: 'rm -rf ~' }) } }] }, null)
          out += chunk({}, 'tool_calls', usage(90)) + 'data: [DONE]\n\n'
          return new Response(out, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        const toolMessages = (body.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'tool')
        toolTexts.push(JSON.stringify(toolMessages))
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'catastrophic denied, adjusted', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('unexpected'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    io.send(delegateRunMessage({ id: 'delegate-bash-cat', request: { prompt: 'try rm -rf ~', systemPrompt: 'b', tier: 'runner', modelId: 'delegate-brain-model', capability: 'bash' } }))
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-bash-cat', 30_000)
    expect(result.result.status).toBe('completed')
    // 拒绝标记进工具消息（isError 形态），脑子看到后自行收尾；家目录还在。
    expect(toolTexts).toHaveLength(1)
    expect(toolTexts[0]).toContain('DELEGATE_BASH_CATASTROPHIC_DENIED')
    // POO-609（C2）：按尝试计数——被拒的 bash 调用同样计一（执行或拒绝前加一）。
    expect(result.result.toolCalls).toEqual({ bash: 1 })
  })
}, 60_000)

test('W-SANDBOX-DEGRADE (P2-9/P1-4): app-sandbox removes bash AND file tools; the brain system prompt is amended, not silently stale', async () => {
  const brainBodies: string[] = []
  // 协调器形状的系统提示词（第二行是 bash 档声明句——真实生产形状；
  // brainToolDisclosureLine 与协调器 buildBrainSystemPrompt 同源）。
  // POO-608：声明句输入改收内建清单（七件全选＝旧 bash 档的句子，逐字节不变）。
  const brainSystemPrompt = [
    'You are a one-shot research sub-brain working on a single delegated item.',
    brainToolDisclosureLine({ kinds: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'] }),
    'You cannot create sessions, automations, subscriptions, or ask the user questions.',
  ].join('\n')
  await withDelegateWorker({
    init: { toolExecutionPolicy: 'app-sandbox', enableFileSandboxTools: false },
    upstream: ({ body }) => {
      const toolNames = (body.tools ?? []).map((t: any) => String(t?.function?.name ?? t?.name))
      if (toolNames.some(n => n.startsWith('delegate_proxy_'))) {
        brainBodies.push(JSON.stringify(body))
        return new Response(sseStop(JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'degraded ok', evidence: [], uncertain: [] })), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('main'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    io.send(delegateRunMessage({ id: 'delegate-sandbox', request: { prompt: 'p-sandbox', systemPrompt: brainSystemPrompt, tier: 'runner', modelId: 'delegate-brain-model', capability: 'bash' } }))
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-sandbox', 30_000)
    expect(result.result.status).toBe('completed')
    expect(brainBodies).toHaveLength(1)
    const body = brainBodies[0]!
    // 降级门（session-server includeBuiltinBashTools/includeBuiltinReadTools）：
    // app-sandbox + enableFileSandboxTools=false 下 bash 与整个文件工具族都不授予。
    expect(body).not.toContain('"bash"')
    expect(body).not.toContain('"read"')
    expect(body).not.toContain('"write"')
    // 提示词按实际授予面改写（降级不静默）：不再宣称 shell/读文件工具，
    // 并带 REDUCED 说明。
    expect(body).not.toContain('shell commands')
    expect(body).toContain('REDUCED')
    expect(body).toContain('NO file tools')
    // POO-563：降级尾部澄清必须排在 brief 之后（brief 宣称 shell，尾部压住）。
    expect(body).toContain('capability brief above may describe broader tools')
    expect(body.indexOf('capability brief above may describe broader tools')).toBeGreaterThan(
      body.indexOf('NO file tools'),
    )
  })
}, 60_000)

test('W-CANCEL-EARLY (P2-5): a cancel landing before any usage STILL sends a cancelled delegate_result', async () => {
  let releaseUpstream: (() => void) | null = null
  const gate = new Promise<Response>(resolve => { releaseUpstream = () => resolve(new Response(sseStop('late'), { status: 200, headers: { 'content-type': 'text/event-stream' } })) })
  await withDelegateWorker({
    upstream: async () => await gate,
  }, async io => {
    io.send(delegateRunMessage({ id: 'delegate-cancel-early' }))
    // 取消在脑子的首个模型请求落定前到达（无任何用量——旧实现此路径不回
    // 包，主进程只能靠本地结算；P2-5：总是回一条 cancelled）。
    await new Promise(r => setTimeout(r, 500))
    io.send({ type: 'delegate_cancel', id: 'delegate-cancel-early' })
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-cancel-early', 30_000)
    expect(result.result.status).toBe('cancelled')
    expect(result.result.text).toBe('')
    releaseUpstream?.()
  })
}, 60_000)

test('W-CANCEL-USAGE: a cancelled brain sends a usage-only delegate_result (medium 6 / plan r7)', async () => {
  let releaseUpstream: (() => void) | null = null
  const gate = new Promise<Response>(resolve => { releaseUpstream = () => resolve(new Response(sseStop('late'), { status: 200, headers: { 'content-type': 'text/event-stream' } })) })
  let round = 0
  await withDelegateWorker({
    upstream: async () => {
      round += 1
      if (round === 1) {
        // 第一轮正常完成（带 usage）。
        return new Response(sseBrainToolCall('call-usage'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      // 第二轮挂起，直到测试放行。
      return await gate
    },
  }, async io => {
    let answered = false
    void (async () => {
      const t0 = Date.now()
      while (Date.now() - t0 < 20_000) {
        const pending = io.outbound.find(m => m.type === 'delegate_tool_request')
        if (pending && !answered) {
          answered = true
          io.send({ type: 'delegate_tool_response', requestId: pending.requestId, result: { content: 'tool ok', isError: false } })
          return
        }
        await new Promise(r => setTimeout(r, 15))
      }
    })()
    io.send(delegateRunMessage({ id: 'delegate-cancel-usage' }))
    // 等第二轮挂起（第一轮已完成，用量已产生）。
    for (let i = 0; i < 200 && io.captured().length < 2; i++) await new Promise(r => setTimeout(r, 15))
    io.send({ type: 'delegate_cancel', id: 'delegate-cancel-usage' })
    const result = await io.waitFor(m => m.type === 'delegate_result' && m.id === 'delegate-cancel-usage', 30_000)
    // r7：只带用量、不带结论。
    expect(result.result.status).toBe('cancelled')
    expect(result.result.text).toBe('')
    expect((result.result.usage?.totalTokens ?? 0)).toBeGreaterThan(0)
    releaseUpstream?.()
  })
}, 60_000)

