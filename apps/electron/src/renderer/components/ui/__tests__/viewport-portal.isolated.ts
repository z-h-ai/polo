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

const { cleanup, render, fireEvent } = await import('@testing-library/react')
const { createElement } = await import('react')
const { renderToString } = await import('react-dom/server')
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

  it('first-frame INLINE: the SSR markup keeps the children inside the wrapping subtree (no host yet, no lost markup, U2 复查批二)', () => {
    // A client `render` runs effects inside act — by assertion time the host
    // is set and the portal already moved to body, so it cannot observe the
    // first frame. `renderToString` never runs effects: the host state is
    // still null, which is exactly the frame the contract talks about.
    const markup = renderToString(createElement(
      'div',
      { 'data-testid': 'panel-subtree' },
      createElement(ViewportPortal as unknown as (props: Record<string, unknown>) => React.ReactElement, null,
        createElement('div', { 'data-testid': 'first-frame-content' }, 'x')),
    ))
    // The float markup is present and sits INSIDE the wrapping subtree —
    // inline, not portal-relocated (there is no body in SSR at all).
    expect(markup).toBe('<div data-testid="panel-subtree"><div data-testid="first-frame-content">x</div></div>')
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
