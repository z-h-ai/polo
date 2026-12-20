/**
 * POO-420 review item 2 — the renderer boot's two "i18n-boot" failure reports
 * and the fatal fallback page, extracted from `main.tsx` so the
 * capture-BEFORE-console order is unit-testable (main.tsx itself cannot be
 * imported in a bun test: its module scope starts the whole app graph and the
 * Tailwind entry CSS). Both sites report through the error-reporting facade
 * with the `errorSource: i18n-boot` tag.
 */
import { captureException } from './error-reporting'

// POO-420 review item 6: the boot-time copy for the fatal lazy-pack failure
// page is hardcoded bilingual BY CONSTRUCTION — the preferred language's pack
// just failed to load, so a locale key could not be trusted to resolve it.
const FATAL_PACK_FAILURE_ZH = '应用界面文件加载失败，应用文件可能已损坏，请重新安装 Polo。'
const FATAL_PACK_FAILURE_EN = 'The application UI files failed to load and may be corrupted. Please reinstall Polo.'

/**
 * Review item 6 — the English fallback itself failed to load (an English
 * boot with a broken en chunk, or both the initial language and English
 * broken). Mounting would render a screen of raw keys, so the app is NOT
 * mounted: the `#_boot_splash` placeholder is removed and a minimal bilingual
 * error page is rendered into `#root` instead, and the failure is reported
 * once through the error-reporting facade.
 *
 * Review item 2 — the capture comes FIRST, before the `console.error`:
 * Sentry's console integration promotes every `console.error(Error)` into its
 * own exception event and marks that error object captured synchronously, so
 * a capture issued after the log is dropped as "already captured" and only
 * the untagged console-mechanism event would reach reporting (the same root
 * cause commit 3c397cc54 fixed for InputErrorBoundary).
 */
export function renderFatalI18nBootError(error: unknown): void {
  captureException(error, { tags: { errorSource: 'i18n-boot' } })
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
}

/**
 * The `.catch` behind the boot chain in `main.tsx` (round 2 C4): the chain had
 * no further handler — a throw from the mount path (or from the fatal-error
 * page itself) used to vanish. This one must stay loud, locally and in
 * reporting. Review item 2: same capture-before-console order as
 * {@link renderFatalI18nBootError}, for the same reason.
 */
export function reportPostSettleBootFailure(error: unknown): void {
  captureException(error, { tags: { errorSource: 'i18n-boot' } })
  console.error('[main] the renderer boot failed after the i18n setup settled', error)
}
