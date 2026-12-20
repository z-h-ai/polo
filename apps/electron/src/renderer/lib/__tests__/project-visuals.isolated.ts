import { describe, expect, it } from 'bun:test'
import { tileColorForName } from '../project-visuals'

/**
 * POO-430 U1 — tileColorForName is the AppIcon colorForName algorithm copied
 * verbatim (hash*31 + the 8-color FALLBACK_COLORS palette). As a pure color
 * picker it must be deterministic, always land ON the palette, and spread
 * inputs across it (otherwise every home tile paints the same color).
 *
 * The empty-string anchor pins the algorithm itself: hash starts at 0, so
 * '' must resolve to palette index 0 ('bg-emerald-500') — any change to the
 * hash arithmetic breaks this without changing the "stable" property.
 */

const PALETTE = [
  'bg-emerald-500',
  'bg-sky-500',
  'bg-amber-500',
  'bg-rose-500',
  'bg-violet-500',
  'bg-cyan-600',
  'bg-lime-600',
  'bg-fuchsia-600',
] as const

describe('tileColorForName (POO-430 U1)', () => {
  it('is stable: the same input always yields the same color', () => {
    for (const name of ['', 'Sales', '周报项目', '🚀 rocket', 'a'.repeat(64)]) {
      expect(tileColorForName(name)).toBe(tileColorForName(name))
    }
  })

  it('empty name hashes to 0 → the first palette entry', () => {
    expect(tileColorForName('')).toBe('bg-emerald-500')
  })

  it('always returns one of the 8 fallback colors', () => {
    const names = [
      'Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta', 'Theta',
      '项目一', '项目二', '项目三', 'المشروع', 'проект', 'p9', 'X', ' ',
    ]
    for (const name of names) {
      expect(PALETTE).toContain(tileColorForName(name) as (typeof PALETTE)[number])
    }
  })

  it('different inputs distribute across the palette (not one color for all)', () => {
    const names = [
      'Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta', 'Theta',
      'Iota', 'Kappa', 'Lambda', 'Mu', 'Nu', 'Xi', 'Omicron', 'Pi',
    ]
    const distinct = new Set(names.map(tileColorForName))
    expect(distinct.size).toBeGreaterThanOrEqual(4)
  })

  it('is order-sensitive (hash accumulates, not a set membership)', () => {
    expect(tileColorForName('ab')).not.toBe(tileColorForName('ba'))
  })
})
