import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { setupI18n } from '@polo-ai/shared/i18n'
import type { SaveToProjectEntryActions } from '@polo-ai/ui'

/**
 * POO-367 review round (P1-2) — the ChatPage entry-actions adapter:
 * `createSaveToProjectEntryActions`. Pinned here because this is where the
 * PFU-05 bug lived: FileLinkContextMenu hands over the classify layer's
 * DISPLAY path, which may be session-RELATIVE, and the file-reading layer
 * only accepts absolute paths. The adapter resolves through the host's
 * session baseline BEFORE the controller while the originKey keeps the
 * ORIGINAL spelling (the per-turn green state must not depend on how the
 * path got spelled).
 * Run per-file: `bun test ./apps/electron/src/renderer/components/project-context/__tests__/save-to-project-entry-actions.isolated.ts`
 */

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

mock.module('sonner', () => ({
  toast: Object.assign((message: string) => message, { success: () => {}, error: () => {} }),
  Toaster: () => null,
}))
mock.module('@/lib/client-workbench-style', () => ({
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))

const { createSaveToProjectEntryActions } = await import('../save-to-project-entry-actions')
const { subscribeUploadStatus, getUploadStatusVersion, setSaveToProjectBridge, getSaveToProjectBridge } = await import('../useProjectFileUpload')

afterEach(() => {
  setSaveToProjectBridge(null)
})

function makeRecords(): { uploads: Array<{ filePath: string; originKey?: string }>; textSaves: Array<{ textContent: string; originKey?: string }>; viewed: string[] } {
  return { uploads: [], textSaves: [], viewed: [] }
}

function makeInput(records: ReturnType<typeof makeRecords>) {
  return {
    uploadFile: async (input: { filePath: string; originKey?: string }) => {
      records.uploads.push(input)
      return { status: 'uploaded' as const, asset: { id: 'up-1' } as never, mode: 'create' as const }
    },
    beginTextSave: (input: { textContent: string; suggestedName?: string; originKey?: string }) => {
      records.textSaves.push({ textContent: input.textContent, originKey: input.originKey })
    },
    statusOf: () => null,
    onViewAsset: (assetId: string) => {
      records.viewed.push(assetId)
    },
    // Mirrors the REAL resolveChatOpenFilePath join (it never folds ../ —
    // the filesystem layer does that at read time).
    resolvePath: (path: string) => (path.startsWith('/') ? path : `/sessions/s1/${path}`),
  }
}

describe('createSaveToProjectEntryActions (POO-367 review P1-2)', () => {
  it('resolves a RELATIVE display path against the session baseline before the controller', async () => {
    const records = makeRecords()
    const actions: SaveToProjectEntryActions = createSaveToProjectEntryActions(makeInput(records))
    await actions.uploadFile('docs/方案.md')
    expect(records.uploads).toEqual([
      { filePath: '/sessions/s1/docs/方案.md', originKey: 'file:docs/方案.md' },
    ])
  })

  it('keeps the ORIGINAL spelling in the originKey while uploading the resolved path', async () => {
    const records = makeRecords()
    const actions = createSaveToProjectEntryActions(makeInput(records))
    await actions.uploadFile('../outside/泄漏.md')
    // The resolver joins without folding (the real baseline's semantics —
    // the filesystem resolves .. at read time); the originKey stays the
    // caller's spelling either way.
    expect(records.uploads[0]?.filePath).toBe('/sessions/s1/../outside/泄漏.md')
    expect(records.uploads[0]?.originKey).toBe('file:../outside/泄漏.md')
  })

  it('respects an EXPLICIT originKey (the footer calls turn-scoped) and absolute paths pass through', async () => {
    const records = makeRecords()
    const actions = createSaveToProjectEntryActions(makeInput(records))
    await actions.uploadFile('/tmp/方案.md', 'turn:m1:file:/tmp/方案.md')
    expect(records.uploads).toEqual([
      { filePath: '/tmp/方案.md', originKey: 'turn:m1:file:/tmp/方案.md' },
    ])
  })

  it('beginTextSave / statusOf / onViewAsset pass through; the store seams are the module functions', () => {
    const records = makeRecords()
    const actions = createSaveToProjectEntryActions(makeInput(records))
    actions.beginTextSave({ textContent: '# 方案', originKey: 'turn:m2' })
    expect(records.textSaves).toEqual([{ textContent: '# 方案', originKey: 'turn:m2' }])
    expect(actions.statusOf('anything')).toBeNull()
    actions.onViewAsset('asset-7')
    expect(records.viewed).toEqual(['asset-7'])
    expect(actions.subscribeStatus).toBe(subscribeUploadStatus)
    expect(actions.getStatusVersion).toBe(getUploadStatusVersion)
  })

  it('the module bridge seam stays null unless a project-scoped host publishes (P2-7f)', () => {
    expect(getSaveToProjectBridge()).toBeNull()
    setSaveToProjectBridge({
      uploadFile: async () => ({ status: 'unavailable' }),
      statusOf: () => null,
      subscribe: () => () => {},
      getVersion: () => 0,
    })
    expect(getSaveToProjectBridge()).not.toBeNull()
    setSaveToProjectBridge(null)
    expect(getSaveToProjectBridge()).toBeNull()
  })
})
