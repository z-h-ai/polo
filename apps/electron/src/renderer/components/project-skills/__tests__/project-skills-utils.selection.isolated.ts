import { describe, expect, it } from 'bun:test'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import {
  formatSkillRelativeTime,
  getProjectSkillErrorMessage,
  resolveProjectSkillsEscapeTarget,
  resolveProjectSkillsNavigatorCloseAction,
  resolveProjectSkillsOverlayState,
  resolveProjectSkillsReviewBack,
  resolveProjectSkillsSelection,
  stripSkillFrontmatter,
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
    })).toEqual({ projectSkillId: 'a', spaceSkillSlug: null, systemSlug: null })
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: null,
      skills: [],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: null })
  })

  it('compact NEVER default-selects: the view opens onto the tappable navigator list', () => {
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: true,
      selectedProjectSkillId: null,
      skills: skills(['a', 'b']),
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: null })
    // Zero skills behaves identically (nothing to select anywhere).
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: true,
      selectedProjectSkillId: null,
      skills: [],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: null })
  })

  it('an EXPLICIT selection is honored on compact too (draft-card open / row tap)', () => {
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: true,
      selectedProjectSkillId: 'b',
      skills: skills(['a', 'b']),
    })).toEqual({ projectSkillId: 'b', spaceSkillSlug: null, systemSlug: null })
  })

  it('R1-2 invalidated selection: a deleted skill falls back — desktop to the first skill, compact back to the list', () => {
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: 'gone',
      skills: skills(['a', 'b']),
    })).toEqual({ projectSkillId: 'a', spaceSkillSlug: null, systemSlug: null })
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: true,
      selectedProjectSkillId: 'gone',
      skills: skills(['a', 'b']),
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: null })
  })

  it('R1-2 the empty state means "no skills at all": deleting the LAST skill yields null on desktop too', () => {
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: 'last-one',
      skills: [],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: null })
  })

  it('a closed view clears both selections', () => {
    expect(resolveProjectSkillsSelection({
      viewOpen: false,
      isCompact: false,
      selectedProjectSkillId: 'a',
      selectedSpaceSkillSlug: 'space-skill',
      skills: skills(['a']),
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: null })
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
    })).toEqual({ projectSkillId: null, spaceSkillSlug: 'space-skill', systemSlug: null })
    // The space row disappeared (space roster changed): same fallback as R1-2.
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: 'space-skill',
      skills: skills(['a', 'b']),
      spaceSkills: [{ slug: 'another-space' }],
    })).toEqual({ projectSkillId: 'a', spaceSkillSlug: null, systemSlug: null })
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: true,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: 'space-skill',
      skills: skills(['a']),
      spaceSkills: [],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: null })
  })

  it('POO-403 U3: a live system-skill selection keeps its read-only detail; a vanished slug falls back like a space skill', () => {
    const systemSkills = [{ slug: 'polo-skill-creator' }]
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: null,
      selectedSystemSkillSlug: 'polo-skill-creator',
      skills: skills(['a']),
      systemSkills,
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: 'polo-skill-creator' })
    // The bundle dropped the skill (or the list has not loaded it): same
    // fallback as a vanished space row.
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: null,
      selectedSystemSkillSlug: 'polo-skill-creator',
      skills: skills(['a', 'b']),
      systemSkills: [],
    })).toEqual({ projectSkillId: 'a', spaceSkillSlug: null, systemSlug: null })
  })

  it('POO-403 R5: two live selections coexisting — priority is space > system > project (current behavior pinned)', () => {
    // Space beats system: the live read-only space detail keeps the view and
    // the system selection is ignored.
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: 'space-skill',
      selectedSystemSkillSlug: 'polo-skill-creator',
      skills: skills(['a']),
      spaceSkills: [{ slug: 'space-skill' }],
      systemSkills: [{ slug: 'polo-skill-creator' }],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: 'space-skill', systemSlug: null })
    // System beats project: the live read-only system detail keeps the view
    // even though the project id is still set.
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: false,
      selectedProjectSkillId: 'a',
      selectedSpaceSkillSlug: null,
      selectedSystemSkillSlug: 'polo-skill-creator',
      skills: skills(['a']),
      systemSkills: [{ slug: 'polo-skill-creator' }],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: 'polo-skill-creator' })
    // Same order on compact (the priority check precedes any compact branch).
    expect(resolveProjectSkillsSelection({
      ...view,
      isCompact: true,
      selectedProjectSkillId: 'a',
      selectedSpaceSkillSlug: 'space-skill',
      selectedSystemSkillSlug: 'polo-skill-creator',
      skills: skills(['a']),
      spaceSkills: [{ slug: 'space-skill' }],
      systemSkills: [{ slug: 'polo-skill-creator' }],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: 'space-skill', systemSlug: null })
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
    expect(stepOne).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: null })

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
    expect(stepTwo).toEqual({ projectSkillId: 'fresh-1', spaceSkillSlug: null, systemSlug: null })
  })

  it('desktop: the refresh lands but the project is still empty — the empty state remains (and is now TRUE)', () => {
    expect(resolveProjectSkillsSelection({
      viewOpen: true,
      isCompact: false,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: null,
      skills: [],
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: null })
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
    })).toEqual({ projectSkillId: 'survivor', spaceSkillSlug: null, systemSlug: null })
  })

  it('compact: the refresh lands with rows but the list stays the foreground — no auto-selection', () => {
    const stepOne = resolveProjectSkillsSelection({
      viewOpen: true,
      isCompact: true,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: null,
      skills: [],
    })
    expect(stepOne).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: null })
    // Rows arrived — compact still shows the navigator list (explicit taps
    // select; nothing is selected on the user's behalf).
    expect(resolveProjectSkillsSelection({
      viewOpen: true,
      isCompact: true,
      selectedProjectSkillId: stepOne.projectSkillId,
      selectedSpaceSkillSlug: null,
      skills: skills(['fresh-1']),
    })).toEqual({ projectSkillId: null, spaceSkillSlug: null, systemSlug: null })
  })
})

