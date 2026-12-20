// POO-430 首页改版集中验收 — 旅程 CLI（真实实例，只连接不启动；启动/登录由 launch.ts + login.ts 负责）。
// 子命令：
//   run  连一个已登录的隔离客户端，按 --section 跑对应验收段：
//        enterprise — hero 问候语 → 应用图标条默认视图/展开/收起 → 创建项目并发一条短消息 →
//        继续上次横卡（出现/继续按钮/整卡点击都落最近会话）→ 工作卡悬停 ⋯ 菜单（置顶重排网格/
//        取消置顶恢复）→ 项目设置与成员意图链 → 整页截图；
//        personal — 切到个人空间（账号菜单 → 切换空间 → 个人条目；弹确认框就点「停止并切换」；
//        空间列表没有个人条目时按环境 skip，个人段断言按现状记录不判 FAIL）→ 个人首页（无成员
//        显示、⋯ 无「成员」项）→ 种新用户状态验引导卡（step1 与关闭、重挂不出现）→ 个人应用条
//        （只有「我的」分组或 stripEmpty）→ 整页截图。
//
// 用法（在仓库根，实例先用 launch.ts 起好、login.ts 登录好）：
//   bun apps/electron/e2e/live-admin/journeys/home-redesign.ts run \
//     --instance 907 --instance-root /Users/<你>/polo-acceptance-907 \
//     --evidence-dir <工作树之外的目录> --section enterprise
//   （personal 段要求该实例当前登录的是个人账号——独立实例或重登后单独跑一次 --section personal）
//
// 只引用 ../cdp.ts、../launch.ts、apps-refactor-lib.ts 与 apps-refactor-space-lib.ts
// （全部只读使用，不改它们）；不改任何产品代码。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets、文件 0600；
// 证据目录必须在工作树之外；不启动/不停止实例；真实模型调用只发一条、失败不重试。
//
// 断言纪律（POO-430 验收）：结构断言（testid/存在性/DOM 顺序）优先；确需文案的
// （问候语词、「上次」前缀、菜单项文案）从 packages/shared/src/i18n/locales/<lang>.json
// 读取（语言经页面 localStorage 的 i18nextLng 探测，文件按注册表回退），不在脚本里硬编码中文。
// 验收产物（evidence 目录 <E>/home-redesign/ 下）：steps/<步>/result.json、
// home-redesign-01..05 五张指定截图、summary.json（每步落盘）、report.txt（PASS/FAIL 汇总）。

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  clickAt,
  clickSelector,
  evaluate,
  redactSecrets,
  screenshot,
  sleep,
  typeInto,
  waitFor,
  type CdpSession,
} from '../cdp.ts'
import { assertOutsideRepo, LiveAdminError, type SessionInfo } from '../launch.ts'
import {
  connectMain,
  defaultRepoRoot,
  ensureDir,
  readSessionPointer,
  readThread,
  screenshotTo,
  sendMessage,
  turnFailed,
  typeComposer,
  waitTurnEnd,
  writePrivateJson,
  currentSessionId,
  TURN_TIMEOUT_MS,
  type SessionPointer,
  type ThreadReading,
} from './apps-refactor-lib.ts'
import { goHome, SPACE_SELECTORS } from './apps-refactor-space-lib.ts'

// ------------------------------------------------------------------ 常量与选择器

const LOG_PREFIX = '[home-redesign-journey]'
const STAGING_HOSTNAME = 'staging.admin.z-h-ai.com'
const STEP_SCHEMA_VERSION = 1

/**
 * 发进新项目会话的首条消息（按 locale 语言选择；等回复完成，会话标题通常取首条消息）。
 * 自包含、一句话能答完、明令不追问不调工具——真机首跑（staging 模型）把任务型文案
 * 「验收：首页继续卡」当成任务，反问了一张交互问题卡，轮次停在等人回答、永不结束，
 * 被误判 TURN_TIMEOUT；自包含问句从源头避免。
 */
export function acceptanceMessage(language: string): string {
  const base = language.toLowerCase().split('-')[0] ?? ''
  return base === 'zh'
    ? '请直接用一句话回答：1+1 等于几？不要提问、不要调用任何工具。'
    : 'Answer with a single short sentence: what is 1+1? Do not ask any questions and do not call any tools.'
}

/** 创建的验收项目名（默认带时间戳，保证目录里唯一、断言可按名定位）。 */
function defaultProjectName(now = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `poo430-home-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/** 本旅程用到的 DOM 选择器（全部从 HomePage.tsx / 相关组件源码的 data-testid 核实）。 */
export const HOME_SELECTORS = {
  /** 页面根（整页截图与「成员行不存在」扫描的范围）。 */
  homeHub: '[data-testid="home-app-hub"]',
  /** hero 问候语（页面合法地有多个 h1——侧栏「所有会话」、顶栏空间名都是 h1；hero 只是其一）。 */
  heroTitle: '[data-testid="home-directory-title"]',
  heroSection: '[data-testid="home-quick-access-section"]',
  /** 个人空间的圈子入口（个人口吻的结构信号，enterprise 不渲染）。 */
  circlesLink: '[data-testid="home-circles-link"]',
  /** 继续上次横卡。 */
  continueCard: '[data-testid="home-continue-card"]',
  continueLast: '[data-testid="home-continue-last"]',
  continueAction: '[data-testid="home-continue-action"]',
  /** 引导卡（POO-430 U5 HOME2-07）。 */
  guideCard: '[data-testid="home-guide-card"]',
  guideClose: '[data-testid="home-guide-close"]',
  guideStep: (n: number): string => `[data-testid="home-guide-step-${n}"]`,
  /** 项目区与工作卡。 */
  projectsSection: '[data-testid="home-projects"]',
  projectCardAny: '[data-testid="home-project-card"]',
  projectCard: (projectId: string): string =>
    `[data-testid="home-project-card"][data-product-space-id="${projectId}"]`,
  projectLast: '[data-testid="home-project-last"]',
  projectChats: '[data-testid="home-project-chats"]',
  projectResume: '[data-testid="home-project-resume"]',
  /** 卡片悬停 ⋯ 菜单（Radix DropdownMenu，portal 渲染）。 */
  cardMenu: '[data-testid="home-project-menu"]',
  menuPin: '[data-testid="home-project-menu-pin"]',
  menuRename: '[data-testid="home-project-menu-rename"]',
  menuSettings: '[data-testid="home-project-menu-settings"]',
  menuMembers: '[data-testid="home-project-menu-members"]',
  menuItem: '[role="menu"] [role="menuitem"]',
  /** 应用区：默认视图 strip / 展开视图工具栏。 */
  appsStrip: '[data-testid="home-apps-strip"]',
  appsStripEmpty: '[data-testid="home-apps-strip-empty"]',
  appsStripMineLabel: '[data-testid="home-apps-strip-mine-label"]',
  appsStripItemAny: '[data-testid^="home-apps-strip-item-"]',
  appsOpenAll: '[data-testid="home-apps-open-all"]',
  appsCollapse: '[data-testid="home-apps-collapse"]',
  allAppsTitle: '[data-testid="home-all-apps-title"]',
  directoryToolbar: '[data-testid="home-directory-toolbar"]',
  myApps: '[data-testid="home-my-apps"]',
  /** 创建项目（App 托管的同一个 CreateProjectDialog）。 */
  createButton: '[data-testid="home-project-create"]',
  createDialog: '[data-testid="create-project-dialog"]',
  createNameInput: '[data-testid="create-project-name-input"]',
  createSubmit: '[data-testid="create-project-submit"]',
  createClose: '[data-testid="create-project-close"]',
  /** 项目设置意图链（ProjectTabSidebar 的设置对话框）。 */
  settingsDialog: '[data-testid="project-tab-settings-dialog"]',
  settingsView: '[data-testid="project-settings-view"]',
  settingsName: '[data-testid="project-settings-name"]',
  /** 成员意图链（ChatPage 的成员面板）。 */
  membersPanel: '[data-testid="project-members-panel"]',
  membersClose: '[data-testid="project-members-close"]',
  /** 项目 Tab 侧栏头（证明意图落进了项目 Tab）。 */
  projectSidebarHeader: '[data-testid="project-tab-sidebar-header"]',
  /** 顶栏首页页签（TabShell 返回首页按钮）。 */
  homeTab: '[data-testid="topbar-home-tab"]',
  /** 会话输入框与发送按钮（与 apps-refactor-lib SELECTORS 一致，zh 客户端文案）。 */
  composer: '[contenteditable="true"]',
} as const

// ------------------------------------------------------------------ i18n（从仓库 locale json 读文案）

/** i18next 语言键探测：优先 localStorage 的 i18nextLng（setupI18n 的 lookupLocalStorage），退 navigator.language。 */
const LANGUAGE_PROBE_EXPRESSION = `(() => ({
  lng: window.localStorage.getItem('i18nextLng'),
  nav: (navigator && navigator.language) || '',
}))()`

export interface LocaleBundle {
  language: string
  file: string
  primary: Record<string, string>
  fallback: Record<string, string>
}

/** 语言 → locale 文件候选（精确 → 基础语言 → en），与 setupI18n 的注册表回退同方向。 */
export function localeFileCandidates(language: string): string[] {
  const normalized = language.trim().replaceAll('_', '-')
  const base = normalized.split('-')[0] ?? ''
  const out: string[] = []
  for (const candidate of [normalized, base, 'en']) {
    if (candidate && !out.includes(candidate)) out.push(candidate)
  }
  return out
}

/**
 * 从仓库读 locale 字典（验收构建由本工作树构建，仓库 locale 与客户端实际文案一致）。
 * 找不到任何文件按环境错误退出（宁可不做，也不拿错语言判 FAIL）。
 */
export function loadLocaleBundle(repoRoot: string, language: string): LocaleBundle {
  const dir = join(repoRoot, 'packages', 'shared', 'src', 'i18n', 'locales')
  let fallback: Record<string, string> = {}
  const fallbackFile = join(dir, 'en.json')
  if (existsSync(fallbackFile)) {
    try { fallback = JSON.parse(readFileSync(fallbackFile, 'utf8')) as Record<string, string> } catch { fallback = {} }
  }
  for (const candidate of localeFileCandidates(language)) {
    const file = join(dir, `${candidate}.json`)
    if (!existsSync(file)) continue
    const primary = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>
    return { language: candidate, file, primary, fallback }
  }
  throw new LiveAdminError('LOCALE_FILE_MISSING', `locale 文件没找到（语言 ${language}，目录 ${dir}）`, 1)
}

/** 读取一个键：主语言字典优先，en 兜底，都没有返回 null（调用方决定是否致命）。 */
export function localeRaw(bundle: LocaleBundle, key: string): string | null {
  return bundle.primary[key] ?? bundle.fallback[key] ?? null
}

/** 必需键：缺失直接抛（断言面写错键名要立刻暴露，不是悄悄放行）。 */
function requireKey(bundle: LocaleBundle, key: string): string {
  const value = localeRaw(bundle, key)
  if (value === null) throw new LiveAdminError('LOCALE_KEY_MISSING', `locale 键缺失：${key}（${bundle.file}）`, 1)
  return value
}

/** i18next 插值：{{name}} 形式；未知占位原样保留（读数证据能看到模板没被替换）。 */
export function interpolate(template: string, vars: Record<string, string | number> = {}): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match)
}

/** 复数后缀候选（本旅程只碰 count 类键；zh/ja/ko 单数复数同形 → other）。 */
export function pluralSuffixCandidates(language: string, count: number): string[] {
  const base = language.toLowerCase().split('-')[0] ?? ''
  if (['zh', 'ja', 'ko', 'th', 'vi'].includes(base)) return ['other']
  return count === 1 ? ['one', 'other'] : ['other', 'one']
}

/** 带计数文案（home.projects.memberCount 之类）：复数后缀键优先，基础键兜底。 */
export function localeCountText(bundle: LocaleBundle, key: string, count: number): string {
  for (const suffix of pluralSuffixCandidates(bundle.language, count)) {
    const value = localeRaw(bundle, `${key}_${suffix}`)
    if (value !== null) return interpolate(value, { count })
  }
  return interpolate(requireKey(bundle, key), { count })
}

/** 计数文案 → 匹配正则（{{count}} → \d+，其余按字面量转义），用于「页面上出现过成员行」判定。 */
export function localeCountPattern(bundle: LocaleBundle, key: string): RegExp | null {
  const template = localeRaw(bundle, `${key}_other`) ?? localeRaw(bundle, key)
  if (template === null) return null
  const escaped = template
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace('\\{\\{count\\}\\}', '\\d+')
  return new RegExp(escaped)
}

// ------------------------------------------------------------------ 纯函数：问候语与置顶次序

export type GreetingKey = 'home.greeting.morning' | 'home.greeting.afternoon' | 'home.greeting.evening'

/** 与产品 home-greeting.ts 同一条分段：0-11 早、12-17 午、≥18 晚（设备本地钟）。 */
export function greetingKeyForHour(hour: number): GreetingKey {
  if (hour < 12) return 'home.greeting.morning'
  if (hour < 18) return 'home.greeting.afternoon'
  return 'home.greeting.evening'
}

/** 与产品 formatHomeGreetingName 同一条拼法：zh「，」、ja「、」、其余 ", "。 */
export function composeGreeting(greeting: string, name: string, language: string): string {
  if (!name) return greeting
  const normalized = language.toLowerCase()
  const separator = normalized.startsWith('zh') ? '，' : normalized.startsWith('ja') ? '、' : ', '
  return `${greeting}${separator}${name}`
}

/**
 * 置顶次序判定（纯函数，PinOrderVerdict）：
 * - pin_passed：置顶后验收项目是网格第一张（sortProjectDirectory 置顶组排最前）；
 * - unpin_passed：取消置顶后网格首位 ∈ {置顶前首位, 被置顶项目} 二者之一（POO-430
 *   Fix-C journey 修正——网格次序是访问序：被置顶项目若本就是最新访问的，取消置顶
 *   后仍居首是 sortProjectDirectory 的正确行为，不是「没恢复」；只有首位既不是置顶
 *   前首位、也不是被置顶项目才算恢复失败）。首项文字的 label flip（菜单文案回到
 *   「置顶」）由 stepHoverMenuPin 另行断言。
 */
export interface PinOrderVerdict {
  pin_passed: boolean
  unpin_passed: boolean
  before_first: string | null
  pinned_first: string | null
  unpinned_first: string | null
  project_was_first_before: boolean
}

export function judgePinOrder(before: string[], pinned: string[], unpinned: string[], projectId: string): PinOrderVerdict {
  const beforeFirst = before[0] ?? null
  const pinnedFirst = pinned[0] ?? null
  const unpinnedFirst = unpinned[0] ?? null
  const projectWasFirst = beforeFirst === projectId
  return {
    pin_passed: pinnedFirst === projectId,
    unpin_passed: unpinnedFirst === beforeFirst || unpinnedFirst === projectId,
    before_first: beforeFirst,
    pinned_first: pinnedFirst,
    unpinned_first: unpinnedFirst,
    project_was_first_before: projectWasFirst,
  }
}

// ------------------------------------------------------------------ 步骤结果与报告

export interface StepOutcome {
  name: string
  passed: boolean
  code?: string
  note?: string
  elapsed_seconds?: number
  [key: string]: unknown
}

interface RunContext {
  main: CdpSession
  bundle: LocaleBundle
  dir: string
  steps: Record<string, StepOutcome>
  summary: Record<string, unknown>
  turnTimeoutMs: number
  projectName: string
  projectId: string | null
  sessionId: string | null
  /** switch-personal-space 传给后续个人段步骤的跳过语义：空间列表没有个人条目（或已在个人
   * 空间无需切换的环境例外）时置位——个人段其余步骤按企业空间现状记录、不判 FAIL。 */
  personalSpaceSkip: { skipped: boolean; reason: string | null }
  persist: () => void
}

function info(message: string): void {
  console.error(`${LOG_PREFIX} ${message}`)
}

/** 跑一步：正常结束按返回值落盘；抛错按 STEP_ERROR 落盘（含失败现场截图），不中断后续步。 */
async function runStep(ctx: RunContext, name: string, fn: (stepDir: string) => Promise<Omit<StepOutcome, 'name' | 'passed'> & { passed: boolean }>): Promise<boolean> {
  const stepDir = join(ctx.dir, 'steps', name)
  ensureDir(stepDir)
  const start = Date.now()
  info(`步骤 ${name} 开始`)
  let outcome: StepOutcome
  try {
    const fields = await fn(stepDir)
    outcome = { name, ...fields }
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    await screenshotTo(ctx.main, stepDir, 'step-error').catch(() => undefined)
    outcome = { name, passed: false, code: 'STEP_ERROR', error: message }
  }
  outcome.elapsed_seconds = Math.round((Date.now() - start) / 1000)
  ctx.steps[name] = outcome
  writePrivateJson(join(stepDir, 'result.json'), outcome)
  ctx.persist()
  info(`步骤 ${name} ${outcome.passed ? 'PASS' : `FAIL（${outcome.code ?? '?'}）`}`)
  return outcome.passed
}

// ------------------------------------------------------------------ 页面助手（复用 cdp.ts 原语的小包装）

/** 通用表达式：元素存在且可见（有非零矩形）。 */
const visibleExpression = (selector: string): string => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)})
  if (!el) return false
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.height > 0
})()`

/** 等元素可见（每 300ms 轮询 visibleExpression，超时返回 false）——首页可能仍在渲染，卡片晚几百毫秒出现。 */
async function waitForVisible(main: CdpSession, selector: string, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await evaluate<boolean>(main, visibleExpression(selector)).catch(() => false)) return true
    if (Date.now() >= deadline) return false
    await sleep(300)
  }
}

