/**
 * POO-639 D1 — pool REPLACE semantics on a REAL session-server worker
 * (same harness shape as managed-worker-boundary.test.ts / the
 * app-sandbox-boundary worker test):
 *
 *   register pool [A,B] → turn 1 sees mcp__linear__* AND mcp__gmail__*
 *   register pool [B]   → turn 2 still sees B but A is GONE (the old
 *                         merge-by-name registry kept A forever — ghost)
 *   register pool []    → turn 3 sees NO mcp__* tool at all (empty set
 *                         clears the scope — the last-source-disconnected
 *                         case the length gate in the main process used to
 *                         swallow before POO-639 D1)
 *
 * Tool-surface observation point: the LLM request body of each turn (the
 * recreated Pi session picks up the replaced registry before prompting).
 */
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const POOL_A = 'mcp__linear__list_issues'
const POOL_B = 'mcp__gmail__search'

test('POO-639 D1 real worker: pool replace [A,B]→[B]→[] shrinks the exposed tool surface each turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polo-pool-replace-'))
  const bodies: any[] = [], messages: any[] = []
  let calls = 0
  const provider = Bun.serve({ port: 0, async fetch(req) {
    const _body = await req.json() as any; bodies.push(_body); calls++
    const frame = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: `r-${calls}`, object: 'chat.completion.chunk', model: 'test-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    return new Response(frame({ role: 'assistant', content: 'DONE' }, null) + frame({}, 'stop') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  } })
  // Resolve the worker entry from THIS file's directory so the test runs
  // from any cwd (repo-root lanes and `cd packages/pi-agent-server` alike).
  const worker = Bun.spawn([process.execPath, resolve(import.meta.dir, 'session-server.ts')], { cwd: root, env: { ...process.env, HOME: root }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  const errors = new Response(worker.stderr).text()
  const send = (value: unknown) => worker.stdin.write(JSON.stringify(value) + '\n')
  const read = (async () => {
    const reader = worker.stdout.getReader(); let buffer = ''
    while (true) { const row = await reader.read(); if (row.done) break; buffer += new TextDecoder().decode(row.value); let index: number; while ((index = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); if (line) messages.push(JSON.parse(line)) } }
  })()
  const wait = async (predicate: () => boolean, label: string) => {
    const deadline = Date.now() + 30000
    while (!predicate() && Date.now() < deadline && worker.exitCode === null) await new Promise(r => setTimeout(r, 20))
    if (!predicate()) throw new Error(`Timed out waiting for: ${label}. Last messages: ${JSON.stringify(messages.slice(-6))}`)
  }
  const agentEnds = () => messages.filter(m => m.type === 'event' && m.event?.type === 'agent_end').length
  const exposedProxyTools = (turn: number) => {
    const names: string[] = bodies[turn]?.tools?.map((t: any) => t.function.name) ?? []
    return names.filter(n => n.startsWith('mcp__')).sort()
  }
  const prompt = () => {
    const turn = crypto.randomUUID()
    send({ type: 'prompt', id: turn, canonicalTurnId: turn, message: 'Reply with DONE only.', systemPrompt: 'Follow the test.' })
  }

  try {
    const init = { type: 'init', apiKey: 'fixture-pool-replace', model: 'test-model', cwd: root, thinkingLevel: 'off', workspaceRootPath: root, sessionId: 'pool-replace', sessionPath: join(root, 'session'), workingDirectory: root, plansFolderPath: root, baseUrl: `http://127.0.0.1:${provider.port}/v1`, customEndpoint: { api: 'openai-completions' }, customModels: ['test-model'], piAuth: { provider: 'openai', credential: { type: 'api_key', key: 'fixture-pool-replace' } } }
    send(init)
    await wait(() => messages.some(m => m.type === 'ready'), 'ready')

    // Turn 1: full pool set [A,B].
    send({
      type: 'register_tools', scope: 'pool', tools: [
        { name: POOL_A, description: 'issues', inputSchema: { type: 'object' } },
        { name: POOL_B, description: 'search', inputSchema: { type: 'object' } },
      ],
    })
    prompt()
    await wait(() => agentEnds() >= 1, 'turn 1 agent_end')
    expect(calls).toBe(1)
    expect(exposedProxyTools(0)).toEqual([POOL_B, POOL_A]) // sorted: gmail < linear

    // Turn 2: sender owns the domain — [A,B] → [B] must REMOVE A.
    send({ type: 'register_tools', scope: 'pool', tools: [{ name: POOL_B, description: 'search', inputSchema: { type: 'object' } }] })
    prompt()
    await wait(() => agentEnds() >= 2, 'turn 2 agent_end')
    expect(calls).toBe(2)
    expect(exposedProxyTools(1)).toEqual([POOL_B])

    // Turn 3: empty pool set clears the scope entirely.
    send({ type: 'register_tools', scope: 'pool', tools: [] })
    prompt()
    await wait(() => agentEnds() >= 3, 'turn 3 agent_end')
    expect(calls).toBe(3)
    expect(exposedProxyTools(2)).toEqual([])
  } finally {
    send({ type: 'shutdown' }); worker.stdin.end(); await worker.exited; await read; await errors
    provider.stop(true); await rm(root, { recursive: true, force: true })
  }
}, 90000)
