import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

/**
 * POO-260 U-C11 — the memory manage page Proof（memory-管理页测试）：
 * - 三分区（关于我的／在办的事／历史会话检索）＋类型筛选＋搜索可达；
 * - 详情抽屉（历史版本＋相关的 N 条默认展开）可达；编辑走 expectedRevision；
 * - 回收站常驻入口可达（恢复）；
 * - 整理记录区＋抑制清单可达（逐条解除抑制）；
 * - 页头开关：服务端裁决为准（响应值回写界面，不乐观翻面）；
 * - 管理页说明文案断言（三类来源＋不回填＋删号即删＋离企即删）；
 * - 故障态＝显式错误面＋重试（绝不把故障折叠成空列表）。
 */
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()
// 说明文案断言按 zh-Hans 原文钉（交底文案是原则 7 的如实边界，逐字校验）。
await i18n.changeLanguage('zh-Hans')

mock.module('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}))

type EntryShape = {
  id: string
  layer: string
  category: string
  origin: string
  title?: string
  body: string
  status: string
  revision: number
  contentVersion?: number
  sourceKind?: string
  updatedAt: string
  signals?: { neverHit?: boolean; possiblyStale?: boolean }
}

let script: {
  visible?: boolean
  capabilities?: Record<string, unknown>
  settings?: boolean
  updateSettingsResponse?: boolean
  entries?: EntryShape[]
  entriesFail?: { code: string; message: string }
  detail?: { entry: EntryShape; versions: { contentVersion?: number; items: Array<Record<string, unknown>> }; related: Array<Record<string, unknown>> }
  history?: Array<{ id: string; content: string; occurredAt: number; sessionTitle?: string; status: string }>
  historyFail?: { code: string; message: string }
  suppressions?: Array<{ id: string; matchKind: string; fingerprint: string; displayText: string; released?: boolean }>
  runs?: Array<Record<string, unknown>>
} = {}

const calls = {
  updateSettings: [] as boolean[],
  restored: [] as string[],
  trashed: [] as string[],
  released: [] as string[],
  historyTrashed: [] as string[],
}

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    memoryVisibility: async () => ({ visible: script.visible ?? false }),
    memoryCapabilities: async () => {
      if (script.capabilities === undefined) return { ok: false, code: 'not_signed_in', message: 'nope' }
      return { ok: true, data: script.capabilities }
    },
    memoryGetSettings: async () => ({ ok: true, data: { enabled: script.settings ?? true } }),
    memoryUpdateSettings: async (input: { enabled: boolean }) => {
      calls.updateSettings.push(input.enabled)
      // 服务端裁决：脚本里给什么回什么（测试页头开关不乐观翻面）；裁决值同
      // 步进 script.settings——PATCH 之后的 GET 与真实服务端一致（页面
      // toggleSwitch 成功后还会 loadHeader 重取）。
      script.settings = script.updateSettingsResponse ?? input.enabled
      return { ok: true, data: { enabled: script.settings } }
    },
    memoryListEntries: async (input: { status?: string; category?: string }) => {
      if (script.entriesFail) return { ok: false, code: script.entriesFail.code, message: script.entriesFail.message }
      const items = (script.entries ?? []).filter(entry => {
        if (input.status && entry.status !== input.status) return false
        if (input.category && entry.category !== input.category) return false
        return true
      })
      return { ok: true, data: { total: items.length, items, nextCursor: null } }
    },
    memoryEntryDetail: async (input: { entryId: string }) => {
      if (script.detail && script.detail.entry.id === input.entryId) return { ok: true, data: script.detail }
      return { ok: false, code: 'pm_not_found', message: 'nope' }
    },
    memoryUpdateEntry: async () => ({ ok: false, code: 'pm_validation_error', message: 'unused' }),
    memoryTrashEntry: async (input: { entryId: string }) => {
      calls.trashed.push(input.entryId)
      return { ok: true, data: null }
    },
    memoryRestoreEntry: async (input: { entryId: string }) => {
      calls.restored.push(input.entryId)
      return { ok: true, data: script.entries?.find(entry => entry.id === input.entryId) ?? null }
    },
    memoryRestoreEntryVersion: async () => ({ ok: true, data: script.detail?.entry ?? null }),
    memoryListHistory: async () => {
      if (script.historyFail) return { ok: false, code: script.historyFail.code, message: script.historyFail.message }
      return { ok: true, data: { digests: script.history ?? [], cursor: undefined, total: (script.history ?? []).length } }
    },
    memoryTrashHistory: async (input: { digestId: string }) => {
      calls.historyTrashed.push(input.digestId)
      return { ok: true, data: null }
    },
    memoryListSuppressions: async () => ({ ok: true, data: script.suppressions ?? [] }),
    memoryReleaseSuppression: async (input: { suppressionId: string }) => {
      calls.released.push(input.suppressionId)
      return { ok: true, data: null }
    },
    memoryListOrganizeRuns: async () => ({ ok: true, data: script.runs ?? [] }),
  },
})

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { MemoryManagePage } = await import('../MemoryManagePage')

