/** POO-326 U2: zoom moves to the renderer action registry (view.zoomIn /
 * view.zoomOut / view.zoomReset). The '=' binding must also reach the key as
 * '+' (Shift+= on common layouts, numpad add) with Shift tolerated — but that
 * tolerance is scoped to the '=' binding ONLY, so every other shortcut keeps
 * its exact Shift requirement (⌘⇧N stays New Window and ⌘N stays New Chat).
 * Real ActionRegistryProvider + useAction wiring, real window keydown
 * dispatch (happy-dom, macOS UA so mod = ⌘).
 */
import { afterEach, describe, expect, it } from 'bun:test'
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

const { render, cleanup } = await import('@testing-library/react')
const { ActionRegistryProvider, useAction } = await import('@/actions')

let fired: string[] = []

function Probe() {
  useAction('view.zoomIn', () => { fired.push('zoomIn') })
  useAction('view.zoomOut', () => { fired.push('zoomOut') })
  useAction('view.zoomReset', () => { fired.push('zoomReset') })
  // Pairs used to prove Shift tolerance did NOT leak to other bindings.
  useAction('app.newChat', () => { fired.push('newChat') })
  useAction('app.newWindow', () => { fired.push('newWindow') })
  return createElement('div', { 'data-testid': 'zoom-hotkey-probe' })
}

/** The AppShell gate pattern (POO-326 U2 fallback): on macOS / WebUI the only
 * registered zoom handler stands down via enabled: () => false. */
function GatedProbe() {
  useAction('view.zoomIn', () => { fired.push('gated-zoomIn') }, {
    enabled: () => false,
  })
  return createElement('div', { 'data-testid': 'zoom-hotkey-gated-probe' })
}

function mountRegistry(gated?: boolean) {
  fired = []
  render(createElement(ActionRegistryProvider, { children: createElement(gated ? GatedProbe : Probe) }))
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

afterEach(cleanup)

describe('action registry zoom hotkeys (POO-326 U2)', () => {
  it('⌘= dispatches view.zoomIn', () => {
    mountRegistry()
    fireKey({ key: '=', metaKey: true })
    expect(fired).toEqual(['zoomIn'])
  })

  it('⌘⇧= (logical key "+", Shift+= on common layouts) also dispatches view.zoomIn', () => {
    mountRegistry()
    fireKey({ key: '+', shiftKey: true, metaKey: true })
    expect(fired).toEqual(['zoomIn'])
  })

  it('⌘ + numpad add (key "+") dispatches view.zoomIn', () => {
    mountRegistry()
    fireKey({ key: '+', code: 'NumpadAdd', metaKey: true })
    expect(fired).toEqual(['zoomIn'])
  })

  it('⌘- dispatches view.zoomOut', () => {
    mountRegistry()
    fireKey({ key: '-', metaKey: true })
    expect(fired).toEqual(['zoomOut'])
  })

  it('⌘0 dispatches view.zoomReset', () => {
    mountRegistry()
    fireKey({ key: '0', metaKey: true })
    expect(fired).toEqual(['zoomReset'])
  })

  it('⌘⇧0 does NOT dispatch view.zoomReset — Shift tolerance is scoped to "="', () => {
    mountRegistry()
    fireKey({ key: '0', shiftKey: true, metaKey: true })
    expect(fired).toEqual([])
  })

  it('⌘⇧N is still New Window (Shift tolerance did not leak into mod+shift+n)', () => {
    mountRegistry()
    fireKey({ key: 'n', shiftKey: true, metaKey: true })
    expect(fired).toEqual(['newWindow'])
  })

  it('⌘N is still New Chat and never New Window', () => {
    mountRegistry()
    fireKey({ key: 'n', metaKey: true })
    expect(fired).toEqual(['newChat'])
  })

  it('⌘= does not reach an enabled: () => false handler (AppShell gate pattern)', () => {
    mountRegistry(true)
    const event = fireKey({ key: '=', metaKey: true })
    expect(fired).toEqual([])
    // Nothing consumed the key — the browser default is untouched.
    expect(event.defaultPrevented).toBe(false)
  })
})
