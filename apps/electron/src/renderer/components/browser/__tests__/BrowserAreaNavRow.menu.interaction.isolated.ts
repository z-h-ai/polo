/**
 * POO-304 (D11 / FP-22) — the file tab's 「⋯」 menu opened with REAL pointer
 * events, plus the recomposed menu ORDER:
 *
 * - FP-22 现状缺陷修复: the trigger button used to stopPropagation() its
 *   clicks, so a real mouse click NEVER opened the menu (keyboard only).
 *   This suite drives pointer down/up + click through the DOM — the exact
 *   path a user's mouse takes — and asserts the menu OPENS.
 * - FP-22 菜单组成 (界面题 7): a BOUND project file shows 「在文件页中显示」
 *   first, then 「用默认应用打开」「在 Finder 中显示」「复制路径」; a local
 *   file shows the OS trio; an UNBOUND project file shows only the files-page
 *   jump (no local copy yet); a fact entry shows only 「在事实页打开」; a
 *   missing tab keeps the copy button and a 「复制路径」-only ⋯ (U2 review
 *   P2-UI, 定案 final-q4-a). The jump item dispatches
 *   `openFile({ sessionId, ref, reveal: true })`.
 *
 * Real SimpleDropdown/BrowserControls implementations (loaded by file path —
 * the barrel's pdfjs worker import is bun-incompatible); i18n stubbed to the
 * raw keys so the order assertions read the i18nKey list directly.
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/BrowserAreaNavRow.menu.interaction.isolated.ts`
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

HTMLElement.prototype.scrollIntoView ??= () => {}
if (typeof (globalThis as any).ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

const stubT = (key: string, opts?: Record<string, unknown>) => (opts ? `${key} ${JSON.stringify(opts)}` : key)

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))

mock.module('sonner', () => ({
  toast: { success: () => {}, error: () => {}, warning: () => {}, info: () => {} },
}))

// The controller bridge import drags the AssetUploadDialog chain (workbench
// style + ThemeContext's Vite-only import.meta.glob) — the same stub the
// project-context dialog tests install before importing.
mock.module('@/lib/client-workbench-style', () => ({
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))

// The REAL SimpleDropdown (the menu mechanics under test) + the REAL
// BrowserControls; the barrel's preview overlays are omitted — the nav row
// only needs these exports. POO-323: the row-end copy / ⋯ buttons are
// HeaderIconButtons now, and HeaderIconButton imports the Tooltip trio from
// the same barrel — passthrough stubs keep the named imports resolvable
// (tooltip content is decorative here).
mock.module('@polo-ai/ui', () => {
  const uiRoot = new URL('../../../../../../../packages/ui/src/components/ui/', import.meta.url).pathname
  const { BrowserControls } = require(`${uiRoot}BrowserControls.tsx`)
  const { SimpleDropdown, SimpleDropdownItem } = require(`${uiRoot}SimpleDropdown.tsx`)
  // POO-585 U10: the nav row's file row consumes the viewer chrome infra —
  // the REAL registry/portal module by file path (pure react/react-dom).
  const viewerChrome = require(`${new URL('../../../../../../../packages/ui/src/components/overlay/', import.meta.url).pathname}viewer-chrome.tsx`)
  const { createElement } = require('react')
  const Tooltip = ({ children }: any) => children ?? null
  const TooltipTrigger = ({ children }: any) => children ?? null
  const TooltipContent = ({ children }: any) => createElement('div', null, children ?? null)
  const usePlatform = () => ({ onOpenFileExternal: () => {}, onRevealInFinder: () => {} })
  return {
    BrowserControls,
    SimpleDropdown,
    SimpleDropdownItem,
    ...viewerChrome,
    Tooltip,
    TooltipTrigger,
    TooltipContent,
    usePlatform,
  }
})

const areaCalls: Record<string, unknown[][]> = {}
function capture(name: string) {
  return async (...args: unknown[]) => {
    ;(areaCalls[name] ??= []).push(args)
    return undefined
  }
}

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    browserArea: {
      openFile: capture('openFile'),
      openUrl: capture('openUrl'),
      closeTab: capture('closeTab'),
      activateTab: capture('activateTab'),
      list: async () => [],
    },
    browserPane: {},
  },
})

const { cleanup, fireEvent, render, screen, waitFor, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { Provider, createStore } = await import('jotai')
const { BrowserAreaNavRow } = await import('../BrowserAreaNavRow')
const { setSaveToProjectBridge } = await import('../../project-context/useProjectFileUpload')
const { BrowserAreaChrome } = await import('../BrowserAreaChrome')
const { BROWSER_AREA_ROW_BASE_CLASSNAME, BROWSER_AREA_TRAILING_ICON_CLASSNAME } = await import('../browser-area-row-geometry')

const SESSION = 'sess-menu'
const FILE_MANAGER = 'Finder' // getFileManagerName() on the darwin test host

function tabFixture(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'tab-1',
    kind: 'file-html',
    role: 'user',
    title: '文件.md',
    url: '/tmp/sess/文件.md',
    ...partial,
  }
}

let lastRowStore: { get: (atom: unknown) => unknown; set: (atom: unknown, value: unknown) => void } | null = null

function renderRow(tab: Record<string, unknown> | null, extraProps: Record<string, unknown> = {}) {
  const store = createStore()
  lastRowStore = store as unknown as { get: (atom: unknown) => unknown; set: (atom: unknown, value: unknown) => void }
  return render(createElement(
    Provider as unknown as (props: Record<string, unknown>) => React.ReactElement,
    { store },
    createElement(BrowserAreaNavRow as unknown as (props: Record<string, unknown>) => React.ReactElement, {
      tab: tab as never,
      sessionId: SESSION,
      ...extraProps,
    }),
  ))
}

/** Canvas tab fixture shared by the ⋯ menu tests. */
function canvasTabFixture(): Record<string, unknown> {
  return {
    id: `canvas:${SESSION}:app-1`,
    kind: 'canvas',
    role: 'user',
    title: 'Weather Card',
    url: '',
    app: { appId: 'app-1', title: 'Weather Card', indexPath: '/x/index.html', version: 2 },
  }
}

