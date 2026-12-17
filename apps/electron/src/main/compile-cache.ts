/**
 * POO-413 (PERF-M1) — pure helpers behind the bootstrap entry
 * (`./entry.ts` → `dist/entry.cjs`), split out so bun test can exercise them
 * without loading Electron: this module statically imports nothing but
 * `path` (the failure path requires `util` lazily — see below).
 *
 * The entry must stay tiny (≤ 8 KB bundled, gated by
 * `scripts/assert-production-electron-output.ts`), so everything it needs is
 * either a Node/Electron builtin or the diag-log writer — no main-bundle
 * code reaches this file.
 */

import { join } from 'path'

/**
 * The compile-cache directory lives INSIDE the user data directory (rule 02:
 * never the install directory, never the system temp directory), so packaged
 * apps (asar: false, main.cjs a plain file) behave identically to dev.
 */
export const COMPILE_CACHE_DIR_NAME = 'node-compile-cache'

/**
 * Replicates the dev-instance rule of `main/index.ts` (POO_AI_INSTANCE):
 * when the environment carries a numeric instance number, that instance's
 * userData gets an `instance-N` suffix. The entry cannot wait for main.cjs to
 * call `app.setPath` — the cache must be on BEFORE the bundle compiles — so
 * it computes the same final directory itself and keeps every instance's
 * cache inside its own data directory (PERFM-04).
 */
export function withDevInstanceDir(dataDir: string, instanceEnv: string | undefined): string {
  return instanceEnv && /^\d+$/.test(instanceEnv) ? join(dataDir, `instance-${instanceEnv}`) : dataDir
}

/**
 * The directory the compile cache should be enabled for, or `null` when the
 * user data directory cannot be resolved (the fallback: start up without the
 * cache, exactly like a Node without the API — rule 01, fail safe).
 */
export function resolveCompileCacheDir(
  getUserDataPath: () => string,
  instanceEnv?: string,
): string | null {
  try {
    return join(withDevInstanceDir(getUserDataPath(), instanceEnv), COMPILE_CACHE_DIR_NAME)
  } catch {
    return null
  }
}

/**
 * The ONLY thing the entry requires: the main bundle sitting BESIDE it
 * (same dist directory). Fixed by construction — the entry is built to
 * `dist/entry.cjs` and the main bundle to `dist/main.cjs` — and gated by
 * `assert-production-electron-output`. A dynamic argument also keeps esbuild
 * from trying to bundle main.cjs INTO the entry.
 */
export function getMainBundlePath(entryDir: string): string {
  return join(entryDir, 'main.cjs')
}

/**
 * In-process handoff of the compile-cache outcome to the main bundle.
 *
 * The diagnostic-log writer (`@polo-ai/shared/diagnostics`) is far too heavy
 * for the entry's ≤ 8 KB budget — its writeDiagEvent machinery alone measures
 * ~8.7 KB minified — and the writer is inert until the main bundle's
 * `initDiagEvents()` anyway. So the entry hands the outcome to the main
 * bundle here, and `diag-events.recordStartupCompileCacheStatus()` turns it
 * into the whitelisted `compile_cache_status` record right after
 * `initDiagEvents()`.
 *
 * The entry and main.cjs each bundle their OWN copy of this leaf module, so a
 * module-local variable cannot cross; a `Symbol.for` registry key is shared
 * process-wide (same V8 isolate: the entry `require()`s main.cjs directly).
 */
export interface CompileCacheStatusHandoff {
  /** The API's status as a stable label, or a fixed fallback code. */
  status: string
  /** The directory the cache actually resolves to, when known. */
  dir?: string
  /**
   * The failure's errno code ONLY (e.g. ENOTDIR, EACCES), when the status is
   * `failed` — produced by {@link compileCacheFailureReason} below. Never the
   * API's raw message: free text can carry absolute paths (review N4).
   */
  reason?: string
}

/** A whole-token errno shape (`ENOTDIR`, `EACCES`, `EEXIST`, …). */
const ERRNO_CODE_PATTERN = /^E[A-Z0-9]{2,}$/

/**
 * Minimal errno-description fallback, used ONLY where
 * `util.getSystemErrorMap` does not exist (bun's test runner — bun 1.3
 * implements `getSystemErrorName` but not the map). Production always runs
 * on Electron's Node, which has the map, so the dynamic table below is the
 * only shipped path; this list exists so the unit tests can pin the same
 * mapping under bun. Descriptions are copied verbatim from Node's own error
 * table and cover the failure modes a cache-directory creation can
 * realistically hit — never a second source of truth to grow by hand.
 */
const FALLBACK_ERRNO_DESCRIPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['ENOTDIR', 'not a directory'],
  ['EACCES', 'permission denied'],
  ['EROFS', 'read-only file system'],
  ['ENOENT', 'no such file or directory'],
  ['EEXIST', 'file already exists'],
  ['EISDIR', 'is a directory'],
  ['ENOSPC', 'no space left on device'],
  ['ENAMETOOLONG', 'name too long'],
  ['EPERM', 'operation not permitted'],
]

/** Longest description first, so the most specific match wins. */
interface ErrnoDescriptionEntry {
  readonly code: string
  readonly description: string
}

