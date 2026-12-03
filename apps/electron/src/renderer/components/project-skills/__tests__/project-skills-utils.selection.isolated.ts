import { describe, expect, it } from 'bun:test'
import {
  getProjectSkillErrorMessage,
  resolveProjectSkillsSelection,
} from '../project-skills-utils'

/**
 * POO-253 v2 (render-review R1) — the skills-view selection reduction and the
 * pskill error localization, as PURE units (no DOM mount needed).
 *
 * R1-1/R1-2: `resolveProjectSkillsSelection` is the single place deciding what
 * the skills view shows — desktop default-selects the first skill, compact
 * NEVER default-selects (the navigator list must stay the tappable surface —
 * a default selection would hide it behind the detail overlay, which the
 * compact branch renders with pointer-events:none + aria-hidden), and a
 * selection that vanished from the list falls back instead of stranding the
 * view on the wrong empty state.
 *
 * R1-5: `getProjectSkillErrorMessage` disambiguates pskill_revision_conflict
 * by surface — the review panel says the SUBMITTED PROPOSAL is stale, not
 * "discard your local copy".
 */

const t = (key: string) => key

function skills(ids: string[]) {
  return ids.map((id) => ({ id }))
}

describe('resolveProjectSkillsSelection (POO-253 v2 R1-1/R1-2)', () => {
  const view = { viewOpen: true, selectedSpaceSkillSlug: null, spaceSkills: [] }

  it('desktop default: opening with no selection picks the FIRST skill; empty roster lands on null (empty state)', () => {
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: null,
      skills: skills(['a', 'b', 'c']),
    })).toEqual({ projectSkillId: 'a', spaceSkillSlug: null })
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: null,
      skills: [],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null })
  })

  it('compact NEVER default-selects: the view opens onto the tappable navigator list', () => {
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: true,
      selectedProjectSkillId: null,
      skills: skills(['a', 'b']),
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null })
    // Zero skills behaves identically (nothing to select anywhere).
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: true,
      selectedProjectSkillId: null,
      skills: [],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null })
  })

  it('an EXPLICIT selection is honored on compact too (draft-card open / row tap)', () => {
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: true,
      selectedProjectSkillId: 'b',
      skills: skills(['a', 'b']),
    })).toEqual({ projectSkillId: 'b', spaceSkillSlug: null })
  })

  it('R1-2 invalidated selection: a deleted skill falls back — desktop to the first skill, compact back to the list', () => {
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: 'gone',
      skills: skills(['a', 'b']),
    })).toEqual({ projectSkillId: 'a', spaceSkillSlug: null })
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: true,
      selectedProjectSkillId: 'gone',
      skills: skills(['a', 'b']),
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null })
  })

  it('R1-2 the empty state means "no skills at all": deleting the LAST skill yields null on desktop too', () => {
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: 'last-one',
      skills: [],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null })
  })

  it('a closed view clears both selections', () => {
    expect(resolveProjectSkillsSelection({
      viewOpen: false,
      isCompact: false,
      selectedProjectSkillId: 'a',
      selectedSpaceSkillSlug: 'space-skill',
      skills: skills(['a']),
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null })
  })

  it('a live space-skill selection keeps the read-only detail and nulls the project id; a vanished slug falls back', () => {
    const spaceSkills = [{ slug: 'space-skill' }, { slug: 'another-space' }]
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: 'space-skill',
      skills: skills(['a']),
      spaceSkills,
    })).toEqual({ projectSkillId: null, spaceSkillSlug: 'space-skill' })
    // The space row disappeared (space roster changed): same fallback as R1-2.
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: 'space-skill',
      skills: skills(['a', 'b']),
      spaceSkills: [{ slug: 'another-space' }],
    })).toEqual({ projectSkillId: 'a', spaceSkillSlug: null })
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: true,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: 'space-skill',
      skills: skills(['a']),
      spaceSkills: [],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null })
  })
})

describe('getProjectSkillErrorMessage context (POO-253 v2 R1-5)', () => {
  const conflict = Object.assign(new Error('base version mismatch'), { code: 'pskill_revision_conflict' })

  it('review context maps pskill_revision_conflict to the dedicated proposal-stale key', () => {
    expect(getProjectSkillErrorMessage(conflict, t, { context: 'review' }))
      .toBe('projectSkills.errorRevisionConflictReview')
    expect(getProjectSkillErrorMessage(conflict, t, { context: 'review' }))
      .not.toBe('projectSkills.errorRevisionConflict')
  })

  it('default context keeps the local-copy wording; other codes are context-independent', () => {
    expect(getProjectSkillErrorMessage(conflict, t)).toBe('projectSkills.errorRevisionConflict')
    expect(getProjectSkillErrorMessage(conflict, t, { context: 'default' }))
      .toBe('projectSkills.errorRevisionConflict')
    const noteRequired = Object.assign(new Error('note required'), { code: 'pskill_note_required' })
    expect(getProjectSkillErrorMessage(noteRequired, t, { context: 'review' }))
      .toBe('projectSkills.errorNoteRequired')
    expect(getProjectSkillErrorMessage(new Error('nope'), t, { context: 'review' }))
      .toBe('projectSkills.errorGeneric')
  })
})
