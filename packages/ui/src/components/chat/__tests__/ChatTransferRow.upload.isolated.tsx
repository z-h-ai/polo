// POO-332 T5 — the UPLOAD form of the transfer result row, in isolation.
// The D7 #7 upload column's collapsed copy (失败写在外面 — the failure count
// lives IN the line, Spec 默认方案 #10), the done upload's rendered line
// (丙卡出入 #5), the expanded list (file-page badges / retry / cancel / order
// / budget cap), and the live progress overlay (percent per row).
import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()
i18n.changeLanguage('zh-Hans')

const { render, screen, fireEvent, cleanup } = await import('@testing-library/react')
const { ChatTransferRow } = await import('../ChatTransferRow')
const { buildChatTransferRowModels } = await import('../chat-transfer-result')

type ChatTransferRowModel = import('../chat-transfer-result').ChatTransferRowModel
type ChatTransferProgressSnapshot = import('../chat-transfer-result').ChatTransferProgressSnapshot

function model(overrides: Partial<ChatTransferRowModel> = {}): ChatTransferRowModel {
  return {
    key: 'msg-up',
    transferId: 'dt-up',
    kind: 'upload',
    status: 'awaiting_user',
    items: [],
    ...overrides,
  }
}

function row(overrides: Partial<ChatTransferRowModel> = {}, props: { progress?: ChatTransferProgressSnapshot | null; actions?: Record<string, unknown> } = {}) {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(ChatTransferRow, {
      model: model(overrides),
      progress: props.progress,
      actions: props.actions,
    }),
  )
}

afterEach(() => {
  cleanup()
  i18n.changeLanguage('zh-Hans')
})

