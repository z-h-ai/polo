import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import type { StoredSession } from '@polo-ai/shared/sessions'
import {
  getSessionFilePath,
  projectSessionStoreRoot,
  readSessionHeader,
  writeSessionJsonl,
} from '@polo-ai/shared/sessions'
import { messageToStored, type Message } from '@polo-ai/core/types'
import { createManagedSession, SessionManager } from '../SessionManager.ts'

// POO-416: header-only metadata writes (read state, model, share revoke…) for
// PROJECT sessions must land in the session's REAL store
// (`{workspaceRoot}/project-sessions/{projectId}/`), not the legacy
// `{workspaceRoot}/sessions/` layout. Seven `updateSessionMetadata` call
// sites passed `managed.workspace.rootPath`, so `updateSessionMetadata`
// loaded nothing (the file is not at the legacy path) and silently returned —
// memory updated, disk never did, and the unread badge came back after
// restart (acceptance PERFC-08). Every site here asserts BOTH the on-disk
// header at the project store root AND that nothing appeared under the
// legacy root. The SessionManager is always built against a TEMP workspace —
// never the real user store (lead-plan §5 X4).

const spaceId = 'space-store-root'
const accountA = 'acc-store-root'
const workspaceId = 'ws_store_root'
const projectId = 'prj-store-root'
const FINAL_ASSISTANT_ID = 'msg-asst-final'

type ManagedRecord = ReturnType<typeof createManagedSession>
const sessionsOf = (sm: SessionManager) =>
  (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions

function finalAssistantMessage(): Message {
  return {
    id: FINAL_ASSISTANT_ID,
    role: 'assistant',
    content: 'final answer',
    timestamp: Date.now(),
    isIntermediate: false,
  }
}

interface SeedInput {
  id: string
  projectId?: string
  hasUnread?: boolean
  lastReadMessageId?: string
  model?: string
  sharedId?: string
  sharedUrl?: string
  sharedWriteToken?: string
}

interface SeedResult {
  managed: ManagedRecord
  /** session.jsonl at the session's REAL store root */
  sessionFile: string
  /** where the session file would sit in the LEGACY layout */
  legacySessionFile: string
  legacySessionsRoot: string
}

function seedSession(sm: SessionManager, workspace: { rootPath: string }, input: SeedInput): SeedResult {
  // The store root the session really lives in — for a project session the
  // header's workspaceRootPath stamp IS the project store root (that is what
  // enqueuePersist stamps), which is what routes the persistence queue's
  // write back to this path.
  const storeRoot = input.projectId
    ? projectSessionStoreRoot(workspace.rootPath, input.projectId)
    : workspace.rootPath
  const messages = [finalAssistantMessage()]
  const stored = {
    id: input.id,
    workspaceRootPath: storeRoot,
    name: input.id,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    productSpaceId: spaceId,
    accountId: accountA,
    projectId: input.projectId,
    hasUnread: input.hasUnread,
    lastReadMessageId: input.lastReadMessageId,
    model: input.model,
    sharedId: input.sharedId,
    sharedUrl: input.sharedUrl,
    sharedWriteToken: input.sharedWriteToken,
    messages: messages.map(messageToStored),
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, contextTokens: 0 },
  } as unknown as StoredSession

  const sessionFile = getSessionFilePath(storeRoot, input.id)
  mkdirSync(dirname(sessionFile), { recursive: true })
  writeSessionJsonl(sessionFile, stored)

  const managed = createManagedSession(stored as never, workspace as never, {
    messagesLoaded: true,
    messages,
  })
  sessionsOf(sm).set(input.id, managed)
  return {
    managed,
    sessionFile,
    legacySessionFile: getSessionFilePath(workspace.rootPath, input.id),
    legacySessionsRoot: join(workspace.rootPath, 'sessions'),
  }
}

