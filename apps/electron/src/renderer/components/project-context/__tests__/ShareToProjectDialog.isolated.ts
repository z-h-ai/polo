import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PcAssetDto } from '@polo-ai/shared/protocol'
import type { StoredAttachment } from '../../../../shared/types'
import type { ShareToProjectTarget } from '../ShareToProjectDialog'

/**
 * POO-196 S-01 ShareToProjectDialog (isolated happy-dom render, same pattern
 * as AssetUploadDialog.isolated.ts): the message-derived item list (attachments
 * ride their storedPath, the text artifact is materialized through
 * storeAttachment because the upload RPC takes a PATH), the per-item editable
 * name, the auto-filled source note, and the per-item failure that names the
 * item while keeping the earlier publishes intact.
 */

GlobalRegistrator.register()
setupI18n()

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

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { createElement, useEffect, useState } = await import('react')
const { ShareToProjectDialog } = await import('../ShareToProjectDialog')

const MAX_BYTES = 100 * 1024 * 1024
const SCOPE = { workspaceId: 'ws-apollo', productSpaceId: 'ps-1', projectId: 'pj-apollo' }

interface UploadCall {
  filePath: string
  name: string
  mode: string
  source: { kind: string; note?: string }
  checksumSha256: string
}

interface Harness {
  storedTexts: Array<{ name: string; text: string }>
  storedPaths: string[]
  fileBodies: Record<string, Uint8Array>
  uploads: UploadCall[]
  uploadFailures: Error[]
  failNames: string[]
  assets: PcAssetDto[]
}

const utf8 = (text: string) => new TextEncoder().encode(text)

function makeTarget(): ShareToProjectTarget {
  const attachment: StoredAttachment = {
    id: 'att-1',
    name: 'spec.md',
    mimeType: 'text/markdown',
    size: 5,
    storedPath: '/session/att/spec.md',
    path: '/session/att/spec.md',
    type: 'file',
  } as unknown as StoredAttachment
  return {
    text: '验收要点清单正文',
    attachments: [attachment],
    sessionTitle: 'Apollo kickoff',
  }
}

function makeAsset(name: string): PcAssetDto {
  return {
    id: `as-${name}`,
    name,
    revision: 1,
    tags: [],
    source: { kind: 'session' },
    workspaceId: SCOPE.workspaceId,
    productSpaceId: SCOPE.productSpaceId,
    createdById: 'u-1',
    currentVersionId: 1,
    pinnedAt: null,
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    current: {
      version: 1,
      sizeBytes: 5,
      mime: 'text/markdown',
      checksumSha256: 'a'.repeat(64),
      createdAt: '2026-11-01T00:00:00Z',
      createdById: 'u-1',
      processing: 'indexed',
      confirmedAt: null,
      confirmedByUserId: null,
    },
  } as unknown as PcAssetDto
}

function makeHarness(options: { failNames?: string[] } = {}): Harness {
  const harness: Harness = {
    storedTexts: [],
    storedPaths: [],
    fileBodies: {
      '/session/att/spec.md': utf8('# spec'),
    },
    uploads: [],
    uploadFailures: [],
    failNames: options.failNames ?? [],
    assets: [],
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListCapabilities: async () => ({ limits: { maxUploadBytes: MAX_BYTES } }),
      storeAttachment: async (_sessionId: string, input: { name: string; text: string }) => {
        harness.storedTexts.push({ name: input.name, text: input.text })
        const storedPath = `/session/stored/${harness.storedTexts.length}.md`
        harness.storedPaths.push(storedPath)
        harness.fileBodies[storedPath] = utf8(input.text)
        return { id: `stored-${harness.storedTexts.length}`, storedPath, name: input.name }
      },
      readFileBinary: async (path: string) => {
        const bytes = harness.fileBodies[path]
        if (!bytes) throw new Error('not found')
        return bytes
      },
      pcUploadFile: async (input: Record<string, unknown>) => {
        // Failures are keyed by asset NAME, so an earlier publish can succeed
        // before the named item fails.
        if (harness.failNames.includes(String(input.name))) throw new Error('disk full')
        const asset = makeAsset(String(input.name))
        harness.assets.push(asset)
        harness.uploads.push({
          filePath: String(input.filePath),
          name: String(input.name),
          mode: String(input.mode),
          source: input.source as UploadCall['source'],
          checksumSha256: String(input.checksumSha256),
        })
        return { published: true, asset }
      },
    },
  })
  return harness
}

