/** POO-402 U3 — the `$` panel as the shared flat panel (InlineSkillMention
 * rendered directly): ONE skills group (single section → no header), skill
 * rows + the 「创建技能…」 tail row and the footer hint line ONLY while
 * there is no filter word, no tabs / search box / readonly `$filter` line
 * (the tabbed panel is gone), the 规则 12 composer-card geometry with the
 * caret anchor as fallback, and the flat ↑↓/Enter/Esc keyboard. Real i18n
 * (zh-Hans), real matcher. Behavior only — no class-string assertions. */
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

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { InlineSkillMention } = await import('../skill-mention-menu')

const SKILLS: ProjectCallableSkill[] = [
  { slug: 'release-checklist', name: '发布检查清单', description: '上线前的检查项核对', icon: null, source: 'project', skillId: 'id-1', spaceName: null },
  { slug: 'weekly-report', name: '整理本周周报', description: '把本周会话整理成周报', icon: null, source: 'project', skillId: 'id-2', spaceName: null },
]

interface PanelHandlers {
  pickedSkills: string[]
  openChanges: boolean[]
}

function renderPanel(overrides: Record<string, unknown> = {}): PanelHandlers {
  const handlers: PanelHandlers = { pickedSkills: [], openChanges: [] }
  const composer = document.createElement('div')
  document.body.appendChild(composer)
  const props = {
    open: true,
    onOpenChange: (open: boolean) => { handlers.openChanges.push(open) },
    skills: SKILLS,
    filter: '',
    position: { x: 40, y: 620 },
    onSelect: (skill: ProjectCallableSkill) => { handlers.pickedSkills.push(skill.slug) },
    onCreateSkill: () => {},
    composerRef: { current: composer },
    composerWidth: 600,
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

function keyDown(key: string, modifiers: Record<string, unknown> = {}) {
  fireEvent.keyDown(document, { key, ...modifiers })
}

function selectedRow(): HTMLElement {
  return document.querySelector('[data-testid="inline-skill-mention"] [data-selected="true"]') as HTMLElement
}

describe('$ 面板 — POO-402 扁平单组', () => {
  it('ONE skills group with NO section header (single-section rule)', () => {
    renderPanel()
    const panel = screen.getByTestId('inline-skill-mention')
    // The flat building block renders INSIDE the panel wrapper.
    expect(panel.querySelector('[data-flat-panel="true"]')).toBeTruthy()
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(2)
    expect(document.querySelector('[data-flat-section]')).toBeNull()
  })

  it('no filter word → the add tail row AND the footer hint render', () => {
    renderPanel()
    // POO-403 U4: the tail row is the guided create entry (「创建技能…」).
    expect(screen.getByTestId('skill-picker-add').textContent).toContain('创建技能')
    expect(screen.getByTestId('flat-footer').textContent).toContain('技能')
  })

  // POO-414 lazy-matcher semantics: `fb` has no substring hit, so the row
  // appears once the lazy pinyin module lands and the panel's own bump
  // recomputes the filter (the collapse rule itself is filter-driven and
  // stable throughout).
  it('with a filter word the tail row AND the footer collapse (规则 13)', async () => {
    renderPanel({ filter: 'fb' })
    // fb → 发布检查清单 only (pinyin initials).
    await waitFor(() => expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(1))
    const rows = screen.getAllByTestId('skill-picker-row')
    expect(rows[0]!.getAttribute('title')).toBe('发布检查清单 — 上线前的检查项核对')
    expect(screen.queryByTestId('skill-picker-add')).toBeNull()
    expect(screen.queryByTestId('flat-footer')).toBeNull()
  })

  it('the tabbed surface is GONE: no tabs, no search boxes, no readonly $filter line', () => {
    renderPanel({ filter: 'fb' })
    expect(screen.queryByTestId('picker-tab-skills')).toBeNull()
    expect(screen.queryByTestId('picker-tab-prompts')).toBeNull()
    expect(screen.queryByTestId('skill-picker-search')).toBeNull()
    expect(screen.queryByTestId('prompt-picker-search')).toBeNull()
    expect(screen.queryByTestId('picker-search-display')).toBeNull()
  })

  it('a space skill carries the 空间 inline tag (skillSourceTagKey)', () => {
    renderPanel({ skills: [{ slug: 'space-one', name: '空间技能', description: '', icon: null, source: 'space', skillId: null, spaceName: '设计空间' }] })
    expect(screen.getByTestId('skill-picker-space-tag').textContent).toBe('空间')
  })

  it('without a host onCreateSkill the tail row is aria-disabled', () => {
    renderPanel({ onCreateSkill: undefined })
    expect(screen.getByTestId('skill-picker-add').getAttribute('aria-disabled')).toBe('true')
  })

  it('clicking a skill row picks it and closes the panel', () => {
    const handlers = renderPanel()
    fireEvent.click(screen.getAllByTestId('skill-picker-row')[0]!)
    expect(handlers.pickedSkills).toEqual(['release-checklist'])
    expect(handlers.openChanges).toEqual([false])
  })

  it('clicking the tail row calls onCreateSkill and closes (host closes before acting)', () => {
    const handlers = renderPanel()
    fireEvent.click(screen.getByTestId('skill-picker-add'))
    expect(handlers.pickedSkills).toEqual([])
    expect(handlers.openChanges).toEqual([false])
  })
})

describe('$ 面板 — 扁平键盘（↑↓ / Enter / Esc）', () => {
  it('↑↓ walk the flat list (skills then tail) and wrap at both ends', () => {
    renderPanel()
    // Selectable flat order: skill, skill, skills-add.
    keyDown('ArrowDown')
    expect(selectedRow().getAttribute('data-testid')).toBe('skill-picker-row')
    keyDown('ArrowDown')
    expect(selectedRow().getAttribute('data-testid')).toBe('skill-picker-add')
    keyDown('ArrowDown')
    expect(selectedRow().getAttribute('data-testid')).toBe('skill-picker-row')
    keyDown('ArrowUp')
    keyDown('ArrowUp')
    expect(selectedRow().getAttribute('data-testid')).toBe('skill-picker-row')
  })

  it('Enter picks the HIGHLIGHTED skill; Esc closes without picking', () => {
    const handlers = renderPanel()
    keyDown('ArrowDown')
    keyDown('Enter')
    expect(handlers.pickedSkills).toEqual(['weekly-report'])
    expect(handlers.openChanges).toEqual([false])
    cleanup()

    const handlers2 = renderPanel()
    keyDown('Escape')
    expect(handlers2.pickedSkills).toEqual([])
    expect(handlers2.openChanges).toEqual([false])
  })

  it('an IME-composing Enter does NOT pick (isComposing guard)', () => {
    const handlers = renderPanel()
    keyDown('Enter', { isComposing: true })
    expect(handlers.pickedSkills).toEqual([])
    expect(handlers.openChanges).toEqual([])
  })

  it('Space does NOT pick — it belongs to the draft being typed (输入中的浮层)', () => {
    const handlers = renderPanel()
    keyDown(' ')
    expect(handlers.pickedSkills).toEqual([])
    expect(handlers.openChanges).toEqual([])
  })
})

describe('$ 面板 — 位置（规则 12）', () => {
  it('with a composer card ref the panel pins to the card: width = card width clamped (规则 01)', () => {
    const { unmount } = render(renderPanelElement(840))
    expect((document.querySelector('[data-testid="inline-skill-mention"]') as HTMLElement).style.width).toBe('840px')
    unmount()
    document.body.innerHTML = ''
    // Unknown width → safe default 480, never NaN.
    render(renderPanelElement(undefined))
    expect((document.querySelector('[data-testid="inline-skill-mention"]') as HTMLElement).style.width).toBe('480px')
  })

  it('without a composer card ref the panel keeps the caret anchor (现状 fallback)', () => {
    render(
      createElement(I18nextProvider, { i18n },
        createElement(InlineSkillMention, {
          open: true,
          onOpenChange: () => {},
          skills: SKILLS,
          filter: '',
          position: { x: 40, y: 620 },
          onSelect: () => {},
          composerRef: { current: null },
          composerWidth: 600,
        } as never),
      ),
    )
    expect((document.querySelector('[data-testid="inline-skill-mention"]') as HTMLElement).style.width).toBe('600px')
  })
})

/** Minimal open panel with a card ref — used by the width assertions. */
function renderPanelElement(composerWidth: number | undefined) {
  const composer = document.createElement('div')
  document.body.appendChild(composer)
  return createElement(I18nextProvider, { i18n },
    createElement(InlineSkillMention, {
      open: true,
      onOpenChange: () => {},
      skills: SKILLS,
      filter: '',
      position: { x: 40, y: 620 },
      onSelect: () => {},
      onCreateSkill: () => {},
      composerRef: { current: composer },
      composerWidth,
    } as never),
  )
}

// ============================================================================
// H1 (POO-402 R2) — the `$` panel's wrapper carries no data-inline-menu, so
// its overlay registration rides the FlatPanel root's role="dialog": with
// the REAL ActionRegistryProvider mounted (AppShell's Esc-interrupt gate =
// !hasOpenOverlay() + processing), Esc during a processing session must
// close the panel FIRST instead of arming the interrupt double-press. Focus
// stays in the composer while `$` is open, so Tab is not in play here.
// ============================================================================

const { ActionRegistryProvider, useAction } = await import('@/actions')
const { hasOpenOverlay } = await import('@/lib/overlay-detection')

describe('$ 面板 × ActionRegistry — Esc 先关面板', () => {
  it('Esc during a processing session closes the panel FIRST — the interrupt is not armed', () => {
    const handlers: PanelHandlers & { stopProcessingCalls: number } = { pickedSkills: [], openChanges: [], stopProcessingCalls: 0 }
    const composer = document.createElement('div')
    document.body.appendChild(composer)

    function Shell() {
      useAction('chat.stopProcessing', () => { handlers.stopProcessingCalls += 1 }, {
        enabled: () => !hasOpenOverlay(),
      })
      return createElement(I18nextProvider, { i18n },
        createElement(InlineSkillMention, {
          open: true,
          onOpenChange: (open: boolean) => { handlers.openChanges.push(open) },
          skills: SKILLS,
          filter: '',
          position: { x: 40, y: 620 },
          onSelect: () => {},
          composerRef: { current: composer },
          composerWidth: 600,
        } as never),
      )
    }
    render(createElement(ActionRegistryProvider, { children: createElement(Shell) }))
    // The FlatPanel root's role="dialog" is what registers the panel.
    expect(screen.getByTestId('inline-skill-mention').querySelector('[role="dialog"]')).toBeTruthy()
    expect(hasOpenOverlay()).toBe(true)
    fireEvent.keyDown(screen.getByTestId('inline-skill-mention'), { key: 'Escape', code: 'Escape' })
    expect(handlers.openChanges).toEqual([false])
    expect(handlers.stopProcessingCalls).toBe(0)
  })
})
