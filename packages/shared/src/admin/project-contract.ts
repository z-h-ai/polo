// POO-205 project & my-apps HTTP contract — SINGLE SOURCE OF TRUTH.
// Contract: poo205-contract-r1 (frozen 2026-11-08, owner AGREE on
// docs/plans/poo-205-space-interaction/contract-draft.md).
//
// polo-admin implements the server side against this file; the client's
// AdminClient consumes it. Unlike POO-196 (admin-generated), this contract is
// client-held this round: both repos review THIS file, then admin implements.
// Rules mirrored from project-context-contract.ts:
// - self-contained: `zod` is the ONLY value import + ONE sanctioned constant
//   import (the generated contract's R4 constant);
// - every object schema is `.strict()`;
// - error codes are stable: never rename, only append.
// POO-487 poo205 r4：r4 信封规范 =
// ~/reports/2026-12-23-user-identity/integration/poo205-r4-spec.md，
// admin 并行实现（两仓同源、逐字一致）。唯一的 import 例外：R4 版本字面量
// 从生成的 client-enterprise-contract.ts 取（CLIENT_ENTERPRISE_CONTRACT_VERSION_R4），
// 不得手抄字符串。
import { z } from 'zod'
import { CLIENT_ENTERPRISE_CONTRACT_VERSION_R4 } from './client-enterprise-contract'

export const PROJECT_CONTRACT_VERSION = 'poo205-contract-r1'

/**
 * Error codes this surface may put on the wire. The client's i18n and
 * recovery UI branch on these; anything outside the list maps to a neutral
 * generic failure. Never rename, only append.
 */
export const PROJECT_ERROR_CODES = [
  'prj_forbidden',
  'prj_not_found',
  'prj_validation_error',
  'prj_space_mismatch',
  'prj_member_not_in_organization',
  'prj_last_owner',
  'prj_service_unavailable',
  'prj_signin_required',
  'myapps_forbidden',
  'myapps_not_found',
  'myapps_validation_error',
  'myapps_publish_unavailable_in_personal',
  'myapps_quota_exceeded',
  'myapps_payload_invalid',
  'myapps_payload_too_large',
  'myapps_service_unavailable',
  'myapps_signin_required',
  // POO-205 A3b: the space write gate (governance suspension, closing,
  // billing overdue) refuses saves AND publishes with this 409 code.
  'myapps_space_restricted',
  // POL-309 (poo205-contract-r2): account-owned (personal-space) projects.
  'prj_name_conflict',                   // 409
  'prj_members_unavailable_in_personal', // 422
] as const
export type ProjectErrorCode = (typeof PROJECT_ERROR_CODES)[number]

/* ------------------------------------------------------------------ */
/* Shared vocabulary                                                   */
/* ------------------------------------------------------------------ */

export const PROJECT_ROLES = ['owner', 'manager', 'member'] as const
export type ProjectRole = (typeof PROJECT_ROLES)[number]

/** Visibility of a catalog app entry (POO-205): `space` = published and
 * visible to every space member; `member` = "my apps", private to its owner. */
export const CATALOG_APP_VISIBILITY = ['space', 'member'] as const
export type CatalogAppVisibility = (typeof CATALOG_APP_VISIBILITY)[number]

/** Wire limits. `instructions` cap aligns with the PC summary budget
 * (16 KB per-send context envelope; instructions must fit well inside). */
export const PROJECT_NAME_MAX_CHARS = 256
export const PROJECT_PURPOSE_MAX_CHARS = 2_000
export const PROJECT_INSTRUCTIONS_MAX_CHARS = 8_192
export const PROJECT_LIST_LIMIT_MAX = 500
export const MYAPPS_NAME_MAX_CHARS = 256
export const MYAPPS_DESCRIPTION_MAX_CHARS = 2_000
/** Bundle payload ceiling (base64 in, bytes out): 20 MB. */
export const MYAPPS_PAYLOAD_MAX_BYTES = 20 * 1024 * 1024
/** Beta: no enforced quota yet; server may return myapps_quota_exceeded
 * once a real limit lands. Validation seat only. */
export const MYAPPS_COUNT_SOFT_LIMIT = 200

const nonBlank = (max: number) => z.string().trim().min(1).max(max)
const isoTimestamp = z.string().datetime({ offset: true })
const checksum64 = z.string().regex(/^[0-9a-f]{64}$/)

