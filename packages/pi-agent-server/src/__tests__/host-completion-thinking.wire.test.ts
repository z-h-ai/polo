/**
 * POO-435 (review R4) wire regression: the `polo.ai.query` host-completion
 * worker must carry the EFFECTIVE thinking level (the same resolver rule as
 * app sessions: caller → backend policy → built-in default max) instead of
 * silently disabling thinking on reasoning families.
 *
 * Level resolution happens in the host MAIN process (runtime-coordinator);
 * the worker consumes the already-resolved level from the additive
 * `thinkingLevel` request field (review ruling: no per-call level parameter
 * in this card). A request WITHOUT the field — an old host — must keep the
 * pre-POO-435 wire behavior (deepseek: `thinking:{type:'disabled'}`).
 *
 * Runs the REAL `pi-agent-server --host-completion-v1` entry as a subprocess
 * against a loopback fake upstream only; throwaway HOME + POLO_AI_CONFIG_DIR;
 * no real model endpoint is contacted.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

const ENTRY = join(import.meta.dir, '..', 'index.ts')

const thinkingShape = (body: any) => ({
  thinking: body.thinking ?? null,
  reasoning_effort: body.reasoning_effort ?? null,
  enable_thinking: body.enable_thinking ?? null,
})

async function runHostCompletion(modelId: string, thinkingLevel?: string): Promise<{ exitCode: number; status: string; body: any }> {
  const captured: any[] = []
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const raw = await req.text()
      let body: any = {}
      try { body = JSON.parse(raw) } catch { body = {} }
      captured.push(body)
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

  const home = mkdtempSync(join(tmpdir(), 'poo435-host-home-'))
  const cfg = join(home, 'polo-config')
  mkdirSync(cfg, { recursive: true })

  // Loopback only: strip proxy env, pin NO_PROXY to the loopback upstream.
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/^(https?_proxy|all_proxy|no_proxy)$/i.test(k)) continue
    env[k] = v
  }
  Object.assign(env, { HOME: home, POLO_AI_CONFIG_DIR: cfg, NO_PROXY: '127.0.0.1,localhost' })

  const child = spawn(process.execPath, [ENTRY, '--host-completion-v1'], { env, cwd: home, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams
  let out = ''
  let err = ''
  child.stdout.on('data', d => { out += String(d) })
  child.stderr.on('data', d => { err += String(d) })
  const request: Record<string, unknown> = {
    type: 'host_completion', version: 1, parentValidation: 'sessionless-host-llm-executor.v1',
    requestId: 'r1', route: { kind: 'custom', provider: 'openai', api: 'openai-completions', baseUrl },
    model: modelId, prompt: 'hello', systemPrompt: 'You are a host-completion wire probe assistant.', responseFormat: 'text',
    maxOutputTokens: 256, timeoutMs: 60_000, credential: { type: 'api_key', value: 'wire-test-key' },
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  }
  child.stdin.end(JSON.stringify(request) + '\n')
  const exitCode: number = await new Promise(res => child.on('exit', res))
  await upstream.stop(true)
  rmSync(home, { recursive: true, force: true })

  expect(captured.length).toBe(1)
  const resultLine = out.split('\n').find(l => l.trim()) ?? ''
  let status = '(no result line)'
  try { status = (JSON.parse(resultLine) as { status?: string }).status ?? status } catch {
    throw new Error(`unparseable worker result line: ${resultLine.slice(0, 300)} stderr: ${err.slice(-500)}`)
  }
  return { exitCode, status, body: captured[0] }
}

test('host completion: deepseek family carries the effective level (enabled + xhigh)', async () => {
  const { exitCode, status, body } = await runHostCompletion('deepseek-flash', 'max')
  expect(exitCode).toBe(0)
  expect(status).toBe('completed')
  expect(thinkingShape(body)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'xhigh', enable_thinking: null })
}, 60_000)

test('host completion: glm family carries enable_thinking true', async () => {
  const { exitCode, status, body } = await runHostCompletion('glm-5.3-flash', 'max')
  expect(exitCode).toBe(0)
  expect(status).toBe('completed')
  expect(thinkingShape(body)).toEqual({ thinking: null, reasoning_effort: null, enable_thinking: true })
}, 60_000)

test('host completion: unknown family stays parameter-free (unchanged)', async () => {
  const { exitCode, status, body } = await runHostCompletion('some-unknown-model', 'max')
  expect(exitCode).toBe(0)
  expect(status).toBe('completed')
  expect(thinkingShape(body)).toEqual({ thinking: null, reasoning_effort: null, enable_thinking: null })
}, 60_000)

test('host completion: an explicit off disables thinking (deepseek disabled shape, glm false)', async () => {
  const deepseek = await runHostCompletion('deepseek-flash', 'off')
  expect(deepseek.status).toBe('completed')
  expect(thinkingShape(deepseek.body)).toEqual({ thinking: { type: 'disabled' }, reasoning_effort: null, enable_thinking: null })
  const glm = await runHostCompletion('glm-5.3-flash', 'off')
  expect(glm.status).toBe('completed')
  expect(thinkingShape(glm.body)).toEqual({ thinking: null, reasoning_effort: null, enable_thinking: false })
}, 90_000)

test('host completion: additive contract — a request WITHOUT thinkingLevel keeps the old wire behavior', async () => {
  // Old-host fallback: no reasoning option → pi-ai sends the disabled shape for
  // deepseek (this WAS the R4 bug for level-carrying requests; without the
  // field the worker must behave exactly as before, not invent a level).
  const deepseek = await runHostCompletion('deepseek-flash')
  expect(deepseek.status).toBe('completed')
  expect(thinkingShape(deepseek.body)).toEqual({ thinking: { type: 'disabled' }, reasoning_effort: null, enable_thinking: null })
  const unknown = await runHostCompletion('some-unknown-model')
  expect(unknown.status).toBe('completed')
  expect(thinkingShape(unknown.body)).toEqual({ thinking: null, reasoning_effort: null, enable_thinking: null })
}, 90_000)
