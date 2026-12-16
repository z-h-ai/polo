/** POO-397 U1 — the shared tabbed big picker panel: the tab header
 * (技能｜常用提示词, i18n keys reused), the per-tab list + per-tab footer
 * swap, the hasPromptsRow=false degradation (规则 06), the readonly
 * `$filter` search-display row vs the real search input, and the 规则 01
 * width clamp helper (safe default 480, never NaN). Real i18n (zh-Hans). */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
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
setupI18n()
await i18n.changeLanguage('zh-Hans')

const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { PickerBigPanel, clampComposerPanelWidth } = await import('../PickerBigPanel')

const SKILLS: ProjectCallableSkill[] = [
  { slug: 'release-checklist', name: '发布检查清单', description: '上线前的检查项核对', icon: '🚀', source: 'project', skillId: 'id-1', spaceName: null },
  { slug: 'weekly-report', name: '整理本周周报', description: '把本周会话整理成周报', icon: null, source: 'project', skillId: 'id-2', spaceName: null },
]

const PROMPTS = [
  { name: '整理本周周报', description: '把本周会话与文件整理成周报' },
  { name: '发布检查清单', description: '上线前的检查项核对' },
]

type PanelProps = Partial<Parameters<typeof PickerBigPanel>[0]>

function renderPanel(overrides: PanelProps = {}) {
  const view = render(
    createElement(I18nextProvider, { i18n },
      createElement(PickerBigPanel, {
        mode: 'skills',
        onModeChange: () => {},
        skills: SKILLS,
        prompts: PROMPTS,
        hasPromptsRow: true,
        selectedSkill: 0,
        selectedPrompt: 0,
        onHoverSkill: () => {},
        onHoverPrompt: () => {},
        onPickSkill: () => {},
        searchValue: '',
        onSearchValueChange: () => {},
        ...overrides,
      }),
    ),
  )
  return view
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  cleanup()
})

/** happy-dom viewport helper — setViewport when the detached-window API is
 * there, otherwise pin innerWidth directly. Restores 1024 afterwards. */
function setViewportWidth(width: number) {
  const w = window as unknown as { happyDOM?: { setViewport?: (v: { width: number; height?: number }) => void } }
  if (typeof w.happyDOM?.setViewport === 'function') {
    w.happyDOM.setViewport({ width, height: 800 })
  } else {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  }
}

describe('PickerBigPanel — 页签头', () => {
  it('renders the 技能｜常用提示词 tab header when the prompts directory is in', () => {
    renderPanel()
    expect(screen.getByTestId('picker-tab-skills').textContent).toContain('技能')
    expect(screen.getByTestId('picker-tab-prompts').textContent).toContain('常用提示词')
    // aria-selected follows the mode.
    expect(screen.getByTestId('picker-tab-skills').getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('picker-tab-prompts').getAttribute('aria-selected')).toBe('false')
  })

  it('hasPromptsRow=false → the whole tab header disappears (single-column fallback, 规则 06)', () => {
    renderPanel({ hasPromptsRow: false })
    expect(screen.queryByTestId('picker-tab-skills')).toBeNull()
    expect(screen.queryByTestId('picker-tab-prompts')).toBeNull()
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(2)
    expect(screen.queryByTestId('prompt-picker-row')).toBeNull()
  })
})

