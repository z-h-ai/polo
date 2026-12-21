/**
 * UEV-11 — ⌘F gating (U3): real ⌘F opens BrowserFindBar only on web tabs,
 * the pptx branch opens the search panel (after U6b).
 * U0 PLACEHOLDER: fill after U3/U6b.
 */
import type { Scenario } from './types'

export const FIND_GATING: Scenario = {
  id: 'UEV-11',
  title: '⌘F 门控：应用页签不出 FindBar；网页页签可用；PPT 页签开搜索面板（U3/U6b 后填充）',
  unit: 'U3',
  status: 'defined',
  async run(ctx) {
    void ctx
    throw new Error('UEV-11 not implemented yet — fill when U3 lands. TODO: real pressChord F+meta per tab kind; assert BrowserFindBar absence/presence; pptx branch after U6b.')
  },
}
