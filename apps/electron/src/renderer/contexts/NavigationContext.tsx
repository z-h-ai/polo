/**
 * NavigationContext
 *
 * Provides a global `navigate()` function that decouples components from
 * direct session/action imports. All navigation goes through typed routes.
 *
 * PEER PANEL MODEL:
 * All panels are equal. The **focused** panel drives the NavigationState
 * (which determines sidebar highlight, navigator content, etc.).
 * `navigate(route)` updates the focused panel's route.
 *
 * URL-DRIVEN HISTORY:
 * The URL is the source of truth. Every meaningful navigation pushes a
 * browser history entry via pushState. Back/forward uses the browser's
 * native popstate, with smart panel reconciliation to preserve React keys
 * (and thus scroll position, streaming state, etc.).
 *
 * Usage:
 *   import { useNavigation, useNavigationState } from '@/contexts/NavigationContext'
 *   import { routes } from '@/shared/routes'
 *
 *   const { navigate } = useNavigation()
 *   const navState = useNavigationState()
 *
 *   navigate(routes.view.allSessions())
 *   navigate(routes.action.newChat())
 */

import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useRef,
  useState,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
// POO-467: the bell deep link's transient focus target (stripped off the route).
import { pendingFocusMessageAtom } from '@/atoms/notification-focus'
import { useSession } from '@/hooks/useSession'
import {
  parseRoute,
  parseRouteToNavigationState,
  buildRouteFromNavigationState,
  buildRightSidebarParam,
  type ParsedRoute,
} from '../../shared/route-parser'
import { routes, type Route, type ViewRoute } from '../../shared/routes'
import { parsePermissionMode, DEFAULT_PERMISSION_MODE, type PermissionMode } from '@polo-ai/shared/agent/mode-types'
import { isInsufficientCreditError, isPeriodQuotaError } from '@/lib/quota-error'
import { NAVIGATE_EVENT, type NavigateOptions } from '../lib/navigate'
import { normalizePanelRouteForReconcile } from './navigation-reconcile'
import { buildSemanticHistoryKey, canRunInitialRestore } from './navigation-history'
import * as storage from '@/lib/local-storage'
import type {
  DeepLinkNavigation,
  DeepLinkActionResult,
  Session,
  NavigationState,
  SessionFilter,
  SourceFilter,
  RightSidebarPanel,
  ContentBadge,
} from '../../shared/types'
import {
  isSessionsNavigation,
  isSourcesNavigation,
  isSettingsNavigation,
  isSkillsNavigation,
  isAutomationsNavigation,
  DEFAULT_NAVIGATION_STATE,
} from '../../shared/types'
import { sessionMetaMapAtom, updateSessionMetaAtom, type SessionMeta } from '@/atoms/sessions'
import { sourcesAtom } from '@/atoms/sources'
import { skillsAtom } from '@/atoms/skills'
import {
  activeTabAtom,
  activeTabIdAtom,
  activateTabAtom,
  committedSpaceKindAtom,
  openTabsAtom,
} from '@/atoms/tab-browser'
import { HOME_TAB_ID, projectTabId } from '../../shared/tab-browser-types'
import { subscribeActiveProject, getActiveProjectRaw } from '@/components/projects/projects-bus'
import {
  consumeProjectLandingTargetSession,
  enterProjectLandedEmptyState,
  enterProjectLightweight,
  resolveProjectLanding,
  routeEnterpriseNewSessionToTarget,
  selectProjectSessionByProjectId,
  shouldLandProject,
  type EnterpriseChatEntryOutcome,
  type EnterpriseChatEntryProject,
  type ProjectFocusedSession,
} from '@/components/projects/enter-project'
import { closeProjectTabForLostProject, reconcileOpenProjectTabs } from '@/components/projects/reconcile'
import { fetchArchivedProjects, type ArchivedProjectsRead } from '@/lib/project-archive'
import type { PmListProjectsInputR2 } from '@polo-ai/shared/protocol'
import { emptyDraftKey, projectEmptyPrefillAtom } from '@/atoms/project-entry'
import { readRpcErrorCode } from '../../shared/rpc-error-bridge'
import { isPersonalProjectsUnsupportedError, toLightweightProjectInput } from '@/components/projects/projects-api'
import { readProjectVisitOrder } from '@/lib/project-directory'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import {
  panelStackAtom,
  pushPanelAtom,
  reconcilePanelStackAtom,
  focusedPanelIdAtom,
  focusedPanelRouteAtom,
  focusedPanelIndexAtom,
  updateFocusedPanelRouteAtom,
  parseSessionIdFromRoute,
} from '@/atoms/panel-stack'

// Re-export routes for convenience
export { routes }
export type { Route }

/**
 * U4: map a failed send onto the deep-link action error code. Billing-shaped
 * rejections surface as `rate_limited` (the protocol has no billing code);
 * everything else stays `internal_error`.
 */
function classifyActionCode(error: unknown): 'rate_limited' | 'internal_error' {
  return (isInsufficientCreditError(error) || isPeriodQuotaError(error))
    ? 'rate_limited'
    : 'internal_error'
}

/**
 * POO-433: fixed wire copy for the new `action_unavailable` code — the
 * space routing worked, but no project could be opened for the session, so
 * no session (and no further events) will exist for this callback.
 */
const ACTION_UNAVAILABLE_MESSAGE = 'No accessible project in this space to open a new session'

/**
 * POO-433 (review fix 2): fixed wire copy for `internal_error` — the original
 * error text (e.g. a raw pmListProjects failure) goes to the LOG only, never
 * to the third-party page.
 */
const INTERNAL_ERROR_MESSAGE = 'The desktop client could not complete this action'

/**
 * POO-433 (BUG-002, review fix 2): the DEFAULT permission for an EXTERNAL
 * new-session link with no usable mode. The user's own workspace default is
 * kept — but a full-access default (factory `allow-all`) is capped at `ask`,
 * the same target an explicit `mode=allow-all` already gets from the
 * main-process clamp; `safe`/`ask` defaults pass through untouched. Any read
 * failure (RPC throw, no settings) fails safe at `ask`.
 */
async function resolveExternalDefaultPermissionMode(workspaceId: string): Promise<PermissionMode> {
  try {
    const settings = await window.electronAPI.getWorkspaceSettings(workspaceId)
    const base = settings?.permissionMode ?? DEFAULT_PERMISSION_MODE
    return base === 'allow-all' ? 'ask' : base
  } catch (error) {
    console.warn('[Navigation] Failed to read the workspace default permission for an external new-session link:', error)
    return 'ask'
  }
}

// Re-export navigation state types for consumers
export type { NavigationState, SessionFilter }
export { isSessionsNavigation, isSourcesNavigation, isSettingsNavigation, isSkillsNavigation, isAutomationsNavigation }

// =============================================================================
// Context
// =============================================================================

interface NavigationContextValue {
  /** Navigate to a route */
  navigate: (route: Route, options?: NavigateOptions) => void | Promise<void>
  /** Check if navigation is ready */
  isReady: boolean
  /** Unified navigation state — derived from focused panel + right sidebar */
  navigationState: NavigationState
  /** Whether we can go back in history */
  canGoBack: boolean
  /** Whether we can go forward in history */
  canGoForward: boolean
  /** Go back in history */
  goBack: () => void
  /** Go forward in history */
  goForward: () => void
  /** Update right sidebar panel */
  updateRightSidebar: (panel: RightSidebarPanel | undefined) => void
  /** Toggle right sidebar (with optional panel) */
  toggleRightSidebar: (panel?: RightSidebarPanel) => void
  /** Navigate to a source (or source list if no slug), preserving the current filter type */
  navigateToSource: (sourceSlug?: string) => void
  /** Navigate to a session, preserving the current filter type */
  navigateToSession: (sessionId: string) => void
  /** POO-240 U3 (P6): enter a KNOWN project and land its editable empty
   * state — the tail of routeEnterpriseNewSessionToTarget for an
   * already-resolved target, exposed for the first-entry default-project
   * hook. False when the committed scope is not enterprise or the entry
   * could not publish the project. */
  enterKnownProjectEmptyState: (project: EnterpriseChatEntryProject) => Promise<boolean>
}

export const NavigationContext = createContext<NavigationContextValue | null>(null)

interface NavigationProviderProps {
  children: ReactNode
  /** Current workspace ID */
  workspaceId: string | null
  /** Current workspace slug (used for URL ?ws= param and localStorage) */
  workspaceSlug: string | null
  /** Switch to a workspace by slug (called on popstate when ?ws= changes) */
  onSwitchWorkspaceBySlug?: (slug: string) => void
  /** Session creation handler */
  onCreateSession: (workspaceId: string, options?: import('../../shared/types').CreateSessionOptions) => Promise<Session>
  /** Input change handler for pre-filling chat input */
  onInputChange?: (sessionId: string, value: string) => void
  /** Get draft input text for a session (reads from ref, no re-render) */
  getDraft?: (sessionId: string) => string
  /** Auto-delete an empty session (no confirmation needed) */
  onAutoDeleteEmptySession?: (sessionId: string) => void
  /** Whether the app is ready to navigate */
  isReady?: boolean
  /** Whether session metadata has been initialized (required for deterministic route restoration) */
  isSessionsReady?: boolean
  /** Remote workspace ID — when set, sessions with this ID are also considered part of the workspace */
  remoteWorkspaceId?: string | null
  /** U4: apply a failed deep-link send through the shared failure pipeline
   * (user-visible feedback + billing latch + draft recovery) — the SAME
   * applier the manual send path uses. The optional 4th argument is the
   * POO-177 opaque send attempt captured before the RPC fired; an undefined
   * attempt means the source could not be proven. */
  onApplySendFailure?: (sessionId: string, error: unknown, draft: string, sendAttempt?: string) => void
  /** POO-177 QUOTA-01: capture an opaque send attempt for a session at fire
   * time — called immediately BEFORE the send RPC, never after a catch. An
   * undefined return means the attempt source is unknown. */
  onCaptureSendAttempt?: (sessionId: string) => string | undefined
  /** U4: asked at fire time — a latched access block stops the send before any
   * network call (a render-time closure would be stale inside the setTimeout). */
  isSendBlocked?: () => boolean
  /** U4: apply a send that was stopped by the access latch (billing prompt
   * preserved, never auto-sent once the block clears). */
  onApplySendBlocked?: (sessionId: string, draft: string) => void
  /** POO-543 HOME5F-04: clear the session-scoped send-failure prompt once a
   * send from THIS entry point SETTLED successfully — a sent message makes
   * any residual failure banner stale (the billing-blocked variant included:
   * the composer is disabled while latched, so no send can succeed through a
   * live block). The App-owned billing latch is untouched. */
  onClearSendFailure?: (sessionId: string) => void
}

