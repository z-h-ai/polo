// GENERATED from polo-admin/src/lib/project-skills/contract.ts
// Source SHA-256: c75b38bcae35ef8164762b7b53926995ff0a5a58a38dba02c9f2f0636770a55d
// Run backend scripts/sync-project-skills-contract.mjs --client <checkout>; do not edit.

import { z } from "zod";

// Backend authority. Generate the client derivative using
// scripts/sync-project-skills-contract.mjs; never maintain another wire schema.
export const PROJECT_SKILLS_CONTRACT_VERSION = 2 as const;

export const PROJECT_SKILLS_ERROR_CODES = [
  "pskill_signin_required",
  "pskill_not_member",
  "pskill_forbidden",
  "pskill_not_found",
  "pskill_slug_conflict",
  "pskill_validation_error",
  "pskill_invalid_package",
  "pskill_payload_too_large",
  "pskill_export_too_large",
  "pskill_quota_exceeded",
  "pskill_storage_unavailable",
  "pskill_service_unavailable",
  // POO-268: per-account in-flight upload gate (429 before large body buffering):
  "pskill_upload_busy",
  // v2 (collaborative editing):
  "pskill_revision_conflict", // 409 baseVersion (or proposal baseVersion) ≠ current version
  "pskill_note_required", // 422 member submission with a blank "what changed" note
  "pskill_not_direct_editor", // 403 non-direct-editor calling publish/rollback/PATCH
  "pskill_proposal_forbidden", // 403 direct editor attempting the proposal channel
  "pskill_proposal_not_pending", // 409 adopt/reject on a non-pending proposal
  // POL-309 (poo205-contract-r2): account-owned (personal-space) projects.
  "pskill_proposal_unavailable_in_personal", // 422
] as const;
export type ProjectSkillsErrorCode = (typeof PROJECT_SKILLS_ERROR_CODES)[number];

export const PROJECT_SKILL_SOURCES = ["chat", "import"] as const;
export type ProjectSkillSource = (typeof PROJECT_SKILL_SOURCES)[number];

export const PROJECT_SKILL_CHANGE_NOTE_MAX_CHARS = 500;
export const PROJECT_SKILL_VERSION_RETENTION = 10;
export const PROJECT_SKILL_VERSION_KINDS = ["create", "publish", "proposal_adopted", "rollback"] as const;
export type ProjectSkillVersionKind = (typeof PROJECT_SKILL_VERSION_KINDS)[number];
export const PROJECT_SKILL_PROPOSAL_STATUSES = ["pending", "adopted", "rejected"] as const;
export type ProjectSkillProposalStatus = (typeof PROJECT_SKILL_PROPOSAL_STATUSES)[number];

export const PROJECT_SKILL_REF_KINDS = ["project", "space"] as const;
export type ProjectSkillRefKind = (typeof PROJECT_SKILL_REF_KINDS)[number];
/** POL-309: on an ACCOUNT-OWNED personal project, a `space` reference's id
 * equals the `artifactSlug` or `artifactId` of one of the owner's personal
 * catalog skills (the client sends the slug; POO-253 projection matches in
 * that order). Enterprise projects keep their existing `space` semantics
 * (the circle-distributed space skill) — validating that gap is out of
 * scope here. */

export const PROJECT_SKILL_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PROJECT_SKILL_SLUG_MAX_CHARS = 64;
export const PROJECT_SKILL_NAME_MAX_CHARS = 256;
export const PROJECT_SKILL_DESCRIPTION_MAX_CHARS = 8_192;
export const PROJECT_SKILL_ICON_MAX_CHARS = 64;
export const PROJECT_SKILL_MAX_FILES = 200;
export const PROJECT_SKILL_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const PROJECT_SKILL_MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const PROJECT_SKILL_MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
export const PROJECT_SKILL_MAX_EXPORT_ALL_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
export const PROJECT_SKILL_HARD_MAX_FILES = 2_000;
export const PROJECT_SKILL_HARD_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const PROJECT_SKILL_HARD_MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
export const PROJECT_SKILL_HARD_MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
export const PROJECT_SKILL_COUNT_SOFT_LIMIT = 200;
export const PROJECT_SKILL_REF_ID_MAX_CHARS = 128;

const uuid = z.string().uuid();
const isoTimestamp = z.string().datetime({ offset: true });
const checksum = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const nonBlank = (max: number) => z.string().trim().min(1).max(max);