/**
 * The REAL chrome composition (BrowserAreaTabStrip + BrowserAreaNavRow) both
 * hosts render — the sidebar passes every app handler, the U6 standalone
 * window (browser-area.tsx) passes NONE of the three and Chrome always
 * derives `onBackToChat` from the required `onCloseTab`.
 */
function renderChrome(extraProps: Record<string, unknown> = {}) {
  const store = createStore()
  const tab = canvasTabFixture()
  return render(createElement(
    Provider as unknown as (props: Record<string, unknown>) => React.ReactElement,
    { store },
    createElement(BrowserAreaChrome as unknown as (props: Record<string, unknown>) => React.ReactElement, {
      host: 'sidebar',
      sessionId: SESSION,
      areaKey: `ws:${SESSION}`,
      tabs: [tab as never],
      activeTabId: tab.id,
      activeTab: tab as never,
      onActivateTab: () => {},
      onCloseTab: () => {},
      onOpenNewTab: () => {},
      onPopOut: () => {},
      onCollapse: () => {},
      onMoveTab: () => {},
      onTakeOver: () => {},
      onHandBack: () => {},
      onStopAgent: () => {},
      ...extraProps,
    }),
  ))
}

/** Open the canvas ⋯ menu with a real pointer click on its trigger. */
async function openCanvasMenuWithPointerClick(view: ReturnType<typeof render>) {
  const trigger = view.getByTestId('browser-area-canvas-menu')
  await act(async () => {
    fireEvent.pointerDown(trigger, { button: 0, pointerId: 1 })
    fireEvent.pointerUp(trigger, { button: 0, pointerId: 1 })
    fireEvent.click(trigger)
  })
}

/** A REAL pointer open: pointer down → pointer up → click (the mouse path). */
async function openMenuWithPointerClick(view: ReturnType<typeof render>) {
  const trigger = view.getByTestId('browser-area-file-menu')
  await act(async () => {
    fireEvent.pointerDown(trigger, { button: 0, pointerId: 1 })
    fireEvent.pointerUp(trigger, { button: 0, pointerId: 1 })
    fireEvent.click(trigger)
  })
}

/** The expected label of one menu item under the key-stubbing t(). */
function label(key: string, opts?: Record<string, unknown>): string {
  return stubT(key, opts)
}

/** The open menu's item labels, in DOM order (the FP-22 order contract). */
function openMenuLabels(): string[] {
  return Array.from(document.querySelectorAll('[data-simple-dropdown-item="true"]'))
    .map((item) => (item as HTMLElement).textContent ?? '')
    .filter((text) => text.length > 0)
}

/** The open menu's group separators (POO-585 plan §1-⑩: one between consecutive groups). */
function openMenuSeparatorCount(): number {
  return document.querySelectorAll('[role="separator"]').length
}

afterEach(() => {
  cleanup()
  areaCalls.openFile = []
  setSaveToProjectBridge(null)
})

