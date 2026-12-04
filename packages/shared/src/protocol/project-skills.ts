import { z } from 'zod'
import {
  CreateProjectSkillInputSchema,
  PROJECT_SKILL_CHANGE_NOTE_MAX_CHARS,
  PROJECT_SKILL_DESCRIPTION_MAX_CHARS,
  PROJECT_SKILL_ICON_MAX_CHARS,
  PROJECT_SKILL_NAME_MAX_CHARS,
  PROJECT_SKILL_SLUG_MAX_CHARS,
  PROJECT_SKILL_SLUG_PATTERN,
  SetProjectSkillEnablementInputSchema,
  UpdateProjectSkillInputSchema,
  type ProjectSkillMutationResponse,
  type ProjectSkillProposal,
} from '../admin/project-skills-contract'

/**
 * Enterprise Project Skills (POO-253) wire contracts — the client side.
 *
 * Re-exports the generated admin contract (`../admin/project-skills-contract.ts`)
 * and adds only what the LOCAL_ONLY Electron/RPC boundary needs:
 * - workspace + productSpace + project scoped IPC payload schemas;
 * - local boundary `pskill_*` error codes for the transport whitelist;
 * - structured `ProjectSkillDraftProposedEvent` emitted by `propose_project_skill`
 *   (no DB write, no disk write — renderer consumes it for confirmation UI).
 */
export * from '../admin/project-skills-contract'

export const PROJECT_SKILLS_LOCAL_ERROR_CODES = [
  'pskill_unavailable_in_personal',
  'pskill_read_only',
  'pskill_export_failed',
  'pskill_import_read_failed',
  // POO-253 v2: raised by the local submit gate when the machine-local copy's
  // state cannot be evaluated (unknown base version, unreadable content,
  // unfinished discard re-sync) — a stale copy must never bypass conflict
  // protection, so it never rides the admin wire either.
  'pskill_local_state_unknown',
] as const
export type ProjectSkillsLocalErrorCode = (typeof PROJECT_SKILLS_LOCAL_ERROR_CODES)[number]

export const PROJECT_SKILL_PROJECT_ID_PATTERN =
  /^prj_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const nonBlank = (maxLength: number) => z.string()
  .max(maxLength)
  .refine(value => value.trim().length > 0, 'Must be a non-blank string')

export const ProjectSkillsScopeSchema = z.object({
  workspaceId: nonBlank(512),
  productSpaceId: nonBlank(512),
  projectId: z.string().regex(PROJECT_SKILL_PROJECT_ID_PATTERN, 'Invalid projectId format'),
}).strict()
export type ProjectSkillsScopeInput = z.output<typeof ProjectSkillsScopeSchema>

export const ProjectSkillListIpcInputSchema = ProjectSkillsScopeSchema
export type ProjectSkillListIpcInput = z.output<typeof ProjectSkillListIpcInputSchema>

export const ProjectSkillGetSourceIpcInputSchema = ProjectSkillsScopeSchema.extend({
  slug: z.string().min(1).max(PROJECT_SKILL_SLUG_MAX_CHARS).regex(PROJECT_SKILL_SLUG_PATTERN),
}).strict()
export type ProjectSkillGetSourceIpcInput = z.output<typeof ProjectSkillGetSourceIpcInputSchema>

export interface ProjectSkillGetSourceResult {
  content: string
}

export const ProjectSkillGetFilesIpcInputSchema = ProjectSkillGetSourceIpcInputSchema
export type ProjectSkillGetFilesIpcInput = z.output<typeof ProjectSkillGetFilesIpcInputSchema>

export interface ProjectSkillProjectedFile {
  path: string
  contentBase64: string
}

export interface ProjectSkillGetFilesResult {
  files: ProjectSkillProjectedFile[]
}

export const ProjectSkillCreateIpcInputSchema = ProjectSkillsScopeSchema.extend({
  input: CreateProjectSkillInputSchema,
}).strict()
export type ProjectSkillCreateIpcInput = z.output<typeof ProjectSkillCreateIpcInputSchema>

export const ProjectSkillUpdateIpcInputSchema = ProjectSkillsScopeSchema.extend({
  skillId: nonBlank(128),
  input: UpdateProjectSkillInputSchema,
}).strict()
export type ProjectSkillUpdateIpcInput = z.output<typeof ProjectSkillUpdateIpcInputSchema>

