/**
 * POO-487 IDNC-07 — the one-shot 「称呼」→姓名 migration:
 * fill-if-null PATCH on an empty server name; the local prefs.name is retired
 * after success; a failed PATCH keeps the value for the next launch (silent);
 * an already-set server name retires the stale local copy without PATCHing.
 */
import { describe, expect, it } from 'bun:test'
import {
  runLegacyNameMigration,
  type LegacyNameMigrationOutcome,
} from '../identity-migration'

function harness(options: {
  legacyName?: string | null
  serverDisplayName?: string | null
  patchResult?: { success: boolean }
  patchThrows?: boolean
  clearThrows?: boolean
}) {
  const patchCalls: string[] = []
  let cleared = false
  const outcome: { value?: LegacyNameMigrationOutcome } = {}
  const run = runLegacyNameMigration({
    legacyName: options.legacyName,
    serverDisplayName: options.serverDisplayName,
    updateProfile: async (displayName) => {
      patchCalls.push(displayName)
      if (options.patchThrows) throw new Error('network down')
      return options.patchResult ?? { success: true }
    },
    clearLegacyName: async () => {
      if (options.clearThrows) throw new Error('disk full')
      cleared = true
    },
  }).then(result => {
    outcome.value = result
    return result
  })
  return { run, patchCalls, clearedRef: () => cleared, outcome }
}

describe('runLegacyNameMigration (IDNC-07)', () => {
  it('migrates a non-empty legacy name into the EMPTY server name (fill-if-null)', async () => {
    const h = harness({ legacyName: '  老王  ', serverDisplayName: null })
    expect(await h.run).toBe('migrated')
    expect(h.patchCalls).toEqual(['老王'])
    expect(h.clearedRef()).toBe(true)
  })

  it('truncates an oversized legacy name to 64 so the server accepts it once', async () => {
    const h = harness({ legacyName: 'x'.repeat(200), serverDisplayName: null })
    expect(await h.run).toBe('migrated')
    expect(h.patchCalls).toEqual(['x'.repeat(64)])
  })

  it('does NOT PATCH when the server name is already set — only retires the local copy', async () => {
    const h = harness({ legacyName: '老王', serverDisplayName: '王工' })
    expect(await h.run).toBe('server-already-set')
    expect(h.patchCalls).toEqual([])
    expect(h.clearedRef()).toBe(true)
  })

  it('a failed PATCH keeps prefs.name for the next launch (silent retry)', async () => {
    const h = harness({ legacyName: '老王', serverDisplayName: null, patchResult: { success: false } })
    expect(await h.run).toBe('patch-failed-retry-next-launch')
    expect(h.patchCalls).toEqual(['老王'])
    expect(h.clearedRef()).toBe(false)
  })

  it('a thrown PATCH is a silent failure too', async () => {
    const h = harness({ legacyName: '老王', serverDisplayName: null, patchThrows: true })
    expect(await h.run).toBe('patch-failed-retry-next-launch')
    expect(h.clearedRef()).toBe(false)
  })

  it('an empty/absent legacy name is a no-op', async () => {
    for (const legacyName of [null, undefined, '', '   ']) {
      const h = harness({ legacyName, serverDisplayName: null })
      expect(await h.run).toBe('nothing-to-migrate')
      expect(h.patchCalls).toEqual([])
      expect(h.clearedRef()).toBe(false)
    }
  })

  it('a failed local clear after a successful PATCH still ends the migration', async () => {
    // The server name landed; the next launch's gate just PATCHes the same
    // value again (idempotent fill-if-null) — never surfaces an error.
    const h = harness({ legacyName: '老王', serverDisplayName: null, clearThrows: true })
    expect(await h.run).toBe('migrated')
    expect(h.patchCalls).toEqual(['老王'])
    expect(h.clearedRef()).toBe(false)
  })
})
