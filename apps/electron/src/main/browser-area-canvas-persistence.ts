/**
 * POO-341 — persistence of a conversation's canvas app tabs (Plan item 3).
 *
 * Reads/writes `tabBrowser.canvasTabsBySession` in the stored global config
 * (`@polo-ai/shared/config/storage` — the same transaction-locked store the
 * tabBrowser app lists use), keyed `<workspaceId or '-'>::<sessionId>`. One
 * record per session: the open apps' ids/titles/versions, the active app and
 * the collapsed flag. ABSOLUTE PATHS ARE NEVER PERSISTED — the restore
 * re-derives every bundle path Main-side from the trusted session context
 * (see `handlers/canvas.ts` `createCanvasAppPathResolver`).
 *
 * Untrusted input discipline: everything read back from disk is validated —
 * invalid entries are dropped (at most ONE warn line per read), a failed read
 * never throws and never shows a dialog. Each key keeps at
 * most {@link CANVAS_TABS_MAX_SESSIONS} sessions, evicted by `updatedAt`.
 * Writes are debounced {@link CANVAS_TABS_WRITE_DEBOUNCE_MS} per session;
 * {@link CanvasTabsPersister.flushAll} writes every pending snapshot
 * synchronously (the before-quit hook AND the process-exit backstop — r1:
 * `app:relaunch` goes through `app.exit(0)` and bypasses before-quit), so a
 * tab opened right before quitting is not lost. A write that cannot land
 * (missing / corrupt stored config — `updateStoredConfig` returns undefined
 * silently) is logged at WARN through the main logger, never debug-only.
 */

import { loadStoredConfigReadonly, updateStoredConfig, type StoredConfig } from '@polo-ai/shared/config/storage'
import { mainLog } from './logger'

/**
 * POO-341 r1 (review clean-up): THE appId shape the canvas embed gates
 * enforce — handlers/canvas.ts (EMBED / RELOAD gates), handlers/browser-area.ts
 * (openCanvasTab shape gate) and this module's read-back validation share ONE
 * copy so the gates cannot drift. This module is dependency-light (shared
 * config storage + the main logger) so every consumer can import it directly.
 */
export const CANVAS_APP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** Sessions kept per write; the oldest `updatedAt` entries are evicted (Plan item 3). */
export const CANVAS_TABS_MAX_SESSIONS = 200
/** Per-session write debounce (Plan item 3). */
export const CANVAS_TABS_WRITE_DEBOUNCE_MS = 500
/** Hygiene bound for one session's app list (a conversation never grows this many tabs). */
export const CANVAS_TABS_MAX_APPS_PER_SESSION = 50
/** Hygiene bound for one persisted title. */
export const CANVAS_TABS_TITLE_MAX_LENGTH = 200

/** One persisted canvas app — ids and display metadata only, never paths. */
export interface CanvasTabPersistedApp {
  appId: string
  title: string
  version?: number
}

/** The persisted record for one session's canvas tabs. */
export interface CanvasTabsRecord {
  apps: CanvasTabPersistedApp[]
  activeAppId: string | null
  collapsed: boolean
  updatedAt: number
}

/** Storage key: `<workspaceId or '-'>::<sessionId>` (Plan item 3). */
export function canvasTabsStorageKey(workspaceId: string | null, sessionId: string): string {
  return `${workspaceId ?? '-'}::${sessionId}`
}

/**
 * Snapshot the area manager hands over after a canvas-relevant mutation.
 * `apps` are the session's canvas tabs in strip order (appId/title/version
 * only — the manager strips the indexPath before calling).
 */
export interface CanvasTabsSnapshot {
  workspaceId: string | null
  sessionId: string
  apps: CanvasTabPersistedApp[]
  activeAppId: string | null
  collapsed: boolean
}

/**
 * The persistence seam the BrowserAreaManager consumes (injected via
 * `setCanvasTabsPersister`, same late-wiring style as
 * `setCanvasAiActiveResolver`).
 */
export interface CanvasTabsPersister {
  /** Queue a debounced write of one session's snapshot (replaces any pending snapshot of the same session). */
  save(snapshot: CanvasTabsSnapshot): void
  /** Drop one session's persisted record and any pending write for it (area deleted). */
  forget(workspaceId: string | null, sessionId: string): void
  /** Synchronous validated read for the restart hydration; null when nothing restorable is stored. */
  load(workspaceId: string | null, sessionId: string): CanvasTabsRecord | null
  /** Write every pending debounced snapshot NOW (app quit — do not lose the last write). */
  flushAll(): void
}

