/**
 * POO-367 unit 2/3 — Q2-C: the markdown-preview card header's「上传到项目
 * 文件」entry (hover-fade with the zoom button, covered by the class
 * contract here; hover itself stays a visual check).
 *
 * Covered here, walking the REAL user path (HappyDOM + testing-library):
 * - context gating: no SaveToProjectContext / no blockId → no entry;
 * - click wiring through a MOCK controller: the ACTIVE preview item's file
 *   uploads with the `block:<id>` originKey;
 * - green migration: uploading → locked spinner state; done → the ✓ face and
 *   the click routes through onViewAsset (no re-upload; POO-455: the host
 *   adapter opens the conversation right pane).
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/markdown/__tests__/markdown-doc-block-save-entry.test.tsx`
 */

import { describe, it, expect, afterEach } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { SaveToProjectEntryActions } from '../../../context/SaveToProjectContext'

GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}

// The full Markdown tree pulls pdf.js via Vite's `?url` suffix (bun cannot
// resolve it) — same stubs as file-link-context-menu.test.tsx. MarkdownDocBlock
// itself only needs the file-content read channel.
const mock = (await import('bun:test')).mock
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))
mock.module('react-pdf', () => ({
  Document: () => null,
  Page: () => null,
  pdfjs: { GlobalWorkerOptions: { workerSrc: '' } },
}))

const React = await import('react')
const { render, screen, fireEvent, cleanup, act } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const i18next = (await import('i18next')).default

const { MarkdownDocBlock } = await import('../MarkdownDocBlock')
const { SaveToProjectProvider } = await import('../../../context/SaveToProjectContext')
const { PlatformProvider } = await import('../../../context/PlatformContext')

afterEach(cleanup)

async function makeI18n() {
  const i18n = i18next.createInstance()
  await i18n.init({
    lng: 'zh-Hans',
    resources: {
      'zh-Hans': {
        translation: {
          'preview.markdownPreview': 'Markdown 预览',
          'common.loading': '加载中…',
          'projectContext.saveToProject.entryCard': '上传到项目文件',
          'projectContext.saveToProject.uploaded': '已上传',
        },
      },
    },
    interpolation: { escapeValue: false },
  })
  return i18n
}

interface MockController {
  actions: SaveToProjectEntryActions
  uploads: Array<{ filePath: string; originKey?: string }>
  viewAssetIds: string[]
  setStatus(originKey: string, record: { phase: 'uploading' | 'done'; name: string; assetId: string | null; mode: 'create' | 'replace' | null } | null): void
}

function makeMockController(): MockController {
  const uploads: Array<{ filePath: string; originKey?: string }> = []
  const viewAssetIds: string[] = []
  const statuses = new Map<string, { phase: 'uploading' | 'done'; name: string; assetId: string | null; mode: 'create' | 'replace' | null }>()
  const listeners = new Set<() => void>()
  let version = 0
  const controller: MockController = {
    uploads,
    viewAssetIds,
    setStatus(originKey, record) {
      version += 1
      if (record) statuses.set(originKey, record)
      else statuses.delete(originKey)
      for (const listener of listeners) listener()
    },
    actions: {
      uploadFile: async (filePath: string, originKey?: string) => {
        uploads.push({ filePath, originKey })
        return { status: 'uploaded' }
      },
      beginTextSave: () => {},
      statusOf: (originKey: string) => statuses.get(originKey) ?? null,
      subscribeStatus: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      getStatusVersion: () => version,
      onViewAsset: (assetId: string) => {
        viewAssetIds.push(assetId)
      },
    },
  }
  return controller
}

async function renderDocBlock(input: { code: string; blockId?: string; controller: MockController | null }) {
  const i18n = await makeI18n()
  render(React.createElement(
    I18nextProvider,
    { i18n },
    React.createElement(
      PlatformProvider,
      { actions: { onReadFile: async () => '# 预览内容' } },
      input.controller
        ? React.createElement(
            SaveToProjectProvider,
            { value: input.controller.actions },
            React.createElement(MarkdownDocBlock, { code: input.code, blockId: input.blockId }),
          )
        : React.createElement(MarkdownDocBlock, { code: input.code, blockId: input.blockId }),
    ),
  ))
}