export const ProjectSkillSlugSchema = z
  .string()
  .min(1)
  .max(PROJECT_SKILL_SLUG_MAX_CHARS)
  .regex(PROJECT_SKILL_SLUG_PATTERN);

export const ProjectSkillFileManifestEntrySchema = z
  .object({
    path: z.string().min(1).max(256),
    sizeBytes: z.number().int().min(0),
    sha256: sha256Hex,
  })
  .strict();
export type ProjectSkillFileManifestEntry = z.infer<typeof ProjectSkillFileManifestEntrySchema>;

export const ProjectSkillFileInputSchema = z
  .object({
    path: z.string().trim().min(1).max(256),
    content: z.string(),
    encoding: z.enum(["utf8", "base64"]).optional(),
  })
  .strict();
export type ProjectSkillFileInput = z.infer<typeof ProjectSkillFileInputSchema>;

export const ProjectSkillSchema = z
  .object({
    id: uuid,
    projectId: z.string().min(1).max(40),
    slug: ProjectSkillSlugSchema,
    name: nonBlank(PROJECT_SKILL_NAME_MAX_CHARS),
    description: nonBlank(PROJECT_SKILL_DESCRIPTION_MAX_CHARS),
    icon: z.string().trim().min(1).max(PROJECT_SKILL_ICON_MAX_CHARS).nullable(),
    source: z.enum(PROJECT_SKILL_SOURCES),
    files: z.array(ProjectSkillFileManifestEntrySchema).max(PROJECT_SKILL_HARD_MAX_FILES),
    checksum,
    createdByAccountId: uuid,
    createdAt: isoTimestamp,
    updatedAt: isoTimestamp,
    version: z.number().int().min(1), // current version number (monotonically increasing)
    versionCount: z.number().int().min(1).max(PROJECT_SKILL_VERSION_RETENTION), // retained version rows
    canDirectEdit: z.boolean(), // viewer is a direct editor (creator or project owner/manager)
    pendingProposalCount: z.number().int().min(0), // pending proposals on this skill (0 for non-direct-editors)
  })
  .strict();
export type ProjectSkill = z.infer<typeof ProjectSkillSchema>;

export const ProjectSkillEnablementSchema = z
  .object({
    accountId: uuid,
    projectId: z.string().min(1).max(40),
    skillRefKind: z.enum(PROJECT_SKILL_REF_KINDS),
    skillRefId: z.string().trim().min(1).max(PROJECT_SKILL_REF_ID_MAX_CHARS),
    enabled: z.boolean(),
    updatedAt: isoTimestamp,
  })
  .strict();
export type ProjectSkillEnablement = z.infer<typeof ProjectSkillEnablementSchema>;

export const ListProjectSkillsResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_SKILLS_CONTRACT_VERSION),
    projectId: z.string().min(1).max(40),
    revision: sha256Hex,
    skills: z.array(ProjectSkillSchema).max(PROJECT_SKILL_COUNT_SOFT_LIMIT),
    enablements: z.array(ProjectSkillEnablementSchema),
    pendingReviewCount: z.number().int().min(0), // pending proposals the viewer may review
  })
  .strict();
export type ListProjectSkillsResponse = z.infer<typeof ListProjectSkillsResponseSchema>;

export const CreateProjectSkillInputSchema = z
  .object({
    slug: ProjectSkillSlugSchema,
    name: nonBlank(PROJECT_SKILL_NAME_MAX_CHARS).optional(),
    description: nonBlank(PROJECT_SKILL_DESCRIPTION_MAX_CHARS).optional(),
    icon: z.string().trim().min(1).max(PROJECT_SKILL_ICON_MAX_CHARS).nullable().optional(),
    source: z.enum(PROJECT_SKILL_SOURCES),
    files: z.array(ProjectSkillFileInputSchema).min(1).max(PROJECT_SKILL_HARD_MAX_FILES).optional(),
    archiveBase64: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasFiles = value.files !== undefined;
    const hasArchive = value.archiveBase64 !== undefined;
    if (hasFiles === hasArchive) {
      ctx.addIssue({
        code: "custom",
        message: "Provide exactly one of files or archiveBase64",
        path: ["files"],
      });
    }
  });
export type CreateProjectSkillInput = z.infer<typeof CreateProjectSkillInputSchema>;

