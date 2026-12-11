/**
 * POO-331 S6 — the in-memory project skill draft registry.
 *
 * `propose_project_skill` no longer carries bytes: the tool hands over the
 * package's LOCATION, the service loads and validates it with the exact
 * page-import gates, and THIS registry records the staged draft so the draft
 * card's save action (`pskill:create`'s draft branch) can re-read the package
 * from the same path and compare content hashes before creating anything.
 *
 * Registrations live in main-process memory ONLY — nothing is written to disk
 * or database — and expire after 24 hours (D4). A restart orphans every draft
 * by design: the save branch answers `pskill_draft_changed` and the user
 * re-proposes.
 */

export interface StagedProjectSkillDraft {
  draftId: string
  sessionId: string
  workspaceId: string
  productSpaceId: string
  projectId: string
  /** Display name from the tool call (what the draft card shows). */
  name: string
  /** Description from the tool call (what the draft card shows). */
  description: string
  icon?: string
  /** Absolute local path the package was staged from. */
  sourcePath: string
  /** Stable content hash over the staged file set (computeProjectSkillFilesHash). */
  contentHash: string
  fileCount: number
  totalBytes: number
  /** SKILL.md text preview, capped at PROJECT_SKILL_DRAFT_PREVIEW_MAX_CHARS. */
  skillMdPreview: string
  /** Package manifest as reported to the renderer: paths + sizes, never bytes. */
  files: Array<{ path: string; sizeBytes: number }>
  createdAt: string
  /** Epoch ms after which the draft no longer resolves. */
  expiresAt: number
}

/** D4: a staged draft lives for 24 hours, then it is gone. */
export const PROJECT_SKILL_DRAFT_TTL_MS = 24 * 60 * 60 * 1000

const registry = new Map<string, StagedProjectSkillDraft>()

/** Registers a staged draft; sweeps expired entries first. */
export function registerProjectSkillDraft(draft: StagedProjectSkillDraft): StagedProjectSkillDraft {
  sweepExpiredProjectSkillDrafts()
  registry.set(draft.draftId, draft)
  return draft
}

/**
 * Resolves a staged draft. Returns null when the id is unknown, the draft
 * expired, or the caller's scope (workspace / space / project) does not match
 * the scope the draft was staged for — every one of those is the same
 * "this draft can no longer be trusted" outcome for the save branch.
 */
export function getProjectSkillDraft(
  draftId: string,
  scope: { workspaceId: string; productSpaceId: string; projectId: string },
): StagedProjectSkillDraft | null {
  sweepExpiredProjectSkillDrafts()
  const draft = registry.get(draftId)
  if (!draft) return null
  if (draft.workspaceId !== scope.workspaceId) return null
  if (draft.productSpaceId !== scope.productSpaceId) return null
  if (draft.projectId !== scope.projectId) return null
  return draft
}

/** Removes a draft (after a successful create); no-op when unknown. */
export function consumeProjectSkillDraft(draftId: string): void {
  registry.delete(draftId)
}

function sweepExpiredProjectSkillDrafts(): void {
  const now = Date.now()
  for (const [id, draft] of registry) {
    if (draft.expiresAt <= now) registry.delete(id)
  }
}

/** Test seam — clears every registration. */
export function resetProjectSkillDraftRegistryForTests(): void {
  registry.clear()
}
