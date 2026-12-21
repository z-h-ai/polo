/**
 * UEV-10 — fullscreen preview zoom (U4+U9) on code blocks and file diffs.
 * U0 PLACEHOLDER: fill after U4/U9.
 */
import type { Scenario } from './types'

export const PREVIEW_ZOOM: Scenario = {
  id: 'UEV-10',
  title: '全屏预览放大：−/+ 生效，控件与右栏头部同一 testid（U4/U9 后填充）',
  unit: 'U9',
  status: 'defined',
  async run(ctx) {
    void ctx
    throw new Error('UEV-10 not implemented yet — fill when U4/U9 land. TODO: viewer-zoom(-in|-out) inside the fullscreen code preview; CSS zoom applied to the ContentFrame; embedded mode shows no control.')
  },
}
