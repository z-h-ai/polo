import { z } from 'zod'
import { parseThinkingPolicy } from '../agent/thinking-levels.ts'
import { MyAppIconSpecSchema } from './project-contract'
export {
  CreatorArtifactCapabilitySchema,
  CreatorArtifactCatalogPageSchema,
  CreatorArtifactDetailSchema,
  CreatorArtifactDetailVersionSchema,
  CreatorArtifactMutationResponseSchema,
  CreatorArtifactVersionCreatedResponseSchema,
  CreatorArtifactVersionSchema,
  CreatorArtifactVersionMutationResponseSchema,
  CreatorSkillDownloadGrantSchema,
  CreatorSkillSafetyStatusBatchSchema,
  CreatorSkillSafetyStatusSchema,
  CreatorSkillUploadGrantSchema,
  SkillArchivePolicySchema,
  WebAppArtifactPolicySchema,
} from '../creator-skills/schemas.ts'

const nonBlankString = (maxLength: number) =>
  z.string()
    .min(1)
    .max(maxLength)
    .refine(value => value.trim().length > 0)

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit >= 0xD800 && codeUnit <= 0xDBFF) {
      const next = value.charCodeAt(index + 1)
      if (
        index + 1 >= value.length
        || next < 0xDC00
        || next > 0xDFFF
      ) return false
      index += 1
    } else if (codeUnit >= 0xDC00 && codeUnit <= 0xDFFF) {
      return false
    }
  }
  return true
}

export const AdminEntityIdSchema = nonBlankString(512).refine(
  isWellFormedUnicode,
  'Entity id must contain well-formed Unicode',
)

const adminToken = nonBlankString(16_384)
const sessionLifetimeSeconds = z.number().finite().int().min(1).max(31_536_000)
const phoneAuthLifetimeSeconds = z.number().finite().int().min(1).max(86_400)
const phoneAuthDelaySeconds = z.number().finite().int().min(0).max(86_400)
const httpUrl = z.string().url().max(16_384).refine(value => {
  const protocol = new URL(value).protocol
  return protocol === 'https:' || protocol === 'http:'
})

const catalogChecksum = z.string()
  .regex(/^(?:sha256:)?[a-fA-F0-9]{64}$/)
  .transform(value => value.replace(/^sha256:/, '').toLowerCase())
const catalogPlatform = z.enum(['darwin', 'win32', 'linux', 'any'])
  .transform(value => value === 'any' ? undefined : value)
const catalogArchitecture = z.enum(['arm64', 'x64', 'any'])
  .transform(value => value === 'any' ? undefined : value)
const catalogVersion = z.union([
  nonBlankString(512),
  z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).transform(String),
])

export const MainlandChinaPhoneSchema = z.string().regex(/^1[3-9]\d{9}$/)

export function isValidMainlandChinaPhone(value: string): boolean {
  return MainlandChinaPhoneSchema.safeParse(value).success
}

/**
 * Runtime boundary for user data received from Admin.
 * Zod objects strip unknown fields by default, so only this explicit allowlist
 * can leave AdminClient and reach local RPC consumers.
 */
export const AdminUserSchema = z.object({
  id: AdminEntityIdSchema,
  username: nonBlankString(512),
  displayName: z.string().max(2_048).nullable(),
  // POO-487: the account-level avatar URL. Old servers predate the field —
  // a missing (or malformed) value reads as null instead of failing the
  // whole login/validate payload.
  avatarUrl: z.string().max(2_048).nullable().catch(null),
  role: nonBlankString(128),
  groupIds: z.array(AdminEntityIdSchema).max(10_000),
})

const AdminSessionSchema = z.object({
  accessToken: adminToken,
  refreshToken: adminToken,
  expiresIn: sessionLifetimeSeconds,
})

export const AdminLoginResponseSchema = AdminSessionSchema.extend({
  user: AdminUserSchema,
})

export const AdminPhoneAuthResponseSchema = AdminLoginResponseSchema.extend({
  isNewUser: z.boolean(),
})

export const AdminRefreshResponseSchema = AdminSessionSchema

