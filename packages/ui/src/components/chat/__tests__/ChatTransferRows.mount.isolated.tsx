// POO-331 S5 — the TurnCard mount surface for the transfer result rows
// (D7 #1/#2). TurnCard itself drags the full markdown/pdfjs graph into the
// bundle (the pdf worker cannot load under bun), so the MOUNT — the adapter
// hook over the turn's activities plus the row mapping TurnCard renders at
// its bottom, in the 「参考了 N 项」 slot — is exercised through the exact
// component TurnCard mounts: <ChatTransferRows activities={sortedActivities} />.
//
// Covered here: a completed transfer tool message with a marker rides a row;
// done rides nothing (定案题1-B) while sibling rows still render; pending /
// errored / non-marker / non-transfer messages stay row-free; the source
// messages are read-only (the parser never mutates the turn); and the memo
// comparator's signature flips on an in-place「落定」rewrite.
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

const { render, screen, cleanup, fireEvent } = await import('@testing-library/react')
const { ChatTransferRows } = await import('../ChatTransferRow')
const { chatTransferMemoSignature } = await import('../chat-transfer-result')

type ActivityItem = {
  id: string
  type: string
  status: string
  toolName?: string
  content?: string
  timestamp: number
}

function transferTool(overrides: {
  id?: string
  status?: string
  toolName?: string
  content?: string
} = {}): ActivityItem {
  return {
    id: overrides.id ?? 'tool-1',
    type: 'tool',
    status: overrides.status ?? 'completed',
    toolName: overrides.toolName ?? 'install_project_skill',
    content: overrides.content,
    timestamp: 1,
  }
}

const AWAITING = `等待用户在输入区确认安装技能「部署助手」。本轮到此结束，不要重复调用本工具，也不要替用户决定。\nCHAT_TRANSFER_RESULT_V1 {"v":1,"transferId":"dt-1","kind":"install","status":"awaiting_user","conflict":{"existingName":"部署助手","existingVersion":2,"canDirectEdit":false}}`
const EXECUTING = `正在按你的选择安装…\nCHAT_TRANSFER_RESULT_V1 {"v":1,"transferId":"dt-1","kind":"install","status":"executing","choice":"overwrite"}`
const DONE = `已按用户的选择完成：技能「部署助手」安装成功（共 6 个文件），项目成员现在可以直接使用。\nCHAT_TRANSFER_RESULT_V1 {"v":1,"transferId":"dt-1","kind":"install","status":"done","choice":"install","installed":{"name":"部署助手","fileCount":6}}`
const FAILED = `技能没有装上（原因：目标名称仍被占用）。未修改项目里已有的技能；请把原因如实告诉用户，不要自动重试。\nCHAT_TRANSFER_RESULT_V1 {"v":1,"transferId":"dt-1","kind":"install","status":"failed","choice":"rename","reason":"slug_conflict","conflict":{"existingName":"部署助手","existingVersion":2,"canDirectEdit":false}}`

function mount(activities: ActivityItem[]) {
  return render(createElement(
    I18nextProvider,
    { i18n },
    createElement(ChatTransferRows, { activities }),
  ))
}

afterEach(() => {
  cleanup()
  i18n.changeLanguage('zh-Hans')
})

describe('ChatTransferRows mount — marker rows ride the tool messages', () => {
  it('a completed transfer tool message with an awaiting_user marker renders the row under the (absent) body', () => {
    mount([transferTool({ content: AWAITING })])
    expect(screen.getByTestId('chat-transfer-row')).toBeDefined()
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('等你确认')
  })

  it('the executing rewrite (awaiting_user → executing, 落定 re-send) re-renders the row copy', () => {
    mount([transferTool({ content: EXECUTING })])
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('正在安装…')
  })

  it('a failed terminal lands the named failure row', () => {
    mount([transferTool({ content: FAILED })])
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('技能「部署助手」安装失败')
  })

  it('multiple transfer messages render multiple rows in order', () => {
    mount([
      transferTool({ id: 'tool-a', content: AWAITING.replace('"transferId":"dt-1"', '"transferId":"dt-a"') }),
      transferTool({ id: 'tool-b', content: DONE.replace('"transferId":"dt-1"', '"transferId":"dt-b"') }),
      transferTool({ id: 'tool-c', content: FAILED.replace('"transferId":"dt-1"', '"transferId":"dt-c"') }),
    ])
    const rows = screen.getAllByTestId('chat-transfer-row')
    const toggles = screen.getAllByTestId('chat-transfer-toggle')
    expect(rows.length).toBe(2)
    expect(toggles[0]!.textContent).toBe('等你确认')
    expect(toggles[1]!.textContent).toBe('技能「部署助手」安装失败')
  })
})