export const UpdateProjectSkillInputSchema = z
  .object({
    name: nonBlank(PROJECT_SKILL_NAME_MAX_CHARS).optional(),
    description: nonBlank(PROJECT_SKILL_DESCRIPTION_MAX_CHARS).optional(),
    icon: z.string().trim().min(1).max(PROJECT_SKILL_ICON_MAX_CHARS).nullable().optional(),
    files: z.array(ProjectSkillFileInputSchema).min(1).max(PROJECT_SKILL_HARD_MAX_FILES).optional(),
    archiveBase64: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.files !== undefined && value.archiveBase64 !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Cannot provide both files and archiveBase64",
        path: ["files"],
      });
    }
    if (
      value.name === undefined
      && value.description === undefined
      && value.icon === undefined
      && value.files === undefined
      && value.archiveBase64 === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        message: "At least one field must be provided for update",
        path: [],
      });
    }
  });
export type UpdateProjectSkillInput = z.infer<typeof UpdateProjectSkillInputSchema>;

export const ProjectSkillMutationResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_SKILLS_CONTRACT_VERSION),
    revision: sha256Hex,
    skill: ProjectSkillSchema,
  })
  .strict();
export type ProjectSkillMutationResponse = z.infer<typeof ProjectSkillMutationResponseSchema>;

export const DeleteProjectSkillResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_SKILLS_CONTRACT_VERSION),
    projectId: z.string().min(1).max(40),
    skillId: uuid,
    deleted: z.literal(true),
    revision: sha256Hex,
  })
  .strict();
export type DeleteProjectSkillResponse = z.infer<typeof DeleteProjectSkillResponseSchema>;

export const SetProjectSkillEnablementInputSchema = z
  .object({
    skillRefKind: z.enum(PROJECT_SKILL_REF_KINDS),
    skillRefId: z.string().trim().min(1).max(PROJECT_SKILL_REF_ID_MAX_CHARS),
    enabled: z.boolean(),
  })
  .strict();
export type SetProjectSkillEnablementInput = z.infer<typeof SetProjectSkillEnablementInputSchema>;

export const SetProjectSkillEnablementResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_SKILLS_CONTRACT_VERSION),
    revision: sha256Hex,
    enablement: ProjectSkillEnablementSchema,
  })
  .strict();
export type SetProjectSkillEnablementResponse = z.infer<typeof SetProjectSkillEnablementResponseSchema>;

export const ProjectSkillVersionSchema = z
  .object({
    version: z.number().int().min(1),
    kind: z.enum(PROJECT_SKILL_VERSION_KINDS),
    changeNote: z.string().max(PROJECT_SKILL_CHANGE_NOTE_MAX_CHARS).nullable(),
    checksum,
    createdByAccountId: uuid,
    createdByName: z.string().min(1).max(256),
    submittedByAccountId: uuid.nullable(), // proposal submitter for proposal_adopted versions
    submittedByName: z.string().min(1).max(256).nullable(),
    rollbackFromVersion: z.number().int().min(1).nullable(), // source version for rollback
    createdAt: isoTimestamp,
  })
  .strict();
export type ProjectSkillVersion = z.infer<typeof ProjectSkillVersionSchema>;

export const ListProjectSkillVersionsResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_SKILLS_CONTRACT_VERSION),
    projectId: z.string().min(1).max(40),
    skillId: uuid,
    currentVersion: z.number().int().min(1),
    versions: z.array(ProjectSkillVersionSchema).max(PROJECT_SKILL_VERSION_RETENTION), // newest → oldest
  })
  .strict();
export type ListProjectSkillVersionsResponse = z.infer<typeof ListProjectSkillVersionsResponseSchema>;

export const PublishProjectSkillVersionInputSchema = z
  .object({
    baseVersion: z.number().int().min(1),
    note: z.string().trim().max(PROJECT_SKILL_CHANGE_NOTE_MAX_CHARS).optional(), // optional for direct editors
    files: z.array(ProjectSkillFileInputSchema).min(1).max(PROJECT_SKILL_HARD_MAX_FILES),
  })
  .strict();
export type PublishProjectSkillVersionInput = z.infer<typeof PublishProjectSkillVersionInputSchema>;

export const SubmitProjectSkillProposalInputSchema = z
  .object({
    baseVersion: z.number().int().min(1),
    note: nonBlank(PROJECT_SKILL_CHANGE_NOTE_MAX_CHARS), // required for member submissions
    files: z.array(ProjectSkillFileInputSchema).min(1).max(PROJECT_SKILL_HARD_MAX_FILES),
  })
  .strict();
export type SubmitProjectSkillProposalInput = z.infer<typeof SubmitProjectSkillProposalInputSchema>;

