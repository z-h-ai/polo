/**
 * Body-layer audit (POO-449 U1) — the detection half of the残留机制.
 *
 * `findLeftoverBodyLayers` lists `document.body`'s element children that are
 * NOT on the permanent-resident allowlist — after a surface switch this is
 * the "something is still composited over the page" signal. Consumers:
 * the poo449 harness probe (same predicate, evaluated in-page) and the dev
 * warning in `SurfaceLeaveDismiss`. It is a DEV/test instrument only — it
 * never mutates the DOM.
 *
 * Allowlist (the elements legitimately living on body across surfaces):
 * `#root`, `SCRIPT/STYLE/LINK/TEMPLATE`, `vite-error-overlay`,
 * `[data-sonner-toaster]`, `section[aria-live]` (the live region), and
 * anything carrying `data-body-layer-persistent` (the BY-DESIGN permanent
 * portals: the right pane's drag mask, the FAB — POO-449 U1 marked them).
 * TEMPLATE (review P3-5): the harness probe (poo368 SX-05) observed inert
 * `<template>` elements parked on body — never a visible overlay, so the
 * audit allowlist absorbs the probe's delta and the three copies of this
 * list (audit / poo368 park.ts / poo449 host probe) now agree exactly.
 * The attached signal `body.style.pointerEvents === 'none'` (a Radix modal
 * that never withdrew) is reported as a `BODY_POINTER_EVENTS_NONE` pseudo
 * entry, matching the harness probe's shape.
 */

export const BODY_LAYER_PERSISTENT_ATTR = 'data-body-layer-persistent'

/** The pseudo-entry state for the body's `pointer-events: none` signal. */
export const BODY_POINTER_EVENTS_NONE = 'BODY_POINTER_EVENTS_NONE'

export interface LeftoverBodyLayer {
  /** Lowercased tag name (the BODY signal uses the uppercase pseudo tag). */
  tag: string
  className: string
  /** `BODY_POINTER_EVENTS_NONE` for the body signal; null for elements. */
  state: string | null
}

const ALLOWED_TAGS = new Set(['script', 'style', 'link', 'template'])

function isAllowlisted(node: Element): boolean {
  const tag = node.tagName.toLowerCase()
  if (node.id === 'root') return true
  if (ALLOWED_TAGS.has(tag)) return true
  if (tag === 'vite-error-overlay') return true
  if (node.hasAttribute('data-sonner-toaster')) return true
  if (tag === 'section' && node.hasAttribute('aria-live')) return true
  if (node.hasAttribute(BODY_LAYER_PERSISTENT_ATTR)) return true
  return false
}

export function findLeftoverBodyLayers(doc: Document): LeftoverBodyLayer[] {
  const layers: LeftoverBodyLayer[] = []
  for (const node of Array.from(doc.body.children)) {
    if (isAllowlisted(node)) continue
    layers.push({
      tag: node.tagName.toLowerCase(),
      className: node.getAttribute('class') ?? '',
      state: null,
    })
  }
  if (doc.body.style.pointerEvents === 'none') {
    layers.push({ tag: 'BODY', className: '', state: BODY_POINTER_EVENTS_NONE })
  }
  return layers
}
