/**
 * POO-438: init on a WARM-ADOPTED subprocess must re-bind the session
 * directory and the working directory. A real subprocess runs the actual
 * pi-agent-server entry through a test-only wrapper that:
 *   - records every process.chdir call into a probe log (the interceptor
 *     bundle's stand-in for "the cwd was actually switched"), and
 *   - installs the interceptor-side session-dir bridge global, exactly the
 *     way packages/shared/src/unified-network-interceptor.ts installs it at
 *     preload time, recording calls into the same probe log.
 *
 * The init handshake then carries a DIFFERENT cwd and a real sessionPath; the
 * assertions pin that handleInit redirected BOTH — an adopted child that kept
 * its placeholder cwd / placeholder (absent) session dir would fail here.
 *
 * JSONL wiring follows init-ready-protocol.test.ts (real Bun subprocess over
 * stdin/stdout, run individually).
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const WRAPPER_ENTRY = join(import.meta.dir, '__tests__', 'fixtures', 'warm-adopt-wrapper.ts')

interface ProbeLines {
  chdirs: string[]
  sessionDirs: string[]
}

function readProbeLog(path: string): ProbeLines {
  if (!existsSync(path)) return { chdirs: [], sessionDirs: [] }
  const lines = readFileSync(path, 'utf-8').split('\n').filter(line => line.trim())
  return {
    chdirs: lines.flatMap(line => {
      const parsed = JSON.parse(line) as { chdir?: string }
      return parsed.chdir ? [parsed.chdir] : []
    }),
    sessionDirs: lines.flatMap(line => {
      const parsed = JSON.parse(line) as { sessionDir?: string }
      return parsed.sessionDir ? [parsed.sessionDir] : []
    }),
  }
}

async function initAndWaitForReady(spawnCwd: string, spawnSessionPath: string, probeLog: string): Promise<void> {
  const proc = Bun.spawn({
    cmd: [process.execPath, WRAPPER_ENTRY],
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, POLO_WARM_ADOPT_PROBE_LOG: probeLog },
  })
  // Drain stderr concurrently so a child crash is visible in the failure.
  const stderrText = new Promise<string>(resolve => {
    void new Response(proc.stderr).text().then(resolve)
  })

  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const nextMessage = async (): Promise<Record<string, unknown>> => {
    for (;;) {
      const newlineIndex = buffer.indexOf('\n')
      if (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim()
        buffer = buffer.slice(newlineIndex + 1)
        if (line) return JSON.parse(line) as Record<string, unknown>
        continue
      }
      const { value, done } = await reader.read()
      if (done) throw new Error(`subprocess stdout closed before ready. stderr: ${await stderrText}`)
      buffer += decoder.decode(value, { stream: true })
    }
  }

  try {
    proc.stdin.write(JSON.stringify({
      type: 'init',
      apiKey: '',
      model: '',
      cwd: spawnCwd,
      sessionPath: spawnSessionPath,
      sessionId: 'warm-adopt-unit',
      workspaceRootPath: spawnCwd,
      workingDirectory: spawnCwd,
    }) + '\n')
    await proc.stdin.flush()

    const ready = await Promise.race([
      nextMessage(),
      new Promise<never>((_, reject) => setTimeout(() => {
        void stderrText.then(text => reject(new Error(`init→ready timed out. stderr so far: ${text}`)))
      }, 30_000)),
    ])
    expect(ready.type).toBe('ready')
  } finally {
    proc.kill()
    try { await proc.stdin.end() } catch { /* already closed */ }
  }
}

/**
 * POO-438 (re-review must-fix 4): a failed chdir is FATAL for the child
 * (session-server handleInit: process.exit(1)) — the child must exit
 * non-zero and must never answer `ready` (which would strand a running
 * subprocess on the wrong working directory). Returns the raw exit code;
 * throws as soon as the child writes ANY stdout line (the mutant keeps
 * running and answers ready).
 */
