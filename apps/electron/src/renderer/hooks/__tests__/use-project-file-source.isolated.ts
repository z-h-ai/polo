/**
 * POO-304 U3 (D5) — the `use-project-file-source` state machine, isolated
 * happy-dom coverage of the dispatch record:
 *
 * - the unbound flow: needsConfirm → the ConfirmDialog (cancel closes the
 *   TAB, confirm refetches with `largeFileConfirmed: true` and binds via
 *   openFile{path, ref}); the offline `unverified` copy binds WITH the notice;
 * - the CLOSED failure-reason mapping (all seven reasons, `pc_not_found`
 *   disambiguated through `pcGetAsset.trashedAt`);
 * - the bound flow: content immediately, the 60 s deduped background
 *   recheck (newer version → download → rebind; failure → content kept +
 *   unverified);
 * - a tab closed while the spinner is up NEVER re-opens (the completed
 *   fetch's bind is skipped after unmount).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/hooks/__tests__/use-project-file-source.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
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

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))

type FetchResult = Record<string, unknown>
let fetchCalls: Array<Record<string, unknown>> = []
let assetCalls: Array<Record<string, unknown>> = []
let openFileCalls: Array<Record<string, unknown>> = []
let closeTabCalls: Array<Record<string, unknown>> = []
let fetchQueue: Array<FetchResult | Error> = []
let assetQueue: Array<FetchResult | Error> = []
/** The answer the openFile stub gives (default: opened) — the tab-gone case overrides it. */
let openFileAnswer: Record<string, unknown> | null = null
/** Pending fetch resolvers for the close-during-spinner scenario. */
let pendingFetchResolvers: Array<(value: FetchResult) => void> = []
/** The rev the `file:edit { op: 'describe' }` stub answers (the downloaded
 * bytes' checksum — F-B's bind stamp reads it). */
let describeRev: string | null = null
let describeCalls = 0

function codedError(code: string): Error {
  return Object.assign(new Error(`stub: ${code}`), { code })
}

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    pcFetchProjectFile: async (input: Record<string, unknown>) => {
      fetchCalls.push(input)
      const queued = fetchQueue.shift()
      if (queued instanceof Error) throw queued
      if (queued) return queued
      return new Promise<FetchResult>((resolve) => { pendingFetchResolvers.push(resolve) })
    },
    pcGetAsset: async (input: Record<string, unknown>) => {
      assetCalls.push(input)
      const queued = assetQueue.shift()
      if (queued instanceof Error) throw queued
      if (queued) return queued
      throw codedError('pc_not_found')
    },
    fileEdit: async (input: Record<string, unknown>) => {
      if (input.op === 'describe') {
        describeCalls += 1
        return { op: 'describe', result: { realPath: input.path, kind: 'text', sizeBytes: 4, mtimeMs: 0, textEditable: true, writeScope: 'own', rev: describeRev } }
      }
      throw new Error(`unexpected op ${String(input.op)}`)
    },
    browserArea: {
      openFile: async (...args: unknown[]) => {
        openFileCalls.push(args[0] as Record<string, unknown>)
        return openFileAnswer ?? { status: 'opened', tabId: 'bound-tab' }
      },
      closeTab: async (...args: unknown[]) => {
        closeTabCalls.push(args[0] as Record<string, unknown>)
        return undefined
      },
    },
  },
})