export const ProjectSkillProposalSchema = z
  .object({
    id: uuid,
    projectId: z.string().min(1).max(40),
    skillId: uuid,
    slug: ProjectSkillSlugSchema,
    skillName: z.string().min(1).max(PROJECT_SKILL_NAME_MAX_CHARS),
    skillIcon: z.string().trim().min(1).max(PROJECT_SKILL_ICON_MAX_CHARS).nullable(),
    submittedByAccountId: uuid,
    submittedByName: z.string().min(1).max(256),
    baseVersion: z.number().int().min(1),
    note: z.string().min(1).max(PROJECT_SKILL_CHANGE_NOTE_MAX_CHARS),
    fileCount: z.number().int().min(1),
    files: z.array(ProjectSkillFileManifestEntrySchema).max(PROJECT_SKILL_HARD_MAX_FILES),
    checksum,
    status: z.enum(PROJECT_SKILL_PROPOSAL_STATUSES),
    submittedAt: isoTimestamp,
    reviewedAt: isoTimestamp.nullable(),
    reviewedByName: z.string().min(1).max(256).nullable(),
    resultingVersion: z.number().int().min(1).nullable(),
  })
  .strict();
export type ProjectSkillProposal = z.infer<typeof ProjectSkillProposalSchema>;

export const SubmitProjectSkillProposalResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_SKILLS_CONTRACT_VERSION),
    proposal: ProjectSkillProposalSchema,
  })
  .strict();
export type SubmitProjectSkillProposalResponse = z.infer<typeof SubmitProjectSkillProposalResponseSchema>;

export const ListProjectSkillProposalsResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_SKILLS_CONTRACT_VERSION),
    projectId: z.string().min(1).max(40),
    reviewable: z.array(ProjectSkillProposalSchema).max(100), // pending proposals the viewer may review, newest → oldest
    mine: z.array(ProjectSkillProposalSchema).max(100), // proposals submitted by the viewer (any status), newest → oldest
  })
  .strict();
export type ListProjectSkillProposalsResponse = z.infer<typeof ListProjectSkillProposalsResponseSchema>;

export const ProjectSkillProposalFilesResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_SKILLS_CONTRACT_VERSION),
    proposalId: uuid,
    files: z
      .array(z.object({ path: z.string().min(1).max(256), contentBase64: z.string() }).strict())
      .max(PROJECT_SKILL_HARD_MAX_FILES),
  })
  .strict();
export type ProjectSkillProposalFilesResponse = z.infer<typeof ProjectSkillProposalFilesResponseSchema>;

export const DecideProjectSkillProposalInputSchema = z
  .object({ decision: z.enum(["adopt", "reject"]) })
  .strict();
export type DecideProjectSkillProposalInput = z.infer<typeof DecideProjectSkillProposalInputSchema>;

export const DecideProjectSkillProposalResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_SKILLS_CONTRACT_VERSION),
    revision: sha256Hex,
    proposal: ProjectSkillProposalSchema,
    skill: ProjectSkillSchema, // new version after adoption; unchanged after rejection
  })
  .strict();
export type DecideProjectSkillProposalResponse = z.infer<typeof DecideProjectSkillProposalResponseSchema>;

export const ProjectSkillLimitsSchema = z
  .object({
    maxArchiveBytes: z.number().int().positive().max(PROJECT_SKILL_HARD_MAX_ARCHIVE_BYTES),
    maxFileBytes: z.number().int().positive().max(PROJECT_SKILL_HARD_MAX_FILE_BYTES),
    maxUncompressedBytes: z.number().int().positive().max(PROJECT_SKILL_HARD_MAX_UNCOMPRESSED_BYTES),
    maxFiles: z.number().int().positive().max(PROJECT_SKILL_HARD_MAX_FILES),
  })
  .strict();
export type ProjectSkillLimits = z.infer<typeof ProjectSkillLimitsSchema>;

export const ProjectSkillLimitsResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_SKILLS_CONTRACT_VERSION),
    limits: ProjectSkillLimitsSchema,
    hardLimits: ProjectSkillLimitsSchema,
    updatedAt: isoTimestamp,
  })
  .strict();
export type ProjectSkillLimitsResponse = z.infer<typeof ProjectSkillLimitsResponseSchema>;

export const ProjectSkillsErrorEnvelopeSchema = z
  .object({
    error: z.enum(PROJECT_SKILLS_ERROR_CODES),
    message: z.string().max(512),
    requestId: z.string().optional(),
  })
  .strict();
export type ProjectSkillsErrorEnvelope = z.infer<typeof ProjectSkillsErrorEnvelopeSchema>;
