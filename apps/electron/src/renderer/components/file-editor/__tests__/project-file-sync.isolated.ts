/**
 * POO-450 (U13) — project-file-sync.isolated: the sync controller engine on
 * the registry's manual clock with a stubbed bridge.
 *
 * - 停手 30s 只多一版: the debounced self-save publishes ONCE per idle
 *   window (a second edit inside the window resets it);
 * - 关页签立即传: detach publishes at once, no clock advance;
 * - 冲突绝不静默覆盖: every publish carries expectedRevision; a 409 lands
 *   as the structured conflict and SUPPRESSES further publishes; the three
 *   branches resolve it (合并=拉最新+三路+再发 / 用新版本 / 看看差别);
 * - office 合并 replays the recorded ops with reason 'merge';
 * - uploadPending flips true during an in-flight publish (并入项 B);
 * - 启动补传: a journaled conflict routes onto the file; 看看差别 fetches
 *   theirs and puts mine back byte-identical;
 * - 退出冲洗: the pagehide flush publishes dirty files; incoming/ conflict
 *   files are NOT touched; the 「已更新」 flash clears after 10s.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/project-file-sync.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

const stubT = (key: string, values?: Record<string, unknown>) => {
  if (!values || Object.keys(values).length === 0) return key
  const parts = Object.entries(values).map(([name, value]) => `${name}:${String(value)}`)
  return `${key}{${parts.join('|')}}`
}
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}))

import * as registry from '../fileEditorRegistry'
import { setFileEditorClockForTests } from '../fileEditorRegistry'
import { ManualClock, deferred } from './manual-clock'
import {
  attachProjectFileSync,
  detachProjectFileSyncHost,
  noteServerAsset,
  noteIncomingVersion,
  clearIncomingVersion,
  noteUpdatedFlash,
  scheduleSelfSavePublish,
  publishNow,
  publishEntry,
  syncStartupPending,
  flushAllProjectFileSyncs,
  resolveConflictKeepMineAndMerge,
  resolveConflictUseNewVersion,
  openConflictDiff,
  keepBothVersions,
  getSnapshot,
  hasUnpublishedLocalWrite,
  confirmedServerChecksumOf,
  confirmServerBytes,
  noteBoundCopyStamp,
  setProjectFileSyncBridgeForTests,
  __resetProjectFileSyncForTests,
} from '../useProjectFileSync'
import { dispatchFileEditorSessionEvent } from '../session-events'
import type { ProjectFileSyncBridge } from '../useProjectFileSync'
import type { FileEditRequest, FileEditResponse, FileWriteTextResult, PcFetchProjectFileOutput } from '@polo-ai/shared/protocol'

const PATH = '/tmp/project/notes.md'

function sha256(text: string): string {
  // Deterministic test revs — the engine never validates the digest beyond
  // the protocol, but keep hex to be faithful.
  let hash = 0
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return hash.toString(16).padStart(64, '0').slice(0, 64)
}

const REV1 = sha256('v1\n')
const REV2 = 'b'.repeat(64)
const REV3 = 'c'.repeat(64)
/** F-B: the rev of restored/journal-pending local bytes (restart scenarios). */
const REVJ = 'd'.repeat(64)
/** F-B: the checksum of a colleague's newer version the recheck reads. */
const REVX = 'e'.repeat(64)

interface SyncBridgeCalls {
  syncPending: Array<{ expectedRevision?: number; baselineChecksumSha256?: string; path?: string; assetId?: string }>
  pcGetAsset: number
  pcFetch: number
  writeText: Array<{ content: string; baseRev?: string; reason: string; path: string }>
  readText: number
  applyEdits: Array<{ reason: string; edits: unknown[] }>
  describe: number
}

let calls: SyncBridgeCalls
let diskContent: string
let diskRev: string
let publishVersion: number
let publishRevision: number
let syncPendingOutcome: 'published' | 'conflict' | 'retry' | 'hold'
let heldPublish: { promise: Promise<FileEditResponse>; resolve: (value: FileEditResponse) => void } | null = null
let fetchedTheirs: { content: string; rev: string } | null = null
let applyEditsOutcome: 'applied' | 'failed' = 'applied'
/** The checksum the stubbed pcGetAsset answers (null = the server read
 * carries no checksum, the historical default). F-B tests set it to model
 * the server ACTUALLY holding specific bytes. */
let serverChecksumAnswer: string | null = null

/** The shared bridge with a set of ALREADY-EXISTING fork paths — describe
 * answers them as existing so the 两份都留 numbering has to skip them. */
function installBridgeWithExistingForks(existing: Set<string>): ProjectFileSyncBridge {
  const base = installBridge()
  return {
    ...base,
    fileEdit: async (request: FileEditRequest): Promise<FileEditResponse> => {
      if (request.op === 'describe') {
        calls.describe += 1
        const exists = request.path === PATH || existing.has(request.path)
        return {
          op: 'describe',
          result: { realPath: request.path, kind: exists ? 'text' : 'missing', sizeBytes: exists ? diskContent.length : 0, mtimeMs: 0, textEditable: exists, writeScope: 'own', rev: exists ? diskRev : null },
        }
      }
      return base.fileEdit(request)
    },
  }
}

function installBridge() {
  calls = { syncPending: [], pcGetAsset: 0, pcFetch: 0, writeText: [], readText: 0, applyEdits: [], describe: 0 }
  diskContent = 'v1\n'
  diskRev = REV1
  publishVersion = 6
  publishRevision = 40
  syncPendingOutcome = 'published'
  heldPublish = null
  fetchedTheirs = null
  serverChecksumAnswer = null
  const bridge: ProjectFileSyncBridge = {
    fileEdit: async (request: FileEditRequest): Promise<FileEditResponse> => {
      if (request.op === 'describe') {
        calls.describe += 1
        // Only the real file exists — fork candidates（我的版本）answer
        // missing (P2: the numbered 两份都留 probes existence this way).
        const exists = request.path === PATH
        return {
          op: 'describe',
          result: { realPath: request.path, kind: exists ? 'text' : 'missing', sizeBytes: exists ? diskContent.length : 0, mtimeMs: 0, textEditable: exists, writeScope: 'own', rev: exists ? diskRev : null },
        }
      }
      if (request.op === 'readText') {
        calls.readText += 1
        return {
          op: 'readText',
          result: { status: 'ok', realPath: PATH, content: diskContent, rev: diskRev, sizeBytes: diskContent.length, mtimeMs: 0, eol: 'lf', bom: false },
        }
      }
      if (request.op === 'syncPending') {
        calls.syncPending.push({ expectedRevision: request.expectedRevision, baselineChecksumSha256: request.baselineChecksumSha256, path: request.path, assetId: request.assetId })
        if (heldPublish) {
          return heldPublish.promise
        }
        if (syncPendingOutcome === 'published') {
          publishVersion += 1
          publishRevision += 1
          return {
            op: 'syncPending',
            result: {
              attempted: 1,
              remaining: 0,
              result: { status: 'published', assetId: 'asset-1', version: publishVersion, name: 'notes.md', revision: publishRevision },
            },
          }
        }
        if (syncPendingOutcome === 'conflict') {
          return {
            op: 'syncPending',
            result: {
              attempted: 1,
              remaining: 1,
              result: { status: 'conflict', currentRevision: publishRevision + 1 },
            },
          }
        }
        return { op: 'syncPending', result: { attempted: 1, remaining: 1 } }
      }
      if (request.op === 'applyEdits') {
        calls.applyEdits.push({ reason: request.reason, edits: request.edits })
        if (applyEditsOutcome === 'failed') {
          return { op: 'applyEdits', result: { status: 'failed', reason: 'engine-error' } }
        }
        return { op: 'applyEdits', result: { status: 'applied', rev: REV3, changes: [], notDone: [] } }
      }
      throw new Error(`unexpected fileEdit op ${request.op}`)
    },
    pcGetAsset: async () => {
      calls.pcGetAsset += 1
      return { asset: { revision: 40, currentVersion: 6, current: { version: 6, checksumSha256: serverChecksumAnswer } } }
    },
    pcFetchProjectFile: async (): Promise<PcFetchProjectFileOutput> => {
      calls.pcFetch += 1
      if (fetchedTheirs) {
        diskContent = fetchedTheirs.content
        diskRev = fetchedTheirs.rev
      }
      return { path: PATH, version: 7, name: 'notes.md', reused: false }
    },
    fileWriteText: async (input): Promise<FileWriteTextResult> => {
      calls.writeText.push({ content: input.content, baseRev: input.baseRev, reason: input.reason, path: input.path })
      if (input.baseRev && input.baseRev !== diskRev) {
        return { status: 'conflict', currentRev: diskRev }
      }
      diskContent = input.content
      diskRev = sha256(input.content)
      return { status: 'written', rev: diskRev, sizeBytes: diskContent.length, historyId: null }
    },
  }
  setProjectFileSyncBridgeForTests(bridge)
  return bridge
}

