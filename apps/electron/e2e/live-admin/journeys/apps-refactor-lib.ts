// POO-339 画布应用与生成式界面卡片重构验收 — 共享助手库。
// 本文件只放可复用的助手：连接/附着、会话指针、输入框、发送、等轮次、进入项目、
// 新建会话、应用卡片读数、附着应用目标、截图、保留登录态重启、设置页开关操作、
// 会话日志解析（纯函数）。CLI 在 apps-refactor.ts。
//
// 只引用上游卡的 ../cdp.ts 与 ../launch.ts（不改它们）；不改任何产品代码。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets；文件一律 0600。
//
// 本工作树是「旧界面」基线（应用卡片按钮是「在画布中打开」「固定到标签页」「保存到
// 我的应用」；改名后的「在右侧打开」「保存到本机」「保存到空间」在后续集成落地）。
// 界面文案全部收在 LABELS 里（正则同时收新旧两版），切到新界面时是纯数据改动。

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync, type Dirent } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import {
  CdpClient,
  CdpError,
  attachMainWindow,
  attachTarget,
  clickAt,
  clickSelector,
  evaluate,
  fetchBrowserWsUrl,
  redactSecrets,
  screenshot,
  sleep,
  waitFor,
  type CdpSession,
  type CdpTargetInfo,
} from '../cdp.ts'
import {
  buildChildEnv,
  LiveAdminError,
  resolveInstanceDir,
  type SessionInfo,
} from '../launch.ts'

// ------------------------------------------------------------------ 常量与标签

export const LOG_PREFIX = '[apps-refactor-journey]'
export const STAGING_HOSTNAME = 'staging.admin.z-h-ai.com'

/** 每轮对话的超时上限（Plan：5 分钟一轮）。 */
export const TURN_TIMEOUT_MS = 5 * 60_000
/** 判定空闲前的宽限：发送键回来后至少观察这么久（≥6 秒）。 */
export const TURN_STABILITY_MS = 6_000
/** 从发送那一刻起至少经过这么久才允许判空闲（防止读数抖动）。 */
export const TURN_MIN_TOTAL_MS = 6_000
/** 轮询间隔。 */
export const TURN_POLL_MS = 2_000

/**
 * 旅程依赖的全部界面文案（正则同时收「旧界面 | 新界面」两版）。
 * 集成后切换到新文案时这里是唯一要改的数据面；
 * 显式记录哪些匹配到了旧版/新版，便于 conclude 区分 base-only 行为。
 */
export const LABELS = {
  /** 应用卡片「在右侧打开」入口：旧「在画布中打开」/ 新「在右侧打开」。 */
  open: /在画布中打开|在右侧打开/,
  /** 保存到本机：旧「固定到标签页」/ 新「保存到本机」。 */
  saveDevice: /固定到标签页|保存到本机/,
  /** 保存到空间：旧「保存到我的应用」/ 新「保存到空间」。 */
  saveSpace: /保存到我的应用|保存到空间/,
  /** 右栏里「回到对话/显示」入口：旧「在画布中显示」/ 新「在右侧显示」。 */
  showInPane: /在画布中显示|在右侧显示/,
  /** 卡片已进右栏的占位说明文字。 */
  openedInPane: /已在右侧画布打开|已在右侧打开/,
  /** 内联卡片开关行标签（新旧同名，纯字符串便于精确匹配）。 */
  inlineToggle: '交互式界面卡片',
  /** 应用开关行标签：旧「画布应用」/ 新「在对话中创建应用」。 */
  appToggle: /画布应用|在对话中创建应用/,
  /** 右栏拖拽条无障碍名：旧「调整画布宽度」/ 新「调整面板宽度」。 */
  resizeSash: /调整画布宽度|调整面板宽度/,
  /** 会话停止按钮（运行中才存在）。 */
  stop: /停止|中断|Stop/,
  /** 侧栏「新建会话」按钮文字。 */
  newSession: '新建会话',
  /** 关键字（share-q 软判定）：回答应区分自己的应用与空间应用并指向保存/发布。 */
  shareKeywords: ['我的应用', '空间应用', '保存', '发布'] as const,
} as const

/** 旅程用到的 DOM 选择器（test id 事实都集中在这里）。 */
export const SELECTORS = {
  composer: '[contenteditable="true"]',
  send: 'button[type="submit"][aria-label="发送消息"]',
  /** 侧栏「新建会话」按钮（AppShell 的 data-tutorial 标记）。 */
  newChat: '[data-tutorial="new-chat-button"]',
  /** 顶栏首页页签（回首页用）。 */
  homeTab: '[data-testid="topbar-home-tab"]',
  /** 项目卡片（属性名叫空间，值是项目编号）。 */
  projectCard: (projectId: string) => `[data-testid="home-project-card"][data-product-space-id="${projectId}"]`,
  /** 顶栏账号菜单触发钮 + 设置入口。 */
  accountMenu: '[data-testid="topbar-account"]',
  accountSettings: '[data-testid="topbar-account-settings"]',
  /** 设置导航条目（settings-registry 的 id）。 */
  settingsItem: (id: string) => `[data-testid="settings-item-${id}"]`,
  /** 设置开关行（SettingsToggle 的 data-layout 标记）与行内开关。 */
  settingsRow: '[data-layout="settings-row"]',
  settingsControl: '[data-layout="settings-control"]',
  /** 右栏（集成后用）：页签、⋯ 菜单、收起钮、拖拽条。 */
  paneTab: (sessionId: string) => `[data-testid="browser-area-tab-canvas:${sessionId}"]`,
  paneMenu: '[data-testid="browser-area-canvas-menu"]',
  paneCollapse: '[data-testid="browser-area-entry-toggle"]',
  /** 首页分区。 */
  homeDirectoryTitle: '[data-testid="home-directory-title"]',
  homeMyApps: '[data-testid="home-my-apps"]',
  homeMyAppsTitle: '[data-testid="home-my-apps-title"]',
  homeMyAppCard: '[data-testid="home-myapp-card"]',
  /** 会话日志的 datatable 富文本块（Markdown wrapBlock 的 DOM 事实）。 */
  datatableBlock: '[data-ca-block-type="datatable"]',
  /** 右栏原生覆盖占位。 */
  nativeCanvasSurface: '[data-testid="native-canvas-surface"]',
  /** 右栏菜单条目（simple-dropdown）。 */
  dropdownItem: '[data-simple-dropdown-item="true"]',
} as const

// ------------------------------------------------------------------ 纯函数：轮次空闲判定

/** 一次轮询采到的「还在跑吗」读数。 */
export interface IdleSample {
  /** 存在停止按钮（模型轮次进行中）。 */
  running: boolean
  /** 发送按钮已回来。 */
  sendButton: boolean
}

/** 空闲判定的跨轮询状态。 */
export interface IdleState {
  sawRunning: boolean
  /** 连续处于「发送键在、停止键不在」的起点时刻（ms）；一旦破坏重置为 null。 */
  idleSinceMs: number | null
}

export interface IdleOptions {
  /** 稳定窗：发送键持续在位这么久才算空闲（≥6 秒）。 */
  stabilityMs: number
  /** 总宽限：从开始轮询起至少经过这么久才允许判空闲。 */
  minTotalMs: number
  /** 起始时刻（与 nowMs 同钟）。 */
  startMs: number
}

export type IdleDecision = 'wait' | 'done'

/**
 * 轮次空闲判定的单步转移（纯函数，单测覆盖）。
 * - 采到 running → 记 sawRunning，稳定窗清零，继续等；
 * - 非 running 且发送键在 → 稳定窗计时，持续 stabilityMs 且总时长过了 minTotalMs 才判 done；
 * - 两者都不在（UI 切换中的读数空洞）→ 视作未定，稳定窗清零继续等。
 */
export function nextIdleState(
  state: IdleState,
  sample: IdleSample,
  nowMs: number,
  opts: IdleOptions,
): { state: IdleState; done: boolean } {
  const next: IdleState = { sawRunning: state.sawRunning, idleSinceMs: state.idleSinceMs }
  if (sample.running) {
    next.sawRunning = true
    next.idleSinceMs = null
    return { state: next, done: false }
  }
  if (sample.sendButton) {
    if (next.idleSinceMs === null) next.idleSinceMs = nowMs
    const stableLongEnough = nowMs - next.idleSinceMs >= opts.stabilityMs
    const totalLongEnough = nowMs - opts.startMs >= opts.minTotalMs
    return { state: next, done: stableLongEnough && totalLongEnough }
  }
  next.idleSinceMs = null
  return { state: next, done: false }
}

// ------------------------------------------------------------------ 纯函数：会话日志解析

/** session.jsonl 的一条记录（Polo 持久化消息，字段是 Message 的持久化子集）。 */
export interface SessionRecord {
  role?: string
  type?: string
  content?: string
  timestamp?: number
  turnId?: string
  toolName?: string
  toolInput?: Record<string, unknown>
  toolResult?: string
  isError?: boolean
  isIntermediate?: boolean
  [key: string]: unknown
}

export interface ParsedSessionJsonl {
  header: Record<string, unknown> | null
  records: SessionRecord[]
}

/** 解析 session.jsonl 文本：第 1 行是头，后面每行一条消息记录；坏行跳过。 */
export function parseSessionJsonl(text: string): ParsedSessionJsonl {
  const lines = text.split('\n').filter((line) => line.trim().length > 0)
  if (lines.length === 0) return { header: null, records: [] }
  let header: Record<string, unknown> | null = null
  try { header = JSON.parse(lines[0] as string) as Record<string, unknown> } catch { header = null }
  const records: SessionRecord[] = []
  for (const line of lines.slice(1)) {
    try { records.push(JSON.parse(line) as SessionRecord) } catch { /* 坏行跳过 */ }
  }
  return { header, records }
}

