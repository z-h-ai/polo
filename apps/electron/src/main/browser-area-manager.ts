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
 * Built through append-only seams (Plan decision C — all merged): renderer
 * components (U4a/U4b), take-over/stop gating (U3a/U3b), canvas tabs (U5 —
 * `openCanvasTab`/`pinCanvasTab`; phase C moves the canvas carrier between the
 * hosts via U5's `mountToHost` — the call point is in `popOut` /
 * `teardownCarrier`, and `canvas-popup-manager.assertOwner` accepts the
 * registered carrier window via `getPopoutWindowForSession`), file tabs
 * (U8 — `openFile`; restore re-validation call point below), independent
 * windows / find / zoom / shortcuts (U6+U7).
 */

import { dialog, nativeTheme, app } from 'electron'
import { BrowserWindow } from 'electron'
import { join } from 'path'
import { realpathSync, statSync } from 'node:fs'
import { loadStoredConfigReadonly } from '@polo-ai/shared/config/storage'
import {
  CodedError,
  browserAreaCanvasTabId,
  type BrowserAreaInfo,
  type BrowserAreaOpenFileRef,
  type BrowserAreaPopoutInfo,
  type BrowserAreaRecentlyClosedEntry,
  type BrowserAreaRemovedPayload,
  type BrowserAreaFlashTabPayload,
  type BrowserAreaFileFallbackPayload,
  type BrowserAreaOpenFileResult,
  type BrowserAreaTabFileInfo,
  type BrowserInstanceInfo,
  type CanvasPaneApp,
} from '@polo-ai/shared/protocol'
import { i18n } from '@polo-ai/shared/i18n'
import {
  resolvePreviewableFilePath,
  resolveBranchSessionFileFallback,
  type PreviewableFilePathResolution,
} from '@polo-ai/server-core/handlers'
import { basename, dirname } from 'node:path'
import type { CanvasTabsPersister } from './browser-area-canvas-persistence'
import { mainLog } from './logger'
import { matchBrowserAreaShortcut, matchWebviewMenuShortcut, type BrowserAreaShortcutAction, type WebviewMenuShortcutAction } from './menu'
import { resolveBrowserNavigationUrl } from './browser-navigation-scheme'
import { resolveWorkspaceIds } from './workspace-id-lookup'
import { buildPoloFileUrl, isBrowserRenderablePath, isFileTabSensitivePath } from './browser-file-protocol'
// The rendered-document guard is the SAME pure predicate the renderer menu
// module keys the native-document distinction on (browser-pane-manager
// imports this module the same way — one source of truth for the polo-file
// URL shape).
import { isFileTabRenderedDocument } from '../renderer/components/browser/file-tab-menu-items'
import { findFileCandidates } from './file-candidates'
import type { BrowserPaneManager } from './browser-pane-manager'

const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL

/** POO-265 U6 / Spec D6 + companion defaults: the carrier window geometry. */
const POPOUT_DEFAULT_WIDTH = 1100
const POPOUT_DEFAULT_HEIGHT = 760
const POPOUT_MIN_WIDTH = 480
const POPOUT_MIN_HEIGHT = 360

/** Per-area recently-closed stack depth (Plan decision B, S3). */
const RECENTLY_CLOSED_MAX = 10

/**
 * A tab inside an area — a mirror of the backing instance's identity.
 * `path` is the POO-265 U8 file-tab extra (internal only; NOT part of the
 * wire shape): the dedup key ("同路径已开则切换", Spec D3) and the
 * recently-closed re-validation payload. Canvas tabs (U5) have NO backing
 * instance; their carrier lives in CanvasPopupManager keyed by the session
 * id, and `app` carries the bundle (mirrored verbatim into
 * `BrowserAreaTabInfo.app`).
 */