/* ------------------------------------------------------------------ */
/* Project entity                                                      */
/* ------------------------------------------------------------------ */

export const ProjectSchema = z.object({
  id: z.string().min(1),
  /** Organization (enterprise space) this project belongs to. */
  organizationEnterpriseId: z.string().min(1),
  /** ProductSpace id of the organization; redundant so the client can run
   * its space-boundary checks without an extra lookup. */
  organizationProductSpaceId: z.string().min(1),
  name: nonBlank(PROJECT_NAME_MAX_CHARS),
  purpose: z.string().max(PROJECT_PURPOSE_MAX_CHARS).optional(),
  /** Project instructions injected into every project session's system
   * prompt (Q12). Absent = no custom instructions. */
  instructions: z.string().max(PROJECT_INSTRUCTIONS_MAX_CHARS).optional(),
  createdByAccountId: z.string().min(1),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
}).strict()
export type Project = z.output<typeof ProjectSchema>

export const ProjectSummarySchema = ProjectSchema.extend({
  /** Caller's role in this project. */
  myRole: z.enum(PROJECT_ROLES),
  memberCount: z.number().int().min(1),
}).strict()
export type ProjectSummary = z.output<typeof ProjectSummarySchema>

export const ListProjectsResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION),
  organizationEnterpriseId: z.string().min(1),
  projects: z.array(ProjectSummarySchema).max(PROJECT_LIST_LIMIT_MAX),
}).strict()
export type ListProjectsResponse = z.output<typeof ListProjectsResponseSchema>

export const CreateProjectInputSchema = z.object({
  name: nonBlank(PROJECT_NAME_MAX_CHARS),
  purpose: z.string().max(PROJECT_PURPOSE_MAX_CHARS).optional(),
  instructions: z.string().max(PROJECT_INSTRUCTIONS_MAX_CHARS).optional(),
}).strict()
export type CreateProjectInput = z.output<typeof CreateProjectInputSchema>

/** PATCH semantics: absent fields stay unchanged; a present `undefined`
 * cannot be expressed on the wire — clearing purpose/instructions sends
 * empty string and the server normalizes it to absent. */
export const UpdateProjectInputSchema = z.object({
  name: nonBlank(PROJECT_NAME_MAX_CHARS).optional(),
  purpose: z.string().max(PROJECT_PURPOSE_MAX_CHARS).optional(),
  instructions: z.string().max(PROJECT_INSTRUCTIONS_MAX_CHARS).optional(),
}).strict()
export type UpdateProjectInput = z.output<typeof UpdateProjectInputSchema>

export const ProjectMutationResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION),
  project: ProjectSummarySchema,
}).strict()
export type ProjectMutationResponse = z.output<typeof ProjectMutationResponseSchema>

/* ------------------------------------------------------------------ */
/* Project members (Q10: project members ⊆ organization members)       */
/* ------------------------------------------------------------------ */

export const ProjectMemberSchema = z.object({
  accountId: z.string().min(1),
  displayName: z.string().min(1).max(256).nullable(),
  role: z.enum(PROJECT_ROLES),
  createdAt: isoTimestamp,
  // POO-487: account avatar, opened tolerantly — old servers omit the field
  // and read as null (initials block).
  avatarUrl: z.string().nullable().catch(null),
}).strict()
export type ProjectMember = z.output<typeof ProjectMemberSchema>

export const ListProjectMembersResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION),
  projectId: z.string().min(1),
  members: z.array(ProjectMemberSchema).max(PROJECT_LIST_LIMIT_MAX),
}).strict()
export type ListProjectMembersResponse = z.output<typeof ListProjectMembersResponseSchema>

export const AddProjectMembersInputSchema = z.object({
  accountIds: z.array(z.string().min(1)).min(1).max(100),
  role: z.enum(PROJECT_ROLES),
}).strict()
export type AddProjectMembersInput = z.output<typeof AddProjectMembersInputSchema>

export const UpdateProjectMemberInputSchema = z.object({
  role: z.enum(PROJECT_ROLES),
}).strict()
export type UpdateProjectMemberInput = z.output<typeof UpdateProjectMemberInputSchema>

