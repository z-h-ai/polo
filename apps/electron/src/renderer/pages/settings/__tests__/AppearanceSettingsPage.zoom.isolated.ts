/**
 * POO-391 U4 · AppearanceSettingsPage interface-size & section pruning
 * (isolated happy-dom render; the theme/shell/table surfaces are doubles and
 * `window.electronAPI` is a harness object — nothing touches a real config).
 *
 * Proven contracts:
 * - the appearance page offers exactly 语言 / 模式 / 颜色主题 / 字体 / 界面大小:
 *   the 「连接图标」 toggle is gone in BOTH interfaces, and 「Workspace 主题」
 *   plus 「工具图标」 only survive in the pre-space legacy interface
 *   (`committedSpaceKindAtom === null`);
 * - choosing 「大」 calls `uiZoom:set` with the zoomLevel of the 125% scale
 *   (1.224) and moves the selection optimistically; a failed write reverts
 *   the display and raises a toast;
 * - a ⌘±-stepped level (not one of the four presets) highlights NO segment
 *   and shows 「当前 <百分比>%」;
 * - the dark-only notice appears exactly when the current color theme only
 *   supports dark AND the user picked 浅色.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
GlobalRegistrator.register()

import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'

setupI18n()
await i18n.changeLanguage('zh-Hans')

const toasts: string[] = []
mock.module('sonner', () => ({
  toast: {
    error: (message: string) => { toasts.push(`error:${message}`) },
    success: (message: string) => { toasts.push(`success:${message}`) },
    info: (message: string) => { toasts.push(`info:${message}`) },
  },
}))

// Theme context double — the test drives mode / presetTheme per case.
let themeValue: Record<string, unknown> = {}
// The app-shell double must return a STABLE object: the page feeds
// `workspaces` into useWorkspaceIcons whose effect deps are identity-based —
// a fresh array per render would loop forever. Mutate `shellWorkspaces` in
// place to change what the page sees.
const shellWorkspaces: Array<{ id: string; name: string }> = []
const shellContextValue = { workspaces: shellWorkspaces }
mock.module('@/context/ThemeContext', () => ({
  useTheme: () => themeValue,
}))
mock.module('@/context/AppShellContext', () => ({
  useAppShellContext: () => shellContextValue,
}))

mock.module('@/components/app-shell/PanelHeader', () => ({
  PanelHeader: ({ title }: { title?: string }) => title,
}))
mock.module('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children?: unknown }) => {
    const { createElement } = require('react')
    return createElement('div', null, children)
  },
}))
mock.module('@/components/ui/HeaderMenu', () => ({
  HeaderMenu: () => null,
}))
// EditPopover records its props instead of rendering: the POO-551 review
// assertions need to see which config path the edit entry received.
const editPopoverProps: Array<Record<string, unknown>> = []
mock.module('@/components/ui/EditPopover', () => ({
  EditPopover: (props: Record<string, unknown>) => { editPopoverProps.push(props); return null },
  EditButton: () => null,
  getEditConfig: () => ({}),
}))
mock.module('@/components/info/Info_DataTable', () => ({
  // Plain counter div so the POO-551 review assertions can see whether the
  // tool-icon table rendered (and with how many mappings).
  Info_DataTable: (props: { data?: unknown[] }) => {
    const { createElement } = require('react')
    return createElement('div', { 'data-testid': 'tool-icons-table', 'data-count': String(props.data?.length ?? 0) })
  },
  SortableHeader: () => null,
}))
mock.module('@/components/info/Info_Badge', () => ({
  Info_Badge: () => null,
}))

// ElectronAPI harness: the zoom calls are the contract under test.
const electronApi: Record<string, unknown> = {}
const zoomSets: number[] = []
let zoomGetAnswer: number | null = null
let failZoomSets = false
let zoomChangeListeners: Array<(level: number) => void> = []
// POO-551 review: tool-icon channel knobs — mappings handed to the table and
// whether the config-path channel rejects (legacy server, CHANNEL_NOT_FOUND).
let toolIconMappings: Array<Record<string, unknown>> = []
let failToolIconConfigPath = false

function resetApi(): void {
  zoomSets.length = 0
  failZoomSets = false
  zoomChangeListeners = []
  toolIconMappings = []
  failToolIconConfigPath = false
  Object.assign(electronApi, {
    // Appearance page mounts load preset themes / workspace themes / tool icons.
    loadPresetThemes: async () => [],
    getAllWorkspaceThemes: async () => ({}),
    getToolIconMappings: async () => toolIconMappings,
    getToolIconConfigPath: async () => {
      if (failToolIconConfigPath) throw new Error('CHANNEL_NOT_FOUND')
      return '/tmp/polo-config/tool-icons/tool-icons.json'
    },
    // Zoom contract
    getUiZoomLevel: async () => zoomGetAnswer,
    setUiZoomLevel: async (level: number) => {
      if (failZoomSets) throw new Error('config store down')
      zoomSets.push(level)
      return level
    },
    onUiZoomChange: (cb: (level: number) => void) => {
      zoomChangeListeners.push(cb)
      return () => {
        zoomChangeListeners = zoomChangeListeners.filter(l => l !== cb)
      }
    },
  })
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: electronApi })
}

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { default: AppearanceSettingsPage } = await import('../AppearanceSettingsPage')
const { committedSpaceKindAtom } = await import('@/atoms/tab-browser')
const { uiZoomLevelAtom } = await import('@/atoms/app-settings')
// POO-391 review-A: the preset math comes from the shared module (the same
// source the page and the main process reference) instead of a local copy.
const { zoomLevelForScale } = await import('../../../../shared/ui-zoom-levels')
const LEVEL_LARGE = zoomLevelForScale(1.25) // 1.224

function themeDefaults(): Record<string, unknown> {
  return {
    mode: 'system',
    setMode: () => {},
    colorTheme: 'default',
    setColorTheme: () => {},
    font: 'system',
    setFont: () => {},
    activeWorkspaceId: null,
    setWorkspaceColorTheme: () => {},
    themeLoadError: null,
    themeResolvedFrom: 'none',
    presetTheme: null,
  }
}

function renderPage() {
  return render(createElement(I18nextProvider, { i18n }, createElement(AppearanceSettingsPage as never)))
}

function setSpaceKind(kind: 'personal' | 'enterprise' | null): void {
  getDefaultStore().set(committedSpaceKindAtom, kind)
}

beforeEach(() => {
  themeValue = themeDefaults()
  resetApi()
  shellWorkspaces.length = 0
  editPopoverProps.length = 0
  setSpaceKind('enterprise')
  getDefaultStore().set(uiZoomLevelAtom, null)
  toasts.length = 0
  zoomGetAnswer = null
})

afterEach(cleanup)

describe('AppearanceSettingsPage · POO-391 U4 sections', () => {
  it('the space interface has no 连接图标, no Workspace 主题, no 工具图标 — but has 界面大小', async () => {
    setSpaceKind('enterprise')
    renderPage()
    await screen.findByTestId('appearance-ui-size')
    const text = document.body.textContent ?? ''
    expect(text).not.toContain('连接图标')
    expect(text).not.toContain('Workspace 主题')
    expect(text).not.toContain('工具图标')
    expect(text).toContain('界面大小')
    expect(text).toContain('模式')
    expect(text).toContain('语言')
    expect(text).toContain('颜色主题')
    expect(text).toContain('字体')
  })

  it('the legacy (no-space) interface keeps Workspace 主题 and 工具图标', async () => {
    shellWorkspaces.push({ id: 'ws-1', name: '测试空间' })
    setSpaceKind(null)
    renderPage()
    await screen.findByTestId('appearance-ui-size')
    await waitFor(() => expect((document.body.textContent ?? '')).toContain('Workspace 主题'))
    const text = document.body.textContent ?? ''
    expect(text).toContain('工具图标')
    expect(text).toContain('测试空间')
    // 连接图标 is gone in every interface.
    expect(text).not.toContain('连接图标')
  })

  it('choosing 大 calls uiZoom:set with the 125% zoomLevel (1.224) and selects the segment', async () => {
    zoomGetAnswer = 0
    getDefaultStore().set(uiZoomLevelAtom, 0)
    renderPage()
    await screen.findByTestId('appearance-ui-size')

    // 标准 starts highlighted.
    const standard = screen.getByRole('radio', { name: '标准（100%）' })
    expect(standard.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(screen.getByRole('radio', { name: '大（125%）' }))
    await waitFor(() => expect(zoomSets).toEqual([LEVEL_LARGE]))
    expect(LEVEL_LARGE).toBe(1.224)
    await waitFor(() => expect(screen.getByRole('radio', { name: '大（125%）' }).getAttribute('aria-checked')).toBe('true'))
    expect(screen.queryByTestId('appearance-ui-size-custom')).toBeNull()
  })

  it('a failed uiZoom:set reverts the display and toasts', async () => {
    zoomGetAnswer = 0
    getDefaultStore().set(uiZoomLevelAtom, 0)
    failZoomSets = true
    renderPage()
    await screen.findByTestId('appearance-ui-size')

    fireEvent.click(screen.getByRole('radio', { name: '特大（150%）' }))
    await waitFor(() => expect(toasts.some(toast => toast.startsWith('error:'))).toBe(true))
    // The failed write never landed, and the display rolled back to 标准.
    expect(zoomSets).toEqual([])
    expect(screen.getByRole('radio', { name: '标准（100%）' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByTestId('appearance-ui-size-custom')).toBeNull()
  })

  it('a ⌘±-stepped level highlights no segment and shows 「当前 110%」', async () => {
    zoomGetAnswer = 0.5 // one ⌘+ step from 标准
    getDefaultStore().set(uiZoomLevelAtom, 0.5)
    renderPage()
    await screen.findByTestId('appearance-ui-size')

    for (const label of ['小（90%）', '标准（100%）', '大（125%）', '特大（150%）']) {
      expect(screen.getByRole('radio', { name: label }).getAttribute('aria-checked')).toBe('false')
    }
    expect(screen.getByTestId('appearance-ui-size-custom').textContent).toBe('当前 110%')
  })

  it('the initial null level shows no custom line before the read lands', async () => {
    zoomGetAnswer = null
    renderPage()
    await screen.findByTestId('appearance-ui-size')
    expect(screen.queryByTestId('appearance-ui-size-custom')).toBeNull()
    for (const label of ['小（90%）', '标准（100%）', '大（125%）', '特大（150%）']) {
      expect(screen.getByRole('radio', { name: label }).getAttribute('aria-checked')).toBe('false')
    }
  })

  it('uiZoom:changed pushes keep the segments in step', async () => {
    zoomGetAnswer = 0
    getDefaultStore().set(uiZoomLevelAtom, 0)
    renderPage()
    await screen.findByTestId('appearance-ui-size')
    expect(zoomChangeListeners.length).toBeGreaterThan(0)

    const level = zoomLevelForScale(0.9) // -0.578, the 小 preset
    for (const listener of [...zoomChangeListeners]) listener(level)
    await waitFor(() => expect(screen.getByRole('radio', { name: '小（90%）' }).getAttribute('aria-checked')).toBe('true'))
  })
})

describe('AppearanceSettingsPage · POO-391 U4 dark-only notice', () => {
  const DARK_ONLY_THEME = { supportedModes: ['dark'] }

  it('shows the notice for a dark-only theme in 浅色 mode', async () => {
    themeValue = { ...themeDefaults(), mode: 'light', presetTheme: DARK_ONLY_THEME }
    renderPage()
    await screen.findByTestId('appearance-dark-only-notice')
    expect(screen.getByTestId('appearance-dark-only-notice').textContent).toBe('当前主题仅支持深色。')
  })

  it('hides the notice in 深色 / 系统 mode or for a mode-flexible theme', async () => {
    themeValue = { ...themeDefaults(), mode: 'light', presetTheme: { supportedModes: ['light', 'dark'] } }
    renderPage()
    await screen.findByTestId('appearance-ui-size')
    expect(screen.queryByTestId('appearance-dark-only-notice')).toBeNull()
    cleanup()

    themeValue = { ...themeDefaults(), mode: 'dark', presetTheme: DARK_ONLY_THEME }
    renderPage()
    await screen.findByTestId('appearance-ui-size')
    expect(screen.queryByTestId('appearance-dark-only-notice')).toBeNull()
    cleanup()

    themeValue = { ...themeDefaults(), mode: 'system', presetTheme: DARK_ONLY_THEME }
    renderPage()
    await screen.findByTestId('appearance-ui-size')
    expect(screen.queryByTestId('appearance-dark-only-notice')).toBeNull()
  })
})

describe('AppearanceSettingsPage · POO-551 review tool-icon channels', () => {
  it('a failed config-path channel keeps the tool-icon table and only hides the edit entry', async () => {
    // The path channel is remote-eligible: a legacy server rejects it with
    // CHANNEL_NOT_FOUND. The mappings (local channel) must still land.
    setSpaceKind(null)
    toolIconMappings = [{ iconDataUrl: 'data:image/png;base64,x', displayName: 'read', commands: ['read'] }]
    failToolIconConfigPath = true
    renderPage()
    await screen.findByTestId('appearance-ui-size')

    await waitFor(() => expect(screen.getByTestId('tool-icons-table').getAttribute('data-count')).toBe('1'))
    expect(editPopoverProps).toEqual([])
  })

  it('the edit entry receives the backend-returned config path', async () => {
    setSpaceKind(null)
    renderPage()
    await screen.findByTestId('appearance-ui-size')

    await waitFor(() => expect(editPopoverProps.length).toBeGreaterThan(0))
    const secondaryAction = editPopoverProps[0]!.secondaryAction as { filePath: string }
    expect(secondaryAction.filePath).toBe('/tmp/polo-config/tool-icons/tool-icons.json')
  })
})
