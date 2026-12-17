/** POO-402 U2 — the 「+」 flat panel and the compact drawer, rendered
 * directly. Proven here: the three groups in rule-02 order with their
 * headers, ALL skills listed (no cap / no 「还有 N」 row), empty groups
 * reduced to their tail row, the disabled tail row when the host callback is
 * missing, the load-failed retry face, the cross-section keyboard walk with
 * wrap-around, Enter / Tab / Space picks, Esc closes through onOpenChange,
 * IME-composing keys never pick, outside-mousedown closes, and the drawer's
 * single view carrying the same rows. Real i18n (zh-Hans). Behavior only —
 * no class-string assertions. */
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

// The module graph reaches Vite-only leaves — cut them before the first
// import (same set the FreeFormInput harnesses stub).
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

setupI18n()
await i18n.changeLanguage('zh-Hans')

const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const plus = await import('../../app-shell/input/composer-plus-menu')

function skill(slug: string, source: 'project' | 'space' | 'system' = 'project'): ProjectCallableSkill {
  return { slug, name: `技能 ${slug}`, description: `${slug} 的描述`, icon: null, source, skillId: null, spaceName: null }
}

const SKILLS = Array.from({ length: 10 }, (_, i) => skill(`s${i + 1}`))
const PROMPTS = [
  { id: 'p-1', name: '整理本周周报', description: '把本周会话整理成周报' },
  { id: 'p-2', name: '发布检查清单', description: '上线前的检查项核对' },
]

interface Handlers {
  openChanges: boolean[]
  uploads: number
  mentionFiles: number
  pickedSkills: string[]
  pickedPrompts: string[]
  createSkillCalls: number
  createPromptCalls: number
  skillRetries: number
  promptRetries: number
}

function renderPlusPanel(overrides: Record<string, unknown> = {}) {
  const handlers: Handlers = {
    openChanges: [], uploads: 0, mentionFiles: 0, pickedSkills: [], pickedPrompts: [],
    createSkillCalls: 0, createPromptCalls: 0, skillRetries: 0, promptRetries: 0,
  }
  const anchor = document.createElement('button')
  document.body.appendChild(anchor)
  const composer = document.createElement('div')
  document.body.appendChild(composer)
  const props = {
    open: true,
    onOpenChange: (open: boolean) => { handlers.openChanges.push(open) },
    anchorRef: { current: anchor },
    composerRef: { current: composer },
    composerWidth: 600,
    onUpload: () => { handlers.uploads += 1 },
    onMentionFile: () => { handlers.mentionFiles += 1 },
    skills: SKILLS,
    onSkillsRetry: () => { handlers.skillRetries += 1 },
    onCreateSkill: () => { handlers.createSkillCalls += 1 },
    onPickSkill: (s: ProjectCallableSkill) => { handlers.pickedSkills.push(s.slug) },
    promptTemplates: PROMPTS,
    onPickPrompt: (template: { name: string }) => { handlers.pickedPrompts.push(template.name) },
    onCreatePrompt: () => { handlers.createPromptCalls += 1 },
    onPromptsRetry: () => { handlers.promptRetries += 1 },
    ...overrides,
  }
  const view = render(
    createElement(I18nextProvider, { i18n }, createElement(plus.ComposerPlusMenu, props as never)),
  )
  return { handlers, view }
}

/** The panel's single keyboard-highlighted row. */
function selectedRow(): HTMLElement {
  return document.querySelector('[data-testid="composer-plus-panel"] [data-selected="true"]') as HTMLElement
}

function keyDown(key: string, modifiers: Record<string, unknown> = {}) {
  fireEvent.keyDown(document, { key, ...modifiers })
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  cleanup()
})

