import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'

// DOM + i18n first, then component imports (no mock.module — the real Button
// only pulls Radix Slot + cva, which is happy-dom safe and keeps this file
// free of global module pollution that destabilizes parallel full-suite runs).
// Register only when another test file in the same process hasn't already:
// plain `bun test` runs files sequentially in one process, and a double
// register() throws.
//
// The userAgent MUST be an explicit macOS UA (see QuestionRequest.test.tsx):
// happy-dom defaults to a Windows one, which would flip `isMac`/`PATH_SEP` in
// @/lib/platform for EVERY test file that runs after this one in the shared
// bun process. The Cmd-vs-Super modifier label in this component therefore
// depends on WHICH file registered first — its assertions match either.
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

// POO-378 registered the new-layout `browserAuthorization.*` copy inline here
// while the locale packs lacked it. POO-472/473 landed those keys (plus the
// rememberable scope note) in the real packs, so the tests below assert the
// REAL zh-Hans values — no overlay, and pack drift turns these tests red.

const { cleanup, render, screen, waitFor, act } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { I18nextProvider } = await import('react-i18next')
const { BrowserActionPermissionRequest } = await import('./BrowserActionPermissionRequest')

// The dynamically-imported component loses precise typing across the import
// boundary; this cast restores it for createElement.
type PermissionRequestType = import('../../../../../shared/types').PermissionRequest
type PermissionResponseType = import('./types').PermissionResponse
type BrowserActionCardType = NonNullable<NonNullable<PermissionRequestType['browserAction']>['card']>
type ComponentProps = {
  request: PermissionRequestType
  onResponse: (response: PermissionResponseType) => void
  unstyled?: boolean
}
const TypedBrowserActionRequest = BrowserActionPermissionRequest as unknown as (props: ComponentProps) => ReturnType<typeof createElement>

// ---------------------------------------------------------------------------
// Fixtures. Each test uses its own requestId: the expansion state is shared
// per requestId at module level, so reusing one would leak state across tests.
// ---------------------------------------------------------------------------

function localCard(overrides: Partial<BrowserActionCardType> = {}): BrowserActionCardType {
  return {
    variant: 'local',
    main: { key: 'click', target: '许个愿' },
    facts: [
      { key: 'site', value: '127.0.0.1:8080' },
      { key: 'title', value: '圣诞树商店' },
    ],
    command: 'click 「许个愿」',
    scope: 'turnAndSession',
    ...overrides,
  }
}

function makeRequest(requestId: string, card: BrowserActionCardType | null, phase: 'awaiting_authorization' | 'invalidated_before_dispatch' | 'dispatched_outcome_unknown' = 'awaiting_authorization', fields: Array<[string, string]> = []): PermissionRequestType {
  return {
    requestId,
    sessionId: 's-1',
    toolName: 'browser_tool',
    type: 'browser_action',
    description: 'confirm browser action',
    ...(card !== null
      ? { browserAction: { phase, fields, actionDigest: 'digest-' + requestId, card } }
      : { browserAction: { phase, fields: [['网站', 'https://shop.example.com'], ['操作', '支付订单']], actionDigest: 'digest-' + requestId } }),
  } as PermissionRequestType
}

interface Harness {
  responses: PermissionResponseType[]
}

function renderCard(request: PermissionRequestType) {
  const harness: Harness = { responses: [] }
  const merged: ComponentProps = {
    request,
    onResponse: (response) => { harness.responses.push(response) },
  }
  const view = render(
    createElement(I18nextProvider, { i18n }, createElement(TypedBrowserActionRequest, merged)),
  )
  return { view, harness, props: merged, container: view.container as HTMLElement }
}

function detailsToggle(scope: ParentNode = document) {
  const button = Array.from(scope.querySelectorAll('button')).find(b => b.textContent === '技术细节')
  if (!button) throw new Error('details toggle not found')
  return button as HTMLButtonElement
}

function allowButton() {
  return document.querySelector('[data-tutorial="permission-allow-button"]') as HTMLButtonElement
}

beforeEach(() => {
  i18n.changeLanguage?.('zh-Hans')
})

afterEach(() => {
  cleanup()
})

