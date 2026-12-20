/**
 * POO-391 U6 (裁决 7) — review-B M3: the app-menu「检查更新…」outcome copy.
 *
 * Extracted from menu.ts so the three-state decision is a pure, unit-tested
 * function: a failed check (no earlier discovery to fall back on), an
 * up-to-date answer, and a found new version each get their own native dialog
 * message. Pure on purpose — no electron imports, the translate function is
 * injected (same shape as ../shared/terminal-integration.ts).
 */
import type { TFunction } from 'i18next'
import type { UpdateInfo } from '../shared/types'

/** The three outcome messages of a finished menu「检查更新」run. */
export function getUpdateCheckFeedbackMessage(info: UpdateInfo, t: TFunction): string {
  // Check failed AND nothing previously discovered —「无法检查」.
  // (When an error lands on top of an earlier 'available' discovery, the
  // review-B fix keeps the state 'available', so this branch stays honest.)
  if (info.downloadState === 'error' && !info.available) {
    return t('settings.about.menuCheckFailed')
  }
  if (!info.available) {
    return t('settings.about.menuCheckUpToDate')
  }
  return t('settings.about.menuCheckUpdateAvailable', { version: info.latestVersion })
}