export const AdminValidateResponseSchema = z.discriminatedUnion('valid', [
  z.object({
    valid: z.literal(true),
    user: AdminUserSchema,
    configVersion: nonBlankString(512).nullable(),
  }),
  z.object({
    valid: z.literal(false),
    // POO-314: the server's negative verdict carries its machine code (e.g.
    // `token_expired`, `token_revoked`) so the desktop only deletes stored
    // credentials on a DEFINITE decision. Optional: a bare `{valid:false}`
    // keeps parsing and is treated as undiagnosed (no deletion).
    code: nonBlankString(128).optional(),
  }),
])

export const SendPhoneAuthCodeResponseSchema = z.object({
  accepted: z.literal(true),
  expiresIn: phoneAuthLifetimeSeconds,
  resendAfter: phoneAuthDelaySeconds,
})

export const SetAdminPasswordResponseSchema = z.object({
  success: z.literal(true),
})

/**
 * POO-435 / POL-398: the optional top-level `thinkingPolicy` field on the
 * llm-connections response. LENIENT BY CONTRACT: anything that is not a
 * well-formed v1 policy parses as `undefined` ("no policy"), never a throw —
 * the single validation logic lives in `parseThinkingPolicy` so the wire
 * schema and the session resolution layer cannot drift.
 */
export const thinkingPolicySchema = z
  .custom<Parameters<typeof parseThinkingPolicy>[0]>(value => parseThinkingPolicy(value) !== undefined)
  .transform(value => parseThinkingPolicy(value)!)

const entityId = AdminEntityIdSchema
const organizationDate = z.string().datetime({ offset: true })

export const OrganizationTypeSchema = z.enum(['enterprise_workspace', 'creator_space'])
export const OrganizationRoleSchema = z.enum(['owner', 'manager', 'member'])
export const OrganizationMembershipStatusSchema = z.enum(['active', 'suspended', 'removed'])
export const OrganizationJoinStatusSchema = z.enum([
  'active',
  'cancelled',
  'revoked',
  'expired',
  'exhausted',
  'unavailable',
])

export const OrganizationSchema = z.object({
  id: entityId,
  type: OrganizationTypeSchema,
  name: nonBlankString(128),
  purpose: nonBlankString(512),
  visibility: z.literal('private').optional(),
  status: z.enum(['active', 'suspended']).optional(),
  createdAt: organizationDate.optional(),
  updatedAt: organizationDate.optional(),
})

export const OrganizationMembershipSchema = z.object({
  id: entityId,
  organizationId: entityId.optional(),
  userId: entityId.optional(),
  role: OrganizationRoleSchema,
  status: OrganizationMembershipStatusSchema,
  joinedAt: organizationDate.optional(),
  updatedAt: organizationDate.optional(),
})

export const ListOrganizationsResponseSchema = z.object({
  organizations: z.array(OrganizationSchema.extend({
    membership: OrganizationMembershipSchema,
    memberCount: z.number().int().min(0),
  })),
})

export const AppReleaseSummarySchema = z.object({
  id: entityId.optional(),
  version: nonBlankString(128),
  runtime: z.enum(['static', 'python', 'js']),
  downloadUrl: httpUrl.optional(),
  checksum: catalogChecksum,
  sizeBytes: z.number().int().min(0),
  platform: catalogPlatform.optional(),
  arch: catalogArchitecture.optional(),
})

export const AppReleaseDownloadSchema = z.object({
  releaseId: entityId,
  downloadUrl: httpUrl,
  expiresAt: organizationDate,
  checksum: catalogChecksum,
  sizeBytes: z.number().int().min(0),
  runtime: z.enum(['static', 'python', 'js']),
  platform: catalogPlatform.optional(),
  arch: catalogArchitecture.optional(),
})

