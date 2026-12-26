import { z } from 'zod'
import {
  CLIENT_ENTERPRISE_LIST_CONTRACT_QUERY_PARAMETER,
  CLIENT_ENTERPRISE_PAGE_MAX_LIMIT,
  clientEnterpriseListR3ResponseSchema,
  clientPageCursorSchema,
} from '../admin/client-enterprise-contract'
import { ListProductSpacesResponseSchema } from '../product-spaces/schemas'
import {
  AddProjectMembersInputSchema,
  CreateProjectInputSchema,
  PROJECT_ROLES,
  PROJECT_ASSIGNABLE_ROLES,
  UpdateProjectInputR3Schema,
  UpdateProjectInputSchema,
  type ProjectAssignableRole,
  type ProjectFileEditPolicy,
  type ProjectRole,
  type ProjectSummary,
} from '../admin/project-contract'

/**
 * Project members & projects (POO-205, supersedes the POO-196 追加轮 surface)
 * wire contracts — the client side.
 *
 * What changed and why (owner adjudications Q3/Q8/Q10, Spec §3):
 * - Creating a project is a LIGHTWEIGHT operation inside an organization.
 *   `pm:createEnterprise` (client-side enterprise creation with payment
 *   responsibility) is RETIRED — organizations come from the admin console,
 *   never from the client.
 * - The targeted invitation flow is RETIRED. Project members are picked from
 *   the organization colleague roster; project membership ⊆ organization
 *   membership is enforced server-side (`prj_member_not_in_organization`).
 * - Projects and their members address the NEW Project entity (admin
 *   `poo205-contract-r1`), not the enterprise aggregate.
 *
 * Membership stays an ADMIN authority; the DTO shapes live in
 * `../admin/project-contract.ts` and are re-exported here untouched. This
 * file adds only what the LOCAL_ONLY RPC boundary needs:
 * - the committed-organization scope envelope (these commands only ever run
 *   while the fence has the organization space committed);
 * - the `pm_*` transport error codes, re-exported for the transport
 *   whitelist in `./types.ts`.
 *
 * Identity is never a free field: the `accountId` in a scope is a consistency
 * assertion the trusted side re-proves against its own session — the server
 * never takes role, enterprise id or membership from the renderer.
 */

// The generated contracts are the single source of truth for DTO shapes,
// page limits and stable error codes.
export * from '../admin/client-enterprise-contract'
export * from '../admin/project-contract'

// POO-422 (rule 03): the pm_* LOCAL wire codes live in the zod-free leaf
// `./project-members-codes.ts` so the transport whitelist and the Electron
// preload graph can import them without evaluating this module's schema
// chain. Re-exported here — the public surface and the module instance of
// each constant are unchanged.
export { PM_LOCAL_ERROR_CODES, type PmLocalErrorCode } from './project-members-codes'

/** Same non-blank bound as the pc_* scope ids. */
const nonBlank = (maxLength: number) => z.string()
  .max(maxLength)
  .refine(value => value.trim().length > 0, 'Must be a non-blank string')

export const PmAccountIdSchema = nonBlank(512)
export const PmProductSpaceIdSchema = nonBlank(512)
export const PmEnterpriseIdSchema = nonBlank(512)
export const PmProjectIdSchema = nonBlank(512)

/**
 * Account-only scope: commands that act on the signed-in account from any
 * space. `accountId` is what the renderer believes is signed in — a mismatch
 * with the trusted session is a stale-renderer race, not an identity.
 */
export const PmAccountScopeSchema = z.object({
  accountId: PmAccountIdSchema,
}).strict()
export type PmAccountScopeInput = z.output<typeof PmAccountScopeSchema>

/**
 * Committed-organization scope: the projects/roster commands address the
 * organization space the runtime fence has committed, and re-prove it on
 * every entry.
 */
export const PmOrganizationScopeSchema = z.object({
  accountId: PmAccountIdSchema,
  productSpaceId: PmProductSpaceIdSchema,
  organizationEnterpriseId: PmEnterpriseIdSchema,
}).strict()
export type PmOrganizationScopeInput = z.output<typeof PmOrganizationScopeSchema>

/** Organization scope narrowed to one project. */
export const PmProjectScopeSchema = PmOrganizationScopeSchema.extend({
  projectId: PmProjectIdSchema,
}).strict()
export type PmProjectScopeInput = z.output<typeof PmProjectScopeSchema>

/* ------------------------------------------------------------------ */
/* Project lifecycle channels (POO-205)                                */
/* ------------------------------------------------------------------ */

/** pm:listProjects — the caller's projects in the committed organization. */
export const PmListProjectsInputSchema = PmOrganizationScopeSchema.strict()
export type PmListProjectsInput = z.output<typeof PmListProjectsInputSchema>

/** pm:createProject — lightweight create (no payer, no payment terms). */
export const PmCreateProjectInputSchema = PmOrganizationScopeSchema.extend({
  command: CreateProjectInputSchema,
}).strict()
export type PmCreateProjectInput = z.output<typeof PmCreateProjectInputSchema>

