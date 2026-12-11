/** POO-330 (D1-2) focus test: the composer's path-flow gate — DECIDED BEFORE
 *  ANY READ. A dropped file with a real OS path is staged BY POSITION
 *  (metadata from file:describeAttachment, no base64) only when describe
 *  answers `file` + `allowed` AND the session's workspace is not remote.
 *  Every other case — describe not-allowed, describe throwing, remote
 *  workspace — must fall back to the UNCHANGED base64 flow (FileReader +
 *  generateThumbnail). Paste/web-drag never had a path and are untouched. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import type { DescribeAttachmentRequest, DescribeAttachmentResult } from '@polo-ai/shared/protocol'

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
setupI18n()

// Captured toast calls (FreeFormInput only ever imports { toast }).
const toastCalls: Array<{ level: string; message: string }> = []
mock.module('sonner', () => ({
  toast: new Proxy({}, {
    get: (_target, level) =>
      (message: unknown) => { toastCalls.push({ level: String(level), message: String(message) }) },
  }),
}))

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/javascript,' }))
mock.module('@sentry/electron/renderer', () => new Proxy({}, { get: () => () => {} }))
// RichTextInput stub (no paste here — the drop zone drives every case).
mock.module('@/components/ui/rich-text-input', () => ({
  RichTextInput: () => createElement('div', { 'data-testid': 'rich-input-stub' }),
}))
mock.module('@/components/ServerDirectoryBrowser', () => ({ ServerDirectoryBrowser: () => null }))

// The staging strip is the assertion surface: its props carry exactly what
// the composer staged (attachment objects), serialized into a data attribute.
let previewAttachments: Array<Record<string, unknown>> = []
let previewStoring: Array<Record<string, unknown>> = []
let previewCounting: Array<Record<string, unknown>> = []
mock.module('@/components/app-shell/AttachmentPreview', () => ({
  AttachmentPreview: (props: { attachments?: Array<Record<string, unknown>>; storing?: Array<Record<string, unknown>>; counting?: Array<Record<string, unknown>> }) => {
    previewAttachments = props.attachments ?? []
    previewStoring = props.storing ?? []
    previewCounting = props.counting ?? []
    return createElement('div', {
      'data-testid': 'attachment-preview-stub',
      'data-count': String((props.attachments ?? []).length),
    })
  },
}))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))
mock.module('@/components/project-context/ProjectAssetChip', () => ({ ProjectAssetDraftChips: () => null }))
mock.module('@/components/project-context/AssetMentionPopover', () => ({
  AssetMentionPopover: () => null,
  useAssetMention: () => ({
    isOpen: false,
    handleInputChanged: () => false,
    handleKeyDown: () => false,
    choose: () => {},
    close: () => {},
  }),
}))
mock.module('@/components/ui/EditPopover', () => ({ EditPopover: () => null, getEditConfig: () => null }))
mock.module('@/components/ui/label-icon', () => ({ LabelIcon: () => createElement('span') }))
mock.module('@/context/EscapeInterruptContext', () => ({
  useEscapeInterrupt: () => ({ showEscapeOverlay: false }),
  EscapeInterruptProvider: (props: { children?: React.ReactNode }) => props.children ?? null,
}))
mock.module('@/components/app-shell/input/ToolbarStatusSlot', () => ({ ToolbarStatusSlot: () => null }))

const { TooltipProvider } = await import('@polo-ai/ui')
const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { FreeFormInput } = await import('../FreeFormInput')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { I18nextProvider } = await import('react-i18next')

beforeEach(() => {
  toastCalls.length = 0
  previewAttachments = []
  previewStoring = []
  previewCounting = []
  cleanup()
})
afterEach(() => {
  cleanup()
  delete (window as { electronAPI?: unknown }).electronAPI
})

interface ElectronFake {
  getFilePath: (file: File) => string | null
  describeAttachment: (input: DescribeAttachmentRequest) => Promise<DescribeAttachmentResult>
  generateThumbnail: (base64: string, mimeType: string) => Promise<string | null>
}

function installElectronAPI(fake: Partial<ElectronFake> & { describeAttachment: ElectronFake['describeAttachment'] }): void {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      // Composer mount settings (loadInputSettings) — benign defaults.
      getAutoCapitalisation: async () => false,
      getSendMessageKey: async () => 'enter',
      getSpellCheck: async () => false,
      getFilePath: fake.getFilePath ?? (() => null),
      describeAttachment: fake.describeAttachment,
      generateThumbnail: fake.generateThumbnail ?? (async () => null),
    },
  })
}

/** OS-drag drop onto the composer's drop zone (the root form's inner div). */
async function dropFile(name: string, bytes: string): Promise<void> {
  const { container } = currentView
  const dropZone = (container.querySelector('form') as HTMLElement).firstElementChild as HTMLElement
  const file = new File([bytes], name, { type: 'text/plain' })
  fireEvent.drop(dropZone, { dataTransfer: { types: ['Files'], files: [file] } })
  await waitFor(() => expect(screen.getByTestId('attachment-preview-stub').getAttribute('data-count')).toBe('1'))
}

