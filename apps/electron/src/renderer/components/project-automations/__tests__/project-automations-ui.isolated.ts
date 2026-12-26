// POO-497 PA-UI isolated suite — the 自动任务 UI pieces without AppShell:
// the navigator list's two-line cards and their states (own switch / others'
// 「××创建」 / paused dim / triggered condition line / filter / empty face
// chips), the D12 editor dialog's save payload (schedule Tabs → wire shape,
// prefilled instruction, switch state), the detail page's three blocks +
// collapsed 高级, and the next-occurrence math the 下次/toast copy rides.
// POO-503 (审查 A9): the「东八区」cases below pin the machine zone to a
// western one — Bun 1.3.14 honors a runtime TZ assignment made before the
// first date-formatting call, so the Shanghai-wall-clock answers cannot
// silently pass on an Asia/Shanghai CI box.
process.env.TZ = 'America/Los_Angeles'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProjectAutomationRunRecord, ProjectAutomationWithRecords } from '@polo-ai/shared/admin/project-automations-contract'
import { createElement } from 'react'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()
await i18n.changeLanguage('zh-Hans')

const toastCalls: Array<unknown[]> = []
mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => { toastCalls.push(args) },
    success: (...args: unknown[]) => { toastCalls.push(args) },
  },
}))

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')

const VIEWER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01'
const OTHER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02'

function makeAutomation(overrides: Partial<ProjectAutomationWithRecords> = {}): ProjectAutomationWithRecords {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: 'prj_11111111',
    name: '经营周报',
    kind: 'scheduled',
    schedule: { freq: 'daily', time: '09:00' },
    trigger: null,
    instruction: '照上次的格式做一份上周的经营周报',
    enabled: true,
    pausedReason: null,
    consecutiveFailures: 0,
    createdByAccountId: VIEWER,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    recentRecords: [],
    ...overrides,
  }
}

function makeRecord(overrides: Partial<ProjectAutomationRunRecord> = {}): ProjectAutomationRunRecord {
  return {
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    automationId: '11111111-1111-4111-8111-111111111111',
    ts: '2026-12-23T01:00:00.000+08:00',
    status: 'ok',
    result: '周报做好了',
    reason: null,
    credits: 12,
    sessionId: 'sess-1',
    makeupOf: null,
    device: 'device-a',
    createdAt: '2026-12-23T01:05:00.000+08:00',
    ...overrides,
  }
}

// 2026-12-24 is a Thursday (local-safe construction).
const NOW = new Date(2026, 11, 24, 10, 0, 0, 0)

async function renderList(props: Record<string, unknown> = {}) {
  const { ProjectAutomationsPage } = await import('../ProjectAutomationsPage')
  const calls: { enabledChanges: Array<[string, boolean]>; created: Array<string | undefined>; selected: string[] } = {
    enabledChanges: [],
    created: [],
    selected: [],
  }
  const view = render(
    createElement(I18nextProvider, { i18n },
      createElement(ProjectAutomationsPage, {
        automations: props.__automations ?? [],
        loading: false,
        loadFailed: null,
        onRetry: () => {},
        filter: props.__filter ?? 'all',
        onFilterChange: (f: string) => { calls.selected.push(`filter:${f}`) },
        selectedAutomationId: null,
        onSelect: (a: ProjectAutomationWithRecords) => { calls.selected.push(a.id) },
        viewerAccountId: VIEWER,
        onEnabledChange: (a: ProjectAutomationWithRecords, enabled: boolean) => { calls.enabledChanges.push([a.id, enabled]) },
        onCreateInChat: (prefill?: string) => { calls.created.push(prefill) },
        now: NOW,
        ...props,
      } as never),
    ),
  )
  return { view, calls }
}

async function renderEditor(props: Record<string, unknown> = {}) {
  const { ProjectAutomationEditorDialog } = await import('../ProjectAutomationEditorDialog')
  const saved: Array<Record<string, unknown>> = []
  const view = render(
    createElement(I18nextProvider, { i18n },
      createElement(ProjectAutomationEditorDialog, {
        open: true,
        automation: props.__automation ?? makeAutomation(),
        saving: false,
        errorMessage: null,
        onCancel: () => {},
        onSave: (input: Record<string, unknown>) => { saved.push(input) },
        ...props,
      } as never),
    ),
  )
  return { view, saved }
}

