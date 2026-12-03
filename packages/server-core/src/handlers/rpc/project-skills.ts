import {
  RPC_CHANNELS,
  ProjectSkillCreateIpcInputSchema,
  ProjectSkillDeleteIpcInputSchema,
  ProjectSkillExportAllIpcInputSchema,
  ProjectSkillExportIpcInputSchema,
  ProjectSkillGetFilesIpcInputSchema,
  ProjectSkillGetSourceIpcInputSchema,
  ProjectSkillImportFromLocalIpcInputSchema,
  ProjectSkillImportFromPersonalIpcInputSchema,
  ProjectSkillListIpcInputSchema,
  ProjectSkillListPersonalSkillsIpcInputSchema,
  ProjectSkillSetEnablementIpcInputSchema,
  ProjectSkillUpdateIpcInputSchema,
} from '@polo-ai/shared/protocol'
import type { RequestContext, RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import type { ISessionManager } from '../session-manager-interface'
import {
  parsePskillInput,
  pskillCreate,
  pskillDelete,
  pskillExport,
  pskillExportAll,
  pskillGetFiles,
  pskillGetSource,
  pskillImportFromLocal,
  pskillImportFromPersonalSkills,
  pskillList,
  pskillListPersonalSkills,
  pskillSetEnablement,
  pskillUpdate,
} from '../../project-skills/service'

/**
 * POO-253 project-skills RPC handlers.
 *
 * Every channel is LOCAL_ONLY and gated by the committed enterprise
 * ProductSpace + project scope in `project-skills/service.ts`. All admin calls
 * execute inside this process via AdminClient — the renderer never holds
 * credentials.
 */
export const PROJECT_SKILLS_HANDLED_CHANNELS = [
  RPC_CHANNELS.projectSkills.LIST,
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
] as const

export function registerProjectSkillsHandlers(
  server: RpcServer,
  deps: HandlerDeps<ISessionManager>,
): void {
  server.handle(RPC_CHANNELS.projectSkills.LIST, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePskillInput(ProjectSkillListIpcInputSchema, rawInput)
    return pskillList(deps, ctx, input)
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
    const input = parsePskillInput(ProjectSkillCreateIpcInputSchema, rawInput)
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
}
