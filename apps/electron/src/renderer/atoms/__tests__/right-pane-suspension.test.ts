/**
 * POO-368 U2 — the right-pane suspension channel's atom semantics:
 *
 * - the derived summary (`rightPaneSuspendedAtom`) flips when ANY source is
 *   up — one test per source (drawer A, surface hidden B, project overlay C,
 *   global settings C′ — FIX3 复查 P1-5: the TabShell-level face rides its
 *   OWN atom so two mounted writers can never clobber each other);
 * - the instant-fold derivation (`rightPaneSurfaceFoldedAtom`) responds to
 *   the SURFACE sources only — the members drawer is a modal overlay over an
 *   unchanged layout and deliberately does NOT fold the pane (现状);
 * - the return-visibility decision (rule 02 C, FIX3 裁决改判据顺序) branches
 *   owning vs foreign on the facts the renderer holds at the popout→null
 *   flip: SESSION mismatch first, then the surface dimension (the overlay
 *   only excludes it).
 *
 * Pure atoms on a fresh jotai store per test — no DOM, no electronAPI.
 */

import { describe, it, expect, beforeEach } from 'bun:test'
import { createStore } from 'jotai'
import {
  rightPaneGlobalSettingsSuspendAtom,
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

  it("source C′ (global settings face) alone suspends — FIX3 复查 P1-5: its OWN atom", () => {
    expect(store.get(rightPaneGlobalSettingsSuspendAtom)).toBe(false)
    store.set(rightPaneGlobalSettingsSuspendAtom, true)
    expect(store.get(rightPaneSuspendedAtom)).toBe(true)
  })

  it('FIX3 复查 P1-5: the two source-C writers hold their facts INDEPENDENTLY (dual writers mounted)', () => {
    // AppShell's bridge (skills view) and TabShell's bridge (global
    // settings) are both mounted — one resetting its own atom must never
    // write over the other's fact (the shared-atom clobber this split kills).
    store.set(rightPaneProjectOverlaySuspendAtom, true)
    store.set(rightPaneGlobalSettingsSuspendAtom, true)
    expect(store.get(rightPaneSuspendedAtom)).toBe(true)
    // 返回 from the global settings face: its own atom drops, the skills
    // view's fact survives → the pane STAYS folded/suspended.
    store.set(rightPaneGlobalSettingsSuspendAtom, false)
    expect(store.get(rightPaneGlobalSettingsSuspendAtom)).toBe(false)
    expect(store.get(rightPaneProjectOverlaySuspendAtom)).toBe(true)
    expect(store.get(rightPaneSuspendedAtom)).toBe(true)
  })

  it('the summary lifts only when EVERY source is down', () => {
    store.set(rightPaneNativeSuspendAtom, true)
    store.set(rightPaneSurfaceHiddenSuspendAtom, true)
    store.set(rightPaneGlobalSettingsSuspendAtom, true)
    expect(store.get(rightPaneSuspendedAtom)).toBe(true)
    store.set(rightPaneNativeSuspendAtom, false)
    expect(store.get(rightPaneSuspendedAtom)).toBe(true)
    store.set(rightPaneSurfaceHiddenSuspendAtom, false)
    expect(store.get(rightPaneSuspendedAtom)).toBe(true)
    store.set(rightPaneGlobalSettingsSuspendAtom, false)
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

  it('global settings face (C′) folds and keeps folding while the overlay source stays up', () => {
    store.set(rightPaneGlobalSettingsSuspendAtom, true)
    expect(store.get(rightPaneSurfaceFoldedAtom)).toBe(true)
    store.set(rightPaneGlobalSettingsSuspendAtom, false)
    store.set(rightPaneProjectOverlaySuspendAtom, true)
    expect(store.get(rightPaneSurfaceFoldedAtom)).toBe(true)
  })
})

describe('resolveRightPaneReturnVisibility — rule 02 C branches', () => {
  const base = {
    projectOverlayOpen: false,
    selectedSessionId: 'sess-1' as string | null,
    areaSessionId: 'sess-1',
  }

  it('owning: polo surface visible AND the area conversation is the selected one', () => {
    expect(resolveRightPaneReturnVisibility({ ...base, poloSurfaceVisible: true })).toBe('owning')
  })

  it('foreign: surface hidden (首页 / 空间应用 tab) even when the session matches', () => {
    expect(resolveRightPaneReturnVisibility({ ...base, poloSurfaceVisible: false })).toBe('foreign')
  })

  it('owning: a project overlay is up and the session matches — the overlay only guards the surface dimension (no toast, no 「前往」)', () => {
    expect(resolveRightPaneReturnVisibility({ ...base, poloSurfaceVisible: true, projectOverlayOpen: true })).toBe('owning')
  })

  it('FIX3 裁决: a project overlay does NOT rescue a session MISMATCH — the session dimension is judged first', () => {
    // The old order let the overlay short-circuit BEFORE the session match
    // and returned owning for another conversation's return under an open
    // skills/settings view; the adjudication flips it: foreign (the toast's
    // 「前往」 is the exit that leaves the overlay for the area conversation).
    expect(resolveRightPaneReturnVisibility({
      poloSurfaceVisible: true,
      projectOverlayOpen: true,
      selectedSessionId: 'sess-2',
      areaSessionId: 'sess-1',
    })).toBe('foreign')
  })

  it('foreign: another conversation is selected (别的项目)', () => {
    expect(resolveRightPaneReturnVisibility({
      poloSurfaceVisible: true,
      projectOverlayOpen: false,
      selectedSessionId: 'sess-2',
      areaSessionId: 'sess-1',
    })).toBe('foreign')
  })

  it('foreign: nothing is selected (null) — never treats the area as owning', () => {
    expect(resolveRightPaneReturnVisibility({
      poloSurfaceVisible: true,
      projectOverlayOpen: false,
      selectedSessionId: null,
      areaSessionId: 'sess-1',
    })).toBe('foreign')
  })
})