async function renderDetail(props: Record<string, unknown> = {}) {
  const { ProjectAutomationDetailPage } = await import('../ProjectAutomationDetailPage')
  const calls: { openedRecords: string[]; rerunRecords: ProjectAutomationRunRecord[] } = { openedRecords: [], rerunRecords: [] }
  const view = render(
    createElement(I18nextProvider, { i18n },
      createElement(ProjectAutomationDetailPage, {
        automation: props.__automation ?? makeAutomation({ recentRecords: [makeRecord()] }),
        isCompact: false,
        onBack: () => {},
        onBackToList: () => {},
        onEdit: () => {},
        onRunNow: () => {},
        runStarting: false,
        onOpenRecord: (record: ProjectAutomationRunRecord) => { calls.openedRecords.push(record.id) },
        onRerunRecord: (record: ProjectAutomationRunRecord) => { calls.rerunRecords.push(record) },
        rerunStartingRecordId: null,
        loadRecords: async () => ({ records: [], hasMore: false }),
        now: NOW,
        ...props,
      } as never),
    ),
  )
  return { view, calls }
}

beforeEach(() => { toastCalls.length = 0 })
afterEach(() => { cleanup() })

describe('ProjectAutomationsPage list cards (W3-a)', () => {
  it('own scheduled task renders the two-line card with switch and 下次/上次 copy', async () => {
    const { calls } = await renderList({
      __automations: [makeAutomation({ recentRecords: [makeRecord()] })],
    })
    const row = screen.getByTestId('project-automations-row')
    expect(row.getAttribute('data-paused')).toBe('false')
    // Line 1: name + OWN switch (no creator tag).
    expect(screen.getByTestId('project-automations-row-name').textContent).toBe('经营周报')
    expect(screen.getByTestId('project-automations-row-switch')).toBeTruthy()
    expect(screen.queryByTestId('project-automations-row-created-by')).toBeNull()
    // Line 2: 每天 上午 9:00 · 下次 12-25（周五） · 上次 12-23 做成
    const meta = screen.getByTestId('project-automations-row-meta').textContent ?? ''
    expect(meta).toContain('每天')
    expect(meta).toContain('上午 9:00')
    expect(meta).toContain('下次')
    expect(meta).toContain('12-25')
    expect(meta).toContain('上次')
    // Flipping the switch asks the host for enabled=false and does NOT select the row.
    fireEvent.click(screen.getByTestId('project-automations-row-switch'))
    expect(calls.enabledChanges).toEqual([['11111111-1111-4111-8111-111111111111', false]])
    expect(calls.selected).toEqual([])
  })

  it('someone else’s task carries the 「××创建」tag and NO switch (PA-UI-02)', async () => {
    await renderList({
      __automations: [makeAutomation({ createdByAccountId: OTHER, name: '账龄检查' })],
    })
    expect(screen.getByTestId('project-automations-row-created-by').textContent).toBe('成员创建')
    expect(screen.queryByTestId('project-automations-row-switch')).toBeNull()
  })

  it('paused task dims with a grey reason tag (PA-UI-02)', async () => {
    await renderList({
      __automations: [makeAutomation({ enabled: false, pausedReason: 'consecutiveFailures' })],
    })
    expect(screen.getByTestId('project-automations-row').getAttribute('data-paused')).toBe('true')
    const paused = screen.getByTestId('project-automations-row-paused').textContent ?? ''
    expect(paused).toContain('已暂停')
    expect(screen.getByTestId('project-automations-row-switch').getAttribute('data-state')).toBe('unchecked')
  })

  // POO-504 C4-c: 已暂停没有下一行时间 — the second line keeps 什么时候做 +
  // 上次结果, but never a 下次 (a paused task has no next occurrence).
  it('a paused task’s second line drops the 下次 segment (spec: 已暂停没有下次)', async () => {
    await renderList({
      __automations: [makeAutomation({
        enabled: false,
        pausedReason: 'user',
        recentRecords: [makeRecord()],
      })],
    })
    const meta = screen.getByTestId('project-automations-row-meta').textContent ?? ''
    expect(meta).toContain('每天 上午 9:00')
    expect(meta).toContain('上次')
    expect(meta).not.toContain('下次')
  })

  it('a RUNNING scheduled task still carries the 下次 segment (unchanged)', async () => {
    await renderList({
      __automations: [makeAutomation({ recentRecords: [makeRecord()] })],
    })
    const meta = screen.getByTestId('project-automations-row-meta').textContent ?? ''
    expect(meta).toContain('下次')
  })

  // POO-504 C4-b: the three segments (什么时候做 · 下次 · 上次结果) must be
  // fully readable — the line wraps when the sidebar is narrow instead of
  // truncating at one line.
  it('the second line wraps instead of truncating (no truncate class)', async () => {
    await renderList({
      __automations: [makeAutomation({ recentRecords: [makeRecord()] })],
    })
    const meta = screen.getByTestId('project-automations-row-meta')
    expect(meta.className).not.toContain('truncate')
    expect(meta.className).toContain('text-foreground/50')
    // All three segments stay in the DOM (nothing clipped away).
    expect(meta.textContent).toContain('每天 上午 9:00')
    expect(meta.textContent).toContain('下次')
    expect(meta.textContent).toContain('上次')
  })

  // POO-504 C4-a: 「每周周一」 is a template bug — the weekday token already
  // carries 周. The schedule line must say 每周一 and never repeat the char.
  it('a weekly schedule reads 每周一 (never 每每周周)', async () => {
    const { describeSchedule } = await import('../project-automations-format')
    const line = describeSchedule({ freq: 'weekly', time: '09:00', weekdays: [1] }, i18n.t)
    expect(line).toBe('每周一 上午 9:00')
    expect(line).not.toContain('每周周')
    // Two selected days join with the list joiner.
    const two = describeSchedule({ freq: 'weekly', time: '09:00', weekdays: [1, 4] }, i18n.t)
    expect(two).toBe('每周一、每周四 上午 9:00')
  })

  it('triggered task’s second line speaks the condition (PA-UI-02)', async () => {
    await renderList({
      __automations: [makeAutomation({
        kind: 'triggered',
        schedule: null,
        trigger: { event: 'labelAdd', labelId: 'done-label' },
      })],
    })
    const meta = screen.getByTestId('project-automations-row-meta').textContent ?? ''
    expect(meta).toContain('会话打上『done-label』标签时')
  })

  // POO-527 (LEGACY-03): the host's tri-state resolver — a labelAdd ref that
  // matches NEITHER the id NOR the name of any existing label is a DEAD
  // condition (the legacy stored name was never self-healed): the line says
  // 触发条件已失效 with the original value instead of echoing it like a
  // working condition. This resolver mimics AppShell's.
  const rosterResolver = (trigger: { event?: string; labelId?: string } | null):
    { kind: 'resolved'; name: string } | { kind: 'unresolved' } | null => {
    if (!trigger || trigger.event !== 'labelAdd') return null
    if (!trigger.labelId) return null
    if (trigger.labelId === 'done-label') return { kind: 'resolved', name: '已完成' }
    return { kind: 'unresolved' }
  }

  it('a trigger whose label has vanished reads 触发条件已失效：原标签（…）已不存在 (POO-527)', async () => {
    await renderList({
      __automations: [makeAutomation({
        kind: 'triggered',
        schedule: null,
        trigger: { event: 'labelAdd', labelId: '已完成' },
      })],
      resolveTriggerName: rosterResolver as never,
    })
    const meta = screen.getByTestId('project-automations-row-meta').textContent ?? ''
    expect(meta).toContain('触发条件已失效：原标签（已完成）已不存在')
    // And it does NOT read like a live condition.
    expect(meta).not.toContain('会话打上')
  })

  it('an unjudgeable ref (config not loaded → resolver null) keeps the raw-value fallback — no false 已失效 (POO-527)', async () => {
    await renderList({
      __automations: [makeAutomation({
        kind: 'triggered',
        schedule: null,
        trigger: { event: 'labelAdd', labelId: '已完成' },
      })],
      resolveTriggerName: () => null,
    })
    const meta = screen.getByTestId('project-automations-row-meta').textContent ?? ''
    expect(meta).toContain('会话打上『已完成』标签时')
    expect(meta).not.toContain('触发条件已失效')
  })

  // POO-527 (审查一致性): TWO labels share the stored name — the old UI
  // picked the first and read like a working condition while the backend
  // resolveTriggerLabel refuses the ambiguity. With the shared pure resolver
  // the card reads 失效, consistent with the backend. The REAL resolver runs
  // here (no AppShell stub) — through the real copy path.
  it('two same-name labels + labelId = that name → 失效 copy, consistent with the backend refusal (POO-527)', async () => {
    const { resolveAutomationTriggerName } = await import('../project-automations-format')
    const resolve = (trigger: ProjectAutomationWithRecords['trigger']) =>
      resolveAutomationTriggerName(trigger, {
        labels: [{ id: 'done-a', name: '已完成' }, { id: 'done-b', name: '已完成' }],
        labelsLoading: false,
        labelsError: null,
        activeWorkspaceId: 'ws-1',
        resolveSessionStatus: () => null,
      })
    await renderList({
      __automations: [makeAutomation({
        kind: 'triggered',
        schedule: null,
        trigger: { event: 'labelAdd', labelId: '已完成' },
      })],
      resolveTriggerName: resolve as never,
    })
    const meta = screen.getByTestId('project-automations-row-meta').textContent ?? ''
    expect(meta).toContain('触发条件已失效：原标签（已完成）已不存在')
    // And it does NOT read like a live condition.
    expect(meta).not.toContain('会话打上')
  })

  it('filter chips narrow the list (全部/定时/触发)', async () => {
    const automations = [
      makeAutomation(),
      makeAutomation({ id: '22222222-2222-4222-8222-222222222222', kind: 'triggered', schedule: null, trigger: { event: 'labelAdd', labelId: 'x' } }),
    ]
    const scheduledOnly = await renderList({ __automations: automations, __filter: 'scheduled' })
    expect(scheduledOnly.view.getAllByTestId('project-automations-row')).toHaveLength(1)
    scheduledOnly.view.unmount()
    const all = await renderList({ __automations: automations, __filter: 'all' })
    expect(all.view.getAllByTestId('project-automations-row')).toHaveLength(2)
  })

  it('the empty face carries the W7-a sentence and three example chips that prefill (PA-UI-05)', async () => {
    const { calls } = await renderList({ __automations: [] })
    expect(screen.getByTestId('project-automations-empty').textContent).toContain('把到点要做的事，交给Polo AI')
    const chips = screen.getAllByTestId('project-automations-example-chip')
    expect(chips).toHaveLength(3)
    expect(chips[0].textContent).toContain('每天早上 9 点')
    expect(chips[1].textContent).toContain('每周五下午 5 点')
    expect(chips[2].textContent).toContain('待复核')
    fireEvent.click(chips[1])
    expect(calls.created).toHaveLength(1)
    expect(calls.created[0]).toContain('每周五下午 5 点出一份本周进展')
  })
})