let currentView: { container: HTMLElement } = null as unknown as { container: HTMLElement }

interface MountOptions {
  remoteWorkspace?: boolean
}

function mount(options: MountOptions = {}) {
  const appShellValue = options.remoteWorkspace
    ? {
        llmConnections: [],
        workspaces: [{ id: 'ws-remote', name: 'Remote', remoteServer: { url: 'https://remote.example', token: 't', remoteWorkspaceId: 'rw-1' } }],
        activeWorkspaceId: 'ws-remote',
        sessionStatuses: [],
        pendingPermissions: new Map(),
        pendingCredentials: new Map(),
      }
    : undefined
  const tree = createElement(
    TooltipProvider as unknown as (props: { children?: ReactElement }) => ReactElement,
    {},
    createElement(
      I18nextProvider as unknown as (props: { i18n: unknown; children?: ReactElement }) => ReactElement,
      { i18n },
      options.remoteWorkspace
        ? createElement(
            AppShellProvider as unknown as (props: { value: unknown; children?: ReactElement }) => ReactElement,
            { value: appShellValue },
            createElement(FreeFormInput, {
              currentModel: '',
              inputValue: '',
              workspaceId: 'ws-remote',
              onInputChange: () => {},
              onAttachmentsChange: () => {},
              onSubmit: () => {},
            } as never),
          )
        : createElement(FreeFormInput, {
            currentModel: '',
            inputValue: '',
            onInputChange: () => {},
            onAttachmentsChange: () => {},
            onSubmit: () => {},
          } as never),
    ),
  )
  currentView = render(tree)
  return currentView
}

