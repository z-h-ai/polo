import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { AssetUploadInput } from '../AssetUploadDialog'

/**
 * POO-196 AssetUploadDialog (isolated happy-dom render, same pattern as
 * KnowledgeBaseApp.upload-guard.isolated.ts): pick → measure + integrity
 * digest → name/source fields → the create-mode submit shape, the
 * oversized refusal, and the mapped wire-error retry path that keeps the
 * prepared file on screen. POO-261 dropped the tag step.
 */

// Guarded like the other *.isolated.ts files: register only when no window
// exists yet, so sibling isolated files in the same bun process are not hit
// by a second global registration.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

type ToastEntry = { type: 'success' | 'error'; message: string }
const toastCalls: ToastEntry[] = []
mock.module('sonner', () => {
  const push = (type: 'success' | 'error') => (message: string) => {
    toastCalls.push({ type, message })
    return message
  }
  const toast = Object.assign((message: string) => {
    toastCalls.push({ type: 'success', message })
    return message
  }, { success: push('success'), error: push('error') })
  return { toast, Toaster: () => null }
})
mock.module('@/lib/client-workbench-style', () => ({
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { AssetUploadDialog } = await import('../AssetUploadDialog')

const MAX_BYTES = 100 * 1024 * 1024

interface Harness {
  dialogPaths: string[][]
  fileBodies: Record<string, Uint8Array>
  submissions: AssetUploadInput[]
  submitFailures: Error[]
  /** POO-385 review F10: subscribers to the throttled progress tap. */
  progressListeners: Array<(event: { uploadToken: string; sentBytes: number; totalBytes: number }) => void>
}

function makeHarness(): Harness {
  const harness: Harness = {
    dialogPaths: [],
    fileBodies: {},
    submissions: [],
    submitFailures: [],
    progressListeners: [],
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      openFileDialog: async () => harness.dialogPaths.shift() ?? [],
      // POO-385: prep streams in the MAIN process — the mock answers the
      // same shape (size from the stubbed body, fixed digest, token).
      pcPrepareUpload: async (input: { filePath: string }) => {
        const bytes = harness.fileBodies[input.filePath]
        if (!bytes) throw new Error('not found')
        // POO-385 review F10: the real main process confirms the control
        // registration and echoes the token back — the mock does the same so
        // the progress percent path is exercisable.
        return { sizeBytes: bytes.byteLength, mime: 'application/octet-stream', checksumSha256: 'a'.repeat(64), uploadToken: 'tok-dialog-000001' }
      },
      pcCancelUpload: async () => ({ cancelled: false }),
      // POO-385 review F10: recorded so a test can push throttled taps.
      onPcUploadProgress: (listener: (event: { uploadToken: string; sentBytes: number; totalBytes: number }) => void) => {
        harness.progressListeners.push(listener)
        return () => {
          harness.progressListeners = harness.progressListeners.filter((candidate) => candidate !== listener)
        }
      },
      getFilePath: (file: File) => `/picked/${file.name}`,
    },
  })
  return harness
}

function renderDialog(onSubmit?: (input: AssetUploadInput) => Promise<void>, parsing?: Record<string, unknown>) {
  const harness = makeHarness()
  const submissions = harness.submissions
  const submit = onSubmit ?? (async (input: AssetUploadInput) => {
    const failure = harness.submitFailures.shift()
    if (failure) throw failure
    submissions.push(input)
  })
  render(createElement(
    I18nextProvider,
    { i18n },
    createElement(AssetUploadDialog as unknown as (props: Record<string, unknown>) => React.ReactElement, {
      open: true,
      maxUploadBytes: MAX_BYTES,
      onClose: () => {},
      onSubmit: submit,
      parsing,
    }),
  ))
  return harness
}

const utf8 = (text: string) => new TextEncoder().encode(text)

beforeEach(async () => {
  toastCalls.length = 0
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

describe('AssetUploadDialog (POO-196)', () => {
  it('pick → digest → submit: the create-mode RPC input carries name/source/size/mime/digest (POO-261: no tag step)', async () => {
    const harness = renderDialog()
    harness.dialogPaths.push(['/tmp/report.pdf'])
    harness.fileBodies['/tmp/report.pdf'] = utf8('hello')

    fireEvent.click(screen.getByTestId('pc-upload-pick'))

    // The summary shows the measured size and a FOLDED integrity digest —
    // the full 64-hex value appears only after the reveal toggle.
    const summary = await screen.findByTestId('pc-upload-file-summary')
    expect(summary).toBeTruthy()
    expect(screen.getByTestId('pc-upload-size').textContent).toContain('B')
    expect(screen.getByTestId('pc-upload-digest').textContent).not.toMatch(/^[0-9a-f]{64}$/)
    fireEvent.click(screen.getByTestId('pc-upload-digest-toggle'))
    expect(screen.getByTestId('pc-upload-digest').textContent).toMatch(/^[0-9a-f]{64}$/)
    // The name defaults to the picked file's basename.
    const name = screen.getByTestId('pc-upload-name') as HTMLInputElement
    expect(name.value).toBe('report.pdf')

    // POO-261: the tag step is gone entirely — no chips, no custom input.
    expect(screen.queryByTestId('pc-upload-preset-tags')).toBeNull()
    expect(screen.queryByTestId('pc-upload-tag-input')).toBeNull()
    expect(screen.queryByTestId('pc-upload-selected-tags')).toBeNull()

    // The source note rides along as kind:'file'.
    fireEvent.change(screen.getByTestId('pc-upload-source'), { target: { value: 'from design review' } })

    fireEvent.click(screen.getByTestId('pc-upload-submit'))
    await waitFor(() => expect(harness.submissions).toHaveLength(1))

    const input = harness.submissions[0]!
    expect(input.filePath).toBe('/tmp/report.pdf')
    expect(input.name).toBe('report.pdf')
    expect(input.source).toEqual({ kind: 'file', note: 'from design review' })
    expect(input.sizeBytes).toBe(5)
    expect(input.mime).toBe('application/pdf')
    expect(input.checksumSha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('a throttled progress tap renders the live percent on the submitting note (review F10)', async () => {
    // The write stalls (and later FAILS, keeping the dialog open) so the
    // submitting note stays up while the mocked engine taps arrive.
    let release!: () => void
    const stall = new Promise<void>((resolve) => { release = resolve })
    const harness = renderDialog(async (input) => {
      harness.submissions.push(input)
      await stall
      throw new Error('wire down')
    })
    harness.dialogPaths.push(['/tmp/report.pdf'])
    harness.fileBodies['/tmp/report.pdf'] = utf8('hello')

    await act(async () => {
      fireEvent.click(screen.getByTestId('pc-upload-pick'))
      await Promise.resolve()
    })
    await screen.findByTestId('pc-upload-file-summary')

    await act(async () => {
      fireEvent.click(screen.getByTestId('pc-upload-submit'))
      await Promise.resolve()
    })
    expect(harness.submissions).toHaveLength(1)
    const token = harness.submissions[0]!.uploadToken
    expect(typeof token).toBe('string')

    // No event yet → no percent (the note keeps its plain 上传中 face).
    expect(screen.queryByTestId('pc-upload-progress-percent')).toBeNull()

    // The throttled tap arrives — 256/1024 bytes → 25%; an unknown token
    // must not render anything.
    await act(async () => {
      for (const listener of harness.progressListeners) {
        listener({ uploadToken: 'tok-unknown-000001', sentBytes: 1000, totalBytes: 1000 })
        listener({ uploadToken: token!, sentBytes: 256, totalBytes: 1024 })
      }
    })
    expect(screen.getByTestId('pc-upload-progress-percent').textContent).toBe('25%')

    // The tap advances — 922/1024 → 90%.
    await act(async () => {
      for (const listener of harness.progressListeners) {
        listener({ uploadToken: token!, sentBytes: 922, totalBytes: 1024 })
      }
    })
    expect(screen.getByTestId('pc-upload-progress-percent').textContent).toBe('90%')

    // The stalled write fails → the note goes away, the mapped copy shows.
    await act(async () => {
      release()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.queryByTestId('pc-upload-submitting-note')).toBeNull())
  })

  it('an oversized pick is refused locally with the too-large copy and no submission happens', async () => {
    const harness = renderDialog()
    harness.dialogPaths.push(['/tmp/huge.bin'])
    harness.fileBodies['/tmp/huge.bin'] = new Uint8Array(MAX_BYTES + 1)

    fireEvent.click(screen.getByTestId('pc-upload-pick'))
    const error = await screen.findByTestId('pc-upload-error')
    expect(error.textContent).toContain('too large')
    // POO-383 (PFR-51): the copy carries the NUMERIC ceiling.
    expect(error.textContent).toContain('100 MB')
    expect(screen.queryByTestId('pc-upload-file-summary')).toBeNull()

    // The submit stays disabled without a prepared file.
    expect((screen.getByTestId('pc-upload-submit') as HTMLButtonElement).disabled).toBe(true)
    expect(harness.submissions).toHaveLength(0)
  })

  // POO-358 review round 3 (R1): a policy-refused upload arrives with the
  // HOST's judged copy key riding the error — the dialog face shows the
  // PRECISE policy copy, not the generic no-permission line.
  it('a policy-refused upload carries the judged copy key and shows the precise policy copy; the form stays intact for a retry', async () => {
    const harness = renderDialog()
    harness.dialogPaths.push(['/tmp/spec.md'])
    harness.fileBodies['/tmp/spec.md'] = utf8('# spec')
    harness.submitFailures.push(Object.assign(new Error('policy refuses'), {
      code: 'pc_forbidden',
      pcErrorCopyKey: 'projectContext.errors.fileEditPolicyForbidden',
    }))

    fireEvent.click(screen.getByTestId('pc-upload-pick'))
    await screen.findByTestId('pc-upload-file-summary')
    fireEvent.click(screen.getByTestId('pc-upload-submit'))

    const error = await screen.findByTestId('pc-upload-error')
    expect(error.textContent).toContain(i18n.t('projectContext.errors.fileEditPolicyForbidden'))
    expect(error.textContent).not.toContain(i18n.t('projectContext.errors.forbidden'))
    expect(screen.getByTestId('pc-upload-file-summary')).toBeTruthy()
    expect(harness.submissions).toHaveLength(0)

    // Retry without re-picking: the same digest goes out exactly once more.
    fireEvent.click(screen.getByTestId('pc-upload-submit'))
    await waitFor(() => expect(harness.submissions).toHaveLength(1))
    expect(harness.submissions[0]!.mime).toBe('text/markdown')
    expect(screen.queryByTestId('pc-upload-error')).toBeNull()
  })

  it('a pc_validation_error wire failure reads its DEDICATED validation copy (review F9)', async () => {
    const harness = renderDialog()
    harness.dialogPaths.push(['/tmp/spec.md'])
    harness.fileBodies['/tmp/spec.md'] = utf8('# spec')
    harness.submitFailures.push(Object.assign(new Error('nope'), { code: 'pc_validation_error' }))

    fireEvent.click(screen.getByTestId('pc-upload-pick'))
    await screen.findByTestId('pc-upload-file-summary')
    fireEvent.click(screen.getByTestId('pc-upload-submit'))

    const error = await screen.findByTestId('pc-upload-error')
    // POO-383 review F9: the dedicated recovery sentence beats the generic
    // unknown-class copy for this produced code.
    expect(error.textContent).toContain(i18n.t('projectContext.errors.validation'))
    expect(harness.submissions).toHaveLength(0)
  })
})

describe('AssetUploadDialog parsing hint (POO-215 U6)', () => {
  it('the capabilities parsing block renders both format tiers and the parse budget', () => {
    renderDialog(undefined, { searchable: ['pdf', 'docx'], storeOnly: ['zip'], expectedParsingSeconds: 45 })

    const hint = screen.getByTestId('pc-upload-parsing-hint')
    const searchable = screen.getByTestId('pc-upload-parsing-searchable')
    const storeOnly = screen.getByTestId('pc-upload-parsing-store-only')
    const budget = screen.getByTestId('pc-upload-parsing-budget')
    expect(searchable.textContent).toContain('pdf')
    expect(searchable.textContent).toContain('docx')
    expect(storeOnly.textContent).toContain('zip')
    // The budget line quotes the advertised seconds — the same number the
    // retry toast quotes.
    expect(budget.textContent).toContain('45')
    expect(hint.textContent).toContain('45')
  })

  it('an absent parsing block (old admin) degrades to the static conservative copy naming no format', () => {
    renderDialog()

    const hint = screen.getByTestId('pc-upload-parsing-hint')
    expect(hint.textContent).toContain('Common document formats')
    // No tier lines: we must not name formats the admin never advertised.
    expect(screen.queryByTestId('pc-upload-parsing-searchable')).toBeNull()
    expect(screen.queryByTestId('pc-upload-parsing-store-only')).toBeNull()
    expect(screen.queryByTestId('pc-upload-parsing-budget')).toBeNull()
  })
})

/**
 * The drop entry (staged-feedback UX pass): one drop zone over the whole
 * dialog routing through the SAME decision tree as the pick buttons — one
 * plain file → the single form, one zip → unpack staging, one folder → the
 * folder scan, several files → the batch checklist. Folder detection rides
 * dataTransfer.items (webkitGetAsEntry) like the chat composer's drop.
 */
describe('AssetUploadDialog drag-and-drop', () => {
  interface DroppedSpec {
    name: string
    isDirectory?: boolean
    path: string
  }

  /** Module-level: getFilePath resolves a dropped File to the path its spec
   * named (webUtils.getPathForFile in the real preload). */
  let lastDropSpecs: DroppedSpec[] = []

  function makeDropDataTransfer(specs: DroppedSpec[]): Record<string, unknown> {
    lastDropSpecs = specs
    return {
      types: ['Files'],
      items: specs.map((spec) => ({
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: !!spec.isDirectory }),
        getAsFile: () => new File([new Uint8Array([1])], spec.name),
      })),
    }
  }

  function renderBatchDialog() {
    const harness = makeHarness()
    const folderScans: Array<Record<string, unknown>> = []
    const zipStages: Array<Record<string, unknown>> = []
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openFileDialog: async () => [] as string[],
        // POO-385: main-process streamed prep — same shape as above.
        pcPrepareUpload: async (input: { filePath: string }) => {
          const bytes = harness.fileBodies[input.filePath]
          if (!bytes) throw new Error('not found')
          return { sizeBytes: bytes.byteLength, mime: 'application/octet-stream', checksumSha256: 'a'.repeat(64), uploadToken: `tok-drop-${input.filePath.replace(/[^a-z0-9]/gi, '').slice(-8) || '00000000'}` }
        },
        pcCancelUpload: async () => ({ cancelled: false }),
        onPcUploadProgress: (listener: (event: { uploadToken: string; sentBytes: number; totalBytes: number }) => void) => {
          harness.progressListeners.push(listener)
          return () => {
            harness.progressListeners = harness.progressListeners.filter((candidate) => candidate !== listener)
          }
        },
        getFilePath: (file: File) => {
          const spec = lastDropSpecs.find((candidate) => candidate.name === file.name)
          return spec?.path ?? `/picked/${file.name}`
        },
        pcScanFolder: async (input: Record<string, unknown>) => {
          folderScans.push(input)
          return { entries: [], truncated: false }
        },
        pcStageZipBatch: async (input: Record<string, unknown>) => {
          zipStages.push(input)
          return {
            batchId: 'b'.repeat(32),
            entries: [
              { entryId: 'z-1', sourcePath: 'a.md', displayName: 'a.md', sizeBytes: 5, included: true, reason: null, stagedPath: '/staged/a.md' },
            ],
            truncated: false,
          }
        },
        pcStageCleanup: async () => ({ cleaned: true }),
      },
    })
    render(createElement(
      I18nextProvider,
      { i18n },
      createElement(AssetUploadDialog as unknown as (props: Record<string, unknown>) => React.ReactElement, {
        open: true,
        maxUploadBytes: MAX_BYTES,
        onClose: () => {},
        onSubmit: async () => {},
        scope: { workspaceId: 'ws-pc', productSpaceId: 'ps-1', projectId: 'pj-1' },
        onBatchEntry: async () => {},
      }),
    ))
    return { harness, folderScans, zipStages }
  }

  it('a single plain file drops into the original form (same route as a pick)', async () => {
    const { harness } = renderBatchDialog()
    harness.fileBodies['/dropped/plan.md'] = utf8('plan')
    const dataTransfer = makeDropDataTransfer([{ name: 'plan.md', path: '/dropped/plan.md' }])

    // Hover feedback first.
    fireEvent.dragEnter(screen.getByTestId('pc-upload-dialog'), { dataTransfer })
    expect(screen.getByTestId('pc-upload-drop-overlay')).toBeTruthy()
    fireEvent.drop(screen.getByTestId('pc-upload-dialog'), { dataTransfer })
    expect(screen.queryByTestId('pc-upload-drop-overlay')).toBeNull()

    // The form ingested it like a native pick.
    const summary = await screen.findByTestId('pc-upload-file-summary')
    expect(summary).toBeTruthy()
    expect((screen.getByTestId('pc-upload-name') as HTMLInputElement).value).toBe('plan.md')
    expect(screen.queryByTestId('pc-batch-view')).toBeNull()
  })

  it('several plain files drop into the batch checklist (multi-pick route)', async () => {
    const { harness } = renderBatchDialog()
    harness.fileBodies['/dropped/one.md'] = utf8('1')
    harness.fileBodies['/dropped/two.md'] = utf8('2')
    const dataTransfer = makeDropDataTransfer([
      { name: 'one.md', path: '/dropped/one.md' },
      { name: 'two.md', path: '/dropped/two.md' },
    ])
    fireEvent.drop(screen.getByTestId('pc-upload-dialog'), { dataTransfer })

    await screen.findByTestId('pc-batch-view')
    expect(screen.getAllByTestId('pc-batch-entry')).toHaveLength(2)
    expect(screen.queryByTestId('pc-upload-file-summary')).toBeNull()
  })

  it('a dropped zip unpacks into the staging checklist', async () => {
    const { zipStages } = renderBatchDialog()
    const dataTransfer = makeDropDataTransfer([{ name: 'photos.zip', path: '/dropped/photos.zip' }])
    fireEvent.drop(screen.getByTestId('pc-upload-dialog'), { dataTransfer })

    await screen.findByTestId('pc-batch-view')
    expect(zipStages).toHaveLength(1)
    expect(zipStages[0]).toMatchObject({ zipPath: '/dropped/photos.zip' })
    expect(screen.getByTestId('pc-batch-entry')).toBeTruthy()
  })

  it('a dropped folder runs the folder scan (pcScanFolder)', async () => {
    const { folderScans } = renderBatchDialog()
    const dataTransfer = makeDropDataTransfer([{ name: 'results', isDirectory: true, path: '/dropped/results' }])
    fireEvent.drop(screen.getByTestId('pc-upload-dialog'), { dataTransfer })

    await screen.findByTestId('pc-batch-view')
    expect(folderScans).toHaveLength(1)
    expect(folderScans[0]).toMatchObject({ folderPath: '/dropped/results' })
  })

  it('a mixed folder+files drop is refused with clear copy instead of a partial scan', async () => {
    const { folderScans } = renderBatchDialog()
    const dataTransfer = makeDropDataTransfer([
      { name: 'results', isDirectory: true, path: '/dropped/results' },
      { name: 'loose.md', path: '/dropped/loose.md' },
    ])
    fireEvent.drop(screen.getByTestId('pc-upload-dialog'), { dataTransfer })

    const error = await screen.findByTestId('pc-upload-batch-error')
    expect(error.textContent.toLowerCase()).toContain('folder')
    expect(folderScans).toHaveLength(0)
    expect(screen.queryByTestId('pc-batch-view')).toBeNull()
  })

  it('without the batch capability a multi-file drop refuses instead of silently picking one', async () => {
    const harness = renderDialog()
    const dataTransfer = makeDropDataTransfer([
      { name: 'one.md', path: '/picked/one.md' },
      { name: 'two.md', path: '/picked/two.md' },
    ])
    fireEvent.drop(screen.getByTestId('pc-upload-dialog'), { dataTransfer })

    const error = await screen.findByTestId('pc-upload-batch-error')
    expect(error.textContent).toContain('one file')
    expect(screen.queryByTestId('pc-upload-file-summary')).toBeNull()
    expect(harness.submissions).toHaveLength(0)
  })
})
