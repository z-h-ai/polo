/**
 * POO-479 unit 3 wire tests — the worker turn runtime over the REAL
 * `session-server.ts` subprocess + loopback fake upstream (no network);
 * throwaway HOME + POLO_AI_CONFIG_DIR. Fixture mirrors
 * thinking-level-compaction.wire.test.ts (real subprocess, Bun.serve
 * upstream, compaction requests identified by pi's SUMMARIZATION_SYSTEM_PROMPT).
 *
 * Contracts pinned here (plan §4 unit 3 + POO-479 review round):
 *  - the compaction THRESHOLD at four usage points (113,362 / 113,484 /
 *    151,000 / 171,000 against window 147456 → POO-569 B0 threshold 113,456
 *    = window − min(outReserve 21000, 65536) − 13000): below it
 *    the next turn sends directly; above it the turn runtime PRE-SENDS a
 *    compaction first (the engine is pinned OFF and fires nothing);
 *  - the review-B1 judgment-baseline invariant: a reply AFTER a compaction
 *    (pre-send W8, recovery resend W9, length stop W10) is still judged —
 *    the verdict set is re-anchored because compact() rebuilds agent state;
 *  - the finalized overflow rule BOTH halves end to end: true overflow
 *    (word list + proximity) recovers once (W9); word list without
 *    proximity → plain error, no compaction (W13); a fresh pre-send
 *    compaction makes the stale usage evidence ineligible (W2);
 *  - the held overflow error message_end (unit 4 review, TC-BASE-03): a
 *    recovery SUCCESS never forwards it — zero error red cards reach the
 *    main process (W9); a recovery FAILURE releases it verbatim before
 *    polo_turn_end so the baseline error presentation is unchanged (W3,
 *    W13);
 *  - a failed RECOVERY compaction on a true overflow → `compaction_failed`
 *    with the trace on reasons (W3), a failed PRE-SEND compaction still
 *    sends with the trace on reasons (W14);
 *  - post-compaction silence: the request was issued → the first-event
 *    watchdog ends the turn (review I3 narrowed the 10s resend-start timer
 *    to the compaction-end → request-issue gap) (W4);
 *  - first-event watchdog (request issued, silence) → `no_response`, with
 *    NO automatic resend (plan §7 ruling #1: exactly one upstream request) (W5);
 *  - stream-idle watchdog (data then silence) → `stalled` (W6);
 *  - a long TOOL execution arms nothing: the turn completes even when the
 *    tool takes longer than the tightened watchdog constants (W7);
 *  - user abort mid-request (W11) and mid-COMPACTION (W12): exactly one
 *    polo_turn_end(aborted) + one agent_end, no further requests;
 *  - a queued turn aborted BEFORE admission ends exactly once through the
 *    legacy exit: admitted > polo_turn_end(error) > error > agent_end (W15, review I2);
 *  - order contract on every turn: polo_turn_status(admitted) first,
 *    exactly ONE polo_turn_end, released BEFORE the final agent_end, and
 *    mid-turn agent_ends are suppressed (exactly one agent_end per turn).
 *
 * The 30s/10min watchdogs are tightened through POLO_TURN_RUNTIME_PARAMS —
 * the documented test seam in turn-runtime/params.ts; the shipped defaults
 * are asserted in turn-state-machine.test.ts.
 */
import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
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

function sseStop(text: string, totalTokens: number, finish = 'stop'): string {
  const chunk = (delta: unknown, finishReason: string | null, withUsage?: unknown) =>
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', ...(withUsage ? { usage: withUsage } : {}), choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
  return chunk({ role: 'assistant', content: text }, null)
    + chunk({}, finish, usage(totalTokens))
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

/** POO-480 unit 7: a thinking-only stream (reasoning_content deltas, no content). */
function sseThinkingOnly(totalTokens: number, finish = 'length'): string {
  const chunk = (delta: unknown, finishReason: string | null, withUsage?: unknown) =>
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', ...(withUsage ? { usage: withUsage } : {}), choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
  return chunk({ role: 'assistant', reasoning_content: 'long reasoning about the task' }, null)
    + chunk({}, finish, usage(totalTokens))
    + 'data: [DONE]\n\n'
}

/** POO-480 unit 7: an empty reply — role delta only, then the finish. */
function sseEmpty(totalTokens: number, finish = 'stop'): string {
  const chunk = (delta: unknown, finishReason: string | null, withUsage?: unknown) =>
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', ...(withUsage ? { usage: withUsage } : {}), choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
  return chunk({ role: 'assistant', content: '' }, null)
    + chunk({}, finish, usage(totalTokens))
    + 'data: [DONE]\n\n'
}

/**
 * POO-480 unit 7: N tool calls in one message. The LAST call's args are the
 * caller's cut-JSON string (Pi repairs it into a valid object — the
 * interception is what must stop it).
 */
function sseToolCalls(calls: Array<{ id: string; name: string; args: string }>, finish: string, totalTokens = 120): string {
  const chunk = (delta: unknown, finishReason: string | null, withUsage?: unknown) =>
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', ...(withUsage ? { usage: withUsage } : {}), choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
  let out = chunk({ role: 'assistant', tool_calls: [] }, null)
  for (const [index, call] of calls.entries()) {
    out += chunk({ tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] }, null)
    out += chunk({ tool_calls: [{ index, function: { arguments: call.args } }] }, null)
  }
  out += chunk({}, finish, usage(totalTokens))
  out += 'data: [DONE]\n\n'
  return out
}

const overflowErrorMessage = 'input token count (999999) exceeds the maximum number of tokens allowed (3000)'

/** HTTP 400 whose message matches pi-ai's overflow word list (Case 1 only). */
const overflowResponse = () => new Response(
  JSON.stringify({ error: { message: overflowErrorMessage, type: 'invalid_request_error' } }),
  { status: 400, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } },
)

/** The gateway's max_tokens rejection shape: a bare EMPTY-BODY 400 (probe-ceiling-a.log) — the output-limit classifier accepts it, the overflow classifier does not (the Cerebras pattern is excluded). */
const maxTokensRejectResponse = () => new Response('', { status: 400, headers: { 'x-should-retry': 'false' } })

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
  /** POO-534 阻塞 1: register these REAL session tool names (e.g. `mcp__session__delegate`) instead of probe_tool. */
  sessionToolNames?: string[]
  /**
   * 'app-sandbox' (default) = the POO-479 fixture shape (file tools off).
   * 'full' = no toolExecutionPolicy — built-in tools (Write/Bash/…) available
   * WITH per-call pre_tool_use approval (POO-480 unit 7's interception tests).
   */
  toolExecutionPolicy?: 'app-sandbox' | 'full'
}