describe('ProjectAutomationEditorDialog save payload (D12 / PA-UI-04)', () => {
  it('opens prefilled and saves the daily schedule, instruction and switch state', async () => {
    const { saved } = await renderEditor({
      __automation: makeAutomation({ instruction: '做周报' }),
    })
    const input = screen.getByTestId('project-automation-editor-instruction') as HTMLTextAreaElement
    expect(input.value).toBe('做周报')
    fireEvent.change(input, { target: { value: '做一份更好的周报' } })
    // 仅工作日 lives under the 每天Tab (spec §5 secondary option).
    fireEvent.click(screen.getByTestId('project-automation-editor-workday-switch'))
    fireEvent.click(screen.getByTestId('project-automation-editor-save'))
    expect(saved).toHaveLength(1)
    expect(saved[0]).toEqual({
      enabled: true,
      schedule: { freq: 'daily', time: '09:00', workdayOnly: true },
      instruction: '做一份更好的周报',
    })
  })

  it('weekly tab builds the wire schedule (multi-select, sorted)', async () => {
    const { saved } = await renderEditor()
    // Switch to 每周 (Radix Tabs activates on mouseDown). The daily seed
    // pre-selects 周一 — unselect it, pick 周三 and 周五, change the time.
    fireEvent.mouseDown(screen.getByTestId('project-automation-editor-freq-weekly'))
    fireEvent.click(screen.getByTestId('project-automation-editor-weekday-1'))
    fireEvent.click(screen.getByTestId('project-automation-editor-weekday-5'))
    fireEvent.click(screen.getByTestId('project-automation-editor-weekday-3'))
    fireEvent.change(screen.getByTestId('project-automation-editor-time'), { target: { value: '09:30' } })
    fireEvent.click(screen.getByTestId('project-automation-editor-save'))
    expect(saved).toHaveLength(1)
    expect(saved[0].schedule).toEqual({ freq: 'weekly', time: '09:30', weekdays: [3, 5] })
  })

  it('weekly with no weekday selected disables 保存 (no invalid payload leaves the dialog)', async () => {
    const { saved } = await renderEditor()
    fireEvent.mouseDown(screen.getByTestId('project-automation-editor-freq-weekly'))
    // The daily draft starts with weekday [1] — unselect it.
    fireEvent.click(screen.getByTestId('project-automation-editor-weekday-1'))
    expect(screen.getByTestId('project-automation-editor-schedule-issue').textContent).toContain('至少选一天')
    const save = screen.getByTestId('project-automation-editor-save') as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.click(save)
    expect(saved).toHaveLength(0)
  })

  it('the enabled switch flips ride the payload (开关暂停生效)', async () => {
    const { saved } = await renderEditor()
    fireEvent.click(screen.getByTestId('project-automation-editor-enabled'))
    fireEvent.click(screen.getByTestId('project-automation-editor-save'))
    expect(saved).toHaveLength(1)
    expect(saved[0].enabled).toBe(false)
  })

  it('the catch-up note and quiet footer pair render (D12)', async () => {
    await renderEditor()
    expect(screen.getByTestId('project-automation-editor-catchup-note').textContent).toContain('电脑没开时，下次打开补做最近一次')
    // The footer is the quiet outline pair (LarkConnectDialog posture):
    // both buttons carry the outline variant's描边 classes, not a filled face.
    const cancelClass = screen.getByTestId('project-automation-editor-cancel').className
    const saveClass = screen.getByTestId('project-automation-editor-save').className
    expect(cancelClass).toContain('border')
    expect(saveClass).toContain('border')
    expect(saveClass).not.toContain('bg-accent')
  })
})

