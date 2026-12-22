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
  const { createElement } = require('react')
  const Tooltip = ({ children }: any) => children ?? null
  const TooltipTrigger = ({ children }: any) => children ?? null
  const TooltipContent = ({ children }: any) => createElement('div', null, children ?? null)
  const usePlatform = () => ({ onOpenFileExternal: () => {}, onRevealInFinder: () => {} })
  return {
    BrowserControls,
    SimpleDropdown,
    SimpleDropdownItem,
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

afterEach(() => {
  cleanup()
  areaCalls.openFile = []
  setSaveToProjectBridge(null)
})

describe('POO-304 FP-22: the 「⋯」 menu opens with REAL mouse events and keeps the composed order', () => {
  it('a BOUND project file: 在文件页中显示 first, then the OS trio (4 items)', async () => {
    const view = renderRow(tabFixture({
      url: '/Users/me/Polo/项目文件/space/需求说明.md',
      file: { state: 'project', assetId: 'as-1', version: 3, refVersion: 1 },
    }))
    // The address line shows 「项目文件 · v3」 (stubbed key + interpolation),
    // NEVER the cache path; the copy button is present (local copy bound).
    const address = view.getByTestId('browser-area-address-readonly')
    expect(address.textContent).toContain('browserArea.file.projectAddress')
    expect(address.textContent).toContain('"version":3')
    expect(address.textContent).not.toContain('/Users/me/Polo')
    expect(view.getByLabelText('browserArea.file.copyPath')).toBeTruthy()
    // Q1-A (U2 review P3): the hover title must not leak the cache path
    // either — a bound project tab carries NO title attribute at all.
    const labeled = address.querySelector('[title]')
    if (labeled) expect(labeled.getAttribute('title')).not.toContain('/Users/me/Polo')
    expect(address.querySelector('span[title="/Users/me/Polo/项目文件/space/需求说明.md"]')).toBeNull()

    await openMenuWithPointerClick(view)
    await waitFor(() => expect(openMenuLabels()).toHaveLength(4))
    expect(openMenuLabels()).toEqual([
      label('browserArea.file.showInFilesPage'),
      label('browserArea.file.openWithDefaultApp'),
      label('browserArea.file.revealInFolder', { fileManager: FILE_MANAGER }),
      label('browserArea.file.copyPath'),
    ])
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

  it('a LOCAL file: the OS trio then POO-450 U11 历史版本 (copy path included)', async () => {
    const view = renderRow(tabFixture({ url: '/tmp/sess/notes.txt' }))
    await openMenuWithPointerClick(view)
    await waitFor(() => expect(openMenuLabels()).toHaveLength(4))
    expect(openMenuLabels()).toEqual([
      label('browserArea.file.openWithDefaultApp'),
      label('browserArea.file.revealInFolder', { fileManager: FILE_MANAGER }),
      label('browserArea.file.copyPath'),
      label('fileEditor.history.title'),
    ])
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

  it('a MISSING tab keeps the copy button and the ⋯ (复制路径 only — 定案 final-q4-a)', async () => {
    const view = renderRow(tabFixture({
      url: '/tmp/sess/gone.md',
      file: { state: 'missing', requestedPath: '/tmp/sess/gone.md', candidates: [], sessionDir: '/tmp/sess' },
    }))
    // The address line shows the clicked path and offers its copy.
    expect(view.getByTestId('browser-area-address-readonly').textContent).toContain('/tmp/sess/gone.md')
    expect(view.getByLabelText('browserArea.file.copyPath')).toBeTruthy()
    await openMenuWithPointerClick(view)
    await waitFor(() => expect(openMenuLabels()).toEqual([label('browserArea.file.copyPath')]))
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

describe('POO-323: the row-end actions live OUTSIDE the address box, in the tab strip row-end geometry', () => {
  it('copy + ⋯ are row children (siblings of the address box), not descendants of it', () => {
    const view = renderRow(tabFixture({
      url: '/Users/me/Polo/项目文件/space/需求说明.md',
      file: { state: 'project', assetId: 'as-9', version: 3, refVersion: 1 },
    }))
    const row = view.getByTestId('browser-area-nav-row')
    const address = view.getByTestId('browser-area-address-readonly')
    const copy = view.getByTestId('browser-area-file-copy')
    const menuTrigger = view.getByTestId('browser-area-file-menu')

    // OUTSIDE the address box; the box keeps only the address text.
    expect(address.contains(copy)).toBe(false)
    expect(address.contains(menuTrigger)).toBe(false)
    expect(address.textContent).toContain('browserArea.file.projectAddress')

    // DIRECT children of the row container. SimpleDropdown wraps its trigger
    // in ONE extra div (the toggle layer) — that wrapper is the row child.
    expect(copy.parentElement).toBe(row)
    const menuWrapper = menuTrigger.parentElement!
    expect(menuWrapper.parentElement).toBe(row)
    expect(copy.nextElementSibling).toBe(menuWrapper)
    expect(row.lastElementChild).toBe(menuWrapper)

    // The row container carries the shared row base, and the row-end buttons
    // carry the shared trailing-icon geometry — compared against the IMPORTED
    // constants (browser-area-row-geometry), so a one-sided geometry change
    // goes red on either row. The SimpleDropdown wrapper's own classes are
    // packages/ui internals — harmless-refactor noise, not asserted.
    expect(row.className).toContain(BROWSER_AREA_ROW_BASE_CLASSNAME)
    expect(copy.className).toContain(BROWSER_AREA_TRAILING_ICON_CLASSNAME)
    expect(copy.className).toContain('shrink-0')
    expect(menuTrigger.className).toContain(BROWSER_AREA_TRAILING_ICON_CLASSNAME)
    expect(menuTrigger.className).toContain('shrink-0')
  })

  it('the row-end copy button still writes the decoded path to the clipboard', async () => {
    const written: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { written.push(text) } },
    })
    const view = renderRow(tabFixture({ url: '/tmp/sess/notes.txt' }))
    const copy = view.getByTestId('browser-area-file-copy')
    await act(async () => { fireEvent.click(copy) })
    await Promise.resolve()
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
  it('a LOCAL file menu gains 上传到项目文件 FIRST and uploads the decoded path on click', async () => {
    const uploads: string[] = []
    setSaveToProjectBridge(fakeBridge({}, uploads))
    const view = renderRow(tabFixture({ url: '/tmp/sess/notes.txt' }))
    await openMenuWithPointerClick(view)
    // POO-450 (U11): 「历史版本」 rides at the very end after the OS trio.
    await waitFor(() => expect(openMenuLabels()).toHaveLength(5))
    expect(openMenuLabels()).toEqual([
      label('projectContext.saveToProject.entryMenu'),
      label('browserArea.file.openWithDefaultApp'),
      label('browserArea.file.revealInFolder', { fileManager: FILE_MANAGER }),
      label('browserArea.file.copyPath'),
      label('fileEditor.history.title'),
    ])
    await act(async () => {
      fireEvent.click(screen.getByTestId('browser-area-file-menu-upload-to-project'))
    })
    await waitFor(() => expect(uploads).toEqual(['/tmp/sess/notes.txt']))
  })

  it('a PROJECT file tab never shows the upload item, even with a live bridge', async () => {
    setSaveToProjectBridge(fakeBridge())
    const view = renderRow(tabFixture({
      url: '/Users/me/Polo/项目文件/space/需求说明.md',
      file: { state: 'project', assetId: 'as-1', version: 3, refVersion: 1 },
    }))
    await openMenuWithPointerClick(view)
    // POO-450 (裁决 3): project tabs also never gain 历史版本 — no local history.
    await waitFor(() => expect(openMenuLabels()).toHaveLength(4))
    expect(openMenuLabels()).toEqual([
      label('browserArea.file.showInFilesPage'),
      label('browserArea.file.openWithDefaultApp'),
      label('browserArea.file.revealInFolder', { fileManager: FILE_MANAGER }),
      label('browserArea.file.copyPath'),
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
