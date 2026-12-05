/**
 * POO-265 U4b — the browserPane event surface that SURVIVES the right-pane
 * switch to the browser area. It replaces the presentation half of the old
 * `use-sidebar-browser-sync` (OPEN_REQUESTED embed, popup-return bookkeeping,
 * terminate / 「结束浏览器」— all retired with the legacy sidebar chain,
 * Spec D4); what remains is everything the PRODUCT still needs:
 *
 * - mirrors list / state-changed / removed into atoms/browser-pane.ts — the
 *   instance facts the nav row reads for the ACTIVE area tab (loading /
 *   history flags live on the instance, not on `BrowserAreaInfo`) and the
 *   surfaces the plan keeps untouched (ToolbarStatusSlot, the playground
 *   tab strip) consume the same atoms;
 * - element-picker outcomes: picked → append to the target session's draft
 *   (switching to that session first), cancelled → clear the armed state
 *   (+ toast on navigation or chat switch), unavailable → explicit refusal
 *   toast (POO-135);
 * - product-closure U11: terminal download outcomes → toast with a
 *   reveal-in-folder action;
 * - switching chats while a picker is armed cancels it — the target never
 *   silently re-points at another chat.
 *
 * Mounted ONCE at the AppShell layer (always-mounted) so the subscriptions
 * survive narrow viewports and a closed right pane.
 */

import { useCallback, useEffect, useRef } from 'react'
import { useSetAtom, useStore } from 'jotai'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { BrowserElementPickerEvent, BrowserDownloadUiEvent } from '../../shared/types'
import {
  browserInstancesMapAtom,
  removeBrowserInstanceAtom,
  setBrowserInstancesAtom,
  updateBrowserInstanceAtom,
  setBrowserFindResultAtom,
} from '@/atoms/browser-pane'
import {
  activeElementPickingAtom,
  elementDraftRefsAtomFamily,
} from '@/atoms/sidebar-browser'
import { queuePendingFocusForSession } from '@/components/app-shell/input/focus-input-events'

interface UseBrowserPaneEventsOptions {
  currentSessionId: string | null
  activeWorkspaceId: string | null
  remoteWorkspaceId: string | null
  /** Switch the app's selected chat session (used when a pick lands elsewhere). */
  onSelectSession: (sessionId: string) => void
}

/**
 * product-closure U11: the download toast. Success and failure both carry the
 *「打开所在文件夹」action; the file path is the exact one Main reported.
 */
function showDownloadToast(t: (key: string, options?: Record<string, unknown>) => string, event: BrowserDownloadUiEvent): void {
  const reveal = {
    label: t('browserDownload.showInFolder'),
    onClick: () => {
      void window.electronAPI?.showInFolder?.(event.savePath).catch(() => {})
    },
  }
  if (event.state === 'completed') {
    toast.success(t('browserDownload.completed', { filename: event.filename }), { action: reveal })
    return
  }
  toast.error(t('browserDownload.failed', { filename: event.filename }), { action: reveal })
}