describe('ProjectAutomationDetailPage (PA-UI-03/05)', () => {
  it('renders the three blocks with the schedule + 高级 collapsed by default', async () => {
    const { view } = await renderDetail()
    expect(screen.getByTestId('project-automation-detail-when').textContent).toContain('什么时候运行')
    expect(screen.getByTestId('project-automation-detail-what').textContent).toContain('照上次的格式做一份上周的经营周报')
    expect(screen.getByTestId('project-automation-detail-records').textContent).toContain('运行记录')
    // 高级 stays collapsed: no cron line until toggled.
    expect(screen.queryByTestId('project-automation-detail-advanced')).toBeNull()
    fireEvent.click(screen.getByTestId('project-automation-detail-advanced-toggle'))
    expect(screen.getByTestId('project-automation-detail-advanced').textContent).toContain('时间表达式')
    expect(screen.getByTestId('project-automation-detail-cron').textContent).toBe('0 9 * * *')
    expect(screen.getByTestId('project-automation-detail-advanced').textContent).toContain('时区')
    expect(screen.getByTestId('project-automation-detail-advanced').textContent).toContain('权限档位')
    view.unmount()
  })

  it('record rows show status · time · line · credits and route clicks to the host', async () => {
    const { calls } = await renderDetail()
    const row = screen.getByTestId('project-automation-record-row')
    expect(row.getAttribute('data-status')).toBe('ok')
    expect(row.textContent).toContain('做成')
    expect(row.textContent).toContain('周报做好了')
    expect(screen.getByTestId('project-automation-record-credits').textContent).toContain('12')
    expect(row.textContent).toContain('去看')
    fireEvent.click(row)
    expect(calls.openedRecords).toEqual(['dddddddd-dddd-4ddd-8ddd-dddddddddddd'])
  })

  it('a failed record row speaks the human reason in the destructive status color', async () => {
    await renderDetail({
      __automation: makeAutomation({
        recentRecords: [makeRecord({ status: 'failed', result: null, reason: '项目里上周没有新数据', sessionId: null, credits: null })],
      }),
    })
    const row = screen.getByTestId('project-automation-record-row')
    expect(row.textContent).toContain('项目里上周没有新数据')
    expect(screen.getByTestId('project-automation-record-status').className).toContain('text-destructive')
  })

  // POO-527 (LEGACY-03): the detail page marks the same dead condition —
  // one resolver, one copy, consistent with the list card and the editor.
  it('the detail page marks a dead labelAdd condition too (POO-527)', async () => {
    await renderDetail({
      __automation: makeAutomation({
        kind: 'triggered',
        schedule: null,
        trigger: { event: 'labelAdd', labelId: '已完成' },
      }),
      resolveTriggerName: (trigger: ProjectAutomationWithRecords['trigger']) =>
        trigger?.event === 'labelAdd' && trigger.labelId && trigger.labelId !== 'done-label'
          ? { kind: 'unresolved' as const }
          : null,
    })
    const triggerLine = screen.getByTestId('project-automation-detail-trigger').textContent ?? ''
    expect(triggerLine).toContain('触发条件已失效：原标签（已完成）已不存在')
  })
})

