/**
 * POO-486 U0 — Connector instance storage.
 *
 * One JSON file per account at `~/.polo-ai/connectors/{accountId}.json`,
 * grouped by ProductSpace inside (`spaces[productSpaceId] → instances[]`):
 * "连接按空间各自独立，互不影响". Only the LOCAL Electron main process
 * touches this module (the renderer goes through the LOCAL_ONLY
 * `connectors:*` RPC family) — connection instances are device-local state,
 * like the tab browser scope stores, never workspace-server state.
 *
 * Every read-modify-write runs under the shared cross-process directory lock
 * (withCrossProcessFileLockSync, the file-edit write pipeline's lock) and the
 * write itself is atomic (atomicWriteFileSync), so concurrent windows and the
 * U2+ connect flows can never interleave a lost update.
 */

import { existsSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { CONFIG_DIR } from '../config/paths'
import { debug } from '../utils/debug'
import { atomicWriteFileSync, readJsonFileSync, withCrossProcessFileLockSync } from '../utils/files'
import type { AnyConnectorId, ConnectionInstance, ConnectorMessagingState, ConnectorOwner, ConnectorScope } from './types'

const CONNECTORS_DIR = join(CONFIG_DIR, 'connectors')
const LOCKS_DIR = join(CONNECTORS_DIR, 'locks')
const STORE_VERSION = 1

/** On-disk shape: one account file, instances grouped by ProductSpace. */
export interface ConnectorStoreFile {
  version: number
  spaces: Record<string, ConnectionInstance[]>
}

/**
 * AccountIds are opaque strings up to 512 chars (product-spaces/ids.ts) and
 * may contain anything — keep the filename filesystem-safe while staying
 * deterministic (same account → same file, always):
 * - the URI-encoded id when it fits the name budget (injective, readable),
 * - otherwise a hashed name (also injective in practice; the hash input is
 *   the raw id, so the mapping remains stable across restarts).
 */
export function connectorStoreFileName(accountId: string): string {
  const encoded = encodeURIComponent(accountId)
  if (encoded.length <= 200 && !encoded.includes('/')) return `${encoded}.json`
  const hash = createHash('sha256').update(accountId, 'utf-8').digest('hex')
  return `h-${hash}.json`
}

function storeFilePath(accountId: string): string {
  return join(CONNECTORS_DIR, connectorStoreFileName(accountId))
}

function lockDirFor(accountId: string): string {
  // The lock is keyed by the SAME deterministic name as the store file.
  return join(LOCKS_DIR, `${connectorStoreFileName(accountId)}.lock`)
}

function emptyStore(): ConnectorStoreFile {
  return { version: STORE_VERSION, spaces: {} }
}

/**
 * Validate the shape of the two POO-512/513 optional row fields and build
 * their normalized copies (only known keys survive, same discipline as the
 * four base fields). `undefined` = absent (legacy row) or WRONG-SHAPED —
 * callers decide per path what a wrong shape means.
 */
function normalizeOwner(owner: unknown): ConnectorOwner | undefined {
  if (owner === undefined || owner === null || typeof owner !== 'object') return undefined
  const raw = owner as Record<string, unknown>
  const ids = raw.ids
  if (!Array.isArray(ids) || ids.length === 0 || ids.some(id => typeof id !== 'string')) return undefined
  if (raw.source !== 'connect_identity' && raw.source !== 'claim_code') return undefined
  if (typeof raw.claimedAt !== 'string') return undefined
  return { ids: [...ids], source: raw.source, claimedAt: raw.claimedAt }
}

function normalizeMessagingState(state: unknown): ConnectorMessagingState | undefined {
  if (state === undefined || state === null || typeof state !== 'object') return undefined
  const raw = state as Record<string, unknown>
  // POO-664: 'reconnecting' joins the whitelist (the transient channel
  // interruption state); unknown values still drop the whole field.
  if (raw.state !== 'starting' && raw.state !== 'ready' && raw.state !== 'unavailable' && raw.state !== 'reconnecting') return undefined
  if (raw.firstInboundAt !== undefined && typeof raw.firstInboundAt !== 'string') return undefined
  const normalized: ConnectorMessagingState = { state: raw.state }
  if (typeof raw.firstInboundAt === 'string') normalized.firstInboundAt = raw.firstInboundAt
  return normalized
}

/**
 * Validate ONE row. Write path (strict): a wrong-typed field is a caller bug
 * and throws — the corrupted row must never reach the file. Read path
 * (lenient): `normalizeInstance` maps any invalid row to null and the row is
 * dropped, so a corrupt file degrades instead of poisoning the store.
 *
 * POO-512/513 owner/messaging: the WRITE path stays strict (a wrong-shaped
 * field throws), while the READ path is field-wise lenient — a wrong-shaped
 * owner/messaging only loses THAT field and the row survives (a partially
 * corrupt or hand-edited file must not disconnect the user).
 */
function assertValidInstance(instance: ConnectionInstance): ConnectionInstance {
  if (!instance || typeof instance.connectorId !== 'string') throw new Error('CONNECTORS_INSTANCE_INVALID')
  if (instance.status !== 'connecting' && instance.status !== 'connected') throw new Error('CONNECTORS_INSTANCE_INVALID')
  const badOptional = (instance.connectedAt !== undefined && typeof instance.connectedAt !== 'string')
    || (instance.error !== undefined && typeof instance.error !== 'string')
  if (badOptional) throw new Error('CONNECTORS_INSTANCE_INVALID')
  const owner = normalizeOwner(instance.owner)
  if (instance.owner !== undefined && owner === undefined) throw new Error('CONNECTORS_INSTANCE_INVALID')
  const messaging = normalizeMessagingState(instance.messaging)
  if (instance.messaging !== undefined && messaging === undefined) throw new Error('CONNECTORS_INSTANCE_INVALID')
  // POO-635/636: the row id is an opaque string on disk (typeof check above)
  // — the narrow four-id world and the 16 tool seats both ride this shape.
  const normalized: ConnectionInstance = { connectorId: instance.connectorId as AnyConnectorId, status: instance.status }
  if (typeof instance.connectedAt === 'string') normalized.connectedAt = instance.connectedAt
  if (typeof instance.error === 'string') normalized.error = instance.error
  if (owner !== undefined) normalized.owner = owner
  if (messaging !== undefined) normalized.messaging = messaging
  return normalized
}

function normalizeInstance(instance: ConnectionInstance): ConnectionInstance | null {
  try {
    // POO-512/513 read leniency: strip a wrong-shaped owner/messaging FIRST
    // (field-wise degrade), then run the strict validation for everything
    // else — connectorId/status being wrong still kills the whole row.
    const trimmed = { ...instance }
    if (normalizeOwner(trimmed.owner) === undefined) delete trimmed.owner
    if (normalizeMessagingState(trimmed.messaging) === undefined) delete trimmed.messaging
    return assertValidInstance(trimmed)
  } catch {
    return null
  }
}

function sanitizeStore(raw: unknown): ConnectorStoreFile {
  if (!raw || typeof raw !== 'object') return emptyStore()
  const spaces = (raw as ConnectorStoreFile).spaces
  if (!spaces || typeof spaces !== 'object') return emptyStore()
  const sanitized: ConnectorStoreFile = { version: STORE_VERSION, spaces: {} }
  for (const [spaceId, instances] of Object.entries(spaces)) {
    if (!Array.isArray(instances)) continue
    const rows = instances
      .map(instance => normalizeInstance(instance as ConnectionInstance))
      .filter((row): row is ConnectionInstance => row !== null)
    if (rows.length > 0) sanitized.spaces[spaceId] = rows
  }
  return sanitized
}

function readStoreUnlocked(accountId: string): ConnectorStoreFile {
  const path = storeFilePath(accountId)
  if (!existsSync(path)) return emptyStore()
  try {
    return sanitizeStore(readJsonFileSync<unknown>(path))
  } catch (error) {
    // A corrupt account file degrades to an empty store (all cards idle) —
    // the next upsert rewrites a fresh one. Never fabricate rows from it.
    debug('[connectors/storage] failed to read store, starting empty:', error)
    return emptyStore()
  }
}

function writeStoreUnlocked(accountId: string, store: ConnectorStoreFile): void {
  mkdirSync(CONNECTORS_DIR, { recursive: true, mode: 0o700 })
  atomicWriteFileSync(storeFilePath(accountId), `${JSON.stringify(store, null, 2)}\n`, 0o600)
}

/**
 * Read ONE scope's instances ('connecting'/'connected' rows; a missing row
 * means the bundle is idle). Missing file/corrupt file → [].
 */
export function readConnectorInstances(accountId: string, productSpaceId: string): ConnectionInstance[] {
  return withCrossProcessFileLockSync(lockDirFor(accountId), () => {
    const store = readStoreUnlocked(accountId)
    return store.spaces[productSpaceId] ?? []
  })
}

/** Read every space of an account (rare; tests and future tooling). */
export function readConnectorSpaces(accountId: string): Record<string, ConnectionInstance[]> {
  return withCrossProcessFileLockSync(lockDirFor(accountId), () => {
    const store = readStoreUnlocked(accountId)
    return store.spaces
  })
}

/**
 * Insert or update ONE instance (by connectorId) within the scope, under the
 * account lock. Returns the scope's fresh instance list.
 */
export function upsertConnectorInstance(
  accountId: string,
  productSpaceId: string,
  instance: ConnectionInstance,
): ConnectionInstance[] {
  // Writes validate STRICTLY (a wrong-typed field is a caller bug — the
  // corrupted row must never reach the file); reads sanitize leniently.
  const normalized = assertValidInstance(instance)
  return withCrossProcessFileLockSync(lockDirFor(accountId), () => {
    const store = readStoreUnlocked(accountId)
    const rows = store.spaces[productSpaceId] ?? []
    const next = rows.some(row => row.connectorId === normalized.connectorId)
      ? rows.map(row => (row.connectorId === normalized.connectorId ? normalized : row))
      : [...rows, normalized]
    store.spaces[productSpaceId] = next
    writeStoreUnlocked(accountId, store)
    return next
  })
}

/**
 * Remove ONE instance (disconnect = back to idle: the row disappears).
 * POO-635/636: accepts AnyConnectorId — application connections disconnect
 * through the same path as the four messaging bundles.
 * Returns the scope's fresh instance list.
 */
export function removeConnectorInstance(
  accountId: string,
  productSpaceId: string,
  connectorId: AnyConnectorId,
): ConnectionInstance[] {
  return withCrossProcessFileLockSync(lockDirFor(accountId), () => {
    const store = readStoreUnlocked(accountId)
    const rows = store.spaces[productSpaceId] ?? []
    const next = rows.filter(row => row.connectorId !== connectorId)
    if (next.length > 0) store.spaces[productSpaceId] = next
    else delete store.spaces[productSpaceId]
    writeStoreUnlocked(accountId, store)
    return next
  })
}

export type { ConnectorScope }
