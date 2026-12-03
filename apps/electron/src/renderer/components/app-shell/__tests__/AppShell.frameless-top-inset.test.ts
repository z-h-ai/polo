import { describe, expect, it } from 'bun:test'

// POO-249 visual tweak: the frameless desktop PROJECT tab renders the
// conversation area as a rounded white card that must not hug the window top
// edge — the shell's outer container mirrors the bottom PANEL_EDGE_INSET at
// the top, and the light-material stylesheet keeps the card's TOP corners
// rounded (the square-top override was removed). These assertions read the
// real sources so a regression fails in CI instead of only in a visual pass
// (same raw-source contract pattern as reduced-motion.test.ts /
// global-focus-styles.test.ts).

const appShellTsx = (await import('../AppShell.tsx?raw')).default
const indexCss = (await import('../../../index.css?raw')).default

describe('POO-249 frameless project tab: top inset + rounded top corners', () => {
  it('the assistant shell pads the top by PANEL_EDGE_INSET on the frameless desktop project tab only', () => {
    const styleBlock = appShellTsx
      .match(/data-assistant-shell="true"[\s\S]*?style=\{\{([\s\S]*?)\}\}/)?.[1] ?? ''
    expect(styleBlock).not.toBe('')
    // Frameless desktop project tab: top gap equals the bottom gap. A
    // TopBar-bearing tab (isFramelessProjectTab false) and the compact
    // (<768px) layout both stay at 0 through the same expression.
    expect(styleBlock).toContain('paddingTop: isFramelessProjectTab && !isAutoCompact ? PANEL_EDGE_INSET : 0')
    // The bottom/right mirror the gap is unchanged.
    expect(styleBlock).toContain('paddingBottom: isAutoCompact ? 0 : PANEL_EDGE_INSET')
    expect(styleBlock).toContain('paddingRight: isAutoCompact ? 0 : PANEL_EDGE_INSET')
  })

  it('the 6px top inset keeps a native window drag region (review P2)', () => {
    // POO-249 review P2: without a TopBar the inset band y = 0..6 has no
    // titlebar drag region, so it becomes a window drag dead zone. The shell
    // must render a dedicated strip inside the outer container, gated by the
    // SAME expression as the paddingTop.
    const stripBlock = appShellTsx
      .match(/\{isFramelessProjectTab && !isAutoCompact && \(\s*<div\s+data-testid="project-frameless-top-drag-region"[\s\S]*?\/>/)?.[0] ?? ''
    expect(stripBlock).not.toBe('')
    // Same gate as the top inset: tab-type based, compact keeps nothing.
    expect(stripBlock).toContain('isFramelessProjectTab && !isAutoCompact')
    // Native drag hand-off must be present on the strip itself.
    expect(stripBlock).toContain('titlebar-drag-region')
    // Exactly the inset height, anchored to the window top.
    expect(stripBlock).toContain('height: PANEL_EDGE_INSET')
  })

  it('the light material stylesheet no longer squares the frameless chat card top corners', () => {
    // The PanelSlot already rounds every corner with RADIUS_INNER; the
    // frameless override that zeroed the top corners must stay gone so the
    // card shows four rounded corners below the new 6px top gap.
    expect(indexCss).not.toMatch(
      /\[data-project-frameless='true'\]\s+\[data-panel-role='content'\]\[data-flat='true'\]\s*\{[^}]*border-top-(?:left|right)-radius:\s*0/,
    )
  })
})
