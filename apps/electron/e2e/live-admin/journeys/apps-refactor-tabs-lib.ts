// POO-339 右栏应用页签验收 — 本阶段专用助手库（只新增，不改既有框架文件）。
// 覆盖：右栏页签/网页页签读数、页签点击与关闭、⋯ 菜单（键盘开启）、卡片按钮定位、
// 应用 webview 目标附着与应用内输入/读数、网页页签打开、主窗口前置（macOS）、
// 原生确认框（System Events）读数与取消、保留登录态重启（可在退出与拉起之间挂钩子）、
// 会话切换、退出登录/重新登录、conclude-tabs 的场景判定（纯函数，单测覆盖）。
//
// 从 apps-refactor-lib.ts 只读 import 已导出的助手；旧库没导出的（带挂钩子的
// restartPreserve、requireStagingSession、解析/收尾类小件）在本文件重写，不改旧文件。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets；文件一律 0600；
// 证据目录必须在仓库之外；不接触凭据（重新登录只调用现成 login.ts）。

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CdpError,
  CdpClient,
  attachTarget,
  clickAt,
  clickSelector,
  evaluate,
  fetchBrowserWsUrl,
  listTargets,
  redactSecrets,
  sleep,
  waitFor,
  type CdpSession,
  type CdpTargetInfo,
} from '../cdp.ts'
import { assertOutsideRepo, buildChildEnv, LiveAdminError, type SessionInfo } from '../launch.ts'
import {
  LABELS,
  STAGING_HOSTNAME,
  TURN_TIMEOUT_MS,
  connectMain,
  currentSessionId,
  defaultRepoRoot,
  ensureDir,
  enterProject,
  findSessionFiles,
  info,
  normalizeToolName,
  parseSessionJsonl,
  readSessionPointer,
  screenshotTo,
  startNewSession,
  waitTurnEnd,
  writePrivateJson,
  type ConclusionStatus,
  type ScenarioConclusion,
} from './apps-refactor-lib.ts'

// ------------------------------------------------------------------ 常量与选择器

export const LOG_PREFIX = '[apps-refactor-tabs-journey]'

/** 本阶段给出结论的 12 个场景（APPTAB-09 由 teardown-check 取证）。 */
export const TABS_SCENARIO_IDS = [
  'APPTAB-01',
  'APPTAB-02',
  'APPTAB-03',
  'APPTAB-04',
  'APPTAB-05',
  'APPTAB-06',
  'APPTAB-07',
  'APPTAB-08',
  'APPTAB-09',
  'APPTAB-10',
  'APPTAB-11',
  'APPNAME-10',
] as const

export type TabsScenarioId = (typeof TABS_SCENARIO_IDS)[number]

/** 页签 ⋯ 菜单的四个条目（testid 在内层 span 上；顺序即断言顺序）。 */
export const CANVAS_MENU_ITEMS = [
  { key: 'refresh', testid: 'browser-area-canvas-menu-refresh', label: '刷新' },
  { key: 'saveDevice', testid: 'browser-area-canvas-menu-save-device', label: '保存到本机' },
  { key: 'saveSpace', testid: 'browser-area-canvas-menu-save-space', label: '保存到空间' },
  { key: 'backToChat', testid: 'browser-area-canvas-menu-back-to-chat', label: '回到对话中显示' },
] as const

export type CanvasMenuKey = (typeof CANVAS_MENU_ITEMS)[number]['key']

/** 页签 ⋯ 菜单触发按钮与右栏各 testid（本构建实测，见 README 小节）。 */
export const SEL = {
  strip: '[data-testid="browser-area-tab-strip"]',
  tabRow: '[data-testid="browser-area-tab-row"]',
  tab: (tabId: string) => `[data-testid="browser-area-tab-${tabId}"]`,
  tabClose: (tabId: string) => `[data-testid="browser-area-tab-${tabId}"] button[aria-label^="关闭"]`,
  canvasMenu: '[data-testid="browser-area-canvas-menu"]',
  canvasContent: '[data-testid="browser-area-content-canvas"]',
  contentWeb: '[data-testid="browser-area-content-web"]',
  contentEmpty: '[data-testid="browser-area-content-empty"]',
  nativeSurface: '[data-testid="native-canvas-surface"]',
  addressReadonly: '[data-testid="browser-area-address-readonly"]',
  canvasVersion: '[data-testid="browser-area-canvas-version"]',
  entryToggle: '[data-testid="browser-area-entry-toggle"]',
  entryPopout: '[data-testid="browser-area-entry-popout"]',
  popoutWindow: '[data-testid="browser-area-window"]',
  returnToSidebar: '[data-testid="browser-area-return-to-sidebar"]',
  sash: '[role="separator"][aria-label]',
  dropdownItem: '[data-simple-dropdown-item="true"]',
  placeholder: (appId: string) => `[data-genui-canvas-placeholder="${appId}"]`,
  sessionRow: (sessionId: string) => `[data-testid="session-row"][id="item-${sessionId}"]`,
  accountMenu: '[data-testid="topbar-account"]',
  logoutConfirm: '[data-testid="topbar-logout-confirm"]',
  confirmAction: '[data-testid="confirm-dialog-action"]',
  composer: '[contenteditable="true"]',
} as const

/** 拖拽条每按一次方向键的改变量（右栏宽度步进，aria-valuenow 四舍五入后观察）。 */
export const SASH_KEYBOARD_STEP = 2.5
/** 面板宽度恢复判定的容差（百分点）。 */
export const WIDTH_TOLERANCE_POINTS = 2

// ------------------------------------------------------------------ 纯函数：tabId 与目标挑选

export interface ParsedTabId {
  kind: 'canvas' | 'web' | 'other'
  sessionId: string | null
  appId: string | null
}

/** 应用页签的 tabId 是 canvas:<sessionId>:<appId>；网页页签是 browser-N。 */
export function parseTabId(tabId: string): ParsedTabId {
  const canvas = tabId.match(/^canvas:([^:]+):(.+)$/)
  if (canvas) return { kind: 'canvas', sessionId: canvas[1] ?? null, appId: canvas[2] ?? null }
  if (/^browser-\d+$/.test(tabId)) return { kind: 'web', sessionId: null, appId: null }
  return { kind: 'other', sessionId: null, appId: null }
}

/** 构造应用页签的 tabId（parseTabId 的逆）。 */
export function canvasTabId(sessionId: string, appId: string): string {
  return `canvas:${sessionId}:${appId}`
}

export interface TargetLike {
  targetId: string
  type: string
  url: string
}

/**
 * 从 target 清单里挑应用 <appId> 的载体：优先 URL 含
 * poloCard=<appId>-canvas-（右栏/独立窗口载体），退而求其次任意
 * /genui-apps/<appId>/index.html 的 webview/page/iframe 目标。
 */
export function pickAppTarget(targets: TargetLike[], appId: string): TargetLike | null {
  const eligible = targets.filter(
    (t) => (t.type === 'webview' || t.type === 'page' || t.type === 'iframe')
      && (t.url || '').includes(`/genui-apps/${appId}/index.html`),
  )
  return eligible.find((t) => (t.url || '').includes(`poloCard=${appId}-canvas-`)) ?? eligible[0] ?? null
}

/** 是否所有给定应用都不再有载体目标（退出登录后的销毁断言）。 */
export function noAppTargets(targets: TargetLike[], appIds: string[]): boolean {
  return appIds.every((appId) => pickAppTarget(targets, appId) === null)
}

// ------------------------------------------------------------------ 纯函数：⋯ 菜单读数判定

export interface MenuItemReading {
  testid: string | null
  text: string
}

export interface CanvasMenuVerdict {
  four_items: boolean
  order_ok: boolean
  texts: string[]
  found_testids: string[]
}

/**
 * ⋯ 菜单四项判定（纯函数）：恰好四个条目、testid 依 CANVAS_MENU_ITEMS 顺序出现、
 * 文字照录（文案判定交 conclude 引用，本函数只看顺序与数量）。
 */
export function evaluateCanvasMenu(items: MenuItemReading[]): CanvasMenuVerdict {
  const found = items.map((item) => item.testid).filter((t): t is string => t !== null)
  const expected = CANVAS_MENU_ITEMS.map((item) => item.testid)
  const fourItems = items.length === 4 && expected.every((testid) => found.includes(testid))
  const inOrder = expected.filter((testid) => found.includes(testid))
  const orderOk = inOrder.length === found.length
    && inOrder.every((testid, index) => found[index] === testid)
  return { four_items: fourItems, order_ok: orderOk, texts: items.map((item) => item.text), found_testids: found }
}

// ------------------------------------------------------------------ 纯函数：面板宽度与恢复

/** aria-valuenow（百分点）恢复判定：两端都有读数且差 ≤ 容差。 */
export function widthWithinTolerance(before: number | null, after: number | null, tolerance = WIDTH_TOLERANCE_POINTS): boolean {
  if (before === null || after === null) return false
  return Math.abs(after - before) <= tolerance
}

/**
 * APPNAME-10 键盘方向判定（纯函数）。输入三段原始读数：before=W0（点击前）、
 * afterLeft=W1（左键后）、afterRight=W2（右键后）。两段各自对基线：
 * 左键减小 = W1 < W0；右键增大 = W2 > W1（四舍五入值直接比较，缺读数该方向即假）。
 * 注意 before 必须是点击前的原始宽度——此前 restore 步骤把它误传成 afterLeft，
 * 两段共享同一个布尔，左键失灵/反向也会 passed。
 */
export function sashKeyboardVerdict(before: number | null, afterRight: number | null, afterLeft: number | null): { passed: boolean; right_increased: boolean; left_decreased: boolean } {
  const leftDecreased = before !== null && afterLeft !== null && afterLeft < before
  const rightIncreased = afterLeft !== null && afterRight !== null && afterRight > afterLeft
  return { passed: rightIncreased && leftDecreased, right_increased: rightIncreased, left_decreased: leftDecreased }
}

// ------------------------------------------------------------------ 纯函数：conclude-tabs 判定

