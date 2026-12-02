import { describe, expect, test } from 'bun:test'
import { adjacentZone } from '@/context/FocusContext'

/**
 * POO-221 FX4 (N3): AppShell routes a zone cycle whose TARGET is the navigator
 * through the overlay-opening path, so the pure "which zone comes next" rule
 * must match what FocusProvider's own next/previous cycling does.
 */
describe('adjacentZone (FocusContext zone order)', () => {
  test('Tab order is sidebar → navigator → chat → sidebar', () => {
    expect(adjacentZone('sidebar', 1)).toBe('navigator')
    expect(adjacentZone('navigator', 1)).toBe('chat')
    expect(adjacentZone('chat', 1)).toBe('sidebar')
  })

  test('from nothing focused, Tab lands on the first zone (same as focusNextZone)', () => {
    expect(adjacentZone(null, 1)).toBe('sidebar')
  })

  test('Shift+Tab walks the reverse order and wraps', () => {
    expect(adjacentZone('sidebar', -1)).toBe('chat')
    expect(adjacentZone('navigator', -1)).toBe('sidebar')
    expect(adjacentZone('chat', -1)).toBe('navigator')
  })

  test('from nothing focused, Shift+Tab lands on the last zone (same as focusPreviousZone)', () => {
    expect(adjacentZone(null, -1)).toBe('chat')
  })
})
