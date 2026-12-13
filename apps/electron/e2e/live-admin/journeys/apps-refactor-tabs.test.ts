// apps-refactor-tabs 旅程的纯函数单测（不起客户端、不出网）。
// 覆盖：tabId 解析/构造、应用载体目标挑选、⋯ 菜单四项判定、面板宽度容差与键盘方向、
// conclude-tabs 的 12 个场景判定（passed / failed / not_run 分路径）。
// 运行：bun test apps/electron/e2e/live-admin/journeys/apps-refactor-tabs.test.ts
import { describe, expect, test } from 'bun:test'
import {
  CANVAS_MENU_ITEMS,
  TABS_SCENARIO_IDS,
  canvasTabId,
  chooseCancelResponse,
  evaluateCanvasMenu,
  judgeSaveDevice,
  judgeTabsScenario,
  mapTabsConclusions,
  noAppTargets,
  parseMessageBoxCalls,
  parseTabId,
  pickAppTarget,
  pinnedAppId,
  sashKeyboardVerdict,
  widthWithinTolerance,
  type MenuItemReading,
  type TabsConcludeInputs,
} from './apps-refactor-tabs-lib.ts'

// ------------------------------------------------------------------ tabId

describe('tabId 解析与构造（parseTabId / canvasTabId）', () => {
  test('canvas:<sessionId>:<appId> 解析出 kind/sessionId/appId', () => {
    expect(parseTabId('canvas:sess-1:app-abc')).toEqual({ kind: 'canvas', sessionId: 'sess-1', appId: 'app-abc' })
    expect(parseTabId('browser-3')).toEqual({ kind: 'web', sessionId: null, appId: null })
    expect(parseTabId('whatever')).toEqual({ kind: 'other', sessionId: null, appId: null })
  })

  test('canvasTabId 与 parseTabId 互逆', () => {
    const id = canvasTabId('261212-prime-gust', 'app-xyz')
    expect(id).toBe('canvas:261212-prime-gust:app-xyz')
    expect(parseTabId(id)).toEqual({ kind: 'canvas', sessionId: '261212-prime-gust', appId: 'app-xyz' })
  })
})

// ------------------------------------------------------------------ 载体目标挑选

describe('应用载体目标挑选（pickAppTarget / noAppTargets）', () => {
  const targets = [
    { targetId: 't1', type: 'page', url: 'file:///x/renderer/index.html?route=1' },
    { targetId: 't2', type: 'webview', url: 'file:///d/genui-apps/app-a/index.html?poloCard=card-1&poloSession=s1' },
    { targetId: 't3', type: 'webview', url: 'file:///d/genui-apps/app-a/index.html?poloCard=app-a-canvas-1&poloSession=s1' },
    { targetId: 't4', type: 'webview', url: 'file:///d/genui-apps/app-b/index.html?poloCard=app-b-canvas-2&poloSession=s1' },
  ]

  test('优先挑 poloCard=<appId>-canvas- 的载体目标', () => {
    expect(pickAppTarget(targets, 'app-a')?.targetId).toBe('t3')
    expect(pickAppTarget(targets, 'app-b')?.targetId).toBe('t4')
  })

  test('没有 canvas 形态时退回任意 /genui-apps/<appId>/index.html；缺app返回 null', () => {
    const inlineOnly = [targets[1] as { targetId: string; type: string; url: string }]
    expect(pickAppTarget(inlineOnly, 'app-a')?.targetId).toBe('t2')
    expect(pickAppTarget(targets, 'app-z')).toBeNull()
  })

  test('noAppTargets：全部应用都没有载体才算真', () => {
    expect(noAppTargets([], ['app-a', 'app-b'])).toBe(true)
    expect(noAppTargets(targets, ['app-a', 'app-b'])).toBe(false)
    expect(noAppTargets([targets[1] as { targetId: string; type: string; url: string }], ['app-a', 'app-b'])).toBe(false)
  })
})

// ------------------------------------------------------------------ ⋯ 菜单四项

