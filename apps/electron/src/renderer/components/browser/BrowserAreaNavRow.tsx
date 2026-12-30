/**
 * POO-265 U4a — Spec D1 row 2: the browser area's navigation row.
 *
 * back / forward / reload (loading ⇒ stop) · address bar · 「select web
 * element」 (web tabs only), composed from the shared `BrowserControls`
 * (@polo-ai/ui) so the POO-267 `navigationHint` overlay and the
 * scheme-completion contract are reused, not reimplemented:
 * scheme-carrying input goes out verbatim, bare input gets `https://`, a
 * rejection by the protocol allowlist (`[BROWSER_NAVIGATE_BLOCKED]`) shows
 * the `browserPane.navigate.schemeBlocked` hint ON the address bar and
 * restores the current address, and a successful navigation backfills the
 * RPC's FINAL url into the draft (U4a r1 m2).
 *
 * Address bar per tab kind (Spec D1): web = editable (⌘L focuses via the
 * `focusAddress` handle, U7); local file = the DECODED absolute path,
 * read-only, with the copy button and the 「⋯」 menu (U8b — open with the
 * default app / show in the file manager / view source for rendered
 * documents; exactly ONE ⋯ per file tab, U4a review m12) parked at the ROW
 * END after the address box (POO-323: same `HeaderIconButton` h-7 w-6
 * geometry, gap and px-1.5 right inset as the tab strip's row-end icons, so
 * the two rows' last icons share one right edge); an app tab (U5) = 「app ·
 * vN」 read-only plus a ⋯ menu with the POO-341 four items — refresh, save
 * to the device, save to the space, back to the conversation (Spec Q4).
 *
 * POO-304 (D4) sub-states, aligned with the final 定案图 (U2 review P2-UI):
 * project files show 「项目文件 · vN」 (never the cache path; copy appears
 * once the local copy is bound), fact entries show a BORDERLESS empty row
 * with only the 「⋯」 at the far end (定案 final-q6-a), and missing /
 * recovered / source-only tabs show the clicked path — a missing tab KEEPS
 * the copy button and the 「⋯」 (定案 final-q4-a). POO-304 (D11) the ⋯
 * menu recomposes per sub-state (「在文件页中显示」 / 「在事实页打开」 /
 * 「复制路径」) and the FP-22 fix lets a real mouse click open it (the
 * trigger no longer stopPropagation()s — SimpleDropdown's wrapper owns the
 * toggle).
 *
 * Element picking (Spec D1 / U4a r1 M2; POO-368 rule 01): the row-end entry
 * is a PURE icon button in the HeaderIconButton geometry (h-7 w-6 +
 * rounded-sm) — the text label moved into the tooltip/aria (idle =
 * 「选择网页元素」). With `onPickElement` the caller owns the toggle; the
 * DEFAULT path mirrors the RightSidebarPane precedent — arm via
 * `browserPane.setElementPicking(tab.id, true, { targetSessionId })` and the
 * `activeElementPickingAtom` (again on the button disarms), with the area's
 * conversation as the pick target. While armed the button keeps the primary
 * tint and its tooltip switches to the picking-active prompt
 * (`browserPane.sidebar.pickingActive`); the aria-label stays the idle
 * 「选择网页元素」 — the accessible name is constant, the armed state rides
 * aria-pressed (U1 review P1-1).
 *
 * Spec D8 graying (U4a r1 M3 semantics): `agentControlActive` means "the
 * assistant is operating ON THIS TAB" (callers pass the role-checked
 * `agentControlOperating` result) — then the address bar, the navigation keys
 * and 「select web element」 are disabled (no IPC can fire) and the row
 * renders `aria-disabled` with pointer-events off. User tabs are never
 * grayed.
 *
 * POO-585 (plan §2.2 / §1-⑩ / §1-⑫) — the FILE tab's second row is now:
 * [来源灰字 flex-1 truncate] [控件出口 ViewerChromeOutlet] [⋯]. The bordered
 * address box and the standalone copy button are GONE (the path copy lives in
 * the ⋯ menu and the tab's context menu); the source label carries the
 * sub-state face — project = 「项目资料库 · vN」, local / missing / recovered
 * = the clicked path's folder NAME (dual separators), entry / unbound =
 * empty. The label is the ladder's FIRST yield (review P1-2, rule 7): the
 * row reads the HOST's published layout through the registry prop (it sits
 * OUTSIDE the ViewerChromeProvider, so the context hook would be null here)
 * and unmounts the span when `showSource` goes false — outlet + ⋯ stay. The
 * ⋯ menu renders the pure module's GROUPED order (① open/OS →
 * ② project/entry → ③ history/source) with separators between groups, and
 * appends the viewers' published menu actions (the viewer chrome registry)
 * at the end of the LAST group. While the file's history-versions panel is
 * open the outlet hides (source label + ⋯ stay) — the panel covers the very
 * viewer those controls act on. Canvas / web rows are UNCHANGED (plan §0).
 */

