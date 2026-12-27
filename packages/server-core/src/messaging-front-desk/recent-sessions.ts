/**
 * POO-514 V6 — the recent-sessions listing behind 「最近聊了什么」.
 *
 * 过滤封装: the CURRENT space's listable sessions, inside the space's
 * projects only, excluding front-desk-excluded projects, most recent first,
 * capped at 5 (回数字就能接着聊).
 */
import type { FrontDeskSessionSummary } from './types.ts'

export const FRONT_DESK_RECENT_LIMIT = 5

export function recentSessionsForFrontDesk(input: {
  sessions: readonly FrontDeskSessionSummary[]
  /** The scope's project ids (project-cards candidates — exclusions applied). */
  visibleProjectIds: ReadonlySet<string>
  limit?: number
}): FrontDeskSessionSummary[] {
  const limit = input.limit ?? FRONT_DESK_RECENT_LIMIT
  return input.sessions
    .filter(session =>
      session.projectId !== null
      && input.visibleProjectIds.has(session.projectId)
      // hidden sessions never list (POO-498 list discipline).
      && (session as { hidden?: boolean }).hidden !== true,
    )
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
    .slice(0, limit)
}