export const ProjectSkillDeleteIpcInputSchema = ProjectSkillsScopeSchema.extend({
  skillId: nonBlank(128),
}).strict()
export type ProjectSkillDeleteIpcInput = z.output<typeof ProjectSkillDeleteIpcInputSchema>

export const ProjectSkillSetEnablementIpcInputSchema = ProjectSkillsScopeSchema.extend({
  input: SetProjectSkillEnablementInputSchema,
}).strict()
export type ProjectSkillSetEnablementIpcInput = z.output<typeof ProjectSkillSetEnablementIpcInputSchema>

export const ProjectSkillExportIpcInputSchema = ProjectSkillsScopeSchema.extend({
  skillId: nonBlank(128),
  /** Optional suggested file name for the native save dialog (e.g. `my-skill.zip`). */
  suggestedFileName: z.string().trim().min(1).max(256).optional(),
}).strict()
export type ProjectSkillExportIpcInput = z.output<typeof ProjectSkillExportIpcInputSchema>

export const ProjectSkillExportAllIpcInputSchema = ProjectSkillsScopeSchema.extend({
  suggestedFileName: z.string().trim().min(1).max(256).optional(),
}).strict()
export type ProjectSkillExportAllIpcInput = z.output<typeof ProjectSkillExportAllIpcInputSchema>

export type ProjectSkillExportResult =
  | { canceled: true }
  | {
    canceled: false
    savedPath: string
    sizeBytes: number
    checksum?: string | null
    revision?: string | null
  }

export const ProjectSkillImportFromLocalIpcInputSchema = ProjectSkillsScopeSchema.extend({
  /** Absolute local path to either a `.zip` file or a skill folder containing `SKILL.md`. */
  sourcePath: z.string().trim().min(1).max(4_096),
  slug: z.string().min(1).max(PROJECT_SKILL_SLUG_MAX_CHARS).regex(PROJECT_SKILL_SLUG_PATTERN).optional(),
  name: nonBlank(PROJECT_SKILL_NAME_MAX_CHARS).optional(),
  description: nonBlank(PROJECT_SKILL_DESCRIPTION_MAX_CHARS).optional(),
  icon: z.string().trim().min(1).max(PROJECT_SKILL_ICON_MAX_CHARS).nullable().optional(),
}).strict()
export type ProjectSkillImportFromLocalIpcInput = z.output<typeof ProjectSkillImportFromLocalIpcInputSchema>

export const ProjectSkillListPersonalSkillsIpcInputSchema = ProjectSkillsScopeSchema
export type ProjectSkillListPersonalSkillsIpcInput = z.output<typeof ProjectSkillListPersonalSkillsIpcInputSchema>

export interface ProjectSkillPersonalSkillSummary {
  slug: string
  name: string
  description: string
  icon?: string
  fileCount: number
  totalBytes: number
}

export interface ProjectSkillListPersonalSkillsResult {
  skills: ProjectSkillPersonalSkillSummary[]
}

export const ProjectSkillImportFromPersonalIpcInputSchema = ProjectSkillsScopeSchema.extend({
  /** Slug of the installed personal skill under GLOBAL_AGENT_SKILLS_DIR (`~/.agents/skills`). */
  personalSlug: z.string().trim().min(1).max(256),
  /** Optional target slug in the project (defaults to normalized `personalSlug`). */
  targetSlug: z.string().min(1).max(PROJECT_SKILL_SLUG_MAX_CHARS).regex(PROJECT_SKILL_SLUG_PATTERN).optional(),
  name: nonBlank(PROJECT_SKILL_NAME_MAX_CHARS).optional(),
  description: nonBlank(PROJECT_SKILL_DESCRIPTION_MAX_CHARS).optional(),
  icon: z.string().trim().min(1).max(PROJECT_SKILL_ICON_MAX_CHARS).nullable().optional(),
}).strict()
export type ProjectSkillImportFromPersonalIpcInput = z.output<typeof ProjectSkillImportFromPersonalIpcInputSchema>

// ---------------------------------------------------------------------------
// Collaborative editing (POO-253 v2): local-copy state + version/proposal IPC
// ---------------------------------------------------------------------------

export const ProjectSkillTargetIpcInputSchema = ProjectSkillsScopeSchema.extend({
  skillId: nonBlank(128),
}).strict()
export type ProjectSkillTargetIpcInput = z.output<typeof ProjectSkillTargetIpcInputSchema>

export const ProjectSkillSubmitLocalCopyIpcInputSchema = ProjectSkillTargetIpcInputSchema
  .extend({
    /** Optional for direct editors; required (non-blank) when the caller submits a proposal. */
    note: z.string().trim().max(PROJECT_SKILL_CHANGE_NOTE_MAX_CHARS).optional(),
  }).strict()
