/** POO-402 U1 — the flat panel building blocks rendered directly: section
 * headers appear only with more than one section, the cross-section
 * highlight index lands on exactly one row (data-selected="true"), the row
 * title carries the 「名称 — 描述」 full text, the height math reserves the
 * footer and clamps to 440/120, and the footer shows the three hint labels.
 * Real i18n (zh-Hans). No class-string assertions — behavior only. */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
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
await i18n.changeLanguage('zh-Hans')

const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const flat = await import('../flat-panel')
type FlatSection = import('../flat-panel').FlatSection
type FlatSelectableRow = import('../flat-panel').FlatSelectableRow

function itemRow(id: string, name: string, description?: string) {
  return {
    kind: 'item' as const,
    id,
    testid: id,
    icon: createElement('span'),
    name,
    description,
    title: description ? `${name} — ${description}` : name,
    run: () => {},
  }
}

function renderPanel(sections: FlatSection[], panelProps: Record<string, unknown> = {}) {
  return render(
    createElement(I18nextProvider, { i18n },
      createElement(flat.FlatPanel, {
        sections,
        selectedIndex: 0,
        onHoverIndex: () => {},
        ...panelProps,
      } as never),
    ),
  )
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  cleanup()
})

describe('FlatPanel — 组标题只在多组时渲染', () => {
  it('a single section renders NO section header', () => {
    renderPanel([{ id: 'skills', title: '技能', rows: [itemRow('row-a', '发布检查清单')] }])
    expect(screen.getByTestId('row-a')).toBeTruthy()
    expect(document.querySelector('[data-flat-section]')).toBeNull()
  })

  it('multiple sections render every header', () => {
    renderPanel([
      { id: 'add', title: '添加', rows: [itemRow('row-a', '上传文件')] },
      { id: 'skills', title: '技能', rows: [itemRow('row-b', '发布检查清单')] },
    ])
    const headers = document.querySelectorAll('[data-flat-section]')
    expect(headers).toHaveLength(2)
    expect(headers[0]!.getAttribute('data-flat-section')).toBe('add')
    expect(headers[0]!.textContent).toBe('添加')
    expect(headers[1]!.textContent).toBe('技能')
  })
})

describe('FlatPanel — 跨组序号与渲染同源', () => {
  const tenRows = Array.from({ length: 10 }, (_, i) => itemRow(`row-${i}`, `技能 ${i}`))

  it('all 10 selectable rows render, and data-selected lands on exactly the selectedIndex row', () => {
    renderPanel([{ id: 'skills', title: '技能', rows: tenRows }], { selectedIndex: 3 })
    const rows = screen.getAllByTestId(/^row-\d$/)
    expect(rows).toHaveLength(10)
    const selected = document.querySelectorAll('[data-selected="true"]')
    expect(selected).toHaveLength(1)
    expect(rows[3]!.getAttribute('data-selected')).toBe('true')
    expect(rows[0]!.getAttribute('data-selected')).toBe('false')
    expect(rows[4]!.getAttribute('data-selected')).toBe('false')
  })

  it('status rows take no index: two items around one status row still highlight the 2nd item at index 1', () => {
    renderPanel([{
      id: 'skills',
      title: '技能',
      rows: [
        itemRow('row-0', '技能 0'),
        { kind: 'status', id: 'failed', testid: 'load-failed', text: '技能加载失败', retryLabel: '重试' },
        itemRow('row-1', '技能 1'),
      ],
    }], { selectedIndex: 1 })
    expect(screen.getByTestId('row-1')!.getAttribute('data-selected')).toBe('true')
    expect(screen.getByTestId('row-0')!.getAttribute('data-selected')).toBe('false')
  })
})

