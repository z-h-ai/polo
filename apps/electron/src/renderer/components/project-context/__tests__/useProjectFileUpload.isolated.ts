import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { PcAssetDto } from '@polo-ai/shared/protocol'
import { setupI18n } from '@polo-ai/shared/i18n'
import * as React from 'react'

/**
 * POO-367 unit 1/3 — the「保存到项目文件」upload controller, in isolation:
 * the pure helpers (name sanitizing, heading-derived default names, markdown
 * extension, keep-both `-2` suffixes), the exact same-name scan (cursor walk
 * with a page bound), the window-session status store transitions, and the
 * full flow through the hook with a mocked electronAPI — the three-choice
 * conflict mapping (create / replace with expectedRevision / keep-both with
 * an auto suffix), the text path (attachment-store temp file), cancel, and
 * failure without a half state followed by a working retry.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/project-context/__tests__/useProjectFileUpload.isolated.ts`
 */

// Guarded like the other *.isolated.ts files: register only when no window
// exists yet, so sibling isolated files in the same bun process are not hit
// by a second global registration.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

// The controller imports projectContextUploadErrorKey from AssetUploadDialog,
// which drags the workbench-style/ThemeContext chain (Vite-only
// import.meta.glob) and sonner into the module graph — the same two mocks the
// sibling dialog tests install before the component import.
/** Every toast call with its action button (the P2-1 retry-target test
 * drives the captured `action.onClick` directly). */
const toastCalls: Array<{ method: string; message: string; action?: { label: string; onClick: () => void } }> = []
mock.module('sonner', () => ({
  toast: Object.assign((message: string) => message, {
    success: (message: string, options?: { action?: { label: string; onClick: () => void } }) => {
      toastCalls.push({ method: 'success', message, action: options?.action })
    },
    error: (message: string, options?: { action?: { label: string; onClick: () => void } }) => {
      toastCalls.push({ method: 'error', message, action: options?.action })
    },
  }),
  Toaster: () => null,
}))
mock.module('@/lib/client-workbench-style', () => ({
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))

const { act, cleanup, render } = await import('@testing-library/react')
const { createElement } = await import('react')
const { I18nextProvider } = await import('react-i18next')
const { i18n } = await import('@polo-ai/shared/i18n')
const {
  useProjectFileUpload,
  sanitizeFileName,
  withMarkdownExtension,
  suggestedNameFromText,
  keepBothName,
  bumpKeepBothSuffix,
  findExistingAsset,
  scanProjectAssetNames,
  SAVE_TO_PROJECT_SCAN_MAX_PAGES,
  defaultOriginKey,
  getUploadStatus,
  beginUploadStatus,
  completeUploadStatus,
  failUploadStatus,
  getUploadStatusVersion,
  openProjectAssetInSidebar,
  setSaveToProjectSidebarOpener,
} = await import('../useProjectFileUpload')
const { basenameOfPath } = await import('../asset-upload-prep')
// POO-358 × POO-367 integration test imports: the classifier hand-off and
// the shared capability store the refetch writes through.
const { isPcError, refetchProjectCapabilities, resetProjectCapabilitiesCacheForTests } = await import('../useProjectAssets')

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
async function until(predicate: () => boolean, maxTicks = 400): Promise<void> {
  for (let tick = 0; tick < maxTicks; tick++) {
    if (predicate()) return
    await flush()
  }
  throw new Error('condition not reached')
}

const UTF8 = new TextEncoder()

/** Minimal PcAssetDto stand-in — the flow only reads name/id/revision plus
 * the fields the conflict card renders. */
function asset(name: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `id-${name}`,
    name,
    revision: 2,
    currentVersion: 3,
    createdAt: '2026-12-01T00:00:00.000Z',
    uploaderDisplayName: '张三',
    ...overrides,
  }
}

interface Harness {
  controller: ReturnType<typeof useProjectFileUpload>
  /** Every pcUploadFile call, in order. */
  uploads: Array<Record<string, unknown>>
  /** Scripted pcUploadFile answers; the last repeats. Absent = always ok. */
  uploadScripts: Array<'ok' | Error>
  /** Every pcListAssets call, in order. */
  listCalls: Array<Record<string, unknown>>
  /** Names the (single-page) list answer carries (q-filtered by the mock). */
  listedNames: string[]
  /** POO-463: per-name DTO overrides (e.g. `current:{checksumSha256}`) the
   * list answer merges into the listed asset stand-ins. */
  assetOverrides: Record<string, Record<string, unknown>>
  /** Cursor the default list answer advertises (undefined = complete). */
  listNextCursor?: string
  /** Scripted list pages, consumed FIFO; the last one repeats. */
  listQueue: Array<Record<string, unknown>>
  /** Every storeAttachment call (text path). */
  stored: Array<Record<string, unknown>>
  /** Asset ids handed to onViewAsset (the files-view fallback wiring). */
  viewedAssetIds: string[]
  /** Every browserArea.openFile call (POO-455 right-pane opener). */
  openFileCalls: Array<Record<string, unknown>>
}

