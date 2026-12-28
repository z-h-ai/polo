/**
 * Shell Environment Loader
 *
 * When Electron apps are launched from Finder/Dock on macOS, they inherit
 * a minimal launchd environment with PATH=/usr/bin:/bin:/usr/sbin:/sbin.
 *
 * This module loads the user's full shell environment by spawning their
 * login shell and extracting environment variables. This ensures tools
 * like Homebrew (gh, brew), nvm, pyenv, etc. are available to the agent.
 *
 * POO-413 (PERF-M3): the collection used to run SYNCHRONOUSLY on every
 * startup (~570 ms of main-process block). Now the startup path applies a
 * cache (`<userData>/shell-env-cache.json`) when the cache key still matches
 * — shell path + the fixed child env + the CONTENT hashes of the shell's
 * startup files — and re-collects in the background: differences are folded
 * back into `process.env` only where the current value is still exactly the
 * cached-applied one, keys the shell DROPPED are restored to their
 * pre-application values (while untouched) and every difference rewrites the
 * cache, so a deleted variable cannot be re-injected on the next launch. A
 * cache miss takes the unchanged synchronous path and writes the cache; a
 * collection failure takes the unchanged fallback PATH and writes nothing.
 * The synchronous signature, the call site, the skip rules (non-macOS, dev
 * mode) and every user-visible behavior are unchanged. Logs carry counts
 * only — never a variable value.
 */

import { exec, execSync } from 'child_process'
import type { ExecOptionsWithStringEncoding, ExecSyncOptionsWithStringEncoding } from 'child_process'
import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { atomicWriteFileSync } from '@polo-ai/shared/utils'
import { withDevInstanceDir } from './compile-cache'
import { mainLog } from './logger'

// Environment variables that should NOT be imported from the shell
// VITE_* vars from dev mode would make packaged app try to load from localhost
const shouldSkipEnvVar = (key: string): boolean => {
  return key.startsWith('VITE_')
}

/** The marker separating shell startup noise from the env output. */
const ENV_START_MARKER = '__ENV_START__'

/** The spawned command — byte-identical to the pre-POO-413 one. */
const shellEnvCommandOf = (shell: string): string =>
  `${shell} -l -i -c 'echo ${ENV_START_MARKER} && env'`

/**
 * The FIXED environment handed to the spawned shell — a whole replacement
 * (no PATH), exactly the pre-POO-413 seven items. Its values are part of the
 * cache key, so a changed HOME/SHELL/TMPDIR misses the cache (PERFM-10).
 */
function shellChildEnv(shell: string): Record<string, string | undefined> {
  return {
    HOME: process.env.HOME, // real-config-exempt: 产品交互 shell 探测需要真实 HOME（POO-413 起的固定七项 env，不发测试进程）
    USER: process.env.USER,
    SHELL: shell,
    TERM: 'xterm-256color',
    TMPDIR: process.env.TMPDIR,
    // Prevent macOS from showing "Install Command Line Developer Tools" dialog
    // when the shell hits the /usr/bin/git shim on systems without Xcode CLT
    APPLE_SUPPRESS_DEVELOPER_TOOL_POPUP: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
}

const SHELL_SYNC_TIMEOUT_MS = 5000

// ── pure helpers (unit-tested directly) ─────────────────────────────────────

/**
 * Parse the env output AFTER the marker — verbatim-equivalent to the
 * pre-POO-413 inline loop (`split(__ENV_START__)[1]`, trim, one var per
 * `key=value` line, `=` must sit past index 0). Returns the RAW map; the
 * VITE_ filter lives in {@link applyShellEnvVars} exactly where the old code
 * skipped them while setting.
 */
export function parseShellEnvOutput(output: string): Record<string, string> {
  const vars: Record<string, string> = {}
  const envSection = output.split(ENV_START_MARKER)[1] || ''
  for (const line of envSection.trim().split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) {
      vars[line.substring(0, eq)] = line.substring(eq + 1)
    }
  }
  return vars
}

/**
 * Merge vars into `process.env`, skipping VITE_ (the rule the old loop
 * applied). Returns the number of variables applied — the count the old code
 * logged.
 */