/** pm:updateProject — name/purpose/instructions（owner/manager on the wire）。
 * POL-379：命令入参加可选 `fileEditPolicy`（缺省不改；仅项目管理员可写）。
 * 企业分支由可信进程按 r3 协商发送；个人分支的 command schema 仍是冻结的
 * r1 形状（不吃该键，本地即拒绝）。 */
export const PmUpdateProjectInputSchema = PmProjectScopeSchema.extend({
  command: UpdateProjectInputR3Schema,
}).strict()
export type PmUpdateProjectInput = z.output<typeof PmUpdateProjectInputSchema>

/* ------------------------------------------------------------------ */
/* Project member channels (POO-205; roster-picked, no invitations)    */
/* ------------------------------------------------------------------ */

/** pm:listProjectMembers. */
export const PmListProjectMembersInputSchema = PmProjectScopeSchema.strict()
export type PmListProjectMembersInput = z.output<typeof PmListProjectMembersInputSchema>

/** pm:addProjectMembers — bulk pick from the organization roster.
 * POL-379：两级化后 role 只收 `manager|member`（'owner' 退役，服务端同判）。 */
export const PmAddProjectMembersInputSchema = PmProjectScopeSchema.extend({
  command: AddProjectMembersInputSchema.extend({
    role: z.enum(PROJECT_ASSIGNABLE_ROLES),
  }).strict(),
}).strict()
export type PmAddProjectMembersInput = z.output<typeof PmAddProjectMembersInputSchema>

/** pm:updateProjectMember — role change（POL-379：只收 `manager|member`）。 */
export const PmUpdateProjectMemberInputSchema = PmProjectScopeSchema.extend({
  targetAccountId: PmAccountIdSchema,
  role: z.enum(PROJECT_ASSIGNABLE_ROLES),
}).strict()
export type PmUpdateProjectMemberInput = z.output<typeof PmUpdateProjectMemberInputSchema>
export type PmProjectRole = ProjectRole

/** 项目成员命令可授予的角色（两级：manager|member）。 */
export type PmAssignableRole = ProjectAssignableRole

/** pm:removeProjectMember — leaves the project; organization membership untouched. */
export const PmRemoveProjectMemberInputSchema = PmProjectScopeSchema.extend({
  targetAccountId: PmAccountIdSchema,
}).strict()
export type PmRemoveProjectMemberInput = z.output<typeof PmRemoveProjectMemberInputSchema>

/** pm:listOrganizationColleagues — the roster projects pick members from. */
export const PmListOrganizationColleaguesInputSchema = PmOrganizationScopeSchema.extend({
  q: z.string().max(128).optional(),
  limit: z.number().int().min(1).max(CLIENT_ENTERPRISE_PAGE_MAX_LIMIT).optional(),
  cursor: clientPageCursorSchema.optional(),
}).strict()
export type PmListOrganizationColleaguesInput = z.output<typeof PmListOrganizationColleaguesInputSchema>

/* ------------------------------------------------------------------ */
/* R3 channels (POO-196 redesign, adjudication D3–D6 — list only)      */
/* ------------------------------------------------------------------ */

/** pm:listProductSpacesR3 — D6 negotiated list read (account-scoped: the
 * collection covers the whole account, never just the committed space). The
 * response composes the generated R3 envelope with the client's own strict v1
 * `ListProductSpacesResponseSchema`, so no new schema is declared here.
 * POO-205: after the one-shot migration every enterprise is an organization;
 * the R3 metadata (purpose/activeMemberCount) remains the switcher's source. */
export const PmListProductSpacesR3InputSchema = PmAccountScopeSchema.strict()
export type PmListProductSpacesR3Input = z.output<typeof PmListProductSpacesR3InputSchema>

/** The exact query parameter and version literal the negotiated list request
 * carries; the AdminClient owns the composition (see listProductSpacesR3). */
export const PM_LIST_CONTRACT_QUERY_PARAMETER = CLIENT_ENTERPRISE_LIST_CONTRACT_QUERY_PARAMETER

/**
 * pm:listProductSpacesR3 response (D6): the client-side composition of the
 * generated R3 envelope with this client's OWN strict v1
 * `ListProductSpacesResponse`. The generated envelope deliberately leaves
 * `spaces` unknown (it is self-contained and cannot re-declare the published
 * v1 schema), so the negotiated response is only trusted after BOTH halves
 * parse and the metadata join is exact: one summary per enterprise space,
 * ids matching one-to-one (productSpaceId AND enterpriseId), no duplicates,
 * no metadata for personal or foreign spaces. A default v1 body (no R3
 * envelope) fails THIS schema — that is the version-unsupported face, never a
 * silently degraded success.
 */