function mountHarness(input: {
  projectId: string
  scope?: { workspaceId: string; productSpaceId: string; projectId: string } | null
  onWriteForbidden?: (error: unknown, fallbackKey: string) => Promise<string>
  /** Mount a recording browserArea.openFile (POO-455 right-pane tests). */
  browserArea?: boolean
} = { projectId: 'pj-t' }): Harness {
  const scope = input.scope === undefined
    ? { workspaceId: 'ws-pc', productSpaceId: 'ps-1', projectId: input.projectId }
    : input.scope
  const harness: Harness = {
    controller: null as never,
    uploads: [],
    uploadScripts: [],
    listCalls: [],
    listedNames: [],
    assetOverrides: {},
    listQueue: [],
    stored: [],
    viewedAssetIds: [],
    openFileCalls: [],
  }
  function Harness() {
    harness.controller = useProjectFileUpload({
      scope,
      sessionId: 's-1',
      onViewAsset: (assetId: string) => {
        harness.viewedAssetIds.push(assetId)
      },
      onWriteForbidden: input.onWriteForbidden,
    })
    return null
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListCapabilities: async () => ({ featureEnabled: true, limits: { maxUploadBytes: 10 * 1024 * 1024 } }),
      pcListAssets: async (rpc: Record<string, unknown>) => {
        harness.listCalls.push(rpc)
        // P2-7b: scripted pages (each consumed once; the last repeats) take
        // precedence — used by the truncation/fallback scenarios.
        if (harness.listQueue.length > 0) {
          const page = harness.listQueue.shift() ?? harness.listQueue[harness.listQueue.length - 1]
          if (page) return page
        }
        // P2-7b: the mock RESPECTS q (substring match) so a q-blind scan
        // cannot pass unnoticed.
        const q = typeof rpc.q === 'string' ? rpc.q : undefined
        const matched = harness.listedNames.filter((name) => q === undefined || name.includes(q))
        return {
          assets: matched.map((name) => asset(name, harness.assetOverrides[name] ?? {})),
          nextCursor: harness.listNextCursor,
        }
      },
      pcUploadFile: async (rpc: Record<string, unknown>) => {
        harness.uploads.push(rpc)
        const script = harness.uploadScripts.length > 0
          ? harness.uploadScripts[Math.min(harness.uploads.length - 1, harness.uploadScripts.length - 1)]
          : 'ok'
        if (script instanceof Error) throw script
        const mode = rpc.mode === 'replace'
          ? (rpc.expectedRevision as number) + 1
          : 1
        return { asset: { id: `up-${harness.uploads.length}`, name: rpc.name, currentVersion: mode } }
      },
      storeAttachment: async (sessionId: string, attachment: Record<string, unknown>) => {
        harness.stored.push({ sessionId, attachment })
        return { id: 'att-1', storedPath: `/sessions/${sessionId}/attachments/att-1`, name: attachment.name }
      },
      pcPrepareUpload: async (input: { filePath: string }) => {
        // P2-7b: the REAL bridge only accepts absolute paths — the mock must
        // be at least as strict so a display-relative path can never sneak
        // through a test (the P1-2 regression guard). POO-385: the size +
        // digest now come from the MAIN process's streamed pass; the mock
        // answers the same shape over the stubbed content.
        const filePath = input.filePath
        if (!filePath.startsWith('/') && !filePath.startsWith('~/')) {
          throw new Error(`pcPrepareUpload requires an absolute path, got: ${filePath}`)
        }
        const sizeBytes = UTF8.encode(`content of ${filePath}`).byteLength
        return { sizeBytes, mime: 'application/octet-stream', checksumSha256: 'b'.repeat(64) }
      },
      pcCancelUpload: async () => ({ cancelled: false }),
      // POO-455: the right-pane channel the opener rides (opt-in so the
      // fallback paths stay exercisable).
      ...(input.browserArea
        ? {
pcGetAsset: async () => ({ asset: { name: '会议纪要.md', current: { version: 2 } } }),
            browserArea: {
              openFile: async (rpc: Record<string, unknown>) => {
                harness.openFileCalls.push(rpc)
                return { ok: true }
              },
            },
          }
        : {}),
    },
  })
  render(createElement(I18nextProvider, { i18n }, createElement(Harness)))
  return harness
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

describe('useProjectFileUpload pure helpers (POO-367 unit 1/3)', () => {
  it('sanitizeFileName strips illegal/control characters, edge dots and caps length', () => {
    expect(sanitizeFileName('部署 方案.md')).toBe('部署 方案.md')
    expect(sanitizeFileName('a/b\\c:d*e?f"g<h>i|j')).toBe('a_b_c_d_e_f_g_h_i_j')
    expect(sanitizeFileName('x\u0007y\u001bz')).toBe('x y z')
    expect(sanitizeFileName('  ..hidden name..  ')).toBe('hidden name')
    expect(sanitizeFileName('a\n\nb\tc')).toBe('a b c')
    const long = '长'.repeat(200)
    expect(sanitizeFileName(long).length).toBe(120)
  })

  it('suggestedNameFromText prefers the first Markdown heading and strips styling', () => {
    expect(suggestedNameFromText('## 部署方案 v2\n\n正文')).toBe('部署方案 v2')
    // A heading AFTER a plain first line still wins (首个 Markdown 标题).
    expect(suggestedNameFromText('开头一段\n# 真标题\n## 副标题')).toBe('真标题')
    // Styling characters and links come off; labels survive.
    expect(suggestedNameFromText('## **加粗** 和 `code` 与 [标签](http://x)')).toBe('加粗 和 code 与 标签')
    // Fallback: the first non-empty line when no heading exists.
    expect(suggestedNameFromText('\n\n  纯文本首行  \n第二行')).toBe('纯文本首行')
    // Illegal name characters in the heading are sanitized, long ones capped.
    const heading = '# ' + '标'.repeat(100) + '/危险'
    const derived = suggestedNameFromText(heading)
    expect(derived.length).toBe(80)
    expect(derived).not.toContain('/')
    expect(suggestedNameFromText('   \n  ')).toBe('')
    expect(suggestedNameFromText('')).toBe('')
  })

  it('withMarkdownExtension keeps .md, replaces other extensions, appends to bare stems', () => {
    expect(withMarkdownExtension('方案')).toBe('方案.md')
    expect(withMarkdownExtension('方案.md')).toBe('方案.md')
    expect(withMarkdownExtension('方案.MD')).toBe('方案.MD')
    expect(withMarkdownExtension('方案.txt')).toBe('方案.md')
    expect(withMarkdownExtension('方案.v2')).toBe('方案.md')
    expect(withMarkdownExtension('方案.')).toBe('方案.md')
    expect(withMarkdownExtension('  方案  ')).toBe('方案.md')
  })

  it('keepBothName inserts -2 before the extension and increments on clashes', () => {
    expect(keepBothName('方案.md', new Set(['方案.md']))).toBe('方案-2.md')
    expect(keepBothName('方案.md', new Set(['方案.md', '方案-2.md']))).toBe('方案-3.md')
    expect(keepBothName('方案.md', new Set(['方案.md', '方案-2.md', '方案-3.md', '方案4.md']))).toBe('方案-4.md')
    // Extensionless names suffix the stem directly.
    expect(keepBothName('README', new Set(['README']))).toBe('README-2')
  })

  it('findExistingAsset matches exactly (case-sensitive) and defaults to null', () => {
    // Partial stand-ins: exact-name matching only reads `name`.
    const assets = [asset('方案.md'), asset('方案-2.md'), asset('方案.MD')] as unknown as PcAssetDto[]
    expect(findExistingAsset(assets, '方案.md')?.name).toBe('方案.md')
    expect(findExistingAsset(assets, '方案.MD')?.name).toBe('方案.MD')
    expect(findExistingAsset(assets, 'missing.md')).toBeNull()
    expect(findExistingAsset([], '方案.md')).toBeNull()
  })

  it('defaultOriginKey keys file uploads by path and text saves by name', () => {
    expect(defaultOriginKey({ kind: 'file', filePath: '/tmp/方案.md' }, '方案.md')).toBe('file:/tmp/方案.md')
    expect(defaultOriginKey({ kind: 'text', textContent: 'x' }, '方案.md')).toBe('text:方案.md')
  })

  it('status store: idle → uploading → done, and failure removes the record (no half state)', () => {
    const projectId = 'pj-store'
    const originKey = 'file:/tmp/方案.md'
    expect(getUploadStatus(projectId, originKey)).toBeNull()
    const versionBefore = getUploadStatusVersion()
    beginUploadStatus(projectId, originKey, '方案.md')
    expect(getUploadStatus(projectId, originKey)).toEqual({ phase: 'uploading', name: '方案.md', assetId: null, mode: null })
    expect(getUploadStatusVersion()).toBe(versionBefore + 1)
    completeUploadStatus(projectId, originKey, 'a-1', 'replace')
    expect(getUploadStatus(projectId, originKey)).toEqual({ phase: 'done', name: '方案.md', assetId: 'a-1', mode: 'replace' })
    failUploadStatus(projectId, originKey)
    expect(getUploadStatus(projectId, originKey)).toBeNull()
    // Completing without a record is a no-op (never resurrects a row).
    completeUploadStatus(projectId, originKey, 'a-2', 'create')
    expect(getUploadStatus(projectId, originKey)).toBeNull()
    // Statuses are project-scoped.
    beginUploadStatus(projectId, originKey, '方案.md')
    expect(getUploadStatus('pj-other', originKey)).toBeNull()
  })
})