/** conclude-tabs 读取的各阶段结果文件投影（result.json 的只读子集）。 */
export interface TabsConcludeInputs {
  setup?: {
    session_id?: string | null
    apps?: Record<string, { app_id?: string | null; title?: string | null }>
    inline_default?: { passed?: boolean; webviews?: string[]; placeholders?: string[] }
    turn_a?: { passed?: boolean; saw_running?: boolean; timed_out?: boolean; service_error?: boolean }
    turn_b?: { passed?: boolean; saw_running?: boolean; timed_out?: boolean; service_error?: boolean }
  }
  tabs?: {
    session_id?: string | null
    app_a_id?: string | null
    app_b_id?: string | null
    scenarios?: Record<string, { passed?: boolean; code?: string | null; [key: string]: unknown }>
  }
  popout?: {
    window?: { found?: boolean; tabs?: string[]; current_tab?: string | null; native_surface?: boolean; menu_note?: string | null }
    app_state?: { a_value_after_switch?: string | null; b_value_after_switch?: string | null }
    return_to_sidebar?: { passed?: boolean; tabs_after?: string[]; switch_back_ok?: boolean }
  }
  restore?: {
    apptab05?: { passed?: boolean; code?: string | null; tabs_restored?: string[]; current_tab?: string | null; width_before?: number | null; width_after?: number | null; expanded_before?: boolean; expanded_after?: boolean; app_displayed?: boolean }
    appname10?: { passed?: boolean; sash_label?: string | null; before?: number | null; after_left?: number | null; after_right?: number | null; keyboard?: { passed?: boolean; right_increased?: boolean; left_decreased?: boolean } }
    apptab06?: { passed?: boolean; code?: string | null; tabs_after?: string[]; b_tab_absent?: boolean; error_dialogs?: string[]; app_displayed?: boolean }
  }
  teardown_check?: {
    before?: { app_targets?: number; tabs?: string[] }
    logout?: { passed?: boolean; code?: string | null; app_targets_after?: number; login_screen?: boolean }
    relogin?: { passed?: boolean; code?: string | null }
    after?: { passed?: boolean; placeholders?: number; inline_webviews?: string[]; app_tabs_restored?: boolean }
    space_switch?: { status?: string; reason?: string | null }
  }
}

export const TABS_PHASE_EVIDENCE: Record<string, string[]> = {
  'APPTAB-01': ['tabs/setup/result.json', 'tabs/tabs/result.json', 'tabs/tabs/APPTAB-01'],
  'APPTAB-02': ['tabs/tabs/result.json', 'tabs/tabs/APPTAB-02'],
  'APPTAB-03': ['tabs/tabs/result.json', 'tabs/tabs/APPTAB-03'],
  'APPTAB-04': ['tabs/tabs/result.json', 'tabs/tabs/APPTAB-04'],
  'APPTAB-05': ['tabs/restore/result.json'],
  'APPTAB-06': ['tabs/restore/result.json'],
  'APPTAB-07': ['tabs/tabs/result.json', 'tabs/tabs/APPTAB-07'],
  'APPTAB-08': ['tabs/tabs/result.json', 'tabs/tabs/APPTAB-08'],
  'APPTAB-09': ['tabs/teardown-check/result.json'],
  'APPTAB-10': ['tabs/setup/result.json', 'tabs/tabs/result.json', 'tabs/tabs/APPTAB-10'],
  'APPTAB-11': ['tabs/popout/result.json'],
  'APPNAME-10': ['tabs/restore/result.json'],
}

const notRun = (scenarioId: TabsScenarioId, observed: string): ScenarioConclusion => ({
  scenario_id: scenarioId,
  status: 'not_run',
  phase: 'none',
  observed,
  evidence: [],
})

/**
 * conclude-tabs 的单场景判定（纯函数，单测覆盖）。只有正向读数齐了才给 passed；
 * 阶段没跑/证据缺失一律 not_run 并写明缺什么；轮次级环境失败由各阶段记的
 * service_error/timed_out 读数传导为 not_run。
 */
