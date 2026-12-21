/**
 * POO-450 (U4): process wrapper around `apps/electron/resources/scripts/
 * office_edit_at.py` — stdin JSON `{ file, edits, outPath }`, stdout JSON
 * `{ changes, notDone }`, 120s timeout, 100MB input cap.
 *
 * Runtime resolution follows the SAME three-tier chain as
 * `session-tools-core/src/runtime/resolve-script-runtime.ts` (the dispatch's
 * reference; server-core cannot import it — session-tools-core only exports
 * `.` and `./runtime/sandbox-env`, and adding that export/dependency is out
 * of this unit's scope):
 *   1. `POLO_AI_UV` env override (absolute/bundled-validated when packaged)
 *   2. bundled `resources/bin/<platform>/uv`
 *   3. PATH `uv` — dev builds only
 * No uv in packaged mode (or the env override failing validation) throws →
 * the caller maps that to `failed/engine-unavailable` (U0(d) spike).
 *
 * The engine NEVER writes the source file: the TS side picks the outPath (a
 * temp file next to the source), verifies the artifact's zip integrity, and
 * hands the bytes to the write pipeline (apply-edits.ts).
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CONFIG_DIR } from '@polo-ai/shared/config'

/** One edit, as the renderer/schema defines it (validated upstream). */
export interface OfficeEngineEdit {
  anchor: Record<string, unknown>
  find?: string
  set: Record<string, unknown>
  point?: string
  max?: number
}

/** Engine record before TS-side finalization (id/point/truncation). */
export interface RawOfficeChange {
  _editIndex: number
  anchor: Record<string, unknown>
  before: string
  after: string
  op: 'replace-text' | 'set-style' | 'set-value'
  locate: Record<string, unknown>
  styleBefore?: Record<string, unknown>
  styleAfter?: Record<string, unknown>
  /** POO-450 review P2: the ORIGINAL cell value with its JSON type — the
   * undo inverse needs the number/boolean, not the display string. */
  valueBefore?: string | number | boolean
}

export interface RawOfficeNotDone {
  _editIndex: number
  reason: 'anchor_not_found' | 'anchor_ambiguous' | 'unsupported' | 'formula_cell' | 'too_many_matches'
  detail?: string
}

export interface OfficeEngineOutcome {
  changes: RawOfficeChange[]
  notDone: RawOfficeNotDone[]
}

export type OfficeEngineFailure =
  | { reason: 'engine-unavailable'; detail?: string }
  | { reason: 'engine-timeout'; detail?: string }
  | { reason: 'engine-error'; detail?: string }
  | { reason: 'too-large'; detail?: string }

export type OfficeEngineResult =
  | { ok: true; outcome: OfficeEngineOutcome }
  | { ok: false; failure: OfficeEngineFailure }

export const OFFICE_ENGINE_LIMITS = {
  /** Office files above this are refused before the engine starts. */
  fileCapBytes: 100 * 1024 * 1024,
  /** Engine wall clock. */
  timeoutMs: 120_000,
  /** Engine stdout cap (records only, never file bytes). */
  stdoutCapBytes: 8 * 1024 * 1024,
} as const

interface ResolvedPythonRuntime {
  command: string
  argsPrefix: string[]
}

/** Port of resolve-script-runtime.ts's python3 branch (see header). */
export function resolvePythonRuntime(ctx?: { isPackaged?: boolean; resourcesBasePath?: string; appRootPath?: string }): ResolvedPythonRuntime {
  const isPackaged = ctx?.isPackaged ?? (process.env.POLO_AI_IS_PACKAGED === '1' || process.env.POLO_AI_IS_PACKAGED === 'true')

  const validatePackaged = (command: string): string => {
    const hasSeparator = command.includes('/') || command.includes('\\')
    if (!isAbsolute(command) && !hasSeparator) {
      throw new Error(`Python/uv runtime from env is not an absolute/bundled path (${command}).`)
    }
    const resolved = resolve(command)
    if (!existsSync(resolved)) {
      throw new Error(`Python/uv runtime from env does not exist: ${resolved}.`)
    }
    return resolved
  }

  const fromEnv = process.env.POLO_AI_UV
  if (fromEnv) {
    return { command: isPackaged ? validatePackaged(fromEnv) : fromEnv, argsPrefix: ['run', '--python', '3.12'] }
  }

  const bundled = resolveBundledUv(ctx)
  if (bundled) return { command: bundled, argsPrefix: ['run', '--python', '3.12'] }

  if (!isPackaged) {
    const onPath = resolveBinaryOnPath('uv')
    if (onPath) return { command: onPath, argsPrefix: ['run', '--python', '3.12'] }
  }

  throw new Error(
    isPackaged
      ? 'Python runtime unavailable in packaged app: uv was not found in env or bundled resources.'
      : 'Python runtime unavailable: uv was not found. Configure POLO_AI_UV or install uv on PATH.',
  )
}

