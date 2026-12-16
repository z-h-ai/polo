/** POO-397 U4 — the `$` panel as the tabbed big panel (InlineSkillMention
 * rendered directly): the tab header rides on a live prompts directory, the
 * `$filter` line is a READONLY display (no input inside the panel), ⌘1/⌘2
 * switch tabs, ↑↓/Enter walk the CURRENT tab's filtered list, a prompt
 * Enter goes through `onPickPromptName`, and the 规则 01 width clamp holds
 * (safe default 480 when composerWidth is unknown). No directory → no tabs
 * (规则 06 fallback). Real i18n (zh-Hans), real matcher. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'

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

// The mention-menu module graph reaches Vite-only leaves (the existing
// skill-mention-menu.test.ts stubs the same set) — cut them before the
// first import of the module under test.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('@/components/ui/skill-avatar', () => ({
  SkillAvatar: () => null,
}))

setupI18n()
await i18n.changeLanguage('zh-Hans')

const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { InlineSkillMention } = await import('../skill-mention-menu')

const SKILLS: ProjectCallableSkill[] = [
  { slug: 'release-checklist', name: '发布检查清单', description: '上线前的检查项核对', icon: null, source: 'project', skillId: 'id-1', spaceName: null },
  { slug: 'weekly-report', name: '整理本周周报', description: '把本周会话整理成周报', icon: null, source: 'project', skillId: 'id-2', spaceName: null },
]

const PROMPTS = [
  { name: '整理本周周报', description: '把本周会话与文件整理成周报' },
  { name: '发布检查清单', description: '上线前的检查项核对' },
]

interface PanelHandlers {
  pickedSkills: string[]
  pickedPromptNames: string[]
  openChanges: boolean[]
}

function renderPanel(overrides: Record<string, unknown> = {}): PanelHandlers {
  const handlers: PanelHandlers = { pickedSkills: [], pickedPromptNames: [], openChanges: [] }
  const props = {
    open: true,
    onOpenChange: (open: boolean) => { handlers.openChanges.push(open) },
    skills: SKILLS,
    filter: '',
    position: { x: 40, y: 620 },
    onSelect: (skill: ProjectCallableSkill) => { handlers.pickedSkills.push(skill.slug) },
    onOpenProjectSkills: () => {},
    promptTemplates: PROMPTS,
    onPickPromptName: (name: string) => { handlers.pickedPromptNames.push(name) },
    ...overrides,
  }
  render(
    createElement(I18nextProvider, { i18n },
      createElement(InlineSkillMention, props as never),
    ),
  )
  return handlers
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  cleanup()
})

function keyDown(key: string, modifiers: { metaKey?: boolean; ctrlKey?: boolean; isComposing?: boolean } = {}) {
  fireEvent.keyDown(document, { key, ...modifiers })
}

describe('$ 面板 — POO-397 U4 页签', () => {
  it('with a prompts directory the panel opens WITH the tab header; `$` lands on the skills tab', () => {
    renderPanel({ filter: 'fb' })
    expect(screen.getByTestId('inline-skill-mention')).toBeTruthy()
    expect(screen.getByTestId('picker-tab-skills').getAttribute('aria-selected')).toBe('true')
    // Skills tab active → skill rows visible, prompt rows not.
    expect(screen.getAllByTestId('skill-picker-row').length).toBeGreaterThan(0)
    expect(screen.queryByTestId('prompt-picker-row')).toBeNull()
  })

  it('the `$filter` line is a READONLY display — no input inside the $ panel', () => {
    renderPanel({ filter: 'fb' })
    const display = screen.getByTestId('picker-search-display')
    expect(display.textContent).toBe('$fb')
    expect(screen.queryByTestId('skill-picker-search')).toBeNull()
    expect(screen.queryByTestId('prompt-picker-search')).toBeNull()
  })

  it('no promptTemplates (undefined) → NO tabs, single-column fallback (规则 06)', () => {
    renderPanel({ promptTemplates: undefined })
    expect(screen.queryByTestId('picker-tab-skills')).toBeNull()
    expect(screen.queryByTestId('picker-tab-prompts')).toBeNull()
    expect(screen.getAllByTestId('skill-picker-row').length).toBeGreaterThan(0)
  })

  it('an EMPTY prompts array also renders no tabs', () => {
    renderPanel({ promptTemplates: [] })
    expect(screen.queryByTestId('picker-tab-prompts')).toBeNull()
  })

  it('⌘2 switches to the prompts tab, ⌘1 switches back', () => {
    renderPanel()
    keyDown('2', { metaKey: true })
    expect(screen.getByTestId('picker-tab-prompts').getAttribute('aria-selected')).toBe('true')
    expect(screen.getAllByTestId('prompt-picker-row')).toHaveLength(2)
    expect(screen.queryByTestId('skill-picker-row')).toBeNull()
    keyDown('1', { metaKey: true })
    expect(screen.getByTestId('picker-tab-skills').getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByTestId('prompt-picker-row')).toBeNull()
  })

  it('ctrl+2 switches too; ⌘2 without a prompts directory is a no-op', () => {
    renderPanel({ promptTemplates: undefined })
    keyDown('2', { ctrlKey: true })
    expect(screen.queryByTestId('picker-tab-prompts')).toBeNull()
    expect(screen.getAllByTestId('skill-picker-row').length).toBeGreaterThan(0)
  })

  // 复查 F6 — the ctrl+2 switch WITH a directory, asserted on the REAL
  // render (tab aria-selected + the prompt list actually swaps).
  it('ctrl+2 with a prompts directory switches to the prompts tab (real render)', () => {
    renderPanel()
    keyDown('2', { ctrlKey: true })
    expect(screen.getByTestId('picker-tab-prompts').getAttribute('aria-selected')).toBe('true')
    expect(screen.getAllByTestId('prompt-picker-row')).toHaveLength(2)
    expect(screen.queryByTestId('skill-picker-row')).toBeNull()
  })

  // 复查 F6 — IME-composing ⌘2 belongs to the input method: never routed,
  // the `$` panel stays on the skills tab.
  it('a composing ⌘2 does NOT switch tabs (isComposing guard)', () => {
    renderPanel()
    keyDown('2', { metaKey: true, isComposing: true })
    expect(screen.getByTestId('picker-tab-skills').getAttribute('aria-selected')).toBe('true')
    expect(screen.queryAllByTestId('prompt-picker-row')).toHaveLength(0)
  })

  // 复查 F6 边界 — the filter hits ONLY the skills side, so the prompts tab
  // walks a 0-length list: ↑↓ move nothing, Enter neither picks nor closes.
  it('prompts tab with an activeLen of 0 (filter misses that side): ↑↓ dead, Enter inert', () => {
    const handlers = renderPanel({ filter: 'fb', promptTemplates: [{ name: '周报模板', description: '' }] })
    // Skills side: fb hits 发布检查清单 (the panel stays open — its router
    // is attached). Prompts side: 周报模板 misses fb → 0 rows.
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(1)
    keyDown('2', { metaKey: true })
    expect(screen.getByTestId('picker-tab-prompts').getAttribute('aria-selected')).toBe('true')
    expect(screen.queryAllByTestId('prompt-picker-row')).toHaveLength(0)
    keyDown('ArrowDown')
    keyDown('ArrowUp')
    expect(document.querySelector('[data-testid="inline-skill-mention"] [data-selected="true"]')).toBeNull()
    keyDown('Enter')
    expect(handlers.pickedPromptNames).toEqual([])
    expect(handlers.openChanges).toEqual([])
  })

  it('on the prompts tab ↑↓ walk the prompt rows (highlight only, no pick) and Enter fires onPickPromptName', () => {
    const handlers = renderPanel()
    keyDown('2', { metaKey: true })
    const rows = () => screen.getAllByTestId('prompt-picker-row')
    keyDown('ArrowDown')
    expect(rows()[1]!.getAttribute('data-selected')).toBe('true')
    expect(rows()[0]!.getAttribute('data-selected')).toBe('false')
    expect(handlers.pickedPromptNames).toEqual([])
    keyDown('Enter')
    expect(handlers.pickedPromptNames).toEqual(['发布检查清单'])
    expect(handlers.openChanges).toEqual([false])
    expect(handlers.pickedSkills).toEqual([])
  })

  it('the filter screens the CURRENT tab through the pinyin matcher (fb → 发布检查清单)', () => {
    renderPanel({ filter: 'fb' })
    keyDown('2', { metaKey: true })
    const rows = screen.getAllByTestId('prompt-picker-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.getAttribute('data-name')).toBe('发布检查清单')
  })

  it('clicking a prompt row fires onPickPromptName too', () => {
    const handlers = renderPanel()
    keyDown('2', { metaKey: true })
    fireEvent.click(screen.getAllByTestId('prompt-picker-row').find(r => r.getAttribute('data-name') === '整理本周周报')!)
    expect(handlers.pickedPromptNames).toEqual(['整理本周周报'])
    expect(handlers.openChanges).toEqual([false])
  })

  it('skills-tab keys unchanged: ↑↓/Enter walk the skills list and pick the highlighted skill', () => {
    const handlers = renderPanel()
    keyDown('ArrowDown')
    keyDown('ArrowDown')
    // Wraps back to the first row of TWO.
    expect(screen.getAllByTestId('skill-picker-row')[0]!.getAttribute('data-selected')).toBe('true')
    keyDown('Enter')
    expect(handlers.pickedSkills).toEqual(['release-checklist'])
  })

  it('Esc closes the panel (unchanged)', () => {
    const handlers = renderPanel()
    keyDown('Escape')
    expect(handlers.openChanges).toEqual([false])
  })

  it('规则 01: composerWidth 840 → panel width 840; unknown → safe default 480', () => {
    const { unmount } = render(renderPanel0(840))
    expect((document.querySelector('[data-testid="inline-skill-mention"]') as HTMLElement).style.width).toBe('840px')
    unmount()
    document.body.innerHTML = ''
    render(renderPanel0(undefined))
    expect((document.querySelector('[data-testid="inline-skill-mention"]') as HTMLElement).style.width).toBe('480px')
  })
})

/** Minimal open panel with no callbacks — used by the width assertions. */
function renderPanel0(composerWidth: number | undefined) {
  return createElement(I18nextProvider, { i18n },
    createElement(InlineSkillMention, {
      open: true,
      onOpenChange: () => {},
      skills: SKILLS,
      filter: '',
      position: { x: 40, y: 620 },
      onSelect: () => {},
      composerWidth,
    } as never),
  )
}
