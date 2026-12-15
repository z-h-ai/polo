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
    assetQueue = [{ asset: { current: { version: 5 }, trashedAt: null } }]
    fetchQueue = [{ ...SAVED, path: '/tmp/project-folder/报表.md', version: 5 }]
    const tab = boundTab()
    render(createElement(Harness, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(openFileCalls).toHaveLength(1))
    expect(openFileCalls[0]).toMatchObject({ sessionId: 'sess-1', path: SAVED.path, ref: { type: 'project-file', id: 'asset-1', version: 5 } })
    expect(screen.getByTestId('flags').getAttribute('data-current')).toBe('5')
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
