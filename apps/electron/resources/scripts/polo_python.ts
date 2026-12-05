#!/usr/bin/env bun
// POO-286: bundled Python 3.12 runtime for Skills (`polo-python` wrapper command).
//
// Both wrapper scripts (`resources/bin/polo-python`, `resources/bin/polo-python.cmd`)
// forward here and nothing else: every mirror/env/timeout decision lives in this file.
//
// Subcommand contract:
//   polo-python check                 Run `uv run --quiet --python 3.12 python_check.py`.
//                                     stdout is always exactly one JSON line
//                                     {"ok":bool,"reason":str|null,"python":str|null,"pillow":str|null};
//                                     exit code is 0 (ready) or 1 (not ready).
//   polo-python run <script> [args]   Equivalent to `uv run --python 3.12 <script> [args]`.
//                                     Inherits stdio, cwd and exit code; no timeout.

import { existsSync } from 'fs'
import { join } from 'path'

export const POLO_PYTHON_VERSION = '3.12'

/**
 * Mirror configuration applied to `polo-python` child processes only.
 * Each entry can be overridden via its `overrideVar`; the `default` is used otherwise.
 * User shells and user-installed uv/Python setups are never modified.
 */
export const POLO_PYTHON_MIRRORS = {
  uvPythonInstallMirror: {
    envVar: 'UV_PYTHON_INSTALL_MIRROR',
    overrideVar: 'POLO_AI_UV_PYTHON_INSTALL_MIRROR',
    default: 'https://registry.npmmirror.com/-/binary/python-build-standalone',
  },
  uvDefaultIndex: {
    envVar: 'UV_DEFAULT_INDEX',
    overrideVar: 'POLO_AI_UV_DEFAULT_INDEX',
    default: 'https://mirrors.aliyun.com/pypi/simple/',
  },
} as const

/** Fixed: uv must not write `python3.12` shims into `~/.local/bin` (uv >= 0.10). */
const POLO_PYTHON_INSTALL_BIN = '0'

/**
 * Inherited uv index/mirror variables that could conflict with (or bypass) the
 * bundled mirrors above. They are removed from the child env before the bundled
 * values are applied. Note the mirrors' own `envVar`s are in this list on
 * purpose: the child must see the bundled value, not a shell-exported one.
 */
export const STRIPPED_UV_ENV_VARS = [
  'UV_INDEX_URL',
  'UV_EXTRA_INDEX_URL',
  'UV_INDEX',
  'UV_NO_INDEX',
  'UV_PYTHON_INSTALL_MIRROR',
  'UV_DEFAULT_INDEX',
] as const

/** Default readiness-probe timeout; `POLO_AI_PYTHON_CHECK_TIMEOUT_MS` overrides. */
export const POLO_PYTHON_CHECK_TIMEOUT_MS = 180_000
export const POLO_PYTHON_CHECK_MIN_TIMEOUT_MS = 5_000
export const POLO_PYTHON_CHECK_MAX_TIMEOUT_MS = 15 * 60_000

/**
 * Grace period between the timeout SIGTERM and the SIGKILL escalation
 * (review P3): uv gets a moment to flush and exit on its own before it is
 * forced.
 */
const POLO_PYTHON_KILL_GRACE_MS = 3_000

export type PoloPythonCommand =
  | { command: 'check' }
  | { command: 'run'; script: string; scriptArgs: string[] }

export function parsePoloPythonArgs(argv: string[]): PoloPythonCommand | null {
  const [subcommand, ...rest] = argv
  if (subcommand === 'check' && rest.length === 0) return { command: 'check' }
  if (subcommand === 'run' && rest.length > 0) {
    return { command: 'run', script: rest[0]!, scriptArgs: rest.slice(1) }
  }
  return null
}

export function buildPoloPythonEnv(
  base: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {}
  // Windows environment variable names are case-insensitive: a shell-exported
  // `uv_index_url` would defeat the exact-case strip below (review P3).
  const stripLowercased = platform === 'win32'
    ? new Set(STRIPPED_UV_ENV_VARS.map(name => name.toLowerCase()))
    : null
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== 'string') continue
    if (stripLowercased?.has(key.toLowerCase())) continue
    env[key] = value
  }
  for (const key of STRIPPED_UV_ENV_VARS) {
    delete env[key]
  }
  for (const mirror of Object.values(POLO_PYTHON_MIRRORS)) {
    const override = base[mirror.overrideVar]?.trim()
    env[mirror.envVar] = override || mirror.default
  }
  env.UV_PYTHON_INSTALL_BIN = POLO_PYTHON_INSTALL_BIN
  return env
}

