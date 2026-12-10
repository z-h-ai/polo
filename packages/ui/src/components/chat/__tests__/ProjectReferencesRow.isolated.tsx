// POO-261 C7 / D13 — the 「参考了」 row, in isolation: collapsed by default to
// the single 「参考了 N 项」 line (Spec 视觉节), expanded it lists entries as
// 「［事实］标题」 and files as 「［事实｜文件 vN］/「［资料｜文件 vN］」 names;
// file clicks ride onOpenAsset and entry clicks onOpenEntry; without host
// handlers the items render inert instead of promising a jump; no refs →
// nothing renders at all.
import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()
// The zh literals (「参考了 N 项」/「事实」/「文件 vN」/「资料」) ARE the Spec
// strings under test — pin the locale, reset like DistillSuggestionCard does.
i18n.changeLanguage('zh-Hans')

const { render, screen, fireEvent, cleanup } = await import('@testing-library/react')
const { ProjectReferencesRow } = await import('../ProjectReferencesRow')
const { parseProjectRefs } = await import('../project-refs')

const ITEMS = [
  { kind: 'entry', id: 'e-1', version: 2, name: '部署 SOP', layer: 'fact', via: 'read' },
  { kind: 'asset', id: 'a-1', version: 3, name: '需求说明.md', layer: 'fact', via: 'search' },
  { kind: 'asset', id: 'a-2', version: 1, name: '会议记录.docx', layer: 'material', via: 'search' },
] as const

function row(handlers: { onOpenAsset?: (id: string) => void; onOpenEntry?: (id: string) => void } = {}, items: readonly unknown[] = ITEMS) {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(ProjectReferencesRow, {
      items: items as typeof ITEMS extends readonly (infer T)[] ? T[] : never,
      onOpenAsset: handlers.onOpenAsset,
      onOpenEntry: handlers.onOpenEntry,
    }),
  )
}

afterEach(() => {
  cleanup()
  i18n.changeLanguage('zh-Hans')
})

describe('ProjectReferencesRow — collapsed/expanded (POO-261 C7)', () => {
  it('renders the collapsed 「参考了 N 项」 line only; no list until expanded', () => {
    render(row())
    expect(screen.getByTestId('pc-refs-row')).toBeDefined()
    expect(screen.getByTestId('pc-refs-toggle').textContent).toContain('参考了 3 项')
    expect(screen.queryByTestId('pc-refs-list')).toBeNull()
  })

  it('renders nothing when the items list is empty', () => {
    const { container } = render(row({}, []))
    expect(container.querySelector('[data-testid="pc-refs-row"]')).toBeNull()
    expect(container.querySelector('[data-testid="pc-refs-toggle"]')).toBeNull()
  })

  it('expanded: entries show ［事实］title, files show ［事实｜文件 vN］/［资料｜文件 vN］names', () => {
    render(row())
    fireEvent.click(screen.getByTestId('pc-refs-toggle'))
    const list = screen.getByTestId('pc-refs-list')
    expect(list).toBeDefined()
    const entry = screen.getByTestId('pc-refs-item-entry-e-1')
    expect(entry.textContent).toContain('［事实］')
    expect(entry.textContent).toContain('部署 SOP')
    const factFile = screen.getByTestId('pc-refs-item-asset-a-1')
    expect(factFile.textContent).toContain('［事实｜文件 v3］')
    expect(factFile.textContent).toContain('需求说明.md')
    const materialFile = screen.getByTestId('pc-refs-item-asset-a-2')
    expect(materialFile.textContent).toContain('［资料｜文件 v1］')
    expect(materialFile.textContent).toContain('会议记录.docx')
  })

  it('the row title uses the i18n plural keys (single item → 参考 了 1 项 form)', () => {
    render(row({}, [ITEMS[0]]))
    expect(screen.getByTestId('pc-refs-toggle').textContent).toContain('1 项')
  })

  it('collapse again on the second toggle', () => {
    render(row())
    fireEvent.click(screen.getByTestId('pc-refs-toggle'))
    expect(screen.getByTestId('pc-refs-list')).toBeDefined()
    fireEvent.click(screen.getByTestId('pc-refs-toggle'))
    expect(screen.queryByTestId('pc-refs-list')).toBeNull()
  })
})

