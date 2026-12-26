/**
 * GenUiAppPublishBridge - Electron-side consumer of the canvas app SAVE
 * request (POO-205: 保存到空间; POO-539 Q10-B makes it the UNIFIED save —
 * the device-local entry is created in the same step, so「保存后即进空间」
 * holds and a save never renders as two home rows).
 *
 * packages/ui's GenUiAppCard dispatches `craft:publish-genui-app`
 * CustomEvents (event name and payload shape unchanged — same decoupling as
 * the pin bridge; the card now also carries indexPath/version/icon). This
 * bridge orchestrates the save chain:
 *
 * 1. DEVICE-LOCAL ENTRY (offline-usable, POO-539): the same audit + install
 *    gate the pin bridge runs (browserArea.pinCanvasTab → Main's
 *    auditGenUiAppPin), then the launcher entry — carrying the sourceKey and
 *    the Q13-A icon spec. A personal space (or an absent committed scope)
 *    stops here BY DESIGN: a personal space's self-made apps are
 *    device-local only (spec D6) and there is no space to save into.
 * 2. `genui.PUBLISH_APP_AS_ARTIFACT` (Main): trust-check the session identity
 *    (the request carries ids only, never paths), then collect → policy-gate
 *    → zip the bundle into a Main-owned temp file, append the audit line, and
 *    return the temp path once. A failed audit or policy check fails the save
 *    before any bytes move.
 * 3. `myApps.CREATE` (myapps:create): the trusted side reads the packaged ZIP
 *    from the temp path, re-validates it and uploads it into the CURRENT
 *    committed space's my-apps list — unpublished, owner-visible only. The
 *    sourceKey makes a re-save land as a new VERSION of one row.
 *
 * The sourceKey ties BOTH artifacts together (`genui:<sessionId>:<appId>`),
 * so the home merge renders one row the moment both exist.
 *
 * A failed step answers with a stable `errorCode` (POO-154) so the card can
 * localize; the raw message stays diagnostics-only in the error tooltip. A
 * space-leg failure AFTER the device-local entry landed is not a dead end:
 * the entry stays and the save rides the per-space pending queue the
 * space-sync bridge drains automatically once the space answers again
 * (`queuedLocally` on the result — the card says so instead of a bare
 * failure).
 *
 * POO-341: the app tab's ⋯ menu 「保存到空间」 dispatches this same
 * `craft:publish-genui-app` event WITHOUT a result listener (the inline cards
 * register theirs before dispatching) — its result used to vanish. The
 * bridge claims only UNCLAIMED requestIds (`watchUnclaimedPublishResult`,
 * the GenUiAppPinBridge pattern) and toasts their outcome — success (已保存 /
 * 已保存为新版本), the queued-offline state and failure alike, reusing the
 * existing `genui.app.*` copy. Claimed (card-initiated) requests keep the
 * card's own inline result state and never toast.
 */

import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import { useTabShell } from '@/context/TabShellContext'
import { GENUI_PINNED_APP_ID_PREFIX } from '../../../shared/types'
import { createHomeQuickAccessContextKey } from '@/lib/home-quick-access'
import {
  buildGenUiSourceKey,
  createSpaceRowFromCanvasApp,
  enqueuePendingGenUiSave,
  notifyGenUiMyAppsChanged,
} from '@/lib/gen-ui-app-space-sync'
import {
  GENUI_APP_PUBLISH_EVENT,
  buildGenUiAppSrc,
  dispatchGenUiAppPublishResult,
  hasGenUiAppPublishResultListener,
  onGenUiAppPublishResult,
  type GenUiAppPublishErrorCode,
  type GenUiAppPublishRequest,
  type GenUiAppPublishResult,
} from '@polo-ai/ui/chat/GenUiAppCard'

/** A failed save step carrying its stable, localizable failure class. */
class PublishStepError extends Error {
  readonly errorCode: GenUiAppPublishErrorCode
  constructor(message: string, errorCode: GenUiAppPublishErrorCode) {
    super(message)
    this.errorCode = errorCode
  }
}

/**
 * POO-341: claim one save requestId for result reporting when NO card
 * registered a listener first (the ⋯ menu dispatch). The one-shot
 * subscription hands the outcome to `onResult` — success AND failure —
 * exactly once; a card's claimed request is left to the card. Exported for
 * tests.
 */