describe('POO-304 FP-22: the 「⋯」 menu opens with REAL mouse events and keeps the composed order', () => {
  it('a BOUND project file: the OS trio (①), then 在文件页中显示 (②) — POO-585 grouped order (4 items)', async () => {
    const view = renderRow(tabFixture({
      url: '/Users/me/Polo/项目文件/space/需求说明.md',
      file: { state: 'project', assetId: 'as-1', version: 3, refVersion: 1 },
    }))
    // The source label shows 「项目资料库 · v3」 (stubbed key + interpolation),
    // NEVER the cache path; the standalone copy button is GONE (POO-585 plan
    // §2.2 — the path copy lives in the ⋯ menu and the tab context menu).
    const address = view.getByTestId('browser-area-address-readonly')
    expect(address.textContent).toContain('browserArea.file.projectAddress')
    expect(address.textContent).toContain('"version":3')
    expect(address.textContent).not.toContain('/Users/me/Polo')
    expect(view.queryByTestId('browser-area-file-copy')).toBeNull()
    // Q1-A (U2 review P3): the hover title must not leak the cache path
    // either — a bound project tab carries NO title attribute at all.
    const labeled = address.querySelector('[title]')
    if (labeled) expect(labeled.getAttribute('title')).not.toContain('/Users/me/Polo')
    expect(address.querySelector('span[title="/Users/me/Polo/项目文件/space/需求说明.md"]')).toBeNull()

    await openMenuWithPointerClick(view)
    await waitFor(() => expect(openMenuLabels()).toHaveLength(4))
    expect(openMenuLabels()).toEqual([
      label('browserArea.file.openWithDefaultApp'),
      label('browserArea.file.revealInFolder', { fileManager: FILE_MANAGER }),
      label('browserArea.file.copyPath'),
      label('browserArea.file.showInFilesPage'),
    ])
    // ONE separator — the ①/② group boundary.
    expect(openMenuSeparatorCount()).toBe(1)
  })

  it('the files-page jump dispatches openFile with the ref + reveal:true (D11)', async () => {
    const view = renderRow(tabFixture({
      url: '/Users/me/Polo/项目文件/space/需求说明.md',
      file: { state: 'project', assetId: 'as-2', version: 3, refVersion: 1 },
    }))
    await openMenuWithPointerClick(view)
    const item = await waitFor(() => screen.getByText(label('browserArea.file.showInFilesPage')))
    await act(async () => { fireEvent.click(item) })
    await waitFor(() => expect(areaCalls.openFile).toHaveLength(1))
    expect(areaCalls.openFile?.[0]?.[0]).toEqual({
      sessionId: SESSION,
      ref: { type: 'project-file', id: 'as-2' },
      reveal: true,
    })
  })

  it('a LOCAL file: the OS trio (①) then 历史版本 (③, POO-585 grouped order — the bridge-less ② upload slot leaves no doubled separator)', async () => {
    const view = renderRow(tabFixture({ url: '/tmp/sess/notes.txt' }))
    await openMenuWithPointerClick(view)
    await waitFor(() => expect(openMenuLabels()).toHaveLength(4))
    expect(openMenuLabels()).toEqual([
      label('browserArea.file.openWithDefaultApp'),
      label('browserArea.file.revealInFolder', { fileManager: FILE_MANAGER }),
      label('browserArea.file.copyPath'),
      label('fileEditor.history.title'),
    ])
    // Two groups in the DOM (the upload group is filtered out without a live
    // bridge) — exactly ONE separator.
    expect(openMenuSeparatorCount()).toBe(1)
    // The item flips the per-tab history-panel atom (the content slot owns the
    // panel itself); a PROJECT tab never gains the item (裁决 3).
    const { fileTabHistoryPanelAtomFamily } = await import('@/atoms/file-tab')
    expect(lastRowStore?.get(fileTabHistoryPanelAtomFamily('tab-1'))).toBe(false)
    await act(async () => { fireEvent.click(screen.getByText(label('fileEditor.history.title'))) })
    expect(lastRowStore?.get(fileTabHistoryPanelAtomFamily('tab-1'))).toBe(true)
  })

  it('an UNBOUND project file: only 在文件页中显示 (no local copy to act on yet)', async () => {
    const view = renderRow(tabFixture({
      url: 'polo-ref://project/as-3',
      file: { state: 'project', assetId: 'as-3', version: null, refVersion: null },
    }))
    // No copy button while the local copy is absent.
    expect(view.queryByLabelText('browserArea.file.copyPath')).toBeNull()
    await openMenuWithPointerClick(view)
    await waitFor(() => expect(openMenuLabels()).toHaveLength(1))
    expect(openMenuLabels()).toEqual([label('browserArea.file.showInFilesPage')])
  })

  it('a FACT ENTRY: only 查看这条事实 (POO-328 D11 rename), NO address text and NO copy button (定案)', async () => {
    const view = renderRow(tabFixture({
      title: '排期约定',
      url: 'polo-ref://entry/en-1',
      file: { state: 'entry', entryId: 'en-1', version: 2 },
    }))
    const address = view.getByTestId('browser-area-address-readonly')
    expect(address.textContent).not.toContain('polo-ref://')
    expect(address.textContent.trim()).toBe('')
    expect(view.queryByLabelText('browserArea.file.copyPath')).toBeNull()

    await openMenuWithPointerClick(view)
    await waitFor(() => expect(openMenuLabels()).toEqual([label('browserArea.file.viewFactEntry')]))
  })

  it('a MISSING tab keeps the ⋯ (复制路径 only — 定案 final-q4-a; the standalone copy button is gone with POO-585)', async () => {
    const view = renderRow(tabFixture({
      url: '/tmp/sess/gone.md',
      file: { state: 'missing', requestedPath: '/tmp/sess/gone.md', candidates: [], sessionDir: '/tmp/sess' },
    }))
    // The source label shows the clicked path's FOLDER (§2.2 face); the copy
    // lives in the ⋯ menu.
    expect(view.getByTestId('browser-area-address-readonly').textContent).toBe('sess')
    expect(view.queryByTestId('browser-area-file-copy')).toBeNull()
    await openMenuWithPointerClick(view)
    await waitFor(() => expect(openMenuLabels()).toEqual([label('browserArea.file.copyPath')]))
    expect(openMenuSeparatorCount()).toBe(0)
  })

  it('a fact entry renders a BORDERLESS address row (定案 final-q6-a), menu only', async () => {
    const view = renderRow(tabFixture({
      title: '排期约定',
      url: 'polo-ref://entry/en-1',
      file: { state: 'entry', entryId: 'en-1', version: 2 },
    }))
    const address = view.getByTestId('browser-area-address-readonly')
    expect(address.textContent).not.toContain('polo-ref://')
    expect(address.textContent.trim()).toBe('')
    // No bordered empty box — the 定案 is a plain row with the ⋯ at the end.
    expect(address.className).not.toContain('border')
    expect(view.queryByLabelText('browserArea.file.copyPath')).toBeNull()
    await openMenuWithPointerClick(view)
    await waitFor(() => expect(openMenuLabels()).toEqual([label('browserArea.file.viewFactEntry')]))
  })

  it('the app tab ⋯ menu (POO-341): FOUR items on the REAL sidebar chrome, identified BY TEST ID, opening with a real pointer click', async () => {
    const calls: string[] = []
    // The sidebar composition: RightSidebarPane wires all four handlers into
    // BrowserAreaChrome.
    const view = renderChrome({
      onRefreshCanvas: () => { calls.push('refresh') },
      onPinCanvas: () => { calls.push('pin') },
      onSaveCanvasToSpace: () => { calls.push('save-space') },
      onCloseTab: () => { calls.push('back-to-chat') },
    })
    const trigger = view.getByTestId('browser-area-canvas-menu')
    // The app tab ⋯ is the nav row's trailing icon — same geometry.
    expect(trigger.className).toContain(BROWSER_AREA_TRAILING_ICON_CLASSNAME)
    await openCanvasMenuWithPointerClick(view)

    // Exactly FOUR items, identified by their test ids — the save items'
    // LABEL TEXT is deliberately not asserted (a sibling card renames the
    // two save labels; the ids are the contract).
    const ids = [
      'browser-area-canvas-menu-refresh',
      'browser-area-canvas-menu-save-device',
      'browser-area-canvas-menu-save-space',
      'browser-area-canvas-menu-back-to-chat',
    ]
    await waitFor(() => {
      for (const id of ids) expect(document.querySelector(`[data-testid="${id}"]`)).toBeTruthy()
    })
    // DOM order matches Spec Q4: refresh, save-device, save-space, back-to-chat.
    const order = Array.from(document.querySelectorAll('[data-simple-dropdown-item="true"]'))
      .map((item) => item.querySelector('[data-testid^="browser-area-canvas-menu-"]')?.getAttribute('data-testid'))
    expect(order).toEqual(ids)

    // Each item fires its own handler (the label span's click bubbles to the
    // SimpleDropdownItem button). 「回到对话中显示」 closes the tab through
    // Chrome's onCloseTab-derived handler.
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="browser-area-canvas-menu-refresh"]')!) })
    await openCanvasMenuWithPointerClick(view)
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="browser-area-canvas-menu-save-device"]')!) })
    await openCanvasMenuWithPointerClick(view)
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="browser-area-canvas-menu-save-space"]')!) })
    await openCanvasMenuWithPointerClick(view)
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="browser-area-canvas-menu-back-to-chat"]')!) })
    expect(calls).toEqual(['refresh', 'pin', 'save-space', 'back-to-chat'])
  })

  it('the U6 standalone-window chrome (no app handlers wired) offers ONLY 回到对话中显示', async () => {
    const closeCalls: unknown[] = []
    // browser-area.tsx passes no onPinCanvas / onRefreshCanvas /
    // onSaveCanvasToSpace; Chrome always derives onBackToChat from the
    // required onCloseTab, so the menu cannot die entirely — the three dead
    // entries must simply stay out of the DOM.
    const view = renderChrome({
      onCloseTab: () => { closeCalls.push('closed') },
    })
    await openCanvasMenuWithPointerClick(view)
    await waitFor(() => expect(document.querySelector('[data-testid="browser-area-canvas-menu-back-to-chat"]')).toBeTruthy())
    expect(document.querySelector('[data-testid="browser-area-canvas-menu-refresh"]')).toBeNull()
    expect(document.querySelector('[data-testid="browser-area-canvas-menu-save-device"]')).toBeNull()
    expect(document.querySelector('[data-testid="browser-area-canvas-menu-save-space"]')).toBeNull()
    // The surviving item still reaches Chrome's onCloseTab (the ✕ close path).
    await act(async () => { fireEvent.click(document.querySelector('[data-testid="browser-area-canvas-menu-back-to-chat"]')!) })
    expect(closeCalls).toEqual(['closed'])
  })

  it('the app tab ⋯ menu STAYS HIDDEN when the host passes no app handlers (the U6 carrier host)', () => {
    const view = renderRow({
      id: 'canvas:sess-menu:app-1',
      kind: 'canvas',
      role: 'user',
      title: 'Weather Card',
      url: '',
      app: { appId: 'app-1', title: 'Weather Card', indexPath: '/x/index.html', version: 2 },
    })
    expect(view.queryByTestId('browser-area-canvas-menu')).toBeNull()
  })
})