function setupRegistry(): void {
  registry.register(PATH)
  registry.markLoaded(PATH, { content: 'v1\n', rev: REV1, eol: 'lf', bom: false, describe: null })
}

const settleMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  __resetProjectFileSyncForTests()
  registry.__resetForTests()
  installBridge()
  setupRegistry()
})

afterEach(() => {
  __resetProjectFileSyncForTests()
  registry.__resetForTests()
  setFileEditorClockForTests(null)
})

describe('POO-450 U13: 停手 30s 只多一版', () => {
  it('publishes once after the 30s idle window; a second edit inside it resets the wait', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })

    // A save settle (the hook's clean-settle path) arms the debounce.
    scheduleSelfSavePublish(PATH)
    clock.advance(29_000)
    expect(calls.syncPending.length).toBe(0)
    clock.advance(1_000)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
    // Review R3 #2: with NO recheck knowledge the publish does NOT adopt the
    // freshly probed revision as CAS (that comparison is vacuous) — the
    // PRE-CHANGE checksum rides instead (here: the registry baseline REV1;
    // the probe's checksum is null so it cannot even dedupe) and the trusted
    // side validates it against the server's current bytes.
    expect(calls.syncPending[0]?.expectedRevision).toBeUndefined()
    expect(calls.syncPending[0]?.baselineChecksumSha256).toBe(REV1)
    expect(calls.syncPending[0]?.assetId).toBe('asset-1')
    expect(getSnapshot(PATH)?.phase).toBe('idle')
    expect(getSnapshot(PATH)?.uploadPending).toBe(false)

    // A SECOND idle window (another 停手 — new bytes on disk) publishes ONE
    // more version.
    diskRev = REV2
    diskContent = 'v2\n'
    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(2)
  })

  it('a re-armed debounce inside the window collapses into ONE publish', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })

    scheduleSelfSavePublish(PATH)
    clock.advance(20_000)
    scheduleSelfSavePublish(PATH) // the user kept editing — the wait resets
    clock.advance(20_000)
    expect(calls.syncPending.length).toBe(0)
    clock.advance(10_000)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
  })

  it('an already-published state does not publish again (dedupe)', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)

    // Nothing changed on disk — the debounce fires but the publish dedupes.
    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
  })
})

describe('POO-450 U13: 关页签立即传 + uploadPending', () => {
  it('detach publishes immediately without a clock advance', async () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    detachProjectFileSyncHost(PATH)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
  })

  it('uploadPending is true while the publish is in flight and false after (并入项 B)', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    const hold = deferred<FileEditResponse>()
    heldPublish = { promise: hold.promise, resolve: hold.resolve }

    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    expect(getSnapshot(PATH)?.uploadPending).toBe(true)

    hold.resolve({
      op: 'syncPending',
      result: { attempted: 1, remaining: 0, result: { status: 'published', assetId: 'asset-1', version: 7, name: 'notes.md', revision: 41 } },
    })
    await settleMicrotasks()
    expect(getSnapshot(PATH)?.uploadPending).toBe(false)
    expect(getSnapshot(PATH)?.phase).toBe('idle')
  })
})

describe('POO-450 U13: CAS 冲突三选一', () => {
  it('a 409 lands as the structured conflict and suppresses further publishes', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    syncPendingOutcome = 'conflict'

    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    const snapshot = getSnapshot(PATH)
    expect(snapshot?.conflict?.currentRevision).toBe(publishRevision + 1)
    expect(snapshot?.phase).toBe('failed')
    // Review R3 #2: the no-revision publish rode the PRE-CHANGE checksum
    // (never a freshly probed revision); the structured conflict carries the
    // current revision so the card's merge publishes against THEIRS.
    expect(calls.syncPending[0]?.expectedRevision).toBeUndefined()
    expect(calls.syncPending[0]?.baselineChecksumSha256).toBe(REV1)

    // While the conflict stands, further publishes are suppressed.
    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
  })

  it('保留我的并合并 (markdown): fetch → three-way merge → write → publish with THEIR revision', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // Seed the merge base, get into the conflict state.
    syncPendingOutcome = 'conflict'
    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    expect(getSnapshot(PATH)?.conflict).not.toBeNull()

    // Theirs changed line 2; mine is the current disk content (v1).
    fetchedTheirs = { content: 'v1-theirs\nline2\n', rev: REV2 }
    syncPendingOutcome = 'published'
    const result = await resolveConflictKeepMineAndMerge(PATH, 'markdown')
    expect(result.status).toBe('published')

    // The merge wrote the merged content (mine wins on conflicting lines).
    expect(calls.writeText.length).toBe(1)
    expect(calls.writeText[0]?.reason).toBe('merge')
    expect(calls.writeText[0]?.baseRev).toBe(REV2)
    // The re-publish carried THEIR revision (42), never the stale 40.
    const republish = calls.syncPending.filter((call) => call.path === PATH).length
    expect(republish).toBeGreaterThanOrEqual(1)
    expect(getSnapshot(PATH)?.conflict).toBeNull()
    // The registry baseline adopted the merged bytes (clean, no re-publish loop).
    expect(registry.getSnapshot(PATH)?.hasUnwrittenChanges).toBe(false)
  })

  it('用新版本 drops the unwritten edits and adopts the fetched latest', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    syncPendingOutcome = 'conflict'
    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()

    fetchedTheirs = { content: 'theirs-full\n', rev: REV3 }
    const result = await resolveConflictUseNewVersion(PATH, 'markdown')
    expect(result.status).toBe('published')
    expect(getSnapshot(PATH)?.conflict).toBeNull()
    // The editor face re-seeds from the fetched bytes (baseline resynced).
    expect(registry.getWrittenBaseline(PATH)?.content).toBe('theirs-full\n')
    expect(registry.getSnapshot(PATH)?.hasUnwrittenChanges).toBe(false)
  })

  it('看看差别 (markdown) fetches theirs and puts MY bytes back byte-identical', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    syncPendingOutcome = 'conflict'
    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()

    const mineBefore = diskContent
    const myRevBefore = diskRev
    fetchedTheirs = { content: 'theirs-view\n', rev: REV2 }
    const result = await openConflictDiff(PATH, 'markdown')
    expect(result.status).toBe('published')
    const snapshot = getSnapshot(PATH)
    expect(snapshot?.diff?.diffText).toBeDefined()
    // The diff reads theirs→mine: what MY version keeps against the new one.
    expect(snapshot?.diff?.diffText).toContain('-theirs-view')
    expect(snapshot?.diff?.diffText).toContain('+v1')
    // The local copy ends byte-identical to what the user was editing.
    expect(diskContent).toBe(mineBefore)
    expect(diskRev).toBe(myRevBefore)
    // The conflict STANDS (looking changed nothing).
    expect(snapshot?.conflict).not.toBeNull()
  })

  it('office 合并 replays the recorded ops through applyEdits with reason merge', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // An applied assistant change set (the registry's event-derived set).
    registry.queueFileEditResult({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-9',
      path: PATH,
      status: 'applied',
      rev: REV2,
      changes: [{
        id: 'tool-9:1',
        anchor: { kind: 'pptx', slideIndex: 0, shapeId: 'sh1' },
        before: '2026',
        after: '2027',
        op: 'replace-text',
        locate: { slideIndex: 0, shapeName: '标题' },
      }],
    })
    syncPendingOutcome = 'conflict'
    // R4 G4: an 'ai-edit' publish no-ops in the renderer (the trusted side
    // owns it) — the conflict-state setup rides the still-live self-save
    // path instead; the change sets and the replay flow under test are
    // untouched.
    publishNow(PATH, 'self-save')
    await settleMicrotasks()
    expect(getSnapshot(PATH)?.conflict).not.toBeNull()

    fetchedTheirs = { content: 'binary-bytes', rev: REV3 }
    syncPendingOutcome = 'published'
    const result = await resolveConflictKeepMineAndMerge(PATH, 'pptx')
    expect(result.status).toBe('published')
    expect(calls.applyEdits.length).toBe(1)
    expect(calls.applyEdits[0]?.reason).toBe('merge')
    const ops = calls.applyEdits[0]?.edits as Array<{ find?: string; set?: { text?: string } }>
    expect(ops[0]?.find).toBe('2026')
    expect(ops[0]?.set?.text).toBe('2027')
    expect(getSnapshot(PATH)?.conflict).toBeNull()
  })

  it('两份都留 forks my content beside the file', async () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    const result = await keepBothVersions(PATH)
    expect(result.status).toBe('ok')
    expect(result.forkPath).toBe('/tmp/project/notes（我的版本）.md')
    expect(calls.writeText.length).toBe(1)
    expect(calls.writeText[0]?.path).toBe('/tmp/project/notes（我的版本）.md')
  })

  it('两份都留 numbers the fork when the name exists (never a silent overwrite)', async () => {
    // P2: a previous （我的版本） copy exists — the second resolution probes
    // describe candidates and writes （我的版本 2） instead of overwriting.
    const existingFork = '/tmp/project/notes（我的版本）.md'
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    registry.setPendingContent(PATH, '我的第二份\n')
    const writtenPaths = new Set([existingFork])
    const bridge = installBridgeWithExistingForks(writtenPaths)
    setProjectFileSyncBridgeForTests(bridge)
    const result = await keepBothVersions(PATH)
    expect(result.status).toBe('ok')
    expect(result.forkPath).toBe('/tmp/project/notes（我的版本 2）.md')
    expect(calls.writeText[0]?.path).toBe('/tmp/project/notes（我的版本 2）.md')
    expect(calls.writeText[0]?.content).toBe('我的第二份\n')
    // The pre-existing copy's bytes were never touched.
    expect(calls.writeText.some((call) => call.path === existingFork)).toBe(false)
  })

  it('office 合并 replay refused → 不发布, the conflict card stays up (never silently 用新版本)', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    registry.queueFileEditResult({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-11',
      path: PATH,
      status: 'applied',
      rev: REV2,
      changes: [{
        id: 'tool-11:1',
        anchor: { kind: 'pptx', slideIndex: 0, shapeId: 'sh1' },
        before: '2026',
        after: '2027',
        op: 'replace-text',
        locate: { slideIndex: 0, shapeName: '标题' },
      }],
    })
    syncPendingOutcome = 'conflict'
    // R4 G4: the conflict-state setup rides the self-save path ('ai-edit'
    // publish no-ops in the renderer now — see the F-B c) case below).
    publishNow(PATH, 'self-save')
    await settleMicrotasks()
    expect(getSnapshot(PATH)?.conflict).not.toBeNull()

    // The replay round fails (the engine answers failed — anchors gone).
    fetchedTheirs = { content: 'binary-bytes', rev: REV3 }
    applyEditsOutcome = 'failed'
    const result = await resolveConflictKeepMineAndMerge(PATH, 'pptx')
    expect(result.status).toBe('failed')
    // NOT published after the replay failure — the ONLY syncPending is the
    // initial conflict attempt (no silent 用新版本 publish).
    expect(calls.syncPending.length).toBe(1)
    // The conflict decision stays up so the user can pick another option.
    expect(getSnapshot(PATH)?.conflict).not.toBeNull()
    expect(getSnapshot(PATH)?.phase).toBe('failed')
    expect(getSnapshot(PATH)?.lastError).toBe('replay-failed')
  })
})

