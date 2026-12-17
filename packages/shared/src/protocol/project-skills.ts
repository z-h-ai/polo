import { z } from 'zod'
import {
  CreateProjectSkillInputSchema,
  ProjectSkillSlugSchema,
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
  // POO-331 S6: the chat-side draft registration no longer matches (unknown,
  // expired, scope drift, or the staged package's content hash changed before
  // the user confirmed). Raised locally by pskill:create's draft branch — the
  // bytes are re-read from the staged source path at save time, so the admin
  // wire is never involved.
  'pskill_draft_changed',
] as const
export type ProjectSkillsLocalErrorCode = (typeof PROJECT_SKILLS_LOCAL_ERROR_CODES)[number]

export const PROJECT_SKILL_PROJECT_ID_PATTERN =
  /^prj_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const nonBlank = (maxLength: number) => z.string()
  .max(maxLength)
  .refine(value => value.trim().length > 0, 'Must be a non-blank string')

// ---------------------------------------------------------------------------
// POO-331 S1: slug derivation moved UP from the renderer
// (apps/electron/src/renderer/components/project-skills/project-skills-utils.ts)
// into the shared protocol module so the chat-install service path derives the
// SAME slugs as the skills page. Behavior is unchanged, verbatim.
// ---------------------------------------------------------------------------

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * Derive a valid kebab-case slug (`PROJECT_SKILL_SLUG_PATTERN`) from a display
 * name. When non-ASCII characters are stripped or the ASCII remainder is empty,
 * very short (< 3 chars), or purely numeric, appends a deterministic 6-char
 * FNV-1a hash (`${normalized || 'skill'}-${hash}`) so distinct names never collide.
 */
export function deriveProjectSkillSlug(name: string, fallbackSeed = 'draft'): string {
  const trimmed = name.trim()
  const normalized = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, PROJECT_SKILL_SLUG_MAX_CHARS)
    .replace(/-+$/g, '')
  const hadNonAscii = /[^\x20-\x7E]/.test(trimmed)
  const isTooShortOrNumeric = !normalized || normalized.length < 3 || /^\d+$/.test(normalized)
  if (normalized && !hadNonAscii && !isTooShortOrNumeric && PROJECT_SKILL_SLUG_PATTERN.test(normalized)) {
    return normalized
  }
  const seed = trimmed || fallbackSeed
  const suffix = fnv1aHex(seed).slice(0, 6)
  const prefixMax = PROJECT_SKILL_SLUG_MAX_CHARS - suffix.length - 1
  const prefix = (normalized || 'skill').slice(0, prefixMax).replace(/-+$/g, '') || 'skill'
  return `${prefix}-${suffix}`
}

export const ProjectSkillsScopeSchema = z.object({
  workspaceId: nonBlank(512),
  productSpaceId: nonBlank(512),
  projectId: z.string().regex(PROJECT_SKILL_PROJECT_ID_PATTERN, 'Invalid projectId format'),
}).strict()
export type ProjectSkillsScopeInput = z.output<typeof ProjectSkillsScopeSchema>

export const ProjectSkillListIpcInputSchema = ProjectSkillsScopeSchema
export type ProjectSkillListIpcInput = z.output<typeof ProjectSkillListIpcInputSchema>

// ---------------------------------------------------------------------------
// POO-306 D2: the callable-skill read channel (pskill:listCallable)
// ---------------------------------------------------------------------------

/**
 * One skill the composer may name in THIS project: enabled project skills,
 * the space skills enabled for this account here, and — always last — the
 * read-only system skill shipped with the app (POO-403). The project/space
 * entries are the SAME merged list the model loads per turn
 * (`loadEnterpriseProjectSkillCatalog().callable`). Personal global skills
 * never appear. Disabled skills and space skills shadowed by a same-slug
 * project skill are already excluded server-side.
 */
export const ProjectCallableSkillSchema = z.object({
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  icon: z.string().nullable(),
  /** 'system' = built into the app, read-only, always appended last. */
  source: z.enum(['project', 'space', 'system']),
  /** Project skills only (the project-skill row id); null for space and system skills. */
  skillId: z.string().nullable(),
  /** Display name of the owning space for space skills; null when unknown. */
  spaceName: z.string().nullable(),
}).strict()
export type ProjectCallableSkill = z.output<typeof ProjectCallableSkillSchema>

export const ProjectSkillListCallableIpcInputSchema = ProjectSkillsScopeSchema
export type ProjectSkillListCallableIpcInput = z.output<typeof ProjectSkillListCallableIpcInputSchema>