describe('POO-585 plan §2.2: the file row is [来源灰字 flex-1] [控件出口] [⋯] — the bordered box and the standalone copy button are gone', () => {
  it('the ⋯ stays the LAST row child in the trailing-icon geometry; no browser-area-file-copy anywhere', () => {
    const view = renderRow(tabFixture({
      url: '/Users/me/Polo/项目文件/space/需求说明.md',
      file: { state: 'project', assetId: 'as-9', version: 3, refVersion: 1 },
    }))
    const row = view.getByTestId('browser-area-nav-row')
    const address = view.getByTestId('browser-area-address-readonly')
    const menuTrigger = view.getByTestId('browser-area-file-menu')

    // One of the plan's three planned testid disappearances:
    expect(document.querySelectorAll('[data-testid="browser-area-file-copy"]').length).toBe(0)
    // The source label is a DIRECT row child (flex-1 truncate), the ⋯ wrapper
    // the LAST one (SimpleDropdown wraps its trigger in ONE toggle div).
    expect(address.parentElement).toBe(row)
    expect(address.className).toContain('flex-1')
    expect(address.className).toContain('truncate')
    expect(address.className).not.toContain('border')
    const menuWrapper = menuTrigger.parentElement!
    expect(menuWrapper.parentElement).toBe(row)
    expect(row.lastElementChild).toBe(menuWrapper)

    // The row container carries the shared row base, and the ⋯ keeps the
    // shared trailing-icon geometry — compared against the IMPORTED constants
    // (browser-area-row-geometry), so a one-sided geometry change goes red on
    // either row.
    expect(row.className).toContain(BROWSER_AREA_ROW_BASE_CLASSNAME)
    expect(menuTrigger.className).toContain(BROWSER_AREA_TRAILING_ICON_CLASSNAME)
    expect(menuTrigger.className).toContain('shrink-0')
  })

  it('the ⋯ menu\'s 复制路径 still writes the decoded path to the clipboard + toast', async () => {
    const written: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { written.push(text) } },
    })
    const view = renderRow(tabFixture({ url: 'polo-file://local/tmp/sess/notes.txt' }))
    await openMenuWithPointerClick(view)
    await waitFor(() => expect(openMenuLabels()).toContain(label('browserArea.file.copyPath')))
    await act(async () => { fireEvent.click(screen.getByText(label('browserArea.file.copyPath'))) })
    await Promise.resolve()
    // The DECODED path, not the polo-file URL shape.
    expect(written).toEqual(['/tmp/sess/notes.txt'])
  })
})

