import { describe, expect, it, mock } from 'bun:test'

// Review #6 + POO-434 安静纸面: secondary text must actually clear WCAG AA.
// These assertions pin the muted-foreground token rule (not just "not
// fg-50") by computing WCAG contrast ratios from the declared colors, so a
// regression below the 4.5:1 line fails here with the measured number in
// the message. The default theme now derives the token as
// `color-mix(in srgb, var(--foreground) 65%, var(--background))` in both
// modes — the same rule themeToCSS applies to the preset themes.

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
const indexCss = (await import('../index.css?raw')).default
const base = (await import('../../../../../.agents/skills/polo-ai-client-design-system/assets/tokens/workbench-base.css?raw')).default
const review = (await import('../../../../../.agents/skills/polo-ai-client-design-system/assets/tokens/workbench-review.css?raw')).default
const { createClientWorkbenchStyle } = await import('../lib/client-workbench-style')

const AA_NORMAL_TEXT = 4.5

/** oklch() → gamma sRGB (CSS Color 4 matrices), rounded to 8-bit like the
 * compositor does before blending/reporting. */
function oklchToRgb(L: number, C: number, H: number): [number, number, number] {
  const h = (H * Math.PI) / 180
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b
  const s_ = L - 0.0894841775 * a - 1.291485548 * b
  const l = l_ ** 3
  const m = m_ ** 3
  const s = s_ ** 3
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  const gamma = (c: number): number => {
    const clamped = Math.min(1, Math.max(0, c))
    return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055
  }
  return [gamma(r), gamma(g), gamma(bl)].map(v => Math.round(v * 255)) as [number, number, number]
}

function hexToRgb(hex: string): [number, number, number] {
  return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number]
}

function relativeLuminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb.map(c => {
    const v = c / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la]
  return (hi + 0.05) / (lo + 0.05)
}

function parseOklch(value: string): [number, number, number] {
  const m = value.match(/oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)/)
  if (!m) throw new Error('Not an oklch value: ' + value)
  return oklchToRgb(Number(m[1]), Number(m[2]), Number(m[3]))
}

function parseColorValue(value: string): [number, number, number] {
  if (value.startsWith('#')) return hexToRgb(value)
  if (value.startsWith('oklch(')) return parseOklch(value)
  throw new Error('Unsupported color value in this assertion: ' + value)
}

/** Resolve the derived `color-mix(in srgb, var(--foreground) N%,
 * var(--background))` form against the scope's own declared base colors. */
function resolveMutedMix(muted: string, foreground: string, background: string): [number, number, number] {
  const m = muted.match(/^color-mix\(in srgb,\s*var\(--foreground\)\s*(\d+)%,\s*var\(--background\)\)$/)
  if (!m) throw new Error('Derived muted-foreground must be a 65%-style fg/bg mix: ' + muted)
  const keep = Number(m[1]) / 100
  const fg = parseColorValue(foreground)
  const bg = parseColorValue(background)
  return [0, 1, 2].map(i => Math.round(fg[i]! * keep + bg[i]! * (1 - keep))) as [number, number, number]
}

/** Extract `--name` from the given `:root { … }` / `.dark { … }` block. */
function tokenIn(css: string, scopePattern: RegExp, name: string): string {
  const scope = css.match(scopePattern)?.[1]
  const value = scope?.match(new RegExp(name.replace(/-/g, '\\-') + '\\s*:\\s*([^;]+)'))?.[1]?.trim()
  if (!value) throw new Error('Missing token ' + name + ' in scope')
  return value
}

describe('muted-foreground token clears WCAG AA in each mode', () => {
  it('light theme: the derived fg/bg mix ≥ 4.5:1 against the warm paper background', () => {
    const muted = tokenIn(indexCss, /:root\s*\{([^}]+)\}/, '--muted-foreground')
    expect(muted).toMatch(/^color-mix\(in srgb, var\(--foreground\) \d+%, var\(--background\)\)$/)
    const ratio = contrastRatio(
      resolveMutedMix(muted, tokenIn(indexCss, /:root\s*\{([^}]+)\}/, '--foreground'), tokenIn(indexCss, /:root\s*\{([^}]+)\}/, '--background')),
      parseColorValue(tokenIn(indexCss, /:root\s*\{([^}]+)\}/, '--background'))
    )
    expect(ratio).toBeGreaterThanOrEqual(AA_NORMAL_TEXT)
  })

  it('dark theme: its own derived value (never a copied light solid) ≥ 4.5:1 against the dark background', () => {
    const darkScope = indexCss.match(/^\.dark\s*\{([^}]+)\}/m)
    expect(darkScope).not.toBeNull()
    const muted = darkScope![1]!.match(/--muted-foreground\s*:\s*([^;]+)/)?.[1]!.trim()!
    const foreground = darkScope![1]!.match(/--foreground\s*:\s*([^;]+)/)?.[1]!.trim()!
    const background = darkScope![1]!.match(/--background\s*:\s*([^;]+)/)?.[1]!.trim()!
    // The derivation rule is shared with light; only the base colors differ.
    expect(muted).toMatch(/^color-mix\(in srgb, var\(--foreground\) \d+%, var\(--background\)\)$/)
    const ratio = contrastRatio(resolveMutedMix(muted, foreground, background), parseColorValue(background))
    expect(ratio).toBeGreaterThanOrEqual(AA_NORMAL_TEXT)
  })

  it('workbench hosts publish no muted pin — secondary text inherits the theme-derived token; the §13.14 material literal stays ≥ 4.5:1 on the canonical canvas', () => {
    const style = createClientWorkbenchStyle(base, review)
    // POO-434 复审 L3/UIO1-03: no host-scope --muted-foreground alias — the
    // inherited theme value rules every light host (preset themes recolor it;
    // the default light theme lands on index.css's 65% derivation).
    expect(style['--muted-foreground']).toBeUndefined()
    // The marker-gated material rules keep their §13.14 literal, and it must
    // still hold AA on the canonical canvas.
    const materialMuted = style['--client-material-fg-muted']!
    expect(materialMuted).toMatch(/^#[0-9a-f]{6}$/i)
    const canvas = base.match(/--background:\s*([^;]+);/)?.[1]!.trim()!
    const ratio = contrastRatio(hexToRgb(materialMuted), hexToRgb(canvas))
    expect(ratio).toBeGreaterThanOrEqual(AA_NORMAL_TEXT)
  })
})

