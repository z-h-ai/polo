/**
 * POO-450 (U13) — the file:edit sync surface: the RPC handler's syncPending
 * interception (targeted publish / journal-wide retry), the structured CAS
 * conflict (never a silent overwrite), the before-quit bounded drain, and
 * the changeSets markUndone dispatch into the change-set store (并入项 A —
 * persisted mirror readback).
 *
 * Isolated: mutates POLO_AI_CONFIG_DIR (the journal) and mocks
 * pcUploadFile at the module boundary.
 *
 * Run: bun test ./packages/server-core/src/handlers/rpc/__tests__/file-edit-sync-pending.isolated.ts
 */
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

process.env.POLO_AI_CONFIG_DIR ??= mkdtempSync(join(tmpdir(), 'polo450-file-edit-sync-'))

import { describe, expect, it, beforeEach, mock } from 'bun:test'
import type { HandlerDeps } from '../../handler-deps'
import type { FileEditRequest, FileEditResponse } from '@polo-ai/shared/protocol'

/* ── pcUploadFile / pcGetAsset stubs (the module boundary project-sync rides) ── */
interface UploadCall {
  assetId?: string
  expectedRevision?: number
  editedInPlace?: true
  mode?: string
  name?: string
  ctxWorkspaceId?: string | null
}
let uploadCalls: UploadCall[] = []
let uploadAnswer: unknown = { asset: { id: 'asset-1', name: 'plan.md', currentVersion: 7, revision: 41 } }
let uploadError: Error | null = null
let getAssetCalls = 0
let getAssetAnswer: unknown = null
let getAssetError: Error | null = null

function serviceModuleMock() {
  return {
    pcUploadFile: async (deps: unknown, ctx: { workspaceId?: string | null }, input: UploadCall) => {
      uploadCalls.push({
        assetId: input.assetId,
        expectedRevision: input.expectedRevision,
        editedInPlace: input.editedInPlace,
        mode: input.mode,
        name: input.name,
        ctxWorkspaceId: ctx?.workspaceId ?? null,
      })
      if (uploadError) throw uploadError
      return uploadAnswer
    },
    pcGetAsset: async () => {
      getAssetCalls += 1
      if (getAssetError) throw getAssetError
      return getAssetAnswer
    },
  }
}

mock.module('../../../project-context/service', serviceModuleMock)

const { registerFileEditHandlers } = await import('../file-edit')
const { dispatchFileEdit } = await import('../../../file-edit/write-pipeline')
const { publishProjectFileEdit, flushPendingUploadsBeforeQuit, syncPendingUploads } = await import('../../../file-edit/project-sync')
const { resetPendingUploadsForTests, listPendingUploads } = await import('../../../file-edit/journal')
const { recordChangeSet, listChangeSetsFor, resetChangeSetStoreForTests, changeSetMirrorPathForTests } = await import('../../../file-edit/change-set-store')
const { readJsonFileSync } = await import('@polo-ai/shared/utils')

const deps = {
  platform: { logger: { warn: () => {}, error: () => {} } },
} as unknown as HandlerDeps
const ctx = { clientId: 'test-client', workspaceId: 'ws-1', webContentsId: null }

/** A fake RpcServer capturing the registered handler fns. */
function captureHandlers(): Map<string, (ctx: unknown, input: unknown) => Promise<unknown>> {
  const handlers = new Map<string, (ctx: unknown, input: unknown) => Promise<unknown>>()
  registerFileEditHandlers({
    handle: (channel: string, fn: (ctx: unknown, input: unknown) => Promise<unknown>) => {
      handlers.set(channel, fn)
    },
  } as never, deps)
  return handlers
}

const PLAN_CONTENT = '# plan\n'
const PLAN_DIR = mkdtempSync(join(tmpdir(), 'polo450-sync-'))
const PLAN_RAW = join(PLAN_DIR, 'plan.md')
writeFileSync(PLAN_RAW, PLAN_CONTENT)
// The change-set store keys by the REAL path — macOS /var is /private/var.
const PLAN_PATH = (await import('fs')).realpathSync.native(PLAN_RAW)
const PLAN_REV = (await import('crypto')).createHash('sha256').update(readFileSync(PLAN_PATH)).digest('hex')