describe('ChatTransferRows mount — done stays silent (定案题1-B)', () => {
  it('a lone done marker renders nothing', () => {
    const { container } = mount([transferTool({ content: DONE })])
    expect(container.querySelector('[data-testid="chat-transfer-row"]')).toBeNull()
    expect(container.childElementCount).toBe(0)
  })

  it('sibling rows survive a done message in the same turn', () => {
    mount([
      transferTool({ id: 'tool-a', content: EXECUTING }),
      transferTool({ id: 'tool-b', content: DONE }),
    ])
    const rows = screen.getAllByTestId('chat-transfer-row')
    expect(rows.length).toBe(1)
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('正在安装…')
  })
})

describe('ChatTransferRows mount — everything else stays row-free', () => {
  it('pending transfer tool (no result yet) renders nothing', () => {
    const { container } = mount([transferTool({ status: 'running', content: '' })])
    expect(container.querySelector('[data-testid="chat-transfer-row"]')).toBeNull()
    expect(container.childElementCount).toBe(0)
  })

  it('errored transfer tool renders nothing', () => {
    const { container } = mount([transferTool({ status: 'error', content: FAILED })])
    expect(container.querySelector('[data-testid="chat-transfer-row"]')).toBeNull()
  })

  it('plain tools, user/assistant text, and marker-less results render nothing', () => {
    const { container } = mount([
      transferTool({ toolName: 'Read', content: 'some file content' }),
      transferTool({ toolName: 'mcp__session__install_project_skill', content: '没有标记行的安装结果' }),
      { id: 'u-1', type: 'user', content: AWAITING, timestamp: 0 },
      { id: 'a-1', type: 'intermediate', content: DONE, timestamp: 2 },
    ])
    expect(container.childElementCount).toBe(0)
  })

  it('empty turn renders nothing', () => {
    const { container } = mount([])
    expect(container.childElementCount).toBe(0)
  })
})

describe('ChatTransferRows mount — the parser is read-only over the turn', () => {
  it('source activities are not mutated by rendering (the body text is untouched)', () => {
    const activities = [
      transferTool({ content: AWAITING }),
      { id: 'u-1', type: 'user', content: '帮我装一下', timestamp: 0 } as ActivityItem,
    ]
    const snapshot = JSON.stringify(activities)
    mount(activities)
    expect(JSON.stringify(activities)).toBe(snapshot)
    // The first-line model-facing text never leaks into the row DOM.
    expect(document.body.textContent).not.toContain('不要替用户决定')
  })
})

describe('TurnCard memo comparator seam (D7 #5) — signature flips on 落定', () => {
  it('awaiting_user → executing rewrite changes the signature; identical arrays do not', () => {
    const before = [transferTool({ content: AWAITING })]
    const after = [transferTool({ content: EXECUTING })]
    expect(chatTransferMemoSignature(before)).not.toEqual(chatTransferMemoSignature(after))
    expect(chatTransferMemoSignature(before)).toEqual(chatTransferMemoSignature([transferTool({ content: AWAITING })]))
  })
})

