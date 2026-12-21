/**
 * UEV-14/15 — seven-language parity for the new viewer chrome (setLang via
 * __harness, en must have no CJK) and the 25% narrow-width no-clip rule.
 * U0 PLACEHOLDER: fill at U11 (all units' controls must exist first).
 */
import type { Scenario } from './types'

export const I18N_LANGS: Scenario = {
  id: 'UEV-14',
  title: '七语言：setLang(en|ja) 后新控件 DOM 文本 = t(key)；en 下无 CJK（U11 后填充）',
  unit: 'U11',
  status: 'defined',
  async run(ctx) {
    void ctx
    throw new Error('UEV-14 not implemented yet — fill at U11. TODO: setLang + ariaSelector per new testid; compare against window.__harness.t(key).')
  },
}

export const NARROW_25: Scenario = {
  id: 'UEV-15',
  title: '最窄 25%：页码/缩放/复制控件 rect 非零且不出内框，可真实点击（U4/U5/U6b 后填充）',
  unit: 'U4',
  status: 'defined',
  async run(ctx) {
    void ctx
    throw new Error('UEV-15 not implemented yet — fill when the viewer chrome lands. TODO: set the width atom to the minimum ratio; rect checks per Plan §10 UEV-15; one real click each.')
  },
}
