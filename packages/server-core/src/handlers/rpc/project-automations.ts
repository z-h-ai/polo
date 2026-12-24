import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import {
  ProjectAutomationClaimRunIpcInputSchema,
  ProjectAutomationCreateIpcInputSchema,
  ProjectAutomationListIpcInputSchema,
  ProjectAutomationRunNowIpcInputSchema,
  ProjectAutomationUpdateIpcInputSchema,
} from '@polo-ai/shared/protocol'
import { AdminError } from '@polo-ai/shared/admin'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import {
  ProjectAutomationsAdminUnavailableError,
  projectAutomationsErrorCodeOf,
  resolveProjectAutomationsAdmin,
} from '../../project-automations/admin-client'

/**
 * POO-496 project-automations RPC handlers (plan D7) — the five new
 * `automations:*` channels backed by the server-side admin adapter. All
 * channels stay LOCAL_ONLY (renderer → this process → AdminClient); the
 * renderer never holds credentials and the storage is server-side (plan D1).
 */

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.automations.CREATE,
  RPC_CHANNELS.automations.UPDATE,
  RPC_CHANNELS.automations.LIST_PROJECT,
  RPC_CHANNELS.automations.CLAIM_RUN,
  RPC_CHANNELS.automations.RUN_NOW,
] as const

function pautoError(code: string, message?: string): Error {
  return Object.assign(new Error(message ?? code), { code })
}

function parsePautoInput<T>(
  schema: { safeParse(input: unknown): { success: boolean; data?: T } },
  raw: unknown,
): T {
  const result = schema.safeParse(raw)
  if (!result.success || result.data === undefined) {
    throw pautoError('pauto_validation_error', 'Invalid project automations request payload')
  }
  return result.data
}

function mapAdminFailure(error: unknown): Error {
  if (error instanceof ProjectAutomationsAdminUnavailableError) {
    return pautoError(error.code)
  }
  const code = projectAutomationsErrorCodeOf(error)
  if (code) return pautoError(code, error instanceof Error ? error.message : code)
  if (error instanceof AdminError && error.status === 401) {
    return pautoError('pauto_signin_required')
  }
  return pautoError('pauto_service_unavailable', error instanceof Error ? error.message : undefined)
}

export function registerProjectAutomationsHandlers(server: RpcServer, deps: HandlerDeps): void {
  const log = deps.platform.logger
  const admin = () => resolveProjectAutomationsAdmin()

  server.handle(RPC_CHANNELS.automations.CREATE, async (_ctx, rawInput: unknown) => {
    const payload = parsePautoInput(ProjectAutomationCreateIpcInputSchema, rawInput)
    log.info(`PAUTO_CREATE: creating automation in project ${payload.projectId}`)
    try {
      return await admin().createProjectAutomation(payload.projectId, payload.input)
    } catch (error) {
      log.error(`PAUTO_CREATE: failed for project ${payload.projectId}:`, error)
      throw mapAdminFailure(error)
    }
  })

  server.handle(RPC_CHANNELS.automations.UPDATE, async (_ctx, rawInput: unknown) => {
    const payload = parsePautoInput(ProjectAutomationUpdateIpcInputSchema, rawInput)
    log.info(`PAUTO_UPDATE: updating automation ${payload.automationId} in project ${payload.projectId}`)
    try {
      return await admin().updateProjectAutomation(payload.projectId, payload.automationId, payload.input)
    } catch (error) {
      log.error(`PAUTO_UPDATE: failed for automation ${payload.automationId}:`, error)
      throw mapAdminFailure(error)
    }
  })

  server.handle(RPC_CHANNELS.automations.LIST_PROJECT, async (_ctx, rawInput: unknown) => {
    const payload = parsePautoInput(ProjectAutomationListIpcInputSchema, rawInput)
    try {
      return await admin().listProjectAutomations(payload.projectId)
    } catch (error) {
      log.error(`PAUTO_LIST_PROJECT: failed for project ${payload.projectId}:`, error)
      throw mapAdminFailure(error)
    }
  })

  server.handle(RPC_CHANNELS.automations.CLAIM_RUN, async (_ctx, rawInput: unknown) => {
    const payload = parsePautoInput(ProjectAutomationClaimRunIpcInputSchema, rawInput)
    log.info(`PAUTO_CLAIM_RUN: claiming run of ${payload.automationId} at ${payload.input.scheduledTs}`)
    try {
      return await admin().claimProjectAutomationRun(payload.projectId, payload.automationId, payload.input)
    } catch (error) {
      log.error(`PAUTO_CLAIM_RUN: failed for automation ${payload.automationId}:`, error)
      throw mapAdminFailure(error)
    }
  })

  server.handle(RPC_CHANNELS.automations.RUN_NOW, async (_ctx, rawInput: unknown) => {
    const payload = parsePautoInput(ProjectAutomationRunNowIpcInputSchema, rawInput)
    // POO-496 batch 1 placeholder: the actual engine execution (a project
    // session via SessionManager.executePromptAutomation, plus the D3 claim
    // and the run-record writeback) lands with the next batch. Until then
    // this channel only validates the payload and acknowledges the intent —
    // no admin call, no session creation.
    log.info(`PAUTO_RUN_NOW: acknowledged immediate run for ${payload.automationId} (engine wiring lands next batch)`)
    return { accepted: true }
  })
}
