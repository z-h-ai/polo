// POO-481 U7 — the todo tool's fourth state in the turn card: a step marked
// awaiting_confirmation renders the accent question-mark icon plus the small
// turnCard.todoAwaitingConfirmation label, without disturbing the pending /
// in_progress / completed rows (completed keeps its strikethrough). The
// list renders on the REAL TodoList export; i18n is the real shared instance
// so the zh copy is asserted verbatim (plan §10).
// Harness family: UsedSkillsRow.isolated.tsx / TurnCard.stream-markdown-
// preview.isolated.ts (markdown, motion and pdf.js mocked at their
// boundaries). Run per-file:
//   bun test ./packages/ui/src/components/chat/__tests__/TurnCard.todo-awaiting.isolated.tsx
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

const MOTION_ONLY_PROPS = ['initial', 'animate', 'exit', 'transition', 'variants', 'whileHover', 'whileTap', 'whileFocus', 'whileDrag', 'whileInView', 'layout', 'layoutId']
const stripMotionProps = (props: Record<string, unknown>) => {
  const rest = { ...props }
  for (const key of MOTION_ONLY_PROPS) delete rest[key]
  return rest
}
const passthrough =
  (tag: 'div' | 'span') =>
  ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement(tag, { ...stripMotionProps(rest) }, children)

// The list itself renders no markdown, but TurnCard's module graph pulls the
// heavy chains — stub them at their boundaries (same shapes as the
// stream-markdown-preview recipe).
mock.module('../../markdown/index.ts', () => ({
  Markdown: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  ShallowMemoMarkdown: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  StreamingMarkdown: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  CollapsibleMarkdownProvider: ({ children }: { children?: ReactNode }) => children,
}))
mock.module('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) => children,
  motion: { div: passthrough('div'), span: passthrough('span') },
  easeIn: (t: number) => t,
  easeOut: (t: number) => t,
  easeInOut: (t: number) => t,
  animate: () => ({ stop: () => {} }),
}))
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))

const { render, cleanup } = await import('@testing-library/react')
const { TodoList } = await import('../TurnCard')

const TODOS = [
  { content: '拉起开发环境', status: 'completed' as const },
  { content: '确认数据库字段', status: 'awaiting_confirmation' as const },
  { content: '写患者建档页', status: 'in_progress' as const, activeForm: '正在写患者建档页…' },
  { content: '跑回归', status: 'pending' as const },
]

function renderList(todos: typeof TODOS = TODOS) {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(TodoList, { todos }),
  )
}

afterEach(() => {
  cleanup()
  i18n.changeLanguage('en')
})

describe('TodoList awaiting_confirmation row (POO-481 U7)', () => {
  it('renders the header and one row per todo', () => {
    i18n.changeLanguage('zh-Hans')
    const { container } = render(renderList())
    expect(container.textContent).toContain('待办清单')
    for (const todo of TODOS) {
      expect(container.textContent).toContain(todo.content)
    }
  })

  it('the awaiting row carries the small 等你确认 label, exactly once', () => {
    i18n.changeLanguage('zh-Hans')
    const { container } = render(renderList())
    const matches = Array.from(container.querySelectorAll('span')).filter(el => el.textContent === '等你确认')
    expect(matches).toHaveLength(1)
    // The label is accent-tinted (the strip's awaiting family) — accent
    // stays a point decoration, never the row's base color.
    expect(matches[0]!.className).toContain('text-accent')
  })

  it('the awaiting row shows the accent question-mark icon; other rows do not', () => {
    i18n.changeLanguage('zh-Hans')
    const { container } = render(renderList())
    // Exactly one lucide circle-help icon (its distinctive arc path) — the
    // awaiting row's marker, next to the label and the content.
    const helpPath = 'M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3'
    const helpIcons = Array.from(container.querySelectorAll('svg')).filter(el => (el as SVGElement).innerHTML.includes(helpPath))
    expect(helpIcons).toHaveLength(1)
    expect((helpIcons[0]!.getAttribute('class') ?? '')).toContain('text-accent')
    const awaitingRow = helpIcons[0]!.closest('div')
    expect(awaitingRow?.textContent).toContain('确认数据库字段')
    expect(awaitingRow?.textContent).toContain('等你确认')
  })

  it('completed keeps the strikethrough and the awaiting label stays unique', () => {
    i18n.changeLanguage('zh-Hans')
    const { container } = render(renderList())
    const struck = Array.from(container.querySelectorAll('.line-through'))
    expect(struck.map(el => el.textContent)).toEqual(['拉起开发环境'])
    expect(container.textContent).toContain('正在写患者建档页…')
    expect(container.textContent!.split('等你确认')).toHaveLength(2) // exactly one occurrence
  })

  it('the en locale renders the Waiting for you label', () => {
    i18n.changeLanguage('en')
    const { container } = render(renderList())
    expect(container.textContent).toContain('Waiting for you')
  })
})
