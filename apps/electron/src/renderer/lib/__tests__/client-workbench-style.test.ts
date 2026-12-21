import { describe, expect, it, mock } from 'bun:test'

// The Vite-only theme loader is outside this CSS adapter contract.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
const { createClientWorkbenchStyle } = await import('../client-workbench-style')
const base = (await import('../../../../../../.agents/skills/polo-ai-client-design-system/assets/tokens/workbench-base.css?raw')).default
const review = (await import('../../../../../../.agents/skills/polo-ai-client-design-system/assets/tokens/workbench-review.css?raw')).default

describe('canonical workbench CSS consumption', () => {
  it('loads actual raw source strings and retains the final review declaration without a semicolon', () => {
    expect(typeof base).toBe('string')
    expect(typeof review).toBe('string')
    const style = createClientWorkbenchStyle(base, review)
    expect(style['--wb-line']).toBe('var(--border)')
    expect(style['--client-workbench-focus-outline']).toBe('2px solid var(--accent)')
    expect(style['--client-workbench-focus-offset']).toBe('3px')
  })

  it('POO-434: no longer publishes base colors, fonts or radii — hosts inherit the theme', () => {
    const style = createClientWorkbenchStyle(base, review)
    for (const inherited of [
      '--background', '--surface', '--foreground', '--accent', '--info', '--success',
      '--destructive', '--border', '--on-accent',
      '--font-sans', '--font-mono',
      '--radius-card', '--radius-pill',
    ] as const) {
      expect(style[inherited]).toBeUndefined()
    }
    expect(style.fontFamily).toBeUndefined()
    expect(style.fontSize).toBeUndefined()
    // Derived aliases still resolve against the (inherited) theme variables.
    expect(style['--card']).toBe('var(--surface)')
    expect(style['--popover']).toBe('var(--surface)')
    expect(style['--primary']).toBe('var(--accent)')
    expect(style['--primary-foreground']).toBe('var(--accent-foreground)')
    expect(style['--ring']).toBe('var(--accent)')
    expect(style['--foreground-10']).toBe('var(--fg-10)')
    // POO-434 复审 L3/UIO1-03: secondary text is NOT pinned here anymore —
    // the hosts publish no --muted-foreground, so it inherits the theme-
    // derived value from the renderer root (preset themes recolor it; the
    // §13.14 literal survives only as --client-material-fg-muted for the
    // marker-gated material rules).
    expect(style['--muted-foreground']).toBeUndefined()
    expect(style['--client-material-fg-muted']).toMatch(/^#/)
    expect(style['--shadow-xs']).toBe('var(--shadow-minimal)')
    expect(style['--shadow-modal-small']).toBe('var(--shadow-panel)')
  })

  it('follows base then review cascade and rebinds derived aliases in the consumer scope', () => {
    const style = createClientWorkbenchStyle(base, review + '\n:root{--fg-10:#2468ace;--shadow-panel:0 0 1px #111;--final:inherit}')
    // The cascade keeps later :root wins for carried (non-inherited) tokens…
    expect(style['--shadow-panel']).toBe('0 0 1px #111')
    expect(style['--final']).toBe('inherit')
    // …and the alias for a replaced mix token rebinds to the overridden source.
    expect(style['--foreground-10']).toBe('var(--fg-10)')
    expect(style['--muted']).toBe('var(--fg-5)')
  })

  it('fails visibly if the owned source contract loses required declarations', () => {
    expect(() => createClientWorkbenchStyle(base.replace('--shadow-panel:', '--removed:'), review)).toThrow('Incomplete')
    expect(() => createClientWorkbenchStyle(base, review.replace('--client-material-fg-muted:', '--removed:'))).toThrow(
      'Missing workbench source muted foreground token'
    )
  })
})