export function NavigationProvider({
  children,
  workspaceId,
  workspaceSlug,
  onSwitchWorkspaceBySlug,
  onCreateSession,
  onInputChange,
  getDraft,
  onAutoDeleteEmptySession,
  isReady = true,
  isSessionsReady = true,
  remoteWorkspaceId,
  onApplySendFailure,
  onCaptureSendAttempt,
  isSendBlocked,
  onApplySendBlocked,
  onClearSendFailure,
}: NavigationProviderProps) {
  const { t } = useTranslation()
  const [, setSession] = useSession()

  // Read session metadata directly from atom (reactive to session changes)
  const sessionMetaMap = useAtomValue(sessionMetaMapAtom)
  const sessionMetas = useMemo(() => Array.from(sessionMetaMap.values()), [sessionMetaMap])
  const updateSessionMeta = useSetAtom(updateSessionMetaAtom)

  const pushPanel = useSetAtom(pushPanelAtom)

  // Store reference for reading fresh atom values in callbacks (avoids stale closures)
  const store = useStore()

  // Read sources from atom (populated by AppShell)
  const sources = useAtomValue(sourcesAtom)

  // Read skills from atom (populated by AppShell)
  const skills = useAtomValue(skillsAtom)

  // POO-205 §10: all project tabs share this single NavigationProvider, and
  // the ACTIVE TAB drives the renderer-wide active project
  // (ProjectTabActiveProjectBridge → projects-bus). While a project is
  // active, every sessions-navigation invariant here is PROJECT-scoped: the
  // selected session must belong to that project, and last-selection
  // persistence must not leak across projects.
  const activeProject = useSyncExternalStore(subscribeActiveProject, getActiveProjectRaw)
  const activeProjectId = activeProject?.projectId ?? null

  // POO-205 C4 (R4): the committed space kind gates the chat-entry split and
  // the session-focus tab routing. The atoms are the shared source published
  // by TabShellProvider's bridge.
  const committedSpaceKind = useAtomValue(committedSpaceKindAtom)
  const productSpaceContext = useOptionalProductSpaceContext()
  // POO-205 C4 (R3): the EXPLICIT empty-state intent for a project (「新建会
  // 话」 in a project tab / the chat-entry split). While set for the ACTIVE
  // project, details=null is a valid landing even when landable sessions
  // exist, and the auto-select-on-load effect stays out of the way. Cleared
  // by the landing invariant when a session gets focused or the project
  // changes (a project-bound intent dies with the project switch).
  const emptyIntentProjectIdRef = useRef<string | null>(null)
  // POO-205 C3-fix: the project whose conversation the landing invariant last
  // landed (declared here — navigate()'s empty-intent path also writes it, an
  // explicit empty state IS the landing). See the PROJECT LANDING INVARIANT
  // effect below for the two-regime logic.
  const landedProjectIdRef = useRef<string | null>(null)

  // =========================================================================
  // DERIVED NAVIGATION STATE (from focused panel + right sidebar)
  // =========================================================================

  const focusedRoute = useAtomValue(focusedPanelRouteAtom)

  // Right sidebar is independent of panels (not per-panel state)
  const [rightSidebar, setRightSidebar] = useState<RightSidebarPanel | undefined>()
  const rightSidebarRef = useRef<RightSidebarPanel | undefined>(rightSidebar)
  useEffect(() => { rightSidebarRef.current = rightSidebar }, [rightSidebar])

  // NavigationState derived from the focused panel's route
  const navigationState: NavigationState = useMemo(() => {
    const base = focusedRoute
      ? parseRouteToNavigationState(focusedRoute) ?? DEFAULT_NAVIGATION_STATE
      : DEFAULT_NAVIGATION_STATE
    return rightSidebar ? { ...base, rightSidebar } : base
  }, [focusedRoute, rightSidebar])

  // =========================================================================
  // BROWSER HISTORY TRACKING
  // =========================================================================

  const [canGoBack, setCanGoBack] = useState(false)
  const [canGoForward, setCanGoForward] = useState(false)

  // Sequence numbers stored in history.state for tracking position
  const historySeqRef = useRef(0)                // Current history position
  const historyMaxSeqRef = useRef(0)              // Highest pushed seq (for canGoForward)
  const nextHistorySeqRef = useRef(1)             // Next seq to assign on pushState

  // Suppress pushState in atom subscriptions during restore/reconciliation
  const suppressPushRef = useRef(false)

  // Coalesce compound atom writes (e.g. pushPanelAtom sets both panelStackAtom
  // and focusedPanelIdAtom) into a single pushState via microtask debounce
  const pendingPushRef = useRef(false)

  // Flag: workspace switch was triggered by popstate (URL already correct)
  const isPopstateSwitchRef = useRef(false)

  // Queue navigation if not ready yet. POO-433: the queued entry carries the
  // navigate options too, so a deep link's `deeplinkOrigin` survives until the
  // replay below (a bare ParsedRoute would lose it).
  const pendingNavigationRef = useRef<{ parsed: ParsedRoute; options?: NavigateOptions } | null>(null)

  // Suppress auto-select for one cycle (used by skipAutoSelect to prevent the effect from re-selecting)
  const suppressAutoSelectRef = useRef(false)

  // Track whether initial route restoration has been attempted
  const initialRouteRestoredRef = useRef(false)

  // Semantic key for the last history entry we intentionally pushed/reconciled.
  // Excludes layout-only values (like panel proportions) so resize does not create history entries.
  const lastSemanticHistoryKeyRef = useRef('')

  const updateCanGoBackForward = useCallback(() => {
    setCanGoBack(historySeqRef.current > 0)
    setCanGoForward(historySeqRef.current < historyMaxSeqRef.current)
  }, [])

  const getSemanticHistoryKey = useCallback(() => {
    const panels = store.get(panelStackAtom)
    const focusedIdx = store.get(focusedPanelIndexAtom)
    const sidebarKey = buildRightSidebarParam(rightSidebarRef.current) ?? ''
    return buildSemanticHistoryKey({
      workspaceSlug,
      panelRoutes: panels.map(p => p.route),
      focusedPanelIndex: focusedIdx,
      sidebarParam: sidebarKey,
    })
  }, [store, workspaceSlug])

  // =========================================================================
  // URL SYNC (builds URL from current state, push or replace)
  // =========================================================================

  /**
   * Build the current URL from atom state and either push or replace.
   *
   * push=true: creates a new browser history entry (meaningful navigation)
   * push=false: updates the current entry (resize, auto-select, etc.)
   *
   * Also persists the URL per-workspace in localStorage for workspace switch restoration.
   */
  const syncUrl = useCallback((push: boolean = false) => {
    const panels = store.get(panelStackAtom)
    const focusedIdx = store.get(focusedPanelIndexAtom)
    if (panels.length === 0) return

    const focusedPanel = panels[focusedIdx] ?? panels[0]
    const url = new URL(window.location.href)

    // ?ws= workspace slug
    if (workspaceSlug) {
      url.searchParams.set('ws', workspaceSlug)
    }

    // ?route= is the focused panel's route
    url.searchParams.set('route', focusedPanel.route)

    // ?panels= encodes ALL panels in stack order
    if (panels.length > 1) {
      const encoded = panels.map(p => `${p.route}:${p.proportion.toFixed(4)}`).join(',')
      url.searchParams.set('panels', encoded)
    } else {
      url.searchParams.delete('panels')
    }

    // ?fi= is focused panel index (for multi-panel layouts)
    if (panels.length > 1) {
      url.searchParams.set('fi', String(focusedIdx))
    } else {
      url.searchParams.delete('fi')
    }

    // ?sidebar=
    const sidebarParam = buildRightSidebarParam(rightSidebarRef.current)
    if (sidebarParam) {
      url.searchParams.set('sidebar', sidebarParam)
    } else {
      url.searchParams.delete('sidebar')
    }

    const urlStr = url.toString()

    if (push) {
      const seq = nextHistorySeqRef.current++
      history.pushState({ seq }, '', urlStr)
      historySeqRef.current = seq
      historyMaxSeqRef.current = seq // Forward history discarded by browser
      updateCanGoBackForward()
    } else {
      history.replaceState({ ...history.state, seq: historySeqRef.current }, '', urlStr)
    }

    // Persist per-workspace URL for workspace switch restoration
    if (workspaceSlug) {
      storage.set(storage.KEYS.workspaceUrl, url.search, workspaceSlug)
    }
  }, [store, workspaceSlug, updateCanGoBackForward])

  const syncUrlRef = useRef(syncUrl)
  useEffect(() => { syncUrlRef.current = syncUrl }, [syncUrl])

  const maybePushHistoryForSemanticChange = useCallback(() => {
    const currentSemanticKey = getSemanticHistoryKey()
    if (currentSemanticKey === lastSemanticHistoryKeyRef.current) return

    syncUrlRef.current?.(true)
    lastSemanticHistoryKeyRef.current = currentSemanticKey
  }, [getSemanticHistoryKey])

  // replaceState sync when panel stack, focus, or sidebar changes (catches resize, etc.)
  const panelStack = useAtomValue(panelStackAtom)
  const focusedPanelId = useAtomValue(focusedPanelIdAtom)
  useEffect(() => {
    if (!initialRouteRestoredRef.current) return
    syncUrlRef.current(false)
  }, [panelStack, focusedPanelId, rightSidebar])

  // =========================================================================
  // ATOM SUBSCRIPTIONS FOR pushState (meaningful navigation)
  // =========================================================================

  // Panel stack changes: push history on add/remove/route change (NOT resize)
  useEffect(() => {
    let prevRoutes = store.get(panelStackAtom).map(p => p.route)
    const unsub = store.sub(panelStackAtom, () => {
      if (suppressPushRef.current || !initialRouteRestoredRef.current) return
      const currRoutes = store.get(panelStackAtom).map(p => p.route)
      if (currRoutes.length !== prevRoutes.length || !currRoutes.every((r, i) => r === prevRoutes[i])) {
        if (!pendingPushRef.current) {
          pendingPushRef.current = true
          queueMicrotask(() => { pendingPushRef.current = false; maybePushHistoryForSemanticChange() })
        }
      }
      prevRoutes = currRoutes
    })
    return unsub
  }, [store, maybePushHistoryForSemanticChange])

  // Focus changes: push history when active panel changes
  useEffect(() => {
    let prevFocusId = store.get(focusedPanelIdAtom)
    const unsub = store.sub(focusedPanelIdAtom, () => {
      if (suppressPushRef.current || !initialRouteRestoredRef.current) return
      const newFocusId = store.get(focusedPanelIdAtom)
      if (newFocusId !== prevFocusId) {
        if (!pendingPushRef.current) {
          pendingPushRef.current = true
          queueMicrotask(() => { pendingPushRef.current = false; maybePushHistoryForSemanticChange() })
        }
        prevFocusId = newFocusId
      }
    })
    return unsub
  }, [store, maybePushHistoryForSemanticChange])

  // Right sidebar changes: push history
  const prevSidebarTypeRef = useRef(rightSidebar?.type)
  useEffect(() => {
    if (rightSidebar?.type === prevSidebarTypeRef.current) return
    prevSidebarTypeRef.current = rightSidebar?.type
    if (suppressPushRef.current) return
    if (!initialRouteRestoredRef.current) return
    maybePushHistoryForSemanticChange()
  }, [rightSidebar, maybePushHistoryForSemanticChange])

  // =========================================================================
  // RECONCILE PANELS FROM URL PARAMS
  // =========================================================================

  /**
   * Parse URL search params and reconcile the panel stack + sidebar.
   * Uses reconcilePanelStackAtom for smart matching (preserves React keys).
   */
  const reconcileFromUrlParams = useCallback(
    (params: URLSearchParams) => {
      const initialRoute = params.get('route')
      const sidebarParam = params.get('sidebar') || undefined
      const panelsParam = params.get('panels')
      const focusedIndexParam = params.get('fi')

      // Restore right sidebar
      if (sidebarParam) {
        const parsed = parseRouteToNavigationState('allSessions', sidebarParam)
        if (parsed?.rightSidebar) {
          setRightSidebar(parsed.rightSidebar)
        } else {
          setRightSidebar(undefined)
        }
      } else {
        setRightSidebar(undefined)
      }

      // Parse panel entries from URL
      let entries: { route: ViewRoute; proportion: number }[] = []
      let focusedIndex = 0

      if (panelsParam) {
        // Canonical format: ?panels= contains ALL panels, ?fi= is focused index.
        // We intentionally no longer support older mixed route/panels formats.
        entries = panelsParam.split(',').filter(Boolean).map(entry => {
          const colonIdx = entry.lastIndexOf(':')
          if (colonIdx > 0) {
            const proportion = parseFloat(entry.slice(colonIdx + 1))
            if (!isNaN(proportion) && proportion > 0 && proportion < 1) {
              const rawRoute = entry.slice(0, colonIdx) as ViewRoute
              const route = normalizePanelRouteForReconcile(rawRoute, (state) => resolveAutoSelectionRef.current(state))
              return { route, proportion }
            }
          }
          const rawRoute = entry as ViewRoute
          const route = normalizePanelRouteForReconcile(rawRoute, (state) => resolveAutoSelectionRef.current(state))
          return { route, proportion: 0 }
        })

        const hasProportions = entries.some(e => e.proportion > 0)
        if (!hasProportions) {
          const equal = 1 / entries.length
          entries.forEach(e => { e.proportion = equal })
        } else {
          const total = entries.reduce((s, e) => s + e.proportion, 0)
          if (total > 0 && Math.abs(total - 1) > 0.001) {
            entries.forEach(e => { e.proportion = e.proportion / total })
          }
        }

        focusedIndex = focusedIndexParam != null ? (parseInt(focusedIndexParam, 10) || 0) : 0
      } else if (initialRoute) {
        // Single panel from ?route=
        const navState = parseRouteToNavigationState(initialRoute)
        if (navState) {
          const finalRoute = ('details' in navState && navState.details)
            ? (initialRoute as ViewRoute)
            : (buildRouteFromNavigationState(resolveAutoSelectionRef.current(navState)) as ViewRoute)
          entries = [{ route: finalRoute, proportion: 1 }]
        }
      }

      if (entries.length > 0) {
        store.set(reconcilePanelStackAtom, { entries, focusedIndex })
      }
    },
    [store]
  )

  // Keep ref fresh for use in event handlers / effects that capture stale closures
  const reconcileFromUrlParamsRef = useRef(reconcileFromUrlParams)
  useEffect(() => { reconcileFromUrlParamsRef.current = reconcileFromUrlParams }, [reconcileFromUrlParams])

  // =========================================================================
  // EMPTY SESSION CLEANUP (reactive — covers navigate, close tab, etc.)
  // =========================================================================

  // Track which session IDs are visible across all panels. When a session ID
  // disappears (navigate away, close tab, Cmd+W), check if it was empty and
  // auto-delete it. This is the single codepath for all navigate-away cleanup.
  const prevVisibleSessionIdsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    const currentIds = new Set<string>()
    for (const entry of panelStack) {
      const sessionId = parseSessionIdFromRoute(entry.route)
      if (sessionId) currentIds.add(sessionId)
    }

    // Only check after we've seen at least one set of IDs
    // (skip first render to avoid false positives during initialization)
    if (onAutoDeleteEmptySession && prevVisibleSessionIdsRef.current.size > 0) {
      for (const prevId of prevVisibleSessionIdsRef.current) {
        if (!currentIds.has(prevId)) {
          const meta = store.get(sessionMetaMapAtom).get(prevId)
          const isEmpty = meta && !meta.lastFinalMessageId && !meta.name && !meta.isProcessing
          const hasDraft = getDraft?.(prevId)?.trim()
          if (isEmpty && !hasDraft) {
            onAutoDeleteEmptySession(prevId)
          }
        }
      }
    }

    prevVisibleSessionIdsRef.current = currentIds
  }, [panelStack, onAutoDeleteEmptySession, store, getDraft])

  // =========================================================================
  // SESSION SELECTION SYNC
  // =========================================================================

  // Keep the global session selection in sync with the focused panel
  useEffect(() => {
    if (isSessionsNavigation(navigationState) && navigationState.details) {
      setSession({ selected: navigationState.details.sessionId })
      if (workspaceId) {
        // Only persist if the session belongs to this workspace (prevents cross-workspace
        // pollution during workspace switch, when workspaceId changed but navigationState
        // still reflects the old workspace's focused panel)
        const meta = store.get(sessionMetaMapAtom).get(navigationState.details.sessionId)
        // POO-205 §10: while a project tab is active the write is project-scoped AND
        // restricted to that project's sessions — a foreign session must never become
        // the project's resumed selection (project B never resumes project A's chat).
        const matchesProject = !activeProjectId || meta?.projectId === activeProjectId
        if (meta && meta.workspaceId === workspaceId && matchesProject) {
          storage.set(
            storage.KEYS.lastSelectedSessionId,
            navigationState.details.sessionId,
            activeProjectId ? `${workspaceId}:project:${activeProjectId}` : workspaceId,
          )
        }
      }
    }
  }, [navigationState, setSession, workspaceId, activeProjectId, store])

  // =========================================================================
  // HELPERS
  // =========================================================================

  // Helper: Filter sessions by SessionFilter
  // Always excludes hidden sessions - they should never appear in navigation
  // POO-205 §10: while a project tab is active the SAME visibility gate the
  // sidebar uses applies here — sessions outside the active project do not
  // exist for sessions navigation (auto-select, last-selected validation).
  const filterSessionsByFilter = useCallback(
    (filter: SessionFilter): SessionMeta[] => {
      // First filter out hidden sessions - they should never appear in any view
      const visibleSessions = sessionMetas.filter(
        s => !s.hidden
          && (!workspaceId || s.workspaceId === workspaceId)
          && (!activeProjectId || s.projectId === activeProjectId)
      )

      return visibleSessions.filter((session) => {
        switch (filter.kind) {
          case 'allSessions':
            return session.isArchived !== true
          case 'flagged':
            return session.isFlagged === true && session.isArchived !== true
          case 'archived':
            return session.isArchived === true
          case 'state':
            return session.sessionStatus === filter.stateId && session.isArchived !== true
          case 'label': {
            if (session.isArchived === true) return false
            if (!session.labels?.length) return false
            if (filter.labelId === '__all__') return true
            return session.labels.some(l => l === filter.labelId || l.startsWith(`${filter.labelId}::`))
          }
          case 'view':
            if (session.isArchived === true) return false
            return true
          default:
            return false
        }
      })
    },
    [sessionMetas, workspaceId, activeProjectId]
  )

  const getFirstSessionId = useCallback(
    (filter: SessionFilter): string | null => {
      const filtered = filterSessionsByFilter(filter)
      return filtered[0]?.id ?? null
    },
    [filterSessionsByFilter]
  )

  const getLastSelectedSessionId = useCallback(
    (filter: SessionFilter): string | null => {
      if (!workspaceId) return null
      // POO-205 §10: the project tab carries ITS OWN last selection — one
      // project never resumes the other's chat. Personal-space behavior is
      // unchanged (plain workspaceId scope).
      const storedId = storage.get<string | null>(
        storage.KEYS.lastSelectedSessionId,
        null,
        activeProjectId ? `${workspaceId}:project:${activeProjectId}` : workspaceId
      )
      if (!storedId) return null
      const filtered = filterSessionsByFilter(filter)
      return filtered.some(session => session.id === storedId) ? storedId : null
    },
    [workspaceId, activeProjectId, filterSessionsByFilter]
  )

  const getFirstSourceSlug = useCallback(
    (filter?: SourceFilter | null): string | null => {
      if (!filter) {
        return sources[0]?.config.slug ?? null
      }
      const filtered = sources.filter(s => s.config.type === filter.sourceType)
      return filtered[0]?.config.slug ?? null
    },
    [sources]
  )

  const getFirstSkillSlug = useCallback(
    (): string | null => {
      return skills[0]?.slug ?? null
    },
    [skills]
  )

  // =========================================================================
  // AUTO-SELECTION (pure computation, no side effects)
  // =========================================================================

  /**
   * POO-205 §10: the sessions auto-select fallback, shared by
   * resolveAutoSelection and the auto-select-on-load effect. While a project
   * tab is active the order is: the project's stored last selection → the
   * project's most recent REAL conversation (an empty session is not
   * history) → null, which lands the project empty state. filtered[0] is
   * never the project fallback — it could be a never-messaged draft session.
   */
  const resolveSessionsFallback = useCallback(
    (filter: SessionFilter): string | null => {
      const lastSelectedSessionId = getLastSelectedSessionId(filter)
      if (lastSelectedSessionId) return lastSelectedSessionId
      if (activeProjectId) {
        const recent = selectProjectSessionByProjectId(sessionMetas, activeProjectId)
        return recent.kind === 'recent' ? recent.sessionId : null
      }
      return getFirstSessionId(filter)
    },
    [getLastSelectedSessionId, activeProjectId, sessionMetas, getFirstSessionId]
  )

  /**
   * Resolve auto-selection for a NavigationState.
   * When navigating to a filter without explicit details, auto-select the
   * first available item. Returns the final state (no side effects).
   */
  const resolveAutoSelection = useCallback(
    (newState: NavigationState, options?: { skipAutoSelect?: boolean }): NavigationState => {
      let nextState = newState

      // Validate session exists in current workspace (local or remote ID).
      // POO-205 §10: while a project tab is active the session must ALSO
      // belong to that project — anything else is a cross-project leak.
      // C4: the active project is read from the bus AT CALL TIME — a session
      // focus that first activates a project tab and then navigates runs in
      // one synchronous pass, before the bridge effect republishes the bus.
      if (isSessionsNavigation(nextState) && nextState.details) {
        const freshMetaMap = store.get(sessionMetaMapAtom)
        const meta = freshMetaMap.get(nextState.details.sessionId)
        const currentProjectId = getActiveProjectRaw()?.projectId ?? null
        const matchesWorkspace = !workspaceId
          || meta?.workspaceId === workspaceId
          || (remoteWorkspaceId && meta?.workspaceId === remoteWorkspaceId)
        const matchesProject = !currentProjectId || meta?.projectId === currentProjectId
        if (!meta || !matchesWorkspace || !matchesProject) {
          nextState = { ...nextState, details: null }
        }
      }

      // Sessions: auto-select last/first session
      if (isSessionsNavigation(nextState) && !nextState.details && !options?.skipAutoSelect) {
        const fallbackSessionId = resolveSessionsFallback(nextState.filter)
        if (fallbackSessionId) {
          return { ...nextState, details: { type: 'session', sessionId: fallbackSessionId } }
        }
        return nextState
      }

      // Sources: auto-select first source
      if (isSourcesNavigation(nextState) && !nextState.details && !options?.skipAutoSelect) {
        const firstSourceSlug = getFirstSourceSlug(nextState.filter)
        if (firstSourceSlug) {
          return { ...nextState, details: { type: 'source', sourceSlug: firstSourceSlug } }
        }
        return nextState
      }

      // Skills: auto-select first skill
      if (isSkillsNavigation(nextState) && !nextState.details && !options?.skipAutoSelect) {
        const firstSkillSlug = getFirstSkillSlug()
        if (firstSkillSlug) {
          return { ...nextState, details: { type: 'skill', skillSlug: firstSkillSlug } }
        }
        return nextState
      }

      return nextState
    },
    [store, workspaceId, remoteWorkspaceId, resolveSessionsFallback, getFirstSourceSlug, getFirstSkillSlug]
  )

  // Ref keeps resolveAutoSelection fresh for reconcileFromUrlParams (defined earlier in the file)
  const resolveAutoSelectionRef = useRef(resolveAutoSelection)
  useEffect(() => { resolveAutoSelectionRef.current = resolveAutoSelection }, [resolveAutoSelection])

  // =========================================================================
  // POO-205 C4 (R3/R4/F): ENTERPRISE CHAT-ENTRY SPLIT + SESSION FOCUS
  // =========================================================================

  // Late-bound navigate: the chat-entry helpers run BEFORE navigate is
  // declared (handleActionNavigation → new-session needs the split), and
  // navigate itself depends on handleActionNavigation — a ref breaks the
  // declaration cycle (same pattern as resolveAutoSelectionRef above).
  const navigateRef = useRef<(route: Route, options?: NavigateOptions) => void | Promise<void>>(() => {})

  /** Land the ACTIVE project's editable empty state — zero-write (R3): no
   * session is created until the first send. The empty-intent flag plus the
   * landed-project marker are both set inside navigate() so the landing
   * invariant and auto-select stay out of the way. C4-fix: for a project the
   * entry has to ACTIVATE first, the markers are armed before that
   * activation (routeEnterpriseNewSessionToTarget) — this navigate only
   * re-affirms them. */
  const landProjectEmptyState = useCallback(() => {
    void navigateRef.current(routes.view.allSessions(), { skipAutoSelect: true, projectEmptyIntent: true })
  }, [])

  /** POO-205 C4 (F); POO-269 D10: make sure a session's own project tab is
   * active before the session navigates — in EITHER committed space (only an
   * un-committed `null` window returns immediately, unchanged). Returns
   * false ONLY when the navigation must abort: the session's project is no
   * longer in the visible directory, or — a PERSONAL space — the session
   * carries no projectId at all (an un-migrated or corrupted-skipped session
   * cannot enter any project; it lands Home with the neutral not-ready
   * copy). The active project is read from the bus AT CALL TIME, so a tab
   * activation inside this function is already visible to the navigation
   * that follows. */
  const ensureProjectTabForSession = useCallback(async (sessionId: string): Promise<boolean> => {
    const spaceKind = store.get(committedSpaceKindAtom)
    if (spaceKind === null) return true

    let projectId = store.get(sessionMetaMapAtom).get(sessionId)?.projectId ?? null
    if (!projectId) {
      // F: the meta has not landed in the map yet — read the session list once.
      try {
        const sessions: Session[] = await window.electronAPI.getSessions()
        projectId = sessions.find(session => session.id === sessionId)?.projectId ?? null
      } catch {
        projectId = null
      }
    }
    if (!projectId) {
      if (spaceKind === 'personal') {
        // D10/D18: an un-migrated (or corrupted-skipped) personal session
        // belongs to NO project — 「请先创建或进入一个项目」 would mislead
        // (it cannot enter any project). Land Home with the neutral copy.
        store.set(activeTabIdAtom, HOME_TAB_ID)
        toast.error(t('topbar.chatEntry.sessionProjectNotReady'))
        return false
      }
      return true // enterprise: an unbound session navigates normally
    }

    const tabId = projectTabId(projectId)
    if (store.get(openTabsAtom).some(tab => tab.id === tabId)) {
      if (store.get(activeTabIdAtom) !== tabId) store.set(activateTabAtom, tabId)
      return true
    }

    // The project tab is closed: only a VISIBLE project may be reopened.
    const scope = productSpaceContext
    if (!scope) return true
    let project
    try {
      // POO-269 U7a: the read is the R2 union — the organization envelope
      // for an enterprise space; a personal space omits the enterprise id
      // (strict wire).
      const listInput: PmListProjectsInputR2 = scope.activeProductSpace.kind === 'enterprise'
        ? {
          accountId: scope.accountId,
          productSpaceId: scope.activeProductSpaceId,
          organizationEnterpriseId: scope.activeProductSpace.enterpriseId,
        }
        : {
          accountId: scope.accountId,
          productSpaceId: scope.activeProductSpaceId,
        }
      const response = await window.electronAPI.pmListProjects(listInput)
      project = response.projects.find(candidate => candidate.id === projectId)
    } catch {
      project = undefined
    }
    if (!project) {
      // POO-205 C9 (R12): the project left the directory — its tab CLOSES
      // with the reconciliation copy (the old code left the tab dangling
      // until manually closed). Home always; when no tab existed nothing
      // was closed, so the session-entry toast keeps the navigation face.
      const closed = closeProjectTabForLostProject(store, { projectId, workspaceId })
      if (!closed) toast.error(t('topbar.chatEntry.sessionProjectUnavailable'))
      store.set(activeTabIdAtom, HOME_TAB_ID)
      return false
    }
    // POO-269 D11: the wire row — enterprise or personal — enters renderer
    // state through the ONE normalization.
    await enterProjectLightweight(
      scope.accountId,
      toLightweightProjectInput(project, scope.activeProductSpaceId),
      store,
    )
    return true
  }, [store, t, productSpaceContext, workspaceId])

  /** POO-205 C4 (R3/R4); POO-269 D10/D18: the `action/new-session` landing
   * in EITHER committed space — reached from ⌘N/⌘⇧N, the native menu, the
   * account menu and deep links alike. Inside the project tab: the project's
   * own empty state (zero-write). Anywhere else: the most recent VISITED
   * project that is still visible, landed on ITS empty state; with no
   * accessible project, Home + a hint — 「请先创建或进入一个项目」 for an
   * enterprise space or a personal space that truly has no projects,
   * 「个人项目暂时不可用」 when the read failed with the not-serving-personal
   * verdict (D8's codes, carried out of the catch).
   *
   * C4-fix: the routing sequence lives in routeEnterpriseNewSessionToTarget
   * (tested); these ports own the provider side. The empty-state intent refs
   * are armed BEFORE the tab activates, so reopening the most recent project
   * (tab closed or open-but-not-focused) can no longer race the landing
   * invariant's transition into the project's latest conversation. */
  const routeEnterpriseNewSession = useCallback(async (
    prefillInput?: string,
    options?: { rethrowReadFailures?: boolean },
  ): Promise<{ outcome: EnterpriseChatEntryOutcome | null; enterPublished: unknown }> => {
    const scope = productSpaceContext
    if (!scope) return { outcome: null, enterPublished: undefined }
    // Destructured post-narrowing: the ports' closures would lose the
    // space-kind narrowing of scope.activeProductSpace.
    const { accountId, activeProductSpaceId } = scope
    const space = scope.activeProductSpace
    // D18: whether the (failed) directory read was the not-serving-personal
    // verdict — abortToHome reads it to pick the hint copy.
    let personalProjectsUnsupported = false
    // POO-433 (BUG-002): a non-D18 read failure is NOT "no projects" — record
    // it so the deep-link caller can answer `internal_error` instead of
    // pretending the directory is empty. The port still swallows it HERE (the
    // no-callback UI path — Home + the create/enter hint — must not change).
    let directoryReadError: unknown = null
    // POO-433 (review L2): whether the LAST enterProject port call published
    // the project. A 'project-empty' outcome with a FAILED publish means
    // nothing landed — the callback branch must answer `action_unavailable`,
    // never `awaiting_user`.
    let enterPublished: unknown
    const outcome = await routeEnterpriseNewSessionToTarget({
      spaceKind: space.kind,
      getActiveProjectId: () => getActiveProjectRaw()?.projectId ?? null,
      getActiveTab: () => store.get(activeTabAtom),
      getRecentProjectIds: () => readProjectVisitOrder(accountId).map(record => record.productSpaceId),
      listVisibleProjects: async () => {
        // HOME5F-01 (POO-543, review follow-up): the ENTERPRISE archived
        // partition read starts HERE, concurrently with the directory list
        // below. Its rows feed only the reconcile side effect — they never
        // decide the route — so its round-trip must not extend the ⌘N /
        // new-session landing path. The local trys keep a broken bridge layer
        // out of the catch below: a throw escaping there would stamp
        // `directoryReadError` (the POO-433 rethrowReadFailures caller would
        // answer `internal_error` for a read that actually succeeded) or abort
        // this entry to Home.
        let archivedReadPromise: Promise<ArchivedProjectsRead> | null = null
        if (space.kind === 'enterprise') {
          try {
            archivedReadPromise = fetchArchivedProjects({
              accountId,
              productSpaceId: activeProductSpaceId,
              organizationEnterpriseId: space.enterpriseId,
            })
          } catch {
            archivedReadPromise = Promise.resolve({ kind: 'failed' })
          }
        }
        try {
          // POO-269 U7a: the R2 union read — the organization envelope for an
          // enterprise space; the personal scope drops the enterprise id.
          const listInput: PmListProjectsInputR2 = space.kind === 'enterprise'
            ? { accountId, productSpaceId: activeProductSpaceId, organizationEnterpriseId: space.enterpriseId }
            : { accountId, productSpaceId: activeProductSpaceId }
          const response = await window.electronAPI.pmListProjects(listInput)
          personalProjectsUnsupported = false
          // POO-205 C9 (R12): this successful read is a directory authority
          // too — the same reconciliation the home load runs (a failed read
          // returns [] below and never reconciles). POO-562 S1 (复查): the
          // read's scope fences the last-active memory check as well.
          // HOME5F-01 (POO-543): an ENTERPRISE space reconciles against the
          // archived partition too — someone else archiving a project I hold
          // a tab on no longer closes it on entry; the tab survives with the
          // 「已归档」badge. The read carries the SAME scope as the list above
          // (an enterprise scope without the organization id would ride the
          // pm R2 union as PERSONAL and the fence refuses it). The three-way
          // gate is the home load's:
          // - ok         → the archived rows ride the reconcile (badge flips,
          //                an unlisted tab is truly gone and still closes);
          // - not-served → the partition is provably EMPTY — exactly the
          //                pre-POO-543 call, no keep;
          // - failed     → the partition is UNKNOWN — an unlisted LIVE tab
          //                must not close (keep-first; the badge waits for a
          //                later successful read).
          // A personal space keeps the plain reconcile: it has no archive
          // slice, its default list IS the whole directory.
          if (archivedReadPromise) {
            // The concurrent read is awaited before the reconcile so the tabs
            // still settle exactly once, after BOTH reads, in the same order
            // as before (ok → rows / failed → keep / not-served → plain).
            // `fetchArchivedProjects` never rejects (its own three-state
            // contract); the local try is the belt-and-braces defense described
            // at the promise creation above.
            let archivedRead: ArchivedProjectsRead
            try {
              archivedRead = await archivedReadPromise
            } catch {
              archivedRead = { kind: 'failed' }
            }
            if (archivedRead.kind === 'ok') {
              reconcileOpenProjectTabs(store, {
                visibleProjects: response.projects,
                archivedProjects: archivedRead.rows,
                workspaceId,
                accountId,
                organizationProductSpaceId: activeProductSpaceId,
              })
            } else if (archivedRead.kind === 'failed') {
              reconcileOpenProjectTabs(store, {
                visibleProjects: response.projects,
                workspaceId,
                keepUnlistedProjectTabs: true,
                accountId,
                organizationProductSpaceId: activeProductSpaceId,
              })
            } else {
              reconcileOpenProjectTabs(store, {
                visibleProjects: response.projects,
                workspaceId,
                accountId,
                organizationProductSpaceId: activeProductSpaceId,
              })
            }
          } else {
            reconcileOpenProjectTabs(store, {
              visibleProjects: response.projects,
              workspaceId,
              accountId,
              organizationProductSpaceId: activeProductSpaceId,
            })
          }
          // POO-269 D11/U7a: the wire rows of either contract normalize here —
          // a personal row enters the entry path without an enterprise id and
          // stamped with the committed personal space.
          return response.projects.map(project => toLightweightProjectInput(project, activeProductSpaceId))
        } catch (error) {
          // D18: the catch KEEPS the error code. The unavailable-personal
          // verdict only applies to a PERSONAL space — the same codes from an
          // enterprise read mean what they always meant there (e.g. a
          // `contract_version_unsupported` is the version face, not
          // 「个人项目暂时不可用」), so the flag stays false and abortToHome
          // keeps the create/enter hint.
          personalProjectsUnsupported = space.kind === 'personal'
            && isPersonalProjectsUnsupportedError(readRpcErrorCode(error))
          if (!personalProjectsUnsupported) directoryReadError = error
          return []
        }
      },
      abortToHome: () => {
        store.set(activeTabIdAtom, HOME_TAB_ID)
        toast.error(t(personalProjectsUnsupported
          ? 'topbar.chatEntry.personalProjectsUnavailable'
          : 'topbar.chatEntry.projectRequired'))
      },
      recordEmptyStateIntent: projectId => {
        emptyIntentProjectIdRef.current = projectId
        landedProjectIdRef.current = projectId
      },
      discardEmptyStateIntent: () => {
        emptyIntentProjectIdRef.current = null
        landedProjectIdRef.current = null
      },
      enterProject: async candidate => {
        const ref = await enterProjectLightweight(accountId, candidate, store)
        enterPublished = ref
        return ref
      },
      prefillInput,
      recordEmptyStatePrefill: (projectId, input) => {
        store.set(projectEmptyPrefillAtom, prev => ({
          draftKey: emptyDraftKey(accountId, activeProductSpaceId, projectId),
          input,
          nonce: (prev?.nonce ?? 0) + 1,
        }))
      },
      landEmptyState: landProjectEmptyState,
    })
    // POO-433: re-emit the recorded read failure AFTER the routing completed —
    // Home + the hint toast have already been applied, so the UI outcome is
    // unchanged. ONLY a callbackId caller opts in (it can answer
    // `internal_error` instead of pretending "no projects"); the no-callback
    // path keeps swallowing, or the floating-promise rejection goes unhandled.
    if (directoryReadError != null && options?.rethrowReadFailures) throw directoryReadError
    return { outcome, enterPublished }
  }, [landProjectEmptyState, productSpaceContext, store, t, workspaceId])

  /** POO-240 U3 (P6/m1): the KNOWN-project tail of routeEnterpriseNewSessionToTarget,
   * exposed through the context for the first-entry default-project hook — the
   * caller has already resolved WHICH project to open (the ensure command's
   * `created` result). The sequence itself is enterProjectLandedEmptyState
   * (enter-project.ts) — THE one tail implementation both this entry and the
   * C4 routing run; these ports own only the provider-private refs.
   * False when the committed scope is not an enterprise space or the entry
   * could not publish the project (the intent is unarmed, like C4, so a later
   * NORMAL entry keeps its full landing behavior). */
  const enterKnownProjectEmptyState = useCallback(async (project: EnterpriseChatEntryProject): Promise<boolean> => {
    const scope = productSpaceContext
    if (!scope || scope.activeProductSpace.kind !== 'enterprise') return false
    return enterProjectLandedEmptyState({
      project,
      recordEmptyStateIntent: projectId => {
        emptyIntentProjectIdRef.current = projectId
        landedProjectIdRef.current = projectId
      },
      discardEmptyStateIntent: () => {
        emptyIntentProjectIdRef.current = null
        landedProjectIdRef.current = null
      },
      enterProject: candidate => enterProjectLightweight(scope.accountId, candidate, store),
      landEmptyState: landProjectEmptyState,
    })
  }, [landProjectEmptyState, productSpaceContext, store])

  // =========================================================================
  // ACTION NAVIGATION
  // =========================================================================

  const handleActionNavigation = useCallback(
    async (parsed: ParsedRoute, options?: NavigateOptions) => {
      if (!workspaceId) return

      const callbackId = parsed.params.callbackId
      const reportActionResult = (result: Omit<DeepLinkActionResult, 'callbackId'>) => {
        if (!callbackId) return
        window.electronAPI.sendDeepLinkActionResult({ callbackId, ...result })
      }
      const reportActionError = (
        code: NonNullable<DeepLinkActionResult['error']>['code'],
        error?: unknown,
        message?: string,
      ) => {
        reportActionResult({
          error: {
            code,
            // U4: a latch-blocked send has no thrown error — the code speaks
            // for itself.
            message: message
              ?? (error instanceof Error
                ? error.message
                : error != null ? String(error) : code),
          },
        })
      }

      switch (parsed.name) {
        case 'new-session': {
          // POO-205 C4 (R3/R4); POO-269 D10: in EITHER committed space a
          // new-chat request NEVER creates a session — it lands a project
          // empty state (project tab) / the recent visible project (other
          // tabs) / Home + hint. Only an un-committed `null` window (local
          // account, pre-hydration) keeps the legacy direct creation. No
          // empty session is ever persisted (R3 存量空会话不删).
          if (store.get(committedSpaceKindAtom) !== null) {
            // POO-433 (BUG-002): a callbackId caller used to wait out the
            // full 30-minute bridge TTL here (nothing was ever reported).
            // Answer immediately and exactly once: landed on a project empty
            // state → `awaiting_user` (input placed, no session, no events
            // will follow); no accessible project (or no routable scope) →
            // `action_unavailable`; routing threw → `internal_error`. The
            // no-callbackId path below stays untouched.
            if (callbackId) {
              try {
                const { outcome, enterPublished } = await routeEnterpriseNewSession(parsed.params.input, { rethrowReadFailures: true })
                // POO-433 (review L2): 'project-empty' only counts as
                // `awaiting_user` when the entry actually PUBLISHED the
                // project — a failed publish landed nothing, so the page gets
                // `action_unavailable`, never a waiting receipt.
                const landedEmpty = outcome === 'in-project-empty'
                  || (outcome === 'project-empty' && enterPublished != null)
                if (landedEmpty) {
                  reportActionResult({ status: 'awaiting_user' })
                } else {
                  // POO-433 (review L4): when the space context never became
                  // available the routing silently no-ops — the client now
                  // reuses the existing generic「无法创建会话」toast instead
                  // of staying silent.
                  if (outcome === null) {
                    toast.error(t('toast.failedToCreateSession'))
                  }
                  reportActionError('action_unavailable', undefined, ACTION_UNAVAILABLE_MESSAGE)
                }
              } catch (error) {
                // Callers invoke this via floating promises — never rethrow,
                // or the rejection goes unhandled.
                console.error('[Navigation] committed-space new-session routing failed:', error)
                // POO-433 (review L5): the page gets the fixed wire copy — the
                // raw error text (e.g. a pmListProjects failure) stays in the
                // log, never travels to the third-party page.
                reportActionError('internal_error', undefined, INTERNAL_ERROR_MESSAGE)
              }
            } else {
              await routeEnterpriseNewSession(parsed.params.input)
            }
            break
          }
          try {
            const createOptions: import('../../shared/types').CreateSessionOptions = {}
            // POO-433 (BUG-002, review fix 2): is this link from OUTSIDE the
            // app? Only the deep-link listener sets `deeplinkOrigin` (from
            // main's payload; main already defaults to external and an absent
            // payload field fails safe the same way). In-app `navigate()`
            // callers (⌘N, empty states, sample prompts) leave it unset and
            // keep the normal resolution chain.
            const isExternalDispatch = options?.deeplinkOrigin === 'external'
            // A mode param only counts as EXPLICIT when it parses: missing,
            // empty, or an unknown value (e.g. `yolo`) is no mode at all.
            const parsedMode = parsed.params.mode ? parsePermissionMode(parsed.params.mode) : null
            if (callbackId) {
              if (parsedMode === 'allow-all') {
                createOptions.permissionMode = 'ask'
              } else if (parsedMode) {
                createOptions.permissionMode = parsedMode
              } else if (isExternalDispatch) {
                // POO-433 (review fix 2): an EXTERNAL link with no usable mode
                // used to inherit the resolution chain — whose factory default
                // is full access (`allow-all`). Keep the USER'S OWN default but
                // cap it at `ask` (same target as an explicit allow-all);
                // `safe` users are unaffected.
                createOptions.permissionMode = await resolveExternalDefaultPermissionMode(workspaceId)
              }
              // else (internal / in-app dispatch, no mode): POO-363 规则 03/05
              // — leave permissionMode unset so the normal resolution chain
              // applies (workspace default → global default), not a hardcoded
              // mode.
            } else if (parsedMode) {
              // Explicit mode on a no-callbackId link: main already clamped
              // allow-all/execute → ask for external sources.
              createOptions.permissionMode = parsedMode
            } else if (isExternalDispatch) {
              // POO-433 (review fix 2): same external default cap as above.
              createOptions.permissionMode = await resolveExternalDefaultPermissionMode(workspaceId)
            }
            if (parsed.params.workdir) {
              createOptions.workingDirectory = parsed.params.workdir as 'user_default' | 'none' | string
            }
            if (parsed.params.model) {
              createOptions.model = parsed.params.model
            }
            if (parsed.params.systemPrompt) {
              createOptions.systemPromptPreset = parsed.params.systemPrompt as 'default' | 'mini' | string
            }
            const session = await onCreateSession(workspaceId, createOptions)
            reportActionResult({ sessionId: session.id })

            if (parsed.params.name) {
              await window.electronAPI.sessionCommand(session.id, { type: 'rename', name: parsed.params.name })
            }

            if (parsed.params.status) {
              updateSessionMeta(session.id, { sessionStatus: parsed.params.status })
            }
            if (parsed.params.label) {
              updateSessionMeta(session.id, { labels: [parsed.params.label] })
            }

            if (parsed.params.status) {
              await window.electronAPI.sessionCommand(session.id, { type: 'setSessionStatus', state: parsed.params.status })
            }
            if (parsed.params.label) {
              await window.electronAPI.sessionCommand(session.id, { type: 'setLabels', labels: [parsed.params.label] })
            }

            // Determine navigation filter
            const filter: import('../../shared/types').SessionFilter =
              parsed.params.status ? { kind: 'state', stateId: parsed.params.status } :
              parsed.params.label ? { kind: 'label', labelId: parsed.params.label } :
              { kind: 'allSessions' }

            if (options?.newPanel) {
              // Open the new session in a new panel using lane-aware routing (pushPanel auto-focuses it)
              pushPanel({
                route: routes.view.allSessions(session.id) as ViewRoute,
                targetLaneId: options.targetLaneId,
                intent: 'explicit',
              })
            } else {
              // Navigate the focused panel to the new session
              const newState: NavigationState = {
                navigator: 'sessions',
                filter,
                details: { type: 'session', sessionId: session.id },
              }
              const route = buildRouteFromNavigationState(newState) as ViewRoute
              store.set(updateFocusedPanelRouteAtom, route)
              // Session selection sync handled by effect
            }

            // Parse badges from params
            let badges: ContentBadge[] | undefined
            if (parsed.params.badges) {
              try {
                badges = JSON.parse(parsed.params.badges) as ContentBadge[]
              } catch (e) {
                console.warn('[Navigation] Failed to parse badges param:', e)
              }
            }

            // Handle input: either auto-send or pre-fill
            if (parsed.params.input) {
              const shouldSend = parsed.params.send === 'true'
              if (shouldSend) {
                setTimeout(() => {
                  // U4: a latched access block (billing etc.) stops the send
                  // BEFORE any request — same guard as the composer — and the
                  // action callback still resolves exactly once.
                  if (isSendBlocked?.()) {
                    onApplySendBlocked?.(session.id, parsed.params.input!)
                    if (callbackId) {
                      reportActionError('rate_limited')
                    } else {
                      console.warn('[Navigation] Deep-link send blocked by chat access status')
                    }
                    return
                  }
                  // POO-177: capture the attempt at fire time — BEFORE the RPC,
                  // never after a catch — so a later failure names its own send.
                  const sendAttempt = onCaptureSendAttempt?.(session.id)
                  void window.electronAPI.sendMessage(
                    session.id,
                    parsed.params.input!,
                    undefined,
                    undefined,
                    badges ? { badges, invocationSource: 'desktop' } : { invocationSource: 'desktop' }
                  )
                    // POO-543 HOME5F-04: a settled send clears the session's
                    // residual failure prompt — the `.catch` below keeps its
                    // exact semantics (a rejection skips this handler).
                    .then(() => { onClearSendFailure?.(session.id) })
                    .catch(error => {
                      // U4: same failure pipeline as the composer — billing
                      // answers latch the banner, the draft stays recoverable.
                      onApplySendFailure?.(session.id, error, parsed.params.input!, sendAttempt)
                      if (callbackId) {
                        if (classifyActionCode(error) === 'rate_limited') {
                          reportActionError('rate_limited', error)
                        } else {
                          // POO-433 (review L-A): internal_error carries the
                          // fixed wire copy — the raw error text only goes to
                          // the log, never to the third-party page.
                          console.error('[Navigation] initial deep-link send failed:', error)
                          reportActionError('internal_error', undefined, INTERNAL_ERROR_MESSAGE)
                        }
                      } else {
                        console.warn('[Navigation] Failed to send initial deep-link message:', error)
                      }
                    })
                }, 100)
              } else if (onInputChange) {
                setTimeout(() => {
                  onInputChange(session.id, parsed.params.input!)
                }, 100)
              }
            }
          } catch (error) {
            // Callers invoke this via floating promises (deep link listener,
            // pending navigation) — never rethrow, or the rejection goes unhandled.
            console.error('[Navigation] new-session action failed:', error)
            if (callbackId) {
              // POO-433 (review L5): fixed wire copy; the raw error stays in
              // the log.
              reportActionError('internal_error', undefined, INTERNAL_ERROR_MESSAGE)
            } else {
              toast.error(t('toast.failedToCreateSession'))
            }
          }
          break
        }

        case 'send-message': {
          if (!callbackId || !parsed.id || !parsed.params.input) {
            reportActionResult({
              error: {
                code: 'invalid_action',
                message: 'send-message requires callbackId, sessionId, and input',
              },
            })
            break
          }

          // U4: a latched access block stops the send BEFORE any request —
          // same guard as the composer — and the action callback still
          // resolves exactly once.
          if (isSendBlocked?.()) {
            onApplySendBlocked?.(parsed.id, parsed.params.input)
            reportActionError('rate_limited')
            break
          }

          // POO-177: capture the attempt at fire time — BEFORE the RPC,
          // never after a catch — so a late failure names its own send.
          const sendAttempt = onCaptureSendAttempt?.(parsed.id)
          try {
            await window.electronAPI.sendMessage(parsed.id, parsed.params.input, undefined, undefined, { invocationSource: 'desktop' })
            // POO-543 HOME5F-04: the send settled — the session's residual
            // failure prompt is stale, same clear the composer path runs.
            onClearSendFailure?.(parsed.id)
            reportActionResult({ sessionId: parsed.id })
          } catch (error) {
            // U4: same failure pipeline as the composer — billing answers
            // latch the banner, the draft stays recoverable in-session.
            onApplySendFailure?.(parsed.id, error, parsed.params.input, sendAttempt)
            // SessionManager rejects with `Session ${id} not found` for missing
            // sessions; a billing rejection maps to the rate-limit action code;
            // anything else (transport, persistence, …) is internal.
            const message = error instanceof Error ? error.message : String(error)
            const isSessionNotFound = /session\b[^]*\bnot found/i.test(message)
            if (isSessionNotFound) {
              reportActionError('session_not_found', error)
            } else if (classifyActionCode(error) === 'rate_limited') {
              reportActionError('rate_limited', error)
            } else {
              // POO-433 (review L5): internal_error carries the fixed wire
              // copy; the raw error text only goes to the log.
              console.error('[Navigation] send-message action failed:', error)
              reportActionError('internal_error', undefined, INTERNAL_ERROR_MESSAGE)
            }
          }
          break
        }

        case 'rename-session':
          if (parsed.id && parsed.params.name) {
            await window.electronAPI.sessionCommand(parsed.id, { type: 'rename', name: parsed.params.name })
          }
          break

        case 'delete-session':
          if (parsed.id) {
            await window.electronAPI.deleteSession(parsed.id)
          }
          break

        case 'flag-session':
          if (parsed.id) {
            await window.electronAPI.sessionCommand(parsed.id, { type: 'flag' })
          }
          break

        case 'unflag-session':
          if (parsed.id) {
            await window.electronAPI.sessionCommand(parsed.id, { type: 'unflag' })
          }
          break

        case 'oauth':
          if (parsed.id) {
            await window.electronAPI.performOAuth({ sourceSlug: parsed.id })
          }
          break

        case 'delete-source':
          if (parsed.id) {
            await window.electronAPI.deleteSource(workspaceId, parsed.id)
          }
          break

        case 'set-mode':
          if (parsed.id && parsed.params.mode) {
            const parsedMode = parsePermissionMode(parsed.params.mode)
            if (!parsedMode) {
              console.warn('[Navigation] Invalid permission mode:', parsed.params.mode)
              break
            }
            await window.electronAPI.sessionCommand(
              parsed.id,
              { type: 'setPermissionMode', mode: parsedMode }
            )
          }
          break

        case 'copy':
          if (parsed.params.text) {
            await navigator.clipboard.writeText(parsed.params.text)
          }
          break

        default:
          reportActionResult({
            error: {
              code: 'invalid_action',
              message: `Unknown action: ${parsed.name}`,
            },
          })
          console.warn('[Navigation] Unknown action:', parsed.name)
      }
    },
    [workspaceId, onCreateSession, onInputChange, pushPanel, store, updateSessionMeta, t, isSendBlocked, onApplySendBlocked, onCaptureSendAttempt, onApplySendFailure, onClearSendFailure, routeEnterpriseNewSession]
  )

  // =========================================================================
  // NAVIGATE
  // =========================================================================

  const navigate = useCallback(
    async (route: Route, options?: NavigateOptions) => {
      // Reset auto-select suppression on any normal navigation
      if (!options?.skipAutoSelect) {
        suppressAutoSelectRef.current = false
      }

      // POO-205 C4 (R3): an explicit empty-state request IS the landing for
      // the project it names. Record the intent AND mark the project landed
      // (bus read at call time — an entry split may have activated the tab in
      // the same synchronous pass) so the invariant's transition branch cannot
      // yank the empty state back to the most recent conversation.
      if (options?.projectEmptyIntent) {
        const emptyIntentProjectId = getActiveProjectRaw()?.projectId ?? null
        emptyIntentProjectIdRef.current = emptyIntentProjectId
        if (emptyIntentProjectId) landedProjectIdRef.current = emptyIntentProjectId
      }

      const parsed = parseRoute(route)
      if (!parsed) {
        console.warn('[Navigation] Invalid route:', route)
        return
      }

      if (!isReady) {
        pendingNavigationRef.current = { parsed, options }
        return
      }

      // Handle actions (side effects)
      if (parsed.type === 'action') {
        await handleActionNavigation(parsed, options)
        return
      }

      // For view routes with newPanel: push a panel using lane-aware routing.
      //
      // Important distinction:
      // - explicit opens (intent='explicit') can target a specific lane
      // - implicit navigation (updateFocusedPanelRouteAtom path) applies lock/fallback
      // This mirrors VS Code-style "locked group" behavior.
      if (options?.newPanel) {
        pushPanel({
          route: route as ViewRoute,
          targetLaneId: options.targetLaneId,
          intent: 'explicit',
        })
        return
      }

      // POO-467 (B4): the bell's deep link carries the event's message as a
      // TRANSIENT query param (`allSessions/session/<id>?focusMessage=<mid>`).
      // Strip it into the focus atom BEFORE parsing — the compound parser has
      // no query support and would mangle the session id. The chat page picks
      // the target up (expand + scroll) and clears it once consumed; the
      // persisted panel route stays clean. POO-467 (m2 review): a navigation
      // WITHOUT the param clears any stale target — a deep link that never
      // got consumed must not fire on a later plain navigation.
      let routeForParse: string = route
      const queryIndex = route.indexOf('?')
      if (queryIndex > -1) {
        const focusParams = new URLSearchParams(route.slice(queryIndex + 1))
        const focusMessageId = focusParams.get('focusMessage')
        const focusSession = focusMessageId
          ? /\/session\/([^/?]+)/.exec(route.slice(0, queryIndex))
          : null
        if (focusMessageId && focusSession?.[1]) {
          store.set(pendingFocusMessageAtom, { sessionId: focusSession[1], messageId: focusMessageId })
        } else {
          store.set(pendingFocusMessageAtom, null)
        }
        routeForParse = route.slice(0, queryIndex)
      } else {
        store.set(pendingFocusMessageAtom, null)
      }

      // Parse route to NavigationState. Bare `settings` produces `subpage: null` —
      // navigator-only view in compact mode, App-page fallback on desktop. We
      // intentionally do NOT auto-redirect to the last-visited subpage; doing so
      // would defeat the compact-mode drill-in UX.
      const newNavState = parseRouteToNavigationState(routeForParse)

      // POO-205 C4 (F): a session focus in an enterprise space must land in
      // the session's OWN project tab (open it if needed). A project that is
      // no longer visible aborts the navigation entirely (Home + hint).
      if (
        newNavState
        && isSessionsNavigation(newNavState)
        && newNavState.details
        && !options?.projectEmptyIntent
      ) {
        const focused = await ensureProjectTabForSession(newNavState.details.sessionId)
        if (!focused) return
      }

      // Suppress auto-select effect
      if (options?.skipAutoSelect) {
        suppressAutoSelectRef.current = true
      }

      if (newNavState) {
        // Resolve auto-selection (pure — no side effects)
        const resolvedState = resolveAutoSelection(newNavState, options)
        const finalRoute = buildRouteFromNavigationState(resolvedState) as ViewRoute

        // Persist last selected session for auto-select on next visit.
        // POO-205 §10: project-scoped while a project tab is active (the
        // details were already validated against the active project above).
        // C4: the scope reads the bus AT CALL TIME (see resolveAutoSelection).
        if (isSessionsNavigation(resolvedState) && resolvedState.details && workspaceId) {
          const persistedProjectId = getActiveProjectRaw()?.projectId ?? null
          storage.set(
            storage.KEYS.lastSelectedSessionId,
            resolvedState.details.sessionId,
            persistedProjectId ? `${workspaceId}:project:${persistedProjectId}` : workspaceId
          )
        }

        // Update the focused panel's route (atom update is synchronous)
        // The panelStack atom subscription detects the route change and calls syncUrl(true)
        store.set(updateFocusedPanelRouteAtom, finalRoute)
      }
    },
    [isReady, handleActionNavigation, resolveAutoSelection, store, pushPanel, workspaceId, ensureProjectTabForSession]
  )

  // Late-bound navigate pointer for the C4 chat-entry helpers (see the ref's
  // declaration above). Keep it fresh on every identity change.
  useEffect(() => {
    navigateRef.current = navigate
  }, [navigate])

  // =========================================================================
  // BACK / FORWARD (browser history)
  // =========================================================================

  const goBack = useCallback(() => {
    history.back()
  }, [])

  const goForward = useCallback(() => {
    history.forward()
  }, [])

  // =========================================================================
  // POPSTATE HANDLER (browser back/forward)
  // =========================================================================

  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      // Update sequence tracking
      const eventSeq = event.state?.seq ?? 0
      historySeqRef.current = eventSeq
      updateCanGoBackForward()

      // Read state from URL (the browser already navigated to it)
      const params = new URLSearchParams(window.location.search)
      const wsSlug = params.get('ws')

      // Check if workspace changed
      if (wsSlug && wsSlug !== workspaceSlug && onSwitchWorkspaceBySlug) {
        // Workspace boundary crossed — trigger workspace switch
        // The workspace switch effect will handle reconciliation
        isPopstateSwitchRef.current = true
        onSwitchWorkspaceBySlug(wsSlug)
        return
      }

      if (!isSessionsReady) {
        // Session metadata is not initialized yet; initial restore will reconcile
        // current URL state once metadata is available.
        return
      }

      // Same workspace — reconcile panels from the URL
      suppressPushRef.current = true
      reconcileFromUrlParamsRef.current(params)
      lastSemanticHistoryKeyRef.current = getSemanticHistoryKey()
      requestAnimationFrame(() => {
        suppressPushRef.current = false
      })
    }

    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [workspaceSlug, onSwitchWorkspaceBySlug, updateCanGoBackForward, getSemanticHistoryKey, isSessionsReady])

  // =========================================================================
  // WORKSPACE SWITCH
  // =========================================================================

  const previousWorkspaceSlugRef = useRef<string | null>(null)

  useEffect(() => {
    if (!workspaceId || !workspaceSlug || !isSessionsReady) return

    if (previousWorkspaceSlugRef.current === null) {
      // First mount — initial route restoration handles it
      previousWorkspaceSlugRef.current = workspaceSlug
      return
    }

    if (previousWorkspaceSlugRef.current === workspaceSlug) return
    previousWorkspaceSlugRef.current = workspaceSlug

    // Suppress pushState during reconciliation
    suppressPushRef.current = true

    if (isPopstateSwitchRef.current) {
      // Popstate-triggered: URL is already correct, just reconcile from it
      isPopstateSwitchRef.current = false
      reconcileFromUrlParamsRef.current(new URLSearchParams(window.location.search))
      lastSemanticHistoryKeyRef.current = getSemanticHistoryKey()
    } else {
      // UI-triggered: load stored URL for the new workspace, push history entry
      const savedSearch = storage.get<string>(storage.KEYS.workspaceUrl, '', workspaceSlug)

      const url = new URL(window.location.href)
      if (savedSearch) {
        // Replace all params with the saved workspace's URL
        url.search = savedSearch
      } else {
        // No saved state — default to allSessions
        for (const key of [...url.searchParams.keys()]) {
          url.searchParams.delete(key)
        }
        url.searchParams.set('ws', workspaceSlug)
        url.searchParams.set('route', 'allSessions')
      }

      // Push a new history entry for the workspace switch
      const seq = nextHistorySeqRef.current++
      history.pushState({ seq }, '', url.toString())
      historySeqRef.current = seq
      historyMaxSeqRef.current = seq
      updateCanGoBackForward()

      // Reconcile panels from the new URL
      reconcileFromUrlParamsRef.current(new URLSearchParams(url.search))
      lastSemanticHistoryKeyRef.current = getSemanticHistoryKey()
    }

    initialRouteRestoredRef.current = true

    requestAnimationFrame(() => {
      suppressPushRef.current = false
      lastSemanticHistoryKeyRef.current = getSemanticHistoryKey()
    })
  }, [workspaceId, workspaceSlug, store, updateCanGoBackForward, getSemanticHistoryKey, isSessionsReady])

  // =========================================================================
  // INITIAL ROUTE RESTORATION (CMD+R reload)
  // =========================================================================

  useEffect(() => {
    if (!canRunInitialRestore({
      isReady,
      isSessionsReady,
      workspaceId,
      initialRouteRestored: initialRouteRestoredRef.current,
    })) return
    initialRouteRestoredRef.current = true

    // Suppress pushState during initial restoration
    suppressPushRef.current = true

    const params = new URLSearchParams(window.location.search)

    // Reconcile panels + sidebar from current URL
    reconcileFromUrlParamsRef.current(params)
    lastSemanticHistoryKeyRef.current = getSemanticHistoryKey()

    // If nothing was in the URL, navigate to default
    if (!params.get('route') && !params.get('panels')) {
      navigate(routes.view.allSessions())
    }

    // Initialize history with seq=0 (replaceState so we don't create an extra entry)
    history.replaceState({ seq: 0 }, '', window.location.href)
    historySeqRef.current = 0
    historyMaxSeqRef.current = 0

    requestAnimationFrame(() => {
      suppressPushRef.current = false
      lastSemanticHistoryKeyRef.current = getSemanticHistoryKey()
    })
  }, [isReady, isSessionsReady, workspaceId, navigate, store, getSemanticHistoryKey])

  // =========================================================================
  // PENDING NAVIGATION
  // =========================================================================

  useEffect(() => {
    if (isReady && pendingNavigationRef.current) {
      const pending = pendingNavigationRef.current
      pendingNavigationRef.current = null

      if (pending.parsed.type === 'action') {
        handleActionNavigation(pending.parsed, pending.options)
        return
      }

      const routeStr = `${pending.parsed.name}${pending.parsed.id ? `/${pending.parsed.id}` : ''}`
      const navState = parseRouteToNavigationState(routeStr)
      if (navState) {
        const resolved = resolveAutoSelection(navState)
        const finalRoute = buildRouteFromNavigationState(resolved) as ViewRoute
        store.set(updateFocusedPanelRouteAtom, finalRoute)
      }
    }
  }, [isReady, handleActionNavigation, resolveAutoSelection, store])

  // =========================================================================
  // DEEP LINK LISTENER
  // =========================================================================

  useEffect(() => {
    if (!workspaceId) return

    const cleanup = window.electronAPI.onDeepLinkNavigate((nav: DeepLinkNavigation) => {
      if (nav.joinToken) return
      let route: string | null = null

      if (nav.view) {
        route = nav.view
      } else if (nav.action) {
        route = `action/${nav.action}`
        if (nav.actionParams?.id) {
          route += `/${nav.actionParams.id}`
        }
        const otherParams = { ...nav.actionParams }
        delete otherParams.id
        if (nav.callbackId) {
          otherParams.callbackId = nav.callbackId
        }
        if (Object.keys(otherParams).length > 0) {
          const params = new URLSearchParams(otherParams)
          route += `?${params.toString()}`
        }
      }

      if (route) {
        const navState = parseRouteToNavigationState(route)
        if (!navState && !route.startsWith('action/')) {
          toast.error(t('toast.invalidLink'), {
            description: t('toast.invalidLinkDesc'),
          })
          return
        }
        // POO-433 (BUG-002): main tags every deeplink:navigate payload with the
        // origin the URL entered main by (missing → external, fail safe). The
        // un-committed new-session branch reads it to clamp the default
        // permission for external links; in-app navigate() callers never set
        // it and keep the normal resolution chain.
        navigate(route as Route, {
          deeplinkOrigin: nav.origin === 'internal' ? 'internal' : 'external',
        })
      }
    })

    return cleanup
  }, [workspaceId, navigate])

  // =========================================================================
  // INTERNAL NAVIGATION EVENT LISTENER
  // =========================================================================

  useEffect(() => {
    const handleNavigateEvent = (event: Event) => {
      const customEvent = event as CustomEvent<{ route: Route; newPanel?: boolean; targetLaneId?: 'main'; skipAutoSelect?: boolean }>
      if (customEvent.detail?.route) {
        const { route: r, newPanel, targetLaneId, skipAutoSelect } = customEvent.detail
        navigate(r, newPanel || skipAutoSelect ? { newPanel, targetLaneId, skipAutoSelect } : undefined)
      }
    }

    window.addEventListener(NAVIGATE_EVENT, handleNavigateEvent)
    return () => {
      window.removeEventListener(NAVIGATE_EVENT, handleNavigateEvent)
    }
  }, [navigate])

  // =========================================================================
  // SIDEBAR HELPERS
  // =========================================================================

  const updateRightSidebar = useCallback((panel: RightSidebarPanel | undefined) => {
    setRightSidebar(panel)
    // pushState handled by the rightSidebar change effect
  }, [])

  const toggleRightSidebar = useCallback((panel?: RightSidebarPanel) => {
    const currentSidebar = rightSidebarRef.current
    const newPanel = panel || (currentSidebar && currentSidebar.type !== 'none'
      ? { type: 'none' as const }
      : { type: 'none' as const })
    updateRightSidebar(newPanel)
  }, [updateRightSidebar])

  // =========================================================================
  // PRESERVE-FILTER NAVIGATION HELPERS
  // =========================================================================

  const navigateToSource = useCallback((sourceSlug?: string) => {
    if (isSourcesNavigation(navigationState) && navigationState.filter?.kind === 'type') {
      switch (navigationState.filter.sourceType) {
        case 'api':
          navigate(routes.view.sourcesApi(sourceSlug))
          return
        case 'mcp':
          navigate(routes.view.sourcesMcp(sourceSlug))
          return
        case 'local':
          navigate(routes.view.sourcesLocal(sourceSlug))
          return
      }
    }
    navigate(routes.view.sources(sourceSlug ? { sourceSlug } : undefined))
  }, [navigationState, navigate])

  const navigateToSession = useCallback((sessionId: string) => {
    if (!isSessionsNavigation(navigationState)) {
      navigate(routes.view.allSessions(sessionId))
      return
    }

    const filter = navigationState.filter
    switch (filter.kind) {
      case 'allSessions':
        navigate(routes.view.allSessions(sessionId))
        break
      case 'flagged':
        navigate(routes.view.flagged(sessionId))
        break
      case 'archived':
        navigate(routes.view.archived(sessionId))
        break
      case 'state':
        navigate(routes.view.state(filter.stateId, sessionId))
        break
      case 'label':
        navigate(routes.view.label(filter.labelId, sessionId))
        break
      case 'view':
        navigate(routes.view.view(filter.viewId, sessionId))
        break
      default:
        navigate(routes.view.allSessions(sessionId))
    }
  }, [navigationState, navigate])

  // =========================================================================
  // AUTO-SELECT ON SESSION LOAD
  // =========================================================================

  useEffect(() => {
    if (suppressAutoSelectRef.current) return
    if (!isReady || !workspaceId) return
    // Don't auto-select when panel stack is empty (user closed all panels)
    if (store.get(panelStackAtom).length === 0) return
    if (!isSessionsNavigation(navigationState) || navigationState.details) return
    // POO-205 C4 (R3): an explicit empty-state intent for the active project
    // keeps this effect out — the user asked for the empty state, not for the
    // most recent conversation.
    if (emptyIntentProjectIdRef.current !== null && emptyIntentProjectIdRef.current === activeProjectId) return

    const fallbackSessionId = resolveSessionsFallback(navigationState.filter)
    if (!fallbackSessionId) return

    navigateToSession(fallbackSessionId)
  }, [
    isReady,
    workspaceId,
    activeProjectId,
    navigationState,
    resolveSessionsFallback,
    navigateToSession,
  ])

  // =========================================================================
  // PROJECT LANDING INVARIANT (POO-205 §10 — NavigationProvider is the ONLY
  // enforcement point)
  // =========================================================================

  // While a project tab is active, the focused session must belong to THAT
  // project. `landedProjectIdRef` (declared beside emptyIntentProjectIdRef)
  // separates the two regimes:
  // - PROJECT TRANSITION (entering, tab A ⇄ B, restart restore): the landing
  //   runs NO MATTER which navigator the panel is showing — sources/skills/
  //   settings must not survive a project switch (C3-fix).
  // - WITHIN one project: the invariant stays surgical — it only corrects a
  //   foreign session inside the sessions navigator, so pages the user opened
  //   inside the project are never yanked back.
  // The correction lands stored project selection → most recent real
  // conversation → the project empty state (skipAutoSelect — never a
  // fabricated selection, never a created session). A session the user just
  // clicked still wins: its known meta belongs to the project.
  useEffect(() => {
    if (!activeProjectId) {
      // Home / non-project tab: forget the landed project so re-entering the
      // SAME project re-runs its landing; the empty-state intent dies with it.
      landedProjectIdRef.current = null
      emptyIntentProjectIdRef.current = null
      return
    }
    // Not ready → don't record the project; the next pass re-decides.
    if (!isReady || !isSessionsReady || !workspaceId) return

    const isSessions = isSessionsNavigation(navigationState)
    const detailsSessionId = isSessionsNavigation(navigationState)
      ? (navigationState.details?.sessionId ?? null)
      : null
    // The landing always targets the allSessions view, so a panel sitting on
    // another navigator reads the stored selection under THAT filter.
    const landingFilter: SessionFilter = isSessionsNavigation(navigationState)
      ? navigationState.filter
      : { kind: 'allSessions' }
    const detailsMeta = detailsSessionId ? sessionMetaMap.get(detailsSessionId) : undefined
    const details: ProjectFocusedSession = !detailsSessionId
      ? 'none'
      : detailsMeta === undefined
        // A session whose metadata has not arrived yet is never yanked within
        // a project — a freshly created session navigates BEFORE its meta
        // lands in the map. A just-switched project gets no such pass: an
        // unknown meta cannot vouch for the new project.
        ? 'unknown'
        : detailsMeta.projectId === activeProjectId
          ? 'mine'
          : 'foreign'

    const storedId = getLastSelectedSessionId(landingFilter)
    // POO-430 U2 (home continue card): a continue click parks a one-shot
    // landing target that MUST win this pass — the project's most recent real
    // conversation, not the stored selection. Consumed here (exactly one pass
    // ever sees it), and honored only while it still resolves to a visible
    // conversation of THIS project (deleted/archived/foreign targets degrade
    // to the standard landing). Callers that never park a target keep the
    // byte-identical stored-selection semantics below.
    const forcedTargetSessionId = consumeProjectLandingTargetSession(activeProjectId)
    let landing = resolveProjectLanding(sessionMetas, activeProjectId, storedId)
    let forcedLanding = false
    if (forcedTargetSessionId !== null) {
      const forcedMeta = sessionMetas.find(meta =>
        meta.id === forcedTargetSessionId
        && meta.projectId === activeProjectId
        && !meta.hidden
        && meta.isArchived !== true
      )
      if (forcedMeta) {
        landing = { kind: 'session', sessionId: forcedTargetSessionId, source: 'recent' }
        // Already focused on the target conversation: nothing to navigate —
        // record the landing like the surgical same-project pass would.
        forcedLanding = detailsSessionId !== forcedTargetSessionId
      }
    }
    const transition = landedProjectIdRef.current !== activeProjectId
    // POO-205 C4 (R3): the explicit empty-state intent is PROJECT-BOUND — it
    // only shields the project it was requested for, and any session focus
    // inside the project retires it immediately.
    const emptyIntent = emptyIntentProjectIdRef.current !== null
      && emptyIntentProjectIdRef.current === activeProjectId
    if (details !== 'none') emptyIntentProjectIdRef.current = null
    if (!shouldLandProject({
      transition,
      isSessions,
      details,
      hasLandingSession: landing.kind === 'session',
      emptyIntent,
      panelStackEmpty: focusedRoute === null,
    }) && !forcedLanding) {
      // A forced landing bypasses the same-project surgical rules by design:
      // the continue click explicitly asked for THIS conversation.
      landedProjectIdRef.current = activeProjectId
      return
    }

    landedProjectIdRef.current = activeProjectId
    if (landing.kind === 'empty') {
      // The empty project's landing IS details=null; skipAutoSelect keeps the
      // navigate from fabricating a selection (and this from re-running
      // forever — details stays null, the next pass is same-project 'none').
      navigate(routes.view.allSessions(), { skipAutoSelect: true })
      return
    }
    navigate(routes.view.allSessions(landing.sessionId))
  }, [
    activeProjectId,
    isReady,
    isSessionsReady,
    workspaceId,
    focusedRoute,
    navigationState,
    sessionMetaMap,
    sessionMetas,
    getLastSelectedSessionId,
    navigate,
  ])

  // =========================================================================
  // CONTEXT VALUE
  // =========================================================================

  // POO-416 C2: the context value is memoized so a re-render of the provider
  // caused by UNRELATED state (e.g. the sessionMetaMapAtom updates it
  // subscribes to at :233) keeps the same value identity, and every
  // useNavigation() consumer skips its re-render. The dependency list carries
  // ALL value members — any member that truly changes must produce a new
  // value object (locked by the navigation-context-value identity test).
  const navigationContextValue = useMemo(() => ({
    navigate,
    isReady,
    navigationState,
    canGoBack,
    canGoForward,
    goBack,
    goForward,
    updateRightSidebar,
    toggleRightSidebar,
    navigateToSource,
    navigateToSession,
    enterKnownProjectEmptyState,
  }), [navigate, isReady, navigationState, canGoBack, canGoForward, goBack, goForward, updateRightSidebar, toggleRightSidebar, navigateToSource, navigateToSession, enterKnownProjectEmptyState])

  return (
    <NavigationContext.Provider value={navigationContextValue}>
      {children}
    </NavigationContext.Provider>
  )
}

/**
 * Hook to access navigation functions
 */
export function useNavigation() {
  const context = useContext(NavigationContext)
  if (!context) {
    throw new Error('useNavigation must be used within NavigationProvider')
  }
  return context
}

/**
 * Hook to access just the navigation state
 */
export function useNavigationState(): NavigationState {
  const { navigationState } = useNavigation()
  return navigationState
}
