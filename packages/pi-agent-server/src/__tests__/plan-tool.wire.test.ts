/**
 * POO-481 unit U2 wire tests — the worker's built-in `todo` task-list tool
 * over the REAL `session-server.ts` subprocess + loopback fake upstream
 * (fixture mirrors turn-runtime.wire.test.ts).
 *
 * Contracts pinned here (plan §1/§4; card PLAN-01, PLAN-02, PLAN-13):
 *  - PLAN-01: full and app-sandbox policies see and call `todo`; an accepted
 *    call emits `polo_plan_update { snapshot }` on the `event` envelope with
 *    the turn's canonicalTurnId, and the tool result carries the plan §1
 *    return text (`Task list updated — … done.` + the follow-through
 *    sentence on a new list);
 *  - permission: in full policy the todo call rides the EXISTING pre-tool-use
 *    handshake under its canonical name `TodoWrite`; in app-sandbox it
 *    executes without the handshake;
 *  - supersede: a second list with zero overlap replaces the first and the
 *    update event carries `supersededId` (plan §1);
 *  - PLAN-13: managed-file-only (Polo CLI) never registers the tool — its
 *    toolset stays exactly the v0.91.0 managed set;
 *  - PLAN-02 (the no-plan byte contract): a conversation WITHOUT the
 *    `prompt.plan` field sends request bytes identical to v0.91.0 up to the
 *    single registered `todo` tool entry — the user message is the raw
 *    prompt bytes (no `<system-reminder>` injection anywhere), the system
 *    prompt is forwarded verbatim, and no plan events appear.
 *
 * Each test spawns one real worker subprocess → registered in
 * scripts/test-lane-heavy.txt (serial, 60s per-test timeout lane).
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

const SERVER = join(import.meta.dir, '..', 'session-server.ts')

type Outbound = Record<string, any>
type Captured = { label: string; at: number; body: any }

const uuid = (n: number) => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000'
const usage = (t: number) => ({ prompt_tokens: t - 4, completion_tokens: 4 })
const chunk = (delta: unknown, finish: string | null, withUsage?: unknown) =>
  `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', ...(withUsage ? { usage: withUsage } : {}), choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

const sseStop = (text: string, t = 150) =>
  chunk({ role: 'assistant', content: text }, null) + chunk({}, 'stop', usage(t)) + 'data: [DONE]\n\n'

/** One COMPLETE todo tool call (executes live in the worker). */
const sseTodoCall = (todos: Array<Record<string, unknown>>, id = 'call-todo') => {
  let out = chunk({ role: 'assistant', tool_calls: [] }, null)
  out += chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name: 'todo', arguments: '' } }] }, null)
  out += chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ todos }) } }] }, null)
  out += chunk({}, 'tool_calls', usage(120)) + 'data: [DONE]\n\n'
  return out
}

const isStreamingRequest = (body: any) => body?.stream === true

const requestToolNames = (body: any): string[] =>
  (Array.isArray(body?.tools) ? body.tools : []).map((t: any) => t?.function?.name ?? t?.name).filter(Boolean)

/** The wire text of one message content (string or `{type:'text'}` blocks — pi's openai-completions shape). */
const messageText = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join('')
  return JSON.stringify(content ?? '')
}

/** The messages of the LAST streaming (non-compaction) captured request. */
const lastReplyMessages = (captured: Captured[]) =>
  (captured.filter(c => isStreamingRequest(c.body)).at(-1)?.body.messages ?? []) as Array<{ role: string; content: unknown }>

type Policy = 'full' | 'app-sandbox' | 'managed'

interface WorkerOptions {
  policy: Policy
  /** Upstream handler per captured request, in arrival order. */
  upstream: (body: any, index: number) => Response | Promise<Response>
}

interface WireIo {
  promptTurn: (message: string) => Promise<{ turnId: string; events: Outbound[] }>
  send: (msg: unknown) => void
  captured: () => Captured[]
  outbound: Outbound[]
}