const tree = (): ReactElement => createElement(I18nextProvider, { i18n }, createElement(MemoryManagePage))

const baseEntry = (overrides: Partial<EntryShape> = {}): EntryShape => ({
  id: 'e-1',
  layer: 'global',
  category: 'preference',
  origin: 'system',
  title: '沟通风格：简洁直接',
  body: '回答短、先结论、不寒暄。',
  status: 'active',
  revision: 3,
  contentVersion: 3,
  sourceKind: 'session',
  updatedAt: '2026-12-29T10:00:00.000Z',
  ...overrides,
})

beforeEach(() => {
  script = {}
  calls.updateSettings.length = 0
  calls.restored.length = 0
  calls.trashed.length = 0
  calls.released.length = 0
  calls.historyTrashed.length = 0
})

afterEach(() => {
  cleanup()
})

describe('U-C11 管理页分区/筛选/详情/回收站/整理记录/抑制清单', () => {
  it('三分区＋类型筛选＋条目卡可达；健康信号角标呈现', async () => {
    script.entries = [
      baseEntry({ id: 'e-1', category: 'preference' }),
      baseEntry({ id: 'e-2', category: 'preference', title: '旧偏好', signals: { neverHit: true, possiblyStale: true } }),
    ]
    script.capabilities = { featureEnabled: true, enabled: true, counts: { entries: 2, trashed: 1, history: 0 } }
    render(tree())
    // 关于我的分区（缺省）列出条目。
    await waitFor(() => expect(screen.getByTestId('memory-entry-card-e-1')).toBeTruthy())
    expect(screen.getByTestId('memory-entry-card-e-2')).toBeTruthy()
    // 健康信号角标（仅 e-2 带信号 → 1 条待确认）。
    await waitFor(() => expect(screen.getByTestId('memory-manage-health-badge')).toBeTruthy())
    expect(screen.getByTestId('memory-manage-health-badge').textContent).toContain('1')
    // 类型筛选：教训 → 列表为空（诚实空态）。
    fireEvent.click(screen.getByTestId('memory-manage-filter-lesson'))
    await waitFor(() => expect(screen.getByTestId('memory-entries-empty')).toBeTruthy())
    // 在办的事分区。
    fireEvent.click(screen.getByTestId('memory-manage-section-ongoing'))
    await waitFor(() => expect(screen.getByTestId('memory-manage-section-ongoing').getAttribute('aria-pressed')).toBe('true'))
    // 历史会话检索分区。
    fireEvent.click(screen.getByTestId('memory-manage-section-history'))
    await waitFor(() => expect(screen.getByTestId('memory-manage-section-history').getAttribute('aria-pressed')).toBe('true'))
  })

  it('历史会话检索：条目呈现＋移出检索范围可达', async () => {
    script.history = [
      { id: 'd-1', content: '我们上周定过接口方案', occurredAt: Date.now(), sessionTitle: '接口讨论', status: 'active' },
    ]
    render(tree())
    fireEvent.click(screen.getByTestId('memory-manage-section-history'))
    const item = await waitFor(() => screen.getByTestId('memory-history-item'))
    expect(item.textContent).toContain('我们上周定过接口方案')
    fireEvent.click(screen.getByTestId('memory-history-trash-d-1'))
    await waitFor(() => expect(calls.historyTrashed).toEqual(['d-1']))
  })

  it('详情抽屉：历史版本＋相关的 N 条默认展开；删除进回收站', async () => {
    script.entries = [baseEntry()]
    script.detail = {
      entry: baseEntry(),
      versions: {
        contentVersion: 3,
        items: [
          { version: 3, kind: 'edit' },
          { version: 2, kind: 'create' },
        ],
      },
      related: [{ id: 'rel-1', title: '输出语言：默认中文', body: '除非对方换了语言。', category: 'preference', origin: 'system', layer: 'global', status: 'active', revision: 1, updatedAt: '2026-12-28T00:00:00.000Z' }],
    }
    render(tree())
    fireEvent.click(await waitFor(() => screen.getByTestId('memory-entry-card-e-1')))
    // 「相关的 N 条」默认展开（标题计数＋条目可见）。
    const related = await waitFor(() => screen.getByTestId('memory-entry-detail-related'))
    expect(related.textContent).toContain('输出语言')
    // 历史版本（新→旧两行）＋逐版本回滚按钮可达。
    const versions = screen.getByTestId('memory-entry-detail-versions')
    expect(versions.textContent).toContain('v3')
    expect(versions.textContent).toContain('v2')
    expect(screen.getByTestId('memory-entry-detail-restore-version-2')).toBeTruthy()
    // 删除（进回收站）。
    fireEvent.click(screen.getByTestId('memory-entry-detail-trash'))
    await waitFor(() => expect(calls.trashed).toEqual(['e-1']))
  })

  it('回收站常驻入口：列表＋恢复可达（30 天可恢复）', async () => {
    script.capabilities = { featureEnabled: true, enabled: true, counts: { entries: 0, trashed: 1, history: 0 } }
    script.entries = [baseEntry({ id: 't-1', status: 'trashed', title: '被删的条目' })]
    render(tree())
    await waitFor(() => expect(screen.getByTestId('memory-manage-trash-button').textContent).toContain('1'))
    fireEvent.click(screen.getByTestId('memory-manage-trash-button'))
    await waitFor(() => expect(screen.getByTestId('memory-trash')).toBeTruthy())
    fireEvent.click(await waitFor(() => screen.getByTestId('memory-trash-restore-t-1')))
    await waitFor(() => expect(calls.restored).toEqual(['t-1']))
    // 计数徽标来自 capabilities.counts.trashed（返回后仍可校验）。
    fireEvent.click(screen.getByTestId('memory-trash').querySelector('[data-testid="memory-trash-back"]')!)
    await waitFor(() => expect(screen.getByTestId('memory-manage-trash-button').textContent).toContain('1'))
  })

  it('整理记录＋抑制清单（工具层可达；解除抑制）', async () => {
    script.runs = [{ id: 'run-1', status: 'applied', stats: { merged: 2, archived: 1, reminders: 1 }, reminders: [{ id: 'r-1', kind: 'possible_duplicate', entryIds: ['e-1'], note: '两条很接近' }] }]
    script.suppressions = [{ id: 's-1', matchKind: 'text', fingerprint: 'abc', displayText: '别再提醒我吃药', released: false }]
    render(tree())
    fireEvent.click(await waitFor(() => screen.getByTestId('memory-manage-tools-toggle')))
    await waitFor(() => expect(screen.getByTestId('memory-organize-run')).toBeTruthy())
    expect(screen.getByTestId('memory-organize-run').textContent).toContain('疑似重复')
    fireEvent.click(await waitFor(() => screen.getByTestId('memory-suppression-release-s-1')))
    await waitFor(() => expect(calls.released).toEqual(['s-1']))
  })
})