export const UpdateProjectMemberResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION),
  member: ProjectMemberSchema,
}).strict()
export type UpdateProjectMemberResponse = z.output<typeof UpdateProjectMemberResponseSchema>

/** DELETE .../members/{accountId} answers the FRESH roster (same shape as the
 * list response) so the renderer can replace its state from the mutation's
 * own answer — no second pm:listProjectMembers round-trip (POO-205 A1/C10). */
export const RemoveProjectMemberResponseSchema = ListProjectMembersResponseSchema
export type RemoveProjectMemberResponse = z.output<typeof RemoveProjectMemberResponseSchema>

/** Organization colleague roster: the ONLY source a project can pick members
 * from (Q10). Organization membership itself is admin-console-managed; the
 * client never invites outside the organization. */
export const OrganizationColleagueSchema = z.object({
  accountId: z.string().min(1),
  displayName: z.string().min(1).max(256).nullable(),
  organizationRole: z.enum(PROJECT_ROLES),
  // POO-487: account avatar, opened tolerantly — old servers omit the field
  // and read as null (initials block).
  avatarUrl: z.string().nullable().catch(null),
}).strict()
export type OrganizationColleague = z.output<typeof OrganizationColleagueSchema>

export const ListOrganizationColleaguesResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION),
  organizationEnterpriseId: z.string().min(1),
  colleagues: z.array(OrganizationColleagueSchema).max(PROJECT_LIST_LIMIT_MAX),
}).strict()
export type ListOrganizationColleaguesResponse = z.output<typeof ListOrganizationColleaguesResponseSchema>

/* ------------------------------------------------------------------ */
/* Migration mapping (Q9 one-shot upgrade, beta hard cut)              */
/* ------------------------------------------------------------------ */

export const ProjectMigrationMappingSchema = z.object({
  /** Old enterprise ProductSpace id whose enterpriseKind was 'project'. */
  oldProjectSpaceId: z.string().min(1),
  /** Upgraded organization ProductSpace id (same enterprise, re-kind'd). */
  organizationSpaceId: z.string().min(1),
  /** New Project id created inside the organization. */
  projectId: z.string().min(1),
}).strict()
export type ProjectMigrationMapping = z.output<typeof ProjectMigrationMappingSchema>

export const ProjectMigrationMappingResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION),
  mappings: z.array(ProjectMigrationMappingSchema).max(10_000),
}).strict()
export type ProjectMigrationMappingResponse = z.output<typeof ProjectMigrationMappingResponseSchema>

/* ------------------------------------------------------------------ */
/* My apps (Q7/Q11): per-space "我的应用", publish/withdraw             */
/* ------------------------------------------------------------------ */

/** POO-538 (Q13-A): the fixed-library icon an app carries — ONE glyph id from
 * the renderer's fixed lucide subset (the R1-a 淡彩底 + 线条图形 style) and
 * ONE palette index into the confirmed 8-tone pastel ground. The glyph id
 * list lives with the renderer's icon library; a spec whose glyph is not in
 * that library (or a palette out of range) renders the letter fallback tile —
 * the wire tolerates it here so an out-of-sync client never fails a row.
 * Absent spec = the member saved before Q13-A (or the AI did not pick) — the
 * letter fallback applies equally. */
export const MyAppIconSpecSchema = z.object({
  glyph: z.string().min(1).max(64),
  palette: z.number().int().min(0).max(7),
}).strict()
export type MyAppIconSpec = z.output<typeof MyAppIconSpecSchema>

/** One member-owned app in a space's "my apps" area. Mirrors the catalog
 * app shape minus space-level catalog identity: it becomes a catalog entry
 * (visibility `space`) only after publish. */