export function applyShellEnvVars(vars: Record<string, string>): number {
  let count = 0
  for (const key of Object.keys(vars)) {
    if (shouldSkipEnvVar(key)) continue
    process.env[key] = vars[key]
    count++
  }
  return count
}

/** One content-hashed startup file: path + SHA-256 of its bytes. */
export interface ShellStartupFileHash {
  path: string
  hash: string
}

export interface ShellEnvCacheKeyInputs {
  shellPath: string
  /** The exact env handed to the spawned shell (the fixed seven items). */
  shellEnv: Record<string, string | undefined>
  /** Content-hashed startup files (hash, never mtime). */
  startupFiles: ShellStartupFileHash[]
}

/**
 * SHA-256 over the cache-key inputs. Serialization is built with a fixed
 * field order (env keys sorted) so the same inputs always hash the same.
 */
export function computeShellEnvCacheKey(inputs: ShellEnvCacheKeyInputs): string {
  const envPart = Object.keys(inputs.shellEnv)
    .sort()
    .map(key => `${key}=${inputs.shellEnv[key] ?? ''}`)
    .join('\u0000')
  const filesPart = inputs.startupFiles
    .map(file => `${file.path}\u0000${file.hash}`)
    .join('\u0000')
  return createHash('sha256')
    .update(`${inputs.shellPath}\u0001${envPart}\u0001${filesPart}`)
    .digest('hex')
}

/** zsh's home group — a parent ZDOTDIR replaces it (the /etc group stays). */
const ZSH_HOME_STARTUP_FILES = ['.zshenv', '.zprofile', '.zshrc', '.zlogin']
/** bash: `/etc/profile` plus the home group. */
const BASH_STARTUP_FILES = ['/etc/profile', '.bash_profile', '.bashrc', '.profile']

/**
 * The startup files whose content the cache key hashes — the files a
 * login+interactive shell sources: the zsh list by default (the macOS
 * default shell and this module's fallback), the bash list when the shell is
 * bash. A parent `ZDOTDIR` replaces the HOME group with `$ZDOTDIR/...` (the
 * /etc group is untouched). Missing files simply don't exist — the caller
 * hashes what it can read.
 */
export function shellStartupFilePaths(shellPath: string, zdotdir: string | undefined): string[] {
  const base = shellPath.split('/').pop() ?? ''
  const isBash = base.startsWith('bash')
  const homeGroupBase = !isBash && zdotdir ? zdotdir : homedir()
  const homeGroup = isBash
    ? BASH_STARTUP_FILES.slice(1)
    : ZSH_HOME_STARTUP_FILES
  const systemFiles = isBash ? [BASH_STARTUP_FILES[0]!] : ['/etc/zshenv', '/etc/zprofile', '/etc/zshrc']
  return [
    ...systemFiles,
    ...homeGroup.map(file => join(homeGroupBase, file)),
  ]
}

/** SHA-256 of each readable startup file; unreadable == absent (deterministic). */
function hashStartupFiles(paths: string[]): ShellStartupFileHash[] {
  const files: ShellStartupFileHash[] = []
  for (const path of paths) {
    try {
      const content = readFileSync(path)
      files.push({ path, hash: createHash('sha256').update(content).digest('hex') })
    } catch {
      // Missing or unreadable file: not part of the key. Deterministic per
      // host — a file appearing or changing content changes the key.
    }
  }
  return files
}

/**
 * The entries where `fresh` differs from `cached`: changed values, keys fresh
 * introduces, AND keys fresh DROPPED — a dropped key is a difference with
 * `value: null` (there is no fresh value to write; the refresh undoes the
 * cached injection instead, H1) so every difference, deletions included,
 * reaches both the guarded fold-back and the cache rewrite.
 */
export function diffShellEnv(
  cached: Record<string, string>,
  fresh: Record<string, string>,
): Array<{ key: string; value: string | null }> {
  const changes: Array<{ key: string; value: string | null }> = []
  for (const key of Object.keys(fresh)) {
    if (fresh[key] !== cached[key]) changes.push({ key, value: fresh[key] })
  }
  for (const key of Object.keys(cached)) {
    if (!(key in fresh)) changes.push({ key, value: null })
  }
  return changes
}

