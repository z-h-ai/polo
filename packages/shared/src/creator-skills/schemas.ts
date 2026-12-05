import { z } from 'zod'
import {
  CreatorSkillMetadataError,
  validateCreatorSkillMetadata,
} from './metadata.ts'
import { HARD_SKILL_ARCHIVE_POLICY, HARD_WEBAPP_BUNDLE_POLICY } from './types.ts'

const entityId = z.string().trim().min(1).max(512)
const isoDate = z.string().datetime({ offset: true })
// POL-59 persists the archive checksum in a fixed-width, algorithm-labelled
// column. Accept that transport representation (including SQL padding) while
// exposing the canonical 64-character digest to desktop integrity code.
const checksum = z.string().trim().transform(value => (
  value.toLowerCase().replace(/^sha256:/, '')
)).pipe(z.string().regex(/^[a-f0-9]{64}$/))
const stableSemver = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
const skillSlug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const localSkillBasename = z.string()
  .min(1)
  .max(255)
  .refine(value => (
    value !== '.'
    && value !== '..'
    && !value.includes('/')
    && !value.includes('\\')
    && !value.includes('\0')
  ))
const idempotencyKey = z.string().min(1).max(128).regex(/^[\x21-\x7E]+$/)
export const CreatorSkillOperationIdSchema = z.string().uuid()
const nonnegativeSafeInteger = z.union([
  z.number().int().nonnegative(),
  z.string().regex(/^\d+$/).transform(value => Number(value)),
]).refine(value => Number.isSafeInteger(value) && value >= 0)

// Prisma serializes nullable columns as JSON null. The desktop DTO uses
// optional fields, so normalize the documented nullable Admin representation
// here while still rejecting malformed non-null values.
function nullableOptional<T extends z.ZodType>(schema: T) {
  return schema.nullish().transform(value => value ?? undefined).optional()
}

export const SkillArchivePolicySchema = z.object({
  version: z.string().min(1).max(128),
  maxArchiveBytes: z.number().int().positive().max(HARD_SKILL_ARCHIVE_POLICY.maxArchiveBytes),
  maxFileCount: z.number().int().positive().max(HARD_SKILL_ARCHIVE_POLICY.maxFileCount),
  maxFileBytes: z.number().int().positive().max(HARD_SKILL_ARCHIVE_POLICY.maxFileBytes),
  maxExpandedBytes: z.number().int().positive().max(HARD_SKILL_ARCHIVE_POLICY.maxExpandedBytes),
})

/**
 * Server-issued policy for web_app (Generative UI canvas) artifacts. The max
 * bounds ARE the client hard caps: a server response that exceeds
 * HARD_WEBAPP_BUNDLE_POLICY fails validation instead of loosening it, so the
 * installer can never be talked above the local ceiling.
 */
export const WebAppArtifactPolicySchema = z.object({
  enabled: z.boolean(),
  maxBundleBytes: z.number().int().positive().max(HARD_WEBAPP_BUNDLE_POLICY.maxBundleBytes),
  maxFileCount: z.number().int().positive().max(HARD_WEBAPP_BUNDLE_POLICY.maxFileCount),
})

/**
 * HARD clamp for the installer side: intersect a server policy with the local
 * hard caps so every effective limit is ≤ HARD_WEBAPP_BUNDLE_POLICY, and an
 * `enabled: true` from the server can never bypass a local disable.
 */
export function clampWebAppArtifactPolicy(policy: {
  enabled: boolean
  maxBundleBytes: number
  maxFileCount: number
}): { enabled: boolean; maxBundleBytes: number; maxFileCount: number } {
  const parsed = WebAppArtifactPolicySchema.safeParse(policy)
  if (!parsed.success) {
    return { enabled: false, maxBundleBytes: 0, maxFileCount: 0 }
  }
  return {
    enabled: parsed.data.enabled,
    maxBundleBytes: Math.min(parsed.data.maxBundleBytes, HARD_WEBAPP_BUNDLE_POLICY.maxBundleBytes),
    maxFileCount: Math.min(parsed.data.maxFileCount, HARD_WEBAPP_BUNDLE_POLICY.maxFileCount),
  }
}

export const SkillValidationIssueSchema = z.object({
  code: z.string().min(1).max(128),
  severity: z.enum(['error', 'warning']),
  path: z.string().max(4_096),
  field: z.string().max(256).optional(),
  message: z.string().min(1).max(4_096),
  suggestion: z.string().max(4_096).optional(),
  actual: z.number().int().nonnegative().optional(),
  limit: z.number().int().nonnegative().optional(),
})