export const MyAppSummarySchema = z.object({
  appId: z.string().min(1),
  name: nonBlank(MYAPPS_NAME_MAX_CHARS),
  description: z.string().max(MYAPPS_DESCRIPTION_MAX_CHARS),
  ownerAccountId: z.string().min(1),
  /** static-only for member uploads this round (creator pipeline may grow
   * python/js later; the wire already carries runtime). */
  runtime: z.enum(['static']),
  /** Present once published: the space catalog entry it powers. */
  publishedEntryId: z.string().min(1).nullable(),
  publishedAt: isoTimestamp.nullable(),
  version: nonBlank(512),
  sizeBytes: z.number().int().min(0),
  // POL-397: the app's save idempotency source key (`member_apps.sourceKey`,
  // e.g. `genui:<sessionId>:<appId>`), passed through verbatim; '' = the row
  // has none. Opened tolerantly like the POO-487 avatar — old admin servers
  // omit the field and it reads as '' (no source key).
  sourceKey: z.string().max(256).catch(''),
  // POO-538 (Q13-A): the fixed-library icon spec the owner's client saved with
  // the row. Tolerant on read exactly like sourceKey — old servers omit it and
  // a malformed value degrades to the letter tile, never a failed list.
  icon: MyAppIconSpecSchema.optional().catch(undefined),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
}).strict()
export type MyAppSummary = z.output<typeof MyAppSummarySchema>

export const ListMyAppsResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION),
  productSpaceId: z.string().min(1),
  apps: z.array(MyAppSummarySchema).max(MYAPPS_COUNT_SOFT_LIMIT),
}).strict()
export type ListMyAppsResponse = z.output<typeof ListMyAppsResponseSchema>

export const CreateMyAppInputSchema = z.object({
  name: nonBlank(MYAPPS_NAME_MAX_CHARS),
  description: z.string().max(MYAPPS_DESCRIPTION_MAX_CHARS).optional(),
  /** ZIP payload, base64. Static single-page bundle (index.html at root),
   * validated server-side through the same analyzer as creator apps. */
  payloadBase64: z.string().min(1),
  /** sha256 of the decoded bytes; server verifies before storing. */
  checksumSha256: checksum64,
  /** POO-205 A3b save idempotency: a stable canvas identity (session +
   * canvas, ≤256 chars). The SAME key saves a NEW VERSION of the existing
   * row (answers 200 instead of 201) instead of duplicating it. */
  sourceKey: z.string().trim().min(1).max(256).optional(),
  /** POO-538 (Q13-A): the fixed-library icon the member's client picked at
   * save time. Optional — the save chain forwards it only when present, so
   * an admin server from before this field keeps parsing every save. */
  icon: MyAppIconSpecSchema.optional(),
}).strict()
export type CreateMyAppInput = z.output<typeof CreateMyAppInputSchema>

export const MyAppMutationResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION),
  app: MyAppSummarySchema,
}).strict()
export type MyAppMutationResponse = z.output<typeof MyAppMutationResponseSchema>

/** DELETE .../my-apps/{appId} (POO-205 A3b): deleting a published app
 * withdraws the shared entry in the same transaction; the answer is a bare
 * confirmation — the row is gone, not returned. */
export const DeleteMyAppResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION),
  appId: z.string().min(1),
  deleted: z.literal(true),
}).strict()
export type DeleteMyAppResponse = z.output<typeof DeleteMyAppResponseSchema>

/** POO-205 A3b: what AdminClient.createMyApp answers — the parsed mutation
 * body PLUS the raw HTTP status (201 = a NEW app row, 200 = a NEW VERSION of
 * the row addressed by the request's `sourceKey`). Client-side only; the
 * status is transport metadata, never part of the admin wire body. */
export interface MyAppCreateOutcome {
  status: number
  response: MyAppMutationResponse
}

export const PublishMyAppResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION),
  app: MyAppSummarySchema,
  /** The space-catalog entry created for the published app. */
  catalogEntryId: z.string().min(1),
}).strict()
export type PublishMyAppResponse = z.output<typeof PublishMyAppResponseSchema>

export const WithdrawMyAppResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION),
  app: MyAppSummarySchema,
}).strict()
export type WithdrawMyAppResponse = z.output<typeof WithdrawMyAppResponseSchema>

/* ------------------------------------------------------------------ */
/* Error envelope                                                      */
/* ------------------------------------------------------------------ */

export const ProjectErrorEnvelopeSchema = z.object({
  error: z.enum(PROJECT_ERROR_CODES),
  message: z.string().max(512),
  requestId: z.string().optional(),
}).strict()
export type ProjectErrorEnvelope = z.output<typeof ProjectErrorEnvelopeSchema>

// ===== 追加区起点（POL-309）。r1 常量与上方全部 r1 schema 一字不动。=====

/** r2：账号所有的个人项目。个人空间的项目路由只答 r2；企业侧路由不协商，
 * 恒答 r1，既有客户端方法与调用方不受影响。 */