// ── the cache file ───────────────────────────────────────────────────────────

export interface ShellEnvCacheFile {
  key: string
  vars: Record<string, string>
}

const SHELL_ENV_CACHE_FILE_NAME = 'shell-env-cache.json'

/** The cache sits in the FINAL user data dir — the same instance-suffix rule
 * the bootstrap entry applies (the main bundle's later `setPath` would not
 * cover a cache written at index.ts:3). */
function shellEnvCacheFilePath(userDataPath: string): string {
  return join(withDevInstanceDir(userDataPath, process.env.POLO_AI_INSTANCE), SHELL_ENV_CACHE_FILE_NAME)
}

/**
 * Read the cache. ANY problem — missing file, unreadable, invalid JSON, wrong
 * shape, non-string values, an EMPTY vars map (L8: "hitting" an empty
 * environment would never re-collect) — is a miss (rule 04).
 */
export function readShellEnvCache(path: string): ShellEnvCacheFile | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown
    if (typeof parsed !== 'object' || parsed === null) return null
    const { key, vars } = parsed as Record<string, unknown>
    if (typeof key !== 'string' || typeof vars !== 'object' || vars === null) return null
    const cleanVars: Record<string, string> = {}
    for (const [name, value] of Object.entries(vars)) {
      if (typeof value !== 'string') return null
      cleanVars[name] = value
    }
    if (Object.keys(cleanVars).length === 0) return null
    return { key, vars: cleanVars }
  } catch {
    return null
  }
}

/** Atomic write (shared util writes + chmods 0600 in one step). Throws on failure. */
function writeShellEnvCache(path: string, cache: ShellEnvCacheFile): void {
  atomicWriteFileSync(path, `${JSON.stringify({ key: cache.key, vars: cache.vars })}\n`, 0o600)
}

// ── runtime seams (the EXTRACT_DOCUMENT_TEXT_LIMITS pattern: mutable bundle
// properties so bun tests stub Electron and the shells without spawning any) ─

export const shellEnvRuntime = {
  /** The user data dir; `null` when Electron cannot provide one (no cache). */
  getUserDataPath: (): string | null => {
    try {
      return app.getPath('userData')
    } catch {
      return null
    }
  },
  /** The synchronous collection — the cache-miss path (unchanged behavior). */
  runShellSync: (command: string, options: ExecSyncOptionsWithStringEncoding): string =>
    execSync(command, options),
  /** The asynchronous re-collection — the cache-hit refresh (never blocks the loop). */
  runShellAsync: (
    command: string,
    options: ExecOptionsWithStringEncoding,
    onResult: (error: Error | null, stdout: string | undefined) => void,
  ): void => {
    exec(command, options, (error, stdout) => onResult(error ?? null, stdout))
  },
  /** Delay before the background refresh (tests set 0). */
  refreshDelayMs: 2_000,
}

// ── startup flow ─────────────────────────────────────────────────────────────

/**
 * Load the user's shell environment and merge it into process.env
 *
 * This should be called early in app startup, before creating any agents.
 * It spawns the user's login shell to get the full environment including
 * PATH modifications from .zprofile, .bashrc, etc. — synchronously ONLY on a
 * cache miss; on a hit the cached environment applies instantly and the same
 * command re-collects in the background (PERF-M3).
 */
