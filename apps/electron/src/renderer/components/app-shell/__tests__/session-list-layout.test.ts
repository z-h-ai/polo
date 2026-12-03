import { describe, expect, it } from 'bun:test'
import {
  SESSION_LIST_COLLAPSE_THRESHOLD,
  SESSION_LIST_MAX_WIDTH,
  SESSION_LIST_MIN_WIDTH,
  clampSessionListWidth,
  isSessionListOverlayActive,
  readInitialSessionListLayoutMode,
  resolveNavigatorToggleAction,
  resolveSessionListDrag,
  resolveSessionListDragEnd,
} from '../session-list-layout'

describe('POO-249 PROJ-UI-09/10 session-list-layout', () => {
  describe('readInitialSessionListLayoutMode', () => {
    it('returns valid saved sessionListLayoutMode directly', () => {
      expect(readInitialSessionListLayoutMode('auto', true)).toBe('auto')
      expect(readInitialSessionListLayoutMode('collapsed', true)).toBe('collapsed')
      expect(readInitialSessionListLayoutMode('pinned', false)).toBe('pinned')
    })

    it('migrates legacy sessionListPinned === true to pinned when layout mode is unset', () => {
      expect(readInitialSessionListLayoutMode(null, true)).toBe('pinned')
      expect(readInitialSessionListLayoutMode(undefined, true)).toBe('pinned')
      expect(readInitialSessionListLayoutMode('invalid', true)).toBe('pinned')
    })

    it('defaults to auto when neither layout mode nor legacy pinned is set', () => {
      expect(readInitialSessionListLayoutMode(null, false)).toBe('auto')
      expect(readInitialSessionListLayoutMode(undefined, undefined)).toBe('auto')
    })
  })

  describe('isSessionListOverlayActive', () => {
    it('follows unified desktop model across large and small desktop widths', () => {
      // Large desktop (≥1280): 'auto' is permanent column, 'collapsed' is overlay, 'pinned' is permanent column.
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'auto', isSmallDesktop: false })).toBe(false)
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'collapsed', isSmallDesktop: false })).toBe(true)
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'pinned', isSmallDesktop: false })).toBe(false)

      // Small desktop (768–1279): 'auto' starts as overlay, 'collapsed' is overlay, 'pinned' restores permanent column.
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'auto', isSmallDesktop: true })).toBe(true)
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'collapsed', isSmallDesktop: true })).toBe(true)
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'pinned', isSmallDesktop: true })).toBe(false)
    })

    it('is always false in compact mode or focused window mode', () => {
      expect(isSessionListOverlayActive({ isAutoCompact: true, isSidebarAndNavigatorHidden: false, layoutMode: 'collapsed', isSmallDesktop: false })).toBe(false)
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: true, layoutMode: 'collapsed', isSmallDesktop: true })).toBe(false)
    })
  })

  describe('Linear-style drag-to-collapse (<140px) preserving prior width', () => {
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
  })

  describe('M1-A merged navigator PanelLeft button contract', () => {
    it('returns restore action with pinColumn label and pressed=false in overlay mode', () => {
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: true,
        effectiveSidebarVisible: false,
      })).toEqual({
        mode: 'restore',
        labelKey: 'navigator.pinColumn',
        pressed: false,
      })
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: true,
        effectiveSidebarVisible: true,
      })).toEqual({
        mode: 'restore',
        labelKey: 'navigator.pinColumn',
        pressed: false,
      })
    })

    it('returns sidebar toggle action with toggleSidebar label and pressed reflecting sidebar visibility in pinned mode', () => {
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: false,
        effectiveSidebarVisible: false,
      })).toEqual({
        mode: 'sidebar',
        labelKey: 'menu.toggleSidebar',
        pressed: false,
      })
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: false,
        effectiveSidebarVisible: true,
      })).toEqual({
        mode: 'sidebar',
        labelKey: 'menu.toggleSidebar',
        pressed: true,
      })
    })

    it('keeps legacy navigator-pin-toggle retired from AppShell', async () => {
      const appShellSource = await Bun.file(new URL('../AppShell.tsx', import.meta.url)).text()
      expect(appShellSource).not.toContain('navigator-pin-toggle')
      expect(appShellSource).toContain('resolveNavigatorToggleAction(')
    })
  })
})
