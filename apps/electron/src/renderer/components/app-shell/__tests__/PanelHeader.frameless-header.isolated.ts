/** POO-249 PROJ-UI-01/06: the frameless desktop project tab's header rules.
 *
 * - PROJ-UI-01 stoplight precedence: an EXPLICIT `compensateForStoplight`
 *   wins over `leadingAction` — on the frameless desktop the navigator header
 *   carries BOTH the `‖` sidebar toggle (leadingAction) and `true`, and the
 *   macOS traffic lights must never overlap that toggle. Without an explicit
 *   value the legacy skip stays (a leading back button occupies the lights'
 *   space, e.g. compact mode).
 * - PROJ-UI-01 drag regions: desktop headers carry `titlebar-drag-region`
 *   (they become the window drag surface when the TopBar is hidden); compact
 *   headers do not.
 * - PROJ-UI-06 breadcrumb: `titlePrefix` renders a plain, NON-clickable
 *   project-name span (`panel-header-title-prefix`) before the session title
 *   node — the SessionMenu dropdown trigger stays attached ONLY to the
 *   session title. Compact mode ignores the prefix; omitted prefix renders
 *   the legacy title node.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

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
setupI18n()

// Mutable shell doubles — the tests flip compact mode and the context-level
// stoplight value per case.
let compactMode = false
let contextCompensate = false
mock.module('@/context/AppShellContext', () => ({
  useAppShellContext: () => ({ leadingAction: undefined, isCompactMode: compactMode }),
  useOptionalAppShellContext: () => null,
}))
mock.module('@/context/StoplightContext', () => ({
  useCompensateForStoplight: () => contextCompensate,
}))

const { render, screen, cleanup, waitFor } = await import('@testing-library/react')
const { PanelHeader } = await import('../PanelHeader')

function tree(props: Record<string, unknown>) {
  return createElement(I18nextProvider, { i18n }, createElement(PanelHeader, props as never))
}

/** The `‖` sidebar toggle shape the navigator header passes on a frameless
 * desktop project tab. */
const sidebarToggle = createElement('button', {
  'data-testid': 'leading-action-probe',
  type: 'button',
})

/** The interactive session title menu (SessionMenu trigger via titleMenu). */
const sessionTitleMenu = createElement('div', { 'data-testid': 'session-menu-probe' })

beforeEach(async () => {
  compactMode = false
  contextCompensate = false
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

describe('PanelHeader explicit stoplight precedence (POO-249 PROJ-UI-01)', () => {
  it('explicit compensateForStoplight={true} WINS over leadingAction — no pl-2 static skip, header animates to the 84px stoplight padding', async () => {
    render(tree({
      title: '全部会话',
      leadingAction: sidebarToggle,
      compensateForStoplight: true,
    }))

    const header = screen.getByTestId('leading-action-probe').closest('.relative') as HTMLElement
    // Compensating branch: the static leading-action padding class is absent…
    expect(header.className).not.toContain('pl-2')
    // …and the animated paddingLeft targets the traffic-light clearance.
    await waitFor(() => expect(header.style.paddingLeft).toBe('84px'), { timeout: 1500 })
  })

  it('leadingAction WITHOUT an explicit value keeps the legacy skip (pl-2, no compensation)', () => {
    render(tree({ title: '全部会话', leadingAction: sidebarToggle }))

    const header = screen.getByTestId('leading-action-probe').closest('.relative') as HTMLElement
    expect(header.className).toContain('pl-2')
    expect(header.style.paddingLeft).toBe('8px')
  })

  it('explicit compensateForStoplight={false} also wins (no compensation even when the context says true)', () => {
    contextCompensate = true
    render(tree({ title: '全部会话', compensateForStoplight: false }))

    const header = document.querySelector('.z-panel') as HTMLElement
    expect(header.className).toContain('pl-4')
  })

  it('desktop header carries titlebar-drag-region; compact header does not', () => {
    render(tree({ title: '全部会话' }))
    const desktopHeader = document.querySelector('.z-panel') as HTMLElement
    expect(desktopHeader.className).toContain('titlebar-drag-region')

    cleanup()
    compactMode = true
    render(tree({ title: '全部会话' }))
    const compactHeader = document.querySelector('.z-panel') as HTMLElement
    expect(compactHeader.className).not.toContain('titlebar-drag-region')
  })
})

describe('PanelHeader 项目名 / 会话名 breadcrumb (POO-249 PROJ-UI-06)', () => {
  it('titlePrefix renders the plain prefix span + separator before the session title node', () => {
    render(tree({
      title: '关于交付节奏的讨论',
      titlePrefix: '华东区资料库',
      titleMenu: sessionTitleMenu,
    }))

    const prefix = screen.getByTestId('panel-header-title-prefix')
    expect(prefix.textContent).toBe('华东区资料库')
    // Plain text: not a button, no dropdown trigger attached to the prefix.
    expect(prefix.tagName).toBe('SPAN')
    expect(prefix.closest('button')).toBeNull()
    // The prefix truncates FIRST on narrow headers (35% cap)…
    expect(prefix.className).toContain('max-w-[35%]')
    // …then the separator, then the session title node (the Radix dropdown
    // TRIGGER button — the menu content itself renders only when open).
    const breadcrumb = prefix.parentElement as HTMLElement
    expect(breadcrumb.children).toHaveLength(3)
    expect(breadcrumb.children[1].textContent).toBe('/')
    const titleWrap = breadcrumb.lastElementChild as HTMLElement
    const trigger = titleWrap.querySelector('button')
    expect(trigger).toBeTruthy()
    expect(trigger!.textContent).toContain('关于交付节奏的讨论')
  })

  it('without titlePrefix the legacy title node renders (no prefix node)', () => {
    render(tree({ title: '关于交付节奏的讨论', titleMenu: sessionTitleMenu }))

    expect(screen.queryByTestId('panel-header-title-prefix')).toBeNull()
    // The interactive title (dropdown trigger) renders bare — no breadcrumb
    // wrapper.
    const trigger = document.querySelector('.z-panel button.titlebar-no-drag')
    expect(trigger).toBeTruthy()
    expect(trigger!.textContent).toContain('关于交付节奏的讨论')
  })

  it('compact mode ignores titlePrefix entirely', () => {
    compactMode = true
    render(tree({
      title: '关于交付节奏的讨论',
      titlePrefix: '华东区资料库',
      titleMenu: sessionTitleMenu,
    }))

    expect(screen.queryByTestId('panel-header-title-prefix')).toBeNull()
  })
})