/**
 * 等验收工作卡可见，等待中带「回首页」刷新触发（POO-430 真机实证：目录事实已就绪
 * 但首页网格渲染滞后 >15s，需一次回首页刷新才跟上）。每 400ms 轮询可见性，至多 20s；
 * 在约 1/3 与 2/3 窗口处各做一次 goHome 触发（与 waitForProjectInDirectory 同款：
 * goHome 点 topbar-home-tab 并等首页就绪，就绪后继续轮询可见性）。超时返回 false，
 * 由调用方报 WORK_CARD_MISSING。
 */
async function waitForWorkCardWithRefresh(ctx: RunContext, selector: string, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  const refreshAt = [Date.now() + Math.round(timeoutMs / 3), Date.now() + Math.round((timeoutMs * 2) / 3)]
  let refreshed = 0
  for (;;) {
    if (await evaluate<boolean>(ctx.main, visibleExpression(selector)).catch(() => false)) return true
    if (Date.now() >= deadline) return false
    if (refreshed < refreshAt.length && Date.now() >= refreshAt[refreshed]) {
      refreshed++
      await goHome(ctx.main).catch(() => undefined)
      await sleep(800)
      continue
    }
    await sleep(400)
  }
}

/**
 * 把元素滚进视口再真实点击（clickSelector 不滚动；工作卡/创建按钮可能在折叠线以下，
 * center 落在视口外时 elementFromPoint 拿不到元素会一直「被遮挡」）。apps-refactor-upgrade
 * 的 clickRectWithScroll 同款做法，并带轮询（卡片可能还在挂载，等它出现）。
 */
async function clickSelectorWithScroll(main: CdpSession, selector: string, timeoutMs = 20_000): Promise<{ x: number; y: number }> {
  const scrollExpr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' }); return true })()`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let rect = await rectOf(main, selector)
    if (!rect || rect.covered) {
      await evaluate(main, scrollExpr).catch(() => undefined)
      await sleep(600)
      rect = await rectOf(main, selector)
    }
    if (rect && !rect.covered) {
      await clickAt(main, rect.x, rect.y)
      return { x: rect.x, y: rect.y }
    }
    if (Date.now() >= deadline) {
      throw new LiveAdminError('CLICK_TARGET_UNAVAILABLE', `点击目标不可用（不在或被遮挡）：${selector}`, 1)
    }
    await sleep(500)
  }
}

interface RectResult { x: number; y: number; covered: boolean }

/** 元素中心点 + 遮挡判定（cdp.ts rectExpression 同款读数，只是不等待）。 */
async function rectOf(main: CdpSession, selector: string): Promise<RectResult | null> {
  return evaluate<RectResult | null>(main, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return null
    const x = r.x + r.width / 2
    const y = r.y + r.height / 2
    const hit = document.elementFromPoint(x, y)
    const covered = !(hit === el || el.contains(hit) || (hit && hit.contains(el)))
    return { x, y, covered }
  })()`)
}

/** 真实悬停：滚进视口 → mouseMoved 到元素中心（不按下）。悬停面（继续按钮/⋯）靠它显形。 */
async function hoverSelector(main: CdpSession, selector: string): Promise<{ x: number; y: number }> {
  await evaluate(main, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' }); return true })()`).catch(() => undefined)
  await sleep(500)
  const rect = await waitFor<RectResult | null>(main, `可悬停的 ${selector}`, 10_000, rectExpressionOf(selector), 250)
  if (!rect || rect.covered) throw new LiveAdminError('HOVER_TARGET_UNAVAILABLE', `悬停目标不可用：${selector}`, 1)
  await main.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, button: 'left', clickCount: 0, pointerType: 'mouse' }, main.sessionId)
  await sleep(500)
  return { x: rect.x, y: rect.y }
}