/**
 * Node's errno table — `Map<errno number, [code, description]>` — or
 * `undefined` where it does not exist. The require is lazy on purpose: the
 * entry bundle is a CJS chunk under a hard ≤ 8 KB budget, and a static ESM
 * import of a builtin drags esbuild's `__toESM` interop helpers into it
 * (~1.5 KB for this one import) — while the table is only ever needed on a
 * failure, never at startup. Probing via `typeof` (instead of importing)
 * also degrades cleanly on bun's test runner, which (as of bun 1.3) does
 * not export `getSystemErrorMap` at all.
 */
function getSystemErrorMapSafe(): Map<number, [string, string]> | undefined {
  try {
    const util = require('util') as typeof import('util')
    return typeof util.getSystemErrorMap === 'function' ? util.getSystemErrorMap() : undefined
  } catch {
    return undefined
  }
}

let errnoDescriptionIndex: ReadonlyArray<ErrnoDescriptionEntry> | undefined

/**
 * Reverse index: Node's OWN errno description → code, built lazily (once a
 * failure message actually needs it) from `util.getSystemErrorMap()`
 * (errno → [code, description], e.g. ENOTDIR → "not a directory"). Sorted
 * longest-description-first because the texts are substring-matched: a
 * longer description ("file already exists") must be tested before any
 * shorter description contained in it. Descriptions are lowercased for the
 * same case-insensitive match.
 */
function getErrnoDescriptionIndex(): ReadonlyArray<ErrnoDescriptionEntry> {
  if (errnoDescriptionIndex !== undefined) return errnoDescriptionIndex
  const entries: ErrnoDescriptionEntry[] = []
  const systemErrorMap = getSystemErrorMapSafe()
  if (systemErrorMap !== undefined) {
    for (const [code, description] of systemErrorMap.values()) {
      if (ERRNO_CODE_PATTERN.test(code) && typeof description === 'string' && description !== '') {
        entries.push({ code, description: description.toLowerCase() })
      }
    }
  } else {
    for (const [code, description] of FALLBACK_ERRNO_DESCRIPTIONS) {
      entries.push({ code, description })
    }
  }
  entries.sort((a, b) => b.description.length - a.description.length)
  errnoDescriptionIndex = entries
  return entries
}

/** The errno whose description appears in `text`, most specific first. */
function errnoCodeFromDescription(text: string): string | undefined {
  const haystack = text.toLowerCase()
  for (const { code, description } of getErrnoDescriptionIndex()) {
    if (haystack.includes(description)) return code
  }
  return undefined
}

/**
 * The errno code inside a compile-cache failure — and nothing else.
 * Accepts a message string or an Error(-like) value. A `code` that matches
 * `/^E[A-Z0-9]{2,}$/` AS A WHOLE is returned directly. Otherwise the `code`
 * and `message` text is split on non-alphanumeric characters and the first
 * errno-shaped token wins — except a bare `ERR` token, the fragment an
 * `ERR_`-prefixed internal code (`ERR_INVALID_ARG_VALUE`, …) splits into:
 * it passes the pattern but is not an errno, so it is skipped (its other
 * fragments never start with `E`).
 *
 * Last resort (the real-machine mode, PERFM-02): when the text carries no
 * errno-shaped token at all, it is substring-matched against the errno
 * descriptions of Node's own error table (`getErrnoDescriptionIndex` above,
 * longest first) — e.g. Electron 39's `module.enableCompileCache()` against
 * a cache directory occupied by a plain file reports `{"status":0,
 * "message":"Cannot create cache directory: not a directory"}`, which maps
 * to ENOTDIR. Returns `undefined` when nothing is recognized, so a handoff
 * either carries a code or no `reason` at all — never any other text (N4).
 */
export function compileCacheFailureReason(source: unknown): string | undefined {
  const candidate = source as { code?: unknown; message?: unknown } | string | undefined
  const code =
    typeof candidate === 'string' || typeof candidate?.code !== 'string' ? undefined : candidate.code
  if (code !== undefined && ERRNO_CODE_PATTERN.test(code)) return code
  const texts =
    typeof candidate === 'string'
      ? [candidate]
      : [code, typeof candidate?.message === 'string' ? candidate.message : undefined]
  for (const text of texts) {
    if (typeof text !== 'string') continue
    for (const token of text.split(/[^A-Za-z0-9]+/)) {
      if (token !== 'ERR' && ERRNO_CODE_PATTERN.test(token)) return token
    }
  }
  // No token anywhere: try the errno descriptions. The token scan has to
  // complete over BOTH texts first, so a token-level code in any of them
  // keeps precedence over a description match.
  for (const text of texts) {
    if (typeof text !== 'string') continue
    const fromDescription = errnoCodeFromDescription(text)
    if (fromDescription !== undefined) return fromDescription
  }
  return undefined
}

const COMPILE_CACHE_HANDOFF = Symbol.for('polo.compile-cache.handoff')

export function setCompileCacheHandoff(handoff: CompileCacheStatusHandoff): void {
  ;(globalThis as unknown as Record<symbol, unknown>)[COMPILE_CACHE_HANDOFF] = handoff
}

/** One-shot read + clear, so a re-initialized writer cannot double-write. */
export function consumeCompileCacheHandoff(): CompileCacheStatusHandoff | null {
  const slot = globalThis as unknown as Record<symbol, unknown>
  const handoff = slot[COMPILE_CACHE_HANDOFF]
  delete slot[COMPILE_CACHE_HANDOFF]
  if (typeof handoff !== 'object' || handoff === null) return null
  const candidate = handoff as CompileCacheStatusHandoff
  return typeof candidate.status === 'string' ? candidate : null
}