describe('BrowserActionPermissionRequest — new card layout (POO-378 rules 5-12)', () => {
  it('local card renders title, main sentence, fact row, a collapsed details toggle, four unified buttons and the scope note', () => {
    const { container } = renderCard(makeRequest('card-local-1', localCard()))

    expect(screen.getByText('助手想在网页上执行一个操作，等你允许')).toBeDefined()
    expect(screen.getByText('点击「许个愿」')).toBeDefined()
    // Fact row: values joined by the `·` separator, no label needed
    expect(screen.getByText('127.0.0.1:8080')).toBeDefined()
    expect(screen.getByText('圣诞树商店')).toBeDefined()
    // (lucide icons also carry aria-hidden; filter for the text separator)
    const separators = Array.from(container.querySelectorAll('[aria-hidden="true"]')).filter(el => el.textContent === '·')
    expect(separators.length).toBeGreaterThanOrEqual(1)
    // Details collapsed by default: toggle present, command hidden
    const toggle = detailsToggle()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('click 「许个愿」')).toBeNull()
    // POO-473 交付物 5: the unified four-key set on the local preview card
    // (允许一次=本轮, 这次对话都允许=本会话, 始终允许=长期 localSite 档).
    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('这次对话都允许')).toBeDefined()
    expect(screen.getByText('始终允许')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
    expect(screen.getByText('「允许一次」只管本轮；「这次对话都允许」本会话内不再询问这个页面；「始终允许」长期有效，可在 设置 → 权限 收回')).toBeDefined()
  })

  it('a dangerous local card renders two buttons and the always-ask note', () => {
    renderCard(makeRequest('card-danger-2', localCard({
      main: { key: 'click', target: '删除全部数据' },
      command: 'click 删除全部数据',
      scope: 'alwaysAsk',
    })))

    // POO-473 交付物 2: the two unrememberable buttons speak the unified copy.
    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
    expect(screen.queryByText('始终允许')).toBeNull()
    expect(screen.getByText('这类操作每次都会询问')).toBeDefined()
  })

  it('a business card renders two buttons and the once note', async () => {
    const user = userEvent.setup({ document: window.document })
    const { container } = renderCard(makeRequest('card-biz-3', {
      variant: 'business',
      main: { key: 'pay', amount: '120.00', currency: 'CNY' },
      facts: [
        { key: 'recipient', value: '小马智行' },
        { key: 'order', value: 'PO-20261215-042' },
        { key: 'domain', value: 'shop.example.com' },
      ],
      command: 'pay --order PO-20261215-042 --amount 120.00 --currency CNY',
      targetLabel: '确认支付',
      scope: 'once',
    }))

    // Rule 18: business title + main sentence with the symbol-formatted amount
    expect(screen.getByText('助手要完成一个敏感操作，等你确认')).toBeDefined()
    expect(screen.getByText('支付订单 ¥120.00')).toBeDefined()
    // Rule 19: two buttons only (POO-473: 允许一次 / 不允许), note 「仅这一次，不会记住」
    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
    expect(screen.queryByText('始终允许')).toBeNull()
    expect(screen.getByText('仅这一次，不会记住')).toBeDefined()
    // Rule 18: details reveal the target element label alongside the command
    await act(async () => {
      await user.click(detailsToggle(container))
    })
    expect(screen.getByText('确认支付')).toBeDefined()
  })

  it('details expand to the full untruncated command and collapse again', async () => {
    const user = userEvent.setup({ document: window.document })
    const longCommand = 'evaluate (function(){ ' + 'document.title = "t"; '.repeat(14) + '})()'
    const { container } = renderCard(makeRequest('card-details-4', localCard({ command: longCommand })))

    const toggle = detailsToggle(container)
    const detailsId = toggle.getAttribute('aria-controls')
    expect(detailsId).toBe('browser-action-details-card-details-4')
    expect(screen.queryByText(longCommand)).toBeNull()

    await act(async () => {
      await user.click(toggle)
    })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const region = document.getElementById(detailsId!)
    expect(region?.getAttribute('role')).toBe('region')
    // Rule 9: the FULL original command, never truncated, whitespace verbatim
    expect(region?.querySelector('.font-mono.whitespace-pre-wrap')?.textContent).toBe(longCommand)
    // Rule 9 classes: monospace, capped height, scrollable, no wrapping
    const commandBox = region?.querySelector('.font-mono') as HTMLElement | null
    expect(commandBox?.className).toContain('max-h-40')
    expect(commandBox?.className).toContain('overflow-y-auto')
    expect(commandBox?.className).toContain('break-all')

    await act(async () => {
      await user.click(toggle)
    })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById(detailsId!)).toBeNull()
    expect(screen.queryByText(longCommand)).toBeNull()
  })

  it('long values clamp to two lines and expand on request', async () => {
    const user = userEvent.setup({ document: window.document })
    const longTarget = '很长的目标文字'.repeat(30)
    const { container } = renderCard(makeRequest('card-clamp-5', localCard({
      main: { key: 'type', value: '小马' },
      facts: [{ key: 'target', value: longTarget }],
      command: 'type 小马',
    })))

    // Rule 8: collapsed to two lines behind an expand link (the fact span —
    // the main sentence <p> carries its own unconditional clamp, review P2-B)
    const clamped = container.querySelector('span.line-clamp-2')
    expect(clamped?.textContent).toBe(longTarget)
    expect(screen.getByText('展开')).toBeDefined()

    await act(async () => {
      await user.click(screen.getByText('展开'))
    })
    // Expanded: full value without the clamp; the expand link is gone
    expect(container.querySelector('span.line-clamp-2')).toBeNull()
    expect(container.textContent).toContain(longTarget)
    expect(screen.queryByText('展开')).toBeNull()
  })

  it('an overlong main sentence is clamped to two lines (review P2-B)', () => {
    // 500-char target / 3000-char value must never stretch the card: the main
    // sentence <p> carries the clamp unconditionally.
    const { container } = renderCard(makeRequest('card-main-clamp-11', localCard({
      main: { key: 'fill', target: '很长的目标文字'.repeat(60), value: '很长的输入内容'.repeat(200) },
      command: 'fill @e1 ' + '很长的输入内容'.repeat(200),
    })))
    const main = container.querySelector('p')
    expect(main?.className).toContain('line-clamp-2')
  })

  it('a 72-char fact value offers the expand control (review2 threshold 40)', () => {
    // 72 chars > 40-char threshold: on a narrow viewport (~27 chars/line) the
    // collapsed two lines cannot hold it, so 「展开」 must be offered.
    const value72 = '字'.repeat(72)
    const { container } = renderCard(makeRequest('card-fact-clamp-12', localCard({
      facts: [{ key: 'target', value: value72 }],
      command: 'type 小马',
    })))
    expect(screen.getByText('展开')).toBeDefined()
    // …and it is still two-line clamped while collapsed
    expect(container.querySelector('span.line-clamp-2')?.textContent).toBe(value72)
  })

  it('the local four-key card routes once / session / persistent / deny over the same channels', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderCard(makeRequest('card-buttons-6', localCard()))

    await act(async () => {
      await user.click(allowButton())
    })
    await act(async () => {
      await user.click(screen.getByText('这次对话都允许'))
    })
    await act(async () => {
      await user.click(screen.getByText('始终允许'))
    })
    await act(async () => {
      await user.click(screen.getByText('不允许'))
    })

    // POO-473 交付物 5: 允许一次 = plain allow (this turn), 这次对话都允许 =
    // session grant, 始终允许 = persistent (the long-lived localSite grant),
    // 不允许 = deny. Same channels as the rememberable website card.
    expect(harness.responses).toEqual([
      { type: 'permission', allowed: true, alwaysAllow: false, browserActionDigest: 'digest-card-buttons-6', browserActionPhase: 'awaiting_authorization' },
      { type: 'permission', allowed: true, alwaysAllow: true, browserActionDigest: 'digest-card-buttons-6', browserActionPhase: 'awaiting_authorization' },
      { type: 'permission', allowed: true, alwaysAllow: true, options: { persistent: true }, browserActionDigest: 'digest-card-buttons-6', browserActionPhase: 'awaiting_authorization' },
      { type: 'permission', allowed: false, alwaysAllow: false, browserActionDigest: 'digest-card-buttons-6', browserActionPhase: 'awaiting_authorization' },
    ])
  })

  it('a request without card falls back to the legacy layout', () => {
    renderCard(makeRequest('card-legacy-7', null))

    // Legacy copy, zero changes: legacy title + 「允许本次」 button, no details toggle
    expect(screen.getByText('确认浏览器操作')).toBeDefined()
    expect(screen.getByText('允许本次')).toBeDefined()
    expect(screen.getByText('请核对本次操作的具体对象和后果。')).toBeDefined()
    expect(screen.queryByText('技术细节')).toBeNull()
    expect(screen.queryByText('点击「许个愿」')).toBeNull()
  })

  it('page text containing braces or markup renders literally', () => {
    const { container } = renderCard(makeRequest('card-text-8', localCard({
      main: { key: 'click', target: '<img src=x onerror=alert(1)>' },
      facts: [
        { key: 'site', value: '127.0.0.1:8080' },
        { key: 'title', value: '页面 {占位} 与 <b>标记</b>' },
      ],
      command: 'click <img src=x onerror=alert(1)>',
    })))

    // Host/page strings never become HTML — i18n interpolation is unescaped
    // (setupI18n escapeValue:false) and React renders them as text nodes.
    expect(document.querySelector('img')).toBeNull()
    expect(document.querySelector('b')).toBeNull()
    const mainSentence = container.querySelector('p')?.textContent ?? ''
    expect(mainSentence).toContain('<img src=x onerror=alert(1)>')
    expect(container.textContent).toContain('页面 {占位} 与 <b>标记</b>')
    // i18n interpolation braces in page data are not treated as placeholders
    expect(container.textContent).toContain('{占位}')
  })

  it('tutorial anchors are preserved', () => {
    const { container } = renderCard(makeRequest('card-anchor-9', localCard()))
    expect(container.querySelector('[data-tutorial="permission-banner"]')).not.toBeNull()
    expect(allowButton()).not.toBeNull()
  })

  it('the measuring and visible instances share the expanded state', async () => {
    const user = userEvent.setup({ document: window.document })
    const longFactValue = '长'.repeat(140)
    const sharedRequest = makeRequest('card-share-10', localCard({
      main: { key: 'type', value: '小马' },
      facts: [{ key: 'target', value: longFactValue }],
      command: 'type 小马 --focus',
    }))

    // InputContainer mounts the card twice: a hidden measuring instance and
    // the visible instance, each with its own React root. The expansion state
    // must be ONE value for both.
    const measuring = render(
      createElement('div', { 'aria-hidden': 'true' },
        createElement(I18nextProvider, { i18n }, createElement(TypedBrowserActionRequest, { request: sharedRequest, onResponse: () => {} }))),
    )
    const visible = render(
      createElement(I18nextProvider, { i18n }, createElement(TypedBrowserActionRequest, { request: sharedRequest, onResponse: () => {} })),
    )
    const banners = document.querySelectorAll('[data-tutorial="permission-banner"]')
    expect(banners).toHaveLength(2)

    const toggles = Array.from(document.querySelectorAll('button')).filter(b => b.textContent === '技术细节')
    expect(toggles).toHaveLength(2)

    // Expand the details in the VISIBLE instance; the MEASURING instance must
    // follow, otherwise the measured height stays collapsed.
    await act(async () => {
      await user.click(toggles[1]!)
    })
    await waitFor(() => {
      for (const toggle of toggles) expect(toggle.getAttribute('aria-expanded')).toBe('true')
    })
    const regions = document.querySelectorAll('[role="region"]')
    expect(regions).toHaveLength(2)
    for (const region of Array.from(regions)) expect(region.textContent).toBe('type 小马 --focus')

    // Fact-field expansion is shared the same way.
    const expandLinks = Array.from(document.querySelectorAll('button')).filter(b => b.textContent === '展开')
    expect(expandLinks).toHaveLength(2)
    await act(async () => {
      await user.click(expandLinks[0]!)
    })
    await waitFor(() => {
      // Both instances show the full unclamped value and neither shows the link
      // (fact clamps are spans; the main sentence <p> keeps its own clamp)
      expect(document.querySelectorAll('span.line-clamp-2')).toHaveLength(0)
    })
    expect(measuring.container.textContent).toContain(longFactValue)
    expect(visible.container.textContent).toContain(longFactValue)
    expect(Array.from(document.querySelectorAll('button')).filter(b => b.textContent === '展开')).toHaveLength(0)
  })
})

