import { describe, expect, it } from 'bun:test'

// POO-392 复查 A3: ⌘, must TOGGLE while the singleton settings tab is
// active. The Polo-route handback used to run FIRST — navigate() fired but
// the settings tab stayed active, so ⌘, read dead. The settings-active
// branch must win, and the handback must only apply while the settings tab
// is NOT active. Mounting the full AppShell is out of scope for this
// contract (same model as AppShell.nav-history-split.test.ts): the branch
// priority is pinned against the real source so a regression fails in CI.
// The dispatch half (GLOBAL_SETTINGS_EVENT → TabShell toggle semantics, and
// the Polo route staying untouched) is behavior-tested in
// tab-browser/__tests__/TabShell.global-settings.interaction.isolated.ts.

const appShellTsx = (await import('../AppShell.tsx?raw')).default

/** The app.settings registration block: from the useAction call to the next
 * useAction comment banner. */
function settingsActionBlock(): string {
  const start = appShellTsx.indexOf("useAction('app.settings'")
  expect(start).toBeGreaterThan(0)
  const end = appShellTsx.indexOf('// Keyboard shortcuts', start)
  expect(end).toBeGreaterThan(start)
  return appShellTsx.slice(start, end)
}

describe('POO-392 复查 A3: app.settings branch priority', () => {
  it('the settings-tab branch runs FIRST and toggles — before any Polo-route handback', () => {
    const block = settingsActionBlock()
    const settingsBranchAt = block.indexOf("shellActiveTab.type === 'settings'")
    const handbackAt = block.indexOf('navigate(routes.view.allSessions())')
    expect(settingsBranchAt).toBeGreaterThan(-1)
    expect(handbackAt).toBeGreaterThan(settingsBranchAt)
    // While the settings TAB is active the handler hands the shortcut to the
    // toggle entry and returns — the handback branch is never reached.
    const settingsBranch = block.slice(settingsBranchAt, handbackAt)
    expect(settingsBranch).toContain('(onOpenSettingsToggle ?? onOpenSettings)()')
    expect(settingsBranch).toContain('return')
    expect(settingsBranch).not.toContain('navigate(')
  })

  it('the Polo-route handback stays guarded (stale settings route, settings tab not active) and the plain case toggles', () => {
    const block = settingsActionBlock()
    expect(block).toContain('if (isSettingsNavigation(navState))')
    const handbackAt = block.indexOf('navigate(routes.view.allSessions())')
    expect(handbackAt).toBeGreaterThan(-1)
    // After the guarded handback, a plain ⌘, (no settings route anywhere)
    // still reaches the toggle entry.
    const tail = block.slice(handbackAt)
    expect(tail).toContain('(onOpenSettingsToggle ?? onOpenSettings)()')
  })
})