describe('scanProjectAssetNames (POO-367 exact same-name dedupe)', () => {
  it('walks cursors until the exact match and collects the taken names', async () => {
    const pages = [
      { assets: [asset('a.md'), asset('方案.md.part')], nextCursor: 'c2' },
      { assets: [asset('方案.md'), asset('方案-2.md')], nextCursor: undefined },
    ]
    const calls: Array<Record<string, unknown>> = []
    const scan = await scanProjectAssetNames(
      { workspaceId: 'ws', productSpaceId: 'ps', projectId: 'pj' },
      '方案.md',
      async (input) => {
        calls.push(input)
        return pages[Math.min(calls.length - 1, pages.length - 1)] as never
      },
    )
    expect(scan.exact?.id).toBe('id-方案.md')
    expect(scan.names).toEqual(['a.md', '方案.md.part', '方案.md', '方案-2.md'])
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ view: 'active', q: '方案.md', cursor: undefined })
    expect(calls[1]).toMatchObject({ cursor: 'c2' })
  })

  it('falls back to the no-q full sweep when the q sweep truncates without a hit (P2-2)', async () => {
    const calls: Array<Record<string, unknown>> = []
    const scan = await scanProjectAssetNames(
      { workspaceId: 'ws-x', productSpaceId: 'ps-x', projectId: 'pj-x' },
      'missing.md',
      async (input) => {
        calls.push(input)
        if (typeof input.q === 'string') {
          // The q sweep NEVER completes — always another page.
          return { assets: [asset('other.md')], nextCursor: `q-${calls.length}` } as never
        }
        // The full roster sweep completes and holds the answer.
        return { assets: [asset('missing.md')], nextCursor: undefined } as never
      },
    )
    expect(scan.exact?.name).toBe('missing.md')
    expect(scan.truncated).toBe(false)
    const qCalls = calls.filter((call) => typeof call.q === 'string')
    const fullCalls = calls.filter((call) => call.q === undefined)
    expect(qCalls).toHaveLength(SAVE_TO_PROJECT_SCAN_MAX_PAGES)
    expect(fullCalls).toHaveLength(1)
    for (const call of qCalls) {
      expect(call).toMatchObject({ workspaceId: 'ws-x', productSpaceId: 'ps-x', projectId: 'pj-x', view: 'active', q: 'missing.md' })
    }
  })

  it('keepBothName: ORIGINAL names always start from -2 — a trailing -N is part of the name (review P2-2)', () => {
    expect(keepBothName('纪要-1214.md', new Set(['纪要-1214.md']))).toBe('纪要-1214-2.md')
    expect(keepBothName('数据-11.md', new Set(['数据-11.md']))).toBe('数据-11-2.md')
    expect(keepBothName('report-1.md', new Set(['report-1.md']))).toBe('report-1-2.md')
    // Taken -2 climbs upward from the ORIGINAL name.
    expect(keepBothName('纪要-1214.md', new Set(['纪要-1214.md', '纪要-1214-2.md']))).toBe('纪要-1214-3.md')
    // A name that is not taken IS the answer.
    expect(keepBothName('fresh.md', new Set<string>())).toBe('fresh.md')
    expect(keepBothName('v2.md', new Set(['v2.md']))).toBe('v2-2.md')
  })

  it('bumpKeepBothSuffix: OUR OWN -N candidate that lost the race climbs from N+1 (review P2-2)', () => {
    expect(bumpKeepBothSuffix('方案-2.md', new Set(['方案-2.md']))).toBe('方案-3.md')
    expect(bumpKeepBothSuffix('方案-3.md', new Set(['方案-3.md', '方案-4.md']))).toBe('方案-5.md')
    expect(bumpKeepBothSuffix('纪要-1214-2.md', new Set(['纪要-1214-2.md']))).toBe('纪要-1214-3.md')
    // Free candidate returned as-is; a name without our suffix shape is untouched when free.
    expect(bumpKeepBothSuffix('方案-7.md', new Set<string>())).toBe('方案-7.md')
    expect(bumpKeepBothSuffix('其他.md', new Set(['其他.md']))).toBe('其他-2.md')
  })
})

