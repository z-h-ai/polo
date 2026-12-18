/**
 * Browser Toolbar — React entry point
 *
 * Renders the shared BrowserControls component inside a chromeless
 * BrowserWindow. Communicates with the main process via a dedicated
 * preload script (browser-toolbar preload).
 */

import React, { useState, useEffect, useCallback, useRef } from 'react'
import ReactDOM from 'react-dom/client'
import { EyeOff, X, XCircle, MoreHorizontal, PanelRightClose } from 'lucide-react'
import { BrowserControls } from '@polo-ai/ui'
import { HeaderIconButton } from '@/components/ui/HeaderIconButton'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
} from '@/components/ui/styled-dropdown'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { initReactI18next, useTranslation } from 'react-i18next'
import { resolveNavigationHint } from './browser-toolbar-navigation'
// Self-hosted @font-face declarations (POO-414 R1) — before app styles.
import './fonts.css'
import './index.css'


/* ------------------------------------------------------------------ */
/*  i18n (product-closure U6)                                          */
/* ------------------------------------------------------------------ */

// The toolbar is an independent renderer entry: without this init every
// BrowserControls useTranslation call warns「You will need to pass in an
// i18next instance」and the embedded strings degrade to raw keys (LV-E01).
// Init must complete BEFORE the first React render (synchronous init, same
// discipline as main.tsx / canvas-popout.tsx).
//
// Language source: the toolbar window lives in the persist:browser-pane
// partition, so its localStorage is NOT shared with the main window — the
// language cannot be read from localStorage here. Main passes the resolved
// UI language (the same singleton the main window syncs through
// i18n:changeLanguage) via the ?lang= query param, and later pushes changes
// through the toolbar preload's onLanguageChanged channel.
setupI18n([initReactI18next])
const TOOLBAR_QUERY_LANG = new URLSearchParams(window.location.search).get('lang')
void i18n.changeLanguage(TOOLBAR_QUERY_LANG ?? 'zh-Hans')
// POO-267: how long the scheme-block hint stays visible without interaction.
const NAVIGATION_HINT_AUTO_DISMISS_MS = 5000

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

interface ToolbarState {
  url: string
  title: string
  isLoading: boolean
  canGoBack: boolean
  canGoForward: boolean
  themeColor?: string | null
  /** POO-135: localized「加入:<会话名>」when the browser belongs to a session. */
  boundSessionName?: string | null
  canReturnToSidebar?: boolean
}

declare global {
  interface Window {
    browserToolbar: {
      instanceId: string
      navigate: (url: string) => Promise<void>
      goBack: () => Promise<void>
      goForward: () => Promise<void>
      reload: () => Promise<void>
      stop: () => Promise<void>
      setMenuGeometry: (open: boolean, height?: number) => Promise<void>
      returnToSidebar: () => Promise<void>
      hideWindow: () => Promise<void>
      closeWindowEntirely: () => Promise<void>
      onStateUpdate: (callback: (state: ToolbarState) => void) => () => void
      onThemeColor: (callback: (color: string | null) => void) => () => void
      onForceCloseMenu: (callback: (payload: { reason?: string }) => void) => () => void
      /** product-closure U6: main pushes UI-language changes so the toolbar follows the main window. */
      onLanguageChanged: (callback: (lang: string) => void) => () => void
    }
  }
}

/* ------------------------------------------------------------------ */
/*  App                                                                */
/* ------------------------------------------------------------------ */

