import { formatDistanceToNowStrict } from 'date-fns'
import type { TFunction } from 'i18next'
import {
  PROJECT_SKILL_MAX_ARCHIVE_BYTES,
  PROJECT_SKILL_MAX_FILE_BYTES,
  PROJECT_SKILL_MAX_FILES,
  PROJECT_SKILL_MAX_UNCOMPRESSED_BYTES,
  decodeProjectSkillImportFailureDetail,
  parseProjectSkillImportFailureDetail,
  type ProjectRole,
  type ProjectSkill,
  type ProjectSkillEnablement,
  type ProjectSkillImportFailureDetail,
  type ProjectSkillRefKind,
} from '@polo-ai/shared/protocol'
import { i18n as sharedI18n, getDateLocale } from '@polo-ai/shared/i18n'
// POO-403 R1: the `@polo-ai/shared/skills` barrel also re-exports storage.ts /
// bundled.ts, whose chain reaches the koffi native plugin — importing it from
// the renderer fails the Vite build. Constants and types come from the
// leaf `skills/types` subpath (see the no-restricted-imports guard in
// eslint.config.mjs).
import { SYSTEM_SKILL_CREATOR_SLUG, type LoadedSkill } from '@polo-ai/shared/skills/types'
import { decodeRpcErrorCodeFromMessage } from '../../../shared/rpc-error-bridge'

export interface ProjectSkillsScope {
  workspaceId: string
  productSpaceId: string
  projectId: string
}

export interface SpaceSkillRow {
  slug: string
  name: string
  description: string
  icon?: string
  /** SKILL.md body (frontmatter stripped) for the read-only space-skill preview. */
  content?: string
}

/**
 * POO-403 U3: one bundled system skill shown in the skills page's「系统技能」
 * group — same shape as a space row, but read-only everywhere (no enablement,
 * no copy/export/delete).
 */
export interface SystemSkillRow {
  slug: string
  name: string
  description: string
  icon?: string
  /** SKILL.md body (frontmatter stripped) for the read-only system preview. */
  content?: string
}

/** Map a bundled LoadedSkill (frontmatter + body) to the system-skill row. */
export function toSystemSkillRow(skill: LoadedSkill): SystemSkillRow {
  return {
    slug: skill.slug,
    name: skill.metadata.name,
    description: skill.metadata.description ?? '',
    icon: skill.metadata.icon,
    ...(skill.content !== undefined ? { content: skill.content } : {}),
  }
}

/** The bundled system skill row for this workspace's skill list, if shipped. */
export function selectSystemSkillRow<T extends LoadedSkill>(skills: readonly T[]): SystemSkillRow | null {
  const match = skills.find((s) => s.source === 'bundled' && s.slug === SYSTEM_SKILL_CREATOR_SLUG)
  return match ? toSystemSkillRow(match) : null
}

/**
 * Resolve personal enablement for a project or space skill in the active project.
 * Absent enablement row defaults to enabled (true) so newly created/shared skills
 * are active until the user explicitly turns them off.
 */
export function resolveProjectSkillEnabled(
  enablements: readonly ProjectSkillEnablement[],
  skillRefKind: ProjectSkillRefKind,
  skillRefId: string,
  defaultEnabled = true,
): boolean {
  const match = enablements.find(
    (entry) => entry.skillRefKind === skillRefKind && entry.skillRefId === skillRefId,
  )
  return match ? match.enabled : defaultEnabled
}

/**
 * Count how many project skills are currently enabled for the viewer.
 */
export function countEnabledProjectSkills(
  skills: readonly ProjectSkill[],
  enablements: readonly ProjectSkillEnablement[],
): number {
  return skills.filter((skill) => resolveProjectSkillEnabled(enablements, 'project', skill.id, true)).length
}

/**
 * Upsert a single project skill into an existing list (by `id`).
 * Used by AppShell to update the sidebar badge immediately when a draft card
 * saves a skill even if the Skills panel is closed.
 */
export function upsertProjectSkill(
  skills: readonly ProjectSkill[],
  next: ProjectSkill,
): ProjectSkill[] {
  const idx = skills.findIndex((entry) => entry.id === next.id)
  if (idx >= 0) {
    const copy = skills.slice()
    copy[idx] = next
    return copy
  }
  return [next, ...skills]
}

/**
 * Upsert a single enablement row into an existing list (by `skillRefKind` + `skillRefId`).
 */