export const PROJECT_CONTRACT_VERSION_R2 = 'poo205-contract-r2'

/* r2：账号所有的项目。字段就是 r1 项目实体去掉两个组织归属字段；
 * 请求作用域里的个人空间就是归属，不在每行重复。 */
const projectCoreShape = {
  id: z.string().min(1),
  name: nonBlank(PROJECT_NAME_MAX_CHARS),
  purpose: z.string().max(PROJECT_PURPOSE_MAX_CHARS).optional(),
  instructions: z.string().max(PROJECT_INSTRUCTIONS_MAX_CHARS).optional(),
  createdByAccountId: z.string().min(1),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
}

export const PersonalProjectSchema = z.object(projectCoreShape).strict()
export type PersonalProject = z.output<typeof PersonalProjectSchema>

/** 取值落在既有枚举内，不新增枚举值；用 literal 钉死，服务端答出别的值即违约。 */
export const PersonalProjectSummarySchema = PersonalProjectSchema.extend({
  myRole: z.literal('owner'),
  memberCount: z.literal(1),
}).strict()
export type PersonalProjectSummary = z.output<typeof PersonalProjectSummarySchema>

export const ListPersonalProjectsResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION_R2),
  productSpaceId: z.string().min(1),
  projects: z.array(PersonalProjectSummarySchema).max(PROJECT_LIST_LIMIT_MAX),
}).strict()
export type ListPersonalProjectsResponse = z.output<typeof ListPersonalProjectsResponseSchema>

export const PersonalProjectMutationResponseSchema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION_R2),
  project: PersonalProjectSummarySchema,
}).strict()
export type PersonalProjectMutationResponse = z.output<typeof PersonalProjectMutationResponseSchema>

// ===== 追加区起点（POL-379，契约 poo205-contract-r3）。上方 r1/r2 常量与
// 全部 schema 一字不动。=====

/** r3：企业项目的文件协作策略。`everyone` 保持 POO-261 A6 姿态（任何项目
 * 成员都可写文件与事实）；`managers` 把写收拢到项目管理员（普通成员保留
 * 读取，回收站不可见）。逐请求经 `clientProjectContract=poo205-contract-r3`
 * 协商——不带该参数的请求得到冻结的 r1 形状，没有新键。 */
export const PROJECT_CONTRACT_VERSION_R3 = 'poo205-contract-r3'
export const PROJECT_FILE_EDIT_POLICIES = ['everyone', 'managers'] as const
export type ProjectFileEditPolicy = (typeof PROJECT_FILE_EDIT_POLICIES)[number]
/** 客户端协商 r3 应答时发送的查询参数值（逐字匹配才协商；admin 端
 * `projectContractNegotiationOf` 只认这个字面量）。 */
export const PROJECT_CONTRACT_R3_QUERY_VALUE = 'poo205-contract-r3'

/** POL-379：项目成员命令可授予/设置的角色。两级化后 `owner` 退役并入
 * `manager`，不再可授予；词表保持三值（企业同事名册镜像企业角色，
 * 个人 r2 摘要钉死 `myRole:'owner'`），入参枚举单独收窄到这里。 */
export const PROJECT_ASSIGNABLE_ROLES = ['manager', 'member'] as const
export type ProjectAssignableRole = (typeof PROJECT_ASSIGNABLE_ROLES)[number]

/** r3 项目摘要 = r1 摘要 + 项目的文件编辑策略。其余（strict、界限、键集）
 * 全部继承。 */
export const ProjectSummaryR3Schema = ProjectSummarySchema.extend({
  fileEditPolicy: z.enum(PROJECT_FILE_EDIT_POLICIES),
}).strict()
export type ProjectSummaryR3 = z.output<typeof ProjectSummaryR3Schema>

export const ListProjectsResponseR3Schema = ListProjectsResponseSchema.extend({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION_R3),
  projects: z.array(ProjectSummaryR3Schema).max(PROJECT_LIST_LIMIT_MAX),
}).strict()
export type ListProjectsResponseR3 = z.output<typeof ListProjectsResponseR3Schema>

export const ProjectMutationResponseR3Schema = ProjectMutationResponseSchema.extend({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION_R3),
  project: ProjectSummaryR3Schema,
}).strict()
export type ProjectMutationResponseR3 = z.output<typeof ProjectMutationResponseR3Schema>