const FILE_EDIT_CHANNEL = 'file:edit'

async function callFileEdit(request: FileEditRequest): Promise<FileEditResponse> {
  const handlers = captureHandlers()
  const handler = handlers.get(FILE_EDIT_CHANNEL)
  if (!handler) throw new Error('file:edit handler not registered')
  return (await handler(ctx, request)) as FileEditResponse
}

function pcError(code: string, message: string, details?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { code, ...(details ? { details } : {}) })
}

beforeEach(() => {
  resetPendingUploadsForTests()
  resetChangeSetStoreForTests()
  uploadCalls = []
  uploadError = null
  uploadAnswer = { asset: { id: 'asset-1', name: 'plan.md', currentVersion: 7, revision: 41 } }
  getAssetError = null
  getAssetCalls = 0
  getAssetAnswer = { asset: { id: 'asset-1', revision: 40, current: { version: 6, checksumSha256: PLAN_REV } } }
})

describe('POO-450 U13: syncPending targeted publish', () => {
  it('publishes the targeted file with CAS revision + editedInPlace and drains the journal', async () => {
    const response = await callFileEdit({
      op: 'syncPending',
      path: PLAN_PATH,
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      expectedRevision: 40,
    })
    expect(response.op).toBe('syncPending')
    if (response.op !== 'syncPending') return
    expect(response.result.attempted).toBe(1)
    expect(response.result.remaining).toBe(0)
    expect(response.result.result?.status).toBe('published')
    if (response.result.result?.status !== 'published') return
    expect(response.result.result.version).toBe(7)
    expect(response.result.result.revision).toBe(41)
    // The stub saw the CAS + in-place markers.
    expect(uploadCalls.length).toBe(1)
    expect(uploadCalls[0]?.assetId).toBe('asset-1')
    expect(uploadCalls[0]?.expectedRevision).toBe(40)
    expect(uploadCalls[0]?.editedInPlace).toBe(true)
    expect(uploadCalls[0]?.mode).toBe('replace')
    // The journal entry is gone after success.
    expect(listPendingUploads().length).toBe(0)
  })

  it('a pc_revision_conflict answers STRUCTURED (currentRevision) and the journal entry STAYS', async () => {
    uploadError = pcError('pc_revision_conflict', 'revision moved', { currentRevision: 42 })
    const response = await callFileEdit({
      op: 'syncPending',
      path: PLAN_PATH,
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      expectedRevision: 40,
    })
    expect(response.op).toBe('syncPending')
    if (response.op !== 'syncPending') return
    expect(response.result.result?.status).toBe('conflict')
    if (response.result.result?.status !== 'conflict') return
    expect(response.result.result.currentRevision).toBe(42)
    // The journal keeps the entry — the renderer's three-option owns it.
    expect(listPendingUploads().length).toBe(1)
    // A journal-wide retry (no targeting) reports the conflict with realPath.
    const wide = await callFileEdit({ op: 'syncPending' })
    if (wide.op !== 'syncPending') return
    const conflicts = wide.result.conflicts ?? []
    expect(conflicts.length).toBe(1)
    expect(conflicts[0]?.realPath).toBe(PLAN_PATH)
    expect(conflicts[0]?.currentRevision).toBe(42)
  })

  it('a transport failure keeps the entry queued without throwing', async () => {
    uploadError = pcError('pc_network_unreachable', 'offline')
    const response = await callFileEdit({
      op: 'syncPending',
      path: PLAN_PATH,
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      baselineChecksumSha256: PLAN_REV,
    })
    if (response.op !== 'syncPending') return
    expect(response.result.attempted).toBe(1)
    expect(response.result.remaining).toBe(1)
    expect(response.result.result).toBeUndefined()
    expect(listPendingUploads().length).toBe(1)
  })

  it('a publishProjectFileEdit missing file answers missing (no throw)', async () => {
    const result = await publishProjectFileEdit({
      realPath: '/nonexistent/polo450/plan.md',
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      expectedRevision: 40,
      reason: 'self-save',
    }, { deps, ctx })
    expect(result.status).toBe('missing')
  })
})