export function upsertProjectSkillEnablement(
  enablements: readonly ProjectSkillEnablement[],
  next: ProjectSkillEnablement,
): ProjectSkillEnablement[] {
  const idx = enablements.findIndex(
    (entry) => entry.skillRefKind === next.skillRefKind && entry.skillRefId === next.skillRefId,
  )
  if (idx >= 0) {
    const copy = enablements.slice()
    copy[idx] = next
    return copy
  }
  return [...enablements, next]
}

/**
 * Filter workspace skills to enterprise space skills only (excluding bundled
 * built-in skills that lack a `canonicalInstallation` record).
 */
export function selectEnterpriseSpaceSkills<
  T extends {
    slug: string
    metadata: { name: string; description: string; icon?: string }
    content?: string
    canonicalInstallation?: unknown
  },
>(skills: readonly T[]): SpaceSkillRow[] {
  return skills
    .filter((s) => Boolean(s.canonicalInstallation))
    .map((s) => ({
      slug: s.slug,
      name: s.metadata.name,
      description: s.metadata.description,
      icon: s.metadata.icon,
      ...(s.content !== undefined ? { content: s.content } : {}),
    }))
}

/**
 * POO-253 v2: relative time for skill rows / detail meta / history / review
 * cards. POO-253 v2 (render-review R2-15): matches the confirmed mock —
 * "20 分钟前" / "20 minutes ago" — via the repo's date-fns locale helper
 * (`getDateLocale`, shared i18n) with a strict-distance suffix, instead of the
 * session list's compact "20分" style. Invalid dates return the raw ISO
 * string.
 */
export function formatSkillRelativeTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  try {
    return formatDistanceToNowStrict(date, {
      locale: getDateLocale(sharedI18n.language),
      roundingMethod: 'floor',
      addSuffix: true,
    })
  } catch {
    return iso
  }
}

/**
 * Compute PanelHeader title & session filter visibility when the enterprise
 * project tab's dedicated Skills view is open.
 */
export function resolveProjectSkillsNavigatorState(params: {
  isProjectTab: boolean
  projectSkillsViewOpen: boolean
  isSessionsNav: boolean
  defaultTitle: string
  projectSkillsTitle: string
}): {
  title: string
  showSessionListFilter: boolean
} {
  const active = params.isProjectTab && params.projectSkillsViewOpen
  return {
    title: active ? params.projectSkillsTitle : params.defaultTitle,
    showSessionListFilter: params.isSessionsNav && !active,
  }
}

/**
 * Open the enterprise project Skills list view from the sidebar entry.
 * Restores the collapsed/overlay navigator column when `navigatorAsOverlay` is true.
 */
export function activateProjectSkillsNav(params: {
  navigatorAsOverlay: boolean
  setProjectSkillsViewOpen: (open: boolean) => void
  clearSelectedProjectSkill: () => void
  onRestoreSessionList: () => void
}): void {
  params.setProjectSkillsViewOpen(true)
  params.clearSelectedProjectSkill()
  if (params.navigatorAsOverlay) {
    params.onRestoreSessionList()
  }
}

/** POO-253 v2 (render-review R1-1/R1-2): the shell's derived skills-view
 * selection, reduced in one pure place and unit-tested. */
export interface ResolvedProjectSkillsSelection {
  projectSkillId: string | null
  spaceSkillSlug: string | null
  /** POO-403 U3: the selected read-only system skill (at most one exists). */
  systemSlug: string | null
}

/**
 * POO-253 v2 (render-review R1-1 + R1-2): reduce the skills-view selection.
 *
 * - DESKTOP default: with the view open and nothing (valid) selected, the
 *   FIRST project skill is auto-selected — an empty roster lands on the
 *   main-area empty state instead.
 * - COMPACT (<768px): NEVER default-selects. The skills view opens onto the
 *   navigator (the tappable list); the detail overlay only slides in on an
 *   explicit row tap. A default selection would leave the list off-screen
 *   (`pointer-events: none` + `aria-hidden` in CompactPanelTransition) with
 *   the two nav rows unmounted — the view could never be escaped.
 * - INVALIDATED selection: a selected id that no longer exists in the list
 *   falls back — desktop to the first skill, compact back to the list — so a
 *   deleted skill never strands the view on the WRONG empty state (R1-2: the
 *   empty state only means "no project skills at all").
 * - A space-skill selection wins while it still exists (read-only detail);
 *   once it disappears the same fallback applies. When `spaceSkills` is not
 *   provided the slug is trusted (the caller owns that list).
 */