describe('POO-434 quiet-paper token rules in the renderer stylesheet', () => {
  it('the frozen POO-41 surface pins are gone: gated surfaces inherit the theme', () => {
    expect(indexCss.includes('#6e56cf')).toBe(false)
    expect(indexCss.includes('#a98be1')).toBe(false)
    expect(indexCss.includes('oklch(0.68 0.01 270)')).toBe(false)
    expect(indexCss.includes("-webkit-font-smoothing: auto")).toBe(false)
    // No region re-scopes --shadow-xs to a blur elevation anymore.
    expect(indexCss.match(/--shadow-xs:\s*[^;]*\d+px\s+\d+px/g) ?? []).toEqual([])
  })

  it('复审 M3(a): the scenic (Haze) TopBar keeps its glass — html[data-scenic] restores an 18px backdrop blur on the material bar', () => {
    // 安静纸面把顶栏改实色平涂（U4 去掉了 backdrop-blur-[18px]）；scenic 下
    // --background 本身 55% 半透明，这条风景专属规则保留毛玻璃。source
    // contract：字符串钉住选择器与数值（出图佐证之外的回归闸）。
    expect(indexCss).toContain('html[data-scenic] .client-material-bar {\n  backdrop-filter: blur(18px);\n}')
  })

  it('shadows collapse to 1px hairlines while floating layers keep their light projection', () => {
    // 卡片/按钮/输入框/工具条：--shadow-minimal 与 .shadow-middle 是细线。
    expect(indexCss).toContain('--shadow-minimal:\n    rgba(0, 0, 0, 0) 0px 0px 0px 0px,\n    rgba(0, 0, 0, 0) 0px 0px 0px 0px,\n    rgba(var(--foreground-rgb), var(--shadow-border-opacity)) 0px 0px 0px 1px;')
    expect(indexCss).toContain('.shadow-middle {\n    box-shadow: 0 0 0 1px rgba(var(--foreground-rgb), var(--shadow-border-opacity));\n  }')
    // 浮层保留很轻投影（L5(b)：断言真实数值——blur 层的 alpha 与位移
    // 不为零，而不是只断言令牌存在）。
    expect(indexCss).toContain('.popover-styled {')
    const modalSmall = indexCss.match(/--shadow-modal-small:\s*((?:[^\n;]+\n?)+?);/)?.[1]
    expect(modalSmall).toBeTruthy()
    // Hairline ring layer.
    expect(modalSmall).toMatch(/rgba\(var\(--foreground-rgb\), 0\.06\) 0px 0px 0px 1px/)
    // At least one blur layer with a non-zero alpha AND a non-zero offset:
    // the light projection the floating layers are contractually owed.
    // Alphas may be literals or `calc(var(--shadow-blur-opacity) * F)` —
    // evaluated here against the declared opacity so the number asserted is
    // the number rendered.
    const blurOpacity = Number(indexCss.match(/--shadow-blur-opacity:\s*([\d.]+)/)?.[1])
    expect(blurOpacity).toBeGreaterThan(0)
    const layers = modalSmall!.matchAll(/rgba\(0, 0, 0, ([^)]+(?:\)[^,]*)?)\) 0px (-?[\d.]+)px (-?[\d.]+)px (-?[\d.]+)px/g)
    const evaluated = [...layers].map((m) => {
      const alphaRaw = m[1]!
      const alpha = alphaRaw.startsWith('calc')
        ? Number(alphaRaw.match(/([\d.]+)\s*\)\s*$/)?.[1]) * blurOpacity
        : Number(alphaRaw)
      return { alpha, y: Number(m[2]), blur: Number(m[3]), spread: Number(m[4]) }
    })
    expect(evaluated.length).toBeGreaterThan(0)
    expect(evaluated.some(l => l.alpha > 0 && (l.y > 0 || l.blur > 0 || l.spread > 0))).toBe(true)
  })
})
