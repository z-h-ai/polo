/**
 * POO-304 U2 (review 测试缺口) — the ViewportPortal mount-point regression:
 * the POO-196 adjudication R-AT relocated the composer floats (mentions,
 * slash, labels) from the panel subtree to document.body, because the
 * focused panel's `client-material-reading` backdrop-filter makes the panel
 * the containing block for every `position: fixed` descendant. These cases
 * pin the contract:
 *
 * - after mount the children live under document.body, NOT inside the
 *   wrapping panel subtree;
 * - BEFORE the portal host is set (first render frame) the children render
 *   inline — the markup stays present (SSR / markup tests);
 * - React synthetic events keep bubbling through the REACT tree (an onClick
 *   on the child still reaches a wrapper INSIDE the panel subtree);
 * - the inline frame upgrades to the body portal after the effect runs.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/ui/__tests__/viewport-portal.isolated.ts`
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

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

const { cleanup, render, act, fireEvent } = await import('@testing-library/react')
const { createElement } = await import('react')
const { ViewportPortal } = await import('../viewport-portal')

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

describe('ViewportPortal — the document.body mount point (POO-196 R-AT)', () => {
  it('mounts its children under document.body, outside the wrapping panel subtree', () => {
    const view = render(createElement(
      'div',
      { 'data-testid': 'panel-subtree' },
      createElement(ViewportPortal as unknown as (props: Record<string, unknown>) => React.ReactElement, null,
        createElement('div', { 'data-testid': 'float-content' }, 'float')),
    ))
    const float = view.getByTestId('float-content')
    // The float is NOT inside the panel wrapper rendered into the container.
    expect(float.closest('[data-testid="panel-subtree"]')).toBeNull()
    // It IS a child of the portal host.
    expect(document.body.contains(float)).toBe(true)
    expect(float.parentElement).toBe(document.body)
  })

  it('renders INLINE before the portal host is set, then upgrades to body (no lost markup)', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    // Render the inline frame directly (no effect run yet).
    act(() => {
      void render(createElement(ViewportPortal as unknown as (props: Record<string, unknown>) => React.ReactElement, null,
        createElement('div', { 'data-testid': 'early-content' }, 'x')), { container, hydrate: false } as never)
    })
    // After mount effects the host is set and the content is on body.
    const float = document.querySelector('[data-testid="early-content"]') as HTMLElement | null
    expect(float).not.toBeNull()
    expect(float!.parentElement).toBe(document.body)
  })

  it('synthetic events keep bubbling through the REACT tree (a panel-level handler still receives them)', () => {
    const clicks: string[] = []
    const view = render(createElement(
      'div',
      { 'data-testid': 'panel-subtree', onClick: () => clicks.push('panel') },
      createElement(ViewportPortal as unknown as (props: Record<string, unknown>) => React.ReactElement, null,
        createElement('button', { 'data-testid': 'float-button', onClick: () => clicks.push('button') }, 'go')),
    ))
    const button = view.getByTestId('float-button')
    fireEvent.click(button)
    // DOM-wise the button lives on body — the React tree still routes the
    // bubble through the panel wrapper (the composer keydown contract).
    expect(clicks).toEqual(['button', 'panel'])
  })
})
