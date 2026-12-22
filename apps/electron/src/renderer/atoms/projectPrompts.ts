/**
 * POO-305 D1/D3 — the renderer's cache of ONE project's prompt directory
 * (`pprompt:list`), keyed by the project scope. Same discipline as
 * `projectCallableSkills.ts`: the server owns the truth, this family caches
 * the last good answer so a FAILED refresh keeps the previous list alive
 * (with `loadFailed` + `reload` for the D1 degradation faces), and so the
 * composer surfaces (slash panel, 「+」 fourth row) read it without
 * prop-drilling. Refetch discipline: on mount/scope switch, on window focus,
 * through `refreshProjectPrompts()` (picker open, page mutations, draft-card
 * saves re-list through it). POO-415: the mount/scope-change/focus triggers
 * throttle behind a 30s success window per scope key — a failed load never
 * throttles, while `refreshProjectPrompts()` (and every save path that rides
 * it) is a forced refresh that bypasses the throttle, matching the
 * `projectCallableSkills.ts` M3 policy.
 */

import { atom, useAtomValue, useStore } from 'jotai'
import { atomFamily } from 'jotai/utils'
import * as React from 'react'
import type { ListProjectPromptsResponse } from '@polo-ai/shared/protocol'

export interface ProjectPromptsScope {
  workspaceId: string
  productSpaceId: string
  projectId: string
}

export interface ProjectPromptsState {
  prompts: ListProjectPromptsResponse['prompts']
  /** Caller is a project owner/manager (the review area's gate). */
  canReview: boolean
  /** Opaque list revision — the conditional-request key (P2-4). The service
   * accepts and forwards it; SENDING it awaits the wire schema carrying the
   * optional field (`ProjectPromptListIpcInputSchema` is `.strict()`), so the
   * atom keeps it and answers a `notModified` response by keeping last-good. */
  revision: string | null
  /** True only when the LATEST load failed (previous list stays served). */
  loadFailed: boolean
  loadedAt: number
}

const IDLE_STATE: ProjectPromptsState = {
  prompts: [],
  canReview: false,
  revision: null,
  loadFailed: false,
  loadedAt: 0,
}

export function projectPromptsScopeKey(scope: ProjectPromptsScope): string {
  return `${scope.workspaceId}\u241f${scope.productSpaceId}\u241f${scope.projectId}`
}

/** One atom per project scope. */
export const projectPromptsAtomFamily = atomFamily((_key: string) =>
  atom<ProjectPromptsState>(IDLE_STATE),
)

/** Used when no scope is wired (non-project composer) — never written. */
const neverWrittenAtom = atom<ProjectPromptsState>(IDLE_STATE)

/**
 * Refetch every registered scope's prompt directory — the composer's
 * pickers and the prompts page's mutations ride this (the overlay view keeps
 * the conversation mounted, so no mount/focus signal fires for changes made
 * there). Resolves AFTER every triggered reload settled (the atom write
 * included), so an `await refreshProjectPrompts()` is the confirmation path
 * for "the directory now carries my mutation" (P3-9's create-select rides
 * it). In-flight fetches are deduped PER SCOPE KEY and SHARED across hook
 * instances (P2-4: mount + focus + view-open stacking used to fire one
 * request per mounted instance).
 */
const activeReloaders = new Map<string, Set<(options?: { force?: boolean }) => Promise<void>>>()

export function refreshProjectPrompts(): Promise<void> {
  const reloads: Promise<void>[] = []
  for (const reloaders of activeReloaders.values()) {
    // POO-415: refreshProjectPrompts() is a KNOWN directory-change or
    // picker-open path — always forced, never throttled.
    for (const reload of reloaders) reloads.push(Promise.resolve(reload({ force: true })))
  }
  return Promise.all(reloads).then(() => undefined)
}

/** What one ppromptList round-trip may answer (the 304 marker included). */
type PpromptListResult = ListProjectPromptsResponse | { notModified: true; revision: string | null }

/** One in-flight list load per scope key — every instance shares the promise.
 * The `forced` flag is what a forced refresh compares against: it must never
 * join (and resolve from) an older NON-forced load that predates the
 * mutation the forced refresh is answering. */
const inFlightLoads = new Map<string, { promise: Promise<void>; forced: boolean }>()

/** POO-415: mount/scope-change/focus refresh throttle — a success younger
 * than this (with no error since) skips the refetch, matching the
 * `projectCallableSkills.ts` M3 policy. Failures and forced refreshes
 * (`refreshProjectPrompts()`, the save paths) always fetch. */
const REFRESH_THROTTLE_MS = 30_000

export interface UseProjectPromptsReturn {
  prompts: ProjectPromptsState['prompts']
  canReview: boolean
  loadFailed: boolean
  /** Last successful load's timestamp (0 = never loaded) — the "has this
   * scope's directory actually arrived" half of the empty-state gate. */
  loadedAt: number
  reload: () => void
}

