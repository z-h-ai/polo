/**
 * D6 (POO-450 staging acceptance) — the project file tab's 「XX 正在编辑」
 * lease banner. The lease was ALWAYS visible to the renderer (pcGetAsset
 * includeEditLease rode the recheck since U12) but no component consumed the
 * held-by-other state — the banner UI did not exist. The chain under test:
 *
 * pcGetAsset.editLease (the recheck's read / the controller's mount read)
 *   → useEditLease state (the ONE lease state source, fed via
 *     noteObservedLease by the recheck channel)
 *   → onLeaseStateChange published up to ProjectFileTabContent
 *   → the top notice slot banner (heldByOther / heldByOtherGeneric, dismissible).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/ProjectFileTabContent.lease-banner.isolated.ts`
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
  Trans: ({ children }: any) => children ?? null,
}))
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))
mock.module('@polo-ai/ui', () => {
  const passthrough = (tag: string) => ({ children }: any) => (createElement as any)(tag, null, children ?? null)
  // POO-585 U10: the REAL viewer-chrome infra (pure react/react-dom) by file
  // path — the editor faces' graph name-imports its hooks; outside a tabbed
  // host they resolve null (the provider-null path this suite pins).
  const viewerChrome = require('../../../../../../../packages/ui/src/components/overlay/viewer-chrome.tsx')
  return {
    ...viewerChrome,
    CodeBlock: passthrough('pre'),
    FullscreenOverlayBaseHeader: passthrough('div'),
    // F1: FilePreviewPane lazily mounts the editing faces behind a
    // centred-Spinner Suspense — this suite stubs the surface.
    Spinner: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    ImagePreviewOverlay: passthrough('div'),
    JSONPreviewOverlay: passthrough('div'),
    PDFPreviewOverlay: passthrough('div'),
    Markdown: passthrough('div'),
    PdfPagedViewer: passthrough('div'),
    ViewerStateKeyProvider: passthrough('div'),
    legacyOfficeKind: () => false,
    applyChangeHighlights: () => {},
    clearChangeHighlights: () => {},
    ensureFileEditorHighlightStyles: () => {},
    findTextRange: () => null,
    revealTextRange: () => {},
    // POO-450 review R6: FilePreviewPane's lazy-face boundary reports through
    // lib/error-reporting, which imports these two chunk helpers from the same
    // barrel — link-time stubs only (no report fires in this suite).
    loadChunkWithFreshUrl: (loader: () => Promise<unknown>) => loader(),
    pickChunkExport: (module: Record<string, unknown>, name: string) => module[name],
    classifyFile: (filePath: string) => (/\.md$/i.test(filePath) ? { type: 'markdown', canPreview: true } : { type: null, canPreview: false }),
    usePlatform: () => ({ onOpenFileExternal: async () => {}, onRevealInFinder: async () => {} }),
    OfficePreview: passthrough('div'),
    OfficeTextVersion: passthrough('div'),
  }
})

/** The other user's live lease the asset read answers (null = nobody holds). */
let assetEditLease: Record<string, unknown> | null
let tabSeq = 0

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    readFile: async () => '# doc\n',
    readFileDataUrl: async () => 'data:',
    pcFetchProjectFile: async () => new Promise(() => { /* never settles — bound tabs show content immediately */ }),
    pcGetAsset: async (input: Record<string, unknown>) => {
      if (input.includeEditLease !== true) {
        // The tab's verdict read (no lease asked) — answer the lifecycle only.
        return { asset: { status: 'active', trashedAt: null, current: { version: 3 } } }
      }
      return {
        asset: {
          status: 'active',
          trashedAt: null,
          revision: 40,
          current: { version: 3, checksumSha256: 'a'.repeat(64) },
          ...(assetEditLease ? { editLease: assetEditLease } : {}),
        },
      }
    },
    pcListCapabilities: async () => ({ role: 'member', canShare: true }),
    browserArea: {
      openFile: async () => ({ status: 'opened' }),
      closeTab: async () => undefined,
    },
  },
})

const { render, cleanup, screen, fireEvent, act, waitFor } = await import('@testing-library/react')
const React = await import('react')
const { createElement } = React
const { Provider, createStore } = await import('jotai')
const { ProjectFileTabContent } = await import('../ProjectFileTabContent')
const { sessionMetaMapAtom } = await import('@/atoms/sessions')