describe('POO-450 U13: before-quit bounded drain', () => {
  it('drains journaled entries within the bound', async () => {
    const { enqueuePendingUpload } = await import('../../../file-edit/journal')
    enqueuePendingUpload({
      realPath: PLAN_PATH,
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      expectedRevision: 39,
      name: 'plan.md',
      mime: 'text/markdown',
      sizeBytes: PLAN_CONTENT.length,
      checksumSha256: PLAN_REV,
      reason: 'self-save',
    })
    const outcome = await flushPendingUploadsBeforeQuit({ deps, ctx }, 3_000)
    expect(outcome).toEqual({ drained: true, attempted: 1, remaining: 0 })
  })

  it('a hung upload times out at the bound without throwing', async () => {
    const { enqueuePendingUpload } = await import('../../../file-edit/journal')
    enqueuePendingUpload({
      realPath: PLAN_PATH,
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      baselineChecksumSha256: PLAN_REV,
      name: 'plan.md',
      mime: 'text/markdown',
      sizeBytes: PLAN_CONTENT.length,
      checksumSha256: PLAN_REV,
      reason: 'self-save',
    })
    uploadError = null
    mock.module('../../../project-context/service', () => ({
      pcUploadFile: () => new Promise(() => { /* never settles */ }),
      pcGetAsset: async () => getAssetAnswer,
    }))
    const startedAt = Date.now()
    const outcome = await flushPendingUploadsBeforeQuit({ deps, ctx }, 500)
    expect(Date.now() - startedAt).toBeLessThan(4_000)
    expect(outcome.drained).toBe(false)
    if (!outcome.drained) expect(outcome.reason).toBe('timeout')
    // The journal survives — the next 启动补传 retries.
    expect(listPendingUploads().length).toBe(1)
    // Restore the answering stub for later tests.
    mock.module('../../../project-context/service', serviceModuleMock)
  })

  it('review P1-7: the flush ctx resolves the WORKSPACE from the journal entry', async () => {
    const { enqueuePendingUpload } = await import('../../../file-edit/journal')
    enqueuePendingUpload({
      realPath: PLAN_PATH,
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      workspaceId: 'ws-42',
      expectedRevision: 39,
      name: 'plan.md',
      mime: 'text/markdown',
      sizeBytes: PLAN_CONTENT.length,
      checksumSha256: PLAN_REV,
      reason: 'self-save',
    })
    // A NULL-workspace ctx (the before-quit construction) must still reach
    // the upload with the ENTRY's workspace.
    await flushPendingUploadsBeforeQuit({ deps, ctx: { clientId: 'main-before-quit', workspaceId: null, webContentsId: null } }, 3_000)
    expect(uploadCalls.length).toBe(1)
    expect(uploadCalls[0]?.ctxWorkspaceId).toBe('ws-42')
    expect(uploadCalls[0]?.expectedRevision).toBe(39)
  })

  it('review P1-7: a scope-gate refusal does NOT burn the entry attempts', async () => {
    const { enqueuePendingUpload, listPendingUploads } = await import('../../../file-edit/journal')
    enqueuePendingUpload({
      realPath: PLAN_PATH,
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      expectedRevision: 39,
      name: 'plan.md',
      mime: 'text/markdown',
      sizeBytes: PLAN_CONTENT.length,
      checksumSha256: PLAN_REV,
      reason: 'self-save',
    })
    uploadError = pcError('workspace_context_mismatch', 'Workspace context mismatch')
    await syncPendingUploads({ deps, ctx })
    const after = listPendingUploads().find((e) => e.assetId === 'asset-1')!
    expect(after.attempts).toBe(0)
    // A transport failure DOES count (transient — the poison guard is for it).
    uploadError = pcError('pc_network_unreachable', 'offline')
    await syncPendingUploads({ deps, ctx })
    expect(listPendingUploads().find((e) => e.assetId === 'asset-1')!.attempts).toBe(1)
  })
})

