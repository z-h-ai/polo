import { describe, expect, it } from 'bun:test'
import {
  MIN_CHAT_WIDTH,
  RIGHT_PANE_MIN_WIDTH,
  SMALL_DESKTOP_MIN_CHAT_WIDTH,
  resolveSessionListSpace,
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
  })
})