export const CatalogAppSchema = z.object({
  id: entityId,
  // Preserve unified identity through the legacy-compatible disk cache. Dropping
  // these fields would turn a ProductSpace artifact into a legacy execution row.
  catalogEntryId: entityId.optional(),
  artifactInstanceId: entityId.optional(),
  catalogVersion: z.object({
    versionId: entityId,
    version: nonBlankString(128),
    checksum: catalogChecksum.optional(),
  }).optional(),
  catalogSources: z.array(z.object({
    kind: nonBlankString(128),
    name: z.string().max(512).optional(),
    circleId: entityId.optional(),
  })).max(1_000).optional(),
  rawAvailability: z.enum(['available', 'unavailable', 'blocked', 'withdrawn']).optional(),
  sourceNames: z.array(nonBlankString(256)).max(1_000).optional(),
  unavailableReason: z.string().max(4_096).optional(),
  organizationId: entityId,
  name: nonBlankString(256),
  description: z.string().max(4_096),
  iconUrl: httpUrl.optional(),
  // POO-538 (Q13-A): the fixed-library icon spec a published member app
  // carries (the admin side copies it from the my-apps row on publish).
  // Tolerant on read like the rest of the projection — absent or malformed
  // specs render the letter fallback tile, never a failed catalog.
  icon: MyAppIconSpecSchema.optional().catch(undefined),
  creatorName: z.string().max(512).optional(),
  deliveryMode: z.enum(['remote_url', 'local_bundle', 'resolve_launch']),
  remoteUrl: httpUrl.optional(),
  currentRelease: AppReleaseSummarySchema.optional(),
  permissions: z.array(nonBlankString(512)).max(1_000).optional(),
  sortOrder: z.number().int(),
}).superRefine((app, context) => {
  if (app.deliveryMode === 'remote_url' && !app.remoteUrl) {
    context.addIssue({
      code: 'custom',
      message: 'remoteUrl is required for remote_url apps',
      path: ['remoteUrl'],
    })
  }
  if (app.deliveryMode === 'local_bundle' && !app.currentRelease) {
    context.addIssue({
      code: 'custom',
      message: 'currentRelease is required for local_bundle apps',
      path: ['currentRelease'],
    })
  }
})

export const AppCatalogResponseSchema = z.object({
  appConfigVersion: catalogVersion,
  apps: z.array(CatalogAppSchema).max(10_000),
}).superRefine((catalog, context) => {
  const appIds = new Set<string>()
  catalog.apps.forEach((app, index) => {
    if (appIds.has(app.id)) {
      context.addIssue({
        code: 'custom',
        message: 'Catalog app ids must be unique',
        path: ['apps', index, 'id'],
      })
      return
    }
    appIds.add(app.id)
  })
})

export const AdminPlatformAppSchema = z.object({
  id: entityId,
  organizationId: entityId,
  name: nonBlankString(128),
  deliveryMode: z.enum(['remote_url', 'local_bundle']),
})

export const AdminPlatformReleaseSchema = z.object({
  id: entityId,
  appId: entityId,
  version: nonBlankString(64),
})

export const AdminSignedUploadSchema = z.object({
  url: httpUrl,
  method: z.literal('PUT'),
  headers: z.record(z.string(), z.string()).optional(),
})

export const AdminPlatformReleaseCreatedResponseSchema = z.object({
  release: AdminPlatformReleaseSchema,
  upload: AdminSignedUploadSchema,
})

/**
 * Fail-closed Catalog projection exposed outside the trusted main process.
 *
 * The allowlist intentionally excludes every delivery capability, including
 * remoteUrl, currentRelease, permissions, and trusted release metadata.
 */
export const DeniedCatalogAppSchema = z.object({
  id: entityId,
  organizationId: entityId,
  // Non-secret stable UI identity retained for the frozen restricted view.
  catalogEntryId: entityId.optional(),
  artifactInstanceId: entityId.optional(),
  // Source display metadata (names only, no delivery capability).
  sourceNames: z.array(nonBlankString(256)).max(1_000).optional(),
  name: nonBlankString(256),
  description: z.string().max(4_096),
  iconUrl: httpUrl.optional(),
  creatorName: z.string().max(512).optional(),
  deliveryMode: z.enum(['remote_url', 'local_bundle', 'resolve_launch']),
  sortOrder: z.number().int(),
  availability: z.literal('unavailable'),
}).strict()