function isAbsolute(p: string): boolean {
  return p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p)
}

function resolveBinaryOnPath(binary: string): string | null {
  const checker = process.platform === 'win32' ? 'where' : 'which'
  const result = spawnSync(checker, [binary], { encoding: 'utf8' })
  if (result.status !== 0) return null
  return (
    result.stdout
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? null
  )
}

function resolveBundledUv(ctx?: { resourcesBasePath?: string; appRootPath?: string }): string | null {
  const platformDir = `${process.platform}-${process.arch}`
  const binary = process.platform === 'win32' ? 'uv.exe' : 'uv'
  const candidates: string[] = []
  const resourcesBase = ctx?.resourcesBasePath ?? process.env.POLO_AI_RESOURCES_BASE
  const appRoot = ctx?.appRootPath ?? process.env.POLO_AI_APP_ROOT
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resourcesBase) candidates.push(join(resolve(resourcesBase), 'resources', 'bin', platformDir, binary))
  if (appRoot) candidates.push(join(resolve(appRoot), 'resources', 'bin', platformDir, binary))
  if (resourcesPath) candidates.push(join(resourcesPath, 'app', 'resources', 'bin', platformDir, binary))
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

/** Locate office_edit_at.py: explicit path > POLO_AI_SCRIPTS > walk up from cwd. */
export function resolveEngineScript(explicit?: string): string | null {
  const name = 'office_edit_at.py'
  if (explicit) return existsSync(explicit) ? explicit : null
  const scriptsDir = process.env.POLO_AI_SCRIPTS
  if (scriptsDir) {
    const candidate = join(scriptsDir, name)
    if (existsSync(candidate)) return candidate
  }
  let dir = process.cwd()
  for (let depth = 0; depth < 6; depth++) {
    const candidate = join(dir, 'apps', 'electron', 'resources', 'scripts', name)
    if (existsSync(candidate)) return candidate
    const parent = join(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  return null
}

export interface RunOfficeEngineInput {
  /** REAL path of the source file (read-only for the engine). */
  file: string
  edits: OfficeEngineEdit[]
  /**
   * Where the engine writes the edited copy. The CALLER owns this path (it
   * reads/unlinks the artifact after the run) — when omitted a temp path
   * next to the source is generated (tests).
   */
  outPath?: string
  /** Explicit engine script override (tests). */
  scriptPath?: string
  /** Runtime overrides (tests). */
  runtime?: { command: string; argsPrefix: string[] }
  timeoutMs?: number
}

export async function runOfficeEditEngine(input: RunOfficeEngineInput): Promise<OfficeEngineResult> {
  let runtime: ResolvedPythonRuntime
  try {
    runtime = input.runtime ?? resolvePythonRuntime()
  } catch (error) {
    return { ok: false, failure: { reason: 'engine-unavailable', detail: error instanceof Error ? error.message : String(error) } }
  }
  const script = resolveEngineScript(input.scriptPath)
  if (!script) {
    return { ok: false, failure: { reason: 'engine-unavailable', detail: 'office_edit_at.py not found' } }
  }

  const request = JSON.stringify({ file: input.file, edits: input.edits, outPath: input.outPath ?? outPathFor(input.file) })
  if (Buffer.byteLength(request, 'utf8') > OFFICE_ENGINE_LIMITS.fileCapBytes) {
    return { ok: false, failure: { reason: 'too-large', detail: 'edit request exceeds the 100MB engine cap' } }
  }

  return await new Promise<OfficeEngineResult>((resolveResult) => {
    const child = spawn(runtime.command, [...runtime.argsPrefix, script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // POSIX: lead your own process GROUP so the timeout can kill the
      // engine's whole tree (uv spawns the python child — killing only uv
      // used to orphan python, which kept writing the artifact). Windows
      // has no process groups; the detached flag is a no-op there and the
      // kill falls back to the direct child (a known limitation, recorded
      // here and in the review report).
      detached: process.platform !== 'win32',
    })
    // Review P2: accumulate raw BUFFERS and decode ONCE — per-chunk
    // `toString('utf8')` mangled CJK change records split across chunk
    // boundaries, and those strings are exactly what the undo anchors on.
    const stdoutChunks: Buffer[] = []
    let stderr = ''
    let stdoutBytes = 0
    let settled = false
    const killEngineTree = (): void => {
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, 'SIGKILL') // negative pid = the group
          return
        }
      } catch {
        /* fall through to the direct kill */
      }
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      killEngineTree()
      resolveResult({ ok: false, failure: { reason: 'engine-timeout', detail: `engine exceeded ${OFFICE_ENGINE_LIMITS.timeoutMs}ms` } })
    }, input.timeoutMs ?? OFFICE_ENGINE_LIMITS.timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength
      if (stdoutBytes > OFFICE_ENGINE_LIMITS.stdoutCapBytes) {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          killEngineTree()
          resolveResult({ ok: false, failure: { reason: 'engine-error', detail: 'engine stdout exceeded the cap' } })
        }
        return
      }
      stdoutChunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveResult({ ok: false, failure: { reason: 'engine-unavailable', detail: error.message } })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) {
        resolveResult({ ok: false, failure: { reason: 'engine-error', detail: stderr.trim().slice(-2000) || `engine exited with ${code}` } })
        return
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      try {
        const parsed = JSON.parse(stdout) as OfficeEngineOutcome
        if (!Array.isArray(parsed.changes) || !Array.isArray(parsed.notDone)) {
          resolveResult({ ok: false, failure: { reason: 'engine-error', detail: 'engine output missing changes/notDone' } })
          return
        }
        resolveResult({ ok: true, outcome: parsed })
      } catch {
        resolveResult({ ok: false, failure: { reason: 'engine-error', detail: `engine printed non-JSON output: ${stdout.slice(0, 200)}` } })
      }
    })

    child.stdin.on('error', () => {
      /* the close handler reports the failure */
    })
    child.stdin.end(request)
  })
}

