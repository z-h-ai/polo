/**
 * POO-430 Fix-A (review) — the home page's SUBSCRIBED view of the session
 * metas, grouped by project.
 *
 * The home cards (continue card「上次」row, work cards「N 个对话」) previously
 * read ONE synchronous snapshot of `sessionMetaMapAtom` at mount time. The
 * home mounts under the App splash BEFORE the session list arrives
 * asynchronously, so every card froze at 「0 个对话」/「还没有对话」 until the
 * member left and came back. This derived atom is the replacement: it
 * subscribes to the meta map (a map write re-derives, the home re-renders
 * with current facts) and pre-groups the metas per project so the per-card
 * read is a bucket lookup instead of an O(cards × sessions) scan.
 *
 * The projection keeps ONLY the fields the home resolvers consume
 * (lib/project-last-session.ts — the same subset selectProjectSessionByProjectId
 * reads); `resolveProjectLastSession` / `countProjectVisibleSessions` consume
 * the buckets directly, so the real-session judgement and the visible-count
 * definition stay owned by that ONE lib. An empty map (the atom not yet
 * fed by the session list) still reads as "no sessions" — the degradation is
 * unchanged, it simply no longer latches.
 */

import { atom } from 'jotai'
import { sessionMetaMapAtom, type SessionMeta } from './sessions'
import type { ProjectLastSessionMeta } from '@/lib/project-last-session'

/** The per-project session-meta buckets the home cards read. */
export type HomeProjectSessionIndex = Map<string, ProjectLastSessionMeta[]>

/** The read-only meta subset the home resolvers consume. */
function toHomeProjection(meta: SessionMeta): ProjectLastSessionMeta {
  return {
    id: meta.id,
    projectId: meta.projectId ?? null,
    hidden: meta.hidden ?? null,
    isArchived: meta.isArchived ?? null,
    name: meta.name ?? null,
    preview: meta.preview ?? null,
    lastFinalMessageId: meta.lastFinalMessageId ?? null,
    lastMessageAt: meta.lastMessageAt ?? null,
    createdAt: meta.createdAt ?? null,
  }
}

/**
 * Derived per-project index over `sessionMetaMapAtom` (subscribe, don't
 * snapshot). Sessions without a project binding never enter a bucket — the
 * resolvers skip them for every project anyway.
 */
export const homeProjectSessionIndexAtom = atom<HomeProjectSessionIndex>((get) => {
  const metas = get(sessionMetaMapAtom)
  const index: HomeProjectSessionIndex = new Map()
  for (const meta of metas.values()) {
    if (!meta.projectId) continue
    const bucket = index.get(meta.projectId)
    const projected = toHomeProjection(meta)
    if (bucket) bucket.push(projected)
    else index.set(meta.projectId, [projected])
  }
  return index
})
