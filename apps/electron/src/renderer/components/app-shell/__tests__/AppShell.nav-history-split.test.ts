import { describe, expect, it } from 'bun:test'

// POO-392 U3: history navigation follows the ACTIVE TAB. While the home tab
// is active, ⌘[ / ⌘] (nav.goBack / nav.goForward) must walk the ClientPage
// route stack (the home surface's own history — back only, its stack cannot
// be re-walked forward); every other tab keeps the conversation-history
// handlers. Mounting the full AppShell is out of scope for this contract —
// like the frameless-top-inset / shell-compact-gate contracts, the wiring is
// pinned against the real source so a regression fails in CI.

const appShellTsx = (await import('../AppShell.tsx?raw')).default

/** The nav-history wiring block: from the POO-392 comment to the last
 * goForward registration. */
function navHistoryBlock(): string {
  const start = appShellTsx.indexOf('// History navigation — POO-392 U3')
  const end = appShellTsx.indexOf('// Search match navigation')
  expect(start).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(start)
  return appShellTsx.slice(start, end)
}

describe('POO-392 U3: AppShell history navigation follows the active tab', () => {
  it('nav.goBack walks the ClientPage stack while the home tab is active', () => {
    const block = navHistoryBlock()
    // The split decision reads the SHELL's active tab (the same source the
    // strip renders), not the navigation route.
    expect(block).toContain('shellActiveTab.type === \'home\'')
    // Back at the home root is a no-op — safe to press anywhere on home.
    expect(block).toContain('clientPage?.back()')
    // Non-home tabs keep the conversation-history handler verbatim.
    expect(block).toMatch(/useAction\('nav\.goBack', \(\) => \{[\s\S]*?goBack\(\)/)
  })

  it('nav.goForward on the home tab is a deliberate no-op (the stack cannot be re-walked); other tabs keep goForward', () => {
    const block = navHistoryBlock()
    expect(block).toMatch(/useAction\('nav\.goForward', \(\) => \{[\s\S]*?shellActiveTab\.type === 'home'[\s\S]*?goForward\(\)/)
    // The home branch must NOT call goForward() (ClientPageContext publishes
    // no forward walk).
    const forwardBlock = block.match(/useAction\('nav\.goForward'[\s\S]*?\}\)\n/)?.[0] ?? ''
    expect(forwardBlock).not.toContain('clientPage?.forward')
    expect(forwardBlock).toContain('no-op')
  })

  it('the optional ClientPage reader is the only new wiring (session history still flows through useNavigation)', () => {
    expect(appShellTsx).toContain('import { useOptionalClientPage } from "@/context/ClientPageContext"')
    expect(appShellTsx).toContain('const clientPage = useOptionalClientPage()')
    // The arrow alternatives (⌘←/⌘→) are explicitly out of this card's scope
    // and keep the session-history handlers.
    expect(appShellTsx).toContain("useAction('nav.goBackAlt', goBack)")
    expect(appShellTsx).toContain("useAction('nav.goForwardAlt', goForward)")
  })
})
