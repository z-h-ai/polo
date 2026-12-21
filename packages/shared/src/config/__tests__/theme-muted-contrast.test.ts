import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  contrastRatioOver,
  parseThemeColor,
  themeToCSS,
  type ParsedColor,
  type ThemeFile,
} from '../theme'

// POO-434 安静纸面 UIO1-03：15 套配色主题逐套切换后，派生的次要文字必须
// 清楚可读——对每个明暗组合断言「对比度 ≥ 4.5:1」或「直接用正文色」（主题
// 自带正文色本身达不到 4.5:1 时不再变淡）。复审 M1：次要文字同时落在画布
// （--background）与派生卡面（--surface）上，两个背景都要 ≥ 4.5:1。
// 复审 M2：带 alpha 的前景（vitesse 深色 #dbd7caee）按 CSS color-mix 的
// 预乘语义复算——混合结果自身带 alpha，先按预乘解出 RGBA 再合成到底色。

const THEMES_DIR = join(import.meta.dir, '..', '..', '..', '..', '..', 'apps', 'electron', 'resources', 'themes')

/** Resolve the emitted `--muted-foreground` value the way the browser does:
 * `color-mix(in srgb, var(--foreground) N%, var(--background))` premultiplies,
 * so the result keeps an alpha of `keep*fgA + (1-keep)` and its channels are
 * divided by that alpha (CSS Color 5). `contrastRatioOver` then composites
 * this (possibly translucent) result onto whichever backdrop it paints. */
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
  const outAlpha = keep * foreground.a + (1 - keep)
  return {
    r: Math.round(((foreground.r * keep * foreground.a + background.r * (1 - keep)) / outAlpha)),
    g: Math.round(((foreground.g * keep * foreground.a + background.g * (1 - keep)) / outAlpha)),
    b: Math.round(((foreground.b * keep * foreground.a + background.b * (1 - keep)) / outAlpha)),
    a: outAlpha,
  }
}

/** The derived `--surface` value's channels as it renders on the canvas —
 * mirroring deriveSurfaceColor (explicit paper wins, translucent paper
 * composites onto the canvas, dark lifts 6% toward the foreground with the
 * same premultiplication, light mixes 60% toward white). */
function resolveEmittedSurface(
  emitted: string,
  background: ParsedColor,
  foreground: ParsedColor
): ParsedColor | null {
  const paper = emitted.match(/^var\(--paper\)$/)
  if (paper) return null // explicit paper: its literal channels are not re-derived here
  const m = emitted.match(
    /^color-mix\(in srgb,\s*var\(--foreground\)\s*([\d.]+)%,\s*var\(--background\)\)$/
  )
  if (m) {
    const keep = Number(m[1]) / 100
    return {
      r: Math.round(foreground.r * keep * foreground.a + background.r * (1 - keep * foreground.a)),
      g: Math.round(foreground.g * keep * foreground.a + background.g * (1 - keep * foreground.a)),
      b: Math.round(foreground.b * keep * foreground.a + background.b * (1 - keep * foreground.a)),
      a: 1,
    }
  }
  const light = emitted.match(/^color-mix\(in srgb,\s*var\(--background\)\s*([\d.]+)%,\s*white\)$/)
  if (light) {
    const keep = Number(light[1]) / 100
    return {
      r: Math.round(background.r * keep + 255 * (1 - keep)),
      g: Math.round(background.g * keep + 255 * (1 - keep)),
      b: Math.round(background.b * keep + 255 * (1 - keep)),
      a: 1,
    }
  }
  throw new Error('Unexpected derived surface form: ' + emitted)
}

function emittedVar(css: string, name: string): string {
  const value = emittedVarOrNull(css, name)
  if (!value) throw new Error('themeToCSS did not emit --' + name + ': ' + css)
  return value
}