const { render, cleanup, screen, waitFor, fireEvent, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { useProjectFileSource } = await import('../use-project-file-source')

/** Renders the hook and mirrors its state into assertion-friendly nodes. */
function Harness({ tab, sessionId, workspaceId }: { tab: Record<string, unknown>; sessionId?: string; workspaceId?: string | null }) {
  const source = useProjectFileSource({ tab: tab as never, sessionId, workspaceId })
  return createElement('div', { 'data-testid': 'harness' },
    createElement('div', { 'data-testid': 'phase', 'data-phase': source.phase }),
    createElement('div', { 'data-testid': 'reason', 'data-reason': source.failureReason ?? '' }),
    createElement('div', {
      'data-testid': 'flags',
      'data-current': source.currentVersion ?? '',
      'data-unverified': source.unverified ? '1' : '0',
      'data-recheck-reason': source.recheckFailureReason ?? '',
      'data-notice': source.versionNotice ? `${source.versionNotice.referenced}->${source.versionNotice.current}` : '',
    }),
    source.confirmElement,
  )
}

let nextTabId = 0

/** The UNBOUND project tab fixture (marker address, scope aboard). */
function unboundTab(partial: Record<string, unknown> = {}): Record<string, unknown> {
  nextTabId += 1
  return {
    id: `hook-tab-${nextTabId}`,
    kind: 'file-html',
    role: 'user',
    title: '报表.md',
    url: 'polo-ref://project/asset-1',
    file: {
      state: 'project',
      assetId: 'asset-1',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
      version: null,
      refVersion: 1,
    },
    ...partial,
  }
}

/** The BOUND project tab fixture (local path address, creation-time chip v3). */
function boundTab(partial: Record<string, unknown> = {}): Record<string, unknown> {
  nextTabId += 1
  return {
    id: `hook-tab-${nextTabId}`,
    kind: 'file-html',
    role: 'user',
    title: '报表.md',
    url: '/tmp/project-folder/报表.md',
    sizeBytes: 1024,
    file: {
      state: 'project',
      assetId: 'asset-1',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
      version: 3,
      refVersion: null,
    },
    ...partial,
  }
}

const SAVED = { path: '/tmp/project-folder/报表.md', version: 3, name: '报表.md', reused: false }

async function renderAndWaitPhase(tab: Record<string, unknown>, phase: string): Promise<void> {
  render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
  await waitFor(() => expect(screen.getByTestId('phase').getAttribute('data-phase')).toBe(phase))
}

afterEach(() => {
  cleanup()
  fetchCalls = []
  assetCalls = []
  openFileCalls = []
  closeTabCalls = []
  fetchQueue = []
  assetQueue = []
  openFileAnswer = null
  pendingFetchResolvers = []
  describeRev = null
  describeCalls = 0
})

describe('POO-304 U3: the unbound flow — the >50 MB confirm gate (Q8-B)', () => {
  it('cancel (the dialog 取消) closes THIS tab and never opens anything', async () => {
    fetchQueue = [{ needsConfirm: true, sizeBytes: 51_000_000, version: 3, name: '报表.md' }]
    const tab = unboundTab()
    render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    // The dialog floats over the spinner; the copy is the Q8-B pair.
    await waitFor(() => expect(screen.getByTestId('confirm-dialog-cancel')).toBeTruthy())
    expect(screen.getByTestId('phase').getAttribute('data-phase')).toBe('confirm')
    const dialogText = screen.getByTestId('browser-area-file-large-confirm').textContent ?? ''
    expect(dialogText).toContain('browserArea.file.largeTitle')
    expect(dialogText).toContain('browserArea.file.largeBody')
    expect(dialogText).toContain('browserArea.file.downloadToLocal')

    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
    await waitFor(() => expect(closeTabCalls).toHaveLength(1))
    expect(closeTabCalls[0]).toEqual({ sessionId: 'sess-1', tabId: tab.id })
    expect(openFileCalls).toHaveLength(0)
    // Exactly ONE wire call — the cancelled ask does not retry on its own.
    expect(fetchCalls).toHaveLength(1)
  })

  it('confirm refetches with largeFileConfirmed:true and BINDS the local copy (path + ref + title)', async () => {
    fetchQueue = [
      { needsConfirm: true, sizeBytes: 51_000_000, version: 3, name: '报表.md' },
      SAVED,
    ]
    const tab = unboundTab()
    render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(screen.getByTestId('confirm-dialog-action')).toBeTruthy())
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))

    await waitFor(() => expect(openFileCalls).toHaveLength(1))
    expect(fetchCalls).toHaveLength(2)
    expect(fetchCalls[1]!.largeFileConfirmed).toBe(true)
    expect(fetchCalls[1]!.offlineFallback).toBe(true)
    expect(fetchCalls[1]!.sessionId).toBe('sess-1')
    // P3 review (窄竞态): the binding call carries the caller's own tabId so
    // Main can refuse to re-create a tab that was closed mid-download.
    expect(openFileCalls[0]).toEqual({
      sessionId: 'sess-1',
      path: SAVED.path,
      ref: { type: 'project-file', id: 'asset-1', version: 3, refVersion: 1, productSpaceId: 'ps-1', projectId: 'pj-1' },
      title: '报表.md',
      tabId: tab.id,
    })
    // Bound → ready, the referenced v1 vs current v3 notice values ride out.
    expect(screen.getByTestId('phase').getAttribute('data-phase')).toBe('ready')
    expect(screen.getByTestId('flags').getAttribute('data-notice')).toBe('1->3')
  })

  it('P3 review (窄竞态): a tab-gone binding answer (Main closed the tab mid-download) updates nothing', async () => {
    fetchQueue = [{ ...SAVED, reused: true }]
    openFileAnswer = { status: 'tab-gone' }
    const tab = unboundTab()
    render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(openFileCalls).toHaveLength(1))
    await act(async () => {})
    // The unmounting hook swallows the answer: no state flip, no recheck stamp.
    expect(screen.getByTestId('phase').getAttribute('data-phase')).not.toBe('ready')
  })

  it('an offline copy (unverified:true) binds WITH the unverified flag', async () => {
    fetchQueue = [{ ...SAVED, reused: true, unverified: true, version: 2 }]
    const tab = unboundTab({ url: 'polo-ref://project/asset-off', file: { state: 'project', assetId: 'asset-off', productSpaceId: 'ps-1', projectId: 'pj-1', version: null, refVersion: null } })
    await renderAndWaitPhase(tab, 'ready')
    expect(openFileCalls).toHaveLength(1)
    expect(screen.getByTestId('flags').getAttribute('data-unverified')).toBe('1')
    // No referenced version → no version notice.
    expect(screen.getByTestId('flags').getAttribute('data-notice')).toBe('')
  })

  it('without a project scope the face is noProject and NOTHING is fetched', async () => {
    const tab = unboundTab({ file: { state: 'project', assetId: 'asset-1', version: null, refVersion: null } })
    await renderAndWaitPhase(tab, 'failure')
    expect(screen.getByTestId('reason').getAttribute('data-reason')).toBe('noProject')
    expect(fetchCalls).toHaveLength(0)
  })

  it('P0 review cross-layer: a LINK-path tab (the opener ref payload verbatim: scope + refVersion) fetches — never noProject', async () => {
    // The payload `createChatReferenceOpener` produces (open-chat-reference
    // tests pin it) after Main copies the ref into the tab's file sub-state.
    // Before the fix the link path carried neither the scope ids nor the
    // referenced version — the tab showed noProject with zero requests.
    fetchQueue = [{ ...SAVED, version: 3 }]
    const tab = unboundTab({
      title: '链接引用.md',
      file: {
        state: 'project',
        assetId: 'ast_link',
        productSpaceId: 'ps-1',
        projectId: 'pj-1',
        version: 1,
        refVersion: 1,
      },
    })
    await renderAndWaitPhase(tab, 'ready')
    // The fetch ran WITH the scope (the noProject face would skip the wire).
    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0]).toMatchObject({ productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'ast_link' })
    // And the referenced-vs-current notice is ARMED on the link path (FP-06
    // 连带: refVersion 有值 → 版本提示条可出现).
    expect(screen.getByTestId('flags').getAttribute('data-notice')).toBe('1->3')
  })
})

