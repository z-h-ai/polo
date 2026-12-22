/**
 * POO-479 unit 3 wire tests — the worker turn runtime over the REAL
 * `session-server.ts` subprocess + loopback fake upstream (no network);
 * throwaway HOME + POLO_AI_CONFIG_DIR. Fixture mirrors
 * thinking-level-compaction.wire.test.ts (real subprocess, Bun.serve
 * upstream, compaction requests identified by pi's SUMMARIZATION_SYSTEM_PROMPT).
 *
 * Contracts pinned here (plan §4 unit 3):
 *  - the compaction THRESHOLD at four usage points (130,978 / 131,100 /
 *    151,000 / 171,000 against window 147456 → threshold 131,072): below it
 *    the next turn sends directly; above it the turn runtime PRE-SENDS a
 *    compaction first (the engine is pinned OFF and fires nothing);
 *  - TRUE overflow (error matches the SDK word list AND usage near the
 *    window) → drop trailing error assistant → compact → drop again →
 *    agent.continue() → the turn COMPLETES with overflowResends=1;
 *  - a failed RECOVERY compaction on a true overflow → `compaction_failed`,
 *    and the next message still works;
 *  - the post-compaction reply not starting within compactResendStartTimeoutMs
 *    → `no_response` (the reply is judged, not the socket — see
 *    turn-state-machine.ts resend-start semantics);
 *  - first-event watchdog (request issued, silence) → `no_response`, with
 *    NO automatic resend (plan §7 ruling #1: exactly one upstream request);
 *  - stream-idle watchdog (data then silence) → `stalled`;
 *  - a long TOOL execution arms nothing: the turn completes even when the
 *    tool takes longer than the tightened watchdog constants;
 *  - order contract on every turn: polo_turn_status(admitted) first,
 *    exactly ONE polo_turn_end, released BEFORE the final agent_end, and
 *    mid-turn agent_ends are suppressed (exactly one agent_end per turn).
 *
 * The 30s/10min watchdogs are tightened through POLO_TURN_RUNTIME_PARAMS —
 * the documented test seam in turn-runtime/params.ts; the shipped defaults
 * are asserted in turn-state-machine.test.ts.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

const SERVER = join(import.meta.dir, '..', 'session-server.ts')
const SUMMARIZATION_MARKER = 'context summarization assistant'

type Outbound = Record<string, any>
type Captured = { label: string; at: number; body: any }

const uuid = (n: number) => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000'

const isCompactionRequest = (body: any) => JSON.stringify(body).includes(SUMMARIZATION_MARKER)
const isStreamingRequest = (body: any) => body?.stream === true

/** openai-completions usage the SDK will read as totalTokens = P + C. */
const usage = (totalTokens: number) => ({ prompt_tokens: totalTokens - 4, completion_tokens: 4 })

function sseStop(text: string, totalTokens: number): string {
  const chunk = (delta: unknown, finish: string | null, withUsage?: unknown) =>
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', ...(withUsage ? { usage: withUsage } : {}), choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  return chunk({ role: 'assistant', content: text }, null)
    + chunk({}, 'stop', usage(totalTokens))
    + 'data: [DONE]\n\n'
}

function sseToolCall(toolName: string): string {
  const chunk = (delta: unknown, finish: string | null) =>
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  return chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: toolName, arguments: '' } }] }, null)
    + chunk({ tool_calls: [{ index: 0, function: { arguments: '{}' } }] }, null)
    + chunk({}, 'tool_calls')
    + 'data: [DONE]\n\n'
}

const overflowErrorMessage = 'input token count (999999) exceeds the maximum number of tokens allowed (3000)'

/** HTTP 400 whose message matches pi-ai's overflow word list (Case 1 only). */
const overflowResponse = () => new Response(
  JSON.stringify({ error: { message: overflowErrorMessage, type: 'invalid_request_error' } }),
  { status: 400, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } },
)

