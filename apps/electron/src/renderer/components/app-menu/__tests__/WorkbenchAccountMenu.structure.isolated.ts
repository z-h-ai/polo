/** POO-326 U1 (rule 01, scenario AMN-01): the account menu structure after the
 * "Polo AI" submenu is removed. Expected order, top to bottom: account name,
 * Settings, Credits and usage, Enterprise admin console, Creator center,
 * space switcher, Toggle theme, separator, New Window (flat, shortcut shown),
 * Help, Debug (debug mode only), separator, Log out. The Edit/View/Window
 * submenus have no renderer surface anymore — zoom is on the U2 global
 * shortcuts, minimize/maximize on the system window buttons.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactNode } from 'react'

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => ({ resolvedMode: 'light', setMode: () => {} }),
}))

// The account name, Settings leaf and logout leaf render only when the shell
// context is present — provide the same shape TopBar does.
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({
    currentAdminUser: { displayName: 'Ada', username: 'ada' },
    onOpenSettings: () => {},
    onAdminLogout: async () => {},
  }),
}))

GlobalRegistrator.register()
setupI18n()

// Plain-DOM dropdown mocks — same pattern as ProductSpaceSwitcher.interaction.
// The mock factory must provide every named binding statically imported by
// consumers (workbench-controls imports the two Content primitives).
mock.module('@/components/ui/styled-dropdown', () => ({
  DropdownMenuSub: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuShortcut: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  StyledDropdownMenuContent: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => createElement('div', props, children),
  StyledDropdownMenuSubContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  StyledDropdownMenuItem: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('button', { type: 'button', ...props }, children),
  StyledDropdownMenuSeparator: () => createElement('hr'),
  StyledDropdownMenuSubTrigger: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => createElement('div', props, children),
}))

// The switcher is a menu leaf with its own coverage; this file asserts order.
mock.module('@/components/product-space/ProductSpaceSwitcher', () => ({
  ProductSpaceSwitcher: () => createElement('div', { 'data-testid': 'product-space-switcher' }),
}))

const { cleanup, render, screen } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { ActionRegistryProvider } = await import('@/actions')
const { WorkbenchAccountMenu } = await import('../WorkbenchAccountMenu')

let isDebugMode = false
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    isDebugMode: async () => isDebugMode,
    openUrl: async () => {},
    checkForUpdates: async () => {},
    installUpdate: async () => {},
    menuToggleDevTools: async () => {},
  },
})

function tree() {
  return createElement(I18nextProvider, { i18n }, createElement(ActionRegistryProvider, {
    children: createElement(WorkbenchAccountMenu, {
      onNewWindow: () => {},
      canOpenPayment: true,
      onOpenPayment: () => {},
      canOpenEnterpriseAdmin: true,
      onOpenEnterpriseAdmin: () => {},
      canOpenCreatorCenter: true,
      onOpenCreatorCenter: () => {},
      canCreateEnterprise: true,
      onOpenCreateEnterprise: () => {},
      onLogoutRequest: () => {},
    }),
  }))
}

beforeEach(() => {
  isDebugMode = false
})

afterEach(cleanup)

function following(a: Element, b: Element): boolean {
  return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
}

describe('WorkbenchAccountMenu structure (POO-326 U1, AMN-01)', () => {
  it('the "Polo AI" group and the Edit/View/Window submenus are gone', () => {
    const { container } = render(tree())
    // The group label (and its i18n key, deleted in this unit) must be absent.
    expect(container.textContent).not.toContain('Polo AI')
    expect(screen.queryByText('Edit')).toBeNull()
    expect(screen.queryByText('View')).toBeNull()
    expect(screen.queryByText('Window')).toBeNull()
  })

  it('New Window is a flat leaf with its shortcut, testid menu-new-window', () => {
    render(tree())
    const item = screen.getByTestId('menu-new-window')
    expect(item.textContent).toContain('New Window')
    // Display form follows the registered UA (happy-dom defaults to Windows
    // here); assert the shortcut is shown without pinning the platform.
    expect(item.textContent).toMatch(/⇧⌘N|Ctrl\+Shift\+N/)
  })

  it('required entries are all present: settings, payment, admin, creator, switcher, theme, help, logout', () => {
    render(tree())
    expect(screen.getByTestId('topbar-account-settings')).not.toBeNull()
    expect(screen.getByTestId('topbar-payment')).not.toBeNull()
    expect(screen.getByTestId('topbar-enterprise-admin')).not.toBeNull()
    expect(screen.getByTestId('topbar-creator-center')).not.toBeNull()
    expect(screen.getByTestId('product-space-switcher')).not.toBeNull()
    expect(screen.getByText('Toggle theme')).not.toBeNull()
    expect(screen.getByText('Help')).not.toBeNull()
    expect(screen.getByText('Log out')).not.toBeNull()
  })

  it('rule-01 order: theme < separator < New Window < Help; logout stays last', () => {
    const { container } = render(tree())
    const theme = screen.getByText('Toggle theme')
    const newWindow = screen.getByTestId('menu-new-window')
    const help = screen.getByText('Help')
    const logout = screen.getByText('Log out')
    expect(following(theme, newWindow)).toBe(true)
    expect(following(newWindow, help)).toBe(true)
    expect(following(help, logout)).toBe(true)
    // A separator sits between the theme toggle and New Window (rule 01).
    const separators = Array.from(container.querySelectorAll('hr'))
    const sep = separators.find(node => following(theme, node) && following(node, newWindow))
    expect(sep).toBeTruthy()
  })

  it('debug submenu renders only in debug mode', async () => {
    const { container, unmount } = render(tree())
    expect(container.textContent).not.toContain('Debug')
    unmount()
    // The debug flag is read once per mount from electronAPI.isDebugMode —
    // flip the stub, remount, and let the async read land before asserting.
    isDebugMode = true
    const second = render(tree())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(second.container.textContent).toContain('Debug')
  })
})
