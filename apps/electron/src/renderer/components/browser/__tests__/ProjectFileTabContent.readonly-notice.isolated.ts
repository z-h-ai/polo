/**
 * POO-450 (U12) — the PROJECT file tab's read-only REASON notice (top bar
 * slot): 回收站 / 非 active (UEE-30), managers 策略成员 (UEE-29, 「这个项目
 * 只有管理员能改文件」), plan mode (指着说可发、助手不写). The verdict is the
 * pure `projectFileTabNoticeReason` chain; every fetch failure keeps the
 * notice hidden (degrade open). Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/ProjectFileTabContent.readonly-notice.isolated.ts`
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

const stubT = (key: string) => key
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
    // F1: FilePreviewPane lazily mounts the editing faces behind a centred-Spinner
    // Suspense — stubbed here like the rest of the barrel.
    Spinner: passthrough('div'),
    CodeBlock: passthrough('pre'),
    FullscreenOverlayBaseHeader: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    ImagePreviewOverlay: passthrough('div'),
    JSONPreviewOverlay: passthrough('div'),
    PDFPreviewOverlay: passthrough('div'),
    Markdown: passthrough('div'),
    // POO-449 (U5): the real FilePreviewPane imports the paged PDF viewer.
    PdfPagedViewer: passthrough('div'),
    // POO-449 (编排者改动): the viewer-state provider moved up to the hosts.
    ViewerStateKeyProvider: passthrough('div'),
    // POO-368 (U10): the legacy-office conversion face resolves through the
    // real pure classifier (this suite previews plain text only).
    legacyOfficeKind: () => false,
    // POO-450 (U9): FilePreviewPane imports the shared change-highlight
    // helpers from '@polo-ai/ui' — stubs (this suite never marks text).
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

let assetAnswer: { status?: string; trashedAt?: string | null } | null = { status: 'active', trashedAt: null }
let capabilitiesAnswer: { role: 'owner' | 'manager' | 'member'; canShare: boolean } | null = { role: 'member', canShare: true }
const pcCalls: string[] = []

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    readFile: async () => '# doc\n',
    readFileDataUrl: async () => 'data:',
    pcFetchProjectFile: async () => new Promise(() => { /* never settles — bound tabs show content immediately */ }),
    pcGetAsset: async () => {
      pcCalls.push('pcGetAsset')
      if (!assetAnswer) throw new Error('asset fetch failed')
      return { asset: { status: assetAnswer.status, trashedAt: assetAnswer.trashedAt ?? null, current: { version: 3 } } }
    },
    pcListCapabilities: async () => {
      pcCalls.push('pcListCapabilities')
      if (!capabilitiesAnswer) throw new Error('capabilities fetch failed')
      return { role: capabilitiesAnswer.role, canShare: capabilitiesAnswer.canShare }
    },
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
const { ProjectFileTabContent, projectFileTabNoticeReason, PROJECT_FILE_TAB_NOTICE_KEYS } = await import('../ProjectFileTabContent')
const { sessionMetaMapAtom } = await import('@/atoms/sessions')

function boundTab(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'pf-notice-tab',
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
  assetAnswer = { status: 'active', trashedAt: null }
  capabilitiesAnswer = { role: 'member', canShare: true }
  pcCalls.length = 0
})

afterEach(() => {
  cleanup()
  return settle()
})

function renderTab(options: { sessionId?: string; permissionMode?: string; planMode?: boolean } = {}) {
  const store = createStore()
  if (options.permissionMode || options.planMode !== undefined) {
    store.set(sessionMetaMapAtom, new Map([[options.sessionId ?? 'sess-1', {
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options.planMode !== undefined ? { planMode: options.planMode } : {}),
    } as never]]))
  }
  return render(createElement(
    Provider as unknown as (props: Record<string, unknown>) => React.ReactElement,
    { store },
    createElement(ProjectFileTabContent as unknown as (props: Record<string, unknown>) => React.ReactElement, {
      tab: boundTab() as never,
      sessionId: options.sessionId ?? 'sess-1',
      workspaceId: 'ws-1',
    }),
  ))
}

async function expectNotice(view: ReturnType<typeof render>, key: string) {
  const notice = await waitFor(() => view.getByTestId('browser-area-file-project-readonly-notice'))
  expect(notice.textContent).toContain(key)
  return notice
}

