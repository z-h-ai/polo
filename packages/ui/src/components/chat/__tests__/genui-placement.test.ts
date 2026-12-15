/**
 * POO-372 — where an inline render_ui card sits relative to the assistant's
 * final reply. Default: display components (data) render ABOVE the reply,
 * action components (`action-buttons`, `form`) render BELOW it — the card the
 * user should read before reading the answer goes above, the card the user
 * should act on after reading the answer goes below. An explicit
 * `placement: 'before-reply' | 'after-reply'` on the tool input moves the
 * WHOLE call (no per-type splitting). Pure-function coverage for
 * splitGenUiByReply; the DOM ordering itself is pinned by
 * genui-card-reply-order.isolated.ts.
 */

import { describe, it, expect } from 'bun:test'
import type { ActivityItem } from '../TurnCard'
import { isActionGenUiComponentType, splitGenUiByReply } from '../genui-placement'

const STAT = { id: 's1', type: 'stat-card', title: 'Revenue', label: 'Q3', value: 42 }
const STAT_UPDATED = { ...STAT, value: 43 }
const CHART = { id: 'c1', type: 'chart', title: 'Trend', categories: ['a', 'b'], series: [{ name: 'x', values: [1, 2] }] }
const BUTTONS = {
  id: 'b1',
  type: 'action-buttons',
  title: 'Next steps',
  buttons: [{ id: 'go', label: 'Go', action: { kind: 'send-message', prompt: 'go on' } }],
}
const FORM = {
  id: 'f1',
  type: 'form',
  title: 'Filter',
  fields: [{ key: 'env', label: 'Env', type: 'select', options: ['a', 'b'] }],
}

/** A completed (or overridden-status) render_ui activity carrying `toolInput`. */
function renderUiActivity(
  id: string,
  toolInput: Record<string, unknown>,
  overrides: Partial<ActivityItem> = {},
): ActivityItem {
  return {
    id,
    type: 'tool',
    status: 'completed',
    toolName: 'mcp__session__render_ui',
    toolInput,
    timestamp: 1,
    ...overrides,
  }
}

describe('isActionGenUiComponentType', () => {
  it('accepts exactly action-buttons and form', () => {
    expect(isActionGenUiComponentType('action-buttons')).toBe(true)
    expect(isActionGenUiComponentType('form')).toBe(true)
  })

  it('rejects display types and unknown strings', () => {
    expect(isActionGenUiComponentType('stat-card')).toBe(false)
    expect(isActionGenUiComponentType('data-table')).toBe(false)
    expect(isActionGenUiComponentType('chart')).toBe(false)
    expect(isActionGenUiComponentType('alert')).toBe(false)
    expect(isActionGenUiComponentType('progress')).toBe(false)
    expect(isActionGenUiComponentType('nope')).toBe(false)
  })
})

describe('splitGenUiByReply — default placement (no placement field)', () => {
  it('sends action components below the reply', () => {
    const { above, below } = splitGenUiByReply([renderUiActivity('a1', { components: [BUTTONS] })])
    expect(above).toEqual([])
    expect(below.map(c => c.id)).toEqual(['b1'])
  })

  it('sends form components below the reply', () => {
    const { above, below } = splitGenUiByReply([renderUiActivity('a1', { components: [FORM] })])
    expect(above).toEqual([])
    expect(below.map(c => c.id)).toEqual(['f1'])
  })

  it('keeps display components above the reply', () => {
    const { above, below } = splitGenUiByReply([
      renderUiActivity('a1', { components: [STAT, CHART] }),
    ])
    expect(above.map(c => c.id)).toEqual(['s1', 'c1'])
    expect(below).toEqual([])
  })

  it('splits one mixed call: display above, action below', () => {
    const { above, below } = splitGenUiByReply([
      renderUiActivity('a1', { components: [BUTTONS, STAT, FORM] }),
    ])
    expect(above.map(c => c.id)).toEqual(['s1'])
    expect(below.map(c => c.id)).toEqual(['b1', 'f1'])
  })
})

