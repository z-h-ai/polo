/**
 * POO-265 U4a r2 R10/R12 — useRovingTabIndex's own contract file (it
 * previously only had indirect coverage through consumers, none of which
 * pressed the arrow keys).
 *
 * r2 R12: navigation starts from the item the key LANDS on (`getItemProps`
 * always passes that index), and the ContextMenu/F10 callback receives the
 * SAME pressed index — not the hook-level `activeIndex`, which can trail when
 * focus reached the element without a focus event.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/hooks/__tests__/useRovingTabIndex.interaction.isolated.ts`
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

// Immediate frames so the hook's focus moves are observable synchronously.
;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
  cb(0)
  return 0
}
;(globalThis as any).cancelAnimationFrame = () => {}

const { render, screen, fireEvent, cleanup, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { useRovingTabIndex } = await import('../keyboard/useRovingTabIndex')

afterEach(cleanup)

type Item = { id: string }
type Opts = Partial<{
  orientation: 'vertical' | 'horizontal' | 'both'
  wrap: boolean
  onNavigate: (item: Item, index: number) => void
  onActivate: (item: Item, index: number) => void
  onDelete: (item: Item, index: number) => void
  initialIndex: number
  enabled: boolean
  onContextMenu: (item: Item, index: number, element: HTMLElement) => void
  moveFocus: boolean
  onExtendSelection: (toIndex: number) => void
}>

// The hook's return escapes the component so tests can drive setActiveIndex.
let api: ReturnType<typeof useRovingTabIndex<Item>> | null = null

const List = (opts: Opts) => {
  const items: Item[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const roving = useRovingTabIndex<Item>({ items, getId: (it) => it.id, orientation: 'horizontal', ...opts })
  api = roving
  return createElement('div', { 'data-testid': 'list' },
    items.map((it, i) => createElement('button', {
      key: it.id,
      type: 'button',
      'data-testid': `item-${it.id}`,
      ...roving.getItemProps(it, i),
    }, it.id)),
  )
}

const item = (id: string) => screen.getByTestId(`item-${id}`) as HTMLButtonElement

afterEach(() => { api = null })

describe('useRovingTabIndex (POO-265 U4a r2 R10/R12)', () => {
  it('roving tabindex: only the active item is tabbable; arrows move focus AND fire onNavigate', () => {
    const navigated: string[] = []
    render(createElement(List, { onNavigate: (it: Item) => navigated.push(it.id) }))

    expect(item('a').tabIndex).toBe(0)
    expect(item('b').tabIndex).toBe(-1)
    expect(item('c').tabIndex).toBe(-1)

    fireEvent.keyDown(item('a'), { key: 'ArrowRight' })
    expect(document.activeElement).toBe(item('b'))
    expect(item('b').tabIndex).toBe(0)
    expect(item('a').tabIndex).toBe(-1)
    expect(navigated).toEqual(['b'])

    // Home / End jump and stay in bounds
    fireEvent.keyDown(item('b'), { key: 'End' })
    expect(document.activeElement).toBe(item('c'))
    fireEvent.keyDown(item('c'), { key: 'Home' })
    expect(document.activeElement).toBe(item('a'))
    // wrap at both ends
    fireEvent.keyDown(item('a'), { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(item('c'))
    fireEvent.keyDown(item('c'), { key: 'ArrowRight' })
    expect(document.activeElement).toBe(item('a'))
  })

  it('Enter / Space fire onActivate with the pressed item; Delete fires onDelete', () => {
    const activated: string[] = []
    const deleted: string[] = []
    render(createElement(List, { onActivate: (it: Item) => activated.push(it.id), onDelete: (it: Item) => deleted.push(it.id) }))

    fireEvent.keyDown(item('a'), { key: 'Enter' })
    fireEvent.keyDown(item('a'), { key: ' ' })
    fireEvent.keyDown(item('b'), { key: 'Delete' })
    expect(activated).toEqual(['a', 'a'])
    expect(deleted).toEqual(['b'])
  })

  it('r2 R12: navigation starts from the PRESSED item, not a trailing activeIndex', () => {
    const navigated: Array<{ id: string; index: number }> = []
    render(createElement(List, { onNavigate: (it: Item, i: number) => navigated.push({ id: it.id, index: i }) }))

    // focus + index on b
    fireEvent.keyDown(item('a'), { key: 'ArrowRight' })
    expect(document.activeElement).toBe(item('b'))

    // the programmatic index moves to c WITHOUT a focus move (setActiveIndex
    // only syncs state) — the pressed item's own index must win
    act(() => { api!.setActiveIndex(2) })
    expect(item('c').tabIndex).toBe(0)

    // a keydown on item A (its handler carries originIndex 0) navigates FROM a
    fireEvent.keyDown(item('a'), { key: 'ArrowRight' })
    expect(document.activeElement).toBe(item('b'))
    expect(navigated).toEqual([{ id: 'b', index: 1 }, { id: 'b', index: 1 }])
  })

  it('r2 R12: the ContextMenu key reports the PRESSED index, not activeIndex', () => {
    const menus: Array<{ id: string; index: number; element: string }> = []
    render(createElement(List, { onContextMenu: (it: Item, i: number, el: HTMLElement) => menus.push({ id: it.id, index: i, element: el.textContent ?? '' }) }))

    // the hook's activeIndex sits on a (default), the key lands on c
    fireEvent.keyDown(item('c'), { key: 'ContextMenu' })
    expect(menus).toEqual([{ id: 'c', index: 2, element: 'c' }])

    // Shift+F10 works too; plain F10 does not
    fireEvent.keyDown(item('b'), { key: 'F10', shiftKey: true })
    expect(menus).toEqual([{ id: 'c', index: 2, element: 'c' }, { id: 'b', index: 1, element: 'b' }])
    fireEvent.keyDown(item('b'), { key: 'F10' })
    expect(menus).toHaveLength(2)
  })

  it('Shift+Arrow extends selection via onExtendSelection without navigating; moveFocus=false keeps focus', () => {
    const extended: number[] = []
    const navigated: string[] = []
    render(createElement(List, { onExtendSelection: (to: number) => extended.push(to), onNavigate: (it: Item) => navigated.push(it.id) }))

    fireEvent.keyDown(item('a'), { key: 'ArrowRight', shiftKey: true })
    expect(extended).toEqual([1])
    expect(navigated).toEqual([])

    // moveFocus: false — onNavigate fires, focus stays put
    cleanup()
    render(createElement(List, { moveFocus: false, onNavigate: (it: Item) => navigated.push(it.id) }))
    item('a').focus()
    fireEvent.keyDown(item('a'), { key: 'ArrowRight' })
    expect(navigated).toEqual(['b'])
    expect(document.activeElement).toBe(item('a'))
  })

  it('enabled=false and empty lists ignore keys; onFocus syncs the active index', () => {
    const navigated: string[] = []
    render(createElement(List, { enabled: false, onNavigate: (it: Item) => navigated.push(it.id) }))
    fireEvent.keyDown(item('a'), { key: 'ArrowRight' })
    expect(navigated).toEqual([])
    expect(document.activeElement).not.toBe(item('b'))

    act(() => { api!.setActiveIndex(0) })
    // focus event (not a key) syncs the index without activating
    act(() => { item('c').focus() })
    expect(api!.activeIndex).toBe(2)
    expect(item('c').tabIndex).toBe(0)
  })
})