export function useProjectPrompts(
  scope: ProjectPromptsScope | null,
): UseProjectPromptsReturn {
  const key = scope ? projectPromptsScopeKey(scope) : null
  const dataAtom = React.useMemo(
    () => (key ? projectPromptsAtomFamily(key) : neverWrittenAtom),
    [key],
  )
  const state = useAtomValue(dataAtom)
  const store = useStore()
  const scopeRef = React.useRef(scope)
  scopeRef.current = scope

  const load = React.useCallback((options?: { force?: boolean }): Promise<void> => {
    const current = scopeRef.current
    if (!current || !key) return Promise.resolve()
    if (!window.electronAPI?.ppromptList) return Promise.resolve()
    // P2-4: the in-flight load is SHARED per scope key — a mount + focus +
    // view-open stack (or several mounted consumers) joins the one request
    // instead of firing one IPC per hook instance.
    const shared = inFlightLoads.get(key)
    if (shared) {
      // POO-415 review: a FORCED load must never join an older non-forced
      // in-flight load — that load was issued before the directory mutation
      // the forced refresh is answering, so joining it would resolve the
      // save path with the pre-mutation list. Wait for it to settle, then
      // issue a fresh request. Forced in-flight loads stay shared (the
      // refreshProjectPrompts() fan-out dedupes on them).
      if (options?.force && !shared.forced) {
        return shared.promise.then(() => load(options))
      }
      return shared.promise
    }
    // POO-415: 上次成功加载 30s 内且无错误 → 跳过（挂载/范围变化/聚焦触发
    // 的反复进出不再每次都拉一遍目录）。失败后（loadFailed）与 force 路径
    // （refreshProjectPrompts() 的保存/删除/选中流程）不受限。
    if (!options?.force) {
      const prev = store.get(projectPromptsAtomFamily(key))
      if (!prev.loadFailed && Date.now() - prev.loadedAt < REFRESH_THROTTLE_MS) {
        return Promise.resolve()
      }
    }
    const request: Promise<void> = (window.electronAPI.ppromptList({
      workspaceId: current.workspaceId,
      productSpaceId: current.productSpaceId,
      projectId: current.projectId,
    }) as Promise<PpromptListResult>).then((result) => {
      // A scope switch may have happened while the request was in flight —
      // only write under the key this load was issued for.
      if (scopeRef.current && projectPromptsScopeKey(scopeRef.current) !== key) return
      // P2-4: a conditional-request 304 keeps the LAST-GOOD list — only the
      // health and the (possibly refreshed) revision are written. POO-415
      // review: the 304 IS a server-confirmed freshness receipt, so it also
      // refreshes the throttle window — otherwise a notModified round trip
      // leaves `loadedAt` stale and every later trigger re-fetches.
      if ('notModified' in result) {
        const prev = store.get(projectPromptsAtomFamily(key))
        store.set(projectPromptsAtomFamily(key), {
          prompts: prev.prompts,
          canReview: prev.canReview,
          revision: result.revision ?? prev.revision,
          loadFailed: false,
          loadedAt: Date.now(),
        })
        return
      }
      store.set(projectPromptsAtomFamily(key), {
        prompts: result.prompts,
        canReview: result.canReview,
        revision: result.revision,
        loadFailed: false,
        loadedAt: Date.now(),
      })
    }).catch(() => {
      if (scopeRef.current && projectPromptsScopeKey(scopeRef.current) !== key) return
      const prev = store.get(projectPromptsAtomFamily(key))
      // D1: a failed load keeps the previous list alive and raises retry —
      // the slash panel simply drops its group when the list is empty.
      store.set(projectPromptsAtomFamily(key), {
        prompts: prev.prompts,
        canReview: prev.canReview,
        revision: prev.revision,
        loadFailed: true,
        loadedAt: prev.loadedAt,
      })
    }).finally(() => {
      if (inFlightLoads.get(key)?.promise === request) inFlightLoads.delete(key)
    })
    inFlightLoads.set(key, { promise: request, forced: options?.force === true })
    return request
  }, [key, store])

  // Load on mount / scope switch.
  React.useEffect(() => {
    load()
  }, [load])

  // Refetch on window focus.
  React.useEffect(() => {
    if (!key) return
    const handleFocus = () => load()
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [key, load])

  // Register for refreshProjectPrompts().
  React.useEffect(() => {
    if (!key) return
    let reloaders = activeReloaders.get(key)
    if (!reloaders) {
      reloaders = new Set()
      activeReloaders.set(key, reloaders)
    }
    reloaders.add(load)
    return () => {
      reloaders.delete(load)
      if (reloaders.size === 0) activeReloaders.delete(key)
    }
  }, [key, load])

  // POO-415: an explicit component reload (the D1 retry face, the 304
  // re-check) is a deliberate user action — forced, never throttled. The
  // 30s window only governs the AUTOMATIC mount/scope/focus triggers.
  const reload = React.useCallback(() => load({ force: true }), [load])

  return { prompts: state.prompts, canReview: state.canReview, loadFailed: state.loadFailed, loadedAt: state.loadedAt, reload }
}

/**
 * P1-4 (修正单): the two project views overlay the SAME main area — when the
 * skills view opens, the prompts view must close so one overlay stays
 * authoritative. The shell mounts this guard ONCE; it covers every entry
 * that opens the skills view directly (sidebar nav, draft-card / used-skill /
 * 添加技能 bus events), not just `openProjectSkillsView`. The hook is the
 * real code the shell runs — the isolated suite mounts it with two booleans
 * and asserts the close.
 */
export function usePromptsViewClosedWhileSkillsViewOpen(
  projectSkillsViewOpen: boolean,
  closePromptsView: () => void,
): void {
  React.useEffect(() => {
    if (projectSkillsViewOpen) closePromptsView()
  }, [projectSkillsViewOpen, closePromptsView])
}