import { Fragment, forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue, useStore } from 'jotai'
import { toast } from 'sonner'
import { BrowserControls, SimpleDropdown, SimpleDropdownItem, ViewerChromeOutlet, usePlatform, type ViewerChromeLayout, type ViewerChromeMenuAction, type ViewerChromeRegistry } from '@polo-ai/ui'
import { Bookmark, Code, Copy, ExternalLink, Files, FolderOpen, Globe, History, Loader2, MessageSquare, MoreHorizontal, MousePointerClick, Pin, RotateCw, Upload } from 'lucide-react'
import { hasUrlScheme, parseBrowserNavigationBlocked } from '../../../shared/browser-navigation'
import { activeElementPickingAtom } from '@/atoms/sidebar-browser'
import { fileTabHistoryPanelAtomFamily, fileTabSourceModeAtomFamily } from '@/atoms/file-tab'
import { getFileManagerName } from '@/lib/platform'
import { HeaderIconButton } from '@/components/ui/HeaderIconButton'
import { getSaveToProjectBridge } from '@/components/project-context/useProjectFileUpload'
import { cn } from '@/lib/utils'
import type { BrowserAreaTabInfo } from '../../../shared/types'
import { fileTabActionMenuItems, fileTabPathFromUrl, fileTabRevealRef, groupFileTabMenuItems, isFileTabUnboundReference, type FileTabMenuItem, type FileTabMenuItemId } from './file-tab-menu-items'
import { BROWSER_AREA_ROW_BASE_CLASSNAME, BROWSER_AREA_TRAILING_ICON_CLASSNAME, fileTabSourceLabel } from './browser-area-row-geometry'

/** POO-304 (D11): per-item icons for the recomposed 「⋯」 menu. */
const MENU_ITEM_ICONS: Record<FileTabMenuItemId, typeof Code> = {
  'upload-to-project-files': Upload,
  'open-default-app': ExternalLink,
  'reveal-in-folder': FolderOpen,
  'view-source': Code,
  'open-in-system-browser': ExternalLink,
  'show-in-files-page': Files,
  'show-in-facts-page': Bookmark,
  'copy-path': Copy,
  'history-versions': History,
}

/** Stable no-ops so useSyncExternalStore stays legal while no bridge is live. */
const noopBridgeSubscribe = () => () => {}
const noopBridgeVersion = () => 0
/** The registry-less menu's published-actions snapshot (stable identity — never a fresh array per read). */
const NO_PUBLISHED_ACTIONS: readonly ViewerChromeMenuAction[] = []
/**
 * The registry-less chrome layout (stable identity — never a fresh object per
 * read): every form at its full shape, 来源灰字 included (P1-2 review fix —
 * the nav row sits OUTSIDE the ViewerChromeProvider, so the ladder's
 * showSource arrives through the REGISTRY, not the context hook).
 */
const NO_REGISTRY_CHROME_LAYOUT: ViewerChromeLayout = {
  showSource: true,
  showToggles: true,
  showPageTotal: true,
  zoomForm: 'full',
  markerForm: 'full',
  editToggleForm: 'full',
  showSaveStatus: true,
  syncChipCompact: false,
}

/** POO-585 (plan §1-⑩): the group divider — ZoomControl's hairline, as a real separator. */
function MenuGroupSeparator() {
  return <div role="separator" className="my-1 h-px bg-foreground/5" />
}

export type BrowserAreaNavRowHost = 'sidebar' | 'popout'

/**
 * POO-304 (D4) — the read-only address per file sub-state: project files show
 * 「项目文件 · vN」 (version unknown → 「项目文件」; the cache path is NEVER
 * shown), every other file tab shows the decoded path (missing / recovered /
 * source-only tabs show the CLICKED path — grey, truncated).
 */
function addressTextFor(tab: BrowserAreaTabInfo, t: (key: string, options?: Record<string, unknown>) => string): string {
  if (tab.kind === 'canvas') return tab.title
  if (tab.file?.state === 'project') {
    const version = tab.file.version
    return version != null
      ? t('browserArea.file.projectAddress', { version })
      : t('browserArea.file.projectAddressNoVersion')
  }
  return fileTabPathFromUrl(tab.url)
}

/**
 * The address text's hover title — the real path when one exists, otherwise
 * nothing (never a `polo-ref://` marker). POO-304 U2 (review P3 / Q1-A): a
 * BOUND project tab's `url` is the CACHE path — never exposed on hover; the
 * address text 「项目文件 · vN」 already says everything there is to say.
 */
function addressTitleFor(tab: BrowserAreaTabInfo): string | undefined {
  if (tab.kind === 'canvas') return tab.title
  if (tab.file?.state === 'project' || tab.file?.state === 'entry') return undefined
  if (isFileTabUnboundReference(tab.url)) return undefined
  return fileTabPathFromUrl(tab.url)
}