export interface ProjectSkillListCallableResult {
  skills: ProjectCallableSkill[]
}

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

// ---------------------------------------------------------------------------
// POO-331 S6: pskill:create's draft branch. The agent's `propose_project_skill`
// no longer carries bytes — the package lives at a local path registered in the
// main process. The draft card only ever sends the draft id plus the (possibly
// user-edited) display fields; the service re-reads the package from the
// registered source path, compares content hashes, and creates with the
//「对话创建」source. No new pskill channel.
// ---------------------------------------------------------------------------

export const ProjectSkillCreateFromDraftInputSchema = z.object({
  slug: ProjectSkillSlugSchema,
  name: nonBlank(PROJECT_SKILL_NAME_MAX_CHARS).optional(),
}).strict()
export type ProjectSkillCreateFromDraftInput = z.output<typeof ProjectSkillCreateFromDraftInputSchema>

export const ProjectSkillCreateFromDraftIpcInputSchema = ProjectSkillsScopeSchema.extend({
  draftId: nonBlank(128),
  input: ProjectSkillCreateFromDraftInputSchema,
}).strict()
export type ProjectSkillCreateFromDraftIpcInput = z.output<typeof ProjectSkillCreateFromDraftIpcInputSchema>

export const ProjectSkillCreateIpcInputUnionSchema = z.union([
  ProjectSkillCreateIpcInputSchema,
  ProjectSkillCreateFromDraftIpcInputSchema,
])
export type ProjectSkillCreateIpcInputUnion = z.output<typeof ProjectSkillCreateIpcInputUnionSchema>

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

/**
 * POO-331 S6: one package file in a draft event — path + size ONLY. The bytes
 * stay on disk at the registered source path; they never ride the event.
 */
export interface ProjectSkillDraftFile {
  path: string
  sizeBytes: number
}

/**
 * Upper bound for the SKILL.md preview carried by a draft event (the only
 * package text the renderer receives — the card's expandable preview).
 */
export const PROJECT_SKILL_DRAFT_PREVIEW_MAX_CHARS = 16_384

/**
 * Structured draft event emitted when the agent invokes `propose_project_skill`
 * inside an authorized enterprise project session. Ephemeral by design: never
 * written to disk or DB; discarded automatically when the session ends/cancels.
 *
 * POO-331 S6: no base64 anywhere. The event carries the package's file list
 * (paths + sizes), a bounded SKILL.md preview, and the draft id the card's
 * save action hands back to `pskill:create`'s draft branch — the bytes are
 * re-read server-side from the registered source path.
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
  /** SKILL.md text (capped at PROJECT_SKILL_DRAFT_PREVIEW_MAX_CHARS). */
  skillMdPreview: string
  files: ProjectSkillDraftFile[]
  createdAt: string
}

// ---------------------------------------------------------------------------
// Local import failure detail (POO-268)
// ---------------------------------------------------------------------------

/**
 * Why `pskill:importFromLocal` / `pskill:importFromPersonalSkills` rejected
 * the package — one stable key per gate, in the order the gates run. The
 * renderer localizes THIS key (plus `path`/`actual`/`limit`); the raw English
 * `message` stays log-shaped.
 */
export const PROJECT_SKILL_IMPORT_FAILURE_REASONS = [
  'archive_too_large', // ZIP bytes > PROJECT_SKILL_MAX_ARCHIVE_BYTES (checked before unzip)
  'file_too_large', // one entry > PROJECT_SKILL_MAX_FILE_BYTES
  'expanded_too_large', // uncompressed total > PROJECT_SKILL_MAX_UNCOMPRESSED_BYTES
  'too_many_files', // file count > PROJECT_SKILL_MAX_FILES
  'invalid_zip', // not a readable ZIP / central directory
  'invalid_path', // absolute path, '..', NUL, reserved or over-long segment
  'duplicate_path', // same normalized path twice, or file/dir type conflict
  'unsupported_entry_type', // symlink / device / socket entry inside the ZIP
  'nested_archive', // zip/tar payload bundled inside the skill
  'executable_binary', // ELF / PE / Mach-O payload inside the skill
  'missing_skill_md', // no SKILL.md at the package root
  'empty_skill_md', // SKILL.md present but blank
  'unreadable_skill_md', // SKILL.md exists but is not valid UTF-8 text
  'invalid_package', // any other structural rule in validateProjectSkillFiles
  'symlink_source', // the picked source path is a symbolic link
  'unsupported_source', // not a .zip and not a directory
  'read_failed', // source could not be read from disk
  'slug_invalid', // no kebab-case slug could be inferred
] as const
export type ProjectSkillImportFailureReason = (typeof PROJECT_SKILL_IMPORT_FAILURE_REASONS)[number]

