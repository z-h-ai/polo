/**
 * POO-480 review — the 480 continuation scenarios over the REAL main-process
 * adapter. The reviewer's probes (/tmp/poo480-probe) found that the worker's
 * merge layer and the adapter's sub-turn bookkeeping could disagree: streamed
 * deltas dangling without a closing text_complete, a final text_complete on a
 * NEW sub-turn id duplicating content, or a recovery reply landing on a bogus
 * `unknown__m0` id. Those checks live here now, against the REAL
 * `session-server.ts` subprocess + loopback upstream + the REAL
 * PiEventAdapter (same fixture shape as turn-runtime.wire.test.ts):
 *
 *  - AM1 (P1-1): a tool call inside the continuation run — the worker's
 *    tool-boundary flush must close the streamed sub-turn with an
 *    isIntermediate text_complete, and exactly ONE final text_complete
 *    carries the tail. No dangling deltas, no duplicated text.
 *  - AM2 (P1-2): the continuation request fails with a plain 500 — the
 *    already-written body lands as the FINAL text_complete, the red card
 *    (error event) comes after it, outcome=error.
 *  - AM3 (P2-2): a thinking-only retry — the recovery run's suppressed turn
 *    boundary must not rotate the adapter's ids: the final text_complete
 *    stays on a `pi-turn-N__mK` id (never `unknown__…`) and `turn_started`
 *    fires exactly once.
 *  - AM4 (W19/P3-3): abort mid-continuation — the released (final)
 *    text_complete must contain every streamed delta (released text ≥ what
 *    the renderer already holds), with no duplicates and no dangling deltas.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { AgentEvent as PoloAiEvent } from '@polo-ai/core/types'

const SERVER = join(import.meta.dir, '..', 'session-server.ts')
const ADAPTER = join(import.meta.dir, '../../../shared/src/agent/backend/pi/event-adapter.ts')

type Outbound = Record<string, any>

const uuid = (n: number) => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000'
const usage = (t: number) => ({ prompt_tokens: t - 4, completion_tokens: 4 })
const chunk = (delta: unknown, finish: string | null, withUsage?: unknown) =>
  `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', ...(withUsage ? { usage: withUsage } : {}), choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

const sseStop = (text: string, t = 150, finish = 'stop') =>
  chunk({ role: 'assistant', content: text }, null) + chunk({}, finish, usage(t)) + 'data: [DONE]\n\n'

const sseThinkingOnly = (t = 150, finish = 'length') =>
  chunk({ role: 'assistant', reasoning_content: 'long reasoning about the task' }, null) + chunk({}, finish, usage(t)) + 'data: [DONE]\n\n'

/** Body text + one COMPLETE tool call (executes live through the approval handshake). */
const sseTextToolCall = (text: string, id: string, t = 150, finish = 'tool_calls') => {
  let out = chunk({ role: 'assistant', content: text }, null)
  out += chunk({ role: 'assistant', tool_calls: [] }, null)
  out += chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name: 'read', arguments: '' } }] }, null)
  out += chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":"a.txt"}' } }] }, null)
  out += chunk({}, finish, usage(t)) + 'data: [DONE]\n\n'
  return out
}

const http500 = (message: string) =>
  new Response(JSON.stringify({ error: { message, type: 'server_error' } }), { status: 500, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } })

/** One text delta, then hold the stream open (for the mid-stream abort). */
const oneDeltaThenHold = (text: string) => {
  const first = chunk({ role: 'assistant', content: text }, null)
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(first)) } })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

interface AdaptedTrace {
  /** Streamed text per sub-turn id (what the renderer would hold). */
  deltas: Map<string, string>
  /** text_completes in arrival order, with their OUTBOUND event index (N2: same space as errors.at). */
  completes: Array<{ turnId: string; text: string; isIntermediate: boolean; at: number }>
  errors: Array<{ type: string; at: number }>
  turnOutcomes: Array<{ outcome: string; auto: Record<string, number>; at: number }>
  turnStarted: number
}

