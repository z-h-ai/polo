/** POO-402 U4 — the `/` panel's skills group: group order (模式 → 命令 →
 * 常用提示词 → 最近工作目录 → 技能), an empty `/` listing ALL skills, name /
 * pinyin-initial screening, the rule-16 insertion (`/filter` →
 * `[skill:slug] ` through the SHARED insertMentionText path, the prompt path
 * untouched), the panel's `slash-skill-row` rendering, and the footer hint
 * collapsing with a filter word. Driven through the REAL
 * useInlineSlashCommand hook + InlineSlashCommand panel. Real i18n
 * (zh-Hans). */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { Fragment, act, createElement, useRef } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}

// The module graph reaches Vite-only leaves (the other ui suites stub the
// same set) — cut them before the first import of the modules under test.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

setupI18n()
await i18n.changeLanguage('zh-Hans')

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const slashModule = await import('../slash-command-menu')
type SlashCommandInputElement = import('../slash-command-menu').SlashCommandInputElement
type UseInlineSlashCommandReturn = import('../slash-command-menu').UseInlineSlashCommandReturn

function skill(slug: string, name: string, source: 'project' | 'space' = 'project'): ProjectCallableSkill {
  return { slug, name, description: `${name} 的描述`, icon: null, source, skillId: null, spaceName: null }
}

/** 发布检查清单 → initials f-b-j-c…, so `fbjc` (and any prefix) screens it. */
const FBJC: ProjectCallableSkill = { slug: 'fbjc-slug', name: '发布检查清单', description: '上线前的检查项核对', icon: null, source: 'project', skillId: null, spaceName: null }
const TEN_SKILLS: ProjectCallableSkill[] = [
  FBJC,
  skill('space-one', '空间巡检', 'space'),
  ...Array.from({ length: 8 }, (_, i) => skill(`s${i + 3}`, `技能 ${i + 3}`)),
]

const PROMPTS = [
  { name: '整理本周周报', description: '把本周会话与文件整理成周报' },
]
const RECENT_FOLDERS = ['/home/u/proj-a', '/home/u/proj-b']
const rect = () => ({ left: 10, top: 620, right: 210, bottom: 636, width: 200, height: 16, x: 10, y: 620, toJSON: () => ({}) }) as unknown as DOMRect

interface Handlers {
  commands: string[]
  folders: string[]
  prompts: string[]
  skills: string[]
  openChanges: boolean[]
}

interface PanelHandle {
  handlers: Handlers
  inputRef: { current: SlashCommandInputElement }
  slashRef: { current: UseInlineSlashCommandReturn | null }
}

/** Renders the REAL hook + panel; the hook handle is stashed on `slashRef`
 * so tests can drive handleInputChange / handleSelectSkill directly. */
function renderPanel(options: { skills?: ProjectCallableSkill[]; filter?: string; initialValue?: string } = {}): PanelHandle {
  const handlers: Handlers = { commands: [], folders: [], prompts: [], skills: [], openChanges: [] }
  const composer = document.createElement('div')
  document.body.appendChild(composer)
  const initialValue = options.initialValue ?? ''
  const inputRef: { current: SlashCommandInputElement } = {
    current: { value: initialValue, selectionStart: initialValue.length, getBoundingClientRect: rect, getCaretRect: rect },
  }
  const slashRef: { current: UseInlineSlashCommandReturn | null } = { current: null }

  function Harness() {
    const input = useRef(inputRef.current)
    const slash = slashModule.useInlineSlashCommand({
      inputRef: input,
      onSelectCommand: (id) => { handlers.commands.push(id) },
      onSelectFolder: (path) => { handlers.folders.push(path) },
      promptTemplates: PROMPTS,
      recentFolders: RECENT_FOLDERS,
      homeDir: '/home/u',
      skills: options.skills,
    })
    slashRef.current = slash
    return createElement(Fragment, null,
      createElement(slashModule.InlineSlashCommand, {
        open: true,
        onOpenChange: (open: boolean) => { handlers.openChanges.push(open) },
        sections: slash.sections,
        onSelectCommand: (id: string) => { handlers.commands.push(id) },
        onSelectFolder: (path: string) => { handlers.folders.push(path) },
        onSelectPrompt: (name: string) => { handlers.prompts.push(name) },
        onSelectSkill: (skill: ProjectCallableSkill) => { handlers.skills.push(skill.slug) },
        filter: options.filter ?? '',
        position: { x: 40, y: 620 },
        composerRef: { current: composer },
        composerWidth: 600,
      }),
    )
  }

  render(createElement(I18nextProvider, { i18n }, createElement(Harness)))
  return { handlers, inputRef, slashRef }
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  cleanup()
})