describe('⋯ 菜单四项判定（evaluateCanvasMenu）', () => {
  const good: MenuItemReading[] = CANVAS_MENU_ITEMS.map((item) => ({ testid: item.testid, text: item.label }))

  test('恰好四项且顺序正确 → four_items / order_ok', () => {
    const verdict = evaluateCanvasMenu(good)
    expect(verdict.four_items).toBe(true)
    expect(verdict.order_ok).toBe(true)
    expect(verdict.texts).toEqual(['刷新', '保存到本机', '保存到空间', '回到对话中显示'])
  })

  test('顺序颠倒 → order_ok 为假；缺项 → four_items 为假', () => {
    const shuffled = [good[1] as MenuItemReading, good[0] as MenuItemReading, good[2] as MenuItemReading, good[3] as MenuItemReading]
    expect(evaluateCanvasMenu(shuffled).order_ok).toBe(false)
    expect(evaluateCanvasMenu(shuffled).four_items).toBe(true)
    const missing = good.slice(1)
    expect(evaluateCanvasMenu(missing).four_items).toBe(false)
  })

  test('独立窗口只挂一项 → 数量判定为假（照实记录）', () => {
    const verdict = evaluateCanvasMenu([{ testid: CANVAS_MENU_ITEMS[3].testid, text: CANVAS_MENU_ITEMS[3].label }])
    expect(verdict.four_items).toBe(false)
    expect(verdict.found_testids).toEqual([CANVAS_MENU_ITEMS[3].testid])
  })
})

// ------------------------------------------------------------------ message-box 钩子

describe('message-box 钩子（chooseCancelResponse / parseMessageBoxCalls）', () => {
  test('chooseCancelResponse：cancelId 优先，其次「取消」按钮序号，兜底 0', () => {
    expect(chooseCancelResponse({ cancelId: 0 })).toBe(0)
    expect(chooseCancelResponse({ cancelId: 2, buttons: ['关闭', '取消', '保留'] })).toBe(2)
    expect(chooseCancelResponse({ buttons: ['取消', '关闭'] })).toBe(0)
    expect(chooseCancelResponse({ buttons: ['保留', '取消'] })).toBe(1)
    expect(chooseCancelResponse({})).toBe(0)
    expect(chooseCancelResponse({ buttons: ['关闭', '丢弃'] })).toBe(0)
    expect(chooseCancelResponse({ buttons: null, cancelId: null })).toBe(0)
  })

  test('parseMessageBoxCalls：解析 scripted 调用行，坏行跳过', () => {
    const line = JSON.stringify({ at: '2026-12-12T10:00:00Z', scripted: true, type: 'warning', title: '关闭此应用？', message: 'AI 正在此会话中工作。', detail: '关闭将结束此应用实例', buttons: ['取消', '关闭'], defaultId: 0, cancelId: 0 })
    const calls = parseMessageBoxCalls([line, 'not json', '', JSON.stringify({ scripted: false })].join('\n'))
    expect(calls.length).toBe(2)
    expect(calls[0]?.scripted).toBe(true)
    expect(calls[0]?.title).toBe('关闭此应用？')
    expect(calls[0]?.buttons).toEqual(['取消', '关闭'])
    expect(calls[0]?.cancelId).toBe(0)
    expect(calls[1]?.scripted).toBe(false)
    expect(parseMessageBoxCalls('')).toEqual([])
  })
})

// ------------------------------------------------------------------ 面板宽度

describe('面板宽度容差与键盘方向（widthWithinTolerance / sashKeyboardVerdict）', () => {
  test('容差 2 点内为真：差 0/1/2 真，差 3 假，缺读数假', () => {
    expect(widthWithinTolerance(58, 58)).toBe(true)
    expect(widthWithinTolerance(58, 59)).toBe(true)
    expect(widthWithinTolerance(58, 60)).toBe(true)
    expect(widthWithinTolerance(58, 61)).toBe(false)
    expect(widthWithinTolerance(null, 58)).toBe(false)
    expect(widthWithinTolerance(58, null)).toBe(false)
  })

  test('键盘方向：右键增大且左键减小才 passed', () => {
    expect(sashKeyboardVerdict(45, 48, 45).passed).toBe(true)
    expect(sashKeyboardVerdict(45, 45, 45).passed).toBe(false)
    expect(sashKeyboardVerdict(45, 48, 47).passed).toBe(true)
    expect(sashKeyboardVerdict(null, 48, 45).passed).toBe(false)
    expect(sashKeyboardVerdict(45, null, null).passed).toBe(false)
  })
})