export function resolveCheckTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.POLO_AI_PYTHON_CHECK_TIMEOUT_MS
  if (!raw) return POLO_PYTHON_CHECK_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return POLO_PYTHON_CHECK_TIMEOUT_MS
  return Math.min(
    Math.max(Math.round(parsed), POLO_PYTHON_CHECK_MIN_TIMEOUT_MS),
    POLO_PYTHON_CHECK_MAX_TIMEOUT_MS,
  )
}

function uvExecutableName(): string {
  return process.platform === 'win32' ? 'uv.exe' : 'uv'
}

/**
 * Resolution order mirrors src/main/index.ts: POLO_AI_UV first, then the
 * platform-bundled binary next to this script, then bare `uv` on PATH.
 * A configured-but-missing path is returned as-is; the spawn failure surfaces
 * as a `uv_missing` reason instead of silently falling back.
 */
export function resolveUvBinary(env: Record<string, string | undefined> = process.env): string {
  const configured = env.POLO_AI_UV?.trim()
  if (configured) return configured
  const bundled = join(import.meta.dir, '..', 'bin', `${process.platform}-${process.arch}`, uvExecutableName())
  if (existsSync(bundled)) return bundled
  return 'uv'
}

export type PythonCheckJson = {
  ok: boolean
  reason: string | null
  python: string | null
  pillow: string | null
}

/** Accepts only the exact contract shape: ok:boolean, reason/python/pillow: string|null. */
export function coercePythonCheckJson(raw: unknown): PythonCheckJson | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (typeof record.ok !== 'boolean') return null
  const payload: PythonCheckJson = { ok: record.ok, reason: null, python: null, pillow: null }
  for (const key of ['reason', 'python', 'pillow'] as const) {
    const value = record[key]
    if (value !== null && typeof value !== 'string') return null
    payload[key] = value
  }
  return payload
}

function failLine(reason: string): string {
  return JSON.stringify({ ok: false, reason, python: null, pillow: null })
}

function lastNonEmptyLine(text: string): string | null {
  const lines = text.split('\n').map(line => line.trim()).filter(line => line.length > 0)
  return lines.length > 0 ? lines[lines.length - 1]! : null
}

