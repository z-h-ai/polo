import { describe, expect, it } from 'bun:test'

// POO-323: the 1.3× touch-target block in index.css hangs on
// `@container shell (max-width: 768px)`, which measures the PANEL-STACK
// container (PanelStackContainer's @container/shell nodes — the right sidebar
// is a sibling outside them). On desktop, opening the right sidebar squeezed
// that container below 768px and silently armed the phone scaling while
// AppShell's JS compact verdict (isAutoCompact, from useContainerWidth on the
// OUTER [data-assistant-shell] box that DOES include the sidebar) stayed
// desktop — one icon row ended up mixing 44px and 26px buttons. The fix gates
// every selector in the block on `[data-shell-compact]`, which AppShell
// writes from the SAME isAutoCompact verdict on the SAME outer box, and
// which the MobileWebUIFrame phone frame carries permanently. These
// assertions read the real sources so a regression fails in CI instead of
// only in a visual pass (same raw-source contract pattern as
// AppShell.frameless-top-inset.test.ts).

const appShellTsx = (await import('../AppShell.tsx?raw')).default
const indexCss = (await import('../../../index.css?raw')).default
const mobileFrameTsx = (await import('../../../playground/demos/mobile-webui/MobileWebUIFrame.tsx?raw')).default

/** Brace-matched `@container shell (max-width: 768px) { … }` block, marker included. */
function extractShellContainerBlock(css: string): string {
  const start = css.indexOf('@container shell (max-width: 768px)')
  if (start === -1) return ''
  const bodyStart = css.indexOf('{', start)
  let depth = 0
  for (let i = bodyStart; i < css.length; i++) {
    if (css[i] === '{') depth += 1
    else if (css[i] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(start, i + 1)
    }
  }
  return ''
}

/** Every selector of every rule in the block (comments stripped, per-selector split). */
function ruleSelectors(block: string): string[] {
  const body = block.slice(block.indexOf('{') + 1, block.lastIndexOf('}'))
  const withoutComments = body.replace(/\/\*[\s\S]*?\*\//g, '')
  const selectors: string[] = []
  const ruleRe = /([^{}]+)\{[^{}]*\}/g
  let match: RegExpExecArray | null
  while ((match = ruleRe.exec(withoutComments)) !== null) {
    for (const selector of match[1]!.split(',')) {
      const trimmed = selector.trim()
      if (trimmed) selectors.push(trimmed)
    }
  }
  return selectors
}

describe('POO-323: the shell-container phone scaling is gated on the JS compact verdict', () => {
  it('every selector inside @container shell (max-width: 768px) starts with [data-shell-compact]', () => {
    const block = extractShellContainerBlock(indexCss)
    expect(block).not.toBe('')
    const selectors = ruleSelectors(block)
    // Lower bound only: the block must not collapse to something vacuous
    // (POO-323 touched 12 rules / 14 selectors).
    expect(selectors.length).toBeGreaterThanOrEqual(10)
    const unguarded = selectors.filter((selector) => !selector.startsWith('[data-shell-compact]'))
    expect(unguarded).toEqual([])
  })

  it('the outer assistant shell writes data-shell-compact from isAutoCompact (the same box useContainerWidth measures)', () => {
    const shellTag = appShellTsx.match(/<div\s+ref=\{shellRef\}[^>]*>/)?.[0] ?? ''
    expect(shellTag).not.toBe('')
    expect(shellTag).toContain('data-assistant-shell="true"')
    expect(shellTag).toContain('data-shell-compact={isAutoCompact || undefined}')
  })

  it('the MobileWebUIFrame phone frame carries data-shell-compact on its shell container', () => {
    const shellDiv = mobileFrameTsx.match(/<div[^>]*@container\/shell[^>]*>/)?.[0] ?? ''
    expect(shellDiv).not.toBe('')
    expect(shellDiv).toContain('data-shell-compact="true"')
  })
})