// ------------------------------------------------------------------ 「保存到本机」成功证据

describe('顶层页签条与「保存到本机」成功证据（pinnedAppId / judgeSaveDevice）', () => {
  const appId = 'app-mxkqjcf0-7e63d6b2'
  // 产品真实形状：页签 id 随机（webapp-<uuid> / project-…），应用 id 在 data-app-id 上。
  const strip = (tabs: Array<{ id: string; type: string; app_id?: string | null; active: boolean }>) => ({
    supported: tabs.length > 0,
    app_ids_readable: tabs.some((tab) => tab.app_id),
    tabs: tabs.map((tab) => ({ ...tab, app_id: tab.app_id ?? null, title: '' })),
    active_id: tabs.find((tab) => tab.active)?.id ?? null,
  })

  test('pinnedAppId：应用页签的 data-app-id = gen-ui-app-<appId>', () => {
    expect(pinnedAppId(appId)).toBe('gen-ui-app-app-mxkqjcf0-7e63d6b2')
  })

  test('真实现场：没有提示、卡片不在屏上，但应用页签打开且为当前页签 → 通过（证据=app_tab_active）', () => {
    const reading = strip([
      { id: 'project-prj-1', type: 'project', active: false },
      { id: 'webapp-1f0c4b6e-9f4f-4b3a-9c2d-7e5a1b2c3d4e', type: 'webapp', app_id: pinnedAppId(appId), active: true },
    ])
    const judged = judgeSaveDevice({ toasts: [], card_button_text: null, strip: reading, app_id: appId })
    expect(judged).toEqual({ passed: true, evidence: ['app_tab_active'] })
  })

  test('回到会话后卡片按钮变成「取消保存到本机」→ 通过（证据=card_button）', () => {
    const reading = strip([{ id: 'project-prj-1', type: 'project', active: true }])
    const judged = judgeSaveDevice({ toasts: [], card_button_text: '取消保存到本机', strip: reading, app_id: appId })
    expect(judged).toEqual({ passed: true, evidence: ['card_button'] })
  })

  test('应用页签在页签条里但不是当前页签、卡片也没变 → 不通过（不能把「页签存在」当成功证据）', () => {
    const reading = strip([
      { id: 'project-prj-1', type: 'project', active: true },
      { id: 'webapp-1f0c4b6e-9f4f-4b3a-9c2d-7e5a1b2c3d4e', type: 'webapp', app_id: pinnedAppId(appId), active: false },
    ])
    const judged = judgeSaveDevice({ toasts: [], card_button_text: null, strip: reading, app_id: appId })
    expect(judged.passed).toBe(false)
    expect(judged.evidence).toEqual([])
  })

  test('发版构建实跑过的形状：页签在、应用 id 却对不上（页签 id 被当成应用 id）→ 不通过', () => {
    const reading = strip([
      { id: 'project-prj-1', type: 'project', active: false },
      { id: 'webapp-8b1d0c27-5e3a-4f62-9a71-c4d2e0f1a2b3', type: 'webapp', app_id: 'gen-ui-app-app-someother-0000', active: true },
    ])
    expect(judgeSaveDevice({ toasts: [], card_button_text: null, strip: reading, app_id: appId })).toEqual({ passed: false, evidence: [] })
  })

  test('只有报错文字的提示、构建不带页签标识 → 不通过', () => {
    const none = { supported: false, app_ids_readable: false, tabs: [], active_id: null }
    expect(judgeSaveDevice({ toasts: ['无法将此应用打包保存。'], card_button_text: null, strip: none, app_id: appId }).passed).toBe(false)
    expect(judgeSaveDevice({ toasts: [], card_button_text: null, strip: null, app_id: appId }).passed).toBe(false)
  })
})

// ------------------------------------------------------------------ conclude-tabs 判定