/* ------------------------------------------------------------------ */
/* Flow through the hook                                               */
/* ------------------------------------------------------------------ */

describe('useProjectFileUpload flow (POO-367 unit 1/3)', () => {
  afterEach(() => {
    cleanup()
    toastCalls.length = 0
  })

  it('uploads a local file straight through when there is no name conflict', async () => {
    const harness = mountHarness({ projectId: 'pj-flow-create' })
    const outcome = await harness.controller.uploadFile({ filePath: '/tmp/会议纪要.md' })
    expect(outcome).toMatchObject({ status: 'uploaded', mode: 'create' })
    expect(harness.listCalls[0]).toMatchObject({ projectId: 'pj-flow-create', view: 'active', q: '会议纪要.md' })
    expect(harness.uploads).toHaveLength(1)
    const upload = harness.uploads[0]
    expect(upload).toMatchObject({
      projectId: 'pj-flow-create',
      mode: 'create',
      filePath: '/tmp/会议纪要.md',
      name: '会议纪要.md',
      tags: [],
      source: { kind: 'session' },
    })
    // The integrity digest the wire contract requires.
    expect(typeof upload.checksumSha256).toBe('string')
    expect(upload.checksumSha256 as string).toMatch(/^[0-9a-f]{64}$/)
    // The green state settles at done with the new asset id, keyed by path.
    expect(getUploadStatus('pj-flow-create', 'file:/tmp/会议纪要.md'))
      .toEqual({ phase: 'done', name: '会议纪要.md', assetId: 'up-1', mode: 'create' })
    // The conversation view never jumps on its own (Q6-B stays a toast action).
    expect(harness.viewedAssetIds).toEqual([])
  })

  it('conflict + 更新为新版本: replace with assetId and expectedRevision CAS', async () => {
    const harness = mountHarness({ projectId: 'pj-flow-replace' })
    harness.listedNames = ['方案.md', '其他.md']
    const promise = harness.controller.uploadFile({ filePath: '/tmp/方案.md' })
    await until(() => harness.controller.conflict !== null)
    expect(harness.controller.conflict?.existing.name).toBe('方案.md')
    expect(harness.controller.conflict?.proposedName).toBe('方案.md')
    expect(harness.controller.conflict?.busy).toBe(false)
    harness.controller.resolveConflict('replace')
    const outcome = await promise
    expect(outcome).toMatchObject({ status: 'uploaded', mode: 'replace' })
    expect(harness.uploads).toHaveLength(1)
    expect(harness.uploads[0]).toMatchObject({
      mode: 'replace',
      assetId: 'id-方案.md',
      expectedRevision: 2,
      name: '方案.md',
      source: { kind: 'session' },
    })
    expect(getUploadStatus('pj-flow-replace', 'file:/tmp/方案.md')?.phase).toBe('done')
    // The dialog closed after the flow settled.
    await until(() => harness.controller.conflict === null)
  })

  it('conflict + 保留两份: auto -2 suffix create, incrementing to -3 when -2 is taken', async () => {
    const harness = mountHarness({ projectId: 'pj-flow-keep2' })
    harness.listedNames = ['方案.md']
    const promise = harness.controller.uploadFile({ filePath: '/tmp/方案.md' })
    await until(() => harness.controller.conflict !== null)
    harness.controller.resolveConflict('keep-both')
    const outcome = await promise
    expect(outcome).toMatchObject({ status: 'uploaded', mode: 'create' })
    expect(harness.uploads[0]).toMatchObject({ mode: 'create', name: '方案-2.md' })
    // The status record keeps the REQUESTED name (the entry identity), while
    // the landed file is the -2 suffixed one.
    expect(getUploadStatus('pj-flow-keep2', 'file:/tmp/方案.md')?.name).toBe('方案.md')

    const harness2 = mountHarness({ projectId: 'pj-flow-keep3' })
    harness2.listedNames = ['方案.md', '方案-2.md']
    const promise2 = harness2.controller.uploadFile({ filePath: '/tmp/方案.md' })
    await until(() => harness2.controller.conflict !== null)
    harness2.controller.resolveConflict('keep-both')
    const outcome2 = await promise2
    expect(outcome2).toMatchObject({ status: 'uploaded', mode: 'create' })
    expect(harness2.uploads[0]).toMatchObject({ mode: 'create', name: '方案-3.md' })
  })

  it('conflict + 取消: no upload, no half state', async () => {
    const harness = mountHarness({ projectId: 'pj-flow-cancel' })
    harness.listedNames = ['方案.md']
    const promise = harness.controller.uploadFile({ filePath: '/tmp/方案.md' })
    await until(() => harness.controller.conflict !== null)
    // The in-flight record exists while the dialog waits…
    expect(getUploadStatus('pj-flow-cancel', 'file:/tmp/方案.md')?.phase).toBe('uploading')
    harness.controller.resolveConflict('cancel')
    const outcome = await promise
    expect(outcome).toEqual({ status: 'cancelled' })
    expect(harness.uploads).toHaveLength(0)
    // …and is gone after the cancel (idle again).
    expect(getUploadStatus('pj-flow-cancel', 'file:/tmp/方案.md')).toBeNull()
  })

  it('failure leaves no half state and the toast retry re-runs the same upload', async () => {
    const harness = mountHarness({ projectId: 'pj-flow-retry' })
    harness.uploadScripts = [Object.assign(new Error('wire'), { code: 'pc_service_unavailable' }), 'ok']
    const first = await harness.controller.uploadFile({ filePath: '/tmp/断网文件.md' })
    expect(first.status).toBe('failed')
    // POO-383 U5: pc_service_unavailable rides the class copy (the converged model).
    expect((first as { errorKey: string }).errorKey).toBe('projectContext.failure.serviceUnavailable.message')
    expect(harness.uploads).toHaveLength(1)
    expect(getUploadStatus('pj-flow-retry', 'file:/tmp/断网文件.md')).toBeNull()
    // The retry lives ONLY on the failure toast (P3: retryLast deleted).
    const errorToast = toastCalls.find((call) => call.method === 'error')
    expect(errorToast?.action).toBeTruthy()
    await act(async () => { errorToast?.action?.onClick() })
    await until(() => harness.uploads.length === 2)
    await until(() => getUploadStatus('pj-flow-retry', 'file:/tmp/断网文件.md')?.phase === 'done')
  })

  it('P2-3: a same-originKey re-entry while uploading is IGNORED (idempotent)', async () => {
    const harness = mountHarness({ projectId: 'pj-idempotent' })
    // Fire twice WITHOUT awaiting the first: the second enters the queue and
    // would otherwise start after the first lands and re-upload into a
    // conflict dialog. The controller guard kills it at entry.
    const first = harness.controller.uploadFile({ filePath: '/tmp/连点.md' })
    const second = await harness.controller.uploadFile({ filePath: '/tmp/连点.md' })
    expect(second).toEqual({ status: 'in_flight' })
    const outcome = await first
    expect(outcome.status).toBe('uploaded')
    expect(harness.uploads).toHaveLength(1)
    expect(getUploadStatus('pj-idempotent', 'file:/tmp/连点.md')?.phase).toBe('done')
  })

  it('POO-455 LIB-SAVE-02: a text-only reply saves DIRECTLY under the derived heading name (no naming dialog)', async () => {
    const harness = mountHarness({ projectId: 'pj-flow-text' })
    const text = '# 部署方案\n\n第一步……'
    harness.controller.beginTextSave({ textContent: text, originKey: 'turn:m-1' })
    // No naming dialog — the flow starts right away under the derived name.
    expect(harness.controller.naming).toBeNull()
    // Poll the persistent status store: the mocked flow settles on
    // microtasks (the happy-dom cross-await pitfall).
    await until(() => getUploadStatus('pj-flow-text', 'turn:m-1')?.phase === 'done')
    expect(harness.controller.naming).toBeNull()
    expect(harness.stored).toHaveLength(1)
    expect(harness.stored[0]).toMatchObject({ sessionId: 's-1' })
    expect((harness.stored[0].attachment as Record<string, unknown>).text).toBe(text)
    // Exactly ONE upload, named from the reply's first heading.
    expect(harness.uploads).toHaveLength(1)
    expect(harness.uploads[0]).toMatchObject({
      mode: 'create',
      filePath: '/sessions/s-1/attachments/att-1',
      name: '部署方案.md',
      source: { kind: 'session' },
    })
    // LIB-SAVE-06: the success toast carries the saved name and the「查看」
    // action (its right-pane routing has its own test below).
    const successToast = toastCalls.find((call) => call.method === 'success')
    expect(successToast?.message).toContain('部署方案.md')
    expect(successToast?.action?.label).toBe(String(i18n.t('projectContext.saveToProject.toast.viewFiles')))
  })

  it('POO-455: the Untitled fallback names the direct save when nothing derives (still no dialog)', async () => {
    const harness = mountHarness({ projectId: 'pj-flow-text-fallback' })
    harness.controller.beginTextSave({ textContent: '   ' })
    // Blank text never starts a save at all.
    expect(harness.controller.naming).toBeNull()
    expect(harness.uploads).toHaveLength(0)
    // A first line of pure styling characters derives nothing → the
    // localized fallback names the file (defaultOriginKey = text:<name>).
    const untitled = `${i18n.t('projectContext.saveToProject.unnamedFile')}.md`
    harness.controller.beginTextSave({ textContent: '***\n正文' })
    expect(harness.controller.naming).toBeNull()
    await until(() => getUploadStatus('pj-flow-text-fallback', `text:${untitled}`)?.phase === 'done')
    expect(harness.uploads[0]).toMatchObject({ mode: 'create', name: untitled })
  })

  it('POO-455 LIB-SAVE-04: a direct text save dialogs ONLY on a same-name clash; cancel leaves nothing behind', async () => {
    const harness = mountHarness({ projectId: 'pj-text-conflict' })
    harness.listedNames = ['部署方案.md']
    harness.controller.beginTextSave({ textContent: '# 部署方案\n正文' })
    // No naming dialog — straight into the flow, which raises the conflict.
    expect(harness.controller.naming).toBeNull()
    await until(() => harness.controller.conflict !== null)
    expect(harness.controller.conflict?.existing.name).toBe('部署方案.md')
    expect(harness.controller.conflict?.proposedName).toBe('部署方案.md')
    // The in-flight record exists while the dialog waits…
    expect(getUploadStatus('pj-text-conflict', 'text:部署方案.md')?.phase).toBe('uploading')
    harness.controller.resolveConflict('cancel')
    await until(() => harness.controller.conflict === null)
    // 取消: no upload, no half state — the library is untouched.
    expect(harness.uploads).toHaveLength(0)
    expect(getUploadStatus('pj-text-conflict', 'text:部署方案.md')).toBeNull()
  })

  it('without a project scope nothing is attempted', async () => {
    const harness = mountHarness({ projectId: 'pj-none', scope: null })
    const outcome = await harness.controller.uploadFile({ filePath: '/tmp/x.md' })
    expect(outcome).toEqual({ status: 'unavailable' })
    harness.controller.beginTextSave({ textContent: '# 不会打开' })
    expect(harness.controller.naming).toBeNull()
    expect(harness.uploads).toHaveLength(0)
    expect(harness.controller.statusOf('file:/tmp/x.md')).toBeNull()
  })

  it('basenameOfPath keeps the direct upload name aligned with the file on disk', () => {
    expect(basenameOfPath('/tmp/a/b/方案 v1.md')).toBe('方案 v1.md')
    expect(basenameOfPath('C:\\tmp\\plan.md')).toBe('plan.md')
  })

  it('P2-1: the failure toast retry re-runs THE FAILED attempt (A fails → B ok → A retry runs A)', async () => {
    const harness = mountHarness({ projectId: 'pj-retry-target' })
    harness.uploadScripts = [Object.assign(new Error('wire'), { code: 'pc_service_unavailable' }), 'ok', 'ok']
    const first = await harness.controller.uploadFile({ filePath: '/tmp/a.md' })
    expect(first.status).toBe('failed')
    // B uploads fine meanwhile (lastRunRef now points at B).
    const second = await harness.controller.uploadFile({ filePath: '/tmp/b.md' })
    expect(second.status).toBe('uploaded')
    // The A failure toast captured its OWN run — invoking it must upload a.md
    // again, NOT b.md.
    const errorToast = toastCalls.find((call) => call.method === 'error' && call.message.includes('a.md'))
    expect(errorToast?.action).toBeTruthy()
    await act(async () => { errorToast?.action?.onClick() })
    await until(() => harness.uploads.length === 3)
    expect(harness.uploads.map((upload) => upload.filePath)).toEqual(['/tmp/a.md', '/tmp/b.md', '/tmp/a.md'])
    expect(getUploadStatus('pj-retry-target', 'file:/tmp/a.md')?.phase).toBe('done')
  })

  it('CAS expiry: pc_revision_conflict names itself and the retry re-walks the conflict dialog (P2-7c)', async () => {
    const harness = mountHarness({ projectId: 'pj-cas' })
    harness.listedNames = ['方案.md']
    harness.uploadScripts = [Object.assign(new Error('stale'), { code: 'pc_revision_conflict' }), 'ok']
    const promise = harness.controller.uploadFile({ filePath: '/tmp/方案.md' })
    await until(() => harness.controller.conflict !== null)
    harness.controller.resolveConflict('replace')
    const outcome = await promise
    expect(outcome.status).toBe('failed')
    // POO-383 copy-owner ruling: pc_revision_conflict keeps its established
    // business key (never converged into the class copy; the conflict DIALOG
    // still drives the actual recovery flow).
    expect((outcome as { errorKey: string }).errorKey).toBe('projectContext.errors.revisionConflict')
    // The retry action from the CAS failure toast re-enters the flow: the
    // fresh scan finds the same-name file again → the conflict dialog opens.
    const errorToast = toastCalls.find((call) => call.method === 'error')
    expect(errorToast?.message).toContain(String(i18n.t('projectContext.errors.revisionConflict')))
    await act(async () => { errorToast?.action?.onClick() })
    await until(() => harness.controller.conflict !== null)
    expect(harness.controller.conflict?.existing.name).toBe('方案.md')
    harness.controller.resolveConflict('replace')
    await until(() => getUploadStatus('pj-cas', 'file:/tmp/方案.md')?.phase === 'done')
  })

  it('a local READ failure reports the entry-appropriate copy (P3), not 请重新选择', async () => {
    const harness = mountHarness({ projectId: 'pj-readfail' })
    // The strict mock rejects relative paths — drive the read failure through it.
    const outcome = await harness.controller.uploadFile({ filePath: 'relative/方案.md' })
    expect(outcome.status).toBe('failed')
    expect((outcome as { errorKey: string }).errorKey).toBe('projectContext.saveToProject.readFailed')
    const errorToast = toastCalls.find((call) => call.method === 'error')
    // NOT the old 请重新选择 copy (this entry has no re-pick), and not the
    // uploadTooLarge family — the readFailed key resolved.
    expect(errorToast?.message).not.toContain(String(i18n.t('projectContext.upload.readFailed')))
    expect(errorToast?.message).toContain(String(i18n.t('projectContext.saveToProject.readFailed')))
    // No half state.
    expect(getUploadStatus('pj-readfail', 'file:relative/方案.md')).toBeNull()
  })

  it('POO-358 × POO-367: a pc_forbidden upload rides the host classifier — judged policy copy + capability refetch (翻面)', async () => {
    // The inline stand-in for ChatPage's classifier: the same judgment shape
    // (pc_forbidden → invalidate + await the refreshed verdict → the precise
    // policy key for member+!canShare), the plumbing under test being the
    // hook's hand-over and the judged key reaching the toast.
    const harness = mountHarness({
      projectId: 'pj-refusal',
      onWriteForbidden: async (error, fallbackKey) => {
        if (!isPcError(error, 'pc_forbidden')) return fallbackKey
        const refreshed = await refetchProjectCapabilities({ workspaceId: 'ws-pc', productSpaceId: 'ps-1', projectId: 'pj-refusal' })
        if (refreshed?.role === 'member' && refreshed?.canShare === false) {
          return 'projectContext.errors.fileEditPolicyForbidden'
        }
        return fallbackKey
      },
    })
    // Count the capabilities reads: the flow's own prepare call (#1) plus the
    // classifier's post-refusal refetch (#2 — the shared-store write-through
    // that flips the entries via the gate hook in production).
    let capabilitiesReads = 0
    Object.defineProperty(window.electronAPI, 'pcListCapabilities', {
      configurable: true,
      value: async () => {
        capabilitiesReads += 1
        return { featureEnabled: true, limits: { maxUploadBytes: 10 * 1024 * 1024 }, role: 'member', canShare: false }
      },
    })
    harness.uploadScripts = [Object.assign(new Error('policy refuses'), { code: 'pc_forbidden' })]
    const outcome = await harness.controller.uploadFile({ filePath: '/tmp/被拒文件.md' })
    expect(outcome.status).toBe('failed')
    expect((outcome as { errorKey: string }).errorKey).toBe('projectContext.errors.fileEditPolicyForbidden')
    // The failure toast carries the JUDGED copy (仅管理员可编辑), not the
    // generic forbidden table.
    const errorToast = toastCalls.find((call) => call.method === 'error')
    expect(errorToast?.message).toContain(String(i18n.t('projectContext.errors.fileEditPolicyForbidden')))
    expect(errorToast?.message).not.toContain(String(i18n.t('projectContext.errors.forbidden')))
    // The refusal refetched the capability answer (invalidate + await)…
    expect(capabilitiesReads).toBe(2)
    // …and no half state survives.
    expect(getUploadStatus('pj-refusal', 'file:/tmp/被拒文件.md')).toBeNull()
    resetProjectCapabilitiesCacheForTests()
  })
})