// ============================================================================
// POO-253 v2 (render-review R3): the MAIN-AREA overlay reduction. The shell
// feeds the REDUCED selection in, so these cases are the exact shapes
// AppShell's overlay memo can observe. 'hidden' is the load-bearing outcome:
// compact + skills + nothing selected must produce NO overlay (navigator
// stays the tappable view) — a fake empty-state overlay here would sit above
// an off-screen, inert navigator (R3 finding 1).
// ============================================================================

describe('resolveProjectSkillsOverlayState (POO-253 v2 R3)', () => {
  const review = { main: 'review' as const }

  it('desktop: selected → detail; unselected → empty state; review main wins first', () => {
    expect(resolveProjectSkillsOverlayState({
      isCompact: false,
      main: 'detail',
      selectedProjectSkill: { id: 'a' },
      selectedSpaceSkill: null,
      hasProjectSkills: true,
    })).toBe('project-detail')
    expect(resolveProjectSkillsOverlayState({
      isCompact: false,
      main: 'detail',
      selectedProjectSkill: null,
      selectedSpaceSkill: null,
      hasProjectSkills: true,
      // Desktop "unselected + skills" never reaches the overlay (the selection
      // reducer auto-picks); reaching it means the roster is truly empty.
    })).toBe('empty')
    // A space skill read-only detail.
    expect(resolveProjectSkillsOverlayState({
      isCompact: false,
      main: 'detail',
      selectedProjectSkill: null,
      selectedSpaceSkill: { slug: 'space-skill' },
      hasProjectSkills: true,
    })).toBe('space-detail')
    expect(resolveProjectSkillsOverlayState({
      isCompact: false,
      ...review,
      selectedProjectSkill: { id: 'a' },
      selectedSpaceSkill: null,
      hasProjectSkills: true,
    })).toBe('review')
  })

  it('desktop composed with the selection reducer: unselected + non-empty resolves to the AUTO-SELECTED detail', () => {
    // The exact AppShell pipeline: reduce the selection first, derive the
    // object, then reduce the overlay.
    const selection = resolveProjectSkillsSelection({
      viewOpen: true,
      isCompact: false,
      selectedProjectSkillId: null,
      selectedSpaceSkillSlug: null,
      skills: skills(['a', 'b']),
    })
    const selected = selection.projectSkillId != null ? { id: selection.projectSkillId } : null
    expect(resolveProjectSkillsOverlayState({
      isCompact: false,
      main: 'detail',
      selectedProjectSkill: selected,
      selectedSpaceSkill: null,
      hasProjectSkills: true,
    })).toBe('project-detail')
  })

  it('compact: selected → detail; unselected + skills → hidden (NO overlay); unselected + empty → empty state', () => {
    expect(resolveProjectSkillsOverlayState({
      isCompact: true,
      main: 'detail',
      selectedProjectSkill: { id: 'a' },
      selectedSpaceSkill: null,
      hasProjectSkills: true,
    })).toBe('project-detail')
    // R3-1 load-bearing case: after 返回技能列表 / delete on compact.
    expect(resolveProjectSkillsOverlayState({
      isCompact: true,
      main: 'detail',
      selectedProjectSkill: null,
      selectedSpaceSkill: null,
      hasProjectSkills: true,
    })).toBe('hidden')
    // Zero skills: the empty state IS the compact face (its own 返回对话
    // top bar provides the exit over the empty navigator).
    expect(resolveProjectSkillsOverlayState({
      isCompact: true,
      main: 'detail',
      selectedProjectSkill: null,
      selectedSpaceSkill: null,
      hasProjectSkills: false,
    })).toBe('empty')
    // R4-2: zero PROJECT skills but SPACE skills exist — the list stays the
    // foreground ('hidden'); an empty-state overlay would cut off the space
    // group and the header「+」.
    expect(resolveProjectSkillsOverlayState({
      isCompact: true,
      main: 'detail',
      selectedProjectSkill: null,
      selectedSpaceSkill: null,
      hasProjectSkills: false,
      hasSpaceSkills: true,
    })).toBe('hidden')
    // A selected space skill still drills in on compact.
    expect(resolveProjectSkillsOverlayState({
      isCompact: true,
      main: 'detail',
      selectedProjectSkill: null,
      selectedSpaceSkill: { slug: 'space-skill' },
      hasProjectSkills: true,
    })).toBe('space-detail')
    // POO-403 U3: the bundled system skill drills in the same way, and its
    // row alone keeps the compact list alive ('hidden', not 'empty').
    expect(resolveProjectSkillsOverlayState({
      isCompact: true,
      main: 'detail',
      selectedProjectSkill: null,
      selectedSpaceSkill: null,
      selectedSystemSkill: { slug: 'polo-skill-creator' },
      hasProjectSkills: true,
    })).toBe('system-detail')
    expect(resolveProjectSkillsOverlayState({
      isCompact: true,
      main: 'detail',
      selectedProjectSkill: null,
      selectedSpaceSkill: null,
      hasProjectSkills: false,
      hasSystemSkills: true,
    })).toBe('hidden')
  })
})

