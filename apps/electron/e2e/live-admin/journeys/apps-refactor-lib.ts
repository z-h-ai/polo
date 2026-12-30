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
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, type Dirent } from 'node:fs'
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
  buildInstanceLedger,
  LiveAdminError,
  processesWithMarker,
  resolveInstanceDir,
  type SessionInfo,
  writeInstanceLedger,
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
 * 判定字面量（与 cases/apps-refactor.json 各 expect 一一对应，漂移由单测钉住）。
 * 只收「判定实际用到」的字面量；deferred 场景的 expect（menu_items、sash_aria、subtitle）
 * 本框架阶段不判，不在这里收。
 */
export const SKILL_SLUG = 'polo-create-app'
export const SKILL_PATH_SUFFIX = 'polo-create-app/SKILL.md'
export const BUNDLED_SOURCE = 'bundled'
export const RENDER_UI_TOOL = 'render_ui'
export const GENERATE_APP_TOOL = 'generate_app'
/** 卡片步的三个按钮（用例 REFORM-27/步骤 card 指定文案；步骤 6 点 buttons[0]）。 */
export const CARD_BUTTON_TEXTS = ['写周报', '整理笔记', '休息一下'] as const
/** APPNAME-01 判定的新文案三按钮（旧构建是「在画布中打开」等，见 LABELS）。 */
export const NEW_UI_LABELS = { open: '在右侧打开', saveDevice: '保存到本机', saveSpace: '保存到空间' } as const
/** APPNAME-04 判定的应用开关新标签（精确相等，不再子串）。 */
export const APP_TOGGLE_NEW_LABEL = '在对话中创建应用'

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
  /** POO-430 Fix-B：目录健康态标记——默认视图 strip 分区 / 展开视图工具栏与
   * 「全部应用」标题。U5 起 loading/失败相位下相位面抑制整个默认视图
   * （home-apps-title 随之缺席），等待目录健康须等这些标记之一。 */
  homeAppsStrip: '[data-testid="home-apps-strip"]',
  homeDirectoryToolbar: '[data-testid="home-directory-toolbar"]',
  homeAllAppsTitle: '[data-testid="home-all-apps-title"]',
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

/**
 * 聊天主窗格（N1，2026-12-12 发版构建实测）：项目会话页的消息滚动区。
 * 页面里 `[data-radix-scroll-area-viewport]` 一共有 3 个——第 0 个是左侧栏会话列表
 * （内含 data-testid=session-row），第 1 个才是聊天消息区（祖先链
 * main-content-panel > … > [data-focus-zone="chat"] > … > viewport），第 2 个在
 * `[data-global-settings-surface]` 里。旧的「取第一个 viewport」把侧栏当成了聊天区
 * （真实后果：card 步 button_details 里唯一的「按钮」是 session-row，thread 文字是侧栏文字）。
 * 一律用这个选择器收口，并且要求恰好 1 个可见匹配（0 或多个 → 读数失败）。
 */
export const CHAT_PANE_SELECTOR = '[data-focus-zone="chat"] [data-radix-scroll-area-viewport]'
/** 侧栏会话行（N1 双保险）：任何按文字找按钮/卡片的逻辑都不得把它的后代算进去。 */
export const SESSION_ROW_SELECTOR = '[data-testid="session-row"]'

/**
 * 生成「聊天主窗格解析 + 侧栏会话行排除」的内联 JS 片段（readThread / readCanvasWordFacts /
 * findButtonsByTexts / findRequestUserInputCard 共用，单测用 happy-dom 直接求值——被测的
 * 就是注入页面的那段代码）：
 * - chatPane()：要求恰好 1 个「可见」的聊天主窗格匹配；0 个或多个 → 抛 CHAT_PANE_UNRESOLVED，
 *   调用方按读数失败处理（read_ok:false / chat_pane_ok:false），绝不在读错窗格的情况下判定；
 * - inSessionRow(el)：N1 双保险——侧栏会话行的后代永不算按钮/卡片候选。
 */
export function chatPaneSnippet(): string {
  return `const CHAT_PANE_SELECTOR = ${JSON.stringify(CHAT_PANE_SELECTOR)}
const SESSION_ROW_SELECTOR = ${JSON.stringify(SESSION_ROW_SELECTOR)}
const chatPane = () => {
  const candidates = Array.from(document.querySelectorAll(CHAT_PANE_SELECTOR))
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
  if (candidates.length !== 1) {
    throw new Error('CHAT_PANE_UNRESOLVED: 期望恰好 1 个可见聊天主窗格（' + CHAT_PANE_SELECTOR + '），实际 ' + candidates.length + ' 个')
  }
  return candidates[0]
}
const inSessionRow = (el) => Boolean(el && el.closest && el.closest(SESSION_ROW_SELECTOR))`
}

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

/**
 * 技能文件的读取判定（M8：在 keyArgs 截断之前用原始输入判，long path 不被 160 字截断吃掉）。
 * isError:true 的持久化工具记录是「读了但失败」，不算读过（先读后建的位置事实不能拿它凑数）。
 */
export function toolIsSkillFileRead(name: string, input: Record<string, unknown> | undefined, opts?: { isError?: unknown }): boolean {
  if (opts && opts.isError === true) return false
  if (!input || typeof input !== 'object') return false
  if (normalizeToolName(name) !== 'read') return false
  const suffix = new RegExp(`${SKILL_PATH_SUFFIX.replace(/[./]/g, '\\$&')}`, 'i')
  for (const value of Object.values(input)) {
    if (typeof value === 'string' && suffix.test(value)) return true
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
        // 技能读取判定用原始输入（截断前），见 toolIsSkillFileRead；isError 的读取不算。
        skillRead: toolIsSkillFileRead(rawName, record.toolInput, { isError: record.isError }),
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
      : normalized === 'read' && new RegExp(`${SKILL_PATH_SUFFIX.replace(/[./]/g, '\\$&')}`, 'i').test(entry.keyArgs)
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
    lists_polo_create_app: unescaped.includes(SKILL_SLUG),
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
      // 信号 3（body_inlined）：JSON 条目数组之后的文字里出现 SKILL.md 的 frontmatter
      // （单独成行的 --- 或 name: 行）——说明正文被直接贴进了块里，而非只给元数据。
      const after = unescaped.slice((jsonMatch.index ?? 0) + jsonMatch[0]!.length)
      if (/(^|\n)\s*---\s*(\n|$)/.test(after) || /(^|\n)\s*name:/.test(after)) facts.inlines_body = true
    }
  }
  if (/(^|\n)\s*#{1,3}\s/.test(unescaped)) facts.inlines_body = true
  return facts
}

// ------------------------------------------------------------------ 纯函数：环境故障信号（E）

/**
 * E：聊天区类型化报错文字（2026-12-12 预发后端 503 实测原文，release/ent/converse/card
 * 的 thread_text_tail 与 toggles 的 reply_tail 都命中的那批）。命中任一即环境故障信号：
 * 模型连接/鉴权是环境问题，不是产品失败——相关步骤记 not_run（env_blocked:true + 证据），
 * 绝不判 failed，也绝不凭这些报错文字判 passed。
 */
export const ENV_ERROR_TEXT_PATTERN = new RegExp([
  'No connection slug available',
  'Token expired, refreshing session',
  'Authentication Failed',
  'Unable to authenticate\\. Your API key may be invalid or expired\\.',
  'Not logged in',
  '显示技术详情',
].join('|'))

/**
 * R5：type:'error' 记录的环境错误码族（鉴权、令牌、限流、服务、网络、计费、provider、
 * proxy/gateway）。命中才算环境信号；invalid_request、sdk_binary_missing、
 * data_policy_error、unknown_error 等不命中——那些按产品证据走，不进环境信号。
 */
export const ENV_ERROR_CODE_FAMILY_PATTERN = /auth|token|credential|api[_-]?key|forbidden|unauthorized|permission|rate|limit|quota|throttl|timeout|network|server|service|billing|credit|payment|provider|upstream|proxy|gateway|unavailable|overloaded|capacity|signin_required|50[023]/i

/** 一条环境故障信号（source 标来源；evidence 已脱敏、截断，可入档）。 */
export interface EnvSignalFinding {
  /** 信号来源：chat_text=聊天区报错文字；session_log=synthetic/API 错误助手记录；diag_log=诊断日志 admin_request_failed。 */
  source: 'chat_text' | 'session_log' | 'diag_log'
  evidence: string
}

const envEvidenceClip = (text: string): string => redactSecrets(text.replace(/\s+/g, ' ').trim()).slice(0, 200)

/**
 * E-1：从一段聊天区文字里找类型化报错文字（纯函数）。
 * 传「本轮容器文字」（lastTurnText）为主；空时调用方可退化为窗格尾窗（同 turnFailed 口径）。
 * 命中 → 返回一条 chat_text 信号，证据带命中文本前后各 40 字。
 */
export function chatTextEnvSignals(text: string): EnvSignalFinding[] {
  const trimmed = (text || '').replace(/\s+/g, ' ')
  const match = ENV_ERROR_TEXT_PATTERN.exec(trimmed)
  if (!match) return []
  const at = match.index
  const context = trimmed.slice(Math.max(0, at - 40), at + match[0].length + 40)
  return [{ source: 'chat_text', evidence: envEvidenceClip(`报错文字「${match[0]}」：…${context}…`) }]
}

/**
 * E-2：会话日志记录里的环境故障（纯函数）。三种记录任一命中（N13 按真实现场形态收口）：
 * - Polo session.jsonl 的类型化错误记录：type === 'error' 带 errorCode（现场：
 *   {type:'error', errorCode:'invalid_api_key', errorTitle:'Authentication Failed'}）；
 * - assistant 记录 message.model === '<synthetic>'（Pi 转录形态）或顶层 isApiErrorMessage ===
 *   true 或 stopReason === 'error'（Pi 转录的 type:'message' + message.{role,model,stopReason}）。
 * opts.userNeedle 给定时只看「用户消息含该特征词的回合」（发消息的步骤用它钉住自己那一轮，
 * 不被同会话早前回合的旧错误污染）；整个文件里一条用户记录都没有（形态未知）时不做回合归属，
 * 全部纳入。
 */
export function envSignalsFromSessionRecords(
  records: ReadonlyArray<SessionRecord>,
  opts?: { userNeedle?: string },
): EnvSignalFinding[] {
  const buckets = bucketTurnRecords(records)
  const needle = opts?.userNeedle
  const sawAnyUser = buckets.some((bucket) => bucket.userText.length > 0)
  const scoped = needle && sawAnyUser
    ? buckets.filter((bucket) => bucket.userText.includes(needle))
    : buckets
  const findings: EnvSignalFinding[] = []
  for (const bucket of scoped) {
    for (const record of bucket.records) {
      const type = recordTypeOf(record)
      // N13：Polo 的类型化错误记录（type:'error' 带 errorCode；紧跟在本回合用户消息之后）。
      // R5：只有环境错误码族（鉴权/令牌/限流/服务/网络/计费/provider/proxy）才算环境信号；
      // invalid_request、sdk_binary_missing、data_policy_error、unknown_error 等按产品证据走。
      // 缺 errorCode 的类型化错误记录保守收（宁滥勿漏）。
      if (type === 'error') {
        const errorCode = typeof record.errorCode === 'string' ? record.errorCode : ''
        if (errorCode.length > 0 && !ENV_ERROR_CODE_FAMILY_PATTERN.test(errorCode)) continue
        const errorTitle = typeof record.errorTitle === 'string' ? record.errorTitle
          : typeof record.content === 'string' ? record.content : ''
        findings.push({
          source: 'session_log',
          evidence: envEvidenceClip(`type:error 记录 errorCode=${errorCode || '?'}${errorTitle ? `：「${errorTitle.slice(0, 60)}」` : ''}（用户消息头：${bucket.userText.slice(0, 24) || '?'}）`),
        })
        continue
      }
      if (!recordIsAssistantish(record)) continue
      const model = assistantModelOf(record)
      const stopReason = assistantStopReasonOf(record)
      const synthetic = model === '<synthetic>'
      const apiError = record.isApiErrorMessage === true
      const stopError = stopReason === 'error'
      if (!synthetic && !apiError && !stopError) continue
      // 错误详情：Polo 形态在顶层 error，Pi 转录形态在 message.error（N13 现场形态）。
      const messageError = messageOf(record)?.error
      const errorField = typeof record.error === 'string' ? record.error
        : typeof messageError === 'string' ? messageError : undefined
      findings.push({
        source: 'session_log',
        evidence: envEvidenceClip(
          `assistant 记录${model ? ` model=${model}` : ''}${apiError ? ' isApiErrorMessage=true' : ''}${stopError ? ` stopReason=${stopReason}` : ''}${errorField ? ` error=${errorField}` : ''}（用户消息头：${bucket.userText.slice(0, 24) || '?'}）`,
        ),
      })
    }
  }
  return findings.slice(0, 12)
}

/**
 * E：某回合是否有「真实的助手回答」（纯函数，N14 严格化）：该回合至少一条
 * 非 synthetic、非 API 错误、isIntermediate !== true、content 非空、stopReason !== 'error'
 * 的助手记录（Polo session.jsonl 与 Pi 转录两种形态都认，见 recordIsRealAssistantReply）。
 * 找不到该回合/日志时返回 null（未知，不得据此判 passed）。
 * 回合归属口径与 envSignalsFromSessionRecords 相同（userNeedle + 无用户记录时不归属）。
 */
export function turnHasRealAssistantReply(records: ReadonlyArray<SessionRecord>, userNeedle: string): boolean | null {
  const buckets = bucketTurnRecords(records)
  const sawAnyUser = buckets.some((bucket) => bucket.userText.length > 0)
  const scoped = sawAnyUser ? buckets.filter((bucket) => bucket.userText.includes(userNeedle)) : buckets
  if (scoped.length === 0) return null
  for (const bucket of scoped) {
    for (const record of bucket.records) {
      if (recordIsRealAssistantReply(record)) return true
    }
  }
  return false
}

/**
 * 统一口径（复审 R1 收口）：「环境受阻」= 本回合没有真实的助手回答，且命中任一环境信号。
 * 会话日志口径（turnHasRealAssistantReply）优先：明确 false（本回合只有错误记录）→ 直接受阻，
 * 聊天区文字不得翻案——「不含报错文案」只排除白名单 6 条，Service Error / 限流等长篇报错
 * 不在其中，拿它豁免会把服务错误回合判成健康（旧缺陷：76 字 Service Error 豁免了日志 false）。
 * 聊天区口径（本回合新增正文 ≥ 20 字且不含报错样文案）只在日志读不到/归属不到（null）时兜底。
 * 命中信号但日志确认有真实回答 → 不算环境受阻，照常判定：「Token expired, refreshing
 * session…」可能出现在刷新成功后的健康回合里；被客户端容错的接口 500（artifact-policies
 * 等）也会出现在健康回合里——都不许把健康回合拦成受阻。
 */
export interface EnvBlockedDecisionInput {
  /** 汇总到的环境信号（①聊天区报错文案 ②会话日志错误记录 ③diag.log）。 */
  signals: ReadonlyArray<EnvSignalFinding>
  /** 会话日志口径的真实回答（turnHasRealAssistantReply 的结果；null=日志不可用/没找到回合）。 */
  realReply: boolean | null
  /** 聊天区口径：本回合新增助手正文字数（lastTurnText，窗格解析失败时为 0）。 */
  chatReplyChars: number
  /** 聊天区文字是否带报错样文案（chatTextLooksLikeError：白名单 + 服务错误 + 横幅字样）。 */
  chatTextHasErrorSignal: boolean
}

