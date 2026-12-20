import React from 'react'
import ReactDOM from 'react-dom/client'
import { Provider as JotaiProvider, useAtomValue } from 'jotai'
import { MotionConfig } from 'motion/react'
import App from './App'
import { RootErrorBoundary } from './components/RootErrorBoundary'
import { installEarlyErrorHooks } from './lib/error-reporting'
import { ThemeProvider } from './context/ThemeContext'
import { windowWorkspaceIdAtom } from './atoms/sessions'
import { BootFallbackNotice } from './components/BootFallbackNotice'
import { Toaster } from '@/components/ui/sonner'
import { loadChunkWithFreshUrl } from '@polo-ai/ui'
import { setupI18nLazy, DEFAULT_UI_LANGUAGE, i18n } from '@polo-ai/shared/i18n'
import { preloadPinyinMatcher } from '@polo-ai/shared/search'
import { initReactI18next } from 'react-i18next'
import { renderFatalI18nBootError, reportPostSettleBootFailure } from './lib/i18n-boot-fatal'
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
  // POO-391 U6 (裁决 4): sync the UI language to the main process once at
  // startup, so the native app menu (macOS) and other main-process copy are
  // in the interface language from the first frame — not only after the first
  // explicit switch. Cosmetic sync only: failure stays silent, startup goes on.
  try {
    void Promise.resolve(
      window.electronAPI?.changeLanguage?.(i18n.resolvedLanguage ?? storedLanguage ?? DEFAULT_UI_LANGUAGE),
    ).catch(() => {})
  } catch {
    // never block startup on a cosmetic sync
  }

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
  // Round 2 C4: without this handler a throw from the mount path (or from
  // the fatal-error page itself) still reached reporting — as an unhandled
  // rejection via the facade's/SDK's `unhandledrejection` path — but nothing
  // logged it locally and the rejection context was lost. This one must stay
  // loud, locally and in reporting (see reportPostSettleBootFailure).
  reportPostSettleBootFailure(error)
})
