/**
 * POO-449 U1 — the body-layer registry's own contract file (pure module, no
 * React/DOM):
 * - register/unregister round trip and the list snapshots;
 * - dismiss closes in REVERSE registration order (last opened first);
 * - scope isolation: the owner dismisses ONLY its scope — `null` (unowned)
 *   and other scopes survive;
 * - a throwing close never blocks the remaining closes;
 * - entries are removed up front (no same-tick double close).
 *
 * Run per-file: `bun test ./packages/ui/src/lib/__tests__/body-layer-registry.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  POLO_SURFACE_SCOPE,
  registerBodyLayer,
  dismissBodyLayers,
  listBodyLayers,
  resetBodyLayersForTests,
  type BodyLayerEntry,
} from '../body-layer-registry'

beforeEach(() => {
  resetBodyLayersForTests()
})

afterEach(() => {
  resetBodyLayersForTests()
})

describe('registerBodyLayer / listBodyLayers', () => {
  it('registers with the given scope and label and unregisters via the handle', () => {
    const unregister = registerBodyLayer(() => {}, { scope: POLO_SURFACE_SCOPE, label: 'SimpleDropdown' })
    expect(listBodyLayers().length).toBe(1)
    const entry = listBodyLayers()[0] as BodyLayerEntry
    expect(entry.scope).toBe(POLO_SURFACE_SCOPE)
    expect(entry.label).toBe('SimpleDropdown')
    expect(entry.close).toBeFunction()

    unregister()
    expect(listBodyLayers()).toHaveLength(0)
  })

  it('defaults to scope null and an empty label', () => {
    registerBodyLayer(() => {})
    const entry = listBodyLayers()[0] as BodyLayerEntry
    expect(entry.scope).toBeNull()
    expect(entry.label).toBe('')
  })

  it('lists by scope — including the null scope — without cross-scope leakage', () => {
    registerBodyLayer(() => {}, { scope: POLO_SURFACE_SCOPE, label: 'a' })
    registerBodyLayer(() => {}, { label: 'unowned' })
    registerBodyLayer(() => {}, { scope: 'other-surface', label: 'b' })

    expect(listBodyLayers(POLO_SURFACE_SCOPE).map((entry) => entry.label)).toEqual(['a'])
    expect(listBodyLayers(null).map((entry) => entry.label)).toEqual(['unowned'])
    expect(listBodyLayers('other-surface').map((entry) => entry.label)).toEqual(['b'])
    expect(listBodyLayers()).toHaveLength(3)
  })

  it('hands out distinct ids and stays consistent after unregister', () => {
    const un1 = registerBodyLayer(() => {}, { scope: POLO_SURFACE_SCOPE })
    const un2 = registerBodyLayer(() => {}, { scope: POLO_SURFACE_SCOPE })
    const id1 = (listBodyLayers()[0] as BodyLayerEntry).id
    const id2 = (listBodyLayers()[1] as BodyLayerEntry).id
    expect(id2).not.toBe(id1)

    un1()
    un1() // stale handle is a no-op
    expect(listBodyLayers(POLO_SURFACE_SCOPE).map((entry) => entry.id)).toEqual([id2])
    un2()
    expect(listBodyLayers()).toHaveLength(0)
  })
})

describe('dismissBodyLayers', () => {
  it('closes the scope\'s layers in REVERSE registration order and returns the count', () => {
    const closed: string[] = []
    registerBodyLayer(() => { closed.push('first') }, { scope: POLO_SURFACE_SCOPE, label: 'first' })
    registerBodyLayer(() => { closed.push('second') }, { scope: POLO_SURFACE_SCOPE, label: 'second' })
    registerBodyLayer(() => { closed.push('third') }, { scope: POLO_SURFACE_SCOPE, label: 'third' })

    expect(dismissBodyLayers(POLO_SURFACE_SCOPE)).toBe(3)
    expect(closed).toEqual(['third', 'second', 'first'])
    expect(listBodyLayers(POLO_SURFACE_SCOPE)).toHaveLength(0)
  })

  it('never touches other scopes or unowned (null) layers', () => {
    const closed: string[] = []
    registerBodyLayer(() => { closed.push('polo') }, { scope: POLO_SURFACE_SCOPE })
    registerBodyLayer(() => { closed.push('unowned') })
    registerBodyLayer(() => { closed.push('other') }, { scope: 'home-surface' })

    expect(dismissBodyLayers(POLO_SURFACE_SCOPE)).toBe(1)
    expect(closed).toEqual(['polo'])
    expect(listBodyLayers(null)).toHaveLength(1)
    expect(listBodyLayers('home-surface')).toHaveLength(1)
  })

  it('a throwing close does not block the remaining layers (they still close)', () => {
    const closed: string[] = []
    registerBodyLayer(() => { closed.push('first') }, { scope: POLO_SURFACE_SCOPE, label: 'first' })
    registerBodyLayer(() => { throw new Error('family close exploded') }, { scope: POLO_SURFACE_SCOPE, label: 'boom' })
    registerBodyLayer(() => { closed.push('third') }, { scope: POLO_SURFACE_SCOPE, label: 'third' })

    expect(dismissBodyLayers(POLO_SURFACE_SCOPE)).toBe(2)
    expect(closed).toEqual(['third', 'first'])
    expect(listBodyLayers(POLO_SURFACE_SCOPE)).toHaveLength(0)
  })

  it('removes entries before closing (no same-tick double close) and tolerates an empty scope', () => {
    let closeCalls = 0
    let sawRemainingDuringClose = -1
    const unregister = registerBodyLayer(() => {
      closeCalls++
      sawRemainingDuringClose = listBodyLayers(POLO_SURFACE_SCOPE).length
    }, { scope: POLO_SURFACE_SCOPE })

    expect(dismissBodyLayers(POLO_SURFACE_SCOPE)).toBe(1)
    expect(closeCalls).toBe(1)
    // Removed up front: while close ran, nothing was left registered.
    expect(sawRemainingDuringClose).toBe(0)
    unregister() // stale handle after dismiss — no-op
    expect(listBodyLayers(POLO_SURFACE_SCOPE)).toHaveLength(0)

    expect(dismissBodyLayers(POLO_SURFACE_SCOPE)).toBe(0)
    expect(dismissBodyLayers(null)).toBe(0)
  })
})
