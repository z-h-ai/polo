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
    it("'auto' follows the space form; 'collapsed' overlays at any width", () => {
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'auto', spaceForm: 'column' })).toBe(false)
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'auto', spaceForm: 'overlay' })).toBe(true)
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'collapsed', spaceForm: 'column' })).toBe(true)
      expect(isSessionListOverlayActive({ isAutoCompact: false, isSidebarAndNavigatorHidden: false, layoutMode: 'collapsed', spaceForm: 'overlay' })).toBe(true)
      // POO-398 复查 P3 (死分支收敛): the retired 'pinned' is out of the
      // SessionListLayoutMode type and every runtime branch — legacy storage
      // values are understood only by the readInitialSessionListLayoutMode
      // migration (asserted above).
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

    it('复审 P3: an optional space-derived maxWidth narrows the design cap (the S1 drag mirror)', () => {
      // Cap from resolveLeftColumnDragMaxWidth with the sidebar column: keeps
      // the S1 column instead of demoting it mid-drag.
      expect(resolveSessionListDrag(600, 280)).toEqual({ collapsePreview: false, width: 280 })
      // Default stays the design cap.
      expect(resolveSessionListDrag(600)).toEqual({ collapsePreview: false, width: SESSION_LIST_MAX_WIDTH })
      // The threshold band is untouched by the cap.
      expect(resolveSessionListDrag(100, 280)).toEqual({ collapsePreview: true })
      expect(resolveSessionListDrag(140, 280)).toEqual({ collapsePreview: false, width: SESSION_LIST_MIN_WIDTH })
      // A pathological cap below the min still lands in the design band.
      expect(resolveSessionListDrag(300, 100)).toEqual({ collapsePreview: false, width: SESSION_LIST_MIN_WIDTH })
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

  describe('M1-A merged navigator PanelLeft button contract — POO-398 规则 01/08 copy + POO-434 U3 (Q16-A) category overlay', () => {
    it('returns the 打开左侧栏 restore action in overlay mode (both sidebar sub-states)', () => {
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: true,
        sidebarPreferenceVisible: false,
        sidebarColumnVisible: false,
      })).toEqual({
        mode: 'restore',
        labelKey: 'navigator.leftbar.open',
        pressed: false,
      })
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: true,
        sidebarPreferenceVisible: true,
        sidebarColumnVisible: false,
      })).toEqual({
        mode: 'restore',
        labelKey: 'navigator.leftbar.open',
        pressed: false,
      })
    })

    it('returns state-paired classification-sidebar copy in column mode', () => {
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: false,
        sidebarPreferenceVisible: false,
        sidebarColumnVisible: false,
      })).toEqual({
        mode: 'sidebar',
        labelKey: 'navigator.s1.open',
        pressed: false,
      })
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: false,
        sidebarPreferenceVisible: true,
        sidebarColumnVisible: true,
      })).toEqual({
        mode: 'sidebar',
        labelKey: 'navigator.s1.hide',
        pressed: true,
      })
    })

    it('POO-434 U3 (Q16-A): the yield band (preference ON, derivation hosts no column) opens the category overlay — no dead ask', () => {
      // Preference ON + derived OFF (navigator is a column): the previously
      // disabled click becomes the floating category navigation summon with
      // the reused 打开左侧栏 copy, pressed false (it opens a transient
      // overlay, it does not host a column).
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: false,
        sidebarPreferenceVisible: true,
        sidebarColumnVisible: false,
      })).toEqual({
        mode: 'category-overlay',
        labelKey: 'navigator.leftbar.open',
        pressed: false,
      })
      // Preference OFF + derived OFF stays the plain sidebar ask (打开分类导航)
      // — that ask can still land once space allows.
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: false,
        sidebarPreferenceVisible: false,
        sidebarColumnVisible: false,
      })).toEqual({
        mode: 'sidebar',
        labelKey: 'navigator.s1.open',
        pressed: false,
      })
      // Derived ON with preference OFF is unreachable (derived ⊆ preference);
      // the matrix still maps it to the plain hide action, never the overlay.
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: false,
        sidebarPreferenceVisible: false,
        sidebarColumnVisible: true,
      })).toEqual({
        mode: 'sidebar',
        labelKey: 'navigator.s1.hide',
        pressed: true,
      })
      // Q16-A: the session-list overlay form keeps the switch in restore mode
      // — the category overlay never competes with the session overlay.
      expect(resolveNavigatorToggleAction({
        navigatorAsOverlay: true,
        sidebarPreferenceVisible: true,
        sidebarColumnVisible: false,
      })).toEqual({
        mode: 'restore',
        labelKey: 'navigator.leftbar.open',
        pressed: false,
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

  describe('POO-398 复查 P1/P2 — AppShell 接线契约 (source contract, 复查批)', () => {
    const readAppShellSource = async () => Bun.file(new URL('../AppShell.tsx', import.meta.url)).text()

    it('P1-1/P2-N1: the yield episode runs through the pure state machine — width key + surface identity + hard-floor re-arm', async () => {
      const appShellSource = await readAppShellSource()
      // The episode state machine owns arming/clearing; the shell only feeds
      // it and stores the outcome.
      expect(appShellSource).toContain('resolveRightPaneYieldEpisode({')
      expect(appShellSource).toContain('rightPaneYieldRef.current = episode.armed')
      // Surface identity = session + S1 on/off preference ONLY — 终审 P2: live
      // column widths are absent (a sash/overlay-edge drag must not flip the
      // key mid-gesture and stack fold IPC + toast; width pressure is judged
      // by the width key / band / hard floor).
      expect(appShellSource).toContain("${session.selected ?? ''}|${effectiveSidebarVisible}")
      expect(appShellSource).not.toContain("${session.selected ?? ''}|${effectiveSidebarVisible}|${sidebarWidth}")
      expect(appShellSource).toContain('foldPending: rightPaneFoldInFlightRef.current')
      // The in-flight guard releases after the fold IPC resolves.
      expect(appShellSource).toContain('rightPaneFoldInFlightRef.current = false')
      // The hard 360 floor breaking beside the pane's 240 floor re-arms,
      // measured against the REAL left columns (终审 P1).
      expect(appShellSource).toContain('shellWidth - RIGHT_PANE_MIN_WIDTH - preferredLeftColumnsPx < MIN_CHAT_WIDTH')
      // The width key + hysteresis live in the pure function (tested there),
      // not inline in the shell.
      expect(appShellSource).not.toContain('RIGHT_PANE_YIELD_EXIT_HYSTERESIS_PX')
      // Toast only after the fold actually lands.
      expect(appShellSource).toContain("if (area?.collapsed) toast.info(t('navigator.space.yieldHint'))")
    })

    it('终审 P1: the fold verdict and hard floor measure the list\'s REAL occupancy — collapsed preference feeds 0, overlay form adds nothing', async () => {
      const appShellSource = await readAppShellSource()
      // ① the derivation input: a stored collapsed preference occupies no column.
      expect(appShellSource).toContain("sessionListColumnPx: sessionListLayoutMode === 'collapsed' ? 0 : sessionListWidth + PANEL_GAP")
      // ② the hard-floor/pressure-band occupancy consumes the derivation AFTER
      // the call (collapsed preference OR derived overlay form → 0).
      expect(appShellSource).toContain("sessionListLayoutMode === 'collapsed' || spaceDecision.form === 'overlay'")
      expect(appShellSource).toContain('sessionListRealColumnPx')
    })

    it('P1-2: ⌘B is a no-op in focused windows and compact (guard precedes any preference write)', async () => {
      const appShellSource = await readAppShellSource()
      const fnStart = appShellSource.indexOf('const handleToggleSidebar = useCallback')
      expect(fnStart).toBeGreaterThan(-1)
      const body = appShellSource.slice(fnStart, fnStart + 1200)
      const guardIdx = body.indexOf('if (isSidebarAndNavigatorHidden || isAutoCompact) return')
      expect(guardIdx).toBeGreaterThan(-1)
      // The guard runs BEFORE both the overlay toggle and the collapse write.
      expect(guardIdx).toBeLessThan(body.indexOf('if (navigatorAsOverlay)'))
      expect(guardIdx).toBeLessThan(body.indexOf('collapseSessionList()'))
    })

    it('P1-3: the fold decision consults only a foldable area, and the toast confirms a fold that actually landed', async () => {
      const appShellSource = await readAppShellSource()
      // A pure file-preview pane (no open area) is not foldable.
      expect(appShellSource).toContain('rightPaneFoldable: sessionAreaOpen')
      // The toast rides the setCollapsed landing (area?.collapsed), not the
      // initiation — and it cannot repeat within the episode (armed guard).
      expect(appShellSource).toContain("browserArea.setCollapsed(session.selected, true).then((area) => {")
      expect(appShellSource).toContain("if (area?.collapsed) toast.info(t('navigator.space.yieldHint'))")
    })

    it('P2-1: restore in the overlay form summons the floating overlay transiently (no preference write); in the column form it clamps the width to what fits', async () => {
      const appShellSource = await readAppShellSource()
      const fnStart = appShellSource.indexOf('const restoreSessionList = useCallback')
      expect(fnStart).toBeGreaterThan(-1)
      const body = appShellSource.slice(fnStart, fnStart + 2400)
      const overlayBranch = body.indexOf("if (restoreSpaceFormRef.current === 'overlay') {")
      expect(overlayBranch).toBeGreaterThan(-1)
      const overlayTail = body.slice(overlayBranch, body.indexOf('}', overlayBranch) + 1)
      // Transient: open the overlay, write NOTHING.
      expect(overlayTail).toContain('setNavigatorOverlayOpen(true)')
      expect(overlayTail).not.toContain('storage.set(')
      // Column form: land the column, clamp the restored width first.
      expect(body).toContain('resolveSessionListRestoreMaxWidth({')
      expect(body.indexOf('resolveSessionListRestoreMaxWidth({')).toBeGreaterThan(overlayBranch)
    })

    it('P2-2 + POO-434 U3: the main switch rides BOTH sidebar facts (preference + derived visibility), and BOTH left sashes cap at the space-derived width', async () => {
      const appShellSource = await readAppShellSource()
      // The matrix input carries the STORED preference (yield-band detection)
      // and the DERIVED visibility (label/pressed) — 复查 P2-2 preserved.
      expect(appShellSource).toContain('sidebarPreferenceVisible: effectiveSidebarVisible,')
      expect(appShellSource).toContain('sidebarColumnVisible: isAssistantSidebarVisible,')
      expect(appShellSource).toContain('resolveLeftColumnDragMaxWidth({')
      expect(appShellSource).toContain('Math.max(SESSION_LIST_COLLAPSE_THRESHOLD, sidebarDragMaxWidth)')
      // 复审 P3 mirror: the session-list drag caps the same way (S1 column as
      // the other column) — widening the list cannot demote S1 mid-drag.
      expect(appShellSource).toContain('resolveSessionListDrag(rawWidth, Math.max(SESSION_LIST_COLLAPSE_THRESHOLD, sessionListDragMaxWidth))')
      // ⌘. delegates to the single S1 flip (the duplicated inline copy is
      // merged, P3) whose direction follows the derived visibility.
      expect(appShellSource).toContain('const wantVisible = !isAssistantSidebarVisible')
      expect(appShellSource).not.toContain('setIsSidebarVisible(v => !v)')
      expect(appShellSource).not.toContain('setProjectTabSidebarOverride(v => !v)')
    })

    it('复审 P3: the restore dead click renders disabled with the aria label kept; POO-434 U3 retires the S1 dead ask (category overlay instead)', async () => {
      const appShellSource = await readAppShellSource()
      // Restore dead click: form=overlay + overlay already open (the column
      // cannot land, the overlay is already summoned).
      expect(appShellSource).toContain("isSessionListRestoreDisabled: spaceDecision.form === 'overlay' && navigatorOverlayOpen")
      expect(appShellSource).toContain("const restoreDisabled = spaceDecision.form === 'overlay' && navigatorOverlayOpen")
      // POO-434 U3 (Q16-A): the former 终审 P3② disabled S1 ask is now the
      // category-overlay action — the ONLY disabled surface left is restore.
      expect(appShellSource).not.toContain('sidebarToggleDisabled')
      expect(appShellSource).toContain("disabled={toggle.mode === 'restore' ? restoreDisabled : false}")
      expect(appShellSource).toContain("else if (toggle.mode === 'category-overlay') handleToggleCategoryNavOverlay()")
      // The EmptyState twin button carries the same flag (终审 P3①).
      const emptyStateSource = await Bun.file(new URL('../../project-context/ProjectConversationEmptyState.tsx', import.meta.url)).text()
      expect(emptyStateSource).toContain('isSessionListRestoreDisabled === true')
      expect(emptyStateSource).toContain('isSessionListRestoreDisabled, onToggleSessionListOverlay')
    })

    it('POO-434 U3 (Q16-A): the category nav overlay is transient — mutually exclusive, preference-free, closes when the yield band ends', async () => {
      const appShellSource = await readAppShellSource()
      // Derivation: the overlay exists only while the navigator is a COLUMN
      // and the derivation hosts no sidebar column; compact/focused own no
      // left region.
      expect(appShellSource).toContain('const sidebarAsOverlay = !isAutoCompact')
      expect(appShellSource).toContain('&& !effectiveSidebarAndNavigatorHidden')
      expect(appShellSource).toContain('&& !navigatorAsOverlay')
      expect(appShellSource).toContain('&& !spaceDecision.sidebarColumnVisible')
      // The switch opens it without writing any preference (the callback body
      // has no storage write).
      const fnStart = appShellSource.indexOf('const handleToggleCategoryNavOverlay = useCallback')
      expect(fnStart).toBeGreaterThan(-1)
      const body = appShellSource.slice(fnStart, appShellSource.indexOf('}, [', fnStart))
      expect(body).toContain('setCategoryNavOverlayOpen(v => !v)')
      expect(body).not.toContain('storage.set(')
      // Mutually exclusive with the floating session list: opening it retires
      // the navigator overlay.
      expect(body).toContain('setNavigatorOverlayOpen(false)')
      // Transient lifetime: the overlay closes the moment the yield band ends
      // (the column returns), the navigator becomes the overlay, or the shell
      // enters compact/focused modes.
      expect(appShellSource).toContain('if (navigatorAsOverlay || isAutoCompact || effectiveSidebarAndNavigatorHidden || spaceDecision.sidebarColumnVisible) {')
      expect(appShellSource).toContain('setCategoryNavOverlayOpen(false)')
      // PanelStackContainer hosts the floating layer with the sidebar facts.
      expect(appShellSource).toContain('sidebarAsOverlay={sidebarAsOverlay}')
      expect(appShellSource).toContain('sidebarOverlayOpen={sidebarAsOverlay && categoryNavOverlayOpen}')
    })
  })
})