export function resolveProjectSkillsSelection(params: {
  isCompact: boolean
  viewOpen: boolean
  selectedProjectSkillId: string | null
  selectedSpaceSkillSlug: string | null
  /** POO-403 U3: the selected read-only system skill (at most one exists). */
  selectedSystemSkillSlug?: string | null
  skills: readonly Pick<ProjectSkill, 'id'>[]
  spaceSkills?: readonly Pick<SpaceSkillRow, 'slug'>[]
  systemSkills?: readonly Pick<SystemSkillRow, 'slug'>[]
}): ResolvedProjectSkillsSelection {
  if (!params.viewOpen) return { projectSkillId: null, spaceSkillSlug: null, systemSlug: null }

  // A live space-skill detail keeps its selection (project id must stay null).
  const spaceSkillLive = params.selectedSpaceSkillSlug != null
    && (params.spaceSkills === undefined
      || params.spaceSkills.some((s) => s.slug === params.selectedSpaceSkillSlug))
  if (spaceSkillLive) return { projectSkillId: null, spaceSkillSlug: params.selectedSpaceSkillSlug, systemSlug: null }

  // POO-403 U3: same rule for the system skill — a live selection keeps its
  // read-only detail; a vanished row (bundle without the skill) falls back.
  const systemSkillLive = params.selectedSystemSkillSlug != null
    && (params.systemSkills === undefined
      || params.systemSkills.some((s) => s.slug === params.selectedSystemSkillSlug))
  if (systemSkillLive) return { projectSkillId: null, spaceSkillSlug: null, systemSlug: params.selectedSystemSkillSlug ?? null }

  const selectedExists = params.selectedProjectSkillId != null
    && params.skills.some((s) => s.id === params.selectedProjectSkillId)
  if (selectedExists) return { projectSkillId: params.selectedProjectSkillId, spaceSkillSlug: null, systemSlug: null }

  if (params.isCompact) return { projectSkillId: null, spaceSkillSlug: null, systemSlug: null }

  // Desktop fallback / default: first project skill, or none (empty state).
  return { projectSkillId: params.skills[0]?.id ?? null, spaceSkillSlug: null, systemSlug: null }
}

/**
 * POO-253 v2 (render-review R3): what the skills view MAIN AREA shows.
 * - 'review' — the review main area;
 * - 'project-detail' / 'space-detail' — a detail overlay;
 * - 'hidden' — NO overlay at all: the navigator list itself is the view.
 *   COMPACT with skills but nothing selected MUST resolve here — a fake
 *   empty-state overlay would sit above an off-screen, inert navigator and
 *   strand the user (R3 finding 1: 返回技能列表 / delete on compact).
 * - 'empty' — nothing to show at all: the dual-entry empty state, whose own
 *   返回对话 top bar provides the exit (compact included). POO-253 v2
 *   (render-review R4-2): in compact, SPACE skills alone keep the navigator
 *   list alive ('hidden') — an empty-state overlay would cut off the space
 *   group and the header「+」.
 * Desktop reaching "nothing selected" here happens only on a truly empty
 * roster (the selection reducer auto-picks otherwise).
 */
export type ProjectSkillsOverlayState =
  | 'review'
  | 'project-detail'
  | 'space-detail'
  | 'system-detail'
  | 'hidden'
  | 'empty'

export function resolveProjectSkillsOverlayState(params: {
  isCompact: boolean
  main: 'detail' | 'review'
  selectedProjectSkill: Pick<ProjectSkill, 'id'> | null
  selectedSpaceSkill: Pick<SpaceSkillRow, 'slug'> | null
  /** POO-403 U3: the selected bundled system skill (at most one exists). */
  selectedSystemSkill?: Pick<SystemSkillRow, 'slug'> | null
  hasProjectSkills: boolean
  /** POO-253 v2 (render-review R4-2): space rows keep the compact list alive. */
  hasSpaceSkills?: boolean
  /** POO-403 U3: system rows keep the compact list alive the same way. */
  hasSystemSkills?: boolean
}): ProjectSkillsOverlayState {
  if (params.main === 'review') return 'review'
  if (params.selectedProjectSkill) return 'project-detail'
  if (params.selectedSpaceSkill) return 'space-detail'
  if (params.selectedSystemSkill) return 'system-detail'
  if (params.isCompact) {
    return (params.hasProjectSkills || params.hasSpaceSkills === true || params.hasSystemSkills === true) ? 'hidden' : 'empty'
  }
  return 'empty'
}