export interface BrowserAreaNavRowProps {
  /** The ACTIVE tab (U2 mirror `activeTabId`); `null` renders the empty row. */
  tab: BrowserAreaTabInfo | null
  /** The conversation the area belongs to — the default pick target. */
  sessionId?: string
  /**
   * POO-585 (plan §1-①/②): the area's viewer chrome registry — the file row
   * renders the controls outlet from it and reads the viewers' published menu
   * actions into the ⋯ menu. Absent (no tabbed-host contract) → the file row
   * renders without an outlet and the ⋯ keeps the static items only.
   */
  viewerChrome?: ViewerChromeRegistry | null
  loading?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
  /** Spec D8: the assistant is operating on THIS tab — gray the row. User tabs stay live. */
  agentControlActive?: boolean
  /** Which host renders the row — the sidebar pane or the U6 standalone window. */
  host?: BrowserAreaNavRowHost
  /** Picking is armed (toggled by callers; the button reflects it via aria-pressed). */
  elementPicking?: boolean
  /** Default: `browserPane.goBack(tab.id)`. */
  onGoBack?: (tab: BrowserAreaTabInfo) => void
  /** Default: `browserPane.goForward(tab.id)`. */
  onGoForward?: (tab: BrowserAreaTabInfo) => void
  /** Default: `browserPane.reload(tab.id)`. */
  onReload?: (tab: BrowserAreaTabInfo) => void
  /** Default: `browserPane.stop(tab.id)`. */
  onStopLoading?: (tab: BrowserAreaTabInfo) => void
  /**
   * Default: scheme-completed `browserPane.navigate(tab.id, url)` with the
   * POO-267 blocked hint + current-address restore on `[BROWSER_NAVIGATE_BLOCKED]`.
   */
  onNavigate?: (tab: BrowserAreaTabInfo, url: string) => Promise<void> | void
  /**
   * Default: toggle element picking on this tab — arms
   * `activeElementPickingAtom` and calls `browserPane.setElementPicking(tab.id,
   * true, { targetSessionId: sessionId })`; clicking again disarms.
   */
  onPickElement?: (tab: BrowserAreaTabInfo) => void
  /** POO-341 menu 「保存到本机」: the save-to-device audit+install flow. */
  onPinCanvas?: (tab: BrowserAreaTabInfo) => void
  /** POO-341 menu 「刷新」: reload this app's carrier page (guest to initial state). */
  onRefreshCanvas?: (tab: BrowserAreaTabInfo) => void
  /** POO-341 menu 「保存到空间」: the save-into-my-apps flow (`craft:publish-genui-app`). */
  onSaveCanvasToSpace?: (tab: BrowserAreaTabInfo) => void
  /** POO-341 menu 「回到对话中显示」: close THIS app tab (same path as the ✕ button). */
  onBackToChat?: (tab: BrowserAreaTabInfo) => void
}

/** U7's ⌘L focuses the address bar through this handle. */
export interface BrowserAreaNavRowHandle {
  focusAddress: () => void
}