/** POL-379：PATCH 入参的可选 `fileEditPolicy`（缺省不改；仅项目管理员可写）。
 * 客户端的 r1 区冻结，入参扩展落在追加区；个人路由不吃该键（admin 端以
 * 校验错误拒绝），渲染层只在企业分支发送。 */
export const UpdateProjectInputR3Schema = UpdateProjectInputSchema.extend({
  fileEditPolicy: z.enum(PROJECT_FILE_EDIT_POLICIES).optional(),
}).strict()
export type UpdateProjectInputR3 = z.output<typeof UpdateProjectInputR3Schema>

/** r1/r3 协商应答的联合解析。两个成员互斥：一个 r3 体带策略键，r1 的
 * `.strict()` 拒收；一个 r1 体缺策略键，r3 也拒收——解析结果无歧义。
 * 旧后台（不认识协商参数）答 r1 体，从这里原样落下，调用方以
 * `fileEditPolicy` 键的有无读出「未知」。 */
export const ListProjectsResponseNegotiatedSchema = z.union([
  ListProjectsResponseR3Schema,
  ListProjectsResponseSchema,
])
export type ListProjectsResponseNegotiated = z.output<typeof ListProjectsResponseNegotiatedSchema>

export const ProjectMutationResponseNegotiatedSchema = z.union([
  ProjectMutationResponseR3Schema,
  ProjectMutationResponseSchema,
])
export type ProjectMutationResponseNegotiated = z.output<typeof ProjectMutationResponseNegotiatedSchema>

// ===== 追加区起点（POO-487，poo205 r4 身份投影信封）。上方 r1/r2/r3 常量与
// 全部 schema 一字不动。=====

/** r4 信封（规范 = ~/reports/2026-12-23-user-identity/integration/
 * poo205-r4-spec.md，admin 并行实现）：项目成员列表与组织同事列表两条只读
 * 路由的响应，各自由现有响应 schema `.extend({ contractVersion:
 * z.literal(CLIENT_ENTERPRISE_CONTRACT_VERSION_R4) }).strict()` 合成——基座
 * 就是冻结的 r1 形状，仅把 contractVersion 钉到 R4 字面量。r4 语义在 admin
 * 端投影（displayName=该企业空间的姓名 COALESCE；avatarUrl 带真值——键在
 * r1 里本就是宽容的 `.catch(null)`，线形状无差异）。legacy 逐字节不变：
 * 不带 `?clientEnterpriseContract=` 的请求仍答 r1（无 avatarUrl 键）。
 * 覆盖解析（client.ts）：宣布值=R4 字面量走信封；=r1 字面量（旧后台忽略
 * 协商参数）回退 legacy schema；其余任何值两个 schema 都拒——未知版本
 * fail-closed 报错，绝不降级。legacy schema 是 strict，混用必拒。 */
export const ListProjectMembersResponseR4Schema = ListProjectMembersResponseSchema.extend({
  contractVersion: z.literal(CLIENT_ENTERPRISE_CONTRACT_VERSION_R4),
}).strict()
export type ListProjectMembersResponseR4 = z.output<typeof ListProjectMembersResponseR4Schema>

export const ListOrganizationColleaguesResponseR4Schema = ListOrganizationColleaguesResponseSchema.extend({
  contractVersion: z.literal(CLIENT_ENTERPRISE_CONTRACT_VERSION_R4),
}).strict()
export type ListOrganizationColleaguesResponseR4 = z.output<typeof ListOrganizationColleaguesResponseR4Schema>


// ===== 追加区起点（POL-397，poo205 r4 归档切片）。上方 r1/r2/r3 常量与
// ===== 全部 schema 一字不动。协商语义与 r3 同形：缺省/未知值答冻结形状；
// ===== 仅精确 r4 字面量升级。归档/恢复命令无新错误码——403/404 沿用
// ===== 既有角色面与不可枚举 404（错误词表冻结，只增不改，本切片零增）。
// ===== admin 侧同源实现：polo-admin `src/lib/projects/contracts.ts` 的同名
// ===== 追加区（语义逐字一致；仅引号风格随本文件）。