describe('POO-450 review P1-6 + R3 #2: publish never goes out blind (CAS or validated baseline)', () => {
  it('publishes with the fetched CAS when the caller\'s BASELINE matches the server checksum', async () => {
    const result = await publishProjectFileEdit({
      realPath: PLAN_PATH,
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      baselineChecksumSha256: PLAN_REV,
      reason: 'ai-edit',
      // expectedRevision deliberately omitted — the baseline validates
    }, { deps, ctx })
    expect(result.status).toBe('published')
    expect(uploadCalls.length).toBe(1)
    expect(uploadCalls[0]?.expectedRevision).toBe(40) // from pcGetAsset, NEVER 0/undefined
    // the journal entry is gone after the success
    const { listPendingUploads } = await import('../../../file-edit/journal')
    expect(listPendingUploads().length).toBe(0)
  })

  it('R3 #2: WITHOUT a baseline the publish fails closed to retry — never blind', async () => {
    const result = await publishProjectFileEdit({
      realPath: PLAN_PATH,
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      reason: 'ai-edit',
      // no expectedRevision AND no baselineChecksumSha256
    }, { deps, ctx })
    expect(result.status).toBe('retry')
    expect(uploadCalls.length).toBe(0) // never a blind upload
    // The old fallback (fetch the CURRENT revision and CAS against it) is
    // gone: a stale local copy would have sailed straight over a colleague's
    // newer version. It did not even reach pcGetAsset.
    expect(getAssetCalls).toBe(0)
    // the journal keeps the entry for the next sync
    const { listPendingUploads } = await import('../../../file-edit/journal')
    expect(listPendingUploads().length).toBe(1)
  })

  it('R3 #2: a STALE local copy (baseline ≠ server checksum) answers STRUCTURED conflict and keeps the journal entry', async () => {
    // The colleague published newer bytes (checksum "d"…) after this copy
    // was based on PLAN_REV — publishing would silently replace them.
    getAssetAnswer = { asset: { id: 'asset-1', revision: 44, current: { version: 8, checksumSha256: 'd'.repeat(64) } } }
    const result = await publishProjectFileEdit({
      realPath: PLAN_PATH,
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      baselineChecksumSha256: PLAN_REV,
      reason: 'ai-edit',
    }, { deps, ctx })
    expect(result.status).toBe('conflict')
    expect((result as { currentRevision?: number }).currentRevision).toBe(44)
    expect(uploadCalls.length).toBe(0) // the overwrite never left the machine
    // The journal entry STAYS — the renderer's three-option card owns it.
    const { listPendingUploads } = await import('../../../file-edit/journal')
    const entry = listPendingUploads()[0]
    expect(entry).toBeDefined()
    expect(entry?.baselineChecksumSha256).toBe(PLAN_REV)
  })

  it('answers retry when the server checksum is unavailable (cannot validate, never blind)', async () => {
    getAssetAnswer = { asset: { id: 'asset-1', revision: 40 } } // no current.checksumSha256
    const result = await publishProjectFileEdit({
      realPath: PLAN_PATH,
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      baselineChecksumSha256: PLAN_REV,
      reason: 'ai-edit',
    }, { deps, ctx })
    expect(result.status).toBe('retry')
    expect(uploadCalls.length).toBe(0)
  })

  it('answers retry/unavailable WITHOUT uploading when the revision cannot be resolved', async () => {
    getAssetError = pcError('pc_network_unreachable', 'offline')
    const result = await publishProjectFileEdit({
      realPath: PLAN_PATH,
      productSpaceId: 'sp1',
      projectId: 'pj1',
      assetId: 'asset-1',
      baselineChecksumSha256: PLAN_REV,
      reason: 'ai-edit',
    }, { deps, ctx })
    expect(result.status).toBe('retry')
    expect(uploadCalls.length).toBe(0) // never a blind upload
    // the journal keeps the entry for the next sync
    const { listPendingUploads } = await import('../../../file-edit/journal')
    expect(listPendingUploads().length).toBe(1)
  })
})