/** 组一份「全绿」的阶段结果（各字段与 CLI 落盘形状一致）。 */
function goodInputs(): TabsConcludeInputs {
  return {
    setup: {
      session_id: 'sess-1',
      apps: { A: { app_id: 'app-a', title: '加法计算器' }, B: { app_id: 'app-b', title: '摄氏转华氏' } },
      inline_default: { passed: true, webviews: ['app-a', 'app-b'], placeholders: [] },
      turn_a: { passed: true, saw_running: true, timed_out: false, service_error: false },
      turn_b: { passed: true, saw_running: true, timed_out: false, service_error: false },
    },
    tabs: {
      session_id: 'sess-1',
      app_a_id: 'app-a',
      app_b_id: 'app-b',
      scenarios: {
        'APPTAB-10': { passed: true, placeholder_appeared: true, tab_appeared: true, tab_id: 'canvas:sess-1:app-a' },
        'APPTAB-01': { passed: true, tab_a_title_matches: true, second_tab_appeared: true, reopen_keeps_two: true, current_back_to_a: true, titles: { tabA: '加法计算器' } },
        'APPTAB-02': { passed: true, a_typed: '7', a_after_web_and_back: '7', b_typed: '25', b_after: '25' },
        'APPTAB-03': { passed: true, menu: { four_items: true, order_ok: true, texts: ['刷新', '保存到本机', '保存到空间', '回到对话中显示'] }, refresh_cleared_value: true, back_to_chat_closed_tab: true, card_inline_again: true },
        'APPTAB-04': { passed: true, save_device: { passed: true, toasts: ['已保存到本机'] }, save_space: { passed: true, toasts: ['已保存到空间'] }, failure_hint: { status: 'done', toasts: ['保存失败'] } },
        'APPTAB-07': { passed: true, dialog_seen: true, dialog_buttons: ['取消', '关闭'], cancel_kept_tab: true, turn_completed: true },
        'APPTAB-08': { passed: true, session2_no_canvas_tabs: true, session2_no_app_targets: true, back_tabs: ['canvas:sess-1:app-a', 'canvas:sess-1:app-b'] },
      },
    },
    popout: {
      window: { found: true, tabs: ['canvas:sess-1:app-a', 'canvas:sess-1:app-b'], current_tab: 'canvas:sess-1:app-a', native_surface: true, menu_note: '条目=[...]' },
      app_state: { a_value_after_switch: '11', b_value_after_switch: '25' },
      return_to_sidebar: { passed: true, tabs_after: ['canvas:sess-1:app-a', 'canvas:sess-1:app-b'], switch_back_ok: true },
    },
    restore: {
      apptab05: { passed: true, tabs_restored: ['canvas:sess-1:app-a', 'canvas:sess-1:app-b'], current_tab: 'canvas:sess-1:app-b', width_before: 58, width_after: 58, expanded_before: true, expanded_after: true, app_displayed: true },
      appname10: { passed: true, sash_label: '调整面板宽度', keyboard: { passed: true, right_increased: true, left_decreased: true } },
      apptab06: { passed: true, tabs_after: ['canvas:sess-1:app-a'], b_tab_absent: true, error_dialogs: [], app_displayed: true },
    },
    teardown_check: {
      before: { app_targets: 2, tabs: ['canvas:sess-1:app-a', 'canvas:sess-1:app-b'] },
      logout: { passed: true, app_targets_after: 0, login_screen: true },
      relogin: { passed: true, code: null },
      after: { passed: true, placeholders: 0, inline_webviews: ['app-a', 'app-b'], app_tabs_restored: false },
      space_switch: { status: 'not_run', reason: '账号菜单里没有空间切换入口' },
    },
  }
}

