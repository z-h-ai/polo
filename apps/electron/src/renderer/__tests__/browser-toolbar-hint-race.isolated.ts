/**
 * POO-267 (review round 2): the toolbar hint must not pop for a rejection
 * that lost the race against newer user activity.
 *
 * Mounts the real browser-toolbar.tsx entry (it renders at module load) on a
 * controlled window.browserToolbar API whose `navigate` promise we settle by
 * hand, so the late-rejection timing can be driven deterministically:
 *   submit → type (no resubmit) → rejection arrives → NO hint.
 * The control case (rejection with no activity in between → hint appears)
 * guards the harness against passing vacuously.
 *
 * `@polo-ai/ui` is replaced with a minimal BrowserControls stub that mirrors
 * the props contract the toolbar uses (typed value → onUrlChange/onNavigate,
 * navigationHint → role="alert"): the package barrel pulls pdfjs `?url`
 * imports that bun test cannot parse, and the real component's rendering is
 * covered by packages/ui tests. The race logic under test here lives in
 * browser-toolbar.tsx itself.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/__tests__/browser-toolbar-hint-race.isolated.ts`
 */

import { describe, it, expect, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

// The entry mounts into #root at import time — the host node must exist first.
const host = document.createElement('div')
host.id = 'root'
document.body.appendChild(host)

const { createElement, useState } = await import('react')

function StubBrowserControls(props: Record<string, any>) {
  const [value, setValue] = useState(props.url ?? '')
  return createElement(
    'form',
    {
      onSubmit: (e: Event) => {
        e.preventDefault()
        const trimmed = value.trim()
        if (trimmed) props.onNavigate?.(trimmed)
      },
    },
    createElement('input', {
      type: 'text',
      value,
      'data-testid': 'stub-address-input',
      onChange: (e: { target: { value: string } }) => {
        setValue(e.target.value)
        props.onUrlChange?.(e.target.value)
      },
    }),
    props.navigationHint != null ? createElement('div', { role: 'alert' }, props.navigationHint) : null,
  )
}

// HeaderIconButton (in the toolbar's import chain) also pulls tooltip
// primitives from the same barrel — inert stubs suffice here.
const TooltipStub = ({ children }: { children?: unknown }) => createElement('div', null, children as any)
mock.module('@polo-ai/ui', () => ({
  BrowserControls: StubBrowserControls,
  Tooltip: TooltipStub,
  TooltipTrigger: TooltipStub,
  TooltipContent: TooltipStub,
}))

// Controlled toolbar preload API. `navigateImpl` is swapped per test so the
// rejection can be withheld and delivered late.
let navigateImpl: (url: string) => Promise<void> = async () => {}
const toolbarApi = {
  instanceId: 'inst-race',
  navigate: (url: string) => navigateImpl(url),
  goBack: async () => {},
  goForward: async () => {},
  reload: async () => {},
  stop: async () => {},
  setMenuGeometry: async () => {},
  returnToSidebar: async () => {},
  hideWindow: async () => {},
  closeWindowEntirely: async () => {},
  onStateUpdate: (_cb: (state: unknown) => void) => () => {},
  onThemeColor: (_cb: (color: string | null) => void) => () => {},
  onForceCloseMenu: (_cb: (payload: { reason?: string }) => void) => () => {},
  onLanguageChanged: (_cb: (lang: string) => void) => () => {},
}
Object.defineProperty(window, 'browserToolbar', { configurable: true, value: toolbarApi })

const blockedError = () =>
  new Error('[BROWSER_NAVIGATE_BLOCKED] The browser pane cannot navigate to "file:" URLs. ' +
    'Allowed: http:, https:, about: and poloai:// deep links. ' +
    'Nothing was loaded and the page is unchanged; use an http(s) URL instead.')

// Module side effects (setupI18n + the mount) run here, after the stubs and
// the controlled API are in place. The specifier is kept in a variable so the
// transpiler cannot hoist this import above the host-node/stub setup.
const toolbarEntry = '../browser-toolbar'
await import(toolbarEntry)

const { fireEvent, act } = await import('@testing-library/react')

function addressBar(): HTMLInputElement {
  return document.querySelector('[data-testid="stub-address-input"]') as HTMLInputElement
}

function submitAddress(value: string) {
  const input = addressBar()
  fireEvent.change(input, { target: { value } })
  const form = input.closest('form')
  if (!form) throw new Error('address bar form not found')
  fireEvent.submit(form)
}

async function flushMicrotasks() {
  await new Promise((resolve) => setTimeout(resolve, 20))
}

describe('browser toolbar hint race (POO-267 review round 2)', () => {
  it('submit → type → late rejection arrives → NO hint appears', async () => {
    let rejectPending: ((error: unknown) => void) | null = null
    navigateImpl = (_url: string) => new Promise<void>((_resolve, reject) => {
      rejectPending = reject
    })

    // 1. Submit a blocked target; its outcome is withheld.
    submitAddress('file:///etc/hosts')

    // 2. The user types afterwards (no resubmit) — this must invalidate the
    //    pending rejection, not just clear an existing hint.
    fireEvent.change(addressBar(), { target: { value: 'something else' } })

    // 3. The stale rejection arrives late.
    await act(async () => {
      rejectPending?.(blockedError())
      await flushMicrotasks()
    })

    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('control: rejection with no activity in between still shows the hint', async () => {
    let rejectPending: ((error: unknown) => void) | null = null
    navigateImpl = (_url: string) => new Promise<void>((_resolve, reject) => {
      rejectPending = reject
    })

    submitAddress('file:///etc/hosts')
    await act(async () => {
      rejectPending?.(blockedError())
      await flushMicrotasks()
    })

    const alert = document.querySelector('[role="alert"]')
    expect(alert).toBeTruthy()
    expect(alert!.textContent).toContain('file:')
  })
})
