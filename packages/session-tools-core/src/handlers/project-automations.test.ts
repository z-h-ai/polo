import { describe, it, expect } from 'bun:test'
import {
  handleAutomationsCreate,
  handleAutomationsUpdate,
  handleAutomationsSetEnabled,
  isProjectAutomationsToolName,
  AUTOMATIONS_CREATE_TOOL_NAME,
  AUTOMATIONS_UPDATE_TOOL_NAME,
  AUTOMATIONS_SET_ENABLED_TOOL_NAME,
} from './project-automations.ts'
import { PROJECT_AUTOMATIONS_TOOL_NAME_SET } from './project-automations.ts'
import type { SessionToolContext } from '../context.ts'
import type { ProjectAutomationsFacade, ProjectAutomationsToolOutcome } from '../project-automations-types.ts'

/** Minimal context: only the facade getter matters to these handlers. */
function ctxWith(facade: ProjectAutomationsFacade | null): SessionToolContext {
  return {
    sessionId: 's1',
    workspacePath: '/tmp',
    get sourcesPath() { return '/tmp/sources' },
    get skillsPath() { return '/tmp/skills' },
    plansFolderPath: '/tmp/plans',
    loadSourceConfig: () => null,
    callbacks: { onPlanSubmitted: () => {}, onAuthRequest: () => {} },
    fs: {} as SessionToolContext['fs'],
    getProjectAutomations: () => facade,
  } as unknown as SessionToolContext
}

function textOf(result: { content: Array<{ text?: string }> }): string {
  return result.content.map(c => c.text ?? '').join('\n')
}

const scheduledCreateInput = {
  name: '上周经营周报',
  kind: 'scheduled' as const,
  schedule: { freq: 'weekly', time: '09:00', weekdays: [1] },
  instruction: '按上次的格式做一份上周的经营周报',
}