describe('conclude-tabs 场景判定（judgeTabsScenario / mapTabsConclusions）', () => {
  test('全绿输入 → 12 个场景全部 passed，且每条带证据路径与读数', () => {
    const conclusions = mapTabsConclusions(goodInputs())
    expect(Object.keys(conclusions).sort()).toEqual([...TABS_SCENARIO_IDS].sort())
    for (const id of TABS_SCENARIO_IDS) {
      expect(conclusions[id].status).toBe('passed')
      expect(conclusions[id].observed.length).toBeGreaterThan(0)
      expect(conclusions[id].evidence.length).toBeGreaterThan(0)
    }
  })

  test('APPTAB-04：步骤写了 passed 但「保存到本机」半边没有成功证据 → failed，观测里写明证据清单', () => {
    const inputs = goodInputs()
    const scenario = inputs.tabs!.scenarios!['APPTAB-04'] as Record<string, unknown>
    scenario.passed = true
    scenario.save_device = { passed: false, evidence: [], toasts: [] }
    const conclusion = judgeTabsScenario('APPTAB-04', inputs)
    expect(conclusion.status).toBe('failed')
    expect(conclusion.observed).toContain('证据=[]')
  })

  test('阶段没跑 → 相关场景 not_run 并写明缺什么', () => {
    for (const id of TABS_SCENARIO_IDS) {
      const conclusion = judgeTabsScenario(id, {})
      expect(conclusion.status).toBe('not_run')
      expect(conclusion.observed.length).toBeGreaterThan(0)
    }
  })

  test('生成轮 Service Error（环境失败）→ APPTAB-10 not_run 而不是 failed', () => {
    const inputs = goodInputs()
    inputs.setup!.turn_a = { passed: false, saw_running: false, timed_out: false, service_error: true }
    expect(judgeTabsScenario('APPTAB-10', inputs).status).toBe('not_run')
    expect(judgeTabsScenario('APPTAB-10', inputs).observed).toContain('Service Error')
  })

  test('负向读数逐条打掉对应场景：占位条没出现 / 宽度差 3 点 / 菜单只有一项 / 确认框没出现', () => {
    const inputs = goodInputs()
    inputs.tabs!.scenarios!['APPTAB-10'] = { passed: true, placeholder_appeared: false, tab_appeared: true }
    expect(judgeTabsScenario('APPTAB-10', inputs).status).toBe('failed')

    const widthDrift = goodInputs()
    widthDrift.restore!.apptab05!.width_after = 61
    expect(judgeTabsScenario('APPTAB-05', widthDrift).status).toBe('failed')

    const oneItem = goodInputs()
    oneItem.tabs!.scenarios!['APPTAB-03'] = { passed: true, menu: { four_items: false, order_ok: true, texts: ['回到对话中显示'] } }
    const c03 = judgeTabsScenario('APPTAB-03', oneItem)
    expect(c03.status).toBe('failed')

    const noDialog = goodInputs()
    noDialog.tabs!.scenarios!['APPTAB-07'] = { passed: false, dialog_seen: false, cancel_kept_tab: true, turn_completed: true }
    expect(judgeTabsScenario('APPTAB-07', noDialog).status).toBe('failed')
  })

  test('退出登录没完成 → APPTAB-09 not_run（附空间切换状态）；空间切换 not_run 不影响已完成的销毁判定', () => {
    const blocked = goodInputs()
    blocked.teardown_check!.logout = { passed: false, code: 'LOGIN_SCREEN_NOT_SHOWN' }
    const c09 = judgeTabsScenario('APPTAB-09', blocked)
    expect(c09.status).toBe('not_run')
    expect(c09.observed).toContain('not_run')
    // 全绿输入里空间切换是 not_run，APPTAB-09 仍 passed（其余断言有正向读数）。
    expect(judgeTabsScenario('APPTAB-09', goodInputs()).status).toBe('passed')
  })

  test('APPTAB-11：独立窗口没找到 → not_run；找回后缺应用读数 → failed', () => {
    const noWindow = goodInputs()
    noWindow.popout!.window!.found = false
    expect(judgeTabsScenario('APPTAB-11', noWindow).status).toBe('not_run')
    const noSwitch = goodInputs()
    noSwitch.popout!.app_state!.a_value_after_switch = undefined
    expect(judgeTabsScenario('APPTAB-11', noSwitch).status).toBe('failed')
  })

  test('APPNAME-10：名称不符或键盘无变化 → failed', () => {
    const wrongLabel = goodInputs()
    wrongLabel.restore!.appname10!.sash_label = '调整画布宽度'
    expect(judgeTabsScenario('APPNAME-10', wrongLabel).status).toBe('failed')
    const noMove = goodInputs()
    noMove.restore!.appname10!.keyboard = { passed: false, right_increased: false, left_decreased: false }
    expect(judgeTabsScenario('APPNAME-10', noMove).status).toBe('failed')
  })
})
