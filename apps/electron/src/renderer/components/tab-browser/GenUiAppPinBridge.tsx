/**
 * GenUiAppPinBridge - Electron-side consumer of the canvas app pin/unpin
 * requests.
 *
 * packages/ui's GenUiAppCard dispatches `craft:pin-genui-app` /
 * `craft:unpin-genui-app` CustomEvents (it lives below TabShellProvider's
 * tree but cannot import the context without a package cycle). This bridge:
 *
 * 1. Writes the audit record FIRST via Main (genui.AUDIT_APP_PIN). Main
 *    derives the session directory itself and only accepts a bundle path
 *    that resolves to the generated artifact — a failed audit fails the pin.
 * 2. Installs the app into the tab-browser launcher (persisted through the
 *    same scope derivation as every other installed app).
 * 3. Opens its tab.
 *
 * An unpin request (POO-154) removes the launcher entry and closes its tab
 * again — the reverse of step 2/3, with no Main-side write, so nothing is
 * recorded or installed by unpinning.
 *
 * The pinned app id is namespaced `gen-ui-app-<appId>` so it can never
 * collide with builtin app ids and is trivially identifiable as a
 * session-local canvas artifact.
 *
 * The bridge also owns the pinned-state mirror the cards reconcile against
 * (POO-154): every install/uninstall change is broadcast as the list of bare
 * canvas app ids, and a card's `craft:query-genui-pin-state` request is
 * answered with the current list — that is how a remounted card knows to
 * offer 取消保存到本机 instead of a second 保存到本机.
 *
 * POO-265 U5: the audit leg now goes through `browserArea.pinCanvasTab`
 * (Main forwards into the same `auditGenUiAppPin` gate the old
 * `appendGenUiAudit` used). The canvas TAB's ⋯ menu dispatches this same
 * `craft:pin-genui-app` event, so the card button and the menu item share
 * one flow end to end.
 */

import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useTabShell } from '@/context/TabShellContext'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import {
  GENUI_APP_PIN_EVENT,
  GENUI_APP_PIN_STATE_EVENT,
  GENUI_APP_PIN_STATE_QUERY_EVENT,
  GENUI_APP_UNPIN_EVENT,
  buildGenUiAppSrc,
  dispatchGenUiAppPinResult,
  dispatchGenUiAppPinState,
  dispatchGenUiAppUnpinResult,
  hasGenUiAppPinResultListener,
  onGenUiAppPinResult,
  type GenUiAppPinRequest,
  type GenUiAppPinState,
} from '@polo-ai/ui/chat/GenUiAppCard'
import { GENUI_PINNED_APP_ID_PREFIX } from '../../../shared/types'
import type { AppDefinition } from '../../../shared/tab-browser-types'
import { createHomeQuickAccessContextKey } from '@/lib/home-quick-access'
import {
  buildGenUiSourceKey,
  createSpaceRowFromCanvasApp,
  enqueuePendingGenUiSave,
  notifyGenUiMyAppsChanged,
  removePendingGenUiSave,
} from '@/lib/gen-ui-app-space-sync'

/** Bare canvas app ids of the installed pinned canvas apps (launcher order). */
function pinnedAppIdsOf(apps: AppDefinition[]): string[] {
  return apps
    .filter((app) => app.id.startsWith(GENUI_PINNED_APP_ID_PREFIX))
    .map((app) => app.id.slice(GENUI_PINNED_APP_ID_PREFIX.length))
}

/**
 * POO-265 U5 r1 (review Minor6): result listeners are claimed per requestId
 * — a CARD registers its listener BEFORE dispatching, so a pin request that
 * arrives UNCLAIMED is the canvas tab's ⋯ menu 「保存到本机」 dispatch
 * (RightSidebarPane fires it without a listener). Surface exactly those
 * failures as a toast (the existing pin-failure copy); a card's failure keeps
 * the card's own inline error and must not double-toast. Exported for tests.
 */
export function watchUnclaimedPinFailure(request: { requestId: string }, onFailed: () => void): void {
  if (hasGenUiAppPinResultListener(request.requestId)) return
  const unsubscribe = onGenUiAppPinResult(request.requestId, (result) => {
    unsubscribe()
    if (!result.ok) onFailed()
  })
}

