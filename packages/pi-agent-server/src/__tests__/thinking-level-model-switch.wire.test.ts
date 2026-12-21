/**
 * POO-435 (review R2) wire regression: the session worker must REPLAY the most
 * recent Polo-resolved thinking level after every model switch — pi's
 * `AgentSession.setModel` re-derives the level from the model being REPLACED
 * and falls back to pi's settings default (`medium`) when that model does not
 * support thinking, so a switch from an unknown family onto a deepseek-family
 * model used to send `reasoning_effort: "medium"` while Polo still believed
 * max.
 *
 * Scenarios (ported from the re-review probes, /tmp/poo435-probe/probe-switch.ts):
 * - S1: init on an unknown-family model at Polo max, `set_model` onto a
 *   deepseek-family model with NO set_thinking_level → the next request must
 *   carry `thinking: { type: 'enabled' }` + `reasoning_effort: 'xhigh'`
 *   (THINKING_TO_PI.max), i.e. the wire agrees with the unchanged Polo record.
 * - S2 (control): the same switch followed by an explicit
 *   `set_thinking_level(high)` must carry high — the replay always uses the
 *   LAST Polo level, so it must not clobber an explicit level change.
 * - S4: the SAME model id whose family changes in place via
 *   `update_runtime_config` (unknown → deepseek, review L1 scenario) must also
 *   carry xhigh.
 * - glm control: after switching onto a glm-family model the wire carries
 *   `enable_thinking: true` (the glm family's maximum).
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
import { THINKING_TO_PI } from '../../../shared/src/agent/backend/pi/constants.ts'
import type { ThinkingLevel } from '../../../shared/src/agent/thinking-levels.ts'

const SERVER = join(import.meta.dir, '..', 'session-server.ts')

type Outbound = Record<string, any>
type Captured = { label: string; body: any }

const uuid = (n: number) => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000'

interface SwitchStep {
  setModel?: string
  updateRuntime?: { model: string; customModels: Array<{ id: string; thinkingFamily?: string }> }
  setThinkingLevel?: ThinkingLevel
  /** Wire assertion target: the model id the prompt request must carry. */
  promptModel: string
  label: string
}

async function runScenario(models: string[], initLevel: ThinkingLevel, steps: SwitchStep[]): Promise<Captured[]> {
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
      return new Response(
        chunk({ role: 'assistant', content: 'ok' }, null)
          + chunk({}, 'stop', { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 })
          + 'data: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } },
      )
    },
  })
  const baseUrl = `http://127.0.0.1:${upstream.port}/v1`

  const home = mkdtempSync(join(tmpdir(), 'poo435-switch-home-'))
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
  const prompt = async (step: SwitchStep) => {
    label.current = step.label
    const id = `p${turn}`
    send({ type: 'prompt', id, canonicalTurnId: uuid(turn++), message: 'hello', systemPrompt: 'You are a wire regression probe assistant.' })
    await waitForOutbound(m => m.type === 'event' && m.event?.type === 'agent_end')
    const hit = captured.find(c => c.label === step.label && c.body?.model === step.promptModel)
    if (!hit) {
      throw new Error(`no upstream request for "${step.label}" with model ${step.promptModel}; captured: ${JSON.stringify(captured.map(c => ({ label: c.label, model: c.body?.model })))}`)
    }
  }

  try {
    send({
      type: 'init', apiKey: 'wire-test-key', model: models[0], cwd, thinkingLevel: initLevel, workspaceRootPath: home,
      sessionId: uuid(1), sessionPath, workingDirectory: cwd, plansFolderPath: cwd, miniModel: models[0],
      baseUrl, customEndpoint: { api: 'openai-completions' }, customModels: models,
      piAuth: { provider: 'custom-endpoint', credential: { type: 'api_key', key: 'wire-test-key' } },
      toolExecutionPolicy: 'app-sandbox', enableFileSandboxTools: false,
    })
    await waitForOutbound(m => m.type === 'ready')

    for (const step of steps) {
      if (step.setModel) send({ type: 'set_model', model: step.setModel })
      if (step.updateRuntime) {
        const id = 'urt' + turn
        send({ type: 'update_runtime_config', id, model: step.updateRuntime.model, baseUrl, customEndpoint: { api: 'openai-completions' }, customModels: step.updateRuntime.customModels })
        await waitForOutbound(m => m.type === 'update_runtime_config_result' && m.id === id, 15_000)
      }
      if (step.setThinkingLevel) send({ type: 'set_thinking_level', level: step.setThinkingLevel })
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

test('S1: set_model unknown -> deepseek family keeps the Polo level (xhigh on the wire, no medium downgrade)', async () => {
  const captured = await runScenario(['some-unknown-model', 'deepseek-flash'], 'max', [
    { promptModel: 'some-unknown-model', label: '1 on unknown family (init max)' },
    { setModel: 'deepseek-flash', promptModel: 'deepseek-flash', label: '2 after set_model deepseek-flash' },
    { setModel: 'some-unknown-model', promptModel: 'some-unknown-model', label: '3 after set_model back to unknown' },
    { setModel: 'deepseek-flash', promptModel: 'deepseek-flash', label: '4 after set_model deepseek-flash again' },
  ])
  const byLabel = (needle: string) => captured.filter(c => c.label.startsWith(needle)).at(-1)!

  // Before the switch: the unknown family sends no thinking parameters.
  expect(thinkingShape(byLabel('1 on unknown').body)).toEqual({ thinking: null, reasoning_effort: null, enable_thinking: null })
  // After the switch: deepseek family carries the FULL Polo level — thinking
  // enabled and reasoning_effort 'xhigh' (= THINKING_TO_PI['max']); the old
  // behavior leaked pi's settings default ("medium") here.
  const afterSwitch = thinkingShape(byLabel('2 after set_model').body)
  expect(afterSwitch).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'xhigh', enable_thinking: null })
  // The wire agrees with the unchanged Polo record: Polo never sent
  // set_thinking_level, so the effort must equal THINKING_TO_PI[init max].
  expect(afterSwitch.reasoning_effort).toBe(THINKING_TO_PI['max'])
  // Switching back and forth must not regress.
  expect(thinkingShape(byLabel('3 after set_model back').body)).toEqual({ thinking: null, reasoning_effort: null, enable_thinking: null })
  expect(thinkingShape(byLabel('4 after set_model deepseek-flash again').body)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'xhigh', enable_thinking: null })
}, 90_000)

