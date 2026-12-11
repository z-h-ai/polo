// POO-331 S5 — the renderer-side CHAT_TRANSFER_RESULT_V1 parser + view-model
// builder. The marker string and payload shape are this file's TWIN of
// session-tools-core's chat-transfer-types.ts (no runtime import, D7 #2) —
// these fixtures are pinned against that producer shape on both sides.
import { describe, expect, it } from 'bun:test'
import {
  buildChatTransferRowModels,
  chatTransferMemoSignature,
  isChatTransferRowToolName,
  parseChatTransferResultMarker,
} from '../chat-transfer-result'

/** Fixture twin of the producer line: buildChatTransferMarkerLine output. */
function markerLine(payload: Record<string, unknown>): string {
  return `CHAT_TRANSFER_RESULT_V1 ${JSON.stringify(payload)}`
}

function toolActivity(overrides: {
  id?: string
  toolName?: string
  status?: string
  content?: string
} = {}) {
  return {
    id: overrides.id ?? 'msg-1',
    type: 'tool',
    status: overrides.status ?? 'completed',
    toolName: overrides.toolName ?? 'install_project_skill',
    content: overrides.content ?? `已按你的选择完成。\n${markerLine({ v: 1, transferId: 'dt-1', kind: 'install', status: 'done', installed: { name: '部署助手', fileCount: 6 } })}`,
    timestamp: 1,
  }
}

describe('parseChatTransferResultMarker — line parsing', () => {
  it('parses the trailing marker line of a tool result', () => {
    const payload = parseChatTransferResultMarker(toolActivity().content)
    expect(payload).not.toBeNull()
    expect(payload!.v).toBe(1)
    expect(payload!.transferId).toBe('dt-1')
    expect(payload!.kind).toBe('install')
    expect(payload!.status).toBe('done')
    expect(payload!.installed).toEqual({ name: '部署助手', fileCount: 6 })
  })

  it('returns the LAST valid marker line (bottom-up scan)', () => {
    const content = [
      '第一行说明',
      markerLine({ v: 1, transferId: 'dt-old', kind: 'install', status: 'awaiting_user' }),
      markerLine({ v: 1, transferId: 'dt-new', kind: 'install', status: 'executing' }),
    ].join('\n')
    expect(parseChatTransferResultMarker(content)!.transferId).toBe('dt-new')
  })

  it('ignores a malformed marker line and keeps scanning upward', () => {
    const content = [
      markerLine({ v: 1, transferId: 'dt-good', kind: 'install', status: 'done' }),
      `CHAT_TRANSFER_RESULT_V1 {"v":1,"transferId":"dt-bad"` + ' {broken json',
    ].join('\n')
    expect(parseChatTransferResultMarker(content)!.transferId).toBe('dt-good')
  })

  it('voids a wrong-shaped payload (bad status / non-1 v / unknown reason / bad rows)', () => {
    expect(parseChatTransferResultMarker(markerLine({ v: 2, transferId: 'dt', kind: 'install', status: 'done' }))).toBeNull()
    expect(parseChatTransferResultMarker(markerLine({ v: 1, transferId: 'dt', kind: 'install', status: 'exploded' }))).toBeNull()
    expect(parseChatTransferResultMarker(markerLine({ v: 1, transferId: '', kind: 'install', status: 'done' }))).toBeNull()
    expect(parseChatTransferResultMarker(markerLine({ v: 1, transferId: 'dt', kind: 'unzip', status: 'done' }))).toBeNull()
    expect(parseChatTransferResultMarker(markerLine({ v: 1, transferId: 'dt', kind: 'install', status: 'failed', reason: 'server_on_fire' }))).toBeNull()
    expect(parseChatTransferResultMarker(markerLine({ v: 1, transferId: 'dt', kind: 'install', status: 'done', rows: [{ n: '' }] }))).toBeNull()
    expect(parseChatTransferResultMarker(markerLine({ v: 1, transferId: 'dt', kind: 'install', status: 'done', installed: { name: '', fileCount: 1 } }))).toBeNull()
  })

  it('consults only the last 10,000 characters (tail window)', () => {
    const filler = 'x'.repeat(10_500)
    const valid = markerLine({ v: 1, transferId: 'dt-fresh', kind: 'install', status: 'awaiting_user' })
    // A marker buried BEYOND the tail window is not trusted.
    const buried = `CHAT_TRANSFER_RESULT_V1 {"v":1,"transferId":"dt-stale","kind":"install","status":"awaiting_user"}\n${filler}\n${valid}`
    expect(parseChatTransferResultMarker(buried)!.transferId).toBe('dt-fresh')
    // A marker whose JSON head was cut off by the window is voided.
    const truncated = `${filler}CHAT_TRANSFER_RESULT_V1 {"v":1,"transferId":"dt-cut"`
    expect(parseChatTransferResultMarker(truncated)).toBeNull()
  })

  it('returns null for absent/empty/non-string content', () => {
    expect(parseChatTransferResultMarker(undefined)).toBeNull()
    expect(parseChatTransferResultMarker(null)).toBeNull()
    expect(parseChatTransferResultMarker('')).toBeNull()
    expect(parseChatTransferResultMarker('no marker here')).toBeNull()
  })
})

describe('isChatTransferRowToolName — D7 #2 tool gate', () => {
  it('accepts the bare registry name and the session MCP prefix variant', () => {
    expect(isChatTransferRowToolName('install_project_skill')).toBe(true)
    expect(isChatTransferRowToolName('mcp__session__install_project_skill')).toBe(true)
  })

  it('rejects other tools, prefixes, and the upload tool (POO-332)', () => {
    expect(isChatTransferRowToolName('upload_project_files')).toBe(false)
    expect(isChatTransferToolNameCheck('mcp__session__upload_project_files')).toBe(false)
    expect(isChatTransferToolNameCheck('session__install_project_skill')).toBe(false)
    expect(isChatTransferToolNameCheck('Read')).toBe(false)
    expect(isChatTransferToolNameCheck(undefined)).toBe(false)
    expect(isChatTransferToolNameCheck('')).toBe(false)
  })

  function isChatTransferToolNameCheck(name: string | undefined): boolean {
    return isChatTransferRowToolName(name)
  }
})

