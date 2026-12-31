import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type {
  SubAgentDeleteRequest,
  SubAgentListResult,
  SubAgentSaveRequest,
  SubAgentSaveResult,
  SubAgentSetEnabledRequest,
  SubAgentSummary,
} from '../../../shared/sub-agent-types'

// Runs in its OWN bun process (isolated suite).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

// ── POO-613 C5b: the hook's pinned data-flow branches ────────────────────────
// 成功 / 失败 / 冲突 / 只读 / （设备级数据——无任何登录态前提，登出同路径）。

// ── window.electronAPI seam ─────────────────────────────────────────────────────
const listMock = mock(async (): Promise<SubAgentListResult> => emptyList())
const saveMock = mock(async (_request: SubAgentSaveRequest): Promise<SubAgentSaveResult> => {
  throw new Error('not wired in this test')
})
const setEnabledMock = mock(async (_request: SubAgentSetEnabledRequest): Promise<SubAgentSaveResult> => {
  throw new Error('not wired in this test')
})
const deleteMock = mock(async (_request: SubAgentDeleteRequest): Promise<{ revision: number }> => {
  throw new Error('not wired in this test')
})

function codedError(code: string): Error {
  // The context-bridge carriage: code rides INSIDE the message (see
  // shared/rpc-error-bridge — the shape readRpcErrorCode decodes).
  const error = new Error(`polo-rpc-code:${code}:stub`)
  ;(error as { code?: string }).code = code
  return error
}

function emptyList(): SubAgentListResult {
  return { official: [], user: [], revision: 0, storeState: 'ok' }
}

const officialEntry = (name: string): SubAgentSummary => ({
  id: 'ag-official0',
  name,
  description: 'official entry',
  tier: 'runner',
  tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls'] },
  brief: 'official brief',
  enabled: true,
  source: 'builtin',
  createdAt: 0,
  shadowed: false,
})

const userEntry = (overrides: Partial<SubAgentSummary> = {}): SubAgentSummary => ({
  id: 'usr_abcdef0123',
  name: '合同核对员',
  description: '核对合同缺项与风险',
  tier: 'gatekeeper',
  tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls'] },
  brief: '按清单逐项核对',
  enabled: true,
  source: 'user',
  createdAt: 1_700_000_000_000,
  shadowed: false,
  ...overrides,
})

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    subAgentsList: listMock,
    subAgentsSave: saveMock,
    subAgentsSetEnabled: setEnabledMock,
    subAgentsDelete: deleteMock,
  },
})

// ── Harness ──────────────────────────────────────────────────────────────────
let useSubAgentsHook!: () => import('../useSubAgents').SubAgentsController
type Probe = {
  official: SubAgentSummary[]
  user: SubAgentSummary[]
  storeUnusable: boolean
  loading: boolean
  loadError: string | null
  saving: boolean
  pendingUndo: SubAgentSummary | null
  pendingUndoArmedAt: number
}
const rendered: Probe[] = []
let controller!: import('../useSubAgents').SubAgentsController

function Harness(): ReactNode {
  const value = useSubAgentsHook()
  controller = value
  rendered.push({
    official: value.official,
    user: value.user,
    storeUnusable: value.storeUnusable,
    loading: value.loading,
    loadError: value.loadError,
    saving: value.saving,
    pendingUndo: value.pendingUndo,
    pendingUndoArmedAt: value.pendingUndoArmedAt,
  })
  return createElement('div', {
    'data-testid': 'probe',
    onClick: () => void value.refresh(),
  })
}

const { render, cleanup, act } = await import('@testing-library/react')
const { useSubAgents } = await import('../useSubAgents') as typeof import('../useSubAgents')
useSubAgentsHook = useSubAgents

function renderHarness() {
  return render(createElement(I18nextProvider, { i18n }, createElement(Harness)))
}

/** A draft that passes the real draft ruler (publishable name, filled fields). */
const validDraft = {
  name: '周报整理员',
  description: '把一周会话记录整理成周报',
  tier: 'gatekeeper' as const,
  tools: { mode: 'custom' as const, names: ['read', 'grep', 'find', 'ls'] as const },
  brief: '每周五按固定模板整理',
  enabled: true,
}

/** Narrow + assert an invalid outcome's issue list in one step. */
function expectInvalidIssues(
  outcome: import('../useSubAgents').SaveSubAgentOutcome,
  issues: import('../../../shared/sub-agent-types').SubAgentIssue[],
): void {
  expect(outcome.status).toBe('invalid')
  if (outcome.status !== 'invalid') throw new Error('expected an invalid outcome')
  expect(outcome.issues).toEqual(issues)
}