/**
 * POO-253 v2 (render-review R3): leaving the review main area. COMPACT must
 * CLEAR the selection — its「返回技能列表」button says LIST, and a retained
 * selection would land on the previous skill's detail instead. Desktop keeps
 * the selection (previous detail resumes; with none the selection reducer
 * auto-picks the first skill / empty state).
 */
export function resolveProjectSkillsReviewBack(params: { isCompact: boolean }): {
  main: 'detail'
  clearSelection: boolean
} {
  return { main: 'detail', clearSelection: params.isCompact }
}

/**
 * POO-393 U3: what ONE Esc press does in the project skills view — the view
 * exits one layer at a time:
 *
 * - 'close-history'  — the version-history drawer sits above the detail page;
 * - 'back-to-detail' — the review main area returns to the detail (the same
 *   reduce resolveProjectSkillsReviewBack applies to the panel's own
 *   返回技能列表 button);
 * - 'back-to-list'   — COMPACT detail: the selection clears and the navigator
 *   list becomes the foreground ('hidden' overlay state). DESKTOP has no
 *   list-only main area — the selection reducer auto-picks the first skill —
 *   so a desktop detail resolves straight to 'close-view' (the same surface
 *   the detail page's own 返回对话 button offers);
 * - 'close-view'     — everything else (compact list foreground, desktop
 *   detail, empty roster): leave the view back to the conversation.
 *
 * Pure so the layering stays unit-testable without an AppShell mount.
 */
export type ProjectSkillsEscapeTarget =
  | 'close-history'
  | 'back-to-detail'
  | 'back-to-list'
  | 'close-view'

export function resolveProjectSkillsEscapeTarget(params: {
  isCompact: boolean
  historyOpen: boolean
  main: 'detail' | 'review'
  overlayState: ProjectSkillsOverlayState
}): ProjectSkillsEscapeTarget {
  if (params.historyOpen) return 'close-history'
  if (params.main === 'review') return 'back-to-detail'
  if (params.isCompact && (params.overlayState === 'project-detail' || params.overlayState === 'space-detail' || params.overlayState === 'system-detail')) return 'back-to-list'
  return 'close-view'
}

// ---------------------------------------------------------------------------
// POO-293 B3 (P1-B): resolving a「已使用技能」name click against the shell's
// project-skill list. The list can be stale (not yet loaded / load failed /
// skill created elsewhere), and consuming a `refreshProjectSkills()` promise
// races the view-open refresh effect (its monotonic ticket wins, the
// handler's refresh is judged stale and returns the OLD closure list). So
// the click NEVER consumes a refresh return value: already present → select
// synchronously; absent → park the id until a list effect sees a list that
// contains it. Extracted here as pure functions (behavior-tested) — the
// shell only wires state.
// ---------------------------------------------------------------------------

/**
 * POO-293 review P2-4: does the list actually contain the id a
 * 「已使用技能」click asked to open? Selecting an id the list doesn't hold is
 * pointless — the selection reducer falls back (desktop: first row, compact:
 * the list) and the reconcile effect then clears the id. Moved here from
 * AppShell.tsx (B3) so the click-resolution helpers live in one pure place.
 */
export function freshProjectSkillsContainId(
  fresh: readonly { id: string }[],
  skillId: string
): boolean {
  return fresh.some((skill) => skill.id === skillId)
}

/** A clicked skill id parked until a refreshed list contains it. */
export interface PendingUsedSkillSelect {
  skillId: string
  /** `Date.now()` when the click was parked; drives the expiry below. */
  requestedAt: number
}

/** A parked selection is abandoned after this long without a matching list. */
export const USED_SKILL_SELECT_TIMEOUT_MS = 10_000

/** What one step of the used-skill click resolution wants the shell to do. */
export interface UsedSkillSelectDecision {
  /** The id to select NOW (synchronously), or null. */
  selectNow: string | null
  /** The parking after this step (null = cleared). */
  pending: PendingUsedSkillSelect | null
}

/**
 * Resolve one「已使用技能」click against the CURRENT list. Present → select
 * synchronously (keeps the click instant, no first-row flash). Absent → park
 * the id; the shell's list effect selects and clears once a refreshed list
 * contains it. A second click replaces the parking wholesale (last click
 * wins).
 */
