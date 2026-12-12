/**
 * POO-341 — the canvas-tab persistence (browser-area-canvas-persistence.ts).
 *
 * Covered (Plan item 9 + requirement a):
 *  - read/write round-trip under `tabBrowser.canvasTabsBySession`, keyed
 *    `<workspaceId or '-'>::<sessionId>`;
 *  - validation of the UNTRUSTED stored entries (appId shape, title, version,
 *    activeAppId, collapsed) — invalid entries are dropped, never thrown;
 *  - the per-key session cap with `updatedAt` eviction;
 *  - the 500ms per-session write debounce and the quit-time `flushAll` that
 *    must not lose the last write;
 *  - `forget` (area deleted) clearing both the pending write and the record.
 *
 * Every test isolates from the real `~/.polo-ai` config through the injected
 * in-memory store.
 */

import { describe, it, expect, mock } from 'bun:test'
import {
  CANVAS_TABS_MAX_SESSIONS,
  canvasTabsStorageKey,
  createCanvasTabsPersister,
  validateCanvasTabsRecord,
  type CanvasTabsSnapshot,
} from '../browser-area-canvas-persistence'
import type { StoredConfig } from '@polo-ai/shared/config/storage'

// ── r2 Nit-4: the REAL-store seam ────────────────────────────────────────────
// Every test below injects an in-memory store. To cover the DEFAULT seam too
// (the missing/corrupt stored config — `updateStoredConfig` returning
// undefined silently — r1 review High-7), the shared storage module and the
// main logger are replaced for this file: the storage mock is controllable
// and the logger captures warns. The injected-store tests never touch these.
const persistedWarnings: unknown[][] = []
let realUpdateResult: unknown = undefined // undefined = the write did NOT land
mock.module('@polo-ai/shared/config/storage', () => ({
  loadStoredConfigReadonly: () => null,
  updateStoredConfig: (update: (config: StoredConfig) => unknown) => {
    void update
    return realUpdateResult
  },
}))
mock.module('../logger', () => {
  const stub = { info: () => {}, error: () => {}, debug: () => {} }
  return {
    mainLog: { ...stub, warn: (...args: unknown[]) => { persistedWarnings.push(args) } },
    sessionLog: stub,
    handlerLog: stub,
    windowLog: stub,
    agentLog: stub,
    searchLog: stub,
    isDebugMode: false,
    getLogFilePath: () => undefined,
  }
})

const APP_OK = { appId: 'app-1', title: 'Weather Card', version: 3 }

