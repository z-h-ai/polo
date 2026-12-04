/**
 * POO-265 U4a — Spec D1 row 2: the browser area's navigation row.
 *
 * back / forward / reload (loading ⇒ stop) · address bar · 「select web
 * element」 (web tabs only), composed from the shared `BrowserControls`
 * (@polo-ai/ui) so the POO-267 `navigationHint` overlay and the
 * scheme-completion contract are reused, not reimplemented:
 * scheme-carrying input goes out verbatim, bare input gets `https://`, and a
 * rejection by the protocol allowlist (`[BROWSER_NAVIGATE_BLOCKED]`) shows
 * the `browserPane.navigate.schemeBlocked` hint ON the address bar and
 * restores the current address.
 *
 * Address bar per tab kind (Spec D1): web = editable (⌘L focuses via the
 * `focusAddress` handle, U7); local file = read-only path + copy + a 「⋯」
 * placeholder (menu content is U8); canvas = 「app · vN」 read-only placeholder
 * (U5 fills the version label).
 *
 * Spec D8 graying: while `agentControlActive` the address bar, the navigation
 * keys and 「select web element」 are disabled — callbacks are guarded (no IPC
 * can fire) and the row renders `aria-disabled` with pointer-events off.
 */

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { BrowserControls } from '@polo-ai/ui'
import { Copy, MoreHorizontal, MousePointerClick } from 'lucide-react'
import { hasUrlScheme, parseBrowserNavigationBlocked } from '../../../shared/browser-navigation'
import { cn } from '@/lib/utils'
import type { BrowserAreaTabInfo } from '../../../shared/types'

export type BrowserAreaNavRowHost = 'sidebar' | 'popout'

export interface BrowserAreaNavRowProps {
  /** The ACTIVE tab (U2 mirror `activeTabId`); `null` renders the empty row. */
  tab: BrowserAreaTabInfo | null
  loading?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
  /** Spec D8: the assistant is operating — gray address bar, nav keys and picking. */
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
  /** Default: `browserPane.setElementPicking(tab.id, true)`. */
  onPickElement?: (tab: BrowserAreaTabInfo) => void
}

/** U7's ⌘L focuses the address bar through this handle. */
export interface BrowserAreaNavRowHandle {
  focusAddress: () => void
}

export const BrowserAreaNavRow = forwardRef<BrowserAreaNavRowHandle, BrowserAreaNavRowProps>(
  function BrowserAreaNavRow({
    tab,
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
  }, ref) {
    const { t } = useTranslation()
    const wrapperRef = useRef<HTMLDivElement>(null)
    // Draft mirrors the active tab's URL; the failure path restores from the
    // live tab ref, not a stale callback closure (RightSidebarPane precedent).
    const [urlDraft, setUrlDraft] = useState(tab?.url ?? '')
    const [navigationHint, setNavigationHint] = useState<string | null>(null)
    const navigatingRef = useRef(false)
    const tabUrlRef = useRef(tab?.url ?? '')
    const isWeb = tab?.kind === 'web'

    useEffect(() => {
      tabUrlRef.current = tab?.url ?? ''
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
      try {
        if (onNavigate) {
          await onNavigate(tab, url)
        } else {
          await window.electronAPI?.browserPane?.navigate?.(tab.id, url)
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

    const pickElement = useCallback(() => guard(() => {
      if (!tab) return
      if (onPickElement) { onPickElement(tab); return }
      void window.electronAPI?.browserPane?.setElementPicking?.(tab.id, true).catch(() => {})
    }), [tab, onPickElement, guard])

    const copyPath = useCallback(() => {
      if (!tab) return
      void navigator.clipboard?.writeText?.(tab.url).then(() => {
        toast.success(t('browserArea.file.copied'))
      }).catch(() => {})
    }, [tab, t])

    return (
      <div
        ref={wrapperRef}
        data-testid="browser-area-nav-row"
        data-host={host}
        data-agent-locked={agentControlActive || undefined}
        aria-disabled={agentControlActive || undefined}
        className={cn(
          'flex h-9 items-center gap-1 border-b border-border bg-background/80 px-1.5',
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
            onGoBack={goBack}
            onGoForward={goForward}
            onReload={reload}
            onStop={stopLoading}
            showProgressBar={false}
            navigationHint={navigationHint}
            className="h-auto min-w-0 flex-1 border-0 bg-transparent px-0 py-0"
            urlBarClassName="min-w-0"
            trailingContent={
              <button
                type="button"
                aria-label={t('browserPane.sidebar.pickElement')}
                aria-pressed={elementPicking}
                disabled={agentControlActive}
                data-testid="browser-area-pick-element"
                // U4b wired the picking entry to the caller's armed state (the
                // pane targets the area's session); the agentControl guard is
                // the `guard()` wrapper below plus this disabled binding.
                onClick={() => pickElement()}
                className={cn(
                  'flex h-7 shrink-0 items-center gap-1 rounded-[6px] px-1.5',
                  'text-[12px] text-muted-foreground transition-colors',
                  'hover:bg-foreground/[0.04] hover:text-foreground',
                  'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  'disabled:pointer-events-none disabled:opacity-40',
                  elementPicking && 'bg-primary/10 text-primary',
                )}
              >
                <MousePointerClick className="size-3.5" aria-hidden="true" />
                <span>{t('browserPane.sidebar.pickElement')}</span>
              </button>
            }
          />
        ) : tab ? (
          // file-html / canvas: read-only address (path / app placeholder)
          <div
            className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-[8px] border border-foreground/5 px-2"
            data-testid="browser-area-address-readonly"
          >
            <span className="truncate text-[13px] text-foreground/60" title={tab.url}>
              {tab.kind === 'canvas' ? tab.title : tab.url}
            </span>
            {tab.kind === 'file-html' && (
              <>
                <button
                  type="button"
                  className="ml-auto flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground/70 hover:text-foreground hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  aria-label={t('browserArea.file.copyPath')}
                  onClick={copyPath}
                >
                  <Copy className="size-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground/70 hover:text-foreground hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  aria-label={t('browserArea.file.menu')}
                  disabled
                  data-testid="browser-area-file-menu-placeholder"
                >
                  <MoreHorizontal className="size-3.5" aria-hidden="true" />
                </button>
              </>
            )}
            {tab.kind === 'canvas' && (
              <span className="ml-auto shrink-0 text-[11px] text-muted-foreground/50" data-testid="browser-area-canvas-version">
                {/* U5 fills 「app · vN」; the shell reserves the slot. */}
              </span>
            )}
          </div>
        ) : (
          <div className="h-7 flex-1" data-testid="browser-area-nav-empty" />
        )}
      </div>
    )
  },
)
