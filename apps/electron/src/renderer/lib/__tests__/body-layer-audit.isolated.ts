/**
 * POO-449 U1 — the body-layer audit's contract file: the allowlist and the
 * attached body `pointer-events: none` signal.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/lib/__tests__/body-layer-audit.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const {
  BODY_LAYER_PERSISTENT_ATTR,
  BODY_POINTER_EVENTS_NONE,
  findLeftoverBodyLayers,
} = await import('../body-layer-audit')

/** Rebuild a clean body with ONLY the given extra children (the harness's
 * real body carries #root + toaster + live region — reproduced here). */
function seedBody(children: HTMLElement[]): void {
  document.body.innerHTML = ''
  document.body.style.pointerEvents = ''
  const root = document.createElement('div')
  root.id = 'root'
  document.body.appendChild(root)
  for (const child of children) document.body.appendChild(child)
}

function el(tag: string, attrs: Record<string, string> = {}, className = ''): HTMLElement {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
  if (className) node.className = className
  return node
}

beforeEach(() => {
  seedBody([])
})

afterEach(() => {
  seedBody([])
})

describe('findLeftoverBodyLayers — the allowlist', () => {
  it('clears when body carries only the permanent residents', () => {
    seedBody([
      el('script'),
      el('style'),
      el('link'),
      el('template'), // review P3-5: absorbed from the poo368 probe's delta
      el('vite-error-overlay'),
      el('div', { 'data-sonner-toaster': '' }),
      el('section', { 'aria-live': 'polite' }),
      el('div', { [BODY_LAYER_PERSISTENT_ATTR]: 'true' }),
    ])
    expect(findLeftoverBodyLayers(document)).toEqual([])
  })

  it('reports a leftover portal element with tag and class', () => {
    seedBody([
      el('div', { 'data-radix-portal': '' }, 'popover-styled z-50 shadow'),
    ])
    expect(findLeftoverBodyLayers(document)).toEqual([
      { tag: 'div', className: 'popover-styled z-50 shadow', state: null },
    ])
  })

  it('every allowlist entry really is load-bearing (no accidental widening)', () => {
    // A neighbor of each allowed shape must still be flagged. (TEMPLATE is
    // allowlisted since review P3-5 — a real custom tag stands in for the
    // "unknown inert element" neighbor here.)
    seedBody([
      el('main', { id: 'not-root' }),
      el('custom-overlay'),
      el('div', { 'data-toaster-lookalike': '' }),
      el('aside', { 'aria-live': 'assertive' }),
      el('span', { 'data-body-layer-persistent-lookalike': '' }),
    ])
    const tags = findLeftoverBodyLayers(document).map((layer) => layer.tag)
    expect(tags).toEqual(['main', 'custom-overlay', 'div', 'aside', 'span'])
  })

  it('the persistent attr must sit on the element itself, not a descendant', () => {
    seedBody([
      el('div', {}, ''),
    ])
    const wrapper = document.body.lastElementChild as HTMLElement
    wrapper.appendChild(el('div', { [BODY_LAYER_PERSISTENT_ATTR]: 'true' }))
    expect(findLeftoverBodyLayers(document).map((layer) => layer.tag)).toEqual(['div'])
  })
})

describe('findLeftoverBodyLayers — the attached body signal', () => {
  it('reports BODY_POINTER_EVENTS_NONE when body.style.pointerEvents is none (Radix modal not withdrawn)', () => {
    document.body.style.pointerEvents = 'none'
    expect(findLeftoverBodyLayers(document)).toEqual([
      { tag: 'BODY', className: '', state: BODY_POINTER_EVENTS_NONE },
    ])
    document.body.style.pointerEvents = ''
    expect(findLeftoverBodyLayers(document)).toEqual([])
  })

  it('combines the element leftovers and the body signal', () => {
    seedBody([el('div', { 'data-leftover': '' }, '')])
    document.body.style.pointerEvents = 'none'
    const layers = findLeftoverBodyLayers(document)
    expect(layers).toHaveLength(2)
    expect(layers[0]).toEqual({ tag: 'div', className: '', state: null })
    expect(layers[1]?.state).toBe(BODY_POINTER_EVENTS_NONE)
  })
})