/** Decodes persisted metadata through the same Creator Skill constraint core. */
export const SkillVersionMetadataSchema = z.unknown().transform((value, ctx) => {
  try {
    return validateCreatorSkillMetadata(value, 'SKILL.md')
  } catch (error) {
    if (!(error instanceof CreatorSkillMetadataError)) throw error
    for (const issue of error.issues) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: issue.field ? [issue.field] : [],
        message: issue.message,
      })
    }
    return z.NEVER
  }
})

const creatorArtifactBaseSchema = z.object({
  id: entityId,
  organizationId: entityId,
  name: nullableOptional(z.string().max(512)),
  summary: nullableOptional(z.string().refine(value => Array.from(value).length <= 8_192, 'Summary must be at most 8192 characters')),
  displayIcon: nullableOptional(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('emoji'), value: z.string().min(1).max(64) }),
    z.object({ kind: z.literal('image'), url: z.string().url().max(8_192) }),
  ])),
  status: z.enum(['draft', 'published', 'archived']),
  latestPublishedVersion: nullableOptional(stableSemver),
  createdByUserId: entityId,
  createdAt: isoDate,
  updatedAt: isoDate,
  archivedAt: nullableOptional(isoDate),
  archivedByUserId: nullableOptional(entityId),
})

export const CreatorArtifactSchema = z.discriminatedUnion('type', [
  creatorArtifactBaseSchema.extend({
    type: z.literal('web_app'),
    // Legacy Web App slugs are opaque to the desktop client.
    slug: z.string().trim().min(1).max(512),
  }),
  creatorArtifactBaseSchema.extend({
    type: z.literal('skill'),
    slug: skillSlug,
  }),
])

const creatorArtifactDetailVersionSchema = z.object({
  id: entityId,
  artifactId: entityId,
  version: stableSemver,
  changelog: nullableOptional(z.string().max(2_000)),
  status: z.enum([
    'upload_pending',
    'uploaded',
    'validating',
    'validation_failed',
    'validated',
    'published',
    'revoked',
    'expired',
  ]),
  archiveChecksum: nullableOptional(checksum),
  contentDigest: nullableOptional(checksum),
  sizeBytes: nullableOptional(nonnegativeSafeInteger),
  createdAt: isoDate,
  publishedAt: nullableOptional(isoDate),
  publishedByUserId: nullableOptional(entityId),
  revokedAt: nullableOptional(isoDate),
  revokedByUserId: nullableOptional(entityId),
  revocationReason: nullableOptional(z.string().max(2_000)),
  validationPolicy: nullableOptional(SkillArchivePolicySchema),
  validatorVersion: nullableOptional(z.string().max(128)),
  validatedArchiveChecksum: nullableOptional(checksum),
  validatedAt: nullableOptional(isoDate),
  metadata: nullableOptional(SkillVersionMetadataSchema),
  validationIssues: nullableOptional(z.array(SkillValidationIssueSchema).max(10_000)),
})

// Detail responses are consumed by both managers and Members. Keep the
// internal upload concurrency token out of this DTO; Zod strips it if a server
// accidentally includes it. Manager-only mutation responses use the stricter
// schema below and still require the generation.
export const CreatorArtifactDetailVersionSchema = creatorArtifactDetailVersionSchema

export const CreatorArtifactVersionSchema = creatorArtifactDetailVersionSchema.extend({
  uploadGeneration: z.number().int().nonnegative(),
})

export const CreatorArtifactCapabilitySchema = z.object({
  creatorSkillArtifacts: z.boolean(),
})

export const CreatorArtifactCatalogPageSchema = z.object({
  artifacts: z.array(CreatorArtifactSchema),
  nextCursor: z.string().max(2_048).optional(),
})

export const CreatorArtifactDetailSchema = z.object({
  artifact: CreatorArtifactSchema,
  versions: z.array(CreatorArtifactDetailVersionSchema),
  selectedVersion: nullableOptional(stableSemver),
  // Zod's string max is measured in UTF-16 code units, while the archive
  // policy is expressed in bytes.  Keep the transport boundary aligned with
  // the absolute archive limit and validate the actual UTF-8 representation.
  skillContent: z.string().superRefine((value, ctx) => {
    if (new TextEncoder().encode(value).byteLength > HARD_SKILL_ARCHIVE_POLICY.maxFileBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.too_big,
        origin: 'string',
        maximum: HARD_SKILL_ARCHIVE_POLICY.maxFileBytes,
        inclusive: true,
        type: 'string',
        message: 'SKILL.md exceeds the maximum UTF-8 byte length',
      })
    }
  }).optional(),
  fileTree: z.array(z.object({
    path: z.string().max(4_096),
    size: z.number().int().nonnegative(),
    sha256: checksum.optional(),
  })).max(HARD_SKILL_ARCHIVE_POLICY.maxFileCount).optional(),
  reference: z.object({
    path: z.string().min(1).max(4_096),
    content: z.string().max(5 * 1024 * 1024).optional(),
    downloadUrl: z.string().url().max(8_192).optional(),
  }).optional(),
})

