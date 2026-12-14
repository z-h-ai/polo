/**
 * POO-368 U2 — the right-pane suspension channel's atom semantics:
 *
 * - the derived summary (`rightPaneSuspendedAtom`) flips when ANY source is
 *   up — one test per source (drawer A, surface hidden B, project overlay C);
 * - the instant-fold derivation (`rightPaneSurfaceFoldedAtom`) responds to
 *   the SURFACE sources only — the members drawer is a modal overlay over an
 *   unchanged layout and deliberately does NOT fold the pane (现状);
 * - the return-visibility decision (rule 02 C) branches owning vs foreign on
 *   the two facts the renderer holds at the popout→null flip.
 *
 * Pure atoms on a fresh jotai store per test — no DOM, no electronAPI.
 */

import { describe, it, expect, beforeEach } from 'bun:test'
import { createStore } from 'jotai'
import {
  rightPaneNativeSuspendAtom,
  rightPaneProjectOverlaySuspendAtom,
  rightPaneSuspendedAtom,
  rightPaneSurfaceFoldedAtom,
  rightPaneSurfaceHiddenSuspendAtom,
  resolveRightPaneReturnVisibility,
} from '../right-pane-suspension'

let store: ReturnType<typeof createStore>
beforeEach(() => {
  store = createStore()
})

describe('rightPaneSuspendedAtom — multi-source derived summary (one test per source)', () => {
  it('source A (members drawer) alone suspends', () => {
    expect(store.get(rightPaneSuspendedAtom)).toBe(false)
    store.set(rightPaneNativeSuspendAtom, true)
    expect(store.get(rightPaneSuspendedAtom)).toBe(true)
  })

  it('source B (surface hidden) alone suspends', () => {
    store.set(rightPaneSurfaceHiddenSuspendAtom, true)
    expect(store.get(rightPaneSuspendedAtom)).toBe(true)
  })

  it('source C (project overlay) alone suspends', () => {
    store.set(rightPaneProjectOverlaySuspendAtom, true)
    expect(store.get(rightPaneSuspendedAtom)).toBe(true)
  })

  it('the summary lifts only when EVERY source is down', () => {
    store.set(rightPaneNativeSuspendAtom, true)
    store.set(rightPaneSurfaceHiddenSuspendAtom, true)
    expect(store.get(rightPaneSuspendedAtom)).toBe(true)
    store.set(rightPaneNativeSuspendAtom, false)
    expect(store.get(rightPaneSuspendedAtom)).toBe(true)
    store.set(rightPaneSurfaceHiddenSuspendAtom, false)
    expect(store.get(rightPaneSuspendedAtom)).toBe(false)
  })
})

describe('rightPaneSurfaceFoldedAtom — the instant fold tracks the surface sources only', () => {
  it('the members drawer (A) does NOT fold the pane — modal overlay over an unchanged layout', () => {
    store.set(rightPaneNativeSuspendAtom, true)
    expect(store.get(rightPaneSurfaceFoldedAtom)).toBe(false)
    expect(store.get(rightPaneSuspendedAtom)).toBe(true)
  })

  it('surface hidden (B) folds', () => {
    store.set(rightPaneSurfaceHiddenSuspendAtom, true)
    expect(store.get(rightPaneSurfaceFoldedAtom)).toBe(true)
  })

  it('project overlay (C) folds', () => {
    store.set(rightPaneProjectOverlaySuspendAtom, true)
    expect(store.get(rightPaneSurfaceFoldedAtom)).toBe(true)
  })
})

describe('resolveRightPaneReturnVisibility — rule 02 C branches', () => {
  const base = { selectedSessionId: 'sess-1' as string | null, areaSessionId: 'sess-1' }

  it('owning: polo surface visible AND the area conversation is the selected one', () => {
    expect(resolveRightPaneReturnVisibility({ ...base, poloSurfaceVisible: true })).toBe('owning')
  })

  it('foreign: surface hidden (首页 / 空间应用 tab) even when the session matches', () => {
    expect(resolveRightPaneReturnVisibility({ ...base, poloSurfaceVisible: false })).toBe('foreign')
  })

  it('foreign: a project overlay is up even when the session matches', () => {
    // The overlay read rides the same poloSurfaceVisible fact AppShell derives
    // (hidden surface OR overlay ⇒ the polo surface is not the visible one).
    expect(resolveRightPaneReturnVisibility({ ...base, poloSurfaceVisible: false })).toBe('foreign')
  })

  it('foreign: another conversation is selected (别的项目)', () => {
    expect(resolveRightPaneReturnVisibility({
      poloSurfaceVisible: true,
      selectedSessionId: 'sess-2',
      areaSessionId: 'sess-1',
    })).toBe('foreign')
  })

  it('foreign: nothing is selected (null) — never treats the area as owning', () => {
    expect(resolveRightPaneReturnVisibility({
      poloSurfaceVisible: true,
      selectedSessionId: null,
      areaSessionId: 'sess-1',
    })).toBe('foreign')
  })
})