test('S2 control: set_model followed by an explicit set_thinking_level still reaches the wire', async () => {
  const captured = await runScenario(['some-unknown-model', 'deepseek-flash'], 'max', [
    { promptModel: 'some-unknown-model', label: '1 on unknown family (init max)' },
    { setModel: 'deepseek-flash', setThinkingLevel: 'high', promptModel: 'deepseek-flash', label: '2 after set_model + set_thinking_level(high)' },
  ])
  const after = thinkingShape(captured.filter(c => c.label.startsWith('2 after')).at(-1)!.body)
  expect(after).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'high', enable_thinking: null })
}, 90_000)

test('S4: in-place update_runtime_config family change unknown -> deepseek keeps the Polo level (xhigh)', async () => {
  const captured = await runScenario(['alias-model'], 'max', [
    { promptModel: 'alias-model', label: '1 on alias-model (no family, init max)' },
    { updateRuntime: { model: 'alias-model', customModels: [{ id: 'alias-model', thinkingFamily: 'deepseek' }] }, promptModel: 'alias-model', label: '2 after in-place family change to deepseek' },
    // Control: an explicit set_thinking_level still applies after the refresh.
    { updateRuntime: { model: 'alias-model', customModels: [{ id: 'alias-model', thinkingFamily: 'deepseek' }] }, setThinkingLevel: 'high', promptModel: 'alias-model', label: '3 control: explicit high after refresh' },
  ])
  const byLabel = (needle: string) => captured.filter(c => c.label.startsWith(needle)).at(-1)!
  expect(thinkingShape(byLabel('1 on alias-model').body)).toEqual({ thinking: null, reasoning_effort: null, enable_thinking: null })
  expect(thinkingShape(byLabel('2 after in-place').body)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'xhigh', enable_thinking: null })
  expect(thinkingShape(byLabel('3 control').body)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'high', enable_thinking: null })
}, 90_000)

test('glm control: set_model onto a glm family carries enable_thinking true', async () => {
  const captured = await runScenario(['some-unknown-model', 'glm-5.3-flash'], 'max', [
    { promptModel: 'some-unknown-model', label: '1 on unknown family (init max)' },
    { setModel: 'glm-5.3-flash', promptModel: 'glm-5.3-flash', label: '2 after set_model glm' },
  ])
  const byLabel = (needle: string) => captured.filter(c => c.label.startsWith(needle)).at(-1)!
  expect(thinkingShape(byLabel('1 on unknown').body)).toEqual({ thinking: null, reasoning_effort: null, enable_thinking: null })
  expect(thinkingShape(byLabel('2 after set_model glm').body)).toEqual({ thinking: null, reasoning_effort: null, enable_thinking: true })
}, 90_000)