function BrowserToolbarApp() {
  const { t } = useTranslation()
  const [state, setState] = useState<ToolbarState>({
    url: 'about:blank',
    title: 'New Tab',
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
  })
  const [themeColor, setThemeColor] = useState<string | null>(null)
  const [windowMenuOpen, setWindowMenuOpen] = useState(false)
  const menuContentRef = useRef<HTMLDivElement | null>(null)
  // POO-267: inline address-bar hint for scheme-blocked navigations.
  const [navigationHint, setNavigationHint] = useState<string | undefined>(undefined)
  const navigationHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // POO-267: navigate() awaits pageStartup before the allowlist check, so a
  // rejected submit can settle long after the user moved on. Both a new
  // submit and typing bump this counter; a rejection whose tag is no longer
  // current is dropped.
  const navigateSubmissionRef = useRef(0)

  const api = window.browserToolbar

  // Clear any pending auto-dismiss timer on unmount so we never setState
  // after the toolbar window is gone.
  useEffect(() => () => {
    if (navigationHintTimerRef.current) {
      clearTimeout(navigationHintTimerRef.current)
      navigationHintTimerRef.current = null
    }
  }, [])

  const clearNavigationHint = useCallback(() => {
    if (navigationHintTimerRef.current) {
      clearTimeout(navigationHintTimerRef.current)
      navigationHintTimerRef.current = null
    }
    setNavigationHint(undefined)
  }, [])

  // Follow main-window language changes live (AppearanceSettingsPage →
  // i18n:changeLanguage → Main broadcasts to every open toolbar).
  useEffect(() => {
    if (!api?.onLanguageChanged) return
    return api.onLanguageChanged((lang) => {
      void i18n.changeLanguage(lang)
    })
  }, [api])

  useEffect(() => {
    if (!api) return
    return api.onStateUpdate((s) => {
      setState(s)
      // Sync theme color from full state push (initial load / reconnection)
      if ('themeColor' in s) {
        setThemeColor((s as ToolbarState).themeColor ?? null)
      }
    })
  }, [api])

  useEffect(() => {
    if (!api) return
    return api.onThemeColor(setThemeColor)
  }, [api])

  useEffect(() => {
    if (!api) return
    return api.onForceCloseMenu(() => {
      setWindowMenuOpen(false)
    })
  }, [api])

  useEffect(() => {
    if (!api) return

    if (!windowMenuOpen) {
      void api.setMenuGeometry(false, 0)
      return
    }

    // Prime expansion immediately to avoid a constrained first measurement.
    void api.setMenuGeometry(true, 120)

    const sendGeometry = () => {
      const height = Math.ceil(menuContentRef.current?.getBoundingClientRect().height ?? 0)
      void api.setMenuGeometry(true, height)
    }

    let frame = requestAnimationFrame(sendGeometry)
    const observer = new ResizeObserver(() => {
      sendGeometry()
    })

    if (menuContentRef.current) {
      observer.observe(menuContentRef.current)
    }

    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      void api.setMenuGeometry(false, 0)
    }
  }, [api, windowMenuOpen])

  const handleNavigate = useCallback((url: string) => {
    // A fresh submit always dismisses a previous hint.
    clearNavigationHint()
    if (!api) return
    const submission = ++navigateSubmissionRef.current
    api.navigate(url).catch((error) => {
      // A stale rejection from an earlier submit must never pop an old hint.
      if (submission !== navigateSubmissionRef.current) return
      // Only scheme blocks surface here; other rejections keep their
      // existing (silent) behavior.
      const hint = resolveNavigationHint(error, (key, opts) => t(key, opts))
      if (!hint) return
      setNavigationHint(hint)
      if (navigationHintTimerRef.current) {
        clearTimeout(navigationHintTimerRef.current)
      }
      navigationHintTimerRef.current = setTimeout(() => {
        navigationHintTimerRef.current = null
        setNavigationHint(undefined)
      }, NAVIGATION_HINT_AUTO_DISMISS_MS)
    })
  }, [api, clearNavigationHint, t])

  // POO-267: typing in the address bar dismisses a stale hint immediately AND
  // invalidates a pending rejection — the user has moved on, so the delayed
  // outcome of the abandoned submit must never pop an old hint.
  const handleUrlInput = useCallback((_url: string) => {
    navigateSubmissionRef.current++
    clearNavigationHint()
  }, [clearNavigationHint])

  const handleGoBack = useCallback(() => {
    void api?.goBack()
  }, [api])

  const handleGoForward = useCallback(() => {
    void api?.goForward()
  }, [api])

  const handleReload = useCallback(() => {
    void api?.reload()
  }, [api])

  const handleStop = useCallback(() => {
    void api?.stop()
  }, [api])

  const handleHideWindow = useCallback(() => {
    setWindowMenuOpen(false)
    void api?.hideWindow()
  }, [api])

  const handleCloseWindowEntirely = useCallback(() => {
    setWindowMenuOpen(false)
    void api?.closeWindowEntirely()
  }, [api])

  return (
    <>
      {/*
        Full-window outside-tap catcher while menu is open.
        Critical for draggable titlebar windows (Windows) where outside-click
        dismissal can be unreliable if events fall into app-region: drag zones.
      */}
      {windowMenuOpen && (
        <div
          className="fixed inset-0 z-[90] titlebar-no-drag bg-black/[0.0039215686]"
          onPointerDown={(event) => {
            event.preventDefault()
            setWindowMenuOpen(false)
          }}
        />
      )}

      <BrowserControls
        url={state.url}
        loading={state.isLoading}
        canGoBack={state.canGoBack}
        canGoForward={state.canGoForward}
        onNavigate={handleNavigate}
        onUrlChange={handleUrlInput}
        navigationHint={navigationHint}
        onGoBack={handleGoBack}
        onGoForward={handleGoForward}
        onReload={handleReload}
        onStop={handleStop}
        leadingContent={state.boundSessionName ? (
          // POO-135: target-chat identity — the picker adds to THIS chat.
          <span
            data-testid="browser-toolbar-bound-session"
            title={state.boundSessionName}
            className="mr-1.5 max-w-[140px] shrink-0 truncate rounded-full border border-border bg-surface px-2 py-0.5 text-[14px] text-foreground-70 shadow-minimal"
          >
            {state.boundSessionName}
          </span>
        ) : undefined}
        trailingContent={(
          <div className="ml-2 flex items-center gap-1.5 titlebar-no-drag">
            <DropdownMenu open={windowMenuOpen} onOpenChange={setWindowMenuOpen}>
              <DropdownMenuTrigger asChild>
                <HeaderIconButton
                  icon={<MoreHorizontal className="h-3.5 w-3.5" />}
                  aria-label={t('common.more')}
                  className={themeColor ? '' : 'bg-background shadow-minimal hover:bg-foreground/5'}
                  style={themeColor ? { color: 'var(--tb-fg)' } : undefined}
                />
              </DropdownMenuTrigger>

              <StyledDropdownMenuContent
                ref={menuContentRef}
                align="end"
                side="bottom"
                sideOffset={6}
                minWidth="min-w-44"
                className="titlebar-no-drag z-[110] max-h-none overflow-visible"
              >
                {state.canReturnToSidebar && <StyledDropdownMenuItem onSelect={() => { setWindowMenuOpen(false); void api?.returnToSidebar() }}>
                  <PanelRightClose className="h-3.5 w-3.5" />
                  {t('browserPane.sidebar.embed')}
                </StyledDropdownMenuItem>}
                <StyledDropdownMenuItem onSelect={handleHideWindow}>
                  <EyeOff className="h-3.5 w-3.5" />
                  {t('browserPane.sidebar.hide')}
                </StyledDropdownMenuItem>
                <StyledDropdownMenuItem variant="destructive" onSelect={handleCloseWindowEntirely}>
                  <XCircle className="h-3.5 w-3.5" />
                  {t('browserPane.sidebar.terminate')}
                </StyledDropdownMenuItem>
              </StyledDropdownMenuContent>
            </DropdownMenu>
            <HeaderIconButton icon={<X className="h-3.5 w-3.5" />} aria-label={t('browserPane.sidebar.hide')} onClick={handleHideWindow} />
          </div>
        )}
        themeColor={themeColor}
        urlBarClassName="max-w-[600px]"
        className="titlebar-drag-region bg-background"
      />
    </>
  )
}

/* ------------------------------------------------------------------ */
/*  Mount                                                              */
/* ------------------------------------------------------------------ */

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserToolbarApp />
  </React.StrictMode>,
)
