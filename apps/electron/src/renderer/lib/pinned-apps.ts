import type { TFunction } from 'i18next'
import { GENUI_PINNED_APP_ID_PREFIX } from '../../shared/types'
import type { AppDefinition } from '../../shared/tab-browser-types'

/**
 * POO-340 — the row model for the device-local apps (保存到本机, ex 固定到
 * 标签页) rendered FIRST in the Home「我的应用」grid.
 *
 * A device-local app is a session-local generate_app artifact the user saved
 * to this device. Its tab is closable like any web tab, and closing it must
 * never orphan the app: the merged grid is the device-local re-open entry,
 * independent of the catalog directory's loading/denied/offline phases (the
 * local list is a local fact, always authoritative when non-empty). The
 * remove action removes the launcher entry and closes its tabs through the
 * same TabShell path the transcript card's 取消保存到本机 uses, so both
 * surfaces and the cards' saved-state mirror stay one truth.
 */

/** The launcher ids the local items own (the pin bridge's shared prefix). */
export function isPinnedCanvasApp(app: AppDefinition): boolean {
  return app.id.startsWith(GENUI_PINNED_APP_ID_PREFIX)
}

/** Pure row model so the grid keeps the selection testable without Jotai. */
export function selectPinnedCanvasApps(apps: AppDefinition[]): AppDefinition[] {
  return apps.filter(isPinnedCanvasApp)
}

/** Display name: the saved title the bridge recorded at save time. */
export function pinnedCanvasAppLabel(app: AppDefinition, t: TFunction): string {
  return app.name || t('homeApps.canvas.fallbackName')
}