/**
 * Validate one app entry read back from disk. Returns null for anything the
 * embed gates would refuse — appId shape ({@link CANVAS_APP_ID_PATTERN}), a
 * string title (TRUNCATED to {@link CANVAS_TABS_TITLE_MAX_LENGTH} rather than
 * dropped — a long title must not lose the user's tab, r1 review Medium-6),
 * an optional positive integer version.
 */
function validatePersistedApp(value: unknown): CanvasTabPersistedApp | null {
  if (!value || typeof value !== 'object') return null
  const { appId, title, version } = value as Record<string, unknown>
  if (typeof appId !== 'string' || !appId || appId.length > 128 || !CANVAS_APP_ID_PATTERN.test(appId)) return null
  if (typeof title !== 'string') return null
  const boundedTitle = title.length > CANVAS_TABS_TITLE_MAX_LENGTH ? title.slice(0, CANVAS_TABS_TITLE_MAX_LENGTH) : title
  if (version !== undefined && (typeof version !== 'number' || !Number.isInteger(version) || version < 1)) return null
  return version !== undefined ? { appId, title: boundedTitle, version } : { appId, title: boundedTitle }
}

/**
 * Validate a whole record read back from disk. Invalid entries are dropped
 * (apart from ONE warn line) and DUPLICATE appIds collapse onto their first
 * occurrence — two entries with the same id used to restore two tabs with the
 * same id (r1 review Medium-6); a record without restorable apps is null.
 * `activeAppId` must name one of the surviving apps (else null) and
 * `collapsed` must be boolean (else false) — the record itself survives so
 * one bad field never erases the session's tabs.
 */
export function validateCanvasTabsRecord(value: unknown, context: { key: string }): CanvasTabsRecord | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (!Array.isArray(raw.apps)) return null
  const dropped: string[] = []
  const seen = new Set<string>()
  const apps: CanvasTabPersistedApp[] = []
  for (const candidate of raw.apps) {
    const app = validatePersistedApp(candidate)
    if (app) {
      if (seen.has(app.appId)) continue // duplicate id — first occurrence wins, order kept
      seen.add(app.appId)
      apps.push(app)
    } else {
      dropped.push(String((candidate as Record<string, unknown> | null)?.appId ?? '<unnamed>'))
    }
    if (apps.length >= CANVAS_TABS_MAX_APPS_PER_SESSION) break
  }
  if (dropped.length) {
    mainLog.warn(`[canvas-persistence] dropped ${dropped.length} invalid app entr${dropped.length === 1 ? 'y' : 'ies'} for ${context.key}: ${dropped.join(', ')}`)
  }
  if (!apps.length) return null
  const activeAppId = typeof raw.activeAppId === 'string' && apps.some((app) => app.appId === raw.activeAppId)
    ? raw.activeAppId
    : null
  const collapsed = raw.collapsed === true
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  return { apps, activeAppId, collapsed, updatedAt }
}

export interface CreateCanvasTabsPersisterOptions {
  /** Debounce window per session (tests shrink it). Default {@link CANVAS_TABS_WRITE_DEBOUNCE_MS}. */
  debounceMs?: number
  /** Sessions kept per write (tests shrink it). Default {@link CANVAS_TABS_MAX_SESSIONS}. */
  maxSessions?: number
  /** Injectable clock (tests). */
  now?: () => number
  /**
   * Injectable write/read seams — defaults to the real config store. Tests
   * isolate from `~/.polo-ai` by handing an in-memory store.
   */
  store?: {
    read(): StoredConfig | null
    write(mutate: (config: StoredConfig) => void): void
  }
}

/**
 * The production persister over `tabBrowser.canvasTabsBySession`. Writes go
 * through `updateStoredConfig` (the cross-process transaction-locked
 * read-modify-write the other tabBrowser fields use) and are debounced per
 * session; `flushAll` drains every pending snapshot synchronously.
 */
