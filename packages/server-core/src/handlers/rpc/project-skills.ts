import {
  RPC_CHANNELS,
  ProjectSkillCopySpaceSkillIpcInputSchema,
  ProjectSkillCreateIpcInputUnionSchema,
  ProjectSkillDecideProposalIpcInputSchema,
  ProjectSkillDeleteIpcInputSchema,
  ProjectSkillExportAllIpcInputSchema,
  ProjectSkillExportIpcInputSchema,
  ProjectSkillGetFilesIpcInputSchema,
  ProjectSkillGetSourceIpcInputSchema,
  ProjectSkillImportFromLocalIpcInputSchema,
  ProjectSkillImportFromPersonalIpcInputSchema,
  ProjectSkillListCallableIpcInputSchema,
  ProjectSkillListIpcInputSchema,
  ProjectSkillListPersonalSkillsIpcInputSchema,
  ProjectSkillProposalTargetIpcInputSchema,
  ProjectSkillRollbackIpcInputSchema,
  ProjectSkillSetEnablementIpcInputSchema,
  ProjectSkillSubmitLocalCopyIpcInputSchema,
  ProjectSkillTargetIpcInputSchema,
  ProjectSkillUpdateIpcInputSchema,
} from '@polo-ai/shared/protocol'
import type { RequestContext, RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import type { ISessionManager } from '../session-manager-interface'
import {
  parsePskillInput,
  pskillCopySpaceSkillToProject,
  pskillCreate,
  pskillDecideProposal,
  pskillDelete,
  pskillDiscardLocalChanges,
  pskillExport,
  pskillExportAll,
  pskillGetFiles,
  pskillGetLocalState,
  pskillGetProposalFiles,
  pskillGetSource,
  pskillImportFromLocal,
  pskillImportFromPersonalSkills,
  pskillList,
  pskillListCallableSkills,
  pskillListPersonalSkills,
  pskillListProposals,
  pskillListVersions,
  pskillRollbackVersion,
  pskillSetEnablement,
  pskillSubmitLocalCopy,
  pskillUpdate,
} from '../../project-skills/service'

/**
 * POO-253 project-skills RPC handlers.
 *
 * Every channel is LOCAL_ONLY and gated by the committed ProductSpace
 * (enterprise or personal, POO-269 D7) + project scope in
 * `project-skills/service.ts`; only the three proposal channels keep their
 * local personal-space refusal. All admin calls execute inside this process
 * via AdminClient — the renderer never holds credentials.
 */
export const PROJECT_SKILLS_HANDLED_CHANNELS = [
  RPC_CHANNELS.projectSkills.LIST,
  RPC_CHANNELS.projectSkills.LIST_CALLABLE,
  RPC_CHANNELS.projectSkills.GET_SOURCE,
  RPC_CHANNELS.projectSkills.GET_FILES,
  RPC_CHANNELS.projectSkills.CREATE,
  RPC_CHANNELS.projectSkills.UPDATE,
  RPC_CHANNELS.projectSkills.DELETE,
  RPC_CHANNELS.projectSkills.SET_ENABLEMENT,
  RPC_CHANNELS.projectSkills.EXPORT,
  RPC_CHANNELS.projectSkills.EXPORT_ALL,
  RPC_CHANNELS.projectSkills.IMPORT_FROM_LOCAL,
  RPC_CHANNELS.projectSkills.LIST_PERSONAL_SKILLS,
  RPC_CHANNELS.projectSkills.IMPORT_FROM_PERSONAL_SKILLS,
  RPC_CHANNELS.projectSkills.GET_LOCAL_STATE,
  RPC_CHANNELS.projectSkills.SUBMIT_LOCAL_COPY,
  RPC_CHANNELS.projectSkills.DISCARD_LOCAL_CHANGES,
  RPC_CHANNELS.projectSkills.LIST_VERSIONS,
  RPC_CHANNELS.projectSkills.ROLLBACK_VERSION,
  RPC_CHANNELS.projectSkills.LIST_PROPOSALS,
  RPC_CHANNELS.projectSkills.GET_PROPOSAL_FILES,
  RPC_CHANNELS.projectSkills.DECIDE_PROPOSAL,
  RPC_CHANNELS.projectSkills.COPY_SPACE_SKILL,
] as const

export function registerProjectSkillsHandlers(
  server: RpcServer,
  deps: HandlerDeps<ISessionManager>,
): void {
  server.handle(RPC_CHANNELS.projectSkills.LIST, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillListIpcInputSchema, rawInput)
    return pskillList(deps, ctx, input)
  })

  // POO-306 D2: the composer's callable-skill directory.
  server.handle(RPC_CHANNELS.projectSkills.LIST_CALLABLE, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillListCallableIpcInputSchema, rawInput)
    return pskillListCallableSkills(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.GET_SOURCE, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillGetSourceIpcInputSchema, rawInput)
    return pskillGetSource(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.GET_FILES, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillGetFilesIpcInputSchema, rawInput)
    return pskillGetFiles(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.CREATE, async (ctx: RequestContext, rawInput: unknown) => {
    // POO-331 S6: the payload is a UNION — the page's inline/archive create
    // (`{ scope, input: CreateProjectSkillInput }`) or the chat draft branch
    // (`{ scope, draftId, input: { slug, name? } }`). Same channel, no new one.
    const input = parsePskillInput(ProjectSkillCreateIpcInputUnionSchema, rawInput)
    return pskillCreate(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.UPDATE, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillUpdateIpcInputSchema, rawInput)
    return pskillUpdate(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.DELETE, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillDeleteIpcInputSchema, rawInput)
    return pskillDelete(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.SET_ENABLEMENT, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillSetEnablementIpcInputSchema, rawInput)
    return pskillSetEnablement(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.EXPORT, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillExportIpcInputSchema, rawInput)
    return pskillExport(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.EXPORT_ALL, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillExportAllIpcInputSchema, rawInput)
    return pskillExportAll(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.IMPORT_FROM_LOCAL, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillImportFromLocalIpcInputSchema, rawInput)
    return pskillImportFromLocal(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.LIST_PERSONAL_SKILLS, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillListPersonalSkillsIpcInputSchema, rawInput)
    return pskillListPersonalSkills(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.IMPORT_FROM_PERSONAL_SKILLS, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillImportFromPersonalIpcInputSchema, rawInput)
    return pskillImportFromPersonalSkills(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.GET_LOCAL_STATE, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillListIpcInputSchema, rawInput)
    return pskillGetLocalState(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.SUBMIT_LOCAL_COPY, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillSubmitLocalCopyIpcInputSchema, rawInput)
    return pskillSubmitLocalCopy(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.DISCARD_LOCAL_CHANGES, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillTargetIpcInputSchema, rawInput)
    return pskillDiscardLocalChanges(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.LIST_VERSIONS, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillTargetIpcInputSchema, rawInput)
    return pskillListVersions(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.ROLLBACK_VERSION, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillRollbackIpcInputSchema, rawInput)
    return pskillRollbackVersion(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.LIST_PROPOSALS, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillListIpcInputSchema, rawInput)
    return pskillListProposals(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.GET_PROPOSAL_FILES, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillProposalTargetIpcInputSchema, rawInput)
    return pskillGetProposalFiles(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.DECIDE_PROPOSAL, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillDecideProposalIpcInputSchema, rawInput)
    return pskillDecideProposal(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectSkills.COPY_SPACE_SKILL, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillCopySpaceSkillIpcInputSchema, rawInput)
    return pskillCopySpaceSkillToProject(deps, ctx, input)
  })
}