beforeEach(() => {
  listMock.mockImplementation(async () => emptyList())
  listMock.mockClear()
  saveMock.mockClear()
  setEnabledMock.mockClear()
  deleteMock.mockClear()
  rendered.length = 0
})

afterEach(() => {
  cleanup()
})

describe('useSubAgents — load', () => {
  it('mount loads the list; storeState ok keeps the page writable', async () => {
    listMock.mockImplementation(async () => ({
      official: [officialEntry('探查')],
      user: [userEntry()],
      revision: 3,
      storeState: 'ok',
    }))
    renderHarness()
    await act(async () => {})
    const last = rendered[rendered.length - 1]!
    expect(last.official).toHaveLength(1)
    expect(last.user).toHaveLength(1)
    expect(last.loading).toBe(false)
    expect(last.loadError).toBeNull()
    expect(last.storeUnusable).toBe(false)
    expect(listMock).toHaveBeenCalledTimes(1)
  })

  it('load failure exposes the code for the full-page error state; retry recovers', async () => {
    listMock.mockImplementation(async () => {
      throw codedError('CLIENT_DISCONNECTED')
    })
    renderHarness()
    await act(async () => {})
    expect(rendered[rendered.length - 1]!.loadError).toBe('CLIENT_DISCONNECTED')
    expect(rendered[rendered.length - 1]!.loading).toBe(false)

    listMock.mockImplementation(async () => ({
      official: [officialEntry('探查')],
      user: [],
      revision: 1,
      storeState: 'ok',
    }))
    await act(async () => {
      await controller.refresh()
    })
    expect(rendered[rendered.length - 1]!.loadError).toBeNull()
    expect(rendered[rendered.length - 1]!.official).toHaveLength(1)
  })

  it('storeState non-ok flags the whole page read-only', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), storeState: 'corrupt' }))
    renderHarness()
    await act(async () => {})
    expect(rendered[rendered.length - 1]!.storeUnusable).toBe(true)
  })
})

describe('useSubAgents — save', () => {
  it('client-side draft issues block the request entirely', async () => {
    renderHarness()
    await act(async () => {})
    const outcome = await act(async () =>
      controller.saveDraft({ ...validDraft, name: '  ' }))
    expect(outcome).toEqual({
      status: 'invalid',
      issues: [{ field: 'name', reason: 'name_required' }],
    })
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('a taken name is caught client-side against the other user entries', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), user: [userEntry()] }))
    renderHarness()
    await act(async () => {})
    const outcome = await act(async () =>
      controller.saveDraft({ ...validDraft, name: '合同核对员' }))
    expectInvalidIssues(outcome, [{ field: 'name', reason: 'duplicate_name' }])
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('official names are reserved client-side (same face the store compares)', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), official: [officialEntry('探查')] }))
    renderHarness()
    await act(async () => {})
    const outcome = await act(async () =>
      controller.saveDraft({ ...validDraft, name: '探查' }))
    expectInvalidIssues(outcome, [{ field: 'name', reason: 'reserved_name' }])
  })

  it('a padded name is trimmed before the ruler AND the wire (" abc " saves as abc)', async () => {
    renderHarness()
    await act(async () => {})
    saveMock.mockImplementation(async (request) => {
      // 落盘口径（审查 R6）：请求载荷里的名字已去两端空白，草稿尺看到的
      // 也是 trim 后的名字（否则空格填充名会绕过重复/保留比较）。
      expect(request.name).toBe('abc')
      return { ok: true, agent: userEntry({ id: 'usr_trimmed0001', name: 'abc' }), revision: 1 }
    })
    const outcome = await act(async () => controller.saveDraft({ ...validDraft, name: '  abc  ' }))
    expect(outcome.status).toBe('saved')
  })

  it('ok:true patches local state with agent + revision and never refetches', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), revision: 5, user: [userEntry()] }))
    renderHarness()
    await act(async () => {})
    const saved = userEntry({ id: 'usr_9999999999', name: validDraft.name, description: validDraft.description, brief: validDraft.brief })
    saveMock.mockImplementation(async (request) => {
      expect(request.expectedRevision).toBe(5)
      expect(request.id).toBeUndefined()
      return { ok: true, agent: saved, revision: 6 }
    })
    const outcome = await act(async () => controller.saveDraft(validDraft))
    expect(outcome).toEqual({ status: 'saved', agent: saved })
    const last = rendered[rendered.length - 1]!
    expect(last.user.map(entry => entry.id)).toContain('usr_9999999999')
    expect(listMock).toHaveBeenCalledTimes(1)
    // The adopted revision rides into the NEXT write.
    setEnabledMock.mockImplementation(async () => ({
      ok: true, agent: saved, revision: 7,
    }))
    await act(async () => {
      await controller.setEnabled('usr_9999999999', false)
    })
    expect(setEnabledMock.mock.calls[0]![0].expectedRevision).toBe(6)
  })

  it('ok:false surfaces the server issues and adopts the returned revision', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), revision: 2 }))
    renderHarness()
    await act(async () => {})
    saveMock.mockImplementation(async () => ({
      ok: false,
      issues: [{ field: 'name', reason: 'reserved_name' }],
      revision: 3,
    }))
    const outcome = await act(async () => controller.saveDraft(validDraft))
    expect(outcome).toEqual({
      status: 'invalid',
      issues: [{ field: 'name', reason: 'reserved_name' }],
    })
    saveMock.mockImplementation(async () => ({
      ok: true, agent: userEntry(), revision: 4,
    }))
    await act(async () => {
      await controller.saveDraft(validDraft)
    })
    expect(saveMock.mock.calls[1]![0].expectedRevision).toBe(3)
  })

  it('revision conflict returns the code AND refetches the list', async () => {
    renderHarness()
    await act(async () => {})
    expect(listMock).toHaveBeenCalledTimes(1)
    saveMock.mockImplementation(async () => {
      throw codedError('SUB_AGENTS_REVISION_CONFLICT')
    })
    const outcome = await act(async () => controller.saveDraft(validDraft))
    expect(outcome).toEqual({ status: 'error', errorCode: 'SUB_AGENTS_REVISION_CONFLICT' })
    expect(listMock).toHaveBeenCalledTimes(2)
  })
})

