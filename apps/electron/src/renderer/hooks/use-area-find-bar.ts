/**
 * POO-449 U3 (BUG-053) — the ONE find-bar block both area hosts ran
 * (RightSidebarPane and the standalone carrier used to keep duplicate
 * copies of: the find nudge handler, the query→findInPage effect, close and
 * next). The hosts keep their own `BrowserFindBar` RENDER — only the state
 * and the routing live here.
 *
 * Routing (UEV-13 parity): a ⌘F nudge opens the bar ONLY on a web tab
 * (现状); a pptx file tab bumps the `viewerFindRequestAtomFamily` nonce for
 * the PPT search panel (U6b); every other tab kind ignores the nudge —
 * ⌘F on a pdf/code/canvas tab used to summon a bar that could never match
 * (BUG-053). The query/next/close paths stay web-only: the bar only ever
 * opens on a web tab, and a switch away disarms them.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useAtomValue, useStore } from 'jotai'
import type { BrowserAreaTabInfo } from '../../shared/types'
import { browserFindResultsAtom } from '@/atoms/browser-pane'
import { viewerFindRequestAtomFamily } from '@/atoms/viewer-find'
import { resolveFindRequestTarget } from '@/components/browser/find-request-target'

/** The active-tab slice the find paths need. */
type ActiveTab = Pick<BrowserAreaTabInfo, 'id' | 'kind' | 'url' | 'title'> | null | undefined

export interface AreaFindBar {
  findOpen: boolean
  findQuery: string
  setFindQuery: (query: string) => void
  /** The active tab's findInPage mirror (the BrowserFindBar counts). */
  findResult: { matches?: number; activeMatchOrdinal?: number } | null
  /** The `onFindRequested` option for useBrowserAreaSync (stable identity). */
  handleFindRequested: () => void
  closeFindBar: () => void
  findNext: (forward: boolean) => void
}

export function useAreaFindBar(activeTab: ActiveTab): AreaFindBar {
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const findResults = useAtomValue(browserFindResultsAtom)
  // The ambient jotai provider store (the <JotaiProvider> context store) —
  // a default-store write would land where the U6b panel never reads (the
  // POO-135 r3 discipline).
  const store = useStore()

  // The nudge arrives through use-browser-area-sync's option ref — the
  // callback must read the ACTIVE tab fresh, not a mount-time snapshot.
  const activeTabRef = useRef<ActiveTab>(activeTab)
  activeTabRef.current = activeTab

  const handleFindRequested = useCallback(() => {
    const tab = activeTabRef.current
    if (!tab) return
    const target = resolveFindRequestTarget(tab)
    if (target === 'web') {
      setFindOpen(true)
      return
    }
    if (target === 'pptx') {
      store.set(viewerFindRequestAtomFamily(tab.id), (nonce) => nonce + 1)
    }
    // 'none': the nudge has no receiver on this tab kind.
  }, [store])

  // UEV-11 (POO-449 staging gap): the HOST window has no ⌘F capture source —
  // Main's before-input-event only intercepts for the BPM guest + carrier
  // windows, so ⌘F in the area host did nothing on web/pptx tabs. The capture
  // lives HERE (both area hosts run the hook). The routing above decides
  // web → bar / pptx → viewer search nonce / other → ignore; typing ⌘F inside
  // an editable target (the composer, an editor face) is not a find intent.
  // The carrier's Main side preventDefaults its own ⌘F, so its renderer never
  // sees the key — no double-trigger.
  const handleFindRequestedRef = useRef(handleFindRequested)
  handleFindRequestedRef.current = handleFindRequested
  useEffect(() => {
    const usesMetaKey = process.platform === 'darwin'
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'f' && event.key !== 'F') return
      if (event.shiftKey || event.altKey) return
      if (usesMetaKey ? !event.metaKey : !event.ctrlKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      handleFindRequestedRef.current()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [])

  // U7 ⌘F: run the search on the ACTIVE WEB tab as the query changes; closing
  // stops the search and clears the highlights (Spec D12: Esc closes). A tab
  // switch re-runs this — a non-web active tab disarms the search.
  const activeTabId = activeTab?.id ?? null
  const activeTabKind = activeTab?.kind ?? null
  useEffect(() => {
    const api = window.electronAPI?.browserPane
    const tab = activeTabRef.current
    const tabId = tab?.kind === 'web' ? tab.id : null
    if (!findOpen || !api?.findInPage || !tabId) return
    if (!findQuery.trim()) {
      api.stopFindInPage?.(tabId, 'clearSelection').catch(() => {})
      return
    }
    api.findInPage(tabId, findQuery).catch(() => {})
  }, [findQuery, findOpen, activeTabId, activeTabKind])

  const closeFindBar = useCallback(() => {
    setFindOpen(false)
    setFindQuery('')
    const tab = activeTabRef.current
    const tabId = tab?.kind === 'web' ? tab.id : null
    const api = window.electronAPI?.browserPane
    if (tabId && api?.stopFindInPage) api.stopFindInPage(tabId, 'clearSelection').catch(() => {})
  }, [])

  const findNext = useCallback((forward: boolean) => {
    const tab = activeTabRef.current
    const tabId = tab?.kind === 'web' ? tab.id : null
    const api = window.electronAPI?.browserPane
    if (!tabId || !api?.findInPage || !findQuery.trim()) return
    api.findInPage(tabId, findQuery, { findNext: true, forward }).catch(() => {})
  }, [findQuery])

  const findResult = activeTabId ? findResults.get(activeTabId) ?? null : null

  return { findOpen, findQuery, setFindQuery, findResult, handleFindRequested, closeFindBar, findNext }
}
