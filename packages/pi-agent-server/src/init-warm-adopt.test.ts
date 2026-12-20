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
  })
})
