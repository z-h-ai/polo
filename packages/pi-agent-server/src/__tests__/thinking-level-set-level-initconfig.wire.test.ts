/**
 * POO-435 (review F5, pre-existing gap) wire regressions: the session worker
 * must write every `set_thinking_level` back into `initConfig` so EACH session
 * (re)build — the first `ensureSession()` after an early set AND a
 * `register_tools`-triggered rebuild mid-session — uses the caller's level
 * instead of the stale init value.
 *
 * Scenarios:
 * - W1: init(max) on a deepseek-family model, `set_thinking_level('low')`
 *   BEFORE the first prompt (no session exists yet — the unfixed code dropped
 *   it in the no-session early return) → the FIRST request must carry
 *   `reasoning_effort: 'low'`.
 * - W2: a live `set_thinking_level('medium')` on a running session, then a
 *   `register_tools` (session scope) that forces a session rebuild, then the
 *   next prompt → the wire STAYS `medium` (the unfixed code rebuilt from the
 *   init value: `xhigh`).
 *
 * Runs the REAL `session-server.ts` as a subprocess against a loopback fake
 * upstream only. The child gets a throwaway HOME + POLO_AI_CONFIG_DIR; no real
 * model endpoint is contacted. Synchronization is the captured upstream
 * request itself (label + expected model id), never a fixed sleep.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { ThinkingLevel } from '../../../shared/src/agent/thinking-levels.ts'

const SERVER = join(import.meta.dir, '..', 'session-server.ts')

type Outbound = Record<string, any>
type Captured = { label: string; body: any }

const uuid = (n: number) => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000'

interface Step {
  setThinkingLevel?: ThinkingLevel
  /** Register one session-scope proxy tool — its effective-set change forces the next prompt to rebuild the session. */
  registerSessionTool?: boolean
  label: string
}

async function runScenario(initLevel: ThinkingLevel, steps: Step[]): Promise<Captured[]> {
  const captured: Captured[] = []
  const label = { current: 'init' }
  const MODEL = 'deepseek-flash'
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const raw = await req.text()
      let body: any = {}
      try { body = JSON.parse(raw) } catch { body = {} }
      captured.push({ label: label.current, body })
      const model = body.model ?? 'm'
      const chunk = (delta: unknown, finish: string | null, usage?: unknown) =>
        `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model, ...(usage ? { usage } : {}), choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      return new Response(
        chunk({ role: 'assistant', content: 'ok' }, null)
          + chunk({}, 'stop', { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 })
          + 'data: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } },
      )
    },
  })
  const baseUrl = `http://127.0.0.1:${upstream.port}/v1`

  const home = mkdtempSync(join(tmpdir(), 'poo435-setlevel-home-'))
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
  const waitForOutbound = async (pred: (m: Outbound) => boolean, ms = 60_000): Promise<Outbound> => {
    const start = outbound.length
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      for (let k = start; k < outbound.length; k++) if (pred(outbound[k]!)) return outbound[k]!
      if (child.exitCode !== null) throw new Error(`worker exited early code=${child.exitCode}\n${stderr.join('').slice(-2000)}`)
      await sleep(25)
    }
    throw new Error(`timeout; outbound types: ${outbound.map(o => o.type + (o.event ? ':' + o.event.type : '')).join(',')}\nstderr tail:\n${stderr.join('').slice(-2500)}`)
  }

  let turn = 10
  /** Send one prompt turn and block until ITS request reached the upstream
   *  carrying the expected model id — the wire request is the barrier. */
  const prompt = async (step: Step) => {
    label.current = step.label
    const id = `p${turn}`
    send({ type: 'prompt', id, canonicalTurnId: uuid(turn++), message: 'hello', systemPrompt: 'You are a wire regression probe assistant.' })
    await waitForOutbound(m => m.type === 'event' && m.event?.type === 'agent_end')
    const hit = captured.find(c => c.label === step.label && c.body?.model === MODEL)
    if (!hit) {
      throw new Error(`no upstream request for "${step.label}" with model ${MODEL}; captured: ${JSON.stringify(captured.map(c => ({ label: c.label, model: c.body?.model })))}`)
    }
  }

  try {
    send({
      type: 'init', apiKey: 'wire-test-key', model: MODEL, cwd, thinkingLevel: initLevel, workspaceRootPath: home,
      sessionId: uuid(1), sessionPath, workingDirectory: cwd, plansFolderPath: cwd, miniModel: MODEL,
      baseUrl, customEndpoint: { api: 'openai-completions' }, customModels: [MODEL],
      piAuth: { provider: 'custom-endpoint', credential: { type: 'api_key', key: 'wire-test-key' } },
      toolExecutionPolicy: 'app-sandbox', enableFileSandboxTools: false,
    })
    await waitForOutbound(m => m.type === 'ready')

    for (const step of steps) {
      if (step.setThinkingLevel) send({ type: 'set_thinking_level', level: step.setThinkingLevel })
      if (step.registerSessionTool) {
        send({
          type: 'register_tools', scope: 'session',
          tools: [{ name: 'wire_probe_tool', description: 'No-op probe tool so the effective session-tool set changes and the next prompt rebuilds the session.', inputSchema: { type: 'object', properties: {} } }],
        })
      }
      await prompt(step)
    }
  } finally {
    send({ type: 'shutdown' })
    await sleep(300)
    child.kill()
    await upstream.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
  return captured
}

const thinkingShape = (body: any) => ({
  thinking: body.thinking ?? null,
  reasoning_effort: body.reasoning_effort ?? null,
  enable_thinking: body.enable_thinking ?? null,
})

test('W1: set_thinking_level BEFORE the first prompt applies to the first session build (low on the wire, not init max)', async () => {
  const captured = await runScenario('max', [
    { setThinkingLevel: 'low', label: '1 first prompt after early set_thinking_level(low)' },
  ])
  const first = thinkingShape(captured.find(c => c.label.startsWith('1 first prompt'))!.body)
  // The early set (no session yet) must be recorded in initConfig so the
  // FIRST ensureSession() build carries it: deepseek family → thinking
  // enabled + reasoning_effort 'low'. The unfixed worker built from init max.
  expect(first).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'low', enable_thinking: null })
}, 90_000)

test('W2: a register_tools-triggered session rebuild keeps the live set level (medium stays on the wire)', async () => {
  const captured = await runScenario('max', [
    { label: '1 first prompt (init max)' },
    { setThinkingLevel: 'medium', registerSessionTool: true, label: '2 prompt after set(medium) + register_tools rebuild' },
  ])
  const byLabel = (needle: string) => captured.filter(c => c.label.startsWith(needle)).at(-1)!
  // Baseline: init max on the deepseek family → xhigh.
  expect(thinkingShape(byLabel('1 first prompt').body)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'xhigh', enable_thinking: null })
  // After the live set AND the rebuild forced by register_tools, the wire
  // must STAY medium — the rebuild re-creates the session from
  // initConfig.thinkingLevel, which the set must have updated.
  expect(thinkingShape(byLabel('2 prompt after set(medium)').body)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'medium', enable_thinking: null })
}, 90_000)
