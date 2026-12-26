import type { MyAppSummary } from '@polo-ai/shared/protocol'
import { GENUI_PINNED_APP_ID_PREFIX } from '../../shared/types'
import type { AppDefinition } from '../../shared/tab-browser-types'

/**
 * POO-539 (Q10-B/Q9-A) — the data layer that retires the「仅本机」state.
 *
 * A self-made app save now lands in TWO places: the device-local launcher
 * entry (offline-usable, written first) and the CURRENT committed space's
 * my-apps row (`myapps:create`, unpublished, owner-visible only). The common
 * key is the save idempotency `sourceKey` (`genui:<sessionId>:<appId>` — the
 * same value the admin wire stores in `member_apps.sourceKey` and returns on
 * `MyAppSummary`), which this module derives, persists onto the local entry,
 * and — when the space leg fails (offline, space restricted) — carries in a
 * durable per-space PENDING-SAVE queue the space-sync bridge drains once the
 * space side answers again. The home merge (`mergeLocalAppsWithSpaceApps`)
 * then renders one row.
 *
 * This module is the PURE layer: sourceKey/identity derivation, the queue
 * store, the one-shot legacy migration plan and the shared create chain.
 * Storage rides the renderer's localStorage under a per account+space
 * context key (the `home-app-usage` pattern: best-effort, bounded, corrupted
 * data fails closed to empty) — a pending save must survive a restart, and
 * losing one only leaves a local-only app the member can re-save from its
 * card, never a corrupt row.
 */

/** Upper bound the admin wire enforces on `sourceKey` (poo205-contract-r1). */
export const MYAPPS_SOURCE_KEY_MAX_CHARS = 256

/**
 * POO-205 A3b save idempotency: the stable canvas identity the admin side
 * keys re-saves on. session id + canvas app id are BOTH stable across
 * restarts (the card request carries them and nothing derives them from
 * mutable display state), so the same canvas re-saving lands as a new
 * VERSION of one row instead of duplicating it. The `genui:` prefix keeps
 * the namespace legible in admin-side storage.
 */
export function buildGenUiSourceKey(sessionId: string, appId: string): string {
  const key = `genui:${sessionId}:${appId}`
  return key.length > MYAPPS_SOURCE_KEY_MAX_CHARS ? key.slice(0, MYAPPS_SOURCE_KEY_MAX_CHARS) : key
}

/** The icon spec shape a save carries ({glyph, palette} — MyAppIconSpec). */
export interface GenUiAppIconSpec {
  glyph: string
  palette: number
}

/** True when the value is a well-formed {glyph, palette} pick (shape gate
 * only — the glyph-id/palette-range validation stays with the render-side
 * icon library, which degrades a bad pick to the letter tile). */
export function isGenUiAppIconSpec(value: unknown): value is GenUiAppIconSpec {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { glyph?: unknown; palette?: unknown }
  return typeof candidate.glyph === 'string' && candidate.glyph.length > 0
    && typeof candidate.palette === 'number' && Number.isInteger(candidate.palette)
}

/**
 * Derives the canvas identity {sessionId, appId} — and therefore the
 * sourceKey — of a device-local canvas entry. The launcher id names the app
 * (`gen-ui-app-<appId>`); the entry URL is the pinned bundle file
 * (`<session dir>/data/genui-apps/<appId>/index.html`, the exact shape the
 * pin bridge records and Main's gates re-derive), so the session directory
 * basename IS the session id. Returns null for anything else — builtin apps,
 * foreign URL shapes, id/path mismatches — and a null answer simply leaves
 * the row out of the migration (it stays a plain device-local app; Main's
 * trust gates re-prove every derived id at save time anyway, so a bad
 * derivation can only fail a retry, never corrupt a row).
 */
