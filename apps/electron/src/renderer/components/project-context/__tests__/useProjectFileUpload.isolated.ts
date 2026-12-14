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
mock.module('sonner', () => ({
  toast: Object.assign((message: string) => message, {
    success: (message: string) => message,
    error: (message: string) => message,
  }),
  Toaster: () => null,
}))
mock.module('@/lib/client-workbench-style', () => ({
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))

const { cleanup, render } = await import('@testing-library/react')
const { createElement } = await import('react')
const { I18nextProvider } = await import('react-i18next')
const { i18n } = await import('@polo-ai/shared/i18n')
const {
  useProjectFileUpload,
  sanitizeFileName,
  withMarkdownExtension,
  suggestedNameFromText,
  keepBothName,
  findExistingAsset,
  scanProjectAssetNames,
  defaultOriginKey,
  getUploadStatus,
  beginUploadStatus,
  completeUploadStatus,
  failUploadStatus,
  getUploadStatusVersion,
} = await import('../useProjectFileUpload')
const { basenameOfPath } = await import('../asset-upload-prep')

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
  /** Names the (single-page) list answer carries. */
  listedNames: string[]
  /** Every storeAttachment call (text path). */
  stored: Array<Record<string, unknown>>
  /** Asset ids handed to onViewAsset (the「去文件页查看」wiring). */
  viewedAssetIds: string[]
}

function mountHarness(input: { projectId: string; scope?: { workspaceId: string; productSpaceId: string; projectId: string } | null } = { projectId: 'pj-t' }): Harness {
  const scope = input.scope === undefined
    ? { workspaceId: 'ws-pc', productSpaceId: 'ps-1', projectId: input.projectId }
    : input.scope
  const harness: Harness = {
    controller: null as never,
    uploads: [],
    uploadScripts: [],
    listCalls: [],
    listedNames: [],
    stored: [],
    viewedAssetIds: [],
  }
  function Harness() {
    harness.controller = useProjectFileUpload({
      scope,
      sessionId: 's-1',
      onViewAsset: (assetId: string) => {
        harness.viewedAssetIds.push(assetId)
      },
    })
    return null
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListCapabilities: async () => ({ featureEnabled: true, limits: { maxUploadBytes: 10 * 1024 * 1024 } }),
      pcListAssets: async (rpc: Record<string, unknown>) => {
        harness.listCalls.push(rpc)
        return {
          assets: harness.listedNames.map((name) => asset(name)),
          nextCursor: undefined,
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
      readFileBinary: async (filePath: string) => {
        // The content only has to be non-empty; the digest is computed
        // renderer-side over whatever lands here.
        return UTF8.encode(`content of ${filePath}`)
      },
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

  it('gives up exact=null after the page bound and passes the scope through', async () => {
    let calls = 0
    const seen: Array<Record<string, unknown>> = []
    const scan = await scanProjectAssetNames(
      { workspaceId: 'ws-x', productSpaceId: 'ps-x', projectId: 'pj-x' },
      'missing.md',
      async (input) => {
        calls += 1
        seen.push(input)
        return { assets: [asset('other.md')], nextCursor: `c${calls}` } as never
      },
    )
    expect(scan.exact).toBeNull()
    expect(calls).toBe(5)
    for (const call of seen) {
      expect(call).toMatchObject({ workspaceId: 'ws-x', productSpaceId: 'ps-x', projectId: 'pj-x', view: 'active' })
    }
  })
})

/* ------------------------------------------------------------------ */
/* Flow through the hook                                               */
/* ------------------------------------------------------------------ */

describe('useProjectFileUpload flow (POO-367 unit 1/3)', () => {
  afterEach(cleanup)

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
    expect((first as { errorKey: string }).errorKey).toBe('projectContext.errors.serviceUnavailable')
    expect(harness.uploads).toHaveLength(1)
    expect(getUploadStatus('pj-flow-retry', 'file:/tmp/断网文件.md')).toBeNull()
    harness.controller.retryLast()
    await until(() => harness.uploads.length === 2)
    await until(() => getUploadStatus('pj-flow-retry', 'file:/tmp/断网文件.md')?.phase === 'done')
  })

  it('text saves open the naming dialog with the heading default and upload as .md', async () => {
    const harness = mountHarness({ projectId: 'pj-flow-text' })
    const text = '# 部署方案\n\n第一步……'
    harness.controller.beginTextSave({ textContent: text })
    await until(() => harness.controller.naming !== null)
    expect(harness.controller.naming?.defaultName).toBe('部署方案.md')
    harness.controller.confirmTextName('我的方案')
    // Poll the persistent status store, not the transient dialog state: the
    // mocked flow settles on microtasks, so the `submitting` window can close
    // before the first flush tick (the happy-dom cross-await pitfall).
    await until(() => getUploadStatus('pj-flow-text', 'text:我的方案.md')?.phase === 'done')
    expect(harness.stored).toHaveLength(1)
    expect(harness.stored[0]).toMatchObject({ sessionId: 's-1' })
    expect((harness.stored[0].attachment as Record<string, unknown>).text).toBe(text)
    expect(harness.uploads[0]).toMatchObject({
      mode: 'create',
      filePath: '/sessions/s-1/attachments/att-1',
      name: '我的方案.md',
      source: { kind: 'session' },
    })
    expect(getUploadStatus('pj-flow-text', 'text:我的方案.md')?.phase).toBe('done')
    await until(() => harness.controller.naming === null)
  })

  it('text saves fall back to the localized Untitled default when nothing derives', async () => {
    const harness = mountHarness({ projectId: 'pj-flow-text-fallback' })
    harness.controller.beginTextSave({ textContent: '   ' })
    // Blank text never opens the dialog.
    expect(harness.controller.naming).toBeNull()
    // A first line of pure styling characters derives nothing → the
    // localized fallback names the file.
    harness.controller.beginTextSave({ textContent: '***\n正文' })
    await until(() => harness.controller.naming !== null)
    expect(harness.controller.naming?.defaultName)
      .toBe(`${i18n.t('projectContext.saveToProject.unnamedFile')}.md`)
    // A user-typed name with an extension is normalized to .md on confirm.
    harness.controller.confirmTextName('方案.txt')
    await until(() => getUploadStatus('pj-flow-text-fallback', 'text:方案.md')?.phase === 'done')
    expect(harness.uploads[0]).toMatchObject({ name: '方案.md' })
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
})