describe('buildChatTransferRowModels — status → view model (D7 #7)', () => {
  it('produces one model per completed transfer tool message, in order', () => {
    const models = buildChatTransferRowModels([
      toolActivity({ id: 'm1', content: `等待确认。\n${markerLine({ v: 1, transferId: 'dt-a', kind: 'install', status: 'awaiting_user' })}` }),
      { id: 'u1', type: 'user', content: '装一下这个技能包' },
      toolActivity({ id: 'm2', toolName: 'mcp__session__install_project_skill', content: `执行中。\n${markerLine({ v: 1, transferId: 'dt-b', kind: 'install', status: 'executing' })}` }),
      toolActivity({ id: 'm3', content: '普通工具结果，无标记' }),
    ])
    expect(models.map(m => m.key)).toEqual(['m1', 'm2'])
    expect(models[0]).toMatchObject({ transferId: 'dt-a', status: 'awaiting_user', kind: 'install', items: [] })
    expect(models[1]).toMatchObject({ transferId: 'dt-b', status: 'executing' })
  })

  it('skips pending/running/errored/backgrounded transfer tools (only completed)', () => {
    for (const status of ['pending', 'running', 'error', 'backgrounded']) {
      expect(buildChatTransferRowModels([toolActivity({ status })])).toEqual([])
    }
  })

  it('carries the display name from installed (done) and from conflict (failed)', () => {
    const done = buildChatTransferRowModels([toolActivity({ content: `x\n${markerLine({ v: 1, transferId: 'dt', kind: 'install', status: 'done', installed: { name: '部署助手', fileCount: 6 } })}` })])[0]!
    expect(done.name).toBe('部署助手')
    expect(done.installed).toEqual({ name: '部署助手', fileCount: 6 })

    const failed = buildChatTransferRowModels([toolActivity({ content: `x\n${markerLine({ v: 1, transferId: 'dt', kind: 'install', status: 'failed', reason: 'slug_conflict', conflict: { existingName: '周报助手', existingVersion: 3, canDirectEdit: false } })}` })])[0]!
    expect(failed.name).toBe('周报助手')
    expect(failed.reason).toBe('slug_conflict')
    expect(failed.installed).toBeUndefined()

    // A failed payload with neither installed nor conflict has NO name.
    const bareFailed = buildChatTransferRowModels([toolActivity({ content: `x\n${markerLine({ v: 1, transferId: 'dt', kind: 'install', status: 'failed', reason: 'not_authorized' })}` })])[0]!
    expect(bareFailed.name).toBeUndefined()
    expect(bareFailed.reason).toBe('not_authorized')
  })

  it('carries the manifest rows the producer wrote (list summary)', () => {
    const model = buildChatTransferRowModels([toolActivity({
      content: `x\n${markerLine({
        v: 1, transferId: 'dt', kind: 'install', status: 'awaiting_user',
        rows: [
          { n: 'SKILL.md', s: 1024, t: 'ready' },
          { n: 'scripts/run.sh', s: 256, t: 'ready', r: 'executable' },
        ],
      })}`,
    })])[0]!
    expect(model.items).toEqual([
      { name: 'SKILL.md', size: 1024, state: 'ready' },
      { name: 'scripts/run.sh', size: 256, state: 'ready', reason: 'executable' },
    ])
  })

  it('maps every vocabulary status through the model', () => {
    for (const status of ['awaiting_user', 'executing', 'done', 'partial', 'failed', 'cancelled', 'expired', 'interrupted'] as const) {
      const model = buildChatTransferRowModels([toolActivity({ content: `x\n${markerLine({ v: 1, transferId: 'dt', kind: 'install', status })}` })])[0]!
      expect(model.status).toBe(status)
    }
  })

  it('returns empty (not throw) for absent input', () => {
    expect(buildChatTransferRowModels(undefined)).toEqual([])
    expect(buildChatTransferRowModels(null)).toEqual([])
    expect(buildChatTransferRowModels([])).toEqual([])
  })
})

describe('chatTransferMemoSignature — TurnCard memo comparator (D7 #5)', () => {
  it('changes when the marker line is rewritten in place (落定 re-send)', () => {
    const before = toolActivity({ content: `等待确认。\n${markerLine({ v: 1, transferId: 'dt', kind: 'install', status: 'awaiting_user' })}` })
    const after = { ...before, content: `正在安装。\n${markerLine({ v: 1, transferId: 'dt', kind: 'install', status: 'executing' })}` }
    expect(chatTransferMemoSignature([before])).not.toEqual(chatTransferMemoSignature([after]))
  })

  it('changes when the tool status flips (pending → completed)', () => {
    const pending = toolActivity({ status: 'running', content: '' })
    const done = toolActivity({ content: `x\n${markerLine({ v: 1, transferId: 'dt', kind: 'install', status: 'done' })}` })
    expect(chatTransferMemoSignature([pending])).not.toEqual(chatTransferMemoSignature([done]))
  })

  it('ignores non-transfer activities (empty signature)', () => {
    expect(chatTransferMemoSignature([toolActivity({ toolName: 'Read' })])).toBe('')
    expect(chatTransferMemoSignature([{ id: 'u', type: 'user', content: 'hi' }])).toBe('')
    expect(chatTransferMemoSignature([])).toBe('')
  })
})