export function parsePinnedCanvasAppIdentity(
  app: Pick<AppDefinition, 'id' | 'url'>,
): { sessionId: string; appId: string; sourceKey: string } | null {
  if (!app.id.startsWith(GENUI_PINNED_APP_ID_PREFIX)) return null
  const appId = app.id.slice(GENUI_PINNED_APP_ID_PREFIX.length)
  if (!appId) return null
  let url: URL
  try {
    url = new URL(app.url)
  } catch {
    return null
  }
  if (url.protocol !== 'file:') return null
  // pathToFileUrl percent-encodes every segment; decode each back. A segment
  // that fails to decode fails the parse (fail closed).
  const segments: string[] = []
  for (const raw of url.pathname.split('/')) {
    if (raw === '') continue
    try {
      segments.push(decodeURIComponent(raw))
    } catch {
      return null
    }
  }
  // …/<session dir>/data/genui-apps/<appId>/index.html — the session
  // directory basename IS the session id; the path's app segment must equal
  // the launcher id's app id (one artifact, one identity).
  const tail = segments.slice(-5)
  if (tail.length !== 5) return null
  const [sessionDir, dataDir, appsDir, pathAppId, file] = tail
  if (dataDir !== 'data' || appsDir !== 'genui-apps' || file !== 'index.html') return null
  if (!sessionDir || pathAppId !== appId) return null
  return { sessionId: sessionDir, appId, sourceKey: buildGenUiSourceKey(sessionDir, appId) }
}

// ── The per-space pending-save queue (联网后自动重试) ────────────────────────

/** One space save that failed and must be retried when the space answers. */
export interface PendingGenUiSpaceSave {
  sourceKey: string
  sessionId: string
  appId: string
  title: string
  /** The Q13-A icon pick, written into BOTH the local row and the space row. */
  icon?: GenUiAppIconSpec
  enqueuedAt: number
  attempts: number
  lastAttemptAt?: number
}

const PENDING_SAVES_STORAGE_PREFIX = 'poo539:genui-pending-saves:'
const PENDING_SAVES_MAX_ENTRIES = 50
const pendingSavesByContext = new Map<string, PendingGenUiSpaceSave[]>()

function sanitizePendingSave(value: unknown): PendingGenUiSpaceSave | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Record<string, unknown>
  if (
    typeof candidate.sourceKey !== 'string' || !candidate.sourceKey
    || typeof candidate.sessionId !== 'string' || !candidate.sessionId
    || typeof candidate.appId !== 'string' || !candidate.appId
    || typeof candidate.title !== 'string' || !candidate.title
    || typeof candidate.enqueuedAt !== 'number' || !Number.isFinite(candidate.enqueuedAt)
    || typeof candidate.attempts !== 'number' || !Number.isInteger(candidate.attempts) || candidate.attempts < 0
  ) return null
  return {
    sourceKey: candidate.sourceKey,
    sessionId: candidate.sessionId,
    appId: candidate.appId,
    title: candidate.title,
    ...(isGenUiAppIconSpec(candidate.icon) ? { icon: { glyph: candidate.icon.glyph, palette: candidate.icon.palette } } : {}),
    enqueuedAt: candidate.enqueuedAt,
    attempts: candidate.attempts,
    ...(typeof candidate.lastAttemptAt === 'number' && Number.isFinite(candidate.lastAttemptAt)
      ? { lastAttemptAt: candidate.lastAttemptAt }
      : {}),
  }
}

/** Loads the context's queue (module-cached; corrupted data fails closed). */
export function loadPendingGenUiSaves(contextKey: string): PendingGenUiSpaceSave[] {
  const cached = pendingSavesByContext.get(contextKey)
  if (cached) return cached
  let saves: PendingGenUiSpaceSave[] = []
  try {
    const raw = window.localStorage.getItem(PENDING_SAVES_STORAGE_PREFIX + contextKey)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        const byKey = new Map<string, PendingGenUiSpaceSave>()
        for (const item of parsed) {
          const save = sanitizePendingSave(item)
          // Dedupe by sourceKey — one canvas app is one pending save.
          if (save && !byKey.has(save.sourceKey)) byKey.set(save.sourceKey, save)
        }
        saves = [...byKey.values()]
      }
    }
  } catch {
    saves = []
  }
  pendingSavesByContext.set(contextKey, saves)
  return saves
}