// POO-378 rule 6 table coverage for the remaining verbs: each structured main
// renders its one-sentence copy with interpolated host data.
describe('BrowserActionPermissionRequest — main sentence mapping (rule 6/18)', () => {
  const cases: Array<{ id: string; name: string; card: Partial<BrowserActionCardType> & Pick<BrowserActionCardType, 'main'>; sentence: RegExp }> = [
    { id: 'main-click-position', name: 'clickPosition falls back to the position sentence', card: { main: { key: 'clickPosition' } }, sentence: /点击页面上的一个位置/ },
    { id: 'main-fill', name: 'fill names the target and the value', card: { main: { key: 'fill', target: '姓名', value: '小马' } }, sentence: /在「姓名」里输入「小马」/ },
    { id: 'main-fill-unnamed', name: 'fillUnnamed types at the current caret', card: { main: { key: 'fillUnnamed', value: '小马' } }, sentence: /在当前输入位置输入「小马」/ },
    { id: 'main-type', name: 'type types at the current caret', card: { main: { key: 'type', value: '小马' } }, sentence: /在当前输入位置输入「小马」/ },
    { id: 'main-select', name: 'select names the target and the option', card: { main: { key: 'select', target: '城市', value: '上海' } }, sentence: /在「城市」里选择「上海」/ },
    { id: 'main-select-unnamed', name: 'select without a target names the page list', card: { main: { key: 'select', target: '', value: '上海' } }, sentence: /在页面上的一个列表里选择「上海」/ },
    { id: 'main-paste', name: 'paste stays vague', card: { main: { key: 'paste' } }, sentence: /粘贴一段内容/ },
    { id: 'main-evaluate', name: 'evaluate names no script body', card: { main: { key: 'evaluate' } }, sentence: /在页面里运行一段脚本/ },
    { id: 'main-send', name: 'send names the recipient', card: { main: { key: 'send', recipient: '小马' } }, sentence: /发送消息给「小马」/ },
    { id: 'main-delete', name: 'delete names the object', card: { main: { key: 'delete', object: '草稿' } }, sentence: /删除「草稿」/ },
    { id: 'main-save', name: 'save names the object', card: { main: { key: 'save', object: '表单' } }, sentence: /保存或提交「表单」/ },
    { id: 'main-pay-symbol', name: 'pay formats a known currency as a symbol', card: { main: { key: 'pay', amount: '120.00', currency: 'USD' } }, sentence: /支付订单 \$120\.00/ },
    { id: 'main-pay-code', name: 'pay without a known currency keeps the code', card: { main: { key: 'pay', amount: '5', currency: 'AUD' } }, sentence: /支付订单 5 AUD/ },
    // POO-400: the five external-card keys. `count` stays a NUMBER so i18next
    // resolves the upload_one/upload_other suffixes.
    { id: 'main-drag', name: 'drag stays element-agnostic', card: { main: { key: 'drag' } }, sentence: /拖动页面元素/ },
    { id: 'main-navigate', name: 'navigate names the destination URL', card: { main: { key: 'navigate', url: 'https://www.example.com/login' } }, sentence: /打开 https:\/\/www\.example\.com\/login/ },
    { id: 'main-back', name: 'back names the history step', card: { main: { key: 'back' } }, sentence: /返回上一页/ },
    { id: 'main-forward', name: 'forward names the history step', card: { main: { key: 'forward' } }, sentence: /前进到下一页/ },
    { id: 'main-upload-one', name: 'upload renders the singular count', card: { main: { key: 'upload', count: 1 } }, sentence: /上传 1 个文件/ },
    { id: 'main-upload-many', name: 'upload renders the plural count', card: { main: { key: 'upload', count: 3 } }, sentence: /上传 3 个文件/ },
  ]

  for (const { id, name, card, sentence } of cases) {
    it(name, () => {
      const { container } = renderCard(makeRequest(id, localCard(card as Partial<BrowserActionCardType>)))
      expect(container.querySelector('p')?.textContent).toMatch(sentence)
    })
  }

  it('key composes modifiers in host order and uppercases single-char keys', () => {
    const { container } = renderCard(makeRequest('main-key-modifiers', localCard({
      // Review P3-B: real host data — modifiers always arrive in the host
      // order (control, alt, shift, meta) after `key s control+meta`.
      main: { key: 'key', value: 's', modifiers: ['control', 'meta'] },
    })))
    // meta is Cmd on macOS and Super elsewhere (registration-order dependent)
    expect(container.querySelector('p')?.textContent).toMatch(/按下 Ctrl\+(Cmd|Super)\+S/)
  })

  it('key without modifiers renders the plain key name', () => {
    const { container } = renderCard(makeRequest('main-key-plain', localCard({
      main: { key: 'key', value: 'Enter' },
    })))
    expect(container.querySelector('p')?.textContent).toBe('按下 Enter')
  })
})

