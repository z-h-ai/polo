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
// reduced-motion.test.ts / global-focus-styles.test.ts).

const appShellTsx = (await import('../AppShell.tsx?raw')).default
const indexCss = (await import('../../../index.css?raw')).default
const mobileFrameTsx = (await import('../../../playground/demos/mobile-webui/MobileWebUIFrame.tsx?raw')).default

/** All brace-matched `@container shell (max-width: 768px) { … }` blocks, marker included. */
function extractShellContainerBlocks(css: string): string[] {
  const blocks: string[] = []
  let searchFrom = 0
  for (;;) {
    const start = css.indexOf('@container shell (max-width: 768px)', searchFrom)
    if (start === -1) return blocks
    const bodyStart = css.indexOf('{', start)
    let end = -1
    let depth = 0
    for (let i = bodyStart; i < css.length; i++) {
      if (css[i] === '{') depth += 1
      else if (css[i] === '}') {
        depth -= 1
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    if (end === -1) return blocks
    blocks.push(css.slice(start, end + 1))
    searchFrom = end + 1
  }
}

/** Every rule in the block body (comments stripped). Rule bodies are single-level, so the flat regex is safe. */
function blockRules(block: string): { selector: string; body: string }[] {
  const body = block.slice(block.indexOf('{') + 1, block.lastIndexOf('}'))
  const withoutComments = body.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules: { selector: string; body: string }[] = []
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g
  let match: RegExpExecArray | null
  while ((match = ruleRe.exec(withoutComments)) !== null) {
    rules.push({ selector: match[1]!.trim(), body: match[2]!.trim() })
  }
  return rules
}

/** The per-selector split of one rule's selector list (`, ` groups). */
function ruleSelectorList(selector: string): string[] {
  return selector.split(',').map((part) => part.trim()).filter((part) => part.length > 0)
}

describe('POO-323: the shell-container phone scaling is gated on the JS compact verdict', () => {
  it('every selector in EVERY @container shell (max-width: 768px) block starts with [data-shell-compact] (each block: 12 rules / 15 selectors)', () => {
    // ALL blocks, not just the first: a second same-condition block appended
    // later with bare selectors must fail here, not hide behind the first.
    const blocks = extractShellContainerBlocks(indexCss)
    expect(blocks.length).toBeGreaterThanOrEqual(1)
    for (const block of blocks) {
      const rules = blockRules(block)
      // Exact counts (POO-323 touched 12 rules / 15 selectors): adding or
      // dropping a rule updates this deliberately instead of drifting past.
      expect(rules.length).toBe(12)
      const selectors = rules.flatMap((rule) => ruleSelectorList(rule.selector))
      expect(selectors.length).toBe(15)
      const unguarded = selectors.filter((selector) => !selector.startsWith('[data-shell-compact]'))
      expect(unguarded).toEqual([])
    }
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
