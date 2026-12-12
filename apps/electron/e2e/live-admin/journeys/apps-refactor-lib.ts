// POO-339 画布应用与生成式界面卡片重构验收 — 共享助手库。
// 本文件只放可复用的助手：连接/附着、会话指针、输入框、发送、等轮次、进入项目、
// 新建会话、应用卡片读数、附着应用目标、截图、保留登录态重启、设置页开关操作、
// 会话日志解析（纯函数）。CLI 在 apps-refactor.ts。
//
// 只引用上游卡的 ../cdp.ts 与 ../launch.ts（不改它们）；不改任何产品代码。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets；文件一律 0600。
//
// 本工作树的验收实例是「改名后」的新界面（2026-12-12 实例 972 实测：应用卡片按钮是
// 「在右侧打开」「保存到本机」「保存到空间」，首页分区标题 home-apps-title=「空间应用」，
// 全界面无「画布」二字）；旧界面的「在画布中打开」「固定到标签页」「保存到我的应用」
// 仍收在 LABELS 里，便于对旧构建复跑与区分 base-only 行为。

import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync, type Dirent } from 'node:fs'
import { createConnection } from 'node:net'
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
  /** 正向证据（H1）：回答区分「用户自己的应用」的说法。 */
  shareOwnApps: /我的应用|你自己的|你自己做的|自己创建的|你的应用|个人应用/,
  /**
   * 正向证据（H1）：回答区分「空间应用/共享到空间」的说法。实测模型两轮的真实回答
   * 分别用「空间应用」（run1）与「保存到空间 → 空间内所有成员」（run2）表达空间侧，
   * 不总是用「空间应用」这个复合名词，所以收全这些同义说法。
   */
  shareSpaceApps: /空间应用|空间(里|中|内)|保存到空间|发布到空间|企业空间/,
  /** 正向证据（H1）：回答指向保存/发布入口的说法。 */
  shareSaveOrPublish: /保存|发布/,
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
  /** 应用分区标题（改名后的目录标题「空间应用」；home-directory-title 是页面 h1「首页」）。 */
  homeAppsTitle: '[data-testid="home-apps-title"]',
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

/** 工具名归一：去掉 mcp__<服务>__ 前缀（服务名可带下划线）、小写（'Read'→'read'，'mcp__my_service__generate_app'→'generate_app'）。 */
export function normalizeToolName(name: string): string {
  return name.replace(/^mcp__.+?__/, '').toLowerCase()
}

/** 技能文件的读取判定（M8：在 keyArgs 截断之前用原始输入判，long path 不被 160 字截断吃掉）。 */
export function toolIsSkillFileRead(name: string, input: Record<string, unknown> | undefined): boolean {
  if (!input || typeof input !== 'object') return false
  if (normalizeToolName(name) !== 'read') return false
  for (const value of Object.values(input)) {
    if (typeof value === 'string' && /polo-create-app\/SKILL\.md/i.test(value)) return true
  }
  return false
}

/** 一轮的摘要：用户消息 + 工具调用序列（名字、关键参数、技能文件读取标记）+ 助手正文。 */
export interface TurnSummary {
  index: number
  userText: string
  tools: Array<{ name: string; keyArgs: string; skillRead: boolean }>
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
      current.tools.push({
        name: normalizeToolName(rawName),
        keyArgs: toolKeyArgs(rawName, record.toolInput),
        // 技能读取判定用原始输入（截断前），见 toolIsSkillFileRead。
        skillRead: toolIsSkillFileRead(rawName, record.toolInput),
      })
      continue
    }
    if (isAssistantRecord(record) && !record.isIntermediate && typeof record.content === 'string') {
      current.assistantText += (current.assistantText ? '\n' : '') + record.content
    }
  }
  return turns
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
 * 条目带 skillRead 标记（groupTurns 产出，截断前判定）时以标记为准；直接调用
 * （无标记）时回退到 keyArgs 的正则判定。
 */
