import { describe, expect, it } from 'bun:test'
import {
  COMPACT_SHELL_WIDTH,
  isRightPanePressureBand,
  MIN_CHAT_WIDTH,
  resolveLeftColumnDragMaxWidth,
  resolveRightPaneMinChatWidth,
  resolveRightPaneYieldEpisode,
  RIGHT_PANE_MIN_WIDTH,
  RIGHT_PANE_YIELD_EXIT_HYSTERESIS_PX,
  resolveSessionListRestoreMaxWidth,
  resolveSessionListSpace,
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

  it('a pure file-preview pane (foldable: false) never arms the fold — the list floats, S1 follows its preference (终审 P2-A)', () => {
    // Same geometry as the fold case above: without a foldable area the
    // derivation measures against the pane narrowed to its 240 floor and
    // floats the list; the S1 column follows the user preference (P2-A —
    // S1+list+pane no longer lose BOTH columns). No fold flag, no toast.
    expect(derive({ shellWidth: 1024, rightPaneOpen: true, rightPaneFoldable: false })).toEqual({
      form: 'overlay',
      sidebarColumnVisible: true,
      rightPaneMustCollapse: false,
    })
    expect(derive({ shellWidth: 800, rightPaneOpen: true, rightPaneFoldable: false })).toEqual({
      form: 'overlay',
      sidebarColumnVisible: true,
      rightPaneMustCollapse: false,
    })
    // S1 OFF stays off (the preference is the source).
    expect(derive({ shellWidth: 1024, rightPaneOpen: true, rightPaneFoldable: false, sidebarColumnPx: 0 }).sidebarColumnVisible).toBe(false)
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

describe('POO-398 复查 P2-2 + 复审 P3 — 两条左分隔条对称的空间上限', () => {
  const SIDEBAR_COLUMN_PX = 220 + 6

  it('S1 drag, roomy width, pane closed: the 320 design cap binds (space allows more)', () => {
    expect(resolveLeftColumnDragMaxWidth({ shellWidth: 1440, otherColumnPx: LIST_COLUMN_PX, chromePx: CHROME_PX, rightPaneOpen: false, designMaxWidth: 320 })).toBe(320)
    expect(resolveLeftColumnDragMaxWidth({ shellWidth: 1024, otherColumnPx: LIST_COLUMN_PX, chromePx: CHROME_PX, rightPaneOpen: false, designMaxWidth: 320 })).toBe(320)
  })

  it('S1 drag, pressure width: the space cap narrows the drag range before a column can vanish mid-drag', () => {
    // Pane open at 1024: 1024-240-306-18-560-6 = -106 → AppShell maxes the
    // cap with the collapse threshold, so the drag can only collapse-preview.
    expect(resolveLeftColumnDragMaxWidth({ shellWidth: 1024, otherColumnPx: LIST_COLUMN_PX, chromePx: CHROME_PX, rightPaneOpen: true, designMaxWidth: 320 })).toBe(-106)
  })

  it('S1 drag boundary: at the space cap both columns keep the chat yield floor; one pixel more would demote', () => {
    const cap = resolveLeftColumnDragMaxWidth({ shellWidth: 1440, otherColumnPx: LIST_COLUMN_PX, chromePx: CHROME_PX, rightPaneOpen: true, designMaxWidth: 320 })
    expect(cap).toBe(310)
    const bothColumns = (cap + 6) + LIST_COLUMN_PX + CHROME_PX
    expect(1440 - RIGHT_PANE_MIN_WIDTH - bothColumns).toBeGreaterThanOrEqual(SMALL_DESKTOP_MIN_CHAT_WIDTH)
    expect(1440 - RIGHT_PANE_MIN_WIDTH - bothColumns - 1).toBeLessThan(SMALL_DESKTOP_MIN_CHAT_WIDTH)
  })

  it('session-list drag (复审 P3 mirror): the space cap keeps the S1 column instead of demoting it mid-drag', () => {
    // Pane closed at 900 with the S1 column (226+6) up: max list width =
    // 900-226-18-360-6 = 290 → below the design 480; dragging to the cap
    // keeps 900 - bothColumns ≥ 360.
    const cap = resolveLeftColumnDragMaxWidth({ shellWidth: 900, otherColumnPx: SIDEBAR_COLUMN_PX, chromePx: CHROME_PX, rightPaneOpen: false, designMaxWidth: 480 })
    expect(cap).toBe(290)
    const bothColumns = SIDEBAR_COLUMN_PX + (cap + 6) + CHROME_PX
    expect(900 - bothColumns).toBeGreaterThanOrEqual(MIN_CHAT_WIDTH)
    expect(900 - bothColumns - 1).toBeLessThan(MIN_CHAT_WIDTH)
    // Pane open at 1280: 1280-240-226-18-560-6 = 230 → S1 keeps its column.
    expect(resolveLeftColumnDragMaxWidth({ shellWidth: 1280, otherColumnPx: SIDEBAR_COLUMN_PX, chromePx: CHROME_PX, rightPaneOpen: true, designMaxWidth: 480 })).toBe(230)
  })

  it('the other column occupying no layout (overlay form) passes 0 — the cap is not over-narrowed', () => {
    expect(resolveLeftColumnDragMaxWidth({ shellWidth: 1024, otherColumnPx: 0, chromePx: CHROME_PX, rightPaneOpen: false, designMaxWidth: 480 })).toBe(480)
  })

  it('unmeasured width keeps the design cap', () => {
    expect(resolveLeftColumnDragMaxWidth({ shellWidth: 0, otherColumnPx: LIST_COLUMN_PX, chromePx: CHROME_PX, rightPaneOpen: false, designMaxWidth: 320 })).toBe(320)
  })
})

describe('POO-398 终审 P2-B — 让位优先级对齐 Q6-A（折叠先于列表浮层）', () => {
  it('S1 up, 1100 wide, real list column: fold+toast and BOTH columns keep (Q6-A order; P2-A: sidebar stays true)', () => {
    // The list is a REAL column (auto mode, preference width): the chain
    // folds the pane FIRST — 1100-240-556 = 304 < 560 → fold; post-fold
    // 1100-556 = 544 ≥ 360 → S1+list both keep (sidebar true, P2-A).
    const out = derive({ shellWidth: 1100, rightPaneOpen: true })
    expect(out.rightPaneMustCollapse).toBe(true)
    expect(out.form).toBe('column')
    expect(out.sidebarColumnVisible).toBe(true)
    expect(1100 - BOTH_COLUMNS).toBeGreaterThanOrEqual(MIN_CHAT_WIDTH)
  })

  it('S1 off, real list column, 818–1124: fold+toast+list keeps (LSB-03 literal behavior)', () => {
    // The list keeps its column through the fold (post-fold width-list ≥ 360),
    // so the verdict measures the REAL both-column layout — the pane folds at
    // every width below 1124.
    for (const w of [818, 900, 1000, 1100]) {
      const out = derive({ shellWidth: w, rightPaneOpen: true, sidebarColumnPx: 0 })
      expect(out.rightPaneMustCollapse).toBe(true)
      expect(out.form).toBe('column')
      // The list keeps its column after the fold: width-listOnly ≥ 360.
      expect(w - LIST_ONLY).toBeGreaterThanOrEqual(MIN_CHAT_WIDTH)
    }
  })

  it('S1 off, real list column, 1000/1100 stay no-fold when the list FLOATS (collapsed input 0 — the 终审 P1 case)', () => {
    // The caller feeds list 0 (stored collapsed preference): the verdict
    // measures S1+chrome only → 742/842 ≥ 560 → the pane opens without a
    // fold+toast.
    for (const w of [1000, 1100]) {
      const out = derive({ shellWidth: w, rightPaneOpen: true, sidebarColumnPx: 0, sessionListColumnPx: 0 })
      expect(out.rightPaneMustCollapse).toBe(false)
    }
  })

  it('narrower (fold still insufficient): the list demotes to overlay — 折叠后仍不足 → 列表浮层', () => {
    // S1 off, wide list 480+gap: post-fold 800-504 = 296 < 360 → the list
    // cannot keep its column even after the fold → the verdict measures list 0
    // (542 < 560 → fold) and the output form is the post-fold overlay.
    const out = derive({ shellWidth: 800, rightPaneOpen: true, sidebarColumnPx: 0, sessionListColumnPx: 480 + 6 })
    expect(out.rightPaneMustCollapse).toBe(true)
    expect(out.form).toBe('overlay')
    // Just above the fold edge (840: post-fold 336 < 360 → the list still
    // floats, but the pane now fits beside it — no fold, no toast).
    const edge = derive({ shellWidth: 840, rightPaneOpen: true, sidebarColumnPx: 0, sessionListColumnPx: 480 + 6 })
    expect(edge.rightPaneMustCollapse).toBe(false)
    expect(edge.form).toBe('overlay')
  })

  it('1000 with S1 up still folds — real pressure (1000-240-556=204<560), output form re-derived post-fold', () => {
    const out = derive({ shellWidth: 1000, rightPaneOpen: true })
    expect(out.rightPaneMustCollapse).toBe(true)
    expect(out.form).toBe('column')
    expect(out.sidebarColumnVisible).toBe(true)
    expect(1000 - BOTH_COLUMNS).toBeGreaterThanOrEqual(MIN_CHAT_WIDTH)
  })

  it('collapsed preference fed as list 0 (caller input ①): 900/1100 with S1 off open the pane without folding', () => {
    for (const w of [900, 1100]) {
      const out = derive({ shellWidth: w, rightPaneOpen: true, sidebarColumnPx: 0, sessionListColumnPx: 0 })
      expect(out.rightPaneMustCollapse).toBe(false)
    }
  })

  it('collapsed preference, 800 wide, S1 off: ONE first fold (real 560-band pressure 542<560) but the hard floor (542≥360) never re-folds', () => {
    const out = derive({ shellWidth: 800, rightPaneOpen: true, sidebarColumnPx: 0, sessionListColumnPx: 0 })
    expect(out.rightPaneMustCollapse).toBe(true)
    // The hard-floor predicate with the same real occupancy: no re-arm.
    expect(isRightPanePressureBand({ shellWidth: 800, preferredLeftColumnsPx: CHROME_PX })).toBe(true)
    expect(800 - RIGHT_PANE_MIN_WIDTH - CHROME_PX).toBeGreaterThanOrEqual(MIN_CHAT_WIDTH)
  })

  it('non-overlay forms keep the original verdict (both columns measured as before)', () => {
    // 1024, S1 up, pane open: column form → the original inflated-verdict math
    // still folds (real: pane@240 + both columns cannot keep 560).
    expect(derive({ shellWidth: 1024, rightPaneOpen: true })).toEqual({
      form: 'column',
      sidebarColumnVisible: true,
      rightPaneMustCollapse: true,
    })
  })
})

describe('POO-398 复审 P2-N1 — 让位回合状态机（新压力事件重新武装）', () => {
  const episode = (overrides: Partial<Parameters<typeof resolveRightPaneYieldEpisode>[0]> = {}) =>
    resolveRightPaneYieldEpisode({
      compact: false,
      armed: false,
      episodeWidth: 0,
      episodeKey: 'sess-A|true',
      surfaceKey: 'sess-A|true',
      shellWidth: 900,
      pressureBand: true,
      hardFloorBreaking: false,
      mustCollapse: true,
      hasSession: true,
      areaCollapsed: false,
      foldPending: false,
      ...overrides,
    })

  it('first pressure event folds and arms the episode at the current width', () => {
    const out = episode()
    expect(out.fold).toBe(true)
    expect(out.armed).toBe(true)
    expect(out.episodeWidth).toBe(900)
  })

  it('same surface + same band: a manual re-expand is NOT fought (fold stays mute while armed)', () => {
    // Armed after the first fold; the user re-expanded (areaCollapsed false
    // again) and mustCollapse is true — the width key + same surface keeps
    // the episode armed, no refold, no second toast.
    const out = episode({ armed: true, episodeWidth: 900, mustCollapse: true })
    expect(out.fold).toBe(false)
    expect(out.armed).toBe(true)
  })

  it('P2-N1 ① session switch re-arms: the next session with an open area folds again', () => {
    const out = episode({ armed: true, episodeWidth: 900, surfaceKey: 'sess-B|true' })
    // The re-arm manifests as FOLD happening (the muted event fires again);
    // the returned armed=true is the POST state for the new identity.
    expect(out.fold).toBe(true)
    expect(out.armed).toBe(true)
    expect(out.episodeKey).toBe('sess-B|true')
    expect(out.episodeWidth).toBe(900)
  })

  it('P2-N1 ② S1 preference change re-arms (LSB-03 second time still folds)', () => {
    // First episode folded with the S1 preference on…
    const first = episode({ armed: true, episodeWidth: 900 })
    expect(first.fold).toBe(false)
    // …the user then toggles the S1 preference — a real intent change flips
    // the surface key: the next pressure event folds+toasts again. (Column
    // WIDTH changes no longer flip the key — 终审 P2: mid-gesture width drift
    // is judged by the width key / band / hard floor instead.)
    const second = episode({ armed: true, episodeWidth: 900, surfaceKey: 'sess-A|false' })
    expect(second.fold).toBe(true)
    expect(second.armed).toBe(true)
  })

  it('P2-N1 ③ hard 360 floor breaking re-arms: a manual re-expand dragged narrower folds+toasts again', () => {
    // Armed episode at 900; the user re-expanded (not fought), then dragged
    // the window narrower until even pane@240 + columns cannot keep 360.
    const out = episode({
      armed: true,
      episodeWidth: 900,
      shellWidth: 768,
      hardFloorBreaking: true,
    })
    expect(out.fold).toBe(true)
    expect(out.armed).toBe(true)
    expect(out.episodeWidth).toBe(768)
  })

  it('width exit (+24px hysteresis) still clears the episode when nothing else changed', () => {
    const out = episode({
      armed: true,
      episodeWidth: 900,
      shellWidth: 930,
      pressureBand: false,
      mustCollapse: false,
    })
    expect(out.armed).toBe(false)
    expect(out.fold).toBe(false)
    // …but clearing inside the band (+ <24px) keeps it armed.
    const held = episode({ armed: true, episodeWidth: 900, shellWidth: 915, pressureBand: false, mustCollapse: false })
    expect(held.armed).toBe(true)
    const inBand = episode({ armed: true, episodeWidth: 900, shellWidth: 1200, pressureBand: true, mustCollapse: false })
    expect(inBand.armed).toBe(true)
  })

  it('no session, collapsed area, or hard-floor pane-folded state never double-folds', () => {
    expect(episode({ armed: false, hasSession: false }).fold).toBe(false)
    expect(episode({ armed: false, areaCollapsed: true }).fold).toBe(false)
    // Armed + area already collapsed (the fold landed): no refold while the
    // surface stays the same.
    expect(episode({ armed: true, episodeWidth: 900, areaCollapsed: true }).fold).toBe(false)
  })

  it('compact resets the episode entirely', () => {
    const out = episode({ compact: true, armed: true, episodeWidth: 900 })
    expect(out.armed).toBe(false)
    expect(out.episodeWidth).toBe(0)
    expect(out.fold).toBe(false)
  })

  it('终审 P2 in-flight guard: a pending fold IPC swallows the fold until it resolves', () => {
    // setCollapsed unresolved (mid-gesture key flip / StrictMode double run):
    // no second fold fires and the episode does NOT arm (it stays judgeable).
    const held = episode({ armed: false, foldPending: true })
    expect(held.fold).toBe(false)
    expect(held.armed).toBe(false)
    // Once the IPC resolves the judge fires normally.
    const after = episode({ armed: false, foldPending: false })
    expect(after.fold).toBe(true)
    expect(after.armed).toBe(true)
    // An armed episode with a pending fold is held, not re-fired.
    const armedPending = episode({ armed: true, episodeWidth: 900, foldPending: true })
    expect(armedPending.fold).toBe(false)
    expect(armedPending.armed).toBe(true)
  })
})
