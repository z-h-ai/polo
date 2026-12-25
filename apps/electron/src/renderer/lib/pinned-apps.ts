import type { TFunction } from 'i18next'
import { GENUI_PINNED_APP_ID_PREFIX } from '../../shared/types'
import type { AppDefinition } from '../../shared/tab-browser-types'
import type { MyAppSummary } from '@polo-ai/shared/protocol'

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

/**
 * POO-539 (Q9-A/M16) — the home merge of a self-made app's device-local row
 * and its SPACE row. The共同键 is the save idempotency `sourceKey`
 * (`genui:<sessionId>:<appId>`; `MyAppSummary.sourceKey` rides the admin wire
 * since POL-397, and the device-local AppDefinition carries it since this
 * card). The rule the spec fixes: the SAME sourceKey renders ONE row — the
 * SPACE row wins (it carries publish state and version) and the local copy
 * rides along as its offline-openable twin. Rows without a sourceKey (pre-
 * POO-539 local saves) are never force-merged here — the one-shot legacy
 * migration backfills their sourceKey, after which this merge applies.
 *
 * Pure so the grid stays testable without Jotai; returns the local rows that
 * still render as their own cards (`visibleLocalApps` — every row the space
 * list does not already cover) plus the sourceKey → local-app index the
 * space rows read their local twin from.
 */
export function mergeLocalAppsWithSpaceApps(
  localApps: readonly AppDefinition[],
  spaceApps: readonly Pick<MyAppSummary, 'sourceKey'>[],
): {
  visibleLocalApps: AppDefinition[]
  localBySourceKey: Map<string, AppDefinition>
} {
  const spaceSourceKeys = new Set<string>()
  for (const app of spaceApps) {
    if (app.sourceKey) spaceSourceKeys.add(app.sourceKey)
  }
  const visibleLocalApps: AppDefinition[] = []
  const localBySourceKey = new Map<string, AppDefinition>()
  for (const app of localApps) {
    if (app.sourceKey) localBySourceKey.set(app.sourceKey, app)
    if (app.sourceKey && spaceSourceKeys.has(app.sourceKey)) continue
    visibleLocalApps.push(app)
  }
  return { visibleLocalApps, localBySourceKey }
}
