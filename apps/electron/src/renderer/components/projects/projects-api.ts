import type {
  PersonalProjectSummary,
  PmCreateProjectInput,
  PmCreateProjectInputR2,
  PmOrganizationScopeInput,
  PmPersonalScopeInput,
  PmUpdateProjectInput,
  PmUpdateProjectInputR2,
  ProjectSummaryWithOptionalPolicy,
} from '@polo-ai/shared/protocol'
import { classifyProjectFailure } from '@polo-ai/shared/admin/failure-class'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import { projectFailureMessageKey } from '../project-context/project-failure-copy'
import type { LightweightProjectInput } from './projects-bus'

/**
 * POO-205 shared error presentation for the pm:* project channels
 * (`prj_*` wire codes + the `pm_*` local boundary codes). One mapping so the
 * create dialog, the project settings view and the member management surfaces
 * classify identically — never a raw code on screen.
 *
 * POO-383 U5: a THIN wrapper — the business-rule keys first (键与文案保留
 * 不动: name conflict / personal unavailability / not-in-organization /
 * last owner / scope / not-found), then the shared failure classifier's
 * class copy (`projectMembers.failure.*`). The code itself never renders.
 */

/** Stable i18n key for a pm project-channel failure. */
export function projectActionErrorKey(code: string | null): string {
  switch (code) {
    case 'prj_forbidden':
    case 'forbidden':
      return 'poo205.projects.error.forbidden'
    case 'prj_name_conflict':
      // POO-269 U7a: a personal create can collide with the account's own
      // project names — the named conflict copy, not the generic one.
      return 'poo205.projects.error.nameConflict'
    case 'prj_not_found':
    case 'not_found':
      return 'projectMembers.error.notFound'
    case 'prj_member_not_in_organization':
      return 'poo205.members.notInOrganization'
    case 'prj_last_owner':
      return 'poo205.members.lastOwner'
    case 'prj_space_mismatch':
    case 'pm_scope_changed':
      return 'projectMembers.error.scopeChanged'
    case 'pm_unavailable_in_personal':
      return 'projectMembers.error.spaceRequired'
    case 'pm_personal_projects_unsupported':
      // POO-269 U7a: the connected background does not serve personal
      // projects yet (D8's verdict codes) — the named unavailable copy.
      return 'poo205.projects.error.personalUnsupported'
  }
  return projectFailureMessageKey('pm', classifyProjectFailure({}, 'pm', code).class)
    ?? 'poo205.projects.error.generic'
}

/**
 * POO-269 U7a/D18 — whether a `pm:listProjects` failure means the connected
 * background does not serve PERSONAL projects (the D8 verdict: the live
 * adapter's gate, an old workspace server without the personal scope, or a
 * client without the R2 contract). The surfaces use this to pick the
 * 「个人项目暂时不可用」 face over the generic failure one — never to retry
 * (the verdict is per-call, not a transient state).
 */
export function isPersonalProjectsUnsupportedError(code: string | null): boolean {
  return code === 'pm_personal_projects_unsupported'
    || code === 'contract_version_unsupported'
    || code === 'pm_unavailable_in_personal'
}

/** Read + classify in one call (the context-bridge marker discipline). */
export function projectActionErrorKeyOf(error: unknown): string {
  return projectActionErrorKey(readRpcErrorCode(error))
}

/** The members-panel mutation map (C10): a `prj_forbidden` WRITE inside the
 * panel is the R11 role-tier verdict (only an owner may grant/change/remove
 * an owner — admin wire A1), presented with the panel's own "no permission"
 * copy instead of the generic project-operation one the create/settings
 * surfaces use. Everything else classifies identically. */
export function memberActionErrorKey(code: string | null): string {
  if (code === 'prj_forbidden' || code === 'forbidden') {
    return 'projectMembers.error.forbiddenAction'
  }
  return projectActionErrorKey(code)
}

/** The committed-organization scope envelope every pm project command needs. */
export function organizationScope(accountId: string, productSpaceId: string, organizationEnterpriseId: string): PmOrganizationScopeInput {
  return { accountId, productSpaceId, organizationEnterpriseId }
}

/** POO-269 U7a: the committed-PERSONAL scope (POL-309) — the account IS the
 * organization; there is no enterprise id to name. */
export function personalScope(accountId: string, productSpaceId: string): PmPersonalScopeInput {
  return { accountId, productSpaceId }
}