/** 复审 M3(b)/M4: --surface and --muted-foreground are CONDITIONALLY emitted
 * now (translucent scenic canvas / unresolvable color formats emit nothing
 * and index.css's own values apply). */
function emittedVarOrNull(css: string, name: string): string | null {
  return css.match(new RegExp('--' + name + '\\s*:\\s*([^;]+);'))?.[1]?.trim() ?? null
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
    it(`${id} [${mode}]: derived muted text is ≥4.5:1 on canvas AND card, or equals the foreground`, () => {
      const css = themeToCSS(theme, isDark)

      const bgRaw = emittedVar(css, 'background')
      const fgRaw = emittedVar(css, 'foreground')
      const mutedRaw = emittedVarOrNull(css, 'muted-foreground')

      // 复审 M4：基色解析不了（oklch/hsl/命名色）时不派生——不输出
      // --muted-foreground，级联落回 index.css 自己的派生值。
      const bg = parseThemeColor(bgRaw)
      const fg = parseThemeColor(fgRaw)
      if (!bg || !fg) {
        expect(mutedRaw).toBeNull()
        return
      }

      // 画布必须是实色才能谈对比度；半透明画布（haze 的 rgba）走正文色分支。
      if (bg.a < 1) {
        expect(mutedRaw).toBe('var(--foreground)')
        return
      }

      // 复审 M1：派生卡面的渲染通道（有则作为第二个对比背景）。显式
      // paper 主题直接解析 paper 字面量（半透 paper 合成到画布上）。
      const resolved = isDark && theme.dark ? { ...theme, ...theme.dark } : theme
      const surfaceRaw = emittedVarOrNull(css, 'surface')
      let surface: ParsedColor | null = null
      if (surfaceRaw && /^var\(--paper\)$/.test(surfaceRaw)) {
        const paper = resolved.paper ? parseThemeColor(resolved.paper) : null
        if (paper && paper.a >= 1) surface = paper
        else if (paper) {
          surface = {
            r: Math.round(paper.r * paper.a + bg.r * (1 - paper.a)),
            g: Math.round(paper.g * paper.a + bg.g * (1 - paper.a)),
            b: Math.round(paper.b * paper.a + bg.b * (1 - paper.a)),
            a: 1,
          }
        }
      } else if (surfaceRaw) {
        surface = resolveEmittedSurface(surfaceRaw, bg, fg)
      }
      const muted = resolveEmittedMuted(mutedRaw!, bg, fg)
      if (muted === 'var(--foreground)') {
        // UIO1-03 分支二：正文色本身清不开 4.5:1（画布或卡面任一不达标，
        // 或最浅的淡化档也清不开派生裕量）——直接用正文色，不再变淡。
        fallbackCount++
        return
      }
      derivedMixCount++
      expect(contrastRatioOver(muted, bg)).toBeGreaterThanOrEqual(4.5)
      // M1 的另一半：卡面上的次要文字同样达标。
      if (surface) {
        expect(contrastRatioOver(muted, surface)).toBeGreaterThanOrEqual(4.5)
      }
    })

    it(`${id} [${mode}]: derives an elevated solid --surface, or emits nothing when it cannot`, () => {
      const resolved = isDark && theme.dark ? { ...theme, ...theme.dark } : theme
      const css = themeToCSS(theme, isDark)
      const surfaceRaw = emittedVarOrNull(css, 'surface')
      const bg = parseThemeColor(emittedVar(css, 'background'))
      if (resolved.paper) {
        expect(surfaceRaw).toBe('var(--paper)')
        return
      }
      if (!bg || bg.a < 1) {
        // 复审 M3(b)/M4：半透明画布（风景玻璃）与解析不了的底色都不输出
        // --surface——沿用 index.css 的不透明卡面，不再派生出 40% 透黑。
        expect(surfaceRaw).toBeNull()
        return
      }
      // 不透明底色必须派生出不透明卡面（不允许白底叠白底也
      // 不允许透明卡面），并浮起可辨识的一档。
      expect(surfaceRaw).toMatch(/^color-mix\(in srgb,/)
      expect(surfaceRaw).not.toContain('transparent')
    })
  }

  it('haze: the rgba() canvas falls back to the foreground branch and emits NO --surface', () => {
    const haze = JSON.parse(readFileSync(join(THEMES_DIR, 'haze.json'), 'utf8')) as ThemeFile
    const css = themeToCSS(haze, true)
    expect(emittedVar(css, 'muted-foreground')).toBe('var(--foreground)')
    // 复审 M3(b)：--surface 不再落 var(--paper)（= rgba(0,0,0,0.4) 透黑），
    // 而是不输出——卡片沿用 index.css 的不透明深色卡面。
    expect(emittedVarOrNull(css, 'surface')).toBeNull()
  })

  it('the derivation actually mutes most solid-canvas combos (guards against an always-fallback regression)', () => {
    // 只有少数主题（正文色本来就贴着 AA 线的 solarized 等）走正文色分支。
    expect(derivedMixCount).toBeGreaterThanOrEqual(20)
    expect(fallbackCount).toBeLessThanOrEqual(5)
  })

  it('vitesse dark: the translucent 8-digit hex foreground (#dbd7caee) derives with the alpha premultiplied (M2)', () => {
    const parsed = parseThemeColor('#dbd7caee')
    expect(parsed).not.toBeNull()
    expect(parsed!.a).toBeCloseTo(238 / 255, 5)
    const vitesse = JSON.parse(readFileSync(join(THEMES_DIR, 'vitesse.json'), 'utf8')) as ThemeFile
    const css = themeToCSS(vitesse, true)
    const mutedRaw = emittedVar(css, 'muted-foreground')
    const bg = parseThemeColor(emittedVar(css, 'background'))!
    const fg = parseThemeColor(emittedVar(css, 'foreground'))!
    expect(fg.a).toBeLessThan(1)
    // 带 alpha 的解析复算：混合结果自带 alpha，先解出 RGBA 再对底色求比。
    const muted = resolveEmittedMuted(mutedRaw, bg, fg)
    expect(muted).not.toBe('var(--foreground)')
    expect(contrastRatioOver(muted as ParsedColor, bg)).toBeGreaterThanOrEqual(4.5)
    // 卡面（M1）同样达标。
    const surface = resolveEmittedSurface(emittedVar(css, 'surface'), bg, fg)
    expect(surface).not.toBeNull()
    expect(contrastRatioOver(muted as ParsedColor, surface!)).toBeGreaterThanOrEqual(4.5)
  })
})