describe('FreeFormInput path-flow gate (POO-330 D1-2)', () => {
  it('stages BY POSITION when describe allows: no base64, no text, describe metadata + thumbnail, no generateThumbnail', async () => {
    const describeCalls: DescribeAttachmentRequest[] = []
    let thumbCalls = 0
    installElectronAPI({
      getFilePath: (file) => `/Users/me/Exports/${file.name}`,
      describeAttachment: async (input) => {
        describeCalls.push(input)
        return {
          status: 'file',
          allowed: true,
          path: input.path,
          name: 'annual-report-500mb.pdf',
          size: 500_000_000,
          mimeType: 'application/pdf',
          type: 'pdf',
          thumbnailBase64: 'THUMB',
        }
      },
      generateThumbnail: async () => {
        thumbCalls += 1
        return null
      },
    })

    mount()
    await dropFile('annual-report-500mb.pdf', 'irrelevant — the gate must not read this')

    // POO-330 (D2): the probe asks describeAttachment with includeFolderStats:false —
    // the fast lstat-only shape, so files never trigger the folder walk.
    expect(describeCalls).toEqual([{ path: '/Users/me/Exports/annual-report-500mb.pdf', includeFolderStats: false }])
    expect(thumbCalls).toBe(0) // the byte flow's thumbnail channel is untouched
    expect(previewAttachments).toHaveLength(1)
    const staged = previewAttachments[0]! as Record<string, unknown>
    expect(staged.name).toBe('annual-report-500mb.pdf')
    expect(staged.path).toBe('/Users/me/Exports/annual-report-500mb.pdf')
    expect(staged.type).toBe('pdf')
    expect(staged.size).toBe(500_000_000)
    expect(staged.base64).toBeUndefined() // the bytes never crossed to the renderer
    expect(staged.text).toBeUndefined()
    expect(staged.thumbnailBase64).toBe('THUMB')
    expect(toastCalls).toHaveLength(0)
  })

  it('falls back to the base64 flow when describe answers NOT allowed (sensitive/out-of-scope path)', async () => {
    const thumbCalls: string[] = []
    installElectronAPI({
      getFilePath: (file) => `/Users/me/${file.name}`,
      describeAttachment: async () => ({
        status: 'file',
        allowed: false,
        path: '/Users/me/secret.env',
        name: 'secret.env',
        size: 8,
        mimeType: 'text/plain',
        type: 'text',
      }),
      generateThumbnail: async (base64) => {
        thumbCalls.push(base64)
        return null
      },
    })

    mount()
    await dropFile('secret.env', 'TOKEN=1')

    expect(previewAttachments).toHaveLength(1)
    const staged = previewAttachments[0]! as Record<string, unknown>
    expect(staged.base64).toBeDefined() // the unchanged base64 flow ran
    expect(staged.text).toBeDefined()
    expect(thumbCalls).toHaveLength(1)
  })

  it('falls back to the base64 flow when describe THROWS', async () => {
    const thumbCalls: string[] = []
    installElectronAPI({
      getFilePath: (file) => `/Users/me/${file.name}`,
      describeAttachment: async () => {
        throw new Error('describe exploded')
      },
      generateThumbnail: async (base64) => {
        thumbCalls.push(base64)
        return null
      },
    })

    mount()
    await dropFile('doc.txt', 'plain text')

    expect(previewAttachments).toHaveLength(1)
    expect((previewAttachments[0]! as Record<string, unknown>).base64).toBeDefined()
    expect(thumbCalls).toHaveLength(1)
  })

  it('does not even call describe in a REMOTE workspace — base64 flow as today', async () => {
    const describeCalls: Array<{ path: string }> = []
    const thumbCalls: string[] = []
    installElectronAPI({
      getFilePath: (file) => `/Users/me/${file.name}`,
      describeAttachment: async (input) => {
        describeCalls.push(input)
        return { status: 'missing' }
      },
      generateThumbnail: async (base64) => {
        thumbCalls.push(base64)
        return null
      },
    })

    mount({ remoteWorkspace: true })
    await dropFile('doc.txt', 'plain text')

    expect(describeCalls).toHaveLength(0) // the gate never asks the local server
    expect(previewAttachments).toHaveLength(1)
    expect((previewAttachments[0]! as Record<string, unknown>).base64).toBeDefined()
    expect(thumbCalls).toHaveLength(1)
  })

  it('never calls describe without a real OS path (paste/web-drag shapes are untouched)', async () => {
    const describeCalls: Array<{ path: string }> = []
    installElectronAPI({
      getFilePath: () => null,
      describeAttachment: async (input) => {
        describeCalls.push(input)
        return { status: 'missing' }
      },
    })

    mount()
    await dropFile('dropped.bin', 'bytes')

    expect(describeCalls).toHaveLength(0)
    expect(previewAttachments).toHaveLength(1)
    expect((previewAttachments[0]! as Record<string, unknown>).base64).toBeDefined()
  })
})