function renderShare(options: { failNames?: string[]; target?: ShareToProjectTarget } = {}) {
  const harness = makeHarness(options)
  const shared: PcAssetDto[][] = []
  render(createElement(
    I18nextProvider,
    { i18n },
    createElement(ShareToProjectDialog as unknown as (props: Record<string, unknown>) => React.ReactElement, {
      open: true,
      scope: SCOPE,
      sessionId: 'sess-1',
      target: options.target ?? makeTarget(),
      onClose: () => {},
      onShared: (assets: PcAssetDto[]) => shared.push(assets),
    }),
  ))
  return { harness, shared }
}

/**
 * R2-1 harness: the dialog is rendered through a parent that re-hands its
 * target as a brand-new object with equal content — the inline-literal shape
 * ChatPage used to rebuild on every render (session streaming, metadata
 * updates). `refreshTarget(overrides)` can also hand a genuinely different
 * target to prove the init still runs on a real handover.
 */
function renderShareLive() {
  const harness = makeHarness()
  const shared: PcAssetDto[][] = []
  let rehand: ((overrides?: Partial<ShareToProjectTarget>) => void) | null = null
  function Wrapper() {
    const [target, setTarget] = useState<ShareToProjectTarget>(() => makeTarget())
    useEffect(() => {
      rehand = (overrides) => {
        setTarget({ ...makeTarget(), ...(overrides ?? {}) })
      }
    }, [])
    return createElement(
      ShareToProjectDialog as unknown as (props: Record<string, unknown>) => React.ReactElement,
      {
        open: true,
        scope: SCOPE,
        sessionId: 'sess-1',
        target,
        onClose: () => {},
        onShared: (assets: PcAssetDto[]) => shared.push(assets),
      },
    )
  }
  render(createElement(I18nextProvider, { i18n }, createElement(Wrapper)))
  return {
    harness,
    shared,
    refreshTarget: (overrides?: Partial<ShareToProjectTarget>) => rehand?.(overrides),
  }
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

describe('ShareToProjectDialog (POO-196 S-01)', () => {
  it('derives one item per attachment + the text artifact, prefills the source note, and publishes both', async () => {
    const { harness, shared } = renderShare()

    // Both candidates show up preselected; the text artifact carries its
    // markdown name and the message's byte length.
    expect(await screen.findByTestId('pc-share-item-att:att-1')).toBeTruthy()
    expect(screen.getByTestId('pc-share-item-text:message')).toBeTruthy()
    const sourceInput = screen.getByTestId('pc-share-source') as HTMLInputElement
    expect(sourceInput.value).toBe('From conversation: Apollo kickoff')

    // Rename the text artifact; it applies to the text upload only.
    fireEvent.change(screen.getByTestId('pc-share-item-name-text:message'), {
      target: { value: '验收要点.md' },
    })
    // POO-261: the tag editor is gone from the share form.
    expect(screen.queryByTestId('pc-share-preset-tags')).toBeNull()
    expect(screen.queryByTestId('pc-share-tag-input')).toBeNull()

    fireEvent.click(screen.getByTestId('pc-share-submit'))
    await waitFor(() => expect(shared).toHaveLength(1))

    // The text artifact was materialized through the session attachment store
    // (the only sanctioned renderer write) and uploaded from that path.
    expect(harness.storedTexts).toHaveLength(1)
    expect(harness.storedTexts[0]!.text).toBe('验收要点清单正文')
    expect(harness.uploads).toHaveLength(2)

    const attachmentUpload = harness.uploads.find((call) => call.name === 'spec.md')!
    expect(attachmentUpload.filePath).toBe('/session/att/spec.md')
    const textUpload = harness.uploads.find((call) => call.name === '验收要点.md')!
    expect(textUpload.filePath).toBe(harness.storedPaths[0])
    for (const call of harness.uploads) {
      expect(call.mode).toBe('create')
      expect(call.source).toEqual({ kind: 'session', note: 'From conversation: Apollo kickoff' })
      expect(call.checksumSha256).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(shared[0]!.map((asset) => asset.name).sort()).toEqual(['spec.md', '验收要点.md'])
  })

  it('POO-330 (D2): folder attachments are NOT share candidates — there is no file to land', async () => {
    const folderAttachment = {
      id: 'att-folder-1',
      type: 'folder',
      name: '设计素材包',
      mimeType: 'inode/directory',
      size: 36_700_160,
      // A folder's storedPath IS its position — it would otherwise look like a
      // perfectly shareable path, which is exactly the trap this excludes.
      storedPath: '/Users/me/设计素材包',
      sourcePath: '/Users/me/设计素材包',
      fileCount: 12,
    } as unknown as StoredAttachment
    const { harness, shared } = renderShare({
      target: { ...makeTarget(), attachments: [folderAttachment, makeTarget().attachments[0]!] },
    })

    // The regular file and the text artifact are candidates; the folder is not.
    expect(await screen.findByTestId('pc-share-item-att:att-1')).toBeTruthy()
    expect(screen.getByTestId('pc-share-item-text:message')).toBeTruthy()
    expect(screen.queryByTestId('pc-share-item-att:att-folder-1')).toBeNull()
    expect(screen.queryByText('设计素材包')).toBeNull()

    fireEvent.click(screen.getByTestId('pc-share-submit'))
    await waitFor(() => expect(shared).toHaveLength(1))
    expect(harness.uploads.map((call) => call.name).sort()).toEqual(['Message text.md', 'spec.md'])
  })

  it('a failing item no longer stops the run: the rest land, the failure is listed, and retry-failed completes the batch', async () => {
    // The text artifact keeps its default name here; the failure is keyed to it.
    const { harness, shared } = renderShare({ failNames: ['Message text.md'] })

    await screen.findByTestId('pc-share-item-att:att-1')
    fireEvent.click(screen.getByTestId('pc-share-submit'))

    // The failure does NOT abort the run: the attachment still published (the
    // failed one never reached the wire), the failure is listed by name, the
    // parent success callback never fired, and the selection narrowed to
    // exactly the failed item.
    const failures = await screen.findByTestId('pc-share-failures')
    expect(failures.textContent).toContain('Message text.md')
    expect(screen.getByTestId('pc-share-failure-item').textContent).toContain('Message text.md')
    expect(harness.uploads.map((call) => call.name)).toEqual(['spec.md'])
    expect(shared).toHaveLength(0)
    const check = screen.getByTestId('pc-share-item-check-att:att-1') as HTMLInputElement
    expect(check.checked).toBe(false)

    // The submit button became the retry-failed action; once the cause clears,
    // the retry lands the missing item and reports EVERYTHING (both runs).
    expect((screen.getByTestId('pc-share-submit').textContent ?? '').toLowerCase()).toContain('retry')
    harness.failNames = []
    fireEvent.click(screen.getByTestId('pc-share-submit'))
    await waitFor(() => expect(shared).toHaveLength(1))
    expect(shared[0]!.map((asset) => asset.name).sort()).toEqual(['Message text.md', 'spec.md'])
    expect(screen.queryByTestId('pc-share-failures')).toBeNull()
  })

  it('R2-1: keeps the edits when the parent re-renders with an equal-value target, and re-derives on a real handover', async () => {
    const { refreshTarget } = renderShareLive()

    await screen.findByTestId('pc-share-item-att:att-1')
    const nameInput = screen.getByTestId('pc-share-item-name-text:message') as HTMLInputElement
    const attachmentCheck = screen.getByTestId('pc-share-item-check-att:att-1') as HTMLInputElement
    const sourceInput = screen.getByTestId('pc-share-source') as HTMLInputElement
    expect(attachmentCheck.checked).toBe(true)
    expect(sourceInput.value).toBe('From conversation: Apollo kickoff')

    // The user renames the artifact, drops the attachment and rewrites the
    // source note while the dialog is open.
    fireEvent.change(nameInput, { target: { value: '验收要点.md' } })
    fireEvent.click(attachmentCheck)
    fireEvent.change(sourceInput, { target: { value: '我的来源说明' } })

    // A parent re-render re-hands an equal-value copy of the same target —
    // the per-render literal shape this dialog used to choke on. Nothing the
    // user typed may be reset.
    act(() => { refreshTarget() })
    expect((screen.getByTestId('pc-share-item-name-text:message') as HTMLInputElement).value).toBe('验收要点.md')
    expect((screen.getByTestId('pc-share-item-check-att:att-1') as HTMLInputElement).checked).toBe(false)
    expect((screen.getByTestId('pc-share-source') as HTMLInputElement).value).toBe('我的来源说明')

    // A genuinely different message still re-derives the form from scratch.
    act(() => { refreshTarget({ text: '另一条消息正文' }) })
    expect((screen.getByTestId('pc-share-item-name-text:message') as HTMLInputElement).value).toBe('Message text.md')
    expect((screen.getByTestId('pc-share-item-check-att:att-1') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByTestId('pc-share-source') as HTMLInputElement).value).toBe('From conversation: Apollo kickoff')
  })
})