async function withPlanWorker(options: WorkerOptions, run: (io: WireIo) => Promise<void>): Promise<void> {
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
      captured.push({ label: '(upstream)', at: Date.now(), body })
      return await options.upstream(body, index)
    },
  })
  const home = mkdtempSync(join(tmpdir(), 'poo481-plan-tool-'))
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
        // The main-process side of the permission handshake: TodoWrite is in
        // ALWAYS_ALLOWED_TOOLS, so Polo answers allow without a card.
        if (m.type === 'pre_tool_use_request') {
          child.stdin.write(JSON.stringify({ type: 'pre_tool_use_response', requestId: m.requestId, action: 'allow' }) + '\n')
        }
      } catch { /* torn line */ }
    }
  })
  // The upstream side of the request capture lives in the fetch handler above.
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
  let turn = 10
  const io: WireIo = {
    promptTurn: async (message: string) => {
      const id = `p${turn}`
      const turnId = uuid(turn++)
      const marker = outbound.length
      send({ type: 'prompt', id, canonicalTurnId: turnId, message, systemPrompt: 'You are a plan wire probe assistant.' })
      await waitFor(m => m.type === 'event' && m.event?.type === 'agent_end' && m.canonicalTurnId === turnId)
      await sleep(100)
      return { turnId, events: outbound.slice(marker) }
    },
    send,
    captured: () => captured,
    outbound,
  }

  // (Request-body capture happens inside the upstream fetch handler above.)

  try {
    send({
      type: 'init', apiKey: 'k', model: 'deepseek-flash', cwd, thinkingLevel: 'max', workspaceRootPath: home,
      sessionId: uuid(1), sessionPath, workingDirectory: cwd, plansFolderPath: cwd, miniModel: 'deepseek-flash',
      baseUrl: `http://127.0.0.1:${upstream.port}/v1`, customEndpoint: { api: 'openai-completions' },
      customModels: [{ id: 'deepseek-flash', contextWindow: 200_000 }],
      piAuth: { provider: 'custom-endpoint', credential: { type: 'api_key', key: 'k' } },
      ...(options.policy === 'full'
        ? {}
        : {
            toolExecutionPolicy: options.policy === 'managed' ? 'managed-file-only' : options.policy,
            ...(options.policy === 'app-sandbox' ? { enableFileSandboxTools: false } : {}),
          }),
    })
    await waitFor(m => m.type === 'ready')
    await run(io)
  } finally {
    send({ type: 'shutdown' })
    await sleep(300)
    child.kill()
    await upstream.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}

const planEvents = (events: Outbound[], turnId: string) =>
  events.filter(m => m.type === 'event' && m.canonicalTurnId === turnId && m.event?.type === 'polo_plan_update')

const FIRST_LIST = [{ content: 'write the plan', status: 'in_progress', activeForm: 'Writing the plan…' }]

