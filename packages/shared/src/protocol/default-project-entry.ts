import { z } from 'zod'
import {
  PmAccountIdSchema,
  PmOrganizationScopeSchema,
  PmProductSpaceIdSchema,
  PmProjectIdSchema,
  ProjectSummarySchema,
} from './project-members'
import { PROJECT_NAME_MAX_CHARS } from '../admin/project-contract'

/**
 * Default-project entry (POO-240) wire contracts — the two channels the
 * FIRST-ENTRY flow rides:
 *
 * - `pm:ensureDefaultProject` (LOCAL_ONLY): one MAIN-process command that
 *   reads the device-local marker, reads the project list, decides
 *   (P1) create vs observe, settles the marker and writes the diag event
 *   (P2/P4/P7). The renderer passes only the scope and the display name —
 *   purpose/instructions are never carried, and identity is re-proved by the
 *   service like every other pm command.
 * - `sessions:migratePersonalHistory` (REMOTE_ELIGIBLE): the personal-side
 *   history migration the entry flow chains after an `observed`/`created`
 *   settle (P9). The channel contract and its routing classification land
 *   with the enterprise-side unit; the handler itself arrives with the
 *   personal-side unit (U4).
 */

/**
 * TEMPORARY ensure scope (POO-240 P2): the existing committed-organization
 * scope unioned with a strict local personal scope, so the input contract
 * already covers both space kinds. re-pin ① replaces this union with the A1
 * R2 scope union from `project-members.ts` (upstream-expected).
 */
export const PmEnsureDefaultProjectScopeSchema = z.union([
  PmOrganizationScopeSchema,
  z.object({
    accountId: PmAccountIdSchema,
    productSpaceId: PmProductSpaceIdSchema,
  }).strict(),
])
export type PmEnsureDefaultProjectScopeInput = z.output<typeof PmEnsureDefaultProjectScopeSchema>

/** pm:ensureDefaultProject input — the display name is renderer-supplied
 * (the UI language's `defaultProject.name`, resolved inside a function, never
 * at module top level), trimmed non-blank and within the shared project name
 * bound; the main process re-validates by parsing this schema. */
export const PmEnsureDefaultProjectInputSchema = z.object({
  scope: PmEnsureDefaultProjectScopeSchema,
  name: z.string().trim().min(1).max(PROJECT_NAME_MAX_CHARS),
}).strict()
export type PmEnsureDefaultProjectInput = z.output<typeof PmEnsureDefaultProjectInputSchema>

/** pm:ensureDefaultProject result (P2). `none` covers both settle reasons;
 * `created` carries the fresh project; `aborted` carries why nothing happened
 * (marker unwritten, nothing opened). */
export const PmEnsureDefaultProjectResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('none'),
    reason: z.enum(['marked', 'observed']),
    targetProjectId: z.string().nullable(),
  }).strict(),
  z.object({
    outcome: z.literal('created'),
    project: ProjectSummarySchema,
    targetProjectId: z.string(),
  }).strict(),
  z.object({
    outcome: z.literal('aborted'),
    reason: z.enum(['list-failed', 'create-failed', 'read-only', 'unsupported']),
    errorCode: z.string().optional(),
  }).strict(),
])
export type PmEnsureDefaultProjectResult = z.output<typeof PmEnsureDefaultProjectResultSchema>

/** sessions:migratePersonalHistory input (P9): the account's personal space
 * and the migration target project (the marker's `defaultProjectId`). */
export const SessionsMigratePersonalHistoryInputSchema = z.object({
  accountId: PmAccountIdSchema,
  productSpaceId: PmProductSpaceIdSchema,
  projectId: PmProjectIdSchema,
}).strict()
export type SessionsMigratePersonalHistoryInput = z.output<typeof SessionsMigratePersonalHistoryInputSchema>

/** sessions:migratePersonalHistory result (P9): never throws to the renderer —
 * a whole-call failure answers `ok: false` with a `reason`. */
export const SessionsMigratePersonalHistoryResultSchema = z.object({
  ok: z.boolean(),
  migrated: z.number().int().min(0),
  skipped: z.number().int().min(0),
  busy: z.number().int().min(0),
  conflicts: z.number().int().min(0),
  reason: z.string().max(256).optional(),
}).strict()
export type SessionsMigratePersonalHistoryResult = z.output<typeof SessionsMigratePersonalHistoryResultSchema>