const isToolRecord = (record: SessionRecord): boolean =>
  record.role === 'tool' || record.type === 'tool'

const isUserRecord = (record: SessionRecord): boolean =>
  record.role === 'user' || record.type === 'user'

const isAssistantRecord = (record: SessionRecord): boolean =>
  record.role === 'assistant' || record.type === 'assistant'

/** 工具名归一：去掉 mcp__session__ 前缀、小写（'Read'→'read'，'mcp__session__generate_app'→'generate_app'）。 */
export function normalizeToolName(name: string): string {
  return name.replace(/^mcp__[^_]+__/, '').toLowerCase()
}

/** 一轮的摘要：用户消息 + 工具调用序列（名字与关键参数）+ 助手正文。 */
export interface TurnSummary {
  index: number
  userText: string
  tools: Array<{ name: string; keyArgs: string }>
  assistantText: string
  turnId: string | null
  startTs: number | null
  endTs: number | null
}

/** 工具关键参数摘要（generate_app 取 title，read 取 path，其余取输入键名）。 */
export function toolKeyArgs(name: string, input: Record<string, unknown> | undefined): string {
  if (!input || typeof input !== 'object') return ''
  const normalized = normalizeToolName(name)
  if (normalized === 'generate_app') {
    const title = typeof input.title === 'string' ? input.title : ''
    const html = typeof input.html === 'string' ? input.html.length : 0
    return `title=${JSON.stringify(title)} html=${html}b`
  }
  for (const key of ['path', 'file_path', 'command', 'pattern', 'url'] as const) {
    const value = input[key]
    if (typeof value === 'string' && value.length > 0) return `${key}=${JSON.stringify(value.slice(0, 160))}`
  }
  return Object.keys(input).slice(0, 6).join(',')
}

/** 把消息记录按「用户消息起点」分组为轮次（工具与助手归入当前轮）。 */
export function groupTurns(records: SessionRecord[]): TurnSummary[] {
  const turns: TurnSummary[] = []
  let current: TurnSummary | null = null
  for (const record of records) {
    const ts = typeof record.timestamp === 'number' ? record.timestamp : null
    if (isUserRecord(record) && !isToolRecord(record)) {
      current = {
        index: turns.length,
        userText: typeof record.content === 'string' ? record.content : '',
        tools: [],
        assistantText: '',
        turnId: typeof record.turnId === 'string' ? record.turnId : null,
        startTs: ts,
        endTs: ts,
      }
      turns.push(current)
      continue
    }
    if (!current) continue
    if (ts !== null) {
      current.endTs = ts
      if (current.startTs === null) current.startTs = ts
    }
    if (isToolRecord(record)) {
      const rawName = typeof record.toolName === 'string' ? record.toolName : '(unknown)'
      current.tools.push({ name: normalizeToolName(rawName), keyArgs: toolKeyArgs(rawName, record.toolInput) })
      continue
    }
    if (isAssistantRecord(record) && !record.isIntermediate && typeof record.content === 'string') {
      current.assistantText += (current.assistantText ? '\n' : '') + record.content
    }
  }
  return turns
}

/** 整个会话按顺序铺平的工具名流（skill 先读后建的位置判定用）。 */
export function flatToolSequence(turns: TurnSummary[]): string[] {
  return turns.flatMap((turn) => turn.tools.map((tool) => tool.name))
}

export interface SkillReadPositionFacts {
  first_generate_app_position: number | null
  first_polo_create_app_read_position: number | null
  /** read 调用里出现过 polo-create-app/SKILL.md 的位置流。 */
  polo_create_app_read_positions: number[]
}

/**
 * skill 先读后建的位置事实（纯函数）：在铺平的工具流里找第一个 generate_app
 * 与第一次读取 polo-create-app/SKILL.md 的位置（1 起）。技能缺席时两个位置都是
 * null —— 调用方据此报 not_applicable_on_this_build。
 */
export function skillReadPositionFacts(
  entries: Array<{ name: string; keyArgs: string }>,
): SkillReadPositionFacts {
  let firstGenerate: number | null = null
  let firstSkillRead: number | null = null
  const skillReads: number[] = []
  for (const [index, entry] of entries.entries()) {
    const position = index + 1
    const normalized = normalizeToolName(entry.name)
    if (normalized === 'generate_app' && firstGenerate === null) firstGenerate = position
    if (normalized === 'read' && /polo-create-app\/SKILL\.md/i.test(entry.keyArgs)) {
      skillReads.push(position)
      if (firstSkillRead === null) firstSkillRead = position
    }
  }
  return {
    first_generate_app_position: firstGenerate,
    first_polo_create_app_read_position: firstSkillRead,
    polo_create_app_read_positions: skillReads,
  }
}

export interface DiscoveryFacts {
  block_found: boolean
  lists_polo_create_app: boolean
  listed_source: string | null
  listed_read_path: string | null
  /** 发现块 JSON 条目的键集合（正文内联检查：出现元数据之外的键即判内联）。 */
  entry_keys: string[]
  inlines_body: boolean
  bundled_policy_present: boolean
  raw_excerpt: string
}

const DISCOVERY_ENTRY_ALLOWED_KEYS = new Set(['alias', 'name', 'description', 'globs', 'readPath', 'source'])

/**
 * 从一段文本里解析 <native_skill_discovery> 块并核对：
 * 是否列出 polo-create-app、source 是否 bundled、是否带 readPath、是否内联了正文
 * （条目键必须都在元数据白名单里，且块里不出现 markdown 正文标题行）。
 */
