import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

/**
 * POO-538 (Q13-A / R1-a / D5/D6) — the shared home-app icon library and the
 * horizontal mid card:
 *
 * - The FIXED glyph library + 8-tone pastel palette: a well-formed spec from
 *   the library resolves to the tone classes; an out-of-library glyph, an
 *   out-of-range palette or a missing spec degrades to the letter fallback
 *   (HOME5-S-08: one app looks the same in every surface; 挑错退回首字母).
 * - The mid card: icon tile left, name (one truncated line) + at most TWO
 *   description lines, the WHOLE card opens; a nested button keeps its own
 *   click (the POO-430 Fix-A gate).
 * - The D4 sort: the RESIDENT rows (connector + POO-562 brain library) pin
 *   FIRST in caller order, then recently-used-first with the name fallback
 *   (S-01/S-11), across recent/frequent/name modes.
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

const {
  isHomeAppIconSpec,
  homeAppIconToneClass,
  HOME_APP_ICON_GLYPH_IDS,
} = await import('@/lib/home-app-icon')
const {
  HomeAppIconTile,
  HomeAppMidCard,
  sortHomeAppCards,
} = await import('../HomeAppCards')
type HomeAppCardModel = import('../HomeAppCards').HomeAppCardModel
const { render, screen, fireEvent, cleanup } = await import('@testing-library/react')

beforeEach(async () => {
  await i18n.changeLanguage('en')
})

afterEach(cleanup)

function tileTree(name: string, iconSpec?: unknown, iconUrl?: string | null): ReactNode {
  return createElement(I18nextProvider, { i18n }, createElement(HomeAppIconTile, { name, iconSpec, iconUrl }))
}

describe('POO-538 home-app icon library (Q13-A)', () => {
  it('the library is a non-empty fixed set with 8 palette slots', () => {
    expect(HOME_APP_ICON_GLYPH_IDS.length).toBeGreaterThanOrEqual(30)
    expect(new Set(HOME_APP_ICON_GLYPH_IDS).size).toBe(HOME_APP_ICON_GLYPH_IDS.length)
    // The model-facing ids are plain lucide names.
    expect(HOME_APP_ICON_GLYPH_IDS).toContain('Calculator')
    expect(HOME_APP_ICON_GLYPH_IDS).toContain('Gamepad2')
  })

  it('a well-formed spec validates and resolves to its palette classes (theme variables)', () => {
    expect(isHomeAppIconSpec({ glyph: 'Calculator', palette: 2 })).toBe(true)
    // The tones ride the registered --home-app-icon-* theme variables (the
    // app's dark mode is the .dark class; dark:* media utilities would not
    // follow it) — light/dark pairs live in index.css.
    expect(homeAppIconToneClass(2)).toContain('--home-app-icon-2-bg')
    expect(homeAppIconToneClass(2)).toContain('--home-app-icon-2-fg')
    expect(homeAppIconToneClass(7)).toContain('--home-app-icon-7-bg')
  })

  it('a malformed or out-of-library spec degrades to the letter tile (挑错退回首字母)', () => {
    expect(isHomeAppIconSpec({ glyph: 'NotALucideIcon', palette: 0 })).toBe(false)
    expect(isHomeAppIconSpec({ glyph: 'Calculator', palette: 8 })).toBe(false)
    expect(isHomeAppIconSpec({ glyph: 'Calculator', palette: 1.5 })).toBe(false)
    expect(isHomeAppIconSpec('Calculator')).toBe(false)
    expect(isHomeAppIconSpec(undefined)).toBe(false)

    const { container } = render(tileTree('报销计算器', { glyph: 'NotALucideIcon', palette: 0 }))
    // The fallback letter tile: the shared initial rule (CJK verbatim),
    // white glyph on the hashed identity color — NOT a pastel tone.
    expect(container.textContent?.trim()).toBe('报')
    expect(container.querySelector('.text-white')).toBeTruthy()
  })

  it('a valid spec renders the glyph SVG on its pastel ground; iconUrl wins over everything', () => {
    const { container } = render(tileTree('Calc App', { glyph: 'Calculator', palette: 2 }))
    expect(container.querySelector('svg')).toBeTruthy()
    expect(container.querySelector('[class*="--home-app-icon-2-bg"]')).toBeTruthy()

    const withUrl = render(tileTree('Calc App', { glyph: 'Calculator', palette: 2 }, 'https://img.example/icon.png'))
    expect(withUrl.container.querySelector('img')).toBeTruthy()
  })
})

describe('POO-538 horizontal mid card (D5/D6)', () => {
  const baseModel: HomeAppCardModel = {
    key: 'row-1',
    name: 'Report Builder',
    description: 'Turns raw rows into a weekly chart.',
    usageKey: 'row-1',
  }

  function cardTree(overrides: Partial<Parameters<typeof HomeAppMidCard>[0]> = {}) {
    return createElement(I18nextProvider, { i18n }, createElement(HomeAppMidCard, {
      model: baseModel,
      testId: 'mid-card',
      onOpen: () => {},
      ...overrides,
    }))
  }

  it('renders name + description, truncates the name and clamps the description to TWO lines (S-10)', () => {
    const { container } = render(cardTree())
    const heading = container.querySelector('h3')!
    expect(heading.className).toContain('truncate')
    const description = container.querySelector('p')!
    expect(description.className).toContain('line-clamp-2')
    // A missing description renders no paragraph at all (no empty stub).
    const bare = render(cardTree({ model: { ...baseModel, description: null } }))
    expect(bare.container.querySelector('p')).toBeNull()
  })

  it('the whole card opens; a click on a nested button belongs to THAT button (POO-430 Fix-A gate)', () => {
    const opens = { count: 0 }
    const nested = { count: 0 }
    const { container } = render(cardTree({
      onOpen: () => { opens.count += 1 },
      actions: createElement('button', {
        type: 'button',
        'data-testid': 'nested-action',
        onClick: () => { nested.count += 1 },
      }, 'Go'),
    }))
    fireEvent.click(screen.getByTestId('mid-card'))
    expect(opens.count).toBe(1)
    fireEvent.click(screen.getByTestId('nested-action'))
    expect(nested.count).toBe(1)
    // The nested click did NOT fall through to the card.
    expect(opens.count).toBe(1)
    expect(container).toBeTruthy()
  })

  it('Enter/Space on the card activates it; a nested control keeps its native key behavior', () => {
    const opens = { count: 0 }
    render(cardTree({
      onOpen: () => { opens.count += 1 },
      actions: createElement('button', { type: 'button', 'data-testid': 'nested-action' }, 'Go'),
    }))
    const card = screen.getByTestId('mid-card')
    fireEvent.keyDown(card, { key: 'Enter' })
    expect(opens.count).toBe(1)
    fireEvent.keyDown(card, { key: 'Escape' })
    expect(opens.count).toBe(1)
    fireEvent.keyDown(screen.getByTestId('nested-action'), { key: 'Enter' })
    expect(opens.count).toBe(1)
  })

  it('disabledTitle renders the honest non-launchable look over the same open gate', () => {
    const opens = { count: 0 }
    render(cardTree({
      disabledTitle: 'Not available right now',
      onOpen: () => { opens.count += 1 },
    }))
    const card = screen.getByTestId('mid-card')
    expect(card.getAttribute('aria-disabled')).toBe('true')
    expect(card.getAttribute('title')).toBe('Not available right now')
    fireEvent.click(card)
    expect(opens.count).toBe(1)
  })
})

describe('POO-538 D4 sort (residents first → usage → name)', () => {
  const rows: HomeAppCardModel[] = [
    { key: 'a', name: 'Charlie App', usageKey: 'a' },
    { key: 'b', name: 'alpha App', usageKey: 'b' },
    { key: 'c', name: 'Bravo App', usageKey: 'c' },
    { key: 'connector', name: 'Connector', usageKey: 'connector' },
  ]

  it('no usage records: connector first, then name order (S-11 新设备回落)', () => {
    const sorted = sortHomeAppCards(rows, 'recent', new Map())
    expect(sorted.map(row => row.key)).toEqual(['connector', 'b', 'c', 'a'])
  })

  it('a usage record lifts the used row right after the connector (S-01 最近用过的在前)', () => {
    const usage = new Map([['c', { lastUsedAt: 1000, openCount: 3 }]])
    expect(sortHomeAppCards(rows, 'recent', usage).map(row => row.key)).toEqual(['connector', 'c', 'b', 'a'])
  })

  it('frequent mode ranks by openCount; name mode ignores usage', () => {
    const usage = new Map([['a', { lastUsedAt: 1, openCount: 9 }]])
    expect(sortHomeAppCards(rows, 'frequent', usage).map(row => row.key)).toEqual(['connector', 'a', 'b', 'c'])
    expect(sortHomeAppCards(rows, 'name', usage).map(row => row.key)).toEqual(['connector', 'b', 'c', 'a'])
  })

  it('POO-562 M3: 常驻行（connector、brain-library）按调用方顺序恒在前——8 个已用应用也压不过', () => {
    const used: HomeAppCardModel[] = Array.from({ length: 8 }, (_, i) => ({
      key: `app-${i}`,
      name: `App ${i}`,
      usageKey: `app-${i}`,
    }))
    // Every used app has a fresh usage record; the residents sit at the END
    // of the caller order.
    const usage = new Map(used.map((row, i) => [row.usageKey, { lastUsedAt: 10_000 - i, openCount: 8 - i }]))
    const rowsWithResidents: HomeAppCardModel[] = [
      ...used,
      { key: 'connector', name: 'Connector', usageKey: 'connector' },
      { key: 'brain-library', name: 'Brain Library', usageKey: 'brain-library' },
    ]
    const sortedKeys = sortHomeAppCards(rowsWithResidents, 'recent', usage).map(row => row.key)
    expect(sortedKeys.slice(0, 2)).toEqual(['connector', 'brain-library'])
    // The eight used rows follow in recency order behind the residents.
    expect(sortedKeys.slice(2)).toEqual(used.map(row => row.key))

    // Caller order decides among the residents themselves (no fixed bias).
    const swapped: HomeAppCardModel[] = [
      ...used,
      { key: 'brain-library', name: 'Brain Library', usageKey: 'brain-library' },
      { key: 'connector', name: 'Connector', usageKey: 'connector' },
    ]
    expect(sortHomeAppCards(swapped, 'recent', usage).map(row => row.key).slice(0, 2))
      .toEqual(['brain-library', 'connector'])

    // The pin holds in every toolbar mode (name mode sorts the rest by name).
    expect(sortHomeAppCards(rowsWithResidents, 'name', usage).map(row => row.key).slice(0, 2))
      .toEqual(['connector', 'brain-library'])
  })
})
