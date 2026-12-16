/** POO-392 U4 / POO-289: the ⌘1/⌘2/⌘3 digits belong to the TAB STRIP
 * (TabShell: ⌘1 = Home, ⌘2… = strip order), so the zone-focus actions move
 * to explicit `ctrl` bindings (⌃1/⌃2/⌃3). This file pins the registry's
 * ctrl semantics with the real ActionRegistryProvider and real window
 * keydown dispatch (happy-dom, macOS UA so `mod` = ⌘):
 * - `ctrl+1` matches a REAL Control press;
 * - ⌘1 NEVER matches `ctrl+1` (needsMod stays false) — and nothing in the
 *   registry claims ⌘1 anymore, so the key falls through unconsumed to the
 *   TabShell strip handler;
 * - the display renders the distinct ⌃ glyph on macOS ("Ctrl+" elsewhere,
 *   asserted through the mocked platform module).
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

// The platform mock pins this process to macOS: registry.tsx's `import { isMac }`
// binding freezes the mock's value at first read, so the flag CANNOT be
// flipped per-test (an in-file flip does not propagate — POO-392 fix2 C5
// verified). The real non-mac branch therefore runs in the sibling
// registry-ctrl-hotkey.nonmac.interaction.isolated.ts, whose Windows UA makes
// platform.isMac false at import time.
let mockIsMac = true
mock.module('@/lib/platform', () => ({
  get isMac() { return mockIsMac },
  get isWindows() { return !mockIsMac },
  get isLinux() { return false },
  isWebUI: false,
  getFileManagerName: () => (mockIsMac ? 'Finder' : 'Explorer'),
  PATH_SEP: mockIsMac ? '/' : '\\',
  getPathBasename: (p: string) => p.split(mockIsMac ? '/' : '\\').pop() ?? p,
}))

const { render, cleanup } = await import('@testing-library/react')
const { ActionRegistryProvider, useActionRegistry, useAction } = await import('@/actions')

let fired: string[] = []

function Probe() {
  const { getHotkeyDisplay } = useActionRegistry()
  // The same registrations AppShell owns — the registry dispatches the first
  // ENABLED handler, so these probes observe exactly the production path.
  useAction('nav.focusSidebar', () => { fired.push('focusSidebar') })
  useAction('nav.focusNavigator', () => { fired.push('focusNavigator') })
  useAction('nav.focusChat', () => { fired.push('focusChat') })
  useAction('app.newChat', () => { fired.push('newChat') })
  return createElement('div', {
    'data-testid': 'ctrl-hotkey-probe',
    'data-display-sidebar': getHotkeyDisplay('nav.focusSidebar') ?? '',
    'data-display-navigator': getHotkeyDisplay('nav.focusNavigator') ?? '',
    'data-display-chat': getHotkeyDisplay('nav.focusChat') ?? '',
    'data-display-newchat': getHotkeyDisplay('app.newChat') ?? '',
  })
}

afterEach(cleanup)

function mountRegistry() {
  fired = []
  render(createElement(ActionRegistryProvider, { children: createElement(Probe) }))
}

function fireKey(init: { key: string; code?: string; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: init.key,
    code: init.code ?? init.key,
    metaKey: init.metaKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    shiftKey: init.shiftKey ?? false,
    bubbles: true,
    cancelable: true,
  })
  window.dispatchEvent(event)
  return event
}

describe('registry ctrl bindings (POO-392 U4 / POO-289)', () => {
  it('a real Control+digit press dispatches the zone-focus actions (⌃1/⌃2/⌃3)', () => {
    mountRegistry()
    fireKey({ key: '1', ctrlKey: true })
    fireKey({ key: '2', ctrlKey: true })
    fireKey({ key: '3', ctrlKey: true })
    expect(fired).toEqual(['focusSidebar', 'focusNavigator', 'focusChat'])
  })

  it('⌘1 NEVER matches ctrl+1 — nothing consumes it (TabShell owns the strip digits)', () => {
    mountRegistry()
    const event = fireKey({ key: '1', metaKey: true })
    expect(fired).toEqual([])
    expect(event.defaultPrevented).toBe(false)
  })

  it('⌘2 / ⌘3 likewise stay unconsumed by the registry', () => {
    mountRegistry()
    fireKey({ key: '2', metaKey: true })
    fireKey({ key: '3', metaKey: true })
    expect(fired).toEqual([])
  })

  it('⌘+Control+1 does not match ctrl+1 (a ctrl binding excludes the platform modifier)', () => {
    mountRegistry()
    const event = fireKey({ key: '1', ctrlKey: true, metaKey: true })
    expect(fired).toEqual([])
    expect(event.defaultPrevented).toBe(false)
  })

  it('⌘N still dispatches app.newChat (the ctrl change did not disturb mod bindings)', () => {
    mountRegistry()
    fireKey({ key: 'n', metaKey: true })
    expect(fired).toEqual(['newChat'])
  })

  it('plain digits without any modifier match nothing', () => {
    mountRegistry()
    const event = fireKey({ key: '1' })
    expect(fired).toEqual([])
    expect(event.defaultPrevented).toBe(false)
  })

  it('display renders the distinct ⌃ glyph on macOS (⌃1, ⌃2, ⌃3)', () => {
    mockIsMac = true
    mountRegistry()
    expect(document.querySelector('[data-testid="ctrl-hotkey-probe"]')?.getAttribute('data-display-sidebar')).toBe('⌃1')
    expect(document.querySelector('[data-testid="ctrl-hotkey-probe"]')?.getAttribute('data-display-navigator')).toBe('⌃2')
    expect(document.querySelector('[data-testid="ctrl-hotkey-probe"]')?.getAttribute('data-display-chat')).toBe('⌃3')
    // mod keeps its own glyph — the two modifiers never render alike on mac.
    expect(document.querySelector('[data-testid="ctrl-hotkey-probe"]')?.getAttribute('data-display-newchat')).toBe('⌘N')
  })

  it('non-mac display branch pins "Ctrl+" for explicit ctrl bindings (raw-source contract)', async () => {
    // The platform const is module-frozen, so the non-mac branch cannot be
    // flipped inside this shared process — the REAL non-mac behavior runs in
    // registry-ctrl-hotkey.nonmac.interaction.isolated.ts (Windows UA →
    // platform.isMac false at import time); this file keeps a source pin as
    // a cheap tripwire for the ternary (same raw-source contract pattern as
    // the AppShell tests).
    const source = (await import('../registry.tsx?raw')).default
    expect(source).toContain("if (part === 'ctrl') return isMac ? '⌃' : 'Ctrl'")
  })
})
