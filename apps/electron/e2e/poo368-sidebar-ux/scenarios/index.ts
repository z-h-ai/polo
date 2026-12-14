/**
 * POO-368 sidebar-UX scenario registry. SX-18/19 are NOT here (static gates
 * and the visual walkthrough belong to the mainline) — the visual CAPTURES
 * that feed SX-19's side-by-side are VISUAL-01.
 */
import type { Scenario } from './types'
import { SX01, SX02, SX03, SX06 } from './browser-area'
import { SX04, SX05, SX07, SX17, SX21 } from './park'
import { SX08, SX09, SX10, SX11, SX12, SX13, SX14, SX15 } from './file-page'
import { SX16, VISUAL, SX04R, SX12R } from './members-visual'

export const scenarios: Scenario[] = [
  SX01,
  SX02,
  SX03,
  SX04,
  SX05,
  SX06,
  SX07,
  SX08,
  SX09,
  SX10,
  SX11,
  SX12,
  SX13,
  SX14,
  SX15,
  SX16,
  SX17,
  SX21,
  VISUAL,
  SX04R,
  SX12R,
]
