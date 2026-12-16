import { describe, expect, it } from 'bun:test'
import {
  COMPACT_SHELL_WIDTH,
  isRightPanePressureBand,
  MIN_CHAT_WIDTH,
  RIGHT_PANE_MIN_WIDTH,
  RIGHT_PANE_YIELD_EXIT_HYSTERESIS_PX,
  resolveRightPaneMinChatWidth,
  resolveSessionListRestoreMaxWidth,
  resolveSessionListSpace,
  resolveSidebarDragMaxWidth,
  SMALL_DESKTOP_MIN_CHAT_WIDTH,
} from '../right-pane-layout'

/** AppShell's default geometry: sidebar 220 + gap, list 300 + gap, chrome = 2·inset + gap. */
const SIDEBAR_COLUMN_PX = 220 + 6
const LIST_COLUMN_PX = 300 + 6
const CHROME_PX = 6 * 2 + 6
const BOTH_COLUMNS = SIDEBAR_COLUMN_PX + LIST_COLUMN_PX + CHROME_PX // 550
const LIST_ONLY = LIST_COLUMN_PX + CHROME_PX // 312

const derive = (overrides: Partial<Parameters<typeof resolveSessionListSpace>[0]> = {}) =>
  resolveSessionListSpace({
    shellWidth: 0,
    rightPaneOpen: false,
    sidebarColumnPx: SIDEBAR_COLUMN_PX,
    sessionListColumnPx: LIST_COLUMN_PX,
    chromePx: CHROME_PX,
    ...overrides,
  })

describe('POO-398 规则 04/06 resolveSessionListSpace — form matrix', () => {
  it('right pane CLOSED × width bands (S1 on): column keeps MIN_CHAT_WIDTH, demotes the sidebar column, then floats', () => {
    // 800×600 (LSB-02): both columns leave 250px — S1 yields, the list column keeps ≥360.
    expect(derive({ shellWidth: 800 })).toEqual({
      form: 'column',
      sidebarColumnVisible: false,
      rightPaneMustCollapse: false,
    })
    expect(800 - LIST_ONLY).toBeGreaterThanOrEqual(MIN_CHAT_WIDTH)
    // 1024 / 1280 / 1440: both columns fit with ≥360 chat.
    for (const w of [1024, 1280, 1440]) {
      expect(derive({ shellWidth: w })).toEqual({
        form: 'column',
        sidebarColumnVisible: true,
        rightPaneMustCollapse: false,
      })
    }
    expect(1024 - BOTH_COLUMNS).toBeGreaterThanOrEqual(MIN_CHAT_WIDTH)
  })

  it('right pane OPEN × width bands (S1 on): 560 chat + 240 pane floors, fold flags below them', () => {
    // 800: even the narrowed pane cannot keep 560 → fold flag; form measured
    // against the folded pane (list column, S1 yielded).
    expect(derive({ shellWidth: 800, rightPaneOpen: true })).toEqual({
      form: 'column',
      sidebarColumnVisible: false,
      rightPaneMustCollapse: true,
    })
    // 1024 / 1280: pane yields to 240 but chat would fall below 560 → fold
    // flag; with the pane folded both columns keep 360.
    for (const w of [1024, 1280]) {
      expect(derive({ shellWidth: w, rightPaneOpen: true })).toEqual({
        form: 'column',
        sidebarColumnVisible: true,
        rightPaneMustCollapse: true,
      })
    }
    // 1440: pane yields to 240, chat keeps 560 → both columns stay, no fold.
    expect(derive({ shellWidth: 1440, rightPaneOpen: true })).toEqual({
      form: 'column',
      sidebarColumnVisible: true,
      rightPaneMustCollapse: false,
    })
    expect(1440 - RIGHT_PANE_MIN_WIDTH - BOTH_COLUMNS).toBeGreaterThanOrEqual(SMALL_DESKTOP_MIN_CHAT_WIDTH)
    // …and at 1280 the folded form keeps the conversation ≥360.
    expect(1280 - BOTH_COLUMNS).toBeGreaterThanOrEqual(MIN_CHAT_WIDTH)
  })

  it('S1 OFF × width bands: the list column alone decides column vs overlay', () => {
    // Pane closed, sidebar already hidden: 800 keeps the list column (488 ≥ 360)…
    expect(derive({ shellWidth: 800, sidebarColumnPx: 0 })).toEqual({
      form: 'column',
      sidebarColumnVisible: true,
      rightPaneMustCollapse: false,
    })
    // …while a wide list (480+gap) forces the overlay at 800 but not at 1024.
    const wideList = derive({ shellWidth: 800, sidebarColumnPx: 0, sessionListColumnPx: 480 + 6 })
    expect(wideList.form).toBe('overlay')
    const wideListWide = derive({ shellWidth: 1024, sidebarColumnPx: 0, sessionListColumnPx: 480 + 6 })
    expect(wideListWide.form).toBe('column')
  })

  it('yields the sidebar column BEFORE floating the list (rule 06 chain order)', () => {
    // 900, pane closed: S1 yields first (list column keeps the chat floor);
    // only when even the list alone cannot keep it does the form go overlay.
    expect(derive({ shellWidth: 900 })).toEqual({
      form: 'column',
      sidebarColumnVisible: false,
      rightPaneMustCollapse: false,
    })
    expect(derive({ shellWidth: 900 }).form).toBe('column')
    // 768 is the desktop floor (below it compact owns the layout, rule 10):
    // a wide list column cannot keep 360 chat there → overlay.
    const squeezed = derive({ shellWidth: 768, sidebarColumnPx: 0, sessionListColumnPx: 480 + 6 })
    expect(squeezed.form).toBe('overlay')
    expect(squeezed.sidebarColumnVisible).toBe(false)
  })

  it('unmeasured shell (first paint) and the compact band never demote (rule 10)', () => {
    expect(derive({ shellWidth: 0 })).toEqual({
      form: 'column',
      sidebarColumnVisible: true,
      rightPaneMustCollapse: false,
    })
    expect(derive({ shellWidth: 767, rightPaneOpen: true })).toEqual({
      form: 'column',
      sidebarColumnVisible: true,
      rightPaneMustCollapse: false,
    })
  })

  it('keeps the published floors', () => {
    expect(MIN_CHAT_WIDTH).toBe(360)
    expect(SMALL_DESKTOP_MIN_CHAT_WIDTH).toBe(560)
    expect(RIGHT_PANE_MIN_WIDTH).toBe(240)
    expect(COMPACT_SHELL_WIDTH).toBe(768)
  })
})