describe('splitGenUiByReply — explicit placement moves the whole call', () => {
  it("placement 'before-reply' puts action components above too", () => {
    const { above, below } = splitGenUiByReply([
      renderUiActivity('a1', { components: [BUTTONS], placement: 'before-reply' }),
    ])
    expect(above.map(c => c.id)).toEqual(['b1'])
    expect(below).toEqual([])
  })

  it("placement 'after-reply' puts display components below too", () => {
    const { above, below } = splitGenUiByReply([
      renderUiActivity('a1', { components: [STAT, CHART], placement: 'after-reply' }),
    ])
    expect(above).toEqual([])
    expect(below.map(c => c.id)).toEqual(['s1', 'c1'])
  })

  it("placement 'after-reply' keeps every component of the call together (no per-type split)", () => {
    const { above, below } = splitGenUiByReply([
      renderUiActivity('a1', { components: [STAT, BUTTONS], placement: 'after-reply' }),
    ])
    expect(above).toEqual([])
    expect(below.map(c => c.id)).toEqual(['s1', 'b1'])
  })

  it('falls back to the default split on an invalid placement value', () => {
    const { above, below } = splitGenUiByReply([
      renderUiActivity('a1', { components: [STAT, BUTTONS], placement: 'beside' }),
    ])
    expect(above.map(c => c.id)).toEqual(['s1'])
    expect(below.map(c => c.id)).toEqual(['b1'])
  })

  it('any non-enum placement value (including non-strings) falls back to the default split', () => {
    // POO-372 review fix: the schema degrades invalid placements to undefined,
    // but historical persisted inputs can still carry any value — the renderer
    // must treat everything that is not 'before-reply'/'after-reply' as
    // "use the per-type default", never as a side of its own.
    for (const placement of ['below', 'AFTER-REPLY', true, null, '']) {
      const { above, below } = splitGenUiByReply([
        renderUiActivity('a1', { components: [STAT, BUTTONS], placement }),
      ])
      expect(above.map(c => c.id)).toEqual(['s1'])
      expect(below.map(c => c.id)).toEqual(['b1'])
    }
  })
})

describe('splitGenUiByReply — update semantics across calls (mergeGenUiComponents parity)', () => {
  it('keeps the first-seen side and order for a reused id but takes the latest content', () => {
    const { above, below } = splitGenUiByReply([
      // First seen above (display type) — a later update must stay above even
      // if the later call is placement 'after-reply'.
      renderUiActivity('a1', { components: [STAT] }),
      renderUiActivity('a2', { components: [STAT_UPDATED], placement: 'after-reply' }),
    ])
    expect(above).toEqual([STAT_UPDATED])
    expect(below).toEqual([])
  })

  it('a reused id first seen below stays below on update', () => {
    const buttonsUpdated = { ...BUTTONS, title: 'Next steps (v2)' }
    const { above, below } = splitGenUiByReply([
      renderUiActivity('a1', { components: [BUTTONS], placement: 'after-reply' }),
      renderUiActivity('a2', { components: [buttonsUpdated], placement: 'before-reply' }),
    ])
    expect(above).toEqual([])
    expect(below).toEqual([buttonsUpdated])
  })

  it('keeps first-occurrence order within each array across interleaved calls', () => {
    const stat2 = { ...STAT, id: 's2' }
    const buttons2 = { ...BUTTONS, id: 'b2' }
    const { above, below } = splitGenUiByReply([
      renderUiActivity('a1', { components: [BUTTONS] }),
      renderUiActivity('a2', { components: [STAT, stat2] }),
      renderUiActivity('a3', { components: [buttons2] }),
    ])
    expect(above.map(c => c.id)).toEqual(['s1', 's2'])
    expect(below.map(c => c.id)).toEqual(['b1', 'b2'])
  })
})

describe('splitGenUiByReply — participation and emptiness', () => {
  it('skips failed calls (status !== completed)', () => {
    const { above, below } = splitGenUiByReply([
      renderUiActivity('a1', { components: [STAT] }, { status: 'error' }),
      renderUiActivity('a2', { components: [BUTTONS] }, { status: 'running' }),
      renderUiActivity('a3', { components: [] }),
    ])
    expect(above).toEqual([])
    expect(below).toEqual([])
  })

  it('skips non-tool activities and non-render_ui tools', () => {
    const { above, below } = splitGenUiByReply([
      { ...renderUiActivity('a1', { components: [STAT] }), type: 'thinking' },
      renderUiActivity('a2', { components: [BUTTONS] }, { toolName: 'Bash' }),
      renderUiActivity('a3', { components: [CHART] }, { toolName: 'mcp__session__generate_app' }),
    ])
    expect(above).toEqual([])
    expect(below).toEqual([])
  })

  it('returns two empty arrays when there are no cards at all', () => {
    const { above, below } = splitGenUiByReply([])
    expect(above).toEqual([])
    expect(below).toEqual([])
  })

  it('tolerates malformed tool inputs (no usable components)', () => {
    const { above, below } = splitGenUiByReply([
      renderUiActivity('a1', {}),
      renderUiActivity('a2', { components: 'not-an-array' }),
      renderUiActivity('a3', { components: [STAT] }),
    ])
    expect(above.map(c => c.id)).toEqual(['s1'])
    expect(below).toEqual([])
  })
})
