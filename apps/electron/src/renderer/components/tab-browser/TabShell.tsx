import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { useAtomValue, useStore } from 'jotai'
import type { CircleReturnTargetIds } from '@polo-ai/shared/protocol'
import { TabContent } from './TabContent'
import { TopBar } from '@/components/app-shell/TopBar'
import { GlobalSettingsSurface } from '@/components/app-shell/GlobalSettingsSurface'
import { rightPaneGlobalSettingsSuspendAtom } from '@/atoms/right-pane-suspension'
import { useTabShell } from '@/context/TabShellContext'
import { useNarrowViewport, WindowWidthGuard } from '@/components/product-space/WindowWidthGuard'
import { useClientMaterialScope } from '@/lib/client-workbench-style'
import { GLOBAL_SETTINGS_EVENT, NAVIGATE_EVENT, navigate, routes } from '@/lib/navigate'
import {
  getGlobalSettingsSubpageFromRoute,
  shouldSurfaceAssistantForNavigate,
} from './settings-navigate'
import {
  DEFAULT_SETTINGS_SUBPAGE,
  getSettingsPageScope,
  type SettingsSubpage,
} from '../../../shared/settings-registry'
import {
  cycleVisibleTab,
  POLO_APP_DEFINITION,
  resolveTabShortcutTarget,
} from '../../../shared/tab-browser-types'
import { committedSpaceKindAtom } from '@/atoms/tab-browser'
import { useWorkbenchReady } from '@/hooks/useWorkbenchReady'

interface TabShellProps {
  renderPolo: () => ReactNode
  /**
   * POO-100 C8 (P2-2, integration-owner authorized): the App-threaded A1
   * re-login entry for the circle-return account-mismatch recovery,
   * forwarded verbatim to TabContent → ClientHomeRouter → CircleDetailPage.
   * Strictly optional; unset keeps the panel's honest manual-recovery note.
   */
  onReauthenticateRequest?: (target: CircleReturnTargetIds | null) => void
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select'
}