describe('POO-398 复查 P1-3 — 折叠判定只认可折叠的 area', () => {
  it('a foldable pane (browser AREA) still arms the fold in the fold band (rule 06 unchanged)', () => {
    expect(derive({ shellWidth: 1024, rightPaneOpen: true })).toMatchObject({
      rightPaneMustCollapse: true,
    })
  })

  it('a pure file-preview pane (foldable: false) never arms the fold — the chain yields the left columns instead', () => {
    // Same geometry as the fold case above: without a foldable area the
    // derivation measures against the pane narrowed to its 240 floor and
    // demotes the left region (S1 out, then overlay) — no fold flag, no toast.
    expect(derive({ shellWidth: 1024, rightPaneOpen: true, rightPaneFoldable: false })).toEqual({
      form: 'overlay',
      sidebarColumnVisible: false,
      rightPaneMustCollapse: false,
    })
    expect(derive({ shellWidth: 800, rightPaneOpen: true, rightPaneFoldable: false })).toEqual({
      form: 'overlay',
      sidebarColumnVisible: false,
      rightPaneMustCollapse: false,
    })
  })

  it('a non-foldable pane keeps the conversation above the global floor after the chain lands', () => {
    // Post-yield layout (overlay form): chrome-only left region, pane at its
    // 240 floor → the chat keeps ≥360 at every desktop width.
    for (const w of [768, 900, 1024, 1280, 1440]) {
      const decision = derive({ shellWidth: w, rightPaneOpen: true, rightPaneFoldable: false })
      const paneFloor = decision.rightPaneMustCollapse ? 0 : RIGHT_PANE_MIN_WIDTH
      const leftColumns = decision.form === 'overlay' ? CHROME_PX : decision.sidebarColumnVisible ? BOTH_COLUMNS : LIST_ONLY
      expect(w - paneFloor - leftColumns).toBeGreaterThanOrEqual(MIN_CHAT_WIDTH)
    }
  })
})