export const DeniedAppCatalogSnapshotSchema = z.object({
  accountId: entityId,
  organizationId: entityId,
  appConfigVersion: nonBlankString(512),
  authorizationStatus: z.literal('denied'),
  syncedAt: z.number().int().min(0),
  apps: z.array(DeniedCatalogAppSchema).max(10_000),
  withdrawnApps: z.array(DeniedCatalogAppSchema).max(10_000).optional(),
}).strict()

export const CreateOrganizationResponseSchema = z.object({
  organization: OrganizationSchema,
  membership: OrganizationMembershipSchema,
  replayed: z.boolean(),
})

export const OrganizationJoinPreviewSchema = z.object({
  organization: OrganizationSchema,
  join: z.object({
    kind: z.enum(['invitation', 'join_link']),
    effectiveStatus: OrganizationJoinStatusSchema,
    expiresAt: organizationDate.nullable(),
    usesRemaining: z.number().int().min(0).nullable(),
    requiresPhoneMatch: z.boolean(),
  }),
})

export const AcceptOrganizationJoinResponseSchema = z.object({
  membership: OrganizationMembershipSchema.extend({
    organizationId: entityId,
    userId: entityId,
  }),
  replayed: z.boolean(),
})

export const ListOrganizationMembersResponseSchema = z.object({
  members: z.array(z.object({
    id: entityId,
    role: OrganizationRoleSchema,
    status: z.enum(['active', 'suspended']),
    joinedAt: organizationDate,
    updatedAt: organizationDate,
    user: z.object({
      id: entityId,
      username: nonBlankString(512),
      displayName: z.string().max(2_048).nullable(),
      phone: z.string().max(32).nullable().optional(),
    }),
  })),
})

export const OrganizationInvitationSchema = z.object({
  id: entityId,
  targetPhone: z.string().max(32).nullable(),
  status: nonBlankString(64),
  effectiveStatus: z.enum(['active', 'cancelled', 'expired', 'exhausted']),
  maxUses: z.number().int().min(1),
  useCount: z.number().int().min(0),
  expiresAt: organizationDate,
  cancelledAt: organizationDate.nullable().optional(),
  createdAt: organizationDate,
  createdByUserId: entityId.optional(),
})

export const ListOrganizationInvitationsResponseSchema = z.object({
  invitations: z.array(OrganizationInvitationSchema),
})

export const CreateOrganizationInvitationResponseSchema = z.object({
  invitation: OrganizationInvitationSchema,
  token: nonBlankString(256),
})

export const OrganizationJoinLinkSchema = z.object({
  id: entityId,
  status: nonBlankString(64),
  effectiveStatus: OrganizationJoinStatusSchema.optional(),
  maxUses: z.number().int().min(1).nullable(),
  useCount: z.number().int().min(0),
  expiresAt: organizationDate.nullable(),
  createdAt: organizationDate.optional(),
  revokedAt: organizationDate.nullable().optional(),
})

export const CreateOrganizationJoinLinkResponseSchema = z.object({
  joinLink: OrganizationJoinLinkSchema,
  token: nonBlankString(256),
})

export const OrganizationMemberMutationResponseSchema = z.object({
  membership: OrganizationMembershipSchema,
})

export const OrganizationInvitationMutationResponseSchema = z.object({
  invitation: z.object({
    id: entityId,
    status: nonBlankString(64),
    cancelledAt: organizationDate.nullable(),
  }),
})

export const OrganizationJoinLinkMutationResponseSchema = z.object({
  joinLink: z.object({
    id: entityId,
    status: nonBlankString(64),
    revokedAt: organizationDate.nullable(),
  }),
})

export const AdminLoginRpcInputSchema = z.object({
  identifier: nonBlankString(512),
  password: z.string().min(1).max(1_024),
})

// POO-487: self identity — the renderer-side input boundary for the
// /api/me/profile + /api/me/avatar + membership-name RPC wrappers. The name
// rule mirrors the server's trim-1–64 rule (the server re-validates); the
// avatar bytes are bounded at the RPC boundary so an oversized pick fails
// locally with a friendly error instead of a wire round-trip.
export const UpdateMeProfileRpcInputSchema = z.object({
  displayName: z.string().max(1_024),
}).strict()

