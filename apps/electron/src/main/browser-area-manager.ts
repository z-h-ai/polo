/**
 * BrowserAreaManager — POO-265 U2 (Plan decisions B & C).
 *
 * The MAIN-PROCESS TRUTH of every conversation's browser area: its tabs (in
 * order), the active tab, the collapsed state and the recently-closed stack.
 * Areas are keyed by the COMPOUND `(local workspace id, session id)` — a
 * same-id session in another workspace is a different area and the two never
 * see each other (decision B).
 *
 * Dependency direction: this manager DEPENDS on BrowserPaneManager (BPM) and
 * subscribes to its lifecycle callbacks; BPM never depends back. BPM owns the
 * page views / instances (`createAreaTab`, `activateAreaTab`, `destroyAreaTab`,
 * `navigate`); this manager owns the AREA state around them and the open /
 * close / switch / reorder / collapse / auto-present orchestration (Spec D3 /
 * D4 / D8).
 *
 * Callback wiring (single-slot contract): BPM's `onSessionDestroyed` and
 * `onAllDestroyed` are subscribed HERE (see `attach`). BPM's single-slot
 * `onStateChange` / `onRemoved` / `onOpenRequested` are owned by
 * `handlers/browser.ts` (they drive the renderer broadcasts), so the handler
 * layer FORWARDS those events into this manager via `onInstanceStateChanged`,
 * `onInstanceRemoved` and `presentInstance` — see handlers/browser.ts.
 *
 * The renderer mirrors the area through the `browserArea.*` channels and
 * filters by BOTH workspace ids (`workspaceId` = local `L`,
 * `remoteWorkspaceId` = remote `R | null`) — the same dual-id contract as the
 * browserPane stream, which is what keeps two workspaces' main windows from
 * seeing each other's areas.
 *
 * NOT in this unit (append-only seams, Plan decision C): renderer components
 * (U4a/U4b), take-over/stop gating (U3a/U3b), canvas tabs (U5 —
 * `openCanvasTab`/`pinCanvasTab`; phase C moves the canvas carrier between the
 * hosts via U5's `mountToHost` — the call point is in `popOut` /
 * `teardownCarrier`, and `canvas-popup-manager.assertOwner` must then accept
 * the registered carrier window via `getPopoutWindowForSession`), file tabs
 * (U8 — `openFile`; restore re-validation call point below).
 */

import { dialog, nativeTheme, app } from 'electron'
import { BrowserWindow } from 'electron'
import { join } from 'path'
import { loadStoredConfigReadonly } from '@polo-ai/shared/config/storage'
import {
  CodedError,
  type BrowserAreaInfo,
  type BrowserAreaPopoutInfo,
  type BrowserAreaRecentlyClosedEntry,
  type BrowserAreaRemovedPayload,
  type BrowserAreaFlashTabPayload,
  type BrowserInstanceInfo,
} from '@polo-ai/shared/protocol'
import { i18n } from '@polo-ai/shared/i18n'
import { mainLog } from './logger'
import { resolveBrowserNavigationUrl } from './browser-navigation-scheme'
import { resolveWorkspaceIds } from './workspace-id-lookup'
import type { BrowserPaneManager } from './browser-pane-manager'

const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL

/** POO-265 U6 / Spec D6 + companion defaults: the carrier window geometry. */
const POPOUT_DEFAULT_WIDTH = 1100
const POPOUT_DEFAULT_HEIGHT = 760
const POPOUT_MIN_WIDTH = 480
const POPOUT_MIN_HEIGHT = 360

/** Per-area recently-closed stack depth (Plan decision B, S3). */
const RECENTLY_CLOSED_MAX = 10

/** A tab inside an area — a mirror of the backing instance's identity. */
export interface BrowserAreaTab {
  id: string
  kind: 'web' | 'file-html' | 'canvas'
  role: 'agent' | 'user'
  title: string
  url: string
}

/** Internal area state. The wire shape is {@link BrowserAreaInfo}. */
interface BrowserArea {
  /** Local workspace id (L); may equal R when no local mirror is known (logged). */
  workspaceId: string | null
  /** Remote mirror id (R | null) — rides every broadcast for dual-id filtering. */
  remoteWorkspaceId: string | null
  /** BARE session id (remote owner-key prefixes stripped, decision B). */
  sessionId: string
  tabs: BrowserAreaTab[]
  activeTabId: string | null
  collapsed: boolean
  recentlyClosed: BrowserAreaRecentlyClosedEntry[]
  /** U6: independent-window carrier state (`null` while the area lives in the right pane). */
  popout: BrowserAreaPopoutInfo | null
}

/**
 * POO-265 U6: one carrier window per area (Spec D6). The window hosts the
 * `browser-area` renderer entry, which mirrors the area over the same
 * `browserArea.*` channels and embeds the ACTIVE tab itself (`browserPane.embed`
 * resolves the host window from the IPC sender — the carrier). The move is the
 * existing detach/embed machinery on the SAME WebContents; nothing is rebuilt.
 */
interface PopoutCarrier {
  window: BrowserWindow
  workspaceId: string | null
  /** Remove the listeners this manager registered on the window. */
  detach: () => void
}

/** Workspace list entry shape this manager needs to map R → L (decision B). */
export interface WorkspaceRef {
  id: string
  remoteServer?: { remoteWorkspaceId: string } | null
}

export interface BrowserAreaManagerDeps {
  browserPaneManager: BrowserPaneManager
  /** Canvas popup host — session teardown destroys its popout (U5 fills the real flow). */
  canvasPopupManager?: { destroy(sessionId: string, notify?: boolean): void } | null
  /**
   * U6: the window manager — the carrier registers as an AUX window owned by
   * its workspace's main window, and the parking-window host rules read the
   * registered carriers through BPM's `setAreaPopoutHostsProvider`.
   * Structural on purpose (tests inject doubles).
   */
  windowManager?: BrowserAreaManagerWindowManager | null
  /**
   * U6: preload for the carrier renderer. Production leaves the default
   * (`bootstrap-preload.cjs` next to the bundle — it already exposes the full
   * `electronAPI`, so no new preload is needed); the E2E harness injects its
   * fixture preload.
   */
  popoutPreloadPath?: string
  /**
   * Local workspace list for the R → L reverse mapping. Defaults to a
   * read-only load of the app config store (no repair, no folder/icon scans —
   * see {@link readOnlyWorkspaceRefs}); tests inject a static list.
   */
  listWorkspaces?: () => WorkspaceRef[]
}

/**
 * The slice of WindowManager the carrier + (from U7) the host shortcut
 * listener need. Structural so tests can inject a partial double.
 */
export interface BrowserAreaManagerWindowManager {
  getWindowByWorkspace?(workspaceId: string): BrowserWindow | null | undefined
  /** U6: register the carrier as an AUX window (never resolves as a main window). */
  registerAuxWindow?(
    window: BrowserWindow,
    workspaceId: string | null,
    options?: { ownerWindow?: BrowserWindow | null; areaPopout?: boolean },
  ): void
  unregisterAuxWindow?(webContentsId: number): void
  /** U7: every live managed MAIN window (area popout carriers excluded). */
  getMainWindowWebContents?(): BrowserWindow[]
  /** U7: is this webContents id a managed MAIN window's renderer? */
  isManagedMainWindowWebContents?(webContentsId: number): boolean
}