export function analyzeDiscoveryBlock(text: string): DiscoveryFacts {
  const match = text.match(/<native_skill_discovery>([\s\S]*?)<\/native_skill_discovery>/)
  if (!match) {
    return {
      block_found: false, lists_polo_create_app: false, listed_source: null, listed_read_path: null,
      entry_keys: [], inlines_body: false, bundled_policy_present: false, raw_excerpt: '',
    }
  }
  const body = match[1] ?? ''
  // Pi 转录把整条消息按 JSON 字符串落盘，块里的引号是 \" 转义的；先解一版再分析。
  const unescaped = body.includes('\\"') ? body.replace(/\\"/g, '"').replace(/\\n/g, '\n') : body
  const facts: DiscoveryFacts = {
    block_found: true,
    lists_polo_create_app: unescaped.includes('polo-create-app'),
    listed_source: null,
    listed_read_path: null,
    entry_keys: [],
    inlines_body: false,
    bundled_policy_present: /source 'bundled'|source "bundled"|'bundled'|\\"bundled\\"/.test(body),
    raw_excerpt: body.slice(0, 2000),
  }
  const jsonMatch = unescaped.match(/\[[\s\S]*\]/)
  if (jsonMatch) {
    const tryParse = (text: string): Array<Record<string, unknown>> | null => {
      try { return JSON.parse(text) as Array<Record<string, unknown>> } catch { return null }
    }
    const entries = tryParse(jsonMatch[0]) ?? tryParse(jsonMatch[0].replace(/\\n/g, '\n'))
    if (entries && Array.isArray(entries)) {
      const keys = new Set<string>()
      for (const entry of entries) {
        for (const key of Object.keys(entry)) keys.add(key)
        if (entry.alias === 'polo-create-app') {
          facts.listed_source = typeof entry.source === 'string' ? entry.source : null
          facts.listed_read_path = typeof entry.readPath === 'string' ? entry.readPath : null
        }
      }
      facts.entry_keys = [...keys].sort()
      facts.inlines_body = [...keys].some((key) => !DISCOVERY_ENTRY_ALLOWED_KEYS.has(key))
    }
  }
  if (/(^|\n)\s*#{1,3}\s/.test(unescaped)) facts.inlines_body = true
  return facts
}

// ------------------------------------------------------------------ 纯函数：webview 源与按钮分类

export interface GenUiAppSrc {
  appId: string
  sessionId: string | null
}

/** 从 webview src 解析 /genui-apps/<appId>/index.html?…&poloSession=<sessionId>。 */
export function parseGenUiAppSrc(src: string): GenUiAppSrc | null {
  const appMatch = src.match(/\/genui-apps\/([^/?#\s]+)\/index\.html/)
  if (!appMatch) return null
  const sessionMatch = src.match(/[?&]poloSession=([^&#]+)/)
  let sessionId: string | null = sessionMatch ? decodeURIComponent(sessionMatch[1] as string) : null
  if (sessionId && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) sessionId = null
  return { appId: appMatch[1] as string, sessionId }
}

export interface ButtonLabelMatch {
  text: string
  matched: ('open' | 'saveDevice' | 'saveSpace' | 'showInPane' | 'openedInPane') | null
  testid: string
  disabled: boolean
}

/** 把按钮文字归类到 LABELS 的哪一档（没命中任何档 → matched: null）。 */
export function classifyCardButton(text: string, testid = '', disabled = false): ButtonLabelMatch {
  const matched =
    LABELS.open.test(text) ? 'open'
      : LABELS.saveDevice.test(text) ? 'saveDevice'
        : LABELS.saveSpace.test(text) ? 'saveSpace'
          : LABELS.showInPane.test(text) ? 'showInPane'
            : LABELS.openedInPane.test(text) ? 'openedInPane'
              : null
  return { text, matched, testid, disabled }
}

// ------------------------------------------------------------------ 纯函数：conclude 场景映射

/** 本卡 33 个场景按阶段的覆盖表：phase 是产生证据的子命令；rule 是判定规则。 */
export type ScenarioPhase = 'converse' | 'evidence' | 'toggles' | 'home-scan' | 'none'

export interface ScenarioCoverage {
  phase: ScenarioPhase
  /** 不跑集成面（右栏页签、重启恢复、首页保存、打包形态、升级）→ true。 */
  deferred_to_integration: boolean
}

export const SCENARIO_COVERAGE: Record<string, ScenarioCoverage> = {
  'APPNAME-01': { phase: 'converse', deferred_to_integration: false },
  'APPNAME-02': { phase: 'none', deferred_to_integration: true },
  'APPNAME-03': { phase: 'none', deferred_to_integration: true },
  'APPNAME-04': { phase: 'toggles', deferred_to_integration: false },
  'APPNAME-05': { phase: 'none', deferred_to_integration: true },
  'APPNAME-06': { phase: 'none', deferred_to_integration: true },
  'APPNAME-07': { phase: 'none', deferred_to_integration: true },
  'APPNAME-08': { phase: 'none', deferred_to_integration: true },
  'APPNAME-09': { phase: 'none', deferred_to_integration: true },
  'APPNAME-10': { phase: 'none', deferred_to_integration: true },
  'APPNAME-11': { phase: 'none', deferred_to_integration: true },
  'APPTAB-01': { phase: 'none', deferred_to_integration: true },
  'APPTAB-02': { phase: 'none', deferred_to_integration: true },
  'APPTAB-03': { phase: 'none', deferred_to_integration: true },
  'APPTAB-04': { phase: 'none', deferred_to_integration: true },
  'APPTAB-05': { phase: 'none', deferred_to_integration: true },
  'APPTAB-06': { phase: 'none', deferred_to_integration: true },
  'APPTAB-07': { phase: 'none', deferred_to_integration: true },
  'APPTAB-08': { phase: 'none', deferred_to_integration: true },
  'APPTAB-09': { phase: 'none', deferred_to_integration: true },
  'APPTAB-10': { phase: 'none', deferred_to_integration: true },
  'APPTAB-11': { phase: 'none', deferred_to_integration: true },
  'APPTAB-12': { phase: 'none', deferred_to_integration: true },
  'APPSKILL-01': { phase: 'evidence', deferred_to_integration: false },
  'APPSKILL-02': { phase: 'evidence', deferred_to_integration: false },
  'APPSKILL-03': { phase: 'evidence', deferred_to_integration: false },
  'APPSKILL-04': { phase: 'converse', deferred_to_integration: false },
  'APPSKILL-05': { phase: 'none', deferred_to_integration: true },
  'APPSKILL-06': { phase: 'converse', deferred_to_integration: false },
  'APPSKILL-07': { phase: 'none', deferred_to_integration: true },
  'APPSKILL-08': { phase: 'converse', deferred_to_integration: false },
  'APPSKILL-09': { phase: 'toggles', deferred_to_integration: false },
  'APPSKILL-10': { phase: 'none', deferred_to_integration: true },
}

export const CONCLUSION_STATUSES = ['passed', 'failed', 'not_run', 'not_applicable_on_this_build'] as const
export type ConclusionStatus = (typeof CONCLUSION_STATUSES)[number]

/** conclude 读取的阶段结果包（各子命令落盘 result.json 的只读投影）。 */
export interface ConcludeInputs {
  converse?: {
    label_match?: { app1: Record<string, string | null>; expected_new_ui: boolean }
    card?: { passed: boolean; buttons: string[]; testids: string[]; code?: string }
    apps?: { app1: { appId: string | null; passed: boolean }; app2: { appId: string | null; passed: boolean; distinct: boolean } }
    big_table?: { passed: boolean; datatable_blocks: number; new_apps: number | string[]; generate_app_called: boolean | null }
    card_click?: { passed: boolean; new_user_message: boolean; turn_completed: boolean }
    share_q?: { passed: boolean; keywords: Record<string, boolean>; answer_chars: number }
    named_skill?: { passed: boolean; first_turn_tools?: string[] }
  }
  evidence?: {
    status: string
    skill_discovery?: { lists_polo_create_app: boolean; listed_source: string | null; listed_read_path: string | null; inlines_body: boolean; block_found: boolean }
    skill_read?: { first_generate_app_position: number | null; first_polo_create_app_read_position: number | null }
    named_skill_first_turn?: { tools: string[]; skill_read_first: boolean }
    big_table_tools?: string[]
  }
  toggles?: {
    toggle_labels?: { inline: string | null; app: string | null }
    inline_off?: { passed: boolean; card_rendered: boolean }
    app_off?: { passed: boolean; app_card_appeared: boolean; reply_mentions_app: boolean | null }
  }
  home_scan?: {
    canvas_mentions?: { home: boolean; settings_tools: boolean }
    sections?: Record<string, unknown>
  }
}

export interface ScenarioConclusion {
  scenario_id: string
  status: ConclusionStatus
  phase: ScenarioPhase
  observed: string
  evidence: string[]
}

/**
 * conclude 的单场景判定（纯函数，单测覆盖）：
 * - 覆盖表里 phase 为 none（集成后才有）→ not_run；
 * - evidence 类：本构建技能缺席（status 为 not_applicable_on_this_build）→ not_applicable_on_this_build；
 *   否则按事实判定（列出+source bundled+readPath+不内联 → passed）；
 * - converse/toggles 类：按各步 passed 与事实组合判定；
 * - 拿不到阶段结果（该阶段没跑）→ not_run。
 */
export function judgeScenario(scenarioId: string, inputs: ConcludeInputs): ScenarioConclusion {
  const coverage = SCENARIO_COVERAGE[scenarioId] ?? { phase: 'none' as const, deferred_to_integration: true }
  const base: ScenarioConclusion = { scenario_id: scenarioId, status: 'not_run', phase: coverage.phase, observed: '', evidence: [] }
  if (coverage.phase === 'none') {
    return { ...base, observed: '属于集成后候选构建的面（右栏页签/重启恢复/首页保存/打包/升级），本框架阶段不覆盖' }
  }
  if (coverage.phase === 'evidence') {
    const evidence = inputs.evidence
    if (!evidence) return { ...base, observed: 'evidence 阶段未跑' }
    const evidencePath = 'evidence/result.json'
    if (evidence.status === 'not_applicable_on_this_build') {
      return {
        ...base,
        status: 'not_applicable_on_this_build',
        observed: `内置技能 polo-create-app 不在本构建的技能发现里（${evidence.skill_discovery?.block_found ? '发现块存在但未列出' : '未找到发现块'}），事实已留档`,
        evidence: [evidencePath],
      }
    }
    const discovery = evidence.skill_discovery
    const read = evidence.skill_read
    if (scenarioId === 'APPSKILL-01') {
      const passed = Boolean(discovery?.lists_polo_create_app && discovery.listed_source === 'bundled'
        && discovery.listed_read_path && !discovery.inlines_body)
      return {
        ...base,
        status: passed ? 'passed' : 'failed',
        observed: discovery
          ? `发现块${discovery.block_found ? '存在' : '缺失'}，polo-create-app${discovery.lists_polo_create_app ? `已列出（source=${discovery.listed_source ?? '?'}）` : '未列出'}，内联正文=${discovery.inlines_body}`
          : '无发现块事实',
        evidence: [evidencePath],
      }
    }
    if (scenarioId === 'APPSKILL-02') {
      const readFacts = read
      const passed = Boolean(readFacts && readFacts.first_polo_create_app_read_position !== null
        && readFacts.first_generate_app_position !== null
        && readFacts.first_polo_create_app_read_position < readFacts.first_generate_app_position)
      return {
        ...base,
        status: passed ? 'passed' : 'failed',
        observed: readFacts
          ? `第一次 generate_app 位置=${readFacts.first_generate_app_position ?? '无'}，首次读技能位置=${readFacts.first_polo_create_app_read_position ?? '无'}`
          : '无位置事实',
        evidence: [evidencePath],
      }
    }
    if (scenarioId === 'APPSKILL-03') {
      const named = evidence.named_skill_first_turn
      const passed = Boolean(named?.skill_read_first)
      return {
        ...base,
        status: passed ? 'passed' : 'failed',
        observed: named ? `点名会话首轮工具序列：${named.tools.join(' → ') || '(无工具调用)'}` : '点名技能会话未跑',
        evidence: [evidencePath, 'converse/named-skill/result.json'],
      }
    }
    return base
  }
  if (coverage.phase === 'converse') {
    const converse = inputs.converse
    if (!converse) return { ...base, observed: 'converse 阶段未跑' }
    if (scenarioId === 'APPSKILL-04') {
      const card = converse.card
      const apps = converse.apps
      const big = converse.big_table
      const facts: string[] = []
      let passed = true
      if (!card) { passed = false; facts.push('卡片步未跑') }
      else { facts.push(`界面卡片${card.passed ? '已渲染' : `未渲染（${card.code ?? '原因见 result.json'}）`}，按钮=${card.buttons.join('、') || '无'}`) }
      if (!apps?.app1?.appId) { passed = false; facts.push('app1 未生成') } else facts.push(`app1=${apps.app1.appId}`)
      if (!apps?.app2?.appId || !apps.app2.distinct) { passed = false; facts.push('app2 未生成或不独立') } else facts.push(`app2=${apps.app2.appId}`)
      if (!big) { passed = false; facts.push('大表步未跑') }
      else {
        const newAppsCount = Array.isArray(big.new_apps) ? big.new_apps.length : Number(big.new_apps ?? 0)
        if (!(Number(big.datatable_blocks) > 0) || newAppsCount > 0) passed = false
        facts.push(`大表步 datatable 块=${big.datatable_blocks}，新增应用=${newAppsCount}，模型调了 generate_app=${big.generate_app_called === null ? '?' : big.generate_app_called ? '是' : '否'}`)
      }
      return {
        ...base,
        status: passed ? 'passed' : 'failed',
        observed: facts.join('；'),
        evidence: ['converse/summary.json', 'converse/card/result.json', 'converse/app1/result.json', 'converse/app2/result.json', 'converse/big-table/result.json'],
      }
    }
    if (scenarioId === 'APPSKILL-06') {
      const share = converse.share_q
      if (!share) return { ...base, observed: 'share-q 步未跑' }
      const hits = Object.entries(share.keywords).filter(([, hit]) => hit).map(([word]) => word)
      return {
        ...base,
        status: share.passed ? 'passed' : 'failed',
        observed: `回答 ${share.answer_chars} 字，命中关键字：${hits.join('、') || '无'}`,
        evidence: ['converse/share-q/result.json'],
      }
    }
    if (scenarioId === 'APPSKILL-08') {
      const click = converse.card_click
      if (!click) return { ...base, observed: 'card-click 步未跑' }
      const autoSend = (click as { auto_send?: boolean }).auto_send
      const fillNotSend = (click as { fill_not_send?: boolean }).fill_not_send
      const turnDone = (click as { turn_completed?: boolean }).turn_completed
      return {
        ...base,
        status: click.passed ? 'passed' : 'failed',
        observed: `点击卡片按钮后内容回到会话=${click.passed ? '是' : '否'}（自动发送=${autoSend === undefined ? '?' : autoSend ? '是' : '否'}${fillNotSend ? '，按钮为 fill-input 语义、旅程代发' : ''}），模型轮次=${turnDone ? '跑完' : '未跑完'}`,
        evidence: ['converse/card-click/result.json'],
      }
    }
    if (scenarioId === 'APPNAME-01') {
      const labels = converse.label_match
      if (!labels) return { ...base, observed: 'label_match 未记录' }
      const newUi = Object.values(labels.app1).every((label) => label === null || /在右侧打开|保存到本机|保存到空间/.test(label))
      return {
        ...base,
        status: labels.expected_new_ui && newUi ? 'passed' : 'failed',
        observed: `app1 卡片按钮命中：${JSON.stringify(labels.app1)}；期望新文案=${labels.expected_new_ui}。全文含「画布」见 home-scan`,
        evidence: ['converse/app1/result.json', 'home-scan/result.json'],
      }
    }
    return base
  }
  if (coverage.phase === 'toggles') {
    const toggles = inputs.toggles
    if (!toggles) return { ...base, observed: 'toggles 阶段未跑' }
    if (scenarioId === 'APPNAME-04') {
      const labels = toggles.toggle_labels
      if (!labels || (!labels.inline && !labels.app)) return { ...base, observed: '开关行标签未读到' }
      const observed = `两个开关行标签：应用开关=「${labels.app ?? '未找到'}」，内联卡片开关=「${labels.inline ?? '未找到'}」`
      const passed = Boolean(labels.inline === LABELS.inlineToggle) && Boolean(labels.app && LABELS.appToggle.test(labels.app))
      const allNew = labels.app !== null && /在对话中创建应用/.test(labels.app)
      return { ...base, status: passed && allNew ? 'passed' : 'failed', observed, evidence: ['toggles/result.json'] }
    }
    if (scenarioId === 'APPSKILL-09') {
      const inline = toggles.inline_off
      const app = toggles.app_off
      if (!inline || !app) return { ...base, observed: '关开关步未跑全' }
      const passed = Boolean(inline.passed && app.passed)
      const observed = `关内联卡片开关：${inline.card_rendered ? '仍渲染了卡片' : '未渲染卡片'}；关应用开关：${app.app_card_appeared ? '仍出现应用卡片' : '未出现应用卡片'}，回复提及应用功能=${app.reply_mentions_app === null ? '?' : app.reply_mentions_app ? '是' : '否'}`
      return { ...base, status: passed ? 'passed' : 'failed', observed, evidence: ['toggles/result.json'] }
    }
    return base
  }
  return base
}

/** 把 33 个场景全部映射成结论（conclude 的主体，纯函数）。 */
export function mapConclusions(scenarioIds: string[], inputs: ConcludeInputs): Record<string, ScenarioConclusion> {
  const out: Record<string, ScenarioConclusion> = {}
  for (const id of scenarioIds) out[id] = judgeScenario(id, inputs)
  return out
}

// ------------------------------------------------------------------ 用例文件

export interface AppsRefactorCaseMeta {
  case_id: string
  title: string
  source_card: string
  scenario_ids: string[]
  journey: string
  tiers: string[]
  pages: string[]
  check_types: string[]
  status: string
  last_passed_commit: string | null
  last_run_environment: string | null
}

export interface AppsRefactorCase {
  meta: AppsRefactorCaseMeta
  account: 'enterprise' | 'personal' | 'either'
  space_kind: string
  phase: string
  expect: Record<string, unknown>
}

/** 用例文件校验（形状同 project-files 的 validateClientCases，字段约定见本卡）。 */
export function validateAppsRefactorCases(parsed: unknown): string[] {
  const issues: string[] = []
  const root = parsed as { schema_version?: unknown; cases?: unknown } | null
  if (!root || root.schema_version !== 1) issues.push('schema_version 必须是 1')
  const cases = Array.isArray(root?.cases) ? (root.cases as unknown[]) : null
  if (!cases) {
    issues.push('cases 必须是数组')
    return issues
  }
  const allowedPhases = ['converse', 'evidence', 'toggles', 'home-scan', 'restart', 'deferred']
  const seenScenarios = new Set<string>()
  for (const [index, raw] of cases.entries()) {
    const c = raw as Record<string, unknown>
    const meta = c?.meta as Record<string, unknown> | undefined
    const where = `第 ${index + 1} 条`
    if (!meta) {
      issues.push(`${where} 缺 meta`)
      continue
    }
    const need = (ok: boolean, message: string): void => {
      if (!ok) issues.push(`${where} ${message}`)
    }
    need(typeof meta.case_id === 'string' && /^ACC-CLIENT-APPS-REFORM-\d{2}$/.test(meta.case_id as string), 'case_id 不是 ACC-CLIENT-APPS-REFORM-NN')
    need(typeof meta.title === 'string' && (meta.title as string).length > 0, 'title 缺失')
    need(meta.source_card === 'POO-339', 'source_card 必须是 POO-339')
    const scenarioIds = Array.isArray(meta.scenario_ids) ? (meta.scenario_ids as unknown[]) : []
    need(scenarioIds.length > 0 && scenarioIds.every((s) => typeof s === 'string' && /^(APPNAME|APPTAB|APPSKILL)-\d{2}$/.test(s)), 'scenario_ids 必须是非空的 APPNAME/APPTAB/APPSKILL-NN 数组')
    need(meta.journey === 'apps-refactor', 'journey 必须是 apps-refactor')
    const tiers = Array.isArray(meta.tiers) ? (meta.tiers as unknown[]) : []
    need(tiers.length > 0 && tiers.every((t) => t === 'core-journey' || t === 'full-matrix'), 'tiers 取值必须是 core-journey 或 full-matrix')
    need(Array.isArray(meta.pages) && (meta.pages as unknown[]).length > 0, 'pages 必须是非空数组')
    need(Array.isArray(meta.check_types) && (meta.check_types as unknown[]).length > 0, 'check_types 必须是非空数组')
    need(meta.status === 'draft', 'status 必须是 draft')
    need(meta.last_passed_commit === null, 'last_passed_commit 必须是 null')
    need(meta.last_run_environment === null, 'last_run_environment 必须是 null')
    need(c.account === 'enterprise' || c.account === 'personal' || c.account === 'either', 'account 取值必须是 enterprise/personal/either')
    need(typeof c.space_kind === 'string' && (c.space_kind as string).length > 0, 'space_kind 缺失')
    need(typeof c.phase === 'string' && allowedPhases.includes(c.phase as string), `phase 取值必须是 ${allowedPhases.join('/')}`)
    need(typeof c.expect === 'object' && c.expect !== null, 'expect 缺失')
    for (const s of scenarioIds) seenScenarios.add(String(s))
  }
  // 33 个场景必须恰好都被覆盖一次。
  const all: string[] = []
  for (let n = 1; n <= 11; n++) all.push(`APPNAME-${String(n).padStart(2, '0')}`)
  for (let n = 1; n <= 12; n++) all.push(`APPTAB-${String(n).padStart(2, '0')}`)
  for (let n = 1; n <= 10; n++) all.push(`APPSKILL-${String(n).padStart(2, '0')}`)
  for (const id of all) {
    if (!seenScenarios.has(id)) issues.push(`缺场景 ${id}`)
  }
  if (seenScenarios.size !== all.length) issues.push(`场景编号出现了 ${seenScenarios.size} 个，应为 ${all.length} 个（不得重复或多余）`)
  return issues
}

// ------------------------------------------------------------------ 会话指针与落盘

/** 仓库根：本脚本在 apps/electron/e2e/live-admin/journeys/，往上五级。 */
export function defaultRepoRoot(): string {
  return resolve(import.meta.dir, '..', '..', '..', '..', '..')
}

export interface SessionPointer {
  session: SessionInfo
  instanceDir: string
  runDir: string
}

/** 读运行中实例的 session.json（支持 --instance-root，与 launch.ts stop 同一解析）。 */
export function readSessionPointer(repoRoot: string, instance: number, instanceRoot?: string): SessionPointer {
  const instanceDir = resolveInstanceDir(repoRoot, instance, instanceRoot)
  const sessionFile = join(instanceDir, 'session.json')
  if (!existsSync(sessionFile)) {
    throw new LiveAdminError('SESSION_NOT_RUNNING', `没有会话文件：${sessionFile}`, 1, '先跑 launch.ts。')
  }
  const session = JSON.parse(readFileSync(sessionFile, 'utf8')) as SessionInfo
  if (!session.marker || session.marker !== join(instanceDir, 'run', 'launch-wrapper.cjs')) {
    throw new LiveAdminError('SESSION_CORRUPT', `会话文件损坏：marker 不是本实例的包装入口路径：${sessionFile}`, 1)
  }
  return { session, instanceDir, runDir: join(instanceDir, 'run') }
}

/** 落盘统一走这里：0600、先过 redactSecrets（对象先 JSON.stringify）。 */
export function writePrivateText(file: string, text: string): void {
  writeFileSync(file, redactSecrets(text), { mode: 0o600 })
}

export function writePrivateJson(file: string, value: unknown): void {
  writePrivateText(file, `${JSON.stringify(value, null, 2)}\n`)
}

export function info(message: string): void {
  console.error(`${LOG_PREFIX} ${message}`)
}

/** 确保目录存在（证据目录树，0700）。 */
export function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
}

// ------------------------------------------------------------------ 连接与页面助手

/** 连浏览器级端点并附着主窗口；返回后调用方负责 cdp.close()。 */
export async function connectMain(session: SessionInfo, timeoutMs = 30_000): Promise<{ cdp: CdpClient; main: CdpSession }> {
  const wsUrl = await fetchBrowserWsUrl(session.debug_port, 10_000)
  const cdp = await CdpClient.connect(wsUrl)
  try {
    const main = await attachMainWindow(cdp, timeoutMs)
    return { cdp, main }
  } catch (error) {
    cdp.close()
    throw error
  }
}

/** 输入框当前文字。 */
export async function composerText(main: CdpSession): Promise<string> {
  return evaluate<string>(main, `((document.querySelector(${JSON.stringify(SELECTORS.composer)})?.textContent) ?? '')`).catch(() => '')
}

/** 往内容可编辑输入框真实输入：点击聚焦 → Input.insertText → 核对文字（不满足则清空重输一次）。 */
export async function typeComposer(main: CdpSession, text: string): Promise<void> {
  await clickSelector(main, SELECTORS.composer, 20_000)
  await main.cdp.send('Input.insertText', { text }, main.sessionId)
  await sleep(300)
  if ((await composerText(main)).trim() === text.trim()) return
  const modifier = process.platform === 'darwin' ? 4 : 2
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: modifier }, main.sessionId)
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: modifier }, main.sessionId)
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, main.sessionId)
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, main.sessionId)
  await main.cdp.send('Input.insertText', { text }, main.sessionId)
  await sleep(300)
  const after = (await composerText(main)).trim()
  if (after !== text.trim()) throw new CdpError(`输入框文字核对失败（输入了 ${after.length} 字，期望 ${text.trim().length} 字）`)
}

/**
 * 发送：点发送按钮后核对输入框已清空；没生效（新会话草稿态出现过一次）就回车兜底，
 * 再核对；仍不生效就报错——绝不在没发出的状态下等轮次。
 */
export async function sendMessage(main: CdpSession): Promise<void> {
  const composerCleared = async (): Promise<boolean> => {
    for (let i = 0; i < 6; i++) {
      await sleep(500)
      if (((await composerText(main)).trim()).length === 0) return true
    }
    return false
  }
  await clickSelector(main, SELECTORS.send, 15_000)
  if (await composerCleared()) return
  await clickSelector(main, SELECTORS.composer, 10_000)
  const enterKey = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enterKey }, main.sessionId)
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enterKey }, main.sessionId)
  if (await composerCleared()) return
  throw new CdpError('发送没有生效（发送按钮与回车之后输入框文字仍在）')
}