// ==========================================================================
// POO-332 T5 — the upload mount: progress snapshots join by toolUseId and
// host actions flow through to the row buttons.
// ==========================================================================
describe('POO-332 T5 — the upload mount with progress overlay + actions', () => {
  const UPLOAD_EXECUTING = `正在按你的选择上传…\nCHAT_TRANSFER_RESULT_V1 {"v":1,"transferId":"dt-up","kind":"upload","status":"executing","choice":"upload","total":2,"done":0,"failed":0,"skipped":0,"decisionKind":"upload_confirm"}`
  const UPLOAD_DONE = `已按用户的选择上传完成。\nCHAT_TRANSFER_RESULT_V1 {"v":1,"transferId":"dt-up","kind":"upload","status":"done","choice":"upload","total":1,"done":1,"failed":0,"skipped":0,"rows":[{"n":"a.md","s":10,"t":"done","a":"as-a","av":1}]}`

  function mountUpload(activities: Array<Record<string, unknown>>, extras: {
    progressByToolUseId?: Map<string, Record<string, unknown>>
    actions?: Record<string, unknown>
  } = {}) {
    return render(createElement(
      I18nextProvider,
      { i18n },
      createElement(ChatTransferRows, {
        activities: activities as never,
        progressByToolUseId: extras.progressByToolUseId as never,
        actions: extras.actions as never,
      }),
    ))
  }

  it('the live snapshot keys on the activity toolUseId — the collapsed line shows 正在传 done/total', () => {
    mountUpload(
      [{ id: 't1', type: 'tool', status: 'completed', toolName: 'upload_project_files', toolUseId: 'tu-up-1', content: UPLOAD_EXECUTING }],
      { progressByToolUseId: new Map([['tu-up-1', { toolUseId: 'tu-up-1', status: 'executing', total: 2, done: 1, failed: 0, skipped: 0, isTerminal: false }]]) },
    )
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('正在传 1/2')
  })

  it('a snapshot for ANOTHER toolUseId does not overlay this row; a terminal upload still renders its collapsed line', () => {
    mountUpload(
      [{ id: 't2', type: 'tool', status: 'completed', toolName: 'upload_project_files', toolUseId: 'tu-up-2', content: UPLOAD_DONE }],
      { progressByToolUseId: new Map([['tu-other', { toolUseId: 'tu-other', status: 'executing', total: 9, done: 3, failed: 0, skipped: 0, isTerminal: false }]]) },
    )
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('已传 1 项')
  })

  it('the retry/cancel actions wire through: clicking the failed row\'s 重试 calls onRetry with the marker transferId', () => {
    const retryIds: string[] = []
    const cancelIds: string[] = []
    mountUpload(
      [{
        id: 't3', type: 'tool', status: 'completed', toolName: 'upload_project_files', toolUseId: 'tu-up-3',
        content: `上传完成了一部分。\nCHAT_TRANSFER_RESULT_V1 {"v":1,"transferId":"dt-part","kind":"upload","status":"partial","choice":"upload","total":2,"done":1,"failed":1,"skipped":0,"retryable":true,"rows":[{"n":"a.md","t":"done"},{"n":"b.md","t":"failed","r":"service_unavailable"}]}`,
      }],
      { actions: { onRetry: (id: string) => retryIds.push(id), onCancel: (id: string) => cancelIds.push(id) } },
    )
    expect(screen.getByTestId('chat-transfer-toggle').textContent).toBe('已传 1 项，1 项失败')
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    fireEvent.click(screen.getByTestId('chat-transfer-retry'))
    expect(retryIds).toEqual(['dt-part'])
    expect(cancelIds).toEqual([])
  })

  it('the executing upload cancel button calls onCancel with the marker transferId', () => {
    const cancelIds: string[] = []
    mountUpload(
      [{ id: 't4', type: 'tool', status: 'completed', toolName: 'upload_project_files', toolUseId: 'tu-up-4', content: UPLOAD_EXECUTING }],
      { actions: { onCancel: (id: string) => cancelIds.push(id) } },
    )
    fireEvent.click(screen.getByTestId('chat-transfer-toggle'))
    fireEvent.click(screen.getByTestId('chat-transfer-cancel'))
    expect(cancelIds).toEqual(['dt-up'])
  })
})
