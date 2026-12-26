/**
 * GenUiAppSpaceSyncBridge - POO-539 (Q10-B) — the automatic completion of
 * self-made app saves that could not reach the space.
 *
 * Two flows land here:
 *
 * 1. THE PENDING QUEUE (联网后自动重试): a save whose space leg failed
 *    (offline, space restricted) enqueued itself under the CURRENT
 *    account+space context (`gen-ui-app-space-sync`). This bridge drains the
 *    queue whenever the space side can answer again — on mount (deferred, so
 *    the first screen never waits on it), when the browser reports the
 *    network back, and whenever the committed scope changes. Each entry
 *    re-packages the session bundle in Main (trust-gated, ids only) and
 *    creates the space row; the sourceKey keeps it idempotent (a re-save of
 *    an existing row lands as a new VERSION) and lets the home merge fold
 *    the device-local entry and the space row into ONE row the moment both
 *    exist. The first failed entry stops the drain — a dead network must not
 *    burn the whole queue — and its attempt is recorded for the next pass.
 *
 * 2. THE ONE-SHOT LEGACY MIGRATION (存量「仅本机」): on the first successful
 *    drain for a context, every device-local canvas row that predates the
 *    sourceKey is planned (`planLegacyLocalAppMigration`) — rows whose space
 *    row already exists are rekeyed in place (pure local write, no network),
 *    the rest are enqueued into the SAME queue and drained in this pass.
 *    A one-shot marker keeps the pass from re-running every load; the marker
 *    is only written AFTER a plan over the HYDRATED launcher, so an empty
 *    launcher can never mark rows migrated. A row whose bundle no longer
 *    parses (or whose session Main no longer knows) simply fails its create
 *    and stays device-local — the honest failure the spec allows.
 *
 * Every successful create notifies the home (`GENUI_MYAPPS_CHANGED_EVENT`)
 * so the 我的应用 list re-reads and the merge folds the rows immediately.
 */

import { useCallback, useEffect, useRef } from 'react'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import { useTabShell } from '@/context/TabShellContext'
import { GENUI_PINNED_APP_ID_PREFIX } from '../../../shared/types'
import type { AppDefinition } from '../../../shared/tab-browser-types'
import { createHomeQuickAccessContextKey } from '@/lib/home-quick-access'
import {
  GENUI_MYAPPS_CHANGED_EVENT,
  createSpaceRowFromCanvasApp,
  enqueuePendingGenUiSave,
  loadGenUiLegacyMigrationDone,
  loadPendingGenUiSaves,
  markGenUiLegacyMigrationDone,
  markPendingGenUiSaveAttempt,
  notifyGenUiMyAppsChanged,
  planLegacyLocalAppMigration,
  removePendingGenUiSave,
} from '@/lib/gen-ui-app-space-sync'

/** The mount deferral: the drain (and with it the one-shot migration) never
 * competes with the first screen (Q10-B: 不阻塞首屏). */
const SPACE_SYNC_STARTUP_DEFER_MS = 2_500

export function GenUiAppSpaceSyncBridge() {
  const spaceContext = useOptionalProductSpaceContext()
  const appShell = useOptionalAppShellContext()
  const { installedApps, installApp, isReady } = useTabShell()

  const scopeRef = useRef<{ accountId: string; workspaceId: string; productSpaceId: string } | null>(null)
  const contextKeyRef = useRef<string | null>(null)
  scopeRef.current = spaceContext?.accountId && appShell?.activeWorkspaceId && spaceContext.activeProductSpaceId
    ? {
        accountId: spaceContext.accountId,
        workspaceId: appShell.activeWorkspaceId,
        productSpaceId: spaceContext.activeProductSpaceId,
      }
    : null
  contextKeyRef.current = spaceContext?.productSpaceContextKey
    ? createHomeQuickAccessContextKey(spaceContext.productSpaceContextKey)
    : null
  const installedAppsRef = useRef(installedApps)
  const installAppRef = useRef(installApp)
  installedAppsRef.current = installedApps
  installAppRef.current = installApp
  // Single-flight: 'online' storms and scope switches must not stack drains.
  const drainingRef = useRef(false)

  const drain = useCallback(async (): Promise<void> => {
    const scope = scopeRef.current
    const contextKey = contextKeyRef.current
    if (!scope || !contextKey || drainingRef.current) return
    drainingRef.current = true
    try {
      // The space list is the reachability probe AND the merge index: a dead
      // network throws here and the whole pass stops before touching
      // anything.
      const response = await window.electronAPI.myAppsList(scope)
      const spaceApps = response.apps

      // One-shot legacy migration (存量「仅本机」→ 空间), planned over the
      // HYDRATED launcher — the ready gate below keeps an empty launcher
      // from marking anything migrated.
      if (isReady && !loadGenUiLegacyMigrationDone(contextKey)) {
        const plan = planLegacyLocalAppMigration(installedAppsRef.current, spaceApps)
        for (const item of plan.rekey) {
          // A pure local write: the entry gains its sourceKey and the home
          // merge folds it into the existing space row. Idempotent.
          await installAppRef.current({ ...item.app, sourceKey: item.sourceKey })
        }
        for (const save of plan.enqueue) {
          enqueuePendingGenUiSave(contextKey, save)
        }
        markGenUiLegacyMigrationDone(contextKey)
        if (plan.rekey.length > 0) notifyGenUiMyAppsChanged()
      }

      // Drain the pending saves, newest-last (enqueue order). The FIRST
      // failed entry stops this pass — its attempt is recorded and the next
      // trigger retries it (and the rest) from the front.
      for (const save of loadPendingGenUiSaves(contextKey)) {
        try {
          await createSpaceRowFromCanvasApp(scope, save)
          removePendingGenUiSave(contextKey, save.sourceKey)
          // Fold the local twin in: a legacy-enqueued row has no sourceKey
          // yet — write it so the home merge renders ONE row.
          const localApp = installedAppsRef.current.find(
            (candidate): candidate is AppDefinition =>
              candidate.id === `${GENUI_PINNED_APP_ID_PREFIX}${save.appId}`,
          )
          if (localApp && !localApp.sourceKey) {
            await installAppRef.current({ ...localApp, sourceKey: save.sourceKey })
          }
          notifyGenUiMyAppsChanged()
        } catch {
          markPendingGenUiSaveAttempt(contextKey, save.sourceKey)
          break
        }
      }
    } catch {
      // Unreachable space (offline / sign-in): nothing to do this pass — the
      // queue is durable and the next trigger re-probes.
    } finally {
      drainingRef.current = false
    }
  }, [isReady])

  // Triggers: deferred startup (per committed scope), the browser's
  // back-online report, and a re-drain nudge fired after the queue gains an
  // entry while already online (a restricted-space save that recovered).
  useEffect(() => {
    const timer = window.setTimeout(() => { void drain() }, SPACE_SYNC_STARTUP_DEFER_MS)
    const onOnline = () => { void drain() }
    const onChanged = () => { void drain() }
    window.addEventListener('online', onOnline)
    window.addEventListener(GENUI_MYAPPS_CHANGED_EVENT, onChanged)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('online', onOnline)
      window.removeEventListener(GENUI_MYAPPS_CHANGED_EVENT, onChanged)
    }
  }, [drain])

  return null
}