describe('POO-398 复查 P1-1 — 让位守卫的压力带（与折叠状态无关）', () => {
  it('matches the fold trigger band measured against the pane at its 240 floor', () => {
    // 1024 with the preference columns (550): 1024-240-550 = 234 < 560 → pressure.
    expect(isRightPanePressureBand({ shellWidth: 1024, preferredLeftColumnsPx: BOTH_COLUMNS })).toBe(true)
    // 1440: 1440-240-550 = 650 ≥ 560 → clear.
    expect(isRightPanePressureBand({ shellWidth: 1440, preferredLeftColumnsPx: BOTH_COLUMNS })).toBe(false)
    // Unmeasured first paint: never in the band.
    expect(isRightPanePressureBand({ shellWidth: 0, preferredLeftColumnsPx: BOTH_COLUMNS })).toBe(false)
  })

  it('is fold-INDEPENDENT: the same width reads the same before and after the fold', () => {
    // The predicate reads only width + preference columns — it cannot see the
    // fold, unlike rightPaneMustCollapse which reads false again once the
    // pane is gone (the self-reset bug the episode flag must not inherit).
    const before = isRightPanePressureBand({ shellWidth: 900, preferredLeftColumnsPx: BOTH_COLUMNS })
    const afterFold = isRightPanePressureBand({ shellWidth: 900, preferredLeftColumnsPx: BOTH_COLUMNS })
    expect(before).toBe(true)
    expect(afterFold).toBe(before)
  })

  it('keeps the widening hysteresis constant at 24px', () => {
    expect(RIGHT_PANE_YIELD_EXIT_HYSTERESIS_PX).toBe(24)
  })
})

describe('POO-398 复查 P2-3 — chat 地板 360 全局 / 560 仅让位触发', () => {
  it('roomy width: the pane cap reserves only the GLOBAL 360 floor (wide-screen behavior, no 560 clamp)', () => {
    // 1440, left columns 550: 1440-550-560 = 330 ≥ 240 → roomy. The pane may
    // grow until the conversation keeps 360 (was force-clamped to 560 before).
    expect(resolveRightPaneMinChatWidth({ shellWidth: 1440, leftColumnsPx: 550, rightPaneOpen: true })).toBe(550 + MIN_CHAT_WIDTH)
    expect(resolveRightPaneMinChatWidth({ shellWidth: 2000, leftColumnsPx: 550, rightPaneOpen: true })).toBe(550 + MIN_CHAT_WIDTH)
    // Boundary: exactly the pane floor left after the 560 trigger → roomy.
    expect(resolveRightPaneMinChatWidth({ shellWidth: 1350, leftColumnsPx: 550, rightPaneOpen: true })).toBe(550 + MIN_CHAT_WIDTH)
  })

  it('under pressure: the reservation widens to leftColumns + 560 — the pane pins against its 240 min (「收窄」)', () => {
    expect(resolveRightPaneMinChatWidth({ shellWidth: 900, leftColumnsPx: 550, rightPaneOpen: true })).toBe(550 + SMALL_DESKTOP_MIN_CHAT_WIDTH)
    expect(resolveRightPaneMinChatWidth({ shellWidth: 1100, leftColumnsPx: 550, rightPaneOpen: true })).toBe(550 + SMALL_DESKTOP_MIN_CHAT_WIDTH)
    expect(resolveRightPaneMinChatWidth({ shellWidth: 768, leftColumnsPx: 300, rightPaneOpen: true })).toBe(300 + SMALL_DESKTOP_MIN_CHAT_WIDTH)
  })

  it('pane closed keeps the global floor; unmeasured width never pretends to be roomy', () => {
    expect(resolveRightPaneMinChatWidth({ shellWidth: 1440, leftColumnsPx: 550, rightPaneOpen: false })).toBe(MIN_CHAT_WIDTH)
    expect(resolveRightPaneMinChatWidth({ shellWidth: 0, leftColumnsPx: 550, rightPaneOpen: true })).toBe(550 + SMALL_DESKTOP_MIN_CHAT_WIDTH)
  })
})