export function judgeTabsScenario(scenarioId: string, inputs: TabsConcludeInputs): ScenarioConclusion {
  const base = { scenario_id: scenarioId, phase: 'none' as const }
  const evidence = TABS_PHASE_EVIDENCE[scenarioId] ?? []
  const step = (passed: boolean | undefined, observed: string, status?: ConclusionStatus): ScenarioConclusion => ({
    ...base,
    scenario_id: scenarioId,
    status: status ?? (passed ? 'passed' : 'failed'),
    observed,
    evidence,
  })
  const turnEnvironmentBlocked = (turn: { passed?: boolean; timed_out?: boolean; service_error?: boolean } | undefined): string | null => {
    if (!turn) return '对应生成轮没有记录（setup 阶段未跑）'
    if (turn.timed_out) return '生成轮 5 分钟没等到空闲（TURN_TIMEOUT）'
    if (turn.service_error) return '预发服务暂时不可用（Service Error），环境问题不算产品失败'
    return null
  }

  const setup = inputs.setup
  const tabs = inputs.tabs
  const popout = inputs.popout
  const restore = inputs.restore
  const teardown = inputs.teardown_check

  switch (scenarioId) {
    case 'APPTAB-10': {
      if (!setup?.inline_default || !tabs?.scenarios?.['APPTAB-10']) return notRun(scenarioId, 'setup 或 tabs 阶段未跑，缺默认内嵌/进右栏证据')
      const envBlock = turnEnvironmentBlocked(setup.turn_a)
      if (envBlock) return notRun(scenarioId, envBlock)
      const inline = setup.inline_default
      const afterOpen = tabs.scenarios['APPTAB-10'] as { passed?: boolean; placeholder_appeared?: boolean; tab_appeared?: boolean; pane_expanded?: boolean; tab_id?: string | null }
      const passed = Boolean(inline.passed) && afterOpen.passed !== false
        && (afterOpen.placeholder_appeared ?? false) && (afterOpen.tab_appeared ?? false)
      return step(passed,
        `生成后默认内嵌=${inline.passed ? '是' : '否'}（webview=${(inline.webviews ?? []).join('/') || '无'}，占位条=${(inline.placeholders ?? []).length}）；点「在右侧打开」后占位条=${afterOpen.placeholder_appeared ? '出现' : '未出现'}、页签=${afterOpen.tab_appeared ? `出现（${afterOpen.tab_id ?? '?'}）` : '未出现'}`,
        passed ? 'passed' : 'failed')
    }
    case 'APPTAB-01': {
      const s = tabs?.scenarios?.['APPTAB-01'] as { passed?: boolean; tab_a_title_matches?: boolean; second_tab_appeared?: boolean; tab_a_kept?: boolean; reopen_keeps_two?: boolean; current_back_to_a?: boolean; titles?: Record<string, string | null> } | undefined
      if (!s) return notRun(scenarioId, 'tabs 阶段未跑')
      const passed = Boolean(s.passed)
      return step(passed,
        `页签A标题=应用A标题：${s.tab_a_title_matches ? '是' : '否'}；打开B后第二个页签=${s.second_tab_appeared ? '出现' : '未出现'}、A仍在=${s.tab_a_kept ? '是' : '否'}；再点A卡片：页签数仍2=${s.reopen_keeps_two ? '是' : '否'}、当前切回A=${s.current_back_to_a ? '是' : '否'}（标题：${JSON.stringify(s.titles ?? {})}）`,
        passed ? 'passed' : 'failed')
    }
    case 'APPTAB-02': {
      const s = tabs?.scenarios?.['APPTAB-02'] as { passed?: boolean; a_typed?: string | null; a_after_web_and_back?: string | null; b_typed?: string | null; b_after?: string | null } | undefined
      if (!s) return notRun(scenarioId, 'tabs 阶段未跑')
      const passed = Boolean(s.passed)
      return step(passed,
        `A 输入值 打值=${JSON.stringify(s.a_typed ?? null)} → 经页签B+网页页签切换后=${JSON.stringify(s.a_after_web_and_back ?? null)}；B 打值=${JSON.stringify(s.b_typed ?? null)} → 切回后=${JSON.stringify(s.b_after ?? null)}`,
        passed ? 'passed' : 'failed')
    }
    case 'APPTAB-03': {
      const s = tabs?.scenarios?.['APPTAB-03'] as { passed?: boolean; menu?: { four_items?: boolean; order_ok?: boolean; texts?: string[] }; refresh_cleared_value?: boolean; back_to_chat_closed_tab?: boolean; card_inline_again?: boolean } | undefined
      if (!s) return notRun(scenarioId, 'tabs 阶段未跑')
      const menu = s.menu ?? {}
      // 关键事实重算（不只信步骤 passed）：任一定义了的事实为假即 failed，全缺才回退。
      const facts: Array<boolean | undefined> = [menu.four_items, menu.order_ok, s.refresh_cleared_value, s.back_to_chat_closed_tab]
      const defined = facts.filter((f): f is boolean => f !== undefined)
      const passed = defined.length > 0 ? defined.every(Boolean) : Boolean(s.passed)
      return step(passed,
        `菜单恰四项=${menu.four_items ? '是' : '否'}、顺序正确=${menu.order_ok ? '是' : '否'}，文字=${JSON.stringify(menu.texts ?? [])}；刷新后旧值被清=${s.refresh_cleared_value ? '是' : '否'}；「回到对话中显示」后页签关闭=${s.back_to_chat_closed_tab ? '是' : '否'}、卡片恢复内嵌=${s.card_inline_again ? '是' : '否'}`,
        passed ? 'passed' : 'failed')
    }
    case 'APPTAB-04': {
      const s = tabs?.scenarios?.['APPTAB-04'] as { passed?: boolean; code?: string | null; save_device?: { passed?: boolean; toasts?: string[]; evidence?: string[] }; save_space?: { passed?: boolean; toasts?: string[]; evidence?: string[] }; failure_hint?: { status?: string; toasts?: string[]; reason?: string | null }; home_note?: Record<string, unknown> } | undefined
      if (!s) return notRun(scenarioId, 'tabs 阶段未跑')
      const parts: string[] = []
      parts.push(`保存到本机=${s.save_device?.passed ? '有成功证据' : '无'}（证据=${JSON.stringify(s.save_device?.evidence ?? [])}，提示=${JSON.stringify(s.save_device?.toasts ?? [])}）`)
      // save_space.passed 已按「保存到本机」同一规则判定（失败文案不算证据）；
      // 它为假时整体 failed。
      parts.push(`保存到空间=${s.save_space?.passed ? '有成功证据' : '无'}（证据=${JSON.stringify(s.save_space?.evidence ?? [])}，提示=${JSON.stringify(s.save_space?.toasts ?? [])}）`)
      parts.push(`失败提示尝试=${s.failure_hint?.status ?? 'not_run'}${s.failure_hint?.reason ? `（${s.failure_hint.reason}）` : ''}，提示=${JSON.stringify(s.failure_hint?.toasts ?? [])}`)
      // 两半都要有正向证据才通过；步骤自己写的 passed 不能单独放行。
      const passed = Boolean(s.passed) && Boolean(s.save_device?.passed) && Boolean(s.save_space?.passed)
      return step(passed, parts.join('；'), passed ? 'passed' : 'failed')
    }
    case 'APPTAB-05': {
      const s = restore?.apptab05
      if (!s) return notRun(scenarioId, 'restore 阶段未跑')
      if (s.code === 'RELOGIN_FAILED') return notRun(scenarioId, '重启后重新登录失败，恢复断言无法进行（环境问题）')
      // 关键事实重算（各自否决，全缺才回退）：宽度容差、展开态一致、应用可显示。
      const facts: Array<boolean | undefined> = [
        s.width_before !== undefined && s.width_after !== undefined ? widthWithinTolerance(s.width_before, s.width_after) : undefined,
        s.expanded_before !== undefined && s.expanded_after !== undefined ? s.expanded_before === s.expanded_after : undefined,
        s.app_displayed,
      ]
      const defined = facts.filter((f): f is boolean => f !== undefined)
      const passed = defined.length > 0 ? defined.every(Boolean) : Boolean(s.passed)
      return step(passed,
        `重启后页签恢复=${JSON.stringify(s.tabs_restored ?? [])}、当前页签=${s.current_tab ?? '?'}；宽度 前=${s.width_before ?? '?'}% 后=${s.width_after ?? '?'}%（容差${WIDTH_TOLERANCE_POINTS}点内=${widthWithinTolerance(s.width_before ?? null, s.width_after ?? null) ? '是' : '否'}）；展开状态 前=${s.expanded_before ? '展开' : '收起'} 后=${s.expanded_after ? '展开' : '收起'}；应用可显示=${s.app_displayed ? '是' : '否'}`,
        passed ? 'passed' : 'failed')
    }
    case 'APPTAB-06': {
      const s = restore?.apptab06
      if (!s) return notRun(scenarioId, 'restore 阶段未跑')
      if (s.code === 'RELOGIN_FAILED') return notRun(scenarioId, '重启后重新登录失败，文件丢失恢复断言无法进行（环境问题）')
      const passed = Boolean(s.passed)
      return step(passed,
        `删掉应用B文件重启后恢复的页签=${JSON.stringify(s.tabs_after ?? [])}（B页签缺席=${s.b_tab_absent ? '是' : '否'}）；错误对话框/提示=${JSON.stringify(s.error_dialogs ?? [])}；应用A可显示=${s.app_displayed ? '是' : '否'}`,
        passed ? 'passed' : 'failed')
    }
    case 'APPTAB-07': {
      const s = tabs?.scenarios?.['APPTAB-07'] as { passed?: boolean; code?: string | null; status?: string; reason?: string | null; dialog_seen?: boolean; dialog_buttons?: string[]; cancel_kept_tab?: boolean; turn_completed?: boolean } | undefined
      if (!s) return notRun(scenarioId, 'tabs 阶段未跑')
      if (s.status === 'not_run') return notRun(scenarioId, `确认框场景没有执行：${s.reason ?? s.code ?? '原因见阶段结果'}`)
      if (s.code === 'TURN_FAILED') return notRun(scenarioId, 'AI 处理轮没有进入处理中/没有产出（TURN_FAILED），确认框场景没走到')
      const passed = Boolean(s.passed)
      return step(passed,
        `处理中点页签×后确认框=${s.dialog_seen ? '出现' : '未出现'}（按钮=${JSON.stringify(s.dialog_buttons ?? [])}）；取消后页签仍在=${s.cancel_kept_tab ? '是' : '否'}；本轮最终跑完=${s.turn_completed ? '是' : '否'}`,
        passed ? 'passed' : 'failed')
    }
    case 'APPTAB-08': {
      const s = tabs?.scenarios?.['APPTAB-08'] as { passed?: boolean; session2_no_canvas_tabs?: boolean; session2_no_app_targets?: boolean; back_tabs?: string[] } | undefined
      if (!s) return notRun(scenarioId, 'tabs 阶段未跑')
      const passed = Boolean(s.passed)
      return step(passed,
        `新会话2右栏无会话1的应用页签=${s.session2_no_canvas_tabs ? '是' : '否'}、无应用载体目标=${s.session2_no_app_targets ? '是' : '否'}；切回会话1页签=${JSON.stringify(s.back_tabs ?? [])}`,
        passed ? 'passed' : 'failed')
    }
    case 'APPTAB-09': {
      if (!teardown) return notRun(scenarioId, 'teardown-check 阶段未跑')
      const logout = teardown.logout
      const relogin = teardown.relogin
      const after = teardown.after
      const space = teardown.space_switch
      const logoutDone = Boolean(logout?.passed)
      if (!logoutDone) {
        return notRun(scenarioId, `退出登录没有完成（${logout?.code ?? '无码'}），销毁断言无法进行；空间切换=${space?.status ?? 'not_run'}${space?.reason ? `（${space.reason}）` : ''}`)
      }
      if (!relogin?.passed) return notRun(scenarioId, `退出已完成但重新登录失败（${relogin?.code ?? '无码'}），登录后状态断言无法进行`)
      const afterPassed = Boolean(after?.passed)
      const spaceNote = space?.status === 'done'
        ? '；空间切换已做'
        : `；空间切换=${space?.status ?? 'not_run'}${space?.reason ? `（${space.reason}）` : ''}`
      return step(afterPassed,
        `退出后应用载体目标=${logout?.app_targets_after ?? '?'} 个（应 0）、回到登录界面=${logout?.login_screen ? '是' : '否'}；重新登录后应用页签恢复=${after?.app_tabs_restored ? '有' : '无'}、占位条=${after?.placeholders ?? '?'} 个、内嵌卡片=${JSON.stringify(after?.inline_webviews ?? [])}${spaceNote}`,
        afterPassed ? 'passed' : 'failed')
    }
    case 'APPTAB-11': {
      if (!popout?.window) return notRun(scenarioId, 'popout 阶段未跑')
      const w = popout.window
      if (!w.found) return notRun(scenarioId, '独立窗口目标没有找到（弹出没有发生或附着失败）')
      const sw = popout.app_state
      const ret = popout.return_to_sidebar
      const passed = Boolean(ret?.passed) && (sw?.a_value_after_switch !== undefined)
      return step(passed,
        `独立窗口内页签=${JSON.stringify(w.tabs ?? [])}、当前=${w.current_tab ?? '?'}、native-canvas-surface=${w.native_surface ? '在' : '缺'}；切换后 A 值=${JSON.stringify(sw?.a_value_after_switch ?? null)}、B 值=${JSON.stringify(sw?.b_value_after_switch ?? null)}；⋯菜单：${w.menu_note ?? '未记录'}；收回后页签=${JSON.stringify(ret?.tabs_after ?? [])}、来回切换=${ret?.switch_back_ok ? '正常' : '异常'}`,
        passed ? 'passed' : 'failed')
    }
    case 'APPNAME-10': {
      const s = restore?.appname10
      if (!s) return notRun(scenarioId, 'restore 阶段未跑')
      const kb = s.keyboard ?? {}
      // 关键事实重算：无障碍名称正是「调整面板宽度」+ 右键增大、左键减小（各自否决）。
      // 方向布尔不从步骤记录照抄：有三段原始读数（W0 点击前 → W1 左键后 → W2 右键后）
      // 就直接重算（此前 before 误传 afterLeft，两段共享同一布尔、左键失灵也 passed）。
      const raw = s.before !== undefined || s.after_left !== undefined || s.after_right !== undefined
        ? sashKeyboardVerdict(s.before ?? null, s.after_right ?? null, s.after_left ?? null)
        : null
      const rightIncreased = raw ? raw.right_increased : kb.right_increased
      const leftDecreased = raw ? raw.left_decreased : kb.left_decreased
      const facts: Array<boolean | undefined> = [s.sash_label === undefined || s.sash_label === null ? undefined : s.sash_label === '调整面板宽度', rightIncreased, leftDecreased]
      const defined = facts.filter((f): f is boolean => f !== undefined)
      const passed = defined.length > 0 ? defined.every(Boolean) : Boolean(s.passed)
      return step(passed,
        `拖拽条无障碍名称=${JSON.stringify(s.sash_label ?? null)}（期望「调整面板宽度」）；键盘读数 原始=${s.before ?? '?'}% → 左键后=${s.after_left ?? '?'}% → 右键后=${s.after_right ?? '?'}%（原始宽度参与判定），右键增大=${rightIncreased ? '是' : '否'}、左键减小=${leftDecreased ? '是' : '否'}`,
        passed ? 'passed' : 'failed')
    }
    default:
      return notRun(scenarioId as TabsScenarioId, `不在本阶段场景清单里：${scenarioId}`)
  }
}

/** 全部 12 个场景映射成结论（conclude-tabs 主体，纯函数）。 */
export function mapTabsConclusions(inputs: TabsConcludeInputs): Record<string, ScenarioConclusion> {
  const out: Record<string, ScenarioConclusion> = {}
  for (const id of TABS_SCENARIO_IDS) out[id] = judgeTabsScenario(id, inputs)
  return out
}

// ------------------------------------------------------------------ 小件（旧库未导出，本文件重写）

export function log(message: string): void {
  console.error(`${LOG_PREFIX} ${message}`)
}

/** 会话 admin_url 必须是预发（假服务实例没有真实模型）。与 apps-refactor.ts 的约定一致。 */
export function requireStagingSession(session: SessionInfo): void {
  let host = ''
  try { host = new URL(session.admin_url).hostname } catch { host = '' }
  if (host !== STAGING_HOSTNAME) {
    throw new LiveAdminError(
      'ADMIN_URL_NOT_STAGING',
      `会话 admin_url 主机名是 ${host || '(不可解析)'}，不是 ${STAGING_HOSTNAME}（admin_url_source=${session.admin_url_source}）`,
      1,
    )
  }
}

export function parseFlags(argv: string[]): { flags: Map<string, string | null>; positionals: string[] } {
  const flags = new Map<string, string | null>()
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    if (eq > 0) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1))
      continue
    }
    const name = arg.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(name, next)
      i++
    } else {
      flags.set(name, null)
    }
  }
  return { flags, positionals }
}

export function requireFlag(flags: Map<string, string | null>, name: string): string {
  const value = flags.get(name)
  if (value === undefined || value === null || value.trim() === '') {
    throw new LiveAdminError('USAGE_ERROR', `缺少 --${name} 参数`, 2)
  }
  return value.trim()
}

export function parseCount(raw: string, label: string, max: number): number {
  if (!/^\d+$/.test(raw)) {
    throw new LiveAdminError('USAGE_ERROR', `${label} 必须是正整数，收到：${raw}`, 2)
  }
  const value = Number.parseInt(raw, 10)
  if (value < 1 || value > max) {
    throw new LiveAdminError('USAGE_ERROR', `${label} 必须在 1 到 ${max} 之间，收到：${value}`, 2)
  }
  return value
}

export {
  assertOutsideRepo,
  currentSessionId,
  defaultRepoRoot,
  enterProject,
  readSessionPointer,
  startNewSession,
  waitTurnEnd,
  writePrivateJson,
  TURN_TIMEOUT_MS,
  connectMain,
  ensureDir,
  screenshotTo,
  info,
}

// ------------------------------------------------------------------ 主窗口前置（macOS）

/**
 * macOS 上主窗口可能被别的窗口/空间盖住（visibilityState=hidden，rAF 暂停，
 * 右栏宽度动画停在 0%）——几何点击前必须先确认可见。隐藏时用 System Events
 * 把进程调到前台（按 pid 定位，不碰别的实例），再等可见与几何稳定。
 */