async function initAndWaitForFatalExit(spawnCwd: string, probeLog: string): Promise<number> {
  const proc = Bun.spawn({
    cmd: [process.execPath, WRAPPER_ENTRY],
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, POLO_WARM_ADOPT_PROBE_LOG: probeLog },
  })
  // Line-oriented stdout reader: a surviving (mutant) child that answers
  // `ready` must fail the race IMMEDIATELY, not at stream EOF. The child is
  // killed in the finally below — never await its stderr here, it only
  // closes when the child does.
  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const firstStdoutLine = async (): Promise<{ kind: 'stdout'; text: string }> => {
    for (;;) {
      const newlineIndex = buffer.indexOf('\n')
      if (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim()
        buffer = buffer.slice(newlineIndex + 1)
        if (line) return { kind: 'stdout', text: line }
        continue
      }
      const { value, done } = await reader.read()
      if (done) return { kind: 'stdout', text: '' }
      buffer += decoder.decode(value, { stream: true })
    }
  }

  const exitOutcome = proc.exited.then(code => ({ kind: 'exit' as const, code }))

  try {
    proc.stdin.write(JSON.stringify({
      type: 'init',
      apiKey: '',
      model: '',
      cwd: spawnCwd,
      sessionPath: '',
      sessionId: 'warm-adopt-unit',
      workspaceRootPath: spawnCwd,
      workingDirectory: spawnCwd,
    }) + '\n')
    await proc.stdin.flush()

    const outcome = await Promise.race([exitOutcome, firstStdoutLine()])
    if (outcome.kind === 'stdout') {
      if (outcome.text.trim()) {
        // The child survived the failed chdir and answered on stdout — the
        // pinned "fatal for this child" behaviour is gone (the mutant).
        throw new Error(
          `child kept running after the failed chdir and wrote stdout (${JSON.stringify(outcome.text)}) — never exited`,
        )
      }
      // stdout closed with nothing written — the child is exiting; read its code.
      return (await exitOutcome).code
    }
    return outcome.code
  } finally {
    proc.kill()
    try { await proc.stdin.end() } catch { /* already closed */ }
  }
}

describe('POO-438: init re-binds an adopted subprocess to the real session', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'polo-warm-adopt-'))
  const probeLog = join(scratch, 'probe.jsonl')
  const adoptCwd = join(scratch, 'real-cwd')
  const adoptSessionPath = join(scratch, 'real-session')
  mkdirSync(adoptCwd, { recursive: true })
  mkdirSync(adoptSessionPath, { recursive: true })

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true })
  })

  // Real Bun subprocess starts are environment-sensitive: bun's default 5s
  // per-test budget is tighter than the harness's own internal 30s ready
  // race, so the per-test override (45s) must leave that internal bound
  // authoritative — a genuine wedge fails with its diagnostic, not a generic
  // bun timeout.
  it('init switches the subprocess cwd AND redirects the interceptor session dir', async () => {
    await initAndWaitForReady(adoptCwd, adoptSessionPath, probeLog)

    const probe = readProbeLog(probeLog)
    // The child started in the test runner's cwd (the placeholder) and the
    // init handshake moved it to the session's real cwd…
    expect(probe.chdirs).toContain(adoptCwd)
    // …and the bridge installed by the interceptor bundle received the real
    // session directory (the warm child had none — POLO_AI_SESSION_DIR is
    // deliberately absent from the prewarm env).
    expect(probe.sessionDirs).toEqual([adoptSessionPath])
  }, 45_000)

  // POO-438 (re-review must-fix 4): a failed chdir is a HANDSHAKE FAILURE —
  // the child exits non-zero and never answers `ready`, so the parent's
  // handshake rejects and kills this child instead of continuing on the
  // wrong working directory.
  it('init with a NON-EXISTENT cwd exits the child non-zero and never sends ready', async () => {
    const fatalProbe = join(scratch, 'probe-chdir-fatal.jsonl')
    const vanishedCwd = join(scratch, 'vanished-cwd')
    // Deliberately NOT created — the init chdir must fail with ENOENT.
    expect(existsSync(vanishedCwd)).toBe(false)

    const exitCode = await initAndWaitForFatalExit(vanishedCwd, fatalProbe)
    // Fatal: a non-zero exit (the child never survives the failed chdir).
    expect(exitCode).not.toBe(0)
    // And the session-dir bridge never ran either — no init side effects
    // after the failure point (the probe stays empty apart from the chdir
    // attempt itself, which the wrapper logs BEFORE the call throws).
    const probe = readProbeLog(fatalProbe)
    expect(probe.sessionDirs).toEqual([])
  }, 45_000)
})