/** Broadcast callbacks — registered once by handlers/browser-area.ts. */
type AreaChangedCallback = (area: BrowserAreaInfo) => void
type AreaRemovedCallback = (payload: BrowserAreaRemovedPayload) => void
type FlashTabCallback = (payload: BrowserAreaFlashTabPayload) => void

/** Strip a remote owner-key prefix (`remote:<ws>:<sid>` → `<sid>`). BPM keeps the raw keys on instances; infos are already stripped. */
function bareSessionId(sessionKey: string | null | undefined): string | null {
  if (!sessionKey) return null
  if (sessionKey.startsWith('remote:')) {
    const rest = sessionKey.slice('remote:'.length)
    const colon = rest.indexOf(':')
    if (colon !== -1) return rest.slice(colon + 1)
  }
  return sessionKey
}

/**
 * Read-only workspace loader for the R → L reverse mapping (U2 r1 Minor5).
 *
 * The area manager resolves ids on every session-addressed RPC, so the loader
 * must be cheap and side-effect free: `getWorkspaces()` additionally repairs
 * the stored config, reads every workspace folder's config and stats icon
 * files — work for a one-shot startup read, too much per RPC. This reads the
 * config file once with `loadStoredConfigReadonly()` and keeps only the two
 * fields the id mapping needs. Being always-fresh from disk there is no cache
 * to invalidate — workspace add/remove/rename is picked up on the next call.
 */
function readOnlyWorkspaceRefs(): WorkspaceRef[] {
  const config = loadStoredConfigReadonly()
  return (config?.workspaces ?? []).map((ws) => ({
    id: ws.id,
    remoteServer: ws.remoteServer ?? null,
  }))
}

/** Compare URLs ignoring the fragment (decision B dedup rule). */
export function urlWithoutFragment(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    return parsed.toString()
  } catch {
    // Not a parseable URL (about:blank, custom schemes) — compare verbatim.
    const hashIndex = url.indexOf('#')
    return hashIndex === -1 ? url : url.slice(0, hashIndex)
  }
}

/**
 * Canonical serialization for the "switch or reload" comparison (r2 N1).
 * `new URL(u).toString()` folds serialization-only differences (a bare host
 * gains its trailing slash, escaped characters, …) while KEEPING the
 * fragment — a fragment-only difference must still count as different so
 * decision B's in-place navigation fires. The dedup key above strips the
 * fragment; the two comparisons answer different questions on purpose: dedup
 * finds the tab, canonical decides whether its document must reload.
 */
function canonicalUrl(url: string): string {
  try {
    return new URL(url).toString()
  } catch {
    return url
  }
}

export class BrowserAreaManager {
  private readonly bpm: BrowserPaneManager
  /** Resolved late — the canvas manager is constructed after this manager in index.ts. */
  private canvasPopupManager: BrowserAreaManagerDeps['canvasPopupManager']
  /** U6: window manager (constructor or late — index.ts may construct either order). */
  private windowManager: BrowserAreaManagerDeps['windowManager']
  private readonly popoutPreloadPath: string
  private readonly listWorkspaces: () => WorkspaceRef[]
  /** U6: area compound key → its carrier window. One window per conversation (Spec D6). */
  private readonly carriers = new Map<string, PopoutCarrier>()

  /** COMPOUND key `${workspaceId ?? ''}\u0000${sessionId}` → area. */
  private readonly areas = new Map<string, BrowserArea>()
  /** Per-workspace "current conversation" — the expand-on-open switch target. */
  private readonly currentSessionByWorkspace = new Map<string, string>()
  /** Per-workspace "focus is inside the area root" (U7 reads this). */
  private readonly areaFocusByWorkspace = new Map<string, { focused: boolean; sessionId: string | null }>()
  /** Per-area renderer capability bit for take-over/stop UI (U3a/U3b read this). */
  private readonly controlSupportedByArea = new Map<string, boolean>()
  /**
   * Agent tabs that already had their ONE automatic switch-and-expand
   * (Spec D8 "首次" = once per conversation tab; the same tab is reused across
   * turns, so per-tab == per-conversation). User focus / embed / an earlier
   * automatic switch all mark the tab used.
   */
  private readonly autoPresentedTabIds = new Set<string>()
  /** Last serialized area JSON per compound key — skip no-op broadcasts. */
  private readonly lastBroadcast = new Map<string, string>()
  /**
   * Manager-initiated navigations in flight: tab id → `{ target, previousUrl }`
   * (both resolved URLs — `target` is what the engine will actually load).
   * While one is pending, instance state events must not regress the tab
   * mirror to the PRE-navigation document (late events from the old page):
   * titles always apply, URLs are dropped only when the event reports the
   * pre-navigation URL. The guard is released when the instance catches up to
   * the target AND again in {@link startNavigation}'s settle handler, which
   * resyncs the mirror from the instance's settled state.
   */
  private readonly pendingNavigationByTab = new Map<string, { target: string; previousUrl: string }>()
  /**
   * Assistant tabs with a close-confirmation dialog currently in flight
   * (r1 J2): a concurrent second close request must not pop a second dialog
   * nor push a duplicate recently-closed entry.
   */
  private readonly pendingAssistantCloseTabIds = new Set<string>()

  private areaChangedCallback: AreaChangedCallback | null = null
  private areaRemovedCallback: AreaRemovedCallback | null = null
  private flashTabCallback: FlashTabCallback | null = null

  constructor(deps: BrowserAreaManagerDeps) {
    this.bpm = deps.browserPaneManager
    this.canvasPopupManager = deps.canvasPopupManager ?? null
    this.windowManager = deps.windowManager ?? null
    this.popoutPreloadPath = deps.popoutPreloadPath ?? join(__dirname, 'bootstrap-preload.cjs')
    this.listWorkspaces = deps.listWorkspaces ?? readOnlyWorkspaceRefs
  }

  /**
   * Late-resolve the canvas popup host (index.ts constructs it after this
   * manager). Only the session-teardown seam uses it — a no-op without one.
   */
  setCanvasPopupManager(canvasPopupManager: NonNullable<BrowserAreaManagerDeps['canvasPopupManager']>): void {
    this.canvasPopupManager = canvasPopupManager
  }

  /** U6: late-resolve the window manager when index.ts constructs it after this manager. */
  setWindowManager(windowManager: NonNullable<BrowserAreaManagerDeps['windowManager']>): void {
    this.windowManager = windowManager
  }

  // ---------------------------------------------------------------------------
  // Subscriptions
  // ---------------------------------------------------------------------------

  /**
   * Subscribe the manager to BPM's session-teardown callbacks. Called once by
   * main `index.ts` right after construction. (`onInstanceStateChanged` /
   * `onInstanceRemoved` / `presentInstance` are forwarded by the handler layer
   * instead — BPM's slots for those are single and owned by handlers/browser.ts.)
   */
  attach(): void {
    this.bpm.onSessionDestroyed((workspaceId, sessionId) => {
      this.handleSessionDestroyed(workspaceId, sessionId)
    })
    this.bpm.onAllDestroyed(() => {
      this.handleAllDestroyed()
    })
  }

  /** Broadcast registrations (handlers/browser-area.ts). */
  onAreaChanged(callback: AreaChangedCallback): void {
    this.areaChangedCallback = callback
  }

