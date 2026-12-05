/**
 * POO-265 U4a r2 R9/R10 — SimpleDropdown's own contract file (it previously
 * only had indirect coverage through consumers).
 *
 * Trigger keyboard: Enter / ArrowDown open and move focus into the first item
 * (r1 M1); Space opens through the SINGLE native click it produces, with the
 * keyboard-open arm consumed by that click (r2 R9: the arm used to leak into
 * `keyboardOpenRef` and made a LATER pointer open steal focus into the first
 * item — a pointerdown now voids it). Esc closes and refocuses the trigger.
 *
 * Run per-file: `bun test ./packages/ui/src/components/ui/__tests__/simple-dropdown.interaction.isolated.ts`
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}

const { render, screen, fireEvent, cleanup } = await import('@testing-library/react')
const { createElement } = await import('react')
const { SimpleDropdown, SimpleDropdownItem } = await import('../SimpleDropdown')

afterEach(cleanup)

function Field({ disabled = false, onPick }: { disabled?: boolean; onPick?: (value: string) => void }) {
  return createElement(SimpleDropdown, {
    trigger: createElement('button', { type: 'button', 'data-testid': 'trigger', disabled }, 'Open'),
    disabled,
  },
    createElement(SimpleDropdownItem, { onClick: () => onPick?.('first') }, 'First item'),
    createElement(SimpleDropdownItem, { onClick: () => onPick?.('second') }, 'Second item'),
  )
}

function openWithPointer(trigger = screen.getByTestId('trigger')) {
  fireEvent.pointerDown(trigger)
  fireEvent.click(trigger)
}

describe('SimpleDropdown (POO-265 U4a r2 R9/R10)', () => {
  it('Enter / ArrowDown open from the keyboard and focus the first item; Esc closes and refocuses the trigger', () => {
    const picked: string[] = []
    render(createElement(Field, { onPick: (v: string) => picked.push(v) }))
    const trigger = screen.getByTestId('trigger') as HTMLButtonElement
    trigger.focus()

    fireEvent.keyDown(trigger, { key: 'Enter' })
    expect(screen.getAllByText('First item').length).toBeGreaterThan(0)
    expect(document.activeElement?.getAttribute('data-simple-dropdown-item')).toBe('true')
    expect(document.activeElement?.textContent).toContain('First item')

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryAllByText('First item')).toHaveLength(0)
    expect(document.activeElement).toBe(trigger)

    // ArrowDown opens too
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(screen.getAllByText('First item').length).toBeGreaterThan(0)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryAllByText('First item')).toHaveLength(0)
  })

  it('Space opens through the native click it produces, still focusing the first item (r2 R9)', () => {
    render(createElement(Field, {}))
    const trigger = screen.getByTestId('trigger') as HTMLButtonElement
    trigger.focus()

    // the keydown must NOT be prevented (Chromium fires the activation click
    // from the char event; preventing keydown would double-toggle)
    expect(fireEvent.keyDown(trigger, { key: ' ' })).toBe(true)
    // menu still closed until the (single) native click arrives
    expect(screen.queryAllByText('First item')).toHaveLength(0)
    fireEvent.click(trigger) // the native click Space produces
    expect(screen.getAllByText('First item').length).toBeGreaterThan(0)
    // keyboard-open behavior preserved: focus moved INTO the first item
    expect(document.activeElement?.getAttribute('data-simple-dropdown-item')).toBe('true')

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryAllByText('First item')).toHaveLength(0)
  })

  it('r2 R9 regression: a Space arm never leaks into a later POINTER open', () => {
    render(createElement(Field, {}))
    const trigger = screen.getByTestId('trigger') as HTMLButtonElement
    trigger.focus()

    // Space pressed, but its native click never arrives (e.g. the trigger is
    // not a native button) — the arm is pending
    fireEvent.keyDown(trigger, { key: ' ' })
    expect(screen.queryAllByText('First item')).toHaveLength(0)

    // the user then opens with the POINTER: pointerdown voids the arm, so this
    // open behaves as a pointer open — focus stays on the trigger
    openWithPointer(trigger)
    expect(screen.getAllByText('First item').length).toBeGreaterThan(0)
    expect(document.activeElement?.getAttribute('data-simple-dropdown-item')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // and the voided arm is gone for good: the next pointer open is normal too
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    openWithPointer(trigger)
    expect(screen.getAllByText('First item').length).toBeGreaterThan(0)
    expect(document.activeElement?.getAttribute('data-simple-dropdown-item')).toBeNull()
  })

  it('items activate and close the menu; the item click fires exactly once', () => {
    const picked: string[] = []
    render(createElement(Field, { onPick: (v: string) => picked.push(v) }))
    const trigger = screen.getByTestId('trigger') as HTMLButtonElement
    openWithPointer(trigger)

    fireEvent.click(screen.getAllByText('Second item')[0])
    expect(picked).toEqual(['second'])
    expect(screen.queryAllByText('First item')).toHaveLength(0)
    expect(trigger.getAttribute('aria-expanded')).toBeNull()
  })

  it('disabled never opens — not by key, not by click', () => {
    render(createElement(Field, { disabled: true }))
    const trigger = screen.getByTestId('trigger') as HTMLButtonElement
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'Enter' })
    fireEvent.click(trigger)
    fireEvent.keyDown(trigger, { key: ' ' })
    fireEvent.click(trigger)
    expect(screen.queryAllByText('First item')).toHaveLength(0)
  })

  it('clicking outside closes without activating anything', () => {
    const picked: string[] = []
    render(createElement('div', null,
      createElement(Field, { onPick: (v: string) => picked.push(v) }),
      createElement('button', { type: 'button', 'data-testid': 'outside' }, 'Outside'),
    ))
    openWithPointer()
    expect(screen.getAllByText('First item').length).toBeGreaterThan(0)
    fireEvent.mouseDown(screen.getByTestId('outside'))
    expect(screen.queryAllByText('First item')).toHaveLength(0)
    expect(picked).toEqual([])
  })
})