interface WireIo {
  /** One full prompt turn; resolves after the turn's FINAL agent_end. */
  promptTurn: (label: string, message?: string) => Promise<{ turnId: string; events: Outbound[] }>
  /** Sends the prompt without waiting for the end (for mid-turn exchanges). */
  startTurn: (label: string, message?: string) => { turnId: string; done: Promise<{ events: Outbound[] }> }
  /** Sends raw protocol messages (register_tools, abort …). */
  send: (msg: unknown) => void
  /** Waits for an outbound protocol message matching the predicate. */
  waitFor: (pred: (m: Outbound) => boolean, ms?: number) => Promise<Outbound>
  /** Waits for THIS turn's tool_execute_request and returns its requestId (review N8: the predicate carries the turnId). */
  waitForToolRequest: (turnId: string) => Promise<string>
  captured: () => Captured[]
  outbound: Outbound[]
  /** The fixture's sessionPath — for SDK session-file (JSONL) assertions. */
  sessionPath: string
  /** The worker's stderr tail (W29 diagnosis; only populated on demand). */
  stderrTail: () => string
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
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      // Scan the WHOLE buffer every poll: several protocol messages can land
      // between two waitFor calls (e.g. two turns ending back-to-back), so a
      // "new arrivals only" cursor would miss already-buffered matches. Each
      // harness serves ONE test with distinct canonicalTurnIds, so an older
      // entry can only match when it IS the event this wait is for.
      const hit = outbound.find(pred)
      if (hit) return hit
      if (child.exitCode !== null) throw new Error(`worker exited early code=${child.exitCode}\n${stderr.join('').slice(-2500)}`)
      await sleep(20)
    }
    throw new Error(`timeout; outbound: ${outbound.map(o => o.type + (o.event ? ':' + o.event.type + ':' + String(o.canonicalTurnId).slice(0, 8) : '')).join(',')}\nstderr tail:\n${stderr.join('').slice(-2500)}`)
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
    waitFor,
    waitForToolRequest: async (turnId: string): Promise<string> => {
      const msg = await waitFor(m => m.type === 'tool_execute_request' && m.canonicalTurnId === turnId)
      return msg.requestId as string
    },
    captured: () => captured,
    outbound,
    sessionPath,
    stderrTail: () => stderr.slice(-40).join(''),
  }

  try {
    send({
      type: 'init', apiKey: 'wire-test-key', model: 'deepseek-flash', cwd, thinkingLevel: 'max', workspaceRootPath: home,
      sessionId: uuid(1), sessionPath, workingDirectory: cwd, plansFolderPath: cwd, miniModel: 'deepseek-flash',
      baseUrl, customEndpoint: { api: 'openai-completions' },
      customModels: [{ id: 'deepseek-flash', contextWindow: options.contextWindow }],
      piAuth: { provider: 'custom-endpoint', credential: { type: 'api_key', key: 'wire-test-key' } },
      ...(options.toolExecutionPolicy === 'full' ? {} : { toolExecutionPolicy: 'app-sandbox', enableFileSandboxTools: false }),
    })
    await waitFor(m => m.type === 'ready')
    if (options.withSessionTool) {
      const names = options.sessionToolNames ?? ['probe_tool']
      send({ type: 'register_tools', scope: 'session', tools: names.map(name => ({ name, description: `${name} probe`, inputSchema: { type: 'object', properties: {} } })) })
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

test('W1 compaction threshold at four usage points: 113,362 sends directly; 113,484 / 151,000 / 171,000 pre-compact first', async () => {
  // POO-569 B0: threshold = window − min(outReserve, window) − 13000 with the
  // custom-endpoint deepseek-flash's registered 65536 output → outReserve
  // 21000 → threshold 113,456 (was window − 16384 = 131,072 pre-policy).
  const WINDOW = 147_456 // threshold = window − (outReserve 21000 + 13000) = 113,456
  const POINTS = [113_362, 113_484, 151_000, 171_000]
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
      const shouldCompact = point > 113_456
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

test('W2 an overflow-shaped error right after a FRESH pre-send compaction reads STALE usage → plain error, NO recovery (finalized rule + staleness guard)', async () => {
  let streamingRequests = 0
  let summaryRequests = 0
  await withWireWorker({
    contextWindow: 3000, // window − reserveTokens < 0 → any occupancy reading is "near"
    upstream: (body) => {
      if (isCompactionRequest(body)) {
        summaryRequests++
        return summaryOkResponse()
      }
      streamingRequests++
      // Warm-up replies normally; the overflow turn's own reply request
      // errors with an overflow-shaped 400.
      if (streamingRequests === 2) return overflowResponse()
      return new Response(sseStop(streamingRequests <= 1 ? 'first ok' : 'never reached', streamingRequests <= 1 ? 100 : 100), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    await io.promptTurn('warm-up turn')
    const before = io.captured().length
    const turn = await io.promptTurn('overflow turn after a fresh compaction')
    // The turn's pre-send compaction ran (usage 100 is near the tiny window);
    // the subsequent overflow-shaped error can only cite the PRE-compaction
    // usage — the staleness guard forbids calling that "near the window", so
    // the finalized rule surfaces the ORIGINAL error without recovery.
    const end = expectTurnContract(turn.turnId, turn.events, 'error', { overflowResends: 0, compactions: 1 })
    expect(end.reasons).toContain('context_overflow')
    const captured = io.captured().slice(before)
    expect(captured.filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body)).length).toBe(1) // errored reply, NO resend
    expect(summaryRequests).toBe(1) // only the pre-send compaction
  })
}, 120_000)

test('W3 (S5 shape) the RECOVERY compaction fails on a true overflow → compaction_failed, and the next message still works', async () => {
  const FILLERS = 30
  const OVERFLOW_MSG = 'OVERFLOW TURN ' + 'y'.repeat(524_000) // ~131k estimated tokens once in state
  let streamingRequests = 0
  let summaryRequests = 0
  let overflowed = false
  await withWireWorker({
    contextWindow: 147_456,
    upstream: (body) => {
      if (isCompactionRequest(body)) {
        summaryRequests++
        // EVERY summary request fails — pre-send AND recovery alike.
        return new Response(JSON.stringify({ error: { message: 'summary backend exploded' } }), { status: 500, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } })
      }
      streamingRequests++
      // Only the FIRST transcript containing the huge message errors; the
      // follow-up turn (still carrying it, compactions failed) replies fine.
      if (JSON.stringify(body).includes('OVERFLOW TURN') && !overflowed) {
        overflowed = true
        return overflowResponse()
      }
      return new Response(sseStop(`reply ${streamingRequests} ${'x'.repeat(6000)}`, 100), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    for (let i = 0; i < FILLERS; i++) {
      const filler = await io.promptTurn(`filler ${i}`)
      expectTurnContract(filler.turnId, filler.events, 'completed')
    }
    const turn = await io.promptTurn('the overflowing turn', OVERFLOW_MSG)
    // True overflow (word list + the huge message near the window) → recovery
    // budget spent (overflowResends=1), the recovery compaction FAILS →
    // compaction_failed (plan Q3; 真超窗且恢复整理失败).
    const end = expectTurnContract(turn.turnId, turn.events, 'compaction_failed', { overflowResends: 1, compactions: 0 })
    expect(end.reasons).toContain('context_overflow')
    expect(end.reasons).toContain('compaction_failed_recovery') // review I4: the trace on reasons (N6 split)
    // Unit 4 review: the held overflow error message_end is RELEASED when the
    // recovery fails — the red card lands on the baseline error path, BEFORE
    // the terminal (message_end(error) → polo_turn_end → agent_end).
    const turnEvents = turn.events.filter(m => m.type === 'event' && m.canonicalTurnId === turn.turnId)
    const errorEndIndex = turnEvents.findIndex(m => m.event?.type === 'message_end' && m.event.message?.stopReason === 'error')
    expect(errorEndIndex).toBeGreaterThan(0)
    expect(errorEndIndex).toBeLessThan(turnEvents.findIndex(m => m.event?.type === 'polo_turn_end'))
    // The follow-up turn still sees the overflow-shaped transcript (the
    // failed recovery left it in place), so ITS pre-send compaction fires and
    // fails too (send-anyway) — at least the recovery summary ran once.
    expect(summaryRequests).toBeGreaterThanOrEqual(1)
    // 下一条消息正常: the reply arrives despite the failed compactions.
    const next = await io.promptTurn('follow-up turn')
    expectTurnContract(next.turnId, next.events, 'completed')
  })
}, 240_000)

test('W4 the post-compaction reply request issued but silent → no_response via the first-event watchdog (review I3: the 10s resend-start timer only covers compaction end → request issue)', async () => {
  await withWireWorker({
    contextWindow: 147_456,
    paramsOverride: { compactResendStartTimeoutMs: 600_000, firstEventTimeoutMs: 2500, streamIdleTimeoutMs: 600_000 },
    upstream: (_body, index) => {
      if (isCompactionRequest(_body)) {
        return new Response(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'summary ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      // Turn 1 replies normally; turn 2's POST-COMPACTION reply request is
      // issued but never produces a single event.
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
    // The resend request IS issued within milliseconds of the compaction, so
    // the I3-narrowed 10s resend-start gap is long gone; the silence after
    // issuing belongs to the tightened 2.5s first-event watchdog.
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
    const requestId = await io.waitForToolRequest(started.turnId)
    await new Promise(resolve => setTimeout(resolve, 4500))
    io.send({ type: 'tool_execute_response', requestId, result: { content: 'tool result', isError: false } })
    const turn = { turnId: started.turnId, events: (await started.done).events }
    expectTurnContract(turn.turnId, turn.events, 'completed', { compactions: 0 })
  })
}, 90_000)

// ---------------------------------------------------------------------------
// Review round (POO-479 B1/I2/I4) — the judgment baseline after compactions,
// the exactly-once contract on the legacy exits, and the abort/word-list
// shapes end to end.
// ---------------------------------------------------------------------------

test('W8 (B1) long-session loop: pre-send compaction keeps judging THIS turn — the reply is judged completed and the request SHRINKS', async () => {
  const WINDOW = 147_456 // POO-569 B0 threshold 113,456 (window − 21000 − 13000)
  const FILLERS = 30 // ~1500 tokens of reply text per turn (chars/4)
  let streamingRequests = 0
  let lastFillerRequestMessages = 0
  await withWireWorker({
    contextWindow: WINDOW,
    upstream: (body) => {
      if (isCompactionRequest(body)) return summaryOkResponse()
      streamingRequests++
      if (streamingRequests <= FILLERS) {
        const reported = streamingRequests === FILLERS ? 131_100 : 100
        return new Response(sseStop(`reply ${streamingRequests} ${'x'.repeat(6000)}`, reported), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop(`compacted-turn reply ${'x'.repeat(200)}`, 100), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    // Record each filler reply request's message count at the transport.
    const fillerCounts: number[] = []
    for (let i = 0; i < FILLERS; i++) {
      const before = io.captured().length
      const filler = await io.promptTurn(`filler ${i}`)
      expectTurnContract(filler.turnId, filler.events, 'completed')
      const reply = io.captured().slice(before).filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))
      expect(reply).toHaveLength(1)
      fillerCounts.push(reply[0]!.body.messages.length as number)
    }
    lastFillerRequestMessages = fillerCounts.at(-1)!
    // The compacted turn: pre-send compaction fires (usage 131,100 crossed the
    // B0 threshold 113,456 — the point predates the policy and still crosses).
    // threshold). With the B1 re-anchor the NEW reply must still be judged.
    const before = io.captured().length
    const turn = await io.promptTurn('turn whose history gets compacted first')
    expectTurnContract(turn.turnId, turn.events, 'completed', { compactions: 1 })
    const captured = io.captured().slice(before)
    // Up to TWO compaction summary requests: the SDK's checkpoint summary plus
    // the split-turn turn-prefix summary (long histories get split). The
    // POO-435 thinking pin only sets BOTH summaries' thinking to disabled —
    // it never re-issues a request.
    const summaryRequests = captured.filter(c => isCompactionRequest(c.body))
    expect(summaryRequests.length).toBeGreaterThanOrEqual(1)
    expect(summaryRequests.length).toBeLessThanOrEqual(2)
    const replies = captured.filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))
    expect(replies).toHaveLength(1)
    // The compacted request carries summary + recent tail — strictly smaller
    // than the filler request it replaced.
    expect(replies[0]!.body.messages.length as number).toBeLessThan(lastFillerRequestMessages)
  })
}, 240_000)

test('W9 (B1) true overflow on a long session: recovery resend completes the turn with overflowResends=1 (S5 shape)', async () => {
  const WINDOW = 147_456
  const FILLERS = 30
  const OVERFLOW_MSG = 'OVERFLOW TURN ' + 'y'.repeat(524_000) // ~131k estimated tokens once in state
  let streamingRequests = 0
  let overflowed = false
  await withWireWorker({
    contextWindow: WINDOW,
    upstream: (body) => {
      if (isCompactionRequest(body)) return summaryOkResponse()
      streamingRequests++
      if (JSON.stringify(body).includes('OVERFLOW TURN') && !overflowed) {
        overflowed = true
        return overflowResponse()
      }
      return new Response(sseStop(`reply ${streamingRequests} ${'x'.repeat(6000)}`, 100), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    for (let i = 0; i < FILLERS; i++) {
      const filler = await io.promptTurn(`filler ${i}`)
      expectTurnContract(filler.turnId, filler.events, 'completed')
    }
    const before = io.captured().length
    const turn = await io.promptTurn('the overflowing turn', OVERFLOW_MSG)
    // The recovery compaction rebuilds agent state; WITHOUT the B1 re-anchor
    // the resent reply lands below the old judgment baseline and the turn is
    // misjudged no_response (the reviewer's S5 failure shape).
    const end = expectTurnContract(turn.turnId, turn.events, 'completed', { overflowResends: 1, compactions: 1 })
    expect(end.reasons).toContain('context_overflow')
    const captured = io.captured().slice(before)
    const replies = captured.filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))
    expect(replies).toHaveLength(2) // errored + recovery resend
    expect(captured.filter(c => isCompactionRequest(c.body))).toHaveLength(1)
    // The user message is NOT re-sent/duplicated by the recovery. POO-569 C1:
    // the context-restored injection rides as its own user-role message and
    // may QUOTE user text (≤1500 chars per requirement) — the invariant here
    // is about the ORIGINAL message, so the probes exclude the injected
    // carrier (its content sits inside the <context-restored> wrapper).
    const resend = replies[1]!.body.messages
    const isInjectedCarrier = (m: any) => JSON.stringify(m.content).includes('<context-restored>')
    const userMsgs = resend.filter((m: any) => m.role === 'user' && !isInjectedCarrier(m))
    expect(userMsgs.filter((m: any) => JSON.stringify(m.content).includes('OVERFLOW TURN'))).toHaveLength(1)
    expect(userMsgs.filter((m: any) => JSON.stringify(m.content).includes('OVERFLOW TURN')).length).toBe(
      resend.filter((m: any) => m.role === 'user' && !isInjectedCarrier(m) && JSON.stringify(m.content).includes('OVERFLOW TURN')).length,
    )
    // The held overflow error message_end is NEVER forwarded (unit 4 review):
    // recovery success is invisible to the user — no error red card reaches
    // the main process and the turn carries no error protocol message. The
    // FINAL assistant message_end carries the recovered reply.
    const messageEnds = turn.events.filter(m => m.event?.type === 'message_end' && m.event.message?.role === 'assistant')
    expect(messageEnds.some(m => m.event.message.stopReason === 'error')).toBe(false)
    expect(io.outbound.filter(m => m.type === 'error' && m.canonicalTurnId === turn.turnId)).toHaveLength(0)
    expect(messageEnds.at(-1)!.event.message.stopReason).toBe('stop')
    expect(messageEnds.at(-1)!.event.message.content?.[0]?.text).toContain('reply')
  })
}, 240_000)

test('W10 (B1) a length stop AFTER a compaction still classifies: incomplete + output_limit_text (the classification is no longer lost)', async () => {
  const WINDOW = 147_456
  const FILLERS = 30
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: WINDOW,
    upstream: (body) => {
      if (isCompactionRequest(body)) return summaryOkResponse()
      streamingRequests++
      if (streamingRequests <= FILLERS) {
        const reported = streamingRequests === FILLERS ? 131_100 : 100
        return new Response(sseStop(`filler ${streamingRequests} ${'x'.repeat(6000)}`, reported), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      // The compacted turn's reply hits the output limit WITH body text.
      return new Response(sseStop('truncated reply ' + 'x'.repeat(6000), 200, 'length'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    for (let i = 0; i < FILLERS; i++) {
      const filler = await io.promptTurn(`filler ${i}`)
      expectTurnContract(filler.turnId, filler.events, 'completed')
    }
    const turn = await io.promptTurn('compacted turn truncated by length')
    const end = expectTurnContract(turn.turnId, turn.events, 'incomplete', { compactions: 1 })
    expect(end.reasons).toContain('output_limit_text')
    expect(end.reasons).not.toContain('context_overflow')
  })
}, 240_000)

test('W11 (I4) user abort while the model request is in flight: exactly one polo_turn_end(aborted) + one agent_end, content untouched, next turn fine', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    upstream: () => {
      streamingRequests++
      return streamingRequests === 1 ? heldResponse() : new Response(sseStop('after abort ok', 100), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const started = io.startTurn('turn to abort')
    await io.waitFor(() => io.captured().length >= 1)
    await new Promise(resolve => setTimeout(resolve, 500))
    io.send({ type: 'abort', canonicalTurnId: started.turnId })
    const { events } = await started.done
    expectTurnContract(started.turnId, events, 'aborted')
    const turnEvents = events.filter(m => m.type === 'event' && m.canonicalTurnId === started.turnId)
    // Nothing after the terminal, and no error event wiping the held content.
    expect(turnEvents.at(-1)!.event.type).toBe('agent_end')
    expect(io.outbound.filter(m => m.type === 'error' && m.canonicalTurnId === started.turnId)).toHaveLength(0)
    // The session stays usable.
    const next = await io.promptTurn('turn after abort')
    expectTurnContract(next.turnId, next.events, 'completed')
  })
}, 120_000)

test('W12 (I4) abort DURING the pre-send compaction: aborted once, the held summary dies, no reply request, next turn fine', async () => {
  let streamingRequests = 0
  let summaryRequests = 0
  await withWireWorker({
    contextWindow: 147_456,
    upstream: (body) => {
      if (isCompactionRequest(body)) {
        summaryRequests++
        return summaryRequests === 1 ? heldResponse() : summaryOkResponse()
      }
      streamingRequests++
      return new Response(sseStop('ok', streamingRequests === 1 ? 131_100 : 100), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    await io.promptTurn('turn that crosses the threshold')
    const before = io.captured().length
    const started = io.startTurn('turn whose compaction gets aborted')
    await io.waitFor(() => io.captured().length > before && isCompactionRequest(io.captured().at(-1)!.body))
    await new Promise(resolve => setTimeout(resolve, 300))
    io.send({ type: 'abort', canonicalTurnId: started.turnId })
    const { events } = await started.done
    expectTurnContract(started.turnId, events, 'aborted')
    await new Promise(resolve => setTimeout(resolve, 500))
    const captured = io.captured().slice(before)
    // The held summary is aborted, NOT retried, and the turn never replies.
    expect(captured.filter(c => isCompactionRequest(c.body))).toHaveLength(1)
    expect(captured.filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))).toHaveLength(0)
    // The next turn compacts successfully and completes.
    const next = await io.promptTurn('turn after compaction abort')
    expectTurnContract(next.turnId, next.events, 'completed')
  })
}, 120_000)

test('W13 (I4) overflow word-list hit WITHOUT window proximity → plain error, NO compaction (the finalized rule, second half)', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000, // B0 threshold 166,000 — the tiny usage is far away
    upstream: (body) => {
      if (isCompactionRequest(body)) return summaryOkResponse()
      streamingRequests++
      if (streamingRequests === 2) return overflowResponse()
      return new Response(sseStop(streamingRequests <= 1 ? 'first ok' : 'unreachable', 100), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    await io.promptTurn('warm-up turn')
    const before = io.captured().length
    const turn = await io.promptTurn('turn that hits the word list on a small context')
    const end = expectTurnContract(turn.turnId, turn.events, 'error', { overflowResends: 0, compactions: 0 })
    expect(end.reasons).toContain('context_overflow') // classified as overflow-shaped…
    const captured = io.captured().slice(before)
    expect(captured.filter(c => isCompactionRequest(c.body))).toHaveLength(0) // …but NOT compacted
    expect(captured.filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))).toHaveLength(1) // no resend
    // Held then RELEASED (unit 4 review): the finalized rule said no recovery,
    // so the original error surfaces verbatim before the terminal.
    const turnEvents = turn.events.filter(m => m.type === 'event' && m.canonicalTurnId === turn.turnId)
    const errorEndIndex = turnEvents.findIndex(m => m.event?.type === 'message_end' && m.event.message?.stopReason === 'error')
    expect(errorEndIndex).toBeGreaterThan(0)
    expect(errorEndIndex).toBeLessThan(turnEvents.findIndex(m => m.event?.type === 'polo_turn_end'))
  })
}, 120_000)

test('W14 (I4) a FAILED pre-send compaction still sends: turn completes and polo_turn_end.reasons carries the compaction trace', async () => {
  let summaryRequests = 0
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 147_456,
    upstream: (body) => {
      if (isCompactionRequest(body)) {
        summaryRequests++
        return new Response(JSON.stringify({ error: { message: 'summary backend exploded' } }), { status: 500, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } })
      }
      streamingRequests++
      return new Response(sseStop(`reply ${streamingRequests}`, streamingRequests === 1 ? 131_100 : 100), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    await io.promptTurn('turn that crosses the threshold')
    const turn = await io.promptTurn('turn whose pre-send compaction fails')
    // Plan Q3: a failed PRE-SEND compaction never ends the turn — record and
    // send anyway; the trace lives on reasons (review I4), not just stderr.
    const end = expectTurnContract(turn.turnId, turn.events, 'completed', { compactions: 0 })
    expect(end.reasons).toContain('compaction_failed_presend') // review I4: the trace on reasons (N6 split)
    expect(end.reasons).not.toContain('compaction_failed_recovery')
    expect(end.reasons).not.toContain('context_overflow')
    expect(summaryRequests).toBe(1)
    expect(streamingRequests).toBe(2) // both replies went out
  })
}, 120_000)

test('W15 (I2) a queued turn aborted BEFORE admission still ends exactly once: admitted > polo_turn_end(error) > error > agent_end', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    upstream: () => {
      streamingRequests++
      const n = streamingRequests
      return new Promise<Response>(resolve => {
        setTimeout(() => resolve(new Response(sseStop(`reply ${n}`, 100), { status: 200, headers: { 'content-type': 'text/event-stream' } })), n === 1 ? 1500 : 0)
      })
    },
  }, async io => {
    const a = uuid(10)
    const b = uuid(11)
    io.send({ type: 'prompt', id: 'pA', canonicalTurnId: a, message: 'hello A', systemPrompt: 'x' })
    await new Promise(resolve => setTimeout(resolve, 500)) // A's request is in flight
    io.send({ type: 'prompt', id: 'pB', canonicalTurnId: b, message: 'hello B', systemPrompt: 'x' })
    await new Promise(resolve => setTimeout(resolve, 200))
    io.send({ type: 'abort', canonicalTurnId: b }) // B is still queued behind A
    await io.waitFor(m => m.type === 'event' && m.event?.type === 'agent_end' && m.canonicalTurnId === a)
    await io.waitFor(m => m.type === 'event' && m.event?.type === 'agent_end' && m.canonicalTurnId === b)
    await new Promise(resolve => setTimeout(resolve, 300))
    const forB = io.outbound.filter(m => m.canonicalTurnId === b)
    const kinds = forB.map(m => m.type === 'event' ? String(m.event?.type) : m.type)
    // Exactly-once, in the plan order: polo_turn_end BEFORE the synthetic agent_end.
    expect(kinds.filter(kind => kind === 'polo_turn_status')).toHaveLength(1)
    expect(kinds.filter(kind => kind === 'polo_turn_end')).toHaveLength(1)
    expect(kinds.filter(kind => kind === 'agent_end')).toHaveLength(1)
    const end = forB.find(m => m.event?.type === 'polo_turn_end')!.event
    expect(end.outcome).toBe('error')
    expect(Array.isArray(end.reasons)).toBe(true)
    expect(end.reasons.length).toBeGreaterThan(0)
    expect(kinds.indexOf('polo_turn_end')).toBeLessThan(kinds.indexOf('agent_end'))
    expect(forB.some(m => m.type === 'error')).toBe(true)
    // A completed normally through the runtime.
    const endA = io.outbound.filter(m => m.canonicalTurnId === a && m.event?.type === 'polo_turn_end').at(-1)!.event
    expect(endA.outcome).toBe('completed')
  })
}, 120_000)

// ---------------------------------------------------------------------------
// POO-480 unit 6 — the continuation path over the real worker (TC-AUTO-01/02/
// 03 worker side): one reply per turn (merged message_end), the hidden
// reminder as a display:false custom_message, `continuing` once per turn,
// the ≤3 budget → incomplete, and the mid-continuation abort flush.
// ---------------------------------------------------------------------------

const REMINDER_TEXT_CONTINUES = 'Resume writing directly from the exact point where it stopped'

/** The SDK session JSONL files under the fixture's sessionPath. */
function sessionJsonlLines(sessionPath: string): any[] {
  const dir = join(sessionPath, '.pi-sessions')
  const lines: any[] = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.jsonl')) continue
    for (const line of readFileSync(join(dir, file), 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try { lines.push(JSON.parse(trimmed)) } catch { /* torn line */ }
    }
  }
  return lines
}

test('W16 length → hidden reminder → stop: ONE merged message_end, one continuing status, custom_message in the session file, no user message events', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    upstream: () => {
      streamingRequests++
      if (streamingRequests === 1) return new Response(sseStop('part one of the reply. ', 150, 'length'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      return new Response(sseStop('part two of the reply.', 180), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const before = io.captured().length
    const turn = await io.promptTurn('truncated then continued')
    // 主进程侧只收到一个 message_end（正文拼接完整）、恰好一个 agent_end。
    const turnEvents = turn.events.filter(m => m.type === 'event' && m.canonicalTurnId === turn.turnId)
    const assistantEnds = turnEvents.filter(m => m.event?.type === 'message_end' && m.event.message?.role === 'assistant')
    expect(assistantEnds).toHaveLength(1)
    const mergedEnd = assistantEnds[0]!.event
    const mergedText = (mergedEnd.message.content as Array<{ type: string; text: string }>).filter(b => b.type === 'text').map(b => b.text).join('')
    expect(mergedText).toBe('part one of the reply. part two of the reply.')
    expect(mergedEnd.message.stopReason).toBe('stop')
    // usage merged: input/cacheRead/cacheWrite/totalTokens 取末段，output 相加。
    expect(mergedEnd.message.usage).toMatchObject({ input: 176, output: 8 })
    expect(turnEvents.filter(m => m.event?.type === 'agent_end')).toHaveLength(1)
    // continuing 恰好一次（plan §3），然后终态 completed + 计数。
    const continuing = turnEvents.filter(m => m.event?.type === 'polo_turn_status' && m.event.phase === 'continuing')
    expect(continuing).toHaveLength(1)
    expect(continuing[0]!.event).toMatchObject({ reason: 'output_limit_text', attempt: 1 })
    expectTurnContract(turn.turnId, turn.events, 'completed', { continuations: 1, segments: 2 })
    // 没有任何提醒相关的 user 消息事件被转发（提醒走 custom_message，
    // display:false）；user 事件只有本回合自己的初始 prompt。
    const messageEvents = turnEvents.filter(m => m.event?.type === 'message_start' || m.event?.type === 'message_end')
    expect(messageEvents.filter(m => m.event.message?.role === 'user')).toHaveLength(2)
    expect(messageEvents.filter(m => m.event.message?.role === 'user' && JSON.stringify(m.event.message.content).includes(REMINDER_TEXT_CONTINUES))).toHaveLength(0)
    expect(messageEvents.filter(m => m.event.message?.role === 'custom')).toHaveLength(0)
    // 上游两次流式请求；第二次请求把提醒转成了 user 消息（含 system-reminder 原文）。
    const captured = io.captured().slice(before)
    const replies = captured.filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))
    expect(replies).toHaveLength(2)
    const secondRequestMessages = replies[1]!.body.messages as Array<{ role: string; content: unknown }>
    const lastMessage = secondRequestMessages.at(-1)!
    expect(lastMessage.role).toBe('user')
    expect(JSON.stringify(lastMessage.content)).toContain(REMINDER_TEXT_CONTINUES)
    // SDK 会话文件：提醒是 custom_message 且 display:false、customType/details.kind 固定；
    // 没有 user 消息条目携带提醒文本（它不是用户消息）。
    const entries = sessionJsonlLines(io.sessionPath)
    const reminders = entries.filter(entry => entry.type === 'custom_message')
    expect(reminders).toHaveLength(1)
    expect(reminders[0]).toMatchObject({
      customType: 'polo.turn-reminder',
      display: false,
      details: { kind: 'continue' },
    })
    expect(JSON.stringify(reminders[0]!.content)).toContain(REMINDER_TEXT_CONTINUES)
    const userEntries = entries.filter(entry => entry.type === 'message' && entry.message?.role === 'user')
    expect(userEntries.some(entry => JSON.stringify(entry.message.content).includes(REMINDER_TEXT_CONTINUES))).toBe(false)
  })
}, 120_000)

test('W17 three continuations still length → terminal incomplete, 4 upstream requests, full text preserved', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    upstream: () => {
      streamingRequests++
      return new Response(sseStop(`segment ${streamingRequests} `, 150, 'length'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const turn = await io.promptTurn('never finishes')
    const end = expectTurnContract(turn.turnId, turn.events, 'incomplete', { continuations: 3, segments: 4 })
    expect(end.reasons).toContain('output_limit_text')
    expect(streamingRequests).toBe(4)
    const turnEvents = turn.events.filter(m => m.type === 'event' && m.canonicalTurnId === turn.turnId)
    const assistantEnds = turnEvents.filter(m => m.event?.type === 'message_end' && m.event.message?.role === 'assistant')
    expect(assistantEnds).toHaveLength(1)
    const mergedText = (assistantEnds[0]!.event.message.content as Array<{ type: string; text: string }>).map(b => b.text).join('')
    expect(mergedText).toBe('segment 1 segment 2 segment 3 segment 4 ')
    expect(assistantEnds[0]!.event.message.stopReason).toBe('length')
  })
}, 120_000)

test('W19 abort mid-continuation: the merged text is flushed (outcome=aborted), the held request dies, no further upstream requests', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    upstream: () => {
      streamingRequests++
      if (streamingRequests === 1) return new Response(sseStop('kept part ', 150, 'length'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      return oneDeltaThenHold('streaming tail')
    },
  }, async io => {
    const started = io.startTurn('abort during continuation')
    await io.waitFor(() => streamingRequests >= 2)
    await new Promise(resolve => setTimeout(resolve, 400)) // let the delta stream in
    io.send({ type: 'abort', canonicalTurnId: started.turnId })
    const { events } = await started.done
    const end = expectTurnContract(started.turnId, events, 'aborted', { continuations: 1, segments: 2 })
    expect(end.reasons).toContain('output_limit_text')
    // 已流出内容保留：一个 message_end，正文＝第一段 + 被中止段的已流出部分。
    const turnEvents = events.filter(m => m.type === 'event' && m.canonicalTurnId === started.turnId)
    const assistantEnds = turnEvents.filter(m => m.event?.type === 'message_end' && m.event.message?.role === 'assistant')
    expect(assistantEnds).toHaveLength(1)
    const mergedText = (assistantEnds[0]!.event.message.content as Array<{ type: string; text: string }>).map(b => b.text).join('')
    expect(mergedText.startsWith('kept part ')).toBe(true)
    expect(mergedText).toContain('streaming tail')
    expect(streamingRequests).toBe(2) // 无后续段请求
  })
}, 120_000)