describe('FlatRow — 行形态', () => {
  it('the title attribute carries the 「名称 — 描述」 full text (hover tooltip)', () => {
    renderPanel([{ id: 'skills', title: '技能', rows: [itemRow('row-a', '发布检查清单', '上线前的检查项核对')] }])
    expect(screen.getByTestId('row-a').getAttribute('title')).toBe('发布检查清单 — 上线前的检查项核对')
  })

  it('a status row renders its text and the caller-supplied retry label', () => {
    let retries = 0
    renderPanel([{
      id: 'skills',
      title: '技能',
      rows: [{ kind: 'status', id: 'failed', testid: 'load-failed', text: '技能加载失败', retryLabel: '重试', retry: () => { retries += 1 } }],
    }])
    const row = screen.getByTestId('load-failed')
    expect(row.textContent).toContain('技能加载失败')
    expect(row.textContent).toContain('重试')
    const retryButton = row.querySelector('button')!
    // POO-402 U4: the retry button is addressable — `${row.testid}-retry`.
    expect(retryButton.getAttribute('data-testid')).toBe('load-failed-retry')
    retryButton.click()
    expect(retries).toBe(1)
  })

  it('a status row WITHOUT a testid still gives its retry button the flat-status-retry fallback', () => {
    renderPanel([{
      id: 'skills',
      title: '技能',
      rows: [{ kind: 'status', id: 'failed', text: '技能加载失败', retryLabel: '重试', retry: () => {} }],
    }])
    expect(document.querySelector('[data-testid="flat-status-retry"]')).toBeTruthy()
  })
})

describe('flatListMaxHeight — 高度扣除预留并封顶', () => {
  it('flatListMaxHeight(300, 40) stays below 300 and never below 120', () => {
    const height = flat.flatListMaxHeight(300, 40)
    expect(height).toBeLessThan(300)
    expect(height).toBeGreaterThanOrEqual(120)
  })

  it('flatListMaxHeight(2000) caps at FLAT_LIST_MAX_HEIGHT (440)', () => {
    expect(flat.flatListMaxHeight(2000)).toBe(flat.FLAT_LIST_MAX_HEIGHT)
    expect(flat.FLAT_LIST_MAX_HEIGHT).toBe(440)
  })
})

describe('flatDrawerListMaxHeight — 抽屉列表随视口收紧（M2）', () => {
  it('a 600px-tall window shrinks the list so list + fixed reserve fits in 80vh', () => {
    const height = flat.flatDrawerListMaxHeight(600)
    // 列表 + 固定开销 ≤ 80vh：最后一行与底部提示行都落在 DrawerContent 内。
    expect(height + flat.FLAT_DRAWER_FIXED_RESERVE).toBeLessThanOrEqual(600 * 0.8)
    expect(height).toBeLessThan(flat.FLAT_LIST_MAX_HEIGHT)
  })

  it('tall windows still cap at FLAT_LIST_MAX_HEIGHT; tiny windows floor at 120', () => {
    expect(flat.flatDrawerListMaxHeight(1200)).toBe(flat.FLAT_LIST_MAX_HEIGHT)
    expect(flat.flatDrawerListMaxHeight(300)).toBe(120)
  })

  it('fit invariant holds whenever the 80vh budget can afford the 120 floor; below it the floor governs', () => {
    for (let viewport = 200; viewport <= 2000; viewport += 50) {
      const height = flat.flatDrawerListMaxHeight(viewport)
      if (viewport * 0.8 - flat.FLAT_DRAWER_FIXED_RESERVE >= 120) {
        // 预算够：列表 + 固定开销全部落在 80vh 内（FLAT-14 可达）。
        expect(height + flat.FLAT_DRAWER_FIXED_RESERVE).toBeLessThanOrEqual(viewport * 0.8 + 1)
        expect(height).toBeGreaterThanOrEqual(120)
      } else {
        // 预算不够：套外面板同款 120 可用性下限（极矮窗口由 vaul 自身处理）。
        expect(height).toBe(120)
      }
    }
  })
})

describe('FlatFooter — 底部提示行', () => {
  it('renders the three hint labels (@ 资料 · / 模式与提示词 · $ 技能)', () => {
    renderPanel([{ id: 'skills', title: '技能', rows: [itemRow('row-a', '发布检查清单')] }], {
      footer: createElement(flat.FlatFooter),
    })
    const footer = screen.getByTestId('flat-footer')
    expect(footer.textContent).toContain('@')
    expect(footer.textContent).toContain('资料')
    expect(footer.textContent).toContain('/')
    expect(footer.textContent).toContain('模式与提示词')
    expect(footer.textContent).toContain('$')
    expect(footer.textContent).toContain('技能')
  })
})

