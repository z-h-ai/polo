/**
 * POO-668 C1 · AC-C1-6 — computeCapabilityToolsEligibility 真值表。
 *
 * plan 定案公式逐格：desktop 主会话真；edit-popover/mini/hidden 假；
 * headless 仅配对真；messaging/automation/internal 假；空间不匹配假。
 * 刻意不复用 request_user_input 的 edit-popover 例外（POO-504 不扩大）。
 */

import { describe, expect, it } from 'bun:test'
import { computeCapabilityToolsEligibility } from '../capability-eligibility'

const SPACE = 'space-a'

function eligible(overrides: Partial<Parameters<typeof computeCapabilityToolsEligibility>[0]> = {}): boolean {
  return computeCapabilityToolsEligibility({
    invocationSource: 'desktop',
    hidden: false,
    isMini: false,
    sessionProductSpaceId: SPACE,
    activeProductSpaceId: SPACE,
    pairedCaller: false,
    ...overrides,
  })
}

describe('computeCapabilityToolsEligibility — AC-C1-6 真值表', () => {
  it('desktop 主会话（绑当前空间，非隐藏非迷你）→ true', () => {
    expect(eligible()).toBe(true)
  })

  it('edit-popover 例外不适用：hidden+mini 的 desktop 回合 → false（无 origin 豁免）', () => {
    // 与 computeRequestUserInputEligibility 的关键差异：能力门没有
    // edit-popover carve-out，hidden/mini 一律假。
    expect(eligible({ hidden: true, isMini: true })).toBe(false)
    expect(eligible({ hidden: true })).toBe(false)
    expect(eligible({ isMini: true })).toBe(false)
  })

  it('headless 仅配对真；未配对 headless 假', () => {
    expect(eligible({ invocationSource: 'headless', pairedCaller: true })).toBe(true)
    expect(eligible({ invocationSource: 'headless', pairedCaller: false })).toBe(false)
    expect(eligible({ invocationSource: 'headless' })).toBe(false)
  })

  it('messaging / automation / internal → false', () => {
    expect(eligible({ invocationSource: 'messaging' })).toBe(false)
    expect(eligible({ invocationSource: 'automation' })).toBe(false)
    expect(eligible({ invocationSource: 'internal' })).toBe(false)
    expect(eligible({ invocationSource: undefined })).toBe(false)
  })

  it('空间不匹配 / 未绑定空间 → false（含配对 headless）', () => {
    expect(eligible({ sessionProductSpaceId: 'other-space' })).toBe(false)
    expect(eligible({ sessionProductSpaceId: null })).toBe(false)
    expect(eligible({ sessionProductSpaceId: undefined })).toBe(false)
    expect(eligible({ activeProductSpaceId: null })).toBe(false)
    expect(eligible({ sessionProductSpaceId: 'other-space', invocationSource: 'headless', pairedCaller: true })).toBe(false)
  })
})