const HOLDER_LEASE = {
  holderUserId: 'user-a',
  holderDisplayName: '验收企业账号',
  holderDeviceName: 'MacBook Pro',
  acquiredAt: '2026-12-22T04:20:00.000Z',
  expiresAt: '2099-01-01T00:00:00.000Z',
}

function boundTab(partial: Record<string, unknown> = {}): Record<string, unknown> {
  tabSeq += 1
  return {
    id: `pf-lease-tab-${tabSeq}`,
    kind: 'file-html',
    role: 'user',
    title: '需求说明.md',
    url: '/tmp/project-folder/需求说明.md',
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

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  assetEditLease = null
})

afterEach(() => {
  cleanup()
  return settle()
})

function renderTab(tab: Record<string, unknown>) {
  const store = createStore()
  store.set(sessionMetaMapAtom, new Map([['sess-1', { permissionMode: 'allow-all' } as never]]))
  const view = render(createElement(
    Provider as unknown as (props: Record<string, unknown>) => React.ReactElement,
    { store },
    createElement(ProjectFileTabContent as unknown as (props: Record<string, unknown>) => React.ReactElement, {
      tab: tab as never,
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
    }),
  ))
  return { view, store }
}

describe('D6: the project file tab renders the 「XX 正在编辑」 lease banner', () => {
  it('a held-by-other lease read (recheck channel) shows the banner with the holder name', async () => {
    assetEditLease = HOLDER_LEASE
    const { view } = renderTab(boundTab())
    const banner = await waitFor(() => view.getByTestId('browser-area-file-project-lease-banner'), { timeout: 5000 })
    expect(banner.textContent).toContain('fileEditor.lease.heldByOther')
    expect(banner.textContent).toContain('验收企业账号')
    // The viewer still mounted (the banner never blocks the tab).
    expect(view.getByTestId('browser-area-file-project-viewer')).toBeTruthy()
  })

  it('a lease with no holder name shows the generic copy', async () => {
    assetEditLease = { ...HOLDER_LEASE, holderDisplayName: null }
    const { view } = renderTab(boundTab())
    const banner = await waitFor(() => view.getByTestId('browser-area-file-project-lease-banner'), { timeout: 5000 })
    expect(banner.textContent).toContain('fileEditor.lease.heldByOtherGeneric')
  })

  it('no lease observed → no banner', async () => {
    assetEditLease = null
    const { view } = renderTab(boundTab())
    await act(async () => { await settle() })
    await act(async () => { await settle() })
    expect(view.queryByTestId('browser-area-file-project-lease-banner')).toBeNull()
    expect(view.getByTestId('browser-area-file-project-viewer')).toBeTruthy()
  })

  it('the banner dismisses (this tab only) and a NEW holder re-arms it', async () => {
    assetEditLease = HOLDER_LEASE
    const { view, store } = renderTab(boundTab())
    await waitFor(() => view.getByTestId('browser-area-file-project-lease-banner'), { timeout: 5000 })
    await act(async () => { fireEvent.click(screen.getByTestId('browser-area-file-project-lease-banner-dismiss')) })
    await settle()
    expect(view.queryByTestId('browser-area-file-project-lease-banner')).toBeNull()

    // A different holder observed later (a new recheck round rides a new tab
    // identity here; the dedup map is per tab id) → the dismissal re-arms.
    assetEditLease = { ...HOLDER_LEASE, holderDisplayName: '老王' }
    await act(async () => {
      view.rerender(createElement(
        Provider as unknown as (props: Record<string, unknown>) => React.ReactElement,
        { store },
        createElement(ProjectFileTabContent as unknown as (props: Record<string, unknown>) => React.ReactElement, {
          tab: boundTab() as never,
          sessionId: 'sess-1',
          workspaceId: 'ws-1',
        }),
      ) as unknown as React.ReactElement)
      await settle()
    })
    const reArmed = await waitFor(() => view.getByTestId('browser-area-file-project-lease-banner'), { timeout: 5000 })
    expect(reArmed.textContent).toContain('老王')
  })
})