export const CreatorArtifactMutationResponseSchema = z.object({
  artifact: CreatorArtifactSchema,
  replayed: z.boolean().optional(),
})

export const CreatorArtifactVersionMutationResponseSchema = z.object({
  version: CreatorArtifactVersionSchema,
  replayed: z.boolean().optional(),
})

export const CreatorSkillUploadGrantSchema = z.object({
  method: z.literal('PUT'),
  url: z.string().url().max(8_192),
  headers: z.record(z.string(), z.string().max(8_192)).optional(),
  expiresAt: isoDate,
  uploadGeneration: z.number().int().positive(),
  expectedSizeBytes: z.number().int().positive().max(HARD_SKILL_ARCHIVE_POLICY.maxArchiveBytes),
  expectedArchiveChecksum: checksum,
})

export const CreatorArtifactVersionCreatedResponseSchema =
  CreatorArtifactVersionMutationResponseSchema

export const CreatorSkillManifestEntrySchema = z.object({
  path: z.string().min(1).max(4_096),
  size: z.number().int().nonnegative().max(HARD_SKILL_ARCHIVE_POLICY.maxFileBytes),
  sha256: checksum,
})

export const CreatorSkillDownloadGrantSchema = z.object({
  artifactId: entityId,
  organizationId: entityId,
  slug: skillSlug,
  version: stableSemver,
  url: z.string().url().max(8_192),
  expiresAt: isoDate,
  archiveChecksum: checksum,
  contentDigest: checksum,
  manifest: z.array(CreatorSkillManifestEntrySchema)
    .max(HARD_SKILL_ARCHIVE_POLICY.maxFileCount),
  validationPolicy: SkillArchivePolicySchema,
})

export const CreatorSkillSafetyStatusSchema = z.object({
  artifactId: entityId,
  version: stableSemver,
  archiveChecksum: checksum,
  status: z.enum(['active', 'revoked', 'archived']),
  safeVersion: stableSemver.optional(),
})

export const CreatorSkillSafetyStatusBatchSchema = z.object({
  statuses: z.array(CreatorSkillSafetyStatusSchema).max(1_000),
})

export const CanonicalSkillSourceSchema = z.object({
  accountId: entityId,
  productSpaceId: entityId,
  subjectKind: z.enum(['personal_artifact', 'enterprise_instance']),
  subjectId: entityId,
  versionId: entityId,
}).strict()

export const InstalledCreatorSkillSchema = z.object({
  nativeInstallationAdmissionId: z.string().uuid().optional(),
  artifactId: entityId,
  organizationId: entityId.optional(),
  canonicalSource: CanonicalSkillSourceSchema.optional(),
  slug: skillSlug,
  version: z.string().trim().min(1).max(64),
  archiveChecksum: checksum,
  contentDigest: checksum,
  installedAt: isoDate,
  lastKnownStatus: z.enum(['active', 'revoked', 'archived']).optional(),
  lastCheckedAt: isoDate.optional(),
  ignoredVersion: z.string().trim().min(1).max(64).optional(),
}).superRefine((row, ctx) => {
  if (row.canonicalSource?.subjectKind !== 'enterprise_instance' && (!stableSemver.safeParse(row.version).success || (row.ignoredVersion !== undefined && !stableSemver.safeParse(row.ignoredVersion).success))) {
    ctx.addIssue({code:z.ZodIssueCode.custom,message:'Legacy Creator Skill versions require stable semver'})
  }

  if (row.canonicalSource ? (row.organizationId !== undefined || row.artifactId !== row.canonicalSource.subjectId) : !row.organizationId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Managed Skill provenance must be canonical or legacy, never ambiguous' })
  }
})

export const CreatorSkillsLedgerSchema = z.object({
  schemaVersion: z.literal(1),
  installed: z.array(InstalledCreatorSkillSchema),
})

export const CreateCreatorArtifactRpcInputSchema = z.object({
  organizationId: entityId,
  type: z.literal('skill'),
  slug: skillSlug,
  idempotencyKey,
}).strict()