export function showWindowFrontmost(pid: number): { ok: boolean; stderr: string } {
  const script = `tell application "System Events" to set frontmost of (first application process whose unix id is ${pid}) to true`
  const run = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 10_000 })
  return { ok: run.status === 0, stderr: (run.stderr || '').trim().slice(0, 200) }
}

export async function isWindowVisible(main: CdpSession): Promise<boolean> {
  return evaluate<boolean>(main, 'document.visibilityState === "visible"').catch(() => false)
}

/**
 * 右栏宽度卡死解除：窗口隐藏期间 rAF 暂停，右栏宽度动画会停在 0%（页签条在 DOM
 * 里但全部 0 矩形，点击全部落空）；恢复可见后 motion 因目标值未变不会重放。
 * 用右栏入口开关两次（collapsed false→true→false，目标值变化触发新动画）解除；
 * 仍不行就拖拽条 nudging（ArrowLeft/Right 改宽度目标）。
 */
export async function unwedgePaneWidth(main: CdpSession): Promise<boolean> {
  const probe = `(() => {
    const pane = document.querySelector('[data-right-sidebar-pane="true"]')
    const strip = document.querySelector('[data-testid="browser-area-tab-strip"]')
    if (!pane || !strip) return 'ABSENT'
    return { w: Math.round(pane.getBoundingClientRect().width) }
  })()`
  const read = async (): Promise<{ wedged: boolean; present: boolean }> => {
    const p = await evaluate<{ w: number } | 'ABSENT'>(main, probe).catch(() => 'ABSENT' as const)
    if (p === 'ABSENT') return { wedged: false, present: false }
    return { wedged: p.w < 30, present: true }
  }
  let state = await read()
  if (!state.present || !state.wedged) return false
  log('右栏宽度卡死（0px）：右栏入口开关两次解除')
  for (const sel of [SEL.entryToggle, SEL.entryToggle]) {
    await clickSelector(main, sel, 8_000).catch(() => {})
    await sleep(1_000)
  }
  await sleep(1_500)
  state = await read()
  if (!state.wedged) return true
  log('入口开关无效，改用拖拽条 nudging（ArrowLeft/Right 改目标宽度）')
  for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight'] as const) {
    // 方向键只在拖拽条真正拿到焦点时才发（焦点在别处时会落到顶层页签的 roving 上，
    // 方向键会激活别的页签——实测踩过）。
    const focused = await evaluate<boolean>(main, `(() => {
      const el = document.querySelector('[role="separator"][aria-label]')
      if (!el) return false
      el.focus()
      return document.activeElement === el
    })()`).catch(() => false)
    if (!focused) break
    const code = { key, code: key, windowsVirtualKeyCode: key === 'ArrowRight' ? 39 : 37 }
    await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...code }, main.sessionId)
    await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...code }, main.sessionId)
    await sleep(700)
  }
  await sleep(1_000)
  state = await read()
  return !state.wedged
}

/** 确保主窗口可见且几何稳定（连续两次读数一致才返回）；顺带解除右栏宽度卡死。 */
export async function ensureMainWindowVisible(
  main: CdpSession,
  pid: number,
  timeoutMs = 20_000,
): Promise<'visible' | 'timeout'> {
  const deadline = Date.now() + timeoutMs
  let frontmostTried = false
  for (;;) {
    if (await isWindowVisible(main)) {
      const stable = await evaluate<boolean>(main, `(() => {
        const pane = document.querySelector('[data-right-sidebar-pane="true"]')
        const w1 = pane ? Math.round(pane.getBoundingClientRect().width) : -1
        return new Promise((resolve) => setTimeout(() => {
          const pane2 = document.querySelector('[data-right-sidebar-pane="true"]')
          const w2 = pane2 ? Math.round(pane2.getBoundingClientRect().width) : -1
          resolve(document.visibilityState === 'visible' && Math.abs(w1 - w2) <= 1)
        }, 500))
      })()`).catch(() => false)
      if (stable) {
        await unwedgePaneWidth(main).catch(() => false)
        return 'visible'
      }
    } else if (!frontmostTried) {
      const osa = showWindowFrontmost(pid)
      log(`主窗口不可见，osascript 前置（pid=${pid}）：${osa.ok ? 'ok' : osa.stderr || '失败'}`)
      frontmostTried = true
      await sleep(1200)
    }
    if (Date.now() >= deadline) return await isWindowVisible(main) ? 'visible' : 'timeout'
    await sleep(500)
  }
}

// ------------------------------------------------------------------ 右栏读数

export interface AreaTabReading {
  testid: string
  tabId: string
  title: string
  selected: boolean
  closeLabel: string | null
}

export interface AreaStateReading {
  visible: boolean
  route: string
  strip: boolean
  stripButtons: string[]
  tabs: AreaTabReading[]
  content: { web: number; canvas: number; empty: number; nativeSurface: number }
  canvasMenu: boolean
  addressText: string | null
  canvasVersion: string | null
  entry: { present: boolean; pressed: string | null; label: string | null }
  popoutChip: boolean
  sash: { label: string | null; now: number | null; min: number | null; max: number | null } | null
  placeholders: string[]
  webviews: Array<{ appId: string | null; srcTail: string }>
  navRowInput: string
  dialogs: string[]
  textHead: string
}

