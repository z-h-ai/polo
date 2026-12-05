import { z } from 'zod'
import {
  PmAccountIdSchema,
  PmListProjectsInputR2Schema,
  PmProductSpaceIdSchema,
  PmProjectIdSchema,
  ProjectSummarySchema,
} from './project-members'
import type { PmListProjectsInputR2 } from './project-members'
import { PersonalProjectSummarySchema, PROJECT_NAME_MAX_CHARS } from '../admin/project-contract'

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
 * The ensure scope (POO-240 P2, re-pin ①): A1's R2 scope union (POL-309)
 * shared with pm:listProjects — the committed-organization scope unioned with
 * the strict personal scope, discriminated by `organizationEnterpriseId`.
 * No local shape is kept: this alias IS `PmListProjectsInputR2Schema`.
 */
export const PmEnsureDefaultProjectScopeSchema = PmListProjectsInputR2Schema
export type PmEnsureDefaultProjectScopeInput = PmListProjectsInputR2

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
 * (marker unwritten, nothing opened).
 *
 * POO-240 U4a (R4): a `none` result also names the ORIGIN of its settled
 * entry — `observed` when the run observed the list itself, or the marker's
 * own origin (`created` | `observed`) when a settled marker short-circuited
 * the run. P11's one-shot "you already have projects" notice needs it: a
 * marker that was settled by a CREATE must not read as "you already had
 * projects". `created` results are their own origin; `aborted` settles
 * nothing and carries none.
 *
 * POO-240 U4a: a `created` result's `project` is the summary DTO of the space
 * the run ran in — the r1 enterprise summary (with `organizationEnterpriseId`
 * / `organizationProductSpaceId`) OR the r2 personal summary (no organization
 * fields, `myRole` literal owner), discriminated by
 * `'organizationEnterpriseId' in project`. The personal branch returns the
 * personal DTO verbatim; the enterprise branch is unchanged. */
export const PmEnsureDefaultProjectResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('none'),
    reason: z.enum(['marked', 'observed']),
    targetProjectId: z.string().nullable(),
    origin: z.enum(['created', 'observed']),
  }).strict(),
  z.object({
    outcome: z.literal('created'),
    project: z.union([ProjectSummarySchema, PersonalProjectSummarySchema]),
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
