/**
 * POO-265 U6 r1 (review M1) — `dedupeSavedWindows`, the pure restore-side
 * guard behind `createInitialWindows`: a pre-fix window-state file can carry a
 * carrier (aux) window as a second `type: 'main'` entry for its workspace;
 * restoring must build at most ONE main window per workspace.
 */

import { describe, expect, it } from 'bun:test'
import { dedupeSavedWindows, type SavedWindow } from '../window-state'

const saved = (workspaceId: string, extra: Partial<SavedWindow> = {}): SavedWindow => ({
  type: 'main',
  workspaceId,
  bounds: { x: 0, y: 0, width: 1200, height: 800 },
  ...extra,
})

describe('POO-265 U6 r1 (M1): dedupeSavedWindows', () => {
  it('keeps one window per workspace — the first occurrence wins', () => {
    const input = [saved('ws-a'), saved('ws-a', { focused: true }), saved('ws-b'), saved('ws-a')]
    const output = dedupeSavedWindows(input)
    expect(output.map((w) => w.workspaceId)).toEqual(['ws-a', 'ws-b'])
    // First occurrence: the duplicate's focused flag does not leak onto it.
    expect(output[0]!.focused).toBeUndefined()
  })

  it('a unique list passes through unchanged (including bounds and focused flags)', () => {
    const input = [
      saved('ws-a', { focused: true, url: 'polo://start' }),
      saved('ws-b', { bounds: { x: 10, y: 20, width: 800, height: 600 } }),
    ]
    expect(dedupeSavedWindows(input)).toEqual(input)
  })

  it('an empty (update-quit) snapshot stays empty', () => {
    expect(dedupeSavedWindows([])).toEqual([])
  })
})
