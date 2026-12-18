import React from 'react'
import ReactDOM from 'react-dom/client'
import { Provider as JotaiProvider, useAtomValue } from 'jotai'
import { MotionConfig } from 'motion/react'
import App from './App'
import { RootErrorBoundary } from './components/RootErrorBoundary'
import { installEarlyErrorHooks } from './lib/error-reporting'
import { ThemeProvider } from './context/ThemeContext'
import { windowWorkspaceIdAtom } from './atoms/sessions'
import { Toaster } from '@/components/ui/sonner'
import { setupI18nLazy } from '@polo-ai/shared/i18n'
import { preloadPinyinMatcher } from '@polo-ai/shared/search'
import { initReactI18next } from 'react-i18next'
// Self-hosted @font-face declarations (POO-414 R1) — before app styles so the
// Inter / JetBrains Mono families are defined before any surface resolves them.
import './fonts.css'
import './index.css'

// POO-420 A2: the Sentry SDK no longer initializes at module scope (its chunk
// sat in the first-screen static closure — ~28% of it — and its evaluation was
// part of the startup long task). It loads lazily once the app is fully ready;
// the facade below captures and queues everything reported before then and
// replays it after the load, so no error is ever dropped. The SDK options and
// the policies around them live in `./lib/sentry-lazy` now.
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
  window.localStorage.setItem(STORED_LANGUAGE_KEY, 'zh-Hans')
}
const i18nReady = setupI18nLazy([initReactI18next], storedLanguage ?? 'zh-Hans')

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
    </ThemeProvider>
  )
}

// Mount (and everything ordered after it) only once the initial language and
// its English fallback are loaded — local-file chunks, millisecond-level,
// with the A1 static placeholder on screen meanwhile. No keys ever render.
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
  const scheduleIdle = window.requestIdleCallback?.bind(window)
    ?? ((callback: () => void) => window.setTimeout(callback, 2000))
  scheduleIdle(() => {
    void preloadPinyinMatcher().catch(() => {})
  })
})
