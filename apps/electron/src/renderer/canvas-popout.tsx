/**
 * Canvas Popout — standalone-window carrier for a popped-out canvas app
 * (POO-135 验收修复, SB-CANVAS-OUT; POO-265 U5 trims it per Plan decision I).
 *
 * Main's CanvasPopupManager opens an 880×720 BrowserWindow whose carrier
 * BrowserView points at this entry with `?sessionId=…&app=<encoded
 * CanvasPaneApp>`. The page mounts the SAME guest card the canvas area tab
 * drives — same ephemeral `genui-app-<sessionId>` partition, same bundle
 * src, same UiCardRegistry registration (GenUiCardRegistryBridge forwards
 * the card's CustomEvents to Main through the shared bootstrap preload) —
 * so the popup is just another carrier of the one logical canvas.
 *
 * Headerless since U5: the pop-out / 「收回侧栏」/ close entries are gone
 * (the channel and the manager methods stay registered — 负载不缩); the
 * product renderer no longer reaches this surface. Only an external return
 * (U6's window management) moves the carrier back.
 */

import React, { useEffect, useMemo, useState } from 'react'
import ReactDOM from 'react-dom/client'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { initReactI18next } from 'react-i18next'
import { useTranslation } from 'react-i18next'
import { GenUiCardRegistryBridge } from './components/tab-browser/GenUiCardRegistryBridge'
import { CanvasPaneCard } from './components/app-shell/CanvasPane'
import type { CanvasPaneApp } from '../shared/types'
// Self-hosted @font-face declarations (POO-414 R1) — before app styles.
import './fonts.css'
import './index.css'

// i18n before any React rendering — same explicit resolution as main.tsx:
// the stored choice first (localStorage is shared per-origin with the main
// window in both dev and packaged builds), then the POO-41 product default.
setupI18n([initReactI18next])
const STORED_LANGUAGE_KEY = 'i18nextLng'
// eslint-disable-next-line polo-ai/no-localstorage -- i18next language cache key; also written by AppearanceSettingsPage on explicit change
const storedLanguage = window.localStorage.getItem(STORED_LANGUAGE_KEY)
void i18n.changeLanguage(storedLanguage ?? 'zh-Hans')

/** Keep the OS theme class in sync after first paint (system-mode changes). */
function useSyncThemeClass(): void {
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      let mode: string | null = null
      try {
        // eslint-disable-next-line polo-ai/no-localstorage -- same craft-theme payload ThemeContext persists
        const raw = window.localStorage.getItem('craft-theme')
        if (raw) {
          const stored = JSON.parse(raw)
          if (stored && typeof stored.mode === 'string') mode = stored.mode
        }
      } catch { /* fall through to system preference */ }
      const dark = mode === 'dark' || ((mode === null || mode === 'system') && mq.matches)
      document.documentElement.classList.toggle('dark', dark)
      document.documentElement.classList.toggle('light', !dark)
    }
    apply()
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [])
}

interface PopoutPayload {
  sessionId: string
  app: CanvasPaneApp
}

function parsePopoutPayload(): PopoutPayload | null {
  const params = new URLSearchParams(window.location.search)
  const sessionId = params.get('sessionId')
  const rawApp = params.get('app')
  if (!sessionId || !rawApp) return null
  try {
    const app = JSON.parse(rawApp) as CanvasPaneApp
    if (
      typeof app !== 'object' || app === null ||
      typeof app.appId !== 'string' || !app.appId ||
      typeof app.title !== 'string' ||
      typeof app.indexPath !== 'string' || !app.indexPath
    ) return null
    return { sessionId, app }
  } catch {
    return null
  }
}

function PopoutFallback({ messageKey }: { messageKey: string }) {
  const { t } = useTranslation()
  return (
    <div className="h-full w-full flex items-center justify-center text-[14px] text-muted-foreground/70">
      {t(messageKey)}
    </div>
  )
}

function CanvasPopoutApp() {
  useSyncThemeClass()
  // The payload is fixed per window — parse once, defensively (Main always
  // sends a well-formed pair; a corrupted handoff degrades to a message).
  const [payload] = useState<PopoutPayload | null>(parsePopoutPayload)
  const app = useMemo(() => payload?.app ?? null, [payload])

  if (!payload || !app) return <PopoutFallback messageKey="genui.app.loadError" />
  return (
    <div className="h-screen w-screen p-0 relative">
      <GenUiCardRegistryBridge />
      <CanvasPaneCard nativeGuest sessionId={payload.sessionId} app={app} />
    </div>
  )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <CanvasPopoutApp />
  </React.StrictMode>,
)
