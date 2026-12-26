/**
 * POO-340 — pure row-model tests for the device-local apps (保存到本机) that
 * render FIRST in the Home「我的应用」grid (ex POO-154's standalone section).
 *
 * The grid only renders a local tile per saved app, and its actions delegate
 * to TabShell (openApp/removeApp). These tests pin the selection and label
 * contracts — the guard that keeps builtin/polo tabs and sideloaded webapps
 * out of the grid, and the fallback name that shows when a saved entry lost
 * its title.
 */
import { describe, expect, it } from 'bun:test'
import type { AppDefinition } from '../../../shared/tab-browser-types'

import { isPinnedCanvasApp, mergeLocalAppsWithSpaceApps, pinnedCanvasAppLabel, selectPinnedCanvasApps } from '../pinned-apps'

const { POLO_APP_DEFINITION } = await import(
  '../../../shared/tab-browser-types'
)

/** Minimal i18n stub: only the fallback key is consulted by these helpers. */
const t = ((key: string) => (key === 'homeApps.canvas.fallbackName' ? 'App' : key)) as never as Parameters<
  typeof pinnedCanvasAppLabel
>[1]

function app(id: string, name: string): AppDefinition {
  return { id, name, url: 'https://app.example', type: 'webapp', createdAt: 1, order: 0 }
}

describe('isPinnedCanvasApp', () => {
  it('accepts only the gen-ui-app- launcher prefix', () => {
    expect(isPinnedCanvasApp(app('gen-ui-app-abc', 'Demo'))).toBe(true)
    expect(isPinnedCanvasApp(app('gen-ui-app-', ''))).toBe(true)
  })

  it('rejects builtin, sideloaded and prefix-impostor ids', () => {
    expect(isPinnedCanvasApp(POLO_APP_DEFINITION)).toBe(false)
    expect(isPinnedCanvasApp(app('web-abc', 'Sideloaded'))).toBe(false)
    expect(isPinnedCanvasApp(app('gen-ui-appx-abc', 'Impostor'))).toBe(false)
  })
})

describe('selectPinnedCanvasApps', () => {
  it('keeps only device-local apps in first-seen order', () => {
    const selected = selectPinnedCanvasApps([
      app('web-1', 'Sideloaded'),
      app('gen-ui-app-b', 'Second'),
      POLO_APP_DEFINITION,
      app('gen-ui-app-a', 'First'),
    ])
    expect(selected.map((candidate) => candidate.id)).toEqual(['gen-ui-app-b', 'gen-ui-app-a'])
  })

  it('returns an empty list for a launcher with no device-local apps', () => {
    expect(selectPinnedCanvasApps([POLO_APP_DEFINITION, app('web-1', 'Sideloaded')])).toEqual([])
  })
})

describe('pinnedCanvasAppLabel', () => {
  it('uses the saved title when present', () => {
    expect(pinnedCanvasAppLabel(app('gen-ui-app-a', 'Weather'), t)).toBe('Weather')
  })

  it('falls back when the saved entry lost its title', () => {
    expect(pinnedCanvasAppLabel(app('gen-ui-app-a', ''), t)).toBe('App')
  })
})

describe('mergeLocalAppsWithSpaceApps — POO-539 (Q9-A) sourceKey merge', () => {
  function localApp(id: string, name: string, sourceKey?: string): AppDefinition {
    return { id, name, url: 'file:///s/sess-1/data/genui-apps/app-1/index.html', type: 'webapp', createdAt: 1, order: 0, ...(sourceKey ? { sourceKey } : {}) }
  }
  const spaceRow = (sourceKey: string) => ({ sourceKey })

  it('the SAME sourceKey renders ONE row: the space row wins, the local twin is absorbed', () => {
    const result = mergeLocalAppsWithSpaceApps(
      [localApp('gen-ui-app-a', '报销计算器', 'genui:sess-1:app-a')],
      [spaceRow('genui:sess-1:app-a')],
    )
    expect(result.visibleLocalApps).toEqual([])
    expect(result.localBySourceKey.get('genui:sess-1:app-a')?.id).toBe('gen-ui-app-a')
  })

  it('local rows without a matching space row stay visible (offline save / legacy row)', () => {
    const result = mergeLocalAppsWithSpaceApps(
      [
        localApp('gen-ui-app-a', '离线保存', 'genui:sess-1:app-a'),
        localApp('gen-ui-app-b', '存量本机行'),
      ],
      [spaceRow('genui:sess-2:app-x')],
    )
    expect(result.visibleLocalApps.map(candidate => candidate.id)).toEqual(['gen-ui-app-a', 'gen-ui-app-b'])
    expect(result.localBySourceKey.get('genui:sess-1:app-a')?.id).toBe('gen-ui-app-a')
  })

  it('space rows without a sourceKey (old servers) never absorb a local row', () => {
    const result = mergeLocalAppsWithSpaceApps(
      [localApp('gen-ui-app-a', '本机份', 'genui:sess-1:app-a')],
      [{ sourceKey: '' }],
    )
    expect(result.visibleLocalApps).toHaveLength(1)
  })

  it('the merge keys on sourceKey, never on name', () => {
    const result = mergeLocalAppsWithSpaceApps(
      [localApp('gen-ui-app-a', '同名应用', 'genui:sess-1:app-a')],
      [spaceRow('genui:sess-9:app-z')],
    )
    expect(result.visibleLocalApps).toHaveLength(1)
    expect(result.localBySourceKey.has('genui:sess-9:app-z')).toBe(false)
  })
})
