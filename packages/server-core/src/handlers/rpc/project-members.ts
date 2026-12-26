import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import {
  PmAddProjectMembersInputSchema,
  PmArchiveProjectInputR2Schema,
  PmCreateProjectInputR2Schema,
  PmEnsureDefaultProjectInputSchema,
  PmListArchivedProjectsInputR2Schema,
  PmListOrganizationColleaguesInputSchema,
  PmListProductSpacesR3InputSchema,
  PmListProjectMembersInputSchema,
  PmListProjectsInputR2Schema,
  PmRemoveProjectMemberInputSchema,
  PmRestoreProjectInputR2Schema,
  PmUpdateProjectInputR2Schema,
  PmUpdateProjectMemberInputSchema,
} from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { RequestContext } from '@polo-ai/server-core/transport'
import {
  pmAddProjectMembers,
  pmArchiveProject,
  pmCreateProject,
  pmEnsureDefaultProject,
  pmError,
  pmListArchivedProjects,
  pmListOrganizationColleagues,
  pmListProductSpacesR3,
  pmListProjectMembers,
  pmListProjects,
  pmRemoveProjectMember,
  pmRestoreProject,
  pmUpdateProject,
  pmUpdateProjectMember,
} from '../../project-members/service'

/**
 * POO-205 project-members RPC handlers (supersedes the POO-196 追加轮
 * surface; the R3 list read per POO-196 redesign D3–D6 is retained).
 *
 * Every channel is LOCAL_ONLY and gated in the service layer — the handler
 * bodies are thin: parse the shared protocol schema, delegate. The project
 * commands re-prove the committed-space fence on EVERY entry
 * (productSpaceId IS the committed space; enterprise inputs additionally
 * re-prove organizationEnterpriseId) and let polo-admin decide the role
 * authority — project membership ⊆ organization membership is enforced
 * admin-side (`prj_member_not_in_organization`). POO-269 D7: the three
 * lifecycle channels parse the R2 union inputs (organization ∪ personal,
 * discriminated by `organizationEnterpriseId`) so the personal space reaches
 * the same handlers; the existing enterprise shapes pass unchanged. Nothing
 * here is exposed as an agent tool.
 */

/** Manifest of every channel this module registers (registration coverage
 * test consumes this; keep in sync with the server.handle calls below). */
export const PROJECT_MEMBERS_HANDLED_CHANNELS = [
  RPC_CHANNELS.projectMembers.LIST_PROJECTS,
  // POO-537 (POL-397 archive slice): the archive/restore writes and the
  // archived-list read (the renderer's C-02 capability probe rides it).
  RPC_CHANNELS.projectMembers.ARCHIVE_PROJECT,
  RPC_CHANNELS.projectMembers.RESTORE_PROJECT,
  RPC_CHANNELS.projectMembers.LIST_ARCHIVED_PROJECTS,
  RPC_CHANNELS.projectMembers.CREATE_PROJECT,
  RPC_CHANNELS.projectMembers.UPDATE_PROJECT,
  RPC_CHANNELS.projectMembers.LIST_PROJECT_MEMBERS,
  RPC_CHANNELS.projectMembers.ADD_PROJECT_MEMBERS,
  RPC_CHANNELS.projectMembers.UPDATE_PROJECT_MEMBER,
  RPC_CHANNELS.projectMembers.REMOVE_PROJECT_MEMBER,
  RPC_CHANNELS.projectMembers.LIST_ORGANIZATION_COLLEAGUES,
  RPC_CHANNELS.projectMembers.LIST_PRODUCT_SPACES_R3,
  // POO-240: the first-entry default-project command (enterprise branch).
  RPC_CHANNELS.projectMembers.ENSURE_DEFAULT_PROJECT,
] as const

function parseOrThrow<T>(schema: { safeParse(input: unknown): { success: boolean; data?: T } }, raw: unknown): T {
  const input = schema.safeParse(raw)
  if (!input.success || input.data === undefined) throw pmError('validation_error')
  return input.data
}

export function registerProjectMembersHandlers(server: RpcServer): void {
  server.handle(RPC_CHANNELS.projectMembers.LIST_PROJECTS, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmListProjects(parseOrThrow(PmListProjectsInputR2Schema, rawInput))
  })

  // POO-537 (POL-397 archive slice): thin parse-and-delegate like every
  // channel above — the committed-space fence and the 项目管理员 gate live
  // in the service; the backend stays the role authority (A-07: a member's
  // direct call is refused 403 prj_forbidden server-side).
  server.handle(RPC_CHANNELS.projectMembers.ARCHIVE_PROJECT, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmArchiveProject(parseOrThrow(PmArchiveProjectInputR2Schema, rawInput))
  })

  server.handle(RPC_CHANNELS.projectMembers.RESTORE_PROJECT, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmRestoreProject(parseOrThrow(PmRestoreProjectInputR2Schema, rawInput))
  })

  server.handle(RPC_CHANNELS.projectMembers.LIST_ARCHIVED_PROJECTS, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmListArchivedProjects(parseOrThrow(PmListArchivedProjectsInputR2Schema, rawInput))
  })

  server.handle(RPC_CHANNELS.projectMembers.CREATE_PROJECT, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmCreateProject(parseOrThrow(PmCreateProjectInputR2Schema, rawInput))
  })

  server.handle(RPC_CHANNELS.projectMembers.UPDATE_PROJECT, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmUpdateProject(parseOrThrow(PmUpdateProjectInputR2Schema, rawInput))
  })

  server.handle(RPC_CHANNELS.projectMembers.LIST_PROJECT_MEMBERS, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmListProjectMembers(parseOrThrow(PmListProjectMembersInputSchema, rawInput))
  })

  server.handle(RPC_CHANNELS.projectMembers.ADD_PROJECT_MEMBERS, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmAddProjectMembers(parseOrThrow(PmAddProjectMembersInputSchema, rawInput))
  })

  server.handle(RPC_CHANNELS.projectMembers.UPDATE_PROJECT_MEMBER, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmUpdateProjectMember(parseOrThrow(PmUpdateProjectMemberInputSchema, rawInput))
  })

  server.handle(RPC_CHANNELS.projectMembers.REMOVE_PROJECT_MEMBER, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmRemoveProjectMember(parseOrThrow(PmRemoveProjectMemberInputSchema, rawInput))
  })

  server.handle(RPC_CHANNELS.projectMembers.LIST_ORGANIZATION_COLLEAGUES, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmListOrganizationColleagues(parseOrThrow(PmListOrganizationColleaguesInputSchema, rawInput))
  })

  server.handle(RPC_CHANNELS.projectMembers.LIST_PRODUCT_SPACES_R3, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmListProductSpacesR3(parseOrThrow(PmListProductSpacesR3InputSchema, rawInput))
  })

  // POO-240: the name arrives renderer-supplied (the UI language's
  // defaultProject.name); parsing the shared schema here IS the main
  // process's non-blank/length validation (P2).
  server.handle(RPC_CHANNELS.projectMembers.ENSURE_DEFAULT_PROJECT, async (_ctx: RequestContext, rawInput: unknown) => {
    return pmEnsureDefaultProject(parseOrThrow(PmEnsureDefaultProjectInputSchema, rawInput))
  })
}
