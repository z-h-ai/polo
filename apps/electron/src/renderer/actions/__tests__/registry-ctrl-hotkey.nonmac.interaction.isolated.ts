/** POO-392 fix2 (C5): the registry ctrl/mod semantics on the NON-mac
 * platform branch, run for real. `isMac` comes from `@/lib/platform`'s
 * module-level const, which reads navigator.platform at import time — so the
 * only honest way to exercise the Windows/Linux path is a dedicated process
 * registered with a WINDOWS UA (platform.isMac → false before registry.tsx
 * is imported). The mac sibling is registry-ctrl-hotkey.interaction.isolated.ts.
 *
 * Non-mac semantics under test:
 * - `ctrl+1/2/3` dispatch the zone-focus actions — on Windows/Linux `ctrl`
 *   IS the platform modifier, so it satisfies BOTH the mod requirement and
 *   the explicit ctrl requirement (the `needsCtrl && !isMac` exception).
 * - `mod+n` = Ctrl+N dispatches app.newChat.
 * - the macOS modifier (⌘) is foreign and never matches anything.
 * - display renders the plain "Ctrl+" prefix for both ctrl and mod parts.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

const { render, cleanup } = await import('@testing-library/react')
const { ActionRegistryProvider, useActionRegistry, useAction } = await import('@/actions')
const { isMac } = await import('@/lib/platform')

// Fail the whole file loudly if the UA pin ever stops producing the
// non-mac platform this file exists to exercise.
if (isMac) {
  throw new Error('fixture broken: expected platform.isMac to be false under the Windows UA')
}

let fired: string[] = []

function Probe() {
  const { getHotkeyDisplay } = useActionRegistry()
  useAction('nav.focusSidebar', () => { fired.push('focusSidebar') })
  useAction('nav.focusNavigator', () => { fired.push('focusNavigator') })
  useAction('nav.focusChat', () => { fired.push('focusChat') })
  useAction('app.newChat', () => { fired.push('newChat') })
  return createElement('div', {
    'data-testid': 'ctrl-hotkey-nonmac-probe',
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

describe('registry ctrl bindings on Windows/Linux (non-mac branch)', () => {
  it('a real Ctrl+digit press dispatches the zone-focus actions (ctrl satisfies mod AND ctrl)', () => {
    mountRegistry()
    fireKey({ key: '1', ctrlKey: true })
    fireKey({ key: '2', ctrlKey: true })
    fireKey({ key: '3', ctrlKey: true })
    expect(fired).toEqual(['focusSidebar', 'focusNavigator', 'focusChat'])
  })

  it('Ctrl+N dispatches app.newChat (mod = Ctrl)', () => {
    mountRegistry()
    const event = fireKey({ key: 'n', ctrlKey: true })
    expect(fired).toEqual(['newChat'])
    expect(event.defaultPrevented).toBe(true)
  })

  it('the macOS modifier never matches (⌘1 / ⌘N stay foreign)', () => {
    mountRegistry()
    fireKey({ key: '1', metaKey: true })
    fireKey({ key: 'n', metaKey: true })
    expect(fired).toEqual([])
  })

  it('display renders the plain "Ctrl+" prefix for both ctrl and mod bindings', () => {
    mountRegistry()
    expect(document.querySelector('[data-testid="ctrl-hotkey-nonmac-probe"]')?.getAttribute('data-display-sidebar')).toBe('Ctrl+1')
    expect(document.querySelector('[data-testid="ctrl-hotkey-nonmac-probe"]')?.getAttribute('data-display-navigator')).toBe('Ctrl+2')
    expect(document.querySelector('[data-testid="ctrl-hotkey-nonmac-probe"]')?.getAttribute('data-display-chat')).toBe('Ctrl+3')
    expect(document.querySelector('[data-testid="ctrl-hotkey-nonmac-probe"]')?.getAttribute('data-display-newchat')).toBe('Ctrl+N')
  })
})