// ---------------------------------------------------------------------------
// POO-480 unit 7 — thinking-only retries (raise ladder), the empty-reply
// retry, and the truncated-tool-call interception (TC-AUTO-04/05/06).
// ---------------------------------------------------------------------------

test('W20 thinking-only retry: the raised request goes out (65536 → 131072), the retry replies, reminder kind thinking-retry', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    upstream: (_body) => {
      streamingRequests++
      if (streamingRequests === 1) return new Response(sseThinkingOnly(150), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      return new Response(sseStop('the conclusion, in small pieces', 180), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const before = io.captured().length
    const turn = await io.promptTurn('all thought, no answer')
    expectTurnContract(turn.turnId, turn.events, 'completed', { thinkingRetries: 1 })
    const caps = io.captured().slice(before)
      .filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))
      .map(c => (c.body.max_tokens ?? c.body.max_completion_tokens) as number)
    expect(caps).toEqual([65_536, 131_072]) // 升档成功: the raised cap reached the wire
    // Session file: the reminder persisted with details.kind thinking-retry.
    const entries = sessionJsonlLines(io.sessionPath)
    const reminders = entries.filter(entry => entry.type === 'custom_message')
    expect(reminders).toHaveLength(1)
    expect(reminders[0]).toMatchObject({ customType: 'polo.turn-reminder', display: false, details: { kind: 'thinking-retry' } })
    expect(JSON.stringify(reminders[0]!.content)).toContain('spent its entire output allowance on reasoning')
  })
}, 120_000)

