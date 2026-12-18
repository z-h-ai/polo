import React from 'react'
import ReactDOM from 'react-dom/client'
import { Provider as JotaiProvider, useAtomValue } from 'jotai'
import { MotionConfig } from 'motion/react'
import App from './App'
import { RootErrorBoundary } from './components/RootErrorBoundary'
import { captureException, installEarlyErrorHooks } from './lib/error-reporting'
import { ThemeProvider } from './context/ThemeContext'
import { windowWorkspaceIdAtom } from './atoms/sessions'
import { BootFallbackNotice } from './components/BootFallbackNotice'
import { Toaster } from '@/components/ui/sonner'
import { loadChunkWithFreshUrl } from '@polo-ai/ui'
import { setupI18nLazy, DEFAULT_UI_LANGUAGE } from '@polo-ai/shared/i18n'
import { preloadPinyinMatcher } from '@polo-ai/shared/search'
import { initReactI18next } from 'react-i18next'
import { scheduleIdleWork } from './lib/schedule-idle'
// Self-hosted @font-face declarations (POO-414 R1) — before app styles so the
// Inter / JetBrains Mono families are defined before any surface resolves them.
import './fonts.css'
import './index.css'

// POO-420 A2: the Sentry SDK no longer initializes at module scope (its chunk
// sat in the first-screen static closure — ~125 KB, about 1.9% of it — and its
// evaluation was part of the startup long task). It loads lazily once the app
// is fully ready; the facade below captures and queues what is reported
// before then (within per-kind caps, exceptions never evicted by console
// records — round 2 A2 — and only while the reporting toggle allows it,
// round 2 A4) and replays it after the load. The SDK options and the policies
// around them live in `./lib/sentry-lazy` now.
installEarlyErrorHooks()

// POO-420 A3: no LanguageDetector and no synchronous setup here — the main
// window loads ONLY the stored UI language (POO-41 product default zh-Hans)
// plus the English fallback, through per-language lazy chunks; the other six
// languages are fetched when a user switches to them. The explicit key read
// below stays synchronous so the initial language is known before the lazy
// init starts.
const STORED_LANGUAGE_KEY = 'i18nextLng'
// eslint-disable-next-line polo-ai/no-localstorage -- i18next language cache key; also written by AppearanceSettingsPage on explicit change
const storedLanguage = window.localStorage.getItem(STORED_LANGUAGE_KEY)
if (!storedLanguage) {
  // eslint-disable-next-line polo-ai/no-localstorage -- persist the resolved default so restarts stay stable
  window.localStorage.setItem(STORED_LANGUAGE_KEY, DEFAULT_UI_LANGUAGE)
}

// POO-420 review item 6: the boot-time copy for the fatal lazy-pack failure
// page is hardcoded bilingual BY CONSTRUCTION — the preferred language's pack
// just failed to load, so a locale key could not be trusted to resolve it.
const FATAL_PACK_FAILURE_ZH = '应用界面文件加载失败，应用文件可能已损坏，请重新安装 Polo。'
const FATAL_PACK_FAILURE_EN = 'The application UI files failed to load and may be corrupted. Please reinstall Polo.'

/** True when the initial language's pack failed and this session fell back to English. */
let bootFellBackToEnglish = false

const i18nReady = setupI18nLazy([initReactI18next], storedLanguage ?? DEFAULT_UI_LANGUAGE, {
  // Review item 6: every language read goes through the repo's chunk-recovery
  // loader — a failed fetch only really re-fetches under a fresh url
  // (Chromium caches failed module fetches by url for the page lifetime).
  wrapLoad: (load) => loadChunkWithFreshUrl(load),
  onInitialLanguageFailed: () => {
    bootFellBackToEnglish = true
  },
})

/**
 * Review item 6 — the English fallback itself failed to load (an English
 * boot with a broken en chunk, or both the initial language and English
 * broken). Mounting would render a screen of raw keys, so the app is NOT
 * mounted: the `#_boot_splash` placeholder is removed and a minimal bilingual
 * error page is rendered into `#root` instead, and the failure is reported
 * once through the error-reporting facade.
 */
function renderFatalI18nBootError(error: unknown): void {
  console.error('[main] the UI language packs failed to load; the app is not mounted', error)
  document.getElementById('_boot_splash')?.remove()
  const root = document.getElementById('root')
  if (root) {
    root.textContent = ''
    const page = document.createElement('div')
    page.setAttribute(
      'style',
      'position:fixed;inset:0;z-index:var(--z-splash);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:0.5rem;background:var(--background);color:var(--foreground);padding:2rem;text-align:center;font-family:system-ui,sans-serif;',
    )
    const zh = document.createElement('p')
    zh.setAttribute('style', 'margin:0;font-size:14px;')
    zh.textContent = FATAL_PACK_FAILURE_ZH
    const en = document.createElement('p')
    en.setAttribute('style', 'margin:0;font-size:14px;color:var(--foreground-60, #888);')
    en.textContent = FATAL_PACK_FAILURE_EN
    page.append(zh, en)
    root.appendChild(page)
  }
  captureException(error, { tags: { errorSource: 'i18n-boot' } })
}

/**
 * Root component - loads workspace ID for theme context and renders App
 * App.tsx handles window mode detection internally (main vs tab-content)
 */
function Root() {
  // Shared atom — written by App on init & workspace switch, read here for ThemeProvider
  const workspaceId = useAtomValue(windowWorkspaceIdAtom)

  return (
    <ThemeProvider activeWorkspaceId={workspaceId}>
      <App />
      <Toaster />
      {/* Review item 6: the session fell back to English at boot — ONE
          bilingual notice, fired from this sibling's mount effect (after the
          Toaster above has subscribed; a same-tick `toast.warning` next to
          `root.render()` never reaches sonner's subscribers and never
          renders — see BootFallbackNotice). */}
      <BootFallbackNotice fellBackToEnglish={bootFellBackToEnglish} />
    </ThemeProvider>
  )
}

// Mount (and everything ordered after it) only once the initial language or
// its English fallback is loaded — local-file chunks, millisecond-level,
// with the A1 static placeholder on screen meanwhile. No keys ever render.
// A rejected promise (review item 6: neither language loadable) mounts
// nothing and renders the fatal bilingual page instead.
void i18nReady.then(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <RootErrorBoundary>
        {/* Review #4: consume the OS "reduce motion" setting for Framer Motion
            too — "user" disables transform/layout animations (they finish
            instantly) while the media query in index.css handles the CSS side. */}
        <MotionConfig reducedMotion="user">
          <JotaiProvider>
            <Root />
          </JotaiProvider>
        </MotionConfig>
      </RootErrorBoundary>
    </React.StrictMode>
  )

  // POO-414 R5: warm the pinyin matcher once startup settles, so CJK search
  // upgrades from substring matching to the pinyin tiers without a visible miss
  // window. Failure keeps substring mode; the search entries retry the preload
  // via usePinyinMatcherRefresh (panel open / query typed), so a failed warm-up
  // is no longer permanent.
  scheduleIdleWork(() => {
    void preloadPinyinMatcher().catch(() => {})
  })
}, (error: unknown) => {
  renderFatalI18nBootError(error)
}).catch((error: unknown) => {
  // Round 2 C4: the chain above had no further handler — a throw from the
  // mount path (or from the fatal-error page itself) used to vanish. This one
  // must stay loud, locally and in reporting.
  console.error('[main] the renderer boot failed after the i18n setup settled', error)
  captureException(error, { tags: { errorSource: 'i18n-boot' } })
})
