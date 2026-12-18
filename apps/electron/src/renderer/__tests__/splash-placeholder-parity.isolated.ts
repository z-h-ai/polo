/**
 * POO-420 A1 — the first-frame placeholder in `index.html` must be visually
 * identical to the RESTING state of `SplashScreen`: same full-viewport
 * background surface (--background), same stacking level (--z-splash), the
 * same PoloAiSymbol SVG centered at scale(1.5) with height 2rem in the accent
 * color — and it must paint immediately: no opacity, no delay, no animation.
 *
 * The SplashScreen is rendered at rest on happy-dom with motion/react mocked
 * into plain divs that keep the `initial`/`animate` values as data attributes
 * (so the rest-state scale/opacity stay assertable), and the placeholder is
 * parsed from the SOURCE index.html. Geometry/property parity is asserted on
 * the style rules and the SVG structure; the Tailwind classes on the splash
 * map to the same CSS custom properties (h-8 = calc(0.25rem × 8) = 2rem per
 * index.css `--spacing`, bg-background → var(--background), text-accent →
 * var(--accent), z-splash → var(--z-splash)).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/__tests__/splash-placeholder-parity.isolated.ts`
 */
import { describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import React, { createElement as h } from 'react'

if (typeof window === 'undefined') GlobalRegistrator.register()

const stableTranslate = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stableTranslate, i18n: { language: 'en' } }),
  I18nextProvider: ({ children }: { children?: React.ReactNode }) => children,
}))
// motion.div at REST: keep initial/animate as data attributes, drop the
// animation machinery (same recipe as ChatDisplay.stream-render-count).
mock.module('motion/react', () => ({
  motion: {
    div: ({ children, className, initial, animate, ...rest }: Record<string, unknown>) =>
      h('div', {
        className,
        'data-motion-initial': initial === undefined ? null : JSON.stringify(initial),
        'data-motion-animate': animate === undefined ? null : JSON.stringify(animate),
        children,
        ...rest,
      }),
    p: ({ children, ...rest }: Record<string, unknown>) => h('p', { ...rest, children }),
  },
  AnimatePresence: ({ children }: { children?: React.ReactNode }) => children,
}))

const RENDERER_DIR = join(import.meta.dir, '..')
const indexHtmlSource = readFileSync(join(RENDERER_DIR, 'index.html'), 'utf8')
const indexCssSource = readFileSync(join(RENDERER_DIR, 'index.css'), 'utf8')

const { SplashScreen } = await import('../components/SplashScreen')
const { render, cleanup } = await import('@testing-library/react')

/** The inline style block that styles the placeholder (happy-dom's parsed
 * <style> elements carry no textContent, so the block comes off the raw
 * source — the single `<style>` that mentions the placeholder id). */
function placeholderStyleText(): string {
  const blocks = [...indexHtmlSource.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]!)
  const block = blocks.find((candidate) => candidate.includes('#_boot_splash'))
  expect(block).toBeTruthy()
  return block!
}

/** The placeholder markup, parsed through a real DOM. */
function parsePlaceholder(): { container: Element; symbol: Element; styleText: string; svg: Element } {
  const document = new DOMParser().parseFromString(indexHtmlSource, 'text/html')
  const container = document.querySelector('#_boot_splash')
  expect(container).toBeTruthy()
  expect(container!.getAttribute('aria-hidden')).toBe('true')
  const styleText = placeholderStyleText()
  const symbol = document.querySelector('#_boot_splash_symbol')
  expect(symbol).toBeTruthy()
  const svg = symbol!.querySelector('svg')
  expect(svg).toBeTruthy()
  return { container: container!, symbol: symbol!, styleText, svg: svg! }
}

/** Collapse whitespace so the hand-written style rules compare robustly. */
const normalizedStyle = (styleText: string): string => styleText.replace(/\s+/g, '')