/** A response that never produces data (holds the request open). */
function heldResponse(): Response {
  return new Response(new ReadableStream({ start() { /* hold until aborted */ } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** One delta chunk, then hold the stream open forever. */
function oneDeltaThenHold(text: string): Response {
  const chunk = `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(chunk))
      // hold — never closes
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

interface WorkerOptions {
  contextWindow: number
  paramsOverride?: Record<string, number>
  /** Upstream handler per captured request, in arrival order. */
  upstream: (body: any, index: number) => Response | Promise<Response>
  withSessionTool?: boolean
}

interface WireIo {
  /** One full prompt turn; resolves after the turn's FINAL agent_end. */
  promptTurn: (label: string, message?: string) => Promise<{ turnId: string; events: Outbound[] }>
  /** Sends the prompt without waiting for the end (for mid-turn exchanges). */
  startTurn: (label: string, message?: string) => { turnId: string; done: Promise<{ events: Outbound[] }> }
  /** Sends raw protocol messages (register_tools …). */
  send: (msg: unknown) => void
  /** Waits for a tool_execute_request and returns its requestId. */
  waitForToolRequest: () => Promise<string>
  captured: () => Captured[]
  outbound: Outbound[]
}

async function withWireWorker(options: WorkerOptions, run: (io: WireIo) => Promise<void>): Promise<void> {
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
      if (process.env.POLO_WIRE_DEBUG) {
        const messages = Array.isArray(body?.messages) ? body.messages : []
        const last = messages.at(-1)
        console.error(`[wire] upstream #${index} stream=${body?.stream === true} compaction=${isCompactionRequest(body)} msgs=${messages.length} lastRole=${last?.role ?? '-'} lastStop=${JSON.stringify(last?.stopReason ?? null)}`)
        if (process.env.POLO_WIRE_DEBUG === '2') {
          for (const m of messages.slice(-3)) {
            const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)?.slice(0, 120)
            console.error(`[wire]   role=${m.role} ${String(text).slice(0, 140)}`)
          }
        }
      }
      captured.push({ label: '(upstream)', at: Date.now(), body })
      return await options.upstream(body, index)
    },
  })
  const baseUrl = `http://127.0.0.1:${upstream.port}/v1`

  const home = mkdtempSync(join(tmpdir(), 'poo479-turn-'))
  const cfg = join(home, 'polo-config')
  const sessionPath = join(home, 'session')
  const cwd = join(home, 'cwd')
  mkdirSync(cfg, { recursive: true })
  mkdirSync(sessionPath, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/^(https?_proxy|all_proxy|no_proxy)$/i.test(k)) continue
    env[k] = v
  }
  Object.assign(env, {
    HOME: home,
    POLO_AI_CONFIG_DIR: cfg,
    NO_PROXY: '127.0.0.1,localhost',
    ...(options.paramsOverride ? { POLO_TURN_RUNTIME_PARAMS: JSON.stringify(options.paramsOverride) } : {}),
  })

  const child = spawn(process.execPath, [SERVER], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams
  const outbound: Outbound[] = []
  const stderr: string[] = []
  let buf = ''
  child.stderr.on('data', d => {
    stderr.push(String(d))
    if (process.env.POLO_WIRE_DEBUG) console.error('[worker stderr]', String(d))
  })
  child.stdout.on('data', d => {
    buf += String(d)
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      try { outbound.push(JSON.parse(line)) } catch { outbound.push({ _unparsed: line.slice(0, 120) }) }
    }
  })
  const send = (msg: unknown) => child.stdin.write(JSON.stringify(msg) + '\n')
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
  const waitFor = async (pred: (m: Outbound) => boolean, ms = 60_000): Promise<Outbound> => {
    const start = outbound.length
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      for (let k = start; k < outbound.length; k++) if (pred(outbound[k]!)) return outbound[k]!
      if (child.exitCode !== null) throw new Error(`worker exited early code=${child.exitCode}\n${stderr.join('').slice(-2500)}`)
      await sleep(20)
    }
    throw new Error(`timeout; outbound types: ${outbound.map(o => o.type + (o.event ? ':' + o.event.type : '')).join(',')}\nstderr tail:\n${stderr.join('').slice(-2500)}`)
  }

  let turn = 10
  const io = {
    /** Sends the prompt WITHOUT waiting; join with `done` once any mid-turn
     *  protocol exchanges (tool responses) are done. */
    startTurn: (label: string, message = 'hello'): { turnId: string; done: Promise<{ events: Outbound[] }> } => {
      void label
      const id = `p${turn}`
      const turnId = uuid(turn++)
      const marker = outbound.length
      send({ type: 'prompt', id, canonicalTurnId: turnId, message, systemPrompt: 'You are a turn runtime wire probe assistant.' })
      return {
        turnId,
        done: (async () => {
          await waitFor(m => m.type === 'event' && m.event?.type === 'agent_end' && m.canonicalTurnId === turnId)
          return { events: outbound.slice(marker) }
        })(),
      }
    },
    promptTurn: async (label: string, message = 'hello'): Promise<{ turnId: string; events: Outbound[] }> => {
      const started = io.startTurn(label, message)
      const result = await started.done
      return { turnId: started.turnId, events: result.events }
    },
    send,
    waitForToolRequest: async (): Promise<string> => {
      const msg = await waitFor(m => m.type === 'tool_execute_request')
      return msg.requestId as string
    },
    captured: () => captured,
    outbound,
  }

  try {
    send({
      type: 'init', apiKey: 'wire-test-key', model: 'deepseek-flash', cwd, thinkingLevel: 'max', workspaceRootPath: home,
      sessionId: uuid(1), sessionPath, workingDirectory: cwd, plansFolderPath: cwd, miniModel: 'deepseek-flash',
      baseUrl, customEndpoint: { api: 'openai-completions' },
      customModels: [{ id: 'deepseek-flash', contextWindow: options.contextWindow }],
      piAuth: { provider: 'custom-endpoint', credential: { type: 'api_key', key: 'wire-test-key' } },
      toolExecutionPolicy: 'app-sandbox', enableFileSandboxTools: false,
    })
    await waitFor(m => m.type === 'ready')
    if (options.withSessionTool) {
      send({ type: 'register_tools', scope: 'session', tools: [{ name: 'probe_tool', description: 'probe tool', inputSchema: { type: 'object', properties: {} } }] })
      await sleep(150)
    }
    await run(io)
  } finally {
    send({ type: 'shutdown' })
    await sleep(300)
    child.kill()
    await upstream.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}

