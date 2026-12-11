/** POO-221 D2 (POO-261, POO-328 revision): ProjectContextViewButtons — the
 * single 文件 header icon button. Messages is the default view (no button for
 * it); clicking the button switches to the files view, clicking it again
 * returns to messages. Testid pc-tab-files carries over from the tab strip;
 * copy comes from projectContext.tabs.*. POO-328 D1: the facts icon is gone —
 * fact entries live in the merged files page.
 * Isolated happy-dom render (same pattern as the sibling interaction tests). */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

GlobalRegistrator.register()
setupI18n()

// The @polo-ai/ui barrel (Tooltip) transitively imports pdfjs, which needs
// Vite's ?url pipeline — stub at the module edge like the composer harnesses.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))

const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { createElement, useState } = await import('react')
const { TooltipProvider } = await import('@polo-ai/ui')
const { ProjectContextViewButtons } = await import('../ProjectContextTabs')

type Tab = 'messages' | 'files'

function ControlledViewButtons(props: { initial: Tab; onValueChange?: (tab: Tab) => void }) {
  const [value, setValue] = useState<Tab>(props.initial)
  return createElement(ProjectContextViewButtons, {
    value,
    onValueChange: (tab: Tab) => {
      props.onValueChange?.(tab)
      setValue(tab)
    },
  })
}

function mount(initial: Tab, onValueChange?: (tab: Tab) => void) {
  return render(createElement(TooltipProvider as unknown as (props: { children?: React.ReactNode }) => React.ReactElement, {}, createElement(I18nextProvider as unknown as (props: { i18n: unknown; children?: React.ReactNode }) => React.ReactElement, { i18n }, createElement(
    ControlledViewButtons,
    { initial, onValueChange },
  ))))
}

function filesButton(): HTMLElement {
  return screen.getByTestId('pc-tab-files') as HTMLElement
}

beforeEach(() => {
  cleanup()
})

afterEach(() => {
  cleanup()
})

describe('ProjectContextViewButtons (POO-221 D2, POO-328 D1)', () => {
  it('renders the pc-view-buttons group with the single 文件 icon button carrying the tab-strip testid and copy', () => {
    const { unmount } = mount('messages')
    const group = screen.getByTestId('pc-view-buttons')
    expect(group.getAttribute('role')).toBe('group')
    expect(group.getAttribute('aria-label')).toBe(i18n.t('projectContext.tabs.aria'))

    expect(filesButton().getAttribute('aria-label')).toBe(i18n.t('projectContext.tabs.files'))
    // POO-328 D1: exactly one entry — the pins button (POO-261) and the facts
    // icon are both gone.
    expect(group.querySelectorAll('[data-testid^="pc-tab-"]').length).toBe(1)
    expect(screen.queryByTestId('pc-tab-facts')).toBeNull()
    expect(screen.queryByTestId('pc-tab-pins')).toBeNull()
    unmount()
  })

  it('messages is the default view: the button reads pressed=false; clicking files switches to files', () => {
    const seen: Tab[] = []
    const { unmount } = mount('messages', (tab) => seen.push(tab))
    expect(filesButton().getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(filesButton())
    expect(seen).toEqual(['files'])
    expect(filesButton().getAttribute('aria-pressed')).toBe('true')
    unmount()
  })

  it('files active: clicking files again returns to messages', () => {
    const seen: Tab[] = []
    const { unmount } = mount('files', (tab) => seen.push(tab))
    expect(filesButton().getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(filesButton())
    expect(seen).toEqual(['messages'])
    expect(filesButton().getAttribute('aria-pressed')).toBe('false')
    unmount()
  })

  it('PROJ-UI-02: uses quiet ghost style at rest and tinted active highlight when pressed', () => {
    const { unmount } = mount('messages')
    expect(filesButton().className).toContain('bg-transparent')
    expect(filesButton().className).toContain('text-muted-foreground')
    expect(filesButton().className).toContain('hover:bg-foreground/[0.045]')
    expect(filesButton().className).not.toContain('bg-background')
    expect(filesButton().className).not.toContain('opacity-70')

    fireEvent.click(filesButton())
    expect(filesButton().className).toContain('bg-accent/10')
    expect(filesButton().className).toContain('text-accent')
    expect(filesButton().className).toContain('shadow-tinted')
    expect(filesButton().className).toContain('hover:bg-accent/15')
    unmount()
  })
})