function persistPendingSaves(contextKey: string, saves: PendingGenUiSpaceSave[]): void {
  try {
    // Bound the queue: drop the OLDEST-enqueued first. Losing the oldest
    // pending save leaves a local-only app the member can re-save — never a
    // duplicate row (the create is sourceKey-idempotent anyway).
    const bounded = [...saves]
      .sort((left, right) => left.enqueuedAt - right.enqueuedAt)
      .slice(-PENDING_SAVES_MAX_ENTRIES)
    pendingSavesByContext.set(contextKey, bounded)
    window.localStorage.setItem(
      PENDING_SAVES_STORAGE_PREFIX + contextKey,
      JSON.stringify(bounded),
    )
  } catch {
    // Persistence is best-effort: the in-memory queue keeps the session's
    // retries alive even when the store is unavailable.
  }
}

/** Adds (or refreshes) one pending save, deduped by sourceKey. */
export function enqueuePendingGenUiSave(
  contextKey: string,
  save: Omit<PendingGenUiSpaceSave, 'attempts'> & { attempts?: number },
): PendingGenUiSpaceSave[] {
  const saves = loadPendingGenUiSaves(contextKey)
  const next: PendingGenUiSpaceSave = {
    ...save,
    attempts: save.attempts ?? 0,
  }
  const existingIndex = saves.findIndex(item => item.sourceKey === next.sourceKey)
  const updated = existingIndex >= 0
    ? saves.map((item, index) => (index === existingIndex ? { ...item, ...next } : item))
    : [...saves, next]
  persistPendingSaves(contextKey, updated)
  return updated
}

/** Removes one pending save (its create landed). */
export function removePendingGenUiSave(contextKey: string, sourceKey: string): PendingGenUiSpaceSave[] {
  const saves = loadPendingGenUiSaves(contextKey)
  const updated = saves.filter(item => item.sourceKey !== sourceKey)
  persistPendingSaves(contextKey, updated)
  return updated
}

/** Records one retry attempt on a pending save that failed again. */
export function markPendingGenUiSaveAttempt(
  contextKey: string,
  sourceKey: string,
  now = Date.now(),
): PendingGenUiSpaceSave[] {
  const saves = loadPendingGenUiSaves(contextKey)
  const updated = saves.map(item => (
    item.sourceKey === sourceKey
      ? { ...item, attempts: item.attempts + 1, lastAttemptAt: now }
      : item
  ))
  persistPendingSaves(contextKey, updated)
  return updated
}

// ── The one-shot legacy migration (存量「仅本机」→ 空间) ─────────────────────

const MIGRATION_MARKER_PREFIX = 'poo539:genui-legacy-migration:'

/** True when this context's one-shot legacy migration already ran. */
export function loadGenUiLegacyMigrationDone(contextKey: string): boolean {
  try {
    return window.localStorage.getItem(MIGRATION_MARKER_PREFIX + contextKey) === '1'
  } catch {
    return false
  }
}

/** Marks the one-shot legacy migration as run for this context. */
export function markGenUiLegacyMigrationDone(contextKey: string): void {
  try {
    window.localStorage.setItem(MIGRATION_MARKER_PREFIX + contextKey, '1')
  } catch {
    // Best-effort: a lost marker only re-plans the migration, and both of
    // its legs are idempotent (rekey is a no-op re-install; the queue
    // dedupes by sourceKey and the create is sourceKey-idempotent).
  }
}

/**
 * The migration PLAN for one context: what to do with every device-local
 * canvas row that still has no sourceKey (a pre-POO-539「仅本机」save).
 *
 * - Rows whose sourceKey derivation fails are SKIPPED (they stay plain
 *   device-local apps; nothing about them changes).
 * - Rows whose derived sourceKey already exists in the space list get
 *   REKEYED — the local entry gains the sourceKey and the home merge folds
 *   it into the space row. No network write is needed.
 * - The remaining rows are ENQUEUED into the pending-save queue, which the
 *   space-sync bridge drains exactly like a failed new save (a create that
 *   lands a duplicate sourceKey lands as a new VERSION of the existing row,
 *   never a second row).
 *
 * Pure: nothing here mutates stores — the caller applies `rekey` through the
 * tab shell and `enqueue` through the queue.
 */