export function watchUnclaimedPublishResult(
  request: { requestId: string },
  onResult: (result: GenUiAppPublishResult) => void,
): void {
  if (hasGenUiAppPublishResultListener(request.requestId)) return
  const unsubscribe = onGenUiAppPublishResult(request.requestId, (result) => {
    unsubscribe()
    onResult(result)
  })
}

export function GenUiAppPublishBridge() {
  const { t } = useTranslation()
  // The committed scope triple (account + window workspace + active space),
  // read the same way every other renderer caller assembles it. Refs keep
  // the window listener stable across scope transitions; the save reads the
  // scope at click time and the trusted side re-proves the fence anyway.
  const spaceContext = useOptionalProductSpaceContext()
  const appShell = useOptionalAppShellContext()
  const { installedApps, installApp } = useTabShell()
  const scopeRef = useRef<{
    accountId: string
    workspaceId: string
    productSpaceId: string
  } | null>(null)
  const spaceKindRef = useRef<'personal' | 'enterprise' | null>(null)
  const contextKeyRef = useRef<string | null>(null)
  scopeRef.current = spaceContext?.accountId
    && appShell?.activeWorkspaceId
    && spaceContext.activeProductSpaceId
    ? {
        accountId: spaceContext.accountId,
        workspaceId: appShell.activeWorkspaceId,
        productSpaceId: spaceContext.activeProductSpaceId,
      }
    : null
  spaceKindRef.current = spaceContext?.activeProductSpace?.kind ?? null
  // The pending-save queue's per-account+space context — the SAME wrapped key
  // the space-sync bridge drains and the home page mutates, so one queue
  // serves every surface.
  contextKeyRef.current = spaceContext?.productSpaceContextKey
    ? createHomeQuickAccessContextKey(spaceContext.productSpaceContextKey)
    : null
  // The local install legs read the launcher at click time through refs so
  // the window listener stays stable across list changes.
  const installedAppsRef = useRef(installedApps)
  const installAppRef = useRef(installApp)
  installedAppsRef.current = installedApps
  installAppRef.current = installApp

  const handlePublish = useCallback(async (request: GenUiAppPublishRequest) => {
    try {
      // A3b idempotency: the same canvas re-saves as a new version of one
      // row (admin answers 200) instead of a duplicate row — and the same
      // key ties the device-local entry to the space row for the home merge
      // (POO-539).
      const sourceKey = buildGenUiSourceKey(request.sessionId, request.appId)

      // ── 1. Device-local entry (offline-usable; personal spaces stop here) ──
      // The SAME audit gate the pin flow runs: Main derives the session
      // directory itself and only accepts a bundle path that resolves to the
      // generated artifact — a failed audit leaves NO local entry (the space
      // leg below still runs; the entry is the offline affordance, not the
      // save's authority).
      let localInstalled = false
      if (request.indexPath) {
        const audit = await window.electronAPI?.browserArea?.pinCanvasTab({
          sessionId: request.sessionId,
          app: { appId: request.appId, title: request.title, indexPath: request.indexPath, version: request.version },
        }) ?? { ok: false as const, error: 'browserArea.pinCanvasTab is unavailable' }
        if (audit.ok) {
          const order = installedAppsRef.current.reduce((max, app) => Math.max(max, app.order), 0) + 1
          await installAppRef.current({
            id: `${GENUI_PINNED_APP_ID_PREFIX}${request.appId}`,
            name: request.title,
            url: buildGenUiAppSrc(request.indexPath, ''),
            icon: request.icon,
            sourceKey,
            type: 'webapp',
            createdAt: Date.now(),
            order,
          })
          localInstalled = true
        }
      }

      // ── 2/3. Package in Main + save into the CURRENT committed space ──────
      // A personal space never saves into a space list (spec D6: self-made
      // apps stay device-local there). A missing committed scope behaves the
      // same way: the save is its local leg. Without a device-local entry
      // neither context could save anything — answer the plain failure
      // instead of a hollow success.
      const spaceKind = spaceKindRef.current
      if (spaceKind === 'personal') {
        if (localInstalled) {
          dispatchGenUiAppPublishResult({
            requestId: request.requestId,
            ok: true,
            savedAsNewVersion: false,
          })
          return
        }
        throw new PublishStepError(
          'A personal space saves self-made apps to this device only, and no device-local entry could be created',
          'save-failed',
        )
      }
      const scope = scopeRef.current
      if (!scope) {
        if (localInstalled) {
          dispatchGenUiAppPublishResult({
            requestId: request.requestId,
            ok: true,
            savedAsNewVersion: false,
          })
          return
        }
        throw new PublishStepError(
          'No committed ProductSpace scope is available to save into',
          'no-active-space',
        )
      }
      let savedAsNewVersion = false
      try {
        ({ savedAsNewVersion } = await createSpaceRowFromCanvasApp(scope, {
          sessionId: request.sessionId,
          appId: request.appId,
          title: request.title,
          sourceKey,
          icon: request.icon,
        }))
      } catch (error) {
        // Q10-B: the space leg failed (offline, space restricted) but the
        // device-local entry stands — keep it and queue the space leg for
        // the automatic retry. The result answers ok:false with
        // `queuedLocally` so the card (and the ⋯-menu toast) say the save
        // is deferred, not lost. Without a queueable context (no committed
        // space → no per-space queue) the plain failure answer applies.
        if (localInstalled && contextKeyRef.current) {
          enqueuePendingGenUiSave(contextKeyRef.current, {
            sourceKey,
            sessionId: request.sessionId,
            appId: request.appId,
            title: request.title,
            ...(request.icon ? { icon: { glyph: request.icon.glyph, palette: request.icon.palette } } : {}),
            enqueuedAt: Date.now(),
          })
          dispatchGenUiAppPublishResult({
            requestId: request.requestId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            errorCode: error instanceof PublishStepError ? error.errorCode : 'save-failed',
            queuedLocally: true,
          })
          return
        }
        throw error
      }
      // Both artifacts exist under one sourceKey — tell the home to re-read
      // its 我的应用 list so the merge folds the rows immediately.
      notifyGenUiMyAppsChanged()
      dispatchGenUiAppPublishResult({
        requestId: request.requestId,
        ok: true,
        // A3b idempotency verdict: the admin answers 200 for a re-save of a
        // known sourceKey (new VERSION) and 201 for a new row.
        savedAsNewVersion,
      })
    } catch (error) {
      dispatchGenUiAppPublishResult({
        requestId: request.requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        // The shared create chain tags its packaging leg failures with the
        // stable errorCode property; the bridge's own PublishStepError and
        // any foreign error keep their class (or the generic one).
        errorCode: error instanceof PublishStepError
          ? error.errorCode
          : ((error as { errorCode?: unknown }).errorCode === 'packaging-failed'
            ? 'packaging-failed'
            : 'save-failed'),
      })
    }
  }, [])

  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<GenUiAppPublishRequest>).detail
      if (!detail || typeof detail.requestId !== 'string') return
      // POO-341: an unclaimed save (the app tab's ⋯ menu 「保存到空间」)
      // reports its outcome as a toast — same claim pattern as the pin
      // bridge's watchUnclaimedPinFailure, but successes speak too (the menu
      // has no inline result state). Runs BEFORE handlePublish so the
      // one-shot result subscription cannot miss the answer.
      watchUnclaimedPublishResult(detail, (result) => {
        if (result.ok) {
          toast.success(t(result.savedAsNewVersion ? 'genui.app.savedAsNewVersion' : 'genui.app.savedToMyApps'))
          return
        }
        if (result.queuedLocally) {
          toast.info(t('genui.app.saveQueuedOffline'))
          return
        }
        toast.error(
          result.errorCode === 'no-active-space'
            ? t('genui.app.saveErrorNoSpace')
            : result.errorCode === 'packaging-failed'
              ? t('genui.app.saveErrorPackage')
              : t('genui.app.saveFailed'),
        )
      })
      void handlePublish(detail)
    }
    window.addEventListener(GENUI_APP_PUBLISH_EVENT, listener)
    return () => window.removeEventListener(GENUI_APP_PUBLISH_EVENT, listener)
  }, [handlePublish, t])

  return null
}