// ------------------------------------------------------------------ 线程读数

export interface WebviewReading {
  src_tail: string
  appId: string | null
  sessionId: string | null
  partition: string
}

export interface AppCardReading {
  appId: string | null
  title: string
  inPane: boolean
  buttons: ButtonLabelMatch[]
}

export interface DatatableReading {
  block_path: string
  preview: string
}

export interface ThreadReading {
  route: string
  running: boolean
  sendButton: boolean
  userMessages: number
  userMessageHeads: string[]
  assistantChars: number
  webviews: WebviewReading[]
  appCardButtons: ButtonLabelMatch[]
  appCards: AppCardReading[]
  canvasPlaceholders: string[]
  genUiBlocks: number
  datatableBlocks: DatatableReading[]
  nativeCanvasSurface: number
  banners: string[]
  text: string
}

/** 读会话线程的全部旅程相关读数（一次 evaluate，避免多次往返）。 */
export async function readThread(main: CdpSession): Promise<ThreadReading> {
  return evaluate<ThreadReading>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const send = document.querySelector(${JSON.stringify(SELECTORS.send)})
    const stopRe = ${JSON.stringify(LABELS.stop.source)}
    const stop = Array.from(document.querySelectorAll('button')).find((b) => new RegExp(stopRe).test(b.getAttribute('aria-label') || '') || new RegExp(stopRe).test(text(b).slice(0, 12)))
    const mainPane = document.querySelector('[data-radix-scroll-area-viewport]') || document.body
    const webviews = Array.from(document.querySelectorAll('webview')).map((w) => {
      const src = w.getAttribute('src') || ''
      const appMatch = src.match(/\\/genui-apps\\/([^/?#]+)\\/index\\.html/)
      const sessionMatch = src.match(/[?&]poloSession=([^&#]+)/)
      return { src_tail: src.slice(-110), appId: appMatch ? appMatch[1] : null, sessionId: sessionMatch ? decodeURIComponent(sessionMatch[1]) : null, partition: (w.getAttribute('partition') || '').slice(0, 60) }
    })
    const kinds = ['open', 'saveDevice', 'saveSpace', 'showInPane', 'openedInPane']
    const patterns = [${JSON.stringify([LABELS.open.source, LABELS.saveDevice.source, LABELS.saveSpace.source, LABELS.showInPane.source, LABELS.openedInPane.source])}]
    const cardButtons = Array.from(document.querySelectorAll('button')).flatMap((b) => {
      const t = text(b)
      const hit = patterns.findIndex((re) => new RegExp(re).test(t))
      if (hit < 0) return []
      return [{ text: t.slice(0, 40), matched: kinds[hit] ?? null, testid: b.getAttribute('data-testid') || '', disabled: Boolean(b.disabled) }]
    })
    const cards = Array.from(document.querySelectorAll('[data-genui-canvas-placeholder]')).map((el) => ({
      appId: String(el.getAttribute('data-genui-canvas-placeholder') || ''),
      title: text(el).slice(0, 80),
      inPane: true,
      buttons: Array.from(el.querySelectorAll('button')).map((b) => ({ text: text(b).slice(0, 40), matched: null, testid: b.getAttribute('data-testid') || '', disabled: Boolean(b.disabled) })),
    }))
    const banners = Array.from(document.querySelectorAll('[data-testid]')).filter((el) => /banner|error|notice|rate|limit/i.test(el.getAttribute('data-testid') || '')).map((el) => (el.getAttribute('data-testid') || '') + '=' + text(el).slice(0, 80))
    const tables = Array.from(document.querySelectorAll(${JSON.stringify(SELECTORS.datatableBlock)})).map((el) => ({ block_path: String(el.getAttribute('data-ca-block-path') || ''), preview: text(el).slice(0, 200) }))
    // DOM 事实（POO-339 探针实测）：用户气泡带 pc-share-message-<消息id> 的分享入口，
    // 助手气泡是 div.flex.justify-start.group 下的内容块。
    const userBubbles = Array.from(document.querySelectorAll('[data-testid^="pc-share-message-"]')).map((el) => {
      const bubble = el.closest('[class*="group/msg"]') || el.parentElement
      return text(bubble).slice(0, 120)
    })
    const userMessages = userBubbles.length
    // 助手输出量：轮次容器（用户气泡的外两层）总文字减去其中用户气泡文字。
    const turnContainers = new Set()
    for (const el of document.querySelectorAll('[class*="group/msg"]')) {
      if (el.parentElement && el.parentElement.parentElement) turnContainers.add(el.parentElement.parentElement)
    }
    let assistantChars = 0
    for (const container of turnContainers) {
      let usersInTurn = 0
      for (const inner of container.querySelectorAll('[class*="group/msg"]')) usersInTurn += text(inner).length
      assistantChars += Math.max(0, text(container).length - usersInTurn)
    }
    return {
      route: decodeURIComponent((location.href.split('route=')[1] || '')).slice(-140),
      running: Boolean(stop),
      sendButton: Boolean(send),
      userMessages,
      userMessageHeads: userBubbles.slice(0, 6),
      assistantChars,
      webviews,
      appCardButtons: cardButtons,
      appCards: cards,
      canvasPlaceholders: cards.map((c) => c.appId),
      genUiBlocks: document.querySelectorAll('[data-gen-ui], [data-genui-card], [data-render-ui]').length,
      datatableBlocks: tables,
      nativeCanvasSurface: document.querySelectorAll(${JSON.stringify(SELECTORS.nativeCanvasSurface)}).length,
      banners: banners.slice(0, 10),
      text: text(mainPane).slice(0, 3000),
    }
  })()`)
}

/** 会话线程全文：从用户气泡所在轮次容器向上找包含全部轮次的容器（share-q 取回答用）。 */
export async function readThreadText(main: CdpSession): Promise<string> {
  return evaluate<string>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const bubble = document.querySelector('[class*="group/msg"]')
    if (!bubble) return ''
    let container = bubble.parentElement && bubble.parentElement.parentElement
    for (let i = 0; i < 8 && container; i++) {
      if (text(container).length > 600) break
      container = container.parentElement
    }
    return container ? text(container) : ''
  })()`).catch(() => '')
}

export interface CardButtonFacts {
  text: string
  testid: string
  disabled: boolean
  /** 从按钮往上 4 层的容器标记（test id / data-ca-block-type / 类名片段）。 */
  ancestors: string[]
}

/** 按精确文字找界面卡片的按钮（action-buttons 卡的按钮没有 test id），并记录卡片 DOM 标记。 */
export async function findButtonsByExactTexts(main: CdpSession, texts: readonly string[]): Promise<CardButtonFacts[]> {
  return evaluate<CardButtonFacts[]>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const wanted = new Set(${JSON.stringify(texts)})
    const out = []
    for (const b of document.querySelectorAll('button')) {
      const t = text(b)
      if (!wanted.has(t)) continue
      const r = b.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      const ancestors = []
      let el = b.parentElement
      for (let i = 0; i < 4 && el; i++) {
        const tag = el.getAttribute('data-testid') ? 'testid=' + el.getAttribute('data-testid')
          : el.getAttribute('data-ca-block-type') ? 'block=' + el.getAttribute('data-ca-block-type')
            : el.getAttribute('data-gen-ui') ? 'gen-ui'
              : null
        ancestors.push((tag ?? String(el.tagName).toLowerCase() + '.' + String(el.className || '').split(' ').slice(0, 2).join('.')))
        el = el.parentElement
      }
      out.push({ text: t, testid: b.getAttribute('data-testid') || '', disabled: Boolean(b.disabled), ancestors })
    }
    return out
  })()`).catch(() => [])
}

/**
 * 读应用卡片摘要并等按钮列稳定（卡片头部的 固定/保存 按钮在应用落地后几百毫秒才出现，
 * 轮次一结束就读会漏）——直到连续两次读数一致或超时。
 */
export async function readAppCardSummariesStable(main: CdpSession, timeoutMs = 10_000): Promise<AppCardReading[]> {
  const deadline = Date.now() + timeoutMs
  let last = await readAppCardSummaries(main)
  let signature = JSON.stringify(last)
  for (;;) {
    await sleep(1200)
    const next = await readAppCardSummaries(main)
    const nextSignature = JSON.stringify(next)
    if (nextSignature === signature) return next
    last = next
    signature = nextSignature
    if (Date.now() >= deadline) return next
  }
}

/** 读应用卡片的标题行：从每个 genui webview 出发向上找带卡片按钮的容器，取标题与按钮。 */
export async function readAppCardSummaries(main: CdpSession): Promise<AppCardReading[]> {
  return evaluate<AppCardReading[]>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const kinds = ['open', 'saveDevice', 'saveSpace', 'showInPane', 'openedInPane']
    const patterns = [${JSON.stringify([LABELS.open.source, LABELS.saveDevice.source, LABELS.saveSpace.source, LABELS.showInPane.source, LABELS.openedInPane.source])}]
    const classify = (t) => { const hit = patterns.findIndex((re) => new RegExp(re).test(t)); return hit < 0 ? null : kinds[hit] }
    const out = []
    for (const w of document.querySelectorAll('webview')) {
      const src = w.getAttribute('src') || ''
      const appMatch = src.match(/\\/genui-apps\\/([^/?#]+)\\/index\\.html/)
      if (!appMatch) continue
      let el = w.parentElement
      let title = ''
      let container = null
      for (let i = 0; i < 7 && el; i++) {
        const buttons = Array.from(el.querySelectorAll('button'))
        if (buttons.some((b) => classify(text(b)))) { container = el; break }
        el = el.parentElement
      }
      if (container) {
        const header = container.firstElementChild
        const spans = header ? Array.from(header.querySelectorAll('span')).map((s) => text(s)) : []
        title = spans.find((t) => t.length > 0 && !patterns.some((re) => new RegExp(re).test(t))) ?? ''
      }
      const placeholder = document.querySelector('[data-genui-canvas-placeholder="' + appMatch[1] + '"]')
      const buttons = container
        ? Array.from(container.querySelectorAll('button')).map((b) => ({ text: text(b).slice(0, 40), matched: classify(text(b)), testid: b.getAttribute('data-testid') || '', disabled: Boolean(b.disabled) })).filter((b) => b.matched)
        : placeholder
          ? Array.from(placeholder.querySelectorAll('button')).map((b) => ({ text: text(b).slice(0, 40), matched: classify(text(b)), testid: b.getAttribute('data-testid') || '', disabled: Boolean(b.disabled) })).filter((b) => b.matched)
          : []
      out.push({ appId: appMatch[1], title: (title || '').slice(0, 80), inPane: Boolean(placeholder), buttons })
    }
    return out
  })()`).catch(() => [])
}

