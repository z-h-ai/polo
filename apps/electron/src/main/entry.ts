/**
 * POO-413 (PERF-M1): bootstrap entry — the Electron `main` module.
 *
 * The previous entry was the whole 51 MB `dist/main.cjs`: every launch read
 * and V8-compiled all 5500 modules before anything could run. This file
 * enables the V8 module compile cache FIRST (Electron 39 = Node 22.21, which
 * ships `module.enableCompileCache()`), then requires the main bundle sitting
 * beside it — so from the second launch on, the bundle loads from the cache.
 *
 * Fail safe (rule 01): every step here is best-effort. An unavailable data
 * directory, an unwritable cache directory, a corrupt cache or an API
 * failure all fall back to exactly the previous behavior (compile from
 * scratch) — never an error, never a dialog. The cache directory lives under
 * the user data directory (rule 02), also in packaged apps (asar is off; the
 * behavior is identical either way).
 *
 * Kept deliberately small (≤ 8 KB bundled, gated): it imports NOTHING from
 * the workspace packages — the diagnostic-log writer's machinery alone does
 * not fit (measured ~8.7 KB minified) — so the outcome crosses to the main
 * bundle as an in-process handoff (`./compile-cache`), where
 * `diag-events.recordStartupCompileCacheStatus()` records it. The main
 * bundle is NOT reachable from this file (the require target stays dynamic).
 */
import { app } from 'electron'
import { constants as moduleConstants, enableCompileCache } from 'node:module'
import { compileCacheFailureReason, getMainBundlePath, resolveCompileCacheDir, setCompileCacheHandoff, type CompileCacheStatusHandoff } from './compile-cache'

/** The handoff carries the API's status code as a stable label. */
function compileCacheStatusLabel(status: number | undefined): string {
  if (status === moduleConstants.compileCacheStatus.ENABLED) return 'enabled'
  if (status === moduleConstants.compileCacheStatus.ALREADY_ENABLED) return 'already-enabled'
  if (status === moduleConstants.compileCacheStatus.FAILED) return 'failed'
  if (status === moduleConstants.compileCacheStatus.DISABLED) return 'disabled'
  return 'unknown'
}

/**
 * Enable the compile cache under the user data directory; the outcome is
 * the API's status code and the directory it actually resolves to — plus,
 * on a failure, ONLY the errno reason code (`compileCacheFailureReason`:
 * never the raw message, which can carry absolute paths). PERFM-01/02: the
 * diag tail must be able to tell "enabled at <userData>/node-compile-cache"
 * from "unavailable: <reason>".
 */
function resolveCompileCacheOutcome(): CompileCacheStatusHandoff {
  const cacheDir = resolveCompileCacheDir(
    () => app.getPath('userData'),
    process.env.POLO_AI_INSTANCE,
  )
  // Fallback (PERFM-02's "unavailable" family): no data directory, no cache.
  let status = 'no-data-dir'
  let dir: string | undefined
  let reason: string | undefined
  if (cacheDir !== null) {
    dir = cacheDir
    try {
      const result = enableCompileCache(cacheDir)
      status = compileCacheStatusLabel(result?.status)
      // The API reports the directory it actually stores into — record that.
      if (typeof result?.directory === 'string') dir = result.directory
      if (status === 'failed') reason = compileCacheFailureReason(result?.message)
    } catch (error) {
      status = 'failed'
      reason = compileCacheFailureReason(error)
    }
  }
  return reason === undefined ? { status, dir } : { status, dir, reason }
}

function bootstrap(): void {
  setCompileCacheHandoff(resolveCompileCacheOutcome())
  // The real main bundle, from the same dist directory. The argument is
  // dynamic on purpose: esbuild must not (and cannot) bundle main.cjs into
  // the entry, and at runtime this is the CJS require of the packaged app.
  require(getMainBundlePath(__dirname))
}

bootstrap()