  onAreaRemoved(callback: AreaRemovedCallback): void {
    this.areaRemovedCallback = callback
  }

  onFlashTab(callback: FlashTabCallback): void {
    this.flashTabCallback = callback
  }

  // ---------------------------------------------------------------------------
  // Instance-event forwards (from handlers/browser.ts)
  // ---------------------------------------------------------------------------

  /**
   * BPM STATE_CHANGED forward. Two jobs: (1) keep an area tab's title/url
   * mirror fresh (titles follow the page — Spec D8), and (2) ADOPT area tabs
   * that were created outside this manager — most notably the assistant tab
   * `createForSession` step 4 now unconditionally creates (main-session
   * ruling on U1b deviation 1): the tab joins its session's area on first
   * sight so the renderer can show it.
   */
  onInstanceStateChanged(info: BrowserInstanceInfo): void {
    const area = this.findAreaByTabId(info.id)
    if (!area) {
      if (info.role !== undefined) this.adoptOrphanAreaTab(info)
      return
    }
    const tab = area.tabs.find((t) => t.id === info.id)
    if (!tab) return
    let changed = false
    const pending = this.pendingNavigationByTab.get(tab.id)
    if (pending) {
      // A manager-initiated navigation is in flight. Drop only events that
      // report the PRE-navigation document (late state pushes from the old
      // page) — everything else is the navigation progressing (normalized
      // address, redirect, in-page fragment move). Titles ALWAYS apply: the
      // loaded document's title events must reach the mirror, and an in-page
      // navigation has no title event to lose the current title to (r1 Major).
      if (tab.title !== info.title) { tab.title = info.title; changed = true }
      if (info.url !== pending.previousUrl && tab.url !== info.url) {
        tab.url = info.url
        changed = true
      }
      // The instance catching up to the target releases the guard early;
      // startNavigation's settle handler releases it unconditionally.
      if (urlWithoutFragment(info.url) === urlWithoutFragment(pending.target)) {
        this.pendingNavigationByTab.delete(tab.id)
      }
    } else {
      if (tab.title !== info.title) { tab.title = info.title; changed = true }
      if (tab.url !== info.url) { tab.url = info.url; changed = true }
    }
    // Decision E: a user (or assistant) EMBED of the tab burns its pending
    // automatic switch — embed is visible only through the instance stream.
    if (info.hostMode === 'embedded') this.markAutoPresented(info.id)
    if (changed) this.broadcastArea(area)
  }

  /**
   * Drive a manager-initiated navigation and hold the tab mirror on the
   * target URL until the instance state catches up (see
   * {@link pendingNavigationByTab}). `url` is resolved through
   * `resolveBrowserNavigationUrl` first — the mirror and the open-dedup
   * comparison must use the SAME address the engine actually loads
   * (`https://` completion, search fallback), otherwise the mirror would show
   * the raw input while the instance reports the normalized URL (r1 Major).
   *
   * When the navigation settles — SUCCESS or FAILURE — the guard is released
   * and the mirror is resynced once from the instance's latest state: the
   * engine loads the normalized/redirected address, and a failed navigation
   * leaves the previous document in place; either way instance state, not the
   * requested string, is what the renderer must end up showing. A navigation
   * SUPERSEDED by a newer one on the same tab does not resync at all — its
   * instance read can only race the newer load and would briefly regress the
   * mirror to the old document (r2 N2a); the newer settle does the resync.
   * Errors are logged, never thrown to the RPC caller.
   */
  private startNavigation(tab: BrowserAreaTab, url: string): void {
    const resolution = resolveBrowserNavigationUrl(url)
    const target = resolution.ok ? resolution.url : url
    const previousUrl = tab.url
    tab.url = target
    tab.title = target
    this.pendingNavigationByTab.set(tab.id, { target, previousUrl })
    void this.bpm.navigate(tab.id, target)
      .catch((error) => {
        mainLog.warn(`[browser-area] navigation failed tab=${tab.id}: ${error instanceof Error ? error.message : String(error)}`)
      })
      .finally(() => {
        // Release the guard for both outcomes (the .catch above handles the
        // rejection; .finally runs after it on failure and after resolution
        // on success), then RESYNC: pull the instance's settled state through
        // the same event path so the mirror converges even when no page event
        // ever matched the requested string (redirects, normalization,
        // blocked/failed loads).
        const pending = this.pendingNavigationByTab.get(tab.id)
        // A NEWER navigation on this tab owns the guard now (r2 N2a): this
        // stale settle must not resync — the instance still reports the old
        // document mid-newer-load, so resyncing here only flickers the mirror
        // (E2). The newer settle releases the guard and resyncs.
        if (pending && pending.target !== target) return
        if (pending) {
          this.pendingNavigationByTab.delete(tab.id)
        }
        const settled = this.getInstanceInfo(tab.id)
        if (settled) this.onInstanceStateChanged(settled)
      })
  }

  /**
   * BPM REMOVED forward (fires for EVERY destroyed instance, any path —
   * account switch, session teardown, explicit close): drop the tab from its
   * area; an emptied area is deleted (account-switch semantics, decision B).
   */
  onInstanceRemoved(id: string): void {
    const area = this.findAreaByTabId(id)
    if (!area) return
    this.removeTabFromArea(area, id)
    if (area.tabs.length === 0) this.deleteArea(area)
    else this.broadcastArea(area)
  }

  // ---------------------------------------------------------------------------
  // Automatic presentation (Spec D8 / companion default 6, Plan decision E)
  // ---------------------------------------------------------------------------

  /**
   * Present the instance's tab in its area.
   *
   * - `reason 'focus' | 'return'` (user-driven: browser entry click,
   *   toolbar return): expand the area and switch to the tab.
   * - `reason 'automatic'`: the ONCE-PER-TAB switch. When `via` is
   *   `'open-requested'`, BPM already gated the call on
   *   `automaticPresentationEligible` (it consumes the flag BEFORE the
   *   OPEN_REQUESTED callback fires), so the call itself vouches first use.
   *   On the direct path (U3b's setAgentControl jump) the flag is still
   *   readable and is consulted, so a tab the user already focused / hid /
   *   embedded only flashes. First use AND the tab's session is the current
   *   conversation → expand + switch; anything else → FLASH broadcast only.
   *
   * Legacy (role-less) instances are ignored — the old popup chain is decision
   * M and must not gain area semantics.
   */
  presentInstance(
    id: string,
    _host?: BrowserWindow | null,
    reason: 'focus' | 'return' | 'automatic' = 'focus',
    via?: { openRequested?: boolean },
  ): void {
    const info = this.getInstanceInfo(id)
    if (!info || info.role === undefined) return

    const area = this.findAreaByTabId(id) ?? this.adoptOrphanAreaTab(info)
    if (!area) return

    if (reason === 'automatic') {
      const firstUse = via?.openRequested
        ? !this.autoPresentedTabIds.has(id)
        : !this.autoPresentedTabIds.has(id) && this.bpm.isAutomaticPresentationEligible(id)
      if (!firstUse) {
        this.emitFlash(area, id)
        return
      }
      this.markAutoPresented(id)
      const current = area.workspaceId !== null
        ? this.currentSessionByWorkspace.get(area.workspaceId ?? '')
        : undefined
      if (current === area.sessionId) {
        area.collapsed = false
        this.activateTabInArea(area, id)
        this.broadcastArea(area)
      } else {
        this.emitFlash(area, id)
      }
      return
    }

    // focus / return: explicit user presentation — expand and switch.
    this.markAutoPresented(id)
    area.collapsed = false
    this.activateTabInArea(area, id)
    // U6: a carried area presents in its carrier — focus it instead of a
    // (non-existent) sidebar presentation.
    if (area.popout) this.focusCarrierWindow(area)
    this.broadcastArea(area)
  }

