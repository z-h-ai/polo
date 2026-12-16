/** POO-397 U5 — the inline `/` panel sizing and the two-line prompt row:
 * width clamps to [440, 480], the list grows to ~360, prompt rows render
 * 名称 + 一行描述 (two lines), and the built-in section grouping/order
 * (模式 → 命令 → 常用提示词) is untouched. Driven through the REAL
 * useInlineSlashCommand section builder (the same sections the composer
 * feeds the panel). Real i18n (zh-Hans). */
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

function renderPanel(): Handlers {
  const handlers: Handlers = { commands: [], folders: [], prompts: [], openChanges: [] }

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
        filter: '',
        position: { x: 40, y: 620 },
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
})

afterEach(() => {
  cleanup()
})

function panelEl(): HTMLElement {
  return document.querySelector('[data-inline-menu]') as HTMLElement
}

describe('/ 面板 — POO-397 U5 宽高常量', () => {
  it('width clamps to [440, 480] and the list grows to 360', () => {
    renderPanel()
    const panel = panelEl()
    expect(panel.style.minWidth).toBe('440px')
    expect(panel.style.maxWidth).toBe('480px')
    // The list column is the panel's first child — max-h 360, not the old 260.
    const list = panel.firstElementChild as HTMLElement
    expect(list.className).toContain('max-h-[360px]')
    expect(list.className).not.toContain('max-h-[260px]')
  })
})

describe('/ 面板 — 提示词行两行式', () => {
  it('the prompt row renders name and description as SEPARATE lines (名称 first)', () => {
    renderPanel()
    const panel = panelEl()
    // The prompt row carries the NotebookPen icon and the prompt name.
    const row = (Array.from(panel.querySelectorAll('[data-selected]')) as HTMLElement[])
      .find(el => el.textContent!.includes('整理本周周报'))!
    expect(row).toBeTruthy()
    // Two-line structure: [icon][content[nameLine, descLine]] — name on top,
    // description below, both truncate.
    const content = row.children[1] as HTMLElement
    expect(content.children).toHaveLength(2)
    const nameLine = content.children[0] as HTMLElement
    expect(nameLine.textContent).toBe('整理本周周报')
    expect(nameLine.className).toBe('truncate')
    const descLine = content.children[1] as HTMLElement
    expect(descLine.textContent).toBe('把本周会话与文件整理成周报')
    expect(descLine.className).toBe('truncate text-[13px] leading-[1.4] text-muted-foreground')
  })

  it('keyboard still selects the prompt row and Enter fires onSelectPrompt (behavior unchanged)', () => {
    const handlers = renderPanel()
    // Walk ↓ until the highlighted row is the prompt row.
    for (let i = 0; i < 12; i++) {
      const selectedText = (document.querySelector('[data-selected="true"]') as HTMLElement | null)?.textContent ?? ''
      if (selectedText.includes('整理本周周报')) break
      fireEvent.keyDown(document, { key: 'ArrowDown' })
    }
    expect((document.querySelector('[data-selected="true"]') as HTMLElement).textContent).toContain('整理本周周报')
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(handlers.prompts).toEqual(['整理本周周报'])
    expect(handlers.openChanges).toEqual([false])
  })
})

describe('/ 面板 — 内置分组不变', () => {
  it('section headers keep the order 模式 → 命令 → 常用提示词 (folders absent with no recents)', () => {
    renderPanel()
    const panel = panelEl()
    const text = panel.textContent ?? ''
    const modesHeader = i18n.t('commands.sectionModes') as string
    const commandsHeader = i18n.t('commands.sectionCommands') as string
    const promptsHeader = i18n.t('commands.sectionPrompts') as string
    expect(text).toContain(modesHeader)
    expect(text).toContain(commandsHeader)
    expect(text).toContain(promptsHeader)
    expect(text.indexOf(modesHeader)).toBeGreaterThan(-1)
    expect(text.indexOf(modesHeader)).toBeLessThan(text.indexOf(commandsHeader))
    expect(text.indexOf(commandsHeader)).toBeLessThan(text.indexOf(promptsHeader))
    // No recent-working-directories section without recents.
    expect(text).not.toContain(i18n.t('commands.recentWorkingDirectories') as string)
    // The built-in rows still render (Compact Context stays in 命令).
    expect(screen.getAllByText(i18n.t('commands.compactContext') as string).length).toBeGreaterThan(0)
  })
})