export function GenUiAppPinBridge() {
  const { t } = useTranslation()
  const { installApp, openApp, removeApp, installedApps } = useTabShell()
  // POO-539 (Q10-B): the committed space scope + kind — the unified save
  // also lands the app in the space list of an ENTERPRISE space (a personal
  // space's self-made apps stay device-local, spec D6). Refs keep the window
  // listener stable across scope transitions; the save reads the scope at
  // click time and the trusted side re-proves the fence anyway.
  const spaceContext = useOptionalProductSpaceContext()
  const appShell = useOptionalAppShellContext()
  const scopeRef = useRef<{ accountId: string; workspaceId: string; productSpaceId: string } | null>(null)
  const spaceKindRef = useRef<'personal' | 'enterprise' | null>(null)
  const contextKeyRef = useRef<string | null>(null)
  scopeRef.current = spaceContext?.accountId && appShell?.activeWorkspaceId && spaceContext.activeProductSpaceId
    ? {
        accountId: spaceContext.accountId,
        workspaceId: appShell.activeWorkspaceId,
        productSpaceId: spaceContext.activeProductSpaceId,
      }
    : null
  spaceKindRef.current = spaceContext?.activeProductSpace?.kind ?? null
  // The pending-save queue's per-account+space context — the SAME wrapped key
  // the publish bridge enqueues under and the space-sync bridge drains.
  contextKeyRef.current = spaceContext?.productSpaceContextKey
    ? createHomeQuickAccessContextKey(spaceContext.productSpaceContextKey)
    : null
  // Refs keep the window listener stable across renders (no re-subscribe churn
  // when the installed-apps list changes underneath a pending pin).
  const installAppRef = useRef(installApp)
  const openAppRef = useRef(openApp)
  const removeAppRef = useRef(removeApp)
  const installedAppsRef = useRef(installedApps)
  installAppRef.current = installApp
  openAppRef.current = openApp
  removeAppRef.current = removeApp
  installedAppsRef.current = installedApps

  const handlePin = useCallback(async (request: GenUiAppPinRequest) => {
    try {
      // 1. Audit before any state changes — a failed audit fails the pin so a
      //    security-relevant action can never happen unrecorded. POO-265 U5:
      //    the audit goes through `browserArea.pinCanvasTab`, which forwards
      //    into the SAME Main gate (auditGenUiAppPin) and writes the SAME
      //    audit line; `pinnedAppId` is derived Main-side from the audited
      //    appId. The canvas tab's ⋯ menu dispatches this very event, so both
      //    entry points run one identical flow.
      const audit = await window.electronAPI?.browserArea?.pinCanvasTab({
        sessionId: request.sessionId,
        app: { appId: request.appId, title: request.title, indexPath: request.indexPath, version: request.version },
      }) ?? { ok: false as const, error: 'browserArea.pinCanvasTab is unavailable' }
      if (!audit.ok) {
        throw new Error(audit.error || 'Audit write failed')
      }

      // 2. Install (or update) + open the tab. The entry file is the same
      //    bundle the inline card renders, so pinning never duplicates
      //    content into the launcher config. POO-539: the entry carries the
      //    save idempotency sourceKey (the home merge key) and the Q13-A
      //    icon pick.
      const order = installedAppsRef.current.reduce((max, app) => Math.max(max, app.order), 0) + 1
      const sourceKey = buildGenUiSourceKey(request.sessionId, request.appId)
      const app: AppDefinition = {
        id: `${GENUI_PINNED_APP_ID_PREFIX}${request.appId}`,
        name: request.title,
        url: buildGenUiAppSrc(request.indexPath, ''),
        ...(request.icon ? { icon: { glyph: request.icon.glyph, palette: request.icon.palette } } : {}),
        sourceKey,
        type: 'webapp',
        createdAt: Date.now(),
        order,
      }
      await installAppRef.current(app)
      openAppRef.current(app)

      // 3. POO-539 (Q10-B): the unified save — an ENTERPRISE space also gets
      //    the my-apps row in the same step (unpublished, owner-visible), so
      //    the home renders one merged row instead of a device-local twin.
      //    Best-effort: the local save already succeeded, so a space failure
      //    (offline, space restricted) rides the per-space pending queue the
      //    space-sync bridge drains automatically — the pin result stays ok.
      const scope = scopeRef.current
      const contextKey = contextKeyRef.current
      if (scope && contextKey && spaceKindRef.current !== 'personal') {
        try {
          await createSpaceRowFromCanvasApp(scope, {
            sessionId: request.sessionId,
            appId: request.appId,
            title: request.title,
            sourceKey,
            ...(request.icon ? { icon: { glyph: request.icon.glyph, palette: request.icon.palette } } : {}),
          })
          notifyGenUiMyAppsChanged()
        } catch {
          enqueuePendingGenUiSave(contextKey, {
            sourceKey,
            sessionId: request.sessionId,
            appId: request.appId,
            title: request.title,
            ...(request.icon ? { icon: { glyph: request.icon.glyph, palette: request.icon.palette } } : {}),
            enqueuedAt: Date.now(),
          })
        }
      }

      dispatchGenUiAppPinResult({ requestId: request.requestId, ok: true })
    } catch (error) {
      dispatchGenUiAppPinResult({
        requestId: request.requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }, [])

  // POO-154: unpin removes the launcher entry; its tabs close with it
  // (removeApp already drops them and re-homes the active tab). Idempotent —
  // unpinning an unknown app still answers ok so the card's mirror resets.
  // POO-539: the entry's pending space save (if any) dies with it — an
  // un-pinned app must not resurrect as a space row (the unpin request
  // carries the session id, so the save's sourceKey is derivable).
  const handleUnpin = useCallback(async (request: { requestId: string; sessionId?: string; appId: string }) => {
    try {
      await removeAppRef.current(`${GENUI_PINNED_APP_ID_PREFIX}${request.appId}`)
      const contextKey = contextKeyRef.current
      if (contextKey && request.sessionId) {
        removePendingGenUiSave(
          contextKey,
          buildGenUiSourceKey(request.sessionId, request.appId),
        )
      }
      dispatchGenUiAppUnpinResult({ requestId: request.requestId, ok: true })
    } catch (error) {
      dispatchGenUiAppUnpinResult({
        requestId: request.requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }, [])

  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<GenUiAppPinRequest>).detail
      if (!detail || typeof detail.requestId !== 'string') return
      // U5 r1 (review Minor6): a ⋯ menu pin failure must not vanish — see
      // watchUnclaimedPinFailure. Runs BEFORE handlePin so the one-shot
      // result subscription cannot miss the answer.
      watchUnclaimedPinFailure(detail, () => toast.error(t('genui.app.pinFailed')))
      void handlePin(detail)
    }
    const unpinListener = (event: Event) => {
      const detail = (event as CustomEvent<{ requestId?: unknown; sessionId?: unknown; appId?: unknown }>).detail
      if (!detail || typeof detail.requestId !== 'string' || typeof detail.appId !== 'string') return
      void handleUnpin({
        requestId: detail.requestId,
        ...(typeof detail.sessionId === 'string' ? { sessionId: detail.sessionId } : {}),
        appId: detail.appId,
      })
    }
    const queryListener = () => {
      broadcastPinState(pinnedAppIdsOf(installedAppsRef.current))
    }
    window.addEventListener(GENUI_APP_PIN_EVENT, listener)
    window.addEventListener(GENUI_APP_UNPIN_EVENT, unpinListener)
    window.addEventListener(GENUI_APP_PIN_STATE_QUERY_EVENT, queryListener)
    return () => {
      window.removeEventListener(GENUI_APP_PIN_EVENT, listener)
      window.removeEventListener(GENUI_APP_UNPIN_EVENT, unpinListener)
      window.removeEventListener(GENUI_APP_PIN_STATE_QUERY_EVENT, queryListener)
    }
  }, [handlePin, handleUnpin, t])

  // The mirror follows the launcher: every install/uninstall (from THIS card
  // or from the app's re-open tile under 「我的应用」 on Home) reaches every
  // mounted card through this broadcast.
  useEffect(() => {
    broadcastPinState(pinnedAppIdsOf(installedApps))
  }, [installedApps])

  return null
}

function broadcastPinState(pinnedAppIds: string[]): void {
  const detail: GenUiAppPinState = { pinnedAppIds }
  window.dispatchEvent(new CustomEvent<GenUiAppPinState>(GENUI_APP_PIN_STATE_EVENT, { detail }))
}