describe('POO-304 U3: the failure reason mapping is the closed set (D4)', () => {
  async function reasonFor(code: string, assets: Array<FetchResult | Error> = []): Promise<string> {
    fetchQueue = [codedError(code)]
    assetQueue = [...assets]
    const tab = unboundTab()
    await renderAndWaitPhase(tab, 'failure')
    const reason = screen.getByTestId('reason').getAttribute('data-reason')
    cleanup()
    return reason ?? ''
  }

  it('pc_forbidden → forbidden', async () => {
    expect(await reasonFor('pc_forbidden')).toBe('forbidden')
  })
  it('POO-383 (PFR-49): pc_service_unavailable → serviceUnavailable; pc_network_unreachable → offline', async () => {
    expect(await reasonFor('pc_service_unavailable')).toBe('serviceUnavailable')
    expect(await reasonFor('pc_network_unreachable')).toBe('offline')
  })
  it('P3 review: pc_signin_required → signin (the face shows the first-class signinRequired copy)', async () => {
    expect(await reasonFor('pc_signin_required')).toBe('signin')
  })
  it('pc_local_file_failed → localFailed', async () => {
    expect(await reasonFor('pc_local_file_failed')).toBe('localFailed')
  })
  it('PRODUCT_SPACE_CONTEXT_REQUIRED → noProject', async () => {
    expect(await reasonFor('PRODUCT_SPACE_CONTEXT_REQUIRED')).toBe('noProject')
  })
  it('an unmapped code → unknown', async () => {
    expect(await reasonFor('pc_revision_conflict')).toBe('unknown')
  })
  it('pc_not_found → pcGetAsset decides: trashedAt set → trashed', async () => {
    expect(await reasonFor('pc_not_found', [{ asset: { current: { version: 3 }, trashedAt: '2026-12-01T00:00:00.000Z' } }])).toBe('trashed')
    expect(assetCalls).toHaveLength(1)
  })
  it('pc_not_found → pcGetAsset decides: not trashed → notFound (已删除)', async () => {
    expect(await reasonFor('pc_not_found', [{ asset: { current: { version: 3 }, trashedAt: null } }])).toBe('notFound')
  })
  it('P3 review: pc_not_found + the detail read failing with a service error → THAT error maps (serviceUnavailable), never a blanket 已删除', async () => {
    expect(await reasonFor('pc_not_found', [codedError('pc_service_unavailable')])).toBe('serviceUnavailable')
  })
  it('P3 review: pc_not_found + the detail read forbidden → forbidden (a lost grant is not a delete verdict)', async () => {
    expect(await reasonFor('pc_not_found', [codedError('pc_forbidden')])).toBe('forbidden')
  })
  it('P3 review: pc_not_found + the detail read answering pc_not_found too → really notFound', async () => {
    expect(await reasonFor('pc_not_found', [codedError('pc_not_found')])).toBe('notFound')
  })
})

describe('POO-304 U3: the bound flow — content first, the 60 s deduped recheck', () => {
  it('a bound tab shows content immediately and rechecks the version exactly once', async () => {
    assetQueue = [{ asset: { current: { version: 3 }, trashedAt: null } }]
    await renderAndWaitPhase(boundTab(), 'ready')
    expect(fetchCalls).toHaveLength(0)
    expect(assetCalls).toHaveLength(1)
  })

  it('a newer server version returns to the spinner, downloads and REBINDS', async () => {
    // R4 G1: an unproven copy (no sync entry, no stamp) must NOT auto-rebind
    // — the rebind choreography needs the legal shape: a bound copy whose
    // stamp certifies it IS the served v3.
    registry.register(BOUND_PATH)
    registry.markLoaded(BOUND_PATH, { content: 'v3 bytes\n', rev: 'c'.repeat(64), eol: 'lf', bom: false, describe: null })
    projectFileSync.attachProjectFileSync(BOUND_PATH, { workspaceId: 'ws-1', productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'asset-1' })
    projectFileSync.noteBoundCopyStamp(BOUND_PATH, { checksum: 'c'.repeat(64), version: 3 })
    assetQueue = [{ asset: { current: { version: 5 }, trashedAt: null } }]
    fetchQueue = [{ ...SAVED, path: '/tmp/project-folder/报表.md', version: 5 }]
    const tab = boundTab()
    render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(openFileCalls).toHaveLength(1))
    expect(openFileCalls[0]).toMatchObject({ sessionId: 'sess-1', path: SAVED.path, ref: { type: 'project-file', id: 'asset-1', version: 5 } })
    expect(screen.getByTestId('flags').getAttribute('data-current')).toBe('5')
    registry.__resetForTests()
    projectFileSync.__resetProjectFileSyncForTests()
  })

  it('a FAILED recheck keeps the content phase and raises the unverified notice (D5)', async () => {
    assetQueue = [codedError('pc_service_unavailable')]
    const tab = boundTab()
    await renderAndWaitPhase(tab, 'ready')
    expect(screen.getByTestId('phase').getAttribute('data-phase')).toBe('ready')
    expect(screen.getByTestId('flags').getAttribute('data-unverified')).toBe('1')
    expect(openFileCalls).toHaveLength(0)
  })

  it('P3 review: a failed recheck maps ITS reason — pc_forbidden surfaces on the flags', async () => {
    assetQueue = [codedError('pc_forbidden')]
    const tab = boundTab()
    await renderAndWaitPhase(tab, 'ready')
    expect(screen.getByTestId('phase').getAttribute('data-phase')).toBe('ready')
    expect(screen.getByTestId('flags').getAttribute('data-unverified')).toBe('1')
    expect(screen.getByTestId('flags').getAttribute('data-recheck-reason')).toBe('forbidden')
  })

  it('remounting the SAME tab within 60 s does not recheck again (the per-tab dedup)', async () => {
    assetQueue = [{ asset: { current: { version: 3 }, trashedAt: null } }]
    const tab = boundTab()
    const first = render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(assetCalls).toHaveLength(1))
    first.unmount()
    // Switch back within the dedup window: no second wire call.
    render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await act(async () => {})
    expect(assetCalls).toHaveLength(1)
  })
})

