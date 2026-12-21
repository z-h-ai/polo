/**
 * UEV-13 — the standalone window carrier (U3/U5/U6b/U8 interplay): paging,
 * zoom, ⌘F search and copy inside the carrier page.
 * U0 PLACEHOLDER: fill after U5/U6b/U8 (U0's REPRO-P4 already covers the
 * popout → ⌘W → 收回 + toast chain).
 */
import type { Scenario } from './types'

export const POPOUT_CARRIER: Scenario = {
  id: 'UEV-13',
  title: '独立窗口：carrier 内翻页/缩放/⌘F/复制（U5/U6b/U8 后填充）',
  unit: 'U13',
  status: 'defined',
  async run(ctx) {
    void ctx
    throw new Error('UEV-13 not implemented yet — fill when U5/U6b/U8 land. TODO: popOut → carrierClick drivers inside the carrier webContents (no __harness bridge there).')
  },
}
