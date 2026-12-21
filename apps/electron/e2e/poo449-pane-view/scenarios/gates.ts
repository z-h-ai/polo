/**
 * UEV-16 — the render gates stay shut: sparse 101MB pdf / 26MiB xlsx (main
 * generates them at startup as runtime sparse fixtures) still show
 * browser-area-file-too-large; the xlsx text version; no console error.
 * U0 PLACEHOLDER: fill after U5/U6b (the new viewer testids must exist to
 * assert their ABSENCE).
 */
import type { Scenario } from './types'

export const RENDER_GATES: Scenario = {
  id: 'UEV-16',
  title: '渲染门：101MB pdf / 26MiB xlsx 出 too-large；新查看器 testid 不出现（U5/U6b 后填充）',
  unit: 'U5',
  status: 'defined',
  async run(ctx) {
    void ctx
    throw new Error('UEV-16 not implemented yet — fill after U5/U6b. TODO: open fixtures/too-large-101mb.pdf → browser-area-file-too-large; too-large-26mib.xlsx → text version; assert new viewer testids absent + no console errors.')
  },
}