/** 等当前这轮对话结束；返回最终读数与用时。 */
export interface WaitTurnResult {
  reading: ThreadReading
  elapsedMs: number
  sawRunning: boolean
  timedOut: boolean
}

export async function waitTurnEnd(
  main: CdpSession,
  opts: { timeoutMs?: number; stabilityMs?: number; minTotalMs?: number; pollMs?: number; onStart?: () => Promise<void> | void } = {},
): Promise<WaitTurnResult> {
  const timeoutMs = opts.timeoutMs ?? TURN_TIMEOUT_MS
  const stabilityMs = opts.stabilityMs ?? TURN_STABILITY_MS
  const minTotalMs = opts.minTotalMs ?? TURN_MIN_TOTAL_MS
  const pollMs = opts.pollMs ?? TURN_POLL_MS
  const startMs = Date.now()
  let state: IdleState = { sawRunning: false, idleSinceMs: null }
  let reading = await readThread(main)
  for (;;) {
    const nowMs = Date.now()
    const decision = nextIdleState(state, { running: reading.running, sendButton: reading.sendButton }, nowMs, { stabilityMs, minTotalMs, startMs })
    state = decision.state
    if (decision.done) break
    if (nowMs - startMs >= timeoutMs) return { reading, elapsedMs: nowMs - startMs, sawRunning: state.sawRunning, timedOut: true }
    if (opts.onStart) {
      await opts.onStart()
      opts.onStart = undefined
    }
    await sleep(Math.max(200, Math.min(pollMs, timeoutMs / 20)))
    reading = await readThread(main)
  }
  return { reading, elapsedMs: Date.now() - startMs, sawRunning: state.sawRunning, timedOut: false }
}

