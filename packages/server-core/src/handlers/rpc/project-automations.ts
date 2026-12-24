import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import {
  ProjectAutomationClaimRunIpcInputSchema,
  ProjectAutomationCreateIpcInputSchema,
  ProjectAutomationListIpcInputSchema,
  ProjectAutomationListRecordsIpcInputSchema,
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
  // POO-497 PA-UI (W5-a): the run-record list's paged read — a straight
  // forward of the admin GET /automations/:automationId/records endpoint.
  RPC_CHANNELS.automations.LIST_RECORDS,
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

  /** POO-503 (审查 M4a): after a successful editor write, pull the definition
   * into the scheduler's cache NOW — the trigger path is edge-triggered, so a
   * create/update that only lands on the server would sit invisible until the
   * 60 s refresh cycle (or forever, for a label/status transition that fires
   * inside the cold window). Failures are logged and swallowed: the write
   * already succeeded and the periodic refresh is the safety net. */
  const refreshSchedulerDefinitions = async (): Promise<void> => {
    try {
      // Narrow face of the scheduler (same seam RUN_NOW delegates through).
      const scheduler = deps.sessionManager.getProjectAutomationScheduler?.() as
        | { refreshDefinitions(): Promise<void> }
        | undefined
        | null
      await scheduler?.refreshDefinitions()
    } catch (error) {
      log.warn('PAUTO_REFRESH: scheduler definition refresh failed:', error)
    }
  }

  server.handle(RPC_CHANNELS.automations.CREATE, async (_ctx, rawInput: unknown) => {
    const payload = parsePautoInput(ProjectAutomationCreateIpcInputSchema, rawInput)
    log.info(`PAUTO_CREATE: creating automation in project ${payload.projectId}`)
    try {
      const response = await admin().createProjectAutomation(payload.projectId, payload.input)
      await refreshSchedulerDefinitions()
      return response
    } catch (error) {
      log.error(`PAUTO_CREATE: failed for project ${payload.projectId}:`, error)
      throw mapAdminFailure(error)
    }
  })

  server.handle(RPC_CHANNELS.automations.UPDATE, async (_ctx, rawInput: unknown) => {
    const payload = parsePautoInput(ProjectAutomationUpdateIpcInputSchema, rawInput)
    log.info(`PAUTO_UPDATE: updating automation ${payload.automationId} in project ${payload.projectId}`)
    try {
      const response = await admin().updateProjectAutomation(payload.projectId, payload.automationId, payload.input)
      await refreshSchedulerDefinitions()
      return response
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

  server.handle(RPC_CHANNELS.automations.LIST_RECORDS, async (_ctx, rawInput: unknown) => {
    const payload = parsePautoInput(ProjectAutomationListRecordsIpcInputSchema, rawInput)
    try {
      return await admin().listProjectAutomationRecords(payload.projectId, payload.automationId, payload.query)
    } catch (error) {
      log.error(`PAUTO_LIST_RECORDS: failed for automation ${payload.automationId} in project ${payload.projectId}:`, error)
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
    // POO-496 batch 2: delegate to the project automation scheduler — it
    // claims the occurrence (D3), executes the run in a project session and
    // writes the record back on turn settlement (D6). The RPC resolves when
    // the run session EXISTS (the turn keeps streaming after that).
    const scheduler = deps.sessionManager.getProjectAutomationScheduler?.() ?? null
    if (!scheduler) {
      throw pautoError('pauto_service_unavailable', 'Project automation scheduler is not available')
    }
    const outcome = await (scheduler as {
      runNow(automationId: string): Promise<{ accepted: boolean; sessionId?: string; reason?: string }>
    }).runNow(payload.automationId)
    log.info(`PAUTO_RUN_NOW: immediate run for ${payload.automationId} → ${outcome.accepted ? `session ${outcome.sessionId ?? 'pending'}` : `rejected: ${outcome.reason ?? 'unknown'}`}`)
    if (!outcome.accepted) {
      return { accepted: false, reason: outcome.reason ?? '任务未能启动' }
    }
    return { accepted: true, sessionId: outcome.sessionId }
  })
}