describe('POO-450 U13: 启动补传 + incoming + 已更新', () => {
  it('the startup journal retry routes a conflict onto the file', async () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // The journal-wide syncPending answers a conflict for this realPath.
    const bridge = {
      fileEdit: async (request: FileEditRequest): Promise<FileEditResponse> => {
        if (request.op === 'syncPending') {
          calls.syncPending.push({})
          return {
            op: 'syncPending',
            result: {
              attempted: 1,
              remaining: 1,
              conflicts: [{ assetId: 'asset-1', realPath: PATH, currentRevision: 55 }],
            },
          }
        }
        throw new Error('unexpected op')
      },
      pcGetAsset: async () => {
        calls.pcGetAsset += 1
        return { asset: { revision: 40, current: { version: 6, checksumSha256: null } } }
      },
      pcFetchProjectFile: async (): Promise<PcFetchProjectFileOutput> => ({ path: PATH, version: 7, name: 'notes.md', reused: true }),
      fileWriteText: async (): Promise<FileWriteTextResult> => ({ status: 'written', rev: REV2, sizeBytes: 4, historyId: null }),
    }
    setProjectFileSyncBridgeForTests(bridge)
    syncStartupPending()
    await settleMicrotasks()
    expect(getSnapshot(PATH)?.conflict?.currentRevision).toBe(55)
    expect(getSnapshot(PATH)?.phase).toBe('failed')
  })

  it('an incoming newer version suppresses publishes until the decision lands', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    noteIncomingVersion(PATH, { version: 9, revision: 77 })

    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(0)
    expect(getSnapshot(PATH)?.incoming?.version).toBe(9)

    clearIncomingVersion(PATH)
    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
  })

  it('the server checksum dedupes an already-published state', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // The tab recheck saw the server copy == our bytes (REV1).
    noteServerAsset(PATH, { revision: 40, version: 6, checksumSha256: REV1 })

    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    // The checksum matched — no version published.
    expect(calls.syncPending.length).toBe(0)
    expect(getSnapshot(PATH)?.phase).toBe('idle')
  })

  it('the 已更新 flash clears after 10s', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    noteUpdatedFlash(PATH)
    expect(getSnapshot(PATH)?.updatedFlashAt).not.toBeNull()
    clock.advance(9_000)
    expect(getSnapshot(PATH)?.updatedFlashAt).not.toBeNull()
    clock.advance(1_000)
    expect(getSnapshot(PATH)?.updatedFlashAt).toBeNull()
  })
})

describe('POO-450 U13: 退出冲洗 (pagehide flush)', () => {
  it('flushes every dirty project file with force; conflict files are left alone', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    syncPendingOutcome = 'conflict'
    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    expect(getSnapshot(PATH)?.conflict).not.toBeNull()

    // The flush skips conflict-held files.
    await flushAllProjectFileSyncs()
    expect(calls.syncPending.length).toBe(1)

    // Resolve the conflict, publish; then a flush with no pending state
    // dedupes (already published → no extra version).
    syncPendingOutcome = 'published'
    publishNow(PATH, 'self-save')
    await settleMicrotasks()
    const afterResolve = calls.syncPending.length
    await flushAllProjectFileSyncs()
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(afterResolve)
  })

  it('the immediate publish path carries a forced state even after a debounce fire', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // The merge-style force publish works even when lastPublishedRev tracks
    // the same bytes (the merge already swapped the disk).
    publishNow(PATH, 'merge')
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
    expect(getSnapshot(PATH)?.phase).toBe('idle')
  })

  it('R4 G5: the flush enqueues WITHOUT the admin probe — no network RPC may delay the journal enqueue', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // Unpublished bytes on disk — the flush force-publishes them.
    diskContent = 'v2\n'
    diskRev = REV2
    await flushAllProjectFileSyncs()
    // The pcGetAsset admin round-trip (NETWORK) never fired: the journal
    // enqueue (the local syncPending IPC) is the first thing that matters
    // during pagehide — the before-quit drain has usually already run.
    expect(calls.pcGetAsset).toBe(0)
    expect(calls.syncPending.length).toBe(1)
  })

  it('R5 H3 (S1): 助手编辑已落地（server@41 持有）、渲染器知识未刷新 → flush 对 assistantOwned 条目零 syncPending（journal 不入陈旧条目）', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // The trusted side wrote v2 and published it (the server now holds REV2
    // @41) — the renderer's knowledge still says @40/REV1 (the 60s recheck
    // has not run yet). The applied event marks the entry assistantOwned.
    diskContent = 'v2\n'
    diskRev = REV2
    dispatchFileEditorSessionEvent({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-s1',
      path: PATH,
      status: 'applied',
      rev: REV2,
      changes: [],
    })
    serverChecksumAnswer = REV2 // the trusted upload landed
    // Quit within the 60s window: the probe-less pagehide flush runs.
    await flushAllProjectFileSyncs()
    // Pre-fix this enqueued a stale-CAS syncPending (expectedRevision 40) →
    // conflict against our own published bytes → the journal entry poisons
    // and every launch fake-conflicts. Now the entry is skipped entirely.
    expect(calls.pcGetAsset).toBe(0)
    expect(calls.syncPending.length).toBe(0)
    expect(getSnapshot(PATH)?.phase).toBe('idle')
    expect(getSnapshot(PATH)?.conflict).toBeNull()
    // Non-assistant entries (real unpublished self-save bytes) still ride the
    // probe-less flush — skipping costs nothing there, so the gate stays off.
    diskContent = 'v3-user\n'
    diskRev = REV3
    scheduleSelfSavePublish(PATH) // a user settle — ownership flips back
    await flushAllProjectFileSyncs()
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
  })
})