test('W21 thinking-only retry rejected: raise falls back to the registered value, the second retry is reminder-only, terminal thinking_only', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    upstream: (_body) => {
      streamingRequests++
      // Request 2 (the raised 131072) is rejected 400 → the wrapper
      // transparently resends at the pre-raise value; requests 1/3/4 are
      // thinking-only replies.
      if (streamingRequests === 2) return maxTokensRejectResponse() // the max_tokens rejection shape the classifier accepts
      return new Response(sseThinkingOnly(150), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const before = io.captured().length
    const turn = await io.promptTurn('still all thought')
    // P3-1: the raise fallback is NOT a downgrade — `auto.limitDowngrades`
    // counts true ladder downgrades only (unit 8 aggregates retries from it
    // on the new definition).
    const end = expectTurnContract(turn.turnId, turn.events, 'thinking_only', { thinkingRetries: 2, limitDowngrades: 0 })
    expect(end.reasons).toContain('output_limit_thinking')
    const caps = io.captured().slice(before)
      .filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))
      .map(c => (c.body.max_tokens ?? c.body.max_completion_tokens) as number)
    // 升档被拒退回: 131072 was attempted once, then the pre-raise value
    // (65536 — the REGISTERED value, not the downgrade ladder's 32000)
    // everywhere after
    // (the ceiling forbids a second raise; the second retry is reminder-only).
    expect(caps).toEqual([65_536, 131_072, 65_536, 65_536])
    expect(streamingRequests).toBe(4)
  })
}, 120_000)

