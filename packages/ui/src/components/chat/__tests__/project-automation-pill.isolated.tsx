// POO-498 (PA-CHAT): the automations_* task pill (spec §3) — running shows
// 「正在做第一次」, completed shows 「已设好 · 下次 …」 with the purple 「编辑」
// link dispatching the shell navigation event, failures show the human reason.
// Copy discipline (spec §2): 自动任务 vocabulary only, no retired words.
// POO-503 (审查 A9): the「东八区」cases below pin the machine zone to a
// western one — Bun 1.3.14 honors a runtime TZ assignment made before the
// first date-formatting call, so the Shanghai-wall-clock answers cannot
// silently pass on an Asia/Shanghai CI box.
process.env.TZ = 'America/Los_Angeles'
import { describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

const { render, screen, cleanup } = await import('@testing-library/react')
const { ProjectAutomationPill, parseAutomationToolResult, formatAutomationNextRun, isProjectAutomationsActivityToolName } = await import('../ProjectAutomationPill')

function pill(props: { toolName?: string; toolInput?: Record<string, unknown>; content?: string; error?: string; status: 'pending' | 'running' | 'completed' | 'error' | 'backgrounded' }) {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(ProjectAutomationPill, props),
  )
}

const createResultJson = JSON.stringify({
  ok: true,
  automationId: 'pa-1',
  name: '上周经营周报',
  kind: 'scheduled',
  enabled: true,
  nextRunAt: '2026-12-28T01:00:00.000Z',
  firstRunStarted: true,
  sessionId: 'run-s-1',
})

