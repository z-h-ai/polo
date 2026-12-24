import { z } from 'zod'
import {
  ClaimAutomationRunInputSchema,
  CreateProjectAutomationInputSchema,
  ListAutomationRunRecordsQuerySchema,
  UpdateProjectAutomationInputSchema,
} from '../admin/project-automations-contract'

/**
 * POO-496 project automations（自动任务）wire contracts — the client side.
 *
 * Re-exports the generated admin contract (`../admin/project-automations-contract.ts`)
 * and adds only what the LOCAL_ONLY Electron/RPC boundary needs: the
 * `automations:create / update / runNow / listProject / claimRun` channel
 * payload schemas (plan D7). All storage is server-side (plan D1); the
 * server-core handlers resolve the admin Bearer via the admin adapter and the
 * renderer never holds credentials.
 */
export * from '../admin/project-automations-contract'

// POO-496: the LOCAL wire codes live in the zod-free leaf
// `./project-automations-codes.ts` so the transport whitelist and the
// Electron preload graph can import them without evaluating this module's
// schema chain. Re-exported here — the public surface and the module instance
// of each constant are unchanged (same posture as project-skills.ts).
export { PROJECT_AUTOMATIONS_LOCAL_ERROR_CODES, type ProjectAutomationsLocalErrorCode } from './project-automations-codes'

/**
 * Project id on the LOCAL boundary. The generated contract bounds projectId
 * only by length (≤40, enterprise `prj_…` and POL-309 personal projects both
 * ride it), so the boundary does the same instead of inventing a pattern.
 */
const projectIdSchema = z.string().trim().min(1).max(40)

const automationIdSchema = z.string().min(1).max(128)

/** automations:listProject — every automation in the project (visible to members, executable only by creators, plan D2). */
export const ProjectAutomationListIpcInputSchema = z.object({
  projectId: projectIdSchema,
}).strict()
export type ProjectAutomationListIpcInput = z.output<typeof ProjectAutomationListIpcInputSchema>

/** automations:create — definition is validated by the contract schema before it reaches the wire. */
export const ProjectAutomationCreateIpcInputSchema = z.object({
  projectId: projectIdSchema,
  input: CreateProjectAutomationInputSchema,
}).strict()
export type ProjectAutomationCreateIpcInput = z.output<typeof ProjectAutomationCreateIpcInputSchema>

/** automations:update — partial update; kind switches must carry the matching payload (contract rule). */
export const ProjectAutomationUpdateIpcInputSchema = z.object({
  projectId: projectIdSchema,
  automationId: automationIdSchema,
  input: UpdateProjectAutomationInputSchema,
}).strict()
export type ProjectAutomationUpdateIpcInput = z.output<typeof ProjectAutomationUpdateIpcInputSchema>

/** automations:claimRun — plan D3 run lock: device + scheduled occurrence timestamp. */
export const ProjectAutomationClaimRunIpcInputSchema = z.object({
  projectId: projectIdSchema,
  automationId: automationIdSchema,
  input: ClaimAutomationRunInputSchema,
}).strict()
export type ProjectAutomationClaimRunIpcInput = z.output<typeof ProjectAutomationClaimRunIpcInputSchema>

/**
 * automations:runNow — mark an immediate run for this automation. PA-CORE
 * batch 1 accepts and acknowledges; the actual engine execution (a project
 * session via executePromptAutomation) lands with the next batch — the
 * handler answers `{ accepted: true }` until then.
 */
export const ProjectAutomationRunNowIpcInputSchema = z.object({
  projectId: projectIdSchema,
  automationId: automationIdSchema,
}).strict()
export type ProjectAutomationRunNowIpcInput = z.output<typeof ProjectAutomationRunNowIpcInputSchema>

/**
 * automations:listRecords — POO-497 PA-UI (W5-a) full run-record view. The
 * query rides the generated contract's `ListAutomationRunRecordsQuerySchema`
 * (keyset cursor `beforeTs`, capped `limit`) unchanged, so the admin endpoint
 * stays the single authority for paging semantics.
 */
export const ProjectAutomationListRecordsIpcInputSchema = z.object({
  projectId: projectIdSchema,
  automationId: automationIdSchema,
  query: ListAutomationRunRecordsQuerySchema.optional(),
}).strict()
export type ProjectAutomationListRecordsIpcInput = z.output<typeof ProjectAutomationListRecordsIpcInputSchema>