// ============================================================================
// POO-367 unit 2/3 (Q3-B): 「上传到项目文件」 as the ⋯ menu's FIRST item on
// local file tabs, delivered through the chat host's controller bridge.
// The bridge is published only while a PROJECT-scoped ChatPage is live, so a
// menu without it keeps the plain OS trio (the cases above run bridge-less
// and must stay exactly that).
// ============================================================================

import type { SaveToProjectBridge } from '../../project-context/useProjectFileUpload'

function fakeBridge(overrides: Partial<Record<'statusOf', unknown>> = {}, uploads?: string[]): SaveToProjectBridge {
  return {
    uploadFile: async (filePath: string) => {
      uploads?.push(filePath)
      return { status: 'uploaded', asset: { id: 'up-1' } as never, mode: 'create' }
    },
    statusOf: (overrides.statusOf as SaveToProjectBridge['statusOf']) ?? (() => null),
    subscribe: () => () => {},
    getVersion: () => 1,
  }
}

describe('POO-367 Q3-B: the ⋯ menu upload item rides the controller bridge', () => {
  it('a LOCAL file menu gains 上传到项目文件 in group ② (POO-585 grouped order) and uploads the decoded path on click', async () => {
    const uploads: string[] = []
    setSaveToProjectBridge(fakeBridge({}, uploads))
    const view = renderRow(tabFixture({ url: '/tmp/sess/notes.txt' }))
    await openMenuWithPointerClick(view)
    // POO-585 (plan §1-⑩): ① open/OS → ② project (the upload slot) → ③
    // history — the upload item is no longer FIRST (it was POO-367's original
    // placement; the grouped order is the acceptance now).
    await waitFor(() => expect(openMenuLabels()).toHaveLength(5))
    expect(openMenuLabels()).toEqual([
      label('browserArea.file.openWithDefaultApp'),
      label('browserArea.file.revealInFolder', { fileManager: FILE_MANAGER }),
      label('browserArea.file.copyPath'),
      label('projectContext.saveToProject.entryMenu'),
      label('fileEditor.history.title'),
    ])
    expect(openMenuSeparatorCount()).toBe(2)
    await act(async () => {
      fireEvent.click(screen.getByTestId('browser-area-file-menu-upload-to-project'))
    })
    await waitFor(() => expect(uploads).toEqual(['/tmp/sess/notes.txt']))
  })

  it('a PROJECT file tab never shows the upload item, even with a live bridge (OS trio ① → files-page jump ②)', async () => {
    setSaveToProjectBridge(fakeBridge())
    const view = renderRow(tabFixture({
      url: '/Users/me/Polo/项目文件/space/需求说明.md',
      file: { state: 'project', assetId: 'as-1', version: 3, refVersion: 1 },
    }))
    await openMenuWithPointerClick(view)
    // POO-450 (裁决 3): project tabs also never gain 历史版本 — no local history.
    await waitFor(() => expect(openMenuLabels()).toHaveLength(4))
    expect(openMenuLabels()).toEqual([
      label('browserArea.file.openWithDefaultApp'),
      label('browserArea.file.revealInFolder', { fileManager: FILE_MANAGER }),
      label('browserArea.file.copyPath'),
      label('browserArea.file.showInFilesPage'),
    ])
    expect(openMenuLabels()).not.toContain(label('fileEditor.history.title'))
  })

  it('uploading locks the item: spinner face and the click is a guarded no-op', async () => {
    const uploads: string[] = []
    setSaveToProjectBridge(fakeBridge({
      statusOf: () => ({ phase: 'uploading', name: 'notes.txt', assetId: null, mode: null }),
    }, uploads))
    const view = renderRow(tabFixture({ url: '/tmp/sess/notes.txt' }))
    await openMenuWithPointerClick(view)
    await waitFor(() => expect(openMenuLabels()).toHaveLength(5))
    const item = screen.getByTestId('browser-area-file-menu-upload-to-project')
    // The spinner replaces the upload glyph while the file is in flight…
    expect(item.querySelector('.animate-spin')).not.toBeNull()
    await act(async () => { fireEvent.click(item) })
    // …and the re-click is swallowed by the controller-facing guard (PFU-07
    // 防重复; fireEvent bypasses the CSS pointer-events dimming on purpose).
    expect(uploads).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// POO-585 U10 — the second-row integration on the nav row: the controls
// OUTLET (registry-scoped), the history-panel hide, and the viewers'
// published 「⋯」 actions (whole-table replace by id) appended at the END of
// the last group; a published run() executes and closes the menu.
// ---------------------------------------------------------------------------

const { createViewerChromeRegistry } = await import('@polo-ai/ui')
const { fileTabHistoryPanelAtomFamily } = await import('@/atoms/file-tab')

describe('POO-585 U10: the row-2 controls outlet + the published ⋯ actions', () => {
  it('with a registry the outlet renders into the file row; without one it does not (非页签宿主退化)', () => {
    const registry = createViewerChromeRegistry()
    const withRegistry = renderRow(tabFixture({ url: '/tmp/sess/notes.txt' }), { viewerChrome: registry })
    const outlet = withRegistry.getByTestId('browser-area-row2-controls')
    // The outlet sits BETWEEN the source label and the ⋯ (§2.2 order).
    const address = withRegistry.getByTestId('browser-area-address-readonly')
    expect(outlet.nextElementSibling).toBe(withRegistry.getByTestId('browser-area-file-menu').parentElement)
    expect(address.nextElementSibling).toBe(outlet)
    // Each renderRow mounts into the SHARED document — drop it before the
    // next render so the testid queries below stay scoped to one row.
    cleanup()

    const withoutRegistry = renderRow(tabFixture({ url: '/tmp/sess/notes.txt' }))
    expect(withoutRegistry.queryByTestId('browser-area-row2-controls')).toBeNull()
  })

  it('a viewer\'s published actions append at the END of the LAST group; run() executes and closes the menu', async () => {
    const registry = createViewerChromeRegistry()
    const runs: string[] = []
    const view = renderRow(tabFixture({ url: 'polo-file://local/tmp/a.html' }), { viewerChrome: registry })
    // The publish is a whole-table replace by id — what a U8/U9 viewer's
    // useViewerChromeMenuActions does on mount.
    await act(async () => {
      registry.publishMenuActions([
        { id: 'copy-all', i18nKey: 'browserArea.file.copyAll', icon: 'copy', run: () => { runs.push('copy-all') } },
      ])
    })
    await openMenuWithPointerClick(view)
    // Bridge-less: the upload group is filtered out — two groups, ONE
    // separator, and the published 「全部复制」 rides after 查看源码.
    await waitFor(() => {
      expect(openMenuLabels()).toEqual([
        label('browserArea.file.openWithDefaultApp'),
        label('browserArea.file.revealInFolder', { fileManager: FILE_MANAGER }),
        label('browserArea.file.copyPath'),
        label('fileEditor.history.title'),
        label('browserPane.sidebar.viewSource'),
        label('browserArea.file.copyAll'),
      ])
    })
    expect(openMenuSeparatorCount()).toBe(1)
    // The published item is the LAST menu entry (after 查看源码).
    const labels = Array.from(document.querySelectorAll('[data-simple-dropdown-item="true"]'))
    const last = labels[labels.length - 1]
    expect(last.querySelector('[data-testid="code-preview-copy"]')).toBeTruthy()
    // Click → the run closure fires AND the menu closes (aria-expanded false).
    const trigger = view.getByTestId('browser-area-file-menu')
    await act(async () => { fireEvent.click(last) })
    expect(runs).toEqual(['copy-all'])
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('an UNPUBLISH (whole-table replace with []) removes the actions again — even while the menu is open', async () => {
    const registry = createViewerChromeRegistry()
    const view = renderRow(tabFixture({ url: '/tmp/sess/notes.txt' }), { viewerChrome: registry })
    await act(async () => {
      registry.publishMenuActions([{ id: 'copy-all', i18nKey: 'browserArea.file.copyAll', icon: 'copy', run: () => {} }])
    })
    await openMenuWithPointerClick(view)
    await waitFor(() => expect(document.querySelector('[data-testid="code-preview-copy"]')).toBeTruthy())
    // The viewer unmounts (or republishes): the registry's whole-table
    // replace with [] clears the entry from the OPEN menu live.
    await act(async () => { registry.publishMenuActions([]) })
    expect(document.querySelector('[data-testid="code-preview-copy"]')).toBeNull()
    expect(openMenuLabels()).not.toContain(label('browserArea.file.copyAll'))
  })

  it('the history-versions panel open hides the outlet but keeps the source label and the ⋯ (plan §1-⑫)', async () => {
    const registry = createViewerChromeRegistry()
    const view = renderRow(tabFixture({ url: '/tmp/sess/notes.txt' }), { viewerChrome: registry })
    expect(view.getByTestId('browser-area-row2-controls')).toBeTruthy()
    await act(async () => {
      lastRowStore?.set(fileTabHistoryPanelAtomFamily('tab-1'), true)
    })
    // The outlet is gone; 来源灰字 + ⋯ stay (they still label/serve the tab).
    expect(view.queryByTestId('browser-area-row2-controls')).toBeNull()
    expect(view.getByTestId('browser-area-address-readonly')).toBeTruthy()
    expect(view.getByTestId('browser-area-file-menu')).toBeTruthy()
    await act(async () => {
      lastRowStore?.set(fileTabHistoryPanelAtomFamily('tab-1'), false)
    })
    expect(view.getByTestId('browser-area-row2-controls')).toBeTruthy()
  })

  it('the source label face per sub-state: folder NAME for local/missing, 项目资料库 · vN for project, empty for entry (§2.2)', () => {
    const local = renderRow(tabFixture({ url: '/tmp/sess/notes.txt', title: 'notes.txt' }))
    expect(local.getByTestId('browser-area-address-readonly').textContent).toBe('sess')
    cleanup()

    const missing = renderRow(tabFixture({
      url: '/Users/me/Polo/gone.png',
      file: { state: 'missing', requestedPath: '/Users/me/Polo/gone.png', candidates: [], sessionDir: '/Users/me/Polo' },
    }))
    expect(missing.getByTestId('browser-area-address-readonly').textContent).toBe('Polo')
    cleanup()

    // A rendered document decodes first — the polo-file shape never shows.
    const rendered = renderRow(tabFixture({ url: 'polo-file://local/tmp/my%20dir/report.html' }))
    expect(rendered.getByTestId('browser-area-address-readonly').textContent).toBe('my dir')
    cleanup()

    const project = renderRow(tabFixture({
      url: '/tmp/cache/需求说明.md',
      file: { state: 'project', assetId: 'as-2', version: 4, refVersion: 1 },
    }))
    expect(project.getByTestId('browser-area-address-readonly').textContent).toContain('browserArea.file.projectAddress')
    expect(project.getByTestId('browser-area-address-readonly').textContent).toContain('"version":4')
    cleanup()

    // POO-585 复查 (SBH-16/24): an UNBOUND reference's address is still the
    // polo-ref:// marker while its mirror already says state='project' — the
    // unbound check wins and the label stays EMPTY (the NoVersion
    // 「项目资料库」 face the e2e caught is gone).
    const unboundProject = renderRow(tabFixture({
      url: 'polo-ref://project/as-9',
      file: { state: 'project', assetId: 'as-9', version: null, refVersion: null },
    }))
    expect(unboundProject.getByTestId('browser-area-address-readonly').textContent.trim()).toBe('')
    cleanup()

    const entry = renderRow(tabFixture({
      url: 'polo-ref://entry/en-1',
      file: { state: 'entry', entryId: 'en-1', version: 2 },
    }))
    expect(entry.getByTestId('browser-area-address-readonly').textContent.trim()).toBe('')
  })

  it('the source label yields FIRST per the host ladder (review P1-2, rule 7): 240/300 hide it, 430 keeps it, 430+marker yields', async () => {
    // The host's pure ladder decides; the row consumes the registry's layout
    // (the nav row sits OUTSIDE the ViewerChromeProvider — P1-2).
    const { computeViewerChromeLayout } = await import('../viewer-chrome-layout')
    const caps = { marker: false, toggleCount: 1, toggleLabeled: true, pageNav: true, zoom: true, editChips: false, editToggle: false }
    const capsWithMarker = { ...caps, marker: true }

    // No registry → the legacy row: the label ALWAYS shows.
    const legacy = renderRow(tabFixture({ url: '/tmp/sess/notes.txt' }))
    expect(legacy.getByTestId('browser-area-address-readonly')).toBeTruthy()
    cleanup()

    const registry = createViewerChromeRegistry()
    const view = renderRow(tabFixture({ url: '/tmp/sess/notes.txt' }), { viewerChrome: registry })
    // Pre-publish the host still carries the FULL layout — the label shows.
    expect(view.getByTestId('browser-area-address-readonly')).toBeTruthy()

    // 240: stage 5 (toggles gone, pill no total, zoom mini) — the label YIELDS
    // and the row keeps the outlet + ⋯.
    await act(async () => { registry.setLayout(computeViewerChromeLayout(240, caps)) })
    expect(view.queryByTestId('browser-area-address-readonly')).toBeNull()
    expect(view.getByTestId('browser-area-row2-controls')).toBeTruthy()
    expect(view.getByTestId('browser-area-file-menu')).toBeTruthy()

    // 300: stage 4 — still no source.
    await act(async () => { registry.setLayout(computeViewerChromeLayout(300, caps)) })
    expect(view.queryByTestId('browser-area-address-readonly')).toBeNull()
    expect(view.getByTestId('browser-area-row2-controls')).toBeTruthy()

    // 430 without marker: stage 0, leftover ≥ 28px floor — the label returns.
    await act(async () => { registry.setLayout(computeViewerChromeLayout(430, caps)) })
    expect(view.getByTestId('browser-area-address-readonly')).toBeTruthy()

    // 430 WITH the quiet marker: its compact badge pushes the leftover below
    // the 28px floor — the source yields again (the ladder's own end state).
    await act(async () => { registry.setLayout(computeViewerChromeLayout(430, capsWithMarker)) })
    expect(view.queryByTestId('browser-area-address-readonly')).toBeNull()
    expect(view.getByTestId('browser-area-row2-controls')).toBeTruthy()
    expect(view.getByTestId('browser-area-file-menu')).toBeTruthy()
  })
})