export function useBrowserPaneEvents({
  currentSessionId,
  activeWorkspaceId,
  remoteWorkspaceId,
  onSelectSession,
}: UseBrowserPaneEventsOptions): void {
  const { t } = useTranslation()
  const setInstances = useSetAtom(setBrowserInstancesAtom)
  // POO-265 U7: the find bar's counter mirror.
  const setFindResult = useSetAtom(setBrowserFindResultAtom)
  const updateInstance = useSetAtom(updateBrowserInstanceAtom)
  const removeInstance = useSetAtom(removeBrowserInstanceAtom)
  // The ambient jotai store (the <JotaiProvider> context store) — NOT
  // getDefaultStore(): the production provider creates its own store, so
  // writes to the default store are invisible to useAtomValue readers
  // (POO-135 r3). Callbacks reach it through a ref so they never act on a
  // stale closure, same discipline as onSelectSessionRef below.
  const store = useStore()
  const storeRef = useRef(store)
  storeRef.current = store
  const onSelectSessionRef = useRef(onSelectSession)
  onSelectSessionRef.current = onSelectSession
  const currentSessionIdRef = useRef(currentSessionId)
  currentSessionIdRef.current = currentSessionId

  // Initial mirror + event subscriptions. Handlers read fresh state through
  // the context store (via storeRef) so callbacks never act on stale closures.
  useEffect(() => {
    const api = window.electronAPI?.browserPane
    if (!api?.list || !window.electronAPI.isChannelAvailable?.('browser-pane:list')) return

    let disposed = false
    void api.list().then((instances) => {
      if (!disposed) setInstances(instances)
    }).catch(() => {})

    const offState = api.onStateChanged((info) => {
      updateInstance(info)
    })

    const offRemoved = api.onRemoved((id) => {
      removeInstance(id)
      const store = storeRef.current
      const picking = store.get(activeElementPickingAtom)
      if (picking?.instanceId === id) store.set(activeElementPickingAtom, null)
    })

    const offPicker = api.onElementPickerEvent?.((event) => {
      handlePickerEvent(event)
    }) ?? (() => {})

    // Terminal download outcomes → toast with a reveal-in-folder action. Both
    // persistence paths toast the same way: session-bound instances
    // (sessions/<id>/downloads/) and manual windows (OS Downloads folder) —
    // the savePath in the event is authoritative. Workspace scoping mirrors
    // the legacy hook: an instance owned by another workspace is not toasted
    // here (unknown/legacy instances still pass).
    const offDownload = api.onDownloadEvent?.((event) => {
      const instance = storeRef.current.get(browserInstancesMapAtom).get(event.instanceId)
      if ((activeWorkspaceId || remoteWorkspaceId) && instance?.workspaceId &&
          instance.workspaceId !== activeWorkspaceId && instance.workspaceId !== remoteWorkspaceId) return
      showDownloadToast(t, event)
    }) ?? (() => {})

    // POO-265 U7: findInPage results land in the mirror for the find bar.
    const offFindResult = api.onFindResult?.((result) => setFindResult(result)) ?? (() => {})

    return () => {
      disposed = true
      offState()
      offRemoved()
      offPicker()
      offDownload()
      offFindResult()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWorkspaceId, remoteWorkspaceId, removeInstance, setInstances, t, updateInstance])

  const appendDraftReference = useCallback((sessionId: string, event: Extract<BrowserElementPickerEvent, { kind: 'picked' }>) => {
    const store = storeRef.current
    const family = elementDraftRefsAtomFamily(sessionId)
    store.set(family, [...store.get(family), event.reference])
  }, [])

  const handlePickerEvent = useCallback((event: BrowserElementPickerEvent) => {
    const store = storeRef.current
    if (event.kind === 'picked') {
      const target = event.reference.sessionId
      if (target) {
        appendDraftReference(target, event)
      }
      store.set(activeElementPickingAtom, null)
      if (target && target !== currentSessionIdRef.current) {
        queuePendingFocusForSession(target)
        onSelectSessionRef.current(target)
      }
      return
    }

    if (event.kind === 'unavailable') {
      toast.warning(
        event.reason === 'iframe'
          ? t('browserPane.elementPicker.unavailableFrame')
          : t('browserPane.elementPicker.unavailableGeneric'),
      )
      return
    }

    // cancelled: user Esc is silent; host transitions (embed/park) are
    // visible on their own; navigation gets an explicit toast because the
    // page the user was picking on is gone. Only a cancellation from the
    // ARMED instance clears the UI — a stale event from a previous instance
    // must not clear a newer picker (POO-135 r1).
    if (event.reason === 'navigation') {
      const picking = store.get(activeElementPickingAtom)
      if (picking?.instanceId === event.instanceId) store.set(activeElementPickingAtom, null)
      toast.info(t('browserPane.elementPicker.cancelledNavigation'))
      return
    }
    const picking = store.get(activeElementPickingAtom)
    if (picking?.instanceId === event.instanceId) store.set(activeElementPickingAtom, null)
  }, [appendDraftReference, t])

  // Switching chats while a picker is armed cancels it — the target never
  // silently re-points at another chat.
  useEffect(() => {
    if (!currentSessionId) return
    const store = storeRef.current
    const picking = store.get(activeElementPickingAtom)
    if (!picking || picking.originSessionId === currentSessionId) return
    store.set(activeElementPickingAtom, null)
    void window.electronAPI?.browserPane?.setElementPicking?.(picking.instanceId, false).catch(() => {})
    toast.info(t('browserPane.elementPicker.cancelledSwitchChat'))
  }, [currentSessionId, t])
}
