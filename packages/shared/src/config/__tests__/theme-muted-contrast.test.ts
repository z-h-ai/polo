import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  contrastRatioOver,
  parseThemeColor,
  themeToCSS,
  type ParsedColor,
  type ThemeOverrides,
  type ThemeFile,
} from '../theme'

// POO-434 安静纸面 UIO1-03：15 套配色主题逐套切换后，派生的次要文字必须
// 清楚可读——对每个明暗组合断言「对比度 ≥ 4.5:1」或「直接用正文色」（主题
// 自带正文色本身达不到 4.5:1 时不再变淡）。同时覆盖两种非 6 位颜色输入：
// vitesse 深色的 8 位 hex 前景（#dbd7caee）与 haze 的 rgba() 画布。

const THEMES_DIR = join(import.meta.dir, '..', '..', '..', '..', '..', 'apps', 'electron', 'resources', 'themes')

/** Resolve the emitted `--muted-foreground` value to channels the same way
 * the browser would: `color-mix(in srgb, var(--foreground) N%,
 * var(--background))` with the theme's own injected variables. */
function resolveEmittedMuted(
  emitted: string,
  background: ParsedColor,
  foreground: ParsedColor
): ParsedColor | 'var(--foreground)' {
  if (emitted === 'var(--foreground)') return 'var(--foreground)'
  const m = emitted.match(
    /^color-mix\(in srgb,\s*var\(--foreground\)\s*(\d+)%,\s*var\(--background\)\)$/
  )
  if (!m) throw new Error('Unexpected derived muted-foreground form: ' + emitted)
  const keep = Number(m[1]) / 100
  return {
    r: Math.round(foreground.r * keep + background.r * (1 - keep)),
    g: Math.round(foreground.g * keep + background.g * (1 - keep)),
    b: Math.round(foreground.b * keep + background.b * (1 - keep)),
    a: 1,
  }
}

function emittedVar(css: string, name: string): string {
  const value = css.match(new RegExp('--' + name + '\\s*:\\s*([^;]+);'))?.[1]?.trim()
  if (!value) throw new Error('themeToCSS did not emit --' + name + ': ' + css)
  return value
}