export function createCanvasTabsPersister(options: CreateCanvasTabsPersisterOptions = {}): CanvasTabsPersister {
  const debounceMs = options.debounceMs ?? CANVAS_TABS_WRITE_DEBOUNCE_MS
  const maxSessions = options.maxSessions ?? CANVAS_TABS_MAX_SESSIONS
  const now = options.now ?? (() => Date.now())
  const read = (): StoredConfig | null => options.store ? options.store.read() : loadStoredConfigReadonly()
  /**
   * r1 review High-7: the REAL store's `updateStoredConfig` returns undefined
   * when the stored config is missing or corrupt — the write silently did not
   * land. The callback hands back a `true` sentinel, so `=== true` proves the
   * transaction-locked write ran; the injected (test) store keeps its void
   * shape and counts as landed.
   */
  const write = (mutate: (config: StoredConfig) => void): boolean => {
    if (options.store) {
      options.store.write(mutate)
      return true
    }
    return updateStoredConfig((config) => {
      mutate(config)
      return true
    }) === true
  }
  /** One write with the warn-on-failure discipline (never debug-only). */
  const writeNow = (mutate: (config: StoredConfig) => void, label: string): boolean => {
    try {
      if (write(mutate)) return true
      mainLog.warn(`[canvas-persistence] ${label} not persisted: the stored config is missing or corrupt`)
      return false
    } catch (error) {
      mainLog.warn(`[canvas-persistence] ${label} write failed:`, error instanceof Error ? error.message : String(error))
      return false
    }
  }

  /** Session key → its latest pending snapshot and timer. */
  const pending = new Map<string, { snapshot: CanvasTabsSnapshot; timer: ReturnType<typeof setTimeout> | null }>()

  /** One transaction-locked write: apply every pending snapshot, evict by updatedAt. */
  const writePending = (keys: string[]): void => {
    if (!keys.length) return
    try {
      writeNow((config) => {
        const tabBrowser = (config.tabBrowser ??= { installedApps: [] })
        const store = (tabBrowser.canvasTabsBySession ??= {})
        for (const key of keys) {
          const entry = pending.get(key)
          if (!entry) continue
          store[key] = {
            apps: entry.snapshot.apps.map((app) => ({ ...app })),
            activeAppId: entry.snapshot.activeAppId,
            collapsed: entry.snapshot.collapsed,
            updatedAt: now(),
          }
        }
        // Evict the OLDEST sessions beyond the cap (Plan item 3).
        const overflow = Object.keys(store).length - maxSessions
        if (overflow > 0) {
          const oldest = Object.entries(store)
            .sort((a, b) => (a[1]?.updatedAt ?? 0) - (b[1]?.updatedAt ?? 0))
            .slice(0, overflow)
            .map(([key]) => key)
          for (const key of oldest) delete store[key]
        }
      }, 'canvas tab snapshot')
    } finally {
      for (const key of keys) {
        const entry = pending.get(key)
        if (entry?.timer) clearTimeout(entry.timer)
        pending.delete(key)
      }
    }
  }

  return {
    save(snapshot) {
      try {
        const key = canvasTabsStorageKey(snapshot.workspaceId, snapshot.sessionId)
        const existing = pending.get(key)
        if (existing?.timer) clearTimeout(existing.timer)
        const timer = debounceMs > 0
          ? setTimeout(() => { writePending([key]) }, debounceMs)
          : null
        // An unref'd timer never keeps the process alive for the write — the
        // quit hook flushes instead.
        ;(timer as { unref?: () => void } | null)?.unref?.()
        pending.set(key, { snapshot, timer })
        if (!timer) writePending([key])
      } catch (error) {
        mainLog.warn('[canvas-persistence] save failed:', error instanceof Error ? error.message : String(error))
      }
    },
    forget(workspaceId, sessionId) {
      try {
        const key = canvasTabsStorageKey(workspaceId, sessionId)
        const existing = pending.get(key)
        if (existing?.timer) clearTimeout(existing.timer)
        pending.delete(key)
        // Skip the transaction-locked write when nothing is stored under the
        // key — deleteArea runs for every area death, canvas tabs or not.
        const store = read()?.tabBrowser?.canvasTabsBySession
        if (!store || !(key in store)) return
        writeNow((config) => {
          const current = config.tabBrowser?.canvasTabsBySession
          if (!current) return
          delete current[key]
        }, 'canvas tab record forget')
      } catch (error) {
        mainLog.warn('[canvas-persistence] forget failed:', error instanceof Error ? error.message : String(error))
      }
    },
    load(workspaceId, sessionId) {
      try {
        const key = canvasTabsStorageKey(workspaceId, sessionId)
        const stored = read()?.tabBrowser?.canvasTabsBySession?.[key]
        if (!stored) return null
        return validateCanvasTabsRecord(stored, { key })
      } catch (error) {
        mainLog.warn('[canvas-persistence] load failed:', error instanceof Error ? error.message : String(error))
        return null
      }
    },
    /** Drains every pending debounced snapshot synchronously (idempotent: a second call finds nothing pending). */
    flushAll() {
      writePending([...pending.keys()])
    },
  }
}