describe('skillSourceTagKey — 行内小标签', () => {
  it('space skills map to the 空间 tag key; project skills carry no tag', () => {
    expect(flat.skillSourceTagKey('space')).toBe('chat.skillPicker.spaceTag')
    expect(flat.skillSourceTagKey('project')).toBeUndefined()
  })

  // POO-403 U4: the bundled system skill (polo-skill-creator) carries the
  // 「系统」 tag — the render path is pinned in composer-plus-flat-panel
  // with a source:'system' fixture.
  it('a system skill maps to the systemTag key', () => {
    expect(flat.skillSourceTagKey('system')).toBe('chat.skillPicker.systemTag')
  })
})

describe('useFlatPanelKeyboard — 零可选行（POO-402 U4）', () => {
  /** Minimal host driving the shared keyboard hook directly. */
  function renderKeyboardHarness(rows: FlatSelectableRow[], onClose: () => void) {
    function Harness() {
      const { selectedIndex } = flat.useFlatPanelKeyboard({ open: true, rows, onClose })
      return createElement('div', { 'data-testid': 'kb-harness', 'data-selected-index': String(selectedIndex) })
    }
    render(createElement(Harness))
  }

  it('Esc still closes when the panel has NO selectable rows (加载失败 + 重试 only)', () => {
    let closes = 0
    renderKeyboardHarness([], () => { closes += 1 })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(closes).toBe(1)
  })

  it('with zero rows ↑↓/Enter are inert — only Esc routes', () => {
    let closes = 0
    renderKeyboardHarness([], () => { closes += 1 })
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(closes).toBe(0)
    expect(screen.getByTestId('kb-harness').getAttribute('data-selected-index')).toBe('0')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(closes).toBe(1)
  })
})

// ============================================================================
// POO-619 COR-03 — Shift+Enter 换行：useFlatPanelKeyboard 的 Enter/Tab 分支
// 放行 shiftKey（不 preventDefault、不选中）；空格激活口径不变。
// ============================================================================
describe('useFlatPanelKeyboard — Shift+Enter 换行（POO-619 COR-03）', () => {
  function renderRowsHarness(rows: FlatSelectableRow[], options: { spaceActivates?: boolean; onClose?: () => void } = {}) {
    const runs: string[] = []
    const closed: number[] = []
    function Harness() {
      flat.useFlatPanelKeyboard({
        open: true,
        rows: rows.map(row => ({ ...row, run: () => runs.push(row.id) })),
        onClose: options.onClose ?? (() => closed.push(1)),
        spaceActivates: options.spaceActivates ?? true,
      })
      return createElement('div', { 'data-testid': 'kb-harness' })
    }
    render(createElement(Harness))
    return { runs, closed }
  }

  it('Shift+Enter is not a row pick and does not preventDefault (newline reaches the draft)', () => {
    const { runs, closed } = renderRowsHarness([itemRow('row-0', '第一行'), itemRow('row-1', '第二行')])
    const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
    fireEvent(document, event)
    expect(runs).toEqual([])
    expect(closed).toHaveLength(0)
    expect(event.defaultPrevented).toBe(false)
    // Plain Enter still picks (control).
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(runs).toEqual(['row-0'])
  })

  it('Shift+Tab is not a row pick either (focus traversal keeps its native meaning)', () => {
    const { runs } = renderRowsHarness([itemRow('row-0', '第一行')])
    const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    fireEvent(document, event)
    expect(runs).toEqual([])
    expect(event.defaultPrevented).toBe(false)
  })

  it('shift+space keeps the 「+」 activation contract unchanged', () => {
    const { runs } = renderRowsHarness([itemRow('row-0', '第一行')])
    fireEvent.keyDown(document, { key: ' ', shiftKey: true })
    expect(runs).toEqual(['row-0'])
  })

  it('$-panel style spaceActivates=false keeps swallowing space, shift or not', () => {
    const { runs } = renderRowsHarness([itemRow('row-0', '第一行')], { spaceActivates: false })
    fireEvent.keyDown(document, { key: ' ' })
    fireEvent.keyDown(document, { key: ' ', shiftKey: true })
    expect(runs).toEqual([])
  })
})