describe('POO-455 right-pane opener (LIB-SAVE-03: 存完再点在对话右侧栏打开)', () => {
  afterEach(() => {
    cleanup()
    setSaveToProjectSidebarOpener(null)
    toastCalls.length = 0
  })

  it('the controller registers an opener that rides browserArea.openFile with the session + scope ref', async () => {
    const harness = mountHarness({ projectId: 'pj-side-open', browserArea: true })
    expect(harness.openFileCalls).toEqual([])
    let routed = false
    act(() => {
      routed = openProjectAssetInSidebar('asset-9')
    })
    expect(routed).toBe(true)
    // The opener resolves the asset FIRST (name + current version — the
    // library row's POO-304 shape: title + version line in the tab), then
    // rides browserArea.openFile with the owning scope ids.
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(harness.openFileCalls).toEqual([
      {
        sessionId: 's-1',
        ref: {
          type: 'project-file',
          id: 'asset-9',
          version: 2,
          refVersion: 2,
          productSpaceId: 'ps-1',
          projectId: 'pj-side-open',
        },
        title: '会议纪要.md',
      },
    ])
  })

  it('without a browser area the opener reports false so callers fall back to the files view', () => {
    mountHarness({ projectId: 'pj-side-nobrowser' })
    expect(openProjectAssetInSidebar('asset-1')).toBe(false)
  })

  it('without a project scope the opener reports false and opens nothing', () => {
    const harness = mountHarness({ projectId: 'pj-side-noscope', scope: null, browserArea: true })
    expect(openProjectAssetInSidebar('asset-1')).toBe(false)
    expect(harness.openFileCalls).toEqual([])
  })

  it('unmount clears the opener slot', () => {
    mountHarness({ projectId: 'pj-side-clear', browserArea: true })
    cleanup()
    expect(openProjectAssetInSidebar('asset-1')).toBe(false)
  })

  it('the success toast「查看」opens the saved asset in the right pane', async () => {
    const harness = mountHarness({ projectId: 'pj-toast-side', browserArea: true })
    const outcome = await harness.controller.uploadFile({ filePath: '/tmp/会议纪要.md' })
    expect(outcome.status).toBe('uploaded')
    const successToast = toastCalls.find((call) => call.method === 'success')
    expect(successToast?.action).toBeTruthy()
    await act(async () => { successToast?.action?.onClick() })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(harness.openFileCalls).toEqual([
      {
        sessionId: 's-1',
        ref: {
          type: 'project-file',
          id: 'up-1',
          version: 2,
          refVersion: 2,
          productSpaceId: 'ps-1',
          projectId: 'pj-toast-side',
        },
        title: '会议纪要.md',
      },
    ])
    // The conversation itself never jumps (POO-327).
    expect(harness.viewedAssetIds).toEqual([])
  })

  it('without a browser area the toast「查看」falls back to the files-view navigation', async () => {
    const harness = mountHarness({ projectId: 'pj-toast-fallback' })
    const outcome = await harness.controller.uploadFile({ filePath: '/tmp/会议纪要.md' })
    expect(outcome.status).toBe('uploaded')
    const successToast = toastCalls.find((call) => call.method === 'success')
    expect(successToast?.action).toBeTruthy()
    await act(async () => { successToast?.action?.onClick() })
    expect(harness.openFileCalls).toEqual([])
    expect(harness.viewedAssetIds).toEqual(['up-1'])
  })
})