const rectExpressionOf = (selector: string): string => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)})
  if (!el) return null
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  const x = r.x + r.width / 2
  const y = r.y + r.height / 2
  const hit = document.elementFromPoint(x, y)
  const covered = !(hit === el || el.contains(hit) || (hit && hit.contains(el)))
  return { x, y, covered }
})()`

/** 发 Escape（关 Radix 菜单/对话框用）。 */
async function pressEscape(main: CdpSession): Promise<void> {
  const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key }, main.sessionId)
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, main.sessionId)
  await sleep(600)
}

/** 整页截图（captureBeyondViewport: true——首页内容可能超出一屏）。 */
async function screenshotFullPage(main: CdpSession, file: string): Promise<number> {
  const shot = await main.cdp.send<{ data: string }>(
    'Page.captureScreenshot',
    { format: 'png', captureBeyondViewport: true },
    main.sessionId,
    30_000,
  )
  const bytes = Buffer.from(shot.data, 'base64')
  writeFileSync(file, bytes, { mode: 0o600 })
  return bytes.length
}

/** 指定名截图（验收流程按文件名取证据；失败只记日志不炸步骤）。 */
async function screenshotNamed(ctx: RunContext, fileName: string, fullPage = false): Promise<string | null> {
  const file = join(ctx.dir, fileName)
  try {
    ensureDir(ctx.dir)
    if (fullPage) await screenshotFullPage(ctx.main, file)
    else await screenshot(ctx.main, file)
    return file
  } catch (error) {
    info(`截图失败 ${fileName}：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 120)}`)
    return null
  }
}

/** 重载 renderer（种完 localStorage 后让首页重读设备状态）：Page.reload 后等顶栏回来。 */
async function reloadRenderer(main: CdpSession): Promise<void> {
  await main.cdp.send('Page.enable', {}, main.sessionId).catch(() => undefined)
  await main.cdp.send('Page.reload', { ignoreCache: false }, main.sessionId)
  await waitFor(main, '重载后顶栏首页页签出现', 60_000, visibleExpression(HOME_SELECTORS.homeTab), 600)
  await sleep(1200)
}

/**
 * 种「新用户」设备状态（引导卡判定面）：删 visit-count / visit-order（ veteram 种子会让
 * 有浏览记录的设备直接 3 → 引导卡永不出现，源码 project-directory.ts readProjectVisitCount）
 * 与 home-onboarding-guide（U1 一次性状态）。引导卡实际键带 craft- 前缀（lib/local-storage.ts
 * KEYS 注册表 + buildKey 拼 PREFIX='craft-' → 'craft-home-onboarding-guide'），不带前缀的
 * 原键名作兜底一并清。accountId 键拼法依赖页面状态，取不到就按前缀模糊清空（任务口径）。
 * 返回删除的键清单（证据）。
 */
const SEED_GUIDE_NEW_USER_EXPRESSION = `(() => {
  const prefixes = ['poo196.projects:visit-count:', 'poo196.projects:visit-order:']
  const guideKeys = ['craft-home-onboarding-guide', 'home-onboarding-guide']
  const removed = []
  for (const key of Object.keys(window.localStorage)) {
    if (guideKeys.includes(key) || prefixes.some((p) => key.startsWith(p))) {
      window.localStorage.removeItem(key)
      removed.push(key)
    }
  }
  return { removed_count: removed.length, removed }
})()`

async function seedGuideNewUser(main: CdpSession): Promise<{ removed_count: number; removed: string[] }> {
  return evaluate<{ removed_count: number; removed: string[] }>(main, SEED_GUIDE_NEW_USER_EXPRESSION)
}

/** 读项目网格当前顺序（home-projects 分区内卡的 data-product-space-id；继续卡在分区外，不混入）。 */
async function readProjectGridOrder(main: CdpSession): Promise<string[]> {
  return evaluate<string[]>(main, `(() => {
    const section = document.querySelector(${JSON.stringify(HOME_SELECTORS.projectsSection)})
    if (!section) return []
    return Array.from(section.querySelectorAll(${JSON.stringify(HOME_SELECTORS.projectCardAny)}))
      .map((el) => el.getAttribute('data-product-space-id') || '')
      .filter((id) => id.length > 0)
  })()`)
}

/** 按项目名（卡 h3 / aria-label）在首页找项目 id：目录卡与继续卡都看。 */
async function findProjectIdByName(main: CdpSession, projectName: string): Promise<string | null> {
  return evaluate<string | null>(main, `(() => {
    const wanted = ${JSON.stringify(projectName)}
    const cards = document.querySelectorAll('[data-testid="home-project-card"], [data-testid="home-continue-card"]')
    for (const card of cards) {
      const label = (card.getAttribute('aria-label') || '').trim()
      const h3 = card.querySelector('h3')
      const name = ((h3 ? h3.textContent : card.textContent) || '').trim()
      if (label === wanted || name === wanted) return card.getAttribute('data-product-space-id')
    }
    return null
  })()`)
}

/**
 * 轮询等目录里按名出现项目：新建项目落进目录快照有 1–2s 延迟（POO-245
 * 缓存直出 + 后台刷新），单次查会撞 PROJECT_NOT_IN_DIRECTORY 伪失败（真机
 * elapsed 1s 实录，之前多轮通过只是时序运气）。每 500ms 查一次，至多 15s；
 * 约三分之一窗口处仍未出现就重进首页一次触发目录刷新（现成手段），超时
 * 返回 null，由调用方报 PROJECT_NOT_IN_DIRECTORY。
 */
async function waitForProjectInDirectory(main: CdpSession, projectName: string, timeoutMs = 15_000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs
  const refreshAt = Date.now() + Math.round(timeoutMs / 3)
  let refreshed = false
  for (;;) {
    const found = await findProjectIdByName(main, projectName).catch(() => null)
    if (found) return found
    if (Date.now() >= deadline) return null
    if (!refreshed && Date.now() >= refreshAt) {
      refreshed = true
      await goHome(main).catch(() => undefined)
      continue
    }
    await sleep(500)
  }
}

/** 首页读数快照（一次 evaluate 拿齐本旅程要的结构事实）。 */
export interface HomeFactsReading {
  hero_text: string | null
  h1_texts: string[]
  hero_has_paragraph: boolean
  circles_link_present: boolean
  strip_present: boolean
  strip_empty_present: boolean
  strip_mine_label_present: boolean
  strip_item_count: number
  directory_toolbar_present: boolean
  all_apps_title_present: boolean
  my_apps_present: boolean
  continue_card_present: boolean
  continue_card_id: string | null
  continue_kicker: string | null
  continue_name: string | null
  continue_last_text: string | null
  continue_action_text: string | null
  continue_member_text: string | null
  project_card_ids: string[]
  guide_card_present: boolean
  create_button_present: boolean
}

const HOME_FACTS_EXPRESSION = `(() => {
  const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
  const hero = document.querySelector(${JSON.stringify(HOME_SELECTORS.heroTitle)})
  const heroSection = document.querySelector(${JSON.stringify(HOME_SELECTORS.heroSection)})
  const continueCard = document.querySelector(${JSON.stringify(HOME_SELECTORS.continueCard)})
  const memberRe = new RegExp('^\\\\d+\\\\s*[^\\\\d]{0,12}$')
  const memberCandidates = continueCard
    ? [ (continueCard.querySelector('[data-testid="home-continue-action"]')?.previousElementSibling?.textContent) || '' ].filter((t) => memberRe.test(t.trim()))
    : []
  return {
    hero_text: hero ? text(hero) : null,
    h1_texts: Array.from(document.querySelectorAll('h1')).map((h) => text(h)),
    hero_has_paragraph: Boolean(heroSection && heroSection.querySelector('p')),
    circles_link_present: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.circlesLink)})),
    strip_present: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.appsStrip)})),
    strip_empty_present: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.appsStripEmpty)})),
    strip_mine_label_present: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.appsStripMineLabel)})),
    strip_item_count: document.querySelectorAll(${JSON.stringify(HOME_SELECTORS.appsStripItemAny)}).length,
    directory_toolbar_present: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.directoryToolbar)})),
    all_apps_title_present: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.allAppsTitle)})),
    my_apps_present: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.myApps)})),
    continue_card_present: Boolean(continueCard),
    continue_card_id: continueCard ? continueCard.getAttribute('data-product-space-id') : null,
    continue_kicker: continueCard ? text(continueCard.querySelector('p')) : null,
    continue_name: continueCard ? ((continueCard.getAttribute('aria-label')) || '').trim() : null,
    continue_last_text: continueCard && continueCard.querySelector(${JSON.stringify(HOME_SELECTORS.continueLast)}) ? text(continueCard.querySelector(${JSON.stringify(HOME_SELECTORS.continueLast)})) : null,
    continue_action_text: continueCard && continueCard.querySelector(${JSON.stringify(HOME_SELECTORS.continueAction)}) ? text(continueCard.querySelector(${JSON.stringify(HOME_SELECTORS.continueAction)})) : null,
    continue_member_text: memberCandidates.length > 0 ? memberCandidates[0].trim() : null,
    project_card_ids: Array.from(document.querySelectorAll(${JSON.stringify(`${HOME_SELECTORS.projectsSection} ${HOME_SELECTORS.projectCardAny}`)})).map((el) => el.getAttribute('data-product-space-id') || ''),
    guide_card_present: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.guideCard)})),
    create_button_present: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.createButton)})),
  }
})()`

async function readHomeFacts(main: CdpSession): Promise<HomeFactsReading> {
  return evaluate<HomeFactsReading>(main, HOME_FACTS_EXPRESSION)
}

/**
 * 超时轮次的「交互问卡」读数（真机首跑伪缺陷的证据面）：模型反问等人回答时，聊天区会有
 * 问题卡（testid 含 question，或 dialog 角色的容器）且文字带问号。只读数不点击；命中即把
 * TURN_TIMEOUT 改记 ended_by_question（不算 PASS 也不算超时失败）。
 */
async function detectQuestionCard(main: CdpSession): Promise<{ seen: boolean; texts: string[] }> {
  return evaluate<{ seen: boolean; texts: string[] }>(main, `(() => {
    const nodes = Array.from(document.querySelectorAll('[data-testid*="question"], [role="dialog"]'))
    const texts = []
    for (const el of nodes) {
      const t = ((el.textContent) || '').replace(/\\s+/g, ' ').trim()
      if (t.length > 0 && t.length <= 2000 && /[?？]/.test(t)) texts.push(t.slice(0, 300))
    }
    return { seen: texts.length > 0, texts: texts.slice(0, 5) }
  })()`)
}

/** 页面上是否出现了「成员数」行（按 locale 计数模板匹配整个首页文字）。 */
async function memberCountSeenOnPage(main: CdpSession, bundle: LocaleBundle): Promise<boolean> {
  const pattern = localeCountPattern(bundle, 'home.projects.memberCount')
  if (!pattern) return false
  return evaluate<boolean>(main, `(() => {
    const hub = document.querySelector(${JSON.stringify(HOME_SELECTORS.homeHub)})
    const body = (hub ? hub.textContent : document.body.textContent) || ''
    return new RegExp(${JSON.stringify(pattern.source)}).test(body)
  })()`)
}

// ------------------------------------------------------------------ 公共 CLI 助手（与既有旅程同款）

function parseArgs(argv: string[]): { flags: Map<string, string | null>; positionals: string[] } {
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

function requireFlag(flags: Map<string, string | null>, name: string): string {
  const value = flags.get(name)
  if (value === undefined || value === null || value.trim() === '') {
    throw new LiveAdminError('USAGE_ERROR', `缺少 --${name} 参数`, 2)
  }
  return value.trim()
}

function parseCount(raw: string, label: string, max: number): number {
  if (!/^\d+$/.test(raw)) {
    throw new LiveAdminError('USAGE_ERROR', `${label} 必须是正整数，收到：${raw}`, 2)
  }
  const value = Number.parseInt(raw, 10)
  if (value < 1 || value > max) {
    throw new LiveAdminError('USAGE_ERROR', `${label} 必须在 1 到 ${max} 之间，收到：${value}`, 2)
  }
  return value
}

/** 公共规则：核对会话 admin_url 是预发（假服务实例没有真实模型，走不了本旅程）。 */
function requireStagingSession(session: SessionInfo): void {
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

// ------------------------------------------------------------------ 断言小件（步骤内复用）

export interface HeroVerdict {
  passed: boolean
  code: string | null
  greeting_word: string
  hero_text: string | null
  name_part: string | null
  h1_count: number
  old_title_absent: boolean
  lead_absent: boolean | null
}

/**
 * 旧静态首页大标题的文案值（poo70 旧键已从 locale 注册表退役，读不到；按语言给值：
 * zh「首页」、其余「Home」）。只用于 h1 完整文本精确相等判「旧标题在场」——别的项目
 * Tab 标题（如「首页卡顿问题验收」）虽含「首页」子串，完整文本不同，不算在场。
 */
function legacyHomeTitle(language: string): string {
  return language.toLowerCase().startsWith('zh') ? '首页' : 'Home'
}

/**
 * hero 断言（结构 + locale 词，不硬编码中文；旧标题值除外，见 legacyHomeTitle）：
 * - 页面合法地有多个 h1（侧栏「所有会话」、顶栏空间名、hero 问候语）：存在至少一个 h1
 *   以当前时段的问候语词开头（locale 读取）且问候语后带非空账号名（composeGreeting 同构）
 *   即成立；不要求 h1 唯一（真机首跑 hero_text 正确却因多 h1 误判 H1_NOT_UNIQUE）；
 * - 旧标题判定只按 h1 完整文本精确相等（子串撞上不算）；
 * - 企业首页 hero 容器无 <p>（旧导语已退役；个人首页容器含圈子入口的 p，只记录不强判）。
 */
function judgeHero(facts: HomeFactsReading, bundle: LocaleBundle, hour: number, expectLeadAbsent: boolean): HeroVerdict {
  const greetingWord = requireKey(bundle, greetingKeyForHour(hour))
  const heroText = facts.hero_text
  const h1Texts = facts.h1_texts
  const h1Count = h1Texts.length
  if (heroText === null) {
    return { passed: false, code: 'HERO_TITLE_MISSING', greeting_word: greetingWord, hero_text: null, name_part: null, h1_count: h1Count, old_title_absent: false, lead_absent: null }
  }
  const greetedH1 = h1Texts.find((t) => t.startsWith(greetingWord)
    && t.slice(greetingWord.length).replace(/^[，、,]\s*/, '').length > 0) ?? null
  if (greetedH1 === null) {
    const code = h1Texts.some((t) => t.startsWith(greetingWord)) ? 'HERO_NAME_MISSING' : 'HERO_NOT_GREETING'
    return { passed: false, code, greeting_word: greetingWord, hero_text: heroText, name_part: null, h1_count: h1Count, old_title_absent: false, lead_absent: null }
  }
  const namePart = greetedH1.slice(greetingWord.length).replace(/^[，、,]\s*/, '')
  const legacyTitle = legacyHomeTitle(bundle.language)
  const oldTitleAbsent = !h1Texts.some((t) => t === legacyTitle)
  const leadAbsent = expectLeadAbsent ? !facts.hero_has_paragraph : null
  const passed = oldTitleAbsent && (leadAbsent === null || leadAbsent)
  return {
    passed,
    code: passed ? null : (!oldTitleAbsent ? 'OLD_TITLE_PRESENT' : 'OLD_LEAD_PRESENT'),
    greeting_word: greetingWord,
    hero_text: heroText,
    name_part: namePart,
    h1_count: h1Count,
    old_title_absent: oldTitleAbsent,
    lead_absent: leadAbsent,
  }
}

// ------------------------------------------------------------------ Section A（enterprise profile）

async function stepHeroGreeting(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'hero-greeting', async () => {
    await goHome(ctx.main)
    const facts = await readHomeFacts(ctx.main)
    const verdict = judgeHero(facts, ctx.bundle, new Date().getHours(), true)
    return {
      passed: verdict.passed,
      code: verdict.code ?? undefined,
      verdict,
      facts,
      note: 'hero = 任一 h1 以问候语开头 + 非空名字（页面多 h1 合法）；旧标题按 h1 完整文本相等判否',
    }
  })
}

async function stepAppsStripToggle(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'apps-strip-toggle', async (stepDir) => {
    await goHome(ctx.main)
    const before = await readHomeFacts(ctx.main)
    // 默认视图：strip 分区在，展开视图工具栏/「全部应用」标题不在。
    const defaultViewOk = before.strip_present && !before.directory_toolbar_present && !before.all_apps_title_present
    let expandOk: boolean | null = null
    let collapseOk: boolean | null = null
    let expandCode: string | null = null
    let myAppsPresentExpanded: boolean | null = null
    const openAllPresent = await evaluate<boolean>(ctx.main, visibleExpression(HOME_SELECTORS.appsOpenAll)).catch(() => false)
    if (openAllPresent) {
      // 「全部应用」在应用条尾部、可能在 HomePage 内层滚动容器折叠线以下：走 scrollIntoView
      // 点击辅助（evaluate 内执行，滚所有可滚祖先；clickSelector 不滚动、被遮挡会放弃点击，
      // 真机首跑踩过）。收起钮同理。
      await clickSelectorWithScroll(ctx.main, HOME_SELECTORS.appsOpenAll, 15_000)
      await waitFor(ctx.main, '展开视图（工具栏 + 全部应用标题）出现', 20_000, `(() => {
        return Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.directoryToolbar)}))
          && Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.allAppsTitle)}))
      })()`)
      const expanded = await readHomeFacts(ctx.main)
      expandOk = expanded.directory_toolbar_present && expanded.all_apps_title_present
      // 「我的应用」分区是展开视图内容，但双分区皆空的合并空态可能不渲染——记录不强判。
      myAppsPresentExpanded = expanded.my_apps_present
      await screenshotTo(ctx.main, stepDir, 'expanded')
      await clickSelectorWithScroll(ctx.main, HOME_SELECTORS.appsCollapse, 15_000)
      await waitFor(ctx.main, '收起后回到 strip（工具栏消失）', 20_000, `(() => {
        return Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.appsStrip)}))
          && !document.querySelector(${JSON.stringify(HOME_SELECTORS.directoryToolbar)})
      })()`)
      const collapsed = await readHomeFacts(ctx.main)
      collapseOk = collapsed.strip_present && !collapsed.directory_toolbar_present && !collapsed.all_apps_title_present
      expandCode = expandOk && collapseOk ? null
        : !expandOk ? 'EXPAND_VIEW_INCOMPLETE' : 'COLLAPSE_VIEW_INCOMPLETE'
    } else if (before.strip_empty_present) {
      expandCode = null
      info('「全部应用」链接不在且 strip 空态在：目录无任何应用，展开/收起按环境跳过（not_run）')
    } else {
      expandCode = 'OPEN_ALL_LINK_MISSING'
    }
    const passed = defaultViewOk && (openAllPresent ? expandOk === true && collapseOk === true : before.strip_empty_present)
    return {
      passed,
      code: passed ? undefined : (!defaultViewOk ? 'DEFAULT_VIEW_WRONG' : expandCode ?? 'TOGGLE_FAILED'),
      default_view: { strip_present: before.strip_present, toolbar_absent: !before.directory_toolbar_present, all_apps_title_absent: !before.all_apps_title_present },
      open_all_link_present: openAllPresent,
      expand_collapsed_ok: expandOk,
      collapse_ok: collapseOk,
      my_apps_present_expanded: myAppsPresentExpanded,
      strip_empty_present: before.strip_empty_present,
      note: openAllPresent ? undefined : '目录无可展示应用（stripEmpty 在）：展开/收起链路本环境无从验起，按环境跳过',
    }
  })
}

async function stepCreateProject(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'create-project', async (stepDir) => {
    await goHome(ctx.main)
    const createPresent = await evaluate<boolean>(ctx.main, visibleExpression(HOME_SELECTORS.createButton)).catch(() => false)
    if (!createPresent) {
      return { passed: false, code: 'CREATE_BUTTON_MISSING', project_name: ctx.projectName }
    }
    await clickSelectorWithScroll(ctx.main, HOME_SELECTORS.createButton)
    await waitFor(ctx.main, '创建项目对话框出现', 20_000, visibleExpression(HOME_SELECTORS.createDialog))
    await typeInto(ctx.main, HOME_SELECTORS.createNameInput, ctx.projectName)
    await screenshotTo(ctx.main, stepDir, 'dialog-filled')
    await clickSelector(ctx.main, HOME_SELECTORS.createSubmit, 15_000)
    await waitFor(ctx.main, '创建对话框关闭', 45_000, `!document.querySelector(${JSON.stringify(HOME_SELECTORS.createDialog)})`)
    // App 托管的 CreateProjectDialog 没有 onCreated：创建成功即走轻量进入，落在会话布局。
    let composerSeen = true
    try {
      await waitFor(ctx.main, '项目会话输入框（自动进入）', 45_000, visibleExpression(HOME_SELECTORS.composer))
    } catch {
      composerSeen = false
    }
    if (!composerSeen) {
      // 兜底：回首页按名找卡进项目（enterProject 同一条路）。新建项目落目录
      // 快照有 1–2s 延迟（POO-245 缓存直出 + 后台刷新），轮询等它出现。
      await goHome(ctx.main)
      const found = await waitForProjectInDirectory(ctx.main, ctx.projectName)
      if (!found) return { passed: false, code: 'PROJECT_NOT_IN_DIRECTORY', project_name: ctx.projectName }
      ctx.projectId = found
      const clickable = await waitForVisible(ctx.main, HOME_SELECTORS.projectCard(found))
      if (!clickable) return { passed: false, code: 'PROJECT_CARD_NOT_CLICKABLE', project_id: found }
      await clickSelectorWithScroll(ctx.main, HOME_SELECTORS.projectCard(found))
      await waitFor(ctx.main, '项目会话输入框（卡片进入）', 45_000, visibleExpression(HOME_SELECTORS.composer))
    }
    await screenshotTo(ctx.main, stepDir, 'landed-in-project')
    return {
      passed: true,
      project_name: ctx.projectName,
      project_id: ctx.projectId,
      auto_entered: composerSeen,
      note: '项目在客户端 UI 无删除入口（设置对话框只有名称/用途/指令），验收项目留在 staging 空间',
    }
  })
}

async function stepSendFirstMessage(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'send-first-message', async (stepDir) => {
    const message = acceptanceMessage(ctx.bundle.language)
    const before = await readThread(ctx.main)
    await typeComposer(ctx.main, message)
    await screenshotTo(ctx.main, stepDir, 'typed')
    await sendMessage(ctx.main)
    const turn = await waitTurnEnd(ctx.main, { timeoutMs: ctx.turnTimeoutMs })
    const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning, before })
    const sessionId = await currentSessionId(ctx.main)
    const sentOk = turn.reading.userMessages > before.userMessages
    // 超时且确实开跑过：先看是不是模型反问的交互问卡（轮次等人回答、永不结束）——真机
    // 首跑踩过，属伪缺陷：记 ended_by_question，不算 PASS 也不算 TURN_TIMEOUT；会话真实
    // 存在，后续步骤继续。
    const questionCard = turn.timedOut && turn.sawRunning
      ? await detectQuestionCard(ctx.main)
      : null
    const endedByQuestion = questionCard?.seen === true
    const passed = !turn.timedOut && !failed && sentOk && sessionId !== null
    ctx.sessionId = sessionId
    await screenshotTo(ctx.main, stepDir, 'turn-end')
    return {
      passed,
      code: endedByQuestion ? 'ENDED_BY_QUESTION'
        : turn.timedOut ? 'TURN_TIMEOUT' : failed ? 'TURN_FAILED' : !sentOk ? 'MESSAGE_NOT_SENT' : sessionId === null ? 'SESSION_ID_UNREADABLE' : undefined,
      message,
      session_id: sessionId,
      saw_running: turn.sawRunning,
      timed_out: turn.timedOut,
      ended_by_question: endedByQuestion,
      question_card_texts: questionCard?.texts,
      turn_failed: failed,
      user_messages: turn.reading.userMessages,
      chat_pane_ok: turn.reading.chat_pane_ok === true,
      note: endedByQuestion
        ? '轮次停在模型反问的交互问卡（等人回答）：不算通过也不算超时失败；会话真实存在，后续步骤继续'
        : '真实模型轮次只发一次、失败不重试（与 apps-refactor 纪律一致）',
    }
  })
}

async function stepContinueCard(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'continue-card', async (stepDir) => {
    await goHome(ctx.main)
    let facts = await readHomeFacts(ctx.main)
    // 目录快照异步到位（POO-245 缓存直出 + 后台刷新 1–2s 延迟）：轮询等
    // 验收项目出现在目录里，超时才判 PROJECT_NOT_IN_DIRECTORY。
    const projectId = await waitForProjectInDirectory(ctx.main, ctx.projectName)
    ctx.projectId = projectId
    if (!projectId) {
      return { passed: false, code: 'PROJECT_NOT_IN_DIRECTORY', project_name: ctx.projectName, facts }
    }
    const cardSelector = `[data-testid="home-continue-card"][data-product-space-id="${projectId}"]`
    // 会话事实快照（首页 session-index）异步到位：轮询等横卡挂出来再断言。
    let cardPresent = true
    try {
      await waitFor(ctx.main, '验收项目的继续横卡出现', 20_000, visibleExpression(cardSelector), 500)
    } catch { cardPresent = false }
    if (!cardPresent) {
      return { passed: false, code: 'CONTINUE_CARD_MISSING_OR_OTHER_PROJECT', project_id: projectId, continue_card_id: facts.continue_card_id, facts }
    }
    // 横卡项目名滞后（真机实证：建项目后 2s 读到刷新前的旧项目 CONTINUE_NAME_MISMATCH，
    // 稍后横卡自行跟上——缓存直出的目录快照滞后 1–2s，单次读断言太早）：轮询读横卡
    // 项目名，每 500ms 一次至多 15s；在约 5s 与 10s 处各回首页刷新一次（goHome 点
    // topbar-home-tab + 等 800ms，同 waitForWorkCardWithRefresh 做法）。名字对上（名字
    // 元素首次渲染出目标项目）即继续其余断言；15s 仍不匹配才 FAIL，结果 JSON 记最终
    // 读到的名字。
    const nameDeadline = Date.now() + 15_000
    const nameRefreshAt = [Date.now() + 5_000, Date.now() + 10_000]
    let nameRefreshed = 0
    let nameOk = facts.continue_name === ctx.projectName
    while (!nameOk && Date.now() < nameDeadline) {
      if (nameRefreshed < nameRefreshAt.length && Date.now() >= nameRefreshAt[nameRefreshed]) {
        nameRefreshed++
        await goHome(ctx.main).catch(() => undefined)
        await sleep(800)
      } else {
        await sleep(500)
      }
      facts = await readHomeFacts(ctx.main)
      nameOk = facts.continue_name === ctx.projectName
    }
    const kickerExpected = requireKey(ctx.bundle, 'home.continue.kicker')
    const lastPrefix = requireKey(ctx.bundle, 'home.continue.lastPrefix')
    const kickerOk = facts.continue_kicker === kickerExpected
    const lastOk = (facts.continue_last_text ?? '').startsWith(lastPrefix)
    // 成员数行只在 directory 知道 >1 位成员时渲染（产品规则：单人项目「1 位成员」不渲染）；
    // 新建项目通常只有自己 → 记录事实不强判，报告注明。
    const memberText = facts.continue_member_text
    const message = acceptanceMessage(ctx.bundle.language)
    const actionResume = facts.continue_action_text === requireKey(ctx.bundle, 'home.continue.resume')
    const actionStart = facts.continue_action_text === requireKey(ctx.bundle, 'home.continue.start')
    const shot = await screenshotNamed(ctx, 'home-redesign-01-continue.png')
    const passed = kickerOk && lastOk && nameOk && (actionResume || actionStart)
    return {
      passed,
      code: passed ? undefined
        : !kickerOk ? 'CONTINUE_KICKER_MISMATCH'
          : !lastOk ? 'CONTINUE_LAST_PREFIX_MISMATCH'
            : !nameOk ? 'CONTINUE_NAME_MISMATCH' : 'CONTINUE_ACTION_TEXT_MISMATCH',
      project_id: projectId,
      kicker_expected: kickerExpected,
      kicker_observed: facts.continue_kicker,
      last_prefix_expected: lastPrefix,
      last_line_observed: facts.continue_last_text,
      last_line_matches_message: (facts.continue_last_text ?? '').includes(message.slice(0, 6)),
      project_name_observed: facts.continue_name,
      member_count_line: memberText,
      action_text_observed: facts.continue_action_text,
      action_is_resume: actionResume,
      screenshot: shot,
      note: '成员数行按产品规则只在 >1 位成员时渲染（新建项目通常单人），记录为事实不强判',
    }
  })
}

/** 点横卡入口落在目标会话的公共断言（route 会话 id + 首条消息可见）。 */
async function assertLandedInSession(ctx: RunContext): Promise<{ passed: boolean; code?: string; route_hit: boolean; needle_seen: boolean | null; chat_pane_ok: boolean }> {
  const sessionId = ctx.sessionId
  if (!sessionId) return { passed: false, code: 'NO_SESSION_ID_RECORDED', route_hit: false, needle_seen: null, chat_pane_ok: false }
  let routeHit = false
  try {
    await waitFor(ctx.main, '落在验收会话（route 会话 id）', 30_000, `(() => {
      return decodeURIComponent(location.href).includes(${JSON.stringify(sessionId)})
    })()`, 500)
    routeHit = true
  } catch { routeHit = false }
  const reading: ThreadReading = await readThread(ctx.main)
  const message = acceptanceMessage(ctx.bundle.language)
  const needleSeen = reading.chat_pane_ok === false
    ? null
    : reading.userMessageHeads.some((head) => head.includes(message))
      || reading.lastTurnUserText.includes(message)
      || reading.text.includes(message)
  const passed = routeHit && needleSeen !== false
  return {
    passed,
    code: passed ? undefined : (!routeHit ? 'ROUTE_NOT_TARGET_SESSION' : 'MESSAGE_NOT_VISIBLE'),
    route_hit: routeHit,
    needle_seen: needleSeen,
    chat_pane_ok: reading.chat_pane_ok === true,
  }
}

async function stepContinueAction(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'continue-action-lands-session', async (stepDir) => {
    await goHome(ctx.main)
    const projectId = ctx.projectId
    if (!projectId) return { passed: false, code: 'NO_PROJECT_ID' }
    const actionSelector = `[data-testid="home-continue-card"][data-product-space-id="${projectId}"] [data-testid="home-continue-action"]`
    await clickSelectorWithScroll(ctx.main, actionSelector)
    const verdict = await assertLandedInSession(ctx)
    await screenshotTo(ctx.main, stepDir, 'landed')
    return { ...verdict, entry: 'continue-action' }
  })
}

async function stepContinueCardClick(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'continue-card-click-lands-session', async (stepDir) => {
    await goHome(ctx.main)
    const projectId = ctx.projectId
    if (!projectId) return { passed: false, code: 'NO_PROJECT_ID' }
    // 整卡点击：点卡片元素自身的可见中心（文字区，绝不在按钮/⋯上——产品按事件目标判别）。
    const cardSelector = `[data-testid="home-continue-card"][data-product-space-id="${projectId}"]`
    await clickSelectorWithScroll(ctx.main, cardSelector)
    const verdict = await assertLandedInSession(ctx)
    await screenshotTo(ctx.main, stepDir, 'landed')
    return { ...verdict, entry: 'whole-card-click' }
  })
}

/**
 * 悬停 ⋯ 菜单 + 置顶链（带重试容差，仿 stepIntentMembers）：真机 journey 里本步骤与项目
 * 设置步跨轮次交替失败，而同一状态手动复现全部秒过——判定为 Radix 菜单开合时序抖动的
 * 测量脆弱，不是产品缺陷。故外层最多 3 次尝试，任一次走完整链（悬停出现继续按钮 → ⋯
 * 开菜单四项断言 → 置顶 → 网格首位 → 取消置顶 → 首项文字回「置顶」→ 网格首位 ∈
 * {置顶前首位, 被置顶项目}）即 PASS（记录 attempt 序号）；每次尝试留 attempts[] 记录
 * （失败环节 + 码）。尝试间隔 1.5s 退避；每次尝试前 Esc 收起上次可能留开的菜单/对话框；
 * 置顶状态跨尝试残留：开菜单若首项已是「取消置顶」（上次尝试停在置顶之后），先点它复位
 * 再走原链（复位本身不另计 PASS）。
 */
async function stepHoverMenuPin(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'card-hover-menu-pin', async (stepDir) => {
    const projectId = ctx.projectId
    if (!projectId) return { passed: false, code: 'NO_PROJECT_ID' }
    const cardSelector = HOME_SELECTORS.projectCard(projectId)
    // 首页网格渲染可能滞后（真机实证 >15s，需回首页刷新才跟上）：带刷新触发等卡片可见至多 20s。
    if (!(await waitForWorkCardWithRefresh(ctx, cardSelector))) {
      return { passed: false, code: 'WORK_CARD_MISSING', project_id: projectId }
    }
    const menuTrigger = `${cardSelector} ${HOME_SELECTORS.cardMenu}`
    const pinLabel = requireKey(ctx.bundle, 'home.card.menu.pin')
    const unpinLabel = requireKey(ctx.bundle, 'home.card.menu.unpin')

    /** 菜单首项（置顶/取消置顶）文案。 */
    const readPinItemText = async (): Promise<string | null> => {
      return evaluate<string | null>(ctx.main, `(() => {
        const el = document.querySelector(${JSON.stringify(HOME_SELECTORS.menuPin)})
        return el ? ((el.textContent) || '').replace(/\\s+/g, ' ').trim() : null
      })()`)
    }

    /** 单次尝试的落盘读数（attempts[] 一项：失败环节 + 码）。 */
    interface AttemptRecord {
      attempt: number
      reset_from_pinned_residue: boolean
      pin_item_label_before: string | null
      failed_stage: string | null
      code: string | null
      error?: string
    }

    const MAX_ATTEMPTS = 3
    const attempts: AttemptRecord[] = []
    let passed = false
    let passedAttempt: number | null = null
    let lastCode: string | null = null
    // 决定轮读数（通过取该次；全失败取走到的最后一次）——沿用原字段落盘，报告面不破。
    let reading: Record<string, unknown> = {}

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const record: AttemptRecord = {
        attempt,
        reset_from_pinned_residue: false,
        pin_item_label_before: null,
        failed_stage: null,
        code: null,
      }
      let attemptPassed = false
      try {
        // 尝试间隔退避；Esc 收起上次尝试可能留开的 ⋯ 菜单/对话框。
        if (attempt > 1) await sleep(1_500)
        await pressEscape(ctx.main)
        await goHome(ctx.main)
        // 悬停显形（真实 mouseMoved），截图继续按钮 + ⋯。
        await hoverSelector(ctx.main, cardSelector)
        const resumeVisible = await evaluate<boolean>(ctx.main, `(() => {
          const card = document.querySelector(${JSON.stringify(cardSelector)})
          const resume = card && card.querySelector(${JSON.stringify(HOME_SELECTORS.projectResume)})
          if (!resume) return false
          const style = window.getComputedStyle(resume)
          return Number(style.opacity) > 0.05
        })()`).catch(() => false)
        const hoverShot = await screenshotNamed(ctx, 'home-redesign-02-hover-menu.png')
        // ⋯ 菜单：企业段 4 项（置顶/重命名/项目设置/成员），文案按 locale 断言。
        await clickSelectorWithScroll(ctx.main, menuTrigger)
        await waitFor(ctx.main, '卡片菜单出现', 15_000, visibleExpression(HOME_SELECTORS.menuPin))
        // 置顶跨尝试残留：开菜单首项若是「取消置顶」，先点它复位，再走原链。
        const pinItemLabelBefore = await readPinItemText()
        record.pin_item_label_before = pinItemLabelBefore
        if (pinItemLabelBefore === unpinLabel) {
          await clickSelector(ctx.main, HOME_SELECTORS.menuPin, 15_000)
          record.reset_from_pinned_residue = true
          await goHome(ctx.main)
          await hoverSelector(ctx.main, cardSelector)
          await clickSelectorWithScroll(ctx.main, menuTrigger)
          await waitFor(ctx.main, '卡片菜单出现（复位后重开）', 15_000, visibleExpression(HOME_SELECTORS.menuPin))
        }
        const menuItems = await evaluate<Array<{ testid: string; text: string }>>(ctx.main, `(() => {
          const keys = ['home-project-menu-pin', 'home-project-menu-rename', 'home-project-menu-settings', 'home-project-menu-members']
          return keys.map((testid) => {
            const el = document.querySelector('[data-testid="' + testid + '"]')
            return { testid, text: el ? ((el.textContent) || '').replace(/\\s+/g, ' ').trim() : null }
          }).filter((item) => item.text !== null)
        })()`)
        const itemCount = await evaluate<number>(ctx.main, `document.querySelectorAll(${JSON.stringify(HOME_SELECTORS.menuItem)}).length`)
        const expectedItems: Array<{ testid: string; key: string }> = [
          { testid: 'home-project-menu-pin', key: 'home.card.menu.pin' },
          { testid: 'home-project-menu-rename', key: 'home.card.menu.rename' },
          { testid: 'home-project-menu-settings', key: 'home.card.menu.settings' },
          { testid: 'home-project-menu-members', key: 'home.card.menu.members' },
        ]
        const itemsOk = expectedItems.every((item) => {
          const observed = menuItems.find((m) => m.testid === item.testid)
          return observed !== undefined && observed.text === requireKey(ctx.bundle, item.key)
        })
        const countOk = itemCount === expectedItems.length
        const menuShot = await screenshotTo(ctx.main, stepDir, 'menu-open')
        // 置顶 → 网格首位；取消置顶 → 恢复。
        const before = await readProjectGridOrder(ctx.main)
        await clickSelector(ctx.main, HOME_SELECTORS.menuPin, 15_000)
        await waitFor(ctx.main, '置顶写入（pin-order localStorage）', 10_000, `(() => {
          return Object.keys(window.localStorage).some((k) => k.startsWith('poo196.projects:pin-order:'))
        })()`, 500).catch(() => undefined)
        await goHome(ctx.main)
        const pinned = await readProjectGridOrder(ctx.main)
        // 取消置顶：⋯ → 「取消置顶」（文案已切换）。
        await hoverSelector(ctx.main, cardSelector)
        await clickSelectorWithScroll(ctx.main, menuTrigger)
        await waitFor(ctx.main, '卡片菜单再次出现', 15_000, visibleExpression(HOME_SELECTORS.menuPin))
        const pinItemTextNow = await readPinItemText()
        const showsUnpin = pinItemTextNow === unpinLabel
        if (showsUnpin) {
          await clickSelector(ctx.main, HOME_SELECTORS.menuPin, 15_000)
          await goHome(ctx.main)
        }
        const unpinned = await readProjectGridOrder(ctx.main)
        // POO-430 Fix-C journey 修正：取消置顶的「恢复」不再断言网格首位=置顶前首位——
        // 网格是访问序，被置顶项目本就是最新访问的，取消置顶后仍居首是正确行为。改为
        // 重开菜单断言首项文字回到「置顶」（label flip，真机已观测可用）；网格首位只要求
        // ∈ {置顶前首位, 被置顶项目}，二者都不是才算恢复失败。
        let pinItemLabelAfterUnpin: string | null = null
        let pinLabelRestored: boolean | null = null
        if (showsUnpin) {
          await hoverSelector(ctx.main, cardSelector)
          await clickSelectorWithScroll(ctx.main, menuTrigger)
          await waitFor(ctx.main, '卡片菜单再次出现（取消置顶后）', 15_000, visibleExpression(HOME_SELECTORS.menuPin))
          pinItemLabelAfterUnpin = await readPinItemText()
          pinLabelRestored = pinItemLabelAfterUnpin === pinLabel
          // 收起菜单（Radix DropdownMenu 的 Esc），不污染后续步骤的悬停/点击。
          await pressEscape(ctx.main)
        }
        const order = judgePinOrder(before, pinned, unpinned, projectId)
        attemptPassed = resumeVisible && itemsOk && countOk && order.pin_passed && order.unpin_passed && showsUnpin && pinLabelRestored === true
        reading = {
          hover_screenshot: hoverShot,
          menu_screenshot: menuShot,
          resume_visible_on_hover: resumeVisible,
          menu_items_observed: menuItems,
          menu_item_count: itemCount,
          menu_items_expected: expectedItems.map((item) => ({ testid: item.testid, text: requireKey(ctx.bundle, item.key) })),
          pin_order: order,
          pin_item_label_after_pin: pinItemTextNow,
          pin_item_label_after_unpin: pinItemLabelAfterUnpin,
          pin_label_restored: pinLabelRestored,
          // 访问序语义说明：unpinned_first 落在 {before_first, 被置顶项目} 之外才判 FAIL
          //（被置顶项目若本就是最新访问，取消置顶后保持首位是正确行为）。
          note: `取消置顶恢复=菜单首项文字回到「置顶」+ 网格首位∈{before_first=${order.before_first}, 被置顶项目}；unpinned_first=${order.unpinned_first}`,
        }
        if (!attemptPassed) {
          record.failed_stage = !resumeVisible ? 'hover_chrome'
            : !itemsOk ? 'menu_items'
              : !countOk ? 'menu_item_count'
                : !order.pin_passed ? 'pin_reorder'
                  : !showsUnpin ? 'unpin_label'
                    : pinLabelRestored !== true ? 'unpin_label_restore' : 'unpin_restore'
          record.code = !resumeVisible ? 'HOVER_CHROME_NOT_REVEALED'
            : !itemsOk ? 'MENU_ITEMS_MISMATCH'
              : !countOk ? 'MENU_ITEM_COUNT_WRONG'
                : !order.pin_passed ? 'PIN_DID_NOT_REORDER'
                  : !showsUnpin ? 'UNPIN_LABEL_MISSING'
                    : pinLabelRestored !== true ? 'UNPIN_LABEL_NOT_RESTORED' : 'UNPIN_DID_NOT_RESTORE'
        }
      } catch (error) {
        // 单次尝试失败不中断（悬停/菜单/置顶等任一环抛错都只记读数）：退避后重试——
        // 竞态容差的全部意义所在。
        record.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
        record.failed_stage = 'attempt_error'
        record.code = 'ATTEMPT_ERROR'
      }
      attempts.push(record)
      if (attemptPassed) {
        passed = true
        passedAttempt = attempt
        break
      }
      lastCode = record.code
    }
    if (!passed) {
      // 三次都没走通：留最后一次尝试的现场作证据（attempt 内的截图已落盘）。
      await screenshotTo(ctx.main, stepDir, 'menu-open').catch(() => undefined)
    }
    return {
      passed,
      code: passed ? undefined : (lastCode ?? 'HOVER_MENU_PIN_FAILED'),
      pin_passed_attempt: passedAttempt,
      attempts,
      ...reading,
    }
  })
}

/**
 * 项目设置意图链（⋯ →「项目设置」→ 项目 Tab 设置对话框，POO-205 C8 唯一设置面）带重试
 * 容差（仿 stepIntentMembers）：真机 journey 里与置顶步跨轮次交替失败，而同一状态手动复现
 * 全部秒过——判定为 Radix 菜单开合时序抖动的测量脆弱，不是产品缺陷。故外层最多 3 次尝试，
 * 任一次对话框出现即 PASS（记录 attempt 序号）；每次尝试 = 回首页 → 悬停验收项目卡 → 开⋯
 * → 点「项目设置」→ 等落地（项目 Tab 侧栏或输入框，≤20s）→ 轮询 project-tab-settings-dialog
 * （前 12s 每 500ms，之后每 2s，单次 ≤30s）→ 出现即截图、Esc 关闭。尝试间隔 1.5s 退避；
 * 每次尝试前若对话框被上次尝试留开先关掉，否则 Esc 收起可能开着的 ⋯ 菜单。3 次全失败才
 * FAIL，attempts[] 记每次尝试的落地标记与最终采样。
 */
async function stepIntentSettings(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'intent-settings', async (stepDir) => {
    const projectId = ctx.projectId
    if (!projectId) return { passed: false, code: 'NO_PROJECT_ID' }
    const cardSelector = HOME_SELECTORS.projectCard(projectId)
    // 同 stepHoverMenuPin：首页网格渲染可能滞后，带刷新触发等验收项目卡可见（至多 20s）再进尝试循环。
    if (!(await waitForWorkCardWithRefresh(ctx, cardSelector))) {
      return { passed: false, code: 'WORK_CARD_MISSING', project_id: projectId }
    }

    // 关闭逻辑抽成本地函数：成功收尾与重试前清残留共用（Esc 关闭，等对话框消失）。
    const closeSettingsDialog = async (): Promise<boolean> => {
      await pressEscape(ctx.main)
      await waitFor(ctx.main, '设置对话框关闭', 15_000, `!document.querySelector(${JSON.stringify(HOME_SELECTORS.settingsDialog)})`).catch(() => undefined)
      return !(await evaluate<boolean>(ctx.main, `Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.settingsDialog)}))`))
    }

    /** 单次尝试的落盘读数（attempts[] 一项）。 */
    interface AttemptRecord {
      attempt: number
      dialog_opened: boolean
      landed: boolean
      landing_markers: { sidebar_present: boolean; composer_present: boolean; landed: boolean }
      poll: { cadence: string; sample_count: number; final_sample: { t_ms: number; dialog: boolean; view: boolean } | null }
      dialog_closed: boolean | null
      name_input_present: boolean | null
      menu_items_seen?: Array<{ testid: string | null; text: string }>
      error?: string
    }

    const MAX_ATTEMPTS = 3
    const attempts: AttemptRecord[] = []
    let dialogOk = false
    let openedAttempt: number | null = null
    let closedOk = false
    let nameInputPresent: boolean | null = null

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const record: AttemptRecord = {
        attempt,
        dialog_opened: false,
        landed: false,
        landing_markers: { sidebar_present: false, composer_present: false, landed: false },
        poll: { cadence: '前12s每500ms，之后每2s，单次≤30s', sample_count: 0, final_sample: null },
        dialog_closed: null,
        name_input_present: null,
      }
      let openedHere = false
      try {
        // 尝试间隔退避；上次尝试若把对话框留开了先关掉，否则 Esc 收起可能开着的 ⋯ 菜单。
        if (attempt > 1) await sleep(1_500)
        const residueDialog = await evaluate<boolean>(ctx.main, `Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.settingsDialog)}))`).catch(() => false)
        if (residueDialog) await closeSettingsDialog()
        else await pressEscape(ctx.main)
        await goHome(ctx.main)
        await hoverSelector(ctx.main, cardSelector)
        await clickSelectorWithScroll(ctx.main, `${cardSelector} ${HOME_SELECTORS.cardMenu}`)
        await waitFor(ctx.main, '卡片菜单出现（项目设置）', 15_000, visibleExpression(HOME_SELECTORS.menuSettings))
        // 菜单项读数（诊断面）：点「项目设置」前取，该尝试没开出对话框时随 attempts 落盘
        //（看「项目设置」项在不在、菜单开了几项）。
        const menuItemsSeen = await evaluate<Array<{ testid: string | null; text: string }>>(ctx.main, `(() => {
          return Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).map((el) => ({
            testid: el.getAttribute('data-testid'),
            text: ((el.textContent) || '').replace(/\\s+/g, ' ').trim(),
          }))
        })()`)
        await clickSelector(ctx.main, HOME_SELECTORS.menuSettings, 15_000)
        // 落地先行：意图先进项目 Tab（侧栏或输入框任一出现，最多 20s），再轮询设置对话框——
        // 先确认意图链落了地，失败读数好归因。
        try {
          await waitFor(ctx.main, '设置意图落地（项目 Tab 侧栏或输入框出现）', 20_000, `(() => {
            return Boolean(document.querySelector('[data-testid^="project-tab-sidebar"]'))
              || Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.composer)}))
          })()`, 500)
          record.landed = true
        } catch { record.landed = false }
        const landingMarkers = await evaluate<{ sidebar_present: boolean; composer_present: boolean }>(ctx.main, `(() => {
          return {
            sidebar_present: Boolean(document.querySelector('[data-testid^="project-tab-sidebar"]')),
            composer_present: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.composer)})),
          }
        })()`)
        record.landing_markers = { ...landingMarkers, landed: record.landed }
        // 轮询设置对话框（竞态容差的核心）：前 12s 每 500ms 一次，之后每 2s，每轮记录
        // dialog/view；attempts[] 只留最终采样（竞态归因看 landing_markers + final_sample）。
        const pollStart = Date.now()
        const pollDeadline = pollStart + 30_000
        const pollExpr = `(() => {
          return {
            dialog: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.settingsDialog)})),
            view: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.settingsView)})),
          }
        })()`
        while (Date.now() < pollDeadline) {
          const markers = await evaluate<{ dialog: boolean; view: boolean }>(ctx.main, pollExpr).catch(() => null)
          if (markers !== null) {
            record.poll.sample_count++
            record.poll.final_sample = { t_ms: Date.now() - pollStart, ...markers }
            if (markers.dialog && markers.view) {
              record.dialog_opened = true
              break
            }
          }
          await sleep(Date.now() - pollStart < 12_000 ? 500 : 2_000)
        }
        if (record.dialog_opened) {
          dialogOk = true
          openedAttempt = attempt
          nameInputPresent = await evaluate<boolean>(ctx.main, visibleExpression(HOME_SELECTORS.settingsName)).catch(() => false)
          await screenshotTo(ctx.main, stepDir, 'settings-dialog')
          record.dialog_closed = await closeSettingsDialog()
          closedOk = record.dialog_closed
          openedHere = true
        } else {
          record.menu_items_seen = menuItemsSeen
        }
      } catch (error) {
        // 单次尝试失败不中断（悬停/菜单/落地等任一环抛错都只记读数）：退避后重试——
        // 竞态容差的全部意义所在。
        record.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
      }
      attempts.push(record)
      if (openedHere) break
    }
    if (!dialogOk) {
      // 三次都没等到对话框：留最后一次尝试的现场作证据（成功路径的截图已在 attempt 内落盘）。
      await screenshotTo(ctx.main, stepDir, 'settings-dialog').catch(() => undefined)
    }
    const passed = dialogOk && closedOk
    return {
      passed,
      code: passed ? undefined : (!dialogOk ? 'SETTINGS_DIALOG_NOT_OPENED' : 'SETTINGS_DIALOG_NOT_CLOSED'),
      dialog_opened: dialogOk,
      dialog_opened_attempt: openedAttempt,
      name_input_present: nameInputPresent,
      dialog_closed: closedOk,
      attempts,
      // 「重命名」走同一 intent 且 focus:'name'（autofocusName）——焦点态真机可目验，本步只断言对话框与输入框在。
      note: '对话框出现判定带 3 次尝试容差（真机手动复现全过而 journey 偶发失败=Radix 菜单开合时序抖动，不是产品缺陷）；attempts[] 记每次尝试的落地标记与最终采样',
    }
  })
}

/**
 * 成员意图链（⋯ →「成员」→ 项目 Tab 成员面板）带重试容差：真机数据显示本步骤在 journey
 * 里多次失败而同一状态手动复现全部 2 秒内成功（含全新挂载/已挂载/置顶态三变体）——判定为
 * 落地时序竞态导致的测量脆弱，不是产品缺陷。故外层最多 3 次尝试，任一次面板出现即 PASS
 * （记录 attempt 序号）；每次尝试 = 回首页（顶栏首页页签 + 等 strip）→ 悬停验收项目卡 →
 * 开⋯ → 点「成员」→ 等落地（≤20s）→ 轮询面板（前 12s 每 500ms，之后每 2s，单次 ≤30s）。
 * 尝试间隔 1.5s 退避；每次尝试前若成员面板已被上次尝试留开，先关掉再继续。3 次全失败才
 * FAIL，结果 JSON 的 attempts[] 记每次尝试的落地标记与最终采样。
 */
async function stepIntentMembers(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'intent-members', async (stepDir) => {
    const projectId = ctx.projectId
    if (!projectId) return { passed: false, code: 'NO_PROJECT_ID' }
    const cardSelector = HOME_SELECTORS.projectCard(projectId)

    // 现有关闭逻辑抽成本地函数：成功收尾与重试前清残留共用（关闭钮在则点它，否则 Esc，等面板消失）。
    const closeMembersPanel = async (): Promise<boolean> => {
      const closePresent = await evaluate<boolean>(ctx.main, visibleExpression(HOME_SELECTORS.membersClose)).catch(() => false)
      if (closePresent) await clickSelector(ctx.main, HOME_SELECTORS.membersClose, 10_000)
      else await pressEscape(ctx.main)
      await waitFor(ctx.main, '成员面板关闭', 15_000, `!document.querySelector(${JSON.stringify(HOME_SELECTORS.membersPanel)})`).catch(() => undefined)
      return !(await evaluate<boolean>(ctx.main, `Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.membersPanel)}))`))
    }

    /** 单次尝试的落盘读数（attempts[] 一项）。 */
    interface AttemptRecord {
      attempt: number
      panel_opened: boolean
      landed: boolean
      landing_markers: { sidebar_present: boolean; composer_present: boolean; landed: boolean }
      poll: { cadence: string; sample_count: number; final_sample: { t_ms: number; panel: boolean; composer: boolean; sidebar: boolean } | null }
      panel_closed: boolean | null
      menu_items_seen?: Array<{ testid: string | null; text: string }>
      error?: string
    }

    const MAX_ATTEMPTS = 3
    const attempts: AttemptRecord[] = []
    let panelOk = false
    let openedAttempt: number | null = null
    let closedOk = false

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const record: AttemptRecord = {
        attempt,
        panel_opened: false,
        landed: false,
        landing_markers: { sidebar_present: false, composer_present: false, landed: false },
        poll: { cadence: '前12s每500ms，之后每2s，单次≤30s', sample_count: 0, final_sample: null },
        panel_closed: null,
      }
      let openedHere = false
      try {
        // 尝试间隔退避；上次尝试若把面板留开了，先关掉再继续。
        if (attempt > 1) await sleep(1_500)
        const residueOpen = await evaluate<boolean>(ctx.main, `Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.membersPanel)}))`).catch(() => false)
        if (residueOpen) await closeMembersPanel()
        await goHome(ctx.main)
        await hoverSelector(ctx.main, cardSelector)
        await clickSelectorWithScroll(ctx.main, `${cardSelector} ${HOME_SELECTORS.cardMenu}`)
        await waitFor(ctx.main, '卡片菜单出现（成员）', 15_000, visibleExpression(HOME_SELECTORS.menuMembers))
        // 菜单项读数（诊断面）：点「成员」前取，该尝试没开出面板时随 attempts 落盘
        //（看「成员」项在不在、菜单开了几项）。
        const menuItemsSeen = await evaluate<Array<{ testid: string | null; text: string }>>(ctx.main, `(() => {
          return Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).map((el) => ({
            testid: el.getAttribute('data-testid'),
            text: ((el.textContent) || '').replace(/\\s+/g, ' ').trim(),
          }))
        })()`)
        await clickSelector(ctx.main, HOME_SELECTORS.menuMembers, 15_000)
        // 落地先行：意图先进项目 Tab（侧栏或输入框任一出现，最多 20s），再轮询成员面板——
        // 先确认意图链落了地，失败读数好归因。
        try {
          await waitFor(ctx.main, '成员意图落地（项目 Tab 侧栏或输入框出现）', 20_000, `(() => {
            return Boolean(document.querySelector('[data-testid^="project-tab-sidebar"]'))
              || Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.composer)}))
          })()`, 500)
          record.landed = true
        } catch { record.landed = false }
        const landingMarkers = await evaluate<{ sidebar_present: boolean; composer_present: boolean }>(ctx.main, `(() => {
          return {
            sidebar_present: Boolean(document.querySelector('[data-testid^="project-tab-sidebar"]')),
            composer_present: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.composer)})),
          }
        })()`)
        record.landing_markers = { ...landingMarkers, landed: record.landed }
        // POO-430 Fix-C：peek 修复后落地重挂载也会恢复面板，轮询应能等到——节奏改密
        //（前 12s 每 500ms 一次，之后每 2s），每轮记录面板/composer/sidebar；
        // attempts[] 只留最终采样（竞态归因看 landing_markers + final_sample）。
        const pollStart = Date.now()
        const pollDeadline = pollStart + 30_000
        const pollExpr = `(() => {
          const el = document.querySelector(${JSON.stringify(HOME_SELECTORS.membersPanel)})
          const r = el ? el.getBoundingClientRect() : null
          return {
            panel: Boolean(r && r.width > 0 && r.height > 0),
            composer: Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.composer)})),
            sidebar: Boolean(document.querySelector('[data-testid^="project-tab-sidebar"]')),
          }
        })()`
        while (Date.now() < pollDeadline) {
          const markers = await evaluate<{ panel: boolean; composer: boolean; sidebar: boolean }>(ctx.main, pollExpr).catch(() => null)
          if (markers !== null) {
            record.poll.sample_count++
            record.poll.final_sample = { t_ms: Date.now() - pollStart, ...markers }
            if (markers.panel) {
              record.panel_opened = true
              break
            }
          }
          await sleep(Date.now() - pollStart < 12_000 ? 500 : 2_000)
        }
        if (record.panel_opened) {
          panelOk = true
          openedAttempt = attempt
          await screenshotTo(ctx.main, stepDir, 'members-panel')
          record.panel_closed = await closeMembersPanel()
          closedOk = record.panel_closed
          openedHere = true
        } else {
          record.menu_items_seen = menuItemsSeen
        }
      } catch (error) {
        // 单次尝试失败不中断（悬停/菜单/落地等任一环抛错都只记读数）：退避后重试——
        // 竞态容差的全部意义所在。
        record.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
      }
      attempts.push(record)
      if (openedHere) break
    }
    if (!panelOk) {
      // 三次都没等到面板：留最后一次尝试的现场作证据（成功路径的面板截图已在 attempt 内落盘）。
      await screenshotTo(ctx.main, stepDir, 'members-panel').catch(() => undefined)
    }
    const passed = panelOk && closedOk
    return {
      passed,
      code: passed ? undefined : (!panelOk ? 'MEMBERS_PANEL_NOT_OPENED' : 'MEMBERS_PANEL_NOT_CLOSED'),
      panel_opened: panelOk,
      panel_opened_attempt: openedAttempt,
      panel_closed: closedOk,
      attempts,
      note: '面板出现判定带 3 次尝试容差（真机手动复现全过而 journey 偶发失败=落地时序竞态，不是产品缺陷）；attempts[] 记每次尝试的落地标记与最终采样',
    }
  })
}

async function stepEnterpriseFullShot(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'enterprise-full-screenshot', async () => {
    await goHome(ctx.main)
    const shot = await screenshotNamed(ctx, 'home-redesign-03-enterprise-full.png', true)
    return { passed: shot !== null, code: shot === null ? 'SCREENSHOT_FAILED' : undefined, screenshot: shot }
  })
}

async function runEnterpriseSection(ctx: RunContext): Promise<void> {
  await stepHeroGreeting(ctx)
  await stepAppsStripToggle(ctx)
  await stepCreateProject(ctx)
  await stepSendFirstMessage(ctx)
  await stepContinueCard(ctx)
  await stepContinueAction(ctx)
  await stepContinueCardClick(ctx)
  await stepHoverMenuPin(ctx)
  await stepIntentSettings(ctx)
  await stepIntentMembers(ctx)
  await stepEnterpriseFullShot(ctx)
}

// ------------------------------------------------------------------ Section B（personal profile）

/**
 * 空间切换确认对话框选择器（apps/electron/src/renderer/components/product-space/
 * ProductSpaceSwitchDialog.tsx 源码核实：dialog=:69 带 data-switch-phase 相位属性；
 * confirm 相位的确认钮（destructive「停止并切换」）=:203；stopping/target-loading
 * 相位是 disabled 的 busy 钮 =:221，事务提交后对话框卸载）。
 */
const SPACE_SWITCH_DIALOG = {
  dialog: '[data-testid="product-space-switch-dialog"]',
  confirmButton: '[data-testid="product-space-stop-and-switch"]',
  busyButton: '[data-testid="product-space-switch-busy"]',
} as const

/** 空间条目读数（product-space-item 的结构化属性 + 文本，证据落盘用）。 */
interface SpaceItemReading {
  kind: string | null
  name: string | null
  active: string | null
  text: string
}

interface SpaceMenuReading {
  opened: boolean
  already_open: boolean
  items: SpaceItemReading[]
}

/**
 * 开「账号菜单 → 切换空间」子菜单并列出全部空间条目，不点任何条目（点不点由 Node 侧
 * 决定）。账号菜单是开关语义：子菜单已在就不再按账号按钮，否则会把菜单关掉；用页内
 * 合成指针序列（pointermove → pointerdown → mousedown → pointerup → mouseup → click），
 * 与 apps-refactor-space-lib switchProductSpace 同款——CDP 真实鼠标点条目只会收起菜单
 * （终版构建验证过两遍的做法）。
 */
const SPACE_MENU_ITEMS_EXPRESSION = `(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const press = (el) => {
    if (!el) return false
    const o = { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true, view: window }
    el.dispatchEvent(new PointerEvent('pointermove', o))
    el.dispatchEvent(new PointerEvent('pointerdown', { ...o, buttons: 1 }))
    el.dispatchEvent(new MouseEvent('mousedown', { ...o, buttons: 1 }))
    el.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 }))
    el.dispatchEvent(new MouseEvent('mouseup', { ...o, buttons: 0 }))
    el.click()
    return true
  }
  const readItems = () => Array.from(document.querySelectorAll('[data-testid="product-space-item"]')).map((el) => ({
    kind: el.getAttribute('data-space-kind'),
    name: el.getAttribute('data-space-name'),
    active: el.getAttribute('data-active'),
    text: ((el.textContent) || '').replace(/\\s+/g, ' ').trim(),
  }))
  if (document.querySelector('[data-testid="product-space-item"]')) {
    return Promise.resolve({ opened: true, already_open: true, items: readItems() })
  }
  if (!press(document.querySelector('[data-testid="topbar-account"]'))) {
    return Promise.resolve({ opened: false, already_open: false, items: [] })
  }
  return sleep(800).then(() => {
    if (!press(document.querySelector('[data-testid="product-space-switcher"]'))) {
      return { opened: false, already_open: false, items: [] }
    }
    return sleep(800).then(() => ({ opened: true, already_open: false, items: readItems() }))
  })
})()`

/** 页内按 kind+name 点目标空间条目（子菜单若已被收起则重走开菜单序列再点）。 */
const pressSpaceItemExpression = (kind: string, name: string): string => `(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const press = (el) => {
    if (!el) return false
    const o = { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true, view: window }
    el.dispatchEvent(new PointerEvent('pointermove', o))
    el.dispatchEvent(new PointerEvent('pointerdown', { ...o, buttons: 1 }))
    el.dispatchEvent(new MouseEvent('mousedown', { ...o, buttons: 1 }))
    el.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 }))
    el.dispatchEvent(new MouseEvent('mouseup', { ...o, buttons: 0 }))
    el.click()
    return true
  }
  const wantKind = ${JSON.stringify(kind)}
  const wantName = ${JSON.stringify(name)}
  const findTarget = () => Array.from(document.querySelectorAll('[data-testid="product-space-item"]'))
    .find((el) => el.getAttribute('data-space-kind') === wantKind
      && el.getAttribute('data-space-name') === wantName
      && el.getAttribute('data-active') !== 'true')
  const target = findTarget()
  if (target) {
    press(target)
    return sleep(400).then(() => ({ pressed: true, reason: null }))
  }
  if (!press(document.querySelector('[data-testid="topbar-account"]'))) {
    return Promise.resolve({ pressed: false, reason: 'account-button-missing' })
  }
  return sleep(800).then(() => {
    if (!press(document.querySelector('[data-testid="product-space-switcher"]'))) {
      return { pressed: false, reason: 'switcher-missing' }
    }
    return sleep(800).then(() => {
      const reopened = findTarget()
      if (!reopened) return { pressed: false, reason: 'item-missing-after-reopen' }
      press(reopened)
      return sleep(400).then(() => ({ pressed: true, reason: null }))
    })
  })
})()`

const currentSpaceLabelExpression = `(() => {
  const el = document.querySelector(${JSON.stringify(SPACE_SELECTORS.spaceCurrentLabel)})
  return el ? ((el.textContent) || '').replace(/\\s+/g, ' ').trim() : null
})()`

/**
 * Section B 第一步：切到个人空间（真机首跑实证：personal 验收账号登录后默认落在企业
 * 空间——⋯ 菜单含成员 4 项、无我的圈子、strip 有空间应用分组，personal 段断言全按
 * 企业空间现状误判成 FAIL）。链路（源码核实）：topbar-account（TopBar.tsx:632）开账号
 * 菜单 → product-space-switcher（ProductSpaceSwitcher.tsx:41）开子菜单 → product-space-item
 * （:60，data-space-kind 结构化匹配个人条目，locale 无关）点它。无运行中执行时
 * requestSwitch 直接提交事务（App.tsx:1476 注释），有执行时 ProductSpaceSwitchDialog 停在
 * confirm 相位等用户——点确认钮 product-space-stop-and-switch（ProductSpaceSwitchDialog
 * .tsx:203），等 stopping/target-loading（busy 钮 :221）走完、对话框卸载即提交。切换后
 * 回首页等目录健康态就绪再交棒。空间列表没有个人条目时按口径 skip（skipped:true，原因
 * 落盘）：个人段其余步骤按企业空间现状记录、不判 FAIL，journey 整体 ok 不因此为 false。
 */
async function stepSwitchPersonalSpace(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'switch-personal-space', async (stepDir) => {
    await goHome(ctx.main)
    const labelBefore = await evaluate<string | null>(ctx.main, currentSpaceLabelExpression).catch(() => null)
    const listed = await evaluate<SpaceMenuReading>(ctx.main, SPACE_MENU_ITEMS_EXPRESSION)
      .catch(() => ({ opened: false, already_open: false, items: [] as SpaceItemReading[] }))
    const personal = listed.items.find((item) => item.kind === 'personal') ?? null
    // 账号菜单/切换空间子菜单没开出（读不到任何条目）：真实交互失败，如实 FAIL——
    // 不能用 skip 掩盖「菜单打不开」；留现场交人工。
    if (!listed.opened) {
      await pressEscape(ctx.main)
      await screenshotTo(ctx.main, stepDir, 'space-menu-items').catch(() => undefined)
      return {
        passed: false,
        code: 'SPACE_MENU_NOT_OPENED',
        label_before: labelBefore,
        space_items: listed.items,
        note: '账号菜单 → 切换空间子菜单没开出任何 product-space-item（开关语义菜单用页内合成指针序列开；真实交互失败不算环境 skip）',
      }
    }
    // 空间列表里没有个人条目：按口径 skip，不判 FAIL；个人段其余步骤按企业空间现状记录。
    if (personal === null || listed.items.length === 0) {
      const reason = `空间列表没有个人空间条目（items=${JSON.stringify(listed.items)}）——个人段断言按企业空间现状记录`
      ctx.personalSpaceSkip = { skipped: true, reason }
      await pressEscape(ctx.main)
      await screenshotTo(ctx.main, stepDir, 'space-menu-items').catch(() => undefined)
      return {
        passed: true,
        skipped: true,
        code: undefined,
        switched: false,
        label_before: labelBefore,
        space_items: listed.items,
        note: `${reason}；不算 FAIL 的理由：验收账号在该环境没有可切换的个人空间，产品切换链路无从验起，个人段按现状记录`,
      }
    }
    const personalName = personal.name ?? ''
    // 已在个人空间：无需切换（视为达成，不重复点条目）。
    if (labelBefore !== null && personalName !== '' && labelBefore === personalName) {
      await pressEscape(ctx.main)
      return {
        passed: true,
        skipped: false,
        code: undefined,
        switched: false,
        already_on_target: true,
        target_space_text: labelBefore,
        label_before: labelBefore,
        space_items: listed.items,
        note: '当前空间已是个人空间，无需切换',
      }
    }
    // 点个人条目 → 等确认框（有运行中执行时停在 confirm 相位）或直切提交。
    const pressed = await evaluate<{ pressed: boolean; reason: string | null }>(
      ctx.main,
      pressSpaceItemExpression('personal', personalName),
    ).catch(() => ({ pressed: false, reason: 'evaluate-failed' }))
    if (!pressed.pressed) {
      await pressEscape(ctx.main)
      return {
        passed: false,
        code: 'SPACE_ITEM_NOT_PRESSED',
        pressed_reason: pressed.reason,
        label_before: labelBefore,
        space_items: listed.items,
      }
    }
    // 至多 8s：直切路径事务很快提交（标签变更）；有执行时对话框停在 confirm 相位。
    let dialogPhase: string | null = null
    const dialogDeadline = Date.now() + 8_000
    while (Date.now() < dialogDeadline) {
      const labelNow = await evaluate<string | null>(ctx.main, currentSpaceLabelExpression).catch(() => null)
      if (labelNow !== null && labelNow === personalName) break
      const dialogReading = await evaluate<{ present: boolean; phase: string | null }>(ctx.main, `(() => {
        const el = document.querySelector(${JSON.stringify(SPACE_SWITCH_DIALOG.dialog)})
        return { present: Boolean(el), phase: el ? el.getAttribute('data-switch-phase') : null }
      })()`).catch(() => null)
      if (dialogReading?.present) {
        dialogPhase = dialogReading.phase
        break
      }
      await sleep(500)
    }
    let confirmed = false
    if (dialogPhase !== null) {
      if (dialogPhase !== 'confirm') {
        // 非 confirm 相位（stop-failed/target-failed/target-access-lost）是要人裁决的
        // 失败面，如实 FAIL 留现场，不自动重试。
        await screenshotTo(ctx.main, stepDir, 'switch-dialog-unexpected-phase').catch(() => undefined)
        await pressEscape(ctx.main)
        return {
          passed: false,
          code: 'SWITCH_DIALOG_UNEXPECTED_PHASE',
          dialog_phase_seen: dialogPhase,
          label_before: labelBefore,
          space_items: listed.items,
        }
      }
      await screenshotTo(ctx.main, stepDir, 'switch-confirm-dialog').catch(() => undefined)
      await clickSelector(ctx.main, SPACE_SWITCH_DIALOG.confirmButton, 15_000)
      confirmed = true
      // stopping/target-loading（busy 钮）走完 → 事务提交 → 对话框卸载。
      await waitFor(ctx.main, '切换确认对话框关闭（事务提交）', 90_000,
        `!document.querySelector(${JSON.stringify(SPACE_SWITCH_DIALOG.dialog)})`, 800)
    }
    // 等当前空间标签变成个人空间（CurrentProductSpaceLabel 随提交重渲染；精确相等，
    // 避免 includes 撞上企业名子串）。
    const labelAfter = await waitFor<string | null>(ctx.main, '当前空间标签变成个人空间', 60_000, `(() => {
      const el = document.querySelector(${JSON.stringify(SPACE_SELECTORS.spaceCurrentLabel)})
      if (!el) return null
      const t = ((el.textContent) || '').replace(/\\s+/g, ' ').trim()
      return t === ${JSON.stringify(personalName)} ? t : null
    })()`, 800).catch(() => null)
    const switched = labelAfter !== null
    if (switched) {
      // 切换后等首页就绪（goHome 等「我的应用」分区 / strip / 工具栏目录健康态）。
      await goHome(ctx.main)
    }
    return {
      passed: switched,
      code: switched ? undefined
        : (dialogPhase !== null && confirmed ? 'SWITCH_DIALOG_STUCK' : 'SWITCH_NOT_COMMITTED'),
      switched,
      already_on_target: false,
      dialog_parked: dialogPhase !== null,
      dialog_phase_seen: dialogPhase,
      dialog_confirmed: confirmed,
      target_space_text: labelAfter ?? personalName,
      label_before: labelBefore,
      space_items: listed.items,
      note: switched
        ? '切换链路：账号菜单 → 切换空间子菜单 → 个人条目（页内合成指针序列，CDP 真实鼠标点条目只会收起菜单）；确认框只在有运行中执行时出现'
        : undefined,
    }
  })
}

async function stepPersonalHome(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'personal-home', async (stepDir) => {
    await goHome(ctx.main)
    const facts = await readHomeFacts(ctx.main)
    // switch-personal-space 已 skip（环境没有可切换的个人空间条目）：断言面按企业空间
    // 现状记录、不判 FAIL——验收账号落企业空间是环境错位，不是首页产品缺陷。
    if (ctx.personalSpaceSkip.skipped) {
      return {
        passed: true,
        skipped: true,
        code: undefined,
        facts,
        note: ctx.personalSpaceSkip.reason ?? '空间切换步已 skip：个人首页断言按现状记录，不判 FAIL',
      }
    }
    const hero = judgeHero(facts, ctx.bundle, new Date().getHours(), false)
    // 无成员显示：整页不出现「N 位成员」行（enterprise-only 渲染）。
    const memberSeen = await memberCountSeenOnPage(ctx.main, ctx.bundle)
    // 无 ⋯「成员」项：任取一张项目卡开菜单（无卡则按环境 not_run）。
    let menuChecked: boolean | null = null
    let membersItemAbsent: boolean | null = null
    let menuItemCount: number | null = null
    const firstCardId = facts.project_card_ids[0] ?? null
    if (firstCardId) {
      menuChecked = true as boolean
      const cardSelector = HOME_SELECTORS.projectCard(firstCardId)
      await hoverSelector(ctx.main, cardSelector)
      await clickSelectorWithScroll(ctx.main, `${cardSelector} ${HOME_SELECTORS.cardMenu}`)
      await waitFor(ctx.main, '卡片菜单出现（个人）', 15_000, visibleExpression(HOME_SELECTORS.menuPin))
      membersItemAbsent = !(await evaluate<boolean>(ctx.main, `Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.menuMembers)}))`))
      menuItemCount = await evaluate<number>(ctx.main, `document.querySelectorAll(${JSON.stringify(HOME_SELECTORS.menuItem)}).length`)
      await screenshotTo(ctx.main, stepDir, 'personal-menu')
      await pressEscape(ctx.main)
    }
    const personalCue = facts.circles_link_present
    const passed = hero.passed && !memberSeen && (menuChecked === false || (membersItemAbsent === true && menuItemCount === 3))
    return {
      passed,
      code: passed ? undefined
        : !hero.passed ? hero.code ?? 'HERO_FAILED'
          : memberSeen ? 'MEMBER_LINE_PRESENT'
            : membersItemAbsent === false ? 'MEMBERS_ITEM_PRESENT' : 'MENU_ITEM_COUNT_NOT_3',
      hero_verdict: hero,
      member_line_seen: memberSeen,
      circles_link_present: personalCue,
      menu_checked: menuChecked,
      members_item_absent: membersItemAbsent,
      menu_item_count: menuItemCount,
      note: menuChecked === false ? '首页没有项目卡：⋯ 菜单断言无从做起，按环境跳过（成员项缺失以企业段对照）' : undefined,
    }
  })
}

async function stepGuideCard(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'guide-card', async (stepDir) => {
    // ---- 种新用户 → reload → 引导卡出现
    const seeded = await seedGuideNewUser(ctx.main)
    await reloadRenderer(ctx.main)
    await goHome(ctx.main)
    const appeared = await evaluate<boolean>(ctx.main, visibleExpression(HOME_SELECTORS.guideCard))
    const shot = await screenshotNamed(ctx, 'home-redesign-04-guide.png')
    if (!appeared) {
      return { passed: false, code: 'GUIDE_CARD_NOT_SHOWN', seeded, screenshot: shot }
    }
    // ---- step1：ack 先落（actedAt）再开创建入口；卡片当次消失
    await clickSelector(ctx.main, HOME_SELECTORS.guideStep(1), 15_000)
    let createOpened = false
    try {
      await waitFor(ctx.main, '创建入口打开（创建项目对话框）', 20_000, visibleExpression(HOME_SELECTORS.createDialog))
      createOpened = true
    } catch { createOpened = false }
    const cardGoneAfterStep = !(await evaluate<boolean>(ctx.main, `Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.guideCard)}))`))
    await screenshotTo(ctx.main, stepDir, 'step1-opened-create')
    // 关闭创建入口（有专属关闭钮点它，否则 Esc）。
    if (createOpened) {
      const closePresent = await evaluate<boolean>(ctx.main, visibleExpression(HOME_SELECTORS.createClose)).catch(() => false)
      if (closePresent) await clickSelector(ctx.main, HOME_SELECTORS.createClose, 10_000)
      else await pressEscape(ctx.main)
      await waitFor(ctx.main, '创建对话框关闭', 15_000, `!document.querySelector(${JSON.stringify(HOME_SELECTORS.createDialog)})`).catch(() => undefined)
    }
    // ---- 再种一次 → 点关闭钮 → 消失且重挂不出现
    await seedGuideNewUser(ctx.main)
    await reloadRenderer(ctx.main)
    await goHome(ctx.main)
    const reappeared = await evaluate<boolean>(ctx.main, visibleExpression(HOME_SELECTORS.guideCard))
    if (!reappeared) {
      return { passed: false, code: 'GUIDE_CARD_NOT_RESOWN', seeded, create_opened: createOpened, card_gone_after_step: cardGoneAfterStep }
    }
    await clickSelector(ctx.main, HOME_SELECTORS.guideClose, 15_000)
    await waitFor(ctx.main, '引导卡关闭', 10_000, `!document.querySelector(${JSON.stringify(HOME_SELECTORS.guideCard)})`).catch(() => undefined)
    const goneAfterClose = !(await evaluate<boolean>(ctx.main, `Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.guideCard)}))`))
    await reloadRenderer(ctx.main)
    await goHome(ctx.main)
    const staysGone = !(await evaluate<boolean>(ctx.main, `Boolean(document.querySelector(${JSON.stringify(HOME_SELECTORS.guideCard)}))`))
    const passed = createOpened && cardGoneAfterStep && goneAfterClose && staysGone
    return {
      passed,
      code: passed ? undefined
        : !createOpened ? 'GUIDE_STEP1_CREATE_NOT_OPENED'
          : !cardGoneAfterStep ? 'GUIDE_CARD_STILL_VISIBLE_AFTER_STEP'
            : !goneAfterClose ? 'GUIDE_CARD_NOT_CLOSED' : 'GUIDE_CARD_REMOUNTED',
      seeded_first: seeded,
      create_opened: createOpened,
      card_gone_after_step: cardGoneAfterStep,
      gone_after_close: goneAfterClose,
      stays_gone_after_reload: staysGone,
      screenshot: shot,
    }
  })
}

async function stepPersonalApps(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'personal-apps', async () => {
    await goHome(ctx.main)
    const facts = await readHomeFacts(ctx.main)
    // switch-personal-space 已 skip：strip 现状（可能含空间应用分组）照实记录，不判 FAIL。
    if (ctx.personalSpaceSkip.skipped) {
      return {
        passed: true,
        skipped: true,
        code: undefined,
        strip_present: facts.strip_present,
        strip_empty_present: facts.strip_empty_present,
        mine_label_present: facts.strip_mine_label_present,
        strip_item_count: facts.strip_item_count,
        note: ctx.personalSpaceSkip.reason ?? '空间切换步已 skip：个人应用条断言按现状记录，不判 FAIL',
      }
    }
    // 个人空间 strip：只有「我的」分组（设备本机 + 空间保存行）；分区皆空 → stripEmpty 文案行。
    const emptyFace = facts.strip_empty_present
    const mineGroup = facts.strip_mine_label_present && facts.strip_item_count > 0
    const stripPresent = facts.strip_present
    const passed = stripPresent && (emptyFace || mineGroup)
    return {
      passed,
      code: passed ? undefined : !stripPresent ? 'STRIP_MISSING' : emptyFace ? 'BOTH_FACES_PRESENT' : 'NO_ITEMS_AND_NO_EMPTY_FACE',
      strip_present: stripPresent,
      strip_empty_present: emptyFace,
      mine_label_present: facts.strip_mine_label_present,
      strip_item_count: facts.strip_item_count,
      note: '个人空间无空间应用分组（HomePage 按 spaceKind 收起）；strip 项 testid 不分来源，只能以「我的」分组行在 + 无空态 两者取一',
    }
  })
}

async function stepPersonalFullShot(ctx: RunContext): Promise<boolean> {
  return runStep(ctx, 'personal-full-screenshot', async () => {
    await goHome(ctx.main)
    const shot = await screenshotNamed(ctx, 'home-redesign-05-personal.png', true)
    return { passed: shot !== null, code: shot === null ? 'SCREENSHOT_FAILED' : undefined, screenshot: shot }
  })
}

async function runPersonalSection(ctx: RunContext): Promise<void> {
  await stepSwitchPersonalSpace(ctx)
  await stepPersonalHome(ctx)
  await stepGuideCard(ctx)
  await stepPersonalApps(ctx)
  await stepPersonalFullShot(ctx)
}

// ------------------------------------------------------------------ run 子命令

const SECTION_VALUES = ['enterprise', 'personal'] as const
type SectionName = (typeof SECTION_VALUES)[number]

async function cmdRun(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const sectionRaw = (flags.get('section')?.trim() || 'enterprise')
  if (!(SECTION_VALUES as readonly string[]).includes(sectionRaw)) {
    throw new LiveAdminError('USAGE_ERROR', `--section 只支持 ${SECTION_VALUES.join('|')}，收到：${sectionRaw}`, 2)
  }
  const section = sectionRaw as SectionName
  const projectName = flags.get('project-name')?.trim() || defaultProjectName()
  const turnTimeoutMs = flags.has('turn-timeout-ms')
    ? parseCount(requireFlag(flags, 'turn-timeout-ms'), '--turn-timeout-ms', 30 * 60_000)
    : TURN_TIMEOUT_MS

  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const pointer: SessionPointer = readSessionPointer(repoRoot, instance, instanceRoot)
  requireStagingSession(pointer.session)

  const dir = join(evidenceDir, 'home-redesign')
  ensureDir(dir)

  const { cdp, main } = await connectMain(pointer.session)
  const summary: Record<string, unknown> = {
    schema_version: STEP_SCHEMA_VERSION,
    journey: 'home-redesign',
    phase: 'run',
    status: 'running',
    section,
    instance,
    instance_root: instanceRoot,
    project_name: section === 'enterprise' ? projectName : null,
    started_at: new Date().toISOString(),
    repo_head: pointer.session.head,
    steps: {} as Record<string, StepOutcome>,
    screenshots: {} as Record<string, string | null>,
    notes: [] as string[],
  }
  const ctx: RunContext = {
    main,
    bundle: { language: '', file: '', primary: {}, fallback: {} },
    dir,
    steps: {},
    summary,
    turnTimeoutMs,
    projectName,
    projectId: null,
    sessionId: null,
    personalSpaceSkip: { skipped: false, reason: null },
    persist: () => {
      summary.steps = { ...ctx.steps }
      summary.finished_at = new Date().toISOString()
      writePrivateJson(join(dir, 'summary.json'), summary)
    },
  }

  try {
    // 语言与 locale 文案面（断言用），先探后载：载不到按环境错误退出。
    const probe = await evaluate<{ lng: string | null; nav: string }>(main, LANGUAGE_PROBE_EXPRESSION)
    const detected = probe.lng?.trim() || probe.nav || 'en'
    ctx.bundle = loadLocaleBundle(repoRoot, detected)
    summary.locale = { detected_language: detected, resolved_language: ctx.bundle.language, file: ctx.bundle.file }
    info(`语言探测：i18nextLng=${probe.lng ?? '(缺)'} → 使用 ${ctx.bundle.file}`)
    ctx.persist()

    if (section === 'enterprise') await runEnterpriseSection(ctx)
    else await runPersonalSection(ctx)

    summary.status = 'finished'
  } catch (error) {
    summary.status = 'aborted'
    summary.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    throw error
  } finally {
    cdp.close()
    ctx.persist()
  }

  // ---- 文本报告（每步 PASS/FAIL + 证据指针）与 stdout JSON
  const outcomes = Object.values(ctx.steps)
  const failed = outcomes.filter((step) => !step.passed)
  const reportLines: string[] = [
    `home-redesign journey 报告（POO-430 首页改版验收）`,
    `section=${section} language=${ctx.bundle.language}（${ctx.bundle.file}）`,
    `project_name=${section === 'enterprise' ? projectName : '-'} started_at=${String(summary.started_at)} finished_at=${String(summary.finished_at)}`,
    '',
    '步骤：',
  ]
  for (const step of outcomes) {
    reportLines.push(`  [${step.passed ? 'PASS' : 'FAIL'}] ${step.name}${step.code ? ` code=${step.code}` : ''}（${step.elapsed_seconds ?? '?'}s）result.json=steps/${step.name}/result.json`)
  }
  reportLines.push('', '指定截图：')
  for (const name of ['home-redesign-01-continue.png', 'home-redesign-02-hover-menu.png', 'home-redesign-03-enterprise-full.png', 'home-redesign-04-guide.png', 'home-redesign-05-personal.png']) {
    const exists = existsSync(join(dir, name))
    if (exists) reportLines.push(`  ${join(dir, name)}`)
  }
  const notes = outcomes.filter((step) => typeof step.note === 'string').map((step) => `${step.name}: ${step.note}`)
  if (notes.length > 0) {
    reportLines.push('', '备注：')
    for (const note of notes) reportLines.push(`  - ${note}`)
  }
  const reportFile = join(dir, 'report.txt')
  writePrivateJson(reportFile.replace(/\.txt$/, '.json'), { ok: failed.length === 0, section, steps: ctx.steps, notes })
  writeFileSync(reportFile, `${redactSecrets(reportLines.join('\n'))}\n`, { mode: 0o600 })

  console.log(JSON.stringify({
    ok: failed.length === 0,
    phase: 'home-redesign',
    section,
    language: ctx.bundle.language,
    project_id: ctx.projectId,
    session_id: ctx.sessionId,
    failed_steps: failed.map((step) => ({ name: step.name, code: step.code ?? null })),
    evidence_dir: dir,
    report: reportFile,
  }))
  process.exitCode = failed.length === 0 ? 0 : 1
}

// ------------------------------------------------------------------ CLI 入口

const USAGE = '用法：bun apps/electron/e2e/live-admin/journeys/home-redesign.ts run --instance <N> --instance-root <目录> --evidence-dir <目录> [--section enterprise|personal] [--project-name <名>] [--turn-timeout-ms <毫秒>]（实例先由 launch.ts/login.ts 起好并登录好；evidence-dir 必须在工作树之外）'

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const subcommand = argv[0] ?? ''
  info(`子命令 ${subcommand || '(缺)'} 开始`)
  try {
    if (subcommand === 'run') await cmdRun(argv.slice(1))
    else throw new LiveAdminError('USAGE_ERROR', `未知子命令：${subcommand || '(缺)'}`, 2, USAGE)
  } catch (error) {
    const code = error instanceof LiveAdminError ? error.code : 'INTERNAL_ERROR'
    const message = redactSecrets(error instanceof Error ? error.message : String(error))
    console.log(JSON.stringify({ ok: false, code, message }))
    console.error(`${LOG_PREFIX} 失败 ${code}：${message}`)
    process.exitCode = error instanceof LiveAdminError ? error.exitCode : 1
  }
}

if (import.meta.main) await main()