describe('/ 面板技能组 — 分组与渲染', () => {
  it('sections render in rule-15 order: 模式 → 命令 → 常用提示词 → 最近工作目录 → 技能', () => {
    renderPanel({ skills: TEN_SKILLS })
    const ids = Array.from(document.querySelectorAll('[data-flat-section]')).map(h => h.getAttribute('data-flat-section'))
    expect(ids).toEqual(['modes', 'commands', 'prompts', 'folders', 'skills'])
    // The skills header uses the shared 技能 label.
    const skillsHeader = document.querySelector('[data-flat-section="skills"]')!
    expect(skillsHeader.textContent).toBe(i18n.t('chat.plusMenu.skills'))
    // Folders keep the shortened-path single line.
    expect(document.body.textContent).toContain('proj-a')
  })

  it('an empty `/` lists ALL 10 skills — no cap, no 「还有 N」 row', () => {
    renderPanel({ skills: TEN_SKILLS })
    expect(screen.getAllByTestId('slash-skill-row')).toHaveLength(10)
    expect(document.body.textContent).not.toContain('还有')
  })

  it('skill rows carry name + description + 「名称 — 描述」 title, and a space skill shows the 空间 tag', () => {
    renderPanel({ skills: TEN_SKILLS })
    const fbjc = (screen.getAllByTestId('slash-skill-row') as HTMLElement[])
      .find(row => row.textContent!.includes('发布检查清单'))!
    expect(fbjc.getAttribute('title')).toBe('发布检查清单 — 上线前的检查项核对')
    expect(screen.getByTestId('skill-picker-space-tag')).toBeTruthy()
  })

  it('no skills prop → no skills group (非项目输入面 unchanged)', () => {
    renderPanel()
    expect(screen.queryByTestId('slash-skill-row')).toBeNull()
    const ids = Array.from(document.querySelectorAll('[data-flat-section]')).map(h => h.getAttribute('data-flat-section'))
    expect(ids).toEqual(['modes', 'commands', 'prompts', 'folders'])
  })
})

