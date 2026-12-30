/**
 * flattenVisibleSidebarItems — the sidebar keyboard-nav list derived from the
 * RENDERED links (fix for the invisible-row keyboard walk).
 *
 * Pins the contract AppShell's handleSidebarKeyDown now relies on:
 * - collapsed groups' children never enter the derived list;
 * - expanded groups expand depth-first, separators never participate;
 * - each row carries action/expandable/expanded/onToggle straight from the
 *   same LinkItem the renderer draws.
 *
 * Isolated-process pattern (see LeftSidebar.user-menu.isolated.ts):
 * happy-dom globals, then dynamic import.
 */

import { describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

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

const { flattenVisibleSidebarItems } = await import('../LeftSidebar')
type LinkItem = import('../LeftSidebar').LinkItem
type SidebarItem = import('../LeftSidebar').SidebarItem

const link = (overrides: Partial<LinkItem> & { id: string }): LinkItem => ({
  // Pure flattening input — never rendered, icon/variant only satisfy types.
  title: overrides.id,
  icon: null as unknown as LinkItem['icon'],
  variant: 'ghost',
  ...overrides,
})

const collapsedGroup = link({
  id: 'nav:collapsed',
  expandable: true,
  expanded: false,
  onToggle: () => {},
  items: [
    link({ id: 'nav:collapsed:child-1', onClick: () => {} }),
    link({ id: 'nav:collapsed:child-2', onClick: () => {} }),
  ],
})

const nestedGroup = link({
  id: 'nav:open:nested',
  expandable: true,
  expanded: true,
  onToggle: () => {},
  items: [link({ id: 'nav:open:nested:leaf', onClick: () => {} })],
})

const links: SidebarItem[] = [
  link({ id: 'nav:top', onClick: () => {} }),
  collapsedGroup,
  link({
    id: 'nav:open',
    expandable: true,
    expanded: true,
    onToggle: () => {},
    onClick: () => {},
    items: [
      { id: 'separator:one', type: 'separator' as const },
      link({ id: 'nav:open:leaf', onClick: () => {} }),
      nestedGroup,
    ],
  }),
  { id: 'separator:two', type: 'separator' as const },
  link({ id: 'nav:bottom', onClick: () => {} }),
]

describe('flattenVisibleSidebarItems (derived keyboard-nav list)', () => {
  it('折叠分组（expanded=false）的子项不出现在派生清单', () => {
    const ids = flattenVisibleSidebarItems(links).map(item => item.id)
    expect(ids).not.toContain('nav:collapsed:child-1')
    expect(ids).not.toContain('nav:collapsed:child-2')
    // 分组行本身仍然在——ArrowRight 展开它靠的就是这一行
    expect(ids).toContain('nav:collapsed')
  })

  it('展开分组的子项按深度优先顺序出现，separator 不出现', () => {
    const ids = flattenVisibleSidebarItems(links).map(item => item.id)
    expect(ids).toEqual([
      'nav:top',
      'nav:collapsed',
      'nav:open',
      'nav:open:leaf',
      'nav:open:nested',
      'nav:open:nested:leaf',
      'nav:bottom',
    ])
  })

  it('派生清单每条带 action/expandable/expanded/onToggle 字段（与渲染同源）', () => {
    const byId = new Map(flattenVisibleSidebarItems(links).map(item => [item.id, item]))

    const top = byId.get('nav:top')!
    expect(typeof top.action).toBe('function')
    expect(top.expandable).toBeUndefined()
    expect(top.expanded).toBeUndefined()
    expect(top.onToggle).toBeUndefined()

    const open = byId.get('nav:open')!
    expect(open.expandable).toBe(true)
    expect(open.expanded).toBe(true)
    expect(typeof open.onToggle).toBe('function')
    expect(typeof open.action).toBe('function')

    const collapsed = byId.get('nav:collapsed')!
    expect(collapsed.expandable).toBe(true)
    expect(collapsed.expanded).toBe(false)
    expect(typeof collapsed.onToggle).toBe('function')

    const nestedLeaf = byId.get('nav:open:nested:leaf')!
    expect(typeof nestedLeaf.action).toBe('function')
    expect(nestedLeaf.expandable).toBeUndefined()
  })
})
