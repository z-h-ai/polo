import { describe, expect, it } from 'bun:test'

// POO-500 PA-LEGACY (D9/Q9-C): the workspace-level automations UI is retired.
// The nav:automations sidebar group (with its scheduled/event/agentic children
// and live counts), the automation-config EditPopover entries and the
// AutomationsListPanel mount must stay gone, while the POO-497 project
// 自动任务 group (nav:projectAutomations) must remain untouched. These are
// raw-source contract assertions on the real components (same pattern as
// AppShell.shell-compact-gate.test.ts) so a re-introduction of the retired
// surfaces fails in CI instead of only in a visual pass.
//
// Assertions target CODE SHAPES (imports, JSX, route builders, context-menu
// literals) — prose comments that document the retirement deliberately do not
// trip them.

const appShellTsx = (await import('../AppShell.tsx?raw')).default
const sidebarMenuTsx = (await import('../SidebarMenu.tsx?raw')).default
const mainContentPanelTsx = (await import('../MainContentPanel.tsx?raw')).default
const editPopoverTsx = (await import('@/components/ui/EditPopover.tsx?raw')).default
const automationsListPanelTsx = (await import('../../automations/AutomationsListPanel.tsx?raw')).default
const automationInfoPageTsx = (await import('../../automations/AutomationInfoPage.tsx?raw')).default

describe('POO-500 PA-LEGACY: the workspace automations UI is retired', () => {
  it('AppShell no longer builds the nav:automations sidebar group or its scheduled/event/agentic children', () => {
    // The literal ids the old nav group / children were registered under.
    expect(appShellTsx).not.toContain('"nav:automations"')
    expect(appShellTsx).not.toContain('"nav:automations:scheduled"')
    expect(appShellTsx).not.toContain('"nav:automations:event"')
    expect(appShellTsx).not.toContain('"nav:automations:agentic"')
    // The old titles / counts / handlers / navigation builders. The retired
    // title keys are asserted through an assembled needle: the i18n coverage
    // scanner reads test sources too, and these keys are deliberately absent
    // from en.json, so writing the translation call as a literal here trips it.
    const retiredTitleKeys = [
      'sidebar.automations',
      'sidebar.scheduled',
      'sidebar.eventBased',
      'sidebar.agentic',
      'sidebar.allAutomations',
    ]
    const tCall = (key: string) => ['t("', key, '")'].join('')
    for (const key of retiredTitleKeys) {
      expect(appShellTsx).not.toContain(tCall(key))
    }
    expect(appShellTsx).not.toContain('automationTypeCounts')
    expect(appShellTsx).not.toContain('handleAutomationsScheduledClick')
    expect(appShellTsx).not.toContain('handleAutomationsEventClick')
    expect(appShellTsx).not.toContain('handleAutomationsAgenticClick')
    expect(appShellTsx).not.toContain('handleAutomationsClick')
    expect(appShellTsx).not.toContain('openAddAutomation')
    expect(appShellTsx).not.toContain('routes.view.automations(')
    expect(appShellTsx).not.toContain('routes.view.automationsScheduled')
    expect(appShellTsx).not.toContain('routes.view.automationsEvent')
    expect(appShellTsx).not.toContain('routes.view.automationsAgentic')
    // The list mount and the automations-mode header「+」entry.
    expect(appShellTsx).not.toContain('<AutomationsListPanel')
    expect(appShellTsx).not.toContain("getEditConfig('automation-config'")
    // The keyboard-nav entry and the delete-confirm dialog are gone too.
    expect(appShellTsx).not.toContain("id: 'nav:automations'")
    expect(appShellTsx).not.toContain('dialog.deleteAutomation.title')
  })

  it('AppShell keeps the POO-497 project 自动任务 group intact', () => {
    expect(appShellTsx).toContain('"nav:projectAutomations"')
    expect(appShellTsx).toContain('projectAutomations.kind.scheduled')
    expect(appShellTsx).toContain('projectAutomations.kind.triggered')
  })

  it('no automation-config EditPopover registry entry remains', () => {
    expect(editPopoverTsx).not.toContain("| 'automation-config'")
    expect(editPopoverTsx).not.toContain("'automation-config': (")
    expect(automationsListPanelTsx).not.toContain('getEditConfig(')
    expect(automationInfoPageTsx).not.toContain('getEditConfig(')
  })

  it('SidebarMenu no longer offers the automations menu (add + learn-more)', () => {
    expect(sidebarMenuTsx).not.toContain("| 'automations'")
    expect(sidebarMenuTsx).not.toContain("type === 'automations'")
    expect(sidebarMenuTsx).not.toContain('onAddAutomation')
    expect(sidebarMenuTsx).not.toContain('sidebarMenu.addAutomation')
    expect(sidebarMenuTsx).not.toContain('sidebarMenu.learnMoreAutomations')
  })

  it('MainContentPanel no longer mounts AutomationInfoPage or the automation multi-select branch', () => {
    expect(mainContentPanelTsx).not.toContain("from '../automations/AutomationInfoPage'")
    expect(mainContentPanelTsx).not.toContain('<AutomationInfoPage')
    expect(mainContentPanelTsx).not.toContain('isAutomationsNavigation')
    expect(mainContentPanelTsx).not.toContain('automationsAtom')
    expect(mainContentPanelTsx).not.toContain('automationSelection.')
  })

  it('retired locale keys are gone from en.json (no missing-key fallback to raw keys)', async () => {
    const en = (await import('@polo-ai/shared/i18n/locales/en.json')).default as Record<string, string>
    const retired = [
      'sidebar.automations',
      'sidebar.scheduled',
      'sidebar.eventBased',
      'sidebar.agentic',
      'sidebar.allAutomations',
      'sidebarMenu.addAutomation',
      'sidebarMenu.learnMoreAutomations',
      'dialog.deleteAutomation.title',
      'dialog.deleteAutomation.description',
      'editPopover.label.automationConfiguration',
      'editPopover.example.automationConfig',
      'automations.schedulingRequiresRunning',
      'automations.editFile',
      'automations.addAutomation',
      'sendToWorkspace.type.automation',
      'sendToWorkspace.type.automations',
      'multiSelect.selected.automation_one',
      'multiSelect.selected.automation_other',
    ]
    for (const key of retired) {
      expect(en[key]).toBeUndefined()
    }
    // The project 自动任务 copy the new UI relies on must still exist.
    expect(en['projectAutomations.title']).toBeDefined()
  })
})