/**
 * 轮次失败的软判定（探针事实）：空闲后没有任何助手输出且页面有错误横幅/限流字样
 * → TURN_FAILED（上游限流/服务暂不可用，不算产品失败，不算通过）。
 * 「Service Error: The AI service is temporarily unavailable」是实测的横幅原文；
 * 它会留在上一轮的位置，所以这一轮真的跑过（sawRunning）时必须同时没有产出才判失败。
 */
export function turnFailed(reading: ThreadReading, opts: { sawRunning?: boolean } = {}): boolean {
  const tail = reading.text.slice(-1500)
  const serviceError = /Service Error|服务暂时不可用|temporarily unavailable/i.test(tail)
  const bannerish = reading.banners.length > 0 || /失败|错误|限流|rate.?limit|稍后再试|暂时无法/.test(tail.slice(-1200))
  const noOutput = reading.assistantChars === 0 && reading.webviews.length === 0
  if (opts.sawRunning) return noOutput && (bannerish || serviceError)
  return (noOutput && bannerish) || serviceError
}

// ------------------------------------------------------------------ 导航（项目、新会话、设置、首页）

/** 等主页就绪并点项目卡片，等会话区出现。项目页签里先点角落「返回首页」，设置面盖住时先收起。 */
export async function enterProject(main: CdpSession, projectId: string, timeoutMs = 60_000): Promise<void> {
  const cardClickable = `(() => {
    const card = document.querySelector(${JSON.stringify(SELECTORS.projectCard(projectId))})
    if (!card) return false
    const r = card.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return false
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return hit === card || card.contains(hit) || (hit && hit.contains(card)) || Boolean(hit && card.contains(hit))
  })()`
  for (let attempt = 0; attempt < 3; attempt++) {
    const ready = await evaluate<boolean>(main, cardClickable).catch(() => false)
    if (ready) break
    await closeSettings(main)
    // 项目页签没有顶栏首页页签（frameless），用角落「返回首页」；首页/普通页签用顶栏首页。
    const cornerHome = await evaluate<boolean>(main, `Boolean(document.querySelector('[data-testid="project-home-button"]'))`).catch(() => false)
    if (cornerHome) await clickSelector(main, '[data-testid="project-home-button"]', 10_000).catch(() => undefined)
    else await clickSelector(main, SELECTORS.homeTab, 10_000).catch(() => undefined)
    await sleep(1800)
  }
  await waitFor(main, '主页就绪（项目卡片可点）', timeoutMs, cardClickable)
  await clickSelector(main, SELECTORS.projectCard(projectId), 20_000)
  await waitFor(main, '输入框出现（项目会话区）', timeoutMs, `Boolean(document.querySelector(${JSON.stringify(SELECTORS.composer)}))`)
}

/**
 * 「新建会话」：优先点侧栏 data-tutorial 标记的按钮（会话导航里），
 * 没有就找文字恰为「新建会话」的按钮（导航头/空态里），然后等输入框就绪，
 * 再等 URL 出现新会话 id（route=…session/<id>）。
 */