test('W22 empty reply: one empty-retry reminder, still empty → terminal empty_response', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    upstream: () => {
      streamingRequests++
      return new Response(sseEmpty(100), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const turn = await io.promptTurn('answers with nothing')
    const end = expectTurnContract(turn.turnId, turn.events, 'empty_response', { emptyRetries: 1 })
    expect(end.reasons).toContain('empty_response')
    expect(streamingRequests).toBe(2)
    const entries = sessionJsonlLines(io.sessionPath)
    const reminders = entries.filter(entry => entry.type === 'custom_message')
    expect(reminders).toHaveLength(1)
    expect(reminders[0]).toMatchObject({ customType: 'polo.turn-reminder', display: false, details: { kind: 'empty-retry' } })
    expect(JSON.stringify(reminders[0]!.content)).toContain('Your previous reply was empty')
  })
}, 120_000)

test('W23 truncated Write call: never executed (no half file, no permission request), the complete call runs, the fixed error result reaches the model', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    toolExecutionPolicy: 'full',
    upstream: (_body) => {
      streamingRequests++
      if (streamingRequests === 1) {
        return new Response(sseToolCalls([
          { id: 'call-ok', name: 'write', args: JSON.stringify({ path: 'complete.txt', content: 'full content\n' }) },
          // The LAST block is the truncated one (plan Q5): cut mid-JSON, Pi repairs it.
          { id: 'call-cut', name: 'write', args: '{"path":"half.txt","content":"half written fi' },
        ], 'length'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('done after the tools', 150), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const started = io.startTurn('truncated write')
    // The complete call asks for permission; the truncated one must NOT.
    const approval = await io.waitFor(m => m.type === 'pre_tool_use_request' && m.canonicalTurnId === started.turnId)
    expect(approval.toolCallId).toBe('call-ok')
    io.send({ type: 'pre_tool_use_response', requestId: approval.requestId, action: 'allow' })
    const turn = { turnId: started.turnId, events: (await started.done).events }
    expectTurnContract(turn.turnId, turn.events, 'completed')
    // Exactly one permission request this turn (the truncated call never
    // reached the approval handshake).
    const approvals = turn.events.filter(m => m.type === 'pre_tool_use_request')
    expect(approvals).toHaveLength(1)
    // 磁盘无半截文件: the complete call wrote its file, the truncated one left nothing.
    const cwd = io.sessionPath.replace(/\/session$/, '/cwd')
    expect(existsSync(join(cwd, 'complete.txt'))).toBe(true)
    expect(existsSync(join(cwd, 'half.txt'))).toBe(false)
    // The model got the fixed error result for the truncated call.
    const secondRequest = io.captured().filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))[1]!
    const toolResults = (secondRequest.body.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'tool')
    expect(JSON.stringify(toolResults)).toContain('Incomplete arguments — this call did not arrive in full and was not run')
    expect(JSON.stringify(toolResults)).not.toContain('half written fi')
    // P2-1: the interception THROWS (pi-agent-core sets isError only on a
    // thrown execute) — the blocked call must surface as an ERROR tool
    // result on the wire, not a success.
    const blockedEnd = turn.events.find(m => m.type === 'event' && m.event?.type === 'tool_execution_end' && m.event.toolCallId === 'call-cut')
    expect(blockedEnd).toBeDefined()
    expect(blockedEnd!.event.isError).toBe(true)
  })
}, 120_000)

