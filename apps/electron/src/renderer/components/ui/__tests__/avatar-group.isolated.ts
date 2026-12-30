/** POO-624 review fix (g) — AvatarGroup's ZERO-NEW-PROPS contract. The
 * member-stack callers gained two optional props (`overflowCount`,
 * `badgeClassName`); every caller that passes NEITHER must keep the
 * byte-identical root/badge classes and the legacy `children − max`
 * overflow derivation. Direct unit tests (no home harness) pin exactly
 * that, plus the override semantics the new props add. */
import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

const { cleanup, render } = await import('@testing-library/react')
const { AvatarGroup } = await import('../avatar-group')

afterEach(() => cleanup())

/** The default badge classes BEFORE POO-624 touched the component — the
 * byte-exact string a no-new-props caller must still get. */
const LEGACY_BADGE_CLASS = 'flex items-center justify-center h-4 w-4 rounded-full bg-muted text-[14px] font-medium text-muted-foreground ring-1 ring-background'

function faces(count: number): ReturnType<typeof createElement>[] {
  return Array.from({ length: count }, (_, i) => createElement('div', { key: i }, `face-${i}`))
}

describe('AvatarGroup — the zero-new-props contract stays byte-identical (POO-624 review g)', () => {
  it('without overflowCount/badgeClassName the badge = children − max and the classes are the legacy bytes', () => {
    const { container } = render(createElement(AvatarGroup, { max: 2, children: faces(5) }))
    const root = container.firstElementChild as HTMLElement
    expect(root.className).toBe('flex -space-x-1.5')
    // 5 children, max 2 → the badge counts the remaining 3.
    const badge = Array.from(root.children).find(child => child.textContent!.startsWith('+'))
    expect(badge?.textContent).toBe('+3')
    expect(badge?.className).toBe(LEGACY_BADGE_CLASS)
  })

  it('the default max=3 derivation holds too (5 children → +2, 3 children → no badge)', () => {
    const five = render(createElement(AvatarGroup, { children: faces(5) }))
    const fiveBadge = Array.from(five.container.firstElementChild!.children)
      .find(child => child.textContent!.startsWith('+'))
    expect(fiveBadge?.textContent).toBe('+2')
    expect(fiveBadge?.className).toBe(LEGACY_BADGE_CLASS)
    five.unmount()

    const three = render(createElement(AvatarGroup, { children: faces(3) }))
    expect(Array.from(three.container.firstElementChild!.children)
      .some(child => child.textContent!.startsWith('+'))).toBe(false)
  })

  it('overflowCount OVERRIDES the derivation and badgeClassName merges over the defaults (tw-merge wins)', () => {
    const { container } = render(createElement(AvatarGroup, {
      max: 3,
      // One face + an explicit total of 11 → '+11' despite children−max = −2.
      overflowCount: 11,
      badgeClassName: 'h-[20px] w-auto min-w-[20px] px-[3px] text-[11px]',
      children: faces(1),
    }))
    const root = container.firstElementChild as HTMLElement
    const badge = Array.from(root.children).find(child => child.textContent!.startsWith('+'))
    expect(badge?.textContent).toBe('+11')
    // The explicit height/width-override classes replace their defaults;
    // the untouched legacy classes survive verbatim.
    expect(badge?.className).toContain('h-[20px]')
    expect(badge?.className).toContain('w-auto')
    expect(badge?.className).toContain('min-w-[20px]')
    expect(badge?.className).toContain('px-[3px]')
    expect(badge?.className).toContain('text-[11px]')
    expect(badge?.className).not.toContain('h-4')
    expect(badge?.className).not.toContain('w-4')
    expect(badge?.className).not.toContain('text-[14px]')
    expect(badge?.className).toContain('rounded-full bg-muted')
    expect(badge?.className).toContain('font-medium text-muted-foreground ring-1 ring-background')
  })
})