  // ---------------------------------------------------------------------------
  // RPC surface (handlers/browser-area.ts resolves the caller workspace to L)
  // ---------------------------------------------------------------------------

  list(): BrowserAreaInfo[] {
    return [...this.areas.values()].map((area) => this.toInfo(area))
  }

  /**
   * Spec D3: open a URL in the session's area. Dedup ignores fragments — a
   * fragment-only difference switches to the existing tab and navigates it in
   * place to the FULL new URL; an identical URL only switches; otherwise a NEW
   * user web tab is created (assistant tabs are NEVER reused for user opens,
   * and user operations never yield an assistant tab). When the session is the
   * workspace's current conversation the area expands and the tab activates;
   * otherwise only the mirror updates.
   */
  openUrl(input: { url: string; workspaceId: string | null; sessionId: string; activation?: 'active' | 'background' }): BrowserAreaInfo {
    const { url } = input
    const sessionId = this.requireSessionId(input.sessionId)
    const workspaceId = input.workspaceId ?? null
    const area = this.getOrCreateArea(workspaceId, sessionId)
    // Dedup on the RESOLVED address (r1 Major, Spec D3「规范化 URL 相同」):
    // `example.com` and `https://example.com` are the same tab, and a mirror
    // that settled on a normalized/redirected URL must still dedup against
    // later opens of the original input.
    const resolution = resolveBrowserNavigationUrl(url)
    const targetUrl = resolution.ok ? resolution.url : url
    const compare = urlWithoutFragment(targetUrl)

    // Dedup over USER tabs only — assistant tabs are never targets of an open.
    const existing = area.tabs.find((t) => t.role === 'user' && t.kind !== 'canvas' && urlWithoutFragment(t.url) === compare)
    if (existing) {
      // Compare CANONICAL forms (r2 N1 / Spec D3): the mirror may have
      // settled on an engine-normalized address (`https://example.com/`)
      // while the input serializes differently (`https://example.com`) —
      // same destination, only switch. A fragment-only difference still
      // differs canonically, so it navigates in place to the full URL
      // (decision B).
      if (canonicalUrl(existing.url) !== canonicalUrl(targetUrl)) {
        this.startNavigation(existing, targetUrl)
      }
      if (input.activation !== 'background') {
        this.expandAndActivateForCurrentSession(area, existing.id)
      }
      this.broadcastArea(area)
      return this.toInfo(area)
    }

    const tab = this.createUserWebTab(area, sessionId)
    this.startNavigation(tab, targetUrl)
    if (input.activation !== 'background') {
      this.expandAndActivateForCurrentSession(area, tab.id)
    }
    this.broadcastArea(area)
    return this.toInfo(area)
  }

  /** Spec D4/R1-A: the 「＋」 — a fresh empty web tab. */
  openNewTab(input: { workspaceId: string | null; sessionId: string }): BrowserAreaInfo {
    const sessionId = this.requireSessionId(input.sessionId)
    const area = this.getOrCreateArea(input.workspaceId ?? null, sessionId)
    const tab = this.createUserWebTab(area, sessionId)
    this.expandAndActivateForCurrentSession(area, tab.id)
    this.broadcastArea(area)
    return this.toInfo(area)
  }

  activateTab(input: { workspaceId: string | null; sessionId: string; tabId: string }): BrowserAreaInfo {
    const area = this.requireArea(input.workspaceId ?? null, input.sessionId)
    const tab = this.requireTab(area, input.tabId)
    // User focus on a tab burns its pending automatic switch (decision E:
    // 手动聚焦也算已用).
    this.markAutoPresented(tab.id)
    this.activateTabInArea(area, tab.id)
    this.broadcastArea(area)
    return this.toInfo(area)
  }

  /**
   * Spec D4: close one tab. An assistant tab asks for confirmation (companion
   * default 2, reusing the existing wording with `common.close` as the
   * title); a cancel leaves everything untouched and re-broadcasts (JSON
   * dedup bypassed) so an optimistic renderer restores the tab. The closed
   * tab's URL joins the recently-closed stack (depth 10). Closing the LAST
   * tab deletes the area (the stack dies with it — Plan decision B, S3).
   */
  async closeTab(input: { workspaceId: string | null; sessionId: string; tabId: string; hostWindow?: BrowserWindow | null }): Promise<BrowserAreaInfo | null> {
    const area = this.requireArea(input.workspaceId ?? null, input.sessionId)
    const tab = this.requireTab(area, input.tabId)

    if (tab.role === 'agent') {
      // Concurrent closes of the SAME assistant tab (r1 J2): the second
      // request returns the untouched mirror instead of popping a second
      // dialog and double-recording the close.
      if (this.pendingAssistantCloseTabIds.has(tab.id)) {
        return this.toInfo(area)
      }
      this.pendingAssistantCloseTabIds.add(tab.id)
      try {
        const parent = input.hostWindow && !input.hostWindow.isDestroyed() ? input.hostWindow : null
        const options = {
          type: 'warning' as const,
          title: i18n.t('common.close'),
          message: i18n.t('browserPane.sidebar.closeActiveTitle'),
          detail: i18n.t('browserPane.sidebar.closeActiveBody'),
          buttons: [i18n.t('common.cancel'), i18n.t('common.close')],
          defaultId: 0,
          cancelId: 0,
        }
        const answer = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
        if (answer.response !== 1) {
          // Cancelled — re-broadcast so an optimistic renderer mirror
          // restores. The state equals the last broadcast, so the JSON dedup
          // would swallow it; force the replay (r1 Minor3).
          this.lastBroadcast.delete(this.areaKeyOf(area))
          this.broadcastArea(area)
          return this.toInfo(area)
        }
      } finally {
        this.pendingAssistantCloseTabIds.delete(tab.id)
      }
    }

    // Record BEFORE the destroy — the REMOVED forward shrinks (possibly
    // deletes) the area synchronously inside destroyAreaTab, and handles the
    // active-tab selection (Spec D4) and the emptied-area deletion itself.
    this.pushRecentlyClosed(area, {
      kind: tab.kind,
      ...(tab.kind === 'web' ? { url: tab.url } : {}),
      closedAt: Date.now(),
    })
    this.bpm.destroyAreaTab(tab.id)

    const remaining = this.areas.get(this.areaKeyOf(area))
    if (!remaining) return null
    // The REMOVED forward picked the new active tab — push the BPM-side
    // activeInArea marker too, so the instance stream agrees with the area
    // mirror (r1 Minor4; previously only the area's activeTabId moved).
    if (remaining.activeTabId) {
      this.activateTabInArea(remaining, remaining.activeTabId)
    }
    this.broadcastArea(remaining)
    return this.toInfo(remaining)
  }

