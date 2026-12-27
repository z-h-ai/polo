/**
 * POO-514 V6 — project cards: the r3 project list turned into the front
 * desk's routing candidates.
 *
 * - only projects the USER CAN SEE (the r3 list is membership-filtered
 *   upstream — this module never widens it);
 * - frontDeskExcludedProjects are filtered OUT (「不让前台看」/ ROUTE-15 —
 *   excluded projects are not routed to and not listed);
 * - each card carries the project's focus session (the conversation a plain
 *   message would continue in) when one exists.
 */
import type {
  FrontDeskFocus,
  FrontDeskProjectCard,
  FrontDeskSessionPort,
  FrontDeskSessionSummary,
  FrontDeskStateStore,
} from './types.ts'

/** The r3 list minus the excluded set (order preserved upstream). */
export function filterExcludedProjects(
  projects: readonly FrontDeskProjectCard[],
  excludedProjectIds: readonly string[],
): FrontDeskProjectCard[] {
  const excluded = new Set(excludedProjectIds)
  return projects.filter(project => !excluded.has(project.projectId))
}

/** The project's focus session (state store keyed by projectId). */
export function focusSessionOf(
  stateStore: FrontDeskStateStore,
  projectId: string,
): FrontDeskFocus | null {
  const focus = stateStore.getFocus()
  return focus && focus.projectId === projectId ? focus : null
}

/** The project's most-recent listable session (fallback focus). */
export function recentSessionOf(
  sessionPort: FrontDeskSessionPort,
  projectId: string,
): FrontDeskSessionSummary | null {
  return sessionPort.listSpaceSessions().find(session => session.projectId === projectId) ?? null
}

export interface FrontDeskProjectCandidates {
  cards: FrontDeskProjectCard[]
  /** per project: the session a "continue" would land in (focus first). */
  continueOf: Map<string, FrontDeskSessionSummary | null>
}

/**
 * Build the candidate set: the visible, non-excluded projects with their
 * continue sessions resolved.
 */
export function loadProjectCandidates(deps: {
  projects: readonly FrontDeskProjectCard[]
  excludedProjectIds: readonly string[]
  stateStore: FrontDeskStateStore
  sessionPort: FrontDeskSessionPort
}): FrontDeskProjectCandidates {
  const cards = filterExcludedProjects(deps.projects, deps.excludedProjectIds)
  const continueOf = new Map<string, FrontDeskSessionSummary | null>()
  for (const card of cards) {
    const focus = focusSessionOf(deps.stateStore, card.projectId)
    if (focus) {
      const summary = deps.sessionPort.listSpaceSessions().find(s => s.sessionId === focus.sessionId) ?? null
      continueOf.set(card.projectId, summary)
    } else {
      continueOf.set(card.projectId, recentSessionOf(deps.sessionPort, card.projectId))
    }
  }
  return { cards, continueOf }
}