/* ------------------------------------------------------------------ */
/* POO-463 — Q1-A content-identical short-circuit + gate registry      */
/* ------------------------------------------------------------------ */

describe('useProjectFileUpload POO-463 (resave: content-identical short-circuit, resume paths)', () => {
  afterEach(() => {
    cleanup()
    toastCalls.length = 0
  })

  /** The pcPrepareUpload mock answers `b`.repeat(64) for every local file —
   * the listed asset's current-version checksum is what the test varies. */
  const PREPARED_DIGEST = 'b'.repeat(64)

  /** A minimal PcVersionDto `current` fragment for the listed asset stand-in
   * (the flow reads only `current.checksumSha256`; the rest keeps the shape
   * honest with the wire contract). */
  const currentVersion = (checksumSha256: string | null) => ({
    current: {
      version: 2,
      sizeBytes: 1,
      mime: 'text/markdown',
      checksumSha256,
      createdAt: '2026-12-21T00:00:00.000Z',
      createdById: 'u-1',
      processing: 'ready',
      confirmedAt: null,
      confirmedByUserId: null,
    },
  })

  it('Q1-A LIB-RESAVE-01: same name + identical content short-circuits — no dialog, no upload, done + already-latest toast', async () => {
    const harness = mountHarness({ projectId: 'pj-resave-same' })
    harness.listedNames = ['方案.md']
    harness.assetOverrides['方案.md'] = currentVersion(PREPARED_DIGEST)
    const outcome = await harness.controller.uploadFile({ filePath: '/tmp/方案.md' })
    expect(outcome).toMatchObject({ status: 'uploaded', mode: 'replace' })
    expect((outcome as { asset?: { id?: string } }).asset?.id).toBe('id-方案.md')
    // No conflict dialog was ever raised and no pcUploadFile fired (the
    // library version stays untouched).
    expect(harness.controller.conflict).toBeNull()
    expect(harness.uploads).toHaveLength(0)
    // The entry flips to its saved face in place, pointing at the EXISTING
    // asset (status store: uploading → done with no RPC between).
    expect(getUploadStatus('pj-resave-same', 'file:/tmp/方案.md'))
      .toEqual({ phase: 'done', name: '方案.md', assetId: 'id-方案.md', mode: 'replace' })
    // The light toast with the already-latest copy — no retry action.
    expect(toastCalls).toHaveLength(1)
    expect(toastCalls[0]?.method).toBe('success')
    expect(toastCalls[0]?.message).toBe(i18n.t('projectContext.saveToProject.toast.alreadyLatest'))
    expect(toastCalls[0]?.action).toBeUndefined()
  })

  it('Q1-A: a null checksum on the existing asset falls back to the three-choice dialog (更新为新版本 still resumes)', async () => {
    const harness = mountHarness({ projectId: 'pj-resave-null' })
    harness.listedNames = ['方案.md']
    harness.assetOverrides['方案.md'] = currentVersion(null)
    const promise = harness.controller.uploadFile({ filePath: '/tmp/方案.md' })
    await until(() => harness.controller.conflict !== null)
    expect(harness.controller.conflict?.existing.name).toBe('方案.md')
    expect(harness.uploads).toHaveLength(0)
    harness.controller.resolveConflict('replace')
    const outcome = await promise
    expect(outcome).toMatchObject({ status: 'uploaded', mode: 'replace' })
    expect(harness.uploads).toHaveLength(1)
    expect(harness.uploads[0]).toMatchObject({
      mode: 'replace',
      assetId: 'id-方案.md',
      expectedRevision: 2,
      checksumSha256: PREPARED_DIGEST,
    })
  })

  it('Q1-A: same name + different content still walks the dialog — 更新为新版本 resumes (gate resolve → pcUploadFile)', async () => {
    const harness = mountHarness({ projectId: 'pj-resave-diff' })
    harness.listedNames = ['方案.md']
    harness.assetOverrides['方案.md'] = currentVersion('c'.repeat(64))
    const promise = harness.controller.uploadFile({ filePath: '/tmp/方案.md' })
    await until(() => harness.controller.conflict !== null)
    // No upload may fire while the gate is armed.
    expect(harness.uploads).toHaveLength(0)
    harness.controller.resolveConflict('replace')
    const outcome = await promise
    expect(outcome).toMatchObject({ status: 'uploaded', mode: 'replace' })
    expect(harness.uploads).toHaveLength(1)
    expect(harness.uploads[0]).toMatchObject({ mode: 'replace', assetId: 'id-方案.md', expectedRevision: 2 })
    expect(getUploadStatus('pj-resave-diff', 'file:/tmp/方案.md')?.phase).toBe('done')
  })

  it('Q4-A: 重启后取消 — changed content, cancel leaves nothing behind (no upload, entry idle again)', async () => {
    const harness = mountHarness({ projectId: 'pj-resave-cancel' })
    harness.listedNames = ['方案.md']
    harness.assetOverrides['方案.md'] = currentVersion('c'.repeat(64))
    const promise = harness.controller.uploadFile({ filePath: '/tmp/方案.md' })
    await until(() => harness.controller.conflict !== null)
    expect(getUploadStatus('pj-resave-cancel', 'file:/tmp/方案.md')?.phase).toBe('uploading')
    harness.controller.resolveConflict('cancel')
    const outcome = await promise
    expect(outcome).toEqual({ status: 'cancelled' })
    expect(harness.uploads).toHaveLength(0)
    expect(getUploadStatus('pj-resave-cancel', 'file:/tmp/方案.md')).toBeNull()
    await until(() => harness.controller.conflict === null)
  })

  it('Q4-A: 重启后保留两份 — changed content, auto -2 suffix create carrying the pre-gate digest', async () => {
    const harness = mountHarness({ projectId: 'pj-resave-keep2' })
    harness.listedNames = ['方案.md']
    harness.assetOverrides['方案.md'] = currentVersion('c'.repeat(64))
    const promise = harness.controller.uploadFile({ filePath: '/tmp/方案.md' })
    await until(() => harness.controller.conflict !== null)
    harness.controller.resolveConflict('keep-both')
    const outcome = await promise
    expect(outcome).toMatchObject({ status: 'uploaded', mode: 'create' })
    expect(harness.uploads[0]).toMatchObject({ mode: 'create', name: '方案-2.md', checksumSha256: PREPARED_DIGEST })
  })

  it('POO-463 gate registry: a choice reaches an armed gate across controller instances (the remount backstop)', async () => {
    const first = mountHarness({ projectId: 'pj-resave-registry' })
    first.listedNames = ['方案.md']
    first.assetOverrides['方案.md'] = currentVersion('c'.repeat(64))
    const promise = first.controller.uploadFile({ filePath: '/tmp/方案.md' })
    await until(() => first.controller.conflict !== null)
    // A second live controller instance (the page remounted underneath the
    // dialog): its own gate ref is empty — the module registry carries the
    // armed gate and must deliver the choice.
    const second = mountHarness({ projectId: 'pj-resave-registry' })
    expect(second.controller.conflict).toBeNull()
    second.controller.resolveConflict('replace')
    const outcome = await promise
    expect(outcome).toMatchObject({ status: 'uploaded', mode: 'replace' })
    // Exactly one upload fired — through whichever harness owns the live
    // window.electronAPI stub (both stubs ride the same global).
    const uploads = [...first.uploads, ...second.uploads]
    expect(uploads).toHaveLength(1)
    expect(uploads[0]).toMatchObject({ mode: 'replace', assetId: 'id-方案.md' })
    // The registry entry died with the flow: a stale choice resolves nothing.
    second.controller.resolveConflict('cancel')
    expect(getUploadStatus('pj-resave-registry', 'file:/tmp/方案.md')?.phase).toBe('done')
  })
})