// POO-400 rule 8/9: the external-page card — two buttons only (allow / deny,
// never a session or always-allow grant), the once scope note, fact rows of
// site/title (never the page body), and the FULL command (script / file paths)
// in the collapsed technical details.
describe('BrowserActionPermissionRequest — external page cards (POO-400 rules 8/9)', () => {
  // The page body is what an untrustworthy external page would leak into the
  // card if the host fence broke (host side: a page-level target carries the
  // first 500 chars of innerText). It must appear NOWHERE in the card. The
  // body travels in the legacy `fields` row (the old renderer renders that
  // array verbatim), so the not-contains assertions below are real: any
  // fallback to the legacy layout while a card is present turns them red.
  const pageBody = ('欢迎使用本产品，本页面包含大量不应出现在确认卡里的页面正文内容。'.repeat(17)).slice(0, 500)
  function externalCard(overrides: Partial<BrowserActionCardType> = {}): BrowserActionCardType {
    return {
      variant: 'external',
      main: { key: 'evaluate' },
      facts: [
        { key: 'site', value: 'bailian.console.aliyun.com' },
        { key: 'title', value: '模型服务与算力管理控制台' },
      ],
      command: 'evaluate document.querySelector("#panel").classList.add("collapsed")',
      scope: 'once',
      ...overrides,
    }
  }

  it('an external card renders two buttons and the once note — never an always-allow', () => {
    const { container } = renderCard(makeRequest('card-external-buttons-1', externalCard()))

    expect(screen.getByText('助手想在网页上执行一个操作，等你允许')).toBeDefined()
    expect(screen.getByText('在页面里运行一段脚本')).toBeDefined()
    expect(screen.getByText('bailian.console.aliyun.com')).toBeDefined()
    expect(screen.getByText('模型服务与算力管理控制台')).toBeDefined()
    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
    expect(screen.queryByText('始终允许')).toBeNull()
    expect(screen.getByText('仅这一次，不会记住')).toBeDefined()
    // The page body never enters the card.
    expect(container.textContent).not.toContain(pageBody)
  })

  it('upload details reveal every full file path untruncated', async () => {
    const user = userEvent.setup({ document: window.document })
    const command = 'upload @e7 /Users/test/Downloads/训练数据-2026-第一批.jsonl /Users/test/Downloads/训练数据-2026-第二批.jsonl /Users/test/Downloads/评测集-验证问题.xlsx'
    const { container } = renderCard(makeRequest('card-external-upload-2', externalCard({
      main: { key: 'upload', count: 3 },
      facts: [
        { key: 'site', value: 'bailian.console.aliyun.com' },
        { key: 'title', value: '模型服务与算力管理控制台' },
        { key: 'target', value: '数据集文件' },
      ],
      command,
    })))

    expect(container.querySelector('p')?.textContent).toBe('上传 3 个文件')
    const toggle = detailsToggle(container)
    await act(async () => {
      await user.click(toggle)
    })
    // Rule 9 (EXT-11): the full original paths, verbatim and untruncated.
    const region = document.getElementById('browser-action-details-card-external-upload-2')
    expect(region?.querySelector('.font-mono.whitespace-pre-wrap')?.textContent).toBe(command)
    expect(container.textContent).not.toContain(pageBody)
  })

  it('an external card never contains the page body (zh)', () => {
    // Poisoned fixture: the legacy `fields` row carries the 500-char page body
    // the old layout would render verbatim; the external card itself is clean.
    const { container } = renderCard(makeRequest('card-external-body-zh-3', externalCard({
      command: 'evaluate location.href + ";" + document.title',
    }), 'awaiting_authorization', [['目标', pageBody]]))
    // The card renders normally: main sentence, fact rows, buttons.
    expect(screen.getByText('在页面里运行一段脚本')).toBeDefined()
    expect(screen.getByText('bailian.console.aliyun.com')).toBeDefined()
    expect(screen.getByText('模型服务与算力管理控制台')).toBeDefined()
    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
    // The page body must appear NOWHERE in the DOM.
    expect(container.textContent).not.toContain(pageBody)
    expect(container.textContent).not.toContain('欢迎使用本产品')
  })

  it('an external card never contains the page body (en)', () => {
    i18n.changeLanguage?.('en')
    try {
      const { container } = renderCard(makeRequest('card-external-body-en-4', externalCard({
        command: 'evaluate location.href + ";" + document.title',
      }), 'awaiting_authorization', [['目标', pageBody]]))
      // Generic title + English evaluate sentence come from the real en pack.
      expect(screen.getByText('The assistant wants to perform an action on a web page and is waiting for your approval')).toBeDefined()
      expect(container.querySelector('p')?.textContent).toBe('Run a script on the page')
      expect(screen.getByText('bailian.console.aliyun.com')).toBeDefined()
      expect(screen.getByText('模型服务与算力管理控制台')).toBeDefined()
      expect(screen.getByText('Allow once')).toBeDefined()
      expect(screen.getByText("Don't allow")).toBeDefined()
      expect(container.textContent).not.toContain(pageBody)
      expect(container.textContent).not.toContain('欢迎使用本产品')
    } finally {
      i18n.changeLanguage?.('zh-Hans')
    }
  })

  it('upload count=2 resolves the Polish few plural from the real pl pack', () => {
    // Regression (POO-400 review): Polish plural rules are one/few/many/other
    // and integers 2-4 select `_few`. Without `upload_few` in pl.json the
    // card fell back to the English `upload_other` ("Upload 2 files").
    i18n.changeLanguage?.('pl')
    try {
      const { container } = renderCard(makeRequest('card-external-upload-pl-5', externalCard({
        main: { key: 'upload', count: 2 },
      })))
      expect(container.querySelector('p')?.textContent).toBe('Prześlij 2 pliki')
    } finally {
      i18n.changeLanguage?.('zh-Hans')
    }
  })

  it('upload count=5 resolves the Polish many plural from the real pl pack', () => {
    // Review N4: Polish selects `_many` for integers >= 5. Without
    // `upload_many` in pl.json the card fell back to the English
    // `upload_other` ("Upload 5 files").
    i18n.changeLanguage?.('pl')
    try {
      const { container } = renderCard(makeRequest('card-external-upload-pl-7', externalCard({
        main: { key: 'upload', count: 5 },
      })))
      expect(container.querySelector('p')?.textContent).toBe('Prześlij 5 plików')
    } finally {
      i18n.changeLanguage?.('zh-Hans')
    }
  })

  it('an unknown main key falls back to the position sentence, not an error boundary', () => {
    // Newer server, older renderer: a main.key this build does not know must
    // not crash the input area — the default branch reuses the position
    // sentence and the card stays interactive.
    const unknownMain = { key: 'teleport' } as unknown as BrowserActionCardType['main']
    const { container } = renderCard(makeRequest('card-external-unknown-main-6', externalCard({
      main: unknownMain,
    })))
    expect(container.querySelector('p')?.textContent).toBe('点击页面上的一个位置')
    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// POO-473 交付物 2/3: the recordable rememberable card renders the unified
// four-key set (允许一次 / 这次对话都允许 / 始终允许 / 不允许) whose answers
// ride the POO-472 channels (「这次对话都允许」= alwaysAllow, 「始终允许」=
// alwaysAllow + options.persistent). A credential card arrives with the input
// value ALREADY masked by the host presentation layer
// (browser-action-authorization → maskCredentialParts): main sentence and
// technical details show ●×8 only, and the plaintext can never leak through
// the legacy `fields` row because the new layout never renders it.
// ---------------------------------------------------------------------------
describe('BrowserActionPermissionRequest — POO-473 rememberable four-key card and credential masking', () => {
  function rememberableCard(overrides: Partial<BrowserActionCardType> = {}): BrowserActionCardType {
    return {
      variant: 'external',
      main: { key: 'click', target: '发布评论' },
      facts: [
        { key: 'site', value: 'community.example.com' },
        { key: 'title', value: '开发者社区' },
      ],
      command: 'click 「发布评论」',
      scope: 'rememberable',
      ...overrides,
    }
  }

  it('renders the four unified keys and the rememberable scope note', () => {
    renderCard(makeRequest('card-rememberable-1', rememberableCard()))

    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('这次对话都允许')).toBeDefined()
    expect(screen.getByText('始终允许')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
    expect(screen.getByText('「允许一次」只管本次；「这次对话都允许」管本次对话；「始终允许」以后都不问这个网站的这类操作，可在 设置 → 权限 收回')).toBeDefined()
    // The primary action anchor sits on 允许一次 (same anchor as every card).
    expect(allowButton()?.textContent).toContain('允许一次')
  })

  it('routes the four answers over the 472 channels: once, session, persistent, deny', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderCard(makeRequest('card-rememberable-2', rememberableCard()))

    await act(async () => {
      await user.click(allowButton())
    })
    await act(async () => {
      await user.click(screen.getByText('这次对话都允许'))
    })
    await act(async () => {
      await user.click(screen.getByText('始终允许'))
    })
    await act(async () => {
      await user.click(screen.getByText('不允许'))
    })

    expect(harness.responses).toEqual([
      { type: 'permission', allowed: true, alwaysAllow: false, browserActionDigest: 'digest-card-rememberable-2', browserActionPhase: 'awaiting_authorization' },
      { type: 'permission', allowed: true, alwaysAllow: true, browserActionDigest: 'digest-card-rememberable-2', browserActionPhase: 'awaiting_authorization' },
      { type: 'permission', allowed: true, alwaysAllow: true, options: { persistent: true }, browserActionDigest: 'digest-card-rememberable-2', browserActionPhase: 'awaiting_authorization' },
      { type: 'permission', allowed: false, alwaysAllow: false, browserActionDigest: 'digest-card-rememberable-2', browserActionPhase: 'awaiting_authorization' },
    ])
  })

  it('a credential card shows only masked values — face, details and never the legacy fields row', async () => {
    const user = userEvent.setup({ document: window.document })
    const plaintext = 'p@ssw0rd-明文'
    // The host (maskCredentialParts) sends the card with the value replaced by
    // ●×8 in main AND command. The legacy `fields` row is poisoned with the
    // plaintext exactly like the page-body fixture above: any fallback to the
    // legacy layout — or an unmasked host value reaching the face — turns red.
    const { container } = renderCard(makeRequest('card-credential-3', rememberableCard({
      main: { key: 'fill', target: '登录密码', value: '●●●●●●●●' },
      command: 'fill @e4 ●●●●●●●●',
      scope: 'once',
    }), 'awaiting_authorization', [['目标', plaintext]]))

    expect(screen.getByText('在「登录密码」里输入「●●●●●●●●」')).toBeDefined()
    const toggle = detailsToggle(container)
    await act(async () => {
      await user.click(toggle)
    })
    const region = document.getElementById('browser-action-details-card-credential-3')
    expect(region?.querySelector('.font-mono.whitespace-pre-wrap')?.textContent).toBe('fill @e4 ●●●●●●●●')
    // The plaintext appears NOWHERE in the card.
    expect(container.textContent).not.toContain(plaintext)
    // Credential cards are unrememberable: 允许一次 / 不允许 only.
    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
    expect(screen.queryByText('始终允许')).toBeNull()
    expect(screen.queryByText('这次对话都允许')).toBeNull()
  })
})