describe('project session metadata writes use the real store root (POO-416)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-store-root-'))
    workspace = { id: workspaceId, name: 'Store Root', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('markSessionRead persists hasUnread=false and lastReadMessageId at the PROJECT store root', async () => {
    const seeded = seedSession(sm, workspace, {
      id: 'psr-read-1',
      projectId,
      hasUnread: true,
    })
    expect(readSessionHeader(seeded.sessionFile)?.hasUnread).toBe(true)

    await sm.markSessionRead(seeded.managed.id)

    const header = readSessionHeader(seeded.sessionFile)
    expect(header?.hasUnread).toBe(false)
    expect(header?.lastReadMessageId).toBe(FINAL_ASSISTANT_ID)
    // Nothing appeared in the legacy layout.
    expect(existsSync(seeded.legacySessionsRoot)).toBe(false)
  })

  it('markSessionUnread persists hasUnread=true and clears lastReadMessageId at the PROJECT store root', async () => {
    const seeded = seedSession(sm, workspace, {
      id: 'psr-unread-1',
      projectId,
      hasUnread: false,
      lastReadMessageId: FINAL_ASSISTANT_ID,
    })
    expect(readSessionHeader(seeded.sessionFile)?.hasUnread).toBe(false)

    await sm.markSessionUnread(seeded.managed.id)

    const header = readSessionHeader(seeded.sessionFile)
    expect(header?.hasUnread).toBe(true)
    expect(header?.lastReadMessageId).toBeUndefined()
    expect(existsSync(seeded.legacySessionsRoot)).toBe(false)
  })

  it('markAllSessionsRead persists hasUnread=false at the PROJECT store root', async () => {
    const seeded = seedSession(sm, workspace, {
      id: 'psr-all-1',
      projectId,
      hasUnread: true,
    })
    expect(readSessionHeader(seeded.sessionFile)?.hasUnread).toBe(true)

    await sm.markAllSessionsRead(workspaceId, { productSpaceId: spaceId, accountId: accountA }, { projectId })

    const header = readSessionHeader(seeded.sessionFile)
    expect(header?.hasUnread).toBe(false)
    expect(existsSync(seeded.legacySessionsRoot)).toBe(false)
  })

  it('updateSessionModel persists the new model at the PROJECT store root', async () => {
    const seeded = seedSession(sm, workspace, {
      id: 'psr-model-1',
      projectId,
      model: 'old-model',
    })
    expect(readSessionHeader(seeded.sessionFile)?.model).toBe('old-model')

    await sm.updateSessionModel(seeded.managed.id, workspaceId, 'new-model')

    const header = readSessionHeader(seeded.sessionFile)
    expect(header?.model).toBe('new-model')
    expect(existsSync(seeded.legacySessionsRoot)).toBe(false)
  })

  it('revokeShare clears sharedId/sharedUrl at the PROJECT store root', async () => {
    const seeded = seedSession(sm, workspace, {
      id: 'psr-revoke-1',
      projectId,
      sharedId: 'share-123',
      sharedUrl: 'https://viewer.example/s/share-123',
      sharedWriteToken: 'tok-123',
    })
    expect(readSessionHeader(seeded.sessionFile)?.sharedId).toBe('share-123')

    const fetchSpy = mock(async () => ({ ok: true }))
    const originalFetch = globalThis.fetch
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    try {
      const result = await sm.revokeShare(seeded.managed.id)
      expect(result.success).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
    }

    const header = readSessionHeader(seeded.sessionFile)
    expect(header?.sharedId).toBeUndefined()
    expect(header?.sharedUrl).toBeUndefined()
    expect(existsSync(seeded.legacySessionsRoot)).toBe(false)
  })

  it('a LEGACY session (no projectId) still persists read state at the legacy root', async () => {
    const seeded = seedSession(sm, workspace, {
      id: 'psr-legacy-1',
      hasUnread: true,
    })
    expect(existsSync(seeded.sessionFile)).toBe(true)
    expect(existsSync(projectSessionStoreRoot(tmpRoot, projectId))).toBe(false)

    await sm.markSessionRead(seeded.managed.id)

    const header = readSessionHeader(seeded.sessionFile)
    expect(header?.hasUnread).toBe(false)
    expect(header?.lastReadMessageId).toBe(FINAL_ASSISTANT_ID)
    expect(existsSync(seeded.legacySessionFile)).toBe(true)
  })

  // Regression guard for the two sites that cannot be exercised without the
  // full turn/goal engine (the turn-complete unread flip and
  // persistGoalMetadataCold): assert at source level that NO
  // updateSessionMetadata call site addresses a project session by its legacy
  // workspace root, and that the store-root spelling is used exactly where
  // expected (1 pre-existing in shareToViewer + the 7 fixed here).
  it('source guard: no updateSessionMetadata call site passes the legacy workspace root', () => {
    const source = readFileSync(join(import.meta.dir, '..', 'SessionManager.ts'), 'utf-8')

    // No site hands updateSessionMetadata the raw workspace root — not
    // directly and not via a `workspaceRootPath` local.
    expect(source.match(/updateSessionMetadata\(\s*managed\.workspace\.rootPath/g)).toBeNull()

    const storeRootCalls = source.match(/updateSessionMetadata\(\s*this\.storeRootForManaged\(managed\)/g) ?? []
    // POO-416 pinned 8; POO-467 added one sanctioned site
    // (markNotificationsSeen) — same store-root spelling. The turn-end
    // fresh-event write reuses the site POO-416 already repaired.
    // POO-481 added one more sanctioned site (persistPlanMetadataCold,
    // cold-write of plan metadata from the plan controller) — same
    // store-root spelling.
    expect(storeRootCalls.length).toBe(10)

    const functionSource = (startMarker: string, endMarker: string): string => {
      const start = source.indexOf(startMarker)
      const end = source.indexOf(endMarker, start + startMarker.length)
      expect(start).toBeGreaterThan(-1)
      expect(end).toBeGreaterThan(start)
      return source.slice(start, end)
    }
    const legacyLocal = 'const workspaceRootPath = managed.workspace.rootPath'
    expect(functionSource('async revokeShare(', 'async setSessionSources(').includes(legacyLocal)).toBe(false)
    expect(functionSource('async markSessionRead(', 'async markSessionUnread(').includes(legacyLocal)).toBe(false)
    expect(functionSource('async markSessionUnread(', 'async markAllSessionsRead(').includes(legacyLocal)).toBe(false)
  })
})