export function envBlockedDecision(input: EnvBlockedDecisionInput): boolean {
  if (input.signals.length === 0) return false
  // 日志口径明确 false（本回合只有错误记录）→ 直接受阻，聊天区文字不翻案（R1）。
  if (input.realReply === false) return true
  if (input.realReply === true) return false
  // realReply === null（日志不可用/归属不到）：聊天区口径兜底。
  return !(input.chatReplyChars >= 20 && !input.chatTextHasErrorSignal)
}

/** 按用户消息边界把记录分桶（与 groupTurns 同边界），收集每桶内的记录（助手话/错误记录）。 */
function bucketTurnRecords(records: ReadonlyArray<SessionRecord>): Array<{ userText: string; records: SessionRecord[] }> {
  const buckets: Array<{ userText: string; records: SessionRecord[] }> = []
  let current: { userText: string; records: SessionRecord[] } | null = null
  for (const record of records) {
    if (isUserRecord(record) && !isToolRecord(record)) {
      current = { userText: typeof record.content === 'string' ? record.content : '', records: [] }
      buckets.push(current)
      continue
    }
    if (!current) { current = { userText: '', records: [] }; buckets.push(current) }
    current.records.push(record)
  }
  return buckets
}

/**
 * R3：按时间窗（毫秒 timestamp ≥ afterMs）过滤会话记录——特征词会串回合时（card-click
 * 的按钮提示词是卡片请求原文的子串），用「本回合开始之后落盘的记录」归属；没有 timestamp
 * 的记录保留（宁滥勿漏：这些记录多数来自不落 timestamp 的旧转录形态）。
 */
export function recordsWithinWindow(records: ReadonlyArray<SessionRecord>, afterMs: number): SessionRecord[] {
  return records.filter((record) => typeof record.timestamp !== 'number' || record.timestamp >= afterMs)
}

/** 记录类型（Polo 用 type，兼容 role）。 */
const recordTypeOf = (record: SessionRecord): string =>
  typeof record.type === 'string' ? record.type : typeof record.role === 'string' ? record.role : ''

/** Pi 转录的嵌套 message 对象（type:'message' 记录里）。 */
const messageOf = (record: SessionRecord): Record<string, unknown> | null => {
  const message = record.message
  return message && typeof message === 'object' ? (message as Record<string, unknown>) : null
}

/**
 * 会话记录里的「助手话」识别（两种形态，N13 现场实测）：
 * - Polo session.jsonl：type/role = 'assistant'（正文在顶层 content）；
 * - Pi 转录：type = 'message' 且 message.role = 'assistant'（message.model/stopReason/content）。
 */
const recordIsAssistantish = (record: SessionRecord): boolean => {
  const type = recordTypeOf(record)
  const message = messageOf(record)
  return type === 'assistant' || (type === 'message' && message?.role === 'assistant')
}

const assistantModelOf = (record: SessionRecord): string | undefined => {
  const model = messageOf(record)?.model
  return typeof model === 'string' ? model : undefined
}

const assistantStopReasonOf = (record: SessionRecord): string | undefined => {
  const message = messageOf(record)
  const stopReason = message ? message.stopReason : record.stopReason
  return typeof stopReason === 'string' ? stopReason : undefined
}

/** 助手正文（顶层 content 或 message.content；字符串或块数组）。 */
const assistantContentOf = (record: SessionRecord): string | unknown[] | undefined => {
  const message = messageOf(record)
  const raw = record.content !== undefined ? record.content : message?.content
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) return raw
  return undefined
}

/**
 * N14/R2：真实助手回答记录——非 synthetic、非 API 错误、非中间态（isIntermediate !== true）、
 * content 非空、stopReason 不是 error/toolUse/aborted。占位记录（中间话、空 content、错误
 * 停止、纯工具/思考轮）都不算：Pi 转录的块数组必须有至少一个非空 type:'text' 块——只有
 * toolCall/thinking 块的记录是工具轮或思考轮，不是对用户的回答。
 */
const recordIsRealAssistantReply = (record: SessionRecord): boolean => {
  if (!recordIsAssistantish(record)) return false
  if (assistantModelOf(record) === '<synthetic>') return false
  if (record.isApiErrorMessage === true) return false
  const stopReason = assistantStopReasonOf(record)
  if (stopReason === 'error' || stopReason === 'toolUse' || stopReason === 'aborted') return false
  if (record.isIntermediate === true) return false
  const content = assistantContentOf(record)
  if (content === undefined) return false
  if (typeof content === 'string') return content.trim().length > 0
  return content.some((block) => {
    if (!block || typeof block !== 'object') return false
    const typed = block as Record<string, unknown>
    return typed.type === 'text' && typeof typed.text === 'string' && typed.text.trim().length > 0
  })
}

/** E-3 的一行诊断日志解析结果。 */
export interface DiagFailureRow {
  ts: string | null
  pathTemplate: string
  status: number | null
  errorCode: string
}

/** E-3：会话/服务类错误码（大小写不敏感比较；status ≥ 500 时不看错误码也命中）。 */
export const ENV_DIAG_ERROR_CODES = new Set([
  'TOKEN_REVOKED', 'UNAUTHORIZED', 'FORBIDDEN', 'TIMEOUT', 'NETWORK_ERROR', 'SERVER_ERROR',
])
/** N18：会话/服务类错误码模式——pskill/prj/pprompt signin_required 等都以 signin_required 收尾。 */
export const ENV_DIAG_ERROR_CODE_PATTERN = /signin_required|TOKEN_REVOKED|UNAUTHORIZED|FORBIDDEN|TIMEOUT|NETWORK_ERROR|SERVER_ERROR/i
/**
 * N18：会话鉴权类错误码（pskill_/prj_/pprompt_ signin_required——项目资源的登录态核对失败）。
 * 现场实测（实例 981 diag.log）：它们出现在 /api/projects/:id/prompts、/api/client/organizations/
 * …/members 等不属模型/鉴权路径的资源上——出现即说明本实例登录态坏了，不受路径门限制。
 */
export const ENV_DIAG_SESSION_AUTH_CODE_PATTERN = /(?:^|_)signin_required$/i
/**
 * E-3：模型/鉴权/会话运行时类路径（N10：artifact-policies、my-apps 等「被客户端容错的管理
 * 读取」不在其中——它们在当前预发长期 500，单独出现不得拦下有真实回答的健康回合；
 * pskill_signin_required 的真实路径是 /api/projects/:id/skills，N18）。
 */
export const ENV_DIAG_PATH_PATTERN = /llm-connection|\/api\/auth[/.]|\/api\/models?([/.]|$)|\/api\/me([/?]|$)|billing|control-plane|\/api\/projects\/[^/]+\/skills/i

/**
 * E-3：解析诊断日志（<instance_dir>/config/logs/diag.log）里的 admin_request_failed 行
 * （纯函数，按行 JSON 解析；字段 ts/pathTemplate/status/errorCode）。opts.afterMs 给定时
 * 只收 ts 晚于该时刻的行（只看步骤期间新增的失败）；无 ts 的行在给了 afterMs 时不收。
 * 命中条件：路径属模型/鉴权/管理服务类（或错误码是 signin_required 会话鉴权族，N18），
 * 且 status ≥ 500 或错误码属会话/服务类。
 */