export function resolveUsedSkillSelectDecision(
  list: readonly { id: string }[],
  skillId: string,
): UsedSkillSelectDecision {
  if (freshProjectSkillsContainId(list, skillId)) {
    return { selectNow: skillId, pending: null }
  }
  return { selectNow: null, pending: { skillId, requestedAt: Date.now() } }
}

export type UsedSkillSelectEvent =
  | { type: 'list-updated'; list: readonly { id: string }[]; now: number }
  | { type: 'expire-check'; now: number }
  | { type: 'view-closed' }
  | { type: 'project-changed' }

/**
 * Reduce the parked selection. A list update containing the parked id selects
 * it and clears the parking; view close / project switch clear it; a parking
 * older than USED_SKILL_SELECT_TIMEOUT_MS expires on any event so a list that
 * never loads cannot leave it behind.
 */
export function reducePendingUsedSkillSelect(
  pending: PendingUsedSkillSelect | null,
  event: UsedSkillSelectEvent,
): UsedSkillSelectDecision {
  if (!pending) return { selectNow: null, pending: null }
  switch (event.type) {
    case 'view-closed':
    case 'project-changed':
      return { selectNow: null, pending: null }
    case 'list-updated':
    case 'expire-check': {
      if (event.now - pending.requestedAt > USED_SKILL_SELECT_TIMEOUT_MS) {
        return { selectNow: null, pending: null }
      }
      if (event.type === 'list-updated' && freshProjectSkillsContainId(event.list, pending.skillId)) {
        return { selectNow: pending.skillId, pending: null }
      }
      return { selectNow: null, pending }
    }
  }
}

/**
 * POO-253 v2 (render-review R3): which action the COMPACT navigator header's
 * center button performs. While the skills view is open, the X is the
 * 「返回对话」exit (closes the view — the list itself has no other way out of
 * the overlay stack); otherwise it stays the return-home button. Non-compact
 * or non-project tabs render no such button at all.
 */
export type ProjectSkillsNavigatorCloseAction = 'close-skills-view' | 'return-home' | 'none'

export function resolveProjectSkillsNavigatorCloseAction(params: {
  isAutoCompact: boolean
  isProjectTab: boolean
  projectSkillsViewOpen: boolean
}): ProjectSkillsNavigatorCloseAction {
  if (!params.isAutoCompact || !params.isProjectTab) return 'none'
  return params.projectSkillsViewOpen ? 'close-skills-view' : 'return-home'
}

/**
 * Delete authority: creator, project owner, or project manager.
 */
export function canDeleteProjectSkill(
  skill: Pick<ProjectSkill, 'createdByAccountId'>,
  viewerAccountId: string | null | undefined,
  viewerRole: ProjectRole | null | undefined,
): boolean {
  if (viewerRole === 'owner' || viewerRole === 'manager') return true
  if (viewerAccountId && skill.createdByAccountId === viewerAccountId) return true
  return false
}

/**
 * Extract a `pskill_*` error code from an RPC error if present.
 */
export function extractProjectSkillErrorCode(err: unknown): string | null {
  if (!err) return null
  if (typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code
  }
  const message = err instanceof Error ? err.message : String(err)
  const decoded = decodeRpcErrorCodeFromMessage(message)
  if (decoded) return decoded
  const match = message.match(/\b(pskill_[a-z_]+)\b/)
  return match ? match[1] : null
}

/**
 * POO-253 v2 (core-review fix): map a pskill wire error to a LOCALIZED,
 * user-safe toast message. The AdminClient forwards admin errors with fixed
 * English text, so raw `err.message` must never reach the user — every code
 * below resolves through i18n, anything unknown falls back to a generic line.
 *
 * POO-253 v2 (render-review R1-5): `options.context` disambiguates the same
 * wire code across surfaces — `context: 'review'` rewords
 * `pskill_revision_conflict` for the review panel, where the conflict is the
 * SUBMITTED PROPOSAL's base version (not the viewer's local copy).
 */
export type ProjectSkillErrorContext = 'default' | 'review'