export interface BrowserAreaTab {
  id: string
  kind: 'web' | 'file-html' | 'canvas'
  role: 'agent' | 'user'
  title: string
  url: string
  path?: string
  /**
   * POO-304 (D4): the file-tab sub-state (project / entry / missing /
   * recovered / source-only) — internal mirror of the wire `file` field.
   * Absent on plain local-file tabs.
   */
  file?: BrowserAreaTabFileInfo
  /** POO-304 (D4): file size in bytes, recorded at tab creation / binding. */
  sizeBytes?: number
  /** U5, canvas tabs only: the hosted app bundle. */
  app?: CanvasPaneApp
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
  /**
   * POO-304 (D11): the pending one-shot reveal request (see `BrowserAreaInfo`).
   * Set on every `reveal: true` open; a new request replaces the previous —
   * the renderer's hook consumes a NEW nonce.
   */
  revealRequest?: { kind: 'asset' | 'entry'; id: string; nonce: number }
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
  /**
   * Canvas popup host — session teardown destroys its popout (U5 fills the
   * real flow). r1 (review M4-b): `carrierWentAway` detaches the canvas view
   * from a dying carrier window ALIVE (a view attached at destroy dies with
   * it) and re-points the owner binding at the workspace's main window.
   * POO-341: carriers are PER APP — `destroy` without an appId destroys every
   * carrier of the session; with one, only that app's carrier.
   */
  canvasPopupManager?: { destroy(sessionId: string, notify?: boolean, appId?: string | null): void; carrierWentAway?(sessionId: string): void } | null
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
  /** U7: the workspace a webContents id belongs to (main window AND aux carrier renderers). */
  getWorkspaceForWindow?(webContentsId: number): string | null | undefined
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
  /** U7: future main windows (the host shortcut listener attaches to each). */
  onMainWindowCreated?(callback: (win: BrowserWindow) => void): () => void
  /** U6 r1 (Minor): is `app.quit()` in flight? The carrier's close intercept must not cancel it. */
  isAppQuitting?(): boolean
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

/** Recently-closed `fileKind` — the lowercased extension without the dot (U8). */
function fileKindOf(path: string): string {
  const base = basename(path)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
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

/**
 * POO-304 (D4): validate the wire `ref` — `null` when absent/malformed (the
 * open then behaves as a plain path open, i.e. a fallback for an empty path).
 */
function normalizeOpenFileRef(ref: BrowserAreaOpenFileRef | undefined | null): BrowserAreaOpenFileRef | null {
  if (!ref || typeof ref !== 'object') return null
  if (ref.type !== 'project-file' && ref.type !== 'fact-entry') return null
  if (typeof ref.id !== 'string' || !ref.id.trim()) return null
  return ref
}

/**
 * POO-304 (D4): the internal marker URL of an UNBOUND reference tab. It must
 * never start with `polo-file://` — `file-tab-menu-items.ts` keys the
 * native-document distinction on that prefix (guarded by the file-ref test).
 */
function referenceMarkerUrl(ref: BrowserAreaOpenFileRef): string {
  return ref.type === 'project-file'
    ? `polo-ref://project/${encodeURIComponent(ref.id)}`
    : `polo-ref://entry/${encodeURIComponent(ref.id)}`
}

/** POO-304 (D4): the file's byte size for the mirror, or undefined when it cannot be stated. */
function fileSizeOrUndefined(path: string): number | undefined {
  try {
    const stats = statSync(path)
    return stats.isFile() ? stats.size : undefined
  } catch {
    return undefined
  }
}

/** POSIX-absolute, `~`-prefixed, drive-letter or UNC input (never session-relative). */
function isAbsoluteLike(path: string): boolean {
  if (path.startsWith('/') || path.startsWith('~') || path.startsWith('\\\\')) return true
  return /^[A-Za-z]:[\\/]/.test(path)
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
  /** POO-265 U8: file-open sandbox-viewer fallbacks (handlers/browser-area.ts pushes to all renderers). */
  private fileFallbackCallback: ((payload: BrowserAreaFileFallbackPayload) => void) | null = null
  /**
   * POO-265 U8: the openFile scope resolver — allowed dirs for a session
   * (session dir + workspace allowed dirs, Spec D9). Wired in main index.ts
   * from the live SessionManager; returning `null` means the session path is
   * unresolvable (remote workspace) → every open falls back to the sandbox
   * viewer. Unwired = fail closed (fallback + error log).
   */
  private openFileScopeResolver: ((input: { sessionId: string; workspaceId: string | null }) => string[] | null) | null = null
  /**
   * POO-304 (D3): the session's own directory — the root of the same-name
   * candidate lookup (`file-candidates.ts`) and the base for
   * `relativeToSession` path resolution. Wired next to the scope resolver in
   * main index.ts; `null` (remote workspace / unknown session / unwired)
   * leaves every `missing` on the plain fallback (no lookup).
   */
  private openFileSessionDirResolver: ((input: { sessionId: string; workspaceId: string | null }) => string | null) | null = null
  /** POO-304 (D11): monotonic nonce source for one-shot reveal requests. */
  private revealNonce = 0

  /** Late wiring (main index.ts) — see the field docs. */
  setOpenFileScopeResolver(resolver: (input: { sessionId: string; workspaceId: string | null }) => string[] | null): void {
    this.openFileScopeResolver = resolver
  }

  /** Late wiring (main index.ts) — see the field docs. */
  setOpenFileSessionDirResolver(resolver: (input: { sessionId: string; workspaceId: string | null }) => string | null): void {
    this.openFileSessionDirResolver = resolver
  }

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
    // U7 (decision J): the host renderer's webContents is the LAST shortcut
    // source — it only answers while the renderer reported 「焦点在区域」.
    // Windows created before this attach get the listener now; later ones via
    // the window manager's created hook.
    for (const win of this.windowManager?.getMainWindowWebContents?.() ?? []) {
      this.attachHostShortcutListener(win)
    }
    this.windowManager?.onMainWindowCreated?.((win) => this.attachHostShortcutListener(win))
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

  /** POO-265 U8: register the file-fallback broadcast (handlers/browser-area.ts). */
  onFileFallback(callback: (payload: BrowserAreaFileFallbackPayload) => void): void {
    this.fileFallbackCallback = callback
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
      // POO-265 U8: file tabs PIN their url (the display path / polo-file
      // URL they were opened with). A viewer tab's page view stays on
      // about:blank and a rendered tab reports the polo-file URL — either
      // way the mirror must keep showing the file identity, not the engine's
      // internal document address.
      if (tab.kind !== 'file-html' && tab.url !== info.url) { tab.url = info.url; changed = true }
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

  // ---------------------------------------------------------------------------
  // POO-265 U8 — file tabs (Spec D9 / Plan decision F), extended by POO-304
  // (D2 preview/render scope split, D3 same-name recovery, D4 reference tabs)
  // ---------------------------------------------------------------------------

  /**
   * Open a conversation file (Spec D9 + POO-304 D2/D3/D4).
   *
   * `path` and `ref` are alternatives (D4; a request may carry BOTH when a
   * reference binds its local copy — U3):
   * - path opens resolve through the PREVIEW scope (session ∪ workspace ∪
   *   home ∪ temp; sensitive refused) — D2. HTML/xhtml/svg/xml inside the
   *   RENDER scope (session ∪ workspace only) still become `polo-file:` tabs;
   *   outside it they open as read-only SOURCE tabs (`file.state='source-only'`).
   * - `missing` with a resolvable session dir runs the D3 same-name lookup:
   *   exactly one candidate opens as `file.state='recovered'`; otherwise a
   *   `file.state='missing'` tab lists the candidates. Without a session dir
   *   (remote workspace) the plain sandbox-viewer fallback applies.
   * - ref opens dedup by id (assetId / entryId — never by path). An unbound
   *   tab carries the internal marker URL `polo-ref://project|entry/<id>`
   *   (NEVER a `polo-file://` prefix); a `path` alongside the ref binds the
   *   local copy. A dedup hit with a new title/version updates in place.
   * - `reveal: true` stamps a one-shot `revealRequest` onto the area (D11).
   *
   * Same path already open → switch (Spec D3). Rejections that do NOT open a
   * tab (sensitive / outside preview scope / invalid / no session dir) are
   * announced via the FILE_FALLBACK broadcast so in-page trusted clicks (no
   * RPC caller) and the RPC caller share one path.
   */
  openFile(input: {
    workspaceId: string | null
    sessionId: string
    path?: string
    relativeToSession?: boolean
    /** POO-366: the UNDECODED href spelling (classifier steps ③④) — retried when `path` is missing on disk. */
    rawPath?: string
    ref?: BrowserAreaOpenFileRef
    title?: string
    reveal?: boolean
    activation?: 'active' | 'background'
    tabId?: string
  }): BrowserAreaOpenFileResult {
    const sessionId = this.requireSessionId(input.sessionId)
    const area = this.getOrCreateArea(input.workspaceId ?? null, sessionId)

    const ref = normalizeOpenFileRef(input.ref)
    if (ref) {
      return this.openReferenceFile(area, sessionId, input, ref)
    }

    const requestedPath = typeof input.path === 'string' ? input.path : ''
    // POO-366 (review P1): the caller's `path` is trusted as-is — every
    // production caller already hands over a DECODED / real spelling (the
    // renderer classifier decodes steps ③④, `resolvePoloFileUrlPath` decodes
    // file:// tabs, the missing-face candidate clicks and ⌘⇧T pass real
    // paths). Main NEVER decodes a second time: a literal `%XX` name plus a
    // decoded-name sibling would otherwise resolve to the wrong file.
    const effectivePath = this.resolveRelativeToSession(requestedPath, input.relativeToSession === true, sessionId, area)

    let resolution = this.resolvePreviewablePath(effectivePath, sessionId, area)
    // POO-366 (DEC-03): the caller may also carry the UNDECODED href spelling
    // (`rawPath`, from classifier steps ③④). Only when the decoded path is
    // MISSING does the raw spelling get one retry — a name that really
    // contains `%XX` text is then the disk truth. The retry passes through
    // the SAME preview-scope gate (scope + sensitive), never bypasses it, and
    // a `sensitive` / `outside-scope` verdict on `path` never triggers it.
    const rawPath = typeof input.rawPath === 'string' ? input.rawPath.trim() : ''
    if (!resolution.ok && resolution.reason === 'missing' && rawPath && rawPath !== requestedPath) {
      const rawEffective = this.resolveRelativeToSession(rawPath, input.relativeToSession === true, sessionId, area)
      const rawResolution = this.resolvePreviewablePath(rawEffective, sessionId, area)
      if (rawResolution.ok) resolution = rawResolution
    }
    if (!resolution.ok) {
      // D3: a missing path with a resolvable session dir runs the same-name
      // lookup — never a bare fallback while a candidate may exist.
      if (resolution.reason === 'missing') {
        const recovered = this.openMissingPath(area, sessionId, requestedPath, effectivePath, rawPath, input)
        if (recovered) return recovered
      }
      this.emitFileFallback(area, requestedPath, resolution.reason)
      this.broadcastArea(area)
      return { status: 'fallback', path: requestedPath, reason: resolution.reason, area: this.toInfo(area) }
    }
    const realPath = resolution.realPath

    // POO-304 U2 (review P1-1): the file RESOLVED this time — a stale
    // 「找不到文件」 tab opened earlier for this file is now wrong on every
    // point; retire it before the open proceeds (the exact requested spelling
    // plus any other spelling that resolves to the same real path).
    this.closeStaleMissingTabs(area, sessionId, requestedPath, realPath)

    // Spec D3: same path already open → switch, never a second tab.
    const existing = area.tabs.find((t) => t.path !== undefined && t.kind !== 'canvas' && t.path === realPath)
    if (existing) {
      if (input.activation !== 'background') {
        this.expandAndActivateForCurrentSession(area, existing.id)
      }
      this.broadcastArea(area)
      return { status: 'opened', tabId: existing.id, area: this.toInfo(area) }
    }

    const tabId = this.createFileTabInArea(area, sessionId, realPath, { renderScope: resolution.renderScope })
    if (input.activation !== 'background') {
      this.expandAndActivateForCurrentSession(area, tabId)
    }
    this.broadcastArea(area)
    return { status: 'opened', tabId, area: this.toInfo(area) }
  }

  /**
   * POO-304 (D4): open (or switch to / bind / update) a project-file or
   * fact-entry reference tab. The tab is keyed by the ref ID (assetId /
   * entryId) — never by path — so the pre-download placeholder and the later
   * bound local copy are the SAME tab (待下载与已绑定同一把钥匙).
   */
  private openReferenceFile(
    area: BrowserArea,
    sessionId: string,
    input: { path?: string; relativeToSession?: boolean; ref?: BrowserAreaOpenFileRef; title?: string; reveal?: boolean; activation?: 'active' | 'background'; tabId?: string },
    ref: BrowserAreaOpenFileRef,
  ): BrowserAreaOpenFileResult {
    // A path alongside the ref BINDS the local copy (U3's download flow);
    // validate it through the same preview-scope decision as any open.
    let boundRealPath: string | null = null
    if (typeof input.path === 'string' && input.path.trim()) {
      const effectivePath = this.resolveRelativeToSession(input.path, input.relativeToSession === true, sessionId, area)
      const resolution = this.resolvePreviewablePath(effectivePath, sessionId, area)
      if (!resolution.ok) {
        this.emitFileFallback(area, input.path, resolution.reason)
        this.broadcastArea(area)
        return { status: 'fallback', path: input.path, reason: resolution.reason, area: this.toInfo(area) }
      }
      boundRealPath = resolution.realPath
    }

    const title = typeof input.title === 'string' ? input.title.trim() : ''
    const existing = this.findReferenceTab(area, ref)
    if (existing) {
      let changed = false
      if (title && existing.title !== title) {
        existing.title = title
        changed = true
      }
      const file = existing.file
      if (file && (file.state === 'project' || file.state === 'entry')) {
        // POO-304 U2 (review P3): a dedup hit does NOT take the caller's
        // `version` — that is the REFERENCED version (the link's `?v=`), not
        // the tab's current one; overwriting it would misreport the bound
        // copy. `refVersion` (the reference's own version chip) updates, and
        // `version` changes only ride the binding flow (a `path` alongside).
        if (file.state === 'project' && ref.refVersion !== undefined && file.refVersion !== (ref.refVersion ?? null)) {
          file.refVersion = ref.refVersion ?? null
          changed = true
        }
        if (ref.productSpaceId !== undefined && file.productSpaceId !== ref.productSpaceId) {
          file.productSpaceId = ref.productSpaceId
          changed = true
        }
        if (ref.projectId !== undefined && file.projectId !== ref.projectId) {
          file.projectId = ref.projectId
          changed = true
        }
      }
      if (boundRealPath) {
        // P2 review fix (同路径重绑): a WITH-path open IS the binding flow —
        // the bound copy may have been replaced IN PLACE at the registered
        // path (a newer version overwrites it), so EVERY with-path open
        // refreshes the mirror's stat (the 100 MB render gate and the
        // address-bar chip must follow the bytes on disk, not the first
        // bind's snapshot) and re-points `version` at THIS binding's version.
        // A bare dedup hit (no path) still overwrites nothing (review P3
        // above: only `refVersion` rides without a path).
        const freshSizeBytes = fileSizeOrUndefined(boundRealPath)
        if (existing.path !== boundRealPath) {
          // First bind: the marker URL becomes the local copy's absolute
          // path (the file.state stays 'project' — identity, not location).
          existing.url = boundRealPath
          existing.path = boundRealPath
          changed = true
          mainLog.info(`[browser-area] bound reference tab id=${existing.id}`, boundRealPath)
        }
        if (existing.sizeBytes !== freshSizeBytes) {
          existing.sizeBytes = freshSizeBytes
          changed = true
        }
        if (file && (file.state === 'project' || file.state === 'entry') && file.version !== (ref.version ?? null)) {
          file.version = ref.version ?? null
          changed = true
        }
      }
      if (input.activation !== 'background') {
        this.expandAndActivateForCurrentSession(area, existing.id)
      }
      this.applyRevealRequest(area, ref, input.reveal === true)
      this.broadcastArea(area)
      return { status: 'opened', tabId: existing.id, area: this.toInfo(area) }
    }

    // P3 review (窄竞态): the BINDING call carries the caller's own tabId.
    // When Main has already closed that tab (the renderer is mid-unmount and
    // the download just completed), the completed flow must NOT re-open the
    // tab as a fresh one — 关闭后不重开. A dedup hit above can never land
    // here (one tab per asset id), so reaching the create path with a dead
    // caller tabId is exactly the race this guard closes.
    if (input.tabId !== undefined && !area.tabs.some((candidate) => candidate.id === input.tabId)) {
      this.broadcastArea(area)
      return { status: 'tab-gone', area: this.toInfo(area) }
    }

    const markerUrl = referenceMarkerUrl(ref)
    const displayTitle = title || ref.id
    const tabId = this.bpm.createFileTab({
      role: 'user',
      workspaceId: area.workspaceId,
      ownerSessionId: sessionId,
      kind: 'file-html',
      url: boundRealPath ?? markerUrl,
      title: displayTitle,
    })
    const file: BrowserAreaTabFileInfo = ref.type === 'project-file'
      ? {
          state: 'project',
          assetId: ref.id,
          ...(ref.productSpaceId !== undefined ? { productSpaceId: ref.productSpaceId } : {}),
          ...(ref.projectId !== undefined ? { projectId: ref.projectId } : {}),
          version: ref.version ?? null,
          refVersion: ref.refVersion ?? null,
        }
      : {
          state: 'entry',
          entryId: ref.id,
          ...(ref.productSpaceId !== undefined ? { productSpaceId: ref.productSpaceId } : {}),
          ...(ref.projectId !== undefined ? { projectId: ref.projectId } : {}),
          version: ref.version ?? null,
        }
    let tab = area.tabs.find((t) => t.id === tabId)
    if (!tab) {
      tab = {
        id: tabId,
        kind: 'file-html',
        role: 'user',
        title: displayTitle,
        url: boundRealPath ?? markerUrl,
        ...(boundRealPath ? { path: boundRealPath, sizeBytes: fileSizeOrUndefined(boundRealPath) } : {}),
        file,
      }
      area.tabs.push(tab)
    } else {
      tab.kind = 'file-html'
      tab.title = displayTitle
      tab.url = boundRealPath ?? markerUrl
      if (boundRealPath) {
        tab.path = boundRealPath
        tab.sizeBytes = fileSizeOrUndefined(boundRealPath)
      }
      tab.file = file
    }
    if (!area.activeTabId) area.activeTabId = tabId
    if (input.activation !== 'background') {
      this.expandAndActivateForCurrentSession(area, tabId)
    }
    this.applyRevealRequest(area, ref, input.reveal === true)
    mainLog.info(`[browser-area] opened reference tab id=${tabId} ref=${markerUrl}`)
    this.broadcastArea(area)
    return { status: 'opened', tabId, area: this.toInfo(area) }
  }

  /** POO-304 (D4): the tab mirror entry matching a reference identity (dedup by id). */
  private findReferenceTab(area: BrowserArea, ref: BrowserAreaOpenFileRef): BrowserAreaTab | undefined {
    return area.tabs.find((t) => {
      if (t.kind === 'canvas' || !t.file) return false
      if (ref.type === 'project-file') return t.file.state === 'project' && t.file.assetId === ref.id
      return t.file.state === 'entry' && t.file.entryId === ref.id
    })
  }

  /** POO-304 (D11): stamp the one-shot reveal request; a new request replaces the previous. */
  private applyRevealRequest(area: BrowserArea, ref: BrowserAreaOpenFileRef | null, reveal: boolean): void {
    if (!reveal || !ref) return
    this.revealNonce += 1
    area.revealRequest = {
      kind: ref.type === 'project-file' ? 'asset' : 'entry',
      id: ref.id,
      nonce: this.revealNonce,
    }
  }

  /**
   * POO-304 (D1 step ④): resolve a `relativeToSession` path against the
   * session directory, MAIN-side (the renderer never derives the session
   * dir). Absolute input and a missing resolver/session dir pass through.
   */
  private resolveRelativeToSession(requestedPath: string, relativeToSession: boolean, sessionId: string, area: BrowserArea): string {
    if (!relativeToSession || !requestedPath.trim()) return requestedPath
    if (isAbsoluteLike(requestedPath)) return requestedPath
    const resolver = this.openFileSessionDirResolver
    if (!resolver) return requestedPath
    const sessionDir = resolver({ sessionId, workspaceId: area.workspaceId })
    if (!sessionDir) return requestedPath
    return join(sessionDir, requestedPath)
  }

  /**
   * The preview-scope decision (POO-304 D2, 修订 POO-265 Spec D9): the file
   * may open a tab when it is inside session ∪ workspace ∪ home ∪ temp and
   * not sensitive; `renderScope` (session ∪ workspace only) additionally
   * gates the `polo-file:` page rendering. All rejections flow through one
   * resolver seam wired from main index.ts.
   */
  private resolvePreviewablePath(requestedPath: string, sessionId: string, area: BrowserArea): PreviewableFilePathResolution {
    if (!requestedPath.trim()) {
      return { ok: false, reason: 'invalid-path' }
    }
    const resolver = this.openFileScopeResolver
    if (!resolver) {
      mainLog.error('[browser-area] openFile scope resolver is not wired — refusing every open (fail closed)')
      return { ok: false, reason: 'outside-scope' }
    }
    const scopeDirs = resolver({ sessionId, workspaceId: area.workspaceId })
    if (scopeDirs === null) {
      // Remote workspace / unresolvable session path (Plan decision F): the
      // sandbox viewer handles it.
      return { ok: false, reason: 'missing' }
    }
    const resolution = resolvePreviewableFilePath(requestedPath, scopeDirs)
    // POO-359: branches created before branch content copying hold only the
    // remapped references — resolve the same relative file from the ancestor
    // chain so an old branch's links still open. The candidate re-runs the
    // FULL preview decision (containment, sensitive list, renderScope), so
    // this widens what resolves, never what is authorized. Ordering: the
    // ancestor fallback runs BEFORE the same-name candidate recovery
    // (openMissingPath, a downstream caller of this method's result) — that
    // recovery only runs when the resolution is still `missing` after this
    // method.
    if (!resolution.ok && resolution.reason === 'missing') {
      const fallback = resolveBranchSessionFileFallback(requestedPath, scopeDirs)
      if (fallback) {
        const fallbackResolution = resolvePreviewableFilePath(fallback, scopeDirs)
        if (fallbackResolution.ok) return fallbackResolution
      }
    }
    return resolution
  }

  /**
   * POO-304 U2 (review P1-1): close the area's stale 「找不到文件」 tabs for
   * one file — used by {@link openFile}, {@link restoreClosedTab} (right
   * after the path RESOLVED — the file exists now, so the missing face is
   * obsolete) and the D3 recovered branch (a same-name candidate stands in
   * for the clicked path). U2 复查批二: the match is no longer the REQUESTED
   * spelling alone — a tab whose requested spelling RESOLVES to this same
   * real path is stale too (`~/…` link vs absolute path, a `../` walk), and
   * a spelling that still fails to resolve is left alone (its face may list
   * candidates the user still needs). The mirror entry is removed BEFORE the
   * backing instance is destroyed so the synchronous REMOVED forward can
   * never empty (and delete) the area mid-open.
   */
  private closeStaleMissingTabs(area: BrowserArea, sessionId: string, requestedPath: string, realPath: string): void {
    if (!requestedPath) return
    for (const tab of [...area.tabs]) {
      if (tab.kind === 'canvas' || tab.file?.state !== 'missing') continue
      const tabPath = tab.file.requestedPath
      if (tabPath !== requestedPath) {
        // A different spelling can still denote the SAME file — resolve it
        // the way an open would and compare against this real path.
        try {
          const resolution = this.resolvePreviewablePath(tabPath, sessionId, area)
          if (!resolution.ok || resolution.realPath !== realPath) continue
        } catch {
          continue
        }
      }
      this.removeTabFromArea(area, tab.id)
      try {
        this.bpm.destroyAreaTab(tab.id)
      } catch (error) {
        mainLog.warn(`[browser-area] stale missing tab destroy failed tab=${tab.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      mainLog.info(`[browser-area] closed stale missing tab id=${tab.id}`, tabPath)
    }
  }

  /**
   * POO-304 (D3): a missing path with a resolvable session dir runs the
   * same-name candidate lookup — exactly ONE candidate opens as a
   * `recovered` tab; otherwise a `missing` tab lists the candidates (or just
   * the title + 「打开会话文件夹」 when none). Returns null when the lookup
   * does not apply (no session dir) — the caller keeps the plain fallback.
   */
  private openMissingPath(
    area: BrowserArea,
    sessionId: string,
    requestedPath: string,
    effectivePath: string,
    rawPath: string,
    input: { activation?: 'active' | 'background' },
  ): BrowserAreaOpenFileResult | null {
    const resolver = this.openFileSessionDirResolver
    const sessionDir = resolver ? resolver({ sessionId, workspaceId: area.workspaceId }) : null
    if (!sessionDir || !requestedPath.trim()) return null

    // POO-366: the lookup keys on the CALLER spelling's basename (production
    // callers pass the decoded name — Main never decodes a second time,
    // review P1). When it finds nothing AND the caller carried a DIFFERENT
    // raw href spelling, that spelling's basename gets one fallback pass
    // (a moved file whose real name contains `%XX` text).
    const decodedBase = basename(effectivePath)
    let candidates = findFileCandidates(sessionDir, decodedBase)
    const rawBase = rawPath ? basename(rawPath) : ''
    if (candidates.length === 0 && rawBase && rawBase !== decodedBase) {
      candidates = findFileCandidates(sessionDir, rawBase)
    }
    if (candidates.length === 1) {
      const rawFound = candidates[0]!
      // The recovered tab joins the SAME dedup key space as openFile — the
      // candidate's REAL path (a symlinked session dir would otherwise leave
      // /var/… on the tab while later opens dedup by /private/var/…).
      let foundPath = rawFound.path
      try {
        foundPath = realpathSync.native(rawFound.path)
      } catch {
        // realpath failed — keep the walked path; openFile re-resolves.
      }
      // U2 复查批二: the recovery answers the clicked path — a stale
      // 「找不到文件」 tab for it (same spelling, or another spelling that
      // resolves to the candidate) is superseded; retire it before the
      // recovered tab joins (mirror-before-destroy keeps the area alive).
      this.closeStaleMissingTabs(area, sessionId, requestedPath, foundPath)
      // The recovered file is a real local file — the existing path dedup
      // applies (⌘⇧T reopen / repeat clicks switch, never duplicate).
      const existing = area.tabs.find((t) => t.path !== undefined && t.kind !== 'canvas' && t.path === foundPath)
      if (existing) {
        if (input.activation !== 'background') {
          this.expandAndActivateForCurrentSession(area, existing.id)
        }
        this.broadcastArea(area)
        return { status: 'opened', tabId: existing.id, area: this.toInfo(area) }
      }
      // U2 review P3: the recovered tab's render verdict is EXPLICIT — the
      // same preview-scope decision any open takes — instead of the default
      // `renderScope: true`. A candidate that somehow fails the resolver
      // (today impossible: candidates are in-session, sensitive-excluded
      // regular files) degrades fail-closed to the built-in viewer.
      const recoveredResolution = this.resolvePreviewablePath(foundPath, sessionId, area)
      const tabId = this.createFileTabInArea(area, sessionId, foundPath, {
        renderScope: recoveredResolution.ok ? recoveredResolution.renderScope : false,
        file: { state: 'recovered', requestedPath },
      })
      if (input.activation !== 'background') {
        this.expandAndActivateForCurrentSession(area, tabId)
      }
      this.broadcastArea(area)
      return { status: 'opened', tabId, area: this.toInfo(area) }
    }

    // Zero or multiple candidates: one 「找不到文件」 tab per requested path —
    // repeated clicks switch (the mirror may hold STALE candidates otherwise).
    const existingMissing = area.tabs.find((t) => t.kind !== 'canvas' && t.file?.state === 'missing' && t.file.requestedPath === requestedPath)
    if (existingMissing) {
      if (input.activation !== 'background') {
        this.expandAndActivateForCurrentSession(area, existingMissing.id)
      }
      this.broadcastArea(area)
      return { status: 'opened', tabId: existingMissing.id, area: this.toInfo(area) }
    }
    const tabId = this.createFileTabInArea(area, sessionId, requestedPath, {
      renderScope: false,
      omitPath: true,
      file: { state: 'missing', requestedPath, candidates, sessionDir },
    })
    if (input.activation !== 'background') {
      this.expandAndActivateForCurrentSession(area, tabId)
    }
    this.broadcastArea(area)
    return { status: 'opened', tabId, area: this.toInfo(area) }
  }

  /**
   * Create the backing instance for a local file tab and register the mirror
   * entry. `renderScope: false` (POO-304 D2) forces the built-in-viewer path
   * even for renderable types — an HTML-family file outside the render scope
   * must NEVER become a `polo-file:` tab; it shows as read-only source
   * (`file.state='source-only'`).
   */
  private createFileTabInArea(
    area: BrowserArea,
    sessionId: string,
    realPath: string,
    opts: { renderScope?: boolean; file?: BrowserAreaTabFileInfo; omitPath?: boolean } = {},
  ): string {
    // r2 suggestion (review A): the tab decision uses the file-tab SUPERSET
    // list, not just the entry's shared list — a renderable file inside the
    // additions' territory (e.g. an html under `.git/`) would otherwise be
    // created as a `polo-file:` tab whose first load the protocol CANCELS
    // (403 sensitive) — a dead tab. A sensitive hit therefore goes down the
    // existing non-rendered path (built-in viewer), same as an
    // un-renderable file type. POO-304 D2 adds the render-scope gate: only
    // in-scope HTML-family files may execute as pages.
    const rendered = (opts.renderScope ?? true)
      && isBrowserRenderablePath(realPath)
      && !isFileTabSensitivePath(realPath)
    const tabId = rendered
      ? this.bpm.createFileTab({
          role: 'user',
          workspaceId: area.workspaceId,
          ownerSessionId: sessionId,
          kind: 'file-html',
          url: buildPoloFileUrl(realPath),
          loadUrl: buildPoloFileUrl(realPath),
          subtreeRoot: dirname(realPath),
          title: basename(realPath),
        })
      : this.bpm.createFileTab({
          role: 'user',
          workspaceId: area.workspaceId,
          ownerSessionId: sessionId,
          kind: 'file-html',
          url: realPath,
          title: basename(realPath),
        })
    // BPM emits STATE_CHANGED while creating the tab; when the handler wiring
    // forwards it the tab was already ADOPTED into this area (with the raw
    // instance identity) — never push twice, but DO pin the file identity:
    // title = basename, url = the polo-file URL / display path (the same
    // value the onInstanceStateChanged pin keeps stable).
    const sourceOnly = rendered === false && (opts.renderScope === false) && isBrowserRenderablePath(realPath) && !isFileTabSensitivePath(realPath)
    const file = opts.file ?? (sourceOnly ? ({ state: 'source-only' } as const) : undefined)
    const sizeBytes = fileSizeOrUndefined(realPath)
    // POO-304 U2 (review P1-1): a `missing` tab carries NO `path` — its
    // address is the requested spelling kept on `url`, and the identity the
    // dedup keys on is `file.requestedPath` only. Writing the requested string
    // into `path` made the tab collide with a REAL file tab opened later at
    // the same path (the open switched to it and it stayed `missing`).
    const mirrorPath = opts.omitPath ? undefined : realPath
    let tab = area.tabs.find((t) => t.id === tabId)
    if (!tab) {
      tab = {
        id: tabId,
        kind: 'file-html',
        role: 'user',
        title: basename(realPath),
        url: rendered ? buildPoloFileUrl(realPath) : realPath,
        ...(mirrorPath !== undefined ? { path: mirrorPath } : {}),
        ...(file ? { file } : {}),
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      }
      area.tabs.push(tab)
    } else {
      tab.kind = 'file-html'
      tab.title = basename(realPath)
      tab.url = rendered ? buildPoloFileUrl(realPath) : realPath
      if (mirrorPath !== undefined) tab.path = mirrorPath
      if (file) tab.file = file
      if (sizeBytes !== undefined) tab.sizeBytes = sizeBytes
    }
    if (!area.activeTabId) area.activeTabId = tabId
    mainLog.info(`[browser-area] opened file tab id=${tabId} rendered=${rendered}`, realPath)
    return tabId
  }

  /** Announce a sandbox-viewer fallback to all renderers (Spec D9 / dispatch item 3). */
  private emitFileFallback(area: BrowserArea, path: string, reason: BrowserAreaFileFallbackPayload['reason']): void {
    mainLog.warn(`[browser-area] file open falls back to the sandbox viewer (${reason}) session=${area.sessionId}`, path)
    this.fileFallbackCallback?.({
      workspaceId: area.workspaceId,
      remoteWorkspaceId: area.remoteWorkspaceId,
      sessionId: area.sessionId,
      path,
      reason,
    })
  }

  /**
   * Trusted-click follow-ups (dispatch item 3, Plan decision F "可信点击"):
   * a validated in-page click on an http(s) anchor opens a WEB tab in the
   * file tab's area (Spec D3, activation switches to it); a `polo-file:`
   * anchor goes through {@link openFile} (dedup, scope, viewer fallback).
   * Returns false when the tab is unknown (caller logs).
   */
  openUrlForTab(tabId: string, url: string): boolean {
    const area = this.findAreaByTabId(tabId)
    if (!area) return false
    this.openUrl({ url, workspaceId: area.workspaceId, sessionId: area.sessionId, activation: 'active' })
    return true
  }

  openFileForTab(tabId: string, path: string): boolean {
    const area = this.findAreaByTabId(tabId)
    if (!area) return false
    this.openFile({ workspaceId: area.workspaceId, sessionId: area.sessionId, path, activation: 'active' })
    return true
  }

  /**
   * r1 Major 1: the trusted-click receiver sees a WEBCONTENTS id (the IPC
   * sender); the open APIs above key on the INSTANCE id (`browser-N`). This
   * read-only pass-through resolves the former to the latter through the
   * pane manager — file tabs only, null for anything else (callers drop and
   * log). The manager's own id space is unchanged.
   */
  fileTabInstanceIdForWebContents(webContentsId: number | undefined | null): string | null {
    return this.bpm.instanceIdForFileTabWebContents(webContentsId)
  }

  /**
   * Spec D10 (U5) / POO-341 (Q3-A): 「助手生成界面」/「在右侧打开」 —
   * create-or-switch the conversation's canvas tab for ONE app and run the
   * same open orchestration as `openUrl` (current session → expand + activate;
   * otherwise mirror only). ONE TAB PER APP: the tab id is derived from
   * (sessionId, appId) (`browserAreaCanvasTabId`) — opening a second app adds
   * a second tab instead of replacing the first, and re-opening an app that
   * already has a tab only switches to it. A version or bundle-path change on
   * the SAME app refreshes the mirror's `app` and `title` in place (the
   * carrier itself is replaced by the renderer's next `canvasPane.embed`,
   * CanvasPopupManager re-creates a mismatched carrier). The mirror `app`
   * field is what the renderer's canvas slot renders from.
   */
  openCanvasTab(input: { workspaceId: string | null; sessionId: string; app: CanvasPaneApp }): BrowserAreaInfo {
    const sessionId = this.requireSessionId(input.sessionId)
    this.requireCanvasApp(input.app)
    const area = this.getOrCreateArea(input.workspaceId ?? null, sessionId)
    const tabId = browserAreaCanvasTabId(sessionId, input.app.appId)
    let tab = area.tabs.find((t) => t.id === tabId)
    if (tab) {
      const app = input.app
      if (tab.app?.indexPath !== app.indexPath || tab.app?.version !== app.version || tab.app?.title !== app.title) {
        tab.app = { ...app }
        tab.title = app.title
      }
    } else {
      tab = {
        id: tabId,
        kind: 'canvas',
        role: 'user',
        title: input.app.title,
        url: '',
        app: { ...input.app },
      }
      area.tabs.push(tab)
    }
    if (!area.activeTabId) area.activeTabId = tabId
    this.expandAndActivateForCurrentSession(area, tabId)
    this.broadcastArea(area)
    return this.toInfo(area)
  }

  /** Structural guard for the canvas open — the handler layers the trusted bundle-identity check on top. */
  private requireCanvasApp(app: CanvasPaneApp | undefined): void {
    if (!app || typeof app.appId !== 'string' || !app.appId || typeof app.title !== 'string' || typeof app.indexPath !== 'string' || !app.indexPath) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openCanvasTab requires { sessionId, app: { appId, title, indexPath } }.')
    }
    if (app.version !== undefined && (typeof app.version !== 'number' || !Number.isInteger(app.version) || app.version < 1)) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openCanvasTab requires a positive integer app.version.')
    }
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
   *
   * U5: a CANVAS tab follows the same shape with its own in-flight guard and
   * copy — "AI 正在使用的画布标签页关闭前二次确认（沿用现有文案）" (Spec D4 /
   * companion default 2): the handler resolves the session's processing flag
   * (the same `session.isProcessing` gate the legacy `canvasPane.destroy`
   * used) into `canvasAiActive`, and the dialog reuses the genui close
   * wording. The carrier dies with the tab (`canvasPopupManager.destroy`);
   * a web tab's BPM instance is destroyed by BPM, so the canvas branch does
   * its own area mutation (no REMOVED forward ever fires for it).
   */
  async closeTab(input: { workspaceId: string | null; sessionId: string; tabId: string; hostWindow?: BrowserWindow | null; canvasAiActive?: boolean }): Promise<BrowserAreaInfo | null> {
    const area = this.requireArea(input.workspaceId ?? null, input.sessionId)
    const tab = this.requireTab(area, input.tabId)

    if (tab.kind === 'canvas') {
      if (input.canvasAiActive) {
        // Concurrent closes of the SAME confirming tab: the second request
        // returns the untouched mirror instead of popping a second dialog
        // and double-recording the close (r1 J2 shape).
        if (this.pendingAssistantCloseTabIds.has(tab.id)) {
          return this.toInfo(area)
        }
        this.pendingAssistantCloseTabIds.add(tab.id)
        try {
          const parent = input.hostWindow && !input.hostWindow.isDestroyed() ? input.hostWindow : null
          const options = {
            type: 'warning' as const,
            title: tab.title || i18n.t('common.close'),
            message: i18n.t('genui.app.closeActiveTitle'),
            detail: i18n.t('genui.app.closeActiveBody'),
            buttons: [i18n.t('common.cancel'), i18n.t('common.close')],
            defaultId: 0,
            cancelId: 0,
          }
          const answer = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
          if (answer.response !== 1) {
            // Cancelled — re-broadcast so an optimistic renderer mirror
            // restores (the JSON dedup would swallow the replay, r1 Minor3).
            this.lastBroadcast.delete(this.areaKeyOf(area))
            this.broadcastArea(area)
            return this.toInfo(area)
          }
        } finally {
          this.pendingAssistantCloseTabIds.delete(tab.id)
        }
      }

      // Record BEFORE the destroy (same discipline as the web path).
      this.pushRecentlyClosed(area, {
        kind: 'canvas',
        ...(tab.app ? { app: { ...tab.app } } : {}),
        closedAt: Date.now(),
      })
      try {
        // The carrier view dies with the tab; CanvasPopupManager.destroy is a
        // no-op when the carrier was never created (never embedded). POO-341:
        // only THIS app's carrier dies — the session's other canvas tabs keep
        // theirs.
        this.canvasPopupManager?.destroy(area.sessionId, true, tab.app?.appId)
      } catch (error) {
        mainLog.warn(`[browser-area] canvas carrier destroy failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
      this.removeTabFromArea(area, tab.id)
      const remaining = this.areas.get(this.areaKeyOf(area))
      if (!remaining) return null
      if (!remaining.tabs.length) {
        this.deleteArea(remaining)
        return null
      }
      // removeTabFromArea picked the next active tab — push the BPM-side
      // activeInArea marker too (same r1 Minor4 discipline as the web path;
      // a canvas successor simply no-ops inside activateTabInArea).
      if (remaining.activeTabId) {
        this.activateTabInArea(remaining, remaining.activeTabId)
      }
      this.broadcastArea(remaining)
      return this.toInfo(remaining)
    }

    if (tab.role === 'agent') {
      // POO-265 final-polish: the SAME gate as BPM.requestDestroy (U3b r1 M4) —
      // the "AI is using this browser" confirmation only applies while the
      // assistant still HOLDS the tab this turn (operating / taken_over). A
      // stopped control released the tab (Spec D8: 标签页解锁), so ⌘W and the
      // strip × (both route through here) must close it without asking again.
      const control = this.bpm.getInstance(tab.id)?.agentControl
      if (control?.active && control.mode !== 'stopped') {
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
    }

    // Record BEFORE the destroy — the REMOVED forward shrinks (possibly
    // deletes) the area synchronously inside destroyAreaTab, and handles the
    // active-tab selection (Spec D4) and the emptied-area deletion itself.
    // POO-304 (D4): a `missing` tab never enters recently-closed (there is
    // no file to re-validate); reference tabs re-open by ref, not path.
    const closedFileRef = tab.file?.state === 'project'
      ? { type: 'project-file' as const, id: tab.file.assetId, version: tab.file.version }
      : tab.file?.state === 'entry'
        ? { type: 'fact-entry' as const, id: tab.file.entryId, version: tab.file.version }
        : null
    if (tab.file?.state !== 'missing') {
      this.pushRecentlyClosed(area, {
        kind: tab.kind,
        ...(tab.kind === 'web' ? { url: tab.url } : {}),
        ...(tab.path ? { path: tab.path, fileKind: fileKindOf(tab.path) } : {}),
        ...(closedFileRef ? { ref: closedFileRef, title: tab.title } : {}),
        closedAt: Date.now(),
      })
    }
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
    // POO-341: the active tab may have moved onto (or off) a canvas tab — the
    // broadcast above now carries the persistence too (r1: ONE persist point).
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
      // U5: re-open the canvas tab from the recorded bundle (a REOPEN — the
      // carrier view was destroyed with the close; it is recreated by the
      // renderer's embed when the tab activates).
      if (!entry.app) {
        mainLog.warn('[browser-area] canvas restore without a recorded app — skipped')
        this.broadcastArea(area)
        return this.toInfo(area)
      }
      return this.openCanvasTab({ workspaceId: input.workspaceId, sessionId, app: entry.app })
    }

    if (entry.kind === 'file-html') {
      // POO-304 (D4): reference tabs re-open BY REF — the same openFile path
      // (dedup by id, marker URL, reveal untouched), so a restore after a
      // close re-creates the identity the strip had.
      if (entry.ref && (entry.ref.type === 'project-file' || entry.ref.type === 'fact-entry')) {
        const ref = entry.ref
        if (typeof ref.id === 'string' && ref.id.trim()) {
          this.openReferenceFile(area, sessionId, {
            ref,
            title: entry.title,
            activation: 'active',
          }, ref)
          return this.toInfo(area)
        }
        mainLog.warn('[browser-area] file restore entry has a malformed ref — falling back to the path flow')
      }
      // U8: re-validate the path against the allowed dirs and the sensitive
      // list before reopening; a rejected file falls back to the sandbox
      // viewer (no tab). A file entry without a stored path (should not
      // happen — manager-created tabs always carry one) fails closed the
      // same way.
      const path = entry.path
      if (!path) {
        mainLog.warn('[browser-area] file restore entry has no path — falling back to the sandbox viewer')
        this.emitFileFallback(area, '', 'invalid-path')
        this.broadcastArea(area)
        return this.toInfo(area)
      }
      const resolution = this.resolvePreviewablePath(path, sessionId, area)
      if (!resolution.ok) {
        // POO-304 U2 (review P3): a DELETED file goes down the SAME
        // 「找不到文件」 tab flow as openFile — same-name lookup, then the
        // missing face — instead of the plain sandbox-viewer fallback.
        if (resolution.reason === 'missing') {
          const recovered = this.openMissingPath(area, sessionId, path, path, '', { activation: 'active' })
          if (recovered) {
            return recovered.area
          }
        }
        this.emitFileFallback(area, path, resolution.reason)
        this.broadcastArea(area)
        return this.toInfo(area)
      }
      // POO-304 U2 (review P1-1): the restore RESOLVED — a stale 「找不到文件」
      // tab for this path is obsolete (same discipline as openFile).
      this.closeStaleMissingTabs(area, sessionId, path, resolution.realPath)
      // r1 Minor3: restore is a REOPEN but must not bypass openFile's
      // same-path dedup — a file reopened between close and ⌘⇧T is already
      // on the tab strip; activating it beats a second tab with the same
      // path (the consumed recently-closed entry stays consumed).
      const existing = area.tabs.find((t) => t.path !== undefined && t.kind !== 'canvas' && t.path === resolution.realPath)
      if (existing) {
        this.expandAndActivateForCurrentSession(area, existing.id)
        this.broadcastArea(area)
        return this.toInfo(area)
      }
      const tabId = this.createFileTabInArea(area, sessionId, resolution.realPath, { renderScope: resolution.renderScope })
      this.expandAndActivateForCurrentSession(area, tabId)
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
    // its own mount effect. Same WebContents all the way (Spec D6). Canvas
    // tabs skip this (F4): BPM holds no instance for them, so parking one
    // would throw and WARN on every carrier move (the canvas carrier view is
    // handled by the canvas popup manager's own attach/detach seam).
    for (const tab of area.tabs) {
      if (tab.kind !== 'canvas') this.parkTabQuietly(tab.id)
    }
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

  // ---------------------------------------------------------------------------
  // POO-265 U7: area shortcut dispatch (Plan decision J)
  // ---------------------------------------------------------------------------

  /** U7 nudge broadcasts (find bar / address bar) — handlers/browser-area.ts registers. */
  private findRequestedCallback: ((payload: { workspaceId: string | null; remoteWorkspaceId: string | null; sessionId: string }) => void) | null = null
  private focusAddressCallback: ((payload: { workspaceId: string | null; remoteWorkspaceId: string | null; sessionId: string }) => void) | null = null
  /** POO-585 (plan §2.4): the viewer zoom nudge broadcast — handlers/browser-area.ts registers. */
  private zoomRequestedCallback: ((payload: { workspaceId: string | null; remoteWorkspaceId: string | null; sessionId: string; action: 'zoomIn' | 'zoomOut' | 'zoomReset' }) => void) | null = null

  onFindRequested(callback: (payload: { workspaceId: string | null; remoteWorkspaceId: string | null; sessionId: string }) => void): void {
    this.findRequestedCallback = callback
  }

  onFocusAddressRequested(callback: (payload: { workspaceId: string | null; remoteWorkspaceId: string | null; sessionId: string }) => void): void {
    this.focusAddressCallback = callback
  }

  /** POO-585 (plan §2.4): registered by handlers/browser-area.ts alongside the other nudges. */
  onZoomRequested(callback: (payload: { workspaceId: string | null; remoteWorkspaceId: string | null; sessionId: string; action: 'zoomIn' | 'zoomOut' | 'zoomReset' }) => void): void {
    this.zoomRequestedCallback = callback
  }

  /** U6/U7: menu accelerators pressed INSIDE the carrier are forwarded to its owning main window. */
  // POO-392 fix2 (M3): typed by the shared union so the ⌘W closeTab relay
  // added to matchWebviewMenuShortcut cannot drift from this forwarder.
  private menuShortcutForwarder: ((action: WebviewMenuShortcutAction) => void) | null = null

  setMenuShortcutForwarder(forwarder: NonNullable<BrowserAreaManager['menuShortcutForwarder']>): void {
    this.menuShortcutForwarder = forwarder
  }

  /**
   * U6U7 r1 (M3, Spec D4): resolves a session's `isProcessing` for the
   * SHORTCUT close paths. The × RPC resolves it in handlers/browser-area.ts;
   * ⌘W (carrier entry renderer / canvas guest) reaches closeTab from HERE,
   * so the same gate is injected and consulted before a canvas tab closes.
   * index.ts injects (the session manager is constructed later).
   */
  private canvasAiActiveResolver: ((sessionId: string) => Promise<boolean>) | null = null

  setCanvasAiActiveResolver(resolver: (sessionId: string) => Promise<boolean>): void {
    this.canvasAiActiveResolver = resolver
  }

  /**
   * POO-341: the canvas-tab persistence seam (Plan item 2). Injected from
   * main index.ts next to {@link setCanvasAiActiveResolver}; unwired = no
   * persistence and no hydration (tests, headless hosts).
   */
  private canvasTabsPersister: CanvasTabsPersister | null = null

  setCanvasTabsPersister(persister: CanvasTabsPersister): void {
    this.canvasTabsPersister = persister
  }

  /**
   * POO-341 r1: area keys whose hydration could not resolve the session
   * context for at least one stored entry (see {@link hydrateCanvasTabs} for
   * the throw shapes). While set, ALL persistence work for the area is
   * suppressed: saving the reduced strip would shrink the stored record, and
   * forgetting it on the next empty snapshot would erase the user's tabs
   * permanently. r2 (review Nit-2) the flag has a way out: the session's next
   * ACTIVATION retries the hydration ({@link completeHydrationForArea}) and
   * success lifts the flag, resuming persistence. Session deletion
   * ({@link destroyForSession}) and logout (which clears this set first)
   * still forget — a gone session/account must not keep records.
   */
  private canvasHydrationIncomplete = new Set<string>()

  /**
   * POO-341 r2 (review Medium-2): area keys whose hydration deferred at least
   * one entry ONCE during this process run. The create-on-activation restore
   * ({@link hydrateAreaForSession}) does not retry them until a restart (a
   * fresh manager starts with an empty set): the deferral shape — the session
   * context cannot be resolved RIGHT NOW — has no same-run moment to wait
   * for, and an uncapped retry re-read the config and re-ran the resolver on
   * EVERY activation of a record that never restored. An already-CREATED area
   * flagged {@link canvasHydrationIncomplete} is deliberately NOT gated by
   * this set — its re-activation retry ({@link completeHydrationForArea}) is
   * the flag's way out. Cleared on logout with the other per-run state.
   */
  private canvasHydrationDeferredOnce = new Set<string>()

  /**
   * POO-341 r1: area keys with a KNOWN stored canvas-tab record (hydrated
   * from disk, or saved by this manager). {@link persistCanvasTabs} skips all
   * persistence work for areas that have no app tabs AND no entry here — the
   * pre-fix behavior ran a synchronous config read + parse on every tab
   * activation / collapse / close of a canvas-less area via `forget`.
   */
  private canvasTabsRecordKeys = new Set<string>()

  /**
   * POO-341: derives one canvas app's bundle path from the TRUSTED session
   * context and proves the file exists (wired in main index.ts from
   * `resolveTrustedSessionContext`). r2 (review Nit-6) the resolver contract
   * the hydration consumes: a returned path restores the entry; `null` means
   * the context resolved but the bundle FILE is missing (or the appId shape
   * is invalid) — the persisted entry is DROPPED on restore; a THROW means
   * the session context could not be resolved for this call (workspace
   * unknown or unregistered, session not found or moved, storage identity
   * mismatch — the `CodedError` shapes of `resolveTrustedSessionContext`) —
   * the entry is DEFERRED and the record kept (see {@link hydrateCanvasTabs}).
   * Nothing here is ever surfaced as an error dialog.
   */
  private canvasAppPathResolver: ((input: { sessionId: string; workspaceId: string | null; appId: string }) => string | null) | null = null

  setCanvasAppPathResolver(resolver: (input: { sessionId: string; workspaceId: string | null; appId: string }) => string | null): void {
    this.canvasAppPathResolver = resolver
  }

  /**
   * POO-341: snapshot the area's canvas tabs into the persister. Runs from
   * ONE place — {@link broadcastArea}, right after its no-op-repetition gate —
   * so EVERY area change (open / close / restore / activate / collapse /
   * reorder / a web-tab change that moves the active tab) persists the CURRENT
   * strip without each mutation site remembering to. Only appId/title/version
   * are handed over — the mirror's absolute `indexPath` NEVER persists.
   *
   * r1 (review Medium-4): an area with no app tabs and NO known stored record
   * does NO persistence work at all (no config read, no write); a known
   * record is pruned (`forget`) when the area's last app tab closes, and the
   * whole touch is skipped while a hydration is incomplete
   * ({@link canvasHydrationIncomplete}) so a transient resolver failure can
   * never overwrite or erase the stored tabs.
   */
  private persistCanvasTabs(area: BrowserArea): void {
    const persister = this.canvasTabsPersister
    if (!persister) return
    const key = this.areaKeyOf(area)
    if (this.canvasHydrationIncomplete.has(key)) return
    try {
      const apps = area.tabs
        .filter((t) => t.kind === 'canvas' && t.app)
        .map((t) => {
          const app = t.app!
          return app.version !== undefined
            ? { appId: app.appId, title: app.title, version: app.version }
            : { appId: app.appId, title: app.title }
        })
      if (!apps.length) {
        // Forget only when a record is actually known to exist — an area that
        // never had (and has no stored) app tabs must not touch the config.
        if (this.canvasTabsRecordKeys.has(key)) {
          persister.forget(area.workspaceId, area.sessionId)
          this.canvasTabsRecordKeys.delete(key)
        }
        return
      }
      this.canvasTabsRecordKeys.add(key)
      const activeTab = area.tabs.find((t) => t.id === area.activeTabId)
      const activeAppId = activeTab?.kind === 'canvas' && activeTab.app ? activeTab.app.appId : null
      persister.save({ workspaceId: area.workspaceId, sessionId: area.sessionId, apps, activeAppId, collapsed: area.collapsed })
    } catch (error) {
      mainLog.warn(`[browser-area] canvas tabs persist failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * POO-341: restore this session's persisted canvas tabs when its area is
   * FIRST created (Plan item 2). Runs only when both seams are wired and the
   * area is brand new; the resolver contract decides per entry:
   *
   * - a resolved bundle path restores the tab;
   * - `null` means the trusted context resolved but the bundle FILE is gone —
   *   the intended APPTAB-06 drop (the next persist prunes the stale entry);
   * - a THROWING resolver means the session context could not be resolved for
   *   this call (workspace unknown/unregistered, session not found or moved,
   *   storage identity mismatch — the `CodedError` shapes of
   *   `resolveTrustedSessionContext`; r2 review Nit-6 there is no "storage
   *   not hydrated yet" form). The entry is NOT restored and NOT dropped: the
   *   area is flagged {@link canvasHydrationIncomplete} so every persistence
   *   touch is suppressed and the stored record survives (r1 review High-5 —
   *   such a failure must not permanently lose the user's tabs). The
   *   session's next activation retries (see {@link hydrateAreaForSession} /
   *   {@link completeHydrationForArea}); a create-on-activation restore that
   *   deferred once is capped for this run by
   *   {@link canvasHydrationDeferredOnce} (r2 review Medium-2).
   *
   * Never a dialog, never a throw (untrusted input discipline). The active
   * tab and collapsed flag come back with the tabs; without a valid recorded
   * ACTIVE app — `activeAppId` null (the active tab at save time was a web or
   * file tab) or one naming a dropped entry — the FIRST restored app tab
   * becomes active instead of leaving the area without one (r1 review High-8,
   * r2 review Medium-1: a null activeAppId used to restore NO active tab, and
   * the renderer showed the empty state over a strip full of restored apps).
   */
  private hydrateCanvasTabs(area: BrowserArea): void {
    const persister = this.canvasTabsPersister
    const resolver = this.canvasAppPathResolver
    if (!persister || !resolver) return
    let record: ReturnType<CanvasTabsPersister['load']> = null
    try {
      record = persister.load(area.workspaceId, area.sessionId)
    } catch (error) {
      mainLog.warn(`[browser-area] canvas tabs hydration read failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (!record || !record.apps.length) return
    // A record exists on disk — the area knows it, so a later all-tabs-closed
    // snapshot prunes it instead of skipping persistence entirely.
    this.canvasTabsRecordKeys.add(this.areaKeyOf(area))
    const dropped: string[] = []
    const deferred: string[] = []
    const restored: BrowserAreaTab[] = []
    for (const app of record.apps) {
      let indexPath: string | null = null
      try {
        indexPath = resolver({ sessionId: area.sessionId, workspaceId: area.workspaceId, appId: app.appId })
      } catch {
        // Unresolvable context: keep the stored entry (suppress persistence
        // for this area below) and cap same-run restore retries.
        deferred.push(app.appId)
        continue
      }
      if (!indexPath) {
        dropped.push(app.appId)
        continue
      }
      restored.push(this.restoredCanvasTab(area, app, indexPath))
    }
    if (dropped.length) {
      mainLog.warn(`[browser-area] canvas restore dropped ${dropped.length} app(s) with a missing bundle session=${area.sessionId}: ${dropped.join(', ')}`)
    }
    if (deferred.length) {
      mainLog.warn(`[browser-area] canvas restore deferred ${deferred.length} app(s) — session context unresolvable, stored record kept session=${area.sessionId}: ${deferred.join(', ')}`)
      this.canvasHydrationIncomplete.add(this.areaKeyOf(area))
      this.canvasHydrationDeferredOnce.add(this.areaKeyOf(area))
    }
    if (!restored.length) return
    area.tabs.push(...restored)
    const active = record.activeAppId
      ? restored.find((t) => t.app?.appId === record!.activeAppId)
      : undefined
    // r2 (review Medium-1): NO valid recorded active app — fall to the first
    // restored tab in every case (a null activeAppId previously fell through
    // both branches and left the area without an active tab at all).
    area.activeTabId = active?.id ?? restored[0]!.id
    area.collapsed = record.collapsed === true
    mainLog.info(`[browser-area] restored canvas tabs session=${area.sessionId} apps=${restored.length}${active ? ` active=${active.app?.appId}` : ''}`)
  }

  /** One restored app tab (shared by {@link hydrateCanvasTabs} and {@link completeHydrationForArea}). */
  private restoredCanvasTab(area: Pick<BrowserArea, 'sessionId'>, app: { appId: string; title: string; version?: number }, indexPath: string): BrowserAreaTab {
    return {
      id: browserAreaCanvasTabId(area.sessionId, app.appId),
      kind: 'canvas',
      role: 'user',
      title: app.title,
      url: '',
      app: app.version !== undefined
        ? { appId: app.appId, title: app.title, indexPath, version: app.version }
        : { appId: app.appId, title: app.title, indexPath },
    }
  }

  /**
   * POO-341 r1 (review High-1): restore a conversation's persisted canvas
   * tabs when it is ACTIVATED but has no area yet. Reopening a conversation
   * only sends `browserArea.setActiveSession` — `list` / `setAreaFocus` /
   * `setControlSupported` never create an area and `setCollapsed` throws on
   * the missing one — so before this entry the APPTAB-05 restore only ran
   * when the user happened to open another tab first. Called from the
   * SET_ACTIVE_SESSION handler (wrapped in try/catch there AND never throwing
   * itself): session activation must never fail because of persistence
   * trouble.
   *
   * Returns the restored area mirror for broadcasting, or null when
   *
   * - an area already exists — its live tabs are kept (hydration never
   *   re-runs over them), but a hydration-INCOMPLETE area gets its completion
   *   retry here (r2 review Nit-2: {@link completeHydrationForArea});
   * - the persister is unwired;
   * - there is nothing restorable (no record);
   * - this run already deferred the session's restore once
   *   ({@link canvasHydrationDeferredOnce}, r2 review Medium-2);
   * - no entry survived hydration — an EMPTY area is never announced: the
   *   shell is dismantled and, when every entry was DROPPED (bundle files
   *   gone), the record is cleared too (r2 review Medium-2 — with no area
   *   there is no future snapshot to prune it, so it would otherwise be
   *   re-read and re-resolved on EVERY activation forever).
   */
  hydrateAreaForSession(input: { workspaceId: string | null; sessionId: string }): BrowserAreaInfo | null {
    try {
      const bare = bareSessionId(input.sessionId)
      if (!bare) return null
      if (!this.canvasTabsPersister) return null
      const { local } = this.resolveAreaIds(input.workspaceId ?? null)
      const key = this.areaKey(local, bare)
      // An EXISTING area is kept as-is; its flagged (incomplete) hydration is
      // retried on this activation — the flag's only way out (r2 Nit-2).
      const existing = this.areas.get(key)
      if (existing) {
        if (this.canvasHydrationIncomplete.has(key)) this.completeHydrationForArea(existing)
        return null
      }
      // r2 (review Medium-2): a restore that already deferred once this run
      // is not retried — see {@link canvasHydrationDeferredOnce}.
      if (this.canvasHydrationDeferredOnce.has(key)) return null
      const record = this.canvasTabsPersister.load(local, bare)
      if (!record || !record.apps.length) return null
      // Restorable record — create the area (getOrCreateArea hydrates: tabs,
      // active tab, collapsed ride along) and announce it. The BARE session id,
      // the same spelling every other area-creating flow uses.
      const area = this.getOrCreateArea(input.workspaceId ?? null, bare)
      if (!area.tabs.length) {
        // Hydration restored nothing (every entry dropped or deferred) and the
        // area was never announced — dismantle it so no un-hydrated shell
        // lingers. With DEFERRED entries the record stays (the context may
        // resolve on a next RUN; the cap above already stops same-run
        // retries). With every entry DROPPED the record can never restore
        // again — clear it instead of leaving a record every future
        // activation re-reads for nothing (and that nothing else will prune:
        // no area means no persistCanvasTabs snapshot).
        const deferred = this.canvasHydrationIncomplete.has(key) // set by hydrateCanvasTabs iff an entry deferred THIS hydration
        this.areas.delete(key)
        this.canvasHydrationIncomplete.delete(key)
        this.canvasTabsRecordKeys.delete(key)
        if (!deferred) {
          try {
            this.canvasTabsPersister.forget(local, bare)
          } catch (error) {
            mainLog.warn(`[browser-area] canvas tabs forget failed session=${bare}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        return null
      }
      this.broadcastArea(area)
      return this.toInfo(area)
    } catch (error) {
      mainLog.warn(`[browser-area] canvas tab restore on activation failed session=${input.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /**
   * POO-341 r2 (review Nit-2): the retry that gives a hydration-INCOMPLETE
   * area a way out. While the flag stands the area's persistence is
   * suppressed and its stored tabs are hidden, so a conversation that stays
   * open could never resume saving; this runs when the session is ACTIVATED
   * again (switch away and back), re-reads the record and restores whatever
   * resolves now. No deferred entry any more → the flag is lifted and the
   * broadcast's {@link persistCanvasTabs} saves the full strip again; a still
   * unresolvable context keeps the flag (one warn per activation — user
   * paced, not a loop). Tabs already in the area (opened while flagged) win —
   * stored entries never duplicate a live tab id.
   */
  private completeHydrationForArea(area: BrowserArea): void {
    const key = this.areaKeyOf(area)
    try {
      const persister = this.canvasTabsPersister
      const resolver = this.canvasAppPathResolver
      if (!persister || !resolver) {
        this.canvasHydrationIncomplete.delete(key)
        return
      }
      const record = persister.load(area.workspaceId, area.sessionId)
      if (!record || !record.apps.length) {
        // Nothing stored any more — nothing to stay incomplete about.
        this.canvasHydrationIncomplete.delete(key)
        return
      }
      this.canvasTabsRecordKeys.add(key)
      const deferred: string[] = []
      const restored: BrowserAreaTab[] = []
      for (const app of record.apps) {
        if (area.tabs.some((t) => t.id === browserAreaCanvasTabId(area.sessionId, app.appId))) continue
        let indexPath: string | null = null
        try {
          indexPath = resolver({ sessionId: area.sessionId, workspaceId: area.workspaceId, appId: app.appId })
        } catch {
          deferred.push(app.appId)
          continue
        }
        if (!indexPath) continue // bundle file gone — the intended APPTAB-06 drop
        restored.push(this.restoredCanvasTab(area, app, indexPath))
      }
      if (deferred.length) {
        mainLog.warn(`[browser-area] canvas restore still deferred ${deferred.length} app(s) — session context unresolvable, kept flagged session=${area.sessionId}: ${deferred.join(', ')}`)
      }
      if (restored.length) {
        area.tabs.push(...restored)
        // The live area has an active tab of its own by now; only a null
        // activeTabId takes the first restored tab (r2 review Medium-1's
        // fallback — never yank the user's current view).
        if (!area.activeTabId) area.activeTabId = restored[0]!.id
      }
      if (!deferred.length) {
        // Every stored entry is accounted for (restored, already live, or
        // dropped for good) — lift the flag; persistence resumes.
        this.canvasHydrationIncomplete.delete(key)
        mainLog.info(`[browser-area] canvas hydration completed session=${area.sessionId} restored=${restored.length}`)
      }
      if (restored.length) this.broadcastArea(area)
    } catch (error) {
      mainLog.warn(`[browser-area] canvas hydration retry failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * The window whose renderer hosts an area's UI: the carrier while popped
   * out, otherwise the workspace's main window. Shortcut DISPATCH targets
   * (dialogs, focus) and the nudge broadcasts need it.
   */
  private hostingWindowOf(area: BrowserArea): BrowserWindow | null {
    const carrier = area.popout ? this.carriers.get(this.areaKeyOf(area)) : null
    if (carrier && !carrier.window.isDestroyed()) return carrier.window
    return area.workspaceId ? this.windowManager?.getWindowByWorkspace?.(area.workspaceId) ?? null : null
  }

  private emitNudge(kind: 'find' | 'focusAddress', area: BrowserArea): void {
    const payload = { workspaceId: area.workspaceId, remoteWorkspaceId: area.remoteWorkspaceId, sessionId: area.sessionId }
    try {
      if (kind === 'find') this.findRequestedCallback?.(payload)
      else this.focusAddressCallback?.(payload)
    } catch (error) {
      mainLog.warn(`[browser-area] ${kind} nudge dispatch failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * POO-585 (plan §2.4): the viewer zoom nudge — the SAME broadcast shape as
   * the U7 nudges ({ to: 'all' }, dual-id filter) so the popout carrier's
   * renderer receives it too.
   */
  private emitZoomNudge(action: 'zoomIn' | 'zoomOut' | 'zoomReset', area: BrowserArea): void {
    try {
      this.zoomRequestedCallback?.({ workspaceId: area.workspaceId, remoteWorkspaceId: area.remoteWorkspaceId, sessionId: area.sessionId, action })
    } catch (error) {
      mainLog.warn(`[browser-area] zoom nudge dispatch failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Dispatch one area shortcut to its area (BPM slot → handlers → here).
   * Zoom never reaches this — BPM zooms the page view directly. ⌘W goes
   * through the SAME closeTab path as the strip's × (assistant tabs confirm).
   */
  handleInstanceShortcut(payload: { instanceId: string; workspaceId: string | null; sessionId: string | null; action: BrowserAreaShortcutAction }): void {
    const area = this.findAreaByTabId(payload.instanceId)
    if (!area) {
      mainLog.warn(`[browser-area] shortcut for an unadopted tab — dropped tab=${payload.instanceId} action=${payload.action}`)
      return
    }
    this.dispatchAreaShortcut(area, payload.action)
  }

  /**
   * U7 (Plan decision J): the CANVAS carrier and its `<webview>` guest (or,
   * U6U7 r1, the carrier page itself). Only carriers REGISTERED by
   * canvas-popup-manager participate (the app tabs / payment center guests
   * keep today's behavior — they never reach this path). Zoom applies to the
   * relayed page view (the guest — what the user sees). U6U7 r1 (decision B
   * discipline): the area resolves by the COMPOUND key (workspaceId +
   * sessionId) the wiring derives from the registration — the previous bare
   * session-id lookup could cross workspaces.
   */
  handleCanvasGuestShortcut(target: { workspaceId: string | null; sessionId: string }, action: BrowserAreaShortcutAction, guestWebContents?: { setZoomFactor?: (factor: number) => void; getZoomFactor?: () => number } | null): void {
    const area = this.areas.get(this.areaKey(target.workspaceId ?? null, target.sessionId))
    if (!area) {
      mainLog.warn(`[browser-area] canvas guest shortcut for a session without an area — dropped workspace=${target.workspaceId ?? 'null'} session=${target.sessionId}`)
      return
    }
    if (action === 'zoomIn' || action === 'zoomOut' || action === 'zoomReset') {
      const wc = guestWebContents as unknown as Electron.WebContents | undefined
      if (!wc || wc.isDestroyed?.()) return
      const steps = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]
      const current = typeof wc.getZoomFactor === 'function' ? wc.getZoomFactor() : 1
      let next: number
      if (action === 'zoomReset') next = 1
      else if (action === 'zoomIn') next = steps.find((step) => step > current + 1e-9) ?? steps[steps.length - 1]!
      else next = [...steps].reverse().find((step) => step < current - 1e-9) ?? steps[0]!
      wc.setZoomFactor(next)
      return
    }
    this.dispatchAreaShortcut(area, action)
  }

  private dispatchAreaShortcut(area: BrowserArea, action: BrowserAreaShortcutAction): void {
    const sessionId = area.sessionId
    switch (action) {
      case 'closeTab': {
        const tabId = area.activeTabId
        if (!tabId) return
        void this.closeTabViaShortcut(area, tabId)
        return
      }
      case 'restoreClosedTab':
        try {
          this.restoreClosedTab({ workspaceId: area.workspaceId, sessionId })
        } catch (error) {
          mainLog.warn(`[browser-area] ⌘⇧T restore failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
        }
        return
      case 'find':
        this.emitNudge('find', area)
        return
      case 'focusAddress':
        this.emitNudge('focusAddress', area)
        return
      case 'zoomIn':
      case 'zoomOut':
      case 'zoomReset': {
        // POO-585 (plan §1-③/§2.4): the zoom OWNER is Main, and the branch is
        // by TAB KIND. A `file-html` tab hosting a BUILT-IN VIEWER keeps its
        // page view on a hidden about:blank — setTabZoom would be a no-op on
        // the wrong page — so the shortcut becomes a zoom NUDGE to the viewer
        // host (rendered documents — `polo-file://` URLs — and web tabs keep
        // the existing page-view zoom). `to: 'all'` lets the popout carrier
        // receive it; the dual-id session filter mirrors use-browser-area-sync.
        const activeTab = area.activeTabId ? area.tabs.find((tab) => tab.id === area.activeTabId) : undefined
        if (activeTab?.kind === 'file-html' && !isFileTabRenderedDocument(activeTab.url)) {
          this.emitZoomNudge(action, area)
          return
        }
        // From the CARRIER entry renderer / the canvas guest: zoom the ACTIVE
        // tab's page view (or the guest page — already handled by the caller
        // for canvas guests). Zoom PERSISTENCE is the engine's (a `persist:`
        // partition) — U6U7 r1 removed BPM's parallel per-origin memory.
        if (area.activeTabId) this.bpm.setTabZoom(area.activeTabId, action)
        return
      }
      default:
        return
    }
  }

  /**
   * U6U7 r1 (M3, Spec D4): the shortcut close goes through the SAME closeTab
   * path as the strip's ×. When the ACTIVE tab is a canvas tab, the session's
   * `isProcessing` flag is resolved through the injected seam — the identical
   * gate the × RPC applies — so ⌘W on an AI-active canvas confirms too. Web /
   * file tabs keep the assistant-confirmation rules inside closeTab; a failed
   * resolver degrades to `false` (an idle canvas closes without a dialog).
   */
  private async closeTabViaShortcut(area: BrowserArea, tabId: string): Promise<void> {
    let canvasAiActive = false
    if (area.tabs.find((tab) => tab.id === tabId)?.kind === 'canvas') {
      try {
        canvasAiActive = (await this.canvasAiActiveResolver?.(area.sessionId)) ?? false
      } catch (error) {
        mainLog.warn(`[browser-area] canvasAiActive resolve failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // The confirmation dialog parents to the window that hosts the area
    // (the carrier, else the workspace's main window).
    try {
      await this.closeTab({ workspaceId: area.workspaceId, sessionId: area.sessionId, tabId, hostWindow: this.hostingWindowOf(area), canvasAiActive })
    } catch (error) {
      mainLog.warn(`[browser-area] ⌘W close failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Resolve the (L, sessionId) an area shortcut on a MAIN window targets — only while the renderer reported focus inside the area root. */
  private dispatchHostShortcut(webContentsId: number, action: BrowserAreaShortcutAction): void {
    const L = this.windowManager?.getWorkspaceForWindow?.(webContentsId) ?? null
    if (!L) return
    // The record only vouches that focus sits inside the area root; the
    // TARGET is the workspace's CURRENT conversation (r1 Minor8) — the
    // renderer does not re-report focus on a session switch, so a stale
    // `record.sessionId` could otherwise close ANOTHER conversation's tab.
    const record = this.areaFocusByWorkspace.get(L)
    if (!record?.focused) return
    const targetSession = this.getCurrentSession(L) ?? record.sessionId
    if (!targetSession) return
    const area = this.areas.get(this.areaKey(L, targetSession))
    if (!area) return
    this.dispatchAreaShortcut(area, action)
  }

  /** Attach the main-window shortcut listener (type 'window' webContents of managed MAIN windows only). */
  private attachHostShortcutListener(win: BrowserWindow): void {
    try {
      const wc = win.webContents
      if (!wc || wc.isDestroyed?.()) return
      if (this.hostShortcutHooked.has(wc.id)) return
      this.hostShortcutHooked.add(wc.id)
      wc.on('before-input-event', (event: { preventDefault: () => void }, input: { type?: string; key?: string; meta?: boolean; control?: boolean; shift?: boolean; alt?: boolean }) => {
        const action = matchBrowserAreaShortcut({
          type: input.type ?? '', key: input.key ?? '', control: !!input.control, meta: !!input.meta, shift: !!input.shift, alt: !!input.alt,
        })
        if (!action) return
        // Only managed MAIN windows participate (aux windows have their own
        // listener; unknown renderers keep the default behavior).
        if (this.windowManager?.isManagedMainWindowWebContents?.(wc.id) === false) return
        // Focus gate: outside the area root, ⌘W keeps its DEFAULT meaning
        // (close the window) — the combo passes through untouched.
        const record = this.peekAreaFocusRecord(this.windowManager?.getWorkspaceForWindow?.(wc.id) ?? null)
        if (!record?.focused) return
        event.preventDefault()
        this.dispatchHostShortcut(wc.id, action)
      })
    } catch (error) {
      mainLog.warn(`[browser-area] host shortcut listener attach failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private readonly hostShortcutHooked = new Set<number>()

  /** Read seam over the per-workspace focus record (U7 host shortcut gate). */
  private peekAreaFocusRecord(workspaceId: string | null): { focused: boolean; sessionId: string | null } | null {
    return this.areaFocusByWorkspace.get(workspaceId ?? '') ?? null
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
      // U6 r1 (review Minor): during an APP quit (app.quit() — e.g. the update
      // flow) the windows close through this same `close` event; preventing
      // the default here CANCELS the quit and leaves the app running with no
      // windows on macOS. Quit-time closes fall through untouched (the
      // carrier is going away with the app anyway; no window-state pollution —
      // getWindowStates filters aux). The existing WindowManager quit flag is
      // reused — no second `app.isQuitting` state.
      if (this.windowManager?.isAppQuitting?.() === true) return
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
    // so the right pane re-embeds instead of staying folded forever. Capture
    // the ids FIRST — at `closed` the window (and its webContents) is gone.
    const carrierWcId = win.webContents.id
    const onClosed = (): void => {
      if (this.carriers.get(key) !== carrier) return
      this.carriers.delete(key)
      this.windowManager?.unregisterAuxWindow?.(carrierWcId)
      if (area.popout && area.popout.windowId === carrierWcId) {
        area.popout = null
        this.broadcastArea(area)
      }
    }
    on('closed', onClosed)

    // The carrier title is MAIN-owned (Spec D6: 「当前标签页标题 — Polo」, kept
    // in step by syncCarrierTitle on every area broadcast). The entry page's
    // own <title> would otherwise win: Electron syncs it into the native
    // window on load, and on this engine the `page-title-updated`
    // preventDefault alone does not hold (measured: the event fires, is
    // prevented, and the title still flips). Re-assert Main's title after the
    // load settles and on every later title event.
    try {
      win.webContents.on('page-title-updated', (event: { preventDefault: () => void }) => {
        event.preventDefault()
        this.syncCarrierTitle(area)
      })
    } catch { /* destroyed mid-setup */ }

    this.carriers.set(key, carrier)
    this.windowManager?.registerAuxWindow?.(win, workspaceId, { ownerWindow: owner, areaPopout: true })

    // U7 (decision J): the carrier's own webContents is an area shortcut
    // source — inside the standalone window EVERYTHING counts as 「焦点在区域」
    // (⌘W closes the ACTIVE tab, never the window). Menu accelerators that
    // belong to the main window (⌘N / ⌘, / ⌘/ / ⌘⇧N …) are FORWARDED to the
    // owner — the carrier never answers them itself (decision G).
    try {
      win.webContents.on('before-input-event', (event: { preventDefault: () => void }, input: { type?: string; key?: string; meta?: boolean; control?: boolean; shift?: boolean; alt?: boolean }) => {
        const normalized = {
          type: input.type ?? '', key: input.key ?? '', control: !!input.control, meta: !!input.meta, shift: !!input.shift, alt: !!input.alt,
        }
        const action = matchBrowserAreaShortcut(normalized)
        if (action) {
          event.preventDefault()
          this.dispatchAreaShortcut(area, action)
          return
        }
        const menuAction = matchWebviewMenuShortcut(normalized)
        if (menuAction) {
          event.preventDefault()
          try {
            this.menuShortcutForwarder?.(menuAction)
          } catch (error) {
            mainLog.warn(`[browser-area] menu shortcut forward failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      })
    } catch { /* destroyed mid-setup */ }

    const query = new URLSearchParams({ sessionId: area.sessionId, ...(workspaceId ? { workspaceId } : {}) })
    const load = VITE_DEV_SERVER_URL
      ? win.webContents.loadURL(`${VITE_DEV_SERVER_URL}/browser-area.html?${query}`)
      : win.webContents.loadFile(join(__dirname, 'renderer/browser-area.html'), { search: query.toString() })
    // Re-assert Main's title once the entry document settled (its <title> is
    // applied by the engine on load — after that, Main's title wins again).
    void load.then(() => {
      if (this.carriers.get(key) === carrier) this.syncCarrierTitle(area)
    }).catch(() => {})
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
   * Tear the carrier down: detach the CANVAS carrier view first (r1 review
   * M4-b — a view still attached would die WITH the window and the generation
   * in flight would be lost; the seam keeps it alive for the pane / the next
   * carrier), park every tab OFF the window (same engine fact for web views),
   * drop the registration, clear `popout`, broadcast (the right pane
   * re-embeds from the mirror), then destroy the window. The `close`
   * intercept never fires for `destroy()`.
   */
  private teardownCarrier(area: BrowserArea): void {
    const key = this.areaKeyOf(area)
    const carrier = this.carriers.get(key)
    if (!carrier) return
    this.carriers.delete(key)
    try { this.canvasPopupManager?.carrierWentAway?.(area.sessionId) } catch (error) {
      mainLog.warn(`[browser-area] canvas detach during carrier teardown failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    // Canvas tabs skip parking (F4) — no BPM instance exists for them; the
    // canvas carrier view was detached via carrierWentAway above.
    for (const tab of area.tabs) {
      if (tab.kind !== 'canvas') this.parkTabQuietly(tab.id)
    }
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
   * `onSessionDestroyed(L, s)` (compound halves from BPM) — the BPM-bound
   * entry; see {@link destroyForSession} for the teardown body. The emptied
   * area is deleted by it (U6: its carrier window dies with it, via
   * `deleteArea` → `teardownCarrier`); the REMOVED forwards handle the rest.
   */
  private handleSessionDestroyed(workspaceId: string | null, sessionId: string): void {
    this.destroyForSession(workspaceId, sessionId)
  }

  /**
   * Session teardown (U5 r1, review M1): destroy the area's remaining tabs,
   * then the session's canvas popout (`canvasPopupManager.destroy` — a no-op
   * without a canvas; from U6 also its independent window). An emptied area is
   * deleted — by the REMOVED forwards of the destroyed web tabs, or directly
   * here when only canvas tabs remained.
   *
   * CANVAS TABS have no BPM instance, so BPM's destroy loop cannot retire them
   * and BPM's `onSessionDestroyed` callback only fires for areas that held BPM
   * instances — a canvas-ONLY area never reached the old
   * `handleSessionDestroyed` at all (the U2 seam comment promised "U5 fills
   * the real flow"). Two entries share this body:
   *
   * - the BPM callback (`attach`): fires when the session had bound area tabs;
   * - {@link destroyForSession}: SessionManager's direct call on session
   *   delete (wired in `main/index.ts`), which covers the canvas-only area.
   *
   * The body is IDEMPOTENT — an already-torn-down area is a no-op — so both
   * entries can run for the same session (production calls the direct entry
   * after the BPM chain).
   */
  destroyForSession(workspaceId: string | null, sessionId: string): void {
    const bare = bareSessionId(sessionId) ?? sessionId
    const { local } = this.resolveAreaIds(workspaceId)
    const area = this.areas.get(this.areaKey(local, bare))
    if (!area) return
    // POO-341: the session is gone — its persisted canvas tabs are stale.
    // Skipped during an app quit (the restart restore wants them; the quit
    // teardown may tear sessions down as a side effect). This forget runs
    // BEFORE the tabs come off and unconditionally in the hydration-incomplete
    // case: a DELETED session's records are stale no matter what the resolver
    // could do (it bypasses {@link persistCanvasTabs}'s suppression on
    // purpose); the tail deleteArea forget stays suppressed for it.
    // r2 (review Nit-1): only for a KNOWN record — `forget` starts with a
    // synchronous config read, and a session whose area never had canvas tabs
    // (and has no stored record) must not pay it.
    const key = this.areaKeyOf(area)
    if (this.windowManager?.isAppQuitting?.() !== true && this.canvasTabsRecordKeys.has(key)) {
      try {
        this.canvasTabsPersister?.forget(area.workspaceId, area.sessionId)
      } catch (error) {
        mainLog.warn(`[browser-area] canvas tabs forget failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.canvasHydrationIncomplete.delete(key)
    this.canvasTabsRecordKeys.delete(key)
    // Canvas tabs first: no BPM instance sits behind them, so
    // `removeTabFromArea` is the only retirement they get (their carrier dies
    // with the `canvasPopupManager.destroy` below). Web tabs are destroyed
    // through BPM; the per-instance REMOVED forwards shrink (possibly delete)
    // the area along the way.
    for (const tab of [...area.tabs]) {
      if (tab.kind !== 'canvas') continue
      try {
        this.removeTabFromArea(area, tab.id)
      } catch (error) {
        mainLog.warn(`[browser-area] session teardown remove failed tab=${tab.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    for (const tab of [...area.tabs]) {
      try {
        this.bpm.destroyAreaTab(tab.id)
      } catch (error) {
        mainLog.warn(`[browser-area] session teardown destroy failed tab=${tab.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // U5: canvas popouts die with the session (no-op without a canvas).
    try {
      this.canvasPopupManager?.destroy(bare)
    } catch (error) {
      mainLog.warn(`[browser-area] canvas teardown failed session=${bare}: ${error instanceof Error ? error.message : String(error)}`)
    }
    // U6: the carrier dies with the emptied area (deleteArea → teardownCarrier).
    // Re-fetch by key: the REMOVED forwards above may already have deleted it.
    const remaining = this.areas.get(this.areaKeyOf(area))
    if (remaining && remaining.tabs.length === 0) this.deleteArea(remaining)
  }

  /**
   * `onAllDestroyed` (logout): clear every area. Instances were already
   * destroyed by BPM. POO-341: the incomplete-hydration suppression is lifted
   * FIRST so every record is forgotten — including the flagged areas'
   * (accepted logout semantics — records of live areas die with the account
   * context; an unopened conversation's record was never in an area and keeps
   * whatever the session teardown left). r2: the same-run restore-retry cap
   * ({@link canvasHydrationDeferredOnce}) resets with the account context.
   */
  private handleAllDestroyed(): void {
    this.canvasHydrationIncomplete.clear()
    this.canvasHydrationDeferredOnce.clear()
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
      // POO-341: the FIRST creation of this session's area restores its
      // persisted canvas tabs (active tab + collapsed state ride along). An
      // EXISTING area is never re-hydrated — its live tabs win. New areas for
      // this session only come from a real open flow or
      // {@link hydrateAreaForSession} (the SET_ACTIVE_SESSION restore, r1);
      // both hydrate right here, and a hydration that restored nothing
      // dismantles the shell again (see hydrateAreaForSession) — same-run
      // create-path retries are then capped (r2 Medium-2).
      this.hydrateCanvasTabs(area)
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
    // POO-341: the area's persisted canvas tabs die with it — EXCEPT during
    // an app quit: BPM's destroyAll fires the REMOVED forwards through here,
    // and wiping the records then would defeat the whole restart restore
    // (APPTAB-05). The quit flag is set before any teardown in before-quit.
    // r1: also kept while the area's hydration is incomplete — the tabs on
    // disk were never shown, so deleting them here would turn a transient
    // resolver failure into a permanent loss (logout clears the incomplete
    // set first and forgets everything, per the accepted record semantics).
    // r2 (review Nit-1): only for a KNOWN record — `forget` starts with a
    // synchronous config read, and an area without canvas tabs (and without a
    // stored record) must not pay it.
    const hydrationIncomplete = this.canvasHydrationIncomplete.has(key)
    if (this.windowManager?.isAppQuitting?.() !== true && !hydrationIncomplete && this.canvasTabsRecordKeys.has(key)) {
      try {
        this.canvasTabsPersister?.forget(area.workspaceId, area.sessionId)
      } catch (error) {
        mainLog.warn(`[browser-area] canvas tabs forget failed session=${area.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.canvasHydrationIncomplete.delete(key)
    this.canvasTabsRecordKeys.delete(key)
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
    // POO-304 (U5 集成验证发现): a FILE tab's BPM STATE_CHANGED fires DURING
    // createFileTabInArea — this adopt runs BEFORE that method writes
    // `path`/`sizeBytes` onto the tab, and the broadcast below then showed a
    // mirror tab with NO size snapshot. The renderer's render gates (100 MB
    // too-large face, the xlsx 25 MiB text-version shortcut) all key on
    // `sizeBytes`, so a huge file flashed the office preview for one frame
    // (and started reading it) before the second broadcast tore it down.
    // Adopting a LOCAL viewer tab stat's its file right here so the FIRST
    // broadcast already carries the same snapshot createFileTabInArea would
    // write (web / canvas / polo-file addresses stay untouched).
    const adoptedUrl = info.url
    const localAbsolutePath = typeof adoptedUrl === 'string' && adoptedUrl.startsWith('/')
      ? adoptedUrl
      : undefined
    area.tabs.push({
      id: info.id,
      kind: info.kind ?? 'web',
      role: info.role === 'agent' ? 'agent' : 'user',
      title: info.title,
      url: info.url,
      ...(localAbsolutePath !== undefined ? { path: localAbsolutePath, sizeBytes: fileSizeOrUndefined(localAbsolutePath) } : {}),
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
    // Canvas tabs (U5) have no backing BPM instance — the marker sync is
    // meaningless for them and activateAreaTab would only log a warning.
    const tab = area.tabs.find((t) => t.id === tabId)
    if (tab?.kind === 'canvas') return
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
        ...(tab.kind === 'canvas' && tab.app ? { app: { ...tab.app } } : {}),
        ...(tab.file ? { file: tab.file } : {}),
        ...(tab.sizeBytes !== undefined ? { sizeBytes: tab.sizeBytes } : {}),
      })),
      activeTabId: area.activeTabId,
      collapsed: area.collapsed,
      recentlyClosed: area.recentlyClosed.map((entry) => ({ ...entry })),
      popout: area.popout,
      ...(area.revealRequest ? { revealRequest: area.revealRequest } : {}),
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
    // POO-341 r1 (review Medium-4): the ONE persistence point. Every real
    // area change snapshots the canvas tabs (current order / active tab /
    // collapsed) here; the dedup gate above keeps no-op repeats from writing.
    // An identical payload implies an identical snapshot, so skipping the
    // persist never loses state.
    this.persistCanvasTabs(area)
    this.areaChangedCallback(info)
    // POO-304 U2 (review P1-2): the reveal request is ONE-SHOT — once it has
    // ridden a broadcast it leaves the area AND the lastBroadcast snapshot, so
    // a later unrelated broadcast cannot replay it after a renderer forgot it
    // consumed the nonce (ChatPage unmount). The renderer hook's nonce dedup
    // stays as the in-session backstop.
    if (area.revealRequest) {
      delete area.revealRequest
      this.lastBroadcast.set(key, JSON.stringify(this.toInfo(area)))
    }
  }
}
