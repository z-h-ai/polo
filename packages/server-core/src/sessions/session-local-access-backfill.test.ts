import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  fetchProjectFileToLocal,
  resolveSessionProjectLocalDir,
  setProjectContextFetchBodyForTests,
  setProjectContextLocalRootForTests,
  setProjectContextRegistryDirForTests,
  setProjectFolderAssignedNotifier,
} from '../project-context/local-files'
import { createManagedSession, SessionManager } from './SessionManager.ts'

/**
 * POO-375 (D2) — the first fetch that assigns a (productSpaceId, projectId)
 * pair's on-disk folders backfills every RUNNING agent of that pair: agents
 * created before the first fetch resolved their project local dir as `null`,
 * so the access-scope guard never saw the session's own project dir as own
 * territory. The notifier seam is registered by the SessionManager
 * constructor; the local-files side owns when it fires (covered in
 * project-context/__tests__/local-files.test.ts). Everything here runs on
 * throwaway temp roots/registries via the module's test seams.
 */

const SPACE_ID = 'space-bf'
const PROJECT_ID = 'proj-bf'
const SPACE_NAME = '回填空间'
const PROJECT_NAME = '回填项目'

type ManagedRecord = ReturnType<typeof createManagedSession>

/** Deterministic in-memory byte transport (same seam pattern as the
 * local-files download tests). */
function stubBytes(bytes: string): void {
  const encoder = new TextEncoder()
  const payload = encoder.encode(bytes)
  let sent = false
  setProjectContextFetchBodyForTests(async () => {
    sent = false
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          controller.enqueue(payload.slice())
          sent = true
        } else {
          controller.close()
        }
      },
    })
  })
}

describe('POO-375 D2: first fetch backfills running agents (SessionManager)', () => {
  let tmpRoot = ''
  let tmpRegistry = ''
  let sm: SessionManager

  /** Seeds a managed session and records what its agent is told. */
  function seedManaged(
    id: string,
    binding: { productSpaceId?: string; projectId?: string },
    received: Array<string | null>,
    withAgent = true,
  ): ManagedRecord {
    const stored = {
      id,
      workspaceRootPath: tmpRoot,
      name: id,
      sessionStatus: 'todo',
      labels: [],
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      productSpaceId: binding.productSpaceId,
      accountId: 'account-bf',
      projectId: binding.projectId,
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as Record<string, unknown>
    const managed = createManagedSession(stored as never, { id: 'ws-bf', name: 'BF', rootPath: tmpRoot, createdAt: Date.now() } as never, {
      messagesLoaded: true,
      messages: [],
    })
    if (withAgent) {
      managed.agent = {
        setLocalAccessProjectDir(dir: string | null) {
          received.push(dir)
        },
      } as never
    }
    ;(sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.set(id, managed)
    return managed
  }

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(tmpdir(), 'sm-backfill-root-'))
    tmpRegistry = await mkdtemp(path.join(tmpdir(), 'sm-backfill-reg-'))
    setProjectContextLocalRootForTests(tmpRoot)
    setProjectContextRegistryDirForTests(tmpRegistry)
    stubBytes('BYTES v1')
    // The constructor registers the first-assignment notifier on this manager.
    sm = new SessionManager({ workspace: { id: 'ws-bf', name: 'BF', rootPath: tmpRoot, createdAt: Date.now() } as never })
  })

  afterEach(() => {
    setProjectContextLocalRootForTests(null)
    setProjectContextRegistryDirForTests(null)
    setProjectContextFetchBodyForTests(null)
    setProjectFolderAssignedNotifier(null)
    return rm(tmpRoot, { recursive: true, force: true }).then(() => rm(tmpRegistry, { recursive: true, force: true }))
  })

  it('backfills ONLY the running agents of the fetched (space, project) pair', async () => {
    const matching: Array<string | null> = []
    const otherProject: Array<string | null> = []
    const unbound: Array<string | null> = []
    seedManaged('s-match', { productSpaceId: SPACE_ID, projectId: PROJECT_ID }, matching)
    seedManaged('s-other', { productSpaceId: SPACE_ID, projectId: 'proj-other' }, otherProject)
    seedManaged('s-unbound', {}, unbound)

    const result = await fetchProjectFileToLocal({
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      spaceName: SPACE_NAME,
      projectName: PROJECT_NAME,
      assetId: 'asset-1',
      version: 1,
      fileName: '说明.md',
      checksumSha256: null,
      fetchDownload: async () => ({ url: 'grant-url' }),
    })
    expect(result.status).toBe('saved')
    // The backfill resolves asynchronously after the fetch — give it a beat.
    await new Promise((resolve) => setTimeout(resolve, 50))

    const expected = await resolveSessionProjectLocalDir(SPACE_ID, PROJECT_ID)
    expect(expected).toBeTruthy()
    expect(matching).toEqual([expected])
    expect(matching[0]?.includes(SPACE_NAME)).toBe(true)
    expect(matching[0]?.includes(PROJECT_NAME)).toBe(true)
    // Isolation: no other session is touched.
    expect(otherProject).toEqual([])
    expect(unbound).toEqual([])
  })

  it('later fetches of the already-assigned pair do not re-notify', async () => {
    const matching: Array<string | null> = []
    seedManaged('s-match', { productSpaceId: SPACE_ID, projectId: PROJECT_ID }, matching)
    await fetchProjectFileToLocal({
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      spaceName: SPACE_NAME,
      projectName: PROJECT_NAME,
      assetId: 'asset-1',
      version: 1,
      fileName: '说明.md',
      checksumSha256: null,
      fetchDownload: async () => ({ url: 'grant-url' }),
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(matching.length).toBe(1)

    stubBytes('BYTES v2')
    await fetchProjectFileToLocal({
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      spaceName: SPACE_NAME,
      projectName: PROJECT_NAME,
      assetId: 'asset-1',
      version: 2,
      fileName: '说明.md',
      checksumSha256: null,
      fetchDownload: async () => ({ url: 'grant-url' }),
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(matching.length).toBe(1)
  })

  it('sessions without a live agent are skipped and never break the fetch', async () => {
    const matching: Array<string | null> = []
    seedManaged('s-agentless', { productSpaceId: SPACE_ID, projectId: PROJECT_ID }, matching, false)
    seedManaged('s-match', { productSpaceId: SPACE_ID, projectId: PROJECT_ID }, matching)

    const result = await fetchProjectFileToLocal({
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      spaceName: SPACE_NAME,
      projectName: PROJECT_NAME,
      assetId: 'asset-1',
      version: 1,
      fileName: '说明.md',
      checksumSha256: null,
      fetchDownload: async () => ({ url: 'grant-url' }),
    })
    expect(result.status).toBe('saved')
    await new Promise((resolve) => setTimeout(resolve, 50))
    // Only the agent-bearing session of the pair received the dir.
    expect(matching.length).toBe(1)
  })
})