/** 右栏 + 页签 + 会话路线的一次性读数（tabs 各场景的工作读数）。 */
export async function readAreaState(main: CdpSession): Promise<AreaStateReading> {
  return evaluate<AreaStateReading>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const q = (sel) => document.querySelector(sel)
    const tabs = Array.from(document.querySelectorAll('[role="tab"][data-tab-id]')).map((t) => ({
      testid: t.getAttribute('data-testid') || '',
      tabId: t.getAttribute('data-tab-id') || '',
      title: text(t.querySelector('span') || t).slice(0, 60),
      selected: t.getAttribute('aria-selected') === 'true',
      closeLabel: (t.querySelector('button[aria-label^="关闭"]') || {}).getAttribute ? t.querySelector('button[aria-label^="关闭"]').getAttribute('aria-label') : null,
    }))
    const sashEl = q('[role="separator"][aria-label]')
    const dialogs = Array.from(document.querySelectorAll('[role="alertdialog"], [role="dialog"], [data-testid="confirm-dialog"], [data-testid="topbar-logout-confirm"]'))
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
      .map((el) => (el.getAttribute('data-testid') || el.getAttribute('role') || 'dialog') + '=' + text(el).slice(0, 80))
    return {
      visible: document.visibilityState === 'visible',
      route: decodeURIComponent((location.href.split('route=')[1] || '')).slice(-120),
      strip: Boolean(q('[data-testid="browser-area-tab-strip"]')),
      stripButtons: Array.from(document.querySelectorAll('[data-testid="browser-area-tab-strip"] [aria-label]')).map((b) => b.getAttribute('aria-label') || '').filter(Boolean),
      tabs,
      content: {
        web: document.querySelectorAll('[data-testid="browser-area-content-web"]').length,
        canvas: document.querySelectorAll('[data-testid="browser-area-content-canvas"]').length,
        empty: document.querySelectorAll('[data-testid="browser-area-content-empty"]').length,
        nativeSurface: document.querySelectorAll('[data-testid="native-canvas-surface"]').length,
      },
      canvasMenu: Boolean(q('[data-testid="browser-area-canvas-menu"]')),
      addressText: q('[data-testid="browser-area-address-readonly"]') ? text(q('[data-testid="browser-area-address-readonly"]')).slice(0, 80) : null,
      canvasVersion: q('[data-testid="browser-area-canvas-version"]') ? text(q('[data-testid="browser-area-canvas-version"]')) : null,
      entry: (() => { const e = q('[data-testid="browser-area-entry-toggle"]'); return e ? { present: true, pressed: e.getAttribute('aria-pressed'), label: e.getAttribute('aria-label') } : { present: false, pressed: null, label: null } })(),
      popoutChip: Boolean(q('[data-testid="browser-area-entry-popout"]')),
      sash: sashEl ? { label: sashEl.getAttribute('aria-label'), now: sashEl.getAttribute('aria-valuenow') === null ? null : Number(sashEl.getAttribute('aria-valuenow')), min: sashEl.getAttribute('aria-valuemin') === null ? null : Number(sashEl.getAttribute('aria-valuemin')), max: sashEl.getAttribute('aria-valuemax') === null ? null : Number(sashEl.getAttribute('aria-valuemax')) } : null,
      placeholders: Array.from(document.querySelectorAll('[data-genui-canvas-placeholder]')).map((p) => p.getAttribute('data-genui-canvas-placeholder') || ''),
      webviews: Array.from(document.querySelectorAll('webview')).map((w) => {
        const src = w.getAttribute('src') || ''
        return { appId: (src.match(/\\/genui-apps\\/([^/?#]+)\\/index\\.html/) || [])[1] || null, srcTail: src.slice(-90) }
      }),
      navRowInput: (q('[data-testid="browser-area-nav-row"] input') || {}).value || '',
      dialogs,
      textHead: text(document.body).slice(0, 800),
    }
  })()`)
}

export interface WaitAreaOptions {
  timeoutMs?: number
  /** 断言（读数稳定窗内两次一致且都为真才算）。 */
  predicate: (state: AreaStateReading) => boolean
  label: string
  /** 覆盖活动 pid（默认取 setActivePid 注册的主进程 pid）：窗口被别的窗口盖住
   * （visibilityState=hidden，本机多实例并存）时 osascript 拉回前台——线程的
   * webview 在窗口隐藏时会被卸载，读数全 0。 */
  pid?: number
}

/** 当前实例主进程 pid（connectVisible / 重连后由 CLI 注册，waitAreaStable 自恢复用）。 */
let activePid: number | null = null

export function setActivePid(pid: number): void {
  activePid = pid
}

/** 等右栏读数进入目标状态且稳定（两次采样一致，间隔 ≥800ms），否则抛 CdpError。 */
export async function waitAreaStable(main: CdpSession, opts: WaitAreaOptions): Promise<AreaStateReading> {
  const timeoutMs = opts.timeoutMs ?? 15_000
  const deadline = Date.now() + timeoutMs
  const signatureOf = (state: AreaStateReading): string =>
    JSON.stringify(state.tabs) + '|' + String(state.strip) + '|' + String(state.content.canvas) + '|' + String(state.sash?.now ?? '') + '|' + String(state.popoutChip)
  let lastOk: AreaStateReading | null = null
  let lastOkAt = 0
  let last: AreaStateReading | null = null
  let lastFrontmostAt = 0
  for (;;) {
    const state = await readAreaState(main)
    last = state
    const pid = opts.pid ?? activePid
    if (!state.visible && pid && Date.now() - lastFrontmostAt >= 5_000) {
      const osa = showWindowFrontmost(pid)
      lastFrontmostAt = Date.now()
      log(`等待期间窗口不可见，osascript 前置（pid=${pid}）：${osa.ok ? 'ok' : osa.stderr || '失败'}`)
      await sleep(1200)
      await unwedgePaneWidth(main).catch(() => false)
      continue
    }
    if (state.visible && opts.predicate(state)) {
      const now = Date.now()
      if (lastOk && signatureOf(lastOk) === signatureOf(state) && now - lastOkAt >= 800) return state
      // 同签名但未满稳定窗：保留更早的 lastOk 让间隔继续增长；不同签名/首见才重置。
      if (!lastOk || signatureOf(lastOk) !== signatureOf(state)) {
        lastOk = state
        lastOkAt = now
      }
    } else {
      lastOk = null
    }
    if (Date.now() >= deadline) {
      throw new CdpError(`等待${opts.label}超时（${timeoutMs}ms，最后读数：${redactSecrets(JSON.stringify({ visible: last.visible, route: last.route.slice(-40), tabs: last.tabs, strip: last.strip, content: last.content, webviews: last.webviews.length })).slice(0, 300)}）`)
    }
    await sleep(400)
  }
}

// ------------------------------------------------------------------ 右栏交互

/** 点页签本体（真实点击中心点；被遮挡会等待）。 */
export async function clickTab(main: CdpSession, tabId: string, timeoutMs = 10_000): Promise<void> {
  await clickSelector(main, SEL.tab(tabId), timeoutMs)
}

/** 点页签的 ×（aria-label 以「关闭」开头）。 */
export async function clickTabClose(main: CdpSession, tabId: string, timeoutMs = 10_000): Promise<void> {
  await clickSelector(main, SEL.tabClose(tabId), timeoutMs)
}

/** 对触发按钮派发 keydown（Enter）开启 ⋯ 菜单（真实用户路径），随后读条目。 */
export async function openCanvasMenuAndRead(main: CdpSession): Promise<Array<MenuItemReading & { x: number; y: number }>> {
  // 切页签后 nav 行重渲有延迟：触发按钮出现并聚焦成功才算就绪（5 秒窗）。
  const deadline = Date.now() + 5_000
  let focused = false
  for (;;) {
    focused = await evaluate<boolean>(main, `(() => {
      const el = document.querySelector('[data-testid="browser-area-canvas-menu"]')
      if (!el) return false
      el.focus()
      return document.activeElement === el
    })()`).catch(() => false)
    if (focused || Date.now() >= deadline) break
    await sleep(300)
  }
  if (!focused) throw new CdpError('⋯ 菜单触发按钮不存在或无法聚焦（当前活动页签不是应用页签？）')
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter }, main.sessionId)
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter }, main.sessionId)
  await sleep(600)
  return readDropdownItems(main)
}

/** 读当前打开的下拉条目（带 ⋯ 菜单 testid 的那批）。 */
export async function readDropdownItems(main: CdpSession): Promise<Array<MenuItemReading & { x: number; y: number }>> {
  return evaluate<Array<MenuItemReading & { x: number; y: number }>>(main, `(() => {
    const out = []
    for (const el of document.querySelectorAll('[data-simple-dropdown-item="true"]')) {
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      const span = el.querySelector('[data-testid^="browser-area-canvas-menu-"]')
      if (!span) continue
      out.push({
        testid: span.getAttribute('data-testid'),
        text: ((span.textContent) || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
      })
    }
    return out
  })()`)
}

/** 开 ⋯ 菜单（默认）并点指定条目（点内层 span，激活冒泡到按钮），随后 Escape 收菜单。 */
export async function clickCanvasMenuItem(main: CdpSession, key: CanvasMenuKey, opts: { openFirst?: boolean } = {}): Promise<{ clicked: boolean; text: string | null }> {
  const expected = CANVAS_MENU_ITEMS.find((item) => item.key === key)
  const items = opts.openFirst === false ? await readDropdownItems(main) : await openCanvasMenuAndRead(main)
  const hit = items.find((item) => item.testid === expected?.testid)
  if (!hit) return { clicked: false, text: null }
  await clickAt(main, hit.x, hit.y)
  await sleep(400)
  await pressEscape(main)
  return { clicked: true, text: hit.text }
}

export async function pressEscape(main: CdpSession): Promise<void> {
  const esc = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...esc }, main.sessionId)
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...esc }, main.sessionId)
  await sleep(300)
}

/** 读 sonner 提示（保存动作的成功/失败提示，自动消失，出现后要尽快读）。 */
export async function readToasts(main: CdpSession): Promise<string[]> {
  return evaluate<string[]>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    return Array.from(document.querySelectorAll('[data-sonner-toast]')).map((el) => text(el).slice(0, 120))
  })()`).catch(() => [])
}

/**
 * 轮询读提示直到出现新提示或超时（提示几秒内会自动消失）。baseline 是点击前的
 * 提示快照（readToasts）：只认点击后新出现的提示（做差），上一步残留的提示
 * （如上一步的「已保存到空间」）不算这一步的证据。
 */
export async function waitToasts(main: CdpSession, timeoutMs = 6000, baseline: readonly string[] = []): Promise<string[]> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const fresh = freshToasts(await readToasts(main), baseline)
    if (fresh.length > 0) return fresh
    if (Date.now() >= deadline) return fresh
    await sleep(400)
  }
}

// ------------------------------------------------------------------ 顶层页签条

/**
 * 顶层页签条里的一枚页签。产品给普通页签提供了稳定标识：
 * data-tab-id（页签自身的 id，打开应用时是随机的 `webapp-<uuid>`）、data-tab-type、
 * data-app-id（页签所属的应用 id）与 data-active。
 */
export interface TopStripTab {
  id: string
  type: string
  app_id: string | null
  active: boolean
  title: string
}

export interface TopStripReading {
  /** 读到至少一枚带标识的页签才算支持；否则是构建不带标识，或页面不在工作区根。 */
  supported: boolean
  /** 至少一枚页签带 data-app-id；不带则无法按应用对号（构建早于应用标识）。 */
  app_ids_readable: boolean
  tabs: TopStripTab[]
  active_id: string | null
}

/**
 * 「保存到本机」与首页「打开」之后，应用页签的 data-app-id：`gen-ui-app-<appId>`
 * （启动器条目 id，GENUI_PINNED_APP_ID_PREFIX）。注意页签的 data-tab-id 不是它——
 * openAppTabAtom 给页签新铸随机 id。
 */
export function pinnedAppId(appId: string): string {
  return `gen-ui-app-${appId}`
}

/** 读顶层页签条：只认 data 标识，不靠类名或标题文字。 */
export async function readTopStrip(main: CdpSession): Promise<TopStripReading> {
  return evaluate<TopStripReading>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const tabs = Array.from(document.querySelectorAll('[data-testid="topbar-tab"]')).map((el) => ({
      id: el.getAttribute('data-tab-id') || '',
      type: el.getAttribute('data-tab-type') || '',
      app_id: el.getAttribute('data-app-id'),
      active: el.getAttribute('data-active') === 'true',
      title: text(el).slice(0, 120),
    }))
    const active = tabs.find((tab) => tab.active)
    return {
      supported: tabs.length > 0,
      app_ids_readable: tabs.some((tab) => tab.app_id),
      tabs,
      active_id: active ? active.id : null,
    }
  })()`).catch(() => ({ supported: false, app_ids_readable: false, tabs: [], active_id: null }))
}

/** 点顶层页签条里指定类型的页签（真实点击；多于一枚时点第一枚）。 */
export async function activateTopTabByType(main: CdpSession, tabType: string, timeoutMs = 10_000): Promise<void> {
  await clickSelector(main, `[data-testid="topbar-tab"][data-tab-type=${JSON.stringify(tabType)}]`, timeoutMs)
}

/**
 * 顶层页签按 id 的选择器（纯函数，单测覆盖）：页签 id 里可能出现引号等字符，
 * 统一用 JSON.stringify 转义。回会话页签优先按已取到的 id 点——按类型点会命中
 * 第一枚同类页签，多项目/多会话时点错。
 */
export function topTabSelectorById(tabId: string): string {
  return `[data-testid="topbar-tab"][data-tab-id=${JSON.stringify(tabId)}]`
}

/** 点顶层页签条里指定 id 的页签（真实点击）。 */
export async function activateTopTabById(main: CdpSession, tabId: string, timeoutMs = 10_000): Promise<void> {
  await clickSelector(main, topTabSelectorById(tabId), timeoutMs)
}

/**
 * 回首页的路径选择（纯函数，单测覆盖）：顶栏在（或项目头部也没有「返回首页」按钮）
 * → 直接点顶栏首页页签；顶栏不在且项目头部有「返回首页」→ 先点它离开项目再回首页。
 * 背景：活跃顶层页签是「项目」时顶栏整个不渲染（POO-249 免顶栏设计，不是缺陷），
 * openHome 点顶栏首页页签必超时。两者都没有时仍走顶栏路径——让 openHome 自己
 * 超时报错，错误信息里带得点上下文。
 */
export type HomeNavPlan = 'topbar-home-tab' | 'leave-project-then-topbar'

export function planHomeNavigation(reading: { topbar: boolean; homeButton: boolean }): HomeNavPlan {
  return reading.topbar || !reading.homeButton ? 'topbar-home-tab' : 'leave-project-then-topbar'
}

/**
 * 「保存到本机」的成功证据，三者任一成立即通过：
 * 1. 出现成功提示（本流程成功时不弹提示，这条只是兜底）；
 * 2. 卡片按钮变成「取消保存到本机」；
 * 3. 应用以顶层页签打开并且是当前页签（与卡片上「保存到本机」是同一条流程：安装后打开应用页签）。
 * 只有提示文字、没有成功字样的不算证据。页签按 data-app-id 对号。
 */
export function judgeSaveDevice(input: {
  toasts: readonly string[]
  card_button_text: string | null
  strip: TopStripReading | null
  app_id: string
}): { passed: boolean; evidence: string[] } {
  const evidence: string[] = []
  if (input.toasts.some((toast) => /已保存|保存成功/.test(toast))) evidence.push('toast')
  if ((input.card_button_text ?? '').includes('取消')) evidence.push('card_button')
  const tab = (input.strip?.tabs ?? []).find((candidate) => candidate.app_id === pinnedAppId(input.app_id))
  if (tab?.active) evidence.push('app_tab_active')
  return { passed: evidence.length > 0, evidence }
}

/**
 * 「保存到空间」的成功证据（与「保存到本机」同一规则）：成功提示匹配 /已保存|保存成功/
 * 或卡片按钮含「已保存」。产品失败文案（「无法将此应用打包保存。」「保存应用失败。」
 * 「当前没有可保存的空间。」）不是成功证据——此前「有任何提示就算成功」会把失败当成
 * 成功。提示由 waitToasts 做过差：只含本步点击后新出现的提示，不含上一步残留。
 */
export function judgeSaveSpace(input: {
  toasts: readonly string[]
  card_button_text: string | null
}): { passed: boolean; evidence: string[] } {
  const evidence: string[] = []
  if (input.toasts.some((toast) => /已保存|保存成功/.test(toast))) evidence.push('toast')
  if ((input.card_button_text ?? '').includes('已保存')) evidence.push('card_button')
  return { passed: evidence.length > 0, evidence }
}

/** 提示做差（纯函数）：只保留 baseline 里没有的新提示——上一步残留的提示不算这一步的证据。 */
export function freshToasts(current: readonly string[], baseline: readonly string[]): string[] {
  const base = new Set(baseline)
  return current.filter((toast) => !base.has(toast))
}

// ------------------------------------------------------------------ 卡片按钮与应用卡片

export interface CardButtonHit {
  x: number
  y: number
  text: string
  matched: string
}

/**
 * 卡片容器定位片段（纯字符串，嵌进 CDP 求值表达式；单测锁定契约）：
 * 占位条直接当容器；内嵌形态从 webview 向上最多 8 层，找第一个挂着一类卡片
 * 按钮的祖先。主路径 findCardButton 与 DOM 直点兜底共用这一个「找容器」规则，
 * 不会出现两条路径对同一卡片圈出不同容器。
 */
export function cardContainerFinderJs(appId: string): string {
  const patterns = [LABELS.open.source, LABELS.saveDevice.source, LABELS.saveSpace.source, LABELS.showInPane.source]
  return `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const patterns = ${JSON.stringify(patterns)}
    const hasCardButton = (el) => Array.from(el.querySelectorAll('button')).some((b) => patterns.some((re) => new RegExp(re).test(text(b))))
    const placeholder = document.querySelector('[data-genui-canvas-placeholder="${appId}"]')
    if (placeholder) return placeholder
    for (const w of document.querySelectorAll('webview')) {
      const src = w.getAttribute('src') || ''
      if (!src.includes('/genui-apps/${appId}/index.html')) continue
      let el = w.parentElement
      for (let i = 0; i < 8 && el; i++) {
        if (hasCardButton(el)) return el
        el = el.parentElement
      }
    }
    return null
  })()`
}

/**
 * DOM 直点兜底的求值表达式（纯字符串，单测锁定契约）：坐标点击被浮层盖住时，
 * 按与主路径同一容器规则圈卡片，挑目标类按钮里第一个**非 disabled、非零矩形**的，
 * 直接对元素派发 DOM click（元素精确，不受遮挡影响）。返回 via='dom' 标记兜底通道，
 * 没点到时 via 为 null。
 */
export function directCardClickExpression(appId: string, patternSource: string): string {
  return `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const patterns = ${JSON.stringify([patternSource])}
    const cardPresent = () => document.querySelector('[data-genui-canvas-placeholder="${appId}"], webview[src*="/genui-apps/${appId}/index.html"]')
    if (!cardPresent()) return { clicked: false, text: null, via: null }
    const container = ${cardContainerFinderJs(appId)}
    if (!container) return { clicked: false, text: null, via: null }
    const button = Array.from(container.querySelectorAll('button')).find((b) => {
      if (b.disabled) return false
      const r = b.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return false
      return patterns.some((re) => new RegExp(re).test(text(b)))
    })
    if (!button) return { clicked: false, text: null, via: null }
    const label = text(button).slice(0, 40)
    button.click()
    return { clicked: true, text: label, via: 'dom' }
  })()`
}

/**
 * 在指定应用卡片的容器里找「类别」按钮（open/saveDevice/saveSpace/showInPane），
 * 返回可点中心点；找不到返回 null。占位条与内嵌两种形态都覆盖。
 * 会话线程是虚拟列表：卡片滚出视口后按钮不在 DOM——先在聊天视口里分步滚动把
 * 卡片带回来（上下交替，封顶尝试），再读按钮。
 */
export async function findCardButton(main: CdpSession, appId: string, kind: 'open' | 'saveDevice' | 'saveSpace' | 'showInPane', timeoutMs = 12_000): Promise<CardButtonHit | null> {
  const patterns = [LABELS.open.source, LABELS.saveDevice.source, LABELS.saveSpace.source, LABELS.showInPane.source]
  const kinds = ['open', 'saveDevice', 'saveSpace', 'showInPane']
  const findExpression = `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const patterns = ${JSON.stringify(patterns)}
    const kinds = ${JSON.stringify(kinds)}
    const classify = (t) => { const hit = patterns.findIndex((re) => new RegExp(re).test(t)); return hit < 0 ? null : kinds[hit] }
    const wanted = ${JSON.stringify(kind)}
    const cardPresent = () => document.querySelector('[data-genui-canvas-placeholder="${appId}"], webview[src*="/genui-apps/${appId}/index.html"]')
    if (!cardPresent()) return 'NO_CARD'
    const container = ${cardContainerFinderJs(appId)}
    if (!container) return 'NO_CONTAINER'
    const hits = []
    for (const b of container.querySelectorAll('button')) {
      const t = text(b)
      const k = classify(t)
      if (k !== wanted) continue
      const r = b.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      const covered = !(hit === b || b.contains(hit) || (hit && hit.contains(b)))
      hits.push({ x: r.x + r.width / 2, y: r.y + r.height / 2, text: t.slice(0, 40), matched: k, covered })
    }
    if (hits.length === 0) return 'NO_BUTTON'
    const free = hits.find((h) => !h.covered)
    if (free) return free
    const any = container.querySelector('button')
    if (any) any.scrollIntoView({ block: 'center' })
    return 'COVERED'
  })()`
  const scrollStep = `(() => {
    const cardPresent = () => document.querySelector('[data-genui-canvas-placeholder="${appId}"], webview[src*="/genui-apps/${appId}/index.html"]')
    if (cardPresent()) return 'present'
    let vp = null
    let maxH = 0
    for (const v of document.querySelectorAll('[data-radix-scroll-area-viewport]')) {
      const h = v.clientHeight
      if (h > maxH) { maxH = h; vp = v }
    }
    if (!vp || maxH < 200) return 'NO_VIEWPORT'
    const step = Math.max(600, Math.round(vp.clientHeight * 0.8))
    if (vp.scrollTop > 0) {
      vp.scrollTop = Math.max(0, vp.scrollTop - step)
      return 'up'
    }
    vp.scrollTop = Math.min(vp.scrollHeight, vp.scrollTop + step)
    return 'down'
  })()`
  const deadline = Date.now() + timeoutMs
  let scrolls = 0
  for (;;) {
    const found = await evaluate<CardButtonHit & { covered?: boolean } | 'NO_BUTTON' | 'COVERED' | 'NO_CARD' | 'NO_CONTAINER' | null>(main, findExpression)
    if (found && typeof found === 'object' && found.covered !== true) return found as CardButtonHit
    if (Date.now() >= deadline) return null
    // NO_BUTTON 可能是零矩形瞬态（卡片头部渲染中/隐藏壳恢复中）——同样重试到截止。
    // 卡片不在 DOM：滚聊天视口把它带回来（上限 ~14 步），滚完等虚拟列表渲染。
    if (found === 'NO_CARD' && scrolls < 14) {
      const dir = await evaluate<string>(main, scrollStep).catch(() => 'NO_VIEWPORT')
      scrolls++
      if (dir === 'NO_VIEWPORT') return null
      await sleep(450)
      continue
    }
    await sleep(500)
  }
}

/**
 * 点应用卡片的「在右侧打开」（等真实点击完成）。返回按钮文字与点击通道：
 * via='coordinate' 坐标点击（主路径）、via='dom' 坐标走不通时的 DOM 直点兜底
 * （过滤 disabled 与零矩形按钮）、via=null 两路都没点上。两条路径都打一行日志，
 * 便于实跑复盘兜底是否真实触发。
 */
export async function clickCardOpenInPane(main: CdpSession, appId: string, timeoutMs = 12_000): Promise<{ clicked: boolean; text: string | null; via: 'coordinate' | 'dom' | null }> {
  const hit = await findCardButton(main, appId, 'open', timeoutMs)
  if (hit) {
    await clickAt(main, hit.x, hit.y)
    log(`卡片按钮坐标点击命中「${hit.text}」（appId=${appId}，via=coordinate）`)
    return { clicked: true, text: hit.text, via: 'coordinate' }
  }
  // 兜底：坐标点击被浮层盖住（如「跳到最新」悬浮球）时不放弃——按同一容器规则直接
  // 对按钮元素派发 DOM click（元素精确，不受遮挡影响），并回报按钮文字与通道。
  const direct = await evaluate<{ clicked: boolean; text: string | null; via: 'dom' | null }>(
    main,
    directCardClickExpression(appId, LABELS.open.source),
  ).catch(() => ({ clicked: false, text: null, via: null as 'dom' | null }))
  if (direct.clicked) log(`卡片按钮 DOM 直点兜底命中「${direct.text ?? ''}」（appId=${appId}，via=dom）`)
  return direct
}

// ------------------------------------------------------------------ 网页页签与应用内交互

/** 在当前会话的右栏开一个网页页签（生产入口 browserArea.openUrl）。 */
export async function openWebTab(main: CdpSession, sessionId: string, url: string): Promise<{ opened: boolean; error: string | null }> {
  const result = await evaluate<string>(main, `window.electronAPI && window.electronAPI.browserArea && window.electronAPI.browserArea.openUrl
    ? window.electronAPI.browserArea.openUrl({ sessionId: ${JSON.stringify(sessionId)}, url: ${JSON.stringify(url)} }).then(() => 'ok').catch((e) => 'ERR:' + String(e && e.message || e).slice(0, 120))
    : Promise.resolve('NO_BRIDGE')`)
  return { opened: result === 'ok', error: result === 'ok' ? null : result }
}

export interface AppDomReading {
  title: string
  inputs: Array<{ index: number; value: string; type: string }>
  textHead: string
}

/** 读应用本体（附着目标后）：输入框值与文本头。 */
export async function readAppDom(app: CdpSession): Promise<AppDomReading> {
  return evaluate<AppDomReading>(app, `(() => {
    const inputs = Array.from(document.querySelectorAll('input, textarea')).map((el, index) => ({
      index,
      value: String(el.value ?? '').slice(0, 60),
      type: el.getAttribute('type') || el.tagName.toLowerCase(),
    }))
    return {
      title: (document.title || '').slice(0, 60),
      inputs,
      textHead: ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').trim().slice(0, 200),
    }
  })()`)
}

/** 往应用第 index 个输入框真实打字（点击聚焦 → 全选 → insertText → 核对）。 */
export async function typeAppInput(app: CdpSession, index: number, value: string): Promise<{ ok: boolean; readback: string | null }> {
  const rect = await evaluate<{ x: number; y: number } | null>(app, `(() => {
    const el = document.querySelectorAll('input, textarea')[${index}]
    if (!el) return null
    el.scrollIntoView({ block: 'center' })
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return null
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`)
  if (!rect) return { ok: false, readback: null }
  await clickAt(app, rect.x, rect.y)
  await sleep(300)
  const modifier = process.platform === 'darwin' ? 4 : 2
  const selectAll = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: modifier }
  await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...selectAll }, app.sessionId)
  await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...selectAll }, app.sessionId)
  await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, app.sessionId)
  await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, app.sessionId)
  await app.cdp.send('Input.insertText', { text: value }, app.sessionId)
  await sleep(400)
  const readback = await evaluate<string | null>(app, `(() => {
    const el = document.querySelectorAll('input, textarea')[${index}]
    return el ? String(el.value ?? '').slice(0, 60) : null
  })()`)
  return { ok: readback === value, readback }
}

/** 附着应用载体目标（优先右栏载体 URL 特征），返回 null 表示找不到。 */
export async function attachAppCarrier(cdp: CdpClient, appId: string, timeoutMs = 20_000): Promise<{ session: CdpSession; target: CdpTargetInfo } | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const targets = await listTargets(cdp)
    const like = pickAppTarget(targets, appId)
    if (like) return { session: await attachTarget(cdp, like as CdpTargetInfo), target: like as CdpTargetInfo }
    if (Date.now() >= deadline) return null
    await sleep(500)
  }
}

/** 当前全部应用载体目标（webview/page/iframe + /genui-apps/）。 */
export async function listAppCarrierTargets(cdp: CdpClient): Promise<Array<{ targetId: string; type: string; url: string; appId: string | null }>> {
  const targets = await listTargets(cdp)
  return targets
    .filter((t) => (t.type === 'webview' || t.type === 'page' || t.type === 'iframe') && (t.url || '').includes('/genui-apps/'))
    .map((t) => ({ targetId: t.targetId, type: t.type, url: (t.url || '').slice(-110), appId: (t.url || '').match(/\/genui-apps\/([^/?#]+)\/index\.html/)?.[1] ?? null }))
}

// ------------------------------------------------------------------ 独立窗口

export interface CarrierReading {
  win: boolean
  tabs: Array<{ tabId: string; testid: string; selected: boolean }>
  returnButton: string | null
  nativeSurface: number
  contentCanvas: number
  canvasMenu: boolean
}

/** 读独立窗口（附着 browser-area.html 目标后）的页签与内容区。 */
export async function readCarrierWindow(carrier: CdpSession): Promise<CarrierReading> {
  return evaluate<CarrierReading>(carrier, `(() => {
    const q = (sel) => document.querySelector(sel)
    return {
      win: Boolean(q('[data-testid="browser-area-window"]')),
      tabs: Array.from(document.querySelectorAll('[role="tab"][data-tab-id]')).map((t) => ({
        tabId: t.getAttribute('data-tab-id') || '',
        testid: t.getAttribute('data-testid') || '',
        selected: t.getAttribute('aria-selected') === 'true',
      })),
      returnButton: q('[data-testid="browser-area-return-to-sidebar"]') ? q('[data-testid="browser-area-return-to-sidebar"]').getAttribute('aria-label') : null,
      nativeSurface: document.querySelectorAll('[data-testid="native-canvas-surface"]').length,
      contentCanvas: document.querySelectorAll('[data-testid="browser-area-content-canvas"]').length,
      canvasMenu: Boolean(q('[data-testid="browser-area-canvas-menu"]')),
    }
  })()`)
}

/** 等独立窗口 page 目标出现并附着（URL 含 browser-area.html），并等页签 mirror 填充。 */
export async function attachCarrierWindow(cdp: CdpClient, timeoutMs = 20_000): Promise<{ session: CdpSession; target: CdpTargetInfo } | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const targets = await listTargets(cdp)
    const carrier = targets.find((t) => t.type === 'page' && /browser-area\.html/.test(t.url || ''))
    if (carrier) {
      const session = await attachTarget(cdp, carrier)
      // 独立窗口的 mirror 从主窗口广播填充，附着后立刻读会是空的——等页签出现。
      const mirrorDeadline = Date.now() + 10_000
      for (;;) {
        const state = await readCarrierWindow(session)
        if (state.tabs.length > 0 || state.returnButton) return { session, target: carrier }
        if (Date.now() >= mirrorDeadline) return { session, target: carrier }
        await sleep(400)
      }
    }
    if (Date.now() >= deadline) return null
    await sleep(500)
  }
}

/** 点独立窗口里的页签（真实点击）。 */
export async function clickCarrierTab(carrier: CdpSession, tabId: string, timeoutMs = 10_000): Promise<void> {
  await clickSelector(carrier, SEL.tab(tabId), timeoutMs)
}

// ------------------------------------------------------------------ 拖拽条

export interface SashInteractionResult {
  label: string | null
  before: number | null
  afterRight: number | null
  afterLeft: number | null
  focused: boolean
}

/** 聚焦拖拽条后按方向键（真实键盘事件），读 aria-valuenow 变化。 */
export async function sashKeyboardInteraction(main: CdpSession, rights: number, lefts: number): Promise<SashInteractionResult> {
  const focus = await evaluate<{ focused: boolean; now: number | null; label: string | null }>(main, `(() => {
    const el = document.querySelector('[role="separator"][aria-label]')
    if (!el) return { focused: false, now: null, label: null }
    el.focus()
    return { focused: document.activeElement === el, now: el.getAttribute('aria-valuenow') === null ? null : Number(el.getAttribute('aria-valuenow')), label: el.getAttribute('aria-label') }
  })()`)
  const press = async (key: 'ArrowRight' | 'ArrowLeft'): Promise<void> => {
    // 焦点没落在拖拽条上就不发方向键（会误激活顶层页签的 roving）。
    const stillFocused = await evaluate<boolean>(main, `(() => {
      const el = document.querySelector('[role="separator"][aria-label]')
      return Boolean(el) && document.activeElement === el
    })()`).catch(() => false)
    if (!stillFocused) return
    const code = { key, code: key, windowsVirtualKeyCode: key === 'ArrowRight' ? 39 : 37 }
    await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...code }, main.sessionId)
    await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...code }, main.sessionId)
    await sleep(400)
  }
  for (let i = 0; i < rights; i++) await press('ArrowRight')
  const afterRight = await readSashNow(main)
  for (let i = 0; i < lefts; i++) await press('ArrowLeft')
  const afterLeft = await readSashNow(main)
  return { label: focus.label, before: focus.now, afterRight, afterLeft, focused: focus.focused }
}

export async function readSashNow(main: CdpSession): Promise<number | null> {
  return evaluate<number | null>(main, `(() => {
    const el = document.querySelector('[role="separator"][aria-label]')
    return el && el.getAttribute('aria-valuenow') !== null ? Number(el.getAttribute('aria-valuenow')) : null
  })()`).catch(() => null)
}

// ------------------------------------------------------------------ 原生确认框（launch.ts 包装器的 message-box 钩子）

/** wrapper-diag.json（launch.ts 包装器自检，含 message_box_hooked）。 */
export interface WrapperDiag {
  message_box_hooked?: boolean
  [key: string]: unknown
}

/** 读实例的 wrapper-diag.json（读不到返回 null）。 */
export function readWrapperDiag(instanceDir: string): WrapperDiag | null {
  try {
    const parsed = JSON.parse(readFileSync(join(instanceDir, 'run', 'wrapper-diag.json'), 'utf8')) as unknown
    return parsed && typeof parsed === 'object' ? parsed as WrapperDiag : null
  } catch {
    return null
  }
}

/**
 * 关闭确认框的应答选择（纯函数）：优先用已知的 cancelId（生产 buttons=[取消, 关闭]
 * 时 cancelId=0），没有就选文字含「取消」的按钮序号，再没有给 0。
 */
export function chooseCancelResponse(input: { buttons?: string[] | null; cancelId?: number | null }): number {
  if (typeof input.cancelId === 'number' && input.cancelId >= 0) return input.cancelId
  const buttons = input.buttons ?? []
  const cancelIndex = buttons.findIndex((b) => b.includes('取消'))
  return cancelIndex >= 0 ? cancelIndex : 0
}

/** message-box-calls.jsonl 的一行（launch.ts 包装器记录的原生 MessageBox 调用）。 */
export interface MessageBoxCall {
  at: string
  scripted: boolean
  type: string | null
  title: string | null
  message: string | null
  detail: string | null
  buttons: string[] | null
  defaultId: number | null
  cancelId: number | null
}

/** 解析 message-box-calls.jsonl 文本为调用记录（坏行跳过）。 */
export function parseMessageBoxCalls(text: string): MessageBoxCall[] {
  const calls: MessageBoxCall[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const raw = JSON.parse(line) as Record<string, unknown>
      calls.push({
        at: typeof raw.at === 'string' ? raw.at : '',
        scripted: raw.scripted === true,
        type: typeof raw.type === 'string' ? raw.type : null,
        title: typeof raw.title === 'string' ? raw.title : null,
        message: typeof raw.message === 'string' ? raw.message : null,
        detail: typeof raw.detail === 'string' ? raw.detail : null,
        buttons: Array.isArray(raw.buttons) ? raw.buttons.map((b) => String(b)) : null,
        defaultId: typeof raw.defaultId === 'number' ? raw.defaultId : null,
        cancelId: typeof raw.cancelId === 'number' ? raw.cancelId : null,
      })
    } catch { /* 坏行跳过 */ }
  }
  return calls
}

/** 读 message-box-calls.jsonl 全部记录（不存在返回空）。 */
export function readMessageBoxCalls(instanceDir: string): MessageBoxCall[] {
  try {
    return parseMessageBoxCalls(readFileSync(join(instanceDir, 'run', 'message-box-calls.jsonl'), 'utf8'))
  } catch {
    return []
  }
}

/**
 * 写 message-box 应答文件（launch.ts 包装器每次 showMessageBox 时读取）：
 * `{"response": <索引>, "checkboxChecked": false}`，0600。用完由调用方删除，
 * 避免误应答本实例后续的真实对话框。
 */
export function writeMessageBoxAnswer(instanceDir: string, response: number): string {
  const file = join(instanceDir, 'run', 'message-box-answer.json')
  writeFileSync(file, `${JSON.stringify({ response, checkboxChecked: false })}\n`, { mode: 0o600 })
  return file
}

/** 删除 message-box 应答文件（不存在忽略）。 */
export function clearMessageBoxAnswer(instanceDir: string): void {
  try {
    unlinkSync(join(instanceDir, 'run', 'message-box-answer.json'))
  } catch { /* 不存在就算了 */ }
}


export interface NativeSheetCapability {
  available: boolean
  reason: string | null
}

let sheetCapability: NativeSheetCapability | null = null

/**
 * 探测本机能否用 System Events 枚举窗口（读/点原生确认框的前提）。
 * 部分主机只放行 `set frontmost`，window/sheet 枚举会被 TCC 拒（-25211）——
 * 被拒时原生确认框读不了也点不了，相关场景记 not_run（也不去点 ×，避免开出
 * 无法应答的模态框）。结果按进程内缓存。
 */
export function nativeSheetsAvailable(pid: number): NativeSheetCapability {
  if (sheetCapability) return sheetCapability
  const script = `tell application "System Events" to tell (first application process whose unix id is ${pid}) to get count of windows`
  const run = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 10_000 })
  if (run.status === 0) {
    sheetCapability = { available: true, reason: null }
  } else {
    sheetCapability = { available: false, reason: ((run.stderr || '') + (run.stdout || '')).trim().slice(0, 200) || `osascript exit=${run.status}` }
  }
  return sheetCapability
}

// ------------------------------------------------------------------ 原生确认框（macOS System Events，本机 TCC 拒绝时不可用）

export interface NativeSheetReading {
  found: boolean
  message: string | null
  buttons: string[]
  raw: string
}

/** 读主进程的窗口 sheet（关闭应用页签的确认框是原生 dialog.showMessageBox）。 */
export function readNativeSheets(pid: number): NativeSheetReading {
  const script = `
    tell application "System Events"
      tell (first application process whose unix id is ${pid})
        repeat with w in windows
          if (count of sheets of w) > 0 then
            set sh to sheet 1 of w
            set btns to {}
            repeat with b in buttons of sh
              set end of btns to (name of b as text)
            end repeat
            set msgBits to {}
            try
              repeat with st in (static texts of sh)
                set end of msgBits to (value of st as text)
              end repeat
            end try
            set AppleScript's text item delimiters to " || "
            return ((btns as text) & " ## " & (msgBits as text))
          end if
        end repeat
      end tell
    end tell
    return "NO_SHEET"`
  const run = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 15_000 })
  const raw = ((run.stdout || '') + (run.stderr || '')).trim()
  if (run.status !== 0 || raw.includes('NO_SHEET') || raw.length === 0) {
    return { found: false, message: null, buttons: [], raw: raw.slice(0, 300) }
  }
  const [btnPart, msgPart] = raw.split(' ## ')
  const buttons = (btnPart || '').split('||').map((s) => s.trim()).filter((s) => s.length > 0 && s !== 'missing value')
  const message = (msgPart || '').split('||').map((s) => s.trim()).filter((s) => s.length > 0).join(' ').slice(0, 200) || null
  return { found: buttons.length > 0, message, buttons, raw: raw.slice(0, 300) }
}

/** 点原生确认框上的按钮（「取消」）。找不到 sheet 或按钮时返回 false。 */
export function clickNativeSheetButton(pid: number, buttonText: string): { clicked: boolean; raw: string } {
  const script = `
    tell application "System Events"
      tell (first application process whose unix id is ${pid})
        repeat with w in windows
          if (count of sheets of w) > 0 then
            tell sheet 1 of w
              repeat with b in buttons
                if (name of b as text) is "${buttonText}" then
                  click b
                  return "clicked"
                end if
              end repeat
            end tell
          end if
        end repeat
      end tell
    end tell
    return "NO_BUTTON"`
  const run = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 15_000 })
  const raw = ((run.stdout || '') + (run.stderr || '')).trim()
  return { clicked: run.status === 0 && raw.includes('clicked'), raw: raw.slice(0, 300) }
}

// ------------------------------------------------------------------ 退出与拉起（重启，可在中间挂钩子）

export interface HookedRestartResult {
  ok: boolean
  pid: number
  debug_port: number
  cdp_ws_url: string
  old_pid: number
  between: string | null
}

/**
 * 保留实例目录与登录态的重启（结构同 apps-refactor-lib.restartPreserve，
 * 在「进程已退出」与「原地拉起」之间可以跑一个钩子——APPTAB-06 用它删应用文件）。
 * 本文件自含这份实现，不改旧库。
 */
export async function restartPreserveBetween(
  repoRoot: string,
  instance: number,
  instanceRoot: string,
  newPort: number,
  between?: () => Promise<string | void>,
): Promise<HookedRestartResult> {
  const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  const { session, instanceDir } = pointer
  const sessionFile = join(instanceDir, 'session.json')
  const { cdp, main } = await connectMain(session)
  try {
    await evaluate(main, '(() => { window.electronAPI.menuQuit(); return true })()')
  } finally {
    cdp.close()
  }
  let exited = false
  for (let i = 0; i < 60; i++) {
    const rows = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout ?? ''
    if (!rows.includes(session.marker)) {
      exited = true
      break
    }
    await sleep(500)
  }
  if (!exited) throw new CdpError(`重启：旧进程 30 秒内未退出（pid=${session.pid}）`)
  await sleep(1500)

  let betweenNote: string | null = null
  if (between) {
    const note = await between()
    betweenNote = typeof note === 'string' && note.length > 0 ? note : 'hook-done'
  }

  const env = buildChildEnv(process.env as Record<string, string | undefined>, instanceDir, instance)
  const electronReal = join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
  const electronShim = join(repoRoot, 'node_modules', '.bin', 'electron')
  const electronBin = existsSync(electronReal) ? electronReal : electronShim
  const stderrFile = join(instanceDir, 'run', 'client-stderr-restart.log')
  const fd = openSync(stderrFile, 'a', 0o600)
  const child = spawn(electronBin, [`--remote-debugging-port=${newPort}`, session.marker], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', fd, fd],
    detached: true,
  })
  child.unref()

  let ws = ''
  for (let i = 0; i < 80; i++) {
    try {
      ws = await fetchBrowserWsUrl(newPort, 2000)
      break
    } catch {
      await sleep(500)
    }
  }
  if (!ws) throw new CdpError(`重启：新调试端口 ${newPort} 40 秒内不可用`)
  const next: SessionInfo = { ...session, pid: child.pid as number, debug_port: newPort, cdp_ws_url: ws }
  writeFileSync(sessionFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  return { ok: true, pid: child.pid as number, debug_port: newPort, cdp_ws_url: ws, old_pid: session.pid, between: betweenNote }
}

/** 读懂进程是否已退出（ps 找 marker）。 */
export function processWithMarkerGone(marker: string): boolean {
  const rows = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout ?? ''
  return !rows.includes(marker)
}

// ------------------------------------------------------------------ 会话日志里的应用标题（权威来源）

/**
 * 从会话日志读 generate_app 的 title 序列（卡片头渲染有延迟，DOM 读数可能为空；
 * 日志里的 toolInput.title 是权威值）。第 1 个对应应用 A，第 2 个对应应用 B。
 */
export async function readGenerateAppTitles(instanceDir: string, sessionId: string): Promise<string[]> {
  const found = await findSessionFiles(instanceDir, sessionId)
  if (!found.polo_jsonl) return []
  let parsed
  try {
    parsed = parseSessionJsonl(readFileSync(found.polo_jsonl, 'utf8'))
  } catch {
    return []
  }
  const titles: string[] = []
  for (const record of parsed.records) {
    const raw = typeof record.toolName === 'string' ? record.toolName : ''
    if (normalizeToolName(raw) !== 'generate_app') continue
    const input = record.toolInput
    const title = input && typeof input === 'object' && typeof (input as Record<string, unknown>).title === 'string'
      ? (input as Record<string, unknown>).title as string
      : null
    if (title !== null) titles.push(title)
  }
  return titles
}

// ------------------------------------------------------------------ 会话切换与登录界面

export function isLoginScreen(reading: { entry: { present: boolean }; textHead: string }): boolean {
  return !reading.entry.present && /登录与注册|浏览器登录|登录/.test(reading.textHead.slice(0, 200))
}

/** 在会话列表里点开一条会话（滚动进视口后真实点击），等输入框出现；行不在列表时重试。 */
export async function openSessionFromList(main: CdpSession, sessionId: string, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + 12_000
  let found = false
  for (;;) {
    found = await evaluate<boolean>(main, `(() => {
      const row = document.querySelector('[data-testid="session-row"][id="item-${sessionId}"]')
      if (!row) return false
      row.scrollIntoView({ block: 'center' })
      return true
    })()`).catch(() => false)
    if (found || Date.now() >= deadline) break
    await sleep(2500)
  }
  if (!found) return false
  await clickSelector(main, SEL.sessionRow(sessionId), timeoutMs)
  await waitFor(main, `会话 ${sessionId} 的输入框`, timeoutMs, `Boolean(document.querySelector('[contenteditable="true"]'))`)
  await sleep(800)
  return true
}

// ------------------------------------------------------------------ 应用文件（APPTAB-06 / APPTAB-04 失败提示）

export interface AppFileMove {
  original: string
  backup: string | null
}

/** 把应用的 index.html 挪到同目录备份名（不再在原位），返回原路径。 */
export async function moveAppFileAway(instanceDir: string, sessionId: string, appId: string): Promise<AppFileMove> {
  const sessionDir = (await findSessionFiles(instanceDir, sessionId)).session_dir
  if (!sessionDir) throw new LiveAdminError('SESSION_LOG_NOT_FOUND', `会话目录没找到：${sessionId}`, 1)
  const original = join(sessionDir, 'data', 'genui-apps', appId, 'index.html')
  if (!existsSync(original)) throw new LiveAdminError('APP_FILE_NOT_FOUND', `应用文件不存在：${original}`, 1)
  const backup = `${original}.poo339-moved`
  renameSync(original, backup)
  return { original, backup }
}

/** 把挪走的 index.html 放回原位。 */
export function restoreAppFile(move: AppFileMove): void {
  if (!move.backup || !existsSync(move.backup)) return
  renameSync(move.backup, move.original)
}

// ------------------------------------------------------------------ 重新登录（只调用现成 login.ts）

export interface ReloginResult {
  ok: boolean
  code: string | null
  output_tail: string
}

/**
 * 重新登录隔离实例：只调用仓库现成的 login.ts（凭据由它自管，本框架不接触）。
 * evidenceDir 必须已在仓库之外。最多 attempts 次（默认 2）。
 */
export async function reloginViaScript(repoRoot: string, instance: number, instanceRoot: string, evidenceDir: string, attempts = 2): Promise<ReloginResult> {
  ensureDir(evidenceDir)
  let tail = ''
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const run = spawnSync('bun', [
      'apps/electron/e2e/live-admin/login.ts',
      '--account', 'enterprise',
      '--instance', String(instance),
      '--instance-root', instanceRoot,
      '--evidence-dir', evidenceDir,
    ], { cwd: repoRoot, encoding: 'utf8', timeout: 5 * 60_000 })
    tail = ((run.stdout || '') + '\n' + (run.stderr || '')).trim().slice(-800)
    if (run.status === 0) return { ok: true, code: null, output_tail: redactSecrets(tail) }
    log(`login.ts 第 ${attempt} 次失败（exit=${run.status}）`)
  }
  return { ok: false, code: 'RELOGIN_FAILED', output_tail: redactSecrets(tail) }
}