  /**
   * Spec D4 ⌘⇧T: reopen the most recently closed tab. Restore is a REOPEN —
   * a fresh WebContents, no page state; an assistant tab restores as a plain
   * user web tab. Canvas re-opens its carrier (U5 call point) and file tabs
   * re-validate before reopening (U8 call point, fail-closed until then).
   */
  restoreClosedTab(input: { workspaceId: string | null; sessionId: string }): BrowserAreaInfo | null {
    const sessionId = this.requireSessionId(input.sessionId)
    const area = this.requireArea(input.workspaceId ?? null, input.sessionId)
    const entry = area.recentlyClosed.shift()
    if (!entry) return this.toInfo(area)

    if (entry.kind === 'canvas') {
      // U5 call point: re-open the canvas carrier from entry.app. Nothing in
      // U2 can push canvas entries, so this stays a logged no-op until then.
      mainLog.warn('[browser-area] canvas restore requested before U5 — skipped')
      this.broadcastArea(area)
      return this.toInfo(area)
    }

    if (entry.kind === 'file-html') {
      // U8 call point: re-validate the path against the allowed dirs and the
      // sensitive list; a rejected file falls back to the sandbox viewer.
      // Nothing in U2 can push file entries; fail closed until U8 lands.
      mainLog.warn('[browser-area] file restore requested before U8 — skipped')
      this.broadcastArea(area)
      return this.toInfo(area)
    }

    const tab = this.createUserWebTab(area, sessionId)
    this.startNavigation(tab, entry.url ?? 'about:blank')
    this.expandAndActivateForCurrentSession(area, tab.id)
    this.broadcastArea(area)
    return this.toInfo(area)
  }

  /** Reorder a tab (drag). Index clamped to the current array bounds. */
  moveTab(input: { workspaceId: string | null; sessionId: string; tabId: string; toIndex: number }): BrowserAreaInfo {
    const area = this.requireArea(input.workspaceId ?? null, input.sessionId)
    const from = area.tabs.findIndex((t) => t.id === input.tabId)
    if (from === -1) {
      throw new CodedError('BROWSER_INSTANCE_NOT_OWNED', `Tab "${input.tabId}" does not belong to this browser area.`)
    }
    const clamped = Math.max(0, Math.min(Math.trunc(input.toIndex) || 0, area.tabs.length - 1))
    const [moved] = area.tabs.splice(from, 1)
    area.tabs.splice(clamped, 0, moved)
    this.broadcastArea(area)
    return this.toInfo(area)
  }

  /** Spec D4: collapse / expand. Tabs stay alive while collapsed. */
  setCollapsed(input: { workspaceId: string | null; sessionId: string; collapsed: boolean }): BrowserAreaInfo {
    const area = this.requireArea(input.workspaceId ?? null, input.sessionId)
    area.collapsed = input.collapsed
    this.broadcastArea(area)
    return this.toInfo(area)
  }

  /**
   * Record the workspace's current conversation — the switch target for the
   * open orchestration (Spec D3) and the auto-presentation (Spec D8).
   */
  setActiveSession(input: { workspaceId: string | null; sessionId: string }): void {
    const sessionId = this.requireSessionId(input.sessionId)
    if (input.workspaceId) {
      this.currentSessionByWorkspace.set(input.workspaceId, sessionId)
    }
  }

  /** Record "focus is inside the area root" for the calling workspace (U7 reads this). */
  setAreaFocus(input: { workspaceId: string | null; sessionId: string; focused: boolean }): void {
    const wsKey = input.workspaceId ?? ''
    this.areaFocusByWorkspace.set(wsKey, {
      focused: input.focused,
      sessionId: bareSessionId(input.sessionId),
    })
  }

  /** Record whether the renderer can host the take-over / stop UI (U3a/U3b read this). */
  setControlSupported(input: { workspaceId: string | null; sessionId: string; supported: boolean }): void {
    const sessionId = this.requireSessionId(input.sessionId)
    const area = this.areas.get(this.areaKey(input.workspaceId ?? null, sessionId))
    if (!area) return
    this.controlSupportedByArea.set(this.areaKeyOf(area), input.supported)
  }

  // ---------------------------------------------------------------------------
  // POO-265 U6: the independent-window carrier (Spec D6 / decision G / D7)
  // ---------------------------------------------------------------------------

  /**
   * Pop the area out into its standalone window (Spec D6 「弹出」).
   *
   * Every tab is PARKED first (leaving the sidebar embed / the parking sink
   * untouched otherwise) and the carrier renderer — once it loads — re-embeds
   * the ACTIVE tab itself: its `BrowserAreaContent` mount effect calls
   * `browserPane.embed`, and that handler resolves the host window from the
   * IPC sender, i.e. the carrier. The move therefore reuses the existing
   * detach/embed machinery on the SAME WebContents — no destroy, page state
   * survives (BROWSER-06). `manual: true` (user intent) may focus the carrier;
   * `manual: false` (narrow-layout auto pop-out) NEVER steals focus — the
   * carrier is revealed with `showInactive()` only (decision H, BROWSER-08).
   */
  popOut(input: { workspaceId: string | null; sessionId: string; manual: boolean }): BrowserAreaInfo {
    const area = this.requireArea(input.workspaceId ?? null, input.sessionId)
    if (area.tabs.length === 0) return this.toInfo(area)

    const key = this.areaKeyOf(area)
    const existing = this.carriers.get(key)
    if (existing) {
      // Already carried. A manual request upgrades an AUTO carrier (user
      // intent wins) and focuses it; an auto request leaves a manual carrier
      // alone and does not steal focus either way (Spec D7).
      if (input.manual && area.popout && !area.popout.manual) {
        area.popout = { ...area.popout, manual: true }
        this.broadcastArea(area)
      }
      if (input.manual) this.focusCarrierWindow(area)
      return this.toInfo(area)
    }

    // Build the window BEFORE touching the tabs: a failed creation leaves the
    // sidebar presentation untouched.
    const carrier = this.createCarrierWindow(area, input.manual)
    // Park EVERY tab — the carrier renderer re-embeds the active one through
    // its own mount effect. Same WebContents all the way (Spec D6).
    for (const tab of area.tabs) this.parkTabQuietly(tab.id)
    area.popout = {
      windowId: carrier.window.webContents.id,
      manual: input.manual,
      bounds: this.carrierBounds(carrier.window),
    }
    this.broadcastArea(area)
    return this.toInfo(area)
  }

  /**
   * Return the area from its carrier (Spec D6 「收回」 / the carrier window's
   * close button share this path). Every tab is parked off the carrier FIRST
   * (a view still attached would die with the window), then the window is
   * destroyed; the right pane re-embeds the active tab from the mirror.
   */
  returnToSidebar(input: { workspaceId: string | null; sessionId: string }): BrowserAreaInfo {
    const area = this.requireArea(input.workspaceId ?? null, input.sessionId)
    this.teardownCarrier(area)
    return this.toInfo(area)
  }

  /** Focus the area's carrier (Spec D5 narrow 「在独立窗口中 · 显示」). No-op without one. */
  focusPopout(input: { workspaceId: string | null; sessionId: string }): BrowserAreaInfo {
    const area = this.requireArea(input.workspaceId ?? null, input.sessionId)
    this.focusCarrierWindow(area)
    return this.toInfo(area)
  }

  /**
   * BPM `focus()` redirect seam (decision G): a tab whose area is carried
   * must NOT have a main window shown/focused — the carrier takes the focus.
   * Returns true when it consumed the request. Wired by index.ts.
   */
  focusPopoutForTab(tabId: string): boolean {
    const area = this.findAreaByTabId(tabId)
    if (!area || !area.popout) return false
    this.focusCarrierWindow(area)
    return true
  }