describe('POO-498 project automations session tools', () => {
  it('registers exactly the three bare names', () => {
    expect([...PROJECT_AUTOMATIONS_TOOL_NAME_SET].sort()).toEqual(['automations_create', 'automations_set_enabled', 'automations_update'])
    expect(isProjectAutomationsToolName('automations_create')).toBe(true)
    expect(isProjectAutomationsToolName('mcp__session__automations_create')).toBe(true)
    expect(isProjectAutomationsToolName('automations_delete')).toBe(false)
    expect(isProjectAutomationsToolName(undefined)).toBe(false)
  })

  it('create relays to the facade and emits the pill-parseable payload (first run started)', async () => {
    const calls: unknown[] = []
    const facade: ProjectAutomationsFacade = {
      create: async (args) => {
        calls.push(args)
        return {
          ok: true,
          automation: { automationId: 'pa-1', name: '上周经营周报', kind: 'scheduled', enabled: true, nextRunAt: '2026-12-28T01:00:00.000Z' },
          firstRun: { started: true, sessionId: 'run-s-1' },
        }
      },
      update: async () => ({ ok: false, error: 'not used' }),
    }
    const result = await handleAutomationsCreate(ctxWith(facade), { projectId: 'proj-a', ...scheduledCreateInput })
    expect(result.isError).toBe(false)
    expect(calls).toEqual([{ projectId: 'proj-a', input: scheduledCreateInput }])
    const payload = JSON.parse(textOf(result))
    expect(payload).toMatchObject({
      ok: true,
      automationId: 'pa-1',
      name: '上周经营周报',
      kind: 'scheduled',
      enabled: true,
      nextRunAt: '2026-12-28T01:00:00.000Z',
      firstRunStarted: true,
      sessionId: 'run-s-1',
    })
  })

  it('create reports a rejected first run through firstRunNote without failing the tool', async () => {
    const facade: ProjectAutomationsFacade = {
      create: async () => ({
        ok: true,
        automation: { automationId: 'pa-2', name: '周报', kind: 'triggered', enabled: true, nextRunAt: null },
        firstRun: { started: false, reason: '调度器未就绪，第一次会按计划时间运行' },
      }),
      update: async () => ({ ok: false, error: 'not used' }),
    }
    const result = await handleAutomationsCreate(ctxWith(facade), {
      projectId: 'proj-a',
      name: '周报',
      kind: 'triggered',
      trigger: { event: 'labelAdd', labelId: 'label-done' },
      instruction: '整理结论进周报',
    })
    const payload = JSON.parse(textOf(result))
    expect(payload.firstRunStarted).toBe(false)
    expect(payload.firstRunNote).toContain('第一次')
    // POO-503: the same reason rides the dedicated firstRunReason field.
    expect(payload.firstRunReason).toBe('调度器未就绪，第一次会按计划时间运行')
  })

  it('create relays the finished first run\'s outcome text (POO-503 firstRunResult)', async () => {
    const facade: ProjectAutomationsFacade = {
      create: async () => ({
        ok: true,
        automation: { automationId: 'pa-4', name: '上周经营周报', kind: 'scheduled', enabled: true, nextRunAt: '2026-12-28T01:00:00.000Z' },
        firstRun: { started: true, sessionId: 'run-s-2', result: '第一次周报已经做好，写在周报-1222.md' },
      }),
      update: async () => ({ ok: false, error: 'not used' }),
    }
    const result = await handleAutomationsCreate(ctxWith(facade), { projectId: 'proj-a', ...scheduledCreateInput })
    expect(result.isError).toBe(false)
    const payload = JSON.parse(textOf(result))
    expect(payload.firstRunStarted).toBe(true)
    expect(payload.firstRunResult).toBe('第一次周报已经做好，写在周报-1222.md')
    expect(payload.sessionId).toBe('run-s-2')
    expect(payload.firstRunNote).toBeUndefined()
    expect(payload.firstRunReason).toBeUndefined()
    expect(payload.firstRunPending).toBeUndefined()
  })

  it('create reports a still-running first run through firstRunPending (POO-503)', async () => {
    const facade: ProjectAutomationsFacade = {
      create: async () => ({
        ok: true,
        automation: { automationId: 'pa-5', name: '上周经营周报', kind: 'scheduled', enabled: true, nextRunAt: '2026-12-28T01:00:00.000Z' },
        firstRun: { started: true, sessionId: 'run-s-3', pending: true },
      }),
      update: async () => ({ ok: false, error: 'not used' }),
    }
    const result = await handleAutomationsCreate(ctxWith(facade), { projectId: 'proj-a', ...scheduledCreateInput })
    expect(result.isError).toBe(false)
    const payload = JSON.parse(textOf(result))
    expect(payload.firstRunPending).toBe(true)
    expect(payload.firstRunStarted).toBe(true)
    expect(payload.firstRunResult).toBeUndefined()
    expect(payload.firstRunNote).toBeUndefined()
  })

  it('create relays the host\'s note for a still-running first run through firstRunNote (POO-503)', async () => {
    // server-core stamps `note` on "still running" — the pill's neutral line.
    const facade: ProjectAutomationsFacade = {
      create: async () => ({
        ok: true,
        automation: { automationId: 'pa-6', name: '上周经营周报', kind: 'scheduled', enabled: true, nextRunAt: '2026-12-28T01:00:00.000Z' },
        firstRun: { started: true, sessionId: 'run-s-4', pending: true, note: '第一次还在做，做完可以在任务的运行记录里看' },
      }),
      update: async () => ({ ok: false, error: 'not used' }),
    }
    const result = await handleAutomationsCreate(ctxWith(facade), { projectId: 'proj-a', ...scheduledCreateInput })
    expect(result.isError).toBe(false)
    const payload = JSON.parse(textOf(result))
    expect(payload.firstRunPending).toBe(true)
    expect(payload.firstRunNote).toBe('第一次还在做，做完可以在任务的运行记录里看')
    expect(payload.firstRunResult).toBeUndefined()
    expect(payload.firstRunReason).toBeUndefined()
  })

  it('a first run that finished ok with NO text gets a neutral RESULT sentence, not a note (POO-503 + A7/N1)', async () => {
    const facade: ProjectAutomationsFacade = {
      create: async () => ({
        ok: true,
        automation: { automationId: 'pa-7', name: '上周经营周报', kind: 'scheduled', enabled: true, nextRunAt: '2026-12-28T01:00:00.000Z' },
        firstRun: { started: true, sessionId: 'run-s-5' },
      }),
      update: async () => ({ ok: false, error: 'not used' }),
    }
    const result = await handleAutomationsCreate(ctxWith(facade), { projectId: 'proj-a', ...scheduledCreateInput })
    expect(result.isError).toBe(false)
    const payload = JSON.parse(textOf(result))
    expect(payload.firstRunStarted).toBe(true)
    expect(payload.firstRunReason).toBeUndefined()
    expect(payload.firstRunPending).toBeUndefined()
    // The neutral sentence lives in the RESULT field — the note field is
    // documented as 「没做成的原因」, so a finished run must not speak there.
    expect(payload.firstRunResult).toBe('第一次跑完了，这次没有留下文字结果，具体内容在任务的运行记录里看')
    expect(payload.firstRunNote).toBeUndefined()
  })

  it('the host\'s note wins over the rejection reason in firstRunNote (POO-503)', async () => {
    const facade: ProjectAutomationsFacade = {
      create: async () => ({
        ok: true,
        automation: { automationId: 'pa-8', name: '周报', kind: 'triggered', enabled: true, nextRunAt: null },
        firstRun: { started: false, reason: '调度器未就绪，第一次会按计划时间运行', note: '任务已经设好，第一次会按计划时间运行' },
      }),
      update: async () => ({ ok: false, error: 'not used' }),
    }
    const result = await handleAutomationsCreate(ctxWith(facade), {
      projectId: 'proj-a',
      name: '周报',
      kind: 'triggered',
      trigger: { event: 'labelAdd', labelId: 'label-done' },
      instruction: '整理结论进周报',
    })
    expect(result.isError).toBe(false)
    const payload = JSON.parse(textOf(result))
    expect(payload.firstRunNote).toBe('任务已经设好，第一次会按计划时间运行')
    expect(payload.firstRunReason).toBe('调度器未就绪，第一次会按计划时间运行')
  })

  it('without a facade (non-project conversation) the tools answer in plain words', async () => {
    const created = await handleAutomationsCreate(ctxWith(null), { projectId: 'proj-a', ...scheduledCreateInput })
    expect(created.isError).toBe(true)
    expect(textOf(created)).toContain('当前对话不能创建自动任务')
  })

  it('facade failures come back as [ERROR] text with the human reason', async () => {
    const facade: ProjectAutomationsFacade = {
      create: async () => ({ ok: false, error: '你还不是这个项目的成员' }),
      update: async () => ({ ok: false, error: '任务不存在（可能已被删除）' }),
    }
    const created = await handleAutomationsCreate(ctxWith(facade), { projectId: 'proj-a', ...scheduledCreateInput })
    expect(created.isError).toBe(true)
    expect(textOf(created)).toContain('[ERROR]')
    expect(textOf(created)).toContain('你还不是这个项目的成员')
  })

  it('update relays the partial input; set_enabled rides the update path with { enabled }', async () => {
    const updates: Array<{ projectId: string; automationId: string; input: unknown }> = []
    const okOutcome: ProjectAutomationsToolOutcome = {
      ok: true,
      automation: { automationId: 'pa-3', name: '周报', kind: 'scheduled', enabled: true, nextRunAt: null },
    }
    const facade: ProjectAutomationsFacade = {
      create: async () => ({ ok: false, error: 'not used' }),
      update: async (args) => {
        updates.push(args)
        return okOutcome
      },
    }
    const updated = await handleAutomationsUpdate(ctxWith(facade), {
      projectId: 'proj-a',
      automationId: 'pa-3',
      input: { schedule: { freq: 'weekly', time: '17:00', weekdays: [5] } },
    })
    expect(updated.isError).toBe(false)

    const paused = await handleAutomationsSetEnabled(ctxWith(facade), { projectId: 'proj-a', automationId: 'pa-3', enabled: false })
    expect(paused.isError).toBe(false)

    expect(updates).toEqual([
      { projectId: 'proj-a', automationId: 'pa-3', input: { schedule: { freq: 'weekly', time: '17:00', weekdays: [5] } } },
      { projectId: 'proj-a', automationId: 'pa-3', input: { enabled: false } },
    ])
  })

  it('exports the names the parity sets need', () => {
    expect(AUTOMATIONS_CREATE_TOOL_NAME).toBe('automations_create')
    expect(AUTOMATIONS_UPDATE_TOOL_NAME).toBe('automations_update')
    expect(AUTOMATIONS_SET_ENABLED_TOOL_NAME).toBe('automations_set_enabled')
  })
})
