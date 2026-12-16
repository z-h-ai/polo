import { describe, expect, it } from 'bun:test'

// POO-393 U3 wiring contract, read against the real sources (same
// raw-source contract pattern as AppShell.nav-history-split.test.ts /
// AppShell.shell-compact-gate.test.ts — mounting the full AppShell is out of
// scope for this suite; the Esc LAYERING itself is unit-tested as pure
// resolvers in project-skills-utils.selection.isolated.ts and
// project-prompts-utils.escape.isolated.ts):
//
// - the two Esc actions are DEFINED BEFORE `chat.stopProcessing` AND BEFORE
//   `view.projectContextBack` (the registry matches in definition order, so
//   an open sub-view consumes Esc first — even when the 文件/置顶 page sits
//   open underneath it and ChatPage's own exit is armed too) with the
//   `escape` hotkey;
// - the AppShell handlers arm ONLY while their view is open and no overlay
//   is up — deliberately WITHOUT a !processing gate: while a sub-view is
//   open Esc closes it even mid-processing (the conversation interrupt keeps
//   its double-Esc on the chat view itself);
// - TAB_REACTIVATED (re-click on the ACTIVE project tab) closes both views
//   in AppShell and returns ChatPage's 文件/事实 page to messages.

const definitionsTs = (await import('@/actions/definitions.ts?raw')).default
const appShellTsx = (await import('../AppShell.tsx?raw')).default
const chatPageTsx = (await import('@/pages/ChatPage.tsx?raw')).default

function indexOfFirst(haystack: string, needle: string): number {
  const index = haystack.indexOf(needle)
  expect(index).toBeGreaterThan(-1)
  return index
}

describe('POO-393 U3: the sub-view Esc actions precede chat.stopProcessing in the registry', () => {
  it('definition order: view.projectSkillsBack / view.projectPromptsBack < chat.stopProcessing', () => {
    const skillsBack = indexOfFirst(definitionsTs, "'view.projectSkillsBack'")
    const promptsBack = indexOfFirst(definitionsTs, "'view.projectPromptsBack'")
    const stopProcessing = indexOfFirst(definitionsTs, "'chat.stopProcessing'")
    expect(skillsBack).toBeLessThan(stopProcessing)
    expect(promptsBack).toBeLessThan(stopProcessing)
  })

  it('POO-393 review: definition order — the sub-view exits precede view.projectContextBack (文件页 can sit UNDER an open sub-view)', () => {
    // The registry matches in definition order: with the 文件/置顶 page open
    // underneath the skills (or prompts) sub-view, ChatPage's
    // view.projectContextBack is armed too — if it were defined FIRST it
    // would swallow the first Esc and silently flip the COVERED page back to
    // messages instead of peeling the sub-view layer.
    const skillsBack = indexOfFirst(definitionsTs, "'view.projectSkillsBack'")
    const promptsBack = indexOfFirst(definitionsTs, "'view.projectPromptsBack'")
    const contextBack = indexOfFirst(definitionsTs, "'view.projectContextBack'")
    expect(skillsBack).toBeLessThan(contextBack)
    expect(promptsBack).toBeLessThan(contextBack)
  })

  it('both actions ride the escape hotkey in the View category with chat scope', () => {
    for (const id of ['view.projectSkillsBack', 'view.projectPromptsBack']) {
      const start = indexOfFirst(definitionsTs, `'${id}'`)
      const block = definitionsTs.slice(start, definitionsTs.indexOf('},', start))
      expect(block).toContain("defaultHotkey: 'escape'")
      expect(block).toContain("category: 'View'")
      expect(block).toContain("scope: 'chat'")
    }
  })
})

describe('POO-393 U3: AppShell arms the Esc exits only while the view is open (no !processing gate)', () => {
  it('view.projectSkillsBack: enabled = projectSkillsViewOpen && !hasOpenOverlay()', () => {
    const start = indexOfFirst(appShellTsx, "useAction('view.projectSkillsBack'")
    const block = appShellTsx.slice(start, appShellTsx.indexOf('})', start))
    expect(block).toContain('enabled: () => projectSkillsViewOpen && !hasOpenOverlay()')
    // The processing interrupt keeps its priority on the chat view — this
    // action must NOT gate on it.
    expect(block).not.toContain('isProcessing')
  })

  it('view.projectPromptsBack: enabled = projectPromptsViewOpen && !hasOpenOverlay()', () => {
    const start = indexOfFirst(appShellTsx, "useAction('view.projectPromptsBack'")
    const block = appShellTsx.slice(start, appShellTsx.indexOf('})', start))
    expect(block).toContain('enabled: () => projectPromptsViewOpen && !hasOpenOverlay()')
    expect(block).not.toContain('isProcessing')
  })

  it('the handlers reduce through the pure escape resolvers (layering stays unit-tested)', () => {
    expect(appShellTsx).toContain('resolveProjectSkillsEscapeTarget({')
    expect(appShellTsx).toContain('resolveProjectPromptsEscapeTarget({')
  })
})

describe('POO-393 U3: TAB_REACTIVATED returns the project workspace to its starting point', () => {
  it('AppShell: the listener gates on the ACTIVE tab (id + type project) and closes both views', () => {
    const start = indexOfFirst(appShellTsx, 'const handleTabReactivated')
    const block = appShellTsx.slice(start, appShellTsx.indexOf('window.removeEventListener(TAB_REACTIVATED_EVENT', start))
    // Foreign reactivations (other project tabs) are ignored via the detail id…
    expect(block).toContain('reactivatedTabId !== shellActiveTab.id')
    // …and the close only arms on a PROJECT tab.
    expect(block).toContain("shellActiveTab.type !== 'project'")
    expect(block).toContain('handleProjectSkillsCloseView()')
    expect(block).toContain('handleProjectPromptsCloseView()')
    // The event itself rides the shared navigate module constant.
    expect(block).toContain('window.addEventListener(TAB_REACTIVATED_EVENT, handleTabReactivated)')
  })

  it('ChatPage: the 文件/事实 page returns to messages on the same event (own optional-shell gate)', () => {
    const start = indexOfFirst(chatPageTsx, 'const handleTabReactivated')
    const block = chatPageTsx.slice(start, chatPageTsx.indexOf('window.removeEventListener(TAB_REACTIVATED_EVENT', start))
    // The gate reads through the OPTIONAL shell reader — isolated mounts
    // without TabShellProvider never arm the listener.
    expect(chatPageTsx).toContain('useOptionalTabShell()')
    expect(block).toContain('!tabShell')
    expect(block).toContain("tabShell.activeTabId !== reactivatedTabId || tabShell.activeTab.type !== 'project'")
    expect(block).toContain("setProjectTab('messages')")
    expect(block).toContain('window.addEventListener(TAB_REACTIVATED_EVENT, handleTabReactivated)')
  })

  it('ChatPage still owns view.projectContextBack unchanged (文件 view Esc)', () => {
    const start = indexOfFirst(chatPageTsx, "useAction('view.projectContextBack'")
    const block = chatPageTsx.slice(start, chatPageTsx.indexOf('})', start))
    // U3 touches only the skills/prompts exits — the 文件 view keeps its own
    // gate (overlay + processing).
    expect(block).toContain("() => setProjectTab('messages')")
    expect(block).toContain('!hasOpenOverlay()')
    expect(block).toContain('isProcessing')
  })
})