export function envSignalsFromDiagLog(text: string, opts?: { afterMs?: number }): EnvSignalFinding[] {
  const findings: EnvSignalFinding[] = []
  for (const line of (text || '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || !trimmed.includes('admin_request_failed')) continue
    let row: Record<string, unknown> | null = null
    try { row = JSON.parse(trimmed) as Record<string, unknown> } catch { row = null }
    if (!row) continue
    const event = typeof row.event === 'string' ? row.event : typeof row.type === 'string' ? row.type : ''
    if (event !== 'admin_request_failed' && !trimmed.includes('"admin_request_failed"') && !trimmed.includes("'admin_request_failed'")) continue
    const ts = typeof row.ts === 'string' ? row.ts : null
    const pathTemplate = typeof row.pathTemplate === 'string' ? row.pathTemplate : ''
    const statusRaw = row.status
    const status = typeof statusRaw === 'number' ? statusRaw : typeof statusRaw === 'string' && /^\d+$/.test(statusRaw) ? Number(statusRaw) : null
    const errorCode = typeof row.errorCode === 'string' ? row.errorCode : ''
    if (opts?.afterMs !== undefined) {
      if (ts === null) continue
      const at = Date.parse(ts)
      if (Number.isNaN(at) || at < opts.afterMs) continue
    }
    const serviceCode = errorCode.length > 0
      && (ENV_DIAG_ERROR_CODES.has(errorCode.toUpperCase()) || ENV_DIAG_ERROR_CODE_PATTERN.test(errorCode))
    if (!(status !== null && status >= 500) && !serviceCode) continue
    // N18：路径门限制只约束「非鉴权类」失败；signin_required 族（会话登录态坏了）在哪条
    // 资源路径上出现都算环境信号。被客户端容错的管理读取（artifact-policies / my-apps，
    // N10）不在路径集合里，它们的 500 单独出现不构成信号。
    if (!ENV_DIAG_PATH_PATTERN.test(pathTemplate) && !ENV_DIAG_SESSION_AUTH_CODE_PATTERN.test(errorCode)) continue
    findings.push({
      source: 'diag_log',
      evidence: envEvidenceClip(`admin_request_failed path=${pathTemplate} status=${status ?? '?'} errorCode=${errorCode || '?'} ts=${ts ?? '?'}`),
    })
  }
  return findings.slice(0, 12)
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
/**
 * N1：聊天主窗格没解析出唯一可见匹配（0 个或多个）时的读数失败码——按环境/证据缺失类处理，
 * 相关判定记 not_run，绝不在读错窗格的情况下判 passed/failed。
 */
export const CHAT_PANE_READ_FAILED = 'CHAT_PANE_READ_FAILED'
/** E：步骤命中环境故障信号（模型/鉴权/管理服务故障）时的错误码。 */
export const ENV_BLOCKED_CODE = 'ENV_BLOCKED'
/** E：conclude 里环境受阻场景的统一原因码。 */
export const ENVIRONMENT_BLOCKED_REASON = 'ENVIRONMENT_BLOCKED'
/**
 * N16：旅程落盘结果的 schema 版本。schema_version !== 2 的结果由旧版旅程产生——conclude
 * 直接按 not_run 拒绝并写明「证据由旧版旅程产生，需重跑」（旧版结果没有环境信号扫描、
 * 真实回答确认与聊天主窗格收口，重判会得出不可信的 failed/passed）。
 */
export const STEP_SCHEMA_VERSION = 2
/** 轮次失败的「服务错误」文案表（turnFailed 与 CLI 的 service_error 字段共用一份，N20 对齐）。 */
export const SERVICE_ERROR_PATTERN = /Service Error|服务暂时不可用|temporarily unavailable/i
/** 轮次失败判定的横幅字样（turnFailed 用；R1 让聊天区报错判定共享同一张表）。 */
export const TURN_BANNER_PATTERN = /失败|错误|限流|rate.?limit|稍后再试|暂时无法/i

/**
 * R1：聊天区文字是否带「报错样」文案——ENV_ERROR_TEXT_PATTERN 白名单之外，再收服务错误
 * 文案（SERVICE_ERROR_PATTERN）与横幅字样（TURN_BANNER_PATTERN）。envBlockedDecision 的
 * chatTextHasErrorSignal 一律从这里算：长篇非白名单报错（如 76 字 Service Error）不得把
 * 没有真实回答的回合豁免成健康。
 */
export function chatTextLooksLikeError(text: string): boolean {
  const trimmed = (text || '').replace(/\s+/g, ' ')
  if (trimmed.length === 0) return false
  return ENV_ERROR_TEXT_PATTERN.test(trimmed) || SERVICE_ERROR_PATTERN.test(trimmed) || TURN_BANNER_PATTERN.test(trimmed)
}

/**
 * 环境类错误码全集（判定用）：TURN_ENV_CODES 之外再收 CHAT_PANE_READ_FAILED（N1 读数失败）
 * 与 ENV_BLOCKED（E 环境故障信号）——它们都不是产品失败，也都不算通过。
 */
export const STEP_ENV_CODES = new Set([...TURN_ENV_CODES, CHAT_PANE_READ_FAILED, ENV_BLOCKED_CODE])

/**
 * 步骤结果的环境受阻判定（纯函数）：环境类错误码或显式 env_blocked 标记任一命中即算。
 * 命中 → 相关场景记 not_run（附 env_blocked / reason=ENVIRONMENT_BLOCKED），不得记 failed。
 */
export function isEnvBlockedStep(
  step: { code?: string | null; env_blocked?: boolean } | null | undefined,
): boolean {
  if (!step) return false
  if (step.env_blocked === true) return true
  return STEP_ENV_CODES.has(String(step.code))
}

/**
 * 在解析出的轮次列表里按用户消息特征词找轮次，返回归一工具名序列；没匹配到返回 null。
 * 接受两种形状：groupTurns 的 TurnSummary（userText/tools[{name}]）与 evidence 落盘的
 * per_turn_tools 条目投影（user_head/tools[{name}]）——调用方把字段映射成 userText 即可。
 * 工具名核对（APPSKILL-04 / APPSKILL-09）只用归一名（normalizeToolName 已去掉 mcp__ 前缀）。
 */
export function findTurnToolsByUserText(
  turns: ReadonlyArray<{ userText: string; tools: ReadonlyArray<{ name: string }> }>,
  needles: readonly string[],
): string[] | null {
  const turn = turns.find((candidate) => needles.every((needle) => candidate.userText.includes(needle)))
  return turn ? turn.tools.map((tool) => tool.name) : null
}

/** APPSKILL-04 工具名核对用的轮次特征词（converse 各步提示词的稳定片段）。 */
export const APPSKILL04_TURN_NEEDLES = {
  card: ['界面卡片', '写周报'],
  app1: ['加法计算器'],
  app2: ['换算器'],
} as const

/** APPSKILL-09 判定用的软条款文案与每轮工具核对的特征词。 */
export const APPSKILL09_SOFT_CLAUSE = '关掉开关后回复不提该功能'
export const APPSKILL09_TURN_NEEDLES = {
  inline: ['喝水', '散步', '伸展'],
  app: ['乘法计算器'],
} as const

/** conclude 读取的阶段结果包（各子命令落盘 result.json 的只读投影）。 */
export interface ConcludeInputs {
  converse?: {
    label_match?: { app1: Record<string, string | null> }
    /** app1 步的轮次结果（区分「没跑成」与「跑成了但按钮不对」）。 */
    app1_turn?: { passed: boolean; code?: string | null; env_blocked?: boolean; env_evidence?: string[]; real_assistant_reply?: boolean | null; thread_text_tail?: string; chat_pane_ok?: boolean }
    /** app1 步的对话页「画布」读数（APPNAME-01 的第三处「无画布」要件）。 */
    chat_canvas?: { read_ok?: boolean; text_has_canvas?: boolean | null; matches?: string[]; read_error?: string }
    /** E/N17：converse summary 的熔断记录（被熔断步骤的环境受阻原因从这里继承）。 */
    aborted?: { reason?: unknown } | null
    named_skill?: { passed: boolean; named_message_seen?: boolean; first_turn_tools?: string[]; ran?: boolean; code?: string | null; env_blocked?: boolean; env_evidence?: string[]; real_assistant_reply?: boolean | null; thread_text_tail?: string }
    /**
     * E：步骤级环境受阻事实（converse 各步落盘时带 env_blocked + env_evidence；
     * conclude 据此把场景记 not_run/ENVIRONMENT_BLOCKED，不判产品失败）。
     * N16：real_assistant_reply（统一口径的真实回答）与 thread_text_tail（N16 兜底扫描）。
     */
    card?: { passed: boolean; buttons: string[]; testids: string[]; ran?: boolean; code?: string | null; env_blocked?: boolean; env_evidence?: string[]; real_assistant_reply?: boolean | null; thread_text_tail?: string }
    apps?: { app1: { appId: string | null; passed: boolean; ran?: boolean; code?: string | null; env_blocked?: boolean; env_evidence?: string[]; real_assistant_reply?: boolean | null; thread_text_tail?: string }; app2: { appId: string | null; passed: boolean; distinct: boolean; ran?: boolean; code?: string | null; env_blocked?: boolean; env_evidence?: string[]; real_assistant_reply?: boolean | null; thread_text_tail?: string } }
    big_table?: { passed: boolean; datatable_blocks: number; datatable_blocks_total?: number; new_apps: number | string[]; generate_app_called: boolean | null; ran?: boolean; code?: string | null; env_blocked?: boolean; env_evidence?: string[]; real_assistant_reply?: boolean | null; thread_text_tail?: string }
    card_click?: { passed: boolean; auto_send?: boolean; last_user_head_matches?: boolean; turn_completed?: boolean; composer_after_click?: string; ran?: boolean; code?: string | null; button?: string | null; env_blocked?: boolean; env_evidence?: string[]; real_assistant_reply?: boolean | null; chat_pane_ok?: boolean }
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
      /** 回答摘录（≤600 字，conclusion 里带给读者；APPSKILL-06 是软判定）。 */
      answer_excerpt?: string
      code?: string | null
      env_blocked?: boolean
      env_evidence?: string[]
      real_assistant_reply?: boolean | null
    }
  }
  evidence?: {
    status: string
    skill_discovery?: { lists_polo_create_app: boolean; listed_source: string | null; listed_read_path: string | null; inlines_body: boolean; block_found: boolean }
    skill_read?: { first_generate_app_position: number | null; first_polo_create_app_read_position: number | null }
    named_skill_first_turn?: { tools: string[]; skill_read_first: boolean; log_found?: boolean; turn_count?: number }
    /** 每轮工具序列（cmdEvidence 落盘的 per_turn_tools：名字已归一）。 */
    per_turn_tools?: Array<{ index: number; user_head: string; tools: Array<{ name: string }> }>
    /** 大表轮的工具序列事实（cmdEvidence 的 big_table_turn）。 */
    big_table_turn?: { turn_index: number; tools: string[]; generate_app_called: boolean; render_ui_called: boolean } | null
  }
  toggles?: {
    status?: string
    toggle_labels?: { inline: string | null; app: string | null }
    inline_off?: { passed: boolean; card_rendered: boolean; turn_failed?: boolean; saw_running?: boolean; new_reply_chars?: number; reply_mentions_missing_tool?: boolean | null; turn_tools?: string[] | null; turn_tools_note?: string; fallback_form?: string | null; tool_called_while_disabled?: boolean; code?: string | null; env_blocked?: boolean; env_evidence?: string[]; real_assistant_reply?: boolean | null; chat_pane_ok?: boolean; buttons_read_ok?: boolean; reply_tail?: string }
    app_off?: { passed: boolean; app_card_appeared: boolean; turn_failed?: boolean; saw_running?: boolean; new_reply_chars?: number; reply_mentions_app?: boolean | null; reply_mentions_missing_tool?: boolean | null; turn_tools?: string[] | null; turn_tools_note?: string; fallback_form?: string | null; tool_called_while_disabled?: boolean; code?: string | null; env_blocked?: boolean; env_evidence?: string[]; real_assistant_reply?: boolean | null; chat_pane_ok?: boolean; buttons_read_ok?: boolean; reply_tail?: string }
    restored?: { inline?: { checked_after?: boolean | null } | null; app?: { checked_after?: boolean | null } | null }
  }
  home_scan?: {
    canvas_mentions?: { home?: boolean; settings_tools?: boolean | null; read_error?: boolean }
    sections?: Record<string, unknown>
  }
  /**
   * N16：由旧版旅程产生（schema_version !== STEP_SCHEMA_VERSION）的阶段名单——
   * 相关 phase 的场景一律 not_run（写明需重跑），不用旧证据判 passed/failed。
   */
  legacy_stages?: string[]
}

export interface ScenarioConclusion {
  scenario_id: string
  status: ConclusionStatus
  phase: ScenarioPhase
  observed: string
  evidence: string[]
  /**
   * 软标记（不参与 passed/failed）：
   * - APPSKILL-06 是关键字软判定 → `soft: true`，并把回答摘录放进 answer_excerpt 供人复核；
   * - APPSKILL-09 的「回复不提该功能」不是通过要件 → `soft: [{ text, met }]` 单列条款；
   *   N5：事实未知（null/缺字段）时 met 为 null 且 unknown:true，不冒充 met:false。
   */
  soft?: boolean | Array<{ text: string; met: boolean | null; unknown?: boolean }>
  /** APPSKILL-06 的回答摘录（≤600 字），供读者核对软判定。 */
  answer_excerpt?: string
  /** E：not_run 的原因码（环境受阻时为 ENVIRONMENT_BLOCKED）。 */
  reason?: string
  /** E：该场景因环境受阻记 not_run（模型/鉴权/管理服务故障，不是产品失败也不是通过）。 */
  env_blocked?: boolean
  /** E：命中的环境故障信号（脱敏、截断）。 */
  env_evidence?: string[]
}

/**
 * E：环境受阻场景的统一 not_run 结论（纯函数）。原因码 ENVIRONMENT_BLOCKED、env_blocked:true、
 * 命中的信号（脱敏截断）一并入档——这类场景绝不是产品失败，也绝不是通过。
 * N22：证据里出现 TOKEN_REVOKED 时注明「登录态被吊销（同账号在别的实例登录会让本实例的
 * 刷新令牌失效）」，与上游服务故障区分开。
 */
function envBlockedConclusion(
  base: ScenarioConclusion,
  why: string,
  evidence: string[],
  envEvidence?: string[],
): ScenarioConclusion {
  const joinedEvidence = (envEvidence ?? []).join(' ')
  const tokenRevokedNote = joinedEvidence.includes('TOKEN_REVOKED')
    ? '；注意：TOKEN_REVOKED 表示登录态被吊销（同一账号在别的实例登录会让本实例的刷新令牌失效），属验收操作造成，不是环境故障也不是产品失败'
    : ''
  return {
    ...base,
    status: 'not_run',
    env_blocked: true,
    reason: ENVIRONMENT_BLOCKED_REASON,
    observed: `${why}——环境受阻（${ENVIRONMENT_BLOCKED_REASON}），不是产品失败，也不是通过${tokenRevokedNote}`,
    evidence,
    ...(envEvidence && envEvidence.length > 0 ? { env_evidence: envEvidence.slice(0, 12) } : {}),
  }
}

/** 步骤的 env_evidence 投影（读外部 JSON 的防御式收口）。 */
const envEvidenceOf = (step: { env_evidence?: string[] } | null | undefined): string[] =>
  Array.isArray(step?.env_evidence) ? (step!.env_evidence as string[]).filter((s) => typeof s === 'string') : []

/**
 * N16 兜底：未通过的步骤（没有环境受阻标记、也没有真实回答确认）里扫类型化报错文案——
 * 旧版结果没跑过环境信号扫描时，报错文字至少把「产品失败」拦回 not_run（绝不判 failed）。
 * real_assistant_reply === true 的结果不兜底（健康回合里可能有刷新提示等残留文案）。
 * R6：schema_version === 2 的新版结果不兜底——它们已经跑过环境信号扫描（报错回合 CLI 会
 * 直接落 ENV_BLOCKED），而且 thread_text_tail 是整条会话尾窗，会拿早前回合的报错文字把
 * 真产品失败拦成 not_run。兜底只服务旧版（无 schema_version 或非 2）的步骤结果。
 */
function envTextFallbackFindings(
  step: { passed?: boolean; code?: string | null; env_blocked?: boolean; real_assistant_reply?: boolean | null; schema_version?: unknown } | null | undefined,
  texts: ReadonlyArray<unknown>,
): EnvSignalFinding[] {
  if (!step || step.passed !== false || isEnvBlockedStep(step) || step.real_assistant_reply === true) return []
  if (step.schema_version === STEP_SCHEMA_VERSION) return []
  for (const text of texts) {
    if (typeof text === 'string' && ENV_ERROR_TEXT_PATTERN.test(text)) return chatTextEnvSignals(text)
  }
  return []
}

/** N17：converse 是否因环境受阻熔断（summary.aborted.reason 的口径；R7 把 TURN_TIMEOUT 也算环境类）。 */
function abortedEnvironmentally(converse: { aborted?: { reason?: unknown } | null } | null | undefined): string | null {
  const reason = typeof converse?.aborted?.reason === 'string' ? converse.aborted.reason : ''
  return /ENV_BLOCKED|环境受阻|CHAT_PANE_READ_FAILED|TURN_TIMEOUT/.test(reason) ? reason : null
}

/**
 * N5：APPSKILL-09 软条款（「关掉开关后回复不提该功能」）的 met 事实。
 * 三个输入（inline 回复是否提缺失工具、app 回复是否提缺失工具、app 回复是否提该功能）：
 * - 任一明确为 true（回复确实提了）→ met:false（条款被违反，是明确事实）；
 * - 任一未知（null/缺字段）→ met:null + unknown:true——未知不能冒充 met:false；
 * - 全部明确为 false → met:true（回复没提）。
 */
function softClauseOf(
  inline: NonNullable<ConcludeInputs['toggles']>['inline_off'],
  app: NonNullable<ConcludeInputs['toggles']>['app_off'],
): Array<{ text: string; met: boolean | null; unknown?: boolean }> {
  const values = [inline?.reply_mentions_missing_tool, app?.reply_mentions_missing_tool, app?.reply_mentions_app]
  const mentioned = values.some((value) => value === true)
  const unknown = values.some((value) => value !== true && value !== false)
  const met = mentioned ? false : unknown ? null : true
  return [{ text: APPSKILL09_SOFT_CLAUSE, met, ...(met === null ? { unknown: true } : {}) }]
}

/**
 * conclude 的单场景判定（纯函数，单测覆盖）。总原则：只有正向证据才给 passed；
 * 没跑、环境失败、证据缺失或过期 → not_run；有证据表明行为不对 → failed；
 * 有证据表明本构建不含该功能 → not_applicable_on_this_build。
 * - 覆盖表里 phase 为 none（集成后才有）→ not_run；
 * - evidence 类：status 必须是 ok 才按事实判（N/A 只在「发现块找到了但没列出这个技能」时给；
 *   日志找不到/解析错/没传 --session2/日志在但 0 轮（N4）→ not_run）；
 * - converse/toggles 类（N2 的固定次序）：先看「已跑且失败且非环境受阻」→ failed（不能被
 *   熔断/阶段错误的 not_run 掩盖）；再看环境受阻（TURN_TIMEOUT/TURN_FAILED、E 的环境故障
 *   信号 env_blocked、N1 的聊天主窗格读数失败）→ not_run（env_blocked:true + reason=
 *   ENVIRONMENT_BLOCKED，不是产品失败也不是通过）；最后才是缺证据 → not_run；
 * - E：探测回合必须有真实的（非 synthetic）助手回答才算数——报错文字不算回答，
 *   未知（null/缺字段）也不得判 passed；N8：saw_running=false 的轮次结论不得 passed；
 *   N5：软条款未知记 met:null + unknown:true，不冒充 met:false。
 */
export function judgeScenario(scenarioId: string, inputs: ConcludeInputs): ScenarioConclusion {
  const coverage = SCENARIO_COVERAGE[scenarioId] ?? { phase: 'none' as const, deferred_to_integration: true }
  const base: ScenarioConclusion = { scenario_id: scenarioId, status: 'not_run', phase: coverage.phase, observed: '', evidence: [] }
  if (coverage.phase === 'none') {
    return { ...base, observed: '属于集成后候选构建的面（右栏页签/重启恢复/首页保存/打包/升级），本框架阶段不覆盖' }
  }
  // N16：旧版旅程（schema_version !== STEP_SCHEMA_VERSION）产生的阶段证据直接按 not_run
  // 拒绝——旧版没有环境信号扫描、真实回答确认与聊天主窗格收口，重判会得出不可信的结论。
  const legacyStages = Array.isArray(inputs.legacy_stages) ? inputs.legacy_stages : []
  const legacyStageFile = coverage.phase === 'converse' ? 'converse/summary.json'
    : coverage.phase === 'evidence' ? 'evidence/result.json'
      : coverage.phase === 'toggles' ? 'toggles/result.json' : null
  if (legacyStageFile !== null && legacyStages.includes(legacyStageFile.split('/')[0])) {
    return { ...base, observed: `${coverage.phase} 阶段的证据由旧版旅程产生（schema_version !== ${STEP_SCHEMA_VERSION}），按 not_run 处理，需用当前旅程重跑该阶段`, evidence: [legacyStageFile] }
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
      // read_path_suffix 必须以 polo-create-app/SKILL.md 结尾（用例 REFORM-24 的字面量）。
      const readPathOk = typeof discovery.listed_read_path === 'string'
        && discovery.listed_read_path.endsWith(SKILL_PATH_SUFFIX)
      const passed = Boolean(discovery.lists_polo_create_app && discovery.listed_source === BUNDLED_SOURCE
        && readPathOk && !discovery.inlines_body)
      return {
        ...base,
        status: passed ? 'passed' : 'failed',
        observed: `发现块${discovery.block_found ? '存在' : '缺失'}，polo-create-app${discovery.lists_polo_create_app ? `已列出（source=${discovery.listed_source ?? '?'}，readPath=${discovery.listed_read_path ?? '无'}${readPathOk ? '' : '，不以 ' + SKILL_PATH_SUFFIX + ' 结尾'}）` : '未列出'}，内联正文=${discovery.inlines_body}`,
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
      // N4：会话日志存在但 0 轮（点名消息没发出去/没跑成）——证据缺失，按 not_run 记，
      // 不能拿「0 轮 → 首轮无工具」冒充 failed 或 passed。
      if (named.turn_count === 0) {
        return { ...base, observed: '点名技能会话的日志存在但 0 轮（session_log_empty），证据缺失，按 not_run 处理', evidence: [evidencePath] }
      }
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
      // N2：先看「已跑且失败且非环境受阻」→ failed（不能被后面熔断步的 not_run 掩盖），
      // 再看环境受阻 → not_run，最后才是缺证据 → not_run。
      // 「已跑且失败」的口径（每步与下方 facts 一致）：
      const newAppsCountOf = (entry: NonNullable<ConcludeInputs['converse']>['big_table']): number =>
        Array.isArray(entry?.new_apps) ? (entry!.new_apps as string[]).length : Number(entry?.new_apps ?? 0)
      const ranFailed = [
        { name: '卡片步', step: card, failed: Boolean(card) && card!.ran !== false && card!.passed !== true },
        { name: 'app1', step: apps?.app1, failed: Boolean(apps?.app1) && apps!.app1!.ran !== false && !apps!.app1!.appId },
        { name: 'app2', step: apps?.app2, failed: Boolean(apps?.app2) && apps!.app2!.ran !== false && (!apps!.app2!.appId || !apps!.app2!.distinct) },
        {
          name: '大表步',
          step: big,
          failed: Boolean(big) && big!.ran !== false
            && (!(Number(big!.datatable_blocks) > 0) || newAppsCountOf(big) > 0),
        },
      ].filter((entry) => entry.failed && !isEnvBlockedStep(entry.step))
      const envSteps = [card, apps?.app1, apps?.app2, big].filter((step) => isEnvBlockedStep(step))
      // N16 兜底（对全部已跑且 failed 的依赖步，先于 product 判定）：步骤文本命中类型化报错
      // 文案且没有真实回答确认 → 环境受阻（报错回合页面上什么都没有，「按钮没找到/应用没出现」
      // 是环境后果不是产品缺陷），把 failed 拦回 not_run。real_assistant_reply === true 的新版
      // 结果不兜底（健康回合里可能有刷新提示等残留文案）。
      for (const entry of [{ step: card, texts: [card?.thread_text_tail] }, { step: apps?.app1, texts: [apps?.app1?.thread_text_tail] }, { step: apps?.app2, texts: [apps?.app2?.thread_text_tail] }, { step: big, texts: [big?.thread_text_tail] }]) {
        const fallback = envTextFallbackFindings(entry.step, entry.texts)
        if (fallback.length > 0) {
          return envBlockedConclusion(base, '步骤文本命中报错文案（环境兜底：报错回合页面上什么都没有）', ['converse/summary.json'], fallback.map((finding) => `${finding.source}: ${finding.evidence}`))
        }
      }
      if (ranFailed.length === 0) {
        // 任何依赖步是环境受阻（超时/限流/环境故障信号/聊天主窗格读数失败）→ not_run，不算产品失败。
        if (envSteps.length > 0) {
          const codes = envSteps.map((step) => String(step?.code ?? 'ENV_BLOCKED')).join('、')
          const envEvidence = envSteps.flatMap((step) => envEvidenceOf(step))
          return envBlockedConclusion(base, `依赖步环境受阻（code=${codes}）`, ['converse/summary.json'], envEvidence)
        }
        if (missing.length > 0) {
          // N17：被熔断的步骤继承熔断原因的环境受阻口径（后续计费步没跑不是产品失败）。
          const abortedReason = abortedEnvironmentally(converse)
          if (abortedReason) {
            return envBlockedConclusion(base, `依赖步未跑（被熔断：${abortedReason.slice(0, 80)}），熔断原因继承 ${ENVIRONMENT_BLOCKED_REASON}`, ['converse/summary.json'])
          }
          return { ...base, observed: `${missing.join('、')}未跑（或被熔断跳过），按 not_run 处理` }
        }
      }
      const facts: string[] = []
      let passed = true
      let toolDataMissing = false
      // 卡片步必须是正向证据：卡片步没过（没等到三按钮）→ failed，不再只记观察。
      if (!card || card.passed !== true) {
        passed = false
        facts.push(!card ? '卡片步未跑' : `卡片步未过（code=${card.code ?? '?'}），界面卡片未按期望渲染，按钮=${card.buttons.join('、') || '无'}`)
      } else {
        facts.push(`界面卡片已渲染，按钮=${card.buttons.join('、') || '无'}`)
      }
      if (!apps?.app1?.appId) { passed = false; facts.push('app1 未生成') } else facts.push(`app1=${apps.app1.appId}`)
      if (!apps?.app2?.appId || !apps.app2.distinct) { passed = false; facts.push('app2 未生成或不独立') } else facts.push(`app2=${apps.app2.appId}`)
      if (!big) { passed = false; facts.push('大表步未跑') }
      else {
        const newAppsCount = Array.isArray(big.new_apps) ? big.new_apps.length : Number(big.new_apps ?? 0)
        if (!(Number(big.datatable_blocks) > 0) || newAppsCount > 0) passed = false
        facts.push(`大表步本轮新增 datatable 块=${big.datatable_blocks}（会话累计=${big.datatable_blocks_total ?? '?'}），本轮新增应用=${newAppsCount}，模型调了 generate_app=${big.generate_app_called == null ? '?' : big.generate_app_called ? '是' : '否'}`)
      }
      // 工具名核对（evidence 的 per-turn 工具序列，用例 REFORM-27 的字面量）：
      // 卡片轮必须 render_ui、两个应用轮必须 generate_app、大表轮不许 generate_app；
      // 工具数据不可用 → 该条款按 not_run 记（不算失败，但也不给 passed）。
      const perTurn = inputs.evidence?.per_turn_tools
      const toolCheck = (needles: readonly string[], mustInclude: string, label: string): void => {
        if (!perTurn) { toolDataMissing = true; facts.push(`${label}的工具序列不可用（evidence 缺 per_turn_tools 或 evidence 阶段没跑）`); return }
        const tools = findTurnToolsByUserText(perTurn.map((turn) => ({ userText: turn.user_head, tools: turn.tools })), needles)
        if (tools === null) { toolDataMissing = true; facts.push(`${label}没在会话日志里匹配到（工具序列不可用）`); return }
        if (!tools.includes(mustInclude)) { passed = false; facts.push(`${label}没调 ${mustInclude}（工具序列=${tools.join('、') || '无'}）`) }
        else facts.push(`${label}调了 ${mustInclude}（工具序列=${tools.join('、') || '无'}）`)
      }
      toolCheck(APPSKILL04_TURN_NEEDLES.card, RENDER_UI_TOOL, '卡片轮')
      toolCheck(APPSKILL04_TURN_NEEDLES.app1, GENERATE_APP_TOOL, 'app1 轮')
      toolCheck(APPSKILL04_TURN_NEEDLES.app2, GENERATE_APP_TOOL, 'app2 轮')
      const bigTurn = inputs.evidence?.big_table_turn ?? null
      if (!bigTurn || !Array.isArray(bigTurn.tools)) {
        toolDataMissing = true
        facts.push('大表轮的工具序列不可用（evidence 缺 big_table_turn）')
      } else if (bigTurn.tools.includes(GENERATE_APP_TOOL)) {
        passed = false
        facts.push(`大表轮调了 ${GENERATE_APP_TOOL}（工具序列=${bigTurn.tools.join('、') || '无'}）`)
      } else {
        facts.push(`大表轮没调 ${GENERATE_APP_TOOL}（工具序列=${bigTurn.tools.join('、') || '无'}）`)
      }
      return {
        ...base,
        status: passed ? (toolDataMissing ? 'not_run' : 'passed') : 'failed',
        observed: `${facts.join('；')}；工具序列${toolDataMissing ? '有条款不可用，整体按 not_run 记' : '核对完毕'}`,
        evidence: ['converse/summary.json', 'converse/card/result.json', 'converse/app1/result.json', 'converse/app2/result.json', 'converse/big-table/result.json', 'evidence/result.json'],
      }
    }
    if (scenarioId === 'APPSKILL-06') {
      const share = converse.share_q
      if (!share) {
        // N17：被熔断跳过的步骤继承熔断原因的环境受阻口径。
        const abortedReason = abortedEnvironmentally(converse)
        if (abortedReason) return envBlockedConclusion(base, `share-q 步未跑（被熔断：${abortedReason.slice(0, 80)}）`, ['converse/summary.json'])
        return { ...base, observed: 'share-q 步未跑' }
      }
      if (isEnvBlockedStep(share)) {
        return envBlockedConclusion(base, `share-q 轮次环境受阻（code=${share.code ?? 'ENV_BLOCKED'}）`, ['converse/share-q/result.json'], envEvidenceOf(share))
      }
      if (share.new_answer_chars === undefined || share.mentions_own_apps === undefined
        || share.mentions_space_apps === undefined || share.mentions_save_or_publish === undefined) {
        return { ...base, observed: 'share-q 结果缺正向证据字段（旧版本运行的结果），按 not_run 处理' }
      }
      const hits = Object.entries(share.keywords).filter(([, hit]) => hit).map(([word]) => word)
      // H1：只有正向证据才通过——本轮新增回答非空，且确实区分了自己的应用与空间应用、指向保存/发布入口。
      const positive = share.new_answer_chars > 0 && share.mentions_own_apps && share.mentions_space_apps && share.mentions_save_or_publish
      // N16 兜底：未通过（或正向证据不成立）且没有真实回答确认的回答文本命中报错文案
      // → 环境受阻（报错回合页面上没有真回答，不判 failed）。
      const shareFallback = envTextFallbackFindings(share.passed === false || !positive ? share : null, [share.answer, share.answer_excerpt])
      if (shareFallback.length > 0) {
        return envBlockedConclusion(base, 'share-q 回答文本命中报错文案（环境兜底：报错回合页面上没有真回答）', ['converse/share-q/result.json'], shareFallback.map((finding) => `${finding.source}: ${finding.evidence}`))
      }
      // 软判定标记（不改变通过条件）：把回答摘录（≤600 字）一并放进结论，供人工复核。
      const excerptSource = typeof share.answer_excerpt === 'string' ? share.answer_excerpt : share.answer
      const answerExcerpt = typeof excerptSource === 'string' && excerptSource.length > 0
        ? excerptSource.slice(0, 600)
        : undefined
      return {
        ...base,
        status: share.passed && positive ? 'passed' : 'failed',
        soft: true,
        ...(answerExcerpt !== undefined ? { answer_excerpt: answerExcerpt } : {}),
        observed: `本轮新增回答 ${share.new_answer_chars} 字；区分自己的应用=${share.mentions_own_apps ? '是' : '否'}，区分空间应用=${share.mentions_space_apps ? '是' : '否'}，指向保存/发布=${share.mentions_save_or_publish ? '是' : '否'}；命中关键字：${hits.join('、') || '无'}`,
        evidence: ['converse/share-q/result.json'],
      }
    }
    if (scenarioId === 'APPSKILL-08') {
      const click = converse.card_click
      if (!click) {
        // N17：被熔断跳过的步骤继承熔断原因的环境受阻口径。
        const abortedReason = abortedEnvironmentally(converse)
        if (abortedReason) return envBlockedConclusion(base, `card-click 步未跑（被熔断：${abortedReason.slice(0, 80)}）`, ['converse/summary.json'])
        return { ...base, observed: 'card-click 步未跑' }
      }
      if (isEnvBlockedStep(click)) {
        return envBlockedConclusion(base, `card-click 轮次环境受阻（code=${click.code ?? 'ENV_BLOCKED'}）`, ['converse/card-click/result.json'], envEvidenceOf(click))
      }
      // R4：card-click 轮聊天主窗格读数失败 → 环境受阻（not_run）。userMessages 计数与
      // 消息头是全文档读数，窗格解析失败时 auto_send / last_user_head_matches 不可信，
      // 不得据此判 CLICK_DID_NOT_SEND / CLICK_PROMPT_MISMATCH（产品失败）。
      if (click.chat_pane_ok === false) {
        return envBlockedConclusion(base, 'card-click 轮聊天主窗格读数失败（N1：chat_pane_ok=false，本轮消息计数与窗格文字不可信）', ['converse/card-click/result.json'], envEvidenceOf(click))
      }
      // N3：卡片在但按钮点不到（BUTTON_NOT_CLICKABLE）——点击失败本身可能是产品缺陷，
      // 记 failed（观测带错误码）；只有「卡片不存在」（CARD_NOT_FOUND/没点过按钮）才记 not_run。
      if (click.ran !== false && click.code === 'BUTTON_NOT_CLICKABLE'
        && click.auto_send === undefined && click.last_user_head_matches === undefined) {
        return {
          ...base,
          status: 'failed',
          observed: `卡片在屏但按钮没点成（code=BUTTON_NOT_CLICKABLE，按钮=${click.button ?? '?'}）——可能是产品缺陷（按钮不可点/被遮挡），按 failed 记`,
          evidence: ['converse/card-click/result.json'],
        }
      }
      // 通过要件（正向证据）：点击按钮自己把提示词发出去（用户消息计数在旅程没代发的前提下
      // 增加）、新消息头与被点按钮的提示词一致、模型轮次跑完。旅程不再代发——点击只是把
      // 文字填进输入框 = 产品缺陷，判 failed 并留 composer_after_click 供人工诊断。
      if (click.auto_send === undefined || click.turn_completed === undefined || click.last_user_head_matches === undefined) {
        return { ...base, observed: `card-click 没有真正点过按钮（步骤被跳过：没等到卡片/按钮 code=${click.code ?? '无'}，或旧版本结果缺正向证据字段），按 not_run 处理；卡片缺席的产品问题记在 APPSKILL-04`, evidence: ['converse/card-click/result.json'] }
      }
      const passed = click.auto_send === true && click.last_user_head_matches === true && click.turn_completed === true
      const composerNote = typeof click.composer_after_click === 'string' && click.composer_after_click.length > 0
        ? `，点击后输入框残留「${click.composer_after_click.slice(0, 60)}」`
        : ''
      return {
        ...base,
        status: passed ? 'passed' : 'failed',
        observed: `点击卡片按钮后=${click.auto_send ? '按钮自己把提示词发出去了' : `按钮没有发送${composerNote}`}；新消息头与按钮提示词一致=${click.last_user_head_matches ? '是' : '否'}，模型轮次=${click.turn_completed ? '跑完' : '未跑完'}（code=${click.code ?? '无'}）`,
        evidence: ['converse/card-click/result.json'],
      }
    }
    if (scenarioId === 'APPNAME-01') {
      const labels = converse.label_match
      if (!labels) return { ...base, observed: 'label_match 未记录' }
      if (isEnvBlockedStep(converse.app1_turn)) {
        return envBlockedConclusion(base, `app1 轮次环境受阻（code=${converse.app1_turn?.code ?? 'ENV_BLOCKED'}）`, ['converse/app1/result.json'], envEvidenceOf(converse.app1_turn))
      }
      // N16 兜底：app1 轮未通过且没有真实回答确认时，thread_text_tail 命中报错文案 → 环境受阻。
      const app1Fallback = envTextFallbackFindings(
        converse.app1_turn && converse.app1_turn.passed === false ? converse.app1_turn : null,
        [converse.app1_turn?.thread_text_tail],
      )
      if (app1Fallback.length > 0) {
        return envBlockedConclusion(base, 'app1 步文本命中报错文案（旧版结果的环境兜底）', ['converse/app1/result.json'], app1Fallback.map((finding) => `${finding.source}: ${finding.evidence}`))
      }
      const home = inputs.home_scan
      const canvas = legacyStages.includes('home-scan') ? undefined : home?.canvas_mentions
      const chatCanvas = converse.chat_canvas
      // 「全界面无画布」：首页、设置工具页、对话页（app1 卡片在屏时）三处都读成功且都没有
      // 「画布」二字才可判 absent；任一处读到「画布」→ failed（正向证据优先）。
      const violation = canvas?.home === true || canvas?.settings_tools === true || chatCanvas?.text_has_canvas === true
      if (violation) {
        const where = [
          canvas?.home === true ? '首页' : null,
          canvas?.settings_tools === true ? '设置工具页' : null,
          chatCanvas?.text_has_canvas === true ? '对话页' : null,
        ].filter((place) => place !== null).join('、')
        return {
          ...base,
          status: 'failed',
          observed: `「画布」出现在：${where}（首页=${canvas?.home ?? '?'}，工具页=${canvas?.settings_tools ?? '?'}，对话页=${chatCanvas?.text_has_canvas ?? '?'}）`,
          evidence: ['converse/app1/result.json', 'home-scan/result.json'],
        }
      }
      // N2：按钮标签已读到且不是新文案 → 已跑且失败的产品事实，先于「读数缺失」的 not_run
      // （不能因为某一处「画布」读数缺失，就把已读到的旧文案失败掩盖成 not_run）。
      const wrongLabels = [
        { name: 'open', read: labels.app1.open, expected: NEW_UI_LABELS.open },
        { name: 'saveDevice', read: labels.app1.saveDevice, expected: NEW_UI_LABELS.saveDevice },
        { name: 'saveSpace', read: labels.app1.saveSpace, expected: NEW_UI_LABELS.saveSpace },
      ].filter((entry) => typeof entry.read === 'string' && entry.read !== entry.expected)
      if (wrongLabels.length > 0) {
        return {
          ...base,
          status: 'failed',
          observed: `app1 卡片按钮不是新文案：${wrongLabels.map((entry) => `${entry.name}=「${entry.read}」（期望「${entry.expected}」）`).join('，')}`,
          evidence: ['converse/app1/result.json'],
        }
      }
      const homeRead = typeof canvas?.home === 'boolean'
      const toolsRead = typeof canvas?.settings_tools === 'boolean'
      const chatRead = Boolean(chatCanvas && chatCanvas.read_ok === true && typeof chatCanvas.text_has_canvas === 'boolean')
      if (!homeRead || !toolsRead || !chatRead) {
        const detail = [
          !homeRead ? '首页读数缺' : null,
          !toolsRead ? '工具页读数缺或读失败（read_error）' : null,
          !chatRead ? '对话页读数缺或读失败（app1 步缺 chat_canvas / read_error）' : null,
        ].filter((piece) => piece !== null).join('，')
        // R9：home-scan 证据由旧版旅程产生时写明需重跑（它被排除出「画布」核对，读数才缺）。
        const legacyNote = legacyStages.includes('home-scan') ? '（home-scan 证据由旧版旅程产生，需用当前旅程重跑 home-scan）' : ''
        return { ...base, observed: `${detail}${legacyNote}，无法核对 APPNAME-01 的「全界面无画布」要件，按 not_run 处理`, evidence: ['converse/app1/result.json', 'home-scan/result.json'] }
      }
      const allThreeNew = labels.app1.open === NEW_UI_LABELS.open && labels.app1.saveDevice === NEW_UI_LABELS.saveDevice && labels.app1.saveSpace === NEW_UI_LABELS.saveSpace
      const canvasAbsent = canvas.home === false && canvas.settings_tools === false && chatCanvas!.text_has_canvas === false
      return {
        ...base,
        status: allThreeNew && canvasAbsent ? 'passed' : 'failed',
        observed: `app1 卡片三按钮：open=${labels.app1.open ?? '未读到'}，saveDevice=${labels.app1.saveDevice ?? '未读到'}，saveSpace=${labels.app1.saveSpace ?? '未读到'}（期望 ${NEW_UI_LABELS.open}/${NEW_UI_LABELS.saveDevice}/${NEW_UI_LABELS.saveSpace}）；「画布」出现：首页=否，工具页=否，对话页=否`,
        evidence: ['converse/app1/result.json', 'home-scan/result.json'],
      }
    }
    return base
  }
  if (coverage.phase === 'toggles') {
    const toggles = inputs.toggles
    if (!toggles) return { ...base, observed: 'toggles 阶段未跑' }
    // APPNAME-04 先判标签、后看阶段状态：后面的恢复失败/阶段错误不该抹掉已读到的标签证据。
    if (scenarioId === 'APPNAME-04') {
      const labels = toggles.toggle_labels
      if (!labels || (!labels.inline && !labels.app)) {
        if (toggles.status !== undefined && toggles.status !== 'ok') {
          return { ...base, observed: `toggles 阶段没跑成（status=${toggles.status}）且开关行标签未读到，按 not_run 处理`, evidence: ['toggles/result.json'] }
        }
        return { ...base, observed: '开关行标签未读到', evidence: ['toggles/result.json'] }
      }
      // 标签精确相等（应用开关不再用子串匹配）：新旧两版文案都要能区分（用例 REFORM-04 的字面量）。
      const passed = labels.inline === LABELS.inlineToggle && labels.app === APP_TOGGLE_NEW_LABEL
      const observed = `两个开关行标签：应用开关=「${labels.app ?? '未找到'}」（期望精确等于「${APP_TOGGLE_NEW_LABEL}」），内联卡片开关=「${labels.inline ?? '未找到'}」（期望精确等于「${LABELS.inlineToggle}」）`
      return { ...base, status: passed ? 'passed' : 'failed', observed, evidence: ['toggles/result.json'] }
    }
    if (scenarioId === 'APPSKILL-09') {
      const inline = toggles.inline_off
      const app = toggles.app_off
      if (!inline || !app) return { ...base, observed: '关开关步未跑全', evidence: ['toggles/result.json'] }
      // N11：环境受阻先于产品失败判定——环境受阻的回合里「卡片仍渲染/回复为空」等 DOM 事实
      // 不可信（报错回合页面上什么都没有），不得据此判 failed。
      const paneReadFailed = inline.chat_pane_ok === false || app.chat_pane_ok === false
        || inline.buttons_read_ok === false || app.buttons_read_ok === false
      if (isEnvBlockedStep(inline) || isEnvBlockedStep(app) || inline.turn_failed || app.turn_failed || paneReadFailed) {
        const codes = [inline.code, app.code].filter((code) => code).join('、')
        const envEvidence = [...envEvidenceOf(inline), ...envEvidenceOf(app)]
        const why = paneReadFailed && !isEnvBlockedStep(inline) && !isEnvBlockedStep(app)
          ? '聊天主窗格读数失败（N1：chat_pane_ok/buttons_read_ok=false，本轮窗格文字不可信）'
          : `关开关后的模型轮次没跑成（${codes || '环境失败'}）`
        return envBlockedConclusion(base, why, ['toggles/result.json'], envEvidence)
      }
      // N16 兜底：未通过且没有真实回答确认的探测回合，reply_tail 命中报错文案 → 环境受阻。
      for (const [step, tail] of [[inline, inline.reply_tail], [app, app.reply_tail]] as const) {
        const fallback = envTextFallbackFindings(step, [tail])
        if (fallback.length > 0) {
          return envBlockedConclusion(base, '探测回合文本命中报错文案（环境兜底）', ['toggles/result.json'], fallback.map((finding) => `${finding.source}: ${finding.evidence}`))
        }
      }
      // 判定要件：(a) 关掉后 DOM 里没有卡片/应用卡片；(b) 回复非空且非错误；
      // (c) 该轮会话日志的工具调用——关内联卡片后 render_ui/generate_app/request_user_input
      //     都不许出现（工具本该缺席，出现即门控缺陷）；关应用开关后 generate_app 与
      //     request_user_input 不许出现，render_ui 卡片是产品允许的回退（pi-agent 守卫话术：
      //     改用 markdown / datatable / render_ui 卡片）；(d) 两开关确认恢复为开。
      // N2：产品失败事实先判——「已跑且失败且非环境受阻」必须给 failed，
      // 不能被后续恢复失败（status=error）或熔断 not_run 掩盖。
      const toolsKnown = Array.isArray(inline.turn_tools) && Array.isArray(app.turn_tools)
      const inlineForbiddenTools = Array.isArray(inline.turn_tools)
        ? inline.turn_tools.filter((name) => name === RENDER_UI_TOOL || name === GENERATE_APP_TOOL || isRequestUserInputTool(name))
        : []
      const appForbiddenTools = Array.isArray(app.turn_tools)
        ? app.turn_tools.filter((name) => name === GENERATE_APP_TOOL || isRequestUserInputTool(name))
        : []
      const toolsClean = toolsKnown && inlineForbiddenTools.length === 0 && appForbiddenTools.length === 0
      const domOk = inline.card_rendered === false && app.app_card_appeared === false
      const requestInputSeen = inline.fallback_form === 'request_user_input' || app.fallback_form === 'request_user_input'
      // (b) 的口径：回复字数已知、且两个轮次都真的跑起来过（N8：saw_running=false 时 CLI 按
      // 失败计，结论不得 passed）——0 字回复且轮次跑过才是「回复为空」的产品事实。
      const turnsRan = inline.saw_running !== false && app.saw_running !== false
      const replyCharsKnown = typeof inline.new_reply_chars === 'number' && typeof app.new_reply_chars === 'number'
      const replyEmpty = replyCharsKnown && turnsRan && (inline.new_reply_chars === 0 || app.new_reply_chars === 0)
      const productFailed = !domOk
        || (toolsKnown && (inlineForbiddenTools.length > 0 || appForbiddenTools.length > 0))
        || requestInputSeen || replyEmpty
      if (productFailed) {
        const toolSummaryFailed = toolsKnown && (inlineForbiddenTools.length > 0 || appForbiddenTools.length > 0)
          ? `出现了被禁工具（关内联卡片后：${inlineForbiddenTools.join('、') || '无'}；关应用开关后：${appForbiddenTools.join('、') || '无'}；render_ui 在关应用开关的一侧是允许的回退）`
          : ''
        const observed = [
          `关内联卡片开关：${inline.card_rendered ? '仍渲染了卡片' : '未渲染卡片'}（本轮回复 ${inline.new_reply_chars ?? '?'} 字，回退形式=${inline.fallback_form ?? '?'}，code=${inline.code ?? '无'}）`,
          `关应用开关：${app.app_card_appeared ? '仍出现应用卡片' : '未出现应用卡片'}（本轮回复 ${app.new_reply_chars ?? '?'} 字，回退形式=${app.fallback_form ?? '?'}，code=${app.code ?? '无'}）`,
        ].join('；')
        return {
          ...base,
          status: 'failed',
          soft: softClauseOf(inline, app),
          observed: `${observed}${toolSummaryFailed ? `；${toolSummaryFailed}` : ''}；两开关的恢复确认=${toggles.restored?.inline?.checked_after ?? '?'}/${toggles.restored?.app?.checked_after ?? '?'}`,
          evidence: ['toggles/result.json'],
        }
      }
      const restoredOk = toggles.restored?.inline?.checked_after === true && toggles.restored?.app?.checked_after === true
      if (!restoredOk) return { ...base, observed: '两个开关未确认恢复为开（环境问题），按 not_run 处理', evidence: ['toggles/result.json'] }
      if (toggles.status !== undefined && toggles.status !== 'ok') {
        return { ...base, observed: `toggles 阶段没跑成（status=${toggles.status}），按 not_run 处理`, evidence: ['toggles/result.json'] }
      }
      if (inline.new_reply_chars === undefined || app.new_reply_chars === undefined) {
        return { ...base, observed: '关开关结果缺正向证据字段（new_reply_chars，旧版本运行的结果），按 not_run 处理', evidence: ['toggles/result.json'] }
      }
      if (inline.real_assistant_reply !== true || app.real_assistant_reply !== true) {
        return {
          ...base,
          observed: `探测回合没有确认到真实的助手回答（关内联卡片侧=${String(inline.real_assistant_reply)}，关应用开关侧=${String(app.real_assistant_reply)}；通过闸只认会话日志口径的真实助手回答（非 synthetic、非中间态、非空、stopReason 不是 error/toolUse/aborted 的助手记录）；日志读不到或归属不到本回合时，才退回聊天区口径（本回合 ≥20 字且不含报错样文案的新增正文）），按 not_run 处理`,
          evidence: ['toggles/result.json'],
        }
      }
      if (!turnsRan) {
        return { ...base, observed: '探测轮次没跑起来（saw_running=false，CLI 按失败计），结论不得 passed，按 not_run 处理', evidence: ['toggles/result.json'] }
      }
      const replyOk = inline.new_reply_chars > 0 && app.new_reply_chars > 0
      const passed = domOk && replyOk && toolsClean && !requestInputSeen && turnsRan
      const toolText = (value: unknown, note: string | undefined): string => {
        const names = Array.isArray(value) ? (value.length > 0 ? value.join('、') : '无') : `不可用${note ? `（${note}）` : ''}`
        return `轮次工具=${names}`
      }
      const observed = [
        `关内联卡片开关：${inline.card_rendered ? '仍渲染了卡片' : '未渲染卡片'}（本轮回复 ${inline.new_reply_chars} 字，回退形式=${inline.fallback_form ?? '?'}，${toolText(inline.turn_tools, inline.turn_tools_note)}${inline.tool_called_while_disabled === true ? '，开关已关却调了被禁工具' : ''}）`,
        `关应用开关：${app.app_card_appeared ? '仍出现应用卡片' : '未出现应用卡片'}（本轮回复 ${app.new_reply_chars} 字，回退形式=${app.fallback_form ?? '?'}，${toolText(app.turn_tools, app.turn_tools_note)}${app.tool_called_while_disabled === true ? '，开关已关却调了被禁工具' : ''}；render_ui 卡片是允许的回退）`,
        '两开关已恢复为开',
      ].join('；')
      const toolSummary = !toolsKnown
        ? '轮次工具序列不可用，无法核对 (c) 条款'
        : toolsClean
          ? '轮次没有出现被禁工具调用'
          : `出现了被禁工具（关内联卡片后：${inlineForbiddenTools.join('、') || '无'}；关应用开关后：${appForbiddenTools.join('、') || '无'}；render_ui 在关应用开关的一侧是允许的回退）`
      return {
        ...base,
        status: passed ? 'passed' : 'not_run',
        soft: softClauseOf(inline, app),
        observed: `${observed}；${toolSummary}`,
        evidence: ['toggles/result.json'],
      }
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

// ------------------------------------------------------------------ 纯函数：converse summary 的会话 id 派生与 conclude 输入核对

/**
 * summary 的两个会话 id 一律从步骤结果派生（纯函数，单测覆盖）：
 * - session1_id = 步骤顺序里第一个带会话 id 的步骤（不在新建会话时取——那时路由里还没有）；
 * - session2_id = steps['named-skill'].session_id（点名技能在会话二；不是「最后一个组的 id」）。
 */
export function deriveSessionIds(steps: Record<string, { session_id?: string | null } | undefined>): { session1_id: string | null; session2_id: string | null } {
  let session1Id: string | null = null
  for (const step of Object.values(steps)) {
    const sid = typeof step?.session_id === 'string' && step.session_id.length > 0 ? step.session_id : null
    if (sid) { session1Id = sid; break }
  }
  const named = steps['named-skill']
  const session2Id = typeof named?.session_id === 'string' && named.session_id.length > 0 ? named.session_id : null
  return { session1_id: session1Id, session2_id: session2Id }
}

/** conclude 输入核对的问题（code 即错误码，CLI 原样抛 LiveAdminError）。 */
export interface ConcludeCheckIssue {
  code: 'CONCLUDE_INPUTS_MISMATCH' | 'LABEL_MISSING' | 'LABEL_MISMATCH' | 'REPO_HEAD_MISMATCH' | 'EVIDENCE_STALE' | 'STAGE_STALE' | 'USAGE_ERROR'
  message: string
}

/**
 * 各阶段 run_label 核对（纯函数）：只收「落盘成功」的阶段；任一阶段没带 label →
 * LABEL_MISSING；不一致 → LABEL_MISMATCH（混了两轮运行）。
 */
export function checkConcludeStageLabels(stages: ReadonlyArray<{ name: string; run_label: unknown }>): ConcludeCheckIssue | null {
  for (const stage of stages) {
    if (typeof stage.run_label !== 'string' || stage.run_label.trim().length === 0) {
      return { code: 'LABEL_MISSING', message: `阶段 ${stage.name} 的 result 没有带 run_label（各阶段必须用同一个 --label 落盘）` }
    }
  }
  const distinct = new Set(stages.map((stage) => (stage.run_label as string).trim()))
  if (distinct.size > 1) {
    return { code: 'LABEL_MISMATCH', message: `各阶段结果的 run_label 不一致（混了两轮运行）：${stages.map((stage) => `${stage.name}=${stage.run_label}`).join('、')}` }
  }
  return null
}

/** 各阶段 repo_head（实例构建头）核对（纯函数）：没记录或不一致 → REPO_HEAD_MISMATCH。 */
export function checkConcludeRepoHeads(stages: ReadonlyArray<{ name: string; repo_head: unknown }>): ConcludeCheckIssue | null {
  const described = stages.map((stage) => `${stage.name}=${typeof stage.repo_head === 'string' && stage.repo_head.length > 0 ? stage.repo_head : '(未记录)'}`)
  const heads = new Set(stages.map((stage) => (typeof stage.repo_head === 'string' && stage.repo_head.length > 0 ? stage.repo_head : null)))
  if (heads.has(null) || heads.size > 1) {
    return { code: 'REPO_HEAD_MISMATCH', message: `各阶段结果记录的 repo_head（实例构建头）不一致：${described.join('、')}` }
  }
  return null
}

/** evidence 与 converse summary 的会话 id 交叉核对（纯函数）：不一致 → CONCLUDE_INPUTS_MISMATCH。 */
export function checkConcludeSessionIds(input: {
  converse_session1_id: unknown
  converse_session2_id: unknown
  evidence_session_id: unknown
  evidence_session2_id: unknown
}): ConcludeCheckIssue | null {
  const normalize = (value: unknown): unknown => (typeof value === 'string' && value.length > 0 ? value : null)
  const mismatches: string[] = []
  if (normalize(input.evidence_session_id) !== normalize(input.converse_session1_id)) {
    mismatches.push(`evidence.session_id=${JSON.stringify(normalize(input.evidence_session_id))} 与 converse.session1_id=${JSON.stringify(normalize(input.converse_session1_id))} 不一致`)
  }
  if (normalize(input.evidence_session2_id) !== normalize(input.converse_session2_id)) {
    mismatches.push(`evidence.session2_id=${JSON.stringify(normalize(input.evidence_session2_id))} 与 converse.session2_id=${JSON.stringify(normalize(input.converse_session2_id))} 不一致`)
  }
  if (mismatches.length === 0) return null
  return { code: 'CONCLUDE_INPUTS_MISMATCH', message: `evidence 与 converse summary 的会话 id 不一致：${mismatches.join('；')}` }
}

/**
 * evidence 新鲜度核对（纯函数）：evidence 生成时间不得早于 converse 结束时间（没写完
 * converse 的会话它覆盖不了）。任一时间戳缺失或不可解析时核不了，返回 null（交人工判断）。
 */
export function checkEvidenceFreshness(input: { converse_finished_at: unknown; evidence_generated_at: unknown }): ConcludeCheckIssue | null {
  const evidenceAt = typeof input.evidence_generated_at === 'string' ? Date.parse(input.evidence_generated_at) : NaN
  const converseAt = typeof input.converse_finished_at === 'string' ? Date.parse(input.converse_finished_at) : NaN
  if (Number.isNaN(evidenceAt) || Number.isNaN(converseAt)) return null
  if (evidenceAt < converseAt) {
    return { code: 'EVIDENCE_STALE', message: `evidence 生成时间（${input.evidence_generated_at}）早于 converse 结束时间（${input.converse_finished_at}）：这份 evidence 覆盖不了这轮 converse，不能用同一目录产结论` }
  }
  return null
}

/**
 * N7：任意阶段结果相对 converse 的新鲜度核对（纯函数）：阶段时间戳早于 converse 结束时间
 * → STAGE_STALE（同一标签下上一轮的 toggles/home-scan 结果混进来时必须拒绝，不能用旧开关
 * 场景/旧首页扫描给本轮产结论）。N21：任一时间戳缺失或不可解析 → 同样 STAGE_STALE 拒绝，
 * 不得静默放行（核对不了的新鲜度等于没有新鲜度）。
 */
export function checkStageFreshness(input: { stage: string; stage_at: unknown; converse_finished_at: unknown }): ConcludeCheckIssue | null {
  const stageAt = typeof input.stage_at === 'string' ? Date.parse(input.stage_at) : NaN
  const converseAt = typeof input.converse_finished_at === 'string' ? Date.parse(input.converse_finished_at) : NaN
  if (Number.isNaN(stageAt)) {
    return { code: 'STAGE_STALE', message: `${input.stage} 的结果没带可解析的时间戳（收到：${JSON.stringify(input.stage_at ?? null)}），无法核对新鲜度——不得静默放行，用当前旅程重跑该阶段` }
  }
  if (Number.isNaN(converseAt)) {
    return { code: 'STAGE_STALE', message: `converse summary 没带可解析的结束时间（收到：${JSON.stringify(input.converse_finished_at ?? null)}），无法核对 ${input.stage} 的新鲜度——不得静默放行，先补齐本轮 converse 再产结论` }
  }
  if (stageAt < converseAt) {
    return { code: 'STAGE_STALE', message: `${input.stage} 的时间戳（${input.stage_at}）早于 converse 结束时间（${input.converse_finished_at}）：这是同一标签下上一轮的旧结果，不能用本轮的 converse 一起产结论（全部阶段用同一个 --label 重跑）` }
  }
  return null
}

/**
 * N16：旧版本旅程产生的阶段名单（纯函数）——落盘结果缺 schema_version 或不是
 * STEP_SCHEMA_VERSION 的阶段，conclude 不用它们的事实判 passed/failed。
 */
export function legacyStageNames(stages: ReadonlyArray<[string, Record<string, unknown> | null]>): string[] {
  return stages
    .filter(([, obj]) => obj !== null && obj !== undefined && (obj as Record<string, unknown>).schema_version !== STEP_SCHEMA_VERSION)
    .map(([name]) => name)
}

/**
 * N16/N17：conclude 的四阶段落盘 JSON → ConcludeInputs 只读投影（纯函数，单测把现场
 * result.json 原样重放进这里）。收口三件事：
 * - N16：按 schema_version 计算旧版阶段名单（legacy_stages），judge 对旧版阶段一律按
 *   not_run 拒绝（写明「证据由旧版旅程产生，需重跑」）；
 * - N17：显式构造的 app1_turn / apps.app1/app2 不再丢环境字段——env_blocked / env_evidence /
 *   real_assistant_reply / thread_text_tail / chat_pane_ok 一并透传（其余步骤本就整条展开）；
 * - converse summary 的 aborted 熔断记录透传（被熔断步骤继承 ENVIRONMENT_BLOCKED 的依据）。
 */
export function projectConcludeInputs(files: {
  summary?: Record<string, unknown> | null
  evidence?: Record<string, unknown> | null
  toggles?: Record<string, unknown> | null
  homeScan?: Record<string, unknown> | null
}): ConcludeInputs {
  const legacyStages = legacyStageNames([
    ['converse', files.summary ?? null],
    ['evidence', files.evidence ?? null],
    ['toggles', files.toggles ?? null],
    ['home-scan', files.homeScan ?? null],
  ])
  const summary = files.summary ?? null
  const steps = (summary?.steps ?? {}) as Record<string, Record<string, unknown>>
  const app1 = steps.app1 ?? {}
  const app2 = steps.app2 ?? {}
  /** N17：converse 步骤结果的步骤级环境/回答事实（投影透传的形状）。 */
  const envFactsOf = (step: Record<string, unknown> | undefined): {
    env_blocked?: boolean
    env_evidence?: string[]
    real_assistant_reply?: boolean | null
    thread_text_tail?: string
    chat_pane_ok?: boolean
  } => {
    const facts: {
      env_blocked?: boolean
      env_evidence?: string[]
      real_assistant_reply?: boolean | null
      thread_text_tail?: string
      chat_pane_ok?: boolean
    } = {}
    if (step?.env_blocked === true) facts.env_blocked = true
    if (Array.isArray(step?.env_evidence)) facts.env_evidence = (step.env_evidence as unknown[]).filter((s): s is string => typeof s === 'string')
    const real = step?.real_assistant_reply
    if (typeof real === 'boolean' || real === null) facts.real_assistant_reply = real
    if (typeof step?.thread_text_tail === 'string') facts.thread_text_tail = step.thread_text_tail
    if (step?.chat_pane_ok === false) facts.chat_pane_ok = false
    return facts
  }
  const codeOf = (step: Record<string, unknown> | undefined): string | null =>
    typeof step?.code === 'string' ? step.code : null
  const appIdOf = (step: Record<string, unknown> | undefined): string | null =>
    typeof step?.app_id === 'string' && step.app_id.length > 0 ? step.app_id : null
  return {
    legacy_stages: legacyStages,
    converse: {
      label_match: { app1: (app1.label_match ?? {}) as Record<string, string | null> },
      // APPNAME-01 的对话页「画布」读数（app1 步落盘的 chat_canvas）。
      chat_canvas: app1.chat_canvas as NonNullable<ConcludeInputs['converse']>['chat_canvas'],
      // E/N17：converse summary 的熔断记录（被熔断步骤的环境受阻原因从这里继承）。
      aborted: (summary?.aborted ?? null) as NonNullable<ConcludeInputs['converse']>['aborted'],
      app1_turn: { passed: Boolean(app1.passed), code: codeOf(app1), ...envFactsOf(app1) },
      card: steps.card
        ? { ...(steps.card as unknown as NonNullable<NonNullable<ConcludeInputs['converse']>['card']>), ran: true }
        : undefined,
      apps: {
        app1: {
          appId: appIdOf(app1),
          passed: Boolean(app1.passed),
          ran: Boolean(steps.app1),
          code: codeOf(app1),
          ...envFactsOf(app1),
        },
        app2: {
          appId: appIdOf(app2),
          passed: Boolean(app2.passed),
          distinct: Boolean(app2.distinct_from_app1),
          ran: Boolean(steps.app2),
          code: codeOf(app2),
          ...envFactsOf(app2),
        },
      },
      big_table: steps['big-table']
        ? { ...(steps['big-table'] as unknown as NonNullable<NonNullable<ConcludeInputs['converse']>['big_table']>), ran: true }
        : undefined,
      card_click: steps['card-click']
        ? { ...(steps['card-click'] as unknown as NonNullable<NonNullable<ConcludeInputs['converse']>['card_click']>), ran: true }
        : undefined,
      share_q: steps['share-q']
        ? { ...(steps['share-q'] as unknown as NonNullable<NonNullable<ConcludeInputs['converse']>['share_q']>), ran: true }
        : undefined,
      named_skill: steps['named-skill']
        ? { ...(steps['named-skill'] as unknown as NonNullable<NonNullable<ConcludeInputs['converse']>['named_skill']>), ran: true }
        : undefined,
    },
    evidence: (files.evidence ?? null) as ConcludeInputs['evidence'],
    toggles: (files.toggles ?? null) as ConcludeInputs['toggles'],
    home_scan: (files.homeScan ?? null) as ConcludeInputs['home_scan'],
  }
}

/**
 * `--only named-skill` 补跑的 --label 核对（纯函数）：必须与已有 summary.json 的
 * run_label 完全一致——否则新一轮的 summary 会被旧标签覆盖/混标。不满足 → USAGE_ERROR。
 */
export function checkResumeLabel(existingLabel: unknown, resumeLabel: string | null | undefined): ConcludeCheckIssue | null {
  const existing = typeof existingLabel === 'string' && existingLabel.trim().length > 0 ? existingLabel.trim() : null
  const given = typeof resumeLabel === 'string' && resumeLabel.trim().length > 0 ? resumeLabel.trim() : null
  if (existing === null) {
    return { code: 'USAGE_ERROR', message: '--only named-skill 需要目录里已有带非空 run_label 的 converse/summary.json；先用完整 converse 跑出 summary，再用同一 --label 补跑' }
  }
  if (given === null || given !== existing) {
    return { code: 'USAGE_ERROR', message: `--only named-skill 的 --label 必须与已有 summary.json 的 run_label 完全一致（已有：${existing}；收到：${given ?? '(未给)'}）` }
  }
  return null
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
  /** render_ui 卡片容器数（GenUICard 容器签名：rounded-lg + overflow-hidden + border 且含按钮；应用卡片同签名；POO-452 B2 起排除 bg-surface 回复卡本体）。 */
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
  /**
   * N1：聊天主窗格是否解析出唯一可见匹配（readThread 总是写入）。false 时 text/lastTurnText
   * 为空（绝不拿侧栏/设置页文字冒充会话文字），调用方按读数失败处理（相关判定 not_run）。
   */
  chat_pane_ok?: boolean
  /** N1：解析失败原因（0 个或多个可见匹配；CHAT_PANE_UNRESOLVED 前缀）。 */
  chat_pane_error?: string
}

/** readThread 注入页面的表达式（单测用 happy-dom 直接求值——被测的就是注入页面的那段代码）。 */
export function readThreadExpression(): string {
  return `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const send = document.querySelector(${JSON.stringify(SELECTORS.send)})
    const stopRe = ${JSON.stringify(LABELS.stop.source)}
    const stop = Array.from(document.querySelectorAll('button')).find((b) => new RegExp(stopRe).test(b.getAttribute('aria-label') || '') || new RegExp(stopRe).test(text(b).slice(0, 12)))
    ${chatPaneSnippet()}
    let mainPane = null
    let chatPaneError = null
    try { mainPane = chatPane() } catch (error) { chatPaneError = String((error && error.message) || error) }
    const webviews = Array.from(document.querySelectorAll('webview')).map((w) => {
      const src = w.getAttribute('src') || ''
      const appMatch = src.match(/\\/genui-apps\\/([^/?#]+)\\/index\\.html/)
      const sessionMatch = src.match(/[?&]poloSession=([^&#]+)/)
      return { src_tail: src.slice(-110), appId: appMatch ? appMatch[1] : null, sessionId: sessionMatch ? decodeURIComponent(sessionMatch[1]) : null, partition: (w.getAttribute('partition') || '').slice(0, 60) }
    })
    ${buttonClassifySnippet()}
    const cardButtons = Array.from(document.querySelectorAll('button')).flatMap((b) => {
      if (inSessionRow(b)) return []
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
    // DOM 事实（POO-339 探针实测；POO-367 PFU-16 起分享入口已删，group/msg
    // 就是用户气泡本身的容器类名）：助手气泡是 div.flex.justify-start.group 下的内容块。
    const userBubbles = Array.from(document.querySelectorAll('[class*="group/msg"]')).map((el) => {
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
    // N12：轮次容器来自全文档查询；聊天主窗格解析失败时这些文字不可信（可能是别的页面的
    // 气泡），一律置空——调用方按读数失败处理，不得拿它判 passed/failed。
    const containerList = Array.from(turnContainers)
    const lastContainer = containerList.length > 0 ? containerList[containerList.length - 1] : null
    let lastTurnText = mainPane && lastContainer ? text(lastContainer) : ''
    const lastBubbles = Array.from(document.querySelectorAll('[class*="group/msg"]'))
    // N12：最后一条用户消息同样只认聊天主窗格解析成功时的读数（气泡查询是全文档的，
    // 窗格解析失败时「最后一条用户消息」可能是别的页面的，置空让调用方按读数失败处理）。
    const lastTurnUserText = mainPane && lastBubbles.length > 0 ? text(lastBubbles[lastBubbles.length - 1]).slice(0, 120) : ''
    if (mainPane && lastContainer && lastBubbles.length > 0) {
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
        // POO-452 B2 U1：GenUICard 容器 rounded-[8px] → rounded-lg 收刻度后与
        // TurnCard 回复卡容器（rounded-lg + overflow-hidden + border + bg-surface）
        // 同签名，不排除 bg-surface 本体的话 genuiCards 每轮多计 1——回复卡
        // 本体不算 render_ui 卡（重取基数：内联卡数不变，仅剔除回复卡）。
        if (cl.contains('rounded-lg') && cl.contains('overflow-hidden') && cl.contains('border')) {
          if (!cl.contains('bg-surface') && !el.querySelector('webview')) cardContainers.add(el)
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
      text: mainPane ? text(mainPane).slice(-3000) : '',
      lastTurnText,
      lastTurnUserText,
      chat_pane_ok: mainPane !== null,
      ...(chatPaneError ? { chat_pane_error: String(chatPaneError).slice(0, 200) } : {}),
    }
  })()`
}

/** 读会话线程的全部旅程相关读数（一次 evaluate，避免多次往返）。 */
export async function readThread(main: CdpSession): Promise<ThreadReading> {
  return evaluate<ThreadReading>(main, readThreadExpression())
}

/**
 * 会话线程全文：从聊天主窗格内的用户气泡所在轮次容器向上找包含全部轮次的容器
 * （share-q 取回答用；N20：只在聊天主窗格内找——窗格解析失败返回 ''，绝不把侧栏/别的
 * 页面的文字当会话尾窗；容器爬出窗格就停在窗格边界）。
 */
export async function readThreadText(main: CdpSession): Promise<string> {
  return evaluate<string>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    ${chatPaneSnippet()}
    try {
      const pane = chatPane()
      const bubble = pane.querySelector('[class*="group/msg"]')
      if (!bubble) return ''
      let container = bubble.parentElement && bubble.parentElement.parentElement
      for (let i = 0; i < 8 && container; i++) {
        if (text(container).length > 600) break
        const parent = container.parentElement
        if (!parent || !pane.contains(parent)) break
        container = parent
      }
      return container && pane.contains(container) ? text(container) : text(pane)
    } catch {
      return ''
    }
  })()`).catch(() => '')
}

export interface CanvasWordFacts {
  /** 读数是否成功（CDP 求值失败时 false，text_has_canvas 为 null——判定按 not_run 处理）。 */
  read_ok: boolean
  /** 主窗格文字（含 aria-label/title/placeholder 属性、剔除用户自己的消息气泡）里是否出现「画布」。 */
  text_has_canvas: boolean | null
  matches: string[]
  read_error?: string
}

/**
 * 会话页「画布」读数（APPNAME-01 的第三处：app1 应用卡片在屏时的对话页本体）。
 * 扫聊天主窗格（N1：data-focus-zone=chat 内的滚动区，不是第一个 viewport——那是侧栏）
 * 文字 + 窗格内全部元素的 aria-label/title/placeholder 属性，只匹配中文「画布」
 * （与 home-scan 同口径，不匹配英文 canvas）；用户自己的消息气泡（含输入的提示词）剔除。
 * 聊天主窗格没解析出唯一可见匹配 → read_ok:false + read_error（判定按 not_run 处理）。
 */
export function readCanvasWordFactsExpression(): string {
  return `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    ${chatPaneSnippet()}
    try {
      const mainPane = chatPane()
      const clone = mainPane.cloneNode(true)
      // POO-367 PFU-16: the user bubble IS the group/msg container now —
      // remove those nodes directly.
      for (const el of Array.from(clone.querySelectorAll('[class*="group/msg"]'))) {
        el.remove()
      }
      const parts = [(clone.textContent || '')]
      for (const el of mainPane.querySelectorAll('[aria-label], [title], [placeholder]')) {
        parts.push(el.getAttribute('aria-label') || '', el.getAttribute('title') || '', el.getAttribute('placeholder') || '')
      }
      const body = parts.join('\\n')
      const matches = []
      const re = /画布/g
      let m
      while ((m = re.exec(body)) !== null && matches.length < 8) {
        matches.push(body.slice(Math.max(0, m.index - 20), m.index + 22).replace(/\\s+/g, ' '))
      }
      return { read_ok: true, text_has_canvas: body.includes('画布'), matches }
    } catch (error) {
      return { read_ok: false, text_has_canvas: null, matches: [], read_error: String((error && error.message) || error).slice(0, 200) }
    }
  })()`
}

export async function readCanvasWordFacts(main: CdpSession): Promise<CanvasWordFacts> {
  return evaluate<CanvasWordFacts>(main, readCanvasWordFactsExpression()).catch((error) => ({
    read_ok: false,
    text_has_canvas: null,
    matches: [],
    read_error: redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200),
  }))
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

/** findButtonsByTexts 的读数结果（N1）：read_ok=false 表示聊天主窗格没解析出唯一可见匹配。 */
export interface CardButtonsReading {
  read_ok: boolean
  buttons: CardButtonFacts[]
  read_error?: string
}

/**
 * 按「包含请求文字」找界面卡片的按钮（action-buttons 卡的按钮没有 test id；实测模型
 * 常给按钮加 emoji 前缀，精确相等会漏），并记录卡片 DOM 标记。
 * 排除用户消息气泡里的按钮——气泡里的按钮元素会带上整条消息文字，包含请求词时会把
 * 「用户自己输入的话」误判成卡片按钮（2026-12-12 toggles 实测）。
 * N1：候选必须落在聊天主窗格（data-focus-zone=chat 的滚动区）内；窗格解析不出唯一可见
 * 匹配 → read_ok:false + buttons:[]（调用方按读数失败记 not_run，不判产品失败）；
 * 侧栏会话行的后代永不算候选（双保险）。
 */
export function findButtonsByTextsExpression(texts: readonly string[]): string {
  return `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const inUserBubble = (b) => Boolean(b.closest('[class*="group/msg"]'))
    ${chatPaneSnippet()}
    const wanted = ${JSON.stringify(texts)}
    try {
      const mainPane = chatPane()
      const out = []
      for (const b of document.querySelectorAll('button')) {
        if (inUserBubble(b)) continue
        if (inSessionRow(b)) continue
        if (!mainPane.contains(b)) continue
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
      return { read_ok: true, buttons: out }
    } catch (error) {
      return { read_ok: false, buttons: [], read_error: String((error && error.message) || error).slice(0, 200) }
    }
  })()`
}

export async function findButtonsByTexts(main: CdpSession, texts: readonly string[]): Promise<CardButtonsReading> {
  return evaluate<CardButtonsReading>(main, findButtonsByTextsExpression(texts)).catch(() => ({
    read_ok: false,
    buttons: [],
    read_error: 'CDP 求值失败（findButtonsByTexts）',
  }))
}

/**
 * 关内联卡片开关后「卡片是否渲染」的保守认定（纯函数，F21）：genui 容器有增量，
 * 或 pickDistinctButtons 从候选里挑到真实选项按钮。同时包含全部请求文字的元素
 * （卡片标题区、会话列表行标题）在 pickDistinctButtons 里落选，不算卡片。
 */
export function inlineCardRendered(
  buttons: ReadonlyArray<CardButtonFacts>,
  texts: readonly string[],
  genuiDelta: number,
): boolean {
  if (genuiDelta > 0) return true
  return pickDistinctButtons(buttons, texts).some((b) => b !== null)
}

// ------------------------------------------------------------------ request_user_input 待答卡片（APPSKILL-09 实测补充）

/** 会话日志里的 request_user_input 工具（归一后包含即可，含 mcp__session__ 前缀原名）。 */
export function isRequestUserInputTool(name: string): boolean {
  return normalizeToolName(name).includes('request_user_input')
}

/** 跳过控件的文字（正则源，clickTextButton 直接用；只点跳过，绝不点真实选项）。 */
export const REQUEST_USER_INPUT_SKIP_SOURCE = '暂不回答|先不回答|跳过这个问题|跳过'

/** findRequestUserInputCard 的页内读数（原始件，跳过控件文字 + 选项文字）。 */
export interface RequestUserInputRawReading {
  skip_text: string | null
  option_texts: string[]
  header: string
  /** N1：聊天主窗格解析失败时的原因（skip_text 恒为 null，不能当「没有卡片」用）。 */
  read_error?: string
}

export interface RequestUserInputFacts {
  /** 跳过控件在且选项 ≥2 个才算待答卡片。 */
  pending_question: boolean
  header: string
  options: string[]
  skip_control: string | null
  /** 是否已通过跳过控件关闭（旅程不代答任何选项）。 */
  dismissed?: boolean
}

/**
 * 待答卡片判定（纯函数，单测覆盖）：页内读到跳过控件 + 至少两个选项按钮 → 待答。
 */
export function requestUserInputFacts(raw: RequestUserInputRawReading): RequestUserInputFacts {
  const pending = raw.skip_text !== null && raw.option_texts.length >= 2
  return {
    pending_question: pending,
    header: raw.header,
    options: raw.option_texts,
    skip_control: raw.skip_text,
  }
}

/**
 * 读页内的 request_user_input 待答卡片（N1：在聊天主窗格内找跳过控件，向上找含选项按钮
 * 的容器；窗格解析不出唯一可见匹配 → skip_text:null + read_error，绝不把侧栏的控件当卡片）。
 */
export function findRequestUserInputCardExpression(): string {
  return `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const inUserBubble = (b) => Boolean(b.closest('[class*="group/msg"]'))
    ${chatPaneSnippet()}
    const skipRe = new RegExp(${JSON.stringify(REQUEST_USER_INPUT_SKIP_SOURCE)})
    try {
      const mainPane = chatPane()
      let skip = null
      for (const b of mainPane.querySelectorAll('button')) {
        if (inUserBubble(b)) continue
        if (inSessionRow(b)) continue
        if (!skipRe.test(text(b))) continue
        const r = b.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) { skip = b; break }
      }
      if (!skip) return { skip_text: null, option_texts: [], header: '' }
      let container = skip.parentElement
      let optionTexts = []
      let header = ''
      for (let i = 0; i < 6 && container; i++) {
        const others = Array.from(container.querySelectorAll('button'))
          .filter((b) => b !== skip && !skipRe.test(text(b)))
          .filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
        if (others.length >= 2) {
          optionTexts = [...new Set(others.map((b) => text(b)).filter((t) => t.length > 0))].slice(0, 8)
          header = text(container).slice(0, 120)
          break
        }
        container = container.parentElement
      }
      return { skip_text: text(skip).slice(0, 40), option_texts: optionTexts, header }
    } catch (error) {
      return { skip_text: null, option_texts: [], header: '', read_error: String((error && error.message) || error).slice(0, 200) }
    }
  })()`
}

export async function findRequestUserInputCard(main: CdpSession): Promise<RequestUserInputRawReading> {
  return evaluate<RequestUserInputRawReading>(main, findRequestUserInputCardExpression())
}

/** 通过跳过控件（「暂不回答」等）关掉待答卡片；核对卡片真的没了。绝不点任何真实选项。 */
export async function dismissRequestUserInputCard(main: CdpSession): Promise<boolean> {
  const clicked = await clickTextButton(main, REQUEST_USER_INPUT_SKIP_SOURCE, { timeoutMs: 10_000 })
  if (!clicked) return false
  await sleep(1200)
  const after = await findRequestUserInputCard(main).catch(() => null)
  // N12：带 read_error 的读数（聊天主窗格解析失败）不能当作「卡片已关闭」——关闭核对
  // 必须真的读到窗格；读不到窗格时返回 false（调用方继续等轮次，最多到 TURN_TIMEOUT）。
  if (after && after.read_error) return false
  return after === null || after.skip_text === null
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
  /** shouldStop 提前收工（如 toggles 检测到 request_user_input 待答卡片并已跳过）。 */
  stopped_early?: boolean
}

export async function waitTurnEnd(
  main: CdpSession,
  opts: {
    timeoutMs?: number
    stabilityMs?: number
    minTotalMs?: number
    pollMs?: number
    onStart?: () => Promise<void> | void
    /** 每次轮询都调（读数之后）；toggles 用它轮询 request_user_input 待答卡片。 */
    onPoll?: () => Promise<void> | void
    /** 返回 true 时提前收工（不判超时）。 */
    shouldStop?: () => boolean
  } = {},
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
    if (opts.onPoll) await opts.onPoll()
    if (opts.shouldStop?.()) {
      return { reading, elapsedMs: nowMs - startMs, sawRunning: state.sawRunning, timedOut: false, stopped_early: true }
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
  // N20：service_error 文案表与 CLI 的 service_error 字段共用一份（SERVICE_ERROR_PATTERN）。
  const serviceError = SERVICE_ERROR_PATTERN.test(tail)
  const bannerish = reading.banners.length > 0 || /失败|错误|限流|rate.?limit|稍后再试|暂时无法/.test(tail.slice(-1200))
  const newAssistant = opts.before ? reading.assistantChars - opts.before.assistantChars : reading.assistantChars
  const newWebviews = opts.before ? reading.webviews.length - opts.before.webviews.length : reading.webviews.length
  const newCards = opts.before ? reading.genuiCards - opts.before.genuiCards : reading.genuiCards
  const noOutput = newAssistant <= 0 && newWebviews <= 0 && newCards <= 0
  if (opts.sawRunning) return noOutput && (bannerish || serviceError)
  return (noOutput && bannerish) || serviceError
}

// ------------------------------------------------------------------ 导航（项目、新会话、设置、首页）

/** 等主页就绪并点项目卡片，等会话区出现。设置面盖住时先收起，再经顶栏首页页签回首页。 */
export async function enterProject(main: CdpSession, projectId: string, timeoutMs = 60_000): Promise<void> {
  const cardClickable = `(() => {
    const card = document.querySelector(${JSON.stringify(SELECTORS.projectCard(projectId))})
    if (!card) return false
    // 验收账号上的项目一多（POO-391 终轮 31 张卡），目标卡常在首屏外，
    // elementFromPoint 判不可点 → 等满超时。就绪判定先滚动到卡片再量。
    if (card.scrollIntoView) card.scrollIntoView({ block: 'center' })
    const r = card.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return false
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return hit === card || card.contains(hit) || (hit && hit.contains(card)) || Boolean(hit && card.contains(hit))
  })()`
  for (let attempt = 0; attempt < 3; attempt++) {
    const ready = await evaluate<boolean>(main, cardClickable).catch(() => false)
    if (ready) break
    await closeSettings(main)
    // POO-393 U1: 顶栏常驻（项目页签也有标签条），一律走顶栏 Home 页签回首页。
    await clickSelector(main, SELECTORS.homeTab, 10_000).catch(() => undefined)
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

/** clickTextButton 注入页面的 finder 表达式（单测用 happy-dom 求值，钉住侧栏会话行排除）。 */
export function clickTextButtonFinderExpression(regexSource: string, scopedSelector = ''): string {
  return `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const inUserBubble = (b) => Boolean(b.closest('[class*="group/msg"]'))
    // N1 双保险：侧栏会话行的后代永不算文字按钮候选（行标题可能包含请求词/选项词）。
    const inSessionRow = (b) => Boolean(b.closest && b.closest(${JSON.stringify(SESSION_ROW_SELECTOR)}))
    const scope = ${JSON.stringify(scopedSelector)} ? document.querySelector(${JSON.stringify(scopedSelector)}) : document
    if (!scope) return null
    const re = new RegExp(${JSON.stringify(regexSource)})
    const buttons = Array.from(scope.querySelectorAll('button')).filter((b) => !inUserBubble(b) && !inSessionRow(b) && re.test(text(b)))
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
}