export function getProjectSkillErrorMessage(
  err: unknown,
  t: (key: string) => string,
  options?: { context?: ProjectSkillErrorContext },
): string {
  const code = extractProjectSkillErrorCode(err)
  switch (code) {
    case 'pskill_revision_conflict':
      return options?.context === 'review'
        ? t('projectSkills.errorRevisionConflictReview')
        : t('projectSkills.errorRevisionConflict')
    case 'pskill_note_required':
      return t('projectSkills.errorNoteRequired')
    // POO-268: an import gate failure carries a structured reason (slug, SKILL.md
    // rule…) — name it; the admin wire's plain validation error keeps its line.
    case 'pskill_validation_error':
      return getProjectSkillImportErrorMessage(err, t as TFunction) ?? t('projectSkills.errorValidationError')
    case 'pskill_service_unavailable':
      return t('projectSkills.errorServiceUnavailable')
    // POO-253 v2: the local copy's state could not be evaluated at the submit
    // gate (unknown base version, unreadable content, unfinished discard
    // re-sync) — the member must discard before the stale copy can submit.
    case 'pskill_local_state_unknown':
      return t('projectSkills.errorLocalStateUnknown')
    case 'pskill_slug_conflict':
      return t('projectSkills.draft.slugConflict')
    // POO-268: rejected imports say WHICH gate (size / file / structure), not
    // a bare "Import failed"; the generic line stays as the fallback.
    case 'pskill_payload_too_large':
    case 'pskill_invalid_package':
    case 'pskill_import_read_failed':
      return getProjectSkillImportErrorMessage(err, t as TFunction) ?? t('projectSkills.importFailed')
    default:
      return t('projectSkills.errorGeneric')
  }
}

/** The four package limits every import gate enforces (polo-admin contract). */
export const PROJECT_SKILL_PACKAGE_LIMITS = {
  archiveBytes: PROJECT_SKILL_MAX_ARCHIVE_BYTES,
  fileBytes: PROJECT_SKILL_MAX_FILE_BYTES,
  uncompressedBytes: PROJECT_SKILL_MAX_UNCOMPRESSED_BYTES,
  files: PROJECT_SKILL_MAX_FILES,
} as const

function readImportFailureDetail(err: unknown): ProjectSkillImportFailureDetail | null {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const fromMessage = decodeProjectSkillImportFailureDetail(message)
  if (fromMessage) return fromMessage
  // Direct (non-bridged) callers keep the live `detail` property.
  return parseProjectSkillImportFailureDetail((err as { detail?: unknown } | null)?.detail)
}

/**
 * POO-268: actionable, localized copy for a rejected skill import. The local
 * boundary tags each gate with a reason (`[pskill-import {…}]` on the message,
 * see `pskillImportError`), so the toast names the exact rule — which file,
 * how big versus which limit — instead of a bare "Import failed". Returns null
 * when the error carries no import detail (caller falls back to its generic
 * line).
 */
export function getProjectSkillImportErrorMessage(err: unknown, t: TFunction): string | null {
  const detail = readImportFailureDetail(err)
  if (!detail) return null
  const size = (bytes?: number) => (bytes === undefined ? '' : formatSkillFileSize(bytes))
  const activeLimits = detail.limits
  const packageTooLarge = () => t('projectSkills.importFailure.packageTooLarge', {
    archive: size(activeLimits?.maxArchiveBytes ?? PROJECT_SKILL_PACKAGE_LIMITS.archiveBytes),
    file: size(activeLimits?.maxFileBytes ?? PROJECT_SKILL_PACKAGE_LIMITS.fileBytes),
    total: size(activeLimits?.maxUncompressedBytes ?? PROJECT_SKILL_PACKAGE_LIMITS.uncompressedBytes),
    files: activeLimits?.maxFiles ?? PROJECT_SKILL_PACKAGE_LIMITS.files,
  })
  switch (detail.reason) {
    case 'archive_too_large':
      return size(detail.actual) && size(detail.limit)
        ? t('projectSkills.importFailure.archiveTooLarge', { actual: size(detail.actual), limit: size(detail.limit) })
        : packageTooLarge()
    case 'file_too_large':
      return detail.path && size(detail.actual) && size(detail.limit)
        ? t('projectSkills.importFailure.fileTooLarge', { path: detail.path, actual: size(detail.actual), limit: size(detail.limit) })
        : packageTooLarge()
    case 'expanded_too_large':
      return size(detail.actual) && size(detail.limit)
        ? t('projectSkills.importFailure.expandedTooLarge', { actual: size(detail.actual), limit: size(detail.limit) })
        : packageTooLarge()
    case 'too_many_files':
      return detail.actual !== undefined && detail.limit !== undefined
        ? t('projectSkills.importFailure.tooManyFiles', { actual: detail.actual, limit: detail.limit })
        : packageTooLarge()
    case 'invalid_zip':
      return t('projectSkills.importFailure.invalidZip')
    case 'invalid_path':
      return t('projectSkills.importFailure.invalidPath', { path: detail.path ?? '' })
    case 'duplicate_path':
      return t('projectSkills.importFailure.duplicatePath', { path: detail.path ?? '' })
    case 'unsupported_entry_type':
      return t('projectSkills.importFailure.unsupportedEntryType', { path: detail.path ?? '' })
    case 'nested_archive':
      return t('projectSkills.importFailure.nestedArchive', { path: detail.path ?? '' })
    case 'executable_binary':
      return t('projectSkills.importFailure.executableBinary', { path: detail.path ?? '' })
    case 'missing_skill_md':
      return t('projectSkills.importFailure.missingSkillMd')
    case 'empty_skill_md':
      return t('projectSkills.importFailure.emptySkillMd')
    case 'unreadable_skill_md':
      return t('projectSkills.importFailure.unreadableSkillMd')
    case 'symlink_source':
      return t('projectSkills.importFailure.symlinkSource')
    case 'unsupported_source':
      return t('projectSkills.importFailure.unsupportedSource')
    case 'read_failed':
      return t('projectSkills.importFailure.readFailed')
    case 'slug_invalid':
      return t('projectSkills.importFailure.slugInvalid')
    case 'invalid_package':
    default:
      return detail.path
        ? t('projectSkills.importFailure.invalidPackageWithPath', { path: detail.path })
        : t('projectSkills.importFailure.invalidPackage')
  }
}