/** POL-397：归档切片协商。r4 请求在 r3 形状上加 `archivedAt`（企业摘要与
 * 个人摘要各自一份）；其余请求保持冻结字节——旧客户端永远看不到新键。 */
export const PROJECT_CONTRACT_VERSION_R4 = 'poo205-contract-r4'
/** 协商 r4 的查询参数值（与版本字面量同值；分开命名便于 grep 参数 token）。 */
export const PROJECT_CONTRACT_R4_QUERY_VALUE = 'poo205-contract-r4'

/** 线上的 `archivedAt`：ISO 时间串（已归档）或 null（未归档）。按冻结措辞
 * 可选且可空——服务端在 r4 应答里总是写键（未归档为 null），可选性只为
 * 容忍缓存/派生产物。 */
const archivedAtWire = z.string().datetime({ offset: true }).nullable().optional()

/** r4 企业摘要 = r3 摘要 + `archivedAt`。键序保持 r1-then-r3-then-r4，
 * 每个旧形状是严格前缀。 */
export const ProjectSummaryR4Schema = ProjectSummaryR3Schema.extend({
  archivedAt: archivedAtWire,
}).strict()
export type ProjectSummaryR4 = z.output<typeof ProjectSummaryR4Schema>

export const ListProjectsResponseR4Schema = ListProjectsResponseR3Schema.extend({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION_R4),
  projects: z.array(ProjectSummaryR4Schema).max(PROJECT_LIST_LIMIT_MAX),
}).strict()
export type ListProjectsResponseR4 = z.output<typeof ListProjectsResponseR4Schema>

export const ProjectMutationResponseR4Schema = ProjectMutationResponseR3Schema.extend({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION_R4),
  project: ProjectSummaryR4Schema,
}).strict()
export type ProjectMutationResponseR4 = z.output<typeof ProjectMutationResponseR4Schema>

/** r4 个人摘要 = 冻结 r2 摘要 + `archivedAt`（同样可选可空措辞）。个人面
 * 不协商时仍答冻结 r2——客户端的 r2 支持探针字节不变。 */
export const PersonalProjectSummaryR4Schema = PersonalProjectSummarySchema.extend({
  archivedAt: archivedAtWire,
}).strict()
export type PersonalProjectSummaryR4 = z.output<typeof PersonalProjectSummaryR4Schema>

export const ListPersonalProjectsResponseR4Schema = ListPersonalProjectsResponseSchema.extend({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION_R4),
  projects: z.array(PersonalProjectSummaryR4Schema).max(PROJECT_LIST_LIMIT_MAX),
}).strict()
export type ListPersonalProjectsResponseR4 = z.output<typeof ListPersonalProjectsResponseR4Schema>

export const PersonalProjectMutationResponseR4Schema =
  PersonalProjectMutationResponseSchema.extend({
    contractVersion: z.literal(PROJECT_CONTRACT_VERSION_R4),
    project: PersonalProjectSummaryR4Schema,
  }).strict()
export type PersonalProjectMutationResponseR4 = z.output<
  typeof PersonalProjectMutationResponseR4Schema
>

// ===== POO-537 追加（POL-397 r4 协商联合）。语义与上方 r1/r3 联合同形：
// ===== `archivedAt` 可选可空，r1/r3 体不带该键，因此联合的判定完全由
// ===== `contractVersion` 字面量承担——r4 体被 r3/r1 的 `.strict()` 拒收
// =====（多键），r1/r3 体被 r4 的版本字面量拒收；解析结果无歧义。调用方
// =====（pm 服务的 r4 协商与渲染端的 C-02 探测）以应答的 contractVersion
// ===== 是否为 `poo205-contract-r4` 读出后台是否服务归档切片。

export const ListProjectsResponseR4NegotiatedSchema = z.union([
  ListProjectsResponseR4Schema,
  ListProjectsResponseR3Schema,
  ListProjectsResponseSchema,
])
export type ListProjectsResponseR4Negotiated = z.output<typeof ListProjectsResponseR4NegotiatedSchema>

export const ListPersonalProjectsResponseR4NegotiatedSchema = z.union([
  ListPersonalProjectsResponseR4Schema,
  ListPersonalProjectsResponseSchema,
])
export type ListPersonalProjectsResponseR4Negotiated = z.output<typeof ListPersonalProjectsResponseR4NegotiatedSchema>

