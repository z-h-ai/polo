/** POO-624 样式对齐 (POO-430 Q7-A 定案) — AvatarGroup's pinned defaults.
 * The component is the POO-624 member stack's engine ONLY (its two callers
 * both pass the new props), so the old zero-new-props byte-contract is
 * retired; what is pinned instead is the Q7-A 定案形态: −6px overlap kept,
 * each face carries a 2px surface ring drawn INSIDE its edge, and the "+N"
 * badge is a CIRCLE the same size as the faces (foreground-10/70 tokens —
 * never the old capsule, never a hand-written color). The overflow
 * derivation (`children − max`, overridden by `overflowCount`) and the
 * badgeClassName merge semantics are unchanged. Direct unit tests (no home
 * harness). */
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

/** The Q7-A badge defaults — a 22px circle with the 2px surface ring, the
 * muted fg-10/fg-70 token pair and the 9.5px/700 face typography. `relative`
 * tiers the badge WITH the positioned face wrappers so it paints on top of
 * the last face (复验 P1: an unpositioned badge sank under the 4th face). */
const Q7A_BADGE_CLASSES = [
  'relative',
  'size-[22px]',
  'rounded-full',
  'border-2 border-surface',
  'bg-foreground-10',
  'text-[9.5px]',
  'font-bold',
  'text-foreground-70',
]

/** The Q7-A per-face ring: an inset overlay span carrying the 2px surface
 * border (the design's border-box `.ph-av` ring, rendered without growing
 * the face). */
const RING_CLASSES = ['absolute', 'inset-0', 'rounded-full', 'border-2', 'border-surface']

function faces(count: number): ReturnType<typeof createElement>[] {
  return Array.from({ length: count }, (_, i) => createElement('div', { key: i }, `face-${i}`))
}

function badgeOf(root: HTMLElement): Element | undefined {
  return Array.from(root.children).find(child => child.textContent!.startsWith('+'))
}

describe('AvatarGroup — the Q7-A 定案默认形态 (POO-624 样式对齐)', () => {
  it('every shown face is wrapped with a relative circle carrying the inset 2px surface ring; −6px overlap kept', () => {
    const { container } = render(createElement(AvatarGroup, { max: 2, children: faces(5) }))
    const root = container.firstElementChild as HTMLElement
    expect(root.className).toBe('flex -space-x-[6px]')
    const wrappers = Array.from(root.children).filter(child => !child.textContent!.startsWith('+'))
    expect(wrappers).toHaveLength(2)
    for (const wrapper of wrappers) {
      expect(wrapper.className).toBe('relative rounded-full')
      const ring = wrapper.querySelector('span')
      expect(ring).toBeTruthy()
      for (const cls of RING_CLASSES) expect(ring!.className).toContain(cls)
    }
  })

  it('without overflowCount/badgeClassName the badge = children − max and carries the Q7-A circle defaults (not a capsule)', () => {
    const { container } = render(createElement(AvatarGroup, { max: 2, children: faces(5) }))
    const root = container.firstElementChild as HTMLElement
    // 5 children, max 2 → the badge counts the remaining 3.
    const badge = badgeOf(root)
    expect(badge?.textContent).toBe('+3')
    for (const cls of Q7A_BADGE_CLASSES) expect(badge?.className).toContain(cls)
    // The capsule form is retired.
    expect(badge?.className).not.toContain('min-w')
    expect(badge?.className).not.toContain('w-auto')
    expect(badge?.className).not.toContain('bg-muted')
    expect(badge?.className).not.toContain('text-muted-foreground')
  })

  it('the default max=3 derivation holds too (5 children → +2, 3 children → no badge)', () => {
    const five = render(createElement(AvatarGroup, { children: faces(5) }))
    expect(badgeOf(five.container.firstElementChild as HTMLElement)?.textContent).toBe('+2')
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
      badgeClassName: 'size-[20px] text-[11px]',
      children: faces(1),
    }))
    const badge = badgeOf(container.firstElementChild as HTMLElement)
    expect(badge?.textContent).toBe('+11')
    // The explicit size/typography overrides replace their defaults; the
    // untouched Q7-A classes survive verbatim.
    expect(badge?.className).toContain('size-[20px]')
    expect(badge?.className).toContain('text-[11px]')
    expect(badge?.className).not.toContain('size-[22px]')
    expect(badge?.className).not.toContain('text-[9.5px]')
    for (const cls of ['rounded-full', 'border-2 border-surface', 'bg-foreground-10', 'font-bold', 'text-foreground-70']) {
      expect(badge?.className).toContain(cls)
    }
  })
})