describe('resolveProjectSkillsReviewBack (POO-253 v2 R3-2)', () => {
  it('compact 返回技能列表 clears the retained selection (lands on the LIST, not the previous detail)', () => {
    expect(resolveProjectSkillsReviewBack({ isCompact: true })).toEqual({
      main: 'detail',
      clearSelection: true,
    })
  })

  it('desktop keeps the selection (previous detail resumes; reducer auto-picks when none)', () => {
    expect(resolveProjectSkillsReviewBack({ isCompact: false })).toEqual({
      main: 'detail',
      clearSelection: false,
    })
  })
})

describe('resolveProjectSkillsNavigatorCloseAction (POO-253 v2 R3)', () => {
  it('compact + project tab: skills view open → 返回对话 exit; closed → return home', () => {
    expect(resolveProjectSkillsNavigatorCloseAction({
      isAutoCompact: true,
      isProjectTab: true,
      projectSkillsViewOpen: true,
    })).toBe('close-skills-view')
    expect(resolveProjectSkillsNavigatorCloseAction({
      isAutoCompact: true,
      isProjectTab: true,
      projectSkillsViewOpen: false,
    })).toBe('return-home')
  })

  it('non-compact or non-project tabs render no such button', () => {
    expect(resolveProjectSkillsNavigatorCloseAction({
      isAutoCompact: false,
      isProjectTab: true,
      projectSkillsViewOpen: true,
    })).toBe('none')
    expect(resolveProjectSkillsNavigatorCloseAction({
      isAutoCompact: true,
      isProjectTab: false,
      projectSkillsViewOpen: true,
    })).toBe('none')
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

describe('stripSkillFrontmatter (POO-268)', () => {
  it('strips a leading YAML block and the blank line after it', () => {
    expect(stripSkillFrontmatter('---\nname: demo\n---\n\n# Body\n')).toBe('# Body\n')
    expect(stripSkillFrontmatter('---\r\nname: demo\r\n---\r\n# Body\r\n')).toBe('# Body\r\n')
  })

  it('returns the input untouched when there is no frontmatter', () => {
    expect(stripSkillFrontmatter('# Body\n')).toBe('# Body\n')
    // An unclosed fence is body text, not frontmatter.
    expect(stripSkillFrontmatter('---\nname: demo\n')).toBe('---\nname: demo\n')
  })

  it('a non-string payload (RPC response without `content`) yields \'\' instead of throwing', () => {
    expect(stripSkillFrontmatter('')).toBe('')
    expect(stripSkillFrontmatter(undefined as unknown as string)).toBe('')
    expect(stripSkillFrontmatter(null as unknown as string)).toBe('')
    expect(stripSkillFrontmatter({} as unknown as string)).toBe('')
  })
})

describe('getProjectSkillErrorMessage runtime limits interpolation (POO-268)', () => {
  it('interpolates runtime limits carried inside [pskill-import …] into archive_too_large and packageTooLarge fallback copy', async () => {
    await i18n.changeLanguage('zh-Hans')
    const runtimeLimits = {
      maxArchiveBytes: 80 * 1024 * 1024,
      maxFileBytes: 30 * 1024 * 1024,
      maxUncompressedBytes: 150 * 1024 * 1024,
      maxFiles: 300,
    }
    const exactDetail = {
      reason: 'archive_too_large' as const,
      actual: 81 * 1024 * 1024,
      limit: 80 * 1024 * 1024,
      limits: runtimeLimits,
    }
    const exactErr = Object.assign(
      new Error(`Skill archive is too large. [pskill-import ${JSON.stringify(exactDetail)}]`),
      { code: 'pskill_payload_too_large' },
    )
    const exactMsg = getProjectSkillErrorMessage(exactErr, i18n.t.bind(i18n))
    expect(exactMsg).toContain('81.0 MB')
    expect(exactMsg).toContain('80.0 MB')

    // When actual/limit are omitted, packageTooLarge uses runtime limits rather than compile-time constants.
    const summaryDetail = {
      reason: 'archive_too_large' as const,
      limits: runtimeLimits,
    }
    const summaryErr = Object.assign(
      new Error(`Skill archive is too large. [pskill-import ${JSON.stringify(summaryDetail)}]`),
      { code: 'pskill_payload_too_large' },
    )
    const summaryMsg = getProjectSkillErrorMessage(summaryErr, i18n.t.bind(i18n))
    expect(summaryMsg).toContain('80.0 MB')
    expect(summaryMsg).toContain('30.0 MB')
    expect(summaryMsg).toContain('150.0 MB')
    expect(summaryMsg).toContain('300')
  })

  it('maps unreadable_skill_md to the dedicated UTF-8 copy, not the 「内容为空」 line (POO-268 review F4)', async () => {
    await i18n.changeLanguage('zh-Hans')
    const detail = { reason: 'unreadable_skill_md' as const, path: 'SKILL.md' }
    const err = Object.assign(
      new Error(`SKILL.md must contain valid UTF-8 text. [pskill-import ${JSON.stringify(detail)}]`),
      { code: 'pskill_invalid_package' },
    )
    const message = getProjectSkillErrorMessage(err, i18n.t.bind(i18n))
    expect(message).toContain('不是有效的 UTF-8')
    expect(message).not.toContain('内容为空')

    await i18n.changeLanguage('en')
    expect(getProjectSkillErrorMessage(err, i18n.t.bind(i18n))).toContain('not valid UTF-8')
    await i18n.changeLanguage('zh-Hans')
  })
})


describe('resolveProjectSkillsEscapeTarget (POO-393 U3 逐层退)', () => {
  it('层 1：历史抽屉开着 → 只关抽屉（detail 保持）', () => {
    expect(resolveProjectSkillsEscapeTarget({
      isCompact: false,
      historyOpen: true,
      main: 'detail',
      overlayState: 'project-detail',
    })).toBe('close-history')
    // Even above a review main area the drawer wins — it is the topmost layer.
    expect(resolveProjectSkillsEscapeTarget({
      isCompact: true,
      historyOpen: true,
      main: 'review',
      overlayState: 'review',
    })).toBe('close-history')
  })

  it('层 2：review 主区 → 回 detail（compact 同时清选中，desktop 保留——复用 resolveProjectSkillsReviewBack）', () => {
    expect(resolveProjectSkillsEscapeTarget({
      isCompact: false,
      historyOpen: false,
      main: 'review',
      overlayState: 'review',
    })).toBe('back-to-detail')
    expect(resolveProjectSkillsEscapeTarget({
      isCompact: true,
      historyOpen: false,
      main: 'review',
      overlayState: 'review',
    })).toBe('back-to-detail')
  })

  it('层 3（仅 compact）：detail → 清选中回列表（project-detail / space-detail / system-detail 同判）', () => {
    expect(resolveProjectSkillsEscapeTarget({
      isCompact: true,
      historyOpen: false,
      main: 'detail',
      overlayState: 'project-detail',
    })).toBe('back-to-list')
    expect(resolveProjectSkillsEscapeTarget({
      isCompact: true,
      historyOpen: false,
      main: 'detail',
      overlayState: 'space-detail',
    })).toBe('back-to-list')
    // POO-403 R5: the read-only system detail escapes through the same layer.
    expect(resolveProjectSkillsEscapeTarget({
      isCompact: true,
      historyOpen: false,
      main: 'detail',
      overlayState: 'system-detail',
    })).toBe('back-to-list')
  })

  it('desktop 无纯列表主区（reducer 自动选第一项）：detail 直达 close-view（与 detail 页「返回对话」同面）', () => {
    expect(resolveProjectSkillsEscapeTarget({
      isCompact: false,
      historyOpen: false,
      main: 'detail',
      overlayState: 'project-detail',
    })).toBe('close-view')
    expect(resolveProjectSkillsEscapeTarget({
      isCompact: false,
      historyOpen: false,
      main: 'detail',
      overlayState: 'space-detail',
    })).toBe('close-view')
    // POO-403 R5: the system detail follows the same desktop path.
    expect(resolveProjectSkillsEscapeTarget({
      isCompact: false,
      historyOpen: false,
      main: 'detail',
      overlayState: 'system-detail',
    })).toBe('close-view')
  })

  it('层 4：列表即视图（compact hidden）/ 空名册（empty）→ 关视图回对话', () => {
    expect(resolveProjectSkillsEscapeTarget({
      isCompact: true,
      historyOpen: false,
      main: 'detail',
      overlayState: 'hidden',
    })).toBe('close-view')
    expect(resolveProjectSkillsEscapeTarget({
      isCompact: false,
      historyOpen: false,
      main: 'detail',
      overlayState: 'empty',
    })).toBe('close-view')
  })
})