describe('U-C11 页头开关（服务端为准）与说明文案', () => {
  it('开关切换（确认路径）：初值 true→用户点关→服务端裁决 false→界面翻面', async () => {
    script.capabilities = { featureEnabled: true, enabled: true, counts: {} }
    script.settings = true
    script.entries = []
    // 用户点关 → 服务端裁决 false（确认）→ 界面随响应翻面。
    script.updateSettingsResponse = false
    render(tree())
    const sw = await waitFor(() => screen.getByTestId('memory-manage-switch') as HTMLInputElement)
    expect(sw.checked).toBe(true)
    fireEvent.click(sw)
    await waitFor(() => expect(calls.updateSettings).toEqual([false]))
    await waitFor(() => expect((screen.getByTestId('memory-manage-switch') as HTMLInputElement).checked).toBe(false))
  })

  it('开关切换：响应值回写界面（服务端裁决否决时界面不翻面）', async () => {
    script.capabilities = { featureEnabled: true, enabled: true, counts: {} }
    script.settings = false
    script.entries = []
    // 用户点开 → 服务端裁决 false（否决）→ 界面以响应为准保持关。
    script.updateSettingsResponse = false
    render(tree())
    const sw = await waitFor(() => screen.getByTestId('memory-manage-switch') as HTMLInputElement)
    expect(sw.checked).toBe(false)
    fireEvent.click(sw)
    await waitFor(() => expect(calls.updateSettings).toEqual([true]))
    await waitFor(() => expect((screen.getByTestId('memory-manage-switch') as HTMLInputElement).checked).toBe(false))
  })

  it('说明层如实列出：三类来源＋不回填＋删号即删＋离企即删', async () => {
    script.capabilities = { featureEnabled: true, enabled: true, counts: {} }
    script.entries = []
    render(tree())
    fireEvent.click(await waitFor(() => screen.getByTestId('memory-manage-disclosure-toggle')))
    const detail = await waitFor(() => screen.getByTestId('memory-manage-disclosure-detail'))
    const text = detail.textContent ?? ''
    // 三类备注来源上云。
    expect(text).toContain('三类本机备注来源')
    // 从现在开始记（不回填）。
    expect(text).toContain('从现在开始记')
    // 删号即删／离企即删。
    expect(text).toContain('删号即删')
    expect(text).toContain('离企即删')
    // 会话原文不出本机。
    expect(text).toContain('会话原文不离开本机')
    // 关闭开关不清数据（MEM-29）。
    expect(text).toContain('关闭开关不清数据')
  })

  it('已归档视图可达；恢复标注「暂不可恢复」（批 3 复查 P2-i＋终轮 P2-c：admin restore 只收 trashed）', async () => {
    script.capabilities = { featureEnabled: true, enabled: true, counts: { entries: 1, trashed: 0, history: 0 } }
    script.entries = [baseEntry({ id: 'a-1', status: 'archived', title: '被归档的条目' })]
    render(tree())
    fireEvent.click(await waitFor(() => screen.getByTestId('memory-manage-status-archived')))
    // 归档卡如实标注（无必 404 的按钮）；不发起恢复调用。
    await waitFor(() => expect(screen.getByTestId('memory-archived-restore-unavailable-a-1')).toBeTruthy())
    expect(calls.restored).toEqual([])
  })

  it('整理记录/抑制清单故障面带重试按钮（批 3 复查 P2-f）', async () => {
    // 终轮 P2-f：覆盖 electronAPI 前存原件、finally 还原——后续用例不依赖
    // 执行顺序。
    const originalRuns = window.electronAPI.memoryListOrganizeRuns
    const originalSuppressions = window.electronAPI.memoryListSuppressions
    try {
      script.capabilities = { featureEnabled: true, enabled: true, counts: {} }
      script.entries = []
      script.runs = undefined
      window.electronAPI.memoryListOrganizeRuns = async () => ({ ok: false as const, code: 'pm_unavailable', message: 'down' })
      window.electronAPI.memoryListSuppressions = async () => ({ ok: false as const, code: 'pm_unavailable', message: 'down' })
      render(tree())
      fireEvent.click(await waitFor(() => screen.getByTestId('memory-manage-tools-toggle')))
      await waitFor(() => expect(screen.getByTestId('memory-organize-retry')).toBeTruthy())
      expect(screen.getByTestId('memory-suppressions-retry')).toBeTruthy()
    } finally {
      window.electronAPI.memoryListOrganizeRuns = originalRuns
      window.electronAPI.memoryListSuppressions = originalSuppressions
    }
  })

  it('settings 取数失败 → 显式错误面（批 3 复查 P2-h）', async () => {
    const originalSettings = window.electronAPI.memoryGetSettings
    try {
      script.capabilities = { featureEnabled: true, enabled: true, counts: {} }
      script.entries = []
      window.electronAPI.memoryGetSettings = async () => ({ ok: false as const, code: 'pm_unavailable', message: 'down' })
      render(tree())
      await waitFor(() => expect(screen.getByTestId('memory-manage-settings-error')).toBeTruthy())
      expect(screen.getByTestId('memory-manage-settings-error').textContent).toContain('重试')
    } finally {
      window.electronAPI.memoryGetSettings = originalSettings
    }
  })

  it('列表故障 → 显式错误面＋重试（绝不折叠成空列表）', async () => {
    script.capabilities = { featureEnabled: true, enabled: true, counts: {} }
    script.entriesFail = { code: 'pm_unavailable', message: 'db down' }
    render(tree())
    const errorFace = await waitFor(() => screen.getByTestId('memory-entries-error'))
    expect(errorFace.textContent).toContain('记忆列表暂不可用')
    // 重试按钮在位。
    expect(errorFace.textContent).toContain('重试')
  })
})
