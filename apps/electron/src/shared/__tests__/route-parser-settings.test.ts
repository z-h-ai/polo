import { describe, expect, it } from 'bun:test'
import { parseCompoundRoute, parseRouteToNavigationState } from '../route-parser'

describe('route-parser: settings routes', () => {
  it('falls back removed settings subpages to the default profile page (POO-391)', () => {
    expect(parseCompoundRoute('settings/ai')).toEqual({
      navigator: 'settings',
      details: { type: 'profile', id: 'profile' },
    })

    expect(parseRouteToNavigationState('settings/ai')).toEqual({
      navigator: 'settings',
      subpage: 'profile',
    })
  })

  it('keeps a valid subpage route untouched', () => {
    expect(parseRouteToNavigationState('settings/app')).toEqual({
      navigator: 'settings',
      subpage: 'app',
    })
    // POO-391: the new categories are first-class routes.
    expect(parseRouteToNavigationState('settings/profile')).toEqual({
      navigator: 'settings',
      subpage: 'profile',
    })
    expect(parseRouteToNavigationState('settings/about')).toEqual({
      navigator: 'settings',
      subpage: 'about',
    })
  })
})