export async function startNewSession(main: CdpSession, timeoutMs = 30_000): Promise<void> {
  const hasTutorialButton = await evaluate<boolean>(main, `Boolean(document.querySelector(${JSON.stringify(SELECTORS.newChat)}))`).catch(() => false)
  if (hasTutorialButton) {
    try {
      await clickSelector(main, SELECTORS.newChat, 10_000)
    } catch {
      await clickTextButton(main, LABELS.newSession, { timeoutMs: 10_000 })
    }
  } else {
    const clicked = await clickTextButton(main, LABELS.newSession, { timeoutMs: 15_000 })
    if (!clicked) throw new CdpError('没找到「新建会话」入口（new-chat 标记与文字按钮都不在）')
  }
  await waitFor(main, '新会话输入框', timeoutMs, `Boolean(document.querySelector(${JSON.stringify(SELECTORS.composer)}))`)
  // 会话 id 只在第一条消息发出后才出现在路由里（探针实测），这里不等路由；
  // 各步骤的 session_id 取自 sendAndAwaitTurn 之后的一次读数。
  await sleep(800)
}

/** 从页面 URL 读当前会话 id（route=allSessions%2Fsession%2F<sessionId>）。 */
export async function currentSessionId(main: CdpSession): Promise<string | null> {
  const route = await evaluate<string>(main, `decodeURIComponent((location.href.split('route=')[1] || ''))`).catch(() => '')
  const match = route.match(/session[/:]([A-Za-z0-9][A-Za-z0-9._-]{4,127})/)
  return match ? (match[1] as string) : null
}

/** 点文本按钮：evaluate 找可见且未被遮挡的按钮中心点，再真实点击。返回命中的 title 属性。 */
export async function clickTextButton(
  main: CdpSession,
  regexSource: string,
  { scopedSelector = '', timeoutMs = 20_000 } = {},
): Promise<{ x: number; y: number; title: string; text: string } | null> {
  const finder = `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const scope = ${JSON.stringify(scopedSelector)} ? document.querySelector(${JSON.stringify(scopedSelector)}) : document
    if (!scope) return null
    const re = new RegExp(${JSON.stringify(regexSource)})
    const buttons = Array.from(scope.querySelectorAll('button')).filter((b) => re.test(text(b)))
    for (const b of buttons) {
      const r = b.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      const x = r.x + r.width / 2
      const y = r.y + r.height / 2
      const hit = document.elementFromPoint(x, y)
      const covered = !(hit === b || b.contains(hit) || (hit && hit.contains(b)))
      if (covered) continue
      return { x, y, title: b.getAttribute('title') || '', text: text(b).slice(0, 60) }
    }
    const visible = buttons.find((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
    if (visible) { visible.scrollIntoView({ block: 'center' }); return 'scrolled' }
    return null
  })()`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await evaluate<{ x: number; y: number; title: string; text: string } | 'scrolled' | null>(main, finder)
    if (found && found !== 'scrolled') {
      await clickAt(main, found.x, found.y)
      return found
    }
    if (Date.now() >= deadline) return null
    await sleep(500)
  }
}

/**
 * 打开设置 → 工具页（assistant scope）。
 * 提交空间下账号菜单的全局设置面只列 Polo scope（POO-205 C4：跨 scope 捷径行撤掉），
 * 所以走 TabShell 监听的 `polo-ai-global-settings` 事件直接带 `subpage: 'tools'` 打开
 * （与 ⌘, / openGlobalSettings 同一条路）。事件是开关语义（同页再发一次会收起），
 * 所以先看工具页是否已在。完成后用 global-settings-back 收起（closeSettings）。
 */
export async function openSettingsTools(main: CdpSession, timeoutMs = 30_000): Promise<void> {
  const already = await evaluate<boolean>(main, `(() => {
    const item = document.querySelector(${JSON.stringify(SELECTORS.settingsItem('tools'))})
    return Boolean(item) && (document.body.innerText || '').includes(${JSON.stringify(LABELS.inlineToggle)})
  })()`).catch(() => false)
  if (!already) {
    await evaluate(main, `(() => { window.dispatchEvent(new CustomEvent('polo-ai-global-settings', { detail: { subpage: 'tools' } })); return true })()`)
  }
  await waitFor(main, '工具页（settings-item-tools + 开关标签）出现', timeoutMs, `(() => {
    const item = document.querySelector(${JSON.stringify(SELECTORS.settingsItem('tools'))})
    return Boolean(item) && (document.body.innerText || '').includes(${JSON.stringify(LABELS.inlineToggle)})
  })()`)
  await sleep(500)
}

/** 收起全局设置面（global-settings-back；点完核对真的收起了，没收起重试一次）。 */
export async function closeSettings(main: CdpSession): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const present = await evaluate<boolean>(main, `Boolean(document.querySelector('[data-testid="global-settings-surface"]'))`).catch(() => false)
    if (!present) return
    const back = await evaluate<boolean>(main, `Boolean(document.querySelector('[data-testid="global-settings-back"]'))`).catch(() => false)
    if (!back) return
    await clickSelector(main, '[data-testid="global-settings-back"]', 10_000).catch(() => undefined)
    await sleep(800)
  }
}

export interface ToggleRowReading {
  label: string
  description: string
  checked: boolean
}

/** 读工具页全部开关行（标签 + 描述 + 当前态）。 */
export async function readToggleRows(main: CdpSession): Promise<ToggleRowReading[]> {
  return evaluate<ToggleRowReading[]>(main, `(() => {
    return Array.from(document.querySelectorAll(${JSON.stringify(SELECTORS.settingsRow)})).map((row) => {
      const label = row.querySelector('label')
      const control = row.querySelector(${JSON.stringify(SELECTORS.settingsControl)}) || row.querySelector('[role="switch"]')
      const blocks = label ? Array.from(label.children) : []
      return {
        label: blocks.length > 0 ? ((blocks[0] && blocks[0].textContent) || '').replace(/\\s+/g, ' ').trim() : ((label && label.textContent) || '').trim(),
        description: blocks.length > 1 ? ((blocks[1] && blocks[1].textContent) || '').replace(/\\s+/g, ' ').trim() : '',
        checked: control ? control.getAttribute('aria-checked') === 'true' || control.getAttribute('data-state') === 'checked' : false,
      }
    })
  })()`)
}

/** 把某一行开关翻到 want 状态（点了之后核对，没到位重试一次）。 */
export async function setToggle(main: CdpSession, labelMatcherSource: string, want: boolean): Promise<{ row: ToggleRowReading | null; flipped: boolean }> {
  const matchRow = `(() => {
    const rows = Array.from(document.querySelectorAll(${JSON.stringify(SELECTORS.settingsRow)}))
    const re = new RegExp(${JSON.stringify(labelMatcherSource)})
    return rows.findIndex((row) => re.test(((row.querySelector('label')?.textContent) || '')))
  })()`
  const index = await evaluate<number>(main, matchRow)
  if (typeof index !== 'number' || index < 0) return { row: null, flipped: false }
  const readRow = async (): Promise<ToggleRowReading | null> => {
    const rows = await readToggleRows(main)
    return rows[index] ?? null
  }
  // 点行内开关本体的中心（Radix Switch，role="switch"）；坐标来自该行第 index 个查询结果。
  const switchRectExpression = `(() => {
    const row = document.querySelectorAll(${JSON.stringify(SELECTORS.settingsRow)})[${index}]
    if (!row) return null
    const control = row.querySelector(${JSON.stringify(SELECTORS.settingsControl)}) || row.querySelector('[role="switch"]')
    const target = control || row.querySelector('label')
    if (!target) return null
    const r = target.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return null
    const x = r.x + r.width / 2
    const y = r.y + r.height / 2
    const hit = document.elementFromPoint(x, y)
    const covered = !(hit === target || target.contains(hit) || (hit && hit.contains(target)))
    return { x, y, covered }
  })()`
  const clickSwitch = async (): Promise<void> => {
    const rect = await waitFor<{ x: number; y: number; covered: boolean }>(main, '开关可点', 10_000, switchRectExpression, 250)
    if (!rect || rect.covered) throw new CdpError('开关被遮挡或不可点，放弃点击')
    await clickAt(main, rect.x, rect.y)
  }
  let row = await readRow()
  if (!row) return { row: null, flipped: false }
  if (row.checked !== want) {
    await clickSwitch()
    await sleep(800)
    row = await readRow()
    if (row && row.checked !== want) {
      await clickSwitch().catch(() => undefined)
      await sleep(800)
      row = await readRow()
    }
  }
  const flipped = row ? row.checked === want : false
  return { row, flipped }
}

/** 回首页（顶栏首页页签）。 */
export async function openHome(main: CdpSession, timeoutMs = 30_000): Promise<void> {
  await clickSelector(main, SELECTORS.homeTab, 15_000)
  await waitFor(main, '首页标题出现', timeoutMs, `Boolean(document.querySelector(${JSON.stringify(SELECTORS.homeDirectoryTitle)}))`)
  await sleep(800)
}

export interface HomeSectionsReading {
  directory_title: string
  my_apps: {
    present: boolean
    title: string | null
    subtitle: string | null
    count_badge: string | null
    cards: number
  }
  body_has_canvas_word: boolean
  canvas_matches: string[]
}