describe('ProjectReferencesRow — host jump callbacks', () => {
  it('entry click rides onOpenEntry with the entry id; file click rides onOpenAsset with the asset id', () => {
    const opened: Array<{ kind: string; id: string }> = []
    render(row({
      onOpenAsset: (id) => opened.push({ kind: 'asset', id }),
      onOpenEntry: (id) => opened.push({ kind: 'entry', id }),
    }))
    fireEvent.click(screen.getByTestId('pc-refs-toggle'))
    fireEvent.click(screen.getByTestId('pc-refs-item-entry-e-1'))
    fireEvent.click(screen.getByTestId('pc-refs-item-asset-a-1'))
    expect(opened).toEqual([
      { kind: 'entry', id: 'e-1' },
      { kind: 'asset', id: 'a-1' },
    ])
  })

  it('without host handlers the items render as inert text (no buttons)', () => {
    render(row())
    fireEvent.click(screen.getByTestId('pc-refs-toggle'))
    const list = screen.getByTestId('pc-refs-list')
    expect(list.querySelectorAll('button').length).toBe(0)
    expect(screen.getByTestId('pc-refs-item-entry-e-1').textContent).toContain('部署 SOP')
  })
})

describe('ProjectReferencesRow — POO-304 U3 (Q10-B): link-colored names + the item ride', () => {
  it("a clickable item's NAME is accent-colored with a hover underline; the markers stay grey", () => {
    render(row({ onOpenAsset: () => {}, onOpenEntry: () => {} }))
    fireEvent.click(screen.getByTestId('pc-refs-toggle'))
    const entryName = screen.getByTestId('pc-refs-item-name-entry-e-1')
    expect(entryName.className).toContain('text-accent')
    expect(entryName.className).toContain('group-hover:underline')
    // The whole row button carries the hover group (the underline triggers
    // from anywhere on the row).
    expect(screen.getByTestId('pc-refs-item-entry-e-1').className).toContain('group')
    // The type/version markers keep their grey spelling (the row button's
    // base color; no lightening on hover).
    const entry = screen.getByTestId('pc-refs-item-entry-e-1')
    expect(entry.textContent).toContain('［事实］')
    expect(entry.className).not.toContain('hover:text-foreground')
  })

  it('the callback carries the ITEM (refVersion + title for the openFile ref)', () => {
    const opened: Array<{ id: string; version?: number; name?: string }> = []
    render(row({
      onOpenAsset: (id, item) => opened.push({ id, version: item?.version, name: item?.name }),
      onOpenEntry: (id, item) => opened.push({ id, version: item?.version, name: item?.name }),
    }))
    fireEvent.click(screen.getByTestId('pc-refs-toggle'))
    fireEvent.click(screen.getByTestId('pc-refs-item-asset-a-1'))
    fireEvent.click(screen.getByTestId('pc-refs-item-entry-e-1'))
    expect(opened).toEqual([
      { id: 'a-1', version: 3, name: '需求说明.md' },
      { id: 'e-1', version: 2, name: '部署 SOP' },
    ])
  })

  it('inert items (no handlers) keep the plain grey name (no accent span)', () => {
    render(row())
    fireEvent.click(screen.getByTestId('pc-refs-toggle'))
    const entry = screen.getByTestId('pc-refs-item-entry-e-1')
    expect(entry.querySelector('[data-testid="pc-refs-item-name-entry-e-1"]')).toBeNull()
    expect(entry.textContent).toContain('部署 SOP')
  })
})

describe('ProjectReferencesRow — end-to-end with the parser fixtures', () => {
  it('parseProjectRefs output feeds the row directly (fixture twin of the producer line)', async () => {
    const SEARCH_LINE = 'PC_REFS_V1 {"items":[{"kind":"entry","id":"e-9","version":4,"name":"验收清单","layer":"fact","via":"search"}]}'
    const parsed = parseProjectRefs([{ type: 'tool', status: 'completed', toolName: 'project_context_search', content: `［事实｜条目］验收清单｜……\n${SEARCH_LINE}` }])
    expect(parsed.count).toBe(1)
    render(row({}, parsed.items))
    expect(screen.getByTestId('pc-refs-toggle').textContent).toContain('参考了 1 项')
    fireEvent.click(screen.getByTestId('pc-refs-toggle'))
    expect(screen.getByTestId('pc-refs-item-entry-e-9').textContent).toContain('验收清单')
  })
})
