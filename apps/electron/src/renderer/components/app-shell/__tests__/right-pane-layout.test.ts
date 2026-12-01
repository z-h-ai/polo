import { describe, expect, it } from 'bun:test'
import { shouldAutoHideNavigation, isSmallDesktopWidth, SMALL_DESKTOP_THRESHOLD } from '../right-pane-layout'
it('920px retains chat and resource by collapsing navigation before single-panel mode', () => {
  expect(shouldAutoHideNavigation(920, 520, .45)).toBe(true)
  expect(920 * (1 - .45)).toBeGreaterThanOrEqual(360)
})
it('keeps expanded navigation when chat has room and does not compact an unmeasured shell', () => {
  expect(shouldAutoHideNavigation(1600, 520, .45)).toBe(false)
  expect(shouldAutoHideNavigation(920, 520, 0)).toBe(false)
  expect(shouldAutoHideNavigation(0, 520, .45)).toBe(false)
})

describe('POO-221 small desktop', () => {
  it('isSmallDesktopWidth: desktop band only (≥768, <1280)', () => {
    expect(isSmallDesktopWidth(0)).toBe(false) // unmeasured shell
    expect(isSmallDesktopWidth(767)).toBe(false) // compact/mobile band
    expect(isSmallDesktopWidth(768)).toBe(true)
    expect(isSmallDesktopWidth(1024)).toBe(true)
    expect(isSmallDesktopWidth(1279)).toBe(true)
    expect(isSmallDesktopWidth(1280)).toBe(false) // full desktop keeps columns
    expect(isSmallDesktopWidth(1440)).toBe(false)
    expect(SMALL_DESKTOP_THRESHOLD).toBe(1280)
  })
})