export const UploadMyAvatarRpcInputSchema = z.object({
  bytes: z.instanceof(Uint8Array).refine(value => value.byteLength > 0 && value.byteLength <= 2 * 1024 * 1024, 'avatar bytes out of range'),
  mime: z.enum(['image/jpeg', 'image/png', 'image/webp']),
}).strict()

export const UpdateMyEnterpriseMembershipNameRpcInputSchema = z.object({
  enterpriseId: AdminEntityIdSchema,
  name: z.string().max(1_024),
}).strict()

export const SendPhoneAuthCodeRpcInputSchema = z.object({
  phone: MainlandChinaPhoneSchema,
  challengeToken: nonBlankString(8_192),
})

export const VerifyPhoneAuthCodeRpcInputSchema = z.object({
  phone: MainlandChinaPhoneSchema,
  code: z.string().regex(/^\d{6}$/),
})

// POO-338: the desktop browser-login flow (polo-admin POL-357). Device
// identity rides the POL-333 headers and the raw User-Agent; POO-401 adds one
// optional UI-language field which the server appends to the authorize URL.
// The poll call carries the two base64url secrets from init; the bounds mirror
// the server's own body schema (43-char base64url of 32 random bytes, slack
// for proxies).
export const AdminDesktopLoginInitRpcInputSchema = z.object({
  lang: z.enum(['zh', 'en']).optional(),
}).strict()

export const AdminDesktopLoginPollRpcInputSchema = z.object({
  flowId: z.string().min(1).max(128),
  pollToken: z.string().min(1).max(128),
}).strict()

/** Wire shape of `POST /api/auth/desktop-login/init` 200. */
export const DesktopLoginInitResponseSchema = z.object({
  flowId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  pollToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  authorizeUrl: httpUrl,
  pollIntervalMs: z.number().finite().int().min(250).max(60_000),
  expiresAt: z.string().datetime({ offset: true }),
})

/**
 * Wire shape of `POST /api/auth/desktop-login/poll` 200. `ready` extends the
 * password-login body verbatim (AdminLoginResponseSchema) — the minted
 * session must stay indistinguishable downstream.
 */
export const DesktopLoginPollResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.enum(['pending', 'denied', 'expired']),
    pollIntervalMs: z.number().finite().int().min(250).max(60_000).optional(),
  }),
  AdminLoginResponseSchema.extend({ status: z.literal('ready') }),
])

export const SetAdminPasswordRpcInputSchema = z.object({
  password: z.string().min(8).max(1_024),
})

export const OrganizationIdRpcInputSchema = z.string().uuid()
export const CatalogOrganizationIdRpcInputSchema = AdminEntityIdSchema
export const OrganizationJoinTokenRpcInputSchema = z.string().min(20).max(256)
export const CreateOrganizationRpcInputSchema = z.object({
  type: OrganizationTypeSchema,
  name: z.string().trim().min(1).max(128),
  purpose: z.string().trim().min(1).max(512),
  idempotencyKey: z.string().min(1).max(128).regex(/^[\x21-\x7E]+$/),
}).strict()
export const CreateOrganizationInvitationRpcInputSchema = z.object({
  targetPhone: z.string().trim().min(1).max(32).optional(),
  expiresAt: organizationDate.optional(),
  maxUses: z.number().int().min(1).max(1_000).optional(),
}).strict()
export const CreateOrganizationJoinLinkRpcInputSchema = z.object({
  expiresAt: organizationDate.nullable().optional(),
  maxUses: z.number().int().min(1).max(100_000).nullable().optional(),
}).strict()
export const UpdateOrganizationMemberRpcInputSchema = z.object({
  role: z.enum(['manager', 'member']).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  reason: z.string().trim().min(1).max(512).optional(),
}).strict().refine(value => value.role !== undefined || value.status !== undefined)
export const RemoveOrganizationMemberRpcInputSchema = z.object({
  reason: z.string().trim().min(1).max(512).optional(),
}).strict()