// ============================================================================
// POO-620 PSH-02 — 悬停不抢键盘高亮：↑↓/Enter 之后的短窗口内，行上的鼠标移动
// 不回写 onHoverIndex（键盘导航期间高亮不被悬停位置抢走）；窗口过期后，同一行
// 上的下一次鼠标移动恢复正常悬停。纯鼠标移动（无前置键盘）永远照常回写。
// ============================================================================
describe('FlatPanel — 悬停不抢键盘高亮（POO-620 PSH-02）', () => {
  const twoRows = [itemRow('row-0', '第一行'), itemRow('row-1', '第二行')]

  function renderHoverPanel(onHoverIndex: (index: number) => void) {
    render(createElement(I18nextProvider, { i18n },
      createElement(flat.FlatPanel, {
        sections: [{ id: 'skills', title: '技能', rows: twoRows }],
        selectedIndex: 0,
        onHoverIndex,
      } as never),
    ))
  }

  it('pure mouse movement (no recent keyboard) still writes the hover back', () => {
    const hovered: number[] = []
    renderHoverPanel((index) => hovered.push(index))
    fireEvent.mouseMove(screen.getByTestId('row-0'))
    expect(hovered).toEqual([0])
  })

  it('a mouse move inside the post-ArrowDown window does NOT write the hover back', () => {
    const hovered: number[] = []
    renderHoverPanel((index) => hovered.push(index))
    // The keyboard walk marks the window; the mouse moves onto row-1.
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    fireEvent.mouseMove(screen.getByTestId('row-1'))
    expect(hovered).toEqual([])
    // A second move during the window is still deferred.
    fireEvent.mouseMove(screen.getByTestId('row-0'))
    expect(hovered).toEqual([])
  })

  it('Enter also marks the keyboard window (the pick beat must not be stolen)', () => {
    const hovered: number[] = []
    renderHoverPanel((index) => hovered.push(index))
    fireEvent.keyDown(document, { key: 'Enter' })
    fireEvent.mouseMove(screen.getByTestId('row-1'))
    expect(hovered).toEqual([])
  })

  it('ArrowUp marks the window too; IME-composing keys do not', () => {
    const hovered: number[] = []
    renderHoverPanel((index) => hovered.push(index))
    fireEvent.keyDown(document, { key: 'ArrowUp' })
    fireEvent.mouseMove(screen.getByTestId('row-1'))
    expect(hovered).toEqual([])

    cleanup()
    const hoveredB: number[] = []
    renderHoverPanel((index) => hoveredB.push(index))
    // IME composition keys belong to the input method — never a nav beat.
    fireEvent.keyDown(document, { key: 'ArrowDown', isComposing: true })
    fireEvent.mouseMove(screen.getByTestId('row-1'))
    expect(hoveredB).toEqual([1])
  })

  // POO-620 审查 P2 — the acceptance path's second half: the mouse starts
  // moving within the window and STOPS on a row. The entering move was
  // swallowed by the window; when the window expires the pointer is still on
  // that row (no fresh mouseenter ever fires again), so only a MOVE on the
  // row can restore the hover highlight.
  it('hover restores after the window expires WITHOUT the pointer leaving the row (fake timers)', () => {
    const hovered: number[] = []
    renderHoverPanel((index) => hovered.push(index))
    jest.useFakeTimers()
    try {
      // The keyboard walk marks the window; the mouse moves onto row-1 and
      // stops — that move is swallowed (no write-back).
      fireEvent.keyDown(document, { key: 'ArrowDown' })
      fireEvent.mouseMove(screen.getByTestId('row-1'))
      expect(hovered).toEqual([])
      // Advance past FLAT_KEYBOARD_HOVER_SUPPRESS_MS with the pointer still
      // parked on row-1 (faked clock — no real 0.6s wait), then the user's
      // next small move ON that row must restore the hover.
      jest.advanceTimersByTime(flat.FLAT_KEYBOARD_HOVER_SUPPRESS_MS + 50)
      fireEvent.mouseMove(screen.getByTestId('row-1'))
      expect(hovered).toEqual([1])
    } finally {
      jest.useRealTimers()
    }
  })
})