describe('ProjectAutomationDetailPage 重跑这一次 (POO-499 PA-NOTIFY)', () => {
  const failedRecord = (overrides: Partial<ProjectAutomationRunRecord> = {}): ProjectAutomationRunRecord => makeRecord({
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    status: 'failed',
    result: null,
    reason: '登录信息过期了，需要你重新登录',
    sessionId: null,
    credits: null,
    ...overrides,
  })

  const renderWithFailedRecord = (props: Record<string, unknown> = {}) => renderDetail({
    __automation: makeAutomation({ recentRecords: [makeRecord(), failedRecord()] }),
    ...props,
  })

  it('only a FAILED row carries 重跑这一次 (W6-b 记录行)', async () => {
    await renderWithFailedRecord()
    const rows = screen.getAllByTestId('project-automation-record-row')
    expect(rows).toHaveLength(2)
    expect(screen.getByTestId('project-automation-record-rerun').textContent).toContain('重跑这一次')
    // The ok row (first: newest first) has no rerun action.
    expect(rows[0]!.textContent).not.toContain('重跑这一次')
  })

  it('clicking 重跑这一次 reruns THAT record and does NOT bubble into 去看/onOpenRecord', async () => {
    const { calls } = await renderWithFailedRecord()
    fireEvent.click(screen.getByTestId('project-automation-record-rerun'))
    expect(calls.rerunRecords).toHaveLength(1)
    expect(calls.rerunRecords[0]!.id).toBe('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')
    expect(calls.openedRecords).toEqual([])
  })

  it('while the rerun is starting the row action is disabled and swallows clicks', async () => {
    const { calls } = await renderWithFailedRecord({ rerunStartingRecordId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' })
    const rerun = screen.getByTestId('project-automation-record-rerun')
    expect(rerun.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(rerun)
    expect(calls.rerunRecords).toHaveLength(0)
  })
})

// POO-527 (审查误报门): the tri-state trigger-name resolver as a PURE
// function (project-automations-format.ts) — none of these go through
// AppShell. One case per review line: the misfire gates return null (never
// a false 已失效 while the tree is loading/failed/absent), the happy paths
// resolve, a name shared by SEVERAL labels reads unresolved (same refusal
// as the backend resolveTriggerLabel), and an unknown session status keeps
// the old raw-value fallback (null).
describe('resolveAutomationTriggerName (POO-527 误报门)', () => {
  const baseLabels = [
    { id: 'done-label', name: '已完成' },
    { id: 'wip', name: '进行中' },
  ]

  const resolve = async (overrides: {
    __trigger?: unknown
    labels?: unknown[]
    labelsLoading?: boolean
    labelsError?: string | null
    activeWorkspaceId?: string | null
  }) => {
    const { resolveAutomationTriggerName } = await import('../project-automations-format')
    return resolveAutomationTriggerName(
      (overrides.__trigger ?? { event: 'labelAdd', labelId: '已完成' }) as never,
      {
        labels: baseLabels,
        labelsLoading: false,
        labelsError: null,
        activeWorkspaceId: 'ws-1',
        resolveSessionStatus: (status: string) =>
          status === 'done' ? { kind: 'resolved' as const, name: '已完成' } : null,
        ...overrides,
      } as never,
    )
  }

  it('loading → null (an empty tree cannot distinguish 已失效 from 还没读到)', async () => {
    expect(await resolve({ labelsLoading: true })).toBeNull()
  })

  it('failed label read → null (the tree cannot be trusted either)', async () => {
    expect(await resolve({ labelsError: 'listLabels failed' })).toBeNull()
  })

  it('no active workspace → null (no config to judge with)', async () => {
    expect(await resolve({ activeWorkspaceId: null })).toBeNull()
  })

  it('ref hits a label id → resolved with that name', async () => {
    expect(await resolve({ __trigger: { event: 'labelAdd', labelId: 'done-label' } }))
      .toEqual({ kind: 'resolved', name: '已完成' })
  })

  it('ref matches exactly one name → resolved (legacy pre-v0.97.1 form)', async () => {
    expect(await resolve({})).toEqual({ kind: 'resolved', name: '已完成' })
  })

  it('a name shared by MULTIPLE labels → unresolved (backend resolveTriggerLabel refuses the ambiguity)', async () => {
    expect(await resolve({
      labels: [{ id: 'done-a', name: '已完成' }, { id: 'done-b', name: '已完成' }],
    })).toEqual({ kind: 'unresolved' })
  })

  it('ref matches neither id nor name → unresolved (dead condition)', async () => {
    expect(await resolve({ __trigger: { event: 'labelAdd', labelId: '消失的标签' } }))
      .toEqual({ kind: 'unresolved' })
  })

  it('unknown session status → null (the old raw-value fallback)', async () => {
    expect(await resolve({ __trigger: { event: 'sessionStatus', status: 'ghost' } })).toBeNull()
  })

  it('known session status → resolved through the injected status list', async () => {
    expect(await resolve({ __trigger: { event: 'sessionStatus', status: 'done' } }))
      .toEqual({ kind: 'resolved', name: '已完成' })
  })
})

describe('next-occurrence math (改时间后的 下次 提示)', () => {
  // Fixed instants, TZ-independent: the schedule math is pinned to the
  // Asia/Shanghai wall clock (the server's evaluation zone), so the tests
  // speak UTC instants, never machine-local getters.
  const T24_1000_SH = new Date('2026-12-24T02:00:00.000Z') // 12-24 10:00 上海（周四）
  const T25_1000_SH = new Date('2026-12-25T02:00:00.000Z') // 12-25 10:00 上海（周五）
  const T31_1000_SH = new Date('2026-12-31T02:00:00.000Z') // 12-31 10:00 上海

  it('daily rolls to tomorrow when today’s time has passed', async () => {
    const { computeNextRunOccurrence } = await import('../project-automations-format')
    // 09:00 already passed (10:00) → tomorrow 09:00 上海.
    const next = computeNextRunOccurrence({ freq: 'daily', time: '09:00' }, T24_1000_SH)
    expect(next?.toISOString()).toBe('2026-12-25T01:00:00.000Z') // 12-25 09:00 上海
    const today = computeNextRunOccurrence({ freq: 'daily', time: '09:00' }, new Date('2026-12-24T00:00:00.000Z')) // 12-24 08:00 上海
    expect(today?.toISOString()).toBe('2026-12-24T01:00:00.000Z') // same day 09:00 上海
  })

  it('workdayOnly skips the weekend (12-26 Sat → 12-28 Mon)', async () => {
    const { computeNextRunOccurrence } = await import('../project-automations-format')
    // From Friday 10:00 上海, the next workday 09:00 is Monday 12-28.
    const next = computeNextRunOccurrence({ freq: 'daily', time: '09:00', workdayOnly: true }, T25_1000_SH)
    expect(next?.toISOString()).toBe('2026-12-28T01:00:00.000Z') // 12-28 09:00 上海
  })

  it('weekly picks the earliest selected weekday and monthly skips past months', async () => {
    const { computeNextRunOccurrence } = await import('../project-automations-format')
    const weekly = computeNextRunOccurrence({ freq: 'weekly', time: '09:00', weekdays: [1, 5] }, T24_1000_SH)
    expect(weekly?.toISOString()).toBe('2026-12-25T01:00:00.000Z') // Friday 12-25 09:00 上海
    // From the LAST day of December past 09:00, the 31st next lands in January.
    const monthly = computeNextRunOccurrence({ freq: 'monthly', time: '09:00', monthDay: 31 }, T31_1000_SH)
    expect(monthly?.toISOString()).toBe('2027-01-31T01:00:00.000Z') // 2027-01-31 09:00 上海
  })

  it('the toast preview line formats as 下次 12-28（周一）', async () => {
    const { describeNextRun } = await import('../project-automations-format')
    const line = describeNextRun({ freq: 'weekly', time: '09:00', weekdays: [1] }, T25_1000_SH, i18n.t)
    expect(line).toBe('下次 12-28（周一）')
  })
})

describe('Asia/Shanghai wall clock — results identical on a machine in ANY zone (POO-503)', () => {
  it('formatMonthDay / isoWeekdayOf read the Shanghai calendar day, not the machine\'s', async () => {
    const { formatMonthDay, isoWeekdayOf } = await import('../project-automations-format')
    // 2026-12-28T01:00Z is still 12-27 (Sunday) in machine zones west of
    // UTC+7 — the answer must be the Shanghai wall clock (12-28, Monday).
    const at = new Date('2026-12-28T01:00:00.000Z')
    expect(formatMonthDay(at)).toBe('12-28')
    expect(isoWeekdayOf(at)).toBe(1)
  })

  it('describeRecordTime renders an ISO instant on the Shanghai wall clock', async () => {
    const { describeRecordTime } = await import('../project-automations-format')
    const record = { ts: '2026-12-23T01:00:00.000Z' } as never
    // 2026-12-23T01:00Z = 09:00 上海 — a machine-local read would say
    // 下午 5:00 on a UTC-8 box.
    expect(describeRecordTime(record, i18n.t)).toBe('12-23 上午 9:00')
  })

  it('computeNextRunOccurrence evaluates the schedule on the Shanghai wall clock', async () => {
    const { computeNextRunOccurrence } = await import('../project-automations-format')
    // 2026-12-24T20:00Z = 12-25 04:00 上海 (12-24 noon on a UTC-8 machine):
    // the next 09:00 上海 run is 12-25 09:00 上海 — the same instant the
    // server computes, from any machine zone.
    const next = computeNextRunOccurrence({ freq: 'daily', time: '09:00' }, new Date('2026-12-24T20:00:00.000Z'))
    expect(next?.toISOString()).toBe('2026-12-25T01:00:00.000Z')
  })
})
