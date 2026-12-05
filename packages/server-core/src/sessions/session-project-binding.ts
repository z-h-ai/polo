import { CodedError, SESSION_PROJECT_ERROR_MESSAGES } from '@polo-ai/shared/protocol'

/**
 * POO-205 C6: the ONE project-binding gate behind every session-creating
 * surface — chat creation, branching (after the branch inherited its source's
 * binding), agent spawn, import, automation and remote transfer.
 *
 * POO-269 D1 (gate symmetry): EVERY committed space now requires a project.
 * An enterprise session MUST carry the project binding, and — since POO-269 —
 * a personal committed space does too: the caller-supplied projectId is a
 * routing/consistency assertion, not an authorization grant — membership is
 * admin-proven where the project is resolved (project-context resolver:
 * enterprise branch and personal branch alike). C7a adds member validation
 * HERE so every creation surface is covered at once.
 *
 * Without a committed ProductSpace the gate is inert (legacy/headless
 * workspaces keep creating plain sessions — the CLI path is unchanged).
 */
export function assertSessionProjectBinding(input: {
  /** A committed ProductSpace is present (`trustedScope?.productSpaceId`). */
  hasCommittedProductSpace: boolean
  /** The committed space kind at creation time. */
  activeSpaceKind: 'personal' | 'enterprise' | null
  /** The caller-supplied (or branch-inherited) project binding. */
  projectId?: string | null
}): void {
  if (!input.hasCommittedProductSpace) return
  // kind === null: unchanged (POO-269 D1 keeps this branch as-is). A
  // committed fence NEVER lacks a kind in production (Main derives it from
  // the verified space list); the null-kind fence is the legacy/headless
  // shape the CLI path and older test harnesses ride.
  if (input.activeSpaceKind === null) return
  if (!input.projectId) {
    throw new CodedError('PROJECT_CONTEXT_REQUIRED', SESSION_PROJECT_ERROR_MESSAGES.PROJECT_CONTEXT_REQUIRED)
  }
}

/**
 * The immutable project binding a created/imported session carries.
 *
 * POO-269 D1: both committed space kinds bind sessions to projects; a
 * project-bound session lands in its project's store whether the space is
 * enterprise or personal.
 *
 * PROJECT_BINDING_REJECTED_IN_PERSONAL_SPACE is no longer raised by this
 * repo — the code slot and its i18n key stay reserved for an OLD remote
 * workspace server that still refuses personal-space project bindings.
 */
export function resolveSessionProjectBinding(input: {
  hasCommittedProductSpace: boolean
  activeSpaceKind: 'personal' | 'enterprise' | null
  projectId?: string | null
}): string | undefined {
  return input.hasCommittedProductSpace && input.activeSpaceKind !== null
    ? (input.projectId ?? undefined)
    : undefined
}