export function TabShell({ renderPolo, onReauthenticateRequest }: TabShellProps) {
  const { activeTab, activeTabId, isReady, openTabs, activateHome, activateTab, closeTab, openApp } = useTabShell()
  // POO-205 C4, POO-269 D9: the committed-space kind gates the assistant
  // hand-offs — in ANY committed space (personal and enterprise alike) the
  // assistant tab does not exist as a surface. Only an uncommitted space
  // (null) keeps it.
  const committedSpaceKind = useAtomValue(committedSpaceKindAtom)
  const projectSpace = committedSpaceKind !== null
  // POO-125: the shell-level global (Polo-scope) settings surface. `null` is
  // closed. Owned HERE — above every tab — so opening it never switches the
  // active tab and never touches the assistant's route, and the explicit
  // 返回 hands the previous surface back unchanged. The keyed TabShellProvider
  // remount drops it on an account/ProductSpace switch.
  const [globalSettingsSubpage, setGlobalSettingsSubpage] = useState<SettingsSubpage | null>(null)
  // POO-105 默认浅色微透材质（Spec §13.14）：宿主根承载材质标记与派生令牌，
  // 深色/未标记宿主保持既有不透明样式。放在窄窗判定之前，hook 顺序不受早退影响。
  useClientMaterialScope()
  // Frozen narrow-window boundary (Review R38, restores the POO-41 contract):
  // at/below the frozen 640px line EVERY route fails closed to the frozen
  // WindowWidthGuard — the POO-41 authoritative 390x844 result is the guard
  // screen, not a narrow work surface. Hook order is untouched: the hook is
  // read before every early return and the decision renders after all hooks.
  const narrowViewport = useNarrowViewport()
  useWorkbenchReady(isReady && !narrowViewport)

  // POO-249 PROJ-UI-01 / M3-A: the PROJECT tab runs FRAMELESS on both desktop
  // and narrow (<768px) viewports — the TopBar steps aside entirely (pure modal
  // workspace; macOS stoplight clearance and window dragging are owned by the
  // leftmost visible column's own header/padding via app-shell stoplight wiring).
  // The guard keeps the surfaces that must keep the TopBar:
  // - `globalSettingsSubpage !== null` (⌘,): GlobalSettingsSurface anchors at
  //   `--content-top-offset` and owns a 返回 header — restoring the TopBar
  //   keeps that header clear of the traffic lights;
  // - Home / Polo / WebApp tabs always keep the unified workbench bar.
  const hideProjectTopBar = activeTab.type === 'project' && globalSettingsSubpage === null

  // Assistant-scope categories live in the assistant tab (their pages consume
  // workspace-scoped providers), so a hand-off from the global surface closes
  // it and lets the normal assistant-scope navigation take over.
  const handleGlobalSettingsSubpageSelect = useCallback((subpage: SettingsSubpage) => {
    if (getSettingsPageScope(subpage) === 'assistant') {
      // POO-205 C4 (X1), POO-269 D9: assistant-scope categories do not exist
      // in a committed space (no assistant surface to hand off to) — the
      // entry is filtered from the list, so a click here is a defensive close
      // only.
      setGlobalSettingsSubpage(null)
      if (projectSpace) return
      openApp(POLO_APP_DEFINITION)
      navigate(routes.view.settings(subpage))
      return
    }
    setGlobalSettingsSubpage(subpage)
  }, [openApp, projectSpace])

  // POO-205 C4 (X1): the global settings surface belongs to ONE tab's
  // context. Any tab change (click, ⌘-digit, ⌘⇧[ ], close, an entry-routing
  // hand-off) closes it — a stale surface must never cover the next tab.
  useEffect(() => {
    setGlobalSettingsSubpage(null)
  }, [activeTabId])

  // POO-368 U2 复查 (P2-4): the shell-level global settings face is the
  // FOURTH project sub-view overlay — while it is up (账户菜单 / ⌘, / 原生
  // 菜单 entry) the right pane must suspend and fold instantly, exactly like
  // the skills / prompts / settings-route overlays do (a live native view
  // beside the settings face is the same 残留 bug class). The flag lives
  // HERE (above every tab). FIX3 复查 (P1-5): it rides its OWN atom
  // (`rightPaneGlobalSettingsSuspendAtom`, OR-ed into the summaries) —
  // writing AppShell's `rightPaneProjectOverlaySuspendAtom` made the two
  // mounted bridges clobber each other's fact with their cleanup resets
  // (skills view open + settings opened/closed unfolded the pane). Each
  // writer now asserts its fact on its own atom; the OR merge does the rest.
  const store = useStore()
  const globalSettingsSurfaceOpen = globalSettingsSubpage !== null
  useEffect(() => {
    store.set(rightPaneGlobalSettingsSuspendAtom, globalSettingsSurfaceOpen)
    return () => {
      store.set(rightPaneGlobalSettingsSuspendAtom, false)
    }
  }, [globalSettingsSurfaceOpen, store])

  useEffect(() => {
    const root = document.documentElement
    // Scope-neutral pre-hydration (Review R33/R34): the process-global tab
    // atoms still hold the PREVIOUS scope's route until hydration completes —
    // never publish a stale route marker; leave the root marker neutral.
    if (!isReady) {
      delete root.dataset.activeTab
      return () => {
        delete root.dataset.activeTab
      }
    }
    root.dataset.activeTab = activeTab.type
    return () => {
      delete root.dataset.activeTab
    }
  }, [isReady, activeTab.type])

  useEffect(() => {
    // Scope-neutral pre-hydration (Review R33/R34): do not register the
    // deep-link handler with closures over the previous scope's tabs.
    if (!isReady) return
    return window.electronAPI.onDeepLinkNavigate((nav) => {
      // POO-125: a Polo-scope settings deep link (poloai://settings/...,
      // including the "open in new window" entries) shows the shell-level
      // global surface — it does not activate the assistant tab.
      const poloSettingsSubpage = getGlobalSettingsSubpageFromRoute(nav.view)
      if (poloSettingsSubpage) {
        setGlobalSettingsSubpage(poloSettingsSubpage)
        return
      }
      if (nav.view || nav.action || nav.joinToken || nav.tabType === 'polo') {
        // POO-205 C4, POO-269 D9: in a committed space the Polo tab is not a
        // surface — deep links must NOT activate it. `action/new-session` is
        // routed by NavigationContext's chat-entry split; a session deep
        // link's project tab is opened by NavigationContext's session-focus
        // handling.
        if (projectSpace) return
        const poloTab = openTabs.find((tab) => tab.type === 'polo')
        if (poloTab) activateTab(poloTab.id)
      }
    })
  }, [isReady, activateTab, openTabs, projectSpace])

  useEffect(() => {
    // POO-103: the account menu, the Polo app menu, Cmd+, and the native
    // Settings menu all dispatch from ABOVE NavigationProvider (the TopBar
    // sits inside TabShell). POO-125: global (Polo-scope) settings requests
    // open the shell-level surface here — same visibility contract as before,
    // but without dragging the user into the assistant tab. Re-requesting the
    // open subpage (Cmd+, again) closes it and hands the previous surface
    // back. Assistant-scope settings and `action/new-session` still surface
    // the Polo tab (openApp also restores a closed Polo tab).
    if (!isReady) return
    const openGlobalSettingsSubpage = (requested: SettingsSubpage | null) => {
      const subpage = requested ?? DEFAULT_SETTINGS_SUBPAGE
      setGlobalSettingsSubpage((prev) => (prev === subpage ? null : subpage))
    }
    const handleNavigate = (event: Event) => {
      const route = (event as CustomEvent<{ route?: unknown }>).detail?.route
      // Fail-closed fallback: a stray Polo-scope settings route (a call site
      // that still navigate()s instead of openGlobalSettings()) must produce a
      // visible global surface, not a silent change inside the hidden Polo tab.
      const poloSettingsSubpage = getGlobalSettingsSubpageFromRoute(route)
      if (poloSettingsSubpage) {
        openGlobalSettingsSubpage(poloSettingsSubpage)
        return
      }
      if (!shouldSurfaceAssistantForNavigate(route)) return
      // POO-205 §10: an active project tab IS the assistant surface for its
      // sessions. Surfacing the (org-hidden) Polo app here yanked the user out
      // of the project into the home surface on every 新建会话/会话选择 — the
      // home all-sessions navigator then shows every workspace session, which
      // is exactly the cross-project leak §10 forbids.
      if (activeTab?.type === 'project') return
      // POO-205 C4 (R4), POO-269 D9: in a committed space the Polo tab is not
      // a surface to surface. The `action/new-session` route is handled by
      // NavigationContext's chat-entry split (project empty state / recent
      // project / home hint); assistant-scope settings routes are unreachable
      // from the filtered global list and the Polo-tab guard snaps Home.
      if (projectSpace) return
      openApp(POLO_APP_DEFINITION)
    }
    const handleGlobalSettings = (event: Event) => {
      openGlobalSettingsSubpage((event as CustomEvent<{ subpage?: SettingsSubpage | null }>).detail?.subpage ?? null)
    }
    window.addEventListener(NAVIGATE_EVENT, handleNavigate)
    window.addEventListener(GLOBAL_SETTINGS_EVENT, handleGlobalSettings)
    return () => {
      window.removeEventListener(NAVIGATE_EVENT, handleNavigate)
      window.removeEventListener(GLOBAL_SETTINGS_EVENT, handleGlobalSettings)
    }
  }, [isReady, openApp, activeTab, projectSpace])

  useEffect(() => {
    // Scope-neutral pre-hydration (Review R33/R34): keyboard shortcuts stay
    // unregistered until the keyed provider establishes the new scope.
    if (!isReady) return
    const handleKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey
      if (!mod || event.altKey || isEditableTarget(event.target)) return

      if (event.key.toLowerCase() === 't') {
        event.preventDefault()
        activateHome()
        return
      }

      if (event.key.toLowerCase() === 'w') {
        event.preventDefault()
        closeTab(activeTabId)
        return
      }

      if (/^[1-9]$/.test(event.key)) {
        // POO-205 C4 (R6): ⌘1 = Home; ⌘2…⌘9 walk the VISIBLE strip order
        // (openTabs from the context already drops the committed-space
        // invisible Polo tab — POO-269 D9). The mapping is pure —
        // resolveTabShortcutTarget.
        const target = resolveTabShortcutTarget(Number(event.key), openTabs)
        if (target.kind === 'none') return
        event.preventDefault()
        if (target.kind === 'tab') activateTab(target.tabId)
        else activateHome()
        return
      }

      if (event.shiftKey && (event.key === '[' || event.key === ']')) {
        // POO-205 C4 (R6): the cycle runs over Home + the VISIBLE tabs only.
        event.preventDefault()
        const target = cycleVisibleTab(activeTabId, openTabs, event.key === ']' ? 1 : -1)
        if (target.kind === 'tab') activateTab(target.tabId)
        else activateHome()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isReady, activateHome, activateTab, activeTabId, closeTab, openTabs])

  // PRE-HYDRATION FAIL-CLOSED boundary (Review R33 security finding):
  // `openTabsAtom`/`activeTabAtom` are process-global and still hold the
  // PREVIOUS account/ProductSpace scope's tab titles, URLs and active route
  // until this keyed provider's hydration establishes the NEW scope. The
  // hook-order-safe early return renders a scope-neutral boundary on EVERY
  // width — the stale TabBar/TabContent/webview/active route can never be
  // mounted or displayed, and it must not resurface on scope switches.
  if (!isReady) {
    return (
      <div
        className="h-full min-h-0 bg-background"
        data-testid="shell-scope-loading"
      />
    )
  }

  // Narrow-route guard decision lives AFTER every hook in this component:
  // rendering the frozen guard must not change the hook count between
  // renders (React "fewer hooks" crash on route transitions).
  if (narrowViewport) {
    return <WindowWidthGuard />
  }

  return (
    // 材质作用域内 shell 根是唯一画布板：页面画布不再自绘不透明背景，
    // 93% 底板直接承在窗口原生材质上；未标记宿主保持 bg-background。
    <div
      className="relative h-full min-h-0 bg-background client-material-canvas"
      // POO-249 PROJ-UI-01: marks the frameless project tab — the document
      // stylesheet zeroes --content-top-offset on it so TabContent sits flush
      // at y = 0 (index.css, right after the :root declaration).
      data-project-frameless={hideProjectTopBar ? 'true' : undefined}
    >
      {/* The unified workbench bar (brand + tabs + space/account actions).
          Rendered inside the hydration gate: pre-hydration the boundary above
          returns first, so a stale previous-scope bar never surfaces.
          POO-249 PROJ-UI-01: the frameless desktop project tab renders NO bar
          and NO drag strip — a pure modal workspace. */}
      {!hideProjectTopBar && <TopBar />}
      <TabContent
        renderPolo={renderPolo}
        onReauthenticateRequest={onReauthenticateRequest}
      />
      {/* POO-125: the global (Polo-scope) settings surface. Mounted over the
          active tab's content — the tab keeps its state underneath, and 返回
          (or Cmd+, again) closes it, handing that surface back unchanged. */}
      {globalSettingsSubpage !== null && (
        <GlobalSettingsSurface
          subpage={globalSettingsSubpage}
          onSelectSubpage={handleGlobalSettingsSubpageSelect}
          onClose={() => setGlobalSettingsSubpage(null)}
        />
      )}
    </div>
  )
}
