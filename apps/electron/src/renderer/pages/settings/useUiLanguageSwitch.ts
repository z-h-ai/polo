import { useCallback, useRef } from 'react'
import { toast } from 'sonner'
import { loadLanguagePack, type I18nInstance, type LanguageCode } from '@polo-ai/shared/i18n'

/** POO-420 review item 6 — shown when a language pack fails to load on an
 * explicit switch. The bilingual copy is hardcoded BY CONSTRUCTION: the pack
 * that just failed to load is the one the UI could otherwise resolve the
 * message through. */
const LANGUAGE_SWITCH_FAILED_NOTICE =
  '界面语言包加载失败，语言未切换。The UI language pack failed to load. The language was not changed.'

/**
 * POO-420 review item 3 — the explicit UI-language switch, with a monotonic
 * request sequence PER HOOK INSTANCE (per mounted page). i18next resolves a
 * superseded `changeLanguage` without switching but still invokes its
 * callback, and a slow pack load can settle long after a newer choice was
 * made — without the sequence guard a stale result would win: it would
 * switch the UI back, re-persist an old preference, re-send the IPC and
 * raise the failure toast over a language the user had already moved past
 * (reviewer's reproductions: hang-then-pick leaves UI = old language with
 * preference = B; slow-A-after-fast-B leaves UI = B with preference = A).
 * Every continuation below therefore checks it is still the LATEST request
 * before it touches anything — no switch, no persist, no IPC, no toast.
 *
 * Review item 4 mechanism: the language's pack is loaded FIRST, through the
 * lazy setup's own backend (the bounded wait and the injected fresh-url
 * recovery apply exactly like at boot), and only a really-loaded bundle is
 * switched to. The UI can never land on a language whose chunk failed, so
 * there is no switch-back path at all.
 */
export function useUiLanguageSwitch(i18n: I18nInstance): (value: LanguageCode) => void {
  const latestRequest = useRef(0)
  return useCallback(
    (value: LanguageCode): void => {
      const request = ++latestRequest.current
      void (async () => {
        try {
          await loadLanguagePack(i18n, value)
          if (request !== latestRequest.current) return // superseded while loading
          await i18n.changeLanguage(value)
          if (request !== latestRequest.current) return // superseded while switching
        } catch {
          // A stale failure is silent: the user has already chosen another
          // language, so no failure toast over their newer choice, no
          // switch-back (the UI never left the language they had). The one
          // diagnostic warn already came from the failed backend read.
          if (request !== latestRequest.current) return
          toast.error(LANGUAGE_SWITCH_FAILED_NOTICE)
          return
        }
        // Success: persist the explicit user choice and tell the main process
        // (the renderer no longer uses i18next LanguageDetector auto-caching).
        // eslint-disable-next-line polo-ai/no-localstorage -- i18next language cache key; read back at boot in main.tsx
        window.localStorage.setItem('i18nextLng', value)
        window.electronAPI?.changeLanguage?.(value)
      })()
    },
    [i18n],
  )
}
