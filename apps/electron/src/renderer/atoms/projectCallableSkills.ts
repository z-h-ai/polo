/**
 * POO-306 D4 — the renderer's cache of ONE project's callable skills
 * (`pskill:listCallable`), keyed by the project scope.
 *
 * The server owns the truth (the same merged list the model loads per turn);
 * this family only caches the last good answer so a FAILED refresh keeps the
 * previous list alive (with `loadFailed` + `reload` for the picker's retry),
 * and so App.tsx can merge badge labels at send time without prop-drilling
 * through ChatDisplay. Refetch discipline: on mount/scope switch, on window
 * focus, whenever the project-skills view reports a save, and when one of
 * the composer's pickers opens (复查 P2 — the overlay skills view keeps the
 * conversation mounted, so its 导入/启停/编辑/删除 changes ride the next
 * picker open; see refreshProjectCallableSkills). M3: picker-open/focus
 * refetches throttle behind a 30s success window (failures and the save
 * event always fetch).
 */

import { atom, useAtomValue, useStore } from 'jotai'
import { atomFamily } from 'jotai/utils'
import * as React from 'react'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'
import { subscribeProjectSkillSaved } from '@/components/project-skills/project-skills-utils'

export interface ProjectCallableSkillsScope {
  workspaceId: string
  productSpaceId: string
  projectId: string
}

export interface ProjectCallableSkillsState {
  skills: ProjectCallableSkill[]
  /** True only when the LATEST load failed (previous list stays served). */
  loadFailed: boolean
  loadedAt: number
}

const IDLE_STATE: ProjectCallableSkillsState = { skills: [], loadFailed: false, loadedAt: 0 }

export function projectCallableSkillsScopeKey(scope: ProjectCallableSkillsScope): string {
  return `${scope.workspaceId}\u241f${scope.productSpaceId}\u241f${scope.projectId}`
}

/** One atom per project scope — App.tsx reads it for send-time badges. */
export const projectCallableSkillsAtomFamily = atomFamily((_key: string) =>
  atom<ProjectCallableSkillsState>(IDLE_STATE),
)

/** Used when no scope is wired (non-project composer) — never written. */
const neverWrittenAtom = atom<ProjectCallableSkillsState>(IDLE_STATE)

/**
 * 复查 P2: refetch every registered scope's callable directory.
 *
 * The skills page opens as an overlay while the conversation stays mounted,
 * so the hook's mount/focus/saved subscriptions never fire for changes made
 * there (导入/启停/编辑/删除). The composer's pickers (`$` panel, `+` menu,
 * compact drawer) are this directory's ONLY consumers — FreeFormInput calls
 * this when one of them opens, so a picker never shows a stale directory
 * (the 导入 acceptance scenario included).
 *
 * This is the minimal in-card equivalent of subscribing to a skills-view
 * close signal: no such signal exists today (publishing one would need
 * shell/skills-view edits outside this card's file list), and refresh-on-
 * open covers every mutation the view can make. In-flight fetches are
 * deduped inside the hook (复查 P3, keyed per scope — 修正单 2 N1), so
 * stacked opens cost nothing extra.
 *
 * M3 (POO-402 R5): picker-open refreshes are additionally THROTTLED — a
 * success within the last 30s (and no error since) skips the refetch, since
 * every `/` slash command opens the panel and each fetch costs 1 list call
 * plus 3 grant requests per space skill. A FAILED load never throttles
 * (`loadFailed` gates the skip), so the retry row and window focus refetch
 * immediately. Paths that know the directory CHANGED (the skills view's
 * save event) pass `{ force: true }` and bypass the throttle.
 *
 * 修正单 2 N7: the registry holds a SET of reloaders per scope — two hook
 * instances can hold the same scope at once (ChatDisplay's conversation and
 * ProjectConversationEmptyState both mount for a project session), and the
 * previous single-slot map dropped all but the last registrant's reload.
 */

/** M3: picker-open refresh throttle — a success younger than this (with no
 * error since) skips the refetch. 30s ≈ one composer interaction burst; the
 * skills view's save event still forces through. */
const REFRESH_THROTTLE_MS = 30_000

const activeReloaders = new Map<string, Set<() => void>>()