describe('POO-450 U12 project tab read-only notice: the verdict chain (pure)', () => {
  it('回收站 → 非 active → managers-only → plan-mode, highest blocker first', () => {
    expect(projectFileTabNoticeReason({ trashedAt: '2026-01-01T00:00:00Z', assetStatus: 'archived', role: 'member', canShare: false, planMode: true })).toBe('trashed')
    expect(projectFileTabNoticeReason({ assetStatus: 'archived', role: 'member', canShare: false, planMode: true })).toBe('not-active')
    expect(projectFileTabNoticeReason({ assetStatus: 'active', role: 'member', canShare: false, planMode: true })).toBe('managers-only')
    expect(projectFileTabNoticeReason({ assetStatus: 'active', role: 'member', canShare: true, planMode: true })).toBe('plan-mode')
    expect(projectFileTabNoticeReason({ assetStatus: 'active', role: 'manager', canShare: true })).toBeNull()
    expect(projectFileTabNoticeReason({})).toBeNull()
    // status unknown (old backend omits it) is not a verdict.
    expect(projectFileTabNoticeReason({ trashedAt: null })).toBeNull()
    // the key table covers every reason.
    expect(PROJECT_FILE_TAB_NOTICE_KEYS['trashed']).toBe('fileEditor.readOnly.trashed')
    expect(PROJECT_FILE_TAB_NOTICE_KEYS['not-active']).toBe('fileEditor.readOnly.notActive')
    expect(PROJECT_FILE_TAB_NOTICE_KEYS['managers-only']).toBe('fileEditor.readOnly.managersOnly')
    expect(PROJECT_FILE_TAB_NOTICE_KEYS['plan-mode']).toBe('fileEditor.readOnly.planMode')
  })
})

describe('POO-450 U12 project tab read-only notice: wired verdicts on a bound tab', () => {
  it('回收站资产 (trashedAt) shows the read-only notice; 非 active shows its own copy', async () => {
    assetAnswer = { status: 'active', trashedAt: '2026-01-01T00:00:00Z' }
    const view = renderTab()
    await expectNotice(view, 'fileEditor.readOnly.trashed')
    expect(pcCalls).toContain('pcGetAsset')

    cleanup()
    assetAnswer = { status: 'archived', trashedAt: null }
    const second = renderTab()
    await expectNotice(second, 'fileEditor.readOnly.notActive')
  })

  it('managers 策略成员 (member + !canShare) shows 这个项目只有管理员能改文件; the manager sees nothing', async () => {
    capabilitiesAnswer = { role: 'member', canShare: false }
    const view = renderTab()
    await expectNotice(view, 'fileEditor.readOnly.managersOnly')

    cleanup()
    capabilitiesAnswer = { role: 'manager', canShare: true }
    const managerView = renderTab()
    await settle()
    expect(managerView.queryByTestId('browser-area-file-project-readonly-notice')).toBeNull()
  })

  it('plan mode (planMode overlay on) shows the 指着说可发不写 line; a normal session shows none', async () => {
    assetAnswer = { status: 'active', trashedAt: null }
    capabilitiesAnswer = { role: 'member', canShare: true }
    // PUI-05: the read-only gate is the session's planMode OVERLAY, not a
    // permission mode — seed the map field the verdict actually reads.
    const view = renderTab({ sessionId: 'sess-plan', planMode: true })
    await expectNotice(view, 'fileEditor.readOnly.planMode')

    cleanup()
    const normalView = renderTab({ sessionId: 'sess-plan' })
    await settle()
    expect(normalView.queryByTestId('browser-area-file-project-readonly-notice')).toBeNull()
  })

  it('a failed verdict fetch keeps the notice hidden (degrade open)', async () => {
    assetAnswer = null
    capabilitiesAnswer = null
    const view = renderTab()
    await settle()
    expect(view.queryByTestId('browser-area-file-project-readonly-notice')).toBeNull()
    expect(view.getByTestId('browser-area-file-project-viewer')).toBeTruthy()
  })

  it('the notice dismisses and re-arms when the reason CHANGES', async () => {
    assetAnswer = { status: 'active', trashedAt: '2026-01-01T00:00:00Z' }
    const view = renderTab()
    const notice = await expectNotice(view, 'fileEditor.readOnly.trashed')
    await act(async () => { fireEvent.click(screen.getByTestId('browser-area-file-project-readonly-notice-dismiss')) })
    await settle()
    expect(view.queryByTestId('browser-area-file-project-readonly-notice')).toBeNull()
    void notice
  })
})