export interface ProjectSkillImportFailureLimits {
  maxArchiveBytes: number
  maxFileBytes: number
  maxUncompressedBytes: number
  maxFiles: number
}

export interface ProjectSkillImportFailureDetail {
  reason: ProjectSkillImportFailureReason
  /** Package-relative path of the offending entry (when the gate is about one entry). */
  path?: string
  /** Measured value for size/count gates, in the same unit as `limit`. */
  actual?: number
  limit?: number
  /** Active runtime package limits when the gate fired (admin-configurable). */
  limits?: ProjectSkillImportFailureLimits
}

const IMPORT_FAILURE_MARKER = '[pskill-import '

/**
 * Serializes a failure detail as the trailing segment of the error message.
 * The Electron context bridge clones an Error from its MESSAGE alone (see
 * `rpc-error-bridge.ts`), so `code` already rides in the message; the detail
 * rides the same way, as JSON inside a `[pskill-import …]` tail that
 * {@link decodeProjectSkillImportFailureDetail} parses back.
 */
export function encodeProjectSkillImportFailureDetail(detail: ProjectSkillImportFailureDetail): string {
  return `${IMPORT_FAILURE_MARKER}${JSON.stringify(detail)}]`
}

/** Parses the `[pskill-import {…}]` tail; null when the message carries none. */
export function decodeProjectSkillImportFailureDetail(message: unknown): ProjectSkillImportFailureDetail | null {
  if (typeof message !== 'string') return null
  const start = message.lastIndexOf(IMPORT_FAILURE_MARKER)
  if (start < 0 || !message.endsWith(']')) return null
  try {
    return parseProjectSkillImportFailureDetail(JSON.parse(message.slice(start + IMPORT_FAILURE_MARKER.length, -1)))
  } catch {
    return null
  }
}

function parseImportFailureLimits(value: unknown): ProjectSkillImportFailureLimits | undefined {
  if (!value || typeof value !== 'object') return undefined
  const candidate = value as Partial<ProjectSkillImportFailureLimits>
  if (
    !Number.isFinite(candidate.maxArchiveBytes)
    || !Number.isFinite(candidate.maxFileBytes)
    || !Number.isFinite(candidate.maxUncompressedBytes)
    || !Number.isFinite(candidate.maxFiles)
  ) {
    return undefined
  }
  return {
    maxArchiveBytes: Number(candidate.maxArchiveBytes),
    maxFileBytes: Number(candidate.maxFileBytes),
    maxUncompressedBytes: Number(candidate.maxUncompressedBytes),
    maxFiles: Number(candidate.maxFiles),
  }
}

/** Validates an already-parsed detail (the live `detail` property on a direct caller's error). */
export function parseProjectSkillImportFailureDetail(value: unknown): ProjectSkillImportFailureDetail | null {
  if (!value || typeof value !== 'object') return null
  const parsed = value as Partial<ProjectSkillImportFailureDetail> & {
    offendingPath?: unknown
    actualBytes?: unknown
    limitBytes?: unknown
    actualCount?: unknown
    limitCount?: unknown
  }
  const rawReason = parsed.reason === ('uncompressed_too_large' as unknown)
    ? 'expanded_too_large'
    : parsed.reason
  const reasons: readonly string[] = PROJECT_SKILL_IMPORT_FAILURE_REASONS
  if (typeof rawReason !== 'string' || !reasons.includes(rawReason)) return null
  const path = typeof parsed.path === 'string' && parsed.path
    ? parsed.path
    : typeof parsed.offendingPath === 'string' && parsed.offendingPath
      ? parsed.offendingPath
      : undefined
  const actual = Number.isFinite(parsed.actual)
    ? Number(parsed.actual)
    : Number.isFinite(parsed.actualBytes)
      ? Number(parsed.actualBytes)
      : Number.isFinite(parsed.actualCount)
        ? Number(parsed.actualCount)
        : undefined
  const limit = Number.isFinite(parsed.limit)
    ? Number(parsed.limit)
    : Number.isFinite(parsed.limitBytes)
      ? Number(parsed.limitBytes)
      : Number.isFinite(parsed.limitCount)
        ? Number(parsed.limitCount)
        : undefined
  const limits = parseImportFailureLimits(parsed.limits)
  return {
    reason: rawReason as ProjectSkillImportFailureReason,
    ...(path ? { path } : {}),
    ...(actual !== undefined ? { actual } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(limits ? { limits } : {}),
  }
}
