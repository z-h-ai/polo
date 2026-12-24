/**
 * POO-468 review m2 — the display-name registry push ENGINE (the lazy half of
 * useDisplayNamesRegistry).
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
 *
 * PERF (POO-467/468 首屏闭包预算闸): this module loads through the dynamic
 * `import()` in useDisplayNamesRegistry.ts on first mount, so the push
 * plumbing (both atoms, the title resolver, the tombstone bookkeeping) stays
 * off the first-screen static closure. It subscribes through the jotai
 * STORE (the same store the Provider/useStore chain resolves for the
 * mounting component) instead of useAtomValue, so the observable behavior —
 * debounced push, JSON dedupe, tombstone lifecycle — is unchanged.
 */
import type { getDefaultStore } from 'jotai'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { openTabsAtom } from '@/atoms/tab-browser'
import { getSessionTitle } from '@/utils/session'
import type { SessionDisplayNameRegistry } from '../../shared/types'

/** The jotai store shape, derived (the root package's `Store` type name does
 *  not survive the bundler exports chain). */
type JotaiStore = ReturnType<typeof getDefaultStore>

/** Coalesce metadata bursts (a completing turn rewrites several fields). */
const PUSH_DEBOUNCE_MS = 300

/** Start the registry push for one mounted hook instance; returns the
 *  disposer (clears the debounce timer and both subscriptions). */
export function startDisplayNameRegistryPush(store: JotaiStore): () => void {
  let lastPushedJson = ''
  /** Review m2: ids THIS window pushed before — a session that left the
   *  metadata map since the last push was DELETED, and its removal travels
   *  as a tombstone row (the only way a main-side registry row is cleared). */
  let lastPushedIds = new Set<string>()
  let debounceTimer: ReturnType<typeof setTimeout> | null = null

  const push = () => {
    const api = window.electronAPI
    if (typeof api?.registerDisplayNames !== 'function') return
    const sessionMetaMap = store.get(sessionMetaMapAtom)
    const openTabs = store.get(openTabsAtom)
    // Project-tab names, resolved per push (tabs open/close rarely).
    const projectNameByProjectId = new Map(
      openTabs
        .filter((tab) => tab.type === 'project' && tab.project?.projectId && tab.project?.name)
        .map((tab) => [tab.project!.projectId, tab.project!.name]),
    )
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
    for (const id of lastPushedIds) {
      if (!registry[id]) registry[id] = { deleted: true }
    }
    const json = JSON.stringify(registry)
    if (json === lastPushedJson) return
    lastPushedJson = json
    lastPushedIds = new Set(
      Object.entries(registry).filter(([, row]) => row.deleted !== true).map(([id]) => id),
    )
    void api.registerDisplayNames(registry).catch(() => {})
  }

  const schedulePush = () => {
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(push, PUSH_DEBOUNCE_MS)
  }

  const unsubMeta = store.sub(sessionMetaMapAtom, schedulePush)
  const unsubTabs = store.sub(openTabsAtom, schedulePush)
  // The pre-split hook pushed once on mount — keep that first push.
  schedulePush()

  return () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    unsubMeta()
    unsubTabs()
  }
}
