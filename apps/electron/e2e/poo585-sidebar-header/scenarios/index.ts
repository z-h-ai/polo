/**
 * POO-585 sidebar-header scenario registry (U12 harness). Every SBH scenario
 * of the dispatch scope ships as status 'implemented' — the SBH→scenario
 * mapping table lives in the README next to the run commands.
 */
import type { Scenario } from './types'
import { TWO_ROWS_FILE_KINDS, TWO_ROWS_OFFICE_PATROL, TWO_ROWS_SUBSTATES, TWO_ROWS_CODE_JSON_PLAIN } from './two-rows'
import { TABS_LAYOUT_AND_CONTEXT_MENU, TABS_CONTEXT_MENU_GUARDS } from './tabs'
import { MENUS_PROJECT_LOCAL_ENTRY, MENUS_UNBOUND_MISSING } from './menu'
import { ZOOM_KEYBOARD_STEPS, ZOOM_PDF_200_REAL } from './zoom'
import { NARROW_END_STATES, NARROW_MARKER_YIELD } from './narrow'
import { POPOUT_TWO_ROWS, POPOUT_MIN_WIDTH } from './popout'
import { THEME_VISUAL_DARK_LIGHT, I18N_SEVEN_LANGS } from './theme-visual'
import { EDITOR_ROW2_CHIPS, EDITOR_HTML_ROUNDTRIP } from './editor-flow'

export const scenarios: Scenario[] = [
  TWO_ROWS_FILE_KINDS, // SBH-01/02/23 (+21 within assertTwoRows)
  TWO_ROWS_OFFICE_PATROL, // SBH-22
  TWO_ROWS_SUBSTATES, // SBH-16 (+ SBH-24 structural half)
  TWO_ROWS_CODE_JSON_PLAIN, // SBH-25
  TABS_LAYOUT_AND_CONTEXT_MENU, // SBH-07
  TABS_CONTEXT_MENU_GUARDS, // SBH-07/24 guards (review fix behavior)
  MENUS_PROJECT_LOCAL_ENTRY, // SBH-05/06
  MENUS_UNBOUND_MISSING, // SBH-24
  ZOOM_KEYBOARD_STEPS, // SBH-10
  ZOOM_PDF_200_REAL, // SBH-11
  NARROW_END_STATES, // SBH-14
  NARROW_MARKER_YIELD, // SBH-15
  POPOUT_TWO_ROWS, // SBH-08
  POPOUT_MIN_WIDTH, // SBH-19
  THEME_VISUAL_DARK_LIGHT, // SBH-17
  I18N_SEVEN_LANGS, // SBH-18
  EDITOR_ROW2_CHIPS, // SBH-12
  EDITOR_HTML_ROUNDTRIP, // SBH-13
]