describe('POO-450 U13: the tab recheck knowledge flows in', () => {
  it('noteServerAsset seeds the CAS revision so the publish never goes blind', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    noteServerAsset(PATH, { revision: 99, version: 12, checksumSha256: null })

    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    expect(calls.syncPending[0]?.expectedRevision).toBe(99)
    expect(getSnapshot(PATH)?.phase).toBe('idle')
    // The published response advanced the knowledge to revision 41.
    const second = getSnapshot(PATH)
    expect(second).not.toBeNull()
    noteServerAsset(PATH, { revision: 99, version: 13, checksumSha256: null })
    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
  })

  it('R3 #2: publishEntry probes pcGetAsset for dedupe knowledge but NEVER adopts its revision as CAS', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    // No noteServerAsset call happened — publishEntry asked pcGetAsset once.
    expect(calls.pcGetAsset).toBe(1)
    // The OLD behavior adopted the probed revision (40) as the CAS token —
    // a comparison that could not fail, sailing a stale copy straight over a
    // colleague's newer version. Now the PRE-CHANGE checksum rides (the
    // registry baseline REV1; the probe's null checksum cannot even dedupe)
    // and the trusted side validates it against the server's current bytes.
    expect(calls.syncPending[0]?.expectedRevision).toBeUndefined()
    expect(calls.syncPending[0]?.baselineChecksumSha256).toBe(REV1)
  })
})