/** Shared order-contract assertions for one finished turn's events. */
function expectTurnContract(turnId: string, events: Outbound[], expectedOutcome: string, auto?: Partial<Record<string, number>>) {
  const turnEvents = events.filter(m => m.type === 'event' && m.canonicalTurnId === turnId)
  const statuses = turnEvents.filter(m => m.event?.type === 'polo_turn_status')
  expect(statuses.length).toBeGreaterThanOrEqual(1)
  expect(statuses[0]!.event.phase).toBe('admitted')
  const turnEnds = turnEvents.filter(m => m.event?.type === 'polo_turn_end')
  expect(turnEnds).toHaveLength(1) // 每回合恰好一次
  const end = turnEnds[0]!.event
  expect(end.outcome).toBe(expectedOutcome)
  if (auto) for (const [key, value] of Object.entries(auto)) expect(end.auto[key]).toBe(value)
  const agentEnds = turnEvents.filter(m => m.event?.type === 'agent_end')
  expect(agentEnds).toHaveLength(1) // mid-turn agent_ends stay suppressed
  const statusIndex = turnEvents.findIndex(m => m.event?.type === 'polo_turn_end')
  const agentEndIndex = turnEvents.findIndex(m => m.event?.type === 'agent_end')
  expect(statusIndex).toBeLessThan(agentEndIndex) // polo_turn_end → agent_end
  return end
}

const summaryOkResponse = () => new Response(
  JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'summary ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }),
  { status: 200, headers: { 'content-type': 'application/json' } },
)

