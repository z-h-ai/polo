import {
  RPC_CHANNELS,
  ProjectPromptCreateIpcInputSchema,
  ProjectPromptDecideProposalIpcInputSchema,
  ProjectPromptDeleteIpcInputSchema,
  ProjectPromptListIpcInputSchema,
  ProjectPromptSubmitProposalIpcInputSchema,
  ProjectPromptUpdateIpcInputSchema,
} from '@polo-ai/shared/protocol'
import type { RequestContext, RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import type { ISessionManager } from '../session-manager-interface'
import {
  parsePpromptInput,
  ppromptCreate,
  ppromptDecideProposal,
  ppromptDelete,
  ppromptList,
  ppromptListProposals,
  ppromptSubmitProposal,
  ppromptUpdate,
} from '../../project-prompts/service'

/**
 * POO-305 project-prompts RPC handlers.
 *
 * Every channel is LOCAL_ONLY and gated by the committed ProductSpace
 * (enterprise or personal) + project scope in `project-prompts/service.ts`;
 * only the three proposal channels keep their local personal-space refusal.
 * All admin calls execute inside this process via AdminClient — the renderer
 * never holds credentials. DRAFT_PROPOSED is a push-only event (the tool's
 * draft emission) and has no server.handle here, exactly like pskill's.
 */
export const PROJECT_PROMPTS_HANDLED_CHANNELS = [
  RPC_CHANNELS.projectPrompts.LIST,
  RPC_CHANNELS.projectPrompts.CREATE,
  RPC_CHANNELS.projectPrompts.UPDATE,
  RPC_CHANNELS.projectPrompts.DELETE,
  RPC_CHANNELS.projectPrompts.SUBMIT_PROPOSAL,
  RPC_CHANNELS.projectPrompts.LIST_PROPOSALS,
  RPC_CHANNELS.projectPrompts.DECIDE_PROPOSAL,
] as const

export function registerProjectPromptsHandlers(
  server: RpcServer,
  deps: HandlerDeps<ISessionManager>,
): void {
  server.handle(RPC_CHANNELS.projectPrompts.LIST, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePpromptInput(ProjectPromptListIpcInputSchema, rawInput)
    return ppromptList(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectPrompts.CREATE, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePpromptInput(ProjectPromptCreateIpcInputSchema, rawInput)
    return ppromptCreate(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectPrompts.UPDATE, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePpromptInput(ProjectPromptUpdateIpcInputSchema, rawInput)
    return ppromptUpdate(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectPrompts.DELETE, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePpromptInput(ProjectPromptDeleteIpcInputSchema, rawInput)
    return ppromptDelete(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectPrompts.SUBMIT_PROPOSAL, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePpromptInput(ProjectPromptSubmitProposalIpcInputSchema, rawInput)
    return ppromptSubmitProposal(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectPrompts.LIST_PROPOSALS, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePpromptInput(ProjectPromptListIpcInputSchema, rawInput)
    return ppromptListProposals(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectPrompts.DECIDE_PROPOSAL, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parsePpromptInput(ProjectPromptDecideProposalIpcInputSchema, rawInput)
    return ppromptDecideProposal(deps, ctx, input)
  })
}