describe('PickerBigPanel — 列表与尾行随页签切换', () => {
  it('skills tab: skill rows + the 添加技能到项目… footer', () => {
    renderPanel({ onOpenProjectSkills: () => {} })
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(2)
    expect(screen.queryByTestId('prompt-picker-row')).toBeNull()
    expect(screen.getByTestId('skill-picker-add').textContent).toContain('添加技能到项目')
    expect(screen.queryByTestId('prompt-picker-create')).toBeNull()
  })

  // 复查 F6 — not just "onModeChange was called": switching to the prompts
  // tab REALLY renders the prompt rows and the 新建常用提示词… footer (the
  // panel is controlled, so the assertion rides a rerender with the new mode
  // — the exact round trip the hosts perform).
  it('prompts tab: prompt rows + the 新建常用提示词… footer (the footer FOLLOWS the tab)', () => {
    const modes: string[] = []
    const { rerender } = renderPanel({ onModeChange: (m: string) => { modes.push(m) } })
    fireEvent.click(screen.getByTestId('picker-tab-prompts'))
    expect(modes).toEqual(['prompts'])
    rerender(
      createElement(I18nextProvider, { i18n },
        createElement(PickerBigPanel, {
          mode: 'prompts',
          onModeChange: (m: string) => { modes.push(m) },
          skills: SKILLS,
          prompts: PROMPTS,
          hasPromptsRow: true,
          selectedSkill: 0,
          selectedPrompt: 0,
          onHoverSkill: () => {},
          onHoverPrompt: () => {},
          onPickSkill: () => {},
          searchValue: '',
          onSearchValueChange: () => {},
        }),
      ),
    )
    // Real render: prompt rows visible, skills rows gone, the footer follows.
    expect(screen.queryByTestId('skill-picker-row')).toBeNull()
    const rows = screen.getAllByTestId('prompt-picker-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.getAttribute('data-name')).toBe('整理本周周报')
    expect(screen.getByTestId('prompt-picker-create').textContent).toContain('新建常用提示词')
    expect(screen.queryByTestId('skill-picker-add')).toBeNull()
  })

  it('the prompts tab renders the shared PromptPickerList rows (name + two-line clamp desc)', () => {
    const { rerender } = renderPanel()
    rerender(
      createElement(I18nextProvider, { i18n },
        createElement(PickerBigPanel, {
          mode: 'prompts',
          onModeChange: () => {},
          skills: SKILLS,
          prompts: PROMPTS,
          hasPromptsRow: true,
          selectedSkill: 0,
          selectedPrompt: 0,
          onHoverSkill: () => {},
          onHoverPrompt: () => {},
          onPickSkill: () => {},
          searchValue: '',
          onSearchValueChange: () => {},
        }),
      ),
    )
    expect(screen.queryByTestId('skill-picker-row')).toBeNull()
    const rows = screen.getAllByTestId('prompt-picker-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.getAttribute('data-name')).toBe('整理本周周报')
    // PICK-07 surface 2 — the shared prompt row keeps the two-line clamp
    // contract with NO display utility beside line-clamp-2 (规则 08).
    const desc = rows[0]!.querySelector('.line-clamp-2')
    expect(desc).toBeTruthy()
    expect(desc!.className).toBe('mt-0.5 line-clamp-2 text-[13px] leading-[1.4] text-foreground/50')
    expect(desc!.className).not.toMatch(/(^|\s)(block|flex|grid|inline|inline-block|inline-flex|inline-grid)(\s|$)/)
  })

  it('a disabled footer: absent callbacks render the tail row disabled, not gone', () => {
    renderPanel({ hasPromptsRow: false })
    expect((screen.getByTestId('skill-picker-add') as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('PickerBigPanel — 搜索行', () => {
  it('default: a real search input whose testid follows the tab', () => {
    renderPanel()
    expect(screen.getByTestId('skill-picker-search')).toBeTruthy()
    expect(screen.queryByTestId('picker-search-display')).toBeNull()
  })

  it('searchDisplay: the READONLY `$filter` line replaces the input ($ panel, 只读)', () => {
    renderPanel({ searchDisplay: '$fb' })
    const display = screen.getByTestId('picker-search-display')
    expect(display.textContent).toBe('$fb')
    expect(screen.queryByTestId('skill-picker-search')).toBeNull()
    expect(display.querySelector('input')).toBeNull()
  })
})

describe('PickerBigPanel — 容器与规则 01 宽度 clamp', () => {
  it('defaults: width 100% (host-controlled) and maxHeight 440', () => {
    const { getByTestId } = renderPanel()
    const panel = getByTestId('picker-big-panel') as HTMLElement
    expect(panel.style.width).toBe('100%')
    expect(panel.style.maxHeight).toBe('440px')
  })

  it('an explicit width/maxHeight pass through (the $ panel passes its clamped width)', () => {
    const { getByTestId } = renderPanel({ width: 840, maxHeight: 320 })
    const panel = getByTestId('picker-big-panel') as HTMLElement
    expect(panel.style.width).toBe('840px')
    expect(panel.style.maxHeight).toBe('320px')
  })

  it('clampComposerPanelWidth: composerWidth wins, 420 floors, viewport−16 caps, safe default 480', () => {
    // composerWidth honored (default 1024 viewport → cap 1008).
    expect(clampComposerPanelWidth(840)).toBe(840)
    expect(clampComposerPanelWidth(300)).toBe(420)
    // Unknown width (undefined / 0 / NaN) → safe default 480, never NaN.
    expect(clampComposerPanelWidth(undefined)).toBe(480)
    expect(clampComposerPanelWidth(0)).toBe(480)
    expect(clampComposerPanelWidth(Number.NaN)).toBe(480)
    // 窄窗 cap: viewport 800 → 784.
    setViewportWidth(800)
    expect(clampComposerPanelWidth(900)).toBe(784)
    expect(clampComposerPanelWidth(undefined)).toBe(480)
    // Tiny viewport never drops below the 420 floor.
    setViewportWidth(300)
    expect(clampComposerPanelWidth(900)).toBe(420)
    setViewportWidth(1024)
  })
})
