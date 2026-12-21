/**
 * POO-449 (U10) — the legacy Office tab face's choreography, isolated:
 *
 * - mount asks ONCE through the shared confirm dialog; CONFIRM → converting
 *   face → IPC → `ok` opens the PRODUCT as a new area tab and closes THIS
 *   tab — and only on a real `opened` result (a `fallback` never strands the
 *   user by closing the tab);
 * - CANCEL → stays on the explanation face, fires NO IPC, and the ask never
 *   auto-fires again; the face's convert button converts on explicit click;
 * - `unavailable` / `failed` answers show the status copy with 重试 + the OS
 *   exits (hidden when `osPath` is null — the unbound project tab case);
 * - the project variant's `resolveSourcePath` runs BEFORE the IPC and the
 *   IPC receives the fetched local copy.
 *
 * The confirm dialog is a controlled fake (the real one is Radix-heavy);
 * the tests drive its resolution directly.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/LegacyOfficeConvertFace.isolated.tsx`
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
mock.module('@polo-ai/ui', () => ({
  legacyOfficeKind: (path: string) => {
    const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
    return ext === 'doc' || ext === 'xls' || ext === 'ppt' ? ext : null
  },
  usePlatform: () => platformCalls,
}))

// The OS action recordings (FileOsActionButtons reads usePlatform from the
// mocked @polo-ai/ui).
const platformCalls: Record<string, unknown[][]> = { openFileExternal: [], revealInFinder: [] }

// A controlled confirm-dialog double: the test drives the resolution.
type AskResolution = (confirmed: boolean) => void
let askSpec: Record<string, unknown> | null = null
let askResolve: AskResolution | null = null
let askCount = 0
mock.module('@/components/ui/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    requestConfirm: (spec: Record<string, unknown>) => new Promise<boolean>((resolve) => {
      askCount += 1
      askSpec = spec
      askResolve = resolve as AskResolution
    }),
    cancel: () => {},
    confirmElement: null,
  }),
}))

const apiCalls: Record<string, unknown[][]> = { convertLegacyOffice: [], openFile: [], closeTab: [] }
let convertAnswer: unknown = { status: 'ok', path: '/converted/abc123-report.docx' }
let openFileAnswer: unknown = { status: 'opened', tabId: 'tab-2', area: {} }

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    convertLegacyOffice: async (...args: unknown[]) => { apiCalls.convertLegacyOffice.push(args); return convertAnswer },
    browserArea: {
      openFile: async (...args: unknown[]) => { apiCalls.openFile.push(args); return openFileAnswer },
      closeTab: async (...args: unknown[]) => { apiCalls.closeTab.push(args); return undefined },
    },
  },
})

const { render, cleanup, fireEvent, waitFor, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { LegacyOfficeConvertFace } = await import('../LegacyOfficeConvertFace')

function renderFace(props: Record<string, unknown> = {}) {
  return render(
    createElement(LegacyOfficeConvertFace as unknown as (props: Record<string, unknown>) => React.ReactElement, {
      path: '/tmp/sess/legacy-report.doc',
      sessionId: 'sess-1',
      closeTabId: 'tab-1',
      ...props,
    }),
  )
}

async function settleConfirm(confirmed: boolean) {
  // Flush the mount effect that fired the ask, then resolve it.
  await act(async () => { await Promise.resolve() })
  const resolve = askResolve!
  await act(async () => { resolve(confirmed) })
}

afterEach(() => {
  cleanup()
  askSpec = null
  askResolve = null
  askCount = 0
  convertAnswer = { status: 'ok', path: '/converted/abc123-report.docx' }
  openFileAnswer = { status: 'opened', tabId: 'tab-2', area: {} }
  for (const record of Object.values(apiCalls)) record.length = 0
  for (const record of Object.values(platformCalls)) record.length = 0
})

describe('POO-449 U10: confirm → convert → open new tab + close old', () => {
  it('asks once on mount, then opens the product and closes the tab on ok', async () => {
    const view = renderFace()
    await act(async () => { await Promise.resolve() })
    expect(askCount).toBe(1)
    expect(askSpec?.title).toBe('browserArea.file.legacy.askTitle')
    // The interpolated target in the body — the .doc → .docx promise.
    expect((askSpec?.description as string).length).toBeGreaterThan(0)

    await settleConfirm(true)
    // The converting face is transient; by the promise chain's end the ok
    // already drove the area calls.
    await waitFor(() => expect(apiCalls.openFile.length).toBe(1))
    expect(apiCalls.openFile[0]).toEqual([{ sessionId: 'sess-1', path: '/converted/abc123-report.docx' }])
    await waitFor(() => expect(apiCalls.closeTab.length).toBe(1))
    expect(apiCalls.closeTab[0]).toEqual([{ sessionId: 'sess-1', tabId: 'tab-1' }])
    expect(apiCalls.convertLegacyOffice[0]).toEqual(['/tmp/sess/legacy-report.doc'])
    view.unmount()
  })

  it('a fallback answer does NOT close the old tab', async () => {
    openFileAnswer = { status: 'fallback', path: '/converted/abc123-report.docx', reason: 'outside-scope', area: null }
    const view = renderFace()
    await settleConfirm(true)
    await waitFor(() => expect(apiCalls.openFile.length).toBe(1))
    await act(async () => { await Promise.resolve() })
    expect(apiCalls.closeTab.length).toBe(0)
    view.unmount()
  })
})

describe('POO-449 U10: cancel → explanation face, no IPC, no second ask', () => {
  it('cancel keeps the explanation face and fires nothing', async () => {
    const view = renderFace()
    await settleConfirm(false)
    expect(apiCalls.convertLegacyOffice.length).toBe(0)
    expect(apiCalls.openFile.length).toBe(0)
    expect(view.getByTestId('file-legacy-convert-face')).toBeTruthy()
    expect(view.getByTestId('file-legacy-convert-button')).toBeTruthy()

    // The ask does not auto-fire again on re-render.
    await act(async () => { await Promise.resolve() })
    expect(askCount).toBe(1)
    view.unmount()
  })

  it('the explanation face converts on the explicit button click', async () => {
    const view = renderFace()
    await settleConfirm(false)
    fireEvent.click(view.getByTestId('file-legacy-convert-button'))
    await waitFor(() => expect(apiCalls.convertLegacyOffice.length).toBe(1))
    await waitFor(() => expect(apiCalls.openFile.length).toBe(1))
    view.unmount()
  })
})

describe('POO-449 U10: unavailable / failed statuses', () => {
  it('unavailable shows its copy + retry + OS exits; retry succeeds', async () => {
    convertAnswer = { status: 'unavailable' }
    const view = renderFace({ testIdPrefix: 'browser-area-file-legacy' })
    await settleConfirm(true)
    await waitFor(() => expect(view.getByTestId('browser-area-file-legacy-unavailable')).toBeTruthy())
    // OS exits present (path is on disk): the FileOsActionButtons ids.
    expect(view.getByTestId('browser-area-file-legacy-open-default-app')).toBeTruthy()
    expect(view.getByTestId('browser-area-file-legacy-reveal')).toBeTruthy()

    // The user installs LibreOffice and retries — the next run succeeds.
    convertAnswer = { status: 'ok', path: '/converted/abc123-report.docx' }
    fireEvent.click(view.getByTestId('browser-area-file-legacy-retry'))
    await waitFor(() => expect(apiCalls.openFile.length).toBe(1))
    await waitFor(() => expect(apiCalls.closeTab.length).toBe(1))
    view.unmount()
  })

  it('failed shows its copy + retry, and osPath null hides the OS exits', async () => {
    convertAnswer = { status: 'failed' }
    const view = renderFace({ osPath: null })
    await settleConfirm(true)
    await waitFor(() => expect(view.getByTestId('browser-area-file-legacy-failed')).toBeTruthy())
    expect(view.queryByTestId('browser-area-file-legacy-open-default-app')).toBeNull()
    expect(view.queryByTestId('browser-area-file-legacy-reveal')).toBeNull()
    expect(view.getByTestId('browser-area-file-legacy-retry')).toBeTruthy()
    view.unmount()
  })
})

describe('POO-449 U10: the project variant (fetch-then-convert)', () => {
  it('resolves the local copy BEFORE the IPC and the IPC gets the copy path', async () => {
    const resolverCalls: number[] = []
    const view = renderFace({
      path: 'polo-ref://project/asset-1',
      sourceExt: 'xls',
      osPath: null,
      resolveSourcePath: async () => { resolverCalls.push(1); return '/fetched/legacy-sheet.xls' },
    })
    await settleConfirm(true)
    await waitFor(() => expect(apiCalls.convertLegacyOffice.length).toBe(1))
    expect(resolverCalls.length).toBe(1)
    expect(apiCalls.convertLegacyOffice[0]).toEqual(['/fetched/legacy-sheet.xls'])
    // The unbound project tab has no local file — no OS exits anywhere.
    expect(view.queryByTestId('browser-area-file-legacy-open-default-app')).toBeNull()
    view.unmount()
  })

  it('a resolver failure lands on the failed face with 重试', async () => {
    const view = renderFace({
      path: 'polo-ref://project/asset-1',
      sourceExt: 'doc',
      osPath: null,
      resolveSourcePath: async () => { throw new Error('fetch failed') },
    })
    await settleConfirm(true)
    await waitFor(() => expect(view.getByTestId('browser-area-file-legacy-failed')).toBeTruthy())
    expect(apiCalls.convertLegacyOffice.length).toBe(0)
    view.unmount()
  })
})