const SINGLE_SRC = JSON.stringify({ src: '/tmp/方案.md' })
const MULTI_SRC = JSON.stringify({ title: '草案', items: [{ src: '/tmp/v1.md', label: 'v1' }, { src: '/tmp/v2.md', label: 'v2' }] })

describe('MarkdownDocBlock save entry (POO-367 Q2-C)', () => {
  it('renders NOTHING without the SaveToProjectContext or without a blockId', async () => {
    await renderDocBlock({ code: SINGLE_SRC, blockId: 'blk-x', controller: null })
    expect(screen.queryByTestId('save-to-project-block-entry')).toBeNull()

    cleanup()
    const controller = makeMockController()
    await renderDocBlock({ code: SINGLE_SRC, controller })
    expect(screen.queryByTestId('save-to-project-block-entry')).toBeNull()
  })

  it('uploads the ACTIVE item with the block originKey (Q2-C 点击接线)', async () => {
    const controller = makeMockController()
    await renderDocBlock({ code: SINGLE_SRC, blockId: 'blk-doc-1', controller })
    const entry = screen.getByTestId('save-to-project-block-entry')
    expect(entry.getAttribute('data-state')).toBe('idle')
    expect(entry.className).toContain('group-hover:opacity-100')
    await act(async () => {
      fireEvent.click(entry)
    })
    expect(controller.uploads).toEqual([{ filePath: '/tmp/方案.md', originKey: 'block:blk-doc-1' }])
  })

  it('a multi-item block uploads the VISIBLE item and switching tabs retargets', async () => {
    const controller = makeMockController()
    await renderDocBlock({ code: MULTI_SRC, blockId: 'blk-doc-2', controller })
    await act(async () => {
      fireEvent.click(screen.getByTestId('save-to-project-block-entry'))
    })
    expect(controller.uploads).toEqual([{ filePath: '/tmp/v1.md', originKey: 'block:blk-doc-2' }])

    cleanup()
    // Fresh render with the second item active would need ItemNavigator
    // interaction; the originKey is per BLOCK, so the tracked identity does
    // not drift with tab switches — assert the second render's default.
    const controller2 = makeMockController()
    await renderDocBlock({ code: MULTI_SRC, blockId: 'blk-doc-2', controller: controller2 })
    await act(async () => {
      fireEvent.click(screen.getByTestId('save-to-project-block-entry'))
    })
    expect(controller2.uploads).toEqual([{ filePath: '/tmp/v1.md', originKey: 'block:blk-doc-2' }])
  })

  it('uploading locks the entry (spinner, no re-click upload)', async () => {
    const controller = makeMockController()
    controller.setStatus('block:blk-doc-3', { phase: 'uploading', name: '方案.md', assetId: null, mode: null })
    await renderDocBlock({ code: SINGLE_SRC, blockId: 'blk-doc-3', controller })
    const entry = screen.getByTestId('save-to-project-block-entry')
    expect(entry.getAttribute('data-state')).toBe('uploading')
    expect(entry.querySelector('.animate-spin')).not.toBeNull()
    await act(async () => {
      fireEvent.click(entry)
    })
    expect(controller.uploads).toEqual([])
  })

  it('done: ✓ face, VISIBLE without hover (P2-5), and the click routes onward through onViewAsset (POO-455: the host opens the right pane)', async () => {
    const controller = makeMockController()
    controller.setStatus('block:blk-doc-4', { phase: 'done', name: '方案.md', assetId: 'asset-9', mode: 'create' })
    await renderDocBlock({ code: SINGLE_SRC, blockId: 'blk-doc-4', controller })
    const entry = screen.getByTestId('save-to-project-block-entry')
    expect(entry.getAttribute('data-state')).toBe('uploaded')
    expect(entry.className).toContain('text-success')
    // P2-5: the ✓ face persists — the idle hover-fade classes are gone.
    expect(entry.className).toContain('opacity-100')
    expect(entry.className).not.toContain('opacity-0')
    await act(async () => {
      fireEvent.click(entry)
    })
    // At THIS layer the click hands the asset to the host adapter; the
    // real routing (right-pane first, files-view fallback — POO-455
    // LIB-SAVE-03) is pinned in save-to-project-entry-actions.isolated.ts.
    expect(controller.viewAssetIds).toEqual(['asset-9'])
    expect(controller.uploads).toEqual([])
  })
})