describe('POO-398 复查 P2-1 — restore 落列前把列表宽钳到能放下', () => {
  it('clamps against the pane yield floor + sidebar column, keeping the GLOBAL 360 chat floor', () => {
    // 1280, pane closed, sidebar 236, chrome 18: max list width = 1280-236-18-360-6 = 660.
    expect(resolveSessionListRestoreMaxWidth({ shellWidth: 1280, rightPaneOpen: false, sidebarColumnPx: 236, chromePx: CHROME_PX })).toBe(660)
    // Pane open: the 240 yield floor is respected — 1280-240-236-18-360-6 = 420.
    expect(resolveSessionListRestoreMaxWidth({ shellWidth: 1280, rightPaneOpen: true, sidebarColumnPx: 236, chromePx: CHROME_PX })).toBe(420)
  })

  it('never returns less than the pane floor under extreme pressure (the caller clamps into the design band)', () => {
    expect(resolveSessionListRestoreMaxWidth({ shellWidth: 768, rightPaneOpen: true, sidebarColumnPx: 236, chromePx: CHROME_PX })).toBe(RIGHT_PANE_MIN_WIDTH)
  })

  it('a restored width at the clamp keeps the conversation at its floor', () => {
    const maxList = resolveSessionListRestoreMaxWidth({ shellWidth: 1280, rightPaneOpen: true, sidebarColumnPx: 236, chromePx: CHROME_PX })
    // Chat after the restored column: 1280 - paneFloor - (sidebar + list columns) ≥ 360.
    expect(1280 - RIGHT_PANE_MIN_WIDTH - (236 + maxList + 6) - 0).toBeGreaterThanOrEqual(MIN_CHAT_WIDTH)
  })
})

describe('POO-398 复查 P2-2 — S1 实时拖拽上限钳到空间可容纳的最大宽', () => {
  it('roomy width, pane closed: the 320 design cap binds (space allows more)', () => {
    expect(resolveSidebarDragMaxWidth({ shellWidth: 1440, sessionListColumnPx: LIST_COLUMN_PX, chromePx: CHROME_PX, rightPaneOpen: false, designMaxWidth: 320 })).toBe(320)
    expect(resolveSidebarDragMaxWidth({ shellWidth: 1024, sessionListColumnPx: LIST_COLUMN_PX, chromePx: CHROME_PX, rightPaneOpen: false, designMaxWidth: 320 })).toBe(320)
  })

  it('pressure width: the space cap narrows the drag range before a column can vanish mid-drag', () => {
    // Pane open at 1024: 1024-240-306-18-560-6 = -106 → AppShell maxes the
    // cap with the collapse threshold, so the drag can only collapse-preview.
    expect(resolveSidebarDragMaxWidth({ shellWidth: 1024, sessionListColumnPx: LIST_COLUMN_PX, chromePx: CHROME_PX, rightPaneOpen: true, designMaxWidth: 320 })).toBe(-106)
  })

  it('boundary: at the space cap both columns keep the chat yield floor; one pixel more would demote', () => {
    const cap = resolveSidebarDragMaxWidth({ shellWidth: 1440, sessionListColumnPx: LIST_COLUMN_PX, chromePx: CHROME_PX, rightPaneOpen: true, designMaxWidth: 320 })
    expect(cap).toBe(310)
    const bothColumns = (cap + 6) + LIST_COLUMN_PX + CHROME_PX
    expect(1440 - RIGHT_PANE_MIN_WIDTH - bothColumns).toBeGreaterThanOrEqual(SMALL_DESKTOP_MIN_CHAT_WIDTH)
    expect(1440 - RIGHT_PANE_MIN_WIDTH - bothColumns - 1).toBeLessThan(SMALL_DESKTOP_MIN_CHAT_WIDTH)
  })

  it('unmeasured width keeps the design cap', () => {
    expect(resolveSidebarDragMaxWidth({ shellWidth: 0, sessionListColumnPx: LIST_COLUMN_PX, chromePx: CHROME_PX, rightPaneOpen: false, designMaxWidth: 320 })).toBe(320)
  })
})
