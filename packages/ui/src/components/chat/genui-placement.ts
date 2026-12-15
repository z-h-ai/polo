/**
 * POO-372 — which side of the assistant's final reply an inline render_ui
 * card sits on. Default rule: display components (data the user reads before
 * the answer) go ABOVE the reply; action components (`action-buttons`, `form`
 * — things the user acts on after reading the answer) go BELOW it. A
 * `placement` field on the tool input moves the whole call to that side.
 *
 * Kept as a pure module (no React) so the split logic stays unit-testable;
 * TurnCard only wires the two slices into its above/below render slots.
 */

import type { ActivityItem } from './TurnCard'
import { type GenUiComponent, parseGenUiComponents } from './GenUICard'
import { isRenderUiActivityToolName } from './genuiSkeleton'

/** Component types the user acts on — the default side for these is below the reply. */
export function isActionGenUiComponentType(type: string): boolean {
  return type === 'action-buttons' || type === 'form'
}

export interface GenUiPlacementSplits {
  /** Cards rendering before (above) the reply text. */
  above: GenUiComponent[]
  /** Cards rendering after (below) the reply text. */
  below: GenUiComponent[]
}

/**
 * Split the turn's completed render_ui components into the above-reply and
 * below-reply slices, in the same pass the old merge produced a single list:
 *
 * - Only completed render_ui tool activities participate — a failed call has
 *   no payload the user saw, and the model retries, so counting it would
 *   double-render cards.
 * - `placement: 'before-reply' | 'after-reply'` moves the WHOLE call to that
 *   side (a call is one visual group); anything else falls back to the
 *   per-type default.
 * - Same update semantics as mergeGenUiComponents: a component id keeps the
 *   side and position of its FIRST appearance (a later call must not migrate
 *   an already-visible card across the reply), but takes the latest content —
 *   reusing an id is the documented update path.
 */
export function splitGenUiByReply(activities: ActivityItem[]): GenUiPlacementSplits {
  const byId: Record<'above' | 'below', Map<string, GenUiComponent>> = {
    above: new Map(),
    below: new Map(),
  }
  const order: Record<'above' | 'below', string[]> = { above: [], below: [] }

  const place = (side: 'above' | 'below', component: GenUiComponent) => {
    const other = side === 'above' ? 'below' : 'above'
    if (byId[other].has(component.id)) {
      // First appearance decided the side; this call is only an update.
      byId[other].set(component.id, component)
      return
    }
    if (!byId[side].has(component.id)) order[side].push(component.id)
    byId[side].set(component.id, component)
  }

  for (const activity of activities) {
    if (
      activity.type !== 'tool'
      || !isRenderUiActivityToolName(activity.toolName)
      || activity.status !== 'completed'
    ) continue
    const components = parseGenUiComponents(activity.toolInput)
    const placement = (activity.toolInput as { placement?: unknown } | undefined)?.placement
    for (const component of components) {
      if (placement === 'before-reply') place('above', component)
      else if (placement === 'after-reply') place('below', component)
      else place(isActionGenUiComponentType(component.type) ? 'below' : 'above', component)
    }
  }

  return {
    above: order.above.map(id => byId.above.get(id)!),
    below: order.below.map(id => byId.below.get(id)!),
  }
}