function tail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-max)}` : text
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface RunPythonCheckOptions {
  uv: string
  script: string
  env: Record<string, string | undefined>
  timeoutMs: number
}

export interface PythonCheckOutcome {
  /** The single JSON line to print on stdout. */
  line: string
  ok: boolean
  /** Human-readable context for stderr; undefined on a clean pass. */
  detail?: string
  exitCode: number
}

function spawnCheckProcess(
  uv: string,
  script: string,
  env: Record<string, string | undefined>,
) {
  return Bun.spawn([uv, 'run', '--quiet', '--python', POLO_PYTHON_VERSION, script], {
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

/**
 * Runs the readiness probe and turns every outcome (pass, uv failure, timeout,
 * missing uv, malformed output) into exactly one stdout JSON line.
 */
export async function runPythonCheck(options: RunPythonCheckOptions): Promise<PythonCheckOutcome> {
  const { uv, script, env, timeoutMs } = options

  let proc: ReturnType<typeof spawnCheckProcess>
  try {
    proc = spawnCheckProcess(uv, script, env)
  } catch (error) {
    return {
      line: failLine('uv_missing'),
      ok: false,
      detail: `uv_missing: ${uv}: ${errorMessage(error)}`,
      exitCode: 1,
    }
  }

  let timedOut = false
  let exitTimer: ReturnType<typeof setTimeout> | undefined
  const stdoutText = new Response(proc.stdout).text()
  const stderrText = new Response(proc.stderr).text()
  // Wait for exit only up to the deadline. On timeout: SIGTERM first, SIGKILL
  // after a grace period, and NEVER wait for the pipes — a uv that ignores
  // SIGTERM could hold them open far past any bounded time (review P3).
  const rawExitCode = await Promise.race([
    proc.exited,
    new Promise<undefined>(resolve => {
      exitTimer = setTimeout(() => {
        timedOut = true
        try {
          proc.kill()
        } catch {
          // Already exited.
        }
        setTimeout(() => {
          try {
            proc.kill('SIGKILL')
          } catch {
            // Already exited.
          }
        }, POLO_PYTHON_KILL_GRACE_MS)
        resolve(undefined)
      }, timeoutMs)
    }),
  ])
  clearTimeout(exitTimer)
  const exitCode = typeof rawExitCode === 'number' ? rawExitCode : 1
  const stdout = timedOut ? '' : await stdoutText
  const stderr = timedOut ? '' : await stderrText
  const stderrTail = stderr.trim() ? tail(stderr.trim(), 800) : ''

  if (timedOut) {
    return {
      line: failLine('timeout'),
      ok: false,
      detail: `timeout: no exit within ${timeoutMs}ms${stderrTail ? `; stderr: ${stderrTail}` : ''}`,
      exitCode: 1,
    }
  }

  const lastLine = lastNonEmptyLine(stdout)
  if (lastLine) {
    try {
      const payload = coercePythonCheckJson(JSON.parse(lastLine))
      if (payload) {
        return {
          line: JSON.stringify(payload),
          ok: payload.ok,
          detail: payload.ok ? undefined : (payload.reason ?? 'check_failed'),
          exitCode: payload.ok ? 0 : 1,
        }
      }
    } catch {
      // Fall through to exit-code-based synthesis.
    }
  }

  if (exitCode !== 0) {
    return {
      line: failLine('uv_failed'),
      ok: false,
      detail: `uv_failed: exit ${exitCode}${stderrTail ? `; stderr: ${stderrTail}` : ''}`,
      exitCode: 1,
    }
  }

  return {
    line: failLine('invalid_output'),
    ok: false,
    detail: `invalid_output: last stdout line was not the expected JSON${stdout.trim() ? `; got: ${tail(stdout.trim(), 300)}` : ''}`,
    exitCode: 1,
  }
}

const USAGE = `Usage:
  polo-python check                 Verify the bundled Python ${POLO_PYTHON_VERSION} + Pillow runtime (prints one JSON line; exit 0 = ready, 1 = not ready)
  polo-python run <script> [args]   Run a Python script on the bundled Python ${POLO_PYTHON_VERSION} (equivalent to \`uv run --python ${POLO_PYTHON_VERSION} <script>\`)
`

function spawnRunProcess(
  uv: string,
  script: string,
  scriptArgs: string[],
  env: Record<string, string | undefined>,
) {
  return Bun.spawn([uv, 'run', '--python', POLO_PYTHON_VERSION, script, ...scriptArgs], {
    env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })
}

export async function main(argv: string[]): Promise<number> {
  const first = argv[0]
  if (first === '--help' || first === '-h' || first === 'help') {
    process.stdout.write(USAGE)
    return 0
  }

  const parsed = parsePoloPythonArgs(argv)
  if (!parsed) {
    process.stderr.write(USAGE)
    return 2
  }

  const env = buildPoloPythonEnv(process.env)
  const uv = resolveUvBinary(process.env)

  if (parsed.command === 'run') {
    let proc: ReturnType<typeof spawnRunProcess>
    try {
      proc = spawnRunProcess(uv, parsed.script, parsed.scriptArgs, env)
    } catch (error) {
      process.stderr.write(`polo-python: uv_missing: ${uv}: ${errorMessage(error)}\n`)
      return 1
    }
    const exitCode = await proc.exited
    return typeof exitCode === 'number' ? exitCode : 1
  }

  const outcome = await runPythonCheck({
    uv,
    script: join(import.meta.dir, 'python_check.py'),
    env,
    timeoutMs: resolveCheckTimeoutMs(process.env),
  })
  process.stdout.write(`${outcome.line}\n`)
  if (outcome.detail) {
    process.stderr.write(`polo-python: ${outcome.detail}\n`)
  }
  return outcome.exitCode
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)))
}
