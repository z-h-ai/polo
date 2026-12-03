/** FX3 (P2-9): keydowns during IME composition are composition INPUT, not
 * shortcuts. The registry's capture-phase keydown handler must stand down
 * while `isComposing` (or the legacy keyCode 229 marker) — otherwise a plain
 * Escape that only cancels the composing text also dispatches the Esc actions
 * (chat.stopProcessing / view.projectContextBack etc.). Real ActionRegistryProvider
 * + useAction wiring, real window keydown dispatch (happy-dom).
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

let escapeCalls: number[] = []

function Probe() {
  useAction('chat.stopProcessing', () => { escapeCalls.push(1) })
  return createElement('div', { 'data-testid': 'ime-probe' })
}

function mountRegistry() {
  escapeCalls = []
  render(createElement(ActionRegistryProvider, { children: createElement(Probe) }))
}

function fireKey(init: { key: string; code?: string; isComposing?: boolean; keyCode?: number }): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: init.key,
    code: init.code ?? init.key,
    bubbles: true,
    cancelable: true,
  })
  if (init.isComposing !== undefined) {
    Object.defineProperty(event, 'isComposing', { value: init.isComposing })
  }
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: init.keyCode })
  }
  window.dispatchEvent(event)
  return event
}

afterEach(cleanup)

describe('action registry IME composition guard (FX3 P2-9)', () => {
  it('an Escape with isComposing=true does not dispatch the handler', () => {
    mountRegistry()
    const event = fireKey({ key: 'Escape', code: 'Escape', isComposing: true })
    expect(escapeCalls).toHaveLength(0)
    // The guard stands down BEFORE matching — nothing was consumed.
    expect(event.defaultPrevented).toBe(false)
  })

  it('the legacy keyCode 229 composition marker does not dispatch either', () => {
    mountRegistry()
    fireKey({ key: 'Escape', code: 'Escape', isComposing: false, keyCode: 229 })
    expect(escapeCalls).toHaveLength(0)
  })

  it('a plain Escape AFTER composition (isComposing=false) still dispatches', () => {
    mountRegistry()
    fireKey({ key: 'Escape', code: 'Escape', isComposing: false })
    expect(escapeCalls).toHaveLength(1)
  })

  it('composition events for OTHER keys (e.g. Enter confirming candidates) never dispatch', () => {
    mountRegistry()
    fireKey({ key: 'Enter', code: 'Enter', isComposing: true })
    expect(escapeCalls).toHaveLength(0)
  })
})