/**
 * Map a stable `localErrorCode` (render-review R1-4) to its localized copy.
 * Falls back to the generic local-error line for unknown/absent codes; the raw
 * English `localError` text never renders as visible copy — it survives only
 * as a tooltip for logs/support.
 *
 * POO-269 D16 (UI-3): the committed-PERSONAL space reads the personal copy —
 * 「恢复团队版本」presumes a team, which a personal project does not have.
 */
export function getProjectSkillLocalErrorMessage(
  code: string | null | undefined,
  t: (key: string) => string,
  options?: { personalSpace?: boolean },
): string {
  switch (code) {
    case 'base_version_unknown':
      return t(options?.personalSpace ? 'projectSkills.localErrorBaseVersionUnknownPersonal' : 'projectSkills.localErrorBaseVersionUnknown')
    case 'resync_failed':
      return t('projectSkills.localErrorResyncFailed')
    case 'skill_md_missing':
      return t('projectSkills.localErrorSkillMdMissing')
    case 'read_failed':
      return t('projectSkills.localErrorReadFailed')
    case 'over_limit':
      return t('projectSkills.localErrorOverLimit')
    case 'symlink':
      return t('projectSkills.localErrorSymlink')
    default:
      return t('projectSkills.localErrorUnknown')
  }
}

/**
 * Format file size in bytes for the package file manifest.
 */
export function formatSkillFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Strip leading YAML frontmatter from raw SKILL.md for clean markdown preview.
 * POO-268: a non-string (an RPC payload without `content`) yields '' so the
 * caller's description fallback applies instead of a render-time crash.
 */
export function stripSkillFrontmatter(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  const match = raw.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)
  if (!match) return raw
  return raw.slice(match[0].length).replace(/^\r?\n+/, '')
}

/**
 * Decode a base64 string into UTF-8 text safely in browser/renderer runtimes.
 */