export const BrowserAreaNavRow = forwardRef<BrowserAreaNavRowHandle, BrowserAreaNavRowProps>(
  function BrowserAreaNavRow({
    tab,
    sessionId,
    viewerChrome,
    loading = false,
    canGoBack = false,
    canGoForward = false,
    agentControlActive = false,
    host = 'sidebar',
    elementPicking = false,
    onGoBack,
    onGoForward,
    onReload,
    onStopLoading,
    onNavigate,
    onPickElement,
    onPinCanvas,
    onRefreshCanvas,
    onSaveCanvasToSpace,
    onBackToChat,
  }, ref) {
    const { t } = useTranslation()
    // The ambient jotai store (the <JotaiProvider> context store) — the
    // default pick path records the armed picker there (RightSidebarPane
    // precedent, POO-135 r3).
    const store = useStore()
    const wrapperRef = useRef<HTMLDivElement>(null)
    // Draft mirrors the active tab's URL; the failure path restores from the
    // live tab ref, not a stale callback closure (RightSidebarPane precedent).
    const [urlDraft, setUrlDraft] = useState(tab?.url ?? '')
    const [navigationHint, setNavigationHint] = useState<string | null>(null)
    const navigatingRef = useRef(false)
    const tabUrlRef = useRef(tab?.url ?? '')
    const tabIdRef = useRef(tab?.id ?? '')
    const isWeb = tab?.kind === 'web'
    // POO-585 (plan §1-⑫): while the file's history-versions panel is open
    // the row keeps the source label and the ⋯ but hides the controls outlet
    // — the panel covers the very viewer those controls act on. (The atom
    // family key is only meaningful for file tabs; the '' fallback atom is
    // never written anywhere.)
    const historyPanelAtom = useMemo(
      () => fileTabHistoryPanelAtomFamily(tab?.kind === 'file-html' ? tab.id : ''),
      [tab?.kind, tab?.id],
    )
    const historyPanelOpen = useAtomValue(historyPanelAtom)
    // P1-2 review fix: the nav row sits OUTSIDE the ViewerChromeProvider (the
    // provider wraps the content slot, not the rows), so `useViewerChromeLayout()`
    // would read a null context here. The HOST's layout ladder arrives through
    // the registry prop instead — the same reactive read `FileTabMenu` uses for
    // the published menu actions. The 来源灰字 yields FIRST (rule 7): when the
    // ladder says the row's leftover dropped below the source floor, the label
    // unmounts and the row keeps outlet + ⋯. No registry → full layout (label
    // always shows, the legacy row is unchanged).
    const chromeLayout = useSyncExternalStore(
      viewerChrome ? viewerChrome.subscribe : noopBridgeSubscribe,
      viewerChrome ? viewerChrome.getLayout : () => NO_REGISTRY_CHROME_LAYOUT,
      () => NO_REGISTRY_CHROME_LAYOUT,
    )

    useEffect(() => {
      tabUrlRef.current = tab?.url ?? ''
      tabIdRef.current = tab?.id ?? ''
      if (!navigatingRef.current) setUrlDraft(tab?.url ?? '')
      // A tab switch clears a stale hint along with the draft.
      setNavigationHint(null)
    }, [tab?.id, tab?.url])

    useImperativeHandle(ref, () => ({
      focusAddress: () => {
        const input = wrapperRef.current?.querySelector<HTMLInputElement>('input')
        input?.focus()
      },
    }), [])

    const guard = useCallback((action: () => void) => {
      if (agentControlActive) return
      action()
    }, [agentControlActive])

    const goBack = useCallback(() => guard(() => {
      if (!tab) return
      if (onGoBack) { onGoBack(tab); return }
      void window.electronAPI?.browserPane?.goBack?.(tab.id).catch(() => {})
    }), [tab, onGoBack, guard])

    const goForward = useCallback(() => guard(() => {
      if (!tab) return
      if (onGoForward) { onGoForward(tab); return }
      void window.electronAPI?.browserPane?.goForward?.(tab.id).catch(() => {})
    }), [tab, onGoForward, guard])

    const reload = useCallback(() => guard(() => {
      if (!tab) return
      if (onReload) { onReload(tab); return }
      void window.electronAPI?.browserPane?.reload?.(tab.id).catch(() => {})
    }), [tab, onReload, guard])

    const stopLoading = useCallback(() => guard(() => {
      if (!tab) return
      if (onStopLoading) { onStopLoading(tab); return }
      void window.electronAPI?.browserPane?.stop?.(tab.id).catch(() => {})
    }), [tab, onStopLoading, guard])

    const submitNavigate = useCallback(async (raw: string) => {
      if (!tab || agentControlActive) return
      const trimmed = raw.trim()
      if (!trimmed) return
      // POO-267: scheme-carrying input (file:///…) must reach the allowlist
      // verbatim — wrapping it in https:// would turn a precise block message
      // into a generic navigation failure.
      const url = hasUrlScheme(trimmed) ? trimmed : `https://${trimmed}`
      navigatingRef.current = true
      const requestedTabId = tab.id
      try {
        if (onNavigate) {
          await onNavigate(tab, url)
        } else {
          // The RPC returns the FINAL url — `localhost:3000` goes out verbatim
          // (scheme-shaped) and comes back resolved (RightSidebarPane m2).
          const result = await window.electronAPI?.browserPane?.navigate?.(tab.id, url)
          // A tab switch while in flight must not backfill the old tab's url.
          if (tabIdRef.current === requestedTabId) setUrlDraft(result?.url ?? url)
        }
        setNavigationHint(null)
      } catch (error) {
        const blocked = parseBrowserNavigationBlocked(error instanceof Error ? error.message : String(error))
        if (blocked) {
          // Visible hint ON the address bar (BrowserControls navigationHint)
          // + restore the current address.
          setNavigationHint(t('browserPane.navigate.schemeBlocked', { protocol: blocked.protocol }))
          setUrlDraft(tabUrlRef.current ?? '')
        } else {
          toast.error(t('toast.failedToNavigateBrowser'))
        }
      } finally {
        navigatingRef.current = false
      }
    }, [tab, agentControlActive, onNavigate, t])

    // Reactive read: the default arm path writes the atom itself, so the
    // button reflects the armed picker without waiting for a caller prop.
    const armedPicker = useAtomValue(activeElementPickingAtom)
    const armedHere = elementPicking || (tab != null && armedPicker?.instanceId === tab.id)
    // POO-368 rule 01 (U1 review P1-1): the ACCESSIBLE NAME stays the idle
    // 「选择网页元素」 in both states (a constant name — the armed state is
    // already exposed through aria-pressed); only the hover tooltip switches
    // to the cancel prompt.
    const pickLabel = t(armedHere ? 'browserPane.sidebar.pickingActive' : 'browserPane.sidebar.pickElement')

    const pickElement = useCallback(() => guard(() => {
      if (!tab) return
      if (onPickElement) { onPickElement(tab); return }
      // Default path — the RightSidebarPane togglePicking shape: arm with the
      // area's conversation as the pick target; clicking again disarms.
      const api = window.electronAPI?.browserPane
      if (!api?.setElementPicking) return
      const armed = store.get(activeElementPickingAtom)
      if (armed?.instanceId === tab.id) {
        store.set(activeElementPickingAtom, null)
        void api.setElementPicking(tab.id, false).catch(() => {
          // Main clears its own armed state on failure; nothing to toast.
        })
        return
      }
      store.set(activeElementPickingAtom, {
        instanceId: tab.id,
        // Main falls back to the instance's ownerSessionId when omitted.
        targetSessionId: sessionId ?? '',
        originSessionId: sessionId ?? '',
      })
      void api.setElementPicking(tab.id, true, sessionId ? { targetSessionId: sessionId } : undefined).catch(() => {
        store.set(activeElementPickingAtom, null)
        toast.error(t('browserPane.elementPicker.startFailed'))
      })
    }), [tab, onPickElement, guard, store, sessionId, t])

    // The ⋯ menu adapters: SimpleDropdownItem invokes onClick with the MOUSE
    // EVENT, while the app handlers take the TAB. Each wrapper exists (and is
    // passed to CanvasMenu) only when its caller wired the prop — undefined
    // props leave that menu item out of the DOM (CanvasMenu), so a host that
    // cannot serve an action never offers a dead entry.
    const pinCanvas = useCallback((_e?: unknown) => {
      if (!tab || !onPinCanvas) return
      onPinCanvas(tab)
    }, [tab, onPinCanvas])

    const refreshCanvas = useCallback((_e?: unknown) => {
      if (!tab || !onRefreshCanvas) return
      onRefreshCanvas(tab)
    }, [tab, onRefreshCanvas])

    const saveCanvasToSpace = useCallback((_e?: unknown) => {
      if (!tab || !onSaveCanvasToSpace) return
      onSaveCanvasToSpace(tab)
    }, [tab, onSaveCanvasToSpace])

    const backToChat = useCallback((_e?: unknown) => {
      if (!tab || !onBackToChat) return
      onBackToChat(tab)
    }, [tab, onBackToChat])

    return (
      <div
        ref={wrapperRef}
        data-testid="browser-area-nav-row"
        data-host={host}
        data-agent-locked={agentControlActive || undefined}
        aria-disabled={agentControlActive || undefined}
        className={cn(
          BROWSER_AREA_ROW_BASE_CLASSNAME,
          'border-b border-border bg-background/80',
          agentControlActive && 'pointer-events-none opacity-60',
        )}
      >
        {tab && isWeb ? (
          <BrowserControls
            url={urlDraft}
            loading={loading}
            canGoBack={canGoBack && !agentControlActive}
            canGoForward={canGoForward && !agentControlActive}
            onNavigate={(url) => { void submitNavigate(url) }}
            onUrlChange={setUrlDraft}
            onGoBack={goBack}
            onGoForward={goForward}
            onReload={reload}
            onStop={stopLoading}
            showProgressBar={false}
            navigationHint={navigationHint}
            className="h-auto min-w-0 flex-1 border-0 bg-transparent px-0 py-0"
            urlBarClassName="min-w-0"
            trailingContent={
              // POO-368 rule 01 (Q1): the entry is a PURE icon button in the
              // row-end HeaderIconButton geometry (h-7 w-6 + rounded-sm —
              // the same box as the tab strip's row-end icons, one right
              // edge); the armed state keeps the primary tint and the tooltip
              // switches to the picking-active prompt (the previously unused
              // `browserPane.sidebar.pickingActive`) while the aria-label
              // stays the idle pick prompt (U1 review P1-1: a constant
              // accessible name — the armed state rides aria-pressed).
              <HeaderIconButton
                icon={<MousePointerClick className="size-3.5" aria-hidden="true" />}
                tooltip={pickLabel}
                aria-label={t('browserPane.sidebar.pickElement')}
                aria-pressed={armedHere}
                disabled={agentControlActive}
                onClick={pickElement}
                data-testid="browser-area-pick-element"
                className={cn(
                  BROWSER_AREA_TRAILING_ICON_CLASSNAME,
                  armedHere && 'bg-primary/10 text-primary',
                )}
              />
            }
          />
        ) : tab && tab.kind === 'file-html' ? (
          // POO-585 (plan §2.2) — the file row: [来源灰字 flex-1] [控件出口]
          // [⋯]. The bordered address box and the standalone copy button are
          // GONE — the path copy rides the ⋯ menu and the tab's context menu
          // (the `browser-area-file-copy` testid is one of the plan's three
          // planned disappearances). The outlet is the registry-scoped
          // ViewerChromePortal target: a mounted viewer teleports its header
          // controls here; no viewer mounted (zero caps) renders it empty.
          // While the history-versions panel is open the outlet hides — the
          // panel covers the viewer those controls act on (§1-⑫).
          <>
            {chromeLayout.showSource && (
              <span
                className="min-w-0 flex-1 truncate text-[13px] text-foreground/60"
                data-testid="browser-area-address-readonly"
                title={addressTitleFor(tab)}
              >
                {fileTabSourceLabel(tab, t)}
              </span>
            )}
            {viewerChrome && !historyPanelOpen && (
              <ViewerChromeOutlet registry={viewerChrome} />
            )}
            <FileTabMenu tab={tab} sessionId={sessionId} disabled={agentControlActive} viewerChrome={viewerChrome} />
          </>
        ) : tab ? (
          // canvas: UNCHANGED (plan §0) — the read-only 「title · vN」 box,
          // the POO-323 sibling actions geometry (the box keeps only the
          // address text / canvas version; the ⋯ stays a direct row child in
          // the tab strip's h-7 w-6 geometry so both rows' last icons share
          // one right edge).
          <>
            <div
              className={cn(
                'flex h-7 min-w-0 flex-1 items-center gap-1',
                'rounded-lg border border-foreground/5 px-2',
              )}
              data-testid="browser-area-address-readonly"
            >
              <span className="truncate text-[13px] text-foreground/60" title={addressTitleFor(tab)}>
                {addressTextFor(tab, t)}
              </span>
              {tab.kind === 'canvas' && typeof tab.app?.version === 'number' && (
                <span className="ml-auto shrink-0 text-[11px] text-muted-foreground/50 tabular-nums" data-testid="browser-area-canvas-version">
                  {`v${tab.app.version}`}
                </span>
              )}
            </div>
            {tab.kind === 'canvas' && tab.app && (onPinCanvas || onRefreshCanvas || onSaveCanvasToSpace || onBackToChat) && (
              <CanvasMenu
                disabled={agentControlActive}
                onRefresh={onRefreshCanvas ? refreshCanvas : undefined}
                onPin={onPinCanvas ? pinCanvas : undefined}
                onSaveToSpace={onSaveCanvasToSpace ? saveCanvasToSpace : undefined}
                onBackToChat={onBackToChat ? backToChat : undefined}
              />
            )}
          </>
        ) : (
          <div className="h-7 flex-1" data-testid="browser-area-nav-empty" />
        )}
      </div>
    )
  },
)