describe('POO-450 U13 并入项 A: changeSets markUndone end-to-end', () => {
  it('dispatches into the store, persists the mirror, and list answers undone', async () => {
    const records = [
      {
        id: 'tool1:1',
        anchor: { kind: 'text' as const, line: 1, col: 1 },
        before: 'a',
        after: 'b',
        op: 'replace-text' as const,
        locate: { line: 1 },
      },
      {
        id: 'tool1:2',
        anchor: { kind: 'text' as const, line: 2, col: 1 },
        before: 'c',
        after: 'd',
        op: 'replace-text' as const,
        locate: { line: 2 },
      },
    ]
    recordChangeSet({ realPath: PLAN_PATH, toolUseId: 'tool1', records })
    const mirrorBefore = readJsonFileSync<{ sets: Array<{ undoneIds: string[] }> }>(changeSetMirrorPathForTests(PLAN_PATH))
    expect(mirrorBefore.sets[0]?.undoneIds).toEqual([])

    // Through the PIPELINE dispatch (the same code the RPC handler calls).
    const response = await dispatchFileEdit({
      op: 'changeSets',
      action: 'markUndone',
      path: PLAN_PATH,
      changeSetId: 'tool1',
      recordIds: ['tool1:1'],
    }, { workspaceId: 'ws-1', workspaceDir: undefined, logger: {} })
    expect(response.op).toBe('changeSets')
    if (response.op !== 'changeSets' || !('updated' in response.result)) return
    expect(response.result.updated?.undoneIds).toEqual(['tool1:1'])

    // The mirror file carries the undone id — a restarted client reads it.
    const mirror = readJsonFileSync<{ sets: Array<{ undoneIds: string[] }> }>(changeSetMirrorPathForTests(PLAN_PATH))
    expect(mirror.sets[0]?.undoneIds).toEqual(['tool1:1'])

    // The list op answers the same truth.
    const list = await dispatchFileEdit({ op: 'changeSets', action: 'list', path: PLAN_PATH }, { workspaceId: 'ws-1', workspaceDir: undefined, logger: {} })
    if (list.op !== 'changeSets' || !('sets' in list.result)) return
    expect(list.result.sets[0]?.undoneIds).toEqual(['tool1:1'])
    expect(listChangeSetsFor(PLAN_PATH)[0]?.undoneIds).toEqual(['tool1:1'])
  })

  it('unknown set ids answer updated: null without throwing', async () => {
    const response = await dispatchFileEdit({
      op: 'changeSets',
      action: 'markUndone',
      path: PLAN_PATH,
      changeSetId: 'ghost',
      recordIds: ['ghost:1'],
    }, { workspaceId: 'ws-1', workspaceDir: undefined, logger: {} })
    if (response.op !== 'changeSets' || !('updated' in response.result)) return
    expect(response.result.updated).toBeNull()
  })

  it('strict schema rejects a markUndone with unknown keys', async () => {
    const handlers = captureHandlers()
    const handler = handlers.get(FILE_EDIT_CHANNEL)
    expect(handler).toBeDefined()
    await expect(async () => {
      await handler?.(ctx, { op: 'changeSets', action: 'markUndone', path: PLAN_PATH, changeSetId: 'x', recordIds: ['a'], extra: true })
    }).toThrow()
  })

  it('the mirror file exists on disk after the store write', () => {
    recordChangeSet({ realPath: PLAN_PATH, toolUseId: 'tool2', records: [] })
    expect(existsSync(changeSetMirrorPathForTests(PLAN_PATH))).toBe(true)
  })
})