test('W24 four consecutive truncated tool calls: each blocked, the 4th halts the turn (incomplete) and NO fifth request is issued', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    toolExecutionPolicy: 'full', // Write available; every call is truncated and intercepted BEFORE any approval
    upstream: (_body) => {
      streamingRequests++
      const n = streamingRequests
      return new Response(sseToolCalls([{ id: `call-${n}`, name: 'write', args: `{"path":"half-${n}.txt","content":"cut ${n}` }], 'length'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const turn = await io.promptTurn('truncation loop')
    const end = expectTurnContract(turn.turnId, turn.events, 'incomplete', { toolBlocks: 4 })
    expect(end.reasons).toContain('tool_call_truncated')
    // 无第 5 次请求: the 4th block halts the turn before the next request.
    expect(streamingRequests).toBe(4)
    // No half file was written for any truncated call.
    const cwd = io.sessionPath.replace(/\/session$/, '/cwd')
    expect(existsSync(join(cwd, 'half-1.txt'))).toBe(false)
    expect(existsSync(join(cwd, 'half-4.txt'))).toBe(false)
  })
}, 120_000)

test('W26 truncated PROXY tool call (session tool): never executed in the main process, fixed error result reaches the model, the resent turn (plain text) completes', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    withSessionTool: true, // probe_tool is a session-registered PROXY tool (executes in the main process)
    upstream: (_body) => {
      streamingRequests++
      if (streamingRequests === 1) {
        return new Response(sseToolCalls([
          { id: 'call-cut-proxy', name: 'probe_tool', args: '{"half":"written json tha' },
        ], 'length'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('done after the proxy tool', 150), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const turn = await io.promptTurn('truncated proxy tool')
    // The interception is safety behaviour: one block recorded, the turn then continues on the resent (smaller) call.
    const end = expectTurnContract(turn.turnId, turn.events, 'completed', { toolBlocks: 1 })
    expect(end.reasons).toContain('tool_call_truncated')
    // 主进程无执行: the truncated proxy call NEVER produced a tool_execute_request
    // (the interception stops it before the main-process execution channel).
    expect(io.outbound.filter(m => m.type === 'tool_execute_request' && m.canonicalTurnId === turn.turnId)).toHaveLength(0)
    // P2-1: the blocked call surfaces as an ERROR tool result on the wire.
    const blockedEnd = turn.events.find(m => m.type === 'event' && m.event?.type === 'tool_execution_end' && m.event.toolCallId === 'call-cut-proxy')
    expect(blockedEnd).toBeDefined()
    expect(blockedEnd!.event.isError).toBe(true)
    // The model got the fixed error result and resent.
    expect(streamingRequests).toBe(2)
    const secondRequest = io.captured().filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))[1]!
    expect(JSON.stringify(secondRequest.body.messages)).toContain('Incomplete arguments — this call did not arrive in full and was not run')
  })
}, 120_000)

test('W27 true downgrade positive case: the registered 65536 cap rejected → transparent resend at 32000, limitDowngrades counts ONE (not raise_fallback)', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    upstream: (_body) => {
      streamingRequests++
      // Request 1 (registered 65536) hits the gateway's max_tokens rejection
      // shape; the wrapper transparently resends at the ladder's first lower
      // rung (32000), which succeeds.
      if (streamingRequests === 1) return maxTokensRejectResponse()
      return new Response(sseStop('the reply at the downgraded cap', 150), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const before = io.captured().length
    const turn = await io.promptTurn('downgraded cap turn')
    expectTurnContract(turn.turnId, turn.events, 'completed', { limitDowngrades: 1 })
    const caps = io.captured().slice(before)
      .filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))
      .map(c => (c.body.max_tokens ?? c.body.max_completion_tokens) as number)
    expect(caps).toEqual([65_536, 32_000])
    expect(streamingRequests).toBe(2)
  })
}, 120_000)

test('W25 (P1-2) the continuation request fails with a plain 500: the already-written body is released (text lands), THEN the red card, outcome=error', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    upstream: () => {
      streamingRequests++
      if (streamingRequests === 1) return new Response(sseStop('the part that made it out ', 150, 'length'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      // x-should-retry:false — the provider SDK must not silently retry; the
      // error surfaces as the continuation segment's reply.
      return new Response(JSON.stringify({ error: { message: 'HTTP 500: upstream exploded', type: 'server_error' } }), { status: 500, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } })
    },
  }, async io => {
    const turn = await io.promptTurn('continuation hits a 500')
    expect(streamingRequests).toBe(2) // the 500 must not be transparently retried either
    const end = expectTurnContract(turn.turnId, turn.events, 'error')
    expect(end.reasons).toContain('output_limit_text')
    const turnEvents = turn.events.filter(m => m.type === 'event' && m.canonicalTurnId === turn.turnId)
    // 已写正文落库: ONE text message_end carrying the written body, with a
    // NON-error stopReason (so the adapter emits the final text_complete and
    // the main process records it).
    const textEnds = turnEvents.filter(m => m.event?.type === 'message_end' && m.event.message?.role === 'assistant' && m.event.message?.stopReason !== 'error')
    expect(textEnds).toHaveLength(1)
    const text = (textEnds[0]!.event.message.content as Array<{ type: string; text: string }>).map(b => b.text).join('')
    expect(text).toBe('the part that made it out ')
    // 红卡: the verbatim error message_end AFTER the text, both before the terminal.
    const errorEnds = turnEvents.filter(m => m.event?.type === 'message_end' && m.event.message?.stopReason === 'error')
    expect(errorEnds).toHaveLength(1)
    expect(JSON.stringify(errorEnds[0]!.event.message.content)).not.toContain('the part that made it out')
    expect(turnEvents.indexOf(textEnds[0]!)).toBeLessThan(turnEvents.indexOf(errorEnds[0]!))
    expect(turnEvents.indexOf(errorEnds[0]!)).toBeLessThan(turnEvents.findIndex(m => m.event?.type === 'polo_turn_end'))
    // The error is the continuation segment's — never merged into the buffer.
    expect((errorEnds[0]!.event.message.usage as { input?: number } | undefined)?.input ?? 0).toBe(0)
  })
}, 120_000)