/**
 * The engine artifact lands in the APP DATA dir (`CONFIG_DIR/file-edit/
 * artifacts/`), never beside the user's source file (review P2/P3: a crash
 * mid-run used to litter the user's folder with `.polo-edit-*` residue).
 * The pipeline does NOT rename this artifact — it reads the bytes and goes
 * through its own atomic write — so a different filesystem is fine.
 */
export function outPathFor(file: string): string {
  const artifactsDir = join(CONFIG_DIR, 'file-edit', 'artifacts')
  try {
    mkdirSync(artifactsDir, { recursive: true, mode: 0o700 })
    pruneStaleArtifacts(artifactsDir)
  } catch {
    /* best effort — the run itself will surface a real failure */
  }
  const ext = (file.lastIndexOf('.') > 0 ? file.slice(file.lastIndexOf('.')) : '').toLowerCase()
  return join(artifactsDir, `polo-edit-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}${ext}`)
}

/** Best-effort cleanup of artifacts a previous crash left behind (>24h). */
function pruneStaleArtifacts(artifactsDir: string): void {
  const now = Date.now()
  for (const name of readdirSync(artifactsDir)) {
    if (!name.startsWith('polo-edit-')) continue
    const full = join(artifactsDir, name)
    try {
      if (now - statSync(full).mtimeMs > 24 * 60 * 60 * 1000) unlinkSync(full)
    } catch {
      /* best effort */
    }
  }
}
