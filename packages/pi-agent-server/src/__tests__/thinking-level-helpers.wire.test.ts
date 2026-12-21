/**
 * POO-435 (review R5) wire regression: the worker-side HELPER calls must be
 * pinned to thinking OFF — the ephemeral queryLlm / mini-completion sessions
 * (session-server.ts passes THINKING_TO_PI[HELPER_THINKING_LEVEL] into the
 * ephemeral session options). Removing that pin must turn this red: with the
 * built-in default now 'max', an unpinned helper session would silently start
 * THINKING at xhigh on reasoning families.
 *
 * Compaction (the fourth helper pin) has its own wire test:
 * thinking-level-compaction.wire.test.ts.
 *
 * Runs the REAL `session-server.ts` subprocess against a loopback fake
 * upstream only; throwaway HOME + POLO_AI_CONFIG_DIR; no real model endpoint.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

const SERVER = join(import.meta.dir, '..', 'session-server.ts')

type Outbound = Record<string, any>
type Captured = { label: string; body: any }

const uuid = (n: number) => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000'

const thinkingShape = (body: any) => ({
  thinking: body.thinking ?? null,
  reasoning_effort: body.reasoning_effort ?? null,
  enable_thinking: body.enable_thinking ?? null,
})

test('helper calls (mini_completion, llm_query) go out thinking-off even at session level max', async () => {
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
      const chunk = (delta: unknown, finish: string | null, usage?: unknown) =>
        `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model, ...(usage ? { usage } : {}), choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      if (body.stream === true) {
        return new Response(
          chunk({ role: 'assistant', content: 'ok' }, null)
            + chunk({}, 'stop', { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 })
            + 'data: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } },
        )
      }
      return new Response(
        JSON.stringify({ id: 'c1', object: 'chat.completion', created: 1, model, choices: [{ index: 0, message: { role: 'assistant', content: 'helper ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
  })
  const baseUrl = `http://127.0.0.1:${upstream.port}/v1`

  const home = mkdtempSync(join(tmpdir(), 'poo435-helper-home-'))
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
    throw new Error(`timeout; outbound: ${outbound.map(o => o.type + (o.event ? ':' + o.event.type : '')).join(',')}\nstderr tail:\n${stderr.join('').slice(-2500)}`)
  }

  try {
    send({
      type: 'init', apiKey: 'wire-test-key', model: 'deepseek-flash', cwd, thinkingLevel: 'max', workspaceRootPath: home,
      sessionId: uuid(1), sessionPath, workingDirectory: cwd, plansFolderPath: cwd, miniModel: 'deepseek-flash',
      baseUrl, customEndpoint: { api: 'openai-completions' }, customModels: ['deepseek-flash'],
      piAuth: { provider: 'custom-endpoint', credential: { type: 'api_key', key: 'wire-test-key' } },
      toolExecutionPolicy: 'app-sandbox', enableFileSandboxTools: false,
    })
    await waitFor(m => m.type === 'ready')

    // One normal turn so the session is warm (helpers run beside it at level max).
    label.current = 'normal-prompt'
    send({ type: 'prompt', id: 'p1', canonicalTurnId: uuid(2), message: 'hello', systemPrompt: 'You are a helper wire probe assistant.' })
    await waitFor(m => m.type === 'event' && m.event?.type === 'agent_end')

    label.current = 'helper:mini_completion'
    send({ type: 'mini_completion', id: 'mini1', prompt: 'Say ok' })
    await waitFor(m => m.type === 'mini_completion_result')

    label.current = 'helper:llm_query'
    send({ type: 'llm_query', id: 'lq1', request: { prompt: 'Say ok' } })
    await waitFor(m => m.type === 'llm_query_result')
  } finally {
    send({ type: 'shutdown' })
    await sleep(300)
    child.kill()
    await upstream.stop(true)
    rmSync(home, { recursive: true, force: true })
  }

  // The session's own request thinks at max…
  const normal = captured.filter(c => c.label === 'normal-prompt').at(-1)!
  expect(thinkingShape(normal.body)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'xhigh', enable_thinking: null })
  // …while BOTH helper calls are pinned off: disabled shape, no reasoning_effort.
  const mini = captured.filter(c => c.label === 'helper:mini_completion').at(-1)
  expect(mini, 'mini_completion request captured').toBeDefined()
  expect(thinkingShape(mini!.body)).toEqual({ thinking: { type: 'disabled' }, reasoning_effort: null, enable_thinking: null })
  const lq = captured.filter(c => c.label === 'helper:llm_query').at(-1)
  expect(lq, 'llm_query request captured').toBeDefined()
  expect(thinkingShape(lq!.body)).toEqual({ thinking: { type: 'disabled' }, reasoning_effort: null, enable_thinking: null })
}, 120_000)