describe('themeToCSS derives a readable muted-foreground for every bundled theme combo', () => {
  const files = readdirSync(THEMES_DIR).filter(f => f.endsWith('.json')).sort()
  expect(files.length).toBe(15)

  const combos: Array<{ id: string; mode: 'light' | 'dark'; theme: ThemeFile }> = []
  for (const file of files) {
    const theme = JSON.parse(readFileSync(join(THEMES_DIR, file), 'utf8')) as ThemeFile
    const modes = theme.supportedModes ?? (theme.dark ? (['light', 'dark'] as const) : (['light'] as const))
    for (const mode of modes) {
      combos.push({ id: file.replace(/\.json$/, ''), mode, theme })
    }
  }
  // 15 套主题 = 25 个明暗组合（5 套 dark-only）。
  expect(combos.length).toBe(25)

  let derivedMixCount = 0
  let fallbackCount = 0

  for (const { id, mode, theme } of combos) {
    const isDark = mode === 'dark'
    it(`${id} [${mode}]: derived muted text is ≥4.5:1 or equals the foreground`, () => {
      const css = themeToCSS(theme, isDark)

      const bgRaw = emittedVar(css, 'background')
      const fgRaw = emittedVar(css, 'foreground')
      const mutedRaw = emittedVar(css, 'muted-foreground')

      // 画布必须是实色才能谈对比度；半透明画布（haze 的 rgba）走正文色分支。
      const bg = parseThemeColor(bgRaw)
      const fg = parseThemeColor(fgRaw)
      if (!bg || bg.a < 1) {
        expect(mutedRaw).toBe('var(--foreground)')
        return
      }
      if (!fg) throw new Error('Cannot parse foreground of ' + id + ': ' + fgRaw)

      const muted = resolveEmittedMuted(mutedRaw, bg, fg)
      if (muted === 'var(--foreground)') {
        // UIO1-03 分支二：正文色本身清不开 4.5:1（或最浅的淡化档也
        // 清不开派生裕量）——直接用正文色，不再变淡。
        fallbackCount++
        return
      }
      derivedMixCount++
      const ratio = contrastRatioOver(muted, bg)
      expect(ratio).toBeGreaterThanOrEqual(4.5)
    })

    it(`${id} [${mode}]: derives an elevated solid --surface from its own background`, () => {
      const resolved: ThemeOverrides = isDark && theme.dark ? { ...theme, ...theme.dark } : theme
      const css = themeToCSS(theme, isDark)
      const surfaceRaw = emittedVar(css, 'surface')
      if (resolved.paper) {
        expect(surfaceRaw).toBe('var(--paper)')
        return
      }
      const bg = parseThemeColor(emittedVar(css, 'background'))
      if (!bg || bg.a < 1) {
        // 半透明画布保留玻璃：surface 落回 --paper。
        expect(surfaceRaw).toBe('var(--paper)')
        return
      }
      // 不透明底色必须派生出不透明卡面（不允许白底叠白底也
      // 不允许透明卡面），并浮起可辨识的一档。
      expect(surfaceRaw).toMatch(/^color-mix\(in srgb,/)
      expect(surfaceRaw).not.toContain('transparent')
    })
  }

  it('haze: the rgba() canvas falls back to the foreground branch, never a guessed mix', () => {
    const haze = JSON.parse(readFileSync(join(THEMES_DIR, 'haze.json'), 'utf8')) as ThemeFile
    const css = themeToCSS(haze, true)
    expect(emittedVar(css, 'muted-foreground')).toBe('var(--foreground)')
    expect(emittedVar(css, 'surface')).toBe('var(--paper)')
  })

  it('the derivation actually mutes most solid-canvas combos (guards against an always-fallback regression)', () => {
    // 只有少数主题（正文色本来就贴着 AA 线的 solarized 等）走正文色分支。
    expect(derivedMixCount).toBeGreaterThanOrEqual(20)
    expect(fallbackCount).toBeLessThanOrEqual(5)
  })

  it('vitesse dark: the 8-digit hex foreground (#dbd7caee) parses and derives ≥4.5:1', () => {
    const parsed = parseThemeColor('#dbd7caee')
    expect(parsed).not.toBeNull()
    expect(parsed!.a).toBeCloseTo(238 / 255, 5)
    const vitesse = JSON.parse(readFileSync(join(THEMES_DIR, 'vitesse.json'), 'utf8')) as ThemeFile
    const css = themeToCSS(vitesse, true)
    const mutedRaw = emittedVar(css, 'muted-foreground')
    const bg = parseThemeColor(emittedVar(css, 'background'))!
    const fg = parseThemeColor(emittedVar(css, 'foreground'))!
    const muted = resolveEmittedMuted(mutedRaw, bg, fg)
    expect(muted).not.toBe('var(--foreground)')
    expect(contrastRatioOver(muted as ParsedColor, bg)).toBeGreaterThanOrEqual(4.5)
  })
})

describe('parseThemeColor', () => {
  it('parses 6-digit, 3-digit and 8-digit hex', () => {
    expect(parseThemeColor('#fbfbfa')).toEqual({ r: 251, g: 251, b: 250, a: 1 })
    expect(parseThemeColor('#17181a')).toEqual({ r: 23, g: 24, b: 26, a: 1 })
    expect(parseThemeColor('abc')).toEqual({ r: 170, g: 187, b: 204, a: 1 })
    expect(parseThemeColor('#00000000')).toEqual({ r: 0, g: 0, b: 0, a: 0 })
    expect(parseThemeColor('#dbd7caee')).toEqual({ r: 219, g: 215, b: 202, a: 238 / 255 })
  })

  it('parses rgba()/rgb() with legacy commas and modern slash syntax', () => {
    expect(parseThemeColor('rgba(0, 0, 0, 0.4)')).toEqual({ r: 0, g: 0, b: 0, a: 0.4 })
    expect(parseThemeColor('rgb(10 20 30 / 50%)')).toEqual({ r: 10, g: 20, b: 30, a: 0.5 })
    expect(parseThemeColor('rgb(1,2,3)')).toEqual({ r: 1, g: 2, b: 3, a: 1 })
  })

  it('returns null for formats the pipeline does not resolve', () => {
    expect(parseThemeColor('oklch(0.98 0.003 265)')).toBeNull()
    expect(parseThemeColor('rebeccapurple')).toBeNull()
    expect(parseThemeColor('')).toBeNull()
  })
})
