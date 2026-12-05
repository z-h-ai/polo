/**
 * POO-205 (Spec Q2/G4), POO-269 D10: session creation rides the entered
 * project in EVERY committed space — the immutable projectId plus the
 * authoritative context snapshot the lightweight entry published (name /
 * purpose / instructions). Pure helpers extracted from App's
 * handleCreateSession so the space gate and the attachment shape are
 * unit-pinned: personal and enterprise committed spaces attach alike, while
 * an uncommitted window (null) and org sessions without an entered project
 * carry nothing (the trusted side owns the default binding).
 */
import { getActiveProjectFor, type ActiveProjectRef } from '@/components/projects/projects-bus'
import type { CreateSessionOptions } from '../../shared/types'

/** The committed space a creation entry runs in — `activeProductSpace` is
 * only set inside a committed space, so its presence IS the committed gate
 * (null windows, CLI, pre-hydration pass nothing). */
export type CreationSpaceRef = { id: string }

/** The bus-scoped active project for this creation, or null. The bus
 * scope-stamps the active project to this account + committed space, so a
 * stale read after a space/account switch answers null here. */
export function resolveCreationActiveProject(
  activeSpace: CreationSpaceRef | null | undefined,
  accountId: string | null | undefined,
): ActiveProjectRef | null {
  if (!activeSpace || !accountId) return null
  return getActiveProjectFor(accountId, activeSpace.id)
}

/** Attach the entered project's identity + context snapshot to the creation
 * options; without an active project the options pass through untouched. */
export function attachProjectToCreateOptions(
  options: CreateSessionOptions | undefined,
  activeProject: ActiveProjectRef | null,
): CreateSessionOptions | undefined {
  if (!activeProject) return options
  return {
    ...options,
    projectId: activeProject.projectId,
    projectContext: {
      name: activeProject.name,
      ...(activeProject.purpose ? { purpose: activeProject.purpose } : {}),
      ...(activeProject.instructions ? { instructions: activeProject.instructions } : {}),
    },
  }
}