// POO-112 browser payment handoff: strictly the four fields the desktop may
// know. The ticket is the ONLY credential allowed to travel through the
// renderer, and only inside a URL fragment built by the server-core layer —
// never a session token, never a server-authored redirect URL.
export const PaymentHandoffTicketSchema = z.object({
  ticket: nonBlankString(64).refine(
    value => /^[A-Za-z0-9_-]{43}$/.test(value),
    'Payment handoff ticket must be base64url of 32 bytes',
  ),
  expiresAt: z.string().datetime({ offset: true }),
  accountId: AdminEntityIdSchema,
  productSpaceId: AdminEntityIdSchema,
}).strict()
export type PaymentHandoffTicket = z.infer<typeof PaymentHandoffTicketSchema>

// POO-326 console handoff (polo-admin POL-353, contract C1): strictly the four
// fields the desktop may know — the same ticket properties as the payment
// handoff (single use, 60s, source-session bound), with `target` instead of a
// ProductSpace. The ticket is the ONLY credential allowed to travel through
// the renderer, and only inside a URL fragment built by the server-core layer.
// Additive server fields fail closed, like the payment ticket.
export const ConsoleHandoffTicketSchema = z.object({
  ticket: nonBlankString(64).refine(
    value => /^[A-Za-z0-9_-]{43}$/.test(value),
    'Console handoff ticket must be base64url of 32 bytes',
  ),
  expiresAt: z.string().datetime({ offset: true }),
  accountId: AdminEntityIdSchema,
  target: z.enum(['enterprise', 'creator']),
}).strict()
export type ConsoleHandoffTicket = z.infer<typeof ConsoleHandoffTicketSchema>

// POO-326 admin-entries (contract C6): display gates for the three embedded
// console entries. Deliberately tolerant — the desktop consumes only the
// fields below; unknown server fields pass through unvalidated. The two
// additive capability fields are individually fallible: a malformed
// `canCreate` normalizes to undefined and a malformed `consoleHandoff`
// (whole value) reaches the consumer as undefined, so neither ever fails the
// whole response or takes the other entry's gate down. Core gate fields stay
// strict.
export const AdminEntriesResponseSchema = z.object({
  enterprise: z.object({
    visible: z.boolean(),
    entry: z.string(),
    enterprises: z.array(z.unknown()).optional(),
    canCreate: z.boolean().optional().catch(undefined),
  }).passthrough(),
  creator: z.object({
    visible: z.boolean(),
    qualification: z.unknown().optional(),
    entry: z.string(),
  }).passthrough(),
  consoleHandoff: z.unknown().optional(),
}).passthrough()
export type AdminEntriesResponse = z.infer<typeof AdminEntriesResponseSchema>

// POO-229 AirDrop single sign-on (polo-admin POL-296): a single-use ticket the
// desktop forwards to AirDrop in exchange for that account's API token. The
// ticket format is owned by polo-admin, so only its shape is bounded here and
// `expiresAt` is not relied on — AirDrop is the authority on validity. Additive
// server fields are ignored.
export const AirdropSsoTicketSchema = z.object({
  ticket: z.string().min(16).max(1024).regex(/^[\x21-\x7e]+$/, 'AirDrop SSO ticket must be opaque printable ASCII'),
  expiresAt: z.union([
    z.string().min(1).max(64),
    z.number().int().positive(),
  ]).optional(),
})
export type AirdropSsoTicket = z.infer<typeof AirdropSsoTicketSchema>

export {
  billingRuntimeRequestResponseSchema as AdminGetAppRequestResponseSchema,
  billingRuntimeAdmissionResponseSchema as AdminAdmitAppRequestResponseSchema,
  billingRuntimeStartResponseSchema as AdminStartAppRunResponseSchema,
  billingRuntimeUsageResponseSchema as AdminRecordAppUsageResponseSchema,
  billingRuntimeFinishResponseSchema as AdminFinishAppRunResponseSchema,
  billingAssistantPreparationResponseSchema as AdminAssistantPreparationResponseSchema,
  billingAssistantStartRejectionSchema as AdminAssistantPreparationRejectionSchema,
  billingAssistantSettlementResponseSchema as AdminAssistantSettlementResponseSchema,
} from './billing-runtime-contract'

