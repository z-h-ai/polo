/**
 * POO-449 U1 — TabContent's surface-leave dismiss, end to end on the REAL
 * TabContent + SurfaceLeaveDismiss + scope provider:
 *
 * - with the polo surface active, a SimpleDropdown menu and a controlled
 *   Radix Dialog (the production `dialog.tsx` wrapper) both portal to body
 *   and both register into the `polo-surface` scope;
 * - switching the surface to home (the same visible fact
 *   `activeType === 'polo' || 'project'`) closes BOTH: the portal nodes are
 *   gone from body and `listBodyLayers('polo-surface')` is empty;
 * - a layer registered OUTSIDE the provider (home page's own dropdowns live
 *   there — the 误伤 guard) is NOT closed: its DOM survives and its null
 *   scope entry stays.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/tab-browser/__tests__/TabContent.surface-leave-dismiss.isolated.tsx`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}
if (typeof (globalThis as Record<string, unknown>).ResizeObserver === 'undefined') {
  ;(globalThis as Record<string, unknown>).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

// The polo/home bodies are harness machinery here (this file's subject is the
// dismiss wiring, not their provider cascade — same discipline as the
// TabShell suites' ClientHomeRouter stub).
mock.module('@/components/circles/ClientHomeRouter', () => ({
  ClientHomeRouter: () => createElement('div', { 'data-testid': 'home-body-stub' }),
}))
// TabContent's graph reaches ThemeContext's Vite import.meta.glob — inert
// stand-in (undefined theme = light; nothing here reads the theme).
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => ({ isDark: false }),
}))

// The TabShell facts TabContent reads — driven by this mutable holder so the
// test can flip the ACTIVE SURFACE (polo → home) through a rerender.
const tabShellHolder: { activeTabType: 'polo' | 'home' } = { activeTabType: 'polo' }
mock.module('@/context/TabShellContext', () => ({
  TabShellProvider: ({ children }: { children?: React.ReactNode }) => children ?? null,
  useTabShell: () => ({
    installedApps: [],
    openTabs: [],
    backgroundTabs: [],
    activeTab: {
      id: tabShellHolder.activeTabType === 'polo' ? 'polo-tab' : 'home',
      appId: '',
      type: tabShellHolder.activeTabType,
      title: '',
    },
    activeTabId: tabShellHolder.activeTabType === 'polo' ? 'polo-tab' : 'home',
    isReady: true,
    activeWebAppNavigation: null,
    webAppPartition: null,
  }),
}))

import { createElement, useState } from 'react'
import { createPortal } from 'react-dom'

// Component imports stay DYNAMIC (below the mocks + GlobalRegistrator) — bun
// hoists static imports above them and Radix then evaluates against a
// window-less global, silently skipping portal mounts.
const {
  SimpleDropdown,
  SimpleDropdownItem,
  useRegisterBodyLayer,
  listBodyLayers,
  resetBodyLayersForTests,
  POLO_SURFACE_SCOPE,
} = await import('@polo-ai/ui')
const { Dialog, DialogContent, DialogTitle } = await import('@/components/ui/dialog')

const { render, cleanup, fireEvent } = await import('@testing-library/react')
const { TabContent } = await import('../TabContent')

beforeEach(() => {
  resetBodyLayersForTests()
  tabShellHolder.activeTabType = 'polo'
})

afterEach(() => {
  cleanup()
  resetBodyLayersForTests()
})

/** The polo surface body: one SimpleDropdown (internal open state) and one
 * CONTROLLED Radix Dialog — the two U1 reference families. */
function PoloSurface() {
  const [dialogOpen, setDialogOpen] = useState(true)
  return createElement(
    'div',
    null,
    createElement(SimpleDropdown, {
      trigger: createElement('button', { type: 'button', 'data-testid': 'polo-menu-trigger' }, 'Menu'),
      onOpenChange: () => {},
      children: [
        createElement(SimpleDropdownItem, { onClick: () => {}, children: 'Item A' }),
        createElement(SimpleDropdownItem, { onClick: () => {}, children: 'Item B' }),
      ],
    }),
    createElement(
      Dialog,
      { open: dialogOpen, onOpenChange: setDialogOpen },
      createElement(DialogContent, {
        'data-testid': 'polo-dialog-content',
        children: createElement(DialogTitle, null, 'Rename'),
      } as never),
    ),
  )
}

/** A layer mounted OUTSIDE any scope provider — the home page's own floats
 * live under the same contract (`scope: null`, never owner-dismissed). */
function UnownedLayer() {
  const [open, setOpen] = useState(true)
  useRegisterBodyLayer(open, () => setOpen(false), 'UnownedProbe')
  return open
    ? createPortal(createElement('div', { 'data-testid': 'unowned-layer' }, 'home float'), document.body)
    : null
}

function Host() {
  return createElement(
    'div',
    null,
    createElement(UnownedLayer),
    createElement(TabContent, {
      renderPolo: () => createElement(PoloSurface),
    }),
  )
}

function openPoloMenu() {
  fireEvent.click(document.querySelector('[data-testid="polo-menu-trigger"]') as HTMLElement)
}

describe('TabContent surface-leave dismiss (POO-449 U1)', () => {
  it('leaving the polo surface closes BOTH reference families; the unowned layer survives', () => {
    const { rerender } = render(createElement(Host))
    openPoloMenu()

    // Both portal nodes are up…
    expect(document.querySelectorAll('[data-simple-dropdown-item]').length).toBeGreaterThan(0)
    expect(document.querySelector('[data-testid="polo-dialog-content"]')).not.toBeNull()
    // …and both families registered into the owner's scope, while the probe
    // registered OUTSIDE it.
    expect(listBodyLayers(POLO_SURFACE_SCOPE).map((entry) => entry.label).sort()).toEqual([
      'Dialog',
      'SimpleDropdown',
    ])
    expect(listBodyLayers(null).map((entry) => entry.label)).toEqual(['UnownedProbe'])

    // Switch the ACTIVE SURFACE: polo → home (⌘1 / home click funnel).
    tabShellHolder.activeTabType = 'home'
    rerender(createElement(Host))

    // Both portal nodes are gone from body…
    expect(document.querySelectorAll('[data-simple-dropdown-item]')).toHaveLength(0)
    expect(document.querySelector('[data-testid="polo-dialog-content"]')).toBeNull()
    // …the scope's registry is empty, and the unowned layer is untouched.
    expect(listBodyLayers(POLO_SURFACE_SCOPE)).toHaveLength(0)
    expect(document.querySelector('[data-testid="unowned-layer"]')).not.toBeNull()
    expect(listBodyLayers(null).map((entry) => entry.label)).toEqual(['UnownedProbe'])
  })

  it('an unopened surface has nothing to dismiss (no residue on first paint)', () => {
    render(createElement(Host))
    // Only the controlled dialog is open; the menu has not registered.
    expect(listBodyLayers(POLO_SURFACE_SCOPE).map((entry) => entry.label)).toEqual(['Dialog'])
    expect(document.querySelectorAll('[data-simple-dropdown-item]')).toHaveLength(0)

    // The flip with nothing open stays a no-op.
    tabShellHolder.activeTabType = 'home'
    cleanup()
    expect(listBodyLayers(POLO_SURFACE_SCOPE)).toHaveLength(0)
    expect(listBodyLayers(null)).toHaveLength(0)
  })
})