// ---------------------------------------------------------------------------
// POO-534 (plan §3.6) — the pre-delivery check parking point over the REAL
// worker: a turn that writes a substantial file (≥ the shared
// substantialOutputMinBytes threshold) and stops autonomously parks on
// `polo_pre_deliver_verify {requestId, writtenPaths, replyExcerpt, waitMs}`;
// the main process' answer (ok:true + overall:'passed') releases the held
// reply. 收尾边界 only: message_end held until the answer, body deltas
// (message_update) flowed through live.
// ---------------------------------------------------------------------------

test('W28 pre-deliver parking: substantial write → polo_pre_deliver_verify (writtenPaths/replyExcerpt/waitMs) → passed answer releases ONE message_end, verifying status, deltas live', async () => {
  let streamingRequests = 0
  const bigContent = 'x'.repeat(6_000) // ≥ the 4096-byte threshold (shared DELEGATE_RUNTIME)
  await withWireWorker({
    contextWindow: 200_000,
    toolExecutionPolicy: 'full',
    upstream: (_body) => {
      streamingRequests++
      if (streamingRequests === 1) {
        return new Response(sseToolCalls([
          { id: 'call-write', name: 'write', args: JSON.stringify({ path: 'big.txt', content: bigContent }) },
        ], 'tool_calls'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('the report is complete', 150), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const started = io.startTurn('pre-deliver check')
    // The Write tool asks for permission (full policy) — allow it.
    const approval = await io.waitFor(m => m.type === 'pre_tool_use_request' && m.canonicalTurnId === started.turnId)
    io.send({ type: 'pre_tool_use_response', requestId: approval.requestId, action: 'allow' })

    // The worker parks on the pre-delivery check: the request carries the
    // written path, the held reply's excerpt and the worker's OWN deadline.
    const requestEnvelope = await io.waitFor(m => m.type === 'event' && m.event?.type === 'polo_pre_deliver_verify', 30_000)
    const request = requestEnvelope.event
    expect(request.requestId).toBe(`${started.turnId}:pre-deliver-1`)
    expect(request.writtenPaths).toEqual(['big.txt'])
    expect(request.replyExcerpt).toContain('the report is complete')
    expect(request.waitMs).toBe(300_000)

    // The main process answers: passed → the reply releases, the turn completes.
    io.send({
      type: 'pre_deliver_verify_response',
      requestId: request.requestId,
      ok: true,
      verdict: { overall: 'passed', issues: [], summary: 'ok' },
    })
    const turn = { turnId: started.turnId, events: (await started.done).events }
    expectTurnContract(turn.turnId, turn.events, 'completed')
    const turnEvents = turn.events.filter(m => m.type === 'event' && m.canonicalTurnId === turn.turnId)
    // The verifying status rode the parking (the「正在核对是否都做到了…」行).
    expect(turnEvents.some(m => m.event?.type === 'polo_turn_status' && m.event.phase === 'verifying')).toBe(true)
    // 收尾边界: the tool-call segment's message_end flowed through LIVE (it
    // carries a toolCall block — the hold gate never parks it); the HELD
    // final reply is the ONLY assistant message_end after the
    // polo_pre_deliver_verify request, released before polo_turn_end.
    const requestIndex = turnEvents.findIndex(m => m.event?.type === 'polo_pre_deliver_verify')
    const assistantEnds = turnEvents.filter(m => m.event?.type === 'message_end' && m.event.message?.role === 'assistant')
    expect(assistantEnds).toHaveLength(2)
    const heldEnds = assistantEnds.filter(m => turnEvents.indexOf(m) > requestIndex)
    expect(heldEnds).toHaveLength(1)
    expect(heldEnds[0]!.event.message.content).toEqual([{ type: 'text', text: 'the report is complete' }])
    // H1: the body deltas reached the main process LIVE (before the terminal).
    const terminalIndex = turnEvents.findIndex(m => m.event?.type === 'polo_turn_end')
    const deltas = turnEvents.slice(0, terminalIndex).filter(m => m.event?.type === 'message_update')
    expect(deltas.length).toBeGreaterThanOrEqual(1)
    // The write landed on disk (the tracker's byte count came from the file).
    const cwd = io.sessionPath.replace(/\/session$/, '/cwd')
    expect(existsSync(join(cwd, 'big.txt'))).toBe(true)
  })
}, 120_000)


// ---------------------------------------------------------------------------
// POO-534 阻塞 1（出场① 接线用例）：the 出场① nudge fires on the REAL
// registered session-tool name. Pi session tools register as
// `mcp__session__<name>` (session-tool-defs.ts), so the tracking used to be
// dead code (`=== 'delegate'` never matched). W29 registers
// `mcp__session__delegate`, has the model read three distinct files, and
// pins the fixed hint appended to the THIRD read result (the threshold
// moment) — with the tool really registered. A `delegate` CALL would
// silence the nudge; that branch is covered by the shared judgment unit.
// ---------------------------------------------------------------------------

test('W29 出场① wiring: three successful reads with `mcp__session__delegate` REGISTERED → the fixed batch hint is appended to the third read result', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    toolExecutionPolicy: 'full',
    withSessionTool: true,
    sessionToolNames: ['mcp__session__delegate'],
    upstream: (_body) => {
      streamingRequests++
      if (streamingRequests === 1) {
        // Write the three files FIRST (their own batch — the reads in a LATER
        // batch then succeed; the read-path count only counts successful
        // reads, 建议 13).
        return new Response(sseToolCalls([
          { id: 'call-w1', name: 'write', args: JSON.stringify({ path: 'a.md', content: 'alpha' }) },
          { id: 'call-w2', name: 'write', args: JSON.stringify({ path: 'b.md', content: 'beta' }) },
          { id: 'call-w3', name: 'write', args: JSON.stringify({ path: 'c.md', content: 'gamma' }) },
        ], 'tool_calls'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (streamingRequests === 2) {
        return new Response(sseToolCalls([
          { id: 'call-r1', name: 'read', args: JSON.stringify({ path: 'a.md' }) },
          { id: 'call-r2', name: 'read', args: JSON.stringify({ path: 'b.md' }) },
          { id: 'call-r3', name: 'read', args: JSON.stringify({ path: 'c.md' }) },
        ], 'tool_calls'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('done reading the batch', 150), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const started = io.startTurn('batch reading')
    // Six tool calls → six approvals (full policy). The waitFor replays
    // history — dedupe by requestId so each approval is answered exactly once.
    const answered = new Set<string>()
    for (let index = 0; index < 6; index++) {
      const approval = await io.waitFor(m => m.type === 'pre_tool_use_request' && m.canonicalTurnId === started.turnId && !answered.has(m.requestId))
      answered.add(approval.requestId)
      io.send({ type: 'pre_tool_use_response', requestId: approval.requestId, action: 'allow' })
    }
    const turn = { turnId: started.turnId, events: (await started.done).events }
    expectTurnContract(turn.turnId, turn.events, 'completed')
    // The THIRD upstream request carries the three READ results — the
    // threshold-crossing read result carries the FIXED hint bytes.
    const thirdRequest = io.captured().filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))[2]!
    const toolMessages = (thirdRequest.body.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'tool')
    // The transcript carries ALL SIX tool results (writes + reads) — the
    // threshold-crossing read result carries the hint EXACTLY once.
    expect(toolMessages).toHaveLength(6)
    // Match on the RAW content string (JSON.stringify escapes the quotes and
    // would never contain `tier "gatekeeper"`).
    const withHint = toolMessages.filter(m => typeof m.content === 'string' && m.content.includes('tier "gatekeeper"'))
    // The reads run concurrently — the hint lands on WHICHEVER read crosses
    // the threshold — but EXACTLY ONCE (每轮最多一次) and on a read result.
    expect(withHint).toHaveLength(1)
    expect(withHint[0]).toMatchObject({ role: 'tool' })
    expect(String((withHint[0] as { tool_call_id?: string }).tool_call_id)).toMatch(/call-r\d/)
  })
}, 120_000)


// ---------------------------------------------------------------------------
// F1（POO-534 真机 smoke-final）：a FAILED delegate settlement rides IN-BAND
// on the same tool result (`{"ok":true,"result":{"status":"no_output"}}`,
// isError=false) and used to pin `delegateCalled` for the WHOLE turn — the
// batch hint never fired and the main agent self-read everything
// (coral-thunder). Both states on the REAL wiring:
//  - F1a: a no_output settlement leaves the nudge ARMED — the hint still
//    lands on the threshold-crossing read;
//  - F1b: a completed settlement counts as called — the hint stays silent
//    (成功交回才计已调用).
// ---------------------------------------------------------------------------

function f1WireUpstream() {
  let streamingRequests = 0
  return (_body: any) => {
    streamingRequests++
    if (streamingRequests === 1) {
      return new Response(sseToolCalls([
        { id: 'call-w1', name: 'write', args: JSON.stringify({ path: 'a.md', content: 'alpha' }) },
        { id: 'call-w2', name: 'write', args: JSON.stringify({ path: 'b.md', content: 'beta' }) },
        { id: 'call-w3', name: 'write', args: JSON.stringify({ path: 'c.md', content: 'gamma' }) },
      ], 'tool_calls'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (streamingRequests === 2) {
      return new Response(sseToolCalls([
        { id: 'call-d1', name: 'mcp__session__delegate', args: JSON.stringify({ title: '规则卡', task: 'make the review rules', tier: 'gatekeeper' }) },
      ], 'tool_calls'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (streamingRequests === 3) {
      return new Response(sseToolCalls([
        { id: 'call-r1', name: 'read', args: JSON.stringify({ path: 'a.md' }) },
        { id: 'call-r2', name: 'read', args: JSON.stringify({ path: 'b.md' }) },
        { id: 'call-r3', name: 'read', args: JSON.stringify({ path: 'c.md' }) },
      ], 'tool_calls'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    return new Response(sseStop('done reading the batch', 150), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
}

async function f1RunAndCapture(io: { startTurn: (label: string, message?: string) => { turnId: string; done: Promise<{ events: Outbound[] }> }; waitFor: (pred: (m: Outbound) => boolean, ms?: number) => Promise<Outbound>; waitForToolRequest: (turnId: string) => Promise<string>; send: (msg: unknown) => void }, settlementStatus: string) {
  const started = io.startTurn('batch reading after a delegate')
  // Answer approvals greedily (any order, any count — the delegate call may
  // surface more than one request), and answer the delegate's
  // tool_execute_request with the FAILED settlement the moment it appears.
  const answered = new Set<string>()
  const approvals = (async () => {
    while (true) {
      let approval: Outbound
      try {
        approval = await io.waitFor(m => m.type === 'pre_tool_use_request' && !answered.has(m.requestId), 15_000)
      } catch { return } // no further approvals within the window — the turn is settling
      answered.add(approval.requestId)
      io.send({ type: 'pre_tool_use_response', requestId: approval.requestId, action: 'allow' })
    }
  })()
  const settlement = (async () => {
    const requestId = await io.waitForToolRequest(started.turnId)
    io.send({ type: 'tool_execute_response', requestId, result: { content: JSON.stringify({ ok: true, result: { status: settlementStatus, progress: { done: 0, total: 1 } } }), isError: false } })
  })()
  const events = (await started.done).events
  void approvals
  void settlement
  return { turnId: started.turnId, events }
}

test('F1a 出场① wiring: a FAILED delegate settlement (no_output, in-band) leaves the batch hint ARMED — it lands on the threshold read', async () => {
  await withWireWorker({
    contextWindow: 200_000,
    toolExecutionPolicy: 'full',
    withSessionTool: true,
    sessionToolNames: ['mcp__session__delegate'],
    upstream: f1WireUpstream(),
  }, async io => {
    const turn = await f1RunAndCapture(io, 'no_output')
    expectTurnContract(turn.turnId, turn.events, 'completed')
    // The FOURTH upstream request carries ALL seven tool results (3 writes +
    // the delegate settlement + the 3 reads — the reads' results land one
    // request later than W29 because the delegate call spends its own round).
    const readsRequest = io.captured().filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))[3]!
    const toolMessages = (readsRequest.body.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'tool')
    expect(toolMessages).toHaveLength(7)
    // The FAILED settlement did NOT silence the hint: exactly one read result
    // carries the fixed bytes (the raw-string match — JSON.stringify escapes
    // the quotes and would never contain `tier "gatekeeper"`).
    const withHint = toolMessages.filter(m => typeof m.content === 'string' && m.content.includes('tier "gatekeeper"'))
    expect(withHint).toHaveLength(1)
    expect(withHint[0]).toMatchObject({ role: 'tool' })
  })
}, 120_000)

test('F1b 出场① wiring: a COMPLETED delegate settlement still counts as called — the hint stays silent', async () => {
  await withWireWorker({
    contextWindow: 200_000,
    toolExecutionPolicy: 'full',
    withSessionTool: true,
    sessionToolNames: ['mcp__session__delegate'],
    upstream: f1WireUpstream(),
  }, async io => {
    const turn = await f1RunAndCapture(io, 'completed')
    expectTurnContract(turn.turnId, turn.events, 'completed')
    const readsRequest = io.captured().filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))[3]!
    const toolMessages = (readsRequest.body.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'tool')
    expect(toolMessages).toHaveLength(7)
    const withHint = toolMessages.filter(m => typeof m.content === 'string' && m.content.includes('tier "gatekeeper"'))
    expect(withHint).toHaveLength(0)
  })
}, 120_000)


// ---------------------------------------------------------------------------
// POO-534 三轮阻塞：REAL `edit` byte accounting on the wire. Pi SDK 0.73.1's
// `edit` args are `path + edits[{oldText,newText}]` — the pre-round-3
// accounting read `new_string` (a shape production never sends) and the
// edits summed to ZERO bytes, so 5×3000-char edits never crossed the
// threshold. W30: write a file, then FIVE real edits ×3000 chars → the
// substantial-output threshold met → the pre-deliver parking FIRES.
// ---------------------------------------------------------------------------

test('W30 real edit accounting: five Pi-shape edits ×3000 chars cross the threshold → polo_pre_deliver_verify fires', async () => {
  let streamingRequests = 0
  await withWireWorker({
    contextWindow: 200_000,
    toolExecutionPolicy: 'full',
    upstream: (_body) => {
      streamingRequests++
      if (streamingRequests === 1) {
        // Five UNIQUE anchors — every edit's oldText matches exactly one spot
        // regardless of execution order (the edit tool requires uniqueness).
        return new Response(sseToolCalls([
          { id: 'call-w', name: 'write', args: JSON.stringify({ path: 'report.md', content: 'AnchorA\nAnchorB\nAnchorC\nAnchorD\nAnchorE\n' }) },
        ], 'tool_calls'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (streamingRequests === 2) {
        const edit = (id: string, anchor: string) => ({
          id,
          name: 'edit',
          args: JSON.stringify({ path: 'report.md', edits: [{ oldText: anchor, newText: 'c'.repeat(3000) }] }),
        })
        return new Response(sseToolCalls([
          edit('call-e1', 'AnchorA'),
          edit('call-e2', 'AnchorB'),
          edit('call-e3', 'AnchorC'),
          edit('call-e4', 'AnchorD'),
          edit('call-e5', 'AnchorE'),
        ], 'tool_calls'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(sseStop('the report is complete', 150), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const started = io.startTurn('real edit accounting')
    // One write + five edits → six approvals (full policy); dedupe by
    // requestId (waitFor replays history).
    const answered = new Set<string>()
    for (let index = 0; index < 6; index++) {
      const approval = await io.waitFor(m => m.type === 'pre_tool_use_request' && m.canonicalTurnId === started.turnId && !answered.has(m.requestId))
      answered.add(approval.requestId)
      io.send({ type: 'pre_tool_use_response', requestId: approval.requestId, action: 'allow' })
    }
    // 5 × 3000 = 15 000 written bytes ≥ the 4096 threshold → the parking
    // fires (the round-3 blocker's exact scenario; pre-fix this never fired).
    let requestEnvelope: Outbound | undefined
    try {
      requestEnvelope = await io.waitFor(m => m.type === 'event' && m.event?.type === 'polo_pre_deliver_verify', 30_000)
    } catch (error) {
      const allRequests = io.captured().filter(c => isStreamingRequest(c.body) && !isCompactionRequest(c.body))
      const lastBody = allRequests.at(-1)?.body as { messages?: Array<{ role: string; content: unknown }> } | undefined
      console.error(`[w30-debug] tool results:\n${(lastBody?.messages ?? []).filter(m => m.role === 'tool').map(m => JSON.stringify(m).slice(0, 200)).join('\n')}`)
      throw error
    }
    const request = requestEnvelope.event
    expect(request.requestId).toBe(`${started.turnId}:pre-deliver-1`)
    expect(request.writtenPaths).toEqual(['report.md'])
    io.send({
      type: 'pre_deliver_verify_response',
      requestId: request.requestId,
      ok: true,
      verdict: { overall: 'passed', issues: [], summary: 'ok' },
    })
    const turn = { turnId: started.turnId, events: (await started.done).events }
    expectTurnContract(turn.turnId, turn.events, 'completed')
  })
}, 120_000)
