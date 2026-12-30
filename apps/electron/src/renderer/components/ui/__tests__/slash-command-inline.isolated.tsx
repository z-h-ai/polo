/** POO-402 U4 — the inline `/` panel as the shared flat panel: width follows
 * the composer card (rule 12, clamped to [420, viewport − 16]; the old
 * caret-anchored [440, 480] sizing survives only as the no-card fallback),
 * prompt rows are the SINGLE-LINE flat row (name + grey description clamped
 * inline, hover shows the 「名称 — 描述」 full text), the built-in section
 * grouping/order is untouched, and the footer hint shows only without a
 * filter word. Driven through the REAL useInlineSlashCommand section builder
 * (the same sections the composer feeds the panel). Real i18n (zh-Hans). */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { Fragment, createElement, useRef } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { SlashPromptTemplate } from '../slash-command-menu'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}

// The module graph reaches Vite-only leaves (the other ui suites stub the
// same set) — cut them before the first import of the modules under test.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

setupI18n()
await i18n.changeLanguage('zh-Hans')

const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const slashModule = await import('../slash-command-menu')
type SlashCommandInputElement = import('../slash-command-menu').SlashCommandInputElement

const PROMPTS: SlashPromptTemplate[] = [
  { name: '整理本周周报', description: '把本周会话与文件整理成周报' },
]

interface Handlers {
  commands: string[]
  folders: string[]
  prompts: string[]
  openChanges: boolean[]
}

const rect = () => ({ left: 10, top: 620, right: 210, bottom: 636, width: 200, height: 16, x: 10, y: 620, toJSON: () => ({}) }) as unknown as DOMRect

/** happy-dom viewport helper — setViewport when the detached-window API is
 * there, otherwise pin innerWidth. */
function setViewportWidth(width: number) {
  const w = window as unknown as { happyDOM?: { setViewport?: (v: { width: number; height?: number }) => void } }
  if (typeof w.happyDOM?.setViewport === 'function') {
    w.happyDOM.setViewport({ width, height: 800 })
  } else {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  }
}

function renderPanel(options: { withCard?: boolean; composerWidth?: number; filter?: string } = {}): Handlers {
  const handlers: Handlers = { commands: [], folders: [], prompts: [], openChanges: [] }
  const composer = document.createElement('div')
  document.body.appendChild(composer)

  function Harness() {
    const inputRef = useRef<SlashCommandInputElement>({
      value: '',
      selectionStart: 0,
      getBoundingClientRect: rect,
      getCaretRect: rect,
    })
    const slash = slashModule.useInlineSlashCommand({
      inputRef,
      onSelectCommand: (id) => { handlers.commands.push(id) },
      onSelectFolder: (path) => { handlers.folders.push(path) },
      promptTemplates: PROMPTS,
    })
    return createElement(Fragment, null,
      createElement(slashModule.InlineSlashCommand, {
        open: true,
        onOpenChange: (open: boolean) => { handlers.openChanges.push(open) },
        sections: slash.sections,
        onSelectCommand: (id: string) => { handlers.commands.push(id) },
        onSelectFolder: (path: string) => { handlers.folders.push(path) },
        onSelectPrompt: (name: string) => { handlers.prompts.push(name) },
        filter: options.filter ?? '',
        position: { x: 40, y: 620 },
        composerRef: options.withCard ? { current: composer } : { current: null },
        composerWidth: options.composerWidth,
      }),
    )
  }

  render(
    createElement(I18nextProvider, { i18n }, createElement(Harness)),
  )
  return handlers
}

beforeEach(() => {
  document.body.innerHTML = ''
  setViewportWidth(1024)
})

afterEach(() => {
  cleanup()
  setViewportWidth(1024)
})

function panelEl(): HTMLElement {
  return document.querySelector('[data-inline-menu]') as HTMLElement
}

describe('/ 面板 — POO-402 位置与宽度（规则 12）', () => {
  it('with a composer card the panel follows it: width = card width clamped', () => {
    renderPanel({ withCard: true, composerWidth: 840 })
    expect(panelEl().style.width).toBe('840px')
  })

  it('a narrow card width clamps up to the 420 floor; a wide viewport caps at viewport − 16', () => {
    renderPanel({ withCard: true, composerWidth: 300 })
    expect(panelEl().style.width).toBe('420px')
    cleanup()
    document.body.innerHTML = ''
    setViewportWidth(800)
    renderPanel({ withCard: true, composerWidth: 900 })
    expect(panelEl().style.width).toBe('784px')
  })

  it('NO card rect → the caret-anchored fallback keeps [440, 480] (markup-test path)', () => {
    renderPanel()
    const panel = panelEl()
    expect(panel.style.minWidth).toBe('440px')
    expect(panel.style.maxWidth).toBe('480px')
    // The flat list caps at 440 (position.y 620 leaves more than enough).
    const list = document.querySelector('[data-inline-menu] [role="listbox"]') as HTMLElement
    expect(list.style.maxHeight).toBe('440px')
  })

  it('the panel body is the shared flat panel; the old inline list markup is gone', () => {
    renderPanel({ withCard: true, composerWidth: 600 })
    expect(document.querySelector('[data-inline-menu] [data-flat-panel="true"]')).toBeTruthy()
    expect(panelEl().querySelectorAll('[data-flat-section]').length).toBeGreaterThan(0)
  })
})

