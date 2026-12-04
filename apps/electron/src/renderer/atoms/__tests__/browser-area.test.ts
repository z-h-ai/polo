/**
 * POO-265 U4a — browser AREA atoms: mirror transforms, selectors and the
 * optimistic drag ordering rules. Pure-function tests over real jotai atoms
 * (same style as browser-pane.test.ts). Run per-file:
 * `bun test ./apps/electron/src/renderer/atoms/__tests__/browser-area.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { createStore } from 'jotai'
import type { BrowserAreaInfo, BrowserAreaTabInfo } from '../../../shared/types'
import {
  agentControlEngaged,
  agentControlOperating,
  areaKey,
  activeTabOf,
  beginTabDrag,
  browserAreaControlModeAtom,
  browserAreaFocusAtom,
  browserAreaControlSupportedAtom,
  browserAreaControlActiveAtom,
  browserAreaMirrorsAtom,
  clearAreaFlash,
  displayTabs,
  endTabDrag,
  flashAreaTab,
  makeAgentControl,
  previewTabDragOrder,
  removeArea,
  resolveSessionArea,
  setAgentControlActive,
  setAgentControlMode,
  setAreaControlSupported,
  setAreaFocus,
  updateBrowserAreaAtom,
  upsertAreaInfo,
} from '../browser-area'

function makeTab(id: string, overrides?: Partial<BrowserAreaTabInfo>): BrowserAreaTabInfo {
  return { id, kind: 'web', role: 'user', title: `Tab ${id}`, url: `https://example.com/${id}`, ...overrides }
}

function makeArea(sessionId: string, tabs: BrowserAreaTabInfo[], overrides?: Partial<BrowserAreaInfo>): BrowserAreaInfo {
  return {
    workspaceId: 'ws-a',
    remoteWorkspaceId: null,
    sessionId,
    tabs,
    activeTabId: tabs[0]?.id ?? null,
    collapsed: false,
    recentlyClosed: [],
    popout: null,
    ...overrides,
  }
}

describe('browser area atoms (POO-265 U4a)', () => {
  describe('areaKey', () => {
    it('is a compound key that separates null workspace and separator-bearing ids', () => {
      expect(areaKey('ws-a', 'sess-1')).not.toBe(areaKey('ws-a', 'sess-2'))
      expect(areaKey(null, 'sess-1')).not.toBe(areaKey('ws-a', 'sess-1'))
      // Length-prefixed: a separator-bearing workspace id can never collide
      // with a separator-bearing session id — ('a\u001fb','c') ≠ ('a','b\u001fc')
      expect(areaKey('a\u001fb', 'c')).not.toBe(areaKey('a', 'b\u001fc'))
      expect(areaKey(null, 's')).toBe(`-1\u001f\u001fs`)
    })
  })

  describe('upsertAreaInfo', () => {
    it('creates a mirror entry with default agentControl / focus and no flash state', () => {
      const mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1')]))
      const mirror = mirrors.get(areaKey('ws-a', 'sess-1'))
      expect(mirror?.info.sessionId).toBe('sess-1')
      expect(mirror?.agentControl).toEqual({ active: false, mode: 'none', supported: false })
      expect(mirror?.areaFocus).toBe(false)
      expect(mirror?.localTabOrder).toBeNull()
      expect(mirror?.draggingTabId).toBeNull()
      expect(mirror?.flashingTabIds).toEqual([])
    })

    it('keeps two same-id sessions in different workspaces as separate mirrors (compound key)', () => {
      let mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1')]))
      mirrors = upsertAreaInfo(mirrors, makeArea('sess-1', [makeTab('t2')], { workspaceId: 'ws-b' }))
      expect(mirrors.size).toBe(2)
      expect(mirrors.get(areaKey('ws-a', 'sess-1'))?.info.tabs[0]?.id).toBe('t1')
      expect(mirrors.get(areaKey('ws-b', 'sess-1'))?.info.tabs[0]?.id).toBe('t2')
    })

    it('preserves agentControl, areaFocus and flash marks across broadcasts, and drops flashes of gone tabs', () => {
      let mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1'), makeTab('t2')]))
      mirrors = flashAreaTab(mirrors, { workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 'sess-1', tabId: 't2' })
      mirrors = setAgentControlMode(mirrors, areaKey('ws-a', 'sess-1'), 'taken_over')
      mirrors = setAreaFocus(mirrors, areaKey('ws-a', 'sess-1'), true)

      mirrors = upsertAreaInfo(mirrors, makeArea('sess-1', [makeTab('t1'), makeTab('t2')], { activeTabId: 't2' }))
      const mirror = mirrors.get(areaKey('ws-a', 'sess-1'))
      expect(mirror?.agentControl.mode).toBe('taken_over')
      expect(mirror?.areaFocus).toBe(true)
      expect(mirror?.flashingTabIds).toEqual(['t2'])

      // t2 closes: its flash mark must not linger on a live area
      mirrors = upsertAreaInfo(mirrors, makeArea('sess-1', [makeTab('t1')], { activeTabId: 't1' }))
      expect(mirrors.get(areaKey('ws-a', 'sess-1'))?.flashingTabIds).toEqual([])
    })

    it('drops the committed local order once a broadcast arrives (mirror caught up)', () => {
      let mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1'), makeTab('t2')]))
      mirrors = beginTabDrag(mirrors, areaKey('ws-a', 'sess-1'), 't2')
      mirrors = endTabDrag(mirrors, areaKey('ws-a', 'sess-1'), { tabId: 't2', toIndex: 0 })
      // commit kept the order; the confirming broadcast now clears it
      mirrors = upsertAreaInfo(mirrors, makeArea('sess-1', [makeTab('t2'), makeTab('t1')], { activeTabId: 't2' }))
      const mirror = mirrors.get(areaKey('ws-a', 'sess-1'))
      expect(mirror?.localTabOrder).toBeNull()
      expect(mirror?.draggingTabId).toBeNull()
      expect(displayTabs(mirror).map((t) => t.id)).toEqual(['t2', 't1'])
    })
  })

  describe('removeArea', () => {
    it('removes exactly the compound-keyed area', () => {
      let mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1')]))
      mirrors = upsertAreaInfo(mirrors, makeArea('sess-1', [makeTab('t2')], { workspaceId: 'ws-b' }))
      mirrors = removeArea(mirrors, { workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 'sess-1' })
      expect(mirrors.size).toBe(1)
      expect(mirrors.has(areaKey('ws-b', 'sess-1'))).toBe(true)
    })
  })

  describe('flash marks', () => {
    it('set and clear, ignore unknown areas, and never duplicate', () => {
      let mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1')]))
      const payload = { workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 'sess-1', tabId: 't1' }
      mirrors = flashAreaTab(mirrors, payload)
      mirrors = flashAreaTab(mirrors, payload)
      expect(mirrors.get(areaKey('ws-a', 'sess-1'))?.flashingTabIds).toEqual(['t1'])

      mirrors = clearAreaFlash(mirrors, areaKey('ws-a', 'sess-1'), 't1')
      expect(mirrors.get(areaKey('ws-a', 'sess-1'))?.flashingTabIds).toEqual([])

      // unknown area (no mirror yet) — the flash is ignored, not fabricated
      const untouched = flashAreaTab(new Map(), payload)
      expect(untouched.size).toBe(0)
    })
  })

  describe('agentControl writers', () => {
    it('mode and active are independent sources; supported is per-area', () => {
      const key = areaKey('ws-a', 'sess-1')
      let mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1')]))
      mirrors = setAgentControlMode(mirrors, key, 'stopped')
      expect(mirrors.get(key)?.agentControl.mode).toBe('stopped')
      expect(mirrors.get(key)?.agentControl.active).toBe(false)

      mirrors = setAgentControlActive(mirrors, key, true)
      expect(mirrors.get(key)?.agentControl).toEqual({ active: true, mode: 'stopped', supported: false })
      // r1 M4: a stopped round is neither operating nor engaged — no visuals
      expect(agentControlOperating(mirrors.get(key)?.agentControl)).toBe(false)
      expect(agentControlEngaged(mirrors.get(key)?.agentControl)).toBe(false)

      mirrors = setAreaControlSupported(mirrors, key, true)
      expect(mirrors.get(key)?.agentControl.supported).toBe(true)
      expect(makeAgentControl()).toEqual({ active: false, mode: 'none', supported: false })
    })

    it('writers are no-ops on unknown areas', () => {
      const key = areaKey('ws-a', 'sess-unknown')
      const empty = new Map()
      expect(setAgentControlMode(empty, key, 'taken_over').size).toBe(0)
      expect(setAgentControlActive(empty, key, true).size).toBe(0)
      expect(setAreaControlSupported(empty, key, true).size).toBe(0)
      expect(setAreaFocus(empty, key, true).size).toBe(0)
    })
  })

  describe('agentControlOperating / agentControlEngaged (r1 M4 contract)', () => {
    const control = (active: boolean, mode: 'none' | 'taken_over' | 'stopped') => ({ active, mode, supported: true })

    it('operating = active && mode none; engaged = operating or taken_over — the four ruled inputs', () => {
      // {active: true, mode: 'stopped'} — stopped round: NO visuals, NO badge
      expect(agentControlOperating(control(true, 'stopped'))).toBe(false)
      expect(agentControlEngaged(control(true, 'stopped'))).toBe(false)
      // {active: true, mode: 'taken_over'} — user holds the page: badge + 「交还」
      expect(agentControlOperating(control(true, 'taken_over'))).toBe(false)
      expect(agentControlEngaged(control(true, 'taken_over'))).toBe(true)
      // {active: false, mode: 'stopped'} — idle since a stopped round
      expect(agentControlOperating(control(false, 'stopped'))).toBe(false)
      expect(agentControlEngaged(control(false, 'stopped'))).toBe(false)
      // {active: false, mode: 'none'} — plain idle
      expect(agentControlOperating(control(false, 'none'))).toBe(false)
      expect(agentControlEngaged(control(false, 'none'))).toBe(false)
    })

    it('operating drives the visuals while active with no takeover command', () => {
      expect(agentControlOperating(control(true, 'none'))).toBe(true)
      expect(agentControlEngaged(control(true, 'none'))).toBe(true)
      expect(agentControlOperating(undefined)).toBe(false)
      expect(agentControlEngaged(undefined)).toBe(false)
      expect(agentControlOperating(null)).toBe(false)
      expect(agentControlEngaged(null)).toBe(false)
    })
  })

  describe('drag ordering: displayTabs', () => {
    it('mirrors the info order without a local order', () => {
      const mirror = { info: makeArea('s', [makeTab('t1'), makeTab('t2'), makeTab('t3')]), agentControl: makeAgentControl(), areaFocus: false, localTabOrder: null, draggingTabId: null, flashingTabIds: [] }
      expect(displayTabs(mirror).map((t) => t.id)).toEqual(['t1', 't2', 't3'])
      expect(displayTabs(null)).toEqual([])
    })

    it('local order wins while settling; ids missing from the order append in mirror order', () => {
      const mirror = {
        info: makeArea('s', [makeTab('t2'), makeTab('t3'), makeTab('t1')]),
        agentControl: makeAgentControl(),
        areaFocus: false,
        localTabOrder: ['t3', 't1'],
        draggingTabId: null,
        flashingTabIds: [],
      }
      expect(displayTabs(mirror).map((t) => t.id)).toEqual(['t3', 't1', 't2'])
    })
  })

  describe('drag ordering: begin / preview / end', () => {
    const key = areaKey('ws-a', 'sess-1')

    it('begin snapshots the mirror order as the local order', () => {
      let mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1'), makeTab('t2')]))
      mirrors = beginTabDrag(mirrors, key, 't1')
      expect(mirrors.get(key)?.draggingTabId).toBe('t1')
      expect(mirrors.get(key)?.localTabOrder).toEqual(['t1', 't2'])
    })

    it('a broadcast during a live drag replaces the info but does NOT snap the order back', () => {
      let mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1'), makeTab('t2'), makeTab('t3')]))
      mirrors = beginTabDrag(mirrors, key, 't3')
      mirrors = previewTabDragOrder(mirrors, key, ['t1', 't3', 't2'])
      // Broadcast arrives mid-drag (e.g. another open happened) — mirror info
      // updates, the dragged view keeps the optimistic order.
      mirrors = upsertAreaInfo(mirrors, makeArea('sess-1', [makeTab('t4'), makeTab('t1'), makeTab('t2'), makeTab('t3')], { activeTabId: 't4' }))
      const mirror = mirrors.get(key)
      expect(mirror?.info.tabs.map((t) => t.id)).toEqual(['t4', 't1', 't2', 't3'])
      expect(mirror?.draggingTabId).toBe('t3')
      expect(displayTabs(mirror).map((t) => t.id)).toEqual(['t1', 't3', 't2', 't4'])
    })

    it('preview outside a drag is ignored', () => {
      let mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1'), makeTab('t2')]))
      mirrors = previewTabDragOrder(mirrors, key, ['t2', 't1'])
      expect(mirrors.get(key)?.localTabOrder).toBeNull()
    })

    it('end(null) drops the local order immediately; end(commit) keeps it for the broadcast', () => {
      let mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1'), makeTab('t2')]))
      mirrors = beginTabDrag(mirrors, key, 't1')
      mirrors = previewTabDragOrder(mirrors, key, ['t2', 't1'])
      mirrors = endTabDrag(mirrors, key, null)
      expect(mirrors.get(key)?.localTabOrder).toBeNull()
      expect(mirrors.get(key)?.draggingTabId).toBeNull()

      mirrors = beginTabDrag(mirrors, key, 't1')
      mirrors = previewTabDragOrder(mirrors, key, ['t2', 't1'])
      mirrors = endTabDrag(mirrors, key, { tabId: 't1', toIndex: 1 })
      expect(mirrors.get(key)?.localTabOrder).toEqual(['t2', 't1'])
    })
  })

  describe('activeTabOf', () => {
    it('finds the active tab through the visible (possibly reordered) list', () => {
      const mirror = {
        info: makeArea('s', [makeTab('t1'), makeTab('t2')], { activeTabId: 't2' }),
        agentControl: makeAgentControl(),
        areaFocus: false,
        localTabOrder: ['t2', 't1'],
        draggingTabId: null,
        flashingTabIds: [],
      }
      expect(activeTabOf(mirror)?.id).toBe('t2')
      expect(activeTabOf({ ...mirror, info: { ...mirror.info, activeTabId: null } })).toBeNull()
      expect(activeTabOf(null)).toBeNull()
    })
  })

  describe('resolveSessionArea', () => {
    it('matches the LOCAL workspace id (area broadcasts carry L) and rejects other workspaces', () => {
      let mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1')]))
      mirrors = upsertAreaInfo(mirrors, makeArea('sess-2', [makeTab('t9')], { workspaceId: 'ws-b' }))
      expect(resolveSessionArea(mirrors, 'sess-1', 'ws-a', null)?.info.sessionId).toBe('sess-1')
      expect(resolveSessionArea(mirrors, 'sess-2', 'ws-a', null)).toBeNull()
    })

    it('matches the REMOTE mirror id too (remote-hosted session)', () => {
      const mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1')], { remoteWorkspaceId: 'ws-r' }))
      expect(resolveSessionArea(mirrors, 'sess-1', 'ws-a', 'ws-r')?.info.sessionId).toBe('sess-1')
      expect(resolveSessionArea(mirrors, 'sess-1', 'ws-x', 'ws-r')?.info.sessionId).toBe('sess-1')
      expect(resolveSessionArea(mirrors, 'sess-1', 'ws-x', 'ws-y')).toBeNull()
    })

    it('accepts a session match when both context ids are absent (safe default)', () => {
      const mirrors = upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1')]))
      expect(resolveSessionArea(mirrors, 'sess-1', null, null)?.info.sessionId).toBe('sess-1')
    })
  })

  describe('store wiring', () => {
    it('CONTROL_CHANGED lands on the matching area via workspaceId or remoteWorkspaceId', () => {
      const store = createStore()
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1')], { remoteWorkspaceId: 'ws-r' })))

      store.set(browserAreaControlModeAtom, { workspaceId: 'ws-a', sessionId: 'sess-1', mode: 'taken_over' })
      expect(store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1'))?.agentControl.mode).toBe('taken_over')

      store.set(browserAreaControlModeAtom, { workspaceId: 'ws-r', sessionId: 'sess-1', mode: 'none' })
      expect(store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1'))?.agentControl.mode).toBe('none')
    })

    it('CONTROL_CHANGED arriving before the first broadcast parks in pending and merges on upsert', () => {
      const store = createStore()
      store.set(browserAreaControlModeAtom, { workspaceId: 'ws-a', sessionId: 'sess-1', mode: 'stopped' })
      expect(store.get(browserAreaMirrorsAtom).size).toBe(0)

      // The area's first STATE_CHANGED broadcast arrives after the control push
      store.set(updateBrowserAreaAtom, makeArea('sess-1', [makeTab('t1')]))
      const mirror = store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1'))
      expect(mirror?.agentControl.mode).toBe('stopped')

      // The pending entry was consumed — a later unrelated upsert keeps the mode
      store.set(updateBrowserAreaAtom, makeArea('sess-1', [makeTab('t1'), makeTab('t2')], { activeTabId: 't2' }))
      expect(store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1'))?.agentControl.mode).toBe('stopped')
    })

    it('browserAreaControlActiveAtom updates the matching area and ignores unknown sessions', () => {
      const store = createStore()
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1')])))
      store.set(browserAreaControlActiveAtom, { workspaceId: 'ws-a', sessionId: 'sess-1', active: true })
      expect(store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1'))?.agentControl.active).toBe(true)
      store.set(browserAreaControlActiveAtom, { workspaceId: 'ws-a', sessionId: 'sess-other', active: true })
      expect(store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1'))?.agentControl.active).toBe(true)
    })

    it('browserAreaControlActiveAtom also matches the mirror REMOTE workspace id (r1 m4)', () => {
      const store = createStore()
      // remote-hosted session: the pane stream carries the hosting server's R id
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1')], { remoteWorkspaceId: 'ws-r' })))
      store.set(browserAreaControlActiveAtom, { workspaceId: 'ws-r', sessionId: 'sess-1', active: true })
      expect(store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1'))?.agentControl.active).toBe(true)

      // and the local id of the same entry still matches
      store.set(browserAreaControlActiveAtom, { workspaceId: 'ws-a', sessionId: 'sess-1', active: false })
      expect(store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1'))?.agentControl.active).toBe(false)

      // an unrelated workspace id lands nowhere
      store.set(browserAreaControlActiveAtom, { workspaceId: 'ws-other', sessionId: 'sess-1', active: true })
      expect(store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1'))?.agentControl.active).toBe(false)
    })

    it('focus and supported atoms write through the key', () => {
      const store = createStore()
      const key = areaKey('ws-a', 'sess-1')
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(new Map(), makeArea('sess-1', [makeTab('t1')])))
      store.set(browserAreaFocusAtom, { key, focused: true })
      store.set(browserAreaControlSupportedAtom, { key, supported: true })
      const mirror = store.get(browserAreaMirrorsAtom).get(key)
      expect(mirror?.areaFocus).toBe(true)
      expect(mirror?.agentControl.supported).toBe(true)
    })
  })
})