  /** U6/harness read seam: the live carrier windows (broadcast mirroring, tests). */
  getPopoutWindows(): BrowserWindow[] {
    const windows: BrowserWindow[] = []
    for (const carrier of this.carriers.values()) {
      if (!carrier.window.isDestroyed()) windows.push(carrier.window)
    }
    return windows
  }

  /** U7 phase C seam: the carrier hosting a given session's area (canvas `assertOwner` needs this). */
  getPopoutWindowForSession(workspaceId: string | null, sessionId: string): BrowserWindow | null {
    const area = this.areas.get(this.areaKey(workspaceId, sessionId))
    if (!area || !area.popout) return null
    const carrier = this.carriers.get(this.areaKeyOf(area))
    return carrier && !carrier.window.isDestroyed() ? carrier.window : null
  }

  private focusCarrierWindow(area: BrowserArea): void {
    const carrier = this.carriers.get(this.areaKeyOf(area))
    if (!carrier) return
    const win = carrier.window
    if (win.isDestroyed()) return
    try {
      if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore()
      win.show()
      win.focus()
    } catch (error) {
      mainLog.warn(`[browser-area] carrier focus failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Build the carrier window: a SYSTEM-STANDARD window with a NATIVE title
   * bar (Spec D6 — no hiddenInset), default 1100×760, minimum 480×360
   * (companion defaults). Registered as an AUX window owned by the workspace's
   * main window, so `getWindowByWorkspace` and the parking-window host rules
   * never mistake it for a main window. `manual` carriers take focus when
   * ready (「弹出时聚焦」, Plan 遗漏表 D3 行); AUTO carriers use `showInactive()`
   * only (decision H).
   */
  private createCarrierWindow(area: BrowserArea, manual: boolean): PopoutCarrier {
    const workspaceId = area.workspaceId
    const owner = workspaceId ? this.windowManager?.getWindowByWorkspace?.(workspaceId) ?? null : null
    const win = new BrowserWindow({
      width: POPOUT_DEFAULT_WIDTH,
      height: POPOUT_DEFAULT_HEIGHT,
      minWidth: POPOUT_MIN_WIDTH,
      minHeight: POPOUT_MIN_HEIGHT,
      show: false,
      title: this.carrierTitle(area),
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#2b292e' : '#fafafb',
      // Windows / Linux: the carrier is a plain document window — no menu bar.
      autoHideMenuBar: true,
      webPreferences: {
        // The bootstrap preload already exposes the full electronAPI — reuse
        // it, no new preload (the harness injects its fixture preload).
        preload: this.popoutPreloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        // The canvas carrier guest rides in this window from U5 (phase C).
        webviewTag: true,
      },
    })
    const key = this.areaKeyOf(area)
    const detachFns: Array<() => void> = []
    const on = (event: string, cb: (...args: unknown[]) => void): void => {
      win.on(event as 'close', cb as never)
      detachFns.push(() => { try { win.off(event as 'close', cb as never) } catch { /* destroyed */ } })
    }
    const carrier: PopoutCarrier = {
      window: win,
      workspaceId,
      detach: () => {
        for (const fn of [...detachFns]) fn()
      },
    }

    // Spec D6: closing the carrier (red traffic light / title-bar ×) RETURNS
    // the area to the right pane. destroy() bypasses `close`, so the teardown
    // path never re-enters.
    const onClose = (...args: unknown[]): void => {
      const event = args[0] as { preventDefault: () => void }
      event?.preventDefault?.()
      try {
        this.teardownCarrier(area)
      } catch (error) {
        mainLog.warn(`[browser-area] carrier close→return failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
        // The window must still go away — a wedged close is worse than a
        // detached pane.
        try { if (!win.isDestroyed()) win.destroy() } catch { /* already gone */ }
      }
    }
    on('close', onClose)

    // Bounds ride the mirror (best-effort restore hint); bounds-only churn is
    // deliberately NOT broadcast — the JSON-dedup would spam every renderer.
    const onBounds = (): void => {
      if (area.popout && area.popout.windowId === win.webContents.id) {
        area.popout.bounds = this.carrierBounds(win)
      }
    }
    on('resize', onBounds)
    on('move', onBounds)

    // A carrier dying outside the teardown (system destroy, crash): reconcile
    // so the right pane re-embeds instead of staying folded forever.
    const onClosed = (): void => {
      if (this.carriers.get(key) !== carrier) return
      this.carriers.delete(key)
      this.windowManager?.unregisterAuxWindow?.(win.webContents.id)
      if (area.popout && area.popout.windowId === win.webContents.id) {
        area.popout = null
        this.broadcastArea(area)
      }
    }
    on('closed', onClosed)

    this.carriers.set(key, carrier)
    this.windowManager?.registerAuxWindow?.(win, workspaceId, { ownerWindow: owner, areaPopout: true })

    const query = new URLSearchParams({ sessionId: area.sessionId, ...(workspaceId ? { workspaceId } : {}) })
    const load = VITE_DEV_SERVER_URL
      ? win.webContents.loadURL(`${VITE_DEV_SERVER_URL}/browser-area.html?${query}`)
      : win.webContents.loadFile(join(__dirname, 'renderer/browser-area.html'), { search: query.toString() })
    void load.catch((error) => {
      mainLog.warn(`[browser-area] carrier renderer failed to load session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      // A carrier without its renderer is a dead window — tear the carrier
      // down so the area returns to the pane instead of vanishing.
      if (this.carriers.get(key) === carrier) this.teardownCarrier(area)
      else if (!win.isDestroyed()) win.destroy()
    })

    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return
      if (manual) {
        win.show()
        win.focus()
      } else {
        // Decision H: the narrow-layout auto pop-out must never steal focus.
        win.showInactive()
      }
    })

    return carrier
  }

  /**
   * Tear the carrier down: park every tab OFF the window first (a view still
   * attached would die with it), drop the registration, clear `popout`, broadcast
   * (the right pane re-embeds from the mirror), then destroy the window. The
   * `close` intercept never fires for `destroy()`.
   */
  private teardownCarrier(area: BrowserArea): void {
    const key = this.areaKeyOf(area)
    const carrier = this.carriers.get(key)
    if (!carrier) return
    this.carriers.delete(key)
    for (const tab of area.tabs) this.parkTabQuietly(tab.id)
    try { carrier.detach() } catch { /* already detached */ }
    try { this.windowManager?.unregisterAuxWindow?.(carrier.window.webContents.id) } catch { /* absent */ }
    area.popout = null
    this.broadcastArea(area)
    try {
      if (!carrier.window.isDestroyed()) carrier.window.destroy()
    } catch (error) {
      mainLog.warn(`[browser-area] carrier destroy failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** `parkTab` with per-tab isolation — a dying tab must not abort the move. */
  private parkTabQuietly(tabId: string): void {
    try {
      this.bpm.parkTab(tabId)
    } catch (error) {
      mainLog.warn(`[browser-area] park during carrier move failed tab=${tabId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private carrierBounds(win: BrowserWindow): BrowserAreaPopoutInfo['bounds'] {
    try {
      if (win.isDestroyed()) return null
      const read = (win as unknown as { getContentBounds?: () => { x: number; y: number; width: number; height: number } }).getContentBounds
      if (typeof read !== 'function') return null
      const bounds = read.call(win)
      return {
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
      }
    } catch {
      return null
    }
  }

  /** Spec D6: the carrier title follows the ACTIVE tab's title — `<title> — <app>`. */
  private carrierTitle(area: BrowserArea): string {
    const appName = (() => { try { return app.getName() } catch { return 'Polo' } })()
    const tab = area.tabs.find((t) => t.id === area.activeTabId) ?? area.tabs[0]
    const title = tab?.title?.trim()
    return title ? `${title} — ${appName}` : appName
  }

  /** Keep the carrier's native title in step with the mirror (Spec D6). */
  private syncCarrierTitle(area: BrowserArea): void {
    if (!area.popout) return
    const carrier = this.carriers.get(this.areaKeyOf(area))
    if (!carrier || carrier.window.isDestroyed()) return
    try {
      const title = this.carrierTitle(area)
      if (carrier.window.getTitle() !== title) carrier.window.setTitle(title)
    } catch { /* destroyed mid-call */ }
  }

  // ---------------------------------------------------------------------------
  // Read seams for later units (no broadcasts — pure reads)
  // ---------------------------------------------------------------------------

  /**
   * U7: is keyboard focus currently inside the area root?
   *
   * With `sessionId` (the seam U7 should use): true only when the workspace's
   * focus record belongs to THAT session — a session switch or window change
   * must not read a stale `focused: true` from another conversation (r1
   * Minor8). Without `sessionId` (legacy signature, kept compatible): the
   * workspace record's raw flag.
   */
  isAreaFocused(workspaceId: string | null, sessionId?: string): boolean {
    const entry = this.areaFocusByWorkspace.get(workspaceId ?? '')
    if (!entry?.focused) return false
    if (sessionId === undefined) return entry.focused
    return entry.sessionId === (bareSessionId(sessionId) ?? sessionId)
  }

  /** U3a/U3b: did the renderer declare take-over/stop UI support for this area? */
  isControlSupported(workspaceId: string | null, sessionId: string): boolean {
    const area = this.areas.get(this.areaKey(workspaceId ?? null, bareSessionId(sessionId) ?? sessionId))
    if (!area) return false
    return this.controlSupportedByArea.get(this.areaKeyOf(area)) ?? false
  }

  /** The workspace's current conversation (Spec D3/D8 switch target). */
  getCurrentSession(workspaceId: string | null): string | null {
    return this.currentSessionByWorkspace.get(workspaceId ?? '') ?? null
  }

  // ---------------------------------------------------------------------------
  // Session lifecycle (BPM callbacks, decision B)
  // ---------------------------------------------------------------------------

  /**
   * `onSessionDestroyed(L, s)` (compound halves from BPM): destroy the area's
   * remaining tabs, then the session's canvas popout (`canvasPopupManager.
   * destroy` — a no-op without a canvas until U5). The emptied area is deleted
   * below (U6: its carrier window dies with it, via `deleteArea` →
   * `teardownCarrier`); the REMOVED forwards handle the rest.
   */
  private handleSessionDestroyed(workspaceId: string | null, sessionId: string): void {
    const { local } = this.resolveAreaIds(workspaceId)
    const area = this.areas.get(this.areaKey(local, sessionId))
    if (!area) return
    for (const tab of [...area.tabs]) {
      try {
        this.bpm.destroyAreaTab(tab.id)
      } catch (error) {
        mainLog.warn(`[browser-area] session teardown destroy failed tab=${tab.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // U5 seam: canvas popouts die with the session (no-op without a canvas).
    try {
      this.canvasPopupManager?.destroy(sessionId)
    } catch (error) {
      mainLog.warn(`[browser-area] canvas teardown failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    // U6: the carrier dies with the emptied area (deleteArea → teardownCarrier).
    if (area.tabs.length === 0) this.deleteArea(area)
  }

  /** `onAllDestroyed` (logout): clear every area. Instances were already destroyed by BPM. */
  private handleAllDestroyed(): void {
    for (const area of [...this.areas.values()]) this.deleteArea(area)
    this.currentSessionByWorkspace.clear()
    this.areaFocusByWorkspace.clear()
    this.controlSupportedByArea.clear()
    this.autoPresentedTabIds.clear()
    this.lastBroadcast.clear()
  }

  // ---------------------------------------------------------------------------
  // Area internals
  // ---------------------------------------------------------------------------

  private areaKey(workspaceId: string | null, sessionId: string): string {
    return `${workspaceId ?? ''}\u0000${sessionId}`
  }

  private areaKeyOf(area: Pick<BrowserArea, 'workspaceId' | 'sessionId'>): string {
    return this.areaKey(area.workspaceId, area.sessionId)
  }

  /**
   * Decision B id mapping. `workspaceId` may arrive as the LOCAL id (RPC
   * `ctx.workspaceId`), as the REMOTE mirror id `R` (capability-driven
   * presents), or as something unknown. Returns both halves for the compound
   * key: an unknown id is used AS the local id and logged — its tabs then
   * exist only server-side and no renderer sees them (today's behavior; never
   * guessed into another workspace).
   *
   * U3b r1 (review M3): the matching itself lives in the shared
   * `resolveWorkspaceIds` helper so the overlay-control invoker resolves the
   * same `remote:R:<sid>` owner keys the same way.
   */
  private resolveAreaIds(workspaceId: string | null): { local: string | null; remote: string | null } {
    if (!workspaceId) return { local: null, remote: null }
    const resolved = resolveWorkspaceIds(workspaceId, this.safeListWorkspaces())
    if (resolved.matched === 'unknown') {
      mainLog.warn(`[browser-area] workspace id "${workspaceId}" matches no local workspace or remote mirror — keeping it as-is (renderer will not see this area)`)
    }
    return { local: resolved.local, remote: resolved.remote }
  }

  private safeListWorkspaces(): WorkspaceRef[] {
    try {
      return this.listWorkspaces() ?? []
    } catch (error) {
      mainLog.warn(`[browser-area] workspace list unavailable: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  private getOrCreateArea(workspaceId: string | null, sessionId: string): BrowserArea {
    const { local, remote } = this.resolveAreaIds(workspaceId)
    const key = this.areaKey(local, sessionId)
    let area = this.areas.get(key)
    if (!area) {
      area = {
        workspaceId: local,
        remoteWorkspaceId: remote,
        sessionId,
        tabs: [],
        activeTabId: null,
        collapsed: false,
        recentlyClosed: [],
        popout: null,
      }
      this.areas.set(key, area)
    }
    return area
  }

  private requireArea(workspaceId: string | null, sessionId: string): BrowserArea {
    const { local } = this.resolveAreaIds(workspaceId)
    const area = this.areas.get(this.areaKey(local, bareSessionId(sessionId) ?? sessionId))
    if (!area) {
      throw new CodedError('HANDLER_ERROR', `No browser area for session "${sessionId}" in workspace "${workspaceId ?? 'none'}".`)
    }
    return area
  }

  private requireTab(area: BrowserArea, tabId: string): BrowserAreaTab {
    const tab = area.tabs.find((t) => t.id === tabId)
    if (!tab) {
      throw new CodedError('BROWSER_INSTANCE_NOT_OWNED', `Tab "${tabId}" does not belong to this browser area.`)
    }
    return tab
  }

  private requireSessionId(sessionId: string | null | undefined): string {
    const bare = bareSessionId(sessionId)
    if (!bare) throw new CodedError('HANDLER_ERROR', 'A sessionId is required.')
    return bare
  }

  private deleteArea(area: BrowserArea): void {
    const key = this.areaKeyOf(area)
    // U6: the carrier dies with its area (session teardown / logout / the last
    // tab closing). Its tabs are already (being) destroyed — the teardown's
    // per-tab park is a guarded no-op for them.
    this.teardownCarrier(area)
    const existed = this.areas.delete(key)
    this.controlSupportedByArea.delete(key)
    this.lastBroadcast.delete(key)
    // The workspace focus record dies with its area — but only when it still
    // points at THIS session (another session of the same workspace may have
    // replaced it already) (r1 Minor8).
    const focusKey = area.workspaceId ?? ''
    const focus = this.areaFocusByWorkspace.get(focusKey)
    if (focus && focus.sessionId === area.sessionId) {
      this.areaFocusByWorkspace.delete(focusKey)
    }
    // Only the deleted area's tabs lose their auto-present markers — other
    // areas keep their own once-per-tab state.
    for (const tab of area.tabs) this.autoPresentedTabIds.delete(tab.id)
    if (existed) {
      this.areaRemovedCallback?.({
        workspaceId: area.workspaceId,
        remoteWorkspaceId: area.remoteWorkspaceId,
        sessionId: area.sessionId,
      })
    }
  }

  private findAreaByTabId(tabId: string): BrowserArea | null {
    for (const area of this.areas.values()) {
      if (area.tabs.some((t) => t.id === tabId)) return area
    }
    return null
  }

  /**
   * Join an area tab this manager did not create (createForSession step 4's
   * unconditional assistant tab, U1b-era user tabs) into its session's area.
   * The area's ids resolve through the instance's workspace stamp, so
   * capability-created tabs (workspace = R) land in the same compound-key
   * area as the renderer RPC sees (workspace = L).
   */
  private adoptOrphanAreaTab(info: BrowserInstanceInfo): BrowserArea | null {
    const sessionId = bareSessionId(info.boundSessionId ?? info.ownerSessionId)
    if (!sessionId) return null
    const area = this.getOrCreateArea(info.workspaceId ?? null, sessionId)
    if (area.tabs.some((t) => t.id === info.id)) return area
    area.tabs.push({
      id: info.id,
      kind: info.kind ?? 'web',
      role: info.role === 'agent' ? 'agent' : 'user',
      title: info.title,
      url: info.url,
    })
    if (!area.activeTabId) area.activeTabId = info.id
    this.broadcastArea(area)
    return area
  }

  /** Create the backing instance for a new USER web tab and register it in the area. */
  private createUserWebTab(area: BrowserArea, sessionId: string): BrowserAreaTab {
    const tabId = this.bpm.createAreaTab({
      role: 'user',
      workspaceId: area.workspaceId,
      ownerSessionId: sessionId,
      kind: 'web',
    })
    // BPM emits STATE_CHANGED while creating the tab; when the handler wiring
    // forwards it (production) the tab was already adopted into this area —
    // never push it twice.
    let tab = area.tabs.find((t) => t.id === tabId)
    if (!tab) {
      tab = { id: tabId, kind: 'web', role: 'user', title: '', url: 'about:blank' }
      area.tabs.push(tab)
    }
    if (!area.activeTabId) area.activeTabId = tabId
    return tab
  }

  /** Mark a tab as the area's active one and sync BPM's activeInArea marker. */
  private activateTabInArea(area: BrowserArea, tabId: string): void {
    area.activeTabId = tabId
    try {
      this.bpm.activateAreaTab(tabId)
    } catch (error) {
      mainLog.warn(`[browser-area] activateAreaTab failed tab=${tabId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Open orchestration (Spec D3): only when the session IS the workspace's
   * current conversation does the area expand and the tab activate; otherwise
   * the mirror update alone reaches the renderer.
   */
  private expandAndActivateForCurrentSession(area: BrowserArea, tabId: string): void {
    const current = area.workspaceId !== null
      ? this.currentSessionByWorkspace.get(area.workspaceId)
      : undefined
    if (current === area.sessionId) {
      area.collapsed = false
      this.activateTabInArea(area, tabId)
      // U6 / Spec D3: 已弹出则在独立窗口新开并聚焦 — the carrier re-embeds the
      // newly active tab from its own mirror effect; Main only raises it.
      if (area.popout) this.focusCarrierWindow(area)
    }
  }

  /** Remove a tab from its area, keeping the active-tab selection (right neighbor, else left, else none). */
  private removeTabFromArea(area: BrowserArea, tabId: string): void {
    const position = area.tabs.findIndex((t) => t.id === tabId)
    if (position === -1) return
    const wasActive = area.activeTabId === tabId
    area.tabs.splice(position, 1)
    if (!wasActive) return
    const nextIndex = Math.min(position, area.tabs.length - 1)
    area.activeTabId = area.tabs[nextIndex]?.id ?? null
  }

  private pushRecentlyClosed(area: BrowserArea, entry: BrowserAreaRecentlyClosedEntry): void {
    area.recentlyClosed.unshift(entry)
    if (area.recentlyClosed.length > RECENTLY_CLOSED_MAX) {
      area.recentlyClosed.length = RECENTLY_CLOSED_MAX
    }
  }

  private markAutoPresented(tabId: string): void {
    this.autoPresentedTabIds.add(tabId)
  }

  private emitFlash(area: BrowserArea, tabId: string): void {
    this.flashTabCallback?.({
      workspaceId: area.workspaceId,
      remoteWorkspaceId: area.remoteWorkspaceId,
      sessionId: area.sessionId,
      tabId,
    })
  }

  private getInstanceInfo(id: string): BrowserInstanceInfo | undefined {
    for (const info of this.bpm.listInstances()) {
      if (info.id === id) return info
    }
    return undefined
  }

  /** Fixed key order — asserted verbatim by browser-area-manager.test.ts. */
  private toInfo(area: BrowserArea): BrowserAreaInfo {
    return {
      workspaceId: area.workspaceId,
      remoteWorkspaceId: area.remoteWorkspaceId,
      sessionId: area.sessionId,
      tabs: area.tabs.map((tab) => ({
        id: tab.id,
        kind: tab.kind,
        role: tab.role,
        title: tab.title,
        url: tab.url,
      })),
      activeTabId: area.activeTabId,
      collapsed: area.collapsed,
      recentlyClosed: area.recentlyClosed.map((entry) => ({ ...entry })),
      popout: area.popout,
    }
  }

  /** Broadcast the area to renderers, skipping no-op repeats. */
  private broadcastArea(area: BrowserArea): void {
    if (!this.areaChangedCallback) return
    const info = this.toInfo(area)
    const payload = JSON.stringify(info)
    const key = this.areaKeyOf(area)
    if (this.lastBroadcast.get(key) === payload) return
    this.lastBroadcast.set(key, payload)
    // U6 / Spec D6: the carrier's native title follows the ACTIVE tab's title;
    // a title change always changes the payload, so this rides every real
    // broadcast.
    this.syncCarrierTitle(area)
    this.areaChangedCallback(info)
  }
}
