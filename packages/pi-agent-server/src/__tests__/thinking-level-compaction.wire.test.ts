/**
 * POO-435 (review R3) wire regression: the COMPACTION SUMMARY must be pinned
 * to thinking OFF (like every other helper call), while the next normal
 * request goes out at the session level again.
 *
 * The pin lives in the session worker (session-server.ts
 * handleCompactionThinkingPin) via pi's PUBLIC event stream: both compaction
 * paths — the public compact() and pi's private auto-compaction — emit
 * `compaction_start` synchronously before reading the level and
 * `compaction_end` on every outcome, so one session-lifetime watcher covers
 * both. POO-479 unit 2 pinned engine autonomy OFF (retry-policy.ts), so the
 * engine's own auto-compaction can no longer fire; the manual-compact tests
 * below still prove the summary pin end to end, and the AUTO test now pins
 * the interim contract: a turn past the old threshold triggers NO engine
 * summarization request (unit 3 rewrites this file around the pre-send
 * compaction).
 *
 * Runs the REAL `session-server.ts` subprocess against a loopback fake
 * upstream only; throwaway HOME + POLO_AI_CONFIG_DIR; no real model endpoint.
 * Compaction requests are identified by pi's SUMMARIZATION_SYSTEM_PROMPT
 * ("context summarization assistant").
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

const SERVER = join(import.meta.dir, '..', 'session-server.ts')
const SUMMARIZATION_MARKER = 'context summarization assistant'

type Outbound = Record<string, any>
type Captured = { label: string; body: any }

const uuid = (n: number) => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000'

const isCompactionRequest = (body: any) => JSON.stringify(body).includes(SUMMARIZATION_MARKER)
const thinkingShape = (body: any) => ({
  thinking: body.thinking ?? null,
  reasoning_effort: body.reasoning_effort ?? null,
  enable_thinking: body.enable_thinking ?? null,
})

interface CompactionScenarioOptions {
  modelId: string
  /** Per-model contextWindow override; a tiny window makes pi's threshold
   *  auto-compaction fire after the first turn (shouldCompact is
   *  `contextTokens > contextWindow - reserveTokens` with reserveTokens
   *  defaulting to 16384, so contextWindow < reserveTokens always compacts
   *  once a turn reports usage). */
  contextWindow?: number
  /** Length of the fake assistant reply, in chars (big replies give
   *  prepareCompaction enough tokens to cut against keepRecentTokens). */
  replyChars: number
}

async function runCompactionScenario(
  options: CompactionScenarioOptions,
  runSteps: (io: {
    /** One normal prompt turn; resolves once the turn's own (non-compaction)
     *  request reached the upstream. Returns that request body. */
    prompt: (label: string) => Promise<any>
    /** Manual /compact; resolves after compact_result AND returns the captured
     *  summarization request body. */
    compact: () => Promise<any>
    /** Resolves with the FIRST captured summarization request (used for the
     *  auto-compaction scenarios, where the request cannot be labeled). */
    waitForCompactionRequest: () => Promise<any>
  }) => Promise<void>,
): Promise<Captured[]> {
  const captured: Captured[] = []
  const label = { current: 'init' }
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const raw = await req.text()
      let body: any = {}
      try { body = JSON.parse(raw) } catch { body = {} }
      captured.push({ label: label.current, body })
      const model = body.model ?? 'm'
      const reply = 'ok'.repeat(Math.ceil(options.replyChars / 2))
      const chunk = (delta: unknown, finish: string | null, usage?: unknown) =>
        `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model, ...(usage ? { usage } : {}), choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      if (body.stream === true) {
        return new Response(
          chunk({ role: 'assistant', content: reply }, null)
            + chunk({}, 'stop', { prompt_tokens: 12, completion_tokens: Math.ceil(options.replyChars / 4), total_tokens: 16 + Math.ceil(options.replyChars / 4) })
            + 'data: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } },
        )
      }
      // Non-streaming (compaction summaries use completeSimple).
      return new Response(
        JSON.stringify({ id: 'c1', object: 'chat.completion', created: 1, model, choices: [{ index: 0, message: { role: 'assistant', content: 'summary ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
  })
  const baseUrl = `http://127.0.0.1:${upstream.port}/v1`

  const home = mkdtempSync(join(tmpdir(), 'poo435-compact-home-'))
  const cfg = join(home, 'polo-config')
  const sessionPath = join(home, 'session')
  const cwd = join(home, 'cwd')
  mkdirSync(cfg, { recursive: true })
  mkdirSync(sessionPath, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  // Loopback only: strip proxy env, pin NO_PROXY to the loopback upstream.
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
  let buf = ''
  child.stderr.on('data', d => stderr.push(String(d)))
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
      if (child.exitCode !== null) throw new Error(`worker exited early code=${child.exitCode}\n${stderr.join('').slice(-2000)}`)
      await sleep(25)
    }
    throw new Error(`timeout; outbound types: ${outbound.map(o => o.type + (o.event ? ':' + o.event.type : '')).join(',')}\nstderr tail:\n${stderr.join('').slice(-2500)}`)
  }
  const waitForCaptured = async (pred: (c: Captured) => boolean, ms = 60_000): Promise<Captured> => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      const hit = captured.find(pred)
      if (hit) return hit
      if (child.exitCode !== null) throw new Error(`worker exited early code=${child.exitCode}\n${stderr.join('').slice(-2000)}`)
      await sleep(25)
    }
    throw new Error(`timeout waiting for upstream request; captured: ${JSON.stringify(captured.map(c => ({ label: c.label, model: c.body?.model, compaction: isCompactionRequest(c.body) })))}`)
  }

  let turn = 10
  const io = {
    prompt: async (stepLabel: string): Promise<any> => {
      label.current = stepLabel
      const id = `p${turn}`
      send({ type: 'prompt', id, canonicalTurnId: uuid(turn++), message: 'hello', systemPrompt: 'You are a compaction wire probe assistant.' })
      await waitFor(m => m.type === 'event' && m.event?.type === 'agent_end')
      return (await waitForCaptured(c => c.label === stepLabel && !isCompactionRequest(c.body))).body
    },
    compact: async (): Promise<any> => {
      const id = `c${turn}`
      const compactionLabel = `manual-compaction-${id}`
      label.current = compactionLabel
      send({ type: 'compact', id })
      const result = await waitFor(m => m.type === 'compact_result' && m.id === id, 60_000)
      if (result.success !== true) throw new Error(`manual compaction failed: ${JSON.stringify(result).slice(0, 400)}`)
      return (await waitForCaptured(c => c.label === compactionLabel && isCompactionRequest(c.body))).body
    },
    waitForCompactionRequest: async (): Promise<any> => {
      return (await waitForCaptured(c => isCompactionRequest(c.body))).body
    },
  }

  try {
    send({
      type: 'init', apiKey: 'wire-test-key', model: options.modelId, cwd, thinkingLevel: 'max', workspaceRootPath: home,
      sessionId: uuid(1), sessionPath, workingDirectory: cwd, plansFolderPath: cwd, miniModel: options.modelId,
      baseUrl, customEndpoint: { api: 'openai-completions' },
      customModels: [{ id: options.modelId, ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}) }],
      piAuth: { provider: 'custom-endpoint', credential: { type: 'api_key', key: 'wire-test-key' } },
      toolExecutionPolicy: 'app-sandbox', enableFileSandboxTools: false,
    })
    await waitFor(m => m.type === 'ready')
    await runSteps(io)
  } finally {
    send({ type: 'shutdown' })
    await sleep(300)
    child.kill()
    await upstream.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
  return captured
}