describe('「+」扁平面板 — 分组与行', () => {
  it('the three groups render in rule-02 order with their headers', () => {
    renderPlusPanel()
    const headers = Array.from(document.querySelectorAll('[data-flat-section]'))
    expect(headers.map(h => h.getAttribute('data-flat-section'))).toEqual(['add', 'skills', 'prompts'])
    expect(headers[0]!.textContent).toBe('添加')
    expect(headers[1]!.textContent).toBe('技能')
    expect(headers[2]!.textContent).toBe('常用提示词')
    expect(screen.getByTestId('composer-plus-upload').textContent).toContain('上传文件')
    expect(screen.getByTestId('composer-plus-mention-file').textContent).toContain('引用项目文件')
    expect(screen.getByTestId('flat-footer')).toBeTruthy()
  })

  it('ALL 10 skills render — no per-group cap, no 「还有 N」 row', () => {
    renderPlusPanel()
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(10)
    expect(screen.getByTestId('composer-plus-panel').textContent).not.toContain('还有')
  })

  it('a space skill carries the 空间 inline tag (skillSourceTagKey)', () => {
    renderPlusPanel({ skills: [skill('space-one', 'space')] })
    expect(screen.getByTestId('skill-picker-space-tag').textContent).toBe('空间')
  })

  // POO-403 U4: the bundled system skill rides the same tag channel — the
  // shared FlatRow renders 「系统」 wherever a source:'system' entry lands.
  it('a system skill carries the 系统 inline tag (POO-403 U4)', () => {
    renderPlusPanel({ skills: [skill('polo-skill-creator', 'system')] })
    expect(screen.getByTestId('skill-picker-space-tag').textContent).toBe('系统')
  })

  it('empty groups keep their headers and show ONLY the tail row', () => {
    renderPlusPanel({ skills: [], promptTemplates: [] })
    expect(screen.queryAllByTestId('skill-picker-row')).toHaveLength(0)
    expect(screen.getByTestId('skill-picker-add')).toBeTruthy()
    expect(screen.queryAllByTestId('prompt-picker-row')).toHaveLength(0)
    expect(screen.getByTestId('prompt-picker-create')).toBeTruthy()
    // 空组保留组标题（规则 05）。
    expect(document.querySelectorAll('[data-flat-section]')).toHaveLength(3)
  })

  it('no prompts directory (undefined) → the 常用提示词 group stays hidden entirely', () => {
    renderPlusPanel({ promptTemplates: undefined })
    const sections = Array.from(document.querySelectorAll('[data-flat-section]')).map(h => h.getAttribute('data-flat-section'))
    expect(sections).toEqual(['add', 'skills'])
    expect(screen.queryByTestId('prompt-picker-create')).toBeNull()
  })
})