// POO-177 (POL-288 consumer): the caller's own billing availability. The wire
// contract is the locked POL-288 preflight DTO — strict at every layer, no
// amounts, no remaining/allowed projection, no enterprise finance fields. A
// response that speaks any other shape must be rejected by the client, never
// downgraded into a billing verdict.
export const SELF_BILLING_BLOCKED_REASONS = [
  'payment_result_pending',
  'payer_restricted',
  'insufficient_credit',
  'budget_exhausted',
  // POO-239: post-paid credit balance gone negative. Still amount-free — the
  // POL-288 contract carries the reason only, never a number.
  'overdraft',
] as const
export type SelfBillingBlockedReason = (typeof SELF_BILLING_BLOCKED_REASONS)[number]

export const SELF_BILLING_UNKNOWN_REASONS = ['not_ready', 'billing_migration_in_progress'] as const
export type SelfBillingUnknownReason = (typeof SELF_BILLING_UNKNOWN_REASONS)[number]

const selfBillingAvailabilityOutcomeSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('available'), reason: z.literal(null) }).strict(),
  z.object({ state: z.literal('blocked'), reason: z.enum(SELF_BILLING_BLOCKED_REASONS) }).strict(),
  z.object({ state: z.literal('unknown'), reason: z.enum(SELF_BILLING_UNKNOWN_REASONS) }).strict(),
])
export type SelfBillingAvailabilityOutcome = z.infer<typeof selfBillingAvailabilityOutcomeSchema>

// Legacy accounting facts only: non-negative integers travel as decimal
// strings and are never coerced through Number. The desktop never displays
// these fields — availability is the only consumed projection.
const nonNegativeDecimalTokenString = z.string().regex(/^\d+$/, 'Expected a non-negative integer decimal string')
export const SelfBillingLegacyQuotaSchema = z.object({
  unit: z.literal('tokens'),
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Expected a YYYY-MM period'),
  enforcement: z.literal('not_applied_to_provider_metered'),
  configuredLimitTokens: nonNegativeDecimalTokenString,
  override: z.union([
    z.literal(null),
    z.object({
      limitTokens: nonNegativeDecimalTokenString,
      expiresAt: z.string().datetime({ offset: true }),
    }).strict(),
  ]),
  usedTokens: nonNegativeDecimalTokenString,
  reservedTokens: nonNegativeDecimalTokenString,
}).strict()
export type SelfBillingLegacyQuota = z.infer<typeof SelfBillingLegacyQuotaSchema>

export const SelfBillingAvailabilityResponseSchema = z.object({
  productSpaceId: AdminEntityIdSchema,
  computedAt: z.string().datetime({ offset: true }),
  billingMode: z.literal('provider_metered'),
  preflightOnly: z.literal(true),
  availability: selfBillingAvailabilityOutcomeSchema,
  quota: SelfBillingLegacyQuotaSchema.nullable(),
}).strict()
export type SelfBillingAvailabilityResponse = z.infer<typeof SelfBillingAvailabilityResponseSchema>

// POO-177 QUOTA-01: the renderer's manual billing refresh input. The three
// fields exist ONLY so the Main process can fail closed against its own
// trusted session/connection facts — they are never an identity or permission
// source, and payer/account fields are deliberately absent.
export const AdminRefreshBillingRpcInputSchema = z.object({
  expectedProductSpaceId: AdminEntityIdSchema,
  sessionId: AdminEntityIdSchema,
  expectedConnectionSlug: nonBlankString(256),
}).strict()
export type AdminRefreshBillingRpcInput = z.infer<typeof AdminRefreshBillingRpcInputSchema>

export const APP_BILLING_ERROR_CODES = ['insufficient_credit', 'idempotency_conflict', 'run_finalized'] as const
export type AppBillingErrorCode = (typeof APP_BILLING_ERROR_CODES)[number]
export function readAppBillingErrorCode(data: unknown): AppBillingErrorCode | null {
  const code = data && typeof data === 'object'
    ? (data as Record<string, unknown>).errorCode ?? (data as Record<string, unknown>).code
    : undefined
  return typeof code === 'string' && (APP_BILLING_ERROR_CODES as readonly string[]).includes(code)
    ? code as AppBillingErrorCode
    : null
}
