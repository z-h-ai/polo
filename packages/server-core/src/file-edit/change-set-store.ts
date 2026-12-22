/**
 * POO-450 (U6): the change-set store — one `FileEditChangeSet` per
 * assistant `edit_file_at` call, keyed by the file's REAL path.
 *
 * Primary state is in-memory (Map keyed by the sha256 of the real path);
 * every mutation mirrors best-effort into
 * `CONFIG_DIR/file-edit/change-sets/<sha256(realPath)>.json` so the quiet
 * badge and ⌘Z rebuild survive a client restart. Reads tolerate a corrupt
 * or missing file by answering the in-memory set alone (the memory state is
 * authoritative while the process lives; a fresh process starts empty
 * rather than guessing).
 *
 * `file:edit { op: 'changeSets', action: 'list' }` (U2's placeholder) reads
 * from HERE — see write-pipeline.dispatchFileEdit.
 */

import { createHash } from 'crypto'
import { join } from 'path'
import { existsSync, mkdirSync, rmSync, unlinkSync } from 'fs'
import { CONFIG_DIR } from '@polo-ai/shared/config'
import { atomicWriteFileSync, readJsonFileSync } from '@polo-ai/shared/utils'
import type { FileEditChangeSet, FileEditChangeRecord } from '@polo-ai/shared/protocol'

/** Per-path retention (the list op's schema caps at 100 sets). */
export const CHANGE_SET_STORE_LIMITS = {
  setsPerPath: 100,
} as const

const STORE_ROOT = join(CONFIG_DIR, 'file-edit', 'change-sets')

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf-8').digest('hex')
}

function storePathFor(realPath: string): string {
  return join(STORE_ROOT, `${sha256Hex(realPath)}.json`)
}

/* ------------------------------------------------------------------ */
/* memory state                                                        */
/* ------------------------------------------------------------------ */

/** realPath-sha → sets, newest LAST (append order = creation order). */
const byPathKey = new Map<string, FileEditChangeSet[]>()
const byToolUseId = new Map<string, FileEditChangeSet>()

function pathKeyOf(realPath: string): string {
  return sha256Hex(realPath)
}

/* ------------------------------------------------------------------ */
/* persistence (best-effort mirror)                                    */
/* ------------------------------------------------------------------ */

interface PersistedChangeSets {
  version: 1
  sets: FileEditChangeSet[]
}

function loadFromDisk(realPath: string): FileEditChangeSet[] {
  const file = storePathFor(realPath)
  if (!existsSync(file)) return []
  try {
    const parsed = readJsonFileSync<PersistedChangeSets>(file)
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.sets)) return []
    return parsed.sets
  } catch {
    // Corrupt store: start from memory alone (never fail a read for it).
    return []
  }
}

function persistToDisk(realPath: string, sets: FileEditChangeSet[]): void {
  const file = storePathFor(realPath)
  try {
    if (sets.length === 0) {
      if (existsSync(file)) unlinkSync(file)
      return
    }
    const payload: PersistedChangeSets = { version: 1, sets }
    // POO-450 review P3: the mirror carries document fragments — same 0600
    // discipline as the journal and the history store.
    atomicWriteFileSync(file, JSON.stringify(payload), 0o600)
  } catch {
    // The mirror is best-effort; the in-memory state stays authoritative.
  }
}

/* ------------------------------------------------------------------ */
/* operations                                                          */
/* ------------------------------------------------------------------ */

export interface RecordChangeSetInput {
  /** The file's REAL path (history/grants key on real paths; so does this). */
  realPath: string
  toolUseId: string
  records: FileEditChangeRecord[]
  createdAt?: number
  note?: string
  needsReply?: boolean
  points?: { point: string; done: number; notDone: number }[]
  /** Already-undone ids (a deferred/partial flow may pre-mark some). */
  undoneIds?: string[]
}

/**
 * Insert or REPLACE the set for `toolUseId` (a retried apply with the same
 * correlation id rewrites its own set instead of stacking duplicates),
 * append-ordered per path, capped at {@link CHANGE_SET_STORE_LIMITS}.
 */