describe('POO-304 U3: a tab closed during the spinner is never re-opened', () => {
  it('the completed fetch after unmount does NOT bind (下载无法中止，完成后不重开页签)', async () => {
    const tab = unboundTab()
    const view = render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(fetchCalls).toHaveLength(1))
    view.unmount()
    // The download completes after the tab went away.
    await act(async () => {
      for (const resolve of pendingFetchResolvers) resolve(SAVED)
      pendingFetchResolvers = []
    })
    await act(async () => {})
    expect(openFileCalls).toHaveLength(0)
    expect(closeTabCalls).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------ */
/* POO-450 (U13): the periodic recheck, the dirty guard and 已更新      */
/* ------------------------------------------------------------------ */

import * as registry from '../../components/file-editor/fileEditorRegistry'
import { setFileEditorClockForTests } from '../../components/file-editor/fileEditorRegistry'
import { ManualClock } from '../../components/file-editor/__tests__/manual-clock'
import * as projectFileSync from '../../components/file-editor/useProjectFileSync'

const BOUND_PATH = '/tmp/project-folder/报表.md'

function resetU13State(): void {
  registry.__resetForTests()
  projectFileSync.__resetProjectFileSyncForTests()
  setFileEditorClockForTests(null)
}

describe('POO-450 U13: the version recheck gains includeEditLease + the dirty guard', () => {
  it('the recheck detail read carries includeEditLease (the U12 header read refresh rides it)', async () => {
    resetU13State()
    assetQueue = [{ asset: { current: { version: 3, checksumSha256: 'f'.repeat(64) }, revision: 51, trashedAt: null } }]
    await renderAndWaitPhase(boundTab(), 'ready')
    expect(assetCalls).toHaveLength(1)
    expect(assetCalls[0]!.includeEditLease).toBe(true)
    resetU13State()
  })

  it('unwritten edits + a newer server version raise the incoming state and DO NOT overwrite the copy', async () => {
    resetU13State()
    registry.register(BOUND_PATH)
    registry.markLoaded(BOUND_PATH, { content: 'mine\n', rev: 'a'.repeat(64), eol: 'lf', bom: false, describe: null })
    registry.setPendingContent(BOUND_PATH, 'mine-dirty\n')
    assetQueue = [{ asset: { current: { version: 4, checksumSha256: null }, revision: 60, trashedAt: null } }]
    await renderAndWaitPhase(boundTab(), 'ready')
    // No download — the copy is untouched; the three-option owns the decision.
    expect(fetchCalls).toHaveLength(0)
    expect(openFileCalls).toHaveLength(0)
    const snapshot = projectFileSync.getSnapshot(BOUND_PATH)
    expect(snapshot?.incoming?.version).toBe(4)
    expect(snapshot?.incoming?.revision).toBe(60)
    resetU13State()
  })

  it('a CLEAN file auto-rebinds a newer version and flashes 已更新', async () => {
    resetU13State()
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    // R4 G1: the rebind needs proof — a stamped copy whose disk bytes ARE the
    // served v3 (without a stamp the recheck judges dirty, R4 H1).
    registry.register(BOUND_PATH)
    registry.markLoaded(BOUND_PATH, { content: 'v3 bytes\n', rev: 'c'.repeat(64), eol: 'lf', bom: false, describe: null })
    projectFileSync.attachProjectFileSync(BOUND_PATH, { workspaceId: 'ws-1', productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'asset-1' })
    projectFileSync.noteBoundCopyStamp(BOUND_PATH, { checksum: 'c'.repeat(64), version: 3 })
    assetQueue = [{ asset: { current: { version: 4, checksumSha256: null }, revision: 61, trashedAt: null } }]
    fetchQueue = [{ path: BOUND_PATH, version: 4, name: '报表.md', reused: false }]
    await renderAndWaitPhase(boundTab(), 'ready')
    expect(fetchCalls).toHaveLength(1)
    expect(openFileCalls).toHaveLength(1)
    expect(openFileCalls[0]!.ref && (openFileCalls[0]!.ref as Record<string, unknown>).version).toBe(4)
    expect(projectFileSync.getSnapshot(BOUND_PATH)?.updatedFlashAt).not.toBeNull()
    clock.advance(10_000)
    expect(projectFileSync.getSnapshot(BOUND_PATH)?.updatedFlashAt).toBeNull()
    resetU13State()
  })

  it('F-B (P2-3 改写): 首次复核+已落戳+相等 → clean auto-rebind（真正主路径：落戳替代 R3 的首次复核豁免）', async () => {
    resetU13State()
    // A pure viewer copy bound at v3 THIS lifecycle (the bind stamped the
    // confirmed v3 checksum — the download served these bytes); this
    // renderer never published anything, so B never sees the assistant's
    // file_edit_result. The OLD form of this test walked the R3 first-recheck
    // EXEMPTION (no seed at all) — under the conservative verdict that path
    // now takes the three-option, so the main path must be seeded.
    registry.register(BOUND_PATH)
    registry.markLoaded(BOUND_PATH, { content: 'v3 bytes\n', rev: 'c'.repeat(64), eol: 'lf', bom: false, describe: null })
    projectFileSync.attachProjectFileSync(BOUND_PATH, { workspaceId: 'ws-1', productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'asset-1' })
    projectFileSync.noteBoundCopyStamp(BOUND_PATH, { checksum: 'c'.repeat(64), version: 3 })
    // A colleague published v4; the recheck's read answers its real checksum.
    assetQueue = [{ asset: { current: { version: 4, checksumSha256: 'd'.repeat(64) }, revision: 61, trashedAt: null } }]
    fetchQueue = [{ path: BOUND_PATH, version: 4, name: '报表.md', reused: false }]
    await renderAndWaitPhase(boundTab(), 'ready')
    // The disk rev equals the stamp (this copy corresponds to the confirmed
    // v3) → clean: the silent 换新 path re-downloads; the three-option never
    // fires.
    await waitFor(() => expect(fetchCalls).toHaveLength(1))
    expect(openFileCalls).toHaveLength(1)
    const snapshot = projectFileSync.getSnapshot(BOUND_PATH)
    expect(snapshot?.incoming ?? null).toBeNull()
    expect(snapshot?.updatedFlashAt).not.toBeNull()
    resetU13State()
  })

  it('R3 review (D1 B-side): a never-published copy with locally SAVED bytes meets a newer version → three-option (真有本地字节)', async () => {
    resetU13State()
    registry.register(BOUND_PATH)
    registry.markLoaded(BOUND_PATH, { content: 'v3 bytes\n', rev: 'c'.repeat(64), eol: 'lf', bom: false, describe: null })
    projectFileSync.attachProjectFileSync(BOUND_PATH, { workspaceId: 'ws-1', productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'asset-1' })
    // A previous recheck confirmed the v3 checksum to THIS copy…
    projectFileSync.noteServerAsset(BOUND_PATH, { revision: 50, version: 3, checksumSha256: 'c'.repeat(64) })
    // …then the user saved local bytes (a write that has not published).
    registry.markLoaded(BOUND_PATH, { content: 'my local edit\n', rev: 'e'.repeat(64), eol: 'lf', bom: false, describe: null })
    assetQueue = [{ asset: { current: { version: 4, checksumSha256: 'd'.repeat(64) }, revision: 61, trashedAt: null } }]
    await renderAndWaitPhase(boundTab(), 'ready')
    // The disk rev differs from the copy's OWN confirmed checksum → real
    // local-only bytes → the three-option owns the decision; no overwrite.
    await waitFor(() => expect(projectFileSync.getSnapshot(BOUND_PATH)?.incoming?.version).toBe(4))
    expect(projectFileSync.getSnapshot(BOUND_PATH)?.incoming?.revision).toBe(61)
    expect(fetchCalls).toHaveLength(0)
    expect(openFileCalls).toHaveLength(0)
    resetU13State()
  })

  it('the 60s periodic timer re-runs the recheck after the dedup window', async () => {
    resetU13State()
    const realNow = Date.now
    let fakeNow = realNow()
    Date.now = () => fakeNow
    const intervals: Array<{ fn: () => void; ms: number }> = []
    const originalSetInterval = window.setInterval.bind(window)
    ;(window as unknown as { setInterval: (fn: () => void, ms: number) => unknown }).setInterval = (fn: () => void, ms: number) => {
      intervals.push({ fn, ms })
      return 0
    }
    try {
      assetQueue = [
        { asset: { current: { version: 3, checksumSha256: null }, revision: 50, trashedAt: null } },
        { asset: { current: { version: 3, checksumSha256: null }, revision: 50, trashedAt: null } },
      ]
      const tab = boundTab()
      render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
      await waitFor(() => expect(assetCalls).toHaveLength(1))
      // Exactly ONE 60s periodic timer for the bound tab (other 50ms-style
      // timers from RTL/happy-dom internals don't count).
      const mine = intervals.filter((interval) => interval.ms === 60_000)
      expect(mine).toHaveLength(1)
      // Inside the dedup window: the timer fires but the recheck dedupes.
      fakeNow += 30_000
      intervals[0]!.fn()
      await act(async () => {})
      expect(assetCalls).toHaveLength(1)
      // Past the window: the periodic recheck runs.
      fakeNow += 31_000
      intervals[0]!.fn()
      await waitFor(() => expect(assetCalls).toHaveLength(2))
    } finally {
      ;(window as unknown as { setInterval: (fn: () => void, ms: number) => unknown }).setInterval = originalSetInterval as never
      Date.now = realNow
      resetU13State()
    }
  })

  it('after a sync action resolves (a published publish bumps actionSeq), the tab re-aligns through a recheck', async () => {
    resetU13State()
    assetQueue = [
      { asset: { current: { version: 3, checksumSha256: null }, revision: 50, trashedAt: null } },
      { asset: { current: { version: 3, checksumSha256: null }, revision: 50, trashedAt: null } },
    ]
    // A real publish through the sync engine — the SAME flow the conflict
    // cards' resolutions end with.
    projectFileSync.setProjectFileSyncBridgeForTests({
      fileEdit: async (request: { op: string }) => {
        if (request.op === 'describe') return { op: 'describe', result: { realPath: BOUND_PATH, kind: 'text', sizeBytes: 4, mtimeMs: 0, textEditable: true, writeScope: 'own', rev: 'a'.repeat(64) } }
        if (request.op === 'syncPending') return { op: 'syncPending', result: { attempted: 1, remaining: 0, result: { status: 'published', assetId: 'asset-1', version: 6, name: '报表.md', revision: 51 } } }
        throw new Error(`unexpected op ${request.op}`)
      },
      pcGetAsset: async () => ({ asset: { revision: 50, current: { version: 3, checksumSha256: null } } }),
      pcFetchProjectFile: async () => ({ path: BOUND_PATH, version: 6, name: '报表.md', reused: true, layer: 'material' }),
      fileWriteText: async () => ({ status: 'written', rev: 'b'.repeat(64), sizeBytes: 4, historyId: null }),
    })
    const tab = boundTab()
    render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(assetCalls).toHaveLength(1))
    // The sync publish resolves — actionSeq bumps, the watcher re-runs the
    // recheck WITHOUT waiting for the dedup window. (The harness has no
    // FileEditorHost, so the pc identity attaches explicitly.)
    await act(async () => {
      projectFileSync.attachProjectFileSync(BOUND_PATH, {
        workspaceId: 'ws-1',
        productSpaceId: 'ps-1',
        projectId: 'pj-1',
        assetId: 'asset-1',
      })
      projectFileSync.publishNow(BOUND_PATH, 'self-save')
    })
    await waitFor(() => expect(assetCalls).toHaveLength(2), { timeout: 2_000 })
    resetU13State()
  })
})

describe('POO-450 review P1-9: the rebind re-reads the editor face; unpublished local writes block the overwrite', () => {
  it('auto-rebind bumps the registry contentRevision so the editor face re-reads (UEE-18)', async () => {
    resetU13State()
    registry.register(BOUND_PATH)
    registry.markLoaded(BOUND_PATH, { content: 'old-copy\n', rev: 'a'.repeat(64), eol: 'lf', bom: false, describe: null })
    // R4 G1: the rebind is legal only with the bind stamp proving this copy
    // IS the served version (an unproven copy takes the three-option now).
    projectFileSync.attachProjectFileSync(BOUND_PATH, { workspaceId: 'ws-1', productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'asset-1' })
    projectFileSync.noteBoundCopyStamp(BOUND_PATH, { checksum: 'a'.repeat(64), version: 3 })
    expect(registry.getSnapshot(BOUND_PATH)?.contentRevision).toBe(0)
    assetQueue = [{ asset: { current: { version: 4, checksumSha256: null }, revision: 61, trashedAt: null } }]
    fetchQueue = [{ path: BOUND_PATH, version: 4, name: '报表.md', reused: false }]
    await renderAndWaitPhase(boundTab(), 'ready')
    expect(fetchCalls).toHaveLength(1)
    // The fresh copy replaced the bytes — the editor face must re-read them
    // instead of editing the stale face into the next conflict.
    expect(registry.getSnapshot(BOUND_PATH)?.contentRevision).toBe(1)
    resetU13State()
  })

  it('a written-but-unpublished save (30s debounce window) raises the three-option, never an overwrite', async () => {
    resetU13State()
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    // The published baseline: disk bytes a…a are ON the server (v6).
    projectFileSync.attachProjectFileSync(BOUND_PATH, { workspaceId: 'ws-1', productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'asset-1' })
    projectFileSync.setProjectFileSyncBridgeForTests({
      fileEdit: async (request: { op: string }) => {
        if (request.op === 'describe') return { op: 'describe', result: { realPath: BOUND_PATH, kind: 'text', sizeBytes: 4, mtimeMs: 0, textEditable: true, writeScope: 'own', rev: 'a'.repeat(64) } }
        if (request.op === 'syncPending') return { op: 'syncPending', result: { attempted: 1, remaining: 0, result: { status: 'published', assetId: 'asset-1', version: 6, name: '报表.md', revision: 51 } } }
        throw new Error(`unexpected op ${request.op}`)
      },
      pcGetAsset: async () => ({ asset: { revision: 50, current: { version: 6, checksumSha256: null } } }),
      pcFetchProjectFile: async () => ({ path: BOUND_PATH, version: 6, name: '报表.md', reused: true }),
      fileWriteText: async () => ({ status: 'written', rev: 'b'.repeat(64), sizeBytes: 4, historyId: null }),
    })
    await act(async () => {
      projectFileSync.publishNow(BOUND_PATH, 'self-save')
    })
    expect(projectFileSync.getSnapshot(BOUND_PATH)?.phase).toBe('idle')
    // A LATER self-save landed on disk inside the debounce window — the
    // registry's written rev moved past the published one.
    registry.register(BOUND_PATH)
    registry.markLoaded(BOUND_PATH, { content: 'newer-local\n', rev: 'c'.repeat(64), eol: 'lf', bom: false, describe: null })
    // The recheck sees a NEWER server version while those bytes are unpublished.
    assetQueue = [{ asset: { current: { version: 7, checksumSha256: null }, revision: 70, trashedAt: null } }]
    await renderAndWaitPhase(boundTab(), 'ready')
    // No download — re-fetching would silently discard the local save.
    expect(fetchCalls).toHaveLength(0)
    expect(openFileCalls).toHaveLength(0)
    expect(projectFileSync.getSnapshot(BOUND_PATH)?.incoming?.version).toBe(7)
    resetU13State()
  })

  it('a FAILING publish (phase failed) blocks the auto-rebind the same way', async () => {
    resetU13State()
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    projectFileSync.attachProjectFileSync(BOUND_PATH, { workspaceId: 'ws-1', productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'asset-1' })
    projectFileSync.setProjectFileSyncBridgeForTests({
      fileEdit: async (request: { op: string }) => {
        if (request.op === 'describe') return { op: 'describe', result: { realPath: BOUND_PATH, kind: 'text', sizeBytes: 4, mtimeMs: 0, textEditable: true, writeScope: 'own', rev: 'a'.repeat(64) } }
        if (request.op === 'syncPending') return { op: 'syncPending', result: { attempted: 1, remaining: 1 } } // retry — the journal keeps it
        throw new Error(`unexpected op ${request.op}`)
      },
      pcGetAsset: async () => ({ asset: { revision: 50, current: { version: 6, checksumSha256: null } } }),
      pcFetchProjectFile: async () => ({ path: BOUND_PATH, version: 6, name: '报表.md', reused: true }),
      fileWriteText: async () => ({ status: 'written', rev: 'b'.repeat(64), sizeBytes: 4, historyId: null }),
    })
    await act(async () => {
      projectFileSync.publishNow(BOUND_PATH, 'self-save')
    })
    expect(projectFileSync.getSnapshot(BOUND_PATH)?.phase).toBe('failed')
    registry.register(BOUND_PATH)
    registry.markLoaded(BOUND_PATH, { content: 'local-unpublished\n', rev: 'c'.repeat(64), eol: 'lf', bom: false, describe: null })
    assetQueue = [{ asset: { current: { version: 7, checksumSha256: null }, revision: 70, trashedAt: null } }]
    await renderAndWaitPhase(boundTab(), 'ready')
    expect(fetchCalls).toHaveLength(0)
    expect(projectFileSync.getSnapshot(BOUND_PATH)?.incoming?.version).toBe(7)
    resetU13State()
  })
})

/* ------------------------------------------------------------------ */
/* POO-450 F-B: 发布知识以服务端确认为准                                 */
/* ------------------------------------------------------------------ */

describe('POO-450 F-B: 重启恢复页签的保守 dirty 判定 + bindLocalCopy 落戳', () => {
  it('a) 重启场景（发布知识空+已确认空+本地未发布字节+服务端新版本）→ dirty 三选一，绝不自动换新', async () => {
    resetU13State()
    // A restored tab: the registry baseline carries the LOCAL bytes (written
    // to disk but never published from this renderer — lastPublishedRev is
    // unknown after the restart), and NO server checksum was ever confirmed
    // to this copy (the restored tab binds without a download).
    registry.register(BOUND_PATH)
    registry.markLoaded(BOUND_PATH, { content: 'my unpublished bytes\n', rev: 'e'.repeat(64), eol: 'lf', bom: false, describe: null })
    projectFileSync.attachProjectFileSync(BOUND_PATH, { workspaceId: 'ws-1', productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'asset-1' })
    // A colleague published v4 while we were gone; the recheck's read answers
    // its real checksum.
    assetQueue = [{ asset: { current: { version: 4, checksumSha256: 'd'.repeat(64) }, revision: 61, trashedAt: null } }]
    await renderAndWaitPhase(boundTab(), 'ready')
    // Conservative verdict: with no confirmed checksum the copy cannot prove
    // its bytes are the confirmed version — re-fetching would silently
    // overwrite the unpublished bytes. The three-option owns the decision.
    expect(fetchCalls).toHaveLength(0)
    expect(openFileCalls).toHaveLength(0)
    expect(projectFileSync.getSnapshot(BOUND_PATH)?.incoming?.version).toBe(4)
    expect(projectFileSync.getSnapshot(BOUND_PATH)?.incoming?.revision).toBe(61)
    resetU13State()
  })

  it('b-stamp) 本生命周期经 pcFetchProjectFile 下载绑定的副本在 bind 时落确认戳（describe 的 rev）', async () => {
    resetU13State()
    fetchQueue = [{ ...SAVED, reused: false }]
    // The fresh download's bytes — what describe answers right after the bind.
    describeRev = 'c'.repeat(64)
    const tab = unboundTab()
    await renderAndWaitPhase(tab, 'ready')
    expect(openFileCalls).toHaveLength(1)
    // The bind stamped the sync entry: the copy's checksum was CONFIRMED by
    // the server serving this download. The recheck's 「豁免只限本生命周期
    // 下载的副本」 rides this stamp (P2-3: the main path must be seeded, not
    // exempted).
    expect(describeCalls).toBeGreaterThanOrEqual(1)
    expect(projectFileSync.confirmedServerChecksumOf(SAVED.path)).toBe(describeRev)
    resetU13State()
  })

  it('R4 G2 (H4): reused:true（可信侧未下发字节）的副本不落戳——本地已编辑字节不得被认证为已确认', async () => {
    resetU13State()
    // The trusted side reused the registered copy (version-only judgment,
    // 红线⑥ — never a content hash): NO bytes were served, so describe's rev
    // belongs to whatever sits on disk locally — here the user's UNPUBLISHED
    // edit (a journal entry pending after a restart).
    fetchQueue = [{ ...SAVED, reused: true, sizeBytes: 1024 }]
    describeRev = 'e'.repeat(64)
    const tab = unboundTab()
    await renderAndWaitPhase(tab, 'ready')
    expect(openFileCalls).toHaveLength(1)
    // No stamp: a reused copy cannot vouch for its own bytes — it stays on
    // the recheck's conservative dirty branch (宁弹三选一不可静默覆盖).
    expect(projectFileSync.confirmedServerChecksumOf(SAVED.path)).toBeNull()
    // And the conservative verdict follows through the standard recheck
    // inputs: edited disk bytes + no confirmed checksum → dirty.
    registry.register(SAVED.path)
    registry.markLoaded(SAVED.path, { content: 'my unpublished edit\n', rev: 'e'.repeat(64), eol: 'lf', bom: false, describe: null })
    projectFileSync.attachProjectFileSync(SAVED.path, { workspaceId: 'ws-1', productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'asset-1' })
    expect(projectFileSync.hasUnpublishedLocalWrite(SAVED.path, projectFileSync.confirmedServerChecksumOf(SAVED.path))).toBe(true)
    resetU13State()
  })
})

/* ------------------------------------------------------------------ */
/* POO-450 R4 G1: 复核先于编辑器就绪——不得静默换新覆盖本地字节            */
/* ------------------------------------------------------------------ */

describe('POO-450 R4 G1: 复核先于挂载/加载 → dirty 三选一，绝不自动换新', () => {
  it('H1-a 语义: 复核时 sync entry 未 attach（懒加载编辑器块还在路上）→ dirty 三选一，fetchCalls=0', async () => {
    resetU13State()
    // NO registry entry, NO sync entry, NO stamp — exactly what the first
    // recheck sees on a cold start while the lazy editor chunk + two IPCs
    // are still in flight. The disk may hold unpublished bytes the whole time.
    assetQueue = [{ asset: { current: { version: 4, checksumSha256: 'd'.repeat(64) }, revision: 61, trashedAt: null } }]
    await renderAndWaitPhase(boundTab(), 'ready')
    // The verdict lands dirty: the incoming three-option owns the decision.
    await waitFor(() => expect(projectFileSync.getSnapshot(BOUND_PATH)?.incoming?.version).toBe(4))
    expect(projectFileSync.getSnapshot(BOUND_PATH)?.incoming?.revision).toBe(61)
    // The copy was never re-fetched over (fetchCalls=0 或被拦).
    expect(fetchCalls).toHaveLength(0)
    expect(openFileCalls).toHaveLength(0)
    resetU13State()
  })

  it('H1-b 语义: sync entry 已挂但 lastWrittenRev 未定（加载在途）且无落戳 → dirty 三选一，fetchCalls=0', async () => {
    resetU13State()
    // The editor host has attached (hosted) but the load has not settled —
    // the registry answers lastWrittenRev null and no bind stamp exists.
    projectFileSync.attachProjectFileSync(BOUND_PATH, { workspaceId: 'ws-1', productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'asset-1' })
    registry.register(BOUND_PATH)
    assetQueue = [{ asset: { current: { version: 4, checksumSha256: 'd'.repeat(64) }, revision: 61, trashedAt: null } }]
    await renderAndWaitPhase(boundTab(), 'ready')
    await waitFor(() => expect(projectFileSync.getSnapshot(BOUND_PATH)?.incoming?.version).toBe(4))
    expect(fetchCalls).toHaveLength(0)
    expect(openFileCalls).toHaveLength(0)
    resetU13State()
  })

  it('对照: 已落戳副本 + lastWrittenRev 未定 → 仍 clean 自动换新（落戳副本不受影响）', async () => {
    resetU13State()
    // A bind-stamped viewer copy whose editor load is still in flight: the
    // stamp certifies the disk bytes ARE the served v3 — the auto-rebind path
    // must stay open (the three-option would be a false alarm here).
    projectFileSync.attachProjectFileSync(BOUND_PATH, { workspaceId: 'ws-1', productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'asset-1' })
    registry.register(BOUND_PATH)
    projectFileSync.noteBoundCopyStamp(BOUND_PATH, { checksum: 'c'.repeat(64), version: 3 })
    assetQueue = [{ asset: { current: { version: 4, checksumSha256: 'd'.repeat(64) }, revision: 61, trashedAt: null } }]
    fetchQueue = [{ path: BOUND_PATH, version: 4, name: '报表.md', reused: false }]
    await renderAndWaitPhase(boundTab(), 'ready')
    await waitFor(() => expect(fetchCalls).toHaveLength(1))
    expect(openFileCalls).toHaveLength(1)
    expect(projectFileSync.getSnapshot(BOUND_PATH)?.incoming ?? null).toBeNull()
    resetU13State()
  })

  /** R5 probe-parity clock: fake Date.now + capture the 60s recheck timer.
   * The stub swallows RTL waitFor's own polling interval and `incoming` never
   * touches the DOM, so callers poll the registry manually (`pollUntil`). */
  async function withRecheckClock(run: (tick: () => Promise<void>, pollUntil: (judge: () => boolean) => Promise<void>) => Promise<void>): Promise<void> {
    const realNow = Date.now
    let fakeNow = realNow()
    Date.now = () => fakeNow
    const intervals: Array<{ fn: () => void; ms: number }> = []
    const originalSetInterval = window.setInterval.bind(window)
    ;(window as unknown as { setInterval: (fn: () => void, ms: number) => unknown }).setInterval = (fn: () => void, ms: number) => {
      intervals.push({ fn, ms })
      return 0
    }
    const { act: actLocal } = await import('@testing-library/react')
    const pollUntil = async (judge: () => boolean): Promise<void> => {
      for (let i = 0; i < 100; i++) {
        if (judge()) return
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(judge()).toBe(true)
    }
    try {
      await run(async () => {
        fakeNow += 61_000
        const mine = intervals.filter((interval) => interval.ms === 60_000)
        mine[mine.length - 1]!.fn()
        await actLocal(async () => {})
      }, pollUntil)
    } finally {
      ;(window as unknown as { setInterval: typeof originalSetInterval }).setInterval = originalSetInterval as never
      Date.now = realNow
    }
  }

  it('R5 H1-a M1 三步（可编辑面）: 未 attach entry 被复核写入新 checksum → #2/#3 仍 dirty，绝不静默换新', async () => {
    resetU13State()
    // Every recheck answers the colleague's v4; the copy has no stamp and the
    // editor host never attaches in time (the lazy chunk is still loading).
    const v4 = { asset: { current: { version: 4, checksumSha256: 'd'.repeat(64) }, revision: 61, trashedAt: null } }
    assetQueue = [v4, v4, v4]
    await withRecheckClock(async (tick, pollUntil) => {
      const view = render(createElement(Harness, { tab: boundTab() as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
      try {
        // #1 (mount recheck): dirty → the incoming card; the project-less
        // entry is created; NO fetch.
        await pollUntil(() => projectFileSync.getSnapshot(BOUND_PATH)?.incoming?.version === 4)
        expect(fetchCalls).toHaveLength(0)
        const base = fetchCalls.length
        // #2: the entry exists now — noteServerAsset writes v4's checksum into
        // it. The caller arg / knowledge churn must NOT read back as a stamp.
        await tick()
        await pollUntil(() => projectFileSync.confirmedServerChecksumOf(BOUND_PATH) === 'd'.repeat(64))
        expect(fetchCalls.length).toBe(base)
        expect(projectFileSync.getSnapshot(BOUND_PATH)?.incoming?.version).toBe(4)
        // #3: the read-back no longer judges clean (R5 H1-a) — still no fetch,
        // the card stays up until a bind stamp or the user decides.
        await tick()
        expect(fetchCalls.length).toBe(base)
        expect(projectFileSync.getSnapshot(BOUND_PATH)?.incoming?.version).toBe(4)
      } finally {
        view.unmount()
        resetU13State()
      }
    })
  })

  it('R5 H1-b 豁免（hook 层）: html 页签（只读 iframe 面）无落戳 entry → 首复核仍 clean 自动换新', async () => {
    resetU13State()
    const HTML_PATH = '/tmp/project-folder/report.html'
    const v4 = { asset: { current: { version: 4, checksumSha256: 'd'.repeat(64) }, revision: 61, trashedAt: null } }
    assetQueue = [v4]
    fetchQueue = [{ path: HTML_PATH, version: 4, name: 'report.html', reused: false }]
    // The html face never mounts FileEditorMount — nothing on it is editable,
    // so no unpublished bytes can exist there and the conservative branch is
    // exempt (the original first-recheck auto-rebind; 宁可少豁免不可错豁免).
    const tab = boundTab({ url: HTML_PATH, title: 'report.html' })
    const view = render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    try {
      await waitFor(() => expect(fetchCalls).toHaveLength(1))
      expect(openFileCalls).toHaveLength(1)
      expect(projectFileSync.getSnapshot(HTML_PATH)?.incoming ?? null).toBeNull()
    } finally {
      view.unmount()
      resetU13State()
    }
  })

  // R7 H1-b 修正: the OFFICE formats (docx/xlsx/pptx) mount the FULL editing
  // face (ProjectFileViewer → officePreviewKind → FileEditorMount), so they
  // are NOT exempt — the first recheck with no bind stamp must raise the
  // conservative CARD, never silently auto-rebind over unpublished office
  // bytes (探针 r7a: the classifyFile-only predicate fetched over them).
  for (const ext of ['docx', 'xlsx', 'pptx']) {
    it(`R7 H1-b 修正（hook 层）: ${ext} 页签（FileEditorMount 可编辑面）无落戳 entry → 首复核保守 dirty 三选一，绝不静默换新`, async () => {
      resetU13State()
      const OFFICE_PATH = `/tmp/project-folder/report.${ext}`
      const v4 = { asset: { current: { version: 4, checksumSha256: 'd'.repeat(64) }, revision: 61, trashedAt: null } }
      assetQueue = [v4]
      // No fetchQueue answer: a fetch here would be the silent overwrite.
      const tab = boundTab({ url: OFFICE_PATH, title: `report.${ext}` })
      const view = render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
      try {
        await waitFor(() => expect(projectFileSync.getSnapshot(OFFICE_PATH)?.incoming?.version).toBe(4))
        expect(fetchCalls).toHaveLength(0)
        expect(openFileCalls).toHaveLength(0)
      } finally {
        view.unmount()
        resetU13State()
      }
    })
  }

  it('R7 H1-b 对照（hook 层）: pdf/png 页签（可预览+挂载面）同样保守 dirty；doc/zip（host-less 面）首复核 clean 自动换新', async () => {
    // pdf / png: the viewer mounts WITH an editor face — not exempt (宁弹设
    // 计); the recheck raises the card instead of overwriting.
    const v4 = { asset: { current: { version: 4, checksumSha256: 'd'.repeat(64) }, revision: 61, trashedAt: null } }
    for (const ext of ['pdf', 'png']) {
      resetU13State()
      const PATH = `/tmp/project-folder/report.${ext}`
      assetQueue = [v4]
      const tab = boundTab({ url: PATH, title: `report.${ext}` })
      const view = render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
      try {
        await waitFor(() => expect(projectFileSync.getSnapshot(PATH)?.incoming?.version).toBe(4))
        expect(fetchCalls).toHaveLength(0)
      } finally {
        view.unmount()
        resetU13State()
      }
    }
    // doc (legacy office convert face) / zip (unpreviewable face): host-less,
    // nothing editable → exempt, the original auto-rebind stays.
    for (const ext of ['doc', 'zip']) {
      resetU13State()
      const PATH = `/tmp/project-folder/report.${ext}`
      assetQueue = [v4]
      fetchQueue = [{ path: PATH, version: 4, name: `report.${ext}`, reused: false }]
      const tab = boundTab({ url: PATH, title: `report.${ext}` })
      const view = render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
      try {
        await waitFor(() => expect(fetchCalls).toHaveLength(1))
        expect(projectFileSync.getSnapshot(PATH)?.incoming ?? null).toBeNull()
      } finally {
        view.unmount()
        resetU13State()
      }
    }
  })
})