export function planLegacyLocalAppMigration(
  localApps: readonly AppDefinition[],
  spaceApps: readonly Pick<MyAppSummary, 'sourceKey'>[],
  now = Date.now(),
): {
  rekey: Array<{ app: AppDefinition; sourceKey: string }>
  enqueue: PendingGenUiSpaceSave[]
  skipped: number
} {
  const spaceSourceKeys = new Set<string>()
  for (const app of spaceApps) {
    if (app.sourceKey) spaceSourceKeys.add(app.sourceKey)
  }
  const rekey: Array<{ app: AppDefinition; sourceKey: string }> = []
  const enqueue: PendingGenUiSpaceSave[] = []
  let skipped = 0
  for (const app of localApps) {
    // New-format rows already carry their key — the migration never touches
    // them (their space leg rides the pending-save queue directly).
    if (app.sourceKey) continue
    const identity = parsePinnedCanvasAppIdentity(app)
    if (!identity) {
      skipped += 1
      continue
    }
    if (spaceSourceKeys.has(identity.sourceKey)) {
      rekey.push({ app, sourceKey: identity.sourceKey })
      continue
    }
    enqueue.push({
      sourceKey: identity.sourceKey,
      sessionId: identity.sessionId,
      appId: identity.appId,
      title: app.name,
      ...(isGenUiAppIconSpec(app.icon) ? { icon: { glyph: app.icon.glyph, palette: app.icon.palette } } : {}),
      enqueuedAt: now,
      attempts: 0,
    })
  }
  return { rekey, enqueue, skipped }
}

// ── The shared space-create chain + the changed-list notification ────────────

/** Fired after a pending save landed (or a legacy row was rekeyed) so the
 * home's 我的应用 list refreshes and the merge folds the rows together. */
export const GENUI_MYAPPS_CHANGED_EVENT = 'poo539:genui-myapps-changed'

export function notifyGenUiMyAppsChanged(): void {
  window.dispatchEvent(new CustomEvent(GENUI_MYAPPS_CHANGED_EVENT))
}

export interface GenUiSpaceCreateScope {
  accountId: string
  workspaceId: string
  productSpaceId: string
}

/**
 * The space leg every save path shares: package the session-local bundle in
 * Main (trust-gated, ids only) and create the space row through
 * `myapps:create` (unpublished, owner-visible; the sourceKey makes a re-save
 * land as a new VERSION, never a duplicate). Throws on either leg — the
 * caller owns the queueing. Exported so the publish/pin/space-sync bridges
 * run ONE identical chain.
 */
export async function createSpaceRowFromCanvasApp(
  scope: GenUiSpaceCreateScope,
  save: { sessionId: string; appId: string; title: string; sourceKey: string; icon?: GenUiAppIconSpec },
): Promise<{ savedAsNewVersion: boolean }> {
  const packaged = await window.electronAPI.packageGenUiAppArtifact({
    sessionId: save.sessionId,
    appId: save.appId,
    title: save.title,
  })
  if (!packaged.ok || !packaged.bundleTempPath) {
    const error = new Error(packaged.error || 'Packaging failed')
    Object.assign(error, { errorCode: 'packaging-failed' })
    throw error
  }
  const saved = await window.electronAPI.myAppsCreate({
    ...scope,
    sourcePath: packaged.bundleTempPath,
    name: save.title,
    sourceKey: save.sourceKey,
    ...(save.icon ? { icon: { glyph: save.icon.glyph, palette: save.icon.palette } } : {}),
  })
  // A3b idempotency verdict: the admin answers 200 for a re-save of a known
  // sourceKey (new VERSION) and 201 for a new row.
  return { savedAsNewVersion: saved.status === 200 }
}

/**
 * Test-only: drop every cached queue/marker read.
 */
export function __resetGenUiAppSpaceSyncForTests(): void {
  pendingSavesByContext.clear()
}