describe('ChatTransferRow upload — collapsed copy per status (D7 #7 upload column, 失败写在外面)', () => {
  it('awaiting_user → 「等你确认 · N 个文件」 (pending + conflict items count)', () => {
    render(row({
      status: 'awaiting_user',
      counts: { total: 8, done: 3, failed: 0, skipped: 1 },
      items: [
        { name: 'a.md', state: 'done' },
        { name: 'b.md', state: 'skipped', reason: 'hidden' },
        { name: 'c.md', state: 'pending' },
        { name: 'd.md', state: 'conflict' },
      ],
    }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('等你确认 · 2 个文件')
  })

  it('executing → 「正在传 done/total」 from the live snapshot; without one the fallback copy', () => {
    render(row({ status: 'executing' }, { progress: { toolUseId: 'tu-1', status: 'executing', total: 8, done: 3, failed: 0, skipped: 0, isTerminal: false } }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('正在传 3/8')
    cleanup()
    render(row({ status: 'executing', counts: { total: 8, done: 0, failed: 0, skipped: 0 } }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('正在上传…')
  })

  it('done → 「已传 N 项」; with skips 「已传 X 项，跳过 Y 项」 — and it RENDERS (丙卡出入 #5)', () => {
    const { container } = render(row({ status: 'done', counts: { total: 5, done: 5, failed: 0, skipped: 0 } }))
    expect(container.querySelector('[data-testid="chat-transfer-row"]')).not.toBeNull()
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('已传 5 项')
    cleanup()
    render(row({ status: 'done', counts: { total: 8, done: 6, failed: 0, skipped: 2 } }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('已传 6 项，跳过 2 项')
  })

  it('partial → 「已传 X 项，Y 项失败」 (failure count OUTSIDE, in the line); with skips adds the third part', () => {
    render(row({ status: 'partial', counts: { total: 8, done: 5, failed: 2, skipped: 0 } }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('已传 5 项，2 项失败')
    cleanup()
    render(row({ status: 'partial', counts: { total: 10, done: 5, failed: 2, skipped: 1 } }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('已传 5 项，2 项失败，跳过 1 项')
  })

  it('failed → 「N 项上传失败」; cancelled → 「已取消 · 已传 N 项」', () => {
    render(row({ status: 'failed', counts: { total: 3, done: 0, failed: 3, skipped: 0 } }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('3 项上传失败')
    cleanup()
    render(row({ status: 'cancelled', counts: { total: 8, done: 2, failed: 0, skipped: 0 } }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('已取消 · 已传 2 项')
  })

  it('expired → 「未上传 · 确认已失效」; interrupted → 「未传完 · 应用中途退出」 (upload wordings, not the install ones)', () => {
    render(row({ status: 'expired' }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('未上传 · 确认已失效')
    cleanup()
    render(row({ status: 'interrupted' }))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('未传完 · 应用中途退出')
  })
})

describe('ChatTransferRow upload — expanded list (D7 #8 order, badges, retry, cancel, budget)', () => {
  it('rows order 失败、未传、进行中、已完成、跳过; failed rows show the fixed-vocabulary reason + the retry button', () => {
    render(row({
      status: 'partial',
      counts: { total: 4, done: 1, failed: 1, skipped: 1 },
      retryable: true,
      items: [
        { name: 'a-done.md', state: 'done', assetId: 'as-a', version: 1 },
        { name: 'b-failed.md', state: 'failed', reason: 'service_unavailable' },
        { name: 'c-skip.md', state: 'skipped', reason: 'hidden' },
        { name: 'd-pending.md', state: 'pending' },
      ],
    }, { actions: { onRetry: () => { } } }))
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    const list = screen.getByTestId('chat-transfer-list')
    const texts = Array.from(list.querySelectorAll('li')).map(li => li.textContent)
    // 失败 → 未传 → 已完成 → 跳过 (the producer's failed row first).
    expect(texts[0]).toContain('b-failed.md')
    expect(texts[0]).toContain('服务暂不可用')
    expect(texts[1]).toContain('d-pending.md')
    expect(texts[1]).toContain('待上传')
    expect(texts[2]).toContain('a-done.md')
    // Retry rides the FAILED row only.
    expect(screen.getByTestId('chat-transfer-retry')).toBeDefined()
    expect(list.textContent).toContain('重试')
    cleanup()
    // Without a retry action the failed row shows the reason but no button.
    render(row({
      status: 'partial',
      items: [{ name: 'b.md', state: 'failed', reason: 'not_authorized' }],
    }))
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    expect(screen.queryByTestId('chat-transfer-retry')).toBeNull()
  })

  it('skipped items group by reason — one summary line then the items; the budget cap counts 「另有 N 项未列出」', () => {
    render(row({
      status: 'done',
      // 6 rows written, 12 total — 6 were dropped by the producer budget.
      counts: { total: 12, done: 1, failed: 0, skipped: 5 },
      items: [
        { name: 'a.md', state: 'done', assetId: 'as-a' },
        { name: 's1.md', state: 'skipped', reason: 'hidden' },
        { name: 's2.md', state: 'skipped', reason: 'hidden' },
        { name: 's3.md', state: 'skipped', reason: 'empty' },
        { name: 's4.md', state: 'skipped', reason: 'not_authorized' },
        { name: 's5.md', state: 'skipped', reason: 'dependency_dir' },
      ],
    }))
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    const list = screen.getByTestId('chat-transfer-list')
    expect(list.textContent).toContain('跳过 · 隐藏文件或不安全路径（2 项）')
    expect(list.textContent).toContain('跳过 · 空文件（1 项）')
    expect(list.textContent).toContain('当前权限或登录状态不允许安装')
    expect(list.textContent).toContain('依赖或构建目录')
    expect(screen.getByTestId('chat-transfer-more')).toBeDefined()
  })

  it('executing + expanded: the cancel button (collapsed shows NO cancel); file-page badges via the phase field', () => {
    render(row({
      status: 'executing',
      items: [
        { name: 'a.md', state: 'uploading', size: 100 },
        { name: 'b.md', state: 'pending' },
      ],
    }, {
      progress: {
        toolUseId: 'tu-1', status: 'executing', total: 2, done: 0, failed: 0, skipped: 0,
        rows: [{ n: 'a.md', s: 100, t: 'uploading', b: 45 }],
        isTerminal: false,
      },
      actions: { onCancel: () => { } },
    }))
    // Collapsed: no cancel.
    expect(screen.queryByTestId('chat-transfer-cancel')).toBeNull()
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    const list = screen.getByTestId('chat-transfer-list')
    expect(list.textContent).toContain('正在上传 45%')
    expect(screen.getByTestId('chat-transfer-cancel')).toBeDefined()
    cleanup()

    render(row({
      status: 'done',
      items: [
        { name: 'p.md', state: 'done', phase: 'processing' },
        { name: 'f.md', state: 'done', phase: 'failed' },
        { name: 'u.md', state: 'done', phase: 'unsupported' },
        { name: 'ok.md', state: 'done', assetId: 'as-ok', version: 3 },
      ],
    }, { actions: { onOpenAsset: () => { } } }))
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    const list2 = screen.getByTestId('chat-transfer-list')
    // POO-383 review F1: the processing badge uses the interpolation-free
    // `status.processingUnknown` key (no {{seconds}} on screen).
    expect(list2.textContent).toContain('处理中，大文件可能需要几分钟')
    expect(list2.textContent).toContain('处理失败')
    expect(list2.textContent).toContain('仅存储')
    // 就绪不显示 — the healthy row carries no badge; its name is a jump button
    // (the D7 #8 sort orders the done rows by name: f/ok/p/u → ok.md at index 1).
    expect(screen.getByTestId('chat-transfer-item-name-1')).toBeDefined()
  })

  it('done rows WITHOUT an open action render inert names', () => {
    render(row({
      status: 'done',
      items: [{ name: 'a.md', state: 'done', assetId: 'as-a', version: 1 }],
    }))
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    expect(screen.queryByTestId('chat-transfer-item-name-0')).toBeNull()
  })
})

describe('ChatTransferRow upload — the end-to-end fixture parses and renders', () => {
  it('a partial upload marker → the collapsed line carries the failure count', () => {
    const models = buildChatTransferRowModels([{
      id: 'msg-partial',
      type: 'tool',
      status: 'completed',
      toolName: 'upload_project_files',
      content: `上传完成了一部分。\nCHAT_TRANSFER_RESULT_V1 ${JSON.stringify({
        v: 1, transferId: 'dt-p', kind: 'upload', status: 'partial', choice: 'upload',
        total: 3, done: 2, failed: 1, skipped: 0, retryable: true,
        rows: [
          { n: 'a.md', s: 3, t: 'done', a: 'as-a', av: 1 },
          { n: 'b.md', s: 3, t: 'done', a: 'as-b', av: 1 },
          { n: 'c.md', s: 3, t: 'failed', r: 'service_unavailable' },
        ],
      })}`,
    }])
    expect(models).toHaveLength(1)
    render(row(models[0]))
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('已传 2 项，1 项失败')
  })

  it('skill regressions hold: a done INSTALL still renders nothing', () => {
    const { container } = render(row({
      key: 'msg-install',
      transferId: 'dt-i',
      kind: 'install',
      status: 'done',
      installed: { name: '部署助手', fileCount: 6 },
    }))
    expect(container.childElementCount).toBe(0)
  })
})