export function refreshProjectCallableSkills(): void {
  for (const reloaders of activeReloaders.values()) {
    for (const reload of reloaders) reload()
  }
}

export interface UseProjectCallableSkillsReturn {
  skills: ProjectCallableSkill[]
  loadFailed: boolean
  reload: () => void
}

export function useProjectCallableSkills(
  scope: ProjectCallableSkillsScope | null,
): UseProjectCallableSkillsReturn {
  const key = scope ? projectCallableSkillsScopeKey(scope) : null
  // atomFamily caches per key — the instance is stable per scope.
  const dataAtom = React.useMemo(
    () => (key ? projectCallableSkillsAtomFamily(key) : neverWrittenAtom),
    [key],
  )
  const state = useAtomValue(dataAtom)
  const store = useStore()
  const scopeRef = React.useRef(scope)
  scopeRef.current = scope
  // 复查 P3: the in-flight fetch is REUSED — mount + window focus + picker
  // open can stack within one tick, and each refetch costs 1 list call plus
  // 3 grant requests per space skill.
  // 修正单 2 N1: the reuse is KEYED — only a request for the SAME scope key
  // dedupes. ChatDisplay's conversation carries no React key, so one hook
  // instance survives a project switch; an unkeyed guard would swallow the
  // NEW project's first load behind the OLD project's still-pending request.
  const inFlightRef = React.useRef<{ key: string; promise: Promise<void> } | null>(null)

  const load = React.useCallback((options?: { force?: boolean }) => {
    const current = scopeRef.current
    if (!current || !key) return
    if (!window.electronAPI?.pskillListCallable) return
    if (inFlightRef.current?.key === key) return
    // M3: 上次成功加载 30s 内且无错误 → 跳过（picker-open 的每次刷新成本
    // 是 1 次 list RPC + 每空间技能 3 次 grant 请求，而空「/」必然开门）。
    // 失败后（loadFailed）与 force 路径（技能保存事件）不受限。
    if (!options?.force) {
      const prev = store.get(projectCallableSkillsAtomFamily(key))
      if (!prev.loadFailed && Date.now() - prev.loadedAt < REFRESH_THROTTLE_MS) return
    }
    const request: Promise<void> = window.electronAPI.pskillListCallable({
      workspaceId: current.workspaceId,
      productSpaceId: current.productSpaceId,
      projectId: current.projectId,
    }).then((result) => {
      // A scope switch may have happened while the request was in flight —
      // only write under the key this load was issued for.
      if (scopeRef.current && projectCallableSkillsScopeKey(scopeRef.current) !== key) return
      store.set(projectCallableSkillsAtomFamily(key), {
        skills: result.skills,
        loadFailed: false,
        loadedAt: Date.now(),
      })
    }).catch(() => {
      if (scopeRef.current && projectCallableSkillsScopeKey(scopeRef.current) !== key) return
      const prev = store.get(projectCallableSkillsAtomFamily(key))
      // D4: a failed load keeps the previous list alive and raises retry.
      store.set(projectCallableSkillsAtomFamily(key), {
        skills: prev.skills,
        loadFailed: true,
        loadedAt: prev.loadedAt,
      })
    }).finally(() => {
      // Each request clears only its own entry — a newer scope's request may
      // already occupy the slot.
      if (inFlightRef.current?.promise === request) inFlightRef.current = null
    })
    inFlightRef.current = { key, promise: request }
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

  // Refetch when the project-skills view saved/changed a skill. The save is
  // a KNOWN directory change — it bypasses the M3 throttle ({ force: true }).
  React.useEffect(() => {
    if (!key || !scope) return
    const projectId = scope.projectId
    return subscribeProjectSkillSaved((event) => {
      if (event.projectId !== projectId) return
      load({ force: true })
    })
  }, [key, scope, load])

  // 复查 P2: register for refreshProjectCallableSkills() — the composer's
  // pickers call it on open (see the function's doc). 修正单 2 N7: per-scope
  // MULTI-slot — every instance sharing this scope registers its own reload;
  // cleanup removes only this instance's entry and drops the empty set.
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

  const reload = React.useCallback(() => load(), [load])

  return { skills: state.skills, loadFailed: state.loadFailed, reload }
}