export const ProjectMutationResponseR4NegotiatedSchema = z.union([
  ProjectMutationResponseR4Schema,
  ProjectMutationResponseR3Schema,
  ProjectMutationResponseSchema,
])
export type ProjectMutationResponseR4Negotiated = z.output<typeof ProjectMutationResponseR4NegotiatedSchema>

export const PersonalProjectMutationResponseR4NegotiatedSchema = z.union([
  PersonalProjectMutationResponseR4Schema,
  PersonalProjectMutationResponseSchema,
])
export type PersonalProjectMutationResponseR4Negotiated = z.output<typeof PersonalProjectMutationResponseR4NegotiatedSchema>


// ===== 追加区起点（POL-422/POO-624，poo205 r5 members-summary slice）。
// ===== 上方 r1–r4 常量与全部 schema 一字不动。协商语义与 r4 同形：
// ===== 缺省/未知值答冻结形状；仅精确 r5 字面量升级。零新错误码。
// ===== POL-422 后台仓同形实现（字段/类型逐字一致；仅引号风格随本文件）。

/** POL-422: the r5 members-summary negotiation. An r5 request upgrades the
 * r4 shapes with a per-project `members` preview (accountId / displayName /
 * avatarUrl, ≤8, joined-time ascending); every other request keeps the
 * frozen bytes. */
export const PROJECT_CONTRACT_VERSION_R5 = 'poo205-contract-r5'
/** The query parameter VALUE that negotiates r5 (equals the version literal
 * by design; kept separate so the param wire token is greppable). */
export const PROJECT_CONTRACT_R5_QUERY_VALUE = 'poo205-contract-r5'

/** POL-422: the per-project members summary item. `displayName`/`avatarUrl`
 * are nullable — an unnamed/unpictured member falls back to the client-side
 * initials block (existing UserAvatar semantics). */
export const PROJECT_MEMBERS_SUMMARY_LIMIT_MAX = 8
export const ProjectMembersSummaryItemSchema = z.object({
  accountId: z.string().min(1),
  displayName: z.string().nullable(),
  avatarUrl: z.string().nullable(),
}).strict()
export type ProjectMembersSummaryItem = z.output<typeof ProjectMembersSummaryItemSchema>

/** r5 企业摘要 = r4 摘要 + `members` 预览。`.extend` 连带继承 r4 的
 * `archivedAt`（可选可空）——预期行为：r5 行照旧携带归档时间戳，键序仍是
 * r1-then-r3-then-r4-then-r5 的严格前缀链。 */
export const ProjectSummaryR5Schema = ProjectSummaryR4Schema.extend({
  members: z.array(ProjectMembersSummaryItemSchema).max(PROJECT_MEMBERS_SUMMARY_LIMIT_MAX),
}).strict()
export type ProjectSummaryR5 = z.output<typeof ProjectSummaryR5Schema>

export const ListProjectsResponseR5Schema = z.object({
  contractVersion: z.literal(PROJECT_CONTRACT_VERSION_R5),
  organizationEnterpriseId: z.string().min(1),
  projects: z.array(ProjectSummaryR5Schema).max(PROJECT_LIST_LIMIT_MAX),
}).strict()
export type ListProjectsResponseR5 = z.output<typeof ListProjectsResponseR5Schema>

/** POL-422: an r5 request parses the r5-first union — an r5-aware backend
 * answers R5 (members on every enterprise row). The r5 literal is unknown to
 * any OLDER backend — including an r4-aware one — which answers the FROZEN
 * r1 body for it; that body falls through the union's r1 branch unchanged
 * (缺 fileEditPolicy/archivedAt/members，trusted 侧补读 'r4' 兜底).
 * 判定仍完全由 `contractVersion` 字面量承担：r5 体被 r4/r3/r1 的 `.strict()`
 * 拒收（版本字面量不符），r4/r3/r1 体缺 `members` 键被 R5 拒收——解析
 * 结果无歧义。 */
export const ListProjectsResponseR5NegotiatedSchema = z.union([
  ListProjectsResponseR5Schema,
  ListProjectsResponseR4Schema,
  ListProjectsResponseR3Schema,
  ListProjectsResponseSchema,
])
export type ListProjectsResponseR5Negotiated = z.output<typeof ListProjectsResponseR5NegotiatedSchema>
