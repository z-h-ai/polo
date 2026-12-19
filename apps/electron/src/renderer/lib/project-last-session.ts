/**
 * POO-430 U1 — "continue last session" resolution for the redesigned home.
 *
 * Pure projection: given the session metas the home already holds, resolve
 * the most recent REAL conversation bound to a project (an empty session is
 * not history — hidden/archived/never-messaged sessions are skipped). The
 * REAL-session judgement is NOT duplicated here: it is imported verbatim
 * from selectProjectSessionByProjectId (B4b/enter-project), the same
 * discipline the project landing invariant uses. This module only decorates
 * the hit with the title/timestamp fields the home card needs.
 */

import { selectProjectSessionByProjectId } from '@/components/projects/enter-project'
import { getSessionTitle } from '@/utils/session'

export interface ProjectLastSession {
  sessionId: string
  title: string
  /** Epoch ms of the session's last message, else its creation, else null
   * (no real activity timestamp available on the meta). */
  timestamp: number | null
}

/**
 * The read-only SessionMeta subset this resolver consumes (atoms/sessions.ts
 * SessionMeta, nullable-tolerant so both wire and store shapes fit).
 */
export interface ProjectLastSessionMeta {
  id: string
  projectId?: string | null
  productSpaceId?: string | null
  hidden?: boolean | null
  isArchived?: boolean | null
  preview?: string | null
  name?: string | null
  lastFinalMessageId?: string | null
  lastMessageAt?: number | null
  createdAt?: number | null
}

/**
 * The project's VISIBLE conversation count for the home cards (POO-430 U3 —
 * the U2 adjudication): sessions hidden (`hidden === true`) or archived
 * (`isArchived === true`) are not part of the member's working set and drop
 * out of the count, the same hide faces the conversation lists speak. Pure —
 * the continue card and every work card share this ONE definition.
 */
export function countProjectVisibleSessions(
  metas: readonly ProjectLastSessionMeta[],
  projectId: string,
): number {
  let count = 0
  for (const meta of metas) {
    if (meta.projectId !== projectId) continue
    if (meta.hidden === true || meta.isArchived === true) continue
    count += 1
  }
  return count
}

/**
 * The project's most recent real conversation as the home continue card, or
 * null when the project has none (empty project → the home shows the start
 * state instead). Never fabricates a session: whatever the shared selector
 * skips stays skipped here.
 *
 * POO-430 Fix-B (review): the title is the repo's ONE session-title rule
 * (utils/session.ts getSessionTitle — truthiness name → sanitized/truncated
 * preview → the localized default title), not a bare `name ?? preview`.
 * The old nullish chain left an EMPTY-string name riding alone (「上次 」)
 * and an unsanitized preview; the shared rule handles both.
 */
export function resolveProjectLastSession(
  metas: readonly ProjectLastSessionMeta[],
  projectId: string,
): ProjectLastSession | null {
  const selected = selectProjectSessionByProjectId(metas, projectId)
  if (selected.kind !== 'recent') return null
  const meta = metas.find(candidate => candidate.id === selected.sessionId)
  if (!meta) return null
  return {
    sessionId: selected.sessionId,
    title: getSessionTitle({ name: meta.name ?? undefined, preview: meta.preview ?? undefined }),
    timestamp: meta.lastMessageAt ?? meta.createdAt ?? null,
  }
}