/** Feed the turn's worker events through the REAL main-process adapter. */
async function adaptEvents(events: Outbound[]): Promise<AdaptedTrace> {
  const { PiEventAdapter } = await import(ADAPTER)
  const adapter = new PiEventAdapter()
  adapter.startTurn()
  const trace: AdaptedTrace = { deltas: new Map(), completes: [], errors: [], turnOutcomes: [], turnStarted: 0 }
  events.filter(m => m.type === 'event').forEach((m, index) => {
    for (const ev of adapter.adaptEvent(m.event) as Iterable<PoloAiEvent>) {
      if (ev.type === 'text_delta') {
        const id = ev.turnId ?? '?'
        trace.deltas.set(id, (trace.deltas.get(id) ?? '') + ev.text)
      } else if (ev.type === 'text_complete') {
        trace.completes.push({ turnId: ev.turnId ?? '?', text: ev.text, isIntermediate: ev.isIntermediate === true, at: index })
      } else if (ev.type === 'error' || ev.type === 'typed_error') {
        trace.errors.push({ type: ev.type, at: index })
      } else if (ev.type === 'turn_outcome') {
        trace.turnOutcomes.push({ outcome: ev.outcome, auto: ev.auto as Record<string, number>, at: index })
      } else if (ev.type === 'turn_started') {
        trace.turnStarted += 1
      }
    }
  })
  return trace
}

/** The renderer-side invariants shared by every scenario below. */
function expectNoDanglingNoDuplicate(trace: AdaptedTrace): void {
  // Every streamed sub-turn id is closed by a text_complete on the SAME id,
  // whose text contains what was streamed (nothing left "running", nothing
  // re-streamed under a new id to duplicate content).
  for (const [id, streamed] of trace.deltas) {
    const closing = trace.completes.find(complete => complete.turnId === id)
    expect(closing).toBeDefined()
    expect(closing!.text.includes(streamed)).toBe(true)
  }
  // Sub-turn ids are always adapter-real: a suppressed recovery turn boundary
  // must never leave the adapter without its currentTurnId (the `unknown`
  // base).
  for (const id of [...trace.deltas.keys(), ...trace.completes.map(complete => complete.turnId)]) {
    expect(id).toMatch(/^pi-turn-\d+__m\d+$/)
  }
  // Exactly ONE final text_complete per user-visible turn.
  expect(trace.completes.filter(complete => !complete.isIntermediate)).toHaveLength(1)
}

async function withWorker(options: {
  upstream: (index: number) => Response | Promise<Response>
}, run: (io: {
  promptTurn: (message: string) => Promise<Outbound[]>
  startTurn: (message: string) => { turnId: string; done: Promise<Outbound[]> }
  send: (msg: unknown) => void
  sleep: (ms: number) => Promise<void>
  waitFor: (pred: (m: Outbound) => boolean) => Promise<Outbound>
}) => Promise<void>): Promise<void> {
  let requestIndex = 0
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const raw = await req.text()
      let body: any = {}
      try { body = JSON.parse(raw) } catch { body = {} }
      void body
      return await options.upstream(requestIndex++)
    },
  })
  const home = mkdtempSync(join(tmpdir(), 'poo480-adapter-merge-'))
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
  child.stderr.on('data', d => stderr.push(String(d)))
  let buf = ''
  child.stdout.on('data', d => {
    buf += String(d)
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      try {
        const m = JSON.parse(line)
        outbound.push(m)
        if (m.type === 'pre_tool_use_request') {
          child.stdin.write(JSON.stringify({ type: 'pre_tool_use_response', requestId: m.requestId, action: 'allow' }) + '\n')
        }
      } catch { /* ignore torn lines */ }
    }
  })
  const send = (msg: unknown) => child.stdin.write(JSON.stringify(msg) + '\n')
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  const waitFor = async (pred: (m: Outbound) => boolean, ms = 30_000): Promise<Outbound> => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      const hit = outbound.find(pred)
      if (hit) return hit
      await sleep(10)
    }
    throw new Error(`timeout\n${stderr.join('').slice(-2000)}`)
  }
  let turn = 10
  try {
    send({
      type: 'init', apiKey: 'k', model: 'deepseek-flash', cwd, thinkingLevel: 'max', workspaceRootPath: home,
      sessionId: uuid(1), sessionPath, workingDirectory: cwd, plansFolderPath: cwd, miniModel: 'deepseek-flash',
      baseUrl: `http://127.0.0.1:${upstream.port}/v1`, customEndpoint: { api: 'openai-completions' },
      customModels: [{ id: 'deepseek-flash', contextWindow: 200_000 }],
      piAuth: { provider: 'custom-endpoint', credential: { type: 'api_key', key: 'k' } },
      // Built-in tools available WITH the per-call approval handshake (the
      // harness auto-allows above) so the tool-boundary scenario runs the
      // real execution path.
    })
    await waitFor(m => m.type === 'ready')
    const startTurn = (message: string) => {
      const turnId = uuid(turn++)
      const marker = outbound.length
      send({ type: 'prompt', id: `p${turn}`, canonicalTurnId: turnId, message, systemPrompt: 'adapter merge probe' })
      const done = (async () => {
        await waitFor(m => m.type === 'event' && m.event?.type === 'agent_end' && m.canonicalTurnId === turnId)
        await sleep(100)
        return outbound.slice(marker).filter(m => m.canonicalTurnId === turnId)
      })()
      return { turnId, done }
    }
    await run({
      startTurn,
      send,
      sleep,
      waitFor,
      promptTurn: async (message: string) => {
        const started = startTurn(message)
        return await started.done
      },
    })
  } finally {
    send({ type: 'shutdown' })
    await sleep(200)
    child.kill()
    await upstream.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}

