/** POO-249 PROJ-UI-01/06: the frameless desktop project tab's header rules.
 *
 * - PROJ-UI-01 stoplight precedence: an EXPLICIT `compensateForStoplight`
 *   wins over `leadingAction` — on the frameless desktop the navigator header
 *   carries BOTH the `‖` sidebar toggle (leadingAction) and `true`, and the
 *   macOS traffic lights must never overlap that toggle. Without an explicit
 *   value the legacy skip stays on non-frameless hosts (a leading back button
 *   occupies the lights' space, e.g. compact non-frameless mode), while compact
 *   frameless project headers still honor context-level stoplight compensation.
 * - PROJ-UI-01 drag regions: desktop and compact frameless headers carry
 *   `titlebar-drag-region` (they become the window drag surface when the
 *   TopBar is hidden); compact non-frameless headers do not.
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
let framelessProjectTab = false
mock.module('@/context/AppShellContext', () => ({
  useAppShellContext: () => ({
    leadingAction: undefined,
    isCompactMode: compactMode,
    isFramelessProjectTab: framelessProjectTab,
  }),
  useOptionalAppShellContext: () => null,
}))
mock.module('@/context/StoplightContext', () => ({
  useCompensateForStoplight: () => contextCompensate,
  // POO-268: PanelHeader now imports the shared inset too (the real constant
  // is exercised by PanelStackContainer.stoplight-wiring with the actual module).
  STOPLIGHT_LEFT_INSET: 84,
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
  framelessProjectTab = false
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

  it('desktop header carries titlebar-drag-region; compact non-frameless header does not; compact frameless header DOES', () => {
    render(tree({ title: '全部会话' }))
    const desktopHeader = document.querySelector('.z-panel') as HTMLElement
    expect(desktopHeader.className).toContain('titlebar-drag-region')

    cleanup()
    compactMode = true
    framelessProjectTab = false
    render(tree({ title: '全部会话' }))
    const compactHeader = document.querySelector('.z-panel') as HTMLElement
    expect(compactHeader.className).not.toContain('titlebar-drag-region')

    cleanup()
    compactMode = true
    framelessProjectTab = true
    render(tree({ title: '全部会话' }))
    const compactFramelessHeader = document.querySelector('.z-panel') as HTMLElement
    expect(compactFramelessHeader.className).toContain('titlebar-drag-region')
  })

  it('compact frameless detail header (contextCompensate=true + leadingAction) pads 84px and shifts title left inset past stoplight + leading control', async () => {
    compactMode = true
    framelessProjectTab = true
    contextCompensate = true
    render(tree({ title: '关于交付节奏的讨论', leadingAction: sidebarToggle }))

    const header = screen.getByTestId('leading-action-probe').closest('.relative') as HTMLElement
    expect(header.className).toContain('titlebar-drag-region')
    await waitFor(() => expect(header.style.paddingLeft).toBe('84px'), { timeout: 1500 })

    // Title overlay left inset = 84 (stoplight) + 1 * (44 + 6) + 8 = 142px
    const titleOverlay = screen.getByText('关于交付节奏的讨论').closest('.pointer-events-none') as HTMLElement
    expect(titleOverlay.style.left).toBe('142px')
    // Title wrapper carries titlebar-no-drag so tapping title doesn't drag window
    const titleWrapper = screen.getByText('关于交付节奏的讨论').closest('.pointer-events-auto') as HTMLElement
    expect(titleWrapper.className).toContain('titlebar-no-drag')
  })

  it('compact non-frameless header with leadingAction does NOT pad 84px even when contextCompensate=true', () => {
    compactMode = true
    framelessProjectTab = false
    contextCompensate = true
    render(tree({ title: '关于交付节奏的讨论', leadingAction: sidebarToggle }))

    const header = screen.getByTestId('leading-action-probe').closest('.relative') as HTMLElement
    expect(header.className).not.toContain('titlebar-drag-region')
    expect(header.style.paddingLeft).toBe('8px')
  })

  it('compact frameless header without leadingAction has title left inset 92px (84px stoplight + 8px)', async () => {
    compactMode = true
    framelessProjectTab = true
    contextCompensate = true
    render(tree({ title: '全部会话' }))

    const header = document.querySelector('.z-panel') as HTMLElement
    expect(header.className).toContain('titlebar-drag-region')
    await waitFor(() => expect(header.style.paddingLeft).toBe('84px'), { timeout: 1500 })

    const titleOverlay = screen.getByText('全部会话').closest('.pointer-events-none') as HTMLElement
    expect(titleOverlay.style.left).toBe('92px')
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
    // The prefix caps at 35% of the full title lane width (shrink-0 keeps short
    // project names intact while long ones truncate at 35%)…
    expect(prefix.className).toContain('max-w-[35%]')
    expect(prefix.className).toContain('shrink-0')
    expect(prefix.className).toContain('truncate')
    // …then the separator, then the session title node (the Radix dropdown
    // TRIGGER button — the menu content itself renders only when open).
    const breadcrumb = prefix.parentElement as HTMLElement
    expect(breadcrumb.className).toContain('w-full')
    expect(breadcrumb.className).toContain('justify-center')
    expect(breadcrumb.className).toContain('min-w-0')
    // The centering slot wrapping the breadcrumb also spans w-full so 35%
    // resolves against the full title lane rather than shrink-to-fit text width.
    const centeringSlot = breadcrumb.parentElement as HTMLElement
    expect(centeringSlot.className).toContain('w-full')
    expect(centeringSlot.className).toContain('min-w-0')
    expect(breadcrumb.children).toHaveLength(3)
    expect(breadcrumb.children[1].textContent).toBe('/')
    const titleWrap = breadcrumb.lastElementChild as HTMLElement
    expect(titleWrap.className).toContain('min-w-0')
    expect(titleWrap.className).toContain('max-w-full')
    expect(titleWrap.className).toContain('overflow-hidden')
    expect(titleWrap.className).not.toContain('flex-1')
    const trigger = titleWrap.querySelector('button')
    expect(trigger).toBeTruthy()
    expect(trigger!.textContent).toContain('关于交付节奏的讨论')
    // Button + inner titleContent both shrink cleanly so <ChevronDown /> is never clipped.
    expect(trigger!.className).toContain('min-w-0')
    expect(trigger!.className).toContain('max-w-full')
    const titleContent = trigger!.querySelector('h1')?.parentElement as HTMLElement
    expect(titleContent).toBeTruthy()
    expect(titleContent.className).toContain('min-w-0')
  })

  it('titleAccessory frameless navigator header keeps non-overlapping min-w-fit button clusters with gap-0.5 and truncating center title', () => {
    render(tree({
      title: 'Alle Unterhaltungen',
      compensateForStoplight: true,
      leadingAction: createElement(
        'div',
        { 'data-testid': 'leading-cluster-inner' },
        createElement('button', { 'data-testid': 'sidebar-btn', type: 'button' }),
        createElement('button', { 'data-testid': 'pin-btn', type: 'button' }),
      ),
      titleAccessory: createElement('button', { 'data-testid': 'filter-btn', type: 'button' }),
      actions: createElement('button', { 'data-testid': 'new-chat-btn', type: 'button' }),
    }))

    const leadingWrap = screen.getByTestId('leading-cluster-inner').parentElement as HTMLElement
    const leftHalf = leadingWrap.parentElement as HTMLElement
    const titleHeading = screen.getByText('Alle Unterhaltungen')
    const titleContent = titleHeading.parentElement as HTMLElement
    const centerSlot = titleContent.parentElement as HTMLElement
    const filterWrap = screen.getByTestId('filter-btn').parentElement as HTMLElement
    const rightHalf = filterWrap.parentElement as HTMLElement

    // Leading action container lays out multiple buttons cleanly with gap-0.5.
    expect(leadingWrap.className).toContain('flex')
    expect(leadingWrap.className).toContain('items-center')
    expect(leadingWrap.className).toContain('gap-0.5')
    // Both side halves stay flex-1 (centered when wide) and min-w-fit (never
    // collapse below their button clusters at narrow 240-300px frameless widths).
    expect(leftHalf.className).toContain('flex-1')
    expect(leftHalf.className).toContain('min-w-fit')
    expect(rightHalf.className).toContain('flex-1')
    expect(rightHalf.className).toContain('min-w-fit')
    // Center title shrinks cleanly via flex-initial + min-w-0 + overflow-hidden
    // instead of flex-none max-w-[50%] colliding with side buttons.
    expect(centerSlot.className).toContain('min-w-0')
    expect(centerSlot.className).toContain('flex-initial')
    expect(centerSlot.className).toContain('overflow-hidden')
    expect(centerSlot.className).not.toContain('flex-none')
    expect(titleContent.className).toContain('min-w-0')
    expect(titleHeading.className).toContain('truncate')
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