export const CreatorArtifactListRpcInputSchema = z.object({
  organizationId: entityId,
  type: z.enum(['web_app', 'skill']).optional(),
  includeDrafts: z.boolean().optional(),
  cursor: z.string().max(2_048).optional(),
}).strict()

export const CreatorArtifactIdRpcInputSchema = z.object({
  organizationId: entityId,
  artifactId: entityId,
  version: stableSemver.optional(),
  referencePath: z.string()
    .min(1)
    .max(4_096)
    .regex(
      /^references\/(?!\/)(?!\.{1,2}(?:\/|$))(?!.*\/\.{1,2}(?:\/|$))(?!.*\\)(?!.*\/\/).+$/,
    )
    .optional(),
}).strict().refine(
  input => !input.referencePath || Boolean(input.version),
  { message: 'referencePath requires version', path: ['referencePath'] },
)

export const CreateCreatorArtifactVersionRpcInputSchema = z.object({
  organizationId: entityId,
  artifactId: entityId,
  version: stableSemver,
  changelog: z.string().trim().min(1).max(2_000).optional(),
  idempotencyKey,
}).strict()

export const CreatorArtifactVersionRpcInputSchema = z.object({
  organizationId: entityId,
  artifactId: entityId,
  version: stableSemver,
  idempotencyKey,
}).strict()

export const CreatorArtifactArchiveRpcInputSchema = z.object({
  organizationId: entityId,
  artifactId: entityId,
  archived: z.boolean(),
  idempotencyKey,
}).strict()

export const CreatorArtifactUploadGrantRpcInputSchema = z.object({
  organizationId: entityId,
  artifactId: entityId,
  version: stableSemver,
  sizeBytes: z.number().int().positive().max(HARD_SKILL_ARCHIVE_POLICY.maxArchiveBytes),
  archiveChecksum: checksum,
  idempotencyKey,
}).strict()

export const CreatorArtifactUploadCompleteRpcInputSchema = CreatorArtifactUploadGrantRpcInputSchema
  .extend({
    uploadGeneration: z.number().int().positive(),
    sizeBytes: z.number().int().positive().max(HARD_SKILL_ARCHIVE_POLICY.maxArchiveBytes),
    archiveChecksum: checksum,
  })
  .strict()

export const CreatorArtifactRevokeRpcInputSchema =
  CreatorArtifactVersionRpcInputSchema.extend({
    reason: z.string().trim().min(1).max(2_000),
  }).strict()

export const CreatorSkillDownloadRpcInputSchema = z.object({
  organizationId: entityId,
  artifactId: entityId,
  version: stableSemver,
}).strict()

export const CreatorSkillTargetRpcInputSchema = z.object({
  workspaceId: entityId,
}).strict()

export const DeleteSkillRpcInputSchema = z.object({
  workspaceId: entityId,
  skillSlug: localSkillBasename,
}).strict()

export const CreatorSkillSafetyRpcInputSchema = z.object({
  artifactId: entityId,
  version: stableSemver,
  archiveChecksum: checksum,
}).strict()

export const CreatorSkillInstallRpcInputSchema = z.object({
  workspaceId: entityId,
  operationId: CreatorSkillOperationIdSchema,
  grant: CreatorSkillDownloadGrantSchema,
  replaceExisting: z.boolean().optional(),
  confirmGlobalOverride: z.boolean().optional(),
  backupLocalChanges: z.boolean().optional(),
}).strict()

export const CreatorSkillUninstallRpcInputSchema = z.object({
  workspaceId: entityId,
  operationId: CreatorSkillOperationIdSchema,
  slug: skillSlug,
  forceDeleteModified: z.boolean().optional(),
  forceDeleteCredential: z.string().min(32).max(256).optional(),
}).strict()

export const CreatorSkillBackupRpcInputSchema = z.object({
  workspaceId: entityId,
}).strict()

export const CreatorSkillBackupDeleteRpcInputSchema = z.object({
  workspaceId: entityId,
  backup: z.object({
    slug: skillSlug,
    backupId: z.string().regex(
      /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/,
    ),
  }).strict().optional(),
}).strict()

export const CreatorSkillStatusUpdateRpcInputSchema = z.object({
  workspaceId: entityId,
  status: CreatorSkillSafetyStatusSchema,
  checkedAt: isoDate,
}).strict()

export const CreatorSkillIgnoreVersionRpcInputSchema = z.object({
  workspaceId: entityId,
  artifactId: entityId,
  version: stableSemver,
  archiveChecksum: checksum,
  ignoredVersion: stableSemver,
}).strict()

export const StableSemverSchema = stableSemver
export const SkillSlugSchema = skillSlug