describe('project automation pill (POO-498)', () => {
  it('running (create) shows the task name and 正在做第一次', () => {
    i18n.changeLanguage('zh-Hans')
    render(pill({ toolName: 'automations_create', toolInput: { name: '上周经营周报' }, status: 'running' }))
    expect(screen.getByTestId('automation-pill-running').textContent).toContain('上周经营周报')
    expect(screen.getByTestId('automation-pill-running').textContent).toContain('正在做第一次')
    cleanup()
  })

  it('completed shows 已设好 · 下次 with the localized next-run line and the 编辑 link', () => {
    i18n.changeLanguage('zh-Hans')
    render(pill({ toolName: 'mcp__session__automations_create', content: createResultJson, status: 'completed' }))
    const done = screen.getByTestId('automation-pill-done')
    expect(done.textContent).toContain('上周经营周报')
    expect(done.textContent).toContain('已设好')
    expect(done.textContent).toContain('下次 12-28')
    const edit = screen.getByTestId('automation-pill-edit')
    expect(edit.textContent).toBe('编辑')
    cleanup()
  })

  it('the 编辑 link dispatches the shell navigation event with the automation id', () => {
    i18n.changeLanguage('zh-Hans')
    let dispatched: unknown = null
    const listener = (event: Event) => { dispatched = (event as CustomEvent).detail }
    window.addEventListener('poloai:open-project-automation', listener)
    render(pill({ toolName: 'automations_create', content: createResultJson, status: 'completed' }))
    screen.getByTestId('automation-pill-edit').dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(dispatched).toEqual({ automationId: 'pa-1' })
    window.removeEventListener('poloai:open-project-automation', listener)
    cleanup()
  })

  it('a rejected first run keeps the pill green-side but speaks the reason', () => {
    i18n.changeLanguage('zh-Hans')
    const content = JSON.stringify({ ok: true, automationId: 'pa-2', name: '周报', kind: 'scheduled', enabled: true, nextRunAt: null, firstRunStarted: false, firstRunNote: '调度器未就绪' })
    render(pill({ toolName: 'automations_create', content, status: 'completed' }))
    expect(screen.getByTestId('automation-pill-done').textContent).toContain('调度器未就绪')
    cleanup()
  })

  it('failure shows the human reason in red copy', () => {
    i18n.changeLanguage('zh-Hans')
    render(pill({ toolName: 'automations_create', toolInput: { name: '周报' }, content: '[ERROR] 暂时连不上服务，稍后再试', status: 'error' }))
    const failed = screen.getByTestId('automation-pill-error')
    expect(failed.textContent).toContain('周报')
    expect(failed.textContent).toContain('暂时连不上服务，稍后再试')
    cleanup()
  })

  it('set_enabled(false) reads 已暂停 without a next-run line', () => {
    i18n.changeLanguage('zh-Hans')
    const content = JSON.stringify({ ok: true, automationId: 'pa-3', name: '周报', kind: 'scheduled', enabled: false, nextRunAt: null })
    render(pill({ toolName: 'automations_set_enabled', content, status: 'completed' }))
    const done = screen.getByTestId('automation-pill-done')
    expect(done.textContent).toContain('已暂停')
    expect(screen.queryByTestId('automation-pill-edit')).toBeNull()
    cleanup()
  })

  it('parses the payload from the model-facing text and names the three tools (prefixed or bare)', () => {
    expect(parseAutomationToolResult(createResultJson).payload?.automationId).toBe('pa-1')
    expect(parseAutomationToolResult('[ERROR] 没做成').errorText).toBe('没做成')
    expect(parseAutomationToolResult('not json at all').payload).toBeNull()
    expect(isProjectAutomationsActivityToolName('automations_update')).toBe(true)
    expect(isProjectAutomationsActivityToolName('mcp__session__automations_set_enabled')).toBe(true)
    expect(isProjectAutomationsActivityToolName('Bash')).toBe(false)
  })

  it('formats the next-run line with the locale weekday (spec §2 time copy)', () => {
    i18n.changeLanguage('zh-Hans')
    // 2026-12-28T01:00Z = 12-28 09:00 Beijing, a Monday.
    const line = formatAutomationNextRun('2026-12-28T01:00:00.000Z', (key, options) => i18n.t(key, options))
    expect(line).toContain('12-28')
    expect(line).toContain('周一')
  })

  it('formats the next-run line on the Asia/Shanghai wall clock regardless of the machine zone (POO-503)', () => {
    i18n.changeLanguage('zh-Hans')
    const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, options)
    // 2026-12-28T01:00Z is 12-27 in machine zones west of UTC+8 — the answer
    // must still be the Shanghai wall clock (12-28, Monday), matching the
    // editor and the server-side schedule evaluation.
    expect(formatAutomationNextRun('2026-12-28T01:00:00.000Z', t)).toContain('12-28')
    expect(formatAutomationNextRun('2026-12-28T01:00:00.000Z', t)).toContain('周一')
    // Boundary: 12-27T17:00Z is already 12-28 01:00 in Shanghai (still 12-27
    // everywhere west of +7) — the Shanghai date wins.
    expect(formatAutomationNextRun('2026-12-27T17:00:00.000Z', t)).toContain('12-28')
    expect(formatAutomationNextRun('2026-12-27T17:00:00.000Z', t)).toContain('周一')
    // The pill's completed line must not double the 下次 prefix (the
    // nextRun.date copy is date+weekday only; pill.nextRun adds the prefix).
    expect(formatAutomationNextRun('2026-12-28T01:00:00.000Z', t)).not.toContain('下次')
  })

  it('a rejected first run (firstRunStarted=false) shows the note in red', () => {
    i18n.changeLanguage('zh-Hans')
    const content = JSON.stringify({ ok: true, automationId: 'pa-4', name: '周报', kind: 'scheduled', enabled: true, firstRunStarted: false, firstRunNote: '调度器未就绪' })
    render(pill({ toolName: 'automations_create', content, status: 'completed' }))
    const note = screen.getByTestId('automation-pill-first-run-note')
    expect(note.textContent).toBe('调度器未就绪')
    expect(note.className).toContain('text-destructive')
    expect(note.className).not.toContain('text-muted-foreground')
    cleanup()
  })

  it('a carried firstRunReason marks the note red even with firstRunStarted=true', () => {
    i18n.changeLanguage('zh-Hans')
    const content = JSON.stringify({ ok: true, automationId: 'pa-5', name: '周报', kind: 'scheduled', enabled: true, firstRunStarted: true, firstRunReason: '登录信息过期了', firstRunNote: '登录信息过期了' })
    render(pill({ toolName: 'automations_create', content, status: 'completed' }))
    const note = screen.getByTestId('automation-pill-first-run-note')
    expect(note.className).toContain('text-destructive')
    cleanup()
  })

  it('a still-pending first run shows the note in the neutral explanation color (not an error)', () => {
    i18n.changeLanguage('zh-Hans')
    const content = JSON.stringify({ ok: true, automationId: 'pa-6', name: '周报', kind: 'scheduled', enabled: true, firstRunPending: true, firstRunNote: '第一跑还在做，结果稍后进运行记录' })
    render(pill({ toolName: 'automations_create', content, status: 'completed' }))
    const note = screen.getByTestId('automation-pill-first-run-note')
    expect(note.textContent).toContain('第一跑还在做')
    expect(note.className).toContain('text-muted-foreground')
    expect(note.className).not.toContain('text-destructive')
    cleanup()
  })

  it('a note with started=true and no reason still shows (never silent), in the neutral color', () => {
    i18n.changeLanguage('zh-Hans')
    const content = JSON.stringify({ ok: true, automationId: 'pa-7', name: '周报', kind: 'scheduled', enabled: true, firstRunStarted: true, firstRunNote: '第一跑没做成，原因已写进运行记录' })
    render(pill({ toolName: 'automations_create', content, status: 'completed' }))
    const note = screen.getByTestId('automation-pill-first-run-note')
    expect(note.textContent).toContain('第一跑没做成')
    expect(note.className).toContain('text-muted-foreground')
    cleanup()
  })

  it('no firstRunNote → no note span at all', () => {
    i18n.changeLanguage('zh-Hans')
    const content = JSON.stringify({ ok: true, automationId: 'pa-8', name: '周报', kind: 'scheduled', enabled: true, nextRunAt: null })
    render(pill({ toolName: 'automations_create', content, status: 'completed' }))
    expect(screen.queryByTestId('automation-pill-first-run-note')).toBeNull()
    cleanup()
  })
})