export function loadShellEnv(): void {
  // Only needed on macOS where GUI apps have minimal environment
  if (process.platform !== 'darwin') {
    return
  }

  // Skip in dev mode - terminal launches already have full environment
  if (process.env.VITE_DEV_SERVER_URL) {
    mainLog.info('[shell-env] Skipping in dev mode (already have shell environment)')
    return
  }

  const shell = process.env.SHELL || '/bin/zsh'
  mainLog.info(`[shell-env] Loading environment from ${shell}`)

  const userDataPath = shellEnvRuntime.getUserDataPath()
  const cachePath = userDataPath !== null ? shellEnvCacheFilePath(userDataPath) : null
  // M1: FREEZE the key inputs at startup. The background refresh must judge
  // drift against the exact inputs this key was computed from — recomputing
  // the child env (HOME / USER / TMPDIR) or the ZDOTDIR at refresh time would
  // hash a DIFFERENT key than the startup one, so every rewritten cache
  // missed again on the next launch. Only the startup-file hashes are
  // re-taken (the files may legitimately change after launch).
  const childEnv = shellChildEnv(shell)
  const startupFilePaths = shellStartupFilePaths(shell, process.env.ZDOTDIR)
  const cacheKey = computeShellEnvCacheKey({
    shellPath: shell,
    shellEnv: childEnv,
    startupFiles: hashStartupFiles(startupFilePaths),
  })

  const cached = cachePath !== null ? readShellEnvCache(cachePath) : null
  if (cached !== null && cached.key === cacheKey) {
    // HIT: apply the cached environment synchronously — no shell spawn on the
    // startup path — then re-collect in the background with the SAME command,
    // the same fixed env and the same 5 s budget.
    // H1: snapshot the PRE-application values of every applied key first —
    // when the re-collection reports a key the shell DROPPED, the cached
    // injection is undone by restoring this snapshot (guarded, below).
    // VITE_ keys are never applied, so they are not restore targets. The
    // guard starts as the applied values themselves (H2: the app can
    // re-anchor it via registerShellEnvBaseline).
    const baseline: Record<string, string | undefined> = {}
    const guard: Record<string, string> = {}
    for (const key of Object.keys(cached.vars)) {
      if (shouldSkipEnvVar(key)) continue
      baseline[key] = process.env[key]
      guard[key] = cached.vars[key]!
    }
    const applied = applyShellEnvVars(cached.vars)
    mainLog.info(`[shell-env] Applied ${applied} cached environment variables`)
    if (process.env.PATH) {
      const pathCount = process.env.PATH.split(':').length
      mainLog.info(`[shell-env] PATH has ${pathCount} entries`)
    }
    // `cached !== null` implies the cache file existed, i.e. cachePath was a
    // real path; a local binding keeps the refresh state non-null for the
    // module-level re-anchor handle below.
    const refresh: ShellEnvRefreshInputs = {
      shell,
      cacheKey,
      cachedVars: cached.vars,
      cachePath: cachePath!,
      childEnv,
      startupFilePaths,
      baseline,
      guard,
      layerPrefix: {},
    }
    activeShellEnvRefresh = refresh
    scheduleShellEnvRefresh(refresh)
    return
  }
  // Every non-hit path (miss, failure) leaves nothing to re-anchor.
  activeShellEnvRefresh = null

  try {
    // Run login shell to get full environment (unchanged miss path)
    const output = shellEnvRuntime.runShellSync(shellEnvCommandOf(shell), {
      encoding: 'utf-8',
      timeout: SHELL_SYNC_TIMEOUT_MS,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const vars = parseShellEnvOutput(output)
    const count = applyShellEnvVars(vars)

    mainLog.info(`[shell-env] Loaded ${count} environment variables`)

    // Log PATH for debugging
    if (process.env.PATH) {
      const pathCount = process.env.PATH.split(':').length
      mainLog.info(`[shell-env] PATH has ${pathCount} entries`)
    }

    if (cachePath !== null) {
      // L8: an EMPTY collection must not become a cache — the next launch
      // would "hit" an empty environment and never re-collect.
      if (Object.keys(vars).length === 0) {
        mainLog.warn('[shell-env] The shell reported no variables; nothing was cached')
      } else {
        try {
          writeShellEnvCache(cachePath, { key: cacheKey, vars })
        } catch (writeError) {
          // A failed cache write never affects startup (rule 04).
          mainLog.warn('[shell-env] Could not write the environment cache')
        }
      }
    }
  } catch (error) {
    // Don't fail app startup if shell env loading fails — the fallback below
    // is the pre-POO-413 one, byte-identical, and NO cache is written.
    mainLog.warn(`[shell-env] Failed to load shell environment: ${error}`)
    mainLog.warn('[shell-env] Adding common paths as fallback')

    // Fallback: add common paths that are likely to be needed
    const fallbackPaths = [
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      '/usr/local/sbin',
      `${process.env.HOME}/.local/bin`,
      `${process.env.HOME}/.bun/bin`,
      `${process.env.HOME}/.cargo/bin`,
    ]

    const currentPath = process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin'
    const newPath = [...fallbackPaths, ...currentPath.split(':')]
      .filter((p, i, arr) => arr.indexOf(p) === i) // dedupe
      .join(':')

    process.env.PATH = newPath
  }
}

/** Everything ONE cache-hit launch's background refresh needs (H1: the
 * pre-application snapshot rides along for the deletion restore; H2: the
 * re-anchorable guard and the app's layered prefixes; M1: the FROZEN key
 * inputs — the refresh never recomputes the child env or the ZDOTDIR). */
interface ShellEnvRefreshInputs {
  shell: string
  cacheKey: string
  cachedVars: Record<string, string>
  cachePath: string
  /** The fixed child env, frozen at startup (the exec env AND the key input). */
  childEnv: Record<string, string | undefined>
  /** The startup-file paths, frozen at startup — only their hashes are
   * re-taken by the refresh. */
  startupFilePaths: string[]
  /** Pre-application `process.env` values of the applied keys — the restore
   * targets when the re-collection reports a key the shell dropped. */
  baseline: Record<string, string | undefined>
  /** The values the fold-back guard compares against: the applied values,
   * re-anchored by {@link registerShellEnvBaseline} when the app layers onto
   * them after startup. */
  guard: Record<string, string>
  /** Prefixes the app layered ON TOP of an anchored value (its bin dirs in
   * front of the shell PATH) — re-applied when a fresh value folds in. */
  layerPrefix: Record<string, string>
}

/** The refresh state of the CURRENT launch's cache hit; `null` everywhere
 * else (miss, failure, skips). {@link registerShellEnvBaseline} re-anchors
 * it from the app side. */
let activeShellEnvRefresh: ShellEnvRefreshInputs | null = null

/**
 * H2: re-anchor the fold-back guard for keys the app legitimately layers
 * onto right after {@link loadShellEnv} (main/index.ts prepends its bundled
 * bin dirs to PATH). Without this the guard — which insists on the exact
 * cached-applied value — would refuse every future fold-back and a PATH
 * changed outside the hashed startup files would stay stale for the whole
 * process lifetime. A PURE layer on top of the anchored value (a prefix) is
 * separated and remembered: folding a drifted value in keeps the layer in
 * front, matching what a fresh (miss-path) launch would produce. An OPAQUE
 * modification cannot be separated — the old anchor stays and the guard
 * keeps refusing to clobber the app-owned value. No-op when the launch took
 * a non-hit path (nothing to re-anchor).
 *
 * N1: registration is IDEMPOTENT for an unchanged value (its empty slice
 * must not wipe the remembered layer) and ACCUMULATES across calls — each
 * new layer lands in FRONT of the previously remembered prefix. Every
 * further rewrite of such a key must be followed by another registration:
 * a layer the app adds WITHOUT re-registering cannot be separated, so that
 * key is not folded for the rest of the process (the CACHE still moves
 * forward).
 */
export function registerShellEnvBaseline(keys: string[]): void {
  const refresh = activeShellEnvRefresh
  if (refresh === null) return
  for (const key of keys) {
    const current = process.env[key]
    if (typeof current !== 'string') continue
    const anchor = refresh.guard[key]
    if (anchor === undefined || !current.endsWith(anchor)) continue
    // Idempotent (N1): re-registering the UNCHANGED value must not touch the
    // remembered layer — its fresh slice would be empty and wipe it.
    if (current === anchor) continue
    // Accumulate (N1): the slice holds only the NEW delta, so it goes in
    // FRONT of the previously remembered prefix.
    refresh.layerPrefix[key] = current.slice(0, current.length - anchor.length) + (refresh.layerPrefix[key] ?? '')
    refresh.guard[key] = current
  }
}

/**
 * The cache-hit refresh: re-run the SAME command asynchronously (async exec —
 * the wait never blocks the main loop), then fold differences back in. For
 * every differing key the new value is written ONLY while `process.env[key]`
 * is still exactly the anchored (applied, or re-anchored by
 * {@link registerShellEnvBaseline}) value — a value anything else changed
 * since is never clobbered. A key the fresh collection DROPPED is a
 * difference too: while the process still carries exactly the anchored
 * value, the injection is undone by restoring the pre-application snapshot
 * (H1). The cache is rewritten whenever the fresh collection differs OR the
 * key drifted (startup files changed after launch) — deletions included, so
 * a removed variable cannot be re-applied on the next launch; a failed
 * re-collection only logs a warning and keeps everything as-is (rule 04).
 */
function scheduleShellEnvRefresh(inputs: ShellEnvRefreshInputs): void {
  const { shell, cacheKey, cachedVars, cachePath, childEnv, startupFilePaths, baseline, guard, layerPrefix } = inputs
  setTimeout(() => {
    shellEnvRuntime.runShellAsync(
      shellEnvCommandOf(shell),
      {
        encoding: 'utf-8',
        timeout: SHELL_SYNC_TIMEOUT_MS,
        env: childEnv,
      },
      (error, stdout) => {
        if (error !== null || typeof stdout !== 'string') {
          mainLog.warn('[shell-env] Background re-collection failed; keeping the cached environment')
          return
        }
        try {
          const fresh = parseShellEnvOutput(stdout)
          // L8: an EMPTY re-collection is treated like a failed one — caching
          // it would blind every later launch into "hitting" nothing.
          if (Object.keys(fresh).length === 0) {
            mainLog.warn('[shell-env] Background re-collection produced no variables; keeping the cached environment')
            return
          }
          // Recompute the key against the FROZEN startup inputs (M1): the
          // same shell path, the same fixed child env and the same startup-
          // file PATHS — only the file hashes are re-taken. If a file changed
          // since launch, the fresh collection reflects it and the rewritten
          // cache carries the matching key (the next launch then hits instead
          // of re-collecting) while a drifted parent env cannot produce a
          // key the next launch would never compute.
          const currentKey = computeShellEnvCacheKey({
            shellPath: shell,
            shellEnv: childEnv,
            startupFiles: hashStartupFiles(startupFilePaths),
          })
          const changes = diffShellEnv(cachedVars, fresh)
          if (changes.length === 0 && currentKey === cacheKey) return

          let applied = 0
          for (const change of changes) {
            // L7: the VITE_ filter (the dev-mode protection) applies to the
            // refresh exactly as it does at startup — a key the fresh
            // collection introduces or changes is skipped here, while the
            // raw map still lands in the rewritten cache.
            if (shouldSkipEnvVar(change.key)) continue
            if (change.value === null) {
              // Fresh DROPPED a key the cache had (H1): undo the injection
              // only while the process still carries exactly the anchored
              // value — restore the pre-application snapshot.
              if (
                cachedVars[change.key] !== undefined &&
                process.env[change.key] === guard[change.key]
              ) {
                const original = baseline[change.key]
                if (original === undefined) delete process.env[change.key]
                else process.env[change.key] = original
                applied++
              }
            } else if (cachedVars[change.key] !== undefined) {
              // Changed value: write over the anchored value ONLY, keeping
              // any prefix the app layered on top of it (H2).
              const anchor = guard[change.key]
              if (anchor !== undefined && process.env[change.key] === anchor) {
                const prefix = layerPrefix[change.key]
                process.env[change.key] = prefix !== undefined ? prefix + change.value : change.value
                applied++
              }
            } else if (process.env[change.key] === undefined) {
              // Fresh introduces a key the cache never had: apply only when
              // nothing else claimed it meanwhile.
              process.env[change.key] = change.value
              applied++
            }
          }
          if (applied > 0) {
            mainLog.info(`[shell-env] Background re-collection updated ${applied} environment variables`)
          }
          writeShellEnvCache(cachePath, { key: currentKey, vars: fresh })
        } catch {
          mainLog.warn('[shell-env] Background re-collection could not update the cache')
        }
      },
    )
  }, shellEnvRuntime.refreshDelayMs)
}
