// POO-331 S5 — the transfer result row, in isolation (parser → view model →
// render). Collapsed copy per status (D7 #7 skill column), expanded reason /
// manifest summary, the 定案题1-B done-null rule, and the D7 #10 testids.
import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()
// The zh literals (「等你确认」/「正在安装…」/「未安装」…) ARE the Spec
// strings under test — pin the locale like ProjectReferencesRow does.
i18n.changeLanguage('zh-Hans')

const { render, screen, fireEvent, cleanup } = await import('@testing-library/react')
const { ChatTransferRow } = await import('../ChatTransferRow')
const { buildChatTransferRowModels } = await import('../chat-transfer-result')

type ChatTransferRowModel = import('../chat-transfer-result').ChatTransferRowModel

function model(overrides: Partial<ChatTransferRowModel> = {}): ChatTransferRowModel {
  return {
    key: 'msg-1',
    transferId: 'dt-1',
    kind: 'install',
    status: 'awaiting_user',
    items: [],
    ...overrides,
  }
}

function row(overrides: Partial<ChatTransferRowModel> = {}) {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(ChatTransferRow, { model: model(overrides) }),
  )
}

afterEach(() => {
  cleanup()
  i18n.changeLanguage('zh-Hans')
})

describe('ChatTransferRow — collapsed copy per status (D7 #7 skill column)', () => {
  it('awaiting_user → 「等你确认」', () => {
    render(row({ status: 'awaiting_user' }))
    expect(screen.getByTestId('chat-transfer-row')).toBeDefined()
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('等你确认')
    expect(screen.queryByTestId('chat-transfer-list')).toBeNull()
  })

  it('executing → 「正在安装…」', () => {
    render(row({ status: 'executing' }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('正在安装…')
  })

  it('failed with a name → 「技能「X」安装失败」; without a name → the name-less copy', () => {
    const { container } = render(row({ status: 'failed', name: '部署助手', reason: 'slug_conflict' }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('技能「部署助手」安装失败')

    cleanup()
    const bare = render(row({ status: 'failed', reason: 'not_authorized' }))
    expect(bare.container).not.toBeNull()
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('技能安装失败')
    void container
  })

  it('cancelled → 「未安装」; expired → 「未安装 · 确认已失效」; interrupted → 「安装未完成 · 应用中途退出」', () => {
    render(row({ status: 'cancelled' }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('未安装')
    cleanup()
    render(row({ status: 'expired' }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('未安装 · 确认已失效')
    cleanup()
    render(row({ status: 'interrupted' }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('安装未完成 · 应用中途退出')
  })
})

describe('ChatTransferRow — 定案题1-B: done renders NOTHING', () => {
  it('done → null (no row, no toggle, no list)', () => {
    const { container } = render(row({
      status: 'done',
      name: '部署助手',
      installed: { name: '部署助手', fileCount: 6 },
    }))
    expect(container.querySelector('[data-testid="chat-transfer-row"]')).toBeNull()
    expect(container.querySelector('[data-testid="chat-transfer-toggle"]')).toBeNull()
    expect(container.querySelector('[data-testid="chat-transfer-list"]')).toBeNull()
    expect(container.childElementCount).toBe(0)
  })

  it('the end-to-end fixture: a done marker parses to a model that renders nothing', () => {
    const models = buildChatTransferRowModels([{
      id: 'msg-9',
      type: 'tool',
      status: 'completed',
      toolName: 'install_project_skill',
      content: '已按用户的选择完成：技能「部署助手」安装成功（共 6 个文件），项目成员现在可以直接使用。\nCHAT_TRANSFER_RESULT_V1 {"v":1,"transferId":"dt-9","kind":"install","status":"done","choice":"install","installed":{"name":"部署助手","fileCount":6}}',
    }])
    expect(models).toHaveLength(1)
    expect(models[0]!.status).toBe('done')
    expect(models[0]!.installed).toEqual({ name: '部署助手', fileCount: 6 })
    const { container } = render(row(models[0]))
    expect(container.childElementCount).toBe(0)
  })
})

describe('ChatTransferRow — expanded detail (D7 #7 展开)', () => {
  it('failed: expands to the fixed-vocabulary reason copy (词表取文案)', () => {
    render(row({ status: 'failed', name: '部署助手', reason: 'slug_conflict' }))
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    const list = screen.getByTestId('chat-transfer-list')
    expect(list).toBeDefined()
    expect(list.textContent).toContain('目标名称仍被占用')
    expect(list.textContent).not.toContain('server 500')
  })

  it('cancelled with a reason shows it; without one the expansion is empty', () => {
    render(row({ status: 'cancelled', reason: 'not_authorized' }))
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    expect(screen.getByTestId('chat-transfer-list').textContent).toContain('当前权限或登录状态不允许安装')
    cleanup()
    render(row({ status: 'cancelled' }))
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    expect(screen.queryByTestId('chat-transfer-list')).toBeNull()
  })

  it('awaiting_user/executing/expired/interrupted: expansion lists the manifest rows the producer wrote', () => {
    render(row({
      status: 'awaiting_user',
      items: [
        { name: 'SKILL.md', size: 1024, state: 'ready' },
        { name: 'scripts/run.sh', size: 256, state: 'ready', reason: 'executable' },
      ],
    }))
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    const list = screen.getByTestId('chat-transfer-list')
    expect(list.textContent).toContain('SKILL.md')
    expect(list.textContent).toContain('scripts/run.sh · executable')
    expect(screen.getByTestId('chat-transfer-item-0')).toBeDefined()
    expect(screen.getByTestId('chat-transfer-item-1')).toBeDefined()
    // Collapse again on the second toggle.
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    expect(screen.queryByTestId('chat-transfer-list')).toBeNull()
  })

  it('executing with no manifest rows: toggle works, no empty list renders', () => {
    render(row({ status: 'executing' }))
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    expect(screen.queryByTestId('chat-transfer-list')).toBeNull()
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    expect(screen.queryByTestId('chat-transfer-list')).toBeNull()
  })
})

describe('ChatTransferRow — no retry button (P11 retry is the upload form, POO-332)', () => {
  it('failed row renders no retry/cancel affordance', () => {
    render(row({ status: 'failed', name: '部署助手', reason: 'service_unavailable' }))
    expect(screen.queryByTestId('chat-transfer-retry')).toBeNull()
    expect(screen.queryByTestId('chat-transfer-cancel')).toBeNull()
    expect(screen.getByTestId('chat-transfer-row').querySelectorAll('button').length).toBe(1)
  })
})
