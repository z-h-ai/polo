import { afterAll, afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { setupI18n } from '@polo-ai/shared/i18n'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SaveToProjectEntryActions } from '@polo-ai/ui'

/**
 * POO-367 review round (P1-2 → P2-1) — the ChatPage entry-actions adapter:
 * `createSaveToProjectEntryActions` + `resolveSaveToProjectUploadPath`.
 * Pinned here because this is where the PFU-05 bug lived (relative display
 * paths handed to a file-reading layer that only accepts absolute paths).
 *
 * This round uses the REAL resolver (resolveChatOpenFilePath) against a REAL
 * directory layout — session folder with a `data/` artifact, workspace root,
 * working directory — so the baseline order (session folder → working
 * directory → workspace root) is pinned against actual disk behavior, not a
 * mock that would rubber-stamp whichever baseline we assumed.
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

const { createSaveToProjectEntryActions, resolveSaveToProjectUploadPath } = await import('../save-to-project-entry-actions')
const { subscribeUploadStatus, getUploadStatusVersion, setSaveToProjectBridge, getSaveToProjectBridge, setSaveToProjectSidebarOpener } = await import('../useProjectFileUpload')
const { basenameOfPath } = await import('../asset-upload-prep')

// macOS tmp is symlinked (/var → /private/var) — put the layout under HOME
// like the server-core fixtures do, so real-path judgments hold.
const ROOT = mkdtempSync(join(homedir(), '.polo-poo367-adapter-'))
const SESSION_DIR = mkdtempSync(join(ROOT, 'sess-'))
const DATA_DIR = join(SESSION_DIR, 'data')
mkdirSync(DATA_DIR, { recursive: true })
const WORK_DIR = mkdtempSync(join(ROOT, 'work-'))
const WORKSPACE_DIR = mkdtempSync(join(ROOT, 'ws-'))
const ARTIFACT = join(DATA_DIR, '方案.md')
writeFileSync(ARTIFACT, '# 方案\n正文')

afterEach(() => {
  setSaveToProjectBridge(null)
  setSaveToProjectSidebarOpener(null)
})

afterAll(() => {
  try {
    rmSync(ROOT, { recursive: true, force: true })
  } catch {
    // best-effort
  }
})

function makeRecords(): { uploads: Array<{ filePath: string; originKey?: string }>; textSaves: Array<{ textContent: string; originKey?: string }>; viewed: string[] } {
  return { uploads: [], textSaves: [], viewed: [] }
}

function makeInput(records: ReturnType<typeof makeRecords>) {
  return {
    uploadFile: async (input: { filePath: string; originKey?: string }) => {
      records.uploads.push(input)
      // Simulate the real read layer: the file must EXIST at the handed path.
      if (!existsSync(input.filePath)) {
        throw new Error(`no such file: ${input.filePath}`)
      }
      return { status: 'uploaded' as const, asset: { id: 'up-1' } as never, mode: 'create' as const }
    },
    beginTextSave: (input: { textContent: string; suggestedName?: string; originKey?: string }) => {
      records.textSaves.push({ textContent: input.textContent, originKey: input.originKey })
    },
    statusOf: () => null,
    onViewAsset: (assetId: string) => {
      records.viewed.push(assetId)
    },
    resolvePath: (path: string) => resolveSaveToProjectUploadPath(path, {
      sessionFolderPath: SESSION_DIR,
      workingDirectory: WORK_DIR,
      workspaceRoot: WORKSPACE_DIR,
    }),
  }
}

describe('resolveSaveToProjectUploadPath (POO-367 review P2-1: session folder first)', () => {
  it('resolves the DEC-02 ④ form (data/方案.md) against the SESSION folder, hitting a REAL file', () => {
    const resolved = resolveSaveToProjectUploadPath('data/方案.md', {
      sessionFolderPath: SESSION_DIR,
      workingDirectory: WORK_DIR,
      workspaceRoot: WORKSPACE_DIR,
    })
    expect(resolved).toBe(ARTIFACT)
    expect(existsSync(resolved)).toBe(true)
    expect(readFileSync(resolved, 'utf8')).toContain('方案')
  })

  it('without a session folder it falls back to workingDirectory, then workspaceRoot', () => {
    expect(resolveSaveToProjectUploadPath('notes.md', {
      sessionFolderPath: null,
      workingDirectory: WORK_DIR,
      workspaceRoot: WORKSPACE_DIR,
    })).toBe(join(WORK_DIR, 'notes.md'))
    expect(resolveSaveToProjectUploadPath('notes.md', {
      sessionFolderPath: null,
      workingDirectory: null,
      workspaceRoot: WORKSPACE_DIR,
    })).toBe(join(WORKSPACE_DIR, 'notes.md'))
    // No baseline at all → the path passes through untouched (the read layer
    // will honestly fail on it).
    expect(resolveSaveToProjectUploadPath('notes.md', {})).toBe('notes.md')
  })

  it('absolute forms pass through untouched (the resolver contract)', () => {
    expect(resolveSaveToProjectUploadPath(ARTIFACT, {
      sessionFolderPath: SESSION_DIR, workingDirectory: WORK_DIR, workspaceRoot: WORKSPACE_DIR,
    })).toBe(ARTIFACT)
  })
})

describe('createSaveToProjectEntryActions (POO-367 review P1-2)', () => {
  it('resolves a relative display path against the session folder so the REAL read layer finds the file', async () => {
    const records = makeRecords()
    const actions: SaveToProjectEntryActions = createSaveToProjectEntryActions(makeInput(records))
    await actions.uploadFile('data/方案.md')
    expect(records.uploads).toEqual([
      { filePath: ARTIFACT, originKey: 'file:data/方案.md' },
    ])
  })

  it('keeps the ORIGINAL spelling in the originKey (green state independent of resolution)', async () => {
    const records = makeRecords()
    const actions = createSaveToProjectEntryActions(makeInput(records))
    await actions.uploadFile('data/方案.md')
    expect(records.uploads[0]?.originKey).toBe('file:data/方案.md')
    // And the basename the controller derives from the resolved path matches
    // the file on disk.
    expect(basenameOfPath(records.uploads[0]?.filePath ?? '')).toBe('方案.md')
  })

  it('respects an EXPLICIT originKey (the footer calls turn-scoped)', async () => {
    const records = makeRecords()
    const actions = createSaveToProjectEntryActions(makeInput(records))
    await actions.uploadFile(ARTIFACT, 'turn:m1:file:/tmp/方案.md')
    expect(records.uploads).toEqual([
      { filePath: ARTIFACT, originKey: 'turn:m1:file:/tmp/方案.md' },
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

describe('POO-455: green-state navigation opens the conversation right pane first (LIB-SAVE-03)', () => {
  function makeSidebarHarness(): { input: ReturnType<typeof makeRecords>; opened: string[] } {
    const records = makeRecords()
    const opened: string[] = []
    return { input: records, opened }
  }

  it('a live controller opener wins: the asset id rides the right-pane channel, the host navigation stays idle', () => {
    const { input, opened } = makeSidebarHarness()
    const actions = createSaveToProjectEntryActions(makeInput(input))
    setSaveToProjectSidebarOpener((assetId) => {
      opened.push(assetId)
      return true
    })
    actions.onViewAsset('asset-side-1')
    expect(opened).toEqual(['asset-side-1'])
    expect(input.viewed).toEqual([])
  })

  it('with no live opener (or one that declines) the host files-view navigation stays the fallback', () => {
    const first = makeSidebarHarness()
    const actions = createSaveToProjectEntryActions(makeInput(first.input))
    // No opener published at all (personal session / no controller).
    actions.onViewAsset('asset-fallback-1')
    expect(first.opened).toEqual([])
    expect(first.input.viewed).toEqual(['asset-fallback-1'])
    // An opener that declines (no scope/browser area) falls back too.
    const second = makeSidebarHarness()
    const actions2 = createSaveToProjectEntryActions(makeInput(second.input))
    setSaveToProjectSidebarOpener(() => false)
    actions2.onViewAsset('asset-fallback-2')
    expect(second.input.viewed).toEqual(['asset-fallback-2'])
  })
})