describe('/ 面板 — 提示词行单行式（POO-402 替换 POO-397 两行式）', () => {
  it('the prompt row is ONE flat row: icon + name + description, hover title = 「名称 — 描述」', () => {
    renderPanel({ withCard: true, composerWidth: 600 })
    const row = screen.getByTestId('prompt-picker-row')
    expect(row.textContent).toContain('整理本周周报')
    expect(row.textContent).toContain('把本周会话与文件整理成周报')
    expect(row.getAttribute('title')).toBe('整理本周周报 — 把本周会话与文件整理成周报')
  })

  it('keyboard still selects the prompt row and Enter fires onSelectPrompt (behavior unchanged)', () => {
    const handlers = renderPanel({ withCard: true, composerWidth: 600 })
    // Flat order: modes(2 — POO-567 PUI-04 retired the Explore tier) + commands(1) + prompt(1) — ↓×3 lands on the prompt row.
    for (let i = 0; i < 3; i++) fireEvent.keyDown(document, { key: 'ArrowDown' })
    expect((document.querySelector('[data-selected="true"]') as HTMLElement).getAttribute('data-testid')).toBe('prompt-picker-row')
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(handlers.prompts).toEqual(['整理本周周报'])
    expect(handlers.openChanges).toEqual([false])
  })
})

describe('/ 面板 — 内置分组不变', () => {
  it('section headers keep the order 模式 → 命令 → 常用提示词 (folders absent with no recents)', () => {
    renderPanel({ withCard: true, composerWidth: 600 })
    const ids = Array.from(document.querySelectorAll('[data-flat-section]')).map(h => h.getAttribute('data-flat-section'))
    expect(ids).toEqual(['modes', 'commands', 'prompts'])
    const panel = panelEl()
    const text = panel.textContent ?? ''
    const modesHeader = i18n.t('commands.sectionModes') as string
    const commandsHeader = i18n.t('commands.sectionCommands') as string
    const promptsHeader = i18n.t('commands.sectionPrompts') as string
    expect(text).toContain(modesHeader)
    expect(text).toContain(commandsHeader)
    expect(text).toContain(promptsHeader)
    expect(text.indexOf(modesHeader)).toBeLessThan(text.indexOf(commandsHeader))
    expect(text.indexOf(commandsHeader)).toBeLessThan(text.indexOf(promptsHeader))
    // No recent-working-directories section without recents.
    expect(text).not.toContain(i18n.t('commands.recentWorkingDirectories') as string)
    // The built-in rows still render (Compact Context stays in 命令).
    expect(screen.getAllByText(i18n.t('commands.compactContext') as string).length).toBeGreaterThan(0)
  })

  it('the always-on @ hint line is GONE: the flat footer shows only without a filter word', () => {
    renderPanel({ withCard: true, composerWidth: 600 })
    // The new footer is the shared flat-footer — the old hint row is gone.
    expect(screen.getByTestId('flat-footer').textContent).toContain('资料')
    cleanup()
    document.body.innerHTML = ''
    renderPanel({ withCard: true, composerWidth: 600, filter: '整' })
    expect(screen.queryByTestId('flat-footer')).toBeNull()
    expect(screen.getByTestId('prompt-picker-row')).toBeTruthy()
  })
})

// ============================================================================
// POO-619 r2 (P1) — the `/` panel's own Enter/Tab listener must let
// Shift+Enter break a line in the draft, exactly like the @ / # menus and the
// flat panels: no preventDefault, no row pick, panel stays open. Rendered
// through the REAL InlineSlashCommand with the REAL section builder.
// ============================================================================
describe('/ 面板 Shift+Enter 放行（POO-619 r2 P1）', () => {
  it('Shift+Enter neither picks nor preventDefaults; plain Enter still picks', () => {
    const handlers = renderPanel({ withCard: true, composerWidth: 600 })
    expect(document.querySelector('[data-inline-menu]')).toBeTruthy()

    const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
    fireEvent(document, event)
    // The modifier combo was NOT a row pick: nothing selected, nothing closed,
    // and the default (a newline in the draft) was not swallowed.
    expect(handlers.commands).toEqual([])
    expect(handlers.prompts).toEqual([])
    expect(handlers.folders).toEqual([])
    expect(handlers.openChanges).toEqual([])
    expect(event.defaultPrevented).toBe(false)
    expect(document.querySelector('[data-inline-menu]')).toBeTruthy()

    // Sanity: with the same armed listener a PLAIN Enter still picks.
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(handlers.openChanges).toEqual([false])
    expect(handlers.commands.length + handlers.prompts.length + handlers.folders.length).toBeGreaterThan(0)
  })
})