/** An in-memory StoredConfig store standing in for the real config file. */
function createMemoryStore() {
  let config: StoredConfig | null = {
    workspaces: [],
    activeWorkspaceId: null,
    activeSessionId: null,
    tabBrowser: { installedApps: [] },
  } as StoredConfig
  let writes = 0
  return {
    read: () => config,
    write(mutate: (config: StoredConfig) => void) {
      if (!config) throw new Error('config gone')
      mutate(config)
      writes += 1
    },
    get writes() { return writes },
    resetWrites() { writes = 0 },
    get tabBrowser() { return config?.tabBrowser },
    setConfigNull() { config = null },
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function snapshotOf(overrides: Partial<CanvasTabsSnapshot> = {}): CanvasTabsSnapshot {
  return {
    workspaceId: 'ws-a',
    sessionId: 'sess-1',
    apps: [{ ...APP_OK }],
    activeAppId: 'app-1',
    collapsed: false,
    ...overrides,
  }
}

describe('canvasTabsStorageKey', () => {
  it('keys `<workspaceId or "-">::<sessionId>` (Plan item 3)', () => {
    expect(canvasTabsStorageKey('ws-a', 'sess-1')).toBe('ws-a::sess-1')
    expect(canvasTabsStorageKey(null, 'sess-1')).toBe('-::sess-1')
  })
})

describe('validateCanvasTabsRecord (untrusted stored entries)', () => {
  it('accepts a well-formed record', () => {
    const record = validateCanvasTabsRecord({ apps: [APP_OK], activeAppId: 'app-1', collapsed: true, updatedAt: 42 }, { key: 'k' })
    expect(record).toEqual({ apps: [APP_OK], activeAppId: 'app-1', collapsed: true, updatedAt: 42 })
  })

  it('drops entries with a malformed appId (same shape as CANVAS_APP_ID_PATTERN)', () => {
    const bad = [
      { appId: '../evil', title: 'x' },
      { appId: '', title: 'x' },
      { appId: 'a'.repeat(129), title: 'x' },
      { appId: 'has space', title: 'x' },
      { appId: 42, title: 'x' },
      null,
      'string',
    ]
    const record = validateCanvasTabsRecord({ apps: [APP_OK, ...bad], activeAppId: 'app-1', collapsed: false, updatedAt: 1 }, { key: 'k' })
    expect(record!.apps).toEqual([APP_OK])
  })

  it('r1 Medium-6: TRUNCATES an over-long title instead of dropping the entry', () => {
    const longTitle = 't'.repeat(250)
    const record = validateCanvasTabsRecord({ apps: [{ appId: 'a2', title: longTitle }], activeAppId: 'a2', collapsed: false, updatedAt: 1 }, { key: 'k' })
    // The entry survives with a bounded title — a long title must not lose
    // the user's tab (the pre-fix behavior dropped the whole entry).
    expect(record!.apps).toEqual([{ appId: 'a2', title: 't'.repeat(200) }])
    expect(record!.activeAppId).toBe('a2')
  })

  it('drops entries with a bad type/version; keeps a version-less entry', () => {
    const record = validateCanvasTabsRecord({
      apps: [
        { appId: 'a1', title: 42 },
        { appId: 'a3', title: 'ok', version: 0 },
        { appId: 'a4', title: 'ok', version: '3' },
        { appId: 'a5', title: 'ok', version: 1.5 },
        { appId: 'a6', title: 'no version' },
        { appId: 'a7', title: 'ok', version: 7 },
      ],
      activeAppId: 'a7',
      collapsed: false,
      updatedAt: 1,
    }, { key: 'k' })
    expect(record!.apps).toEqual([
      { appId: 'a6', title: 'no version' },
      { appId: 'a7', title: 'ok', version: 7 },
    ])
    expect(record!.activeAppId).toBe('a7')
  })

  it('r1 Medium-6: DEDUPLICATES entries by appId — the first occurrence wins, order kept', () => {
    const record = validateCanvasTabsRecord({
      apps: [
        { appId: 'app-1', title: 'First', version: 3 },
        { appId: 'app-2', title: 'Second' },
        { appId: 'app-1', title: 'Duplicate', version: 9 },
        { appId: 'app-3', title: 'Third' },
        { appId: 'app-2', title: 'Dup again' },
      ],
      activeAppId: 'app-1',
      collapsed: false,
      updatedAt: 1,
    }, { key: 'k' })
    expect(record!.apps).toEqual([
      { appId: 'app-1', title: 'First', version: 3 },
      { appId: 'app-2', title: 'Second' },
      { appId: 'app-3', title: 'Third' },
    ])
    expect(record!.activeAppId).toBe('app-1')
  })

  it('r1 Medium-6: a duplicated id restores ONE tab through the full read path', () => {
    const store = createMemoryStore()
    const persister = createCanvasTabsPersister({ debounceMs: 0, store })
    persister.save(snapshotOf({ apps: [{ appId: 'app-1', title: 'One' }], activeAppId: 'app-1' }))
    // A hand-corrupted config with the same app twice (the shape the manager
    // used to restore as two tabs with the same id).
    store.write((config) => {
      config.tabBrowser!.canvasTabsBySession!['ws-a::sess-1'] = {
        apps: [
          { appId: 'app-1', title: 'One' },
          { appId: 'app-1', title: 'Two' },
        ],
        activeAppId: 'app-1',
        collapsed: false,
        updatedAt: 1,
      } as never
    })
    const record = persister.load('ws-a', 'sess-1')
    expect(record!.apps).toHaveLength(1)
    expect(record!.apps[0]).toEqual({ appId: 'app-1', title: 'One' })
  })

  it('returns null for a record without restorable apps (or a non-object)', () => {
    expect(validateCanvasTabsRecord({ apps: [{ appId: 'bad id', title: 'x' }], activeAppId: null, collapsed: false, updatedAt: 1 }, { key: 'k' })).toBeNull()
    expect(validateCanvasTabsRecord({ apps: 'nope' }, { key: 'k' })).toBeNull()
    expect(validateCanvasTabsRecord(null, { key: 'k' })).toBeNull()
    expect(validateCanvasTabsRecord('garbage', { key: 'k' })).toBeNull()
    expect(validateCanvasTabsRecord(undefined, { key: 'k' })).toBeNull()
  })

  it('degrades bad activeAppId / collapsed / updatedAt fields instead of dropping the tabs', () => {
    const record = validateCanvasTabsRecord({ apps: [APP_OK], activeAppId: 'unknown-app', collapsed: 'yes', updatedAt: 'NaN' }, { key: 'k' })
    expect(record!.apps).toEqual([APP_OK])
    expect(record!.activeAppId).toBeNull()
    expect(record!.collapsed).toBe(false)
    expect(record!.updatedAt).toBe(0)
  })
})

describe('createCanvasTabsPersister (in-memory store)', () => {
  it('writes the snapshot under the storage key and reads it back', async () => {
    const store = createMemoryStore()
    const persister = createCanvasTabsPersister({ debounceMs: 0, store })
    persister.save(snapshotOf())
    expect(store.tabBrowser?.canvasTabsBySession?.['ws-a::sess-1']).toMatchObject({ apps: [APP_OK], activeAppId: 'app-1', collapsed: false })
    expect(persister.load('ws-a', 'sess-1')).toMatchObject({ apps: [APP_OK], activeAppId: 'app-1', collapsed: false })
    expect(persister.load('ws-a', 'sess-unknown')).toBeNull()
  })

  it('keys a null workspace under "-"', () => {
    const store = createMemoryStore()
    const persister = createCanvasTabsPersister({ debounceMs: 0, store })
    persister.save(snapshotOf({ workspaceId: null }))
    expect(store.tabBrowser?.canvasTabsBySession?.['-::sess-1']).toBeDefined()
    expect(persister.load(null, 'sess-1')).not.toBeNull()
  })

  it('stamps updatedAt (eviction ordering input)', () => {
    const store = createMemoryStore()
    let clock = 1000
    const persister = createCanvasTabsPersister({ debounceMs: 0, store, now: () => clock })
    persister.save(snapshotOf())
    clock = 2000
    persister.save(snapshotOf({ sessionId: 'sess-2' }))
    expect(store.tabBrowser?.canvasTabsBySession?.['ws-a::sess-1']?.updatedAt).toBe(1000)
    expect(store.tabBrowser?.canvasTabsBySession?.['ws-a::sess-2']?.updatedAt).toBe(2000)
  })

  it('evicts sessions beyond the cap by updatedAt (oldest first)', () => {
    const store = createMemoryStore()
    let clock = 0
    const persister = createCanvasTabsPersister({ debounceMs: 0, maxSessions: 3, store, now: () => clock })
    for (const sessionId of ['s1', 's2', 's3']) {
      clock += 10
      persister.save(snapshotOf({ sessionId }))
    }
    expect(Object.keys(store.tabBrowser?.canvasTabsBySession ?? {})).toHaveLength(3)
    // A fourth session evicts the OLDEST (s1), never the freshest.
    clock += 10
    persister.save(snapshotOf({ sessionId: 's4' }))
    const keys = Object.keys(store.tabBrowser?.canvasTabsBySession ?? {})
    expect(keys).toHaveLength(3)
    expect(keys).not.toContain('ws-a::s1')
    expect(keys).toEqual(['ws-a::s2', 'ws-a::s3', 'ws-a::s4'])
    // The default cap is the Plan's 200.
    expect(CANVAS_TABS_MAX_SESSIONS).toBe(200)
  })

  it('debounces writes per session — the LAST snapshot wins with ONE write', async () => {
    const store = createMemoryStore()
    const persister = createCanvasTabsPersister({ debounceMs: 30, store })
    persister.save(snapshotOf({ apps: [{ appId: 'first', title: 'First' }], activeAppId: 'first' }))
    persister.save(snapshotOf({ apps: [{ appId: 'second', title: 'Second' }], activeAppId: 'second' }))
    // Nothing written while the debounce window is open.
    expect(store.tabBrowser?.canvasTabsBySession).toBeUndefined()
    await sleep(60)
    const record = store.tabBrowser?.canvasTabsBySession?.['ws-a::sess-1']
    expect(record?.apps).toEqual([{ appId: 'second', title: 'Second' }])
    expect(record?.activeAppId).toBe('second')
    // Both saves coalesced into a single transaction-locked write.
    expect(store.writes).toBe(1)
    // A different session writes independently (per-session debounce).
    store.resetWrites()
    persister.save(snapshotOf({ sessionId: 'sess-2' }))
    persister.save(snapshotOf({ sessionId: 'sess-1', collapsed: true }))
    await sleep(60)
    expect(store.writes).toBe(2)
    expect(store.tabBrowser?.canvasTabsBySession?.['ws-a::sess-1']?.collapsed).toBe(true)
  })

  it('flushAll drains pending debounced writes immediately (quit must not lose the last write)', () => {
    const store = createMemoryStore()
    const persister = createCanvasTabsPersister({ debounceMs: 60_000, store })
    persister.save(snapshotOf())
    // The debounce has not fired — the record is still pending…
    expect(store.tabBrowser?.canvasTabsBySession).toBeUndefined()
    // …and a quit flush lands it synchronously (requirement a).
    persister.flushAll()
    expect(store.tabBrowser?.canvasTabsBySession?.['ws-a::sess-1']?.apps).toEqual([APP_OK])
    // Draining twice is a no-op — flushAll is IDEMPOTENT (r1 High-7: the
    // process-exit backstop runs it again after before-quit already drained).
    persister.flushAll()
    expect(store.writes).toBe(1)
  })

  it('r1 High-7: flushAll stays idempotent when the store cannot write (the pending queue still drains)', () => {
    let failWrites = true
    const landed: Array<Record<string, unknown>> = []
    const failing = {
      read: () => null,
      write: (mutate: (config: StoredConfig) => void) => {
        if (failWrites) throw new Error('disk gone')
        const config = { tabBrowser: { installedApps: [], canvasTabsBySession: {} } } as unknown as StoredConfig
        mutate(config)
        landed.push(config.tabBrowser!.canvasTabsBySession!)
      },
    }
    const persister = createCanvasTabsPersister({ debounceMs: 60_000, store: failing })
    persister.save(snapshotOf())
    // The failing flush never throws (the failure is logged as a warn)…
    expect(() => persister.flushAll()).not.toThrow()
    // …and drained the pending queue: a SECOND flush (the process-exit
    // backstop after a failed before-quit flush) has nothing left to try.
    persister.save(snapshotOf({ apps: [{ appId: 'later', title: 'Later' }], activeAppId: 'later' }))
    failWrites = false
    expect(() => persister.flushAll()).not.toThrow()
    expect(() => persister.flushAll()).not.toThrow()
    // r2 Nit-4: the assertion the narrative above promised — only the SECOND
    // snapshot lands, because the first was consumed by the first (failed)
    // flush: exactly the debounced-replace semantics of a live queue.
    expect(landed).toEqual([
      { 'ws-a::sess-1': { apps: [{ appId: 'later', title: 'Later' }], activeAppId: 'later', collapsed: false, updatedAt: expect.any(Number) } },
    ])
  })

  it('r2 Nit-4: a real store whose write does not land (updateStoredConfig → undefined) warns, never silent', () => {
    const warnCountBefore = persistedWarnings.length
    // NO injected store — the DEFAULT seam, mocked at the top of the file.
    const persister = createCanvasTabsPersister({ debounceMs: 0 })
    persister.save(snapshotOf())
    // The write silently missing (missing/corrupt stored config) is logged at
    // WARN through the main logger — not swallowed.
    const warnTexts = persistedWarnings.slice(warnCountBefore).map((args) => args.map(String).join(' '))
    expect(warnTexts.some((t) => t.includes('not persisted') && t.includes('missing or corrupt'))).toBe(true)
    // Nothing was stored — a read back finds nothing.
    expect(persister.load('ws-a', 'sess-1')).toBeNull()
  })

  it('forget drops the pending write and the stored record immediately', () => {
    const store = createMemoryStore()
    const persister = createCanvasTabsPersister({ debounceMs: 60_000, store })
    persister.save(snapshotOf())
    persister.save(snapshotOf({ sessionId: 'sess-2' }))
    persister.flushAll()
    expect(store.tabBrowser?.canvasTabsBySession?.['ws-a::sess-1']).toBeDefined()
    persister.forget('ws-a', 'sess-1')
    expect(store.tabBrowser?.canvasTabsBySession?.['ws-a::sess-1']).toBeUndefined()
    expect(persister.load('ws-a', 'sess-1')).toBeNull()
    // The other session is untouched.
    expect(store.tabBrowser?.canvasTabsBySession?.['ws-a::sess-2']).toBeDefined()
    // Forgetting an unknown key is a no-op (no write without the key).
    const before = store.writes
    persister.forget('ws-a', 'sess-ghost')
    expect(store.writes).toBe(before)
  })

  it('load returns null for invalid or foreign records and never throws', () => {
    const store = createMemoryStore()
    const persister = createCanvasTabsPersister({ debounceMs: 0, store })
    // Garbage under the key (a hand-edited or corrupted config).
    store.write((config) => { config.tabBrowser!.canvasTabsBySession = { 'ws-a::sess-1': { apps: 'nope' } as never } })
    expect(persister.load('ws-a', 'sess-1')).toBeNull()
    // Missing config / missing tabBrowser / missing map.
    store.setConfigNull()
    expect(persister.load('ws-a', 'sess-1')).toBeNull()
  })

  it('a failing store never throws out of save / forget / flushAll', () => {
    const failing = {
      read: () => { throw new Error('disk gone') },
      write: () => { throw new Error('disk gone') },
    }
    const persister = createCanvasTabsPersister({ debounceMs: 0, store: failing })
    expect(() => persister.save(snapshotOf())).not.toThrow()
    expect(() => persister.forget('ws-a', 'sess-1')).not.toThrow()
    expect(() => persister.flushAll()).not.toThrow()
    expect(persister.load('ws-a', 'sess-1')).toBeNull()
  })
})