describe('POO-434 复审 M4: unresolvable color formats do not participate in the derivation', () => {
  it('DEFAULT_THEME dark (oklch base colors): no --muted-foreground / --surface emitted — index.css .dark (the same 65% rule) applies', () => {
    const themeToCSSFn = themeToCSS
    const css = themeToCSSFn(
      {
        background: 'oklch(0.165 0.0045 75)',
        foreground: 'oklch(0.95 0.004 85)',
        accent: 'oklch(0.65 0.22 293)',
      },
      true
    )
    expect(parseThemeColor('oklch(0.165 0.0045 75)')).toBeNull()
    expect(css).not.toContain('--muted-foreground:')
    expect(css).not.toContain('--surface:')
    // 其余可直发的令牌照常输出。
    expect(css).toContain('--background: oklch(0.165 0.0045 75);')
  })

  it('custom hsl()/named-color theme: the derivation is skipped, base vars still emitted', () => {
    const css = themeToCSS(
      { background: 'hsl(220 14% 96%)', foreground: 'rebeccapurple' },
      false
    )
    expect(css).not.toContain('--muted-foreground:')
    expect(css).not.toContain('--surface:')
    expect(css).toContain('--background: hsl(220 14% 96%);')
    expect(css).toContain('--foreground: rebeccapurple;')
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
