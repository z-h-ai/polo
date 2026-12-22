/**
 * POO-468 — the renderer's display-name registry push.
 *
 * The main process owns the reminder decision (system notifications still
 * fire after every window is closed) but has NO project names: Q9B wants the
 * notification titled with the project. So on every session-metadata change
 * the renderer pushes `sessionId → {projectName, sessionName}` rows over
 * `sessions:registerDisplayNames` — an in-memory map on the main side that
 * deliberately survives window close. Review m2: the push MERGES on the
 * main side (a row's projectName the renderer cannot resolve this time is
 * retained there; a row absent from a push is kept), so a row is cleared
 * ONLY via an explicit `{ deleted: true }` tombstone for a deleted session.
 *
 * Project names resolve from the open project tabs (the same source the bell
 * panel uses); a session whose project is not open (or has no project) falls
 * back to its session name on the main side.
 */
import { useEffect, useMemo, useRef } from 'react'
import { useAtomValue } from 'jotai'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { openTabsAtom } from '@/atoms/tab-browser'
import { getSessionTitle } from '@/utils/session'
import type { SessionDisplayNameRegistry } from '../../shared/types'

/** Coalesce metadata bursts (a completing turn rewrites several fields). */
const PUSH_DEBOUNCE_MS = 300

export function useDisplayNamesRegistry(): void {
  const sessionMetaMap = useAtomValue(sessionMetaMapAtom)
  const openTabs = useAtomValue(openTabsAtom)

  // Project-tab names, resolved per push (tabs open/close rarely).
  const projectNameByProjectId = useMemo(
    () => new Map(
      openTabs
        .filter((tab) => tab.type === 'project' && tab.project?.projectId && tab.project?.name)
        .map((tab) => [tab.project!.projectId, tab.project!.name]),
    ),
    [openTabs],
  )

  const lastPushedJson = useRef<string>('')
  /** Review m2: ids THIS window pushed before — a session that left the
   *  metadata map since the last push was DELETED, and its removal travels
   *  as a tombstone row (the only way a main-side registry row is cleared). */
  const lastPushedIds = useRef<Set<string>>(new Set())
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const push = () => {
      const api = window.electronAPI
      if (typeof api?.registerDisplayNames !== 'function') return
      const registry: SessionDisplayNameRegistry = {}
      for (const meta of sessionMetaMap.values()) {
        if (meta.hidden) continue
        registry[meta.id] = {
          projectName: meta.projectId ? projectNameByProjectId.get(meta.projectId) : undefined,
          sessionName: getSessionTitle(meta),
        }
      }
      // Review m2: tombstones for deleted sessions — rows this window pushed
      // before that have no metadata row anymore. Once acked they are dropped
      // from this set (the main side already cleared the row).
      for (const id of lastPushedIds.current) {
        if (!registry[id]) registry[id] = { deleted: true }
      }
      const json = JSON.stringify(registry)
      if (json === lastPushedJson.current) return
      lastPushedJson.current = json
      lastPushedIds.current = new Set(
        Object.entries(registry).filter(([, row]) => row.deleted !== true).map(([id]) => id),
      )
      void api.registerDisplayNames(registry).catch(() => {})
    }

    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(push, PUSH_DEBOUNCE_MS)
    return () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current)
        debounceRef.current = null
      }
    }
  }, [sessionMetaMap, openTabs, projectNameByProjectId])
}