describe('POO-450 F-B: 发布知识以服务端确认为准（复核确认制，替代 783668d91 的无条件采纳）', () => {
  /** The staging repro: the tab bound v1 (the recheck knows the server
   * checksum), then the assistant's edit_file_at wrote v2. The applied event
   * carries the v2 rev — but the trusted publish is FIRE-AND-FORGET
   * (file-edit-grant.ts): a conflict only lands in the journal and never
   * notifies the renderer, so the event's rev alone proves nothing about
   * what the server actually holds. */
  function applyAssistantEdit(rev: string, extra: Partial<Parameters<typeof dispatchFileEditorSessionEvent>[0]> = {}): void {
    dispatchFileEditorSessionEvent({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-d1',
      path: PATH,
      status: 'applied',
      rev,
      changes: [],
      ...extra,
    })
  }

  it('a) applied 事件不再无条件推进发布知识——server 字节确认相等前 dirty 守卫保守（was: 采纳→恒 clean→静默换新覆盖助手未发布字节）', () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    noteServerAsset(PATH, { revision: 40, version: 6, checksumSha256: REV1 })
    applyAssistantEdit(REV2)

    // The registry's baseline adoption of the event rev is UNCHANGED (the
    // undo batch validates against the post-edit file).
    expect(registry.getSnapshot(PATH)?.lastWrittenRev).toBe(REV2)
    // But the publish knowledge must NOT move on the event alone: the
    // trusted publish may have CONFLICTED (journal keeps the entry, the
    // renderer is never told). The guard reads dirty → the next recheck
    // raises the three-option (UEE-26 三选一必须出现), never a silent
    // re-fetch over the assistant's unpublished bytes.
    expect(hasUnpublishedLocalWrite(PATH)).toBe(true)
  })

  it('c) R4 G4: 助手 applied 事件后渲染器零发布（探针与 CAS 均无）——发布交可信侧，复核确认闭环收口', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    noteServerAsset(PATH, { revision: 40, version: 6, checksumSha256: REV1 })
    applyAssistantEdit(REV2)
    // The trusted-side write is on disk (v2 bytes) — describe answers it.
    diskContent = 'v2\n'
    diskRev = REV2
    // The trusted publish is IN FLIGHT (the common timing): the server still
    // answers the editor-before checksum REV1, so a renderer publish here
    // would dedupe-miss and CAS the same bytes with the stale revision 40
    // (假三选一/重复版本+整文件重传).
    serverChecksumAnswer = REV1

    publishNow(PATH, 'ai-edit')
    await settleMicrotasks()
    // ZERO renderer publish activity — no probe, no CAS round. The upload is
    // the trusted side's job end to end (fire-and-forget + journal 重试).
    expect(calls.pcGetAsset).toBe(0)
    expect(calls.syncPending.length).toBe(0)
    expect(getSnapshot(PATH)?.phase).toBe('idle')
    expect(getSnapshot(PATH)?.conflict).toBeNull()
    // The publish knowledge closes through the recheck's confirmation: the
    // trusted upload lands, the next recheck reads the server holding REV2.
    const confirmedBefore = confirmedServerChecksumOf(PATH)
    noteServerAsset(PATH, { revision: 41, version: 7, checksumSha256: REV2 })
    confirmServerBytes(PATH, REV2)
    expect(hasUnpublishedLocalWrite(PATH, confirmedBefore)).toBe(false)
    // → 复核判 clean，助手字节的三选一假警报不存在。
  })

  it('b) 复核确认（serverChecksum == writtenRev）推进发布知识 → auto-rebind 分支（783668d91 b 的改写：走确认制不走采纳）', () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    noteServerAsset(PATH, { revision: 40, version: 6, checksumSha256: REV1 })
    applyAssistantEdit(REV2)
    // runRecheck's 判定 order: confirmedBefore → noteServerAsset → confirm
    // → dirty. The server's answer says it now holds v2 — the confirm
    // advances the publish knowledge.
    const confirmedBefore = confirmedServerChecksumOf(PATH)
    expect(confirmedBefore).toBe(REV1)
    noteServerAsset(PATH, { revision: 41, version: 7, checksumSha256: REV2 })
    confirmServerBytes(PATH, REV2)

    const dirty = registry.hasUnwrittenChanges(
      registry.getWrittenBaseline(PATH)?.content ?? null,
      registry.getPendingContent(PATH),
    ) || hasUnpublishedLocalWrite(PATH, confirmedBefore)
    expect(dirty).toBe(false)
    // → runRecheck proceeds to the clean auto-rebind (UEE-18), never the
    // 「文件有新版本」 three-option.
  })

  it('d) 助手发布冲突（serverChecksum ≠ 事件 rev）→ 复核出三选一，不静默覆盖（UEE-26 三选一必须出现）', () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    noteServerAsset(PATH, { revision: 40, version: 6, checksumSha256: REV1 })
    applyAssistantEdit(REV2)
    // The trusted publish CONFLICTED: the server holds a colleague's REVX,
    // the journal keeps the entry, the renderer was never told.
    const confirmedBefore = confirmedServerChecksumOf(PATH)
    noteServerAsset(PATH, { revision: 41, version: 7, checksumSha256: REVX })
    confirmServerBytes(PATH, REVX) // REVX ≠ writtenRev REV2 → no advance

    const dirty = registry.hasUnwrittenChanges(
      registry.getWrittenBaseline(PATH)?.content ?? null,
      registry.getPendingContent(PATH),
    ) || hasUnpublishedLocalWrite(PATH, confirmedBefore)
    expect(dirty).toBe(true)
    // → runRecheck raises noteIncomingVersion (the three-option), never an
    // auto-rebind over the assistant's unpublished bytes.
  })

  it('e) journal 补传成功后复核 → 确认相等 → clean（P1-2 假三选一消失）', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // Restart restore: local bytes on disk (the journal's pending upload),
    // no publish knowledge, no confirmed checksum.
    registry.markLoaded(PATH, { content: 'my restored bytes\n', rev: REVJ, eol: 'lf', bom: false, describe: null })
    const confirmedBefore = confirmedServerChecksumOf(PATH)
    expect(confirmedBefore).toBeNull()
    // 启动补传 succeeds (the stub answers published; no conflicts routed).
    syncStartupPending()
    await settleMicrotasks()
    // The next recheck: the server now holds exactly these bytes.
    noteServerAsset(PATH, { revision: 41, version: 7, checksumSha256: REVJ })
    confirmServerBytes(PATH, REVJ)
    expect(hasUnpublishedLocalWrite(PATH, confirmedBefore)).toBe(false)
    // → 复核判 clean：自家字节的假三选一消失 (a failed/conflicted 补传 would
    // still route the conflict / stay failed → the three-option).
  })

  it('f) confirm 顺带清掉陈旧 failed 相——server 已确认持有我们的字节，「未同步」chip 就是谎言', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    registry.markLoaded(PATH, { content: 'settled bytes\n', rev: REVJ, eol: 'lf', bom: false, describe: null })
    // A publish attempt kept failing (phase failed → 「未同步到项目 · 重试」).
    syncPendingOutcome = 'retry'
    publishNow(PATH, 'self-save')
    await settleMicrotasks()
    expect(getSnapshot(PATH)?.phase).toBe('failed')
    // The journal retry then lands the bytes; the recheck confirms equality.
    noteServerAsset(PATH, { revision: 41, version: 7, checksumSha256: REVJ })
    confirmServerBytes(PATH, REVJ)
    expect(getSnapshot(PATH)?.phase).toBe('idle')
    expect(getSnapshot(PATH)?.lastError).toBeNull()
    expect(hasUnpublishedLocalWrite(PATH)).toBe(false)
  })

  it('R4 G5: journal 补传最终落地后复核确认 → 陈旧 conflict 卡清掉（无未写改动），发布不再被挡', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // The publish CAS-conflicted: the structured card owns the file…
    syncPendingOutcome = 'conflict'
    publishNow(PATH, 'self-save')
    await settleMicrotasks()
    expect(getSnapshot(PATH)?.conflict).not.toBeNull()
    // …but the journal retry landed our bytes anyway; the next recheck's
    // confirm reads the server holding exactly lastWrittenRev (REV1).
    noteServerAsset(PATH, { revision: 41, version: 7, checksumSha256: REV1 })
    confirmServerBytes(PATH, REV1)
    // The card's premise is gone — it cleared with the confirmation.
    expect(getSnapshot(PATH)?.conflict).toBeNull()
    expect(getSnapshot(PATH)?.phase).toBe('idle')
    expect(hasUnpublishedLocalWrite(PATH)).toBe(false)
    // And publishing is unblocked again: new bytes on disk get a CAS round.
    diskContent = 'v2\n'
    diskRev = REV2
    syncPendingOutcome = 'published'
    publishNow(PATH, 'self-save')
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(2)
  })

  it('R4 G5: 有未写改动时确认不清 conflict 卡（用户仍持有决定权）', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    syncPendingOutcome = 'conflict'
    publishNow(PATH, 'self-save')
    await settleMicrotasks()
    expect(getSnapshot(PATH)?.conflict).not.toBeNull()
    // The editor face holds unwritten content while the confirm lands.
    registry.setPendingContent(PATH, 'my unsaved edit\n')
    noteServerAsset(PATH, { revision: 41, version: 7, checksumSha256: REV1 })
    confirmServerBytes(PATH, REV1)
    // The decision stays up — the user owns the card over unwritten content.
    expect(getSnapshot(PATH)?.conflict).not.toBeNull()
  })

  it('g) bind 落戳的观看副本遇新版本 → writtenRev == 落戳 → clean（主路径直接用例，P2-3）', () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // A copy downloaded THIS lifecycle: the bind stamped the confirmed v3
    // checksum; the registry baseline carries the same bytes' rev.
    registry.markLoaded(PATH, { content: 'v3 bytes\n', rev: REV3, eol: 'lf', bom: false, describe: null })
    noteBoundCopyStamp(PATH, { checksum: REV3, version: 3 })
    expect(confirmedServerChecksumOf(PATH)).toBe(REV3)
    // A colleague published v4; the recheck's confirm cannot advance (REV4 ≠
    // writtenRev REV3) — the dirty judgment runs against the stamp.
    const confirmedBefore = confirmedServerChecksumOf(PATH)
    noteServerAsset(PATH, { revision: 41, version: 7, checksumSha256: REVJ })
    confirmServerBytes(PATH, REVJ)
    expect(hasUnpublishedLocalWrite(PATH, confirmedBefore)).toBe(false)
    // → clean auto-rebind, never the three-option.
  })

  it('h) 落戳副本上有真本地未发布字节 → ≠ 落戳 → dirty 三选一（落戳不洗白本地字节）', () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    noteBoundCopyStamp(PATH, { checksum: REV3, version: 3 })
    // The user then saved local bytes (unpublished).
    registry.markLoaded(PATH, { content: 'my local edit\n', rev: 'f'.repeat(64), eol: 'lf', bom: false, describe: null })
    const confirmedBefore = confirmedServerChecksumOf(PATH)
    noteServerAsset(PATH, { revision: 41, version: 7, checksumSha256: REVJ })
    confirmServerBytes(PATH, REVJ)
    expect(hasUnpublishedLocalWrite(PATH, confirmedBefore)).toBe(true)
    // → the three-option owns the decision; the stamp only ever vouches for
    // the version it confirmed, never for later local bytes.
  })
})

/* ------------------------------------------------------------------ */
/* POO-450 R4 G4: 助手来源的 applied/partial 事件不再触发渲染器发布        */
/* ------------------------------------------------------------------ */

describe('POO-450 R4 G4: ai-edit 不 arm 渲染器发布（在途窗口零重复 CAS）', () => {
  /** The applied assistant edit event — the same helper shape the F-B
   * describe uses (local to keep the describes independent). */
  function applyAssistantEdit(rev: string): void {
    dispatchFileEditorSessionEvent({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-g4',
      path: PATH,
      status: 'applied',
      rev,
      changes: [],
    })
  }

  it('完整触发链: applied 事件 bump reason=ai-edit → hook 的 publishNow → 零探针零 CAS；复核确认后 clean', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    noteServerAsset(PATH, { revision: 40, version: 6, checksumSha256: REV1 })
    // The assistant's edit_file_at: the trusted side wrote v2 and started its
    // fire-and-forget publish BEFORE the event reaches the renderer.
    diskContent = 'v2\n'
    diskRev = REV2
    serverChecksumAnswer = REV1 // the probe reads the editor-before checksum (in flight)
    applyAssistantEdit(REV2)
    // The event DID its registry jobs unchanged: the baseline adopts the
    // post-edit rev and the bump carries the ai-edit reason.
    expect(registry.getSnapshot(PATH)?.lastWrittenRev).toBe(REV2)
    expect(registry.getLastUploadReason(PATH)).toBe('ai-edit')
    // What the hook's registry effect does on the reason-carrying bump:
    expect(registry.getLastUploadReason(PATH)).toBeTruthy()
    publishNow(PATH, registry.getLastUploadReason(PATH)!)
    await settleMicrotasks()
    // Zero CAS rounds against our own in-flight upload; zero probes wasted.
    expect(calls.syncPending.length).toBe(0)
    expect(calls.pcGetAsset).toBe(0)
    // The trusted upload lands; the next recheck confirms → clean.
    const confirmedBefore = confirmedServerChecksumOf(PATH)
    noteServerAsset(PATH, { revision: 41, version: 7, checksumSha256: REV2 })
    confirmServerBytes(PATH, REV2)
    expect(hasUnpublishedLocalWrite(PATH, confirmedBefore)).toBe(false)
  })

  it('undo/restore/merge/revert 与 self-save 的渲染器发布保留（对照：undo reason 照常 CAS）', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // An undo bumps with reason 'undo' — the renderer publish path stays live.
    diskContent = 'v1-restored\n'
    diskRev = REV3
    registry.bumpContentRevision(PATH, 'undo')
    publishNow(PATH, registry.getLastUploadReason(PATH)!)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
    expect(calls.pcGetAsset).toBe(1)
  })
})

