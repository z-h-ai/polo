import React from 'react'
import ReactDOM from 'react-dom/client'
import { init as sentryInit } from '@sentry/electron/renderer'
import * as Sentry from '@sentry/react'
import { captureConsoleIntegration } from '@sentry/react'
import { Provider as JotaiProvider, useAtomValue } from 'jotai'
import { MotionConfig } from 'motion/react'
import App from './App'
import { CrashFallback } from './components/CrashFallback'
import { ThemeProvider } from './context/ThemeContext'
import { windowWorkspaceIdAtom } from './atoms/sessions'
import { Toaster } from '@/components/ui/sonner'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { preloadPinyinMatcher } from '@polo-ai/shared/search'
import { redactDeep, redactDiagText } from '@polo-ai/shared/diagnostics/sanitize'
import { initReactI18next } from 'react-i18next'
// Self-hosted @font-face declarations (POO-414 R1) — before app styles so the
// Inter / JetBrains Mono families are defined before any surface resolves them.
import './fonts.css'
import './index.css'

// Initialize i18n before any React rendering. No LanguageDetector: navigator
// probing would auto-cache an OS-derived language and mask the product
// default. Resolution is explicit — stored user choice first, then the
// POO-41 frozen product default (zh-Hans).
setupI18n([initReactI18next])

const STORED_LANGUAGE_KEY = 'i18nextLng'
// eslint-disable-next-line polo-ai/no-localstorage -- i18next language cache key; also written by AppearanceSettingsPage on explicit change
const storedLanguage = window.localStorage.getItem(STORED_LANGUAGE_KEY)
if (!storedLanguage) {
  // eslint-disable-next-line polo-ai/no-localstorage -- persist the resolved default so restarts stay stable
  window.localStorage.setItem(STORED_LANGUAGE_KEY, 'zh-Hans')
}
void i18n.changeLanguage(storedLanguage ?? 'zh-Hans')

// Known-harmless console messages that should NOT be sent to Sentry.
// These are dev-mode noise or expected warnings that aren't actionable.
const IGNORED_CONSOLE_PATTERNS = [
  // React StrictMode dev warnings about non-boolean DOM attributes
  'Received `true` for a non-boolean attribute',
  'Received `false` for a non-boolean attribute',
  // Duplicate Shiki theme registration (expected on HMR reload)
  'theme name already registered',
]

/**
 * Console levels whose calls become breadcrumbs (POO-227). The browser SDK's
 * `Breadcrumbs` integration takes every level and has no `levels` option in
 * this SDK version (`@sentry/browser` `integrations/breadcrumbs.js`), and
 * `@sentry/react` exports no `consoleIntegration` to swap in — so the filter
 * sits in `beforeBreadcrumb`, which the SDK calls for every breadcrumb with
 * the console handler's own hint (`{ input, level }`, `level` being the
 * console method). The main process applies the same list through its own
 * console integration (`main/error-reporting.ts`).
 */
const CONSOLE_BREADCRUMB_LEVELS: ReadonlyArray<string> = ['warn', 'error']

// Initialize Sentry in the renderer process using the dual-init pattern.
// Combines Electron IPC transport (sentryInit) with React error boundary support (sentryReactInit).
// DSN and config are inherited from the main process init.
//
// captureConsoleIntegration promotes console.error calls into Sentry events,
// giving Sentry the same rich context visible in DevTools without needing sourcemaps.
//
// NOTE: Source map upload is intentionally disabled — see main/index.ts for details.
sentryInit(
  {
    integrations: [captureConsoleIntegration({ levels: ['error'] })],

    beforeBreadcrumb(breadcrumb, hint) {
      // POO-227: a console breadcrumb only for warnings and errors. The
      // log/info lines this renderer prints are chatter, and each used to
      // ride along with the next event although the settings copy promises
      // the report carries no conversation content.
      if (breadcrumb.category === 'console' && !CONSOLE_BREADCRUMB_LEVELS.includes(String((hint as { level?: unknown } | undefined)?.level))) {
        return null
      }
      return breadcrumb
    },

    beforeSend(event) {
      // Drop events matching known-harmless console patterns to avoid Sentry quota waste
      const message = event.message || event.exception?.values?.[0]?.value || ''
      if (IGNORED_CONSOLE_PATTERNS.some((pattern) => message.includes(pattern))) {
        return null
      }

      // POO-222 K4 (OBS-RPT-03): scrub free text with the diagnostic log's
      // redaction rules — exception and message text whole-line (they must
      // not be truncated), breadcrumb messages likewise. The main process's
      // transport is the final gate for these envelopes (they arrive over
      // IPC, past this beforeSend).
      if (event.message) event.message = redactDiagText(event.message)
      for (const exception of event.exception?.values ?? []) {
        if (exception.value) exception.value = redactDiagText(exception.value)
      }

      // POO-227 (P1): `extra` and the breadcrumb `data` are structured — a
      // `console.error('… token=… password=…')` lands here verbatim as its
      // `arguments` array, nested objects ride along in both. `redactDeep`
      // redacts every string at any depth and replaces a field whose key
      // names a credential, whatever its value (POO-227). The main process
      // re-captures these events through its own beforeSend, which scrubs the
      // same fields again; this pass is what keeps the text from crossing the
      // IPC at all.
      if (event.extra) event.extra = redactDeep(event.extra)
      if (event.breadcrumbs) {
        for (const breadcrumb of event.breadcrumbs) {
          if (breadcrumb.message) breadcrumb.message = redactDiagText(breadcrumb.message)
          if (breadcrumb.data) breadcrumb.data = redactDeep(breadcrumb.data)
        }
      }

      return event
    },
  },
  Sentry.init,
)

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

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Sentry.ErrorBoundary fallback={<CrashFallback />}>
      {/* Review #4: consume the OS "reduce motion" setting for Framer Motion
          too — "user" disables transform/layout animations (they finish
          instantly) while the media query in index.css handles the CSS side. */}
      <MotionConfig reducedMotion="user">
        <JotaiProvider>
          <Root />
        </JotaiProvider>
      </MotionConfig>
    </Sentry.ErrorBoundary>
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
