/**
 * UEV-07 — PPT chrome (U6a+U6b): thumbnails rail to slide 3 (「3 / 12」),
 * search 「预算」 hits slides 3 and 7, jump + .polo-pptx-search-hit overlay.
 *
 * U0 PLACEHOLDER: fill after U6a/U6b. The committed fixture
 * fixtures/deck-budget-12.pptx already guarantees 「预算」 on slides 3 and 7.
 */
import type { Scenario } from './types'

export const PPTX_CHROME: Scenario = {
  id: 'UEV-07',
  title: 'PPT：缩略图跳第 3 页（3 / 12）、搜索「预算」第 3/7 页、高亮（U6b 后填充）',
  unit: 'U6',
  status: 'defined',
  async run(ctx) {
    void ctx
    throw new Error('UEV-07 not implemented yet — fill this scenario when U6a/U6b land. TODO: office-thumb-<n> click → office-page-indicator 3 / 12; office-search-input 「预算」 → office-search-results pages [3,7]; click hit → goToSlide + .polo-pptx-search-hit.')
  },
}