test('manual compact: deepseek summarization request is disabled, the next prompt is back at xhigh', async () => {
  let compactionBody: any
  let afterBody: any
  await runCompactionScenario({ modelId: 'deepseek-flash', replyChars: 200 }, async io => {
    // Build a little history (the re-review probe compacted a small session fine).
    await io.prompt('1 pre-compact turn')
    await io.prompt('2 pre-compact turn')
    compactionBody = await io.compact()
    afterBody = await io.prompt('3 after manual compact')
  })
  // Session level is max → before the fix the summary went out thinking at
  // xhigh; the ruling pins the summary OFF: disabled shape, no reasoning_effort.
  expect(thinkingShape(compactionBody)).toEqual({ thinking: { type: 'disabled' }, reasoning_effort: null, enable_thinking: null })
  // The watcher restored the session level after compaction_end.
  expect(thinkingShape(afterBody)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'xhigh', enable_thinking: null })
}, 120_000)

test('POO-479 unit 2: engine auto-compaction is pinned OFF — a turn past the old threshold fires NO summarization request', async () => {
  // INTERIM shape (POO-479 unit 2): the old AUTO test asserted that pi's
  // private threshold auto-compaction goes through the thinking pin. Unit 2
  // pins engine autonomy OFF on the worker's settings manager (retry-policy
  // .ts) — threshold auto-compaction (and the overflow compact+continue
  // recovery) can no longer happen at all. Unit 3 (per plan) rewrites this
  // file around the PRE-SEND compaction; until then this test pins the
  // interim contract over the REAL worker: the turn completes normally, the
  // threshold crossing (contextWindow 2000 < reserveTokens 16384) triggers
  // no compaction request, and the next turn goes out at the session level.
  let firstTurnBody: any
  let afterBody: any
  const captured = await runCompactionScenario({ modelId: 'deepseek-flash', contextWindow: 2000, replyChars: 120_000 }, async io => {
    firstTurnBody = await io.prompt('1 turn past the old threshold')
    // Belt-and-braces window: a regression that re-enables the engine path
    // emits compaction_start synchronously right after agent_end.
    await new Promise(resolve => setTimeout(resolve, 1500))
    afterBody = await io.prompt('2 next turn')
  })
  expect(thinkingShape(firstTurnBody)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'xhigh', enable_thinking: null })
  expect(captured.filter(c => isCompactionRequest(c.body))).toEqual([])
  expect(thinkingShape(afterBody)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'xhigh', enable_thinking: null })
}, 120_000)

test('manual compact: glm summarization request carries enable_thinking false, the next prompt true', async () => {
  let compactionBody: any
  let afterBody: any
  await runCompactionScenario({ modelId: 'glm-5.3-flash', replyChars: 200 }, async io => {
    await io.prompt('1 pre-compact turn')
    await io.prompt('2 pre-compact turn')
    compactionBody = await io.compact()
    afterBody = await io.prompt('3 after manual compact')
  })
  expect(thinkingShape(compactionBody)).toEqual({ thinking: null, reasoning_effort: null, enable_thinking: false })
  expect(thinkingShape(afterBody)).toEqual({ thinking: null, reasoning_effort: null, enable_thinking: true })
}, 120_000)
