import type {
  PersonalProjectSummary,
  PmCreateProjectInput,
  PmOrganizationScopeInput,
  PmUpdateProjectInput,
  ProjectSummary,
} from '@polo-ai/shared/protocol'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import type { LightweightProjectInput } from './projects-bus'

/**
 * POO-205 shared error presentation for the pm:* project channels
 * (`prj_*` wire codes + the `pm_*` local boundary codes). One mapping so the
 * create dialog, the project settings view and the member management surfaces
 * classify identically — never a raw code on screen.
 */

/** Stable i18n key for a pm project-channel failure. */
export function projectActionErrorKey(code: string | null): string {
  switch (code) {
    case 'prj_forbidden':
    case 'forbidden':
      return 'poo205.projects.error.forbidden'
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
    case 'pm_signin_required':
    case 'unauthorized':
    case 'token_revoked':
    case 'account_disabled':
    case 'prj_signin_required':
      return 'projectMembers.error.signinRequired'
    case 'prj_validation_error':
    case 'validation_error':
    case 'pm_service_unavailable':
    case 'prj_service_unavailable':
    default:
      return 'poo205.projects.error.generic'
  }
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

/** A wire project row of either shape (POO-269 U7a): the r1 enterprise
 * summary or the r2 personal summary. */
export type WireProjectSummary = ProjectSummary | PersonalProjectSummary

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
    myRole: project.myRole,
  }
}

/** pm:createProject — lightweight create inside the committed organization. */
export function createProjectInput(scope: PmOrganizationScopeInput, command: { name: string; purpose?: string }): PmCreateProjectInput {
  return {
    ...scope,
    command: {
      name: command.name,
      ...(command.purpose && command.purpose.length > 0 ? { purpose: command.purpose } : {}),
    },
  }
}

/** pm:updateProject — PATCH semantics on name/purpose/instructions. */
export function updateProjectInput(scope: PmOrganizationScopeInput, projectId: string, command: PmUpdateProjectInput['command']): PmUpdateProjectInput {
  return { ...scope, projectId, command }
}