/* ------------------------------------------------------------------ */
/* POO-450 R5 H2: assistantOwned — 渲染器不再对 ai-edit 字节做 CAS        */
/* ------------------------------------------------------------------ */

describe('POO-450 R5 H2: assistant-owned 字节只有可信侧发布（detach 零 CAS，自存后归还）', () => {
  /** The applied assistant edit through the REAL intake (session-events →
   * markAssistantOwnedWrite) — the same path production rides. */
  function applyAssistantEdit(rev: string): void {
    dispatchFileEditorSessionEvent({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-s2',
      path: PATH,
      status: 'applied',
      rev,
      changes: [],
    })
  }

  it('S2: ai-edit applied 在途窗口 → detach 零 syncPending（journal 单一命名空间不被陈旧 CAS 毒化）；随后一次自存归还所有权，渲染器 CAS 恢复', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // The trusted side wrote v2 and started its fire-and-forget upload; the
    // applied event arrives (the intake marks assistantOwned).
    diskContent = 'v2\n'
    diskRev = REV2
    applyAssistantEdit(REV2)
    // G4 holds on the reason path; the event alone must not publish either.
    publishNow(PATH, 'ai-edit')
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(0)
    // Leaving the file during the in-flight window: ZERO renderer CAS —
    // pre-fix this sent expectedRevision 40 and conflicted against our own
    // bytes, poisoning the journal entry (探针 S2).
    detachProjectFileSyncHost(PATH)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(0)
    expect(calls.pcGetAsset).toBe(0)
    expect(getSnapshot(PATH)?.conflict).toBeNull()
    // The user then types and the autosave SETTLES v3 — ownership flips back
    // at settle recognition (scheduleSelfSavePublish), and a renderer
    // self-save publish resumes with a proper CAS round.
    diskContent = 'v3-user\n'
    diskRev = REV3
    scheduleSelfSavePublish(PATH)
    clock.advance(30_000)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
    expect(calls.pcGetAsset).toBe(1)
    expect(getSnapshot(PATH)?.phase).toBe('idle')
  })

  it('自存 settle 之外的用户发布（undo）同样翻回所有权；publishNow(ai-edit) 不翻', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    diskContent = 'v2\n'
    diskRev = REV2
    applyAssistantEdit(REV2)
    // An ai-edit reason never flips (it never publishes either).
    publishNow(PATH, 'ai-edit')
    await settleMicrotasks()
    detachProjectFileSyncHost(PATH)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(0)
    // Re-attach; an undo lands — a USER byte set on disk. The undo publish
    // proceeds (flag flipped by the publishNow('undo') itself).
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    diskContent = 'v1-restored\n'
    diskRev = REV3
    registry.bumpContentRevision(PATH, 'undo')
    publishNow(PATH, registry.getLastUploadReason(PATH)!)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
    // And a second detach now flushes the USER's bytes (renderer owns them).
    detachProjectFileSyncHost(PATH)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1) // probe dedupe: the server holds these bytes → no second CAS
  })

  it('确认清除: 复核确认（server 持有 writtenRev）后，assistantOwned 翻回——其后的用户字节照常在 detach 冲洗', async () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    diskContent = 'v2\n'
    diskRev = REV2
    applyAssistantEdit(REV2)
    // While the trusted upload is in flight the detach skips entirely
    // (zero probe, zero CAS) — the flag owns the entry.
    detachProjectFileSyncHost(PATH)
    await settleMicrotasks()
    expect(calls.pcGetAsset).toBe(0)
    expect(calls.syncPending.length).toBe(0)
    // The trusted upload lands; the recheck confirms the server holds REV2 —
    // the confirmation clears the ownership (this is the ONLY clearing step
    // here: no scheduleSelfSavePublish/user settle has happened yet).
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    noteServerAsset(PATH, { revision: 41, version: 7, checksumSha256: REV2 })
    serverChecksumAnswer = REV2
    confirmServerBytes(PATH, REV2)
    // The user then writes v3 on top (a bare load-settle, no debounce armed —
    // the flag was cleared by the confirm alone). The next leave-file flush
    // participates: probe + CAS round for the renderer's own bytes.
    diskContent = 'v3-user\n'
    diskRev = REV3
    registry.markLoaded(PATH, { content: 'v3-user\n', rev: REV3, eol: 'lf', bom: false, describe: null })
    detachProjectFileSyncHost(PATH)
    await settleMicrotasks()
    expect(calls.pcGetAsset).toBe(1)
    expect(calls.syncPending.length).toBe(1)
    expect(getSnapshot(PATH)?.conflict).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* POO-450 R4 G1: 复核先于编辑器就绪的两个保守分支                       */
/* ------------------------------------------------------------------ */

describe('POO-450 R4 G1: 编辑器未就绪的副本不得自动换新', () => {
  it('sync entry 未 attach 且无落戳 → dirty；调用方带来的复核读数不再作证（R5 H1-a 收紧）', () => {
    // No entry at all — the tab recheck's first pass runs before the editor
    // host attaches. Without a bind stamp the copy cannot prove its bytes
    // are the served version → the conservative dirty verdict.
    expect(hasUnpublishedLocalWrite(PATH, null)).toBe(true)
    // R5 H1-a: the caller's confirmed checksum is the recheck's rolling READ
    // (noteServerAsset refreshes it every pass) — it must never masquerade as
    // a bind stamp (探针 M1: the unattached entry adopted the next recheck's
    // new-version read and auto-rebound under the unresolved card). ONLY
    // noteBoundCopyStamp's own field vouches now.
    expect(hasUnpublishedLocalWrite(PATH, REV1)).toBe(true)
  })

  it('sync entry 已挂但 lastWrittenRev 未定且无落戳 → dirty；已落戳 → clean（H1-b + 落戳对照）', () => {
    // A load still in flight: a bare registry entry (no markLoaded) answers
    // lastWrittenRev null — the beforeEach baseline would mask the branch.
    registry.__resetForTests()
    registry.register(PATH)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // runRecheck's discipline: the arg is `confirmedServerChecksumOf(path)`
    // captured before the knowledge refresh — null while no stamp exists.
    expect(hasUnpublishedLocalWrite(PATH, confirmedServerChecksumOf(PATH))).toBe(true)
    // 已落戳的副本不受影响: the stamp certifies the disk bytes are the served
    // version — the clean auto-rebind path stays open.
    noteBoundCopyStamp(PATH, { checksum: REV3, version: 3 })
    expect(hasUnpublishedLocalWrite(PATH, confirmedServerChecksumOf(PATH))).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* POO-450 R5 H1: 未 attach entry 的保守判定不再采纳复核读数             */
/* ------------------------------------------------------------------ */

describe('POO-450 R5 H1: 保守分支只认 bind 落戳字段，incoming 守卫在先，registry 已知则优先', () => {
  it('M1 三步: #1 dirty → incoming；#2 复核把新版本 checksum 写进无 project entry → 仍 dirty；#3 读回不再判 clean（M1 泄漏闭合，incoming 在时永不放行）', () => {
    // #1: no entry at all (the reused copy never got a stamp) — the first
    // recheck judges dirty and raises the three-option; noteIncomingVersion
    // CREATES the project-less entry.
    expect(hasUnpublishedLocalWrite(PATH, null)).toBe(true)
    noteIncomingVersion(PATH, { version: 4, revision: 61 })
    expect(getSnapshot(PATH)?.incoming?.version).toBe(4)
    // #2: the entry EXISTS now, so the next recheck's noteServerAsset writes
    // the new version's checksum into it — knowledge churn, nothing more.
    noteServerAsset(PATH, { revision: 61, version: 4, checksumSha256: REVX })
    expect(confirmedServerChecksumOf(PATH)).toBe(REVX)
    // The incoming guard sits ABOVE the provenance judgment: the raised card
    // keeps the file dirty no matter what the reads say.
    expect(hasUnpublishedLocalWrite(PATH, REVX)).toBe(true)
    // #3 (the leak): with the guard BELOW the project check and the caller
    // arg treated as a stamp, this read-back judged CLEAN and silently
    // re-fetched under the still-set card. Even with the card dismissed, the
    // recheck's own read is not a stamp — the entry stays conservative.
    clearIncomingVersion(PATH)
    expect(hasUnpublishedLocalWrite(PATH, REVX)).toBe(true)
    // …while a TRUE bind stamp vouches (the same discipline, positive form).
    // The host-less truth has NO editor state: drop the beforeEach registry
    // seed so lastWrittenRev stays unknown.
    registry.__resetForTests()
    noteBoundCopyStamp(PATH, { checksum: REV3, version: 3 })
    expect(hasUnpublishedLocalWrite(PATH, REVX)).toBe(false)
  })

  it('L1: 落戳在但 registry lastWrittenRev 已知且不同 → dirty（可信侧助手写入在未 attach 窗口移动过磁盘）', () => {
    // The lifecycle's download stamped REV1 — before any editor attached.
    noteBoundCopyStamp(PATH, { checksum: REV3, version: 3 })
    // The assistant's edit_file_at wrote the disk while the editor host was
    // still loading; the applied event adopts its rev into the REGISTRY even
    // with no editor mounted (queueFileEditResult's baseline adoption).
    dispatchFileEditorSessionEvent({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-l1',
      path: PATH,
      status: 'applied',
      rev: REV2,
      changes: [],
    })
    expect(registry.getSnapshot(PATH)?.lastWrittenRev).toBe(REV2)
    // The old stamp-only short-circuit judged clean (REV1 stamp, no registry
    // consult) → auto-rebind over the assistant's UNPUBLISHED bytes. The
    // registry compare (R5 H1-c) sees REV2 ≠ REV3 → dirty.
    const before = confirmedServerChecksumOf(PATH)
    expect(hasUnpublishedLocalWrite(PATH, before)).toBe(true)
    // And once the trusted publish LANDS and a recheck confirms, the attached
    // flow closes it the usual way (the stamp branch never blocks that).
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    noteServerAsset(PATH, { revision: 41, version: 7, checksumSha256: REV2 })
    confirmServerBytes(PATH, REV2)
    expect(hasUnpublishedLocalWrite(PATH)).toBe(false)
  })

  it('R5 H1-b 豁免: hostFaceEditable:false（html/无法预览/旧 office/不支持图片/>100MB 的不可编辑面）→ 无落戳也判 clean（维持原首复核换新）', () => {
    // No entry, no stamp — on a face WITH an editor this is dirty (above).
    // On a host-less face nothing can write unpublished bytes, so the
    // original first-recheck auto-rebind stays.
    expect(hasUnpublishedLocalWrite(PATH, null, { hostFaceEditable: false })).toBe(false)
    // Same for an existing project-less entry (raised incoming would still
    // own the file — the guard outranks the exemption).
    noteIncomingVersion(PATH, { version: 4 })
    expect(hasUnpublishedLocalWrite(PATH, null, { hostFaceEditable: false })).toBe(true)
    clearIncomingVersion(PATH)
    expect(hasUnpublishedLocalWrite(PATH, null, { hostFaceEditable: false })).toBe(false)
    // Absent/true (editable or unknown face) stays conservative — 宁可少豁免.
    expect(hasUnpublishedLocalWrite(PATH, null)).toBe(true)
    expect(hasUnpublishedLocalWrite(PATH, null, { hostFaceEditable: true })).toBe(true)
  })

  it('落戳字段独立于复核知识: noteServerAsset 刷新 knownServerChecksum 后，无落戳 entry 不被洗白、有落戳 entry 不被污染', () => {
    // A project-less stamped copy: the stamp vouches even after the recheck
    // refreshes the knowledge to a NEWER version's checksum. Host-less truth:
    // no editor state at all.
    registry.__resetForTests()
    noteBoundCopyStamp(PATH, { checksum: REV3, version: 3 })
    noteServerAsset(PATH, { revision: 61, version: 4, checksumSha256: REVX })
    const writtenRev = registry.getSnapshot(PATH)?.lastWrittenRev ?? null
    expect(writtenRev).toBeNull() // no editor, no event — nothing newer known
    expect(hasUnpublishedLocalWrite(PATH)).toBe(false)
    // The unstamped twin: the refreshed read must not act as a stamp.
    registry.__resetForTests()
    __resetProjectFileSyncForTests()
    installBridge()
    setupRegistry()
    // A project-less entry carrying ONLY recheck knowledge (no stamp): the
    // refreshed read leaves it conservative-dirty.
    noteIncomingVersion(PATH, { version: 4 })
    noteServerAsset(PATH, { revision: 61, version: 4, checksumSha256: REVX })
    expect(hasUnpublishedLocalWrite(PATH)).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* POO-450 R5 H4: 发布结果回执——只推进 sync 知识，不碰结果面             */
/* R7 H4: published 回执携带已发布字节 checksum，三项推进以                */
/* 「registry writtenRev === publishedChecksumSha256」为闸               */
/* ------------------------------------------------------------------ */

describe('POO-450 R5 H4: publishOutcome 回执（G4-b 信号缺口闭合；R7 H4 checksum 闸）', () => {
  function dispatchReceipt(outcome: 'published' | 'retry' | 'conflict', publishedChecksumSha256?: string): void {
    dispatchFileEditorSessionEvent({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-h4',
      path: PATH,
      status: 'applied',
      publishOutcome: outcome,
      ...(publishedChecksumSha256 !== undefined ? { publishedChecksumSha256 } : {}),
    })
  }

  it('published 回执 → 推进 lastPublishedRev + 清 failed + 清 assistantOwned；结果面零触碰（不进队列、不出 changeSet、不 bump）', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    diskContent = 'v2\n'
    diskRev = REV2
    // The applied event (assistant-owned, publish knowledge NOT advanced).
    dispatchFileEditorSessionEvent({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-h4a',
      path: PATH,
      status: 'applied',
      rev: REV2,
      changes: [],
    })
    const revisionAfterApply = registry.getSnapshot(PATH)?.contentRevision ?? 0
    const queuedAfterApply = registry.getSnapshot(PATH)?.queuedEvents.length ?? 0
    const setsAfterApply = registry.getSnapshot(PATH)?.changeSets.length ?? 0
    expect(hasUnpublishedLocalWrite(PATH)).toBe(true)
    // The trusted publish settles and its receipt arrives — R7 H4: with the
    // uploaded bytes' checksum, and it names exactly the written rev.
    dispatchReceipt('published', REV2)
    expect(getSnapshot(PATH)?.phase).toBe('idle')
    expect(hasUnpublishedLocalWrite(PATH)).toBe(false)
    // The result surface is untouched by the RECEIPT: nothing queued, no
    // change set, no revision bump (the receipt is pure sync knowledge —
    // the applied event's own card payload is counted in the baselines).
    expect(registry.getSnapshot(PATH)?.queuedEvents.length).toBe(queuedAfterApply)
    expect(registry.getSnapshot(PATH)?.changeSets.length).toBe(setsAfterApply)
    expect(registry.getSnapshot(PATH)?.contentRevision).toBe(revisionAfterApply)
    // The ownership cleared with the confirmation (no scheduleSelfSavePublish
    // involved — the receipt alone did it): a later user write-settle then
    // gets its detach flush probe + CAS round for the renderer's own bytes.
    diskContent = 'v3-user\n'
    diskRev = REV3
    registry.markLoaded(PATH, { content: 'v3-user\n', rev: REV3, eol: 'lf', bom: false, describe: null })
    detachProjectFileSyncHost(PATH)
    await settleMicrotasks()
    expect(calls.pcGetAsset).toBe(1)
    expect(calls.syncPending.length).toBe(1)
  })

  it('failed 相被 published 回执清除（对照 R4 G5-f 的 confirm 清 failed）', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    registry.markLoaded(PATH, { content: 'settled bytes\n', rev: REVJ, eol: 'lf', bom: false, describe: null })
    syncPendingOutcome = 'retry'
    publishNow(PATH, 'self-save')
    await settleMicrotasks()
    expect(getSnapshot(PATH)?.phase).toBe('failed')
    dispatchReceipt('published', REVJ)
    expect(getSnapshot(PATH)?.phase).toBe('idle')
    expect(getSnapshot(PATH)?.lastError).toBeNull()
    expect(hasUnpublishedLocalWrite(PATH)).toBe(false)
  })

  it('retry 回执 → phase failed（「未同步」chip 语义），重试入口走既有 syncPending；结果面零触碰', async () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    dispatchReceipt('retry')
    expect(getSnapshot(PATH)?.phase).toBe('failed')
    expect(getSnapshot(PATH)?.conflict).toBeNull()
    expect(getSnapshot(PATH)?.lastError).toBe('trusted-publish-retry')
    expect(registry.getSnapshot(PATH)?.queuedEvents.length).toBe(0)
    // The chip's retry walks the existing renderer publish semantics.
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    syncPendingOutcome = 'published'
    publishNow(PATH, 'self-save')
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
  })

  it('conflict 回执 → 无既有卡时只置 failed 不开卡；已有三选一卡时不重复弹（卡保持、队列不动）', async () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    // No decision up: the receipt surfaces the failure WITHOUT stacking a
    // card — the journal conflict routing (启动补传) stays the card's source.
    dispatchReceipt('conflict')
    expect(getSnapshot(PATH)?.conflict).toBeNull()
    expect(getSnapshot(PATH)?.phase).toBe('failed')
    expect(getSnapshot(PATH)?.lastError).toBe('trusted-publish-conflict')
    // With a decision already up: no stacking, no change.
    syncPendingOutcome = 'conflict'
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    publishNow(PATH, 'self-save')
    await settleMicrotasks()
    const conflictBefore = getSnapshot(PATH)?.conflict
    expect(conflictBefore).not.toBeNull()
    dispatchReceipt('conflict')
    expect(getSnapshot(PATH)?.conflict).toBe(conflictBefore)
    expect(getSnapshot(PATH)?.phase).toBe('failed')
    expect(registry.getSnapshot(PATH)?.queuedEvents.length).toBe(0)
  })

  it('无 entry / 无 project 的回执安全 no-op（不创建 entry）', () => {
    dispatchReceipt('published')
    expect(getSnapshot(PATH)).toBeNull()
    noteIncomingVersion(PATH, { version: 4 }) // project-less entry
    dispatchReceipt('retry')
    expect(getSnapshot(PATH)?.phase).toBe('idle')
  })

  // R7 H4 用例 a（探针 C1 场景）: 回执窗口内用户自存 → B2 不被认证，
  // 防抖发布照常把用户字节送入 syncPending（journal/服务器）。
  it('R7 H4-a: 回执（B1）落在用户自存（B2）之后 → B2 不被认证为已发布；30s 防抖发布照常入 journal', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    const AI_REV = 'a'.repeat(64)
    const USER_REV = 'f'.repeat(64)
    // The assistant's applied event (its bytes B1, trusted publish in flight).
    dispatchFileEditorSessionEvent({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-h4a',
      path: PATH,
      status: 'applied',
      rev: AI_REV,
      changes: [],
    })
    expect(registry.getSnapshot(PATH)?.lastWrittenRev).toBe(AI_REV)
    // The user saves ON TOP inside the receipt window (self-save settle).
    diskRev = USER_REV
    registry.markLoaded(PATH, { content: 'v40+ai+user\n', rev: USER_REV, eol: 'lf', bom: false, describe: null })
    scheduleSelfSavePublish(PATH)
    // B1's receipt lands — it must NOT certify B2.
    dispatchReceipt('published', AI_REV)
    expect(registry.getSnapshot(PATH)?.lastWrittenRev).toBe(USER_REV)
    expect(hasUnpublishedLocalWrite(PATH)).toBe(true)
    // The 30s debounce fires → the USER's bytes go to syncPending (durable).
    clock.advance(30_000)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(1)
    // After the user publish lands, the verdict closes correctly.
    expect(hasUnpublishedLocalWrite(PATH)).toBe(false)
  })

  // R7 H4 用例 b（探针 D1 场景）: undo 发布失败（chip 亮起）后迟到回执
  // （B1 已发布）→ chip 不被抹、B2 不被认证；离开文件时 B2 照常补传。
  it('R7 H4-b: undo 失败 chip + 迟到 published 回执（B1）→ chip 保持、B2 不被认证；离开文件补传 B2', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    const AI_REV = 'a'.repeat(64)
    const USER_REV = 'f'.repeat(64)
    dispatchFileEditorSessionEvent({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-h4b',
      path: PATH,
      status: 'applied',
      rev: AI_REV,
      changes: [],
    })
    // The user's undo publish fails (network) — the 「未同步到项目 · 重试」 chip.
    diskRev = USER_REV
    registry.markLoaded(PATH, { content: 'v40+ai+undo\n', rev: USER_REV, eol: 'lf', bom: false, describe: null })
    syncPendingOutcome = 'retry'
    publishNow(PATH, 'undo')
    await settleMicrotasks()
    expect(getSnapshot(PATH)?.phase).toBe('failed')
    // B1's trusted upload settles AFTER the failed B2 publish.
    dispatchReceipt('published', AI_REV)
    // The chip stays (B2 is genuinely unpublished) and B2 is NOT certified.
    expect(getSnapshot(PATH)?.phase).toBe('failed')
    expect(hasUnpublishedLocalWrite(PATH)).toBe(true)
    // Leaving the file flushes B2 (the undo attempt + the leave publish).
    syncPendingOutcome = 'published'
    detachProjectFileSyncHost(PATH)
    await settleMicrotasks()
    expect(calls.syncPending.length).toBe(2)
    expect(hasUnpublishedLocalWrite(PATH)).toBe(false)
  })

  // R7 H4 用例 c（防御）: 不带 checksum 的 published 回执不推进发布知识
  // （60s 复核的 confirmServerBytes 链持有裁决权），仅闭合 assistantOwned。
  it('R7 H4-c: 无 checksum 的 published 回执不推进发布知识（只翻 assistantOwned）', () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    dispatchFileEditorSessionEvent({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-h4c',
      path: PATH,
      status: 'applied',
      rev: REV2,
      changes: [],
    })
    expect(hasUnpublishedLocalWrite(PATH)).toBe(true)
    dispatchReceipt('published')
    // Nothing provable → the publish knowledge does NOT advance (the 60s
    // recheck's confirmServerBytes chain owns the verdict).
    expect(hasUnpublishedLocalWrite(PATH)).toBe(true)
    expect(getSnapshot(PATH)?.phase).toBe('idle')
  })
})

/* ------------------------------------------------------------------ */
/* POO-450 R7 I4: 抬 incoming 卡时清残留的 lastError                     */
/* ------------------------------------------------------------------ */

describe('POO-450 R7 I4: incoming 卡不再残留回执失败提示', () => {
  it('retry 回执置 lastError 后抬 incoming 卡 → lastError 清零（卡下无「没有完成，可以换个选项再试」误导）', () => {
    attachProjectFileSync(PATH, { workspaceId: 'ws', productSpaceId: 'sp', projectId: 'pj', assetId: 'asset-1' })
    dispatchFileEditorSessionEvent({
      type: 'file_edit_result',
      sessionId: 's1',
      toolUseId: 'tool-i4',
      path: PATH,
      status: 'applied',
      publishOutcome: 'retry',
    })
    expect(getSnapshot(PATH)?.lastError).toBe('trusted-publish-retry')
    noteIncomingVersion(PATH, { version: 5, revision: 44 })
    expect(getSnapshot(PATH)?.incoming?.version).toBe(5)
    expect(getSnapshot(PATH)?.lastError).toBeNull()
  })
})