test('PLAN-01 full policy: todo visible and callable, pre-tool-use under TodoWrite, polo_plan_update snapshot, plan §1 return text', async () => {
  await withPlanWorker({
    policy: 'full',
    upstream: (_body, index) => {
      if (index === 0) return new Response(sseTodoCall(FIRST_LIST), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      if (index === 1) return new Response(sseStop('listed the steps'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      if (index === 2) return new Response(sseTodoCall([{ content: 'a brand new task', status: 'pending' }], 'call-todo-2'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      return new Response(sseStop('replaced the list'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const RAW_MESSAGE = 'plan a simple task and call the todo tool'
    const turn = await io.promptTurn(RAW_MESSAGE)
    expect(turn.events.some(m => m.type === 'pre_tool_use_request' && m.toolName === 'TodoWrite')).toBe(true)

    // PLAN-01: one polo_plan_update per accepted call, on the event envelope
    // with the turn's canonicalTurnId.
    const updates = planEvents(turn.events, turn.turnId)
    expect(updates).toHaveLength(1)
    const snapshot = updates[0]!.event.snapshot
    // Restart-safe id format (main-session ruling): plan-<base36 ms>-<n>.
    const firstPlanId = snapshot.id as string
    expect(firstPlanId).toMatch(/^plan-[a-z0-9]+-\d+$/)
    expect(firstPlanId.length).toBeLessThanOrEqual(32)
    expect(snapshot.status).toBe('active')
    expect(snapshot.items).toHaveLength(1)
    expect(snapshot.items[0]).toMatchObject({ id: 't1', content: 'write the plan', status: 'in_progress', credited: false })
    expect(snapshot.items[0].activeForm).toBe('Writing the plan…')
    expect(snapshot.revision).toBe(1)

    // The worker's tool_execution_start carries the raw Pi name.
    const toolStart = turn.events.find(m => m.type === 'event' && m.event?.type === 'tool_execution_start')
    expect(toolStart!.event.toolName).toBe('todo')
    // The turn completed exactly once.
    expect(turn.events.filter(m => m.type === 'event' && m.event?.type === 'polo_turn_end')).toHaveLength(1)
    expect(turn.events.find(m => m.type === 'event' && m.event?.type === 'polo_turn_end')!.event.outcome).toBe('completed')

    // The plan §1 return text reached the model as the tool result.
    const toolMessages = lastReplyMessages(io.captured()).filter(m => m.role === 'tool')
    const toolText = JSON.stringify(toolMessages)
    expect(toolText).toContain('Task list updated — 0 of 1 done.')
    expect(toolText).toContain('Follow-through is on: keep working until every step is completed; do not stop to ask whether to continue.')
    expect(toolText).toContain('[t1] [~] write the plan')

    // PLAN-02 (no-plan byte contract): the FIRST request's user message is
    // the raw prompt bytes; no <system-reminder> was injected anywhere; the
    // system prompt is forwarded VERBATIM (exactly one system message whose
    // full text is the `prompt.systemPrompt` bytes); the toolset is exactly
    // the v0.91.0 full set plus the single `todo` entry — no other delta.
    const first = io.captured()[0]!.body
    const userMessages = (first.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'user')
    expect(messageText(userMessages.at(-1)!.content)).toBe(RAW_MESSAGE)
    expect(JSON.stringify(first.messages)).not.toContain('<system-reminder>')
    const systemMessages = (first.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'system')
    expect(systemMessages).toHaveLength(1)
    expect(messageText(systemMessages[0]!.content)).toBe('You are a plan wire probe assistant.')
    const names = requestToolNames(first)
    expect(names).toEqual(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'todo', 'web_search', 'web_fetch'])

    // Supersede (plan §1): the second turn's zero-overlap list replaces the
    // first — the update event carries supersededId and a NEW plan id.
    const turn2 = await io.promptTurn('start a completely different list')
    const updates2 = planEvents(turn2.events, turn2.turnId)
    expect(updates2).toHaveLength(1)
    expect(updates2[0]!.event.supersededId).toBe(firstPlanId)
    expect(updates2[0]!.event.snapshot.id).toMatch(/^plan-[a-z0-9]+-\d+$/)
    expect(updates2[0]!.event.snapshot.id).not.toBe(firstPlanId)
    expect(updates2[0]!.event.snapshot.items[0]).toMatchObject({ id: 't1', content: 'a brand new task', status: 'pending', credited: false })
    // No permission card friction for the second call either (auto-allowed).
    expect(turn2.events.some(m => m.type === 'pre_tool_use_request' && m.toolName === 'TodoWrite')).toBe(true)
  })
}, 120_000)

test('PLAN-01/13 app-sandbox: todo callable WITHOUT the permission handshake, exact isolated toolset', async () => {
  await withPlanWorker({
    policy: 'app-sandbox',
    upstream: (_body, index) => {
      if (index === 0) return new Response(sseTodoCall([{ content: 'sandboxed step', status: 'pending' }]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      return new Response(sseStop('done in the sandbox'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }, async io => {
    const turn = await io.promptTurn('sandbox todo call')
    // app-sandbox skips the interactive pre-tool-use handshake entirely.
    expect(turn.events.some(m => m.type === 'pre_tool_use_request')).toBe(false)
    const updates = planEvents(turn.events, turn.turnId)
    expect(updates).toHaveLength(1)
    expect(updates[0]!.event.snapshot.items[0]).toMatchObject({ id: 't1', content: 'sandboxed step', status: 'pending' })
    // The isolated fixture (file tools off) pins the toolset exactly: todo only.
    const names = requestToolNames(io.captured()[0]!.body)
    expect(names).toEqual(['todo'])
    expect(turn.events.find(m => m.type === 'event' && m.event?.type === 'polo_turn_end')!.event.outcome).toBe('completed')
  })
}, 120_000)

test('PLAN-13 managed-file-only (Polo CLI): no todo tool, v0.91.0 toolset byte-pinned, no plan events', async () => {
  await withPlanWorker({
    policy: 'managed',
    upstream: () => new Response(sseStop('plain managed reply'), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }, async io => {
    const RAW_MESSAGE = 'plain managed conversation'
    const turn = await io.promptTurn(RAW_MESSAGE)
    expect(turn.events.find(m => m.type === 'event' && m.event?.type === 'polo_turn_end')!.event.outcome).toBe('completed')
    // The managed toolset is exactly the v0.91.0 set — the flag never adds
    // todo under this policy (plan §1 登记: managed-file-only 没有).
    const names = requestToolNames(io.captured()[0]!.body)
    expect(names).toEqual(['read', 'edit', 'write', 'ls'])
    // No plan events anywhere on the wire.
    expect(io.outbound.filter(m => m.type === 'event' && m.event?.type?.startsWith('polo_plan'))).toHaveLength(0)
    // Byte contract: raw user message, no injection, and the system prompt
    // forwarded verbatim (exactly one system message, full equality).
    const first = io.captured()[0]!.body
    const userMessages = (first.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'user')
    expect(messageText(userMessages.at(-1)!.content)).toBe(RAW_MESSAGE)
    expect(JSON.stringify(first.messages)).not.toContain('<system-reminder>')
    const systemMessages = (first.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === 'system')
    expect(systemMessages).toHaveLength(1)
    expect(messageText(systemMessages[0]!.content)).toBe('You are a plan wire probe assistant.')
  })
}, 120_000)