test('AM1 (P1-1) 正文 → 提醒 → 正文+工具 → 终文: the tool-boundary flush closes the streamed sub-turn; one final text_complete', async () => {
  await withWorker({
    upstream: (index) => {
      if (index === 0) return new Response(sseStop('seg0 ', 150, 'length'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      if (index === 1) return new Response(sseTextToolCall('t1 ', 'call-a'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      return new Response(sseStop('t2'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const events = await io.promptTurn('P1 tool inside the continuation')
    const trace = await adaptEvents(events)
    expect(trace.turnOutcomes.map(outcome => outcome.outcome)).toEqual(['completed'])
    expectNoDanglingNoDuplicate(trace)
    // The streamed "seg0 t1 " is closed by an INTERMEDIATE complete on the
    // same id (the tool-boundary flush); the final complete carries only the
    // tail — nothing duplicated.
    const final = trace.completes.find(complete => !complete.isIntermediate)!
    expect(final.text).toBe('t2')
    const intermediates = trace.completes.filter(complete => complete.isIntermediate)
    expect(intermediates).toHaveLength(1)
    expect(intermediates[0]!.text).toBe('seg0 t1 ')
    expect(trace.deltas.get(intermediates[0]!.turnId)).toBe('seg0 t1 ')
  })
}, 120_000)

test('AM2 (P1-2) the continuation request gets a plain 500: the written body lands as the final text_complete, THEN the red card', async () => {
  await withWorker({
    upstream: (index) => {
      if (index === 0) return new Response(sseStop('seg0 kept text ', 150, 'length'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      return http500('HTTP 500: upstream exploded')
    },
  }, async io => {
    const events = await io.promptTurn('P2 continuation hits a 500')
    const trace = await adaptEvents(events)
    expect(trace.turnOutcomes.map(outcome => outcome.outcome)).toEqual(['error'])
    expectNoDanglingNoDuplicate(trace)
    // 已写正文落库: the streamed text is ALSO the final text (one message,
    // not a dangling stream plus a separate copy).
    const final = trace.completes.find(complete => !complete.isIntermediate)!
    expect(final.text).toBe('seg0 kept text ')
    expect(trace.deltas.get(final.turnId)).toBe('seg0 kept text ')
    // 红卡 after the text_complete, before the terminal. N2: both sides are
    // OUTBOUND event indices now (the completes array is not the event stream
    // — comparing `at` against an array position was a cross-space comparison
    // that could never fail).
    expect(trace.errors.length).toBeGreaterThanOrEqual(1)
    expect(trace.errors[0]!.at).toBeGreaterThan(final.at)
  })
}, 120_000)

test('AM3 (P2-2) thinking-only retry: the recovery reply stays on a continuous sub-turn id, one turn_started', async () => {
  await withWorker({
    upstream: (index) => {
      if (index === 0) return new Response(sseThinkingOnly(), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      return new Response(sseStop('the answer'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const events = await io.promptTurn('P3 thinking-only retry')
    const trace = await adaptEvents(events)
    expect(trace.turnOutcomes.map(outcome => outcome.outcome)).toEqual(['completed'])
    expectNoDanglingNoDuplicate(trace)
    // The suppressed recovery turn boundary must not have rotated the ids.
    const final = trace.completes.find(complete => !complete.isIntermediate)!
    expect(final.turnId).toMatch(/^pi-turn-\d+__m\d+$/)
    expect(trace.deltas.get(final.turnId)).toBe('the answer')
    expect(trace.turnStarted).toBe(1) // no mid-turn duplicate from a leaked turn boundary
  })
}, 120_000)

test('AM4 (W19/P3-3) abort mid-continuation: the released text contains every streamed delta (≥ renderer content)', async () => {
  await withWorker({
    upstream: (index) => {
      if (index === 0) return new Response(sseStop('kept part ', 150, 'length'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      return oneDeltaThenHold('streaming tail')
    },
  }, async io => {
    const started = io.startTurn('P10 abort mid-continuation')
    await io.waitFor(m => m.type === 'event' && m.event?.type === 'polo_turn_status' && m.event?.phase === 'continuing')
    await io.sleep(400) // let the delta stream in
    io.send({ type: 'abort', canonicalTurnId: started.turnId })
    const events = await started.done
    const trace = await adaptEvents(events)
    expect(trace.turnOutcomes.map(outcome => outcome.outcome)).toEqual(['aborted'])
    expectNoDanglingNoDuplicate(trace)
    // The renderer holds "streaming tail" as a delta (plus the kept first
    // part under the same sub-turn id — the merge keeps ONE streaming
    // bubble). The released final text must contain every streamed delta —
    // here it matches the streamed content EXACTLY.
    const final = trace.completes.find(complete => !complete.isIntermediate)!
    expect(final.text.startsWith('kept part ')).toBe(true)
    expect(final.text).toContain('streaming tail')
    expect(trace.deltas.get(final.turnId)).toBe(final.text)
  })
}, 120_000)

// ---------------------------------------------------------------------------
// POO-481 unit U2 — the plan (task list) worker events through the REAL
// adapter (no subprocess needed; synthetic worker envelopes). The dispatch
// contract: new worker events MUST have explicit cases — an unregistered
// event would only warn.
// ---------------------------------------------------------------------------

test('AM5 (POO-481) worker plan events map explicitly: polo_plan_update → plan_update, polo_plan_verify → plan_verify_request, verifying → statusType', async () => {
  const { PiEventAdapter } = await import(ADAPTER)
  const adapter = new PiEventAdapter()
  adapter.startTurn()
  const snapshot = {
    id: 'plan-1', status: 'active', objective: 'build it',
    items: [{ id: 't1', content: 'step one', status: 'pending', credited: false }],
    noProgressRounds: 0, verificationFailures: 0, trace: [], writtenPaths: [], facts: [],
    createdAt: 1, updatedAt: 1, revision: 1,
  }
  const emitted: PoloAiEvent[] = []
  const workerEvents: Array<Record<string, unknown>> = [
    // admitted still yields NOTHING (existing pin, plan Q6)
    { type: 'polo_turn_status', phase: 'admitted' },
    // POO-481: verifying → status statusType 'verifying'
    { type: 'polo_turn_status', phase: 'verifying' },
    { type: 'polo_plan_update', snapshot },
    { type: 'polo_plan_update', supersededId: 'plan-1', snapshot: { ...snapshot, id: 'plan-2' } },
    { type: 'polo_plan_verify', requestId: 'rv-1' },
    // A malformed envelope (no snapshot / no requestId) drops silently.
    { type: 'polo_plan_update' },
    { type: 'polo_plan_verify' },
  ]
  for (const e of workerEvents) {
    for (const ev of adapter.adaptEvent(e as never) as Iterable<PoloAiEvent>) emitted.push(ev)
  }

  // verifying maps to the status the renderer localizes from statusType.
  const statuses = emitted.filter(ev => ev.type === 'status')
  expect(statuses).toHaveLength(1)
  expect(statuses[0]).toMatchObject({ statusType: 'verifying' })

  const updates = emitted.filter(ev => ev.type === 'plan_update') as Array<Extract<PoloAiEvent, { type: 'plan_update' }>>
  expect(updates).toHaveLength(2)
  expect(updates[0]!.snapshot.id).toBe('plan-1')
  expect(updates[0]!.supersededId).toBeUndefined()
  expect(updates[1]!.snapshot.id).toBe('plan-2')
  expect(updates[1]!.supersededId).toBe('plan-1')

  const verifies = emitted.filter(ev => ev.type === 'plan_verify_request')
  expect(verifies).toEqual([{ type: 'plan_verify_request', requestId: 'rv-1' }])

  // Nothing else leaked out of the seven envelopes.
  expect(emitted.length).toBe(4)
})