/**
 * POO-341 — the app tab's ⋯ menu (Spec Q4: FOUR items on the sidebar, no
 * permanent toolbar): 刷新 reloads the carrier page; 保存到本机 keeps the
 * existing save-to-device audit+install flow; 保存到空间 keeps the
 * save-into-my-apps flow; 回到对话中显示 closes THIS tab through the tab
 * strip's close path (the 「AI 正在使用」 confirmation still applies) and the
 * inline card becomes the host again. The sidebar (RightSidebarPane) wires
 * all four and dispatches the same CustomEvents the inline card uses, so
 * menu items and card buttons share one flow.
 *
 * Each item renders ONLY when its caller wired the handler — a host that
 * cannot serve an action (the U6 standalone window wires only 回到对话中显示)
 * must not offer dead entries. With no handler at all the whole ⋯ trigger
 * stays out of the DOM.
 *
 * The test ids sit on the items' inner label row (SimpleDropdownItem renders
 * the button itself): queries click the span and the activation bubbles to
 * the button — labels are intentionally NOT asserted (the two save items'
 * label copy is owned by POO-340's rename).
 */
function CanvasMenu({ disabled, onRefresh, onPin, onSaveToSpace, onBackToChat }: {
  disabled?: boolean
  onRefresh?: () => void
  onPin?: () => void
  onSaveToSpace?: () => void
  onBackToChat?: () => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  if (!onRefresh && !onPin && !onSaveToSpace && !onBackToChat) return null
  return (
    <SimpleDropdown
      align="end"
      onOpenChange={setOpen}
      disabled={disabled}
      trigger={
        <HeaderIconButton
          icon={<MoreHorizontal className="size-3.5" aria-hidden="true" />}
          aria-label={t('browserArea.file.menu')}
          aria-haspopup="menu"
          aria-expanded={open}
          data-testid="browser-area-canvas-menu"
          disabled={disabled}
          className={BROWSER_AREA_TRAILING_ICON_CLASSNAME}
        />
      }
    >
      {onRefresh && (
        <SimpleDropdownItem onClick={onRefresh}>
          <span className="flex items-center gap-2 min-w-0" data-testid="browser-area-canvas-menu-refresh">
            <RotateCw className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{t('browserArea.canvas.menu.refresh')}</span>
          </span>
        </SimpleDropdownItem>
      )}
      {onPin && (
        <SimpleDropdownItem onClick={onPin}>
          <span className="flex items-center gap-2 min-w-0" data-testid="browser-area-canvas-menu-save-device">
            <Pin className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{t('genui.app.pin')}</span>
          </span>
        </SimpleDropdownItem>
      )}
      {onSaveToSpace && (
        <SimpleDropdownItem onClick={onSaveToSpace}>
          <span className="flex items-center gap-2 min-w-0" data-testid="browser-area-canvas-menu-save-space">
            <Globe className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{t('genui.app.saveToMyApps')}</span>
          </span>
        </SimpleDropdownItem>
      )}
      {onBackToChat && (
        <SimpleDropdownItem onClick={onBackToChat}>
          <span className="flex items-center gap-2 min-w-0" data-testid="browser-area-canvas-menu-back-to-chat">
            <MessageSquare className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{t('browserArea.canvas.menu.backToChat')}</span>
          </span>
        </SimpleDropdownItem>
      )}
    </SimpleDropdown>
  )
}
/**
 * U8b — the file tab's 「⋯」 menu (U4a review m12: exactly ONE, and since
 * POO-323 it lives at the ROW'S END right after the address box, in the tab
 * strip's row-end icon geometry). The item definitions come from the pure
 * module (file-tab-menu-items); the handlers stay here where the bridges
 * live: open with the default application / reveal in the file manager /
 * copy path mirror App's error toasts, the POO-304 (D11) jump items dispatch
 * `openFile({ sessionId, ref, reveal: true })` (Main stamps the one-shot
 * revealRequest; the main window locates the row), and view source (rendered
 * documents only) flips the shared atom — FileTabContent withdraws the
 * native view around the source overlay. Nothing navigates the file tab away
 * from its first document (Plan decision F). U7's context menu consumes
 * `fileTabContextMenuItems` from the same module.
 *
 * POO-304 (FP-22) 「⋯」鼠标点不开修复: the trigger button no longer
 * stopPropagation()s its clicks — the wrapper div's `onClick={handleToggle}`
 * (SimpleDropdown) is what opens the menu on a real pointer click; the
 * swallowed click used to leave mouse users with keyboard-only access.
 *
 * POO-585 (plan §1-⑩): the flat list is now the pure module's GROUPED order —
 * ① open/OS → ② project/entry → ③ history/source — rendered with one hairline
 * separator between consecutive groups, and the viewers' published actions
 * (viewer chrome registry, whole-table replace by id) appended at the END of
 * the last group; a published action's run() executes and closes the menu.
 * With neither static items nor published actions the whole ⋯ stays out of
 * the DOM (no dead trigger).
 */
function FileTabMenu({ tab, sessionId, disabled, viewerChrome }: {
  tab: BrowserAreaTabInfo
  sessionId?: string
  disabled?: boolean
  /** POO-585: the area's viewer chrome registry — published actions append to the menu's last group. */
  viewerChrome?: ViewerChromeRegistry | null
}) {
  const { t } = useTranslation()
  const store = useStore()
  // U8b: the OS actions ride the platform actions (the same surface the
  // preview overlays use) — `onOpenFileExternal` is the BYPASS-classification
  // open (the menu's whole point), not the interceptor's preview route.
  const platform = usePlatform()
  const [open, setOpen] = useState(false)
  const items = fileTabActionMenuItems(tab)
  const path = fileTabPathFromUrl(tab.url)
  // POO-585 (plan §1-⑩): the mounted viewer's published 「⋯」 entries (the
  // code/JSON 「全部复制」), read REACTIVELY off the registry — the
  // subscription re-renders this row when a viewer publishes or clears
  // (publishMenuActions is a whole-table replace by id, empty array = clear).
  // The stored list identity is stable between publishes, so this snapshot is
  // useSyncExternalStore-safe.
  const publishedActions = useSyncExternalStore(
    viewerChrome ? viewerChrome.subscribe : noopBridgeSubscribe,
    viewerChrome ? viewerChrome.getMenuActions : () => NO_PUBLISHED_ACTIONS,
    () => NO_PUBLISHED_ACTIONS,
  )

  // POO-367 Q3-B: the 「上传到项目文件」 first item rides the chat host's
  // controller bridge (published only while a PROJECT-scoped ChatPage is
  // live — personal sessions and popout windows publish nothing, so the
  // item vanishes there). Uploading locks the item with a spinner; a done
  // upload keeps the plain label (the right pane has no persistent green
  // state — success feedback is the controller's toast).
  const bridge = getSaveToProjectBridge()
  const statusVersion = useSyncExternalStore(
    bridge ? bridge.subscribe : noopBridgeSubscribe,
    bridge ? bridge.getVersion : noopBridgeVersion,
  )
  void statusVersion
  const uploadOriginKey = `file:${path}`
  const uploadStatus = bridge ? bridge.statusOf(uploadOriginKey) : null
  const uploadUploading = uploadStatus?.phase === 'uploading'
  const handleUpload = useCallback(() => {
    if (!bridge || uploadUploading) return
    void bridge.uploadFile(path)
  }, [bridge, path, uploadUploading])

  const runItem = useCallback((item: FileTabMenuItem) => {
    setOpen(false)
    switch (item.id) {
      case 'upload-to-project-files':
        handleUpload()
        return
      case 'open-default-app':
        platform.onOpenFileExternal?.(path)
        return
      case 'reveal-in-folder':
        platform.onRevealInFinder?.(path)
        return
      case 'copy-path':
        void navigator.clipboard?.writeText?.(path).then(() => {
          toast.success(t('browserArea.file.copied'))
        }).catch(() => {})
        return
      case 'show-in-files-page':
      case 'show-in-facts-page': {
        // POO-304 (D11): the jump rides the SAME openFile path — dedup in
        // Main switches to the tab (already open) and stamps the one-shot
        // revealRequest the main window's hook consumes.
        const ref = fileTabRevealRef(tab)
        if (!ref || !sessionId) return
        void window.electronAPI?.browserArea?.openFile?.({ sessionId, ref, reveal: true })?.catch(() => {})
        return
      }
      case 'view-source': {
        // Toggle the shared overlay state; FileTabContent owns the withdrawal.
        const atom = fileTabSourceModeAtomFamily(tab.id)
        store.set(atom, !store.get(atom))
        return
      }
      case 'history-versions': {
        // POO-450 (U11): open the file area's history-versions panel — the
        // content slot overlays it INSIDE the file tab DOM (never a portal).
        const atom = fileTabHistoryPanelAtomFamily(tab.id)
        store.set(atom, !store.get(atom))
        return
      }
      default:
        return
    }
  }, [path, platform, store, tab, sessionId, t, handleUpload])

  // A `missing` tab's menu is the single 「复制路径」 item (final-q4-a 定案:
  // the ⋯ stays on its address line); the guard covers a sub-state the pure
  // module gives no items for AND no viewer has published actions for — the
  // entry tab's single 「查看这条事实」 keeps the ⋯ alive.
  //
  // POO-367 Q3-B: without a live controller bridge the upload item doesn't
  // exist (hiding is by bridge, not by locale) — filtered BEFORE the grouping
  // so its empty group cannot leave a doubled separator between ① and ③.
  const groups = groupFileTabMenuItems(items.filter((item) => !(item.id === 'upload-to-project-files' && !bridge)))
  if (groups.length === 0 && publishedActions.length === 0) return null

  const renderStaticItem = (item: FileTabMenuItem) => {
    if (item.id === 'upload-to-project-files') {
      return (
        <SimpleDropdownItem
          key={item.id}
          onClick={handleUpload}
          className={cn(uploadUploading && 'pointer-events-none opacity-60')}
        >
          <span
            className="flex items-center gap-2 min-w-0"
            data-testid="browser-area-file-menu-upload-to-project"
            aria-disabled={uploadUploading || undefined}
          >
            {uploadUploading
              ? <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
              : <Upload className="size-3.5 shrink-0" aria-hidden="true" />}
            <span className="truncate">
              {t(item.i18nKey)}
            </span>
          </span>
        </SimpleDropdownItem>
      )
    }
    const Icon = MENU_ITEM_ICONS[item.id] ?? Code
    return (
      <SimpleDropdownItem key={item.id} onClick={() => runItem(item)}>
        <span className="flex items-center gap-2 min-w-0">
          <Icon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">
            {item.fileManagerInterpolated ? t(item.i18nKey, { fileManager: getFileManagerName() }) : t(item.i18nKey)}
          </span>
        </span>
      </SimpleDropdownItem>
    )
  }

  const renderPublishedItem = (action: ViewerChromeMenuAction) => (
    <SimpleDropdownItem
      key={`published:${action.id}`}
      onClick={() => {
        // POO-585 (plan §1-⑩): the run closure owns the action (e.g. copy
        // ALL of a code/JSON document); the menu closes itself after.
        setOpen(false)
        action.run()
      }}
    >
      <span
        className="flex items-center gap-2 min-w-0"
        data-testid={action.id === 'copy-all' && action.icon === 'copy'
          // plan §0: the code/JSON 「全部复制」 is a TESTID TRANSFER, not a
          // disappearance — the overlay's own header button carried
          // `code-preview-copy`; in a tabbed host the ⋯ menu's published item
          // carries it (the poo449 suites locate it here).
          ? 'code-preview-copy'
          : `browser-area-file-menu-published-${action.id}`}
      >
        {action.icon === 'copy' && <Copy className="size-3.5 shrink-0" aria-hidden="true" />}
        <span className="truncate">{t(action.i18nKey)}</span>
      </span>
    </SimpleDropdownItem>
  )

  return (
    <SimpleDropdown
      align="end"
      onOpenChange={setOpen}
      disabled={disabled}
      trigger={
        <HeaderIconButton
          icon={<MoreHorizontal className="size-3.5" aria-hidden="true" />}
          aria-label={t('browserArea.file.menu')}
          aria-haspopup="menu"
          aria-expanded={open}
          data-testid="browser-area-file-menu"
          disabled={disabled}
          className={BROWSER_AREA_TRAILING_ICON_CLASSNAME}
        />
      }
    >
      {groups.map((group, groupIndex) => (
        // POO-585 (plan §1-⑩): the canonical groups ① open/OS → ②
        // project/entry → ③ history/source with ONE hairline between
        // consecutive groups; the viewers' published actions ride at the END
        // of the LAST group (the code/JSON 「全部复制」 lands after 「查看源码
        // 」/「历史版本」 — the 「其余」 slot the plan names).
        <Fragment key={`group-${groupIndex}`}>
          {groupIndex > 0 && <MenuGroupSeparator />}
          {group.map((item) => renderStaticItem(item))}
          {groupIndex === groups.length - 1 && publishedActions.map((action) => renderPublishedItem(action))}
        </Fragment>
      ))}
      {groups.length === 0 && publishedActions.map((action) => renderPublishedItem(action))}
    </SimpleDropdown>
  )
}