/** Either committed scope a pm project command may address. The wire schemas
 * are `.strict()`, so the personal member must NEVER carry an
 * `organizationEnterpriseId` key — the builders below construct each branch
 * explicitly (never a blind spread of the union). */
export type PmProjectCommandScope = PmOrganizationScopeInput | PmPersonalScopeInput

/** A wire project row of either shape (POO-269 U7a): the r1/r3 enterprise
 * summary (POL-379: `fileEditPolicy` present on an r3 answer, absent on an
 * old backend's r1) or the r2 personal summary. */
export type WireProjectSummary = ProjectSummaryWithOptionalPolicy | PersonalProjectSummary

/**
 * POO-269 D11 — the ONE normalization a wire project row passes through on
 * its way into renderer state (home directory rows, the session's project
 * tab entry, the create dialog's auto-entry). An enterprise row keeps its
 * organization identity; a personal row has none — `organizationEnterpriseId`
 * reads back `undefined` (never an empty string, and the key is not written
 * at all), while `organizationProductSpaceId` is the committed space the
 * list was read for, personal or enterprise alike.
 */
export function toLightweightProjectInput(project: WireProjectSummary, productSpaceId: string): LightweightProjectInput {
  return {
    id: project.id,
    organizationProductSpaceId: productSpaceId,
    name: project.name,
    ...(project.purpose ? { purpose: project.purpose } : {}),
    ...(project.instructions ? { instructions: project.instructions } : {}),
    ...('organizationEnterpriseId' in project && project.organizationEnterpriseId
      ? { organizationEnterpriseId: project.organizationEnterpriseId }
      : {}),
    // POL-379 (POO-358): an r3 answer carries the project's file edit
    // policy; an r1 answer (old backend) has no key — normalized to `null`
    // so consumers read one honest "unknown" value instead of `undefined`
    // ambiguity with the personal rows (which never carry the key at all).
    ...('fileEditPolicy' in project
      ? { fileEditPolicy: project.fileEditPolicy ?? null }
      : {}),
    // POO-537 (POL-397 r4): the archive stamp travels with the row so a
    // tab opened from it wears the 「已归档」 badge (HOME5-A-05). Tolerant
    // read: r1/r3 rows carry no key = unarchived; an r4 row's null is
    // normalized to absent (未归档) at this boundary.
    ...('archivedAt' in project && typeof project.archivedAt === 'string'
      ? { archivedAt: project.archivedAt }
      : {}),
    myRole: project.myRole,
  }
}

/** pm:createProject — lightweight create in the committed space (R2 union:
 * the organization scope answers r1, the personal scope answers r2). The
 * personal branch carries NO organizationEnterpriseId key — the schema is
 * strict and even an explicit `undefined` own property would be rejected. */
export function createProjectInput(scope: PmProjectCommandScope, command: { name: string; purpose?: string; instructions?: string }): PmCreateProjectInputR2 {
  const createCommand = {
    name: command.name,
    ...(command.purpose && command.purpose.length > 0 ? { purpose: command.purpose } : {}),
    // POO-269 D15: the personal create may carry instructions — only a
    // non-empty value travels (optional in the create contract; the
    // enterprise dialog never fills it).
    ...(command.instructions && command.instructions.length > 0 ? { instructions: command.instructions } : {}),
  }
  if ('organizationEnterpriseId' in scope) {
    return {
      accountId: scope.accountId,
      productSpaceId: scope.productSpaceId,
      organizationEnterpriseId: scope.organizationEnterpriseId,
      command: createCommand,
    }
  }
  return {
    accountId: scope.accountId,
    productSpaceId: scope.productSpaceId,
    command: createCommand,
  }
}

/** pm:updateProject — PATCH semantics on name/purpose/instructions, over
 * either committed scope (R2 union). Same strict-scope discipline as
 * createProjectInput: the personal branch writes no enterprise id. */
export function updateProjectInput(scope: PmProjectCommandScope, projectId: string, command: PmUpdateProjectInput['command']): PmUpdateProjectInputR2 {
  if ('organizationEnterpriseId' in scope) {
    return {
      accountId: scope.accountId,
      productSpaceId: scope.productSpaceId,
      organizationEnterpriseId: scope.organizationEnterpriseId,
      projectId,
      command,
    }
  }
  return {
    accountId: scope.accountId,
    productSpaceId: scope.productSpaceId,
    projectId,
    command,
  }
}