describe('splash placeholder parity (POO-420 A1)', () => {
  it('the SplashScreen renders its rest state: centered full-viewport surface, scale 1.5, opacity 1', () => {
    try {
      const { container } = render(h(SplashScreen, { isExiting: false }))
      const surface = container.firstElementChild as HTMLElement
      // The classes the placeholder mirrors: fixed inset-0 full viewport, the
      // splash stacking level, flex-centering, the background surface.
      expect(surface.className).toContain('fixed')
      expect(surface.className).toContain('inset-0')
      expect(surface.className).toContain('z-splash')
      expect(surface.className).toContain('flex')
      expect(surface.className).toContain('items-center')
      expect(surface.className).toContain('justify-center')
      expect(surface.className).toContain('bg-background')
      // Rest state: scale 1.5 on the symbol wrapper, opacity 1, no exit.
      const initial = JSON.parse(surface.firstElementChild!.getAttribute('data-motion-initial')!) as Record<string, unknown>
      const animate = JSON.parse(surface.firstElementChild!.getAttribute('data-motion-animate')!) as Record<string, unknown>
      expect(initial).toMatchObject({ scale: 1.5, opacity: 1 })
      expect(animate).toMatchObject({ scale: 1.5, opacity: 1 })
      const symbol = surface.firstElementChild!.querySelector('svg')!
      expect(symbol.getAttribute('viewBox')).toBe('0 0 100 100')
      expect(symbol.getAttribute('height')).toBeNull() // sized by the class
      expect(symbol.className.baseVal ?? symbol.getAttribute('class')).toContain('h-8')
      expect(symbol.className.baseVal ?? symbol.getAttribute('class')).toContain('text-accent')
    } finally {
      cleanup()
    }
  })

  it('the placeholder paints the same surface: --background, --z-splash, centered, scale 1.5, 2rem svg in --accent', () => {
    const { container, symbol, styleText, svg } = parsePlaceholder()
    const css = normalizedStyle(styleText)

    // Full-viewport surface on the splash's background token and stacking level.
    expect(css).toContain('#_boot_splash{position:fixed;inset:0;')
    expect(css).toContain('z-index:var(--z-splash)')
    expect(css).toContain('display:flex;align-items:center;justify-content:center;')
    expect(css).toContain('background:var(--background)')
    // The symbol wrapper is scaled like the splash's rest-state motion.div.
    expect(css).toContain('#_boot_splash_symbol{transform:scale(1.5);}')
    // The svg carries the accent color and the 2rem height (h-8).
    expect(css).toContain('svg{height:2rem;width:2rem;color:var(--accent);}')

    // The CSS custom properties the placeholder uses are really defined, and
    // the splash's classes resolve to the same tokens.
    expect(indexCssSource).toMatch(/--z-splash:\s*600/)
    expect(indexCssSource).toMatch(/--background:*/)
    expect(indexCssSource).toMatch(/--accent:/)
    expect(indexCssSource).toContain('--spacing: 0.25rem') // h-8 → 2rem

    // The DOM shape mirrors the SplashScreen tree: container > scaled symbol > svg.
    expect(container.firstElementChild).toBe(symbol)
    expect(symbol.firstElementChild).toBe(svg)
  })

  it('the placeholder SVG is the PoloAiSymbol SVG', () => {
    const { svg } = parsePlaceholder()
    expect(svg.getAttribute('viewBox')).toBe('0 0 100 100')
    expect(svg.getAttribute('fill')).toBe('none')
    const paths = Array.from(svg.querySelectorAll('path'))
    const circles = Array.from(svg.querySelectorAll('circle'))
    expect(paths).toHaveLength(2)
    expect(circles).toHaveLength(2)
    // Same geometry as components/icons/PoloAiSymbol.tsx, attribute by attribute.
    expect(paths.map((path) => path.getAttribute('d'))).toEqual([
      'M 22 85 V 10 H 44 A 19 19 0 0 1 44 48 H 34',
      'M 60 65 V 85 H 68',
    ])
    expect(paths.every((path) => path.getAttribute('stroke') === 'currentColor')).toBe(true)
    expect(paths.map((path) => path.getAttribute('stroke-width'))).toEqual(['8', '4'])
    expect(circles.map((circle) => `${circle.getAttribute('cx')},${circle.getAttribute('cy')},r=${circle.getAttribute('r')}`)).toEqual([
      '42,76,r=9',
      '84,76,r=9',
    ])
    expect(circles.every((circle) => circle.getAttribute('fill') === 'currentColor')).toBe(true)
  })

  it('the placeholder paints immediately: no opacity, no delay, no animation anywhere in it', () => {
    const { styleText, container } = parsePlaceholder()
    const css = normalizedStyle(styleText)
    expect(css).not.toContain('opacity')
    expect(css).not.toContain('animation')
    expect(css).not.toContain('transition')
    expect(css).not.toContain('delay')
    // The markup itself carries no style attribute and no animation leftovers.
    expect(container.hasAttribute('style')).toBe(false)
    expect(normalizedStyle(container.outerHTML)).not.toContain('opacity')
    expect(normalizedStyle(container.outerHTML)).not.toContain('animation')
  })
})
