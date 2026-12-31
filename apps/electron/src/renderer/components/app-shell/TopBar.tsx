import { WorkbenchMenuContent } from '@/components/ui/workbench-controls'
import { useClientWorkbenchStyle, clientWorkbenchFocusClassName } from '@/components/ui/client-workbench'
/**
 * TopBar - The single global workbench bar (frozen POO-41 `.workbench-bar`
 * semantics, unified with the tab strip per the POO-70 hifi prototype).
 *
 * Layout: [traffic-light inset] [Home tab + web tabs] [web nav] ... [Runtime] [current ProductSpace identity] [Notifications] [Account]
 *
 * POO-117 moved the former logo menu into the avatar dropdown
 * (`WorkbenchAccountMenu`) and left a decorative brand mark in the corner.
 * POO-191 briefly turned that corner into the assistant shell's view controls
 * (sidebar collapse + focus mode); POO-202 moved both controls into the shell
 * itself — sidebar toggle on the navigator (session list) header, focus mode
 * on the chat header next to share/close — and dropped the decorative mark
 * too, so the Home tab starts right after the traffic lights on every surface.
 *
 * P70-NAV-01: this bar is the ONLY top navigation — the opened app tabs, the
 * current ProductSpace identity and the account menu live here, and there is no
 * second app/skill/circle row. Circles are reached from the personal home
 * content area (ClientPageContext routes), never from a bar tab.
 *
 * P70-NAV-03: the bottom hairline is not unconditional — it responds only to
 * the current page's registered MAIN scroll container and starts hidden
 * (ClientPageContext). Web app tabs keep the frozen POO-41 always-on border.
 *
 * Fixed to the top of the window, 48px tall (compact media query keeps 64px),
 * always visible across shell
 * surfaces (Home view and web app tabs included). Rendered by TabShell inside
 * the hydration gate so a stale previous-scope bar can never surface before
 * the new scope's own tabs hydrate (Review R33 fail-closed boundary).
 */