export function recordChangeSet(input: RecordChangeSetInput): FileEditChangeSet {
  const key = pathKeyOf(input.realPath)
  const sets = byPathKey.get(key) ?? loadFromDisk(input.realPath)

  const setId = `cs-${sha256Hex(`${input.realPath}:${input.toolUseId}`).slice(0, 16)}`
  const changeSet: FileEditChangeSet = {
    id: setId,
    toolUseId: input.toolUseId,
    createdAt: input.createdAt ?? Date.now(),
    path: input.realPath,
    records: input.records,
    ...(input.undoneIds?.length ? { undoneIds: input.undoneIds } : { undoneIds: [] }),
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.needsReply !== undefined ? { needsReply: input.needsReply } : {}),
    ...(input.points !== undefined ? { points: input.points } : {}),
  }

  const previous = byToolUseId.get(input.toolUseId)
  if (previous) {
    const index = sets.findIndex((s) => s.toolUseId === input.toolUseId)
    if (index >= 0) sets[index] = changeSet
    else sets.push(changeSet)
  } else {
    sets.push(changeSet)
  }

  // Cap per path, newest kept.
  while (sets.length > CHANGE_SET_STORE_LIMITS.setsPerPath) {
    const dropped = sets.shift()
    if (dropped && byToolUseId.get(dropped.toolUseId) === dropped) byToolUseId.delete(dropped.toolUseId)
  }
  byPathKey.set(key, sets)
  byToolUseId.set(input.toolUseId, changeSet)
  persistToDisk(input.realPath, sets)
  return changeSet
}

/** Change sets for one file, NEWEST first (the list op's presentation order). */
export function listChangeSetsFor(realPath: string): FileEditChangeSet[] {
  const key = pathKeyOf(realPath)
  let sets = byPathKey.get(key)
  if (!sets) {
    sets = loadFromDisk(realPath)
    // Re-index the disk-loaded sets so the toolUseId lookup works on a cold
    // process (a restarted client's first list rebuilds the index).
    for (const loaded of sets) {
      if (!byToolUseId.has(loaded.toolUseId)) byToolUseId.set(loaded.toolUseId, loaded)
    }
  }
  byPathKey.set(key, sets)
  return [...sets].reverse()
}

export function changeSetByToolUseId(toolUseId: string): FileEditChangeSet | null {
  return byToolUseId.get(toolUseId) ?? null
}

/**
 * Mark ids undone (the renderer's ⌘Z / checklist batch). Ids the set's
 * records don't know are ignored; the set keeps its position and the mirror
 * is rewritten.
 */
export function markChangeSetRecordsUndone(realPath: string, toolUseId: string, undoneIds: string[]): FileEditChangeSet | null {
  const key = pathKeyOf(realPath)
  const sets = byPathKey.get(key) ?? loadFromDisk(realPath)
  const index = sets.findIndex((s) => s.toolUseId === toolUseId)
  if (index < 0) return null
  const knownIds = new Set(sets[index].records.map((r) => r.id))
  const merged = new Set(sets[index].undoneIds)
  for (const id of undoneIds) {
    if (knownIds.has(id)) merged.add(id)
  }
  const updated: FileEditChangeSet = { ...sets[index], undoneIds: [...merged] }
  sets[index] = updated
  byPathKey.set(key, sets)
  if (byToolUseId.get(toolUseId)) byToolUseId.set(toolUseId, updated)
  persistToDisk(realPath, sets)
  return updated
}

/**
 * Ensure the store root exists (the pipeline's lock dir pattern). Called on
 * first persist anyway; exposed for tests that want to pre-create it.
 */
export function ensureChangeSetStoreRoot(): string {
  mkdirSync(STORE_ROOT, { recursive: true, mode: 0o700 })
  return STORE_ROOT
}

export function changeSetStoreRootForTests(): string {
  return STORE_ROOT
}

/** Test isolation seam (module state + toolUseId index + the JSON mirror). */
export function resetChangeSetStoreForTests(): void {
  byPathKey.clear()
  byToolUseId.clear()
  try {
    rmSync(STORE_ROOT, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

/** The mirror file for one real path (test assertions). */
export function changeSetMirrorPathForTests(realPath: string): string {
  return storePathFor(realPath)
}