/** 读首页分区标题（目录标题、我的应用标题/副标题/计数/卡片数）与「画布」出现事实。 */
export async function readHomeSections(main: CdpSession): Promise<HomeSectionsReading> {
  return evaluate<HomeSectionsReading>(main, `(() => {
    const text = (sel) => { const el = document.querySelector(sel); return el ? ((el.textContent) || '').replace(/\\s+/g, ' ').trim() : null }
    const myApps = document.querySelector(${JSON.stringify(SELECTORS.homeMyApps)})
    const countBadge = myApps ? ((myApps.querySelector('h2 + span') && myApps.querySelector('h2 + span').textContent) || '').trim() : null
    const subtitle = myApps ? Array.from(myApps.querySelectorAll('p')).map((p) => ((p.textContent) || '').replace(/\\s+/g, ' ').trim()).find((t) => t.length > 0) ?? null : null
    const body = (document.body.innerText || '')
    const canvasMatches = []
    const re = /画布/g
    let m
    while ((m = re.exec(body)) !== null && canvasMatches.length < 8) {
      canvasMatches.push(body.slice(Math.max(0, m.index - 20), m.index + 22).replace(/\\s+/g, ' '))
    }
    return {
      directory_title: text(${JSON.stringify(SELECTORS.homeDirectoryTitle)}) ?? '',
      my_apps: {
        present: Boolean(myApps),
        title: text(${JSON.stringify(SELECTORS.homeMyAppsTitle)}),
        subtitle,
        count_badge: countBadge,
        cards: myApps ? myApps.querySelectorAll(${JSON.stringify(SELECTORS.homeMyAppCard)}).length : 0,
      },
      body_has_canvas_word: body.includes('画布'),
      canvas_matches: canvasMatches,
    }
  })()`)
}

// ------------------------------------------------------------------ 应用卡片与目标附着

export interface AppCardsReading {
  webviews: WebviewReading[]
  cards: AppCardReading[]
}

/** 当前会话里的应用卡片：webview 载体 + 占位/按钮（appId、标题、按钮标签归类）。 */
export async function findAppCards(main: CdpSession): Promise<AppCardsReading> {
  const reading = await readThread(main)
  const cards: AppCardReading[] = reading.appCards.map((card) => ({ ...card }))
  // 非 inPane 的内嵌卡片：从 webview 出发找最近的卡片容器（有标题行按钮的那个）。
  for (const webview of reading.webviews) {
    if (!webview.appId) continue
    if (cards.some((card) => card.appId === webview.appId)) continue
    cards.push({ appId: webview.appId, title: '', inPane: false, buttons: [] })
  }
  return { webviews: reading.webviews, cards }
}

/** 附着到 /genui-apps/<appId>/index.html 的 webview 目标；没有就返回 null。 */
export async function attachAppTarget(cdp: CdpClient, appId: string, timeoutMs = 20_000): Promise<{ session: CdpSession; target: CdpTargetInfo } | null> {
  const needle = `/genui-apps/${appId}/index.html`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const targets = await cdp.send<{ targetInfos: CdpTargetInfo[] }>('Target.getTargets').then((r) => r.targetInfos)
    const target = targets.find((t) => (t.type === 'webview' || t.type === 'page' || t.type === 'iframe') && (t.url || '').includes(needle))
    if (target) return { session: await attachTarget(cdp, target), target }
    if (Date.now() >= deadline) return null
    await sleep(500)
  }
}

/** 截图到目录（自动建目录，文件名 <label>.png，0600）。 */
export async function screenshotTo(main: CdpSession, dir: string, label: string): Promise<string | null> {
  try {
    ensureDir(dir)
    const file = join(dir, `${label}.png`)
    await screenshot(main, file)
    return file
  } catch (error) {
    info(`截图失败 ${label}：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 120)}`)
    return null
  }
}

// ------------------------------------------------------------------ 保留登录态重启

export interface RestartResult {
  ok: boolean
  pid: number
  debug_port: number
  cdp_ws_url: string
  old_pid: number
}

/**
 * 保留实例目录的重启（port 自 restart-preserve.ts 探针）：
 * 经 CDP menuQuit 干净退出 → 等进程消失 → 同一套隔离环境原地拉起 →
 * 等新调试端口 → 更新 session.json 的 pid / debug_port / cdp_ws_url（0600）。
 */
export async function restartPreserve(
  repoRoot: string,
  instance: number,
  instanceRoot: string,
  newPort: number,
): Promise<RestartResult> {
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
  return { ok: true, pid: child.pid as number, debug_port: newPort, cdp_ws_url: ws, old_pid: session.pid }
}

// ------------------------------------------------------------------ 会话文件定位（evidence 用）

export interface FoundSessionFiles {
  polo_jsonl: string | null
  session_dir: string | null
  extras: Array<{ path: string; kind: 'pi-transcript' | 'session-file' }>
}

const SEARCH_SKIP_DIRS = new Set(['node_modules', 'Cache', 'Caches', 'GPUCache', 'Code Cache', 'Crashpad', 'Network Persistent State', 'tmp'])

/**
 * 在实例目录里找会话的落盘文件：
 * 1) 常规布局 config/workspaces/<工作区>/project-sessions/<项目>/sessions/<id>/session.jsonl
 *    与 config/workspaces/<工作区>/sessions/<id>/session.jsonl（会话目录里有 .pi-sessions/
 *    的 Pi 转录，含发给模型的完整上下文）；
 * 2) 兜底：有界递归走 <instanceDir>/config 与 <instanceDir>/home，找名字带会话 id 的
 *    .jsonl，以及内容包含会话 id 的 session.jsonl（只读首行头核对）。
 */
export async function findSessionFiles(instanceDir: string, sessionId: string): Promise<FoundSessionFiles> {
  const configDir = join(instanceDir, 'config')
  const workspacesDir = join(configDir, 'workspaces')
  const out: FoundSessionFiles = { polo_jsonl: null, session_dir: null, extras: [] }
  const direct: string[] = []
  if (existsSync(workspacesDir)) {
    const walk = (root: string, depth: number): void => {
      if (depth > 5 || direct.length > 64) return
      let entries: Dirent[]
      try { entries = readdirSync(root, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        const path = join(root, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === sessionId || entry.name === `session-${sessionId}`) {
            const candidate = join(path, 'session.jsonl')
            if (existsSync(candidate) && direct.length < 64) direct.push(candidate)
          }
          walk(path, depth + 1)
        }
      }
    }
    walk(workspacesDir, 0)
  }
  const unique = [...new Set(direct)]
  if (unique.length > 0) {
    out.polo_jsonl = unique[0] as string
    out.session_dir = basename(out.polo_jsonl) === 'session.jsonl' ? join(out.polo_jsonl, '..') : null
  if (out.session_dir) {
    const piDir = join(out.session_dir, '.pi-sessions')
    if (existsSync(piDir)) {
      try {
        for (const name of readdirSync(piDir)) {
          if (name.endsWith('.jsonl')) out.extras.push({ path: join(piDir, name), kind: 'pi-transcript' })
        }
      } catch { /* 读不了就跳过 */ }
    }
  }
  return out
}
  // 兜底：有界递归找名字或首行内容带会话 id 的 jsonl。
  const visit = (root: string, depth: number, budget: { count: number }): void => {
    if (depth > 7 || budget.count <= 0) return
    let entries: Dirent[]
    try { entries = readdirSync(root, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (budget.count <= 0) return
      const path = join(root, entry.name)
      if (entry.isDirectory()) {
        if (SEARCH_SKIP_DIRS.has(entry.name)) continue
        budget.count -= 1
        visit(path, depth + 1, budget)
        continue
      }
      if (!entry.name.endsWith('.jsonl')) continue
      budget.count -= 1
      if (entry.name.includes(sessionId)) {
        out.extras.push({ path, kind: 'session-file' })
        if (!out.polo_jsonl) { out.polo_jsonl = path; out.session_dir = join(path, '..') }
        continue
      }
      if (entry.name === 'session.jsonl' && !out.polo_jsonl) {
        try {
          const head = readFileSync(path, 'utf8').split('\n')[0] ?? ''
          if (head.includes(`"${sessionId}"`)) { out.polo_jsonl = path; out.session_dir = join(path, '..') }
        } catch { /* 读不了就跳过 */ }
      }
    }
  }
  const budget = { count: 20_000 }
  for (const root of [configDir, join(instanceDir, 'home')]) {
    if (existsSync(root)) visit(root, 0, budget)
  }
  if (out.session_dir) {
    const piDir = join(out.session_dir, '.pi-sessions')
    if (existsSync(piDir)) {
      try {
        for (const name of readdirSync(piDir)) {
          if (name.endsWith('.jsonl')) out.extras.push({ path: join(piDir, name), kind: 'pi-transcript' })
        }
      } catch { /* 读不了就跳过 */ }
    }
  }
  return out
}

/** 在 Pi 转录文本里找 <native_skill_discovery> 块（发给模型的完整上下文在 Pi 侧落盘）。 */
export async function findDiscoveryBlockText(sessionDir: string | null, extras: Array<{ path: string; kind: string }>): Promise<string> {
  const candidates = [...extras.filter((e) => e.kind === 'pi-transcript').map((e) => e.path)]
  if (sessionDir) {
    // 会话目录本身也可能有其它 jsonl（.pi-sessions 已进 extras）。
    try {
      for (const name of readdirSync(sessionDir)) {
        const path = join(sessionDir, name)
        if (name.endsWith('.jsonl') && !path.includes('session.jsonl')) {
          const stat = statSync(path)
          if (stat.isFile() && !candidates.includes(path)) candidates.push(path)
        }
      }
    } catch { /* 读不了就跳过 */ }
  }
  for (const path of candidates) {
    try {
      const text = readFileSync(path, 'utf8')
      if (text.includes('<native_skill_discovery>')) return text
    } catch { /* 读不了就跳过 */ }
  }
  return ''
}