export function skillReadPositionFacts(
  entries: Array<{ name: string; keyArgs: string; skillRead?: boolean }>,
): SkillReadPositionFacts {
  let firstGenerate: number | null = null
  let firstSkillRead: number | null = null
  const skillReads: number[] = []
  for (const [index, entry] of entries.entries()) {
    const position = index + 1
    const normalized = normalizeToolName(entry.name)
    const isSkillRead = entry.skillRead !== undefined
      ? entry.skillRead
      : normalized === 'read' && /polo-create-app\/SKILL\.md/i.test(entry.keyArgs)
    if (normalized === 'generate_app' && firstGenerate === null) firstGenerate = position
    if (isSkillRead) {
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

// ------------------------------------------------------------------ 纯函数：注入 CDP 的表达式片段

/**
 * 生成「按钮文字归类」的内联 JS 片段（readThread 与 readAppCardSummaries 共用，
 * 单测直接用 new Function 求值——被测的就是注入页面的那段代码）。
 * 注意 patterns 数组由 JSON.stringify 直接产出字面量，外面不能再包一层方括号：
 * 曾因多包一层把 5 个正则源拼成一个逗号连接的正则，classify 恒为 null（POO-339 实测）。
 */
export function buttonClassifySnippet(): string {
  const patterns = [LABELS.open.source, LABELS.saveDevice.source, LABELS.saveSpace.source, LABELS.showInPane.source, LABELS.openedInPane.source]
  return `const kinds = ${JSON.stringify(['open', 'saveDevice', 'saveSpace', 'showInPane', 'openedInPane'])}
const patterns = ${JSON.stringify(patterns)}
const classify = (t) => { const hit = patterns.findIndex((re) => new RegExp(re).test(t)); return hit < 0 ? null : kinds[hit] }`
}

export interface ButtonLabelMatch {
  text: string
  matched: ('open' | 'saveDevice' | 'saveSpace' | 'showInPane' | 'openedInPane') | null
  testid: string
  disabled: boolean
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

/** 环境类错误码：这一轮根本没跑成（超时/限流/服务错误），不算产品失败，也不算通过。 */
export const TURN_ENV_CODES = new Set(['TURN_TIMEOUT', 'TURN_FAILED'])

/** conclude 读取的阶段结果包（各子命令落盘 result.json 的只读投影）。 */
export interface ConcludeInputs {
  converse?: {
    label_match?: { app1: Record<string, string | null>; expected_new_ui: boolean }
    /** app1 步的轮次结果（区分「没跑成」与「跑成了但按钮不对」）。 */
    app1_turn?: { passed: boolean; code?: string | null }
    card?: { passed: boolean; buttons: string[]; testids: string[]; ran?: boolean; code?: string | null }
    apps?: { app1: { appId: string | null; passed: boolean; ran?: boolean; code?: string | null }; app2: { appId: string | null; passed: boolean; distinct: boolean; ran?: boolean; code?: string | null } }
    big_table?: { passed: boolean; datatable_blocks: number; datatable_blocks_total?: number; new_apps: number | string[]; generate_app_called: boolean | null; ran?: boolean; code?: string | null }
    card_click?: { passed: boolean; new_user_message: boolean; turn_completed: boolean; ran?: boolean; code?: string | null }
    share_q?: {
      passed: boolean
      ran?: boolean
      keywords: Record<string, boolean>
      /** H1 正向证据：本轮新增回答（不是整条会话尾窗）。 */
      new_answer_chars?: number
      mentions_own_apps?: boolean
      mentions_space_apps?: boolean
      mentions_save_or_publish?: boolean
      answer?: string
      code?: string | null
    }
    named_skill?: { passed: boolean; named_message_seen?: boolean; first_turn_tools?: string[]; ran?: boolean; code?: string | null }
  }
  evidence?: {
    status: string
    skill_discovery?: { lists_polo_create_app: boolean; listed_source: string | null; listed_read_path: string | null; inlines_body: boolean; block_found: boolean }
    skill_read?: { first_generate_app_position: number | null; first_polo_create_app_read_position: number | null }
    named_skill_first_turn?: { tools: string[]; skill_read_first: boolean; log_found?: boolean }
    big_table_tools?: string[]
  }
  toggles?: {
    status?: string
    toggle_labels?: { inline: string | null; app: string | null }
    inline_off?: { passed: boolean; card_rendered: boolean; turn_failed?: boolean; saw_running?: boolean; new_reply_chars?: number; reply_mentions_missing_tool?: boolean | null; code?: string | null }
    app_off?: { passed: boolean; app_card_appeared: boolean; turn_failed?: boolean; saw_running?: boolean; new_reply_chars?: number; reply_mentions_app?: boolean | null; reply_mentions_missing_tool?: boolean | null; code?: string | null }
    restored?: { inline?: { checked_after?: boolean | null } | null; app?: { checked_after?: boolean | null } | null }
  }
  home_scan?: {
    canvas_mentions?: { home?: boolean; settings_tools?: boolean }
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
 * conclude 的单场景判定（纯函数，单测覆盖）。总原则：只有正向证据才给 passed；
 * 没跑、环境失败、证据缺失或过期 → not_run；有证据表明行为不对 → failed；
 * 有证据表明本构建不含该功能 → not_applicable_on_this_build。
 * - 覆盖表里 phase 为 none（集成后才有）→ not_run；
 * - evidence 类：status 必须是 ok 才按事实判（N/A 只在「发现块找到了但没列出这个技能」时给；
 *   日志找不到/解析错/没传 --session2 → not_run）；
 * - converse/toggles 类：步骤缺、轮次是 TURN_TIMEOUT/TURN_FAILED、或正向证据字段缺失
 *   → not_run；正向证据齐了才可能 passed。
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
        observed: `发现块已找到但未列出 polo-create-app（本构建不含该内置技能），事实已留档`,
        evidence: [evidencePath],
      }
    }
    if (evidence.status !== 'ok') {
      return { ...base, observed: `evidence 阶段没跑成（status=${evidence.status}），按 not_run 处理`, evidence: [evidencePath] }
    }
    const discovery = evidence.skill_discovery
    const read = evidence.skill_read
    if (scenarioId === 'APPSKILL-01') {
      if (!discovery) return { ...base, observed: '无发现块事实（结果缺 skill_discovery）', evidence: [evidencePath] }
      const passed = Boolean(discovery.lists_polo_create_app && discovery.listed_source === 'bundled'
        && discovery.listed_read_path && !discovery.inlines_body)
      return {
        ...base,
        status: passed ? 'passed' : 'failed',
        observed: `发现块${discovery.block_found ? '存在' : '缺失'}，polo-create-app${discovery.lists_polo_create_app ? `已列出（source=${discovery.listed_source ?? '?'}）` : '未列出'}，内联正文=${discovery.inlines_body}`,
        evidence: [evidencePath],
      }
    }
    if (scenarioId === 'APPSKILL-02') {
      if (!read) return { ...base, observed: '无技能位置事实（结果缺 skill_read）', evidence: [evidencePath] }
      const passed = Boolean(read.first_polo_create_app_read_position !== null
        && read.first_generate_app_position !== null
        && read.first_polo_create_app_read_position < read.first_generate_app_position)
      return {
        ...base,
        status: passed ? 'passed' : 'failed',
        observed: `第一次 generate_app 位置=${read.first_generate_app_position ?? '无'}，首次读技能位置=${read.first_polo_create_app_read_position ?? '无'}`,
        evidence: [evidencePath],
      }
    }
    if (scenarioId === 'APPSKILL-03') {
      const named = evidence.named_skill_first_turn
      if (!named) return { ...base, observed: '点名技能会话未分析（--session2 未传或该会话没跑）', evidence: [evidencePath, 'converse/named-skill/result.json'] }
      if (named.log_found === false) return { ...base, observed: '点名技能会话的日志没找到，无法判工具顺序', evidence: [evidencePath] }
      return {
        ...base,
        status: named.skill_read_first ? 'passed' : 'failed',
        observed: `点名会话首轮工具序列：${named.tools.join(' → ') || '(无工具调用)'}`,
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
      const missing: string[] = []
      if (!card || card.ran === false) missing.push('卡片步')
      if (!apps || apps.app1?.ran === false) missing.push('app1')
      if (!apps || apps.app2?.ran === false) missing.push('app2')
      if (!big || big.ran === false) missing.push('大表步')
      if (missing.length > 0) return { ...base, observed: `${missing.join('、')}未跑（或被熔断跳过），按 not_run 处理` }
      // 任何依赖步是环境失败（超时/限流）→ not_run，不算产品失败。
      const envSteps = [card, apps?.app1, apps?.app2, big].filter((step) => step && TURN_ENV_CODES.has(String(step.code)))
      if (envSteps.length > 0) return { ...base, observed: `依赖步是环境失败（${envSteps.map((step) => step?.code).join('、')}），按 not_run 处理` }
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
        facts.push(`大表步本轮新增 datatable 块=${big.datatable_blocks}（会话累计=${big.datatable_blocks_total ?? '?'}），本轮新增应用=${newAppsCount}，模型调了 generate_app=${big.generate_app_called === null ? '?' : big.generate_app_called ? '是' : '否'}`)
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
      if (TURN_ENV_CODES.has(String(share.code))) return { ...base, observed: `share-q 轮次没跑成（${share.code}），按 not_run 处理` }
      if (share.new_answer_chars === undefined || share.mentions_own_apps === undefined
        || share.mentions_space_apps === undefined || share.mentions_save_or_publish === undefined) {
        return { ...base, observed: 'share-q 结果缺正向证据字段（旧版本运行的结果），按 not_run 处理' }
      }
      const hits = Object.entries(share.keywords).filter(([, hit]) => hit).map(([word]) => word)
      // H1：只有正向证据才通过——本轮新增回答非空，且确实区分了自己的应用与空间应用、指向保存/发布入口。
      const positive = share.new_answer_chars > 0 && share.mentions_own_apps && share.mentions_space_apps && share.mentions_save_or_publish
      return {
        ...base,
        status: share.passed && positive ? 'passed' : 'failed',
        observed: `本轮新增回答 ${share.new_answer_chars} 字；区分自己的应用=${share.mentions_own_apps ? '是' : '否'}，区分空间应用=${share.mentions_space_apps ? '是' : '否'}，指向保存/发布=${share.mentions_save_or_publish ? '是' : '否'}；命中关键字：${hits.join('、') || '无'}`,
        evidence: ['converse/share-q/result.json'],
      }
    }
    if (scenarioId === 'APPSKILL-08') {
      const click = converse.card_click
      if (!click) return { ...base, observed: 'card-click 步未跑' }
      if (TURN_ENV_CODES.has(String(click.code))) return { ...base, observed: `card-click 轮次没跑成（${click.code}），按 not_run 处理` }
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
      if (converse.app1_turn && TURN_ENV_CODES.has(String(converse.app1_turn.code))) {
        return { ...base, observed: `app1 轮次没跑成（${converse.app1_turn.code}），按 not_run 处理` }
      }
      const home = inputs.home_scan
      const canvas = home?.canvas_mentions
      if (typeof canvas?.home !== 'boolean' || typeof canvas?.settings_tools !== 'boolean') {
        return { ...base, observed: 'home-scan 未跑或缺「画布」读数，无法核对 APPNAME-01 的无「画布」要件' }
      }
      const allThreeNew = labels.app1.open === '在右侧打开' && labels.app1.saveDevice === '保存到本机' && labels.app1.saveSpace === '保存到空间'
      const canvasAbsent = canvas.home === false && canvas.settings_tools === false
      return {
        ...base,
        status: allThreeNew && canvasAbsent ? 'passed' : 'failed',
        observed: `app1 卡片三按钮：open=${labels.app1.open ?? '未读到'}，saveDevice=${labels.app1.saveDevice ?? '未读到'}，saveSpace=${labels.app1.saveSpace ?? '未读到'}（期望 在右侧打开/保存到本机/保存到空间）；「画布」出现：首页=${canvas.home ? '是' : '否'}，工具页=${canvas.settings_tools ? '是' : '否'}`,
        evidence: ['converse/app1/result.json', 'home-scan/result.json'],
      }
    }
    return base
  }
  if (coverage.phase === 'toggles') {
    const toggles = inputs.toggles
    if (!toggles) return { ...base, observed: 'toggles 阶段未跑' }
    if (toggles.status !== undefined && toggles.status !== 'ok') {
      return { ...base, observed: `toggles 阶段没跑成（status=${toggles.status}），按 not_run 处理`, evidence: ['toggles/result.json'] }
    }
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
      if (!inline || !app) return { ...base, observed: '关开关步未跑全', evidence: ['toggles/result.json'] }
      const restoredOk = toggles.restored?.inline?.checked_after === true && toggles.restored?.app?.checked_after === true
      if (!restoredOk) return { ...base, observed: '两个开关未确认恢复为开（环境问题），按 not_run 处理', evidence: ['toggles/result.json'] }
      if (TURN_ENV_CODES.has(String(inline.code)) || TURN_ENV_CODES.has(String(app.code)) || inline.turn_failed || app.turn_failed) {
        const codes = [inline.code, app.code].filter((code) => code).join('、')
        return { ...base, observed: `关开关后的模型轮次没跑成（${codes || '环境失败'}），按 not_run 处理`, evidence: ['toggles/result.json'] }
      }
      const passed = Boolean(inline.passed && app.passed)
      const mention = (value: boolean | null | undefined): string => (value === null || value === undefined ? '?' : value ? '是' : '否')
      const observed = `关内联卡片开关：${inline.card_rendered ? '仍渲染了卡片' : '未渲染卡片'}（本轮回复 ${inline.new_reply_chars ?? '?'} 字，回复提及缺失工具=${mention(inline.reply_mentions_missing_tool)}）；关应用开关：${app.app_card_appeared ? '仍出现应用卡片' : '未出现应用卡片'}（本轮回复 ${app.new_reply_chars ?? '?'} 字，回复提及应用功能=${mention(app.reply_mentions_app)}，提及缺失工具=${mention(app.reply_mentions_missing_tool)}）；两开关已恢复为开`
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
  const scenarioCounts = new Map<string, number>()
  const caseIds = new Set<string>()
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
    if (typeof meta.case_id === 'string' && meta.case_id.length > 0) {
      if (caseIds.has(meta.case_id)) issues.push(`${where} case_id 重复：${meta.case_id}`)
      caseIds.add(meta.case_id)
    }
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
    for (const s of scenarioIds) scenarioCounts.set(String(s), (scenarioCounts.get(String(s)) ?? 0) + 1)
  }
  // 33 个场景必须每个恰好被引用一次（N1：不许缺失、重复或多余）。
  const all: string[] = []
  for (let n = 1; n <= 11; n++) all.push(`APPNAME-${String(n).padStart(2, '0')}`)
  for (let n = 1; n <= 12; n++) all.push(`APPTAB-${String(n).padStart(2, '0')}`)
  for (let n = 1; n <= 10; n++) all.push(`APPSKILL-${String(n).padStart(2, '0')}`)
  for (const id of all) {
    const count = scenarioCounts.get(id) ?? 0
    if (count === 0) issues.push(`缺场景 ${id}`)
    else if (count > 1) issues.push(`场景 ${id} 被引用了 ${count} 次，应恰好 1 次`)
  }
  for (const id of scenarioCounts.keys()) {
    if (!all.includes(id)) issues.push(`多余场景 ${id}（不在 33 个验收场景内）`)
  }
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
  /** 整条会话累计的助手输出量（轮次容器文字减用户气泡文字）。 */
  assistantChars: number
  webviews: WebviewReading[]
  appCardButtons: ButtonLabelMatch[]
  appCards: AppCardReading[]
  canvasPlaceholders: string[]
  /** render_ui 卡片容器数（GenUICard 容器签名：rounded-[8px] + overflow-hidden + border 且含按钮；应用卡片同签名）。 */
  genuiCards: number
  datatableBlocks: DatatableReading[]
  nativeCanvasSurface: number
  banners: string[]
  /** 会话区文字的末 3000 字（tail，不是固定前窗）。 */
  text: string
  /** 最后一个轮次容器里的助手输出（本轮新增回答，M1/H1 用）。 */
  lastTurnText: string
  /** 最后一条用户消息的头 120 字（M7/N2 用）。 */
  lastTurnUserText: string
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
    ${buttonClassifySnippet()}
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
    // 本轮（最后一条用户消息）的助手输出与最后一条用户消息。实测所有气泡可能共用
    // 同一个祖先容器，所以取「容器全文里最后一个用户气泡文字之后的部分」——那才是
    // 本轮新增的回答（尾部的复制/Markdown 等消息工具标签会带上约 12 字，无碍判定）。
    const containerList = Array.from(turnContainers)
    const lastContainer = containerList.length > 0 ? containerList[containerList.length - 1] : null
    let lastTurnText = lastContainer ? text(lastContainer) : ''
    const lastBubbles = Array.from(document.querySelectorAll('[class*="group/msg"]'))
    const lastTurnUserText = lastBubbles.length > 0 ? text(lastBubbles[lastBubbles.length - 1]).slice(0, 120) : ''
    if (lastContainer && lastBubbles.length > 0) {
      const lastBubbleText = text(lastBubbles[lastBubbles.length - 1])
      const at = lastBubbleText ? lastTurnText.lastIndexOf(lastBubbleText) : -1
      if (at >= 0) lastTurnText = lastTurnText.slice(at + lastBubbleText.length)
    }
    // 内联 render_ui 卡片容器（GenUICard 容器类组合，产品源码实测；原 [data-gen-ui]
    // 等三个属性在产品里不存在，读数恒 0）。应用卡片容器同签名但内含 genui webview，
    // 不算在这里——应用卡片走 webviews 读数（toggles 的内联开关步只该看内联卡片）。
    const cardContainers = new Set()
    for (const b of document.querySelectorAll('button')) {
      let el = b.parentElement
      for (let i = 0; i < 6 && el; i++) {
        const cl = el.classList
        if (cl.contains('rounded-[8px]') && cl.contains('overflow-hidden') && cl.contains('border')) {
          if (!el.querySelector('webview')) cardContainers.add(el)
          break
        }
        el = el.parentElement
      }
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
      genuiCards: cardContainers.size,
      datatableBlocks: tables,
      nativeCanvasSurface: document.querySelectorAll(${JSON.stringify(SELECTORS.nativeCanvasSurface)}).length,
      banners: banners.slice(0, 10),
      text: text(mainPane).slice(-3000),
      lastTurnText,
      lastTurnUserText,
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
  /** 命中的请求文字（按钮文字包含它；实测模型会给按钮加 emoji 前缀，如「📝 写周报」）。 */
  matched_texts: string[]
  /** 从按钮往上 4 层的容器标记（test id / data-ca-block-type / 类名片段）。 */
  ancestors: string[]
}

/**
 * 每个请求文字挑一个按钮，且互不相同。同时包含多个请求文字的元素是卡片标题区或容器
 * （2026-12-12 最终候选实测：「展示写周报、整理笔记、休息一下三个按钮…」排在三个按钮前面），
 * 不作为候选——按「第一个包含它的按钮」取会三个文字全指向它，既误判成没有按钮，下一步又
 * 点到标题区。其余候选按全文从短到长取最具体的。缺任何一个请求文字时对应位置为 null。
 */
export function pickDistinctButtons<T extends Pick<CardButtonFacts, 'text' | 'matched_texts'>>(
  buttons: readonly T[],
  texts: readonly string[],
): Array<T | null> {
  const used = new Set<T>()
  return texts.map((text) => {
    const best = buttons
      .filter((b) => b.matched_texts.length === 1 && b.matched_texts[0] === text && !used.has(b))
      .sort((a, b) => a.text.length - b.text.length)[0]
    if (best) used.add(best)
    return best ?? null
  })
}

/**
 * 按「包含请求文字」找界面卡片的按钮（action-buttons 卡的按钮没有 test id；实测模型
 * 常给按钮加 emoji 前缀，精确相等会漏），并记录卡片 DOM 标记。
 * 排除用户消息气泡里的按钮——气泡里的按钮元素会带上整条消息文字，包含请求词时会把
 * 「用户自己输入的话」误判成卡片按钮（2026-12-12 toggles 实测）。
 */
export async function findButtonsByTexts(main: CdpSession, texts: readonly string[]): Promise<CardButtonFacts[]> {
  return evaluate<CardButtonFacts[]>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const inUserBubble = (b) => Boolean(b.closest('[data-testid^="pc-share-message-"]') || b.closest('[class*="group/msg"]'))
    const wanted = ${JSON.stringify(texts)}
    const out = []
    for (const b of document.querySelectorAll('button')) {
      if (inUserBubble(b)) continue
      const t = text(b)
      const matched = wanted.filter((w) => t.includes(w))
      if (matched.length === 0) continue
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
      out.push({ text: t.slice(0, 60), testid: b.getAttribute('data-testid') || '', disabled: Boolean(b.disabled), matched_texts: matched, ancestors })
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
    ${buttonClassifySnippet()}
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

/** turnFailed 的可选上下文：发送前读数（本轮产出 = 现在读数 − 之前读数，M1）。 */
export interface TurnFailureContext {
  /** 这轮真的跑起来过（见到停止按钮）。 */
  sawRunning?: boolean
  /** 发送前的读数；给定时用差值判「本轮有没有产出」，不给定时按累计值判。 */
  before?: Pick<ThreadReading, 'assistantChars' | 'webviews' | 'genuiCards'>
}

/**
 * 轮次失败的软判定（探针事实）：空闲后本轮没有任何新增产出且页面有错误横幅/限流字样
 * → TURN_FAILED（上游限流/服务暂不可用，不算产品失败，不算通过）。
 * 「Service Error: The AI service is temporarily unavailable」是实测的横幅原文；
 * 它会留在上一轮的位置，所以这一轮真的跑过（sawRunning）时必须同时没有产出才判失败。
 * 文本判定优先用本轮容器（lastTurnText），不再从整条会话的固定前窗取。
 */
export function turnFailed(reading: ThreadReading, opts: TurnFailureContext = {}): boolean {
  const tail = ((reading.lastTurnText || '').trim().length > 0 ? reading.lastTurnText : reading.text).slice(-1500)
  const serviceError = /Service Error|服务暂时不可用|temporarily unavailable/i.test(tail)
  const bannerish = reading.banners.length > 0 || /失败|错误|限流|rate.?limit|稍后再试|暂时无法/.test(tail.slice(-1200))
  const newAssistant = opts.before ? reading.assistantChars - opts.before.assistantChars : reading.assistantChars
  const newWebviews = opts.before ? reading.webviews.length - opts.before.webviews.length : reading.webviews.length
  const newCards = opts.before ? reading.genuiCards - opts.before.genuiCards : reading.genuiCards
  const noOutput = newAssistant <= 0 && newWebviews <= 0 && newCards <= 0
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
  // M7：断言真的切到了空会话（输入框在、且一条用户消息都没有）——轮询等 UI 切干净，
  // 超时还看到旧消息就抛错：消息会发进旧会话，本轮证据全部作废。
  const emptySessionExpression = `(() => {
    const composer = document.querySelector(${JSON.stringify(SELECTORS.composer)})
    const bubbles = document.querySelectorAll('[class*="group/msg"]').length
    return Boolean(composer) && bubbles === 0
  })()`
  try {
    await waitFor(main, '空会话（输入框在且无用户消息）', 12_000, emptySessionExpression, 400)
  } catch (error) {
    const reading = await readThread(main)
    throw new CdpError(`新建会话没生效：12 秒后会话里仍有 ${reading.userMessages} 条用户消息（最后一条=${reading.lastTurnUserText.slice(0, 40) || '?'}），消息会发进旧会话（${error instanceof Error ? error.message : String(error)}）`)
  }
  await sleep(800)
  if (((await composerText(main)).trim()).length > 0) {
    throw new CdpError('新建会话没生效：输入框里有残留草稿文字')
  }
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
    const inUserBubble = (b) => Boolean(b.closest('[data-testid^="pc-share-message-"]') || b.closest('[class*="group/msg"]'))
    const scope = ${JSON.stringify(scopedSelector)} ? document.querySelector(${JSON.stringify(scopedSelector)}) : document
    if (!scope) return null
    const re = new RegExp(${JSON.stringify(regexSource)})
    const buttons = Array.from(scope.querySelectorAll('button')).filter((b) => !inUserBubble(b) && re.test(text(b)))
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
  /** 当前态；读不到控件时是 null（未知），不是 OFF。 */
  checked: boolean | null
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
        checked: control ? control.getAttribute('aria-checked') === 'true' || control.getAttribute('data-state') === 'checked' : null,
      }
    })
  })()`)
}

/** 把某一行开关翻到 want 状态（点了之后核对，没到位重试一次）。 */
export async function setToggle(main: CdpSession, labelMatcherSource: string, want: boolean): Promise<{ row: ToggleRowReading | null; flipped: boolean }> {
  // 行匹配只对「标签」（label 第一个子块的文字），与 readToggleRows 的提取一致；
  // 之前用整个 label 的 textContent（标签+描述），描述里出现相近词时会错行。
  const matchRow = `(() => {
    const rows = Array.from(document.querySelectorAll(${JSON.stringify(SELECTORS.settingsRow)}))
    const re = new RegExp(${JSON.stringify(labelMatcherSource)})
    return rows.findIndex((row) => {
      const label = row.querySelector('label')
      const blocks = label ? Array.from(label.children) : []
      const label_text = blocks.length > 0 ? ((blocks[0] && blocks[0].textContent) || '').replace(/\\s+/g, ' ').trim() : ((label && label.textContent) || '').trim()
      return re.test(label_text)
    })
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

/** 回首页（M5：先收起可能开着的设置面；项目页签没有顶栏，先点角落「返回首页」，普通页签用顶栏首页页签）。 */
export async function openHome(main: CdpSession, timeoutMs = 30_000): Promise<void> {
  await closeSettings(main)
  const cornerHome = await evaluate<boolean>(main, `Boolean(document.querySelector('[data-testid="project-home-button"]'))`).catch(() => false)
  if (cornerHome) await clickSelector(main, '[data-testid="project-home-button"]', 15_000).catch(() => undefined)
  else await clickSelector(main, SELECTORS.homeTab, 15_000)
  // 改名后界面的应用分区标题（home-apps-title=「空间应用」）；顺带接受「我的应用」分区。
  await waitFor(main, '首页分区出现', timeoutMs, `Boolean(document.querySelector(${JSON.stringify(SELECTORS.homeAppsTitle)}) || document.querySelector(${JSON.stringify(SELECTORS.homeMyApps)}))`)
  await sleep(800)
}

export interface HomeSectionsReading {
  /** 应用目录分区标题（改名后 = home-apps-title 的「空间应用」）。 */
  directory_title: string
  /** 标题读自哪个 test id（留档：home-directory-title 是页面 h1「首页」，不是分区标题）。 */
  directory_title_source: string
  page_title: string | null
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

/** 读首页分区标题（应用目录标题、我的应用标题/副标题/计数/卡片数）与「画布」出现事实。 */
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
    // 目录标题读应用分区标题 home-apps-title（实测「空间应用」）；它缺席时才退回
    // home-directory-title（那是页面 h1「首页」，旧读数把它误当目录标题）。
    const appsTitle = text(${JSON.stringify(SELECTORS.homeAppsTitle)})
    const directoryTitle = appsTitle ?? text(${JSON.stringify(SELECTORS.homeDirectoryTitle)}) ?? ''
    return {
      directory_title: directoryTitle,
      directory_title_source: appsTitle !== null ? 'home-apps-title' : 'home-directory-title',
      page_title: text(${JSON.stringify(SELECTORS.homeDirectoryTitle)}),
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

/** 探测 127.0.0.1:<port> 是否空闲（连得上=被占用）。 */
function isPortFree(port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' })
    let settled = false
    const done = (free: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(free)
    }
    socket.on('connect', () => done(false))
    socket.on('error', () => done(true))
    socket.setTimeout(timeoutMs, () => done(true))
  })
}

/**
 * 保留实例目录的重启（port 自 restart-preserve.ts 探针）：
 * 先预检 --new-port 空闲（被占用直接失败，不动任何东西——否则可能连去别的实例，
 * 之后的 stop 会退出那个实例）→ CDP menuQuit 干净退出 → 等进程消失 →
 * 同一套隔离环境原地拉起 → 从本次拉起的 stderr 增量里核对 `DevTools listening on
 * ws://127.0.0.1:<newPort>/` 确认归属 → 才更新 session.json 的 pid / debug_port /
 * cdp_ws_url（统一落盘入口，0600）。任何失败都清理自己拉起的进程、不改 session.json。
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
  // ① 端口预检：必须在退出旧进程之前——被占用就什么都不动。
  if (!(await isPortFree(newPort))) {
    throw new LiveAdminError(
      'RESTART_PORT_NOT_FREE',
      `--new-port ${newPort} 已被占用（疑似另一个实例的调试端口）。为避免连错实例，本次重启不做任何动作；换一个空闲端口再试`,
      1,
      '用 lsof -nP -iTCP:<端口> -sTCP:LISTEN 看占用者。',
    )
  }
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
  ensureDir(join(instanceDir, 'run'))
  // 记录本次 spawn 前的文件长度：只在新进程写入的增量里找 DevTools 监听行，确认归属。
  let previousLength = 0
  try { previousLength = statSync(stderrFile).size } catch { previousLength = 0 }
  const fd = openSync(stderrFile, 'a', 0o600)
  const child = spawn(electronBin, [`--remote-debugging-port=${newPort}`, session.marker], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', fd, fd],
    detached: true,
  })
  child.unref()
  try {
    // ② 归属确认：约 200 秒内，本次 spawn 之后的 stderr 增量里必须出现本端口的监听行。
    const devtoolsMarker = `DevTools listening on ws://127.0.0.1:${newPort}/`
    let confirmed = false
    const deadline = Date.now() + 200_000
    while (Date.now() < deadline) {
      let chunk = ''
      try {
        chunk = readFileSync(stderrFile).subarray(previousLength).toString('utf8')
      } catch { /* 还没写出来就继续等 */ }
      if (chunk.includes(devtoolsMarker)) {
        confirmed = true
        break
      }
      // 进程已经退了还没监听行 → 不可能再确认，立刻失败。
      const alive = spawnSync('ps', ['-p', String(child.pid)], { encoding: 'utf8' }).stdout?.includes(String(child.pid)) ?? false
      if (!alive) break
      await sleep(500)
    }
    if (!confirmed) {
      throw new CdpError(`重启：约 200 秒内没在本次拉起进程（pid=${child.pid}）的 stderr 增量里看到「${devtoolsMarker}」，不能确认端口归属，不改 session.json`)
    }
    const ws = await fetchBrowserWsUrl(newPort, 10_000)
    const next: SessionInfo = { ...session, pid: child.pid as number, debug_port: newPort, cdp_ws_url: ws }
    writePrivateJson(sessionFile, next)
    return { ok: true, pid: child.pid as number, debug_port: newPort, cdp_ws_url: ws, old_pid: session.pid }
  } catch (error) {
    // 失败时清理自己拉起的进程（别留一个连不上也停不掉的孤儿）。
    try { process.kill(child.pid as number, 'SIGTERM') } catch { /* 已经退了 */ }
    await sleep(1500)
    try { process.kill(child.pid as number, 'SIGKILL') } catch { /* 已经退了 */ }
    throw error
  } finally {
    // 子进程已持有自己的 fd 副本，父进程这关掉（N8）。
    closeSync(fd)
  }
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