test('W1 compaction threshold at four usage points: 130,978 sends directly; 131,100 / 151,000 / 171,000 pre-compact first', async () => {
  const WINDOW = 147_456 // threshold = window − reserveTokens(16384) = 131,072
  const POINTS = [130_978, 131_100, 151_000, 171_000]
  // Shape-driven upstream: summaries always succeed; STREAMING replies come
  // off a script — per scenario [turnA (usage=U), turnB (usage=small)].
  const streamingScript: number[] = []
  for (const point of POINTS) {
    streamingScript.push(point)
    streamingScript.push(200)
  }
  await withWireWorker({
    contextWindow: WINDOW,
    upstream: (body) => {
      if (isCompactionRequest(body)) return summaryOkResponse()
      const totalTokens = streamingScript.shift() ?? 200
      return new Response(sseStop('ok reply', totalTokens), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    for (const [scenario, point] of POINTS.entries()) {
      const shouldCompact = point > 131_072
      // Turn A: reports usage=U; itself never compacts (fresh small usage at entry).
      const turnA = await io.promptTurn(`s${scenario}-a`)
      expectTurnContract(turnA.turnId, turnA.events, 'completed', { compactions: 0 })
      // Turn B: the pre-send threshold now reads U (+ trailing user message).
      const before = io.captured().length
      const turnB = await io.promptTurn(`s${scenario}-b`)
      expectTurnContract(turnB.turnId, turnB.events, 'completed', { compactions: shouldCompact ? 1 : 0 })
      const captured = io.captured().slice(before)
      const streamingRequests = captured.filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))
      const summaryRequests = captured.filter(c => isCompactionRequest(c.body))
      expect(streamingRequests.length).toBe(1) // turn B's own reply request
      if (shouldCompact) {
        expect(summaryRequests.length).toBe(1)
        // Summary strictly BEFORE the turn B reply request.
        const summaryAt = captured.indexOf(summaryRequests[0]!)
        const replyAt = captured.indexOf(streamingRequests[0]!)
        expect(summaryAt).toBeLessThan(replyAt)
      } else {
        expect(summaryRequests.length).toBe(0)
      }
    }
  })
}, 180_000)

test('W2 true overflow → drop error assistant → compact → resend → turn completes with overflowResends=1', async () => {
  let overflowSeen = 0
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 3000, // window − reserveTokens < 0 → any occupancy is "near the window"
    upstream: (body) => {
      if (isCompactionRequest(body)) return summaryOkResponse()
      streamingRequests++
      // Warm-up streaming request replies normally; the NEXT streaming
      // request (the overflow turn's own reply request) errors; anything
      // after that is the recovery resend.
      if (streamingRequests === 2) { overflowSeen++; return overflowResponse() }
      return new Response(sseStop(streamingRequests <= 1 ? 'first ok' : 'recovered after compaction', streamingRequests <= 1 ? 100 : 120), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    await io.promptTurn('warm-up turn')
    const before = io.captured().length
    const turn = await io.promptTurn('overflow turn')
    // Two compactions this turn: the PRE-SEND one (usage 100 is already
    // "near" the tiny window) AND the recovery one after the true overflow.
    const end = expectTurnContract(turn.turnId, turn.events, 'completed', { overflowResends: 1, compactions: 2 })
    expect(end.reasons).toContain('context_overflow')
    const captured = io.captured().slice(before)
    expect(captured.filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body)).length).toBe(2) // errored + resend
    expect(captured.filter(c => isCompactionRequest(c.body)).length).toBe(2) // pre-send + recovery
    expect(overflowSeen).toBe(1)
    // The errored message_end is still forwarded mid-turn (status quo), the
    // final assistant message_end carries the recovered reply.
    const messageEnds = turn.events.filter(m => m.event?.type === 'message_end' && m.event.message?.role === 'assistant')
    expect(messageEnds.some(m => m.event.message.stopReason === 'error')).toBe(true)
    expect(messageEnds.at(-1)!.event.message.content?.[0]?.text).toBe('recovered after compaction')
  })
}, 120_000)