import { useEffect, useInsertionEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { ChevronLeft, Coins, FolderOpen, Globe2, House, Loader2, Plug, RefreshCw, Settings, X } from "lucide-react"
import { useAtomValue, useStore } from "jotai"
import { sessionMetaMapAtom } from "@/atoms/sessions"
import { useOptionalAppShellContext } from "@/context/AppShellContext"
import { useOptionalClientPage } from "@/context/ClientPageContext"
import { useOptionalProductSpaceContext } from "@/context/ProductSpaceContext"
import { useAdminPaymentHandoff } from "@/hooks/useAdminPaymentHandoff"
import { useTabShell } from "@/context/TabShellContext"
import { navigate, routes } from "@/lib/navigate"
import { cn } from "@/lib/utils"
import { isMac, isWebUI } from "@/lib/platform"
import { requestNewMainWindow } from "@/lib/new-window-request"
import { createEnterpriseMembersUrl, createNewEnterpriseUrl, createCreatorCenterUrl } from "@/lib/enterprise-workflow-url"
import { consoleHandoffCapabilityForTarget } from "@/lib/admin-console-session"
import { i18n } from "@polo-ai/shared/i18n"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { publishProjectUpdated, subscribeProjectDirectory } from "@/components/projects/projects-bus"
import { projectArchiveRoleCanManage, requestProjectUnarchive, unarchiveFailureCopy } from "@/lib/project-archive"
import { reconcileOpenProjectTabs } from "@/components/projects/reconcile"
import { ChevronRight } from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from "@/components/ui/styled-dropdown"
import { CurrentProductSpaceLabel } from "@/components/product-space/ProductSpaceSwitcher"
import { useConfirmDialog } from "@/components/ui/confirm-dialog"
import { WorkbenchAccountMenu } from "../app-menu/WorkbenchAccountMenu"
import { ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID, ADMIN_CONSOLE_CREATOR_TAB_ID, ADMIN_CONSOLE_ENTERPRISE_TAB_ID, CONNECTOR_TAB_ID, HOME_TAB_ID, PAYMENT_CENTER_TAB_ID, POLO_TAB_ID, type TabInstance } from "../../../shared/tab-browser-types"
import { localizedTabTitle } from "@/lib/tab-display-name"
import { NotificationBell } from "./NotificationBell"
import { UserAvatar } from "@/components/identity/UserAvatar"
import { useSelfIdentity } from "@/hooks/useSelfIdentity"
import type { NotificationCenterItem } from "@polo-ai/shared/protocol"
import poloAppIcon from "../../../../resources/icon.png"

/**
 * POO-202: the brand-slot view controls (POO-191) moved into the assistant
 * shell itself — the sidebar toggle lives on the navigator (session list)
 * header, focus mode on the chat header next to share/close. The decorative
 * POO-117 brand mark went with them, so the corner is the Home tab.
 */

function TabIcon({ tab }: { tab: TabInstance }) {
  const isPaymentCenter = tab.id === PAYMENT_CENTER_TAB_ID
  if (tab.isLoading) {
    return <Loader2 className="h-3.5 w-3.5 animate-spin text-foreground/65" strokeWidth={1.5} />
  }
  // POO-486 U0: the connector market tab shows the client's own plug mark —
  // `polo://connector` never yields a favicon, so the icon is NEVER empty.
  if (tab.id === CONNECTOR_TAB_ID) {
    return <Plug className="h-3.5 w-3.5 shrink-0 text-foreground/65" strokeWidth={1.5} />
  }
  // POO-259 (review F10): production CSP `img-src` allows https:/data: but
  // NOT http: — a mask image fed from an http: admin origin (dev/self-hosted)
  // is silently blocked and renders as a blank box. Only maskable favicon
  // URLs take the mask; anything else falls back to the client's own mark.
  const maskableFavicon = Boolean(
    tab.favicon && (tab.favicon.startsWith("https:") || tab.favicon.startsWith("data:")),
  )
  if (isPaymentCenter) {
    if (tab.favicon && maskableFavicon) {
      // POO-259 (主会话锁定裁决 1): the payment tab's favicon is the admin
      // origin's monochrome mark — rendered through a CSS mask so it inherits
      // the tab's text colour (white on the active dark-theme tab) instead of
      // arriving as a fixed-colour <img> that can vanish against the strip.
      return (
        <span
          aria-hidden
          className="h-3.5 w-3.5 shrink-0 bg-current"
          style={{
            WebkitMask: `url(${tab.favicon}) center / contain no-repeat`,
            mask: `url(${tab.favicon}) center / contain no-repeat`,
          }}
        />
      )
    }
    // POO-259: before the page delivers a favicon (POL-308 not shipped, or
    // the icon simply not loaded — or a non-CSP-maskable favicon) the
    // payment tab shows the client's own Coins mark — the same lucide icon
    // as the「积分与用量」menu entry. The icon is NEVER left empty.
    return <Coins className="h-3.5 w-3.5 shrink-0 text-foreground/65" strokeWidth={1.5} />
  }
  if (tab.favicon) {
    return <img src={tab.favicon} alt="" className="h-3.5 w-3.5 shrink-0" />
  }
  if (tab.type === "polo") {
    return <img src={poloAppIcon} alt="" className="h-3.5 w-3.5 shrink-0 object-contain" />
  }
  // POO-205 C4 (R6): a project tab shows the folder metaphor the sidebar
  // already uses for container-ish nodes (FolderOpen on the local-folders
  // row) — not a generic web page globe.
  if (tab.type === "project") {
    return <FolderOpen className="h-3.5 w-3.5 text-foreground/65" strokeWidth={1.5} />
  }
  // POO-392: the settings tab shows the same gear the 设置 menu entries use —
  // never the web page globe fallback.
  if (tab.type === "settings") {
    return <Settings className="h-3.5 w-3.5 shrink-0 text-foreground/65" strokeWidth={1.5} />
  }
  return <Globe2 className="h-3.5 w-3.5 text-foreground/65" strokeWidth={1.5} />
}

export function TopBar() {
  const { t } = useTranslation()
  const workbenchStyle = useClientWorkbenchStyle()
  const appShell = useOptionalAppShellContext()
  const productSpace = useOptionalProductSpaceContext()
  const {
    activeTab,
    activeTabId,
    activeWebAppNavigation,
    openTabs,
    activateHome,
    activateTab,
    reactivateTab,
    closeTab,
    reorderTabs,
  } = useTabShell()
  const sessionMetaMap = useAtomValue(sessionMetaMapAtom)

  // POO107-01: the TopBar runtime count and its execution dialog are removed.
  // The active-execution registry itself stays — space switching (PC-F06) and
  // the App close confirmation still consume it.
  // Payment handoff state lives HERE, not in the dropdown content: the bar is
  // mounted for the whole app lifetime while Radix unmounts the menu on close,
  // and both the one-handoff-at-a-time guard and the visible-scope mirror must
  // survive close/reopen (a remount would drop delayed handoffs and re-mint
  // tickets).
  // POO-119: the same lifetime argument applies to the enterprise-console
  // entries — their click-time lease check must read a mirror that is updated
  // for the WHOLE bar lifetime, not a per-open menu mount. The PAYMENT
  // mirror/in-flight refs moved to useAdminPaymentHandoff (journey #1: the
  // chat banner's 「去充值」 mints tickets under the SAME fences); the
  // enterprise console keeps its own bar-lifetime mirror here.
  const { canOpenPayment, openPayment } = useAdminPaymentHandoff()
  const visibleProductSpaceRef = useRef(productSpace)
  useInsertionEffect(() => {
    visibleProductSpaceRef.current = productSpace
    return () => { visibleProductSpaceRef.current = null }
  }, [productSpace])

  // POO-119 ENTMENU-01/02: the enterprise admin console entry lives in the
  // account menu, gated to enterprise spaces whose role may manage (owner/
  // manager — ENTMENU-03 keeps members out, ENTMENU-04 keeps personal spaces
  // out). A mid-switch scope never offers the entry.
  // POO-326 U7: the creator center is its OWN gate (creator.visible from the
  // entries read, space-independent); the two entries no longer share one
  // visibility flag.
  const activeSpace = productSpace?.activeProductSpace
  const canOpenEnterpriseAdmin = Boolean(
    productSpace && !productSpace.pendingSwitch
    && activeSpace?.kind === 'enterprise'
    && (activeSpace.role === 'owner' || activeSpace.role === 'manager'),
  )
  const adminEntries = appShell?.adminEntries ?? null
  const canOpenCreatorCenter = adminEntries?.creator.visible === true
  // Entries mirror with bar lifetime — the async click-time recheck reads the
  // capability / creator entry from THIS mirror, not a possibly-stale render.
  const adminEntriesRef = useRef(adminEntries)
  useInsertionEffect(() => {
    adminEntriesRef.current = adminEntries
  }, [adminEntries])
  // One console handoff at a time, mirroring openPayment.
  const enterpriseWorkflowInFlight = useRef(false)

  /**
   * POO-326 U7: the click-time recheck BOTH entry paths share (接口约定).
   * Records the lease (account, no pending switch, display right re-derived
   * from the live scope), confirms via `adminGetStatus` that the session is
   * logged in, the trusted admin origin exists and belongs to the same
   * account, and that the lease is still alive after the await. Only after
   * that do the embedded and system-browser paths diverge.
   */
  const openEnterpriseAdmin = async () => {
    const scope = visibleProductSpaceRef.current
    if (!scope || scope.pendingSwitch || enterpriseWorkflowInFlight.current) return
    const space = scope.activeProductSpace
    // ENTMENU-05 fail-closed: re-derive the right to act from the live scope —
    // a stale render (menu opened before a space/account change) never opens.
    if (space.kind !== 'enterprise' || (space.role !== 'owner' && space.role !== 'manager')) return
    const clickLease = {
      accountId: scope.accountId,
      activeProductSpaceId: scope.activeProductSpaceId,
      contextKey: scope.productSpaceContextKey,
      contextVersion: scope.contextVersion,
      enterpriseId: space.enterpriseId,
    }
    enterpriseWorkflowInFlight.current = true
    try {
      const status = await window.electronAPI.adminGetStatus()
      const live = visibleProductSpaceRef.current
      const leaseAlive = live
        && live.accountId === clickLease.accountId
        && live.activeProductSpaceId === clickLease.activeProductSpaceId
        && live.productSpaceContextKey === clickLease.contextKey
        && live.contextVersion === clickLease.contextVersion
        && !live.pendingSwitch
      // The admin session must still belong to the account that clicked, and
      // the trusted admin origin must exist — never open a guessed host.
      if (!leaseAlive || !status.loggedIn || !status.adminUrl || status.userId !== clickLease.accountId) {
        toast.error(t('topbar.account.enterpriseOpenFailed'), { description: t('homeApps.errors.staleContext') })
        return
      }
      // Embedded/system-browser split: WebUI and shells without the tab flow
      // keep the browser; the console capability decides per target.
      const openTabFromShell = appShell?.openAdminConsoleTab
      const tabFlow = !isWebUI && typeof openTabFromShell === 'function'
      if (tabFlow) {
        const capability = consoleHandoffCapabilityForTarget(adminEntriesRef.current?.consoleHandoff, 'enterprise')
        if (capability) {
          openTabFromShell?.({ accountId: clickLease.accountId, kind: 'enterprise-console' })
          return
        }
      }
      await window.electronAPI.openUrl(createEnterpriseMembersUrl(status.adminUrl, clickLease.enterpriseId))
    } catch {
      toast.error(t('topbar.account.enterpriseOpenFailed'))
    } finally {
      enterpriseWorkflowInFlight.current = false
    }
  }

  /** POO-326 U7: the creator center entry — own gate, own click-time recheck. */
  const openCreatorCenter = async () => {
    const scope = visibleProductSpaceRef.current
    if (!scope || scope.pendingSwitch || enterpriseWorkflowInFlight.current) return
    const clickLease = { accountId: scope.accountId }
    enterpriseWorkflowInFlight.current = true
    try {
      const status = await window.electronAPI.adminGetStatus()
      const live = visibleProductSpaceRef.current
      const leaseAlive = live
        && live.accountId === clickLease.accountId
        && !live.pendingSwitch
      if (!leaseAlive || !status.loggedIn || !status.adminUrl || status.userId !== clickLease.accountId) {
        toast.error(t('topbar.account.enterpriseOpenFailed'), { description: t('homeApps.errors.staleContext') })
        return
      }
      const openTabFromShell = appShell?.openAdminConsoleTab
      const tabFlow = !isWebUI && typeof openTabFromShell === 'function'
      if (tabFlow) {
        const capability = consoleHandoffCapabilityForTarget(adminEntriesRef.current?.consoleHandoff, 'creator')
        if (capability) {
          openTabFromShell?.({ accountId: clickLease.accountId, kind: 'creator-center' })
          return
        }
      }
      // System-browser fallback: the server-advertised creator entry (a
      // single-`/` in-site path), never a guessed route.
      const entry = adminEntriesRef.current?.creator.entry
      const fallbackUrl = typeof entry === 'string' ? createCreatorCenterUrl(status.adminUrl, entry) : null
      if (!fallbackUrl) {
        toast.error(t('topbar.account.enterpriseOpenFailed'))
        return
      }
      await window.electronAPI.openUrl(fallbackUrl)
    } catch {
      toast.error(t('topbar.account.enterpriseOpenFailed'))
    } finally {
      enterpriseWorkflowInFlight.current = false
    }
  }

  /**
   * POO-326 U7 (rule 06): the「新建企业空间」entry — the switcher renders it
   * only for `canCreate === true`; this handler is the shared click-time
   * recheck the two menu paths use, then the embedded/system-browser split
   * (the create page works without a ticket in the browser too — it is the
   * backend's own public page).
   */
  const openCreateEnterprise = async () => {
    const scope = visibleProductSpaceRef.current
    if (!scope || scope.pendingSwitch || enterpriseWorkflowInFlight.current) return
    const clickLease = { accountId: scope.accountId }
    enterpriseWorkflowInFlight.current = true
    try {
      const status = await window.electronAPI.adminGetStatus()
      const live = visibleProductSpaceRef.current
      const leaseAlive = live
        && live.accountId === clickLease.accountId
        && !live.pendingSwitch
      if (!leaseAlive || !status.loggedIn || !status.adminUrl || status.userId !== clickLease.accountId) {
        toast.error(t('topbar.account.enterpriseOpenFailed'), { description: t('homeApps.errors.staleContext') })
        return
      }
      const openTabFromShell = appShell?.openAdminConsoleTab
      const tabFlow = !isWebUI && typeof openTabFromShell === 'function'
      if (tabFlow) {
        const capability = consoleHandoffCapabilityForTarget(adminEntriesRef.current?.consoleHandoff, 'enterprise')
        if (capability) {
          openTabFromShell?.({ accountId: clickLease.accountId, kind: 'create-enterprise' })
          return
        }
      }
      await window.electronAPI.openUrl(createNewEnterpriseUrl(status.adminUrl))
    } catch {
      toast.error(t('topbar.account.enterpriseOpenFailed'))
    } finally {
      enterpriseWorkflowInFlight.current = false
    }
  }

  const isHome = activeTab.type === "home"
  const showNavigation = activeTab.type === "webapp"
  const trafficLightInset = isMac && !isWebUI ? 86 : 8

  // P70-NAV-03 header hairline: the bar's bottom border responds ONLY to the
  // current page's registered MAIN scroll container (ClientPageContext) and
  // starts hidden. Assistant-internal scrollers never register, so opening
  // the Polo tab can never show the hairline. Web app tabs keep the frozen
  // POO-41 always-on border (their scroller lives inside the webview and is
  // out of this contract's scope); the narrow-window guard below the shell
  // replaces the whole bar, so mobile stays out of scope as well.
  const clientPage = useOptionalClientPage()
  const showHeaderLine = showNavigation
    ? true
    : (clientPage?.isHeaderLineVisible ?? false)

  const sessionMetas = useMemo(() => Array.from(sessionMetaMap.values()), [sessionMetaMap])

  const user = appShell?.currentAdminUser ?? null
  // POO-487: the unified identity chain — space name → personal name →
  // masked phone; the raw account number never reaches the bar (乱码退场).
  const selfIdentity = useSelfIdentity()
  const userLabel = selfIdentity.label

  // UX danger guard: "Log out" one-click revokes the space context, signs out
  // AND clears every local account-scoped projection (App.resetAccountScopedClientState)
  // while stopping running executions — far too costly for a mis-click. The
  // ask lives HERE (not inside the dropdown content) because Radix unmounts
  // the menu on close; the bar outlives it, same lifetime argument as the
  // payment handoff above.
  const { requestConfirm: requestLogoutConfirm, confirmElement: logoutConfirmElement } = useConfirmDialog()

  // POO-205 Spec §10 / C4 (A): in an ENTERPRISE committed space the Polo tab
  // retires — chat lives ONLY inside project tabs (title = project name). The
  // strip reads the CONTEXT's openTabs, which is already the space-visible
  // list (visibleTabsAtom contract); there is no second filter to drift.
  const stripTabs = openTabs
  const openPoloTab = openTabs.find((tab) => tab.type === "polo")

  // POO-467 (M4 review + 12-23 real-machine feedback): the bell's line-1
  // 「项目 · 对话」 must not depend on which project tabs happen to be open —
  // the bell is read mostly from Home with every tab closed, so the old
  // open-tabs-only lookup degraded most rows to the bare session name (the
  // "title too shallow" complaint). Open tabs stay the instant first source;
  // anything they miss resolves from a bar-lifetime directory fetched once
  // per space (the same pmListProjects read the home grid uses), fetched on
  // first unresolved row and applied on arrival (the panel re-renders with
  // the names when the read lands).
  const [bellProjectNames, setBellProjectNames] = useState<Map<string, string>>(() => new Map())
  const bellDirectorySpaceRef = useRef<string | null>(null)
  const bellDirectoryLoadingRef = useRef(false)
  // POO-586 (恢复双入口, review P0-1 修订): the 「已归档」 tab badge is a
  // POPOVER trigger — the only restore entry that works from EVERY surface
  // (the badge renders wherever the tab strip does, including inside another
  // project's tab). One open popover per bar (keyed by tab id); the trigger
  // button refs let the action return focus to the badge after the popover
  // closes. POO-586 review fix (P0-1): the badge EXECUTES the restore here —
  // this bar is the one resident surface (it renders on every tab, while the
  // home surface only mounts on the home tab, so the former bus intent sat
  // unheard on every non-home tab). The write goes straight through the
  // archive seam's restore bridge under the bar's LIVE scope (the same
  // click-time re-read discipline as the admin entries); the busy guard is
  // bar-local (one restore at a time — the same semantics as HomePage's
  // card/toast path, not a shared atom). Success is NEVER optimistic: the
  // single-row reconcile flips the open tab's badge (「不关活页签」 keep-first
  // — no removals, no memory writes) and the directory-event broadcast gives
  // every other holder the fresh row; failure speaks the shared
  // unarchiveFailureCopy. HomePage keeps its own entries (the archived card,
  // the toast 取消) and re-reads on its next mount.
  const [archivedBadgeOpenTabId, setArchivedBadgeOpenTabId] = useState<string | null>(null)
  const archivedBadgeButtonRefs = useRef(new Map<string, HTMLButtonElement>())
  // POO-586 review fix 2: the success path's focus re-home target — the home
  // tab button never unmounts, so it is the stable strip neighbor the focus
  // lands on when the badge itself disappears after a successful restore.
  const homeTabButtonRef = useRef<HTMLButtonElement | null>(null)
  const unarchiveInFlightRef = useRef(false)
  const jotaiStore = useStore()
  const ensureBellProjectDirectory = () => {
    const live = visibleProductSpaceRef.current
    const active = live?.activeProductSpace
    if (!live || !active) return
    const spaceKey = `${live.accountId}:${live.activeProductSpaceId}`
    if (bellDirectoryLoadingRef.current || bellDirectorySpaceRef.current === spaceKey) return
    bellDirectoryLoadingRef.current = true
    const scope = active.kind === "enterprise"
      ? { accountId: live.accountId, productSpaceId: live.activeProductSpaceId, organizationEnterpriseId: active.enterpriseId }
      : { accountId: live.accountId, productSpaceId: live.activeProductSpaceId }
    window.electronAPI.pmListProjects(scope)
      .then((response) => {
        const names = new Map<string, string>()
        for (const project of response.projects) names.set(project.id, project.name)
        bellDirectorySpaceRef.current = spaceKey
        setBellProjectNames(names)
      })
      .catch(() => {
        // A failed directory read stays retryable (no spaceKey commit) — the
        // next unresolved row fires another read; rows keep the session name.
      })
      .finally(() => { bellDirectoryLoadingRef.current = false })
  }
  const resolveProjectNameForBell = (projectId?: string): string | null | undefined => {
    if (!projectId) return null
    const tab = openTabs.find((candidate) => candidate.type === "project" && candidate.project?.projectId === projectId)
    if (tab?.project?.name) return tab.project.name
    const fromDirectory = bellProjectNames.get(projectId)
    if (fromDirectory) return fromDirectory
    ensureBellProjectDirectory()
    return null
  }

  // POO-670 C3 (patch 34 + r2.1): a server-side directory mutation must also
  // reach the bell's lazily-fetched per-space directory — drop the spaceKey
  // cache and refetch. This is a NEW bus subscription for the bar (it only
  // imported publishProjectUpdated before); ensureBellProjectDirectory is
  // rebuilt every render, so the effect reads it through a ref (the
  // subscription itself stays stable for the bar's lifetime).
  const ensureBellProjectDirectoryRef = useRef(ensureBellProjectDirectory)
  useInsertionEffect(() => {
    ensureBellProjectDirectoryRef.current = ensureBellProjectDirectory
  })
  useEffect(() => subscribeProjectDirectory((event) => {
    if (event.type !== "directory_changed") return
    bellDirectorySpaceRef.current = null
    ensureBellProjectDirectoryRef.current()
  }), [])

  // POO-467: the bell row click — same project-tab focus contract as the old
  // notification list (POO-205 C4 R4/F), plus the event deep link: a fresh
  // row carries its message id so the conversation opens AT the event.
  const openSessionFromBell = (item: NotificationCenterItem) => {
    const meta = sessionMetaMap.get(item.sessionId)
    const projectId = meta?.projectId ?? null
    const projectTab = projectId
      ? openTabs.find((tab) => tab.type === "project" && tab.project?.projectId === projectId)
      : null
    if (projectTab) {
      activateTab(projectTab.id)
    } else if (!projectId && openPoloTab) {
      activateTab(openPoloTab.id)
    }
    navigate(routes.view.allSessions(item.sessionId, item.messageId ? { focusMessage: item.messageId } : undefined))
  }

  // 正在进行 row's 停止 — the existing cancel command (V1-B: hover-revealed).
  // POO-467 (n3 review): a failed stop must not read as success — the row's
  // 1.2s feedback cannot know the outcome (fire-and-forget), so the failure
  // at least surfaces in the console instead of vanishing.
  const stopSessionFromBell = (item: NotificationCenterItem) => {
    window.electronAPI.cancelProcessing(item.sessionId, false).catch((error: unknown) => {
      console.error(`Stopping session ${item.sessionId} from the notification panel failed:`, error)
    })
  }

  return (
    <div
      data-testid="app-topbar"
      className={cn(
        clientWorkbenchFocusClassName,
        // POO-105 材质作用域内 Header 与底板同层同色、任何滚动状态不显示细线
        // （.client-material-bar 覆盖背景/模糊/边线）；未标记宿主保持原分层。
        // POO-434 安静纸面：顶栏实色平涂（bg-background），不再 92% 半透 + blur。
        "fixed left-0 right-0 top-0 z-panel flex items-center gap-[12px] bg-background titlebar-drag-region client-material-bar max-md:gap-1.5",
        // The hairline keeps its 1px slot in both states so the bar never
        // changes height when the main scroller crosses the top edge.
        showHeaderLine ? "border-b border-border" : "border-b border-transparent",
      )}
      style={{ ...workbenchStyle, height: "var(--topbar-height)", paddingLeft: trafficLightInset, paddingRight: 8 }}
    >
      {/* === Tabs: Home tab + open web tabs ===
          POO-202: the decorative POO-117 brand mark is gone — the tab strip
          starts right after the traffic-light inset on every surface. */}
      <nav
        aria-label={t("topbar.tabs.ariaLabel")}
        className="pointer-events-auto flex h-full min-w-0 flex-1 items-center gap-[4px] overflow-x-auto [scrollbar-width:none] max-md:gap-1"
      >
        <button
          type="button"
          data-testid="topbar-home-tab"
          ref={homeTabButtonRef}
          onClick={() => (isHome ? reactivateTab(HOME_TAB_ID) : activateHome())}
          aria-label={t("topbar.home")}
          aria-current={isHome ? "page" : undefined}
          className={cn(
            "titlebar-no-drag inline-flex h-[36px] flex-none items-center justify-center gap-[8px] rounded-lg px-[12px] text-[14px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:w-9 max-md:px-0",
            isHome
              // POO-434 复审 H2: the active tab sits on the same bg-background
              // as the bar itself, so it needs the hairline face to stay
              // visible — shadow-minimal is the 1px hairline token now (U1),
              // no blur shadow returns.
              ? "bg-background text-foreground shadow-minimal client-material-card"
              : "text-muted-foreground hover:bg-foreground/5 client-material-fg-hover hover:text-foreground client-material-fg-secondary",
          )}
        >
          <House className="size-[17px] flex-none" strokeWidth={1.7} />
          <span className="max-md:hidden">{t("topbar.home")}</span>
        </button>

        {stripTabs.map((tab) => {
          const active = tab.id === activeTabId
          // POO-326 建议8: the Plan's interface contract gives every
          // singleton kind its own strip testid (production only had the
          // payment one; the E2E harness probed localized titles).
          const stripTestId = tab.id === PAYMENT_CENTER_TAB_ID ? "topbar-tab-payment-center"
            : tab.id === ADMIN_CONSOLE_ENTERPRISE_TAB_ID ? "topbar-tab-admin-console-enterprise"
              : tab.id === ADMIN_CONSOLE_CREATOR_TAB_ID ? "topbar-tab-creator-center"
                : tab.id === ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID ? "topbar-tab-create-enterprise"
                  : undefined
          return (
            <div
              key={tab.id}
              data-testid={stripTestId ?? "topbar-tab"}
              data-tab-id={tab.id}
              data-tab-type={tab.type}
              data-app-id={tab.appId}
              data-active={active ? "true" : "false"}
              className={cn(
                "titlebar-no-drag inline-flex h-[36px] min-w-[98px] max-w-[190px] flex-none items-center gap-[6px] rounded-lg px-[10px] text-[14px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring max-md:min-w-[96px] max-md:max-w-[140px] group/tab",
                active
                  // 复审 H2: hairline face on the active tab (shadow-minimal
                  // is the 1px hairline token since U1).
                  ? "bg-background font-medium text-foreground shadow-minimal client-material-card"
                  : "text-muted-foreground hover:bg-foreground/5 client-material-fg-hover hover:text-foreground client-material-fg-secondary",
              )}
              draggable={tab.id !== POLO_TAB_ID}
              // POO-392 U3: clicking the ALREADY-ACTIVE tab returns it to its
              // own starting point (home → ClientPage root, settings → default
              // category, project → reactivated broadcast); a background tab
              // is a plain activation. aria + styling untouched.
              onClick={() => (active ? reactivateTab(tab.id) : activateTab(tab.id))}
              onDragStart={(event) => {
                if (tab.id === POLO_TAB_ID) return
                event.dataTransfer.setData("text/plain", tab.id)
              }}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault()
                const draggedTabId = event.dataTransfer.getData("text/plain")
                if (draggedTabId) reorderTabs(draggedTabId, tab.id)
              }}
            >
              <TabIcon tab={tab} />
              <span className="min-w-0 flex-1 truncate whitespace-nowrap">
                {tab.type === "project"
                  ? tab.project?.name || tab.title
                  : localizedTabTitle(tab, t)}
              </span>
              {/* POO-537 (POL-397 archive slice, HOME5-A-05/A-08): the
              「已归档」 tab badge — an archived project's tab stays fully
              usable (A2-b) and carries the small muted mark beside its name;
              the reconciliation refresh flips it live (A-08). Tokens only —
              readable in both themes, never the destructive look.
              POO-586: the badge is a POPOVER trigger (the restore entry that
              works from any surface). The badge's own click is fenced with
              stopPropagation — the badge is its own control, never a tab
              click; a drag STARTING on the badge is the tab's own drag (the
              dragstart fires on the draggable tab div, not this button —
              review S2: no fence here, the tab's existing drag semantics
              apply). POO-586 review fix (P0-1): the popover's action
              EXECUTES the restore right here — this bar is resident on every
              tab, while the home surface (the former bus listener) only
              mounts on the home tab, so an intent published elsewhere was a
              silent no-op. Managers/owners get the 「取消归档」 action, a
              plain member only the honest 「恢复需联系管理员」 note.
              Review P0-2: the popover content stops the React-tree bubbling
              too — a Portal mounts under document.body, but synthetic clicks
              still propagate along the COMPONENT tree to the tab's onClick,
              which would activate/reactivate the tab behind the popover. */}
              {tab.type === "project" && tab.project?.archivedAt && (() => {
                const project = tab.project
                const canManage = projectArchiveRoleCanManage(project.myRole)
                const popoverOpen = archivedBadgeOpenTabId === tab.id
                const restoreFromBadge = () => {
                  // The click-time re-read (the same discipline as the admin
                  // entries above): the DISPLAY gate is only canManage (the
                  // role the popover already rendered with); everything below
                  // is the EXECUTE path — a stale render never writes into a
                  // foreign account, a mid-switch scope offers no entry (the
                  // same pendingSwitch discipline as openEnterpriseAdmin /
                  // openCreatorCenter / openCreateEnterprise), and the tab
                  // payload must belong to the live committed space. A click
                  // stopped by any of these fences leaves the popover OPEN
                  // (no write, no close, no toast — the control stays where
                  // the user left it).
                  const scope = visibleProductSpaceRef.current
                  const active = scope?.activeProductSpace
                  if (!scope || !active) return
                  if (scope.pendingSwitch) return
                  if (unarchiveInFlightRef.current) return
                  if (project.organizationProductSpaceId !== scope.activeProductSpaceId) return
                  unarchiveInFlightRef.current = true
                  setArchivedBadgeOpenTabId(null)
                  // Focus returns to the badge (the control the user came
                  // from) — the popover unmounts, so re-focus explicitly. On
                  // SUCCESS the badge itself unmounts (the reconcile flips the
                  // stamp), so the success branch re-homes focus on the home
                  // tab button — a stable strip neighbor — instead of leaving
                  // it on document.body (keyboard reachability).
                  archivedBadgeButtonRefs.current.get(tab.id)?.focus()
                  void (async () => {
                    try {
                      await requestProjectUnarchive({
                        accountId: scope.accountId,
                        productSpaceId: scope.activeProductSpaceId,
                        ...(active.kind === "enterprise"
                          ? { organizationEnterpriseId: active.enterpriseId }
                          : {}),
                      }, project.projectId)
                      // Zero optimistic UI: the restore write landed, now let
                      // the standard channels repaint. (1) The single-row
                      // reconcile flips THIS open tab's badge immediately —
                      // keep-first semantics mean no removals and no memory
                      // writes; (2) the directory-event broadcast hands every
                      // other holder (open tabs, the active ref, the
                      // last-active memory) the restored row; HomePage
                      // re-reads on its next mount.
                      reconcileOpenProjectTabs(jotaiStore, {
                        visibleProjects: [{ id: project.projectId, archivedAt: null }],
                        keepUnlistedProjectTabs: true,
                      })
                      // Keyboard reachability: the badge is gone (flipped) and
                      // the focus returned above landed on a now-unmounted
                      // node → document.body. Re-home it on the home tab
                      // button — a strip control that never unmounts.
                      homeTabButtonRef.current?.focus()
                      publishProjectUpdated({
                        id: project.projectId,
                        name: project.name,
                        ...(project.purpose ? { purpose: project.purpose } : {}),
                        ...(project.instructions ? { instructions: project.instructions } : {}),
                        ...(project.organizationEnterpriseId !== undefined
                          ? { organizationEnterpriseId: project.organizationEnterpriseId }
                          : {}),
                        // POL-379 (POO-358): the tab payload's policy rides the
                        // broadcast (a null = r1 unknown stays unknown).
                        ...(project.fileEditPolicy !== undefined
                          ? { fileEditPolicy: project.fileEditPolicy }
                          : {}),
                        organizationProductSpaceId: project.organizationProductSpaceId,
                        myRole: project.myRole,
                        // archivedAt ABSENT — the restored row is unarchived
                        // (the same absence-means-unarchived rule the wire
                        // rows follow).
                      })
                    } catch (error) {
                      // Same copy as HomePage's entries (the shared helper —
                      // the coded 403 keeps its honest 「恢复需联系管理员」);
                      // called with the module i18n: this closure outlives any
                      // render.
                      toast.error(unarchiveFailureCopy(error, (key) => i18n.t(key)))
                    } finally {
                      unarchiveInFlightRef.current = false
                    }
                  })()
                }
                return (
                  <Popover
                    open={popoverOpen}
                    onOpenChange={(open) => setArchivedBadgeOpenTabId(open ? tab.id : null)}
                  >
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        data-testid="topbar-tab-archived-badge"
                        ref={(element) => {
                          if (element) archivedBadgeButtonRefs.current.set(tab.id, element)
                          else archivedBadgeButtonRefs.current.delete(tab.id)
                        }}
                        onClick={(event) => event.stopPropagation()}
                        className="flex-none whitespace-nowrap rounded-md border border-border bg-transparent px-[5px] py-[1px] text-[10px] font-medium leading-[1.4] text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring hover:bg-foreground/10 client-material-fg-hover"
                      >
                        {t("home.projects.archivedBadge")}
                      </button>
                    </PopoverTrigger>
                    <PopoverContent
                      align="start"
                      sideOffset={8}
                      className="w-[220px] p-[12px]"
                      onClick={(event) => event.stopPropagation()}
                    >
                      {canManage ? (
                        <button
                          type="button"
                          data-testid="topbar-archived-unarchive"
                          className="inline-flex min-h-[30px] w-full items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[12px] text-[12px] font-medium text-foreground outline-none hover:bg-foreground-5 focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={restoreFromBadge}
                        >
                          {t("home.projects.unarchive")}
                        </button>
                      ) : (
                        <p
                          data-testid="topbar-archived-member-hint"
                          className="m-0 text-[12px] leading-[1.5] text-muted-foreground"
                        >
                          {t("home.projects.archivedRestoreAdminHint")}
                        </p>
                      )}
                    </PopoverContent>
                  </Popover>
                )
              })()}
              {/* POO-104: the assistant is a permanent entry — no close
                  control, so a mis-click next door can never yank the
                  workbench back to Home. Regular webapp tabs keep theirs.
                  POO-105: close control carries the material fg contract. */}
              {tab.id !== POLO_TAB_ID && (
                <button
                  type="button"
                  className={cn(
                    "flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-foreground/45 hover:bg-foreground/10 client-material-fg-hover hover:text-foreground client-material-fg-muted",
                    // POO-221 D4: inactive tabs reveal × on hover / keyboard focus
                    // only — desktop (≥768) only. FX3 (P2-4): below md the × stays
                    // visible (no hover to reveal it on compact/touch), so the
                    // close affordance never disappears entirely.
                    !active && "opacity-0 max-md:opacity-100 md:group-hover/tab:opacity-100 md:focus-visible:opacity-100",
                  )}
                  aria-label={t("topbar.tabs.close", { title: localizedTabTitle(tab, t) })}
                  onClick={(event) => {
                    event.stopPropagation()
                    closeTab(tab.id)
                  }}
                >
                  <X className="h-3.5 w-3.5" strokeWidth={1.5} />
                </button>
              )}
            </div>
          )
        })}
      </nav>

      {/* === Web app navigation (only while a web app tab is active) === */}
      {showNavigation && (
        <div className="pointer-events-auto titlebar-no-drag flex flex-none items-center gap-0.5 rounded-md border border-foreground/8 bg-foreground/3 p-0.5">
          <button
            type="button"
            className="grid h-7 w-7 place-items-center rounded-md text-foreground/70 outline-none hover:bg-foreground/5 client-material-fg-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-40 client-material-fg-secondary client-material-action"
            disabled={!activeWebAppNavigation?.canGoBack}
            onClick={() => activeWebAppNavigation?.goBack()}
            aria-label={t("topbar.nav.back")}
          >
            <ChevronLeft className="h-4 w-4" strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="grid h-7 w-7 place-items-center rounded-md text-foreground/70 outline-none hover:bg-foreground/5 client-material-fg-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-40 client-material-fg-secondary client-material-action"
            disabled={!activeWebAppNavigation?.canGoForward}
            onClick={() => activeWebAppNavigation?.goForward()}
            aria-label={t("topbar.nav.forward")}
          >
            <ChevronRight className="h-4 w-4" strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="grid h-7 w-7 place-items-center rounded-md text-foreground/70 outline-none hover:bg-foreground/5 client-material-fg-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-40 client-material-fg-secondary client-material-action"
            disabled={!activeWebAppNavigation}
            onClick={() => activeWebAppNavigation?.reloadOrStop()}
            aria-label={activeWebAppNavigation?.isLoading ? t("topbar.nav.stop") : t("topbar.nav.reload")}
          >
            {activeWebAppNavigation?.isLoading
              ? <X className="h-4 w-4" strokeWidth={1.5} />
              : <RefreshCw className="h-4 w-4" strokeWidth={1.5} />}
          </button>
        </div>
      )}

      {/* === RIGHT: Space control + Notifications + Account === */}
      <div className="pointer-events-auto flex flex-none items-center gap-[8px] max-md:gap-1">
        <CurrentProductSpaceLabel />

        {/* POO-467: the redesigned bell — count badge (red while 等你处理)
            and the four-group panel. The tab-focus + navigation contract lives
            in the handlers above. */}
        <NotificationBell onOpenSession={openSessionFromBell} onStopSession={stopSessionFromBell} resolveProjectName={resolveProjectNameForBell} />

        <DropdownMenu
          onOpenChange={(open) => {
            // POO-326 U4 (rule 08): opening the account menu is an auto-read
            // trigger — silent, throttled (60s since the last successful
            // online read) and switch-fenced inside the hook.
            // POO-326 U7 (做法): the menu open also refreshes the admin-entries
            // gates on the same throttled cadence.
            if (open) {
              void productSpace?.onRefreshProductSpacesIfStale?.()
              appShell?.refreshAdminEntries?.()
            }
          }}
        >
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-testid="topbar-account"
              aria-label={t("topbar.account.label")}
              className="titlebar-no-drag ml-[3px] rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {/* POO-487: shared avatar — image when set, initials block
                  (hash-colored) otherwise. */}
              <UserAvatar
                name={selfIdentity.label}
                avatarUrl={selfIdentity.avatarUrl}
                userId={user?.userId ?? null}
                className="size-[28px] text-[14px]"
                textClassName="text-[14px] font-semibold"
                alt={t("topbar.account.label")}
              />
            </button>
          </DropdownMenuTrigger>
          <WorkbenchMenuContent className="w-[min(294px,calc(100vw-24px))]" align="end" minWidth="min-w-0">
            {/* POO-117 P117-02/P117-03: the single workbench menu — account
                entries plus the migrated app menu, in one place.
                POO-326 U1: the Polo AI group is gone; New Window is a plain
                leaf wired to the shared new-window helper. */}
            <WorkbenchAccountMenu
              onNewWindow={() => { void requestNewMainWindow() }}
              canOpenPayment={canOpenPayment ?? undefined}
              onOpenPayment={() => { void openPayment() }}
              canOpenEnterpriseAdmin={canOpenEnterpriseAdmin}
              onOpenEnterpriseAdmin={() => { void openEnterpriseAdmin() }}
              canOpenCreatorCenter={canOpenCreatorCenter}
              onOpenCreatorCenter={() => { void openCreatorCenter() }}
              canCreateEnterprise={appShell?.adminEntries?.enterprise.canCreate === true}
              onOpenCreateEnterprise={() => { void openCreateEnterprise() }}
              onLogoutRequest={() => {
                void requestLogoutConfirm({
                  testId: "topbar-logout-confirm",
                  title: t("topbar.account.logoutConfirmTitle", { name: userLabel }),
                  description: t("topbar.account.logoutConfirmDescription"),
                  confirmLabel: t("topbar.account.logout"),
                  onConfirm: () => appShell?.onAdminLogout?.(),
                })
              }}
            />
          </WorkbenchMenuContent>
        </DropdownMenu>

        {logoutConfirmElement}
      </div>
    </div>
  )
}