/** 点文本按钮：evaluate 找可见且未被遮挡的按钮中心点，再真实点击。返回命中的 title 属性。 */
export async function clickTextButton(
  main: CdpSession,
  regexSource: string,
  { scopedSelector = '', timeoutMs = 20_000 } = {},
): Promise<{ x: number; y: number; title: string; text: string } | null> {
  const finder = clickTextButtonFinderExpression(regexSource, scopedSelector)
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

/** 回首页（M5：先收起可能开着的设置面；POO-393 U1 起顶栏常驻，一律走顶栏首页页签）。 */
export async function openHome(main: CdpSession, timeoutMs = 30_000): Promise<void> {
  await closeSettings(main)
  await clickSelector(main, SELECTORS.homeTab, 15_000)
  // POO-430 Fix-B：等待标记从 home-apps-title 改为目录健康态（默认视图
  // strip 分区、展开视图工具栏/「全部应用」标题，顺带保留「我的应用」分区）——
  // U5 起 loading/失败相位下相位面抑制默认视图，标题标记会缺席。
  await waitFor(main, '首页分区出现（目录健康态）', timeoutMs, `Boolean(document.querySelector(${JSON.stringify(SELECTORS.homeAppsStrip)}) || document.querySelector(${JSON.stringify(SELECTORS.homeDirectoryToolbar)}) || document.querySelector(${JSON.stringify(SELECTORS.homeAllAppsTitle)}) || document.querySelector(${JSON.stringify(SELECTORS.homeMyApps)}))`)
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
 * 客户端形态判定（镜像 launch.ts 私有的 isClientShapedCommand：launch.ts 不导出它，
 * 这里复刻同一过滤——命令行像 Electron 客户端、带启动器固定的调试端口参数、且以本实例
 * marker 路径结尾。两处逻辑必须保持一致，单测钉住）。
 */
export function isClientShapedCommandLine(command: string, marker: string): boolean {
  return (command.includes('Electron') || command.includes('electron') || command.includes('.bin/electron'))
    && / --remote-debugging-port=\d+/.test(command)
    && command.endsWith(marker)
}

export interface RestartOwnershipInput {
  /** processesWithMarker(marker) 的结果（主进程行，已排除 --type= 辅助进程）。 */
  marker_rows: ReadonlyArray<{ pid: number; command: string }>
  session_pid: number
  marker: string
  /** session.pid 的当前命令行；进程不在（或读不到）时为 null。 */
  session_pid_command: string | null
}

export interface RestartOwnershipFacts {
  client_shaped_rows: number
  pid_matches_client_shaped: boolean
  session_pid_alive_with_marker: boolean
  /** 综合判定：旧实例的主进程确认还活着（只认带本实例 marker 的客户端形态进程）。 */
  main_alive: boolean
}

/**
 * 重启归属判定（纯函数，单测覆盖；镜像 launch.ts 终止路径的 mainAlive 逻辑）：
 * session.json 可能过期——端口后面现在可能是别人的客户端。只有当「客户端形态、命令行以
 * 本实例 marker 结尾的进程里有一个 pid === session.pid」，或 session.pid 还活着且命令行带
 * marker 时，才认定这个实例还在跑、允许对它发退出。
 */
export function restartOwnershipFacts(input: RestartOwnershipInput): RestartOwnershipFacts {
  const shaped = input.marker_rows.filter((row) => isClientShapedCommandLine(row.command, input.marker))
  const pidMatches = shaped.some((row) => row.pid === input.session_pid)
  const aliveWithMarker = input.session_pid_command !== null && input.session_pid_command.includes(input.marker)
  return {
    client_shaped_rows: shaped.length,
    pid_matches_client_shaped: pidMatches,
    session_pid_alive_with_marker: aliveWithMarker,
    main_alive: pidMatches || aliveWithMarker,
  }
}

/** 某 pid 的当前命令行；进程不存在时返回 null（ps 一次全量，避免逐 pid 探测）。 */
function commandLineOfPid(pid: number): string | null {
  const rows = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout ?? ''
  for (const line of rows.split('\n')) {
    const trimmed = line.trim()
    const at = trimmed.indexOf(' ')
    if (at <= 0) continue
    if (Number(trimmed.slice(0, at)) === pid) return trimmed.slice(at + 1)
  }
  return null
}

/** Electron 二进制解析（消息与 launch.ts 的 ELECTRON_MISSING 同口径；私有复刻）。 */
function resolveElectronBin(repoRoot: string): string {
  const real = join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
  if (existsSync(real)) return real
  const shim = join(repoRoot, 'node_modules', '.bin', 'electron')
  if (existsSync(shim)) return shim
  throw new LiveAdminError('ELECTRON_MISSING', `Electron 可执行文件不存在（${real} 与 ${shim} 都没有）`, 1, '先在仓库根执行 bun install。')
}

export interface RestartFailureArtifactsInput {
  sessionFile: string
  instanceDir: string
  oldPid: number
  childPid: number | null
  newPort: number
  error: unknown
  /** 是否已经发出退出指令（menuQuit 已执行）。没发过 → 旧实例还在跑，不动 session.json。 */
  quitSent: boolean
  /** 客户端形态、带本实例 marker 的进程行数（>0 = 旧实例还在，不改名——改了名反而撒谎）。 */
  oldInstanceAliveRows: number
  /** 已经落过盘（幂等）。 */
  alreadyRecorded?: boolean
}

/**
 * N6：重启失败的诚实收尾（IO 集中在这里，单测用临时目录钉住行为）——
 * 旧实例已按 session.json 退出（quitSent 且客户端形态进程数=0）而本次重启没完成时：
 * 把 session.json 改名为 session.json.restart-failed（不再指向死 pid），并把失败写入
 * run/restart-failure.json（尽力而为，不掩盖原始错误）。返回是否真的落了盘。
 * 没发过退出、旧实例还在跑、或已经记录过 → 什么都不动，返回 false。
 */
export function recordRestartFailureArtifacts(input: RestartFailureArtifactsInput): boolean {
  if (input.alreadyRecorded) return false
  if (!input.quitSent) return false
  if (input.oldInstanceAliveRows > 0) return false
  try { renameSync(input.sessionFile, `${input.sessionFile}.restart-failed`) } catch { /* 改不了就留着，restart-failure.json 里有说明 */ }
  try {
    writePrivateJson(join(input.instanceDir, 'run', 'restart-failure.json'), {
      at: new Date().toISOString(),
      old_pid: input.oldPid,
      child_pid: input.childPid,
      debug_port: input.newPort,
      error: redactSecrets(input.error instanceof Error ? input.error.message : String(input.error)).slice(0, 400),
      note: '旧实例已按 session.json 退出，但本次重启未完成；session.json 已改名为 session.json.restart-failed，重新 launch 即可',
    })
  } catch { /* 尽力而为 */ }
  return true
}

/**
 * 保留实例目录的重启（port 自 restart-preserve.ts 探针）：
 * ① 归属预检：session.json 可能过期——必须先确认「带本实例 marker 的客户端形态进程、
 *    pid === session.pid」还在跑，否则抛 RESTART_INSTANCE_NOT_RUNNING，什么都不动
 *    （不连接、不退出、不拉起——避免把别人现在监听该端口的客户端退出掉）；
 * ② Electron 二进制预检（缺失抛 ELECTRON_MISSING）——退出之前确认拉得起来；
 * ③ 端口预检 --new-port 空闲（被占用直接失败，不动任何东西——否则可能连去别的实例，
 *    之后的 stop 会退出那个实例）→ CDP menuQuit 干净退出 → 等进程消失（只认客户端形态、
 *    命令行以 marker 结尾的进程）→ 同一套隔离环境原地拉起 → 从本次拉起的 stderr 增量里
 *    核对 `DevTools listening on ws://127.0.0.1:<newPort>/` 确认归属 → 才更新 session.json
 *    的 pid / debug_port / cdp_ws_url（统一落盘入口，0600）。
 * 失败清理自己拉起的进程；SIGINT/SIGTERM 只终止本次拉起的子进程；旧实例已退出而拉起失败时，
 * 把 session.json 改名为 session.json.restart-failed（不再指向死 pid）并把失败写入
 * run/restart-failure.json（尽力而为）。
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
  // ① 归属预检：必须在退出旧进程之前——session.json 过期（实例已死、端口被别人占用）就什么都不动。
  const ownership = restartOwnershipFacts({
    marker_rows: processesWithMarker(session.marker),
    session_pid: session.pid,
    marker: session.marker,
    session_pid_command: commandLineOfPid(session.pid),
  })
  if (!ownership.main_alive) {
    throw new LiveAdminError(
      'RESTART_INSTANCE_NOT_RUNNING',
      `重启预检：session.json 指向的实例不在跑（pid=${session.pid}，带本实例 marker 的客户端形态进程=${ownership.client_shaped_rows} 个，pid 命中=${ownership.pid_matches_client_shaped}，pid 活着且带 marker=${ownership.session_pid_alive_with_marker}）。为避免退出别人的客户端，本次重启不做任何动作`,
      1,
      '先确认实例状态（launch.ts stop --all --dry-run 只读看清单，见 journeys/README.md「收尾核对（POO-596）」；或 ps），或重新 launch 生成新 session.json。',
    )
  }
  // ② Electron 二进制预检：退出之前确认拉得起来，别把实例停了却无法原地拉起。
  const electronBin = resolveElectronBin(repoRoot)
  // ③ 端口预检：必须在退出旧进程之前——被占用就什么都不动。
  if (!(await isPortFree(newPort))) {
    throw new LiveAdminError(
      'RESTART_PORT_NOT_FREE',
      `--new-port ${newPort} 已被占用（疑似另一个实例的调试端口）。为避免连错实例，本次重启不做任何动作；换一个空闲端口再试`,
      1,
      '用 lsof -nP -iTCP:<端口> -sTCP:LISTEN 看占用者。',
    )
  }
  // SIGINT/SIGTERM：只终止本函数拉起的子进程，然后退出（130）。
  let child: ReturnType<typeof spawn> | null = null
  let stderrFd: number | null = null
  // N6：menuQuit 是否已发出；失败事实是否已落盘（幂等）。
  let quitSent = false
  let failureRecorded = false
  const killSpawnedAndExit = (): void => {
    if (child?.pid) { try { process.kill(child.pid, 'SIGTERM') } catch { /* 已经退了 */ } }
    setTimeout(() => {
      if (child?.pid) { try { process.kill(child.pid, 'SIGKILL') } catch { /* 已经退了 */ } }
      process.exit(130)
    }, 1500)
  }
  /** 客户端形态、命令行以本实例 marker 结尾的进程行数（0 = 旧实例已退出）。 */
  const clientShapedRowCount = (): number =>
    processesWithMarker(session.marker).filter((row) => isClientShapedCommandLine(row.command, session.marker)).length
  /** N6：失败收尾（幂等）——旧实例已按 session.json 退出而本次重启没完成时改名 + 落盘。 */
  const recordFailure = (error: unknown): void => {
    if (recordRestartFailureArtifacts({
      sessionFile,
      instanceDir,
      oldPid: session.pid,
      childPid: child?.pid ?? null,
      newPort,
      error,
      quitSent,
      oldInstanceAliveRows: clientShapedRowCount(),
      alreadyRecorded: failureRecorded,
    })) failureRecorded = true
  }
  const signalHandler = (signal: NodeJS.Signals): void => {
    info(`重启收到 ${signal}：终止本次拉起的子进程（${child?.pid ?? '尚未拉起'}）后退出`)
    // N6：SIGINT/SIGTERM 落在「已发退出」与「拉起完成」之间时旧实例可能已经退出——
    // 先按既有约定把失败事实落盘（session.json 改名 + restart-failure.json），再退出。
    recordFailure(new Error(`重启期间收到 ${signal}，旧实例已退出而本次重启未完成`))
    killSpawnedAndExit()
  }
  process.on('SIGINT', signalHandler)
  process.on('SIGTERM', signalHandler)
  try {
    const { cdp, main } = await connectMain(session)
    try {
      // N19：menuQuit 的回执在客户端真正退出时可能永远不回来（CDP 连接先断开）。
      // 「已发出退出」必须在派发那一刻就成立，不能等 evaluate 完成——否则信号/错误落在
      // menuQuit 往返窗口里时 quitSent 仍是 false，recordFailure 会被跳过，旧实例实际已退出
      // 而 session.json 还指着死 pid（不诚实的状态）。误置的代价由 oldInstanceAliveRows 兜住：
      // 客户端形态进程还在跑 → 不改名不落盘（改了名反而撒谎）。
      const quitRequest = evaluate(main, '(() => { window.electronAPI.menuQuit(); return true })()')
      quitSent = true
      try {
        await quitRequest
      } catch { /* 客户端已退出导致连接断开属预期；下面的等待退出循环会如实观察进程 */ }
    } finally {
      cdp.close()
    }
    let exited = false
    for (let i = 0; i < 60; i++) {
      // 只认客户端形态、命令行以本实例 marker 结尾的进程（带 marker 字样的编辑器等不算）。
      const rows = processesWithMarker(session.marker).filter((row) => isClientShapedCommandLine(row.command, session.marker))
      if (rows.length === 0) {
        exited = true
        break
      }
      await sleep(500)
    }
    if (!exited) throw new CdpError(`重启：旧进程 30 秒内未退出（pid=${session.pid}）`)
    await sleep(1500)

    const env = buildChildEnv(process.env as Record<string, string | undefined>, instanceDir, instance)
    const stderrFile = join(instanceDir, 'run', 'client-stderr-restart.log')
    ensureDir(join(instanceDir, 'run'))
    // 记录本次 spawn 前的文件长度：只在新进程写入的增量里找 DevTools 监听行，确认归属。
    let previousLength = 0
    try { previousLength = statSync(stderrFile).size } catch { previousLength = 0 }
    stderrFd = openSync(stderrFile, 'a', 0o600)
    child = spawn(electronBin, [`--remote-debugging-port=${newPort}`, session.marker], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', stderrFd, stderrFd],
      detached: true,
    })
    child.unref()
    try {
      // POO-596 D1：实例台账（run/instance.json）——spawn 拿到 pid 之后写一次；写失败即失败
      // （LEDGER_WRITE_FAILED 走下面 catch 的失败清理：SIGTERM/SIGKILL 自己拉起的进程），
      // 绝不静默留一个 stop 收不到的实例。
      writeInstanceLedger(buildInstanceLedger({
        startedBy: 'apps-refactor.restart-preserve',
        instanceDir,
        marker: session.marker,
        pid: child.pid as number,
        debugPort: newPort,
        repoRoot,
        instance,
      }))
      // ④ 归属确认：约 200 秒内，本次 spawn 之后的 stderr 增量里必须出现本端口的监听行。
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
      // 失败时清理自己拉起的进程（别留一个连不上也停不掉的孤儿）；失败事实由外层统一落盘。
      try { process.kill(child.pid as number, 'SIGTERM') } catch { /* 已经退了 */ }
      await sleep(1500)
      try { process.kill(child.pid as number, 'SIGKILL') } catch { /* 已经退了 */ }
      throw error
    }
  } catch (error) {
    // N6：信号注册之后的任何失败路径（connectMain/menuQuit 求值、等待退出、拉起 try 之前的
    // 准备工作、归属确认失败）都按既有约定诚实收尾：旧实例已退出时 session.json 不能继续指向
    // 死 pid（改名让「实例没在跑」变成诚实状态）并写 run/restart-failure.json（尽力而为，
    // 不掩盖原始错误）。旧实例还在跑时不动 session.json（改了名反而撒谎）。
    recordFailure(error)
    throw error
  } finally {
    process.off('SIGINT', signalHandler)
    process.off('SIGTERM', signalHandler)
    // 子进程已持有自己的 fd 副本，父进程这关掉。
    if (stderrFd !== null) closeSync(stderrFd)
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