export function decodeBase64Utf8(base64: string): string {
  try {
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch {
    return ''
  }
}

/**
 * POO-331 S1: the slug derivation moved UP to the shared protocol module so
 * the chat-install service path derives the SAME slugs as the skills page.
 * Re-exported here so every existing renderer consumer keeps its import path.
 */
export { deriveProjectSkillSlug } from '@polo-ai/shared/protocol'

// ---------------------------------------------------------------------------
// Lightweight renderer-local pub/sub bus between ChatPage draft cards and
// AppShell's project skills list / detail view.
// ---------------------------------------------------------------------------

export interface ProjectSkillSavedBusEvent {
  projectId: string
  skill: ProjectSkill
}

export interface OpenProjectSkillDetailBusEvent {
  projectId: string
  skill: ProjectSkill
}

/**
 * POO-293: reference to a skill a turn used (named mention or automatic
 * read), shaped like the UI's `UsedSkill` and defined locally so the bus
 * stays independent of the ui package's internals. `skillId` is present only
 * for project skills; space skills are located by slug.
 */
export interface UsedSkillRef {
  slug: string
  name: string
  source: 'project' | 'space'
  skillId?: string
}

export interface OpenUsedSkillBusEvent {
  projectId: string
  skill: UsedSkillRef
}

/**
 * POO-306 D4: the composer's 「添加技能到项目…」 asks the shell to open the
 * project skills view (its 导入 / 从我的技能添加 / 在对话中创建 entries).
 * Same renderer-local bus discipline as the other project-skills events —
 * the composer only knows its project id, the shell owns the view.
 */
export interface OpenProjectSkillsViewBusEvent {
  projectId: string
}

const skillSavedListeners = new Set<(event: ProjectSkillSavedBusEvent) => void>()
const openDetailListeners = new Set<(event: OpenProjectSkillDetailBusEvent) => void>()
const openUsedSkillListeners = new Set<(event: OpenUsedSkillBusEvent) => void>()
const openProjectSkillsViewListeners = new Set<(event: OpenProjectSkillsViewBusEvent) => void>()

export function publishProjectSkillSaved(projectId: string, skill: ProjectSkill): void {
  const event: ProjectSkillSavedBusEvent = { projectId, skill }
  for (const listener of skillSavedListeners) listener(event)
}

export function subscribeProjectSkillSaved(
  listener: (event: ProjectSkillSavedBusEvent) => void,
): () => void {
  skillSavedListeners.add(listener)
  return () => { skillSavedListeners.delete(listener) }
}

export function publishOpenProjectSkillDetail(
  projectId: string,
  skill: ProjectSkill,
): void {
  const event: OpenProjectSkillDetailBusEvent = { projectId, skill }
  for (const listener of openDetailListeners) listener(event)
}

export function subscribeOpenProjectSkillDetail(
  listener: (event: OpenProjectSkillDetailBusEvent) => void,
): () => void {
  openDetailListeners.add(listener)
  return () => { openDetailListeners.delete(listener) }
}

/** POO-293: a turn's「已使用技能」name asks the skills view to open its detail. */
export function publishOpenUsedSkill(event: OpenUsedSkillBusEvent): void {
  for (const listener of openUsedSkillListeners) listener(event)
}

export function subscribeOpenUsedSkill(
  listener: (event: OpenUsedSkillBusEvent) => void,
): () => void {
  openUsedSkillListeners.add(listener)
  return () => { openUsedSkillListeners.delete(listener) }
}

/** POO-306: the composer's 「添加技能到项目…」 opens the skills view. */
export function publishOpenProjectSkillsView(event: OpenProjectSkillsViewBusEvent): void {
  for (const listener of openProjectSkillsViewListeners) listener(event)
}

export function subscribeOpenProjectSkillsView(
  listener: (event: OpenProjectSkillsViewBusEvent) => void,
): () => void {
  openProjectSkillsViewListeners.add(listener)
  return () => { openProjectSkillsViewListeners.delete(listener) }
}

/** POO-403 U4: what the guided-create entries ask for — a skill (the bundled
 * polo-skill-creator walkthrough) or a prompt (the same walkthrough, starting
 * from the prompt opening). */
export type GuidedCreateKind = 'skill' | 'prompt'

/**
 * POO-403 U4: one of the composer/empty-state 「创建技能…」/「新建常用提示词…」
 * entries asks the shell to open a NEW-SESSION route prefilled with the
 * `[skill:polo-skill-creator]` mention + the kind's opening line. Same
 * renderer-local bus discipline as the events above: the views know only the
 * project id, the shell owns the navigation and the prefill.
 */
export interface GuidedCreateInChatBusEvent {
  projectId: string
  kind: GuidedCreateKind
}

const guidedCreateListeners = new Set<(event: GuidedCreateInChatBusEvent) => void>()

export function publishGuidedCreateInChat(event: GuidedCreateInChatBusEvent): void {
  for (const listener of guidedCreateListeners) listener(event)
}

export function subscribeGuidedCreateInChat(
  listener: (event: GuidedCreateInChatBusEvent) => void,
): () => void {
  guidedCreateListeners.add(listener)
  return () => { guidedCreateListeners.delete(listener) }
}
