import { describe, expect, it } from 'bun:test'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import {
  formatSkillRelativeTime,
  getProjectSkillErrorMessage,
  resolveProjectSkillsSelection,
} from '../project-skills-utils'

setupI18n()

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

// ============================================================================
// POO-253 v2 (E2E follow-up to R1-1/R1-2): the view can OPEN against a STALE
// list (e.g. the previous session deleted every skill) and the "view opened"
// refresh lands AFTER open. The reduction must self-heal at the moment the
// refreshed list arrives — the desktop never shows "list rows + empty state"
// side by side, and compact never sprains a selection out of the stale list.
// ============================================================================

describe('resolveProjectSkillsSelection — stale-open refresh timing (P2-1 trigger shape)', () => {
  it('desktop: open against a stale empty list stays empty UNTIL the refresh lands, then auto-selects the first row', () => {
    // Step 1 — view opens while projectSkillsList is still stale (0 skills):
    // the empty state is correct HERE (the list really is empty as far as the
    // shell knows).
    const stepOne = resolveProjectSkillsSelection({
      viewOpen: true,
      isCompact: false,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: null,
      skills: [],
    })
    expect(stepOne).toEqual({ projectSkillId: null, spaceSkillSlug: null })

    // Step 2 — refreshProjectSkills() lands with 1+ skills (same open session,
    // nothing selected in between): the reduction picks the first row, so the
    // list rows and the main-area empty state can never coexist.
    const stepTwo = resolveProjectSkillsSelection({
      viewOpen: true,
      isCompact: false,
      selectedProjectSkillId: stepOne.projectSkillId,
      selectedSpaceSkillSlug: null,
      skills: skills(['fresh-1', 'fresh-2']),
    })
    expect(stepTwo).toEqual({ projectSkillId: 'fresh-1', spaceSkillSlug: null })
  })

  it('desktop: the refresh lands but the project is still empty — the empty state remains (and is now TRUE)', () => {
    expect(resolveProjectSkillsSelection({
      viewOpen: true,
      isCompact: false,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: null,
      skills: [],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null })
  })

  it('desktop: the selected skill vanished while the view was closed — reopening re-selects the first remaining row', () => {
    // Selection state survives the view being closed; on reopen the stale id
    // no longer exists → first skill wins, never the wrong empty state.
    expect(resolveProjectSkillsSelection({
      viewOpen: true,
      isCompact: false,
      selectedProjectSkillId: 'deleted-while-away',
      selectedSpaceSkillSlug: null,
      skills: skills(['survivor']),
    })).toEqual({ projectSkillId: 'survivor', spaceSkillSlug: null })
  })

  it('compact: the refresh lands with rows but the list stays the foreground — no auto-selection', () => {
    const stepOne = resolveProjectSkillsSelection({
      viewOpen: true,
      isCompact: true,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: null,
      skills: [],
    })
    expect(stepOne).toEqual({ projectSkillId: null, spaceSkillSlug: null })
    // Rows arrived — compact still shows the navigator list (explicit taps
    // select; nothing is selected on the user's behalf).
    expect(resolveProjectSkillsSelection({
      viewOpen: true,
      isCompact: true,
      selectedProjectSkillId: stepOne.projectSkillId,
      selectedSpaceSkillSlug: null,
      skills: skills(['fresh-1']),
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

  it('pskill_local_state_unknown maps to the dedicated discard-first key in every context', () => {
    const localStateUnknown = Object.assign(new Error('local state unknown'), { code: 'pskill_local_state_unknown' })
    expect(getProjectSkillErrorMessage(localStateUnknown, t)).toBe('projectSkills.errorLocalStateUnknown')
    expect(getProjectSkillErrorMessage(localStateUnknown, t, { context: 'review' }))
      .toBe('projectSkills.errorLocalStateUnknown')
  })
})

describe('formatSkillRelativeTime (POO-253 v2 R2-15)', () => {
  it('matches the confirmed mock — 「20 分钟前」, never the compact 「20分」', async () => {
    await i18n.changeLanguage('zh-Hans')
    const twentyMinutesAgo = new Date(Date.now() - 20 * 60 * 1000).toISOString()
    const text = formatSkillRelativeTime(twentyMinutesAgo)
    expect(text).toBe('20 分钟前')
    const twoHoursAgo = formatSkillRelativeTime(new Date(Date.now() - 2 * 3600 * 1000).toISOString())
    expect(twoHoursAgo).toBe('2 小时前')
    // Invalid dates fall back to the raw ISO string.
    expect(formatSkillRelativeTime('not-a-date')).toBe('not-a-date')
  })

  it('follows the active language (en: "20 minutes ago")', async () => {
    await i18n.changeLanguage('en')
    expect(formatSkillRelativeTime(new Date(Date.now() - 20 * 60 * 1000).toISOString()))
      .toBe('20 minutes ago')
    await i18n.changeLanguage('zh-Hans')
  })
})
