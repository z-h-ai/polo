import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'

GlobalRegistrator.register()
setupI18n()

const { cleanup, render, screen, fireEvent } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')

afterEach(() => cleanup())

describe('ProjectPromptsEmptyState (POO-453 B3 U7, BUG-048)', () => {
  it('renders the empty face: 返回对话 top bar + icon tile + title/body + 新建 entry', async () => {
    await i18n.changeLanguage('zh-Hans')
    const { ProjectPromptsEmptyState } = await import('../ProjectPromptsEmptyState')
    const onCreate = mock(() => {})
    const onBack = mock(() => {})
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectPromptsEmptyState, {
      onCreate,
      onBack,
    })))
    expect(screen.getByTestId('project-prompts-empty-state').className).toContain('h-full')
    expect(screen.getByTestId('project-prompts-empty-back').textContent).toContain('返回对话')
    expect(screen.getByTestId('project-prompts-empty-title').textContent).toBe('还没有常用提示词')
    expect(screen.getByTestId('project-prompts-empty-body').textContent).toContain('创建第一条')
    const create = screen.getByTestId('project-prompts-empty-create')
    expect(create.textContent).toContain('新建常用提示词')
    fireEvent.click(create)
    expect(onCreate).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('project-prompts-empty-back'))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('without onBack there is no top bar (self-contained like the skills empty state)', async () => {
    const { ProjectPromptsEmptyState } = await import('../ProjectPromptsEmptyState')
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectPromptsEmptyState, {
      onCreate: () => {},
    })))
    expect(screen.queryByTestId('project-prompts-empty-back')).toBeNull()
  })
})