describe('/ 面板技能组 — 筛选', () => {
  it('`/发布检查清单` (verbatim name) screens down to the one skill', () => {
    renderPanel({ skills: TEN_SKILLS, filter: '发布检查清单' })
    const rows = screen.getAllByTestId('slash-skill-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.getAttribute('title')).toContain('发布检查清单')
  })

  // POO-414 lazy-matcher semantics: `fbjc` has no substring hit — the row
  // appears once the lazy pinyin module lands and the panel's own preload
  // bump recomputes the filter.
  it('`/fbjc` (pinyin initials prefix) screens to the same skill', async () => {
    renderPanel({ skills: TEN_SKILLS, filter: 'fbjc' })
    await waitFor(() => expect(screen.getAllByTestId('slash-skill-row')).toHaveLength(1))
    const rows = screen.getAllByTestId('slash-skill-row')
    expect(rows[0]!.getAttribute('title')).toContain('发布检查清单')
    // A filter word collapses the footer hint (rule 17)…
    expect(screen.queryByTestId('flat-footer')).toBeNull()
  })

  it('no filter word keeps the footer hint (rule 17)', () => {
    renderPanel({ skills: TEN_SKILLS })
    expect(screen.getByTestId('flat-footer')).toBeTruthy()
  })
})

describe('/ 面板技能组 — 选中（规则 16）', () => {
  // POO-414 lazy-matcher semantics: while pinyin-pro is still loading the
  // pinyin-only `/fbjc` screens to zero rows and the hook closes the panel;
  // the landing re-evaluation must open it (isOpen) before the pick. If the
  // module is already in (earlier mounts preloaded it), this passes sync-fast.
  it('handleSelectSkill replaces `/筛选词` with `[skill:slug] ` and keeps the text before the trigger', async () => {
    const { slashRef } = renderPanel({ skills: TEN_SKILLS, initialValue: '帮我看一下 /fbjc' })
    const value = '帮我看一下 /fbjc'
    act(() => { slashRef.current!.handleInputChange(value, value.length) })
    await waitFor(() => expect(slashRef.current!.isOpen).toBe(true))
    let result!: { value: string; cursorPosition: number }
    act(() => { result = slashRef.current!.handleSelectSkill(FBJC) })
    expect(result.value).toBe('帮我看一下 [skill:fbjc-slug] ')
    expect(result.cursorPosition).toBe('帮我看一下 [skill:fbjc-slug] '.length)
  })

  it('with NO active trigger handleSelectSkill changes nothing (原样返回)', () => {
    const value = '帮我看一下 /fbjc'
    // Caret parked BEFORE the `/` — no open trigger, nothing to strip.
    const { slashRef } = renderPanel({ skills: TEN_SKILLS, initialValue: value })
    act(() => { slashRef.current!.handleInputChange(value, '帮我看一下'.length) })
    const result = slashRef.current!.handleSelectSkill(FBJC)
    expect(result.value).toBe(value)
    expect(result.cursorPosition).toBe('帮我看一下'.length)
  })

  it('clicking a slash-skill-row routes through onSelectSkill and closes the panel', () => {
    const { handlers } = renderPanel({ skills: TEN_SKILLS })
    fireEvent.click(screen.getAllByTestId('slash-skill-row')[0]!)
    expect(handlers.skills).toHaveLength(1)
    expect(handlers.openChanges).toEqual([false])
  })

  it('keyboard still picks a skill row: walk onto it and Enter routes through onSelectSkill', async () => {
    const { handlers } = renderPanel({ skills: TEN_SKILLS, filter: 'fbjc' })
    // The filtered list has exactly one row — the highlight starts there.
    // (Lazy matcher: the row appears once the pinyin module lands.)
    await waitFor(() => expect(screen.getAllByTestId('slash-skill-row')).toHaveLength(1))
    expect((document.querySelector('[data-selected="true"]') as HTMLElement).getAttribute('data-testid')).toBe('slash-skill-row')
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(handlers.skills).toEqual(['fbjc-slug'])
    expect(handlers.openChanges).toEqual([false])
  })

  it('the prompt path is UNTOUCHED: Enter on a prompt row fires onSelectPrompt', () => {
    const { handlers } = renderPanel({ skills: TEN_SKILLS })
    // Flat order: modes(2, POO-565) + commands(1) + prompt(1) — ↓×3 lands on the prompt row.
    for (let i = 0; i < 3; i++) fireEvent.keyDown(document, { key: 'ArrowDown' })
    expect((document.querySelector('[data-selected="true"]') as HTMLElement).getAttribute('data-testid')).toBe('prompt-picker-row')
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(handlers.prompts).toEqual(['整理本周周报'])
    expect(handlers.openChanges).toEqual([false])
  })

  it('handleSelectPrompt still strips the typed `/filter` token from the body', () => {
    const { slashRef } = renderPanel({ skills: TEN_SKILLS, initialValue: '帮我看一下 /fbjc' })
    const value = '帮我看一下 /fbjc'
    act(() => { slashRef.current!.handleInputChange(value, value.length) })
    expect(slashRef.current!.handleSelectPrompt('整理本周周报')).toBe('帮我看一下')
  })
})
