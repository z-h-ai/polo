import { describe, expect, it } from 'bun:test'
import {
  ASSISTANT_SETTINGS_DEFAULT_SUBPAGE,
  DEFAULT_SETTINGS_SUBPAGE,
  SETTINGS_PAGES,
  getSettingsPageScope,
  isValidSettingsSubpage,
  type SettingsScope,
  type SettingsSubpage,
} from '../settings-registry'
import { SETTINGS_ITEMS, getVisibleSettingsItems, getSettingsItemsForScope, resolveRenderableSettingsSubpage } from '../menu-schema'
import { parseCompoundRoute, parseRouteToNavigationState } from '../route-parser'

/** Registry order restricted to one scope — what each navigator renders. */
function scopeIds(scope: SettingsScope): SettingsSubpage[] {
  return SETTINGS_PAGES.filter(page => page.scope === scope).map(page => page.id)
}

describe('settings-registry: scope split (POO-103)', () => {
  it('assigns every page to exactly one scope with no orphans', () => {
    const ids = SETTINGS_PAGES.map(page => page.id)
    expect(new Set(ids).size).toBe(ids.length)
    // Every page carries an explicit scope; the union covers the registry.
    const scopedIds = [...scopeIds('assistant'), ...scopeIds('polo')]
    expect(scopedIds.sort()).toEqual([...ids].sort())
  })

  it('lists the 7 assistant categories in registry order', () => {
    expect(scopeIds('assistant')).toEqual([
      'input', 'tools', 'workspace', 'permissions', 'labels', 'messaging', 'preferences',
    ])
  })

  it('lists the Polo categories in registry order (POO-391 nine categories + sub-agents POO-613 + external-access POO-670 + hidden diagnostics)', () => {
    // POO-613 (interface workbench U1-B): 「子智能体」sits right after「对话」.
    // POO-670 C3 (patch 30): 「外部访问」sits right after「权限授予」.
    expect(scopeIds('polo')).toEqual([
      'profile', 'account-security', 'notifications', 'appearance', 'conversation', 'sub-agents', 'permission-grants', 'external-access', 'app', 'shortcuts', 'server', 'about', 'diagnostics',
    ])
    // POO-226: the diagnostics page must stay reachable without an account —
    // it is where a user who cannot log in reports the problem.
    expect(SETTINGS_PAGES.find(page => page.id === 'diagnostics')?.requiresAdminLogin).toBeUndefined()
  })

  it('derives scope from the subpage alone', () => {
    expect(getSettingsPageScope('tools')).toBe('assistant')
    expect(getSettingsPageScope('preferences')).toBe('assistant')
    expect(getSettingsPageScope('app')).toBe('polo')
    expect(getSettingsPageScope('shortcuts')).toBe('polo')
  })

  it('keeps the bare-settings default aligned with the content panel fallback (profile → Polo)', () => {
    // POO-391: opening settings lands on the first category,「个人信息」.
    expect(DEFAULT_SETTINGS_SUBPAGE).toBe('profile')
    expect(getSettingsPageScope(DEFAULT_SETTINGS_SUBPAGE)).toBe('polo')
    // Sidebar assistant entry lands on the first assistant category.
    expect(getSettingsPageScope(ASSISTANT_SETTINGS_DEFAULT_SUBPAGE)).toBe('assistant')
  })
})

describe('menu-schema: scope selectors', () => {
  it('returns each scope once the admin gate is satisfied', () => {
    const assistant = getSettingsItemsForScope('assistant', true).map(item => item.id)
    const polo = getSettingsItemsForScope('polo', true).map(item => item.id)

    expect(assistant).toEqual([
      'input', 'tools', 'workspace', 'permissions', 'labels', 'preferences',
    ])
    // account-security requires the admin gate; server is absent unless the
    // embedded-server feature flag was on at module load. messaging stays
    // registered but hidden from users while the feature iterates (POO-121).
    // POO-391: diagnostics is likewise registered but hidden — it lives
    // inside「关于与帮助」now.
    expect(assistant).not.toContain('messaging')
    expect(polo).toContain('profile')
    expect(polo).toContain('app')
    expect(polo).toContain('appearance')
    expect(polo).toContain('shortcuts')
    expect(polo).toContain('notifications')
    expect(polo).toContain('conversation')
    expect(polo).toContain('about')
    expect(polo).not.toContain('diagnostics')
    expect(assistant).not.toContain('account-security')
    expect(polo).not.toContain('input')
    expect(polo).not.toContain('tools')
  })

  it('hides account-security from the Polo scope when logged out', () => {
    const polo = getSettingsItemsForScope('polo', false).map(item => item.id)
    expect(polo).not.toContain('account-security')
    // The rest of the scope stays visible.
    expect(polo).toContain('app')
    expect(getSettingsItemsForScope('assistant', false)).toHaveLength(6)
  })

  it('keeps the full-list selector consistent with the scope selectors', () => {
    const visible = getVisibleSettingsItems(true).map(item => item.id)
    const byScopes = [
      ...getSettingsItemsForScope('polo', true),
      ...getSettingsItemsForScope('assistant', true),
    ].map(item => item.id)
    expect(byScopes.sort()).toEqual([...visible].sort())
    // The new tools page is reachable through the registry-derived union.
    expect(SETTINGS_ITEMS.some(item => item.id === 'tools')).toBe(true)
  })
})

describe('menu-schema: renderable subpage (POO-121 fail-closed)', () => {
  it('lets every listed subpage render as itself', () => {
    for (const item of SETTINGS_ITEMS) {
      expect(resolveRenderableSettingsSubpage(item.id)).toBe(item.id)
    }
  })

  it('falls a hidden-page deep link back to the default page (POO-391: profile)', () => {
    // messaging is filtered out of SETTINGS_ITEMS while it iterates — a deep
    // link naming it must not resurrect the page behind the navigators' back.
    expect(resolveRenderableSettingsSubpage('messaging')).toBe('profile')
    // Same for the flag-gated server page and anything unregistered.
    expect(resolveRenderableSettingsSubpage('server')).toBe('profile')
    expect(resolveRenderableSettingsSubpage('nonexistent' as string as SettingsSubpage)).toBe('profile')
  })

  it('resolves the hidden diagnostics page to「关于与帮助」(POO-391)', () => {
    // Old `settings/diagnostics` deep links stay valid IDs but land on the
    // merged about page; the U6 unit reveals the diagnostics section there.
    expect(resolveRenderableSettingsSubpage('diagnostics')).toBe('about')
    // The about page itself is listed, so it renders as itself.
    expect(resolveRenderableSettingsSubpage('about')).toBe('about')
  })
})

describe('route-parser: tools subpage compatibility', () => {
  it('parses the new tools subpage like any other settings page', () => {
    expect(parseCompoundRoute('settings/tools')).toEqual({
      navigator: 'settings',
      details: { type: 'tools', id: 'tools' },
    })
    expect(parseRouteToNavigationState('settings/tools')).toEqual({
      navigator: 'settings',
      subpage: 'tools',
    })
  })

  it('keeps legacy flat routes and unknown subpages untouched', () => {
    expect(isValidSettingsSubpage('tools')).toBe(true)
    expect(parseRouteToNavigationState('settings/ai')).toEqual({
      navigator: 'settings',
      subpage: 'profile',
    })
    expect(parseCompoundRoute('settings')).toEqual({
      navigator: 'settings',
      details: null,
    })
  })
})
