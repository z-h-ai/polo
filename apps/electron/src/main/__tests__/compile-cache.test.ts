/**
 * POO-413 (PERF-M1) — the bootstrap entry's pure helpers:
 *
 * - the compile-cache directory (user data dir + the dev-instance rule of
 *   main/index.ts, and the null fallback when the data directory itself is
 *   unavailable);
 * - the require target: ALWAYS the main.cjs beside the entry, computed
 *   through the helper — never a literal esbuild could try to bundle.
 *
 * Pure module under test (no Electron import), so no mocks are needed.
 * The entry's own wiring (it calls exactly `require(getMainBundlePath
 * (__dirname))`) is asserted from the source — the packaged behavior
 * itself is covered by the production gate
 * (scripts/assert-production-electron-output.ts) and the real-machine
 * acceptance runs.
 *
 * Run per-file: `bun test apps/electron/src/main/__tests__/compile-cache.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  COMPILE_CACHE_DIR_NAME,
  compileCacheFailureReason,
  consumeCompileCacheHandoff,
  getMainBundlePath,
  resolveCompileCacheDir,
  setCompileCacheHandoff,
  withDevInstanceDir,
} from '../compile-cache'

const ENTRY_SOURCE_PATH = join(import.meta.dir, '..', 'entry.ts')

describe('withDevInstanceDir (POO_AI_INSTANCE rule, replicated from main/index.ts)', () => {
  it('appends instance-N when the env value is numeric', () => {
    expect(withDevInstanceDir('/data/Polo AI', '3')).toBe(join('/data/Polo AI', 'instance-3'))
    expect(withDevInstanceDir('/data/Polo AI', '0')).toBe(join('/data/Polo AI', 'instance-0'))
  })

  it('leaves the data directory untouched for non-numeric or missing values', () => {
    expect(withDevInstanceDir('/data/Polo AI', undefined)).toBe('/data/Polo AI')
    expect(withDevInstanceDir('/data/Polo AI', '')).toBe('/data/Polo AI')
    expect(withDevInstanceDir('/data/Polo AI', 'abc')).toBe('/data/Polo AI')
    expect(withDevInstanceDir('/data/Polo AI', '1x')).toBe('/data/Polo AI')
    expect(withDevInstanceDir('/data/Polo AI', '-1')).toBe('/data/Polo AI')
    expect(withDevInstanceDir('/data/Polo AI', ' 2 ')).toBe('/data/Polo AI')
  })
})

describe('resolveCompileCacheDir', () => {
  it('puts the cache inside the (possibly instance-scoped) user data directory', () => {
    expect(resolveCompileCacheDir(() => '/data/Polo AI', undefined)).toBe(
      join('/data/Polo AI', COMPILE_CACHE_DIR_NAME),
    )
    expect(resolveCompileCacheDir(() => '/data/Polo AI', '2')).toBe(
      join('/data/Polo AI', 'instance-2', COMPILE_CACHE_DIR_NAME),
    )
  })

  it('falls back to null (cache stays off) when the data directory is unavailable', () => {
    expect(resolveCompileCacheDir(() => { throw new Error('getPath failed') }, undefined)).toBeNull()
    expect(resolveCompileCacheDir(() => { throw new Error('getPath failed') }, '1')).toBeNull()
  })
})

describe('getMainBundlePath (the entry require target)', () => {
  it('is always main.cjs in the SAME directory as the entry', () => {
    expect(getMainBundlePath('/app/dist')).toBe(join('/app/dist', 'main.cjs'))
    expect(getMainBundlePath('/app/dist/')).toBe(join('/app/dist/', 'main.cjs'))
  })
})

describe('compileCacheFailureReason (the errno code only — never free text, N4)', () => {
  it('extracts the errno code from a Node-style failure message', () => {
    expect(compileCacheFailureReason("ENOTDIR: not a directory, scandir '/data/Polo AI/cache'")).toBe('ENOTDIR')
    expect(compileCacheFailureReason('Failed to enable compile cache: EACCES: permission denied')).toBe('EACCES')
  })

  it('prefers an Error\'s errno-shaped code, taken AS A WHOLE, over its message', () => {
    const error = new Error('ENOTDIR would also be in the message') as Error & { code?: string }
    error.code = 'EEXIST'
    expect(compileCacheFailureReason(error)).toBe('EEXIST')
    expect(compileCacheFailureReason(Object.assign(new Error('x'), { code: 'ENOTDIR' }))).toBe('ENOTDIR')
  })

  it('returns undefined for an ERR_-prefixed internal code — the split `ERR` fragment is skipped', () => {
    expect(compileCacheFailureReason(Object.assign(new Error('x'), { code: 'ERR_INVALID_ARG_VALUE' }))).toBeUndefined()
    // Fragments after `ERR` never start with E, so none of them is mistaken
    // for an errno either.
    expect(compileCacheFailureReason(Object.assign(new Error('x'), { code: 'ERR_OUT_OF_RANGE' }))).toBeUndefined()
  })

  it('falls back to the message when the Error has no code', () => {
    expect(compileCacheFailureReason(new Error('boom: ENOENT happened'))).toBe('ENOENT')
    expect(compileCacheFailureReason("Cannot create compile cache directory 'ENOENT': /x/y")).toBe('ENOENT')
  })

  it('returns undefined for a code-less Error, non-strings and path-only text', () => {
    expect(compileCacheFailureReason(new Error('boom'))).toBeUndefined()
    expect(compileCacheFailureReason(undefined)).toBeUndefined()
    expect(compileCacheFailureReason(null)).toBeUndefined()
    expect(compileCacheFailureReason(42)).toBeUndefined()
    expect(compileCacheFailureReason('/Users/name/Library/Application Support/Polo AI/node-compile-cache')).toBeUndefined()
  })

  it('maps Node\'s errno DESCRIPTIONS back to their codes when the message carries no E… token (PERFM-02, real-machine mode)', () => {
    // Exactly what Electron 39 (Node 22.21) reports when a plain file
    // occupies the cache directory path — status FAILED, message without
    // any E… code: {"status":0,"message":"Cannot create cache directory:
    // not a directory"}.
    expect(compileCacheFailureReason('Cannot create cache directory: not a directory')).toBe('ENOTDIR')
    expect(compileCacheFailureReason('Cannot create cache directory: permission denied')).toBe('EACCES')
    expect(compileCacheFailureReason('Cannot create cache directory: read-only file system')).toBe('EROFS')
  })

  it('keeps a token-level errno ahead of a description match', () => {
    // The description table holds "not a directory" → ENOTDIR, but the
    // token scan runs first and over both texts.
    expect(compileCacheFailureReason('Cannot create cache directory: not a directory, EACCES elsewhere')).toBe('EACCES')
  })

  it('returns undefined when neither tokens nor errno descriptions match', () => {
    expect(compileCacheFailureReason('Cannot create cache directory: unexpected internal condition')).toBeUndefined()
  })
})

describe('entry.ts wiring (source-level: the require target is the helper)', () => {
  const source = readFileSync(ENTRY_SOURCE_PATH, 'utf8')

  it('requires the main bundle through getMainBundlePath(__dirname)', () => {
    expect(source).toContain('require(getMainBundlePath(__dirname))')
  })

  it('never hardcodes a literal main.cjs require esbuild could bundle', () => {
    expect(source).not.toMatch(/require\(\s*['"`].*main\.cjs['"`]\s*\)/)
  })

  it('imports nothing from the main bundle (keeps the entry tiny)', () => {
    expect(source).not.toMatch(/from\s+['"]\.(\/|\.\.\/)*(index|main)(\.ts)?['"]/)
  })

  it('imports nothing from workspace packages (the diag writer alone exceeds the 8 KB budget)', () => {
    expect(source).not.toContain('@polo-ai/')
  })

  it('hands the outcome to the main bundle instead of writing the diag record itself', () => {
    expect(source).toContain('setCompileCacheHandoff(')
    expect(source).not.toContain('writeDiagEvent')
  })
})

describe('compile-cache status handoff (entry → main bundle, same isolate)', () => {
  it('returns what was set, then is consumed (one-shot: no double record)', () => {
    setCompileCacheHandoff({ status: 'enabled', dir: '/data/node-compile-cache/v22.21.1-x' })
    expect(consumeCompileCacheHandoff()).toEqual({
      status: 'enabled',
      dir: '/data/node-compile-cache/v22.21.1-x',
    })
    expect(consumeCompileCacheHandoff()).toBeNull()
  })

  it('accepts a status without a directory (the no-data-dir fallback) and then resets to empty', () => {
    setCompileCacheHandoff({ status: 'no-data-dir' })
    expect(consumeCompileCacheHandoff()).toEqual({ status: 'no-data-dir' })
    expect(consumeCompileCacheHandoff()).toBeNull()
  })

  it('treats a malformed slot as no handoff', () => {
    ;(globalThis as unknown as Record<symbol, unknown>)[Symbol.for('polo.compile-cache.handoff')] = 'garbage'
    expect(consumeCompileCacheHandoff()).toBeNull()
    expect(consumeCompileCacheHandoff()).toBeNull()
  })
})
