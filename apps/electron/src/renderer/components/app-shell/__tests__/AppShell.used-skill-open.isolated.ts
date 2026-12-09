/**
 * POO-293: a turn's「已使用技能」click must resolve against the
 * AUTHORITATIVE project-skill list. B3 (P1-B) replaces the old
 * refresh-then-select wiring: consuming `refreshProjectSkills()`'s promise
 * raced the view-open refresh effect (the newer refresh's monotonic ticket
 * wins, the handler's refresh is judged stale and returns the OLD closure
 * list), so the click read a stale list — the target scenario (list not yet
 * loaded / skill created elsewhere) still fell back to the first row, and
 * the common desktop path flashed the first row before switching.
 *
 * The selection logic now lives in pure functions next to the other
 * project-skills selection reducers (`project-skills-utils.ts`):
 * - `resolveUsedSkillSelectDecision(list, id)` — id already in the CURRENT
 *   list → select synchronously (no flicker); not present → park it.
 * - `reducePendingUsedSkillSelect(pending, event)` — a list update that
 *   contains the parked id selects and clears it; view close / project
 *   switch clear it; the parking expires after 10s so a list that never
 *   loads cannot leave it behind. A second click overwrites the parking
 *   (last click wins) because the handler replaces the state wholesale.
 *
 * These tests assert the extracted BEHAVIOR — they load no AppShell module
 * graph. POO-293 B5 (复查 P3) adds ONE scoped exception: the 后点的赢 fix
 * lives in AppShell WIRING (the click handler and the manual row click), which
 * the pure reducers cannot observe, so the final describe below reads the
 * AppShell source for exactly those two clearing sites — no other wiring is
 * source-asserted (the B3 wholesale raw-source contract stays gone).
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'bun:test'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import {
  USED_SKILL_SELECT_TIMEOUT_MS,
  freshProjectSkillsContainId,
  reducePendingUsedSkillSelect,
  resolveUsedSkillSelectDecision,
  type PendingUsedSkillSelect,
} from '../../project-skills/project-skills-utils'

setupI18n()

function skills(ids: string[]) {
  return ids.map((id) => ({ id }))
}

describe('freshProjectSkillsContainId (POO-293 review P2-4, moved from AppShell)', () => {
  it('true when the list contains the id', () => {
    expect(freshProjectSkillsContainId([{ id: 'ps-1' }, { id: 'ps-2' }], 'ps-2')).toBe(true)
  })

  it('false when the list does NOT contain the id — no selection', () => {
    expect(freshProjectSkillsContainId([{ id: 'ps-1' }, { id: 'ps-2' }], 'ghost-id')).toBe(false)
  })

  it('false on an empty list (list not loaded / load failed)', () => {
    expect(freshProjectSkillsContainId([], 'ps-1')).toBe(false)
  })
})

describe('resolveUsedSkillSelectDecision (POO-293 B3 P1-B)', () => {
  it('list already contains the id → select synchronously, nothing parked', () => {
    const decision = resolveUsedSkillSelectDecision(skills(['ps-1', 'ps-2']), 'ps-2')
    expect(decision.selectNow).toBe('ps-2')
    expect(decision.pending).toBeNull()
  })

  it('list does not contain the id → park the id (no selection yet, no stale-list consumption)', () => {
    const decision = resolveUsedSkillSelectDecision(skills(['ps-1']), 'ps-new')
    expect(decision.selectNow).toBeNull()
    expect(decision.pending).not.toBeNull()
    expect(decision.pending!.skillId).toBe('ps-new')
    expect(typeof decision.pending!.requestedAt).toBe('number')
  })

  it('empty list (not loaded / failed) → park, never fall back to the first row', () => {
    const decision = resolveUsedSkillSelectDecision([], 'ps-1')
    expect(decision.selectNow).toBeNull()
    expect(decision.pending!.skillId).toBe('ps-1')
  })

  it('a second click produces a fresh parking — the handler replaces the state, so the LAST click wins', () => {
    const first = resolveUsedSkillSelectDecision([], 'ps-1').pending!
    const second = resolveUsedSkillSelectDecision([], 'ps-2').pending!
    expect(second.skillId).toBe('ps-2')
    expect(second.requestedAt).toBeGreaterThanOrEqual(first.requestedAt)
    // Reducing the REPLACED parking must target the last-clicked id only.
    const consumed = reducePendingUsedSkillSelect(second, {
      type: 'list-updated',
      list: skills(['ps-1', 'ps-2']),
      now: second.requestedAt + 1,
    })
    expect(consumed.selectNow).toBe('ps-2')
  })
})

describe('reducePendingUsedSkillSelect (POO-293 B3 P1-B)', () => {
  function parked(skillId = 'ps-1', requestedAt = 1_000): PendingUsedSkillSelect {
    return { skillId, requestedAt }
  }

  it('a list update containing the parked id selects it and clears the parking', () => {
    const decision = reducePendingUsedSkillSelect(parked(), {
      type: 'list-updated',
      list: skills(['ps-1', 'ps-2']),
      now: 1_500,
    })
    expect(decision.selectNow).toBe('ps-1')
    expect(decision.pending).toBeNull()
  })

  it('a list update NOT containing the parked id keeps it parked (next refresh may land it)', () => {
    const decision = reducePendingUsedSkillSelect(parked(), {
      type: 'list-updated',
      list: skills(['ps-2']),
      now: 1_500,
    })
    expect(decision.selectNow).toBeNull()
    expect(decision.pending).toEqual(parked())
  })

  it(`expires after ${USED_SKILL_SELECT_TIMEOUT_MS}ms — a list that never loads cannot leave the parking behind`, () => {
    const expiredAt = 1_000 + USED_SKILL_SELECT_TIMEOUT_MS + 1
    const onListUpdate = reducePendingUsedSkillSelect(parked('ps-1', 1_000), {
      type: 'list-updated',
      list: skills(['ps-1']),
      now: expiredAt,
    })
    expect(onListUpdate.selectNow).toBeNull()
    expect(onListUpdate.pending).toBeNull()
    // The timer-driven expiry check clears it too.
    const onExpireCheck = reducePendingUsedSkillSelect(parked('ps-1', 1_000), {
      type: 'expire-check',
      now: expiredAt,
    })
    expect(onExpireCheck.selectNow).toBeNull()
    expect(onExpireCheck.pending).toBeNull()
    // Just inside the window the parking survives an expire-check.
    const inside = reducePendingUsedSkillSelect(parked('ps-1', 1_000), {
      type: 'expire-check',
      now: 1_000 + USED_SKILL_SELECT_TIMEOUT_MS - 1,
    })
    expect(inside.pending).toEqual(parked())
  })

  it('closing the skills view clears the parking', () => {
    const decision = reducePendingUsedSkillSelect(parked(), { type: 'view-closed' })
    expect(decision.selectNow).toBeNull()
    expect(decision.pending).toBeNull()
  })

  it('switching the project clears the parking', () => {
    const decision = reducePendingUsedSkillSelect(parked(), { type: 'project-changed' })
    expect(decision.selectNow).toBeNull()
    expect(decision.pending).toBeNull()
  })

  it('no parking → nothing to do', () => {
    const decision = reducePendingUsedSkillSelect(null, {
      type: 'list-updated',
      list: skills(['ps-1']),
      now: 2_000,
    })
    expect(decision.selectNow).toBeNull()
    expect(decision.pending).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// POO-293 B5 (复查 P3): 后点的赢. The B3 wiring only replaced the parking
// when a click PARKED (`if (decision.pending) set...`) — a click that HIT the
// current list (synchronous selection) left an EARLIER parking alive, so a
// later refreshed list that gained the 先点 id would select it and switch the
// view back from the skill the user actually opened. B5: the hit branch
// clears the parking explicitly, and a manual list-row pick clears it too.
// ---------------------------------------------------------------------------

describe('used-skill click 后点的赢 (POO-293 B5 P3)', () => {
  it('sequence contract: click A parks → click B hits — B carries pending:null, so applying it clears A', () => {
    // First click: A absent from the current list → parked.
    const clickA = resolveUsedSkillSelectDecision(skills(['ps-loaded']), 'ps-A')
    expect(clickA.selectNow).toBeNull()
    expect(clickA.pending!.skillId).toBe('ps-A')
    // The stale-parking regression made concrete: had A's parking survived
    // the B click, THIS reduction — fired by the next list refresh that
    // finally contains A — would re-select A over the user's B.
    const staleReselect = reducePendingUsedSkillSelect(clickA.pending!, {
      type: 'list-updated',
      list: skills(['ps-loaded', 'ps-A']),
      now: clickA.pending!.requestedAt + 1,
    })
    expect(staleReselect.selectNow).toBe('ps-A')

    // Second click: B IS in the current list → synchronous selection and a
    // null parking. The shell's B5 wiring applies the hit explicitly
    // (setPendingUsedSkillSelect(null)), so A's parking is gone and the
    // stale re-select above can never fire.
    const clickB = resolveUsedSkillSelectDecision(skills(['ps-loaded', 'ps-B']), 'ps-B')
    expect(clickB.selectNow).toBe('ps-B')
    expect(clickB.pending).toBeNull()
  })

  it('wiring (scoped raw-source): the sync-hit branch and the manual row click explicitly clear the parking', () => {
    // The one deliberate exception to this file's behavior-only rule: the B5
    // fix is shell wiring the pure reducers cannot see. Removing either
    // clearing site must turn this test red.
    const source = readFileSync(new URL('../AppShell.tsx', import.meta.url), 'utf8')
    // The used-skill click handler clears the parking on a synchronous hit…
    const clickHandler = source.slice(
      source.indexOf('resolveUsedSkillSelectDecision(projectSkillsList, skillId)'),
      source.indexOf('if (decision.pending) setPendingUsedSkillSelect(decision.pending)')
    )
    expect(clickHandler).toContain('setSelectedProjectSkillId(decision.selectNow)')
    expect(clickHandler).toContain('setPendingUsedSkillSelect(null)')
    // …and the manual list-row pick clears it as well.
    const rowPick = source.slice(
      source.indexOf('onSelectSkill={(skill) => {'),
      source.indexOf('onSelectSpaceSkill=')
    )
    expect(rowPick).toContain('setSelectedProjectSkillId(skill.id)')
    expect(rowPick).toContain('setPendingUsedSkillSelect(null)')
  })
})