test('W3 recovery compaction fails on a true overflow → compaction_failed, and the next message still works', async () => {
  let streamingRequests = 0
  let summaryRequests = 0
  await withWireWorker({
    contextWindow: 3000,
    upstream: (body) => {
      if (isCompactionRequest(body)) {
        summaryRequests++
        // Summary #1 = the overflow turn's PRE-SEND compaction (succeeds;
        // a failed pre-send must NOT end the turn). Summary #2 = the
        // RECOVERY compaction — THAT is the one that fails.
        if (summaryRequests === 2) {
          return new Response(JSON.stringify({ error: { message: 'summary backend exploded' } }), { status: 500, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } })
        }
        return summaryOkResponse()
      }
      streamingRequests++
      if (streamingRequests === 2) return overflowResponse()
      return new Response(sseStop(streamingRequests <= 1 ? 'first ok' : 'next message ok', streamingRequests <= 1 ? 100 : 140), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    await io.promptTurn('warm-up turn')
    const turn = await io.promptTurn('overflow turn with failing compaction')
    // The turn's PRE-SEND compaction (summary #1) succeeds; the RECOVERY
    // compaction (summary #2) is the one that fails → compaction_failed.
    const end = expectTurnContract(turn.turnId, turn.events, 'compaction_failed', { overflowResends: 1, compactions: 1 })
    expect(end.reasons).toContain('context_overflow')
    // 下一条消息正常: pre-send compaction now succeeds and the reply arrives.
    const next = await io.promptTurn('follow-up turn')
    expectTurnContract(next.turnId, next.events, 'completed')
  })
}, 120_000)

test('W4 the post-compaction reply not starting within compactResendStartTimeoutMs → no_response', async () => {
  await withWireWorker({
    contextWindow: 147_456,
    paramsOverride: { compactResendStartTimeoutMs: 1500, firstEventTimeoutMs: 60_000, streamIdleTimeoutMs: 600_000 },
    upstream: (_body, index) => {
      if (isCompactionRequest(_body)) {
        return new Response(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'summary ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      // Turn 1 replies normally; turn 2's POST-COMPACTION reply never starts.
      if (index === 0) return new Response(sseStop('first ok', 131_100), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      return heldResponse()
    },
  }, async io => {
    await io.promptTurn('turn that crosses the threshold')
    const t0 = Date.now()
    const turn = await io.promptTurn('post-compaction silent turn')
    const end = expectTurnContract(turn.turnId, turn.events, 'no_response')
    void end
    const elapsed = Date.now() - t0
    // Fired by the 1.5s resend-start watchdog, not the 60s first-event one.
    expect(elapsed).toBeLessThan(15_000)
    expect(elapsed).toBeGreaterThan(500)
  })
}, 90_000)

test('W5 first-event watchdog: request issued but silent → no_response, exactly ONE upstream request (no auto resend)', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    paramsOverride: { firstEventTimeoutMs: 2500, streamIdleTimeoutMs: 600_000, compactResendStartTimeoutMs: 600_000 },
    upstream: (_body) => {
      streamingRequests++
      return heldResponse()
    },
  }, async io => {
    const turn = await io.promptTurn('silent start turn')
    expectTurnContract(turn.turnId, turn.events, 'no_response')
    expect(streamingRequests).toBe(1) // plan §7 ruling #1: no automatic resend
  })
}, 90_000)

test('W6 stream-idle watchdog: one delta then silence → stalled', async () => {
  await withWireWorker({
    contextWindow: 200_000,
    paramsOverride: { firstEventTimeoutMs: 60_000, streamIdleTimeoutMs: 2000, compactResendStartTimeoutMs: 600_000 },
    upstream: (_body) => oneDeltaThenHold('partial'),
  }, async io => {
    const turn = await io.promptTurn('stalling stream turn')
    expectTurnContract(turn.turnId, turn.events, 'stalled')
  })
}, 90_000)

test('W7 a long tool execution arms nothing: the turn completes despite a tool slower than both watchdogs', async () => {
  await withWireWorker({
    contextWindow: 200_000,
    paramsOverride: { firstEventTimeoutMs: 2000, streamIdleTimeoutMs: 2000, compactResendStartTimeoutMs: 600_000 },
    withSessionTool: true,
    upstream: (_body, index) => {
      if (index === 0) return new Response(sseToolCall('probe_tool'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      return new Response(sseStop('done after tool', 150), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const started = io.startTurn('tool turn')
    // Hold the tool for LONGER than both tightened watchdogs.
    const requestId = await io.waitForToolRequest()
    await new Promise(resolve => setTimeout(resolve, 4500))
    io.send({ type: 'tool_execute_response', requestId, result: { content: 'tool result', isError: false } })
    const turn = { turnId: started.turnId, events: (await started.done).events }
    expectTurnContract(turn.turnId, turn.events, 'completed', { compactions: 0 })
  })
}, 90_000)
