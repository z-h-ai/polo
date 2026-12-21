import { expect, test } from 'bun:test'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { processIdentityMatches } from '@polo-ai/shared/utils'

/** POO-407: parse the broker's per-request process-identity samples
 * (`[cli-managed] … ps queries {"pid":…,"phase":…,"psQueries":n}`). Counts and
 * pids only — the log line never carries argv, bodies or credentials. */
function psQuerySamples(diagnostics: string): Array<{ pid: number; phase: string; psQueries: number }> {
  const samples: Array<{ pid: number; phase: string; psQueries: number }> = []
  for (const line of diagnostics.split('\n')) {
    const match = line.match(/ps queries (\{.*\})\s*$/)
    if (!match) continue
    try {
      const parsed = JSON.parse(match[1]!) as { pid?: unknown; phase?: unknown; psQueries?: unknown }
      if (typeof parsed.pid === 'number' && typeof parsed.phase === 'string' && typeof parsed.psQueries === 'number')
        samples.push({ pid: parsed.pid, phase: parsed.phase, psQueries: parsed.psQueries })
    } catch { /* skip a malformed diagnostic line */ }
  }
  return samples
}

for (const trigger of ['cancel', 'owner-death', 'desktop-death', 'quit'] as const) test(`managed CLI cancels its actual server/worker on ${trigger}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'polo-managed-lifecycle-'))
  // POO-407: the fixture desktop runs with debug logging so its broker reports
  // the per-request process-identity query counts; the CLI child stays quiet.
  const desktop = Bun.spawn([process.execPath, resolve('apps/cli/src/__fixtures__/managed-desktop.ts'), root], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, POLO_AI_DEBUG: '1' } })
  let diagnostics = ''
  const diagnosticsDone = (async () => {
    const errorReader = desktop.stderr.getReader(), decoder = new TextDecoder()
    try { for (;;) { const { done, value } = await errorReader.read(); if (done) break; diagnostics += decoder.decode(value, { stream: true }) } } catch { /* keep whatever arrived */ }
  })()
  const reader = desktop.stdout.getReader()
  let buffer = ''
  const startupTimer = setTimeout(() => desktop.kill('SIGKILL'), 15000)
  let child: ReturnType<typeof Bun.spawn> | undefined
  try {
    while (!buffer.includes('\n')) {
      const { done, value } = await reader.read()
      if (done) { await diagnosticsDone; throw new Error(diagnostics || 'fixture desktop exited without a ready line') }
      buffer += new TextDecoder().decode(value)
    }
    clearTimeout(startupTimer)
    const fixture = JSON.parse(buffer.split('\n')[0]!)
    const state = async () => (await (await fetch(fixture.admin + '/fixture/state')).json()) as any
    const control = async (value: unknown) => (await (await fetch(fixture.admin + '/fixture/control', { method: 'POST', body: JSON.stringify(value) })).json()) as any
    await control({ hold: true })
    const spawned = Bun.spawn([process.execPath, resolve('apps/cli/src/index.ts'), 'exec', '--provider', 'polo', '--json', '-C', join(root, 'work'), 'Wait for lifecycle cancellation.'], { env: { ...process.env, HOME: root, POLO_AI_CONFIG_DIR: root, POLO_AI_RUNTIME_DISCOVERY_FILE: join(root, 'runtime/electron.json'), LLM_API_KEY: '', LLM_BASE_URL: '' }, stdout: 'pipe', stderr: 'pipe' })
    child = spawned
    const output = new Response(spawned.stdout).text(), error = new Response(spawned.stderr).text()
    for (let i = 0; i < 120 && (await state()).providerCalls === 0; i++) await new Promise(r => setTimeout(r, 50))
    expect((await state()).providerCalls).toBe(1)
    // POO-407 PPI-01: one held model request must cost at most 2 OS
    // birth-marker queries — it used to spawn `ps` once per `current()` (6×).
    for (let i = 0; i < 80 && !psQuerySamples(diagnostics).some(sample => sample.phase === 'admission'); i++) await new Promise(r => setTimeout(r, 25))
    const admissionSamples = psQuerySamples(diagnostics).filter(sample => sample.phase === 'admission')
    expect(admissionSamples.length).toBeGreaterThan(0)
    expect(admissionSamples.every(sample => sample.pid === desktop.pid)).toBe(true)
    expect(admissionSamples.every(sample => sample.psQueries <= 2)).toBe(true)
    const threads = await readdir(join(root, 'cli-sessions/global/executions'))
    const owner = JSON.parse(await readFile(join(root, 'cli-sessions/global/executions', threads[0]!, 'owner.json'), 'utf8'))
    expect(owner.cliPid).toBe(child.pid)
    if (trigger === 'cancel') child.kill('SIGTERM')
    if (trigger === 'owner-death') child.kill('SIGKILL')
    if (trigger === 'desktop-death') desktop.kill('SIGKILL')
    if (trigger === 'quit') expect(await control({ quit: true })).toEqual({ stopped: true })
    const deadline = setTimeout(() => child?.kill('SIGKILL'), 12000)
    const [code, stdout, stderr] = await Promise.all([child.exited, output, error])
    clearTimeout(deadline)
    expect(code).not.toBe(0)
    if (trigger !== 'owner-death') expect(stdout + stderr).not.toContain('turn.completed')
    for (let i = 0; i < 100 && processIdentityMatches(owner.serverPid, owner.serverProcessIdentity); i++) await new Promise(r => setTimeout(r, 50))
    expect(processIdentityMatches(owner.serverPid, owner.serverProcessIdentity)).toBe(false)
    if (trigger !== 'desktop-death') {
      for (let i = 0; i < 100 && (await state()).executions.length; i++) await new Promise(r => setTimeout(r, 50))
      expect((await state()).executions).toEqual([])
      expect((await state()).providerCalls).toBe(1)
      expect((await state()).secretsOnDisk).toEqual([])
    }
  } finally {
    clearTimeout(startupTimer)
    child?.kill('SIGTERM')
    desktop.kill('SIGTERM'); await desktop.exited
    await diagnosticsDone
    if (diagnostics.trim()) console.error(diagnostics)
    await rm(root, { recursive: true, force: true })
  }
}, 45000)
