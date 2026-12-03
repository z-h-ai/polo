// GENERATED from polo-admin/src/lib/project-skills/contract.ts
// Source SHA-256: efc8ae42a19453a33ad43f784260ca153d70f62d26d6946af70251c18565a634
// Run backend scripts/sync-project-skills-contract.mjs --client <checkout>; do not edit.

import { z } from "zod";

// Backend authority. Generate the client derivative using
// scripts/sync-project-skills-contract.mjs; never maintain another wire schema.
export const PROJECT_SKILLS_CONTRACT_VERSION = 1 as const;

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
] as const;
export type ProjectSkillsErrorCode = (typeof PROJECT_SKILLS_ERROR_CODES)[number];

export const PROJECT_SKILL_SOURCES = ["chat", "import"] as const;
export type ProjectSkillSource = (typeof PROJECT_SKILL_SOURCES)[number];

export const PROJECT_SKILL_REF_KINDS = ["project", "space"] as const;
export type ProjectSkillRefKind = (typeof PROJECT_SKILL_REF_KINDS)[number];

export const PROJECT_SKILL_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PROJECT_SKILL_SLUG_MAX_CHARS = 64;
export const PROJECT_SKILL_NAME_MAX_CHARS = 256;
export const PROJECT_SKILL_DESCRIPTION_MAX_CHARS = 8_192;
export const PROJECT_SKILL_ICON_MAX_CHARS = 64;
export const PROJECT_SKILL_MAX_FILES = 200;
export const PROJECT_SKILL_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const PROJECT_SKILL_MAX_ARCHIVE_BYTES = 5 * 1024 * 1024;
export const PROJECT_SKILL_MAX_UNCOMPRESSED_BYTES = 10 * 1024 * 1024;
export const PROJECT_SKILL_MAX_EXPORT_ALL_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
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
    files: z.array(ProjectSkillFileManifestEntrySchema).max(PROJECT_SKILL_MAX_FILES),
    checksum,
    createdByAccountId: uuid,
    createdAt: isoTimestamp,
    updatedAt: isoTimestamp,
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
    files: z.array(ProjectSkillFileInputSchema).min(1).max(PROJECT_SKILL_MAX_FILES).optional(),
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
    files: z.array(ProjectSkillFileInputSchema).min(1).max(PROJECT_SKILL_MAX_FILES).optional(),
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

export const ProjectSkillsErrorEnvelopeSchema = z
  .object({
    error: z.enum(PROJECT_SKILLS_ERROR_CODES),
    message: z.string().max(512),
    requestId: z.string().optional(),
  })
  .strict();
export type ProjectSkillsErrorEnvelope = z.infer<typeof ProjectSkillsErrorEnvelopeSchema>;
