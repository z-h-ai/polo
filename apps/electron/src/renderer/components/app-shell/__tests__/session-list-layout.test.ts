import { describe, expect, it } from 'bun:test'
import {
  SESSION_LIST_COLLAPSE_THRESHOLD,
  SESSION_LIST_HOVER_CLOSE_DELAY_MS,
  SESSION_LIST_HOVER_OPEN_DELAY_MS,
  SESSION_LIST_MAX_WIDTH,
  SESSION_LIST_MIN_WIDTH,
  clampSessionListWidth,
  isSessionListOverlayActive,
  readInitialSessionListLayoutMode,
  resolveNavigatorToggleAction,
  resolveSessionListDrag,
  resolveSessionListDragEnd,
} from '../session-list-layout'

describe('POO-249 PROJ-UI-09/10 + POO-398 session-list-layout', () => {
  describe('readInitialSessionListLayoutMode — 规则 05 (Q5-A) pinned 迁移', () => {
    it('keeps a saved collapsed mode', () => {
      expect(readInitialSessionListLayoutMode('collapsed')).toBe('collapsed')
    })

    it('normalizes a stored retired pinned mode to auto (one-way migration)', () => {
      expect(readInitialSessionListLayoutMode('pinned')).toBe('auto')
    })

    it('defaults to auto for unset/invalid values (legacy boolean no longer pins)', () => {
      expect(readInitialSessionListLayoutMode(null)).toBe('auto')
      expect(readInitialSessionListLayoutMode(undefined)).toBe('auto')
      expect(readInitialSessionListLayoutMode('invalid')).toBe('auto')
      expect(readInitialSessionListLayoutMode(true)).toBe('auto')
    })

    it('no write path produces pinned: AppShell persists auto on restore and collapsed on collapse', async () => {
      const appShellSource = await Bun.file(new URL('../AppShell.tsx', import.meta.url)).text()
      expect(appShellSource).not.toContain("storage.KEYS.sessionListLayoutMode, 'pinned'")
      expect(appShellSource).toContain("storage.KEYS.sessionListLayoutMode, 'auto'")
      expect(appShellSource).toContain("storage.KEYS.sessionListLayoutMode, 'collapsed'")
    })
  })

  describe('isSessionListOverlayActive — 规则 04 space-derived form', () => {
    it("'auto' follows the space form; 'collapsed' overlays at any width; retired 'pinned' stays a column", () => {
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'auto', spaceForm: 'column' })).toBe(false)
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'auto', spaceForm: 'overlay' })).toBe(true)
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'collapsed', spaceForm: 'column' })).toBe(true)
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'pinned', spaceForm: 'overlay' })).toBe(false)
    })

    it('is always false in compact mode or focused window mode', () => {
      expect(isSessionListOverlayActive({ isAutoCompact: true, isSidebarAndNavigatorHidden: false, layoutMode: 'collapsed', spaceForm: 'overlay' })).toBe(false)
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: true, layoutMode: 'collapsed', spaceForm: 'overlay' })).toBe(false)
    })
  })

  describe('Linear-style drag-to-collapse (<140px) preserving prior width (LSB-05/LSB-06)', () => {
    it('enters collapse preview below 140px without overwriting width', () => {
      expect(SESSION_LIST_COLLAPSE_THRESHOLD).toBe(140)
      expect(resolveSessionListDrag(139)).toEqual({ collapsePreview: true })
      expect(resolveSessionListDrag(0)).toEqual({ collapsePreview: true })
      expect(resolveSessionListDrag(-20)).toEqual({ collapsePreview: true })
    })

    it('clamps widths in [240, 480] at or above 140px', () => {
      expect(resolveSessionListDrag(140)).toEqual({ collapsePreview: false, width: SESSION_LIST_MIN_WIDTH })
      expect(resolveSessionListDrag(200)).toEqual({ collapsePreview: false, width: SESSION_LIST_MIN_WIDTH })
      expect(resolveSessionListDrag(320)).toEqual({ collapsePreview: false, width: 320 })
      expect(resolveSessionListDrag(600)).toEqual({ collapsePreview: false, width: SESSION_LIST_MAX_WIDTH })
      expect(clampSessionListWidth(100)).toBe(240)
      expect(clampSessionListWidth(520)).toBe(480)
    })

    it('restores prior start width on mouseup when collapse preview is active', () => {
      expect(resolveSessionListDragEnd({
        collapsePreview: true,
        startWidth: 340,
        latestWidth: 240,
      })).toEqual({
        action: 'collapse',
        restoredWidth: 340,
      })
    })

    it('persists latest width on mouseup when collapse preview is not active', () => {
      expect(resolveSessionListDragEnd({
        collapsePreview: false,
        startWidth: 300,
        latestWidth: 380,
      })).toEqual({
        action: 'persist',
        width: 380,
      })
    })

    it('AppShell wires both left sashes: sidebar drag preview + double-click resets 220/300 (规则 07)', async () => {
      const appShellSource = await Bun.file(new URL('../AppShell.tsx', import.meta.url)).text()
      // Sidebar sash: drag-start width memory, collapse preview, double-click reset 220.
      expect(appShellSource).toContain('sidebarDragStartWidthRef.current = sidebarWidth')
      expect(appShellSource).toContain('setSidebarCollapsePreview(true)')
      expect(appShellSource).toMatch(/onDoubleClick=\{\(e\) => \{[^}]*setSidebarWidth\(220\)/s)
      // Session-list sash: double-click reset 300.
      expect(appShellSource).toMatch(/onDoubleClick=\{\(e\) => \{[^}]*setSessionListWidth\(300\)/s)
    })
  })

  describe('POO-398 规则 03: hover delays', () => {
    it('opens after 300ms and closes after 200ms', () => {
      expect(SESSION_LIST_HOVER_OPEN_DELAY_MS).toBe(300)
      expect(SESSION_LIST_HOVER_CLOSE_DELAY_MS).toBe(200)
    })
  })

  describe('M1-A merged navigator PanelLeft button contract — POO-398 规则 01/08 copy', () => {
    it('returns the 打开左侧栏 restore action in overlay mode', () => {
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: true,
        effectiveSidebarVisible: false,
      })).toEqual({
        mode: 'restore',
        labelKey: 'navigator.leftbar.open',
        pressed: false,
      })
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: true,
        effectiveSidebarVisible: true,
      })).toEqual({
        mode: 'restore',
        labelKey: 'navigator.leftbar.open',
        pressed: false,
      })
    })

    it('returns state-paired classification-sidebar copy in column mode', () => {
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: false,
        effectiveSidebarVisible: false,
      })).toEqual({
        mode: 'sidebar',
        labelKey: 'navigator.s1.open',
        pressed: false,
      })
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: false,
        effectiveSidebarVisible: true,
      })).toEqual({
        mode: 'sidebar',
        labelKey: 'navigator.s1.hide',
        pressed: true,
      })
    })

    it('keeps retired keys and semantics out of the shell sources', async () => {
      const layoutSource = await Bun.file(new URL('../session-list-layout.ts', import.meta.url)).text()
      expect(layoutSource).not.toContain('navigator.pinColumn')
      expect(layoutSource).not.toContain('navigator.restoreColumn')
      expect(layoutSource).not.toContain('SESSION_LIST_OVERLAY_DRAG_RESTORE_DELTA')
      const appShellSource = await Bun.file(new URL('../AppShell.tsx', import.meta.url)).text()
      expect(appShellSource).not.toContain('navigator-pin-toggle')
      expect(appShellSource).toContain('resolveNavigatorToggleAction(')
      // POO-398 规则 08 (LSB-08): 「固定为列」「展开并固定会话列表」 copy is gone.
      expect(appShellSource).not.toContain('navigator.pinColumn')
      expect(appShellSource).not.toContain('navigator.restoreColumn')
      // POO-398 规则 06: the auto-hide is gone — the main switch stays visible.
      expect(appShellSource).not.toContain('shouldAutoHideNavigation')
    })
  })
})