export const PmProductSpacesListR3ResponseSchema =
  clientEnterpriseListR3ResponseSchema.extend({
    spaces: ListProductSpacesResponseSchema,
  }).superRefine((value, ctx) => {
    const enterpriseSpaces = new Map(
      value.spaces.productSpaces
        .filter(space => space.kind === 'enterprise')
        .map(space => [space.id as string, space]),
    );
    const seen = new Set<string>();
    for (const [index, summary] of value.enterpriseSummaries.entries()) {
      if (seen.has(summary.productSpaceId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['enterpriseSummaries', index, 'productSpaceId'],
          message: 'Enterprise summaries must be unique per ProductSpace',
        });
        continue;
      }
      seen.add(summary.productSpaceId);
      const space = enterpriseSpaces.get(summary.productSpaceId);
      if (!space || space.kind !== 'enterprise' || space.enterpriseId !== summary.enterpriseId) {
        ctx.addIssue({
          code: 'custom',
          path: ['enterpriseSummaries', index, 'productSpaceId'],
          message: 'Every enterprise summary must match exactly one enterprise ProductSpace in the list',
        });
      }
    }
    if (seen.size !== enterpriseSpaces.size) {
      ctx.addIssue({
        code: 'custom',
        path: ['enterpriseSummaries'],
        message: 'Enterprise summaries must cover every enterprise ProductSpace in the list',
      });
    }
  })
export type PmProductSpacesListR3Response = z.output<typeof PmProductSpacesListR3ResponseSchema>

/* ------------------------------------------------------------------ */
/* R2 personal-space scopes (POL-309, poo205-contract-r2)              */
/* ------------------------------------------------------------------ */

/** POL-309：已提交的个人空间作用域。个人空间没有组织，登录账号即唯一所有者。 */
export const PmPersonalScopeSchema = z.object({
  accountId: PmAccountIdSchema,
  productSpaceId: PmProductSpaceIdSchema,
}).strict()
export type PmPersonalScopeInput = z.output<typeof PmPersonalScopeSchema>

export const PmPersonalProjectScopeSchema = PmPersonalScopeSchema.extend({
  projectId: PmProjectIdSchema,
}).strict()
export type PmPersonalProjectScopeInput = z.output<typeof PmPersonalProjectScopeSchema>

/** 两种作用域任一的通道入参，供 POO-269 切换；上方组织作用域 schema 保持冻结。 */
export const PmListProjectsInputR2Schema = z.union([PmListProjectsInputSchema, PmPersonalScopeSchema])
export type PmListProjectsInputR2 = z.output<typeof PmListProjectsInputR2Schema>

export const PmCreateProjectInputR2Schema = z.union([
  PmCreateProjectInputSchema,
  PmPersonalScopeSchema.extend({ command: CreateProjectInputSchema }).strict(),
])
export type PmCreateProjectInputR2 = z.output<typeof PmCreateProjectInputR2Schema>

export const PmUpdateProjectInputR2Schema = z.union([
  PmUpdateProjectInputSchema,
  PmPersonalProjectScopeSchema.extend({ command: UpdateProjectInputSchema }).strict(),
])
export type PmUpdateProjectInputR2 = z.output<typeof PmUpdateProjectInputR2Schema>

/* ------------------------------------------------------------------ */
/* POO-537 (POL-397 archive slice): archive / restore / archived list   */
/* ------------------------------------------------------------------ */

/** pm:archiveProject / pm:restoreProject — either committed scope (the
 * organization project scope or the personal project scope, discriminated by
 * `organizationEnterpriseId`). No command body: the write is one click, the
 * backend stamps `archivedAt`, and replays are idempotent (a repeat lands on
 * 「already this state」 without moving the stamp — spec D10/A-14). The pm
 * service re-proves the 项目管理员 gate; the renderer's menu already gates on
 * the directory row's role, so a member never even renders the item (A-07). */
export const PmArchiveProjectInputR2Schema = z.union([
  PmProjectScopeSchema,
  PmPersonalProjectScopeSchema,
])
export type PmArchiveProjectInputR2 = z.output<typeof PmArchiveProjectInputR2Schema>

export const PmRestoreProjectInputR2Schema = z.union([
  PmProjectScopeSchema,
  PmPersonalProjectScopeSchema,
])
export type PmRestoreProjectInputR2 = z.output<typeof PmRestoreProjectInputR2Schema>

/** pm:listArchivedProjects — the committed scope's ARCHIVED projects (the
 * 「已归档项目」 page's rows and the renderer's C-02 capability probe: the
 * answer's `contractVersion` literal decides whether the backend serves the
 * archive slice at all). Personal spaces take the strict personal scope. */
export const PmListArchivedProjectsInputR2Schema = z.union([
  PmOrganizationScopeSchema,
  PmPersonalScopeSchema,
])
export type PmListArchivedProjectsInputR2 = z.output<typeof PmListArchivedProjectsInputR2Schema>

/* ------------------------------------------------------------------ */
/* POL-379 r3：企业项目摘要的共享内部形状（策略键可空）                  */
/* ------------------------------------------------------------------ */

/** 企业项目摘要的客户端投影——r1 或 r3 协商应答共用。`fileEditPolicy` 是
 * 可选键：r3 应答携带 `everyone|managers`；r1 应答（旧后台，忽略协商参数）
 * 没有该键——读取方以 `project.fileEditPolicy ?? null` 得到「未知」，按
 * 全员可编辑工作、不显示设置项、不发送该字段。个人 r2 摘要没有组织字段，
 * 自然不进这个形状。 */
export type ProjectSummaryWithOptionalPolicy = ProjectSummary & {
  fileEditPolicy?: ProjectFileEditPolicy
}