describe('FreeFormInput path-flow gate — folder drop (POO-330 D2)', () => {
  it('stages an allowed directory BY POSITION with the bounded stats; the counting chip shows during the walk and clears after', async () => {
    const describeCalls: Array<{ path: string; includeFolderStats?: boolean }> = []
    // Gate the stats walk so the mid-walk state is deterministic.
    let releaseWalk!: () => void
    const walkGate = new Promise<void>(resolve => { releaseWalk = resolve })
    installElectronAPI({
      getFilePath: (file) => `/Users/me/Exports/${file.name}`,
      describeAttachment: async (input) => {
        describeCalls.push(input)
        if (input.includeFolderStats === false) {
          // The fast probe: lstat only, no walk.
          return {
            status: 'directory',
            allowed: true,
            path: input.path,
            name: '设计素材包',
            fileCount: 0,
            totalBytes: 0,
            truncated: false,
            statsIncluded: false,
          }
        }
        await walkGate
        return {
          status: 'directory',
          allowed: true,
          path: input.path,
          name: '设计素材包',
          fileCount: 12,
          totalBytes: 36_700_160,
          truncated: false,
          statsIncluded: true,
        }
      },
    })

    mount()
    const { container } = currentView
    const dropZone = (container.querySelector('form') as HTMLElement).firstElementChild as HTMLElement
    const file = new File([''], '设计素材包', { type: '' })
    fireEvent.drop(dropZone, { dataTransfer: { types: ['Files'], files: [file] } })

    // Mid-walk: the counting chip is up, nothing staged yet.
    await waitFor(() => expect(previewCounting).toHaveLength(1))
    expect(previewCounting[0]!.name).toBe('设计素材包')
    expect(previewAttachments).toHaveLength(0)

    // Settled: the folder attachment replaces the chip.
    releaseWalk()
    await waitFor(() => expect(previewAttachments).toHaveLength(1))
    await waitFor(() => expect(previewCounting).toHaveLength(0))
    const staged = previewAttachments[0]! as Record<string, unknown>
    expect(staged.type).toBe('folder')
    expect(staged.path).toBe('/Users/me/Exports/设计素材包')
    expect(staged.name).toBe('设计素材包')
    expect(staged.mimeType).toBe('inode/directory')
    expect(staged.size).toBe(36_700_160)
    expect(staged.base64).toBeUndefined()
    expect(staged.text).toBeUndefined()
    expect(staged.folderStats).toEqual({ fileCount: 12, totalBytes: 36_700_160, truncated: false, statsIncluded: true })
    // Probe (no walk) + the stats walk — exactly two describe calls.
    expect(describeCalls).toEqual([
      { path: '/Users/me/Exports/设计素材包', includeFolderStats: false },
      { path: '/Users/me/Exports/设计素材包', includeFolderStats: true },
    ])
    expect(toastCalls).toHaveLength(0)
  })

  it('falls back to the current flow when the directory is NOT allowed (no stats walk, no folder staging)', async () => {
    const describeCalls: Array<{ path: string; includeFolderStats?: boolean }> = []
    const thumbCalls: string[] = []
    installElectronAPI({
      getFilePath: (file) => `/Users/me/${file.name}`,
      describeAttachment: async (input) => {
        describeCalls.push(input)
        return {
          status: 'directory',
          allowed: false,
          path: input.path,
          name: 'Secrets',
          fileCount: 0,
          totalBytes: 0,
          truncated: false,
          statsIncluded: false,
        }
      },
      generateThumbnail: async (base64) => {
        thumbCalls.push(base64)
        return null
      },
    })

    mount()
    const { container } = currentView
    const dropZone = (container.querySelector('form') as HTMLElement).firstElementChild as HTMLElement
    fireEvent.drop(dropZone, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'Secrets', { type: '' })] } })

    await waitFor(() => expect(previewAttachments).toHaveLength(1))
    // The unchanged byte flow decided (on a real FS its FileReader fails on a
    // directory and the existing toast surfaces — the pre-D2 behavior kept).
    expect((previewAttachments[0]! as Record<string, unknown>).type).toBe('unknown')
    expect(describeCalls).toEqual([{ path: '/Users/me/Secrets', includeFolderStats: false }])
    expect(previewCounting).toHaveLength(0)
  })

  it('falls back to the current flow when the stats describe THROWS — and the counting chip is removed', async () => {
    const describeCalls: Array<{ path: string; includeFolderStats?: boolean }> = []
    installElectronAPI({
      getFilePath: (file) => `/Users/me/${file.name}`,
      describeAttachment: async (input) => {
        describeCalls.push(input)
        if (input.includeFolderStats === false) {
          return {
            status: 'directory',
            allowed: true,
            path: input.path,
            name: 'Vanishing',
            fileCount: 0,
            totalBytes: 0,
            truncated: false,
            statsIncluded: false,
          }
        }
        throw new Error('walk exploded')
      },
      generateThumbnail: async () => null,
    })

    mount()
    const { container } = currentView
    const dropZone = (container.querySelector('form') as HTMLElement).firstElementChild as HTMLElement
    fireEvent.drop(dropZone, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'Vanishing', { type: '' })] } })

    // The chip went up for the walk, then the failure cleared it; no folder
    // attachment was staged and the current byte flow decided instead.
    await waitFor(() => expect(describeCalls).toHaveLength(2))
    expect(previewCounting).toHaveLength(0)
    await waitFor(() => expect(previewAttachments).toHaveLength(1))
    expect((previewAttachments[0]! as Record<string, unknown>).type).toBe('unknown')
    expect((previewAttachments[0]! as Record<string, unknown>).base64).toBeDefined()
  })
})
