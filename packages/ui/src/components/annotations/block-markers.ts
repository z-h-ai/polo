import type { AnnotationV1 } from '@polo-ai/core'
import { annotationColorToCss } from './annotation-style-tokens'
// POO-417 U3: the marker ring is a fixed value, so it lives in the sibling
// block-markers.css as an unlayered `[data-ca-block-annotated='true']` rule
// (the attribute below toggles it) instead of an inline style the shadow rule
// flags. Only the per-annotation background color stays inline; the css
// travels with every consumer of this module.
import './block-markers.css'
export function clearBlockAnnotationMarkers(root: HTMLElement): void {
  const blocks = root.querySelectorAll<HTMLElement>('[data-ca-block-annotated="true"]')
  blocks.forEach((block) => {
    block.removeAttribute('data-ca-block-annotated')
    block.style.backgroundColor = ''
  })
}

export function applyBlockAnnotationMarker(root: HTMLElement, annotation: AnnotationV1): void {
  const blockSelector = annotation.target.selectors.find((selector) => selector.type === 'block') as Extract<
    AnnotationV1['target']['selectors'][number],
    { type: 'block' }
  > | undefined

  if (!blockSelector) return

  const selector = blockSelector.blockId
    ? `[data-ca-block-id="${CSS.escape(blockSelector.blockId)}"]`
    : `[data-ca-block-path="${CSS.escape(blockSelector.path)}"]`

  const target = root.querySelector<HTMLElement>(selector)
  if (!target) return

  target.setAttribute('data-ca-block-annotated', 'true')
  target.style.backgroundColor = annotationColorToCss(annotation.style?.color)
}
