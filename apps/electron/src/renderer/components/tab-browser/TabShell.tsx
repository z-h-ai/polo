import { useEffect, type ReactNode } from 'react'
import { useAtomValue, useStore } from 'jotai'
import type { CircleReturnTargetIds } from '@polo-ai/shared/protocol'
import { TabContent } from './TabContent'
import { SettingsTabContent } from './SettingsTabContent'
import { TopBar } from '@/components/app-shell/TopBar'
import { useTabShell } from '@/context/TabShellContext'
import { useOptionalActionRegistry } from '@/actions'
import { useOptionalModalRegistry } from '@/context/ModalContext'
import { useNarrowViewport, WindowWidthGuard } from '@/components/product-space/WindowWidthGuard'
import { useClientMaterialScope } from '@/lib/client-workbench-style'
import { GLOBAL_SETTINGS_EVENT, NAVIGATE_EVENT } from '@/lib/navigate'
import {
  getGlobalSettingsSubpageFromRoute,
  shouldSurfaceAssistantForNavigate,
} from './settings-navigate'
import { type SettingsSubpage } from '../../../shared/settings-registry'
import {
  cycleVisibleTab,
  HOME_TAB_ID,
  POLO_APP_DEFINITION,
  resolveTabShortcutTarget,
  SETTINGS_TAB_ID,
} from '../../../shared/tab-browser-types'
import {
  activeTabIdAtom,
  committedSpaceKindAtom,
  lastNonSettingsTabIdAtom,
  openSettingsTabAtom,
  openTabsAtom,
} from '@/atoms/tab-browser'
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
  const { activeTab, activeTabId, isReady, openTabs, activateHome, activateTab, reactivateTab, closeTab, openApp } = useTabShell()
  // POO-392 U4: ⌘T mirrors ⌘N — it creates a NEW CHAT through the action
  // registry instead of activating Home. TabShell renders inside
  // ActionRegistryProvider (App.tsx); the optional hook keeps isolated test
  // mounts without the provider safe (⌘T then stays a no-op).
  const actionRegistry = useOptionalActionRegistry()
  // POO-392 fix2 (D2): ⌘W asks the modal registry before touching the tab —
  // ModalContext's contract is "⌘W closes the TOP MODAL first". Optional so
  // isolated mounts without ModalProvider degrade to the plain tab close.
  const modalRegistry = useOptionalModalRegistry()
  // POO-205 C4, POO-269 D9: the committed-space kind gates the assistant
  // hand-offs — in ANY committed space (personal and enterprise alike) the
  // assistant tab does not exist as a surface. Only an uncommitted space
  // (null) keeps it.
  const committedSpaceKind = useAtomValue(committedSpaceKindAtom)
  const projectSpace = committedSpaceKind !== null
  const store = useStore()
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
  // Home / Polo / WebApp / Settings tabs always keep the unified workbench bar
  // (POO-392: ⌘, on a frameless project tab switches TO the settings tab, so
  // the TopBar restoring is just the ordinary active-tab decision).
  const hideProjectTopBar = activeTab.type === 'project'

  // POO-392: the toggle memory — remember the last non-settings tab so the
  // ⌘, toggle can hand focus back to exactly the surface the user left.
  useEffect(() => {
    if (activeTab.type !== 'settings') {
      store.set(lastNonSettingsTabIdAtom, activeTabId)
    }
  }, [activeTab, activeTabId, store])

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
      // POO-125 / POO-392: a Polo-scope settings deep link (poloai://settings/...,
      // including the "open in new window" entries) opens the singleton
      // settings tab — it does not activate the assistant tab.
      const poloSettingsSubpage = getGlobalSettingsSubpageFromRoute(nav.view)
      if (poloSettingsSubpage) {
        store.set(openSettingsTabAtom, poloSettingsSubpage)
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
  }, [isReady, activateTab, openTabs, projectSpace, store])

  useEffect(() => {
    // POO-103 / POO-392: the account menu, the Polo app menu, Cmd+, and the
    // native Settings menu all dispatch from ABOVE NavigationProvider (the
    // TopBar sits inside TabShell). Global (Polo-scope) settings requests
    // open-or-focus the singleton settings tab here. The `toggle` intent
    // (⌘, / native menu with the settings tab already active) hands focus
    // back to the remembered non-settings tab; the plain `open` intent
    // (account menu, error actions) always lands on the settings tab.
    // Assistant-scope settings and `action/new-session` still surface the
    // Polo tab (openApp also restores a closed Polo tab).
    if (!isReady) return
    const handleNavigate = (event: Event) => {
      const route = (event as CustomEvent<{ route?: unknown }>).detail?.route
      // Fail-closed fallback: a stray Polo-scope settings route (a call site
      // that still navigate()s instead of openGlobalSettings()) must open the
      // settings tab, not a silent change inside the hidden Polo tab.
      // Navigation routing never toggles — it only activates.
      const poloSettingsSubpage = getGlobalSettingsSubpageFromRoute(route)
      if (poloSettingsSubpage) {
        store.set(openSettingsTabAtom, poloSettingsSubpage)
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
      const detail = (event as CustomEvent<{ subpage?: SettingsSubpage | null; intent?: 'open' | 'toggle' }>).detail
      const requested = detail?.subpage ?? null
      const intent = detail?.intent ?? 'open'
      // POO-392: the ⌘, toggle — with the settings tab already active, hand
      // focus back to the remembered non-settings tab instead of re-focusing
      // the settings tab. Both facts read through the store (复查 A2): the
      // listener re-registers on commit, but the event can fire between a
      // state change and that re-registration, so the closure can be stale.
      if (intent === 'toggle' && store.get(activeTabIdAtom) === SETTINGS_TAB_ID) {
        const remembered = store.get(lastNonSettingsTabIdAtom)
        // 复查 A2: the remembered tab may have been CLOSED while the settings
        // tab was active — activating it would strand a dangling activeTabId
        // on a tab that no longer exists. Only hand back to a tab that is
        // still in the tab model (Home is not in the list and always valid);
        // otherwise fall back to Home.
        const rememberedExists = remembered === HOME_TAB_ID
          || store.get(openTabsAtom).some((tab) => tab.id === remembered)
        activateTab(rememberedExists ? remembered : HOME_TAB_ID)
        return
      }
      store.set(openSettingsTabAtom, requested ?? undefined)
    }
    window.addEventListener(NAVIGATE_EVENT, handleNavigate)
    window.addEventListener(GLOBAL_SETTINGS_EVENT, handleGlobalSettings)
    return () => {
      window.removeEventListener(NAVIGATE_EVENT, handleNavigate)
      window.removeEventListener(GLOBAL_SETTINGS_EVENT, handleGlobalSettings)
    }
  }, [isReady, openApp, activeTab, activateTab, projectSpace, store])

  useEffect(() => {
    // Scope-neutral pre-hydration (Review R33/R34): keyboard shortcuts stay
    // unregistered until the keyed provider establishes the new scope.
    if (!isReady) return
    const handleKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey
      if (!mod || event.altKey) return

      // POO-392 fix3 (D2): ⌘W ignores input focus (aligned with the original
      // main-process accelerator semantics — the native accelerator fires
      // regardless of DOM focus, so the renderer branch must not gate on an
      // editable target either). It is checked BEFORE the editable
      // early-return below; every other mod shortcut keeps that gate.
      if (event.key.toLowerCase() === 'w' && !event.shiftKey) {
        // ⇧⌘W is the explicit Close WINDOW accelerator (File > Close Window,
        // registered by the native menu) — it must never close a tab here.
        // On non-mac, ⇧Ctrl+W therefore stays a dead key on purpose: that
        // platform has no Close Window menu item, so ⇧W carries no meaning
        // (the fall-through is intentional, not an oversight).
        event.preventDefault()
        // POO-392 fix2 (D2): a top modal (including legacy dialogs registered
        // in ModalContext) owns ⌘W first — close it and keep the tab, so the
        // "⌘W closes the dialog first" notes on KeyboardShortcutsDialog /
        // ResetConfirmationDialog / rename-dialog stay true. Without a
        // registry (or without open modals) the tab closes.
        if (modalRegistry?.hasOpenModals()) {
          modalRegistry.closeTopModal()
          return
        }
        closeTab(activeTabId)
        return
      }

      if (isEditableTarget(event.target)) return

      if (event.key.toLowerCase() === 't') {
        // POO-392 U4: ⌘T = NEW CHAT, mirroring ⌘N — it rides the same
        // registry `app.newChat` action (AppShell registers the handler), so
        // both shortcuts share one entry point and a user override stays in
        // sync. It no longer activates Home. Without a registry (isolated
        // test mounts) the key is swallowed and does nothing.
        event.preventDefault()
        actionRegistry?.execute('app.newChat')
        return
      }

      if (/^[1-9]$/.test(event.key)) {
        // POO-205 C4 (R6): ⌘1 = Home; ⌘2…⌘9 walk the VISIBLE strip order
        // (openTabs from the context already drops the committed-space
        // invisible Polo tab — POO-269 D9). The mapping is pure —
        // resolveTabShortcutTarget.
        // POO-392 U3: resolving to the ALREADY-ACTIVE tab re-invokes it
        // (returns the tab to its own starting point) instead of re-focusing.
        const target = resolveTabShortcutTarget(Number(event.key), openTabs)
        if (target.kind === 'none') return
        event.preventDefault()
        if (target.kind === 'tab') {
          if (target.tabId === activeTabId) reactivateTab(target.tabId)
          else activateTab(target.tabId)
        } else {
          if (activeTabId === HOME_TAB_ID) reactivateTab(HOME_TAB_ID)
          else activateHome()
        }
        return
      }

      if (event.shiftKey && (event.key === '[' || event.key === ']')) {
        // POO-205 C4 (R6): the cycle runs over Home + the VISIBLE tabs only.
        // POO-392 U3: a cycle step that lands back on the current tab (a
        // single-tab strip) re-invokes it — same semantics as a re-click.
        event.preventDefault()
        const target = cycleVisibleTab(activeTabId, openTabs, event.key === ']' ? 1 : -1)
        if (target.kind === 'tab') {
          if (target.tabId === activeTabId) reactivateTab(target.tabId)
          else activateTab(target.tabId)
        } else {
          if (activeTabId === HOME_TAB_ID) reactivateTab(HOME_TAB_ID)
          else activateHome()
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isReady, activateHome, activateTab, actionRegistry, activeTabId, closeTab, modalRegistry, openTabs, reactivateTab])

  useEffect(() => {
    // POO-392 fix2 (M1): the native menu's Close Tab leaf (its ⌘W accelerator
    // is NOT registered — the key reaches the page and the keydown branch
    // above closes the active tab) relays its CLICK through the menu
    // broadcast. The relay is handled HERE, inside the shell, so the close
    // rides the context's closeTab: a managed-close hook
    // (ProductSpaceAppLaunchBridge's stop-and-close ask and the POO107-05
    // in-flight swallow) keeps applying to the menu path. The pre-fix App
    // subscription wrote the bare closeTabAtom ABOVE the provider and
    // bypassed the managed hook. Gated on isReady like the shell's other
    // listeners; the ambient store read keeps an event firing between a state
    // change and this effect's re-registration from closing a stale id.
    if (!isReady) return
    return window.electronAPI.onMenuCloseTab(() => {
      closeTab(store.get(activeTabIdAtom))
    })
  }, [isReady, closeTab, store])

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
        // POO-392 复查 B1: the settings tab body is injected here (the import
        // lives in TabShell, not TabContent) so a direct TabContent mount —
        // several isolated test harnesses — no longer pulls the whole
        // settings-pages module graph the way renderPolo is injected.
        renderSettings={() => <SettingsTabContent />}
        onReauthenticateRequest={onReauthenticateRequest}
      />
    </div>
  )
}