describe('useSubAgents — toggle / delete / undo', () => {
  it('setEnabled patches the entry in place; a failure returns the code', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), revision: 1, user: [userEntry()] }))
    renderHarness()
    await act(async () => {})
    setEnabledMock.mockImplementation(async (request) => {
      expect(request).toEqual({
        id: 'usr_abcdef0123',
        enabled: false,
        expectedRevision: 1,
      })
      return {
        ok: true,
        agent: userEntry({ enabled: false }),
        revision: 2,
      }
    })
    const code = await act(async () => controller.setEnabled('usr_abcdef0123', false))
    expect(code).toBeNull()
    expect(rendered[rendered.length - 1]!.user[0]!.enabled).toBe(false)

    setEnabledMock.mockImplementation(async () => {
      throw codedError('SUB_AGENTS_OFFLINE_READ_ONLY')
    })
    const failed = await act(async () => controller.setEnabled('usr_abcdef0123', true))
    expect(failed).toBe('SUB_AGENTS_OFFLINE_READ_ONLY')
  })

  it('concurrent toggles serialize: the second request reads the revision the first advanced to (审查 R4)', async () => {
    listMock.mockImplementation(async () => ({
      ...emptyList(),
      revision: 1,
      user: [userEntry(), userEntry({ id: 'usr_second0001', name: '周报整理员' })],
    }))
    renderHarness()
    await act(async () => {})
    // Fire both toggles WITHOUT awaiting the first — the write queue must
    // execute them in call order, so the second one reads the ADVANCED
    // revision instead of a stale stamp (stale stamp ⇒ guaranteed
    // REVISION_CONFLICT ⇒ misleading「在别处被修改」banner). Requests are
    // captured and asserted after the fact: an in-mock expect would be
    // swallowed by the hook's own catch and the test would go green on the
    // pre-fix code.
    const requests: SubAgentSetEnabledRequest[] = []
    setEnabledMock.mockImplementation(async (request) => {
      requests.push({ ...request })
      if (request.id === 'usr_abcdef0123') {
        return { ok: true, agent: userEntry({ enabled: false }), revision: 2 }
      }
      return { ok: true, agent: userEntry({ id: 'usr_second0001', name: '周报整理员', enabled: false }), revision: 3 }
    })
    const codes = await act(async () => Promise.all([
      controller.setEnabled('usr_abcdef0123', false),
      controller.setEnabled('usr_second0001', false),
    ]))
    expect(codes).toEqual([null, null])
    expect(requests).toEqual([
      { id: 'usr_abcdef0123', enabled: false, expectedRevision: 1 },
      { id: 'usr_second0001', enabled: false, expectedRevision: 2 },
    ])
  })

  it('delete removes the entry and arms the undo bar with its window stamp (审查 R3)', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), revision: 4, user: [userEntry()] }))
    renderHarness()
    await act(async () => {})
    deleteMock.mockImplementation(async (request) => {
      expect(request).toEqual({ id: 'usr_abcdef0123', expectedRevision: 4 })
      return { revision: 5 }
    })
    const code = await act(async () => controller.removeAgent('usr_abcdef0123'))
    expect(code).toBeNull()
    const last = rendered[rendered.length - 1]!
    expect(last.user).toHaveLength(0)
    expect(last.pendingUndo?.id).toBe('usr_abcdef0123')
    // The arm stamp is set exactly once at arm time (the undo window's
    // deadline derives from it) and is NOT re-armed by later hook activity
    // (refresh below) — re-renders must not extend the window.
    const armedAt = last.pendingUndoArmedAt
    expect(armedAt).toBeGreaterThan(0)
    await act(async () => {
      await controller.refresh()
    })
    expect(rendered[rendered.length - 1]!.pendingUndoArmedAt).toBe(armedAt)
    expect(rendered[rendered.length - 1]!.pendingUndo?.id).toBe('usr_abcdef0123')
  })

  it('undo re-saves the deleted content WITHOUT the id, enabled, at the new revision', async () => {
    const entry = userEntry()
    listMock.mockImplementation(async () => ({ ...emptyList(), revision: 4, user: [entry] }))
    renderHarness()
    await act(async () => {})
    deleteMock.mockImplementation(async () => ({ revision: 5 }))
    await act(async () => {
      await controller.removeAgent('usr_abcdef0123')
    })
    saveMock.mockImplementation(async (request) => {
      expect(request.id).toBeUndefined()
      expect(request.name).toBe(entry.name)
      expect(request.description).toBe(entry.description)
      expect(request.brief).toBe(entry.brief)
      expect(request.tools).toEqual(entry.tools)
      expect(request.enabled).toBe(true)
      expect(request.expectedRevision).toBe(5)
      return { ok: true, agent: userEntry({ id: 'usr_newid00001' }), revision: 6 }
    })
    const outcome = await act(async () => controller.undoDelete())
    expect(outcome?.status).toBe('saved')
    const last = rendered[rendered.length - 1]!
    expect(last.pendingUndo).toBeNull()
    expect(last.user.map(entry => entry.id)).toEqual(['usr_newid00001'])
  })

  it('undo with a retaken name surfaces duplicate_name AND KEEPS the bar armed for retry (审查 R1)', async () => {
    const entry = userEntry()
    listMock.mockImplementation(async () => ({
      ...emptyList(),
      revision: 4,
      user: [entry, userEntry({ id: 'usr_otheruser01', name: '周报整理员' })],
    }))
    renderHarness()
    await act(async () => {})
    deleteMock.mockImplementation(async () => ({ revision: 5 }))
    await act(async () => {
      await controller.removeAgent('usr_abcdef0123')
    })
    // The OTHER entry took the deleted name while the bar was up.
    saveMock.mockImplementation(async () => ({
      ok: false,
      issues: [{ field: 'name', reason: 'duplicate_name' }],
      revision: 6,
    }))
    const outcome = await act(async () => controller.undoDelete())
    expect(outcome).toEqual({
      status: 'invalid',
      issues: [{ field: 'name', reason: 'duplicate_name' }],
    })
    // 审查 R1：失败不清 pendingUndo——撤销条按它渲染，先清后存会让失败
    // 提示落在已卸载组件上全静默；条目保持删除态等待直接重试。
    expect(rendered[rendered.length - 1]!.pendingUndo?.id).toBe('usr_abcdef0123')

    // Retry (conflicting entry gone): undo succeeds and ONLY then the bar
    // clears.
    saveMock.mockImplementation(async () => ({
      ok: true, agent: userEntry({ id: 'usr_newid00001' }), revision: 7,
    }))
    const retry = await act(async () => controller.undoDelete())
    expect(retry?.status).toBe('saved')
    expect(rendered[rendered.length - 1]!.pendingUndo).toBeNull()
  })
})