export type ProjectSkillSubmitLocalCopyIpcInput = z.output<typeof ProjectSkillSubmitLocalCopyIpcInputSchema>

export const ProjectSkillRollbackIpcInputSchema = ProjectSkillTargetIpcInputSchema
  .extend({ version: z.number().int().min(1) }).strict()
export type ProjectSkillRollbackIpcInput = z.output<typeof ProjectSkillRollbackIpcInputSchema>

export const ProjectSkillProposalTargetIpcInputSchema = ProjectSkillsScopeSchema.extend({
  proposalId: nonBlank(128),
}).strict()
export type ProjectSkillProposalTargetIpcInput = z.output<typeof ProjectSkillProposalTargetIpcInputSchema>

export const ProjectSkillDecideProposalIpcInputSchema = ProjectSkillProposalTargetIpcInputSchema
  .extend({ decision: z.enum(['adopt', 'reject']) }).strict()
export type ProjectSkillDecideProposalIpcInput = z.output<typeof ProjectSkillDecideProposalIpcInputSchema>

const slugSchema = z.string().min(1).max(PROJECT_SKILL_SLUG_MAX_CHARS).regex(PROJECT_SKILL_SLUG_PATTERN)

export const ProjectSkillCopySpaceSkillIpcInputSchema = ProjectSkillsScopeSchema
  .extend({
    /** Slug of the installed space skill (canonical installation) to copy. */
    spaceSkillSlug: nonBlank(256),
    /** Optional target slug in the project (defaults to the space skill's own slug). */
    targetSlug: slugSchema.optional(),
  }).strict()
export type ProjectSkillCopySpaceSkillIpcInput = z.output<typeof ProjectSkillCopySpaceSkillIpcInputSchema>

export interface ProjectSkillPendingLocalProposal {
  proposalId: string
  note: string
  submittedAt: string
}

/**
 * POO-253 v2 (render-review R1-4): stable code for a `localError` — the raw
 * `localError` text stays English/log-shaped, the renderer localizes THIS code.
 */
export const PROJECT_SKILL_LOCAL_STATE_ERROR_CODES = [
  'base_version_unknown',
  'resync_failed',
  'skill_md_missing',
  'read_failed',
  'over_limit',
  'symlink',
  'unknown',
] as const
export type ProjectSkillLocalStateErrorCode = (typeof PROJECT_SKILL_LOCAL_STATE_ERROR_CODES)[number]

export interface ProjectSkillLocalState {
  slug: string
  skillId: string
  /** Absolute path of the machine-local working copy (projection directory). */
  path: string
  /** Server version this local copy is based on. */
  baseVersion: number
  /** Directory content differs from the synced content (or from the submitted content while a proposal is pending). */
  dirty: boolean
  pending: ProjectSkillPendingLocalProposal | null
  /** Local changes/a pending proposal exist AND the server version has moved ahead. */
  serverHasNewerVersion: boolean
  /** Why local state could not be evaluated (e.g. the package exceeds limits). */
  localError: string | null
  /**
   * Stable classification of `localError` (render-review R1-4): one-to-one with
   * the evaluator's branches; the renderer maps it to localized copy while the
   * raw `localError` remains available for logs/tooltips.
   */
  localErrorCode?: ProjectSkillLocalStateErrorCode | null
}

export interface ProjectSkillGetLocalStateResult {
  skills: ProjectSkillLocalState[]
}

export type ProjectSkillSubmitLocalCopyResult =
  | { mode: 'published'; response: ProjectSkillMutationResponse }
  | { mode: 'proposed'; proposal: ProjectSkillProposal }

// ---------------------------------------------------------------------------
// Draft proposal event (propose_project_skill tool → renderer)
// ---------------------------------------------------------------------------

export interface ProjectSkillDraftFile {
  path: string
  content_base64: string
  sizeBytes: number
}

/**
 * Structured draft event emitted when the agent invokes `propose_project_skill`
 * inside an authorized enterprise project session. Ephemeral by design: never
 * written to disk or DB; discarded automatically when the session ends/cancels.
 */
export interface ProjectSkillDraftProposedEvent {
  draftId: string
  sessionId: string
  workspaceId: string
  productSpaceId: string
  projectId: string
  name: string
  description: string
  icon?: string
  files: ProjectSkillDraftFile[]
  createdAt: string
}
