import { z } from 'zod'
import {
  CreateProjectSkillInputSchema,
  PROJECT_SKILL_DESCRIPTION_MAX_CHARS,
  PROJECT_SKILL_ICON_MAX_CHARS,
  PROJECT_SKILL_NAME_MAX_CHARS,
  PROJECT_SKILL_SLUG_MAX_CHARS,
  PROJECT_SKILL_SLUG_PATTERN,
  SetProjectSkillEnablementInputSchema,
  UpdateProjectSkillInputSchema,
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