describe('「+」扁平面板 — 尾行与降级面', () => {
  it('missing host callbacks disable the tail rows (aria-disabled, click inert)', () => {
    const { handlers } = renderPlusPanel({ onCreateSkill: undefined, onCreatePrompt: undefined })
    const addRow = screen.getByTestId('skill-picker-add')
    expect(addRow.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(addRow)
    expect(handlers.createSkillCalls).toBe(0)
    expect(handlers.openChanges).toEqual([])
    const createRow = screen.getByTestId('prompt-picker-create')
    expect(createRow.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(createRow)
    expect(handlers.createPromptCalls).toBe(0)
    expect(handlers.openChanges).toEqual([])
  })

  it('the tail rows call through and close the panel when callbacks exist', () => {
    const { handlers } = renderPlusPanel()
    fireEvent.click(screen.getByTestId('skill-picker-add'))
    expect(handlers.createSkillCalls).toBe(1)
    expect(handlers.openChanges).toEqual([false])
  })

  it('a FAILED skills load shows the 暂不可用 + 重试 row and retry calls back', () => {
    const { handlers } = renderPlusPanel({ skillsLoadFailed: true, skills: [] })
    const failed = screen.getByTestId('skill-picker-load-failed')
    expect(failed.textContent).toContain('重试')
    failed.querySelector('button')!.click()
    expect(handlers.skillRetries).toBe(1)
  })

  it('M1: a FAILED skills load with a still-valid list keeps the old rows selectable (失败行置顶)', () => {
    const { handlers } = renderPlusPanel({ skillsLoadFailed: true })
    // 失败行置顶，但旧目录没有被整组隐藏。
    expect(screen.getByTestId('skill-picker-load-failed')).toBeTruthy()
    const rows = screen.getAllByTestId('skill-picker-row')
    expect(rows).toHaveLength(10)
    // 失败行不占键盘序号：高亮仍在第一行（上传文件）。
    expect(selectedRow().getAttribute('data-testid')).toBe('composer-plus-upload')
    // 旧列表的技能行继续可选。
    fireEvent.click(rows[0]!)
    expect(handlers.pickedSkills).toEqual(['s1'])
    expect(handlers.openChanges).toEqual([false])
  })

  it('M1: a FAILED prompts load keeps the old prompt rows selectable under its status row', () => {
    const { handlers } = renderPlusPanel({ promptsLoadFailed: true })
    expect(screen.getByTestId('prompt-picker-load-failed')).toBeTruthy()
    expect(screen.getAllByTestId('prompt-picker-row')).toHaveLength(2)
    fireEvent.click(screen.getAllByTestId('prompt-picker-row')[0]!)
    expect(handlers.pickedPrompts).toEqual(['整理本周周报'])
    expect(handlers.openChanges).toEqual([false])
  })

  it('a FAILED prompts load shows its retry row wired to onPromptsRetry', () => {
    const { handlers } = renderPlusPanel({ promptsLoadFailed: true, promptTemplates: [] })
    const failed = screen.getByTestId('prompt-picker-load-failed')
    expect(failed.textContent).toContain('暂不可用')
    failed.querySelector('button')!.click()
    expect(handlers.promptRetries).toBe(1)
  })

  it('a first prompts load in flight shows 加载中', () => {
    renderPlusPanel({ promptsLoading: true, promptTemplates: [] })
    expect(screen.getByTestId('prompt-picker-loading').textContent).toContain('加载中')
  })
})

describe('「+」扁平面板 — 键盘（规则 08）', () => {
  it('↑↓ walk ACROSS sections in flat order and wrap at both ends', () => {
    renderPlusPanel({ skills: SKILLS.slice(0, 2) })
    // Selectable flat order: upload, mention-file, skill×2, skills-add,
    // prompt×2, prompts-create (8 rows).
    const expected = ['composer-plus-upload', 'composer-plus-mention-file', 'skill-picker-row', 'skill-picker-row', 'skill-picker-add', 'prompt-picker-row', 'prompt-picker-row', 'prompt-picker-create']
    expect(document.querySelectorAll('[data-testid="composer-plus-panel"] [role="option"]')).toHaveLength(8)
    for (let i = 0; i < 7; i++) {
      keyDown('ArrowDown')
      expect(selectedRow().getAttribute('data-testid')).toBe(expected[i + 1])
    }
    // 首尾循环：再 ↓ 回到第一行。
    keyDown('ArrowDown')
    expect(selectedRow().getAttribute('data-testid')).toBe('composer-plus-upload')
    // ↑ 从第一行绕到最后一行。
    keyDown('ArrowUp')
    expect(selectedRow().getAttribute('data-testid')).toBe('prompt-picker-create')
  })

  it('Enter picks the highlighted row (upload at index 0) and closes the panel', () => {
    const { handlers } = renderPlusPanel()
    keyDown('Enter')
    expect(handlers.uploads).toBe(1)
    expect(handlers.openChanges).toEqual([false])
  })

  it('Tab picks too: ↓↓↓ then Tab inserts the highlighted skill', () => {
    const { handlers } = renderPlusPanel({ skills: SKILLS.slice(0, 4), promptTemplates: undefined })
    keyDown('ArrowDown')
    keyDown('ArrowDown')
    keyDown('ArrowDown')
    expect(selectedRow().getAttribute('data-testid')).toBe('skill-picker-row')
    keyDown('Tab')
    expect(handlers.pickedSkills).toEqual(['s2'])
    expect(handlers.openChanges).toEqual([false])
  })

  it('Space picks too: walk onto a prompt row and Space picks THAT prompt', () => {
    const { handlers } = renderPlusPanel({ skills: SKILLS.slice(0, 2) })
    keyDown('ArrowDown')
    keyDown('ArrowDown')
    keyDown('ArrowDown')
    keyDown('ArrowDown')
    keyDown('ArrowDown')
    expect(selectedRow().getAttribute('data-testid')).toBe('prompt-picker-row')
    keyDown(' ')
    expect(handlers.pickedPrompts).toEqual(['整理本周周报'])
  })

  it('Escape closes through onOpenChange(false)', () => {
    const { handlers } = renderPlusPanel()
    keyDown('Escape')
    expect(handlers.openChanges).toEqual([false])
  })

  it('an IME-composing Enter does NOT pick (isComposing guard)', () => {
    const { handlers } = renderPlusPanel()
    keyDown('Enter', { isComposing: true })
    expect(handlers.uploads).toBe(0)
    expect(handlers.openChanges).toEqual([])
  })

  it('L4: modified select keys (⌘/Ctrl/Alt + Enter/Tab/Space) do NOT pick', () => {
    const { handlers } = renderPlusPanel()
    for (const meta of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
      keyDown('Enter', meta)
      keyDown('Tab', meta)
      keyDown(' ', meta)
    }
    expect(handlers.uploads).toBe(0)
    expect(handlers.openChanges).toEqual([])
    // 修饰键组合属于系统/应用层（⌘Enter 提交等），面板不吞。
    expect(selectedRow().getAttribute('data-testid')).toBe('composer-plus-upload')
    // 普通键仍选中。
    keyDown('Enter')
    expect(handlers.uploads).toBe(1)
    expect(handlers.openChanges).toEqual([false])
  })
})

describe('「+」扁平面板 — 关闭', () => {
  it('a mousedown OUTSIDE the panel and the anchor closes the panel', () => {
    const { handlers } = renderPlusPanel()
    fireEvent.mouseDown(document.body)
    expect(handlers.openChanges).toEqual([false])
  })

  it('a mousedown INSIDE the panel keeps it open', () => {
    const { handlers } = renderPlusPanel()
    fireEvent.mouseDown(screen.getByTestId('composer-plus-upload'))
    expect(handlers.openChanges).toEqual([])
  })

  it('clicking a row runs with the real pointer sequence (mousedown is swallowed)', () => {
    const { handlers } = renderPlusPanel({ skills: SKILLS.slice(0, 2) })
    const row = screen.getAllByTestId('skill-picker-row')[0]!
    fireEvent.mouseDown(row)
    fireEvent.click(row)
    expect(handlers.pickedSkills).toEqual(['s1'])
    expect(handlers.openChanges).toEqual([false])
  })
})

// ============================================================================
// POO-402 U2 — the compact drawer: ONE view with the same sections, no
// drill-down, no back key (rule 18).
// ============================================================================

function renderPlusDrawer(overrides: Record<string, unknown> = {}) {
  const handlers = { openChanges: [] as boolean[], pickedSkills: [] as string[], pickedPrompts: [] as string[] }
  const props = {
    open: true,
    onOpenChange: (open: boolean) => { handlers.openChanges.push(open) },
    onUpload: () => {},
    onMentionFile: () => {},
    skills: SKILLS.slice(0, 2),
    onCreateSkill: () => {},
    onPickSkill: (s: ProjectCallableSkill) => { handlers.pickedSkills.push(s.slug) },
    promptTemplates: PROMPTS,
    onPickPrompt: (template: { name: string }) => { handlers.pickedPrompts.push(template.name) },
    onCreatePrompt: () => {},
    ...overrides,
  }
  render(
    createElement(I18nextProvider, { i18n }, createElement(plus.ComposerPlusDrawer, props as never)),
  )
  return handlers
}

describe('紧凑抽屉 — 单视图同一分组列表（规则 18）', () => {
  it('one view carries the add rows, the skill rows AND the prompt rows', () => {
    renderPlusDrawer()
    expect(screen.getByTestId('composer-plus-upload').textContent).toContain('上传文件')
    expect(screen.getByTestId('composer-plus-mention-file').textContent).toContain('引用项目文件')
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(2)
    expect(screen.getAllByTestId('prompt-picker-row')).toHaveLength(2)
    expect(screen.getByTestId('skill-picker-add')).toBeTruthy()
    expect(screen.getByTestId('prompt-picker-create')).toBeTruthy()
    expect(screen.getByTestId('flat-footer')).toBeTruthy()
  })

  it('there is NO drill-down: no back key and no menu/skills/prompts views', () => {
    renderPlusDrawer()
    expect(screen.queryByTestId('composer-plus-drawer-back')).toBeNull()
    expect(screen.queryByTestId('composer-plus-drawer-skills')).toBeNull()
    expect(screen.queryByTestId('composer-plus-drawer-prompts')).toBeNull()
    expect(screen.queryByTestId('skill-picker-search')).toBeNull()
    expect(screen.queryByTestId('prompt-picker-search')).toBeNull()
  })

  it('picking a skill row inside the drawer picks and closes', () => {
    const handlers = renderPlusDrawer()
    fireEvent.click(screen.getAllByTestId('skill-picker-row')[0]!)
    expect(handlers.pickedSkills).toEqual(['s1'])
    expect(handlers.openChanges).toEqual([false])
  })

  it('picking a prompt row inside the drawer picks too', () => {
    const handlers = renderPlusDrawer()
    fireEvent.click(screen.getAllByTestId('prompt-picker-row')[1]!)
    expect(handlers.pickedPrompts).toEqual(['发布检查清单'])
    expect(handlers.openChanges).toEqual([false])
  })

  it('M2: the drawer list height follows the viewport (not the 440 float cap)', async () => {
    renderPlusDrawer()
    const flat = await import('../../ui/flat-panel')
    const list = document.querySelector('[data-slot="drawer-content"] [role="listbox"]') as HTMLElement
    expect(list).toBeTruthy()
    expect(list.style.maxHeight).toBe(`${flat.flatDrawerListMaxHeight(window.innerHeight)}px`)
  })
})

// ============================================================================
// H1 (POO-402 R2) — the panel registers as an OVERLAY via its root
// role="dialog". With the REAL ActionRegistryProvider mounted and handlers
// wired like AppShell's (nav.nextZone enabled = no [role="dialog"]; Esc
// interrupt enabled = !hasOpenOverlay()), Tab is no longer captured at the
// window capture phase — it reaches the panel's own rule-08 router and PICKS
// — and Esc during a processing session closes the panel FIRST.
// ============================================================================

const { ActionRegistryProvider, useAction } = await import('@/actions')
const { hasOpenOverlay } = await import('@/lib/overlay-detection')

describe('「+」面板 × ActionRegistry — Tab 不被劫持、Esc 先关面板', () => {
  /** Real registry + AppShell-shaped gates around the real panel. */
  function mountPanelWithRegistry(open: boolean) {
    const handlers = {
      openChanges: [] as boolean[],
      uploads: 0,
      nextZoneCalls: 0,
      stopProcessingCalls: 0,
    }
    const anchor = document.createElement('button')
    document.body.appendChild(anchor)
    const composer = document.createElement('div')
    document.body.appendChild(composer)
    const sessionProcessing = { current: true }

    function Shell() {
      // Mirrors AppShell.tsx's registrations: nav.nextZone's enabled queries
      // [role="dialog"], the Esc interrupt's enabled goes hasOpenOverlay().
      useAction('nav.nextZone', () => { handlers.nextZoneCalls += 1 }, {
        enabled: () => !document.querySelector('[role="dialog"]'),
      })
      useAction('chat.stopProcessing', () => { handlers.stopProcessingCalls += 1 }, {
        enabled: () => !hasOpenOverlay() && sessionProcessing.current,
      })
      return createElement(I18nextProvider, { i18n }, createElement(plus.ComposerPlusMenu, {
        open,
        onOpenChange: (next: boolean) => { handlers.openChanges.push(next) },
        anchorRef: { current: anchor },
        composerRef: { current: composer },
        composerWidth: 600,
        onUpload: () => { handlers.uploads += 1 },
        onMentionFile: () => {},
        skills: SKILLS.slice(0, 2),
        onPickSkill: () => {},
        promptTemplates: PROMPTS,
        onPickPrompt: () => {},
      } as never))
    }
    render(createElement(ActionRegistryProvider, { children: createElement(Shell) }))
    return handlers
  }

  it('Tab with the panel open PICKS the highlighted row instead of jumping zones', () => {
    const handlers = mountPanelWithRegistry(true)
    const panel = screen.getByTestId('composer-plus-panel')
    // The panel holds focus after open (composer-plus-menu focuses its root).
    panel.focus()
    expect(document.activeElement).toBe(panel)
    // `code` is load-bearing: the registry matches `tab` via e.code.
    fireEvent.keyDown(panel, { key: 'Tab', code: 'Tab' })
    // 规则 08：Tab 选中——第一行（上传文件）被执行并关面板，zone 没有切换。
    expect(handlers.uploads).toBe(1)
    expect(handlers.openChanges).toEqual([false])
    expect(handlers.nextZoneCalls).toBe(0)
  })

  it('Esc during a processing session closes the panel FIRST (no interrupt double-press)', () => {
    const handlers = mountPanelWithRegistry(true)
    fireEvent.keyDown(screen.getByTestId('composer-plus-panel'), { key: 'Escape', code: 'Escape' })
    expect(handlers.openChanges).toEqual([false])
    expect(handlers.stopProcessingCalls).toBe(0)
    // The panel IS the overlay that stood the interrupt down.
    expect(hasOpenOverlay()).toBe(true)
  })

  it('with the panel closed the same wiring hands Tab back to nav.nextZone', () => {
    const handlers = mountPanelWithRegistry(false)
    expect(screen.queryByTestId('composer-plus-panel')).toBeNull()
    fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab' })
    expect(handlers.nextZoneCalls).toBe(1)
    expect(handlers.openChanges).toEqual([])
  })
})
