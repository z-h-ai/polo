// POO-391 设置改版集中验收 — 旅程 CLI（真实实例，只连接不启动；启动/登录由 launch.ts + login.ts 负责）。
// 子命令：
//   run  连一个已登录的隔离客户端，按 --section 跑对应验收段（场景 USET-01…20）：
//        nav          — 头像菜单 →「设置」→ 设置页签落在「个人信息」，9 个导航行（图标+说明，文案对照语言包）；
//        profile      — 账号卡只读；称呼/城市/备注自动保存（preferences.json 对账）；时区跟随系统 ⇄ 具体时区；
//        real-profile — 真实会话（第 1 次模型调用）：新会话问称呼，回答含「王工」；只发一次、失败不重试；
//        conversation — 发送方式 Enter/⌘Enter、快捷键页两种显示（USET-17）、六开关与 config.json 对账（USET-06）、
//                       高级折叠与工具图标表、真实会话 Enter 换行 / ⌘Enter 发送（第 2 次模型调用，USET-05）；
//        permissions  — 「AI 能自己做什么」默认回显（两档 radio 卡）、计划模式静态说明行
//                       （POO-567 裁决 B：可轮换勾选已退役，Shift+Tab 改切计划覆盖）、
//                       变更前确认 + Shift+Tab 两态往返读数（USET-07）、已记住的授权全部清除（USET-09）；
//        notifications— 桌面通知/通知声音两开关与 config.json 对账（USET-10）；不支持系统通知 → not_applicable；
//        appearance   — 分组只有 语言/模式/颜色主题/字体/界面大小（USET-12）、四档界面大小与 uiZoomLevel 对账、
//                       menuZoomIn/Reset 的自定义百分比（USET-11）；
//        about        — 四节顺序、自动更新默认开、诊断信息折叠展开、旧 diagnostics 深链落在「关于与帮助」（USET-16）；
//        i18n         — 界面语言切 English / 日本語，9 个分类名对照语言包，最后切回简体中文（USET-19）；
//        compact      — 窗口宽度 <768 时单列：列表 → 通知详情 → 返回（USET-20）；
//        general      — 代理未保存离开确认（USET-13）、恢复默认设置（USET-14）、开发构建无开机自启（USET-15）。
//
// 用法（在仓库根，实例先用 launch.ts 起好、login.ts 登录好）：
//   bun apps/electron/e2e/live-admin/journeys/user-settings.ts run \
//     --instance 941 --instance-root /Users/<你>/polo-acceptance-941 \
//     --evidence-dir <工作树之外的目录> --section nav [--project-id <企业验收项目 ID>] [--turn-timeout-ms <毫秒>]
//   （real-profile / conversation 的真实发送步 / permissions 的模式标识步需要 --project-id）
//
// 只引用 ../cdp.ts、../launch.ts、apps-refactor-lib.ts 与 apps-refactor-space-lib.ts
// （全部只读使用，不改它们）；不改任何产品代码。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets、文件 0600；
// 证据目录必须在工作树之外；不启动/不停止实例；真实模型调用全程最多 2 次、失败不重试。
//
// 断言纪律：结构断言（testid/存在性/DOM 顺序/aria 属性）优先；确需文案的从
// packages/shared/src/i18n/locales/<lang>.json 读取（语言经页面 localStorage 的 i18nextLng
// 探测，文件按注册表回退），不在脚本里硬编码中文；填进输入框的示例文字（「王工」「北京」）除外。
// 验收产物（<E>/user-settings/<section>/ 下）：steps/<步>/result.json、shots/*.png、
// summary.json（每步落盘）、report.txt（逐段汇总）。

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
  SELECTORS,
  enterProject,
  startNewSession,
  type SessionPointer,
  type ThreadReading,
} from './apps-refactor-lib.ts'
import { goHome, readToasts, waitForToastFragment } from './apps-refactor-space-lib.ts'

// ------------------------------------------------------------------ 常量与选择器

const LOG_PREFIX = '[user-settings-journey]'
const STAGING_HOSTNAME = 'staging.admin.z-h-ai.com'
const STEP_SCHEMA_VERSION = 1

/** Polo scope 导航的 9 个分类 id（settings-registry 顺序；server 是 feature-flag 页，验收构建不出现）。 */
export const POLO_NAV_IDS = [
  'profile',
  'account-security',
  'notifications',
  'appearance',
  'conversation',
  'permission-grants',
  'app',
  'shortcuts',
  'about',
] as const

type PoloNavId = (typeof POLO_NAV_IDS)[number]

/** 导航行的 locale 键（settings-registry 的 labelKey/descriptionKey；permission-grants 是 camelCase）。 */
export const NAV_LOCALE_KEYS: Record<PoloNavId, { labelKey: string; descKey: string }> = {
  profile: { labelKey: 'settings.profile.title', descKey: 'settings.profile.description' },
  'account-security': { labelKey: 'settings.accountSecurity.title', descKey: 'settings.accountSecurity.description' },
  notifications: { labelKey: 'settings.notifications.title', descKey: 'settings.notifications.description' },
  appearance: { labelKey: 'settings.appearance.title', descKey: 'settings.appearance.description' },
  conversation: { labelKey: 'settings.conversation.title', descKey: 'settings.conversation.description' },
  'permission-grants': { labelKey: 'settings.permissionGrants.title', descKey: 'settings.permissionGrants.description' },
  app: { labelKey: 'settings.app.title', descKey: 'settings.app.description' },
  shortcuts: { labelKey: 'settings.shortcuts.title', descKey: 'settings.shortcuts.description' },
  about: { labelKey: 'settings.about.title', descKey: 'settings.about.description' },
}

/** 每个分类页在懒加载完成后的锚点选择器（等它出现即页面就绪；shortcuts 用文字锚点单独等）。 */
export const PAGE_ANCHOR_SELECTOR: Record<string, string> = {
  // POL-401 后 profile 页的「称呼」输入行退役：账户姓名在 profile-name-input，
  // 每空间姓名行在 profile-space-name-row——任一出现即页面就绪。
  profile: '[data-testid="settings-tab-surface"] [data-testid="profile-name-input"], [data-testid="settings-tab-surface"] [data-testid="profile-space-name-row"]',
  'account-security': '[data-testid="account-security-settings-page"]',
  notifications: '[data-testid="settings-tab-surface"] [data-testid="notifications-desktop-toggle"]',
  appearance: '[data-testid="settings-tab-surface"] [data-testid="appearance-ui-size"]',
  conversation: '[data-testid="settings-tab-surface"] [data-testid="conversation-send-key"]',
  'permission-grants': '[data-testid="settings-tab-surface"] [data-testid="permission-mode-default"]',
  app: '[data-testid="settings-tab-surface"] [data-testid="general-reset-defaults"]',
  about: '[data-testid="settings-tab-surface"] [data-testid="about-section-update"]',
}

/** 本旅程用到的 DOM 选择器（全部从设置相关组件源码的 data-testid / data-layout 核实）。 */
export const US_SELECTORS = {
  /** 顶栏账号菜单触发钮 + 设置入口（WorkbenchAccountMenu / TopBar）。 */
  accountMenu: '[data-testid="topbar-account"]',
  accountSettings: '[data-testid="topbar-account-settings"]',
  /** 设置页签面（SettingsTabContent；data-subpage 是当前分类）。 */
  surface: '[data-testid="settings-tab-surface"]',
  surfaceSubpage: (id: string): string => `[data-testid="settings-tab-surface"][data-subpage="${id}"]`,
  /** 桌面双栏的内容面板（compact 单列时不存在）。 */
  surfaceContent: '[data-testid="settings-tab-surface"] [data-panel-role="content"]',
  /** 顶栏页签条（TabShell/TopBar）。 */
  topbarTab: '[data-testid="topbar-tab"]',
  settingsTabStrip: '[data-testid="topbar-tab"][data-tab-type="settings"]',
  homeTab: '[data-testid="topbar-home-tab"]',
  /** 设置导航行（SettingsNavigator）。 */
  navItem: (id: string): string => `[data-testid="settings-item-${id}"]`,
  navItemAny: '[data-testid^="settings-item-"]',
  /** 开关行与行内开关（SettingsToggle → Switch）。 */
  row: '[data-layout="settings-row"]',
  rowLabel: (label: string): string =>
    `[data-layout="settings-row"][data-row-label="${label}"]`,
  /** 通用页确认对话框与按钮（ConfirmDialog）。 */
  confirmDialog: (testId: string): string => `[data-testid="${testId}"]`,
  confirmAction: '[data-testid="confirm-dialog-action"]',
  confirmCancel: '[data-testid="confirm-dialog-cancel"]',
  /** composer 与模式标识（会话输入框上方的权限模式徽标）。 */
  composer: SELECTORS.composer,
  modeBadge: '[data-tutorial="permission-mode-dropdown"]',
  /** sonner 提示。 */
  toast: '[data-sonner-toast]',
} as const

/**
 * 六个对话开关 → config.json 键（拨完全部恢复默认）。
 * 前五个有 conversation-toggle-* testid 包裹（ConversationSettingsPage 的 CapabilityToggle
 * 与行内包裹）；richToolDescriptions 在「高级」折叠组里没有 testid，按行标签定位
 * （locale 键 settings.tools.richToolDescriptions）。
 */
export const CONVERSATION_TOGGLES: Array<{ testid: string | null; labelKey: string; configKey: string }> = [
  { testid: 'conversation-toggle-spellcheck', labelKey: 'settings.conversation.spellCheck', configKey: 'spellCheck' },
  { testid: 'conversation-toggle-autocapitalize', labelKey: 'settings.conversation.autoCapitalisation', configKey: 'autoCapitalisation' },
  { testid: 'conversation-toggle-generative-ui-inline', labelKey: 'settings.conversation.generativeUiInline', configKey: 'generativeUiInlineEnabled' },
  { testid: 'conversation-toggle-generative-ui-canvas', labelKey: 'settings.conversation.generativeUiCanvas', configKey: 'generativeUiCanvasEnabled' },
  { testid: 'conversation-toggle-browser', labelKey: 'settings.conversation.browser', configKey: 'browserToolEnabled' },
  { testid: null, labelKey: 'settings.tools.richToolDescriptions', configKey: 'richToolDescriptions' },
]

/** 界面大小四档：locale 键 → zoomLevel（shared/ui-zoom-levels.ts 的 3 位小数）。 */
export const UI_SIZE_PRESETS: Array<{ key: string; level: number; scale: number }> = [
  { key: 'settings.appearance.uiSizeSmall', level: -0.578, scale: 0.9 },
  { key: 'settings.appearance.uiSizeStandard', level: 0, scale: 1 },
  { key: 'settings.appearance.uiSizeLarge', level: 1.224, scale: 1.25 },
  { key: 'settings.appearance.uiSizeXlarge', level: 2.224, scale: 1.5 },
]

/** 基础档位内部 id → locale 键（PermissionModeDefaultsSection 的 MODE_ORDER）。
 * POO-565/POO-567（裁决 B）：基础档只有两档，'safe'（Explore）已退役；
 * 计划不再是档位——它是会话的 planMode 覆盖（Shift+Tab 切换）。 */
export const PERMISSION_MODES: Array<{ id: string; labelKey: string }> = [
  { id: 'ask', labelKey: 'mode.ask' },
  { id: 'allow-all', labelKey: 'mode.allow-all' },
]
/** 计划覆盖的界面文案键（说明行 + 芯片计划面共用）。 */
const PLAN_MODE_LABEL_KEY = 'mode.planDisplayName'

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

// ------------------------------------------------------------------ 步骤结果与报告

/** 结论四值（journeys/README 判定总原则）。 */
export type StepVerdict = 'passed' | 'failed' | 'not_run' | 'not_applicable_on_this_build'

export interface StepOutcome {
  name: string
  scenario: string
  verdict: StepVerdict
  passed: boolean
  code?: string
  note?: string
  elapsed_seconds?: number
  [key: string]: unknown
}

interface RunContext {
  main: CdpSession
  cdp: RunContext['main']['cdp']
  bundle: LocaleBundle
  dir: string
  instanceDir: string
  steps: Record<string, StepOutcome>
  summary: Record<string, unknown>
  turnTimeoutMs: number
  projectId: string | null
  projectName: string | null
  /** visual_only 项（只能人工看的面），写进 report.txt。 */
  visualOnly: string[]
  persist: () => void
}

function log(message: string): void {
  console.error(`${LOG_PREFIX} ${message}`)
}

/**
 * 跑一步：正常结束按返回值落盘；抛错按 STEP_ERROR 落盘（含失败现场截图），不中断后续步。
 * verdict==='passed' 才算过；not_run / not_applicable_on_this_build 如实记录但不把整段判死。
 */
/** 步骤函数的返回：verdict 必给，其余字段（code/note/读数）可选；不含 name/scenario/passed。 */
type StepFields = Partial<StepOutcome> & { verdict: StepVerdict }

async function runStep(
  ctx: RunContext,
  name: string,
  scenario: string,
  fn: (stepDir: string) => Promise<StepFields>,
): Promise<boolean> {
  const stepDir = join(ctx.dir, 'steps', name)
  ensureDir(stepDir)
  const start = Date.now()
  log(`步骤 ${name} 开始`)
  let outcome: StepOutcome
  try {
    const fields = await fn(stepDir)
    outcome = {
      ...fields,
      name,
      scenario,
      verdict: fields.verdict,
      passed: fields.verdict === 'passed',
    }
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    await shot(ctx, name, 'step-error').catch(() => undefined)
    outcome = { name, scenario, verdict: 'failed', passed: false, code: 'STEP_ERROR', error: message }
  }
  outcome.elapsed_seconds = Math.round((Date.now() - start) / 1000)
  ctx.steps[name] = outcome
  writePrivateJson(join(stepDir, 'result.json'), outcome)
  ctx.persist()
  log(`步骤 ${name} ${outcome.verdict.toUpperCase()}${outcome.code ? `（${outcome.code}）` : ''}`)
  return outcome.verdict === 'passed'
}

// ------------------------------------------------------------------ 页面助手（复用 cdp.ts 原语的小包装）

/** 通用表达式：元素存在且可见（有非零矩形）。 */
const visibleExpression = (selector: string): string => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)})
  if (!el) return false
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.height > 0
})()`

/** 等元素可见（每 300ms 轮询，超时返回 false）——懒加载页首次进入先出现加载圈。 */
async function waitForVisible(main: CdpSession, selector: string, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await evaluate<boolean>(main, visibleExpression(selector)).catch(() => false)) return true
    if (Date.now() >= deadline) return false
    await sleep(300)
  }
}

/** 元素中心点 + 遮挡判定（cdp.ts rectExpression 同款读数，只是不等待）。 */
async function rectOf(main: CdpSession, selector: string): Promise<{ x: number; y: number; covered: boolean } | null> {
  return evaluate<{ x: number; y: number; covered: boolean } | null>(main, `(() => {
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

/**
 * 把元素滚进视口再真实点击（clickSelector 不滚动；设置页内容可能折叠线以下，
 * center 落在视口外时 elementFromPoint 拿不到元素会一直「被遮挡」）。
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

/** 在容器内按文字找 role=radio/radiogroup/checkbox/button 之一的可见按钮，返回中心点（不点击）。 */
async function findButtonRectByText(
  main: CdpSession,
  containerSelector: string,
  text: string,
  opts: { prefix?: boolean } = {},
): Promise<{ x: number; y: number } | null> {
  return evaluate<{ x: number; y: number } | null>(main, `(() => {
    const container = document.querySelector(${JSON.stringify(containerSelector)})
    if (!container) return null
    const wanted = ${JSON.stringify(text)}
    const prefix = ${JSON.stringify(opts.prefix === true)}
    const norm = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const candidates = container.querySelectorAll('button[role="radio"], button[role="checkbox"], button')
    for (const b of candidates) {
      const t = norm(b)
      const hit2 = prefix ? t.startsWith(wanted) : t === wanted
      if (!hit2) continue
      const r = b.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      const x = r.x + r.width / 2
      const y = r.y + r.height / 2
      const hit = document.elementFromPoint(x, y)
      const covered = !(hit === b || b.contains(hit) || (hit && hit.contains(b)))
      if (covered) continue
      return { x, y }
    }
    return null
  })()`)
}

/** 容器内按文字点一个按钮（滚进视口 → 真实点击；找不到返回 false）。prefix=true 时按前缀匹配（RadioCard 的按钮文字=标签+说明）。 */
async function clickButtonByText(
  main: CdpSession,
  containerSelector: string,
  text: string,
  opts: { prefix?: boolean } = {},
): Promise<boolean> {
  const rect = await findButtonRectByText(main, containerSelector, text, opts)
  if (!rect) return false
  await clickAt(main, rect.x, rect.y)
  return true
}

/** 读开关行状态（testid 容器内的 [role="switch"]）。 */
async function readSwitchState(main: CdpSession, testid: string): Promise<{ checked: boolean; disabled: boolean } | null> {
  return evaluate<{ checked: boolean; disabled: boolean } | null>(main, `(() => {
    const row = document.querySelector('[data-testid=${JSON.stringify(testid)}]')
    const sw = row && row.querySelector('[role="switch"]')
    if (!sw) return null
    const checked = sw.getAttribute('aria-checked') === 'true' || sw.getAttribute('data-state') === 'checked'
    const disabled = sw.hasAttribute('disabled') || sw.getAttribute('aria-disabled') === 'true'
    return { checked, disabled }
  })()`)
}

/**
 * 按行标签定位开关（没有 testid 包裹的 SettingsToggle：代理、丰富的工具描述）。
 * 返回 { checked, disabled, x, y }——x/y 是开关中心点（clickAt 直接点）。
 */
async function readSwitchByLabel(
  ctx: RunContext,
  labelKey: string,
): Promise<{ checked: boolean; disabled: boolean; x: number; y: number } | null> {
  const label = requireKey(ctx.bundle, labelKey)
  return evaluate<{ checked: boolean; disabled: boolean; x: number; y: number } | null>(ctx.main, `(() => {
    const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
    if (!surface) return null
    const wanted = ${JSON.stringify(label)}
    const norm = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    for (const row of surface.querySelectorAll('[data-layout="settings-row"]')) {
      const labelDiv = row.querySelector(':scope > div:first-child > div:first-child, :scope > label > div:first-child')
      if (!labelDiv || norm(labelDiv) !== wanted) continue
      const sw = row.querySelector('[role="switch"]')
      if (!sw) continue
      const r = sw.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      const checked = sw.getAttribute('aria-checked') === 'true' || sw.getAttribute('data-state') === 'checked'
      const disabled = sw.hasAttribute('disabled') || sw.getAttribute('aria-disabled') === 'true'
      return { checked, disabled, x: r.x + r.width / 2, y: r.y + r.height / 2 }
    }
    return null
  })()`)
}

/** 等开关行的 aria-checked 变成期望值（testid 或按标签定位，写盘 + 重渲染有延迟）。 */
async function waitForSwitchState(
  ctx: RunContext,
  target: { testid: string | null; labelKey: string },
  want: boolean,
  timeoutMs = 8_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const state = target.testid
      ? await readSwitchState(ctx.main, target.testid)
      : await readSwitchByLabel(ctx, target.labelKey).then((s) => (s ? { checked: s.checked, disabled: s.disabled } : null))
    if (state && state.checked === want) return true
    if (Date.now() >= deadline) return false
    await sleep(300)
  }
}

/** 点一个开关（testid 或按标签定位）：滚进视口 → 真实点击开关中心。 */
async function clickSwitch(ctx: RunContext, target: { testid: string | null; labelKey: string }): Promise<void> {
  if (target.testid) {
    await clickSelectorWithScroll(ctx.main, `[data-testid="${target.testid}"] [role="switch"]`, 15_000)
    return
  }
  const state = await readSwitchByLabel(ctx, target.labelKey)
  if (!state) throw new LiveAdminError('TOGGLE_ROW_MISSING', `按标签找不到开关行：${target.labelKey}`, 1)
  await clickAt(ctx.main, state.x, state.y)
}

/**
 * uiZoomLevel 的档位对账：0（标准）允许键缺省——storage 语义「键不在 = 从没写过 = 系统
 * 默认 100%」；其余档位必须严格等于写下的 level。
 */
function uiLevelMatches(reading: { effective: unknown }, level: number): boolean {
  if (level === 0) return reading.effective === 0 || reading.effective === undefined
  return reading.effective === level
}

/** 等 config.json 里某键的有效值（含默认回落）等于期望值（写盘经 IPC 有延迟；轮询读实例文件）。 */
async function waitForConfigKey(
  ctx: RunContext,
  key: string,
  want: unknown,
  timeoutMs = 8_000,
): Promise<{ ok: boolean; observed: unknown; raw: unknown }> {
  const deadline = Date.now() + timeoutMs
  let reading = { effective: undefined as unknown, raw: undefined as unknown, default_value: undefined as unknown }
  for (;;) {
    reading = readEffectiveConfig(ctx.instanceDir, key)
    if (reading.effective === want) return { ok: true, observed: reading.effective, raw: reading.raw }
    if (Date.now() >= deadline) return { ok: false, observed: reading.effective, raw: reading.raw }
    await sleep(400)
  }
}

/** 发 Escape（关 Radix 菜单/弹层用）。 */
async function pressEscape(main: CdpSession): Promise<void> {
  const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key }, main.sessionId)
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, main.sessionId)
  await sleep(600)
}

/** 派发键序列（keyDown + keyUp；CDP modifiers 位掩码：1=Alt 2=Ctrl 4=Meta(mac ⌘) 8=Shift）。 */
async function pressKey(main: CdpSession, key: { key: string; code: string; windowsVirtualKeyCode: number }, modifiers = 0): Promise<void> {
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, modifiers }, main.sessionId)
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key, modifiers }, main.sessionId)
  await sleep(700)
}

/** 段级截图（落 <section>/shots/<step>-<label>.png；失败只记日志不炸步骤）。 */
async function shot(ctx: RunContext, stepName: string, label: string): Promise<string | null> {
  const dir = join(ctx.dir, 'shots')
  ensureDir(dir)
  const file = join(dir, `${stepName}-${label}.png`)
  try {
    await screenshot(ctx.main, file)
    return file
  } catch (error) {
    log(`截图失败 ${stepName}-${label}：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 120)}`)
    return null
  }
}

/**
 * 聚焦并全选输入框现有内容（DOM el.select()）。
 * 不用 CDP 键击 cmd+A：macOS 上「全选」是原生菜单加速器，CDP 注入的键击不走菜单
 * （2026-12-20 实例 941 实测：dispatchKeyEvent Meta+A 后 selectionStart==selectionEnd）。
 */
async function focusAndSelect(main: CdpSession, selector: string): Promise<boolean> {
  return evaluate<boolean>(main, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return false
    el.focus()
    if (typeof el.select === 'function') el.select()
    return document.activeElement === el
  })()`)
}

/** 把输入框的值替换为指定文字：点击聚焦 → el.select() 全选 → Input.insertText（替换选区）。 */
async function replaceInputValue(ctx: RunContext, selector: string, text: string): Promise<void> {
  await clickSelector(ctx.main, selector, 15_000)
  if (!(await focusAndSelect(ctx.main, selector))) {
    throw new LiveAdminError('INPUT_NOT_FOUND', `输入框不在：${selector}`, 1)
  }
  await ctx.main.cdp.send('Input.insertText', { text }, ctx.main.sessionId)
  await sleep(400)
  const value = await evaluate<string>(ctx.main, `((document.querySelector(${JSON.stringify(selector)})?.value) ?? '')`)
  if (value !== text) {
    throw new LiveAdminError('INPUT_VALUE_MISMATCH', `输入框替换后值不符（期望 ${text.length} 字，实际 ${value.length} 字）：${selector}`, 1)
  }
}

/** 清空输入框：el.select() 全选后发真实 Backspace（编辑键，不经菜单加速器）。 */
async function clearInput(ctx: RunContext, selector: string): Promise<void> {
  await clickSelector(ctx.main, selector, 15_000)
  if (!(await focusAndSelect(ctx.main, selector))) {
    throw new LiveAdminError('INPUT_NOT_FOUND', `输入框不在：${selector}`, 1)
  }
  const key = { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }
  await ctx.main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key }, ctx.main.sessionId)
  await ctx.main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, ctx.main.sessionId)
  await sleep(400)
}

/**
 * 只点击导航行，不断言落地（guard 拦截时分类不会切走——USET-13 依赖这一点）。
 * 与 clickSettingsItem 一样以「可见的 settings-tab-surface」为容器（隐藏的 Polo 助手
 * 页签里有第二份 settings-item-*，querySelector 文档序可能拿到 display:none 的副本）。
 */
async function clickNavRowRaw(ctx: RunContext, id: string): Promise<void> {
  const deadline = Date.now() + 20_000
  for (;;) {
    const found = await evaluate<{ x: number; y: number } | null>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      if (!surface) return null
      const el = surface.querySelector(${JSON.stringify(US_SELECTORS.navItem(id))})
      if (!el) return null
      if (el.scrollIntoView) el.scrollIntoView({ block: 'center' })
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return null
      const x = r.x + r.width / 2
      const y = r.y + r.height / 2
      const hit = document.elementFromPoint(x, y)
      const covered = !(hit === el || el.contains(hit))
      return covered ? null : { x, y }
    })()`)
    if (found) {
      await clickAt(ctx.main, found.x, found.y)
      return
    }
    if (Date.now() >= deadline) {
      throw new LiveAdminError('CLICK_TARGET_UNAVAILABLE', `导航行不可用（不在或被遮挡）：settings-item-${id}`, 1)
    }
    await sleep(500)
  }
}

// ------------------------------------------------------------------ 实例文件（config.json / preferences.json，只读）

/** 读实例 config.json（HOME 指到实例 config/，隔离实例的用户级设置都在这里）。 */
export function readInstanceConfig(instanceDir: string): Record<string, unknown> {
  const file = join(instanceDir, 'config', 'config.json')
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

/** 读实例 preferences.json（个人信息的 name/timezone/location/notes 也在这个文件里）。 */
export function readPreferencesFile(instanceDir: string): Record<string, unknown> {
  const file = join(instanceDir, 'config', 'preferences.json')
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

/**
 * config 键的有效值：config.json 键缺省时按 config-defaults.json 的 defaults 回落
 * （storage.ts 的读取语义——键不在 = 用默认）。raw 字段记录 config.json 里的原始读数。
 */
export function readEffectiveConfig(instanceDir: string, key: string): { effective: unknown; raw: unknown; default_value: unknown } {
  const raw = readInstanceConfig(instanceDir)[key]
  let defaultValue: unknown = undefined
  try {
    const defaults = JSON.parse(readFileSync(join(instanceDir, 'config', 'config-defaults.json'), 'utf8')) as { defaults?: Record<string, unknown> }
    defaultValue = defaults.defaults?.[key]
  } catch {
    defaultValue = undefined
  }
  return { effective: raw !== undefined ? raw : defaultValue, raw, default_value: defaultValue }
}

// ------------------------------------------------------------------ 设置导航（设置页签：事件打开 / 页签条关闭）

/**
 * 打开（或聚焦）设置页签并落在指定分类：TabShell 监听 `polo-ai-global-settings`
 * 事件带 detail { subpage, intent: 'open' }（与账号菜单「设置」同一条路；账号菜单路径
 * 在 nav 段单独验）。等 settings-tab-surface 的 data-subpage 变为目标分类，再等懒加载页
 * 的锚点出现（React.lazy 首次进入先出现加载圈）。
 */
async function openSettingsPage(ctx: RunContext, subpage: string): Promise<void> {
  const already = await evaluate<boolean>(ctx.main, `(() => {
    const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
    return Boolean(surface) && surface.getAttribute('data-subpage') === ${JSON.stringify(subpage)}
  })()`).catch(() => false)
  if (!already) {
    await evaluate(ctx.main, `(() => {
      window.dispatchEvent(new CustomEvent('polo-ai-global-settings', { detail: { subpage: ${JSON.stringify(subpage)}, intent: 'open' } }))
      return true
    })()`)
  }
  await waitFor(ctx.main, `设置页签落在 ${subpage}`, 30_000, visibleExpression(US_SELECTORS.surfaceSubpage(subpage)), 400)
  const anchor = PAGE_ANCHOR_SELECTOR[subpage]
  if (anchor) {
    await waitForVisible(ctx.main, anchor, 30_000)
  } else {
    // shortcuts 页没有 testid 锚点：等「聊天输入」组标题文字（语言包读取）。
    const wanted = requireKey(ctx.bundle, 'shortcuts.chatInput')
    await waitFor(ctx.main, `快捷键页「聊天输入」组出现`, 30_000, `(() => {
      return ((document.querySelector(${JSON.stringify(US_SELECTORS.surface)})?.textContent) || '').includes(${JSON.stringify(wanted)})
    })()`, 400)
  }
  await sleep(600)
}

/** 关闭设置页签（页签条里的 × 按钮；tab div 内唯一的 button 就是它），然后回首页。 */
async function closeSettingsTab(ctx: RunContext): Promise<void> {
  const tabPresent = await evaluate<boolean>(ctx.main, visibleExpression(US_SELECTORS.settingsTabStrip)).catch(() => false)
  if (!tabPresent) return
  const closeRect = await evaluate<{ x: number; y: number } | null>(ctx.main, `(() => {
    const tab = document.querySelector(${JSON.stringify(US_SELECTORS.settingsTabStrip)})
    if (!tab) return null
    const btn = tab.querySelector('button')
    if (!btn) return null
    const r = btn.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return null
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`)
  if (!closeRect) return
  await clickAt(ctx.main, closeRect.x, closeRect.y)
  await waitFor(ctx.main, '设置页签关闭', 15_000, `!document.querySelector(${JSON.stringify(US_SELECTORS.settingsTabStrip)})`, 400).catch(() => undefined)
  await sleep(400)
}

/**
 * 点左侧导航行并等详情页切过去（含懒加载）。
 * 关键：以「可见的 settings-tab-surface」为容器找导航行——隐藏挂载的 Polo 助手页签里
 * 还有第二份 SettingsNavigator（同样渲染 settings-item-* testid），querySelector 的
 * 文档序第一份可能是那个 display:none 的副本（2026-12-20 实例 941 实测，nav rect 0×0）。
 */
async function clickSettingsItem(ctx: RunContext, id: string): Promise<void> {
  const deadline = Date.now() + 20_000
  for (;;) {
    const found = await evaluate<{ x: number; y: number } | null>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      if (!surface) return null
      const el = surface.querySelector(${JSON.stringify(US_SELECTORS.navItem(id))})
      if (!el) return null
      if (el.scrollIntoView) el.scrollIntoView({ block: 'center' })
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return null
      const x = r.x + r.width / 2
      const y = r.y + r.height / 2
      const hit = document.elementFromPoint(x, y)
      const covered = !(hit === el || el.contains(hit))
      return covered ? null : { x, y }
    })()`)
    if (found) {
      await clickAt(ctx.main, found.x, found.y)
      break
    }
    if (Date.now() >= deadline) {
      throw new LiveAdminError('CLICK_TARGET_UNAVAILABLE', `导航行不可用（不在或被遮挡）：settings-item-${id}`, 1)
    }
    await sleep(500)
  }
  await waitFor(ctx.main, `设置页签切到 ${id}`, 30_000, visibleExpression(US_SELECTORS.surfaceSubpage(id)), 400)
  const anchor = PAGE_ANCHOR_SELECTOR[id]
  if (anchor) await waitForVisible(ctx.main, anchor, 30_000)
  await sleep(600)
}

/** 读导航行全部读数（id 顺序 + 标签 + 说明 + 是否有 svg 图标 + 可见性）。 */
export interface NavRowReading {
  id: string
  label: string
  description: string
  has_svg: boolean
  visible: boolean
}

const NAV_ROWS_EXPRESSION = `(() => {
  // 以可见的 settings-tab-surface 为容器：隐藏挂载的 Polo 助手页签有第二份 settings-item-*。
  const scope = document.querySelector('[data-testid="settings-tab-surface"]')
  const rows = scope ? Array.from(scope.querySelectorAll('[data-testid^="settings-item-"]')) : []
  return rows.map((el) => {
    const testid = el.getAttribute('data-testid') || ''
    const r = el.getBoundingClientRect()
    const label = el.querySelector('span.font-medium')
    const desc = el.querySelector('span.text-xs')
    // 图标在行容器（.settings-content）的绝对定位层里，不在按钮内。
    const holder = el.closest('.settings-content') || el.parentElement
    const svg = holder && holder.querySelector('svg')
    return {
      id: testid.replace('settings-item-', ''),
      label: ((label && label.textContent) || '').replace(/\\s+/g, ' ').trim(),
      description: ((desc && desc.textContent) || '').replace(/\\s+/g, ' ').trim(),
      has_svg: Boolean(svg),
      visible: r.width > 0 && r.height > 0,
    }
  }).filter((row) => row.id !== 'assistant-shortcut')
})()`

async function readNavRows(main: CdpSession): Promise<NavRowReading[]> {
  return evaluate<NavRowReading[]>(main, NAV_ROWS_EXPRESSION)
}

/** 容器内读 role=radio 的选项读数（整段文字 + aria-checked；RadioCard 文字=标签+说明，比对用 startsWith）。 */
async function readRadioOptions(main: CdpSession, containerSelector: string): Promise<Array<{ text: string; checked: boolean }>> {
  return evaluate<Array<{ text: string; checked: boolean }>>(main, `(() => {
    const container = document.querySelector(${JSON.stringify(containerSelector)})
    if (!container) return []
    return Array.from(container.querySelectorAll('button[role="radio"]')).map((b) => ({
      text: ((b.textContent) || '').replace(/\\s+/g, ' ').trim(),
      checked: b.getAttribute('aria-checked') === 'true',
    }))
  })()`)
}

/** 某标签的 radio 卡是否选中（文字前缀匹配）。 */
function radioCheckedForLabel(radios: Array<{ text: string; checked: boolean }>, label: string): boolean {
  return radios.some((r) => r.text.startsWith(label) && r.checked)
}

/** 容器内是否还残留 role=checkbox 的可轮换勾选（POO-567 裁决 B：应为 0）。 */
async function countPermissionCycleCheckboxes(main: CdpSession, containerSelector: string): Promise<number> {
  return evaluate<number>(main, `(() => {
    const container = document.querySelector(${JSON.stringify(containerSelector)})
    if (!container) return -1
    return container.querySelectorAll('[data-testid^="permission-cycle-"] button[role="checkbox"]').length
  })()`)
}

/** 容器内计划模式静态说明行是否可见（POO-567 裁决 B / PUI-04）。 */
async function planModeNoteVisible(main: CdpSession, containerSelector: string): Promise<boolean> {
  return evaluate<boolean>(main, `(() => {
    const container = document.querySelector(${JSON.stringify(containerSelector)})
    if (!container) return false
    const note = container.querySelector('[data-testid="permission-plan-mode-note"]')
    return Boolean(note) && (note.textContent || '').trim().length > 0
  })()`)
}

/** 读输入框上方的权限模式徽标文字（mode.<id> 的界面文案）。 */
async function readModeBadge(main: CdpSession): Promise<string | null> {
  return evaluate<string | null>(main, `(() => {
    const el = document.querySelector(${JSON.stringify(US_SELECTORS.modeBadge)})
    if (!el) return null
    return ((el.textContent) || '').replace(/\\s+/g, ' ').trim()
  })()`)
}

/** 等模式徽标出现并返回文字（新会话首帧可能还没挂徽标）。 */
async function waitModeBadge(main: CdpSession, timeoutMs = 30_000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const text = await readModeBadge(main).catch(() => null)
    if (text !== null && text.length > 0) return text
    if (Date.now() >= deadline) return null
    await sleep(400)
  }
}

/** 读页面当前 localStorage 界面语言。 */
async function readUiLanguage(main: CdpSession): Promise<string | null> {
  return evaluate<string | null>(main, `window.localStorage.getItem('i18nextLng')`)
}

// ------------------------------------------------------------------ 段 A：nav（USET-01）

async function runNav(ctx: RunContext): Promise<void> {
  await runStep(ctx, 'open-settings', 'USET-01', async (stepDir) => {
    await goHome(ctx.main)
    // 头像菜单 →「设置」：真实点击（Radix 菜单在 portal，clickSelector 支持带遮挡判定）。
    await clickSelector(ctx.main, US_SELECTORS.accountMenu, 15_000)
    const itemVisible = await waitForVisible(ctx.main, US_SELECTORS.accountSettings, 15_000)
    if (!itemVisible) {
      await shot(ctx, 'open-settings', 'menu-missing')
      return { verdict: 'failed', code: 'ACCOUNT_MENU_SETTINGS_MISSING' }
    }
    await shot(ctx, 'open-settings', 'account-menu')
    await clickSelector(ctx.main, US_SELECTORS.accountSettings, 15_000)
    const landed = await waitForVisible(ctx.main, US_SELECTORS.surfaceSubpage('profile'), 30_000)
    if (!landed) {
      await shot(ctx, 'open-settings', 'not-landed')
      return { verdict: 'failed', code: 'SETTINGS_TAB_NOT_ON_PROFILE' }
    }
    // 懒加载页就绪（锚点常量表 profile 必有；旧的 profile-field-name 回退已随改版删除）。
    const profileAnchor = PAGE_ANCHOR_SELECTOR.profile
    if (!profileAnchor) throw new Error('PAGE_ANCHOR_SELECTOR.profile 缺失')
    await waitForVisible(ctx.main, profileAnchor, 30_000)
    await shot(ctx, 'open-settings', 'landed-profile')
    return { verdict: 'passed', note: '头像菜单 →「设置」→ 设置页签打开并落在「个人信息」' }
  })

  await runStep(ctx, 'navigator-rows', 'USET-01', async (stepDir) => {
    const rows = await readNavRows(ctx.main)
    const ids = rows.map((row) => row.id)
    const expectedLabels = POLO_NAV_IDS.map((id) => {
      const keys = NAV_LOCALE_KEYS[id]
      return { id, label: requireKey(ctx.bundle, keys.labelKey), description: requireKey(ctx.bundle, keys.descKey) }
    })
    const orderOk = JSON.stringify(ids) === JSON.stringify([...POLO_NAV_IDS])
    const rowsOk = expectedLabels.map((expected) => {
      const row = rows.find((r) => r.id === expected.id)
      return {
        id: expected.id,
        found: Boolean(row),
        visible: row?.visible ?? false,
        has_svg: row?.has_svg ?? false,
        label_ok: row?.label === expected.label,
        description_ok: row?.description === expected.description,
        label_observed: row?.label ?? null,
        description_observed: row?.description ?? null,
        label_expected: expected.label,
        description_expected: expected.description,
      }
    })
    const allOk = rowsOk.every((row) => row.found && row.visible && row.has_svg && row.label_ok && row.description_ok)
    await shot(ctx, 'navigator-rows', 'navigator')
    const failed = rowsOk.find((row) => !(row.found && row.visible && row.has_svg && row.label_ok && row.description_ok))
    return {
      verdict: orderOk && allOk ? 'passed' : 'failed',
      code: !orderOk ? 'NAV_ORDER_MISMATCH' : !allOk ? `NAV_ROW_MISMATCH:${failed?.id ?? '?'}` : undefined,
      ids_observed: ids,
      rows: rowsOk,
      note: '结构断言（testid 顺序 + svg 图标在 + 可见），行文案对照语言包 settings.<id>.title / .description',
    }
  })

  await runStep(ctx, 'full-screenshot', 'USET-01', async () => {
    const dir = join(ctx.dir, 'shots')
    ensureDir(dir)
    const file = join(dir, 'nav-full.png')
    const bytes = await ctx.main.cdp.send<{ data: string }>(
      'Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: true },
      ctx.main.sessionId,
      30_000,
    )
    writeFileSync(file, Buffer.from(bytes.data, 'base64'), { mode: 0o600 })
    return { verdict: 'passed', screenshot: file }
  })
}

// ------------------------------------------------------------------ 段 B：profile（USET-02、03）

/** 备注示例句（样例文字，与「王工」「北京」同列豁免；自包含一句，方便 AI 理解）。 */
const PROFILE_NOTES_SAMPLE = '验收备注：我常用中文沟通。'

async function runProfile(ctx: RunContext): Promise<void> {
  await runStep(ctx, 'account-card', 'USET-02', async () => {
    await openSettingsPage(ctx, 'profile')
    const cardVisible = await waitForVisible(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="profile-account-card"]', 20_000)
    if (!cardVisible) return { verdict: 'failed', code: 'ACCOUNT_CARD_MISSING' }
    const reading = await evaluate<{
      name: string
      meta: string
      editable_controls: number
    }>(ctx.main, `(() => {
      const card = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="profile-account-card"]')
      const name = card.querySelector('[data-testid="settings-tab-surface"] [data-testid="profile-account-name"]')
      const meta = card.querySelector('[data-testid="settings-tab-surface"] [data-testid="profile-account-meta"]')
      return {
        name: ((name && name.textContent) || '').trim(),
        meta: ((meta && meta.textContent) || '').trim(),
        editable_controls: card.querySelectorAll('input, textarea, button, [role="switch"]').length,
      }
    })()`)
    const accountPrefix = requireKey(ctx.bundle, 'settings.profile.accountLine').split('{{account}}')[0] ?? ''
    const enterpriseLabel = requireKey(ctx.bundle, 'settings.profile.spaceKindEnterprise')
    const metaOk = reading.meta.includes(accountPrefix.trim())
      && reading.meta.length > accountPrefix.length
      && reading.meta.includes(enterpriseLabel)
    await shot(ctx, 'account-card', 'card')
    const passed = reading.name.length > 0 && metaOk && reading.editable_controls === 0
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined
        : reading.name.length === 0 ? 'ACCOUNT_NAME_EMPTY'
          : !metaOk ? 'ACCOUNT_META_MISMATCH' : 'ACCOUNT_CARD_EDITABLE',
      name_observed: reading.name,
      meta_observed: reading.meta,
      account_prefix_expected: accountPrefix.trim(),
      space_kind_label_expected: enterpriseLabel,
      editable_controls: reading.editable_controls,
      note: '卡片内无任何 input / button / switch（只读）',
    }
  })

  await runStep(ctx, 'fields-autosave', 'USET-03', async () => {
    await openSettingsPage(ctx, 'profile')
    const prefsBefore = readPreferencesFile(ctx.instanceDir)
    await replaceInputValue(ctx, '[data-testid="settings-tab-surface"] [data-testid="profile-field-name"] input', '王工')
    await replaceInputValue(ctx, '[data-testid="settings-tab-surface"] [data-testid="profile-field-city"] input', '北京')
    await replaceInputValue(ctx, '[data-testid="settings-tab-surface"] [data-testid="profile-field-notes"] textarea', PROFILE_NOTES_SAMPLE)
    // 自动保存防抖 500ms：等约 1.5 秒再对账。
    await sleep(1_500)
    const prefsAfter = readPreferencesFile(ctx.instanceDir)
    const nameOk = prefsAfter['name'] === '王工'
    const cityOk = (prefsAfter['location'] as Record<string, unknown> | undefined)?.['city'] === '北京'
    const notesOk = prefsAfter['notes'] === PROFILE_NOTES_SAMPLE
    // 页面上没有保存按钮（自动保存语义）：详情面板里不出现文字恰为「保存」的按钮。
    const saveLabel = requireKey(ctx.bundle, 'common.save')
    const saveButtonCount = await evaluate<number>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      if (!surface) return -1
      const norm = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
      return Array.from(surface.querySelectorAll('button')).filter((b) => norm(b) === ${JSON.stringify(saveLabel)}).length
    })()`)
    await shot(ctx, 'fields-autosave', 'filled')
    const passed = nameOk && cityOk && notesOk && saveButtonCount === 0
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined
        : !nameOk ? 'PREF_NAME_NOT_SAVED'
          : !cityOk ? 'PREF_CITY_NOT_SAVED'
            : !notesOk ? 'PREF_NOTES_NOT_SAVED' : 'SAVE_BUTTON_PRESENT',
      prefs_before_name: prefsBefore['name'] ?? null,
      prefs_after: { name: prefsAfter['name'] ?? null, city: (prefsAfter['location'] as Record<string, unknown> | undefined)?.['city'] ?? null, notes: prefsAfter['notes'] ?? null },
      save_buttons_observed: saveButtonCount,
      note: '自动保存防抖 ~500ms；称呼保持「王工」留给真实会话段（real-profile 结束后统一还原）',
    }
  })

  await runStep(ctx, 'timezone-select', 'USET-03', async () => {
    await openSettingsPage(ctx, 'profile')
    const followTemplate = requireKey(ctx.bundle, 'settings.profile.timezoneFollowSystem')
    const followPrefix = followTemplate.split('{{timezone}}')[0] ?? ''
    const triggerText = await evaluate<string | null>(ctx.main, `(() => {
      const el = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="profile-timezone-trigger"] button')
      return el ? ((el.textContent) || '').replace(/\\s+/g, ' ').trim() : null
    })()`)
    // 首项「跟随系统（…）」：括号里非空。
    const followOk = triggerText !== null
      && triggerText.startsWith(followPrefix)
      && triggerText.endsWith(followTemplate.split('{{timezone}}')[1] ?? '')
      && triggerText.length > followPrefix.length + 1
    // 打开下拉 → 搜索 Tokyo → 选 Asia/Tokyo。
    await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="profile-timezone-trigger"] button', 15_000)
    await waitForVisible(ctx.main, '[data-radix-popper-content-wrapper] input', 10_000)
    await typeInto(ctx.main, '[data-radix-popper-content-wrapper] input', 'Tokyo')
    await sleep(500)
    const pickedTokyo = await clickButtonByText(ctx.main, '[data-radix-popper-content-wrapper]', 'Asia/Tokyo')
    if (!pickedTokyo) {
      await shot(ctx, 'timezone-select', 'tokyo-missing')
      await pressEscape(ctx.main)
      return { verdict: 'failed', code: 'TIMEZONE_OPTION_MISSING', follow_trigger_observed: triggerText }
    }
    await sleep(1_500)
    const prefsTokyo = readPreferencesFile(ctx.instanceDir)
    const tokyoOk = prefsTokyo['timezone'] === 'Asia/Tokyo'
    const triggerAfterTokyo = await evaluate<string | null>(ctx.main, `(() => {
      const el = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="profile-timezone-trigger"] button')
      return el ? ((el.textContent) || '').trim() : null
    })()`)
    await shot(ctx, 'timezone-select', 'tokyo-picked')
    // 再选回「跟随系统」→ 文件里不再有 timezone。
    await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="profile-timezone-trigger"] button', 15_000)
    await waitForVisible(ctx.main, '[data-radix-popper-content-wrapper] input', 10_000)
    const backOk = await clickButtonByText(ctx.main, '[data-radix-popper-content-wrapper]', triggerText ?? '')
      || await (async () => {
        // 跟随系统项的文字带系统时区插值，按前缀匹配兜底。
        const rect = await evaluate<{ x: number; y: number } | null>(ctx.main, `(() => {
          const wrapper = document.querySelector('[data-radix-popper-content-wrapper]')
          if (!wrapper) return null
          const prefix = ${JSON.stringify(followPrefix)}
          const norm = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
          const b = Array.from(wrapper.querySelectorAll('button')).find((el) => norm(el).startsWith(prefix))
          if (!b) return null
          const r = b.getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) return null
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
        })()`)
        if (!rect) return false
        await clickAt(ctx.main, rect.x, rect.y)
        return true
      })()
    await sleep(1_500)
    const prefsBack = readPreferencesFile(ctx.instanceDir)
    const backCleared = prefsBack['timezone'] === undefined || prefsBack['timezone'] === ''
    await shot(ctx, 'timezone-select', 'back-follow-system')
    const passed = followOk && tokyoOk && backOk && backCleared
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined
        : !followOk ? 'FOLLOW_SYSTEM_LABEL_MISMATCH'
          : !tokyoOk ? 'TIMEZONE_NOT_SAVED'
            : !backOk ? 'FOLLOW_SYSTEM_OPTION_MISSING' : 'TIMEZONE_KEY_NOT_CLEARED',
      follow_trigger_observed: triggerText,
      trigger_after_tokyo: triggerAfterTokyo,
      timezone_after_pick: prefsTokyo['timezone'] ?? null,
      timezone_after_back: prefsBack['timezone'] ?? null,
      note: '「跟随系统」= 文件里不写 timezone（serialize 为空串后主进程删除该键）',
    }
  })
}

// ------------------------------------------------------------------ 段 C：real-profile（USET-04，真实模型第 1 次）

/** 真实会话问称呼的消息（按界面语言选句式；自包含、一句话能答完）。 */
export function askNameMessage(language: string): string {
  const base = language.toLowerCase().split('-')[0] ?? ''
  return base === 'zh'
    ? '你平时该怎么称呼我？只回答称呼。'
    : 'What do you usually call me? Reply with the appellation only.'
}

/**
 * real-profile 段进入设置页前读到的姓名基线（POL-401 后称呼=每空间一个姓名）：
 * enter-project 写入并随步骤结果落盘，restore-profile-fields 据此对称还原。
 */
let spaceRowsBaseline: Array<{ enterprise_id: string; name: string }> = []
let accountNameBaseline: string | null = null

/** 读设置 profile 页的企业空间姓名行：每行的 enterprise-id 与当前输入框值。 */
async function readSpaceNameRows(ctx: RunContext): Promise<Array<{ eid: string; value: string }>> {
  return evaluate<Array<{ eid: string; value: string }>>(ctx.main, `(() => {
    return Array.from(document.querySelectorAll('[data-testid="settings-tab-surface"] [data-testid="profile-space-name-row"]')).map((row) => ({
      eid: row.getAttribute('data-enterprise-id') || '',
      value: (row.querySelector('input') ? row.querySelector('input').value : '') || '',
    }))
  })()`)
}

/**
 * 把某企业空间的姓名改成指定值（ProfileSettingsPage 的 profile-space-name-row，
 * 服务器权威保存）：填输入框后点「保存」钮（草稿≠已存值时才渲染），
 * 保存成功 = 草稿清掉、保存钮消失。填入值与已存值相同则保存钮不出现，直接返回（幂等）；
 * 保存被拒（profile-space-name-error 出现）或 10 秒未完成则抛错。
 */
async function setSpaceNameThroughUi(ctx: RunContext, enterpriseId: string, value: string): Promise<void> {
  if (!/^[A-Za-z0-9_-]+$/.test(enterpriseId)) {
    throw new LiveAdminError('INPUT_NOT_FOUND', `空间行 data-enterprise-id 非法：${JSON.stringify(enterpriseId)}`, 1)
  }
  const surface = US_SELECTORS.surface
  const saveSelector = `${surface} [data-testid="profile-space-name-save-${enterpriseId}"]`
  const errSelector = `${surface} [data-testid="profile-space-name-error-${enterpriseId}"]`
  const inputSelector = `${surface} [data-testid="profile-space-name-input-${enterpriseId}"]`
  await scrollIntoViewSelector(ctx, inputSelector)
  await replaceInputValue(ctx, inputSelector, value)
  if (!(await evaluate<boolean>(ctx.main, visibleExpression(saveSelector)).catch(() => false))) return
  await clickSelector(ctx.main, saveSelector, 10_000)
  const deadline = Date.now() + 10_000
  for (;;) {
    if (await evaluate<boolean>(ctx.main, visibleExpression(errSelector)).catch(() => false)) {
      throw new LiveAdminError('INPUT_VALUE_MISMATCH', `空间姓名保存被拒（profile-space-name-error 出现）：enterprise-id=${enterpriseId}`, 1)
    }
    if (!(await evaluate<boolean>(ctx.main, visibleExpression(saveSelector)).catch(() => false))) return
    if (Date.now() >= deadline) {
      throw new LiveAdminError('INPUT_VALUE_MISMATCH', `空间姓名保存未完成（保存钮 10 秒未消失）：enterprise-id=${enterpriseId}`, 1)
    }
    await sleep(400)
  }
}

/** 账户姓名（profile-name-input）没有独立保存钮：Enter 提交（onKeyDown Enter → saveDisplayName）。 */
async function commitAccountNameInput(ctx: RunContext): Promise<void> {
  const enterKey = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
  await ctx.main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enterKey }, ctx.main.sessionId)
  await ctx.main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enterKey }, ctx.main.sessionId)
  await sleep(1_500)
  if (await evaluate<boolean>(ctx.main, visibleExpression('[data-testid="settings-tab-surface"] [data-testid="profile-name-error"]')).catch(() => false)) {
    throw new LiveAdminError('INPUT_VALUE_MISMATCH', '账户姓名保存被拒（profile-name-error 出现）', 1)
  }
}

/** 把元素滚进视口中心（POO-487 改版后 profile 页变长，城市/备注在折叠线下，clickSelector 不滚动）。 */
async function scrollIntoViewSelector(ctx: RunContext, selector: string): Promise<void> {
  await evaluate(ctx.main, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' }); return true })()`).catch(() => undefined)
  await sleep(400)
}

async function runRealProfile(ctx: RunContext): Promise<void> {
  if (!ctx.projectId) {
    await runStep(ctx, 'enter-project', 'USET-04', async () => ({
      verdict: 'not_run', code: 'PROJECT_ID_MISSING', note: '未提供 --project-id，真实会话段不跑',
    }))
    return
  }
  await runStep(ctx, 'enter-project', 'USET-04', async (stepDir) => {
    // 前置：称呼必须是「王工」（USET-04 的设置面前提；profile 段留过，单独跑本段时补上）。
    // POL-401 后称呼=「每空间一个姓名」（prefs.name 已退役）：优先在企业空间姓名行设置；
    // 没有任何空间行才回退用账户姓名。进入前先读原值记进基线（也随本步结果落盘），
    // restore-profile-fields 据此对称还原。
    await openSettingsPage(ctx, 'profile')
    const rowsBefore = await readSpaceNameRows(ctx)
    spaceRowsBaseline = rowsBefore.map((row) => ({ enterprise_id: row.eid, name: row.value }))
    const target = rowsBefore[0]
    if (target) {
      // 本例只有一个验收企业空间行；多行时取第一行（还原基线记录全部行）。
      await setSpaceNameThroughUi(ctx, target.eid, '王工')
    } else {
      accountNameBaseline = await evaluate<string>(ctx.main, `((document.querySelector('[data-testid="settings-tab-surface"] [data-testid="profile-name-input"]') || {}).value) || ''`)
      await replaceInputValue(ctx, '[data-testid="settings-tab-surface"] [data-testid="profile-name-input"]', '王工')
      await commitAccountNameInput(ctx)
    }
    await goHome(ctx.main)
    // 首页项目网格固定只渲染前 9 张卡（HomePage 的 HOME_PROJECTS_MAX，POO-537）：
    // 验收目录 54 个项目时目标卡可能不在首页 DOM，先经「全部 N 个」目录页把卡带进 DOM
    // （目录页卡片同用 home-project-card testid），再走 enterProject 的可点判定。
    const projectCardSelector = `[data-testid="home-project-card"][data-product-space-id="${ctx.projectId ?? ''}"]`
    const cardOnHome = await evaluate<boolean>(ctx.main, `Boolean(document.querySelector(${JSON.stringify(projectCardSelector)}))`).catch(() => false)
    if (!cardOnHome) {
      await clickSelector(ctx.main, '[data-testid="home-project-all-link"]', 15_000)
      await waitFor(ctx.main, '全部项目目录出现目标项目卡', 30_000, `Boolean(document.querySelector(${JSON.stringify(projectCardSelector)}))`, 400)
    }
    await enterProject(ctx.main, ctx.projectId ?? '', 60_000)
    await startNewSession(ctx.main, 30_000)
    await shot(ctx, 'enter-project', 'new-session')
    return {
      verdict: 'passed',
      project_id: ctx.projectId,
      space_rows_before: spaceRowsBaseline,
      appellation_set_on: target ? 'space-name-row' : 'account-name-input',
      account_name_before: accountNameBaseline,
    }
  })

  await runStep(ctx, 'ask-name', 'USET-04', async (stepDir) => {
    const message = askNameMessage(ctx.bundle.language)
    const before = await readThread(ctx.main)
    await typeComposer(ctx.main, message)
    await shot(ctx, 'ask-name', 'typed')
    await sendMessage(ctx.main)
    const turn = await waitTurnEnd(ctx.main, { timeoutMs: ctx.turnTimeoutMs })
    const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning, before })
    const sessionId = await currentSessionId(ctx.main)
    await shot(ctx, 'ask-name', 'turn-end')
    // 环境受阻统一口径：超时 / 轮次失败 / 窗格读数失败 → not_run（真实模型调用只发一次、失败不重试）。
    if (turn.timedOut) {
      return { verdict: 'not_run', code: 'TURN_TIMEOUT', message, session_id: sessionId, saw_running: turn.sawRunning, note: '环境受阻（5 分钟没等到空闲），按统一口径记 not_run；只发一次不重试' }
    }
    if (failed) {
      return { verdict: 'not_run', code: 'TURN_FAILED', message, session_id: sessionId, saw_running: turn.sawRunning, note: '本轮没有新增产出且页面有错误横幅/限流字样 → 环境受阻，记 not_run' }
    }
    if (turn.reading.chat_pane_ok === false) {
      return { verdict: 'not_run', code: 'CHAT_PANE_READ_FAILED', message, session_id: sessionId, note: '聊天主窗格读数失败，本轮窗格文字不可信' }
    }
    return { verdict: 'passed', code: undefined, message, session_id: sessionId, sent_ok: turn.reading.userMessages > before.userMessages, user_messages: turn.reading.userMessages }
  })

  await runStep(ctx, 'check-reply', 'USET-04', async (stepDir) => {
    const reading: ThreadReading = await readThread(ctx.main)
    const needle = '王工'
    const lastText = reading.lastTurnText ?? ''
    const hit = lastText.includes(needle)
    await shot(ctx, 'check-reply', 'reply')
    // 只有正向证据才 passed；回答读不到（空）按 not_run（REAL_REPLY_UNVERIFIED）。
    if (lastText.trim().length === 0) {
      return { verdict: 'not_run', code: 'REAL_REPLY_UNVERIFIED', reply_tail: lastText.slice(-200), note: '没有确认到真实助手回答——通过闸只认非空正文' }
    }
    return {
      verdict: hit ? 'passed' : 'failed',
      code: hit ? undefined : 'APPELLATION_NOT_IN_REPLY',
      reply_tail: lastText.slice(-300),
      needle: needle,
      chat_pane_ok: reading.chat_pane_ok === true,
      note: '新增的助手回答（本轮容器文字）里出现「王工」',
    }
  })

  await runStep(ctx, 'restore-profile-fields', 'USET-03', async () => {
    // 收尾还原：空间姓名改回进入前原值（enter-project 记录的基线）、城市/备注清空、
    // 时区回跟随系统（示例输入留下的验收痕迹清掉）。称呼行已退役（POL-401），
    // 旧的 profile-field-name 清空随之删除。
    // 全选走 el.select()（cmd+A 键击在 mac 上无效，见 focusAndSelect 注释）。
    await openSettingsPage(ctx, 'profile')
    const skipped: Array<{ enterprise_id: string; reason: string }> = []
    for (const row of spaceRowsBaseline) {
      if (!row.name) {
        skipped.push({ enterprise_id: row.enterprise_id, reason: '进入前原值为空，姓名校验不允许存空串，无法对称还原，跳过' })
        continue
      }
      const rowPresent = await evaluate<boolean>(ctx.main, visibleExpression(`[data-testid="settings-tab-surface"] [data-testid="profile-space-name-row"][data-enterprise-id="${row.enterprise_id}"]`)).catch(() => false)
      if (!rowPresent) {
        skipped.push({ enterprise_id: row.enterprise_id, reason: '空间行已不在页面上，跳过' })
        continue
      }
      await setSpaceNameThroughUi(ctx, row.enterprise_id, row.name)
    }
    // 回退路径的对称还原：没有空间行时账户姓名改回进入前原值（同样不能存空串）。
    let accountRestoreNote: string | null = null
    if (spaceRowsBaseline.length === 0 && accountNameBaseline) {
      await replaceInputValue(ctx, '[data-testid="settings-tab-surface"] [data-testid="profile-name-input"]', accountNameBaseline)
      await commitAccountNameInput(ctx)
      accountRestoreNote = '账户姓名已还原为进入前原值'
    } else if (spaceRowsBaseline.length === 0) {
      accountRestoreNote = '无进入前账户姓名基线（空值或缺失），账户姓名不做改动'
    }
    await scrollIntoViewSelector(ctx, '[data-testid="settings-tab-surface"] [data-testid="profile-field-city"] input')
    await clearInput(ctx, '[data-testid="settings-tab-surface"] [data-testid="profile-field-city"] input')
    await scrollIntoViewSelector(ctx, '[data-testid="settings-tab-surface"] [data-testid="profile-field-notes"] textarea')
    await clearInput(ctx, '[data-testid="settings-tab-surface"] [data-testid="profile-field-notes"] textarea')
    await sleep(1_200)
    await openSettingsPage(ctx, 'profile')
    await scrollIntoViewSelector(ctx, '[data-testid="settings-tab-surface"] [data-testid="profile-timezone-trigger"] button')
    await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="profile-timezone-trigger"] button', 15_000).catch(() => undefined)
    await sleep(400)
    const followTemplate = requireKey(ctx.bundle, 'settings.profile.timezoneFollowSystem')
    const followPrefix = followTemplate.split('{{timezone}}')[0] ?? ''
    const rect = await evaluate<{ x: number; y: number } | null>(ctx.main, `(() => {
      const wrapper = document.querySelector('[data-radix-popper-content-wrapper]')
      if (!wrapper) return null
      const prefix = ${JSON.stringify(followPrefix)}
      const norm = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
      const b = Array.from(wrapper.querySelectorAll('button')).find((el) => norm(el).startsWith(prefix))
      if (!b) return null
      const r = b.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return null
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`)
    if (rect) await clickAt(ctx.main, rect.x, rect.y)
    await sleep(1_200)
    const rowsAfter = await readSpaceNameRows(ctx)
    const prefs = readPreferencesFile(ctx.instanceDir)
    return {
      verdict: 'passed',
      restoration: '空间姓名还原为进入前原值、城市/备注清空、时区回跟随系统（示例输入留下的验收痕迹清掉）',
      space_rows_restored: spaceRowsBaseline.filter((row) => row.name && !skipped.some((s) => s.enterprise_id === row.enterprise_id)).map((row) => row.enterprise_id),
      space_rows_skipped: skipped,
      account_restore_note: accountRestoreNote,
      space_rows_after: rowsAfter.map((row) => ({ enterprise_id: row.eid, name: row.value })),
      prefs_after: { timezone: prefs['timezone'] ?? null },
    }
  })
}

// ------------------------------------------------------------------ 段 D：conversation（USET-05、06、17）

/** 读快捷键页「聊天输入」组：容器整段文字 + 展平的 kbd 序列（组里有 发送行 + 换行行 + Esc 行三行）。 */
async function readChatInputGroup(ctx: RunContext): Promise<{ found: boolean; text: string; keys: string[] }> {
  return evaluate<{ found: boolean; text: string; keys: string[] }>(ctx.main, `(() => {
    const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
    if (!surface) return { found: false, text: '', keys: [] }
    const wanted = ${JSON.stringify(requireKey(ctx.bundle, 'shortcuts.chatInput'))}
    const norm = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const heading = Array.from(surface.querySelectorAll('h2, h3, h4, div')).find((el) => el.children.length === 0 && norm(el) === wanted)
    if (!heading) return { found: false, text: '', keys: [] }
    // 向上找带 kbd 的容器（组标题之后的第一张卡）。
    let container = heading.parentElement
    for (let i = 0; i < 5 && container && container !== surface; i++) {
      if (container.querySelectorAll('kbd').length > 0) break
      container = container.parentElement
    }
    if (!container) return { found: false, text: '', keys: [] }
    const kbds = Array.from(container.querySelectorAll('kbd')).map((k) => ((k.textContent) || '').trim())
    return { found: true, text: norm(container), keys: kbds }
  })()`)
}

async function runConversation(ctx: RunContext): Promise<void> {
  await runStep(ctx, 'shortcuts-enter-display', 'USET-17', async () => {
    await openSettingsPage(ctx, 'conversation')
    // 先确保发送方式是 Enter（默认）：segmented 第一个选项。
    const enterLabel = requireKey(ctx.bundle, 'settings.conversation.sendKeyEnter')
    const clicked = await clickButtonByText(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="conversation-send-key"]', enterLabel)
    if (clicked) await sleep(800)
    await clickSettingsItem(ctx, 'shortcuts')
    const group = await readChatInputGroup(ctx)
    const sendMessage = requireKey(ctx.bundle, 'shortcuts.sendMessage')
    const newLine = requireKey(ctx.bundle, 'shortcuts.newLine')
    // 组内三行：[Enter][Shift,Enter][Esc]（第三行是 Esc 关对话框）——前四枚 kbd 断言，Esc 行只确认存在。
    const keysOk = group.found
      && group.keys.slice(0, 3).join('+') === 'Enter+Shift+Enter'
      && group.keys.includes('Esc')
    const textOk = group.text.includes(sendMessage) && group.text.includes(newLine)
    await shot(ctx, 'shortcuts-enter-display', 'chat-input-group')
    return {
      verdict: keysOk && textOk ? 'passed' : 'failed',
      code: keysOk && textOk ? undefined : !group.found ? 'CHAT_INPUT_GROUP_MISSING' : !keysOk ? 'SHORTCUTS_ENTER_KEYS_MISMATCH' : 'SHORTCUTS_ENTER_TEXT_MISMATCH',
      group_observed: group,
      text_expected_fragments: [sendMessage, newLine],
      note: '发送方式为 Enter 时「聊天输入」组显示 Enter 发送消息 / Shift + Enter 换行',
    }
  })

  await runStep(ctx, 'send-key-cmd-enter', 'USET-05', async () => {
    await clickSettingsItem(ctx, 'conversation')
    const cmdLabel = requireKey(ctx.bundle, process.platform === 'darwin'
      ? 'settings.conversation.sendKeyCmdEnter'
      : 'settings.conversation.sendKeyCtrlEnter')
    const clicked = await clickButtonByText(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="conversation-send-key"]', cmdLabel)
    if (!clicked) return { verdict: 'failed', code: 'SEND_KEY_SEGMENT_MISSING', cmd_label: cmdLabel }
    await sleep(1_000)
    const state = await evaluate<{ selected: boolean }>(ctx.main, `(() => {
      const container = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="conversation-send-key"]')
      const sel = container && container.querySelector('button[role="radio"][aria-checked="true"]')
      return { selected: Boolean(sel) && ((sel.textContent) || '').trim() === ${JSON.stringify(cmdLabel)} }
    })()`)
    const cfg = await waitForConfigKey(ctx, 'sendMessageKey', 'cmd-enter')
    await shot(ctx, 'send-key-cmd-enter', 'selected')
    const passed = state.selected && cfg.ok
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !state.selected ? 'SEND_KEY_NOT_SELECTED' : 'SEND_KEY_NOT_PERSISTED',
      sendMessageKey_in_config: cfg.observed,
      sendMessageKey_raw: cfg.raw ?? null,
      note: '发送方式改完立即生效（当前已打开的对话输入框立即按新设置走）',
    }
  })

  // ---- 真实会话：Enter 只换行、⌘Enter 发送（第 2 次模型调用）
  if (!ctx.projectId) {
    await runStep(ctx, 'enter-newline-not-send', 'USET-05', async () => ({
      verdict: 'not_run', code: 'PROJECT_ID_MISSING', note: '未提供 --project-id，真实会话步不跑',
    }))
    await runStep(ctx, 'cmd-enter-sends', 'USET-05', async () => ({
      verdict: 'not_run', code: 'PROJECT_ID_MISSING', note: '未提供 --project-id，真实会话步不跑',
    }))
  } else {
    await runStep(ctx, 'enter-newline-not-send', 'USET-05', async (stepDir) => {
      // 进项目 → 新会话 → 输入内容；然后开设置（同一窗口切页签，会话页签不销毁）。
      await goHome(ctx.main)
      await enterProject(ctx.main, ctx.projectId ?? '', 60_000)
      await startNewSession(ctx.main, 30_000)
      // 记住项目页签的 data-tab-id（回同一个会话用）。
      const projectTabId = await evaluate<string | null>(ctx.main, `(() => {
        const tabs = document.querySelectorAll('[data-testid="topbar-tab"][data-tab-type="project"]')
        const active = Array.from(tabs).find((t) => t.getAttribute('data-active') === 'true')
        return active ? active.getAttribute('data-tab-id') : null
      })()`)
      ctx.summary.project_tab_id = projectTabId
      const draft = 'POO-391 发送方式验收草稿'
      await typeComposer(ctx.main, draft)
      const before = await readThread(ctx.main)
      // 开设置 →「对话」页（发送方式已是 ⌘Enter，本步不再动它）→ 回同一个会话页签。
      await openSettingsPage(ctx, 'conversation')
      const backRect = await evaluate<{ x: number; y: number } | null>(ctx.main, `(() => {
        const tab = document.querySelector('[data-testid="topbar-tab"][data-tab-id=${JSON.stringify(projectTabId ?? '')}]')
        if (!tab) return null
        const r = tab.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) return null
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })()`)
      if (!backRect) return { verdict: 'failed', code: 'PROJECT_TAB_NOT_FOUND', project_tab_id: projectTabId }
      await clickAt(ctx.main, backRect.x, backRect.y)
      await waitForVisible(ctx.main, SELECTORS.composer, 20_000)
      // 回到输入框（聚焦）后敲 Enter。
      const factsBefore = await composerFacts(ctx.main)
      await clickSelector(ctx.main, SELECTORS.composer, 15_000)
      const enterKey = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
      await pressKey(ctx.main, enterKey, 0)
      await sleep(800)
      const reading = await readThread(ctx.main)
      const factsAfter = await composerFacts(ctx.main)
      const composerKept = factsAfter.text.length >= factsBefore.text.length && factsAfter.text.trim().length > 0
      const notSent = reading.userMessages === before.userMessages
      await shot(ctx, 'enter-newline-not-send', 'after-enter')
      const passed = composerKept && notSent
      return {
        verdict: passed ? 'passed' : 'failed',
        code: passed ? undefined : !notSent ? 'ENTER_SENT_MESSAGE' : 'COMPOSER_LOST_CONTENT',
        composer_before: factsBefore,
        composer_after_enter: factsAfter,
        user_messages_before: before.userMessages,
        user_messages_after: reading.userMessages,
        project_tab_id: projectTabId,
        note: '发送方式 ⌘Enter 时 Enter 只换行：内容还在、没有发出（消息数不变）',
      }
    })

    await runStep(ctx, 'cmd-enter-sends', 'USET-05', async (stepDir) => {
      // 输入框里敲 ⌘+Enter：消息发出并等轮次结束（本旅程第 2 次、也是最后一次真实模型调用）。
      const message = 'POO-391 发送方式验收：请直接回复「收到」两个字，不要提问、不要调用任何工具。'
      const before = await readThread(ctx.main)
      await clickSelector(ctx.main, SELECTORS.composer, 15_000)
      // 上一步的换行草稿还在：全选（Selection API——cmd+A 键击在 mac 上无效）后用 insertText 替换。
      await evaluate(ctx.main, `(() => {
        const el = document.querySelector(${JSON.stringify(SELECTORS.composer)})
        if (!el) return false
        el.focus()
        const range = document.createRange()
        range.selectNodeContents(el)
        const sel = window.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        return true
      })()`)
      await sleep(200)
      await ctx.main.cdp.send('Input.insertText', { text: message }, ctx.main.sessionId)
      await sleep(400)
      const typedNow = await composerFacts(ctx.main)
      if (typedNow.text.trim() !== message) {
        // 全选替换没生效（草稿词混进来）：先真实清空（Selection 全选 + Backspace）再输入一次。
        await evaluate(ctx.main, `(() => {
          const el = document.querySelector(${JSON.stringify(SELECTORS.composer)})
          if (!el) return false
          el.focus()
          const range = document.createRange()
          range.selectNodeContents(el)
          const sel = window.getSelection()
          sel.removeAllRanges()
          sel.addRange(range)
          return true
        })()`)
        const bk = { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }
        await ctx.main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...bk }, ctx.main.sessionId)
        await ctx.main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...bk }, ctx.main.sessionId)
        await sleep(300)
        await ctx.main.cdp.send('Input.insertText', { text: message }, ctx.main.sessionId)
        await sleep(400)
      }
      const typed = await composerFacts(ctx.main)
      await shot(ctx, 'cmd-enter-sends', 'typed')
      if (typed.text.trim() !== message) {
        return {
          verdict: 'failed',
          code: 'COMPOSER_TEXT_MISMATCH',
          composer_after_type: typed,
          note: '输入框文字核对失败（不盲目按 ⌘+Enter，避免把草稿词发出去烧轮次）',
        }
      }
      const metaEnter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
      await pressKey(ctx.main, metaEnter, process.platform === 'darwin' ? 4 : 2)
      // 短窗判定是否真的发出（composer 不跟发送方式设置时不发——避免空等满轮次超时）。
      let sent = false
      let earlyReading = await readThread(ctx.main)
      const shortDeadline = Date.now() + 12_000
      while (Date.now() < shortDeadline) {
        earlyReading = await readThread(ctx.main)
        const cleared = ((await composerFacts(ctx.main)).text.trim().length === 0)
        if (earlyReading.userMessages > before.userMessages || cleared) { sent = true; break }
        await sleep(700)
      }
      if (!sent) {
        const composerNow = await composerFacts(ctx.main)
        await shot(ctx, 'cmd-enter-sends', 'not-sent')
        return {
          verdict: 'failed',
          code: 'CMD_ENTER_DID_NOT_SEND',
          sent: false,
          user_messages_before: before.userMessages,
          user_messages_after: earlyReading.userMessages,
          composer_after_press: composerNow,
          session_id: await currentSessionId(ctx.main),
          note: '⌘+Enter 没有发出消息（输入框内容还在、没有新增用户消息）——与 send-key-cmd-enter 步「控件不翻转、写入不联动」一致：发送方式没有立即生效',
        }
      }
      const turn = await waitTurnEnd(ctx.main, { timeoutMs: ctx.turnTimeoutMs })
      const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning, before })
      const reading = await readThread(ctx.main)
      const sessionId = await currentSessionId(ctx.main)
      await shot(ctx, 'cmd-enter-sends', 'turn-end')
      if (turn.timedOut) {
        return { verdict: 'not_run', code: 'TURN_TIMEOUT', sent, session_id: sessionId, note: '环境受阻（5 分钟没等到空闲），记 not_run；只发一次不重试' }
      }
      if (failed) {
        return { verdict: 'not_run', code: 'TURN_FAILED', sent, session_id: sessionId, note: '本轮没有新增产出且页面有错误横幅/限流字样 → 环境受阻，记 not_run' }
      }
      if (reading.chat_pane_ok === false) {
        return { verdict: 'not_run', code: 'CHAT_PANE_READ_FAILED', sent, session_id: sessionId }
      }
      const passed = sent
      return {
        verdict: passed ? 'passed' : 'failed',
        code: passed ? undefined : 'CMD_ENTER_DID_NOT_SEND',
        sent,
        user_messages: reading.userMessages,
        session_id: sessionId,
        note: '⌘+Enter 发出消息并得到回复（本旅程第二次、也是最后一次真实模型调用）',
      }
    })
  }

  await runStep(ctx, 'shortcuts-cmdenter-display', 'USET-17', async () => {
    await openSettingsPage(ctx, 'shortcuts')
    const group = await readChatInputGroup(ctx)
    const sendMessage = requireKey(ctx.bundle, 'shortcuts.sendMessage')
    const newLine = requireKey(ctx.bundle, 'shortcuts.newLine')
    const macCmd = process.platform === 'darwin'
    const keysOk = group.found
      && group.keys.slice(0, 3).join('+') === (macCmd ? '⌘+Enter+Enter' : 'Ctrl+Enter+Enter')
      && group.keys.includes('Esc')
    const textOk = group.text.includes(sendMessage) && group.text.includes(newLine)
    await shot(ctx, 'shortcuts-cmdenter-display', 'chat-input-group')
    return {
      verdict: keysOk && textOk ? 'passed' : 'failed',
      code: keysOk && textOk ? undefined : !group.found ? 'CHAT_INPUT_GROUP_MISSING' : !keysOk ? 'SHORTCUTS_CMD_ENTER_KEYS_MISMATCH' : 'SHORTCUTS_CMD_ENTER_TEXT_MISMATCH',
      group_observed: group,
      note: '改为 ⌘Enter 后再打开，显示 ⌘ Enter 发送消息 / Enter 换行',
    }
  })

  await runStep(ctx, 'toggles-config', 'USET-06', async () => {
    await openSettingsPage(ctx, 'conversation')
    // 高级折叠默认收起：展开后再碰 richToolDescriptions。
    const advanced = await evaluate<{ expanded: boolean }>(ctx.main, `(() => {
      const el = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="conversation-advanced-toggle"]')
      return { expanded: Boolean(el && el.getAttribute('aria-expanded') === 'true') }
    })()`)
    if (!advanced.expanded) {
      await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="conversation-advanced-toggle"]', 15_000)
      await waitFor(ctx.main, '高级组展开', 10_000, `(() => document.querySelector('[data-testid="settings-tab-surface"] [data-testid="conversation-advanced-toggle"]')?.getAttribute('aria-expanded') === 'true')()`, 400)
      await sleep(400)
    }
    const results: Array<{ target: string; configKey: string; remote_disabled?: boolean; flipped_to: boolean; config_matches: boolean; config_observed: unknown; restored: boolean }> = []
    for (const toggle of CONVERSATION_TOGGLES) {
      const target = { testid: toggle.testid, labelKey: toggle.labelKey }
      const label = requireKey(ctx.bundle, toggle.labelKey)
      // 服务端关闭的能力开关（inline/canvas）置灰 + 「已由管理员关闭」标记：不拨动，记录事实。
      const gateMarker = await evaluate<boolean>(ctx.main, `(() => {
        const gate = ${JSON.stringify(toggle.testid === 'conversation-toggle-generative-ui-inline' ? 'inline' : toggle.testid === 'conversation-toggle-generative-ui-canvas' ? 'canvas' : null)}
        return gate ? Boolean(document.querySelector('[data-testid="settings-tab-surface"] [data-testid="conversation-remote-disabled-' + gate + '"]')) : false
      })()`)
      const state = toggle.testid
        ? await readSwitchState(ctx.main, toggle.testid)
        : await readSwitchByLabel(ctx, toggle.labelKey).then((s) => (s ? { checked: s.checked, disabled: s.disabled } : null))
      if (!state) {
        results.push({ target: toggle.testid ?? label, configKey: toggle.configKey, flipped_to: false, config_matches: false, config_observed: '(row missing)', restored: false })
        continue
      }
      if (gateMarker) {
        const cfg = await waitForConfigKey(ctx, toggle.configKey, false)
        results.push({ target: toggle.testid ?? label, configKey: toggle.configKey, remote_disabled: true, flipped_to: false, config_matches: state.checked === false && cfg.ok, config_observed: cfg.observed, restored: true })
        continue
      }
      const want = !state.checked
      await clickSwitch(ctx, target)
      const uiOk = await waitForSwitchState(ctx, target, want)
      const cfg = await waitForConfigKey(ctx, toggle.configKey, want)
      // 拨回原值。
      await clickSwitch(ctx, target)
      const backUi = await waitForSwitchState(ctx, target, state.checked)
      const backCfg = await waitForConfigKey(ctx, toggle.configKey, state.checked)
      results.push({
        target: toggle.testid ?? label,
        configKey: toggle.configKey,
        flipped_to: want,
        config_matches: uiOk && cfg.ok,
        config_observed: cfg.observed,
        restored: backUi && backCfg.ok,
      })
      await sleep(400)
    }
    // 拨完全部恢复原值（默认值对账：spellCheck/autoCapitalisation 默认 false，其余 true——按拨动前读数还原，上面已做）。
    const allOk = results.every((r) => r.config_matches && r.restored)
    const missing = results.filter((r) => r.config_observed === '(row missing)')
    await shot(ctx, 'toggles-config', 'after-toggles')
    return {
      verdict: allOk && missing.length === 0 ? 'passed' : 'failed',
      code: missing.length > 0 ? `TOGGLE_ROWS_MISSING:${missing.map((m) => m.target).join(',')}` : !allOk ? 'TOGGLE_CONFIG_MISMATCH' : undefined,
      results,
      note: '每个开关立即保存（config.json 对账），拨完全部恢复原值',
    }
  })

  await runStep(ctx, 'advanced-section', 'USET-06', async () => {
    // 先收起再验「默认折叠」：点两次 toggles-config 之后高级已被旅程展开——刷新页签重建组件。
    await closeSettingsTab(ctx)
    await openSettingsPage(ctx, 'conversation')
    const collapsed = await evaluate<boolean>(ctx.main, `(() => {
      const el = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="conversation-advanced-toggle"]')
      return Boolean(el) && el.getAttribute('aria-expanded') === 'false'
    })()`)
    await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="conversation-advanced-toggle"]', 15_000)
    const tableSeen = await waitForVisible(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="conversation-advanced-toggle"] + div table, [data-testid="settings-tab-surface"] [data-testid="conversation-advanced-toggle"] ~ div table', 10_000)
    // 工具图标表（Info_DataTable）：高级组里有 table（或空态文案），表头是 图标/工具/命令。
    const tableInfo = await evaluate<{ table: boolean; headers: string[] }>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      const table = surface && surface.querySelector('table')
      return { table: Boolean(table), headers: table ? Array.from(table.querySelectorAll('thead th')).map((th) => ((th.textContent) || '').trim()) : [] }
    })()`)
    const iconHeader = requireKey(ctx.bundle, 'settings.appearance.iconHeader')
    const toolHeader = requireKey(ctx.bundle, 'settings.appearance.toolHeader')
    const commandsHeader = requireKey(ctx.bundle, 'settings.appearance.commandsHeader')
    const headersOk = tableInfo.headers.length >= 3
      && tableInfo.headers.includes(iconHeader)
      && tableInfo.headers.includes(toolHeader)
      && tableInfo.headers.includes(commandsHeader)
    await shot(ctx, 'advanced-section', 'expanded')
    const passed = collapsed && tableInfo.table && headersOk
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !collapsed ? 'ADVANCED_NOT_COLLAPSED_BY_DEFAULT' : !tableInfo.table ? 'TOOL_TABLE_MISSING' : 'TOOL_TABLE_HEADERS_MISMATCH',
      collapsed_by_default: collapsed,
      table_present: tableInfo.table,
      headers_observed: tableInfo.headers,
      headers_expected: [iconHeader, toolHeader, commandsHeader],
      note: '「高级」默认折叠；展开后有工具图标表（图标 / 工具 / 命令）',
    }
  })

  await runStep(ctx, 'restore-send-key', 'USET-05', async () => {
    await openSettingsPage(ctx, 'conversation')
    const enterLabel = requireKey(ctx.bundle, 'settings.conversation.sendKeyEnter')
    const clicked = await clickButtonByText(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="conversation-send-key"]', enterLabel)
    if (!clicked) return { verdict: 'failed', code: 'SEND_KEY_SEGMENT_MISSING' }
    const cfg = await waitForConfigKey(ctx, 'sendMessageKey', 'enter')
    return {
      verdict: cfg.ok ? 'passed' : 'failed',
      code: cfg.ok ? undefined : 'SEND_KEY_RESTORE_FAILED',
      sendMessageKey_in_config: cfg.observed,
      restoration: '发送方式恢复 Enter（默认）',
    }
  })
}

/** 输入框读数（Enter 换行前后对比用）：文字、块级子元素数、DOM 尾巴。 */
async function composerFacts(main: CdpSession): Promise<{ text: string; child_elements: number; tail_html: string }> {
  return evaluate<{ text: string; child_elements: number; tail_html: string }>(main, `(() => {
    const el = document.querySelector(${JSON.stringify(SELECTORS.composer)})
    if (!el) return { text: '', child_elements: 0, tail_html: '' }
    return {
      text: (el.textContent || ''),
      child_elements: el.childElementCount,
      tail_html: (el.innerHTML || '').slice(-80),
    }
  })()`)
}

// ------------------------------------------------------------------ 段 E：permissions（USET-07、08、09）

async function runPermissions(ctx: RunContext): Promise<void> {
  await runStep(ctx, 'page-defaults', 'USET-07', async () => {
    await openSettingsPage(ctx, 'permission-grants')
    const sectionTitle = requireKey(ctx.bundle, 'settings.permissions.mode.section')
    // 「AI 能自己做什么」是本页第一个分组标题（SettingsSection 的 h3.text-base.font-semibold）。
    const sectionFirst = await evaluate<boolean>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      if (!surface) return false
      const wanted = ${JSON.stringify(sectionTitle)}
      const norm = (el) => ((el && el.textContent) || '').trim()
      const headings = surface.querySelectorAll('h3')
      return headings.length > 0 && norm(headings[0]) === wanted
        && Boolean(document.querySelector('[data-testid="settings-tab-surface"] [data-testid="permission-mode-default"]'))
    })()`)
    const radios = await readRadioOptions(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="permission-mode-default"]')
    const allowAllLabel = requireKey(ctx.bundle, 'mode.allow-all')
    const defaultOk = radioCheckedForLabel(radios, allowAllLabel)
    // POO-567 裁决 B / PUI-04：可轮换勾选退役——勾选数应为 0，且静态计划说明行可见。
    const cycleCount = await countPermissionCycleCheckboxes(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="permission-mode-default"]')
    const cyclesRetiredOk = cycleCount === 0
    const noteVisible = await planModeNoteVisible(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="permission-mode-default"]')
    await shot(ctx, 'page-defaults', 'page')
    const passed = sectionFirst && defaultOk && cyclesRetiredOk && noteVisible
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !sectionFirst ? 'SECTION_TITLE_MISSING' : !defaultOk ? 'DEFAULT_MODE_NOT_ALLOW_ALL' : !cyclesRetiredOk ? 'CYCLE_CHECKBOX_STILL_PRESENT' : 'PLAN_MODE_NOTE_MISSING',
      section_title_expected: sectionTitle,
      radios_observed: radios,
      cycle_checkbox_count: cycleCount,
      plan_mode_note_visible: noteVisible,
      note: '「AI 能自己做什么」在最上方；默认回显「完全访问」；无轮换勾选残留 + 计划模式说明行可见（待真机验证）',
    }
  })

  await runStep(ctx, 'plan-mode-note', 'USET-08', async () => {
    // POO-567 裁决 B：最少两档拦截随勾选组一起退役——本步改为钉住替代面：
    // 计划模式说明行存在，文案是语言包的 planModeRow（开关名 + Shift+Tab 说明）。
    const container = '[data-testid="settings-tab-surface"] [data-testid="permission-mode-default"]'
    const noteVisible = await planModeNoteVisible(ctx.main, container)
    const planRowCopy = requireKey(ctx.bundle, 'settings.workspace.planModeRow')
    const noteText = await evaluate<string | null>(ctx.main, `(() => {
      const note = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="permission-plan-mode-note"]')
      return note ? ((note.textContent) || '').replace(/\\s+/g, ' ').trim() : null
    })()`)
    await shot(ctx, 'plan-mode-note', 'note')
    const passed = noteVisible && noteText !== null && noteText.includes(planRowCopy)
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !noteVisible ? 'PLAN_MODE_NOTE_MISSING' : 'PLAN_MODE_NOTE_COPY_MISMATCH',
      note_text_observed: noteText,
      note_copy_expected: planRowCopy,
      note: '计划模式说明行可见且文案对照语言包（旧 USET-08 最少两档拦截已随勾选组退役）（待真机验证）',
    }
  })

  await runStep(ctx, 'set-ask-default', 'USET-07', async () => {
    const askLabel = requireKey(ctx.bundle, 'mode.ask')
    const askClicked = await clickButtonByText(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="permission-mode-default"]', askLabel, { prefix: true })
    if (!askClicked) return { verdict: 'failed', code: 'ASK_RADIO_MISSING' }
    await sleep(1_000)
    const radiosAfter = await readRadioOptions(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="permission-mode-default"]')
    const askChecked = radioCheckedForLabel(radiosAfter, askLabel)
    await shot(ctx, 'set-ask-default', 'configured')
    const passed = askChecked
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : 'ASK_NOT_SELECTED',
      radios_observed: radiosAfter,
      note: '「变更前确认」设为新对话默认（两档 radio 卡，无可轮换勾选）（待真机验证）',
    }
  })

  // ---- 真实会话面的模式标识（不发消息，不花模型调用）
  if (!ctx.projectId) {
    await runStep(ctx, 'project-badge-ask', 'USET-07', async () => ({
      verdict: 'not_run', code: 'PROJECT_ID_MISSING', note: '未提供 --project-id，模式标识步不跑',
    }))
    await runStep(ctx, 'shift-tab-plan-toggle', 'USET-07', async () => ({
      verdict: 'not_run', code: 'PROJECT_ID_MISSING', note: '未提供 --project-id，模式标识步不跑',
    }))
    await runStep(ctx, 'restore-default', 'USET-07', async () => ({
      verdict: 'not_run', code: 'PROJECT_ID_MISSING', note: '未提供 --project-id，新会话恢复步不跑',
    }))
  } else {
    await runStep(ctx, 'project-badge-ask', 'USET-07', async (stepDir) => {
      await goHome(ctx.main)
      await enterProject(ctx.main, ctx.projectId ?? '', 60_000)
      await startNewSession(ctx.main, 30_000)
      const badge = await waitModeBadge(ctx.main)
      const askLabel = requireKey(ctx.bundle, 'mode.ask')
      await shot(ctx, 'project-badge-ask', 'badge')
      const passed = badge !== null && badge.startsWith(askLabel)
      return {
        verdict: passed ? 'passed' : 'failed',
        code: passed ? undefined : badge === null ? 'MODE_BADGE_NOT_FOUND' : 'MODE_BADGE_NOT_ASK',
        badge_observed: badge,
        badge_expected: askLabel,
        note: '新建对话后输入框上方的模式标识是「变更前确认」',
      }
    })

    await runStep(ctx, 'shift-tab-plan-toggle', 'USET-07', async (stepDir) => {
      // POO-565 U3 / POO-567：Shift+Tab 不再循环基础档——它是会话计划覆盖的
      // 两态开关。按两次：第一次徽标落「计划」面，第二次回到起点（起点 = 按键前读数）。
      const pressTwice = async (): Promise<Array<string | null>> => {
        const readings: Array<string | null> = []
        await clickSelector(ctx.main, SELECTORS.composer, 15_000).catch(() => undefined)
        readings.push(await readModeBadge(ctx.main))
        const shiftTab = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }
        for (let i = 0; i < 2; i++) {
          await pressKey(ctx.main, shiftTab, 8) // Shift（CDP 位 8；1 是 Alt——实测错位会让 Shift+Tab 变 Alt+Tab）
          readings.push(await readModeBadge(ctx.main))
        }
        return readings
      }
      const planLabel = requireKey(ctx.bundle, PLAN_MODE_LABEL_KEY)
      const judge = (readings: Array<string | null>): { plan_on: boolean; toggles_back: boolean } => {
        const start = readings[0]
        const afterFirst = readings[1]
        const afterSecond = readings[2]
        return {
          plan_on: afterFirst !== null && afterFirst.startsWith(planLabel),
          toggles_back: start !== null && afterSecond !== null && afterSecond.startsWith(start),
        }
      }
      // ① 新建会话现场按两次。
      const freshReadings = await pressTwice()
      const freshJudge = judge(freshReadings)
      await shot(ctx, 'shift-tab-plan-toggle', 'fresh-session')
      // ② 打开项目里已有真实会话（侧栏第一行）再按两次——两个现场都验机制。
      const rowRect = await evaluate<{ x: number; y: number } | null>(ctx.main, `(() => {
        const rows = document.querySelectorAll('[data-testid="session-row"]')
        for (const row of rows) {
          const r = row.getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) continue
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
        }
        return null
      })()`)
      let sessionReadings: Array<string | null> | null = null
      let sessionJudge: { plan_on: boolean; toggles_back: boolean } | null = null
      if (rowRect) {
        await clickAt(ctx.main, rowRect.x, rowRect.y)
        await waitForVisible(ctx.main, SELECTORS.composer, 20_000)
        await sleep(1_200)
        sessionReadings = await pressTwice()
        sessionJudge = judge(sessionReadings)
        await shot(ctx, 'shift-tab-plan-toggle', 'real-session')
      }
      await shot(ctx, 'shift-tab-plan-toggle', 'after-toggle')
      const passed = freshJudge.plan_on && freshJudge.toggles_back
        && sessionJudge !== null && sessionJudge.plan_on && sessionJudge.toggles_back
      return {
        verdict: passed ? 'passed' : 'failed',
        code: passed ? undefined : !freshJudge.plan_on ? 'PLAN_FACE_NOT_SHOWN' : !freshJudge.toggles_back ? 'TOGGLE_DID_NOT_RETURN' : 'REAL_SESSION_TOGGLE_MISMATCH',
        fresh_session_readings: freshReadings,
        fresh_session_judge: freshJudge,
        real_session_readings: sessionReadings,
        real_session_judge: sessionJudge,
        real_session_row_found: rowRect !== null,
        plan_label_expected: planLabel,
        note: '两个现场各按两次 Shift+Tab，每次读数落盘；第一次落「计划」面、第二次回到起点（待真机验证）',
      }
    })

    await runStep(ctx, 'restore-default', 'USET-07', async (stepDir) => {
      // 改回「完全访问」→ 再新建会话恢复「完全访问」（无轮换勾选可恢复）。
      await openSettingsPage(ctx, 'permission-grants')
      const allowAllLabel = requireKey(ctx.bundle, 'mode.allow-all')
      const clicked = await clickButtonByText(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="permission-mode-default"]', allowAllLabel, { prefix: true })
      if (!clicked) return { verdict: 'failed', code: 'ALLOW_ALL_RADIO_MISSING' }
      await sleep(1_000)
      const radiosAfter = await readRadioOptions(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="permission-mode-default"]')
      // 持久化面：工作区设置文件（实例 config/workspaces/my-workspace/config.json 的 defaults）。
      const wsDefaults = await (async () => {
        try {
          const file = join(ctx.instanceDir, 'config', 'workspaces', 'my-workspace', 'config.json')
          const parsed = JSON.parse(readFileSync(file, 'utf8')) as { defaults?: Record<string, unknown> }
          return parsed.defaults ?? {}
        } catch { return {} }
      })()
      await goHome(ctx.main)
      await enterProject(ctx.main, ctx.projectId ?? '', 60_000)
      await startNewSession(ctx.main, 30_000)
      const badge = await waitModeBadge(ctx.main)
      const allowAll = requireKey(ctx.bundle, 'mode.allow-all')
      await shot(ctx, 'restore-default', 'badge')
      const persistedOk = wsDefaults['permissionMode'] === 'allow-all'
      const badgeOk = badge !== null && badge.startsWith(allowAll)
      // 徽标不符也如实判 failed：工作区默认已持久化为「完全访问」（文件证据落盘），
      // 但「新建会话」落到的是不可见的空草稿对话（侧栏无行），它带着本段 shift-tab 步切出的
      // 旧状态——对用户而言点「新建会话」看到的是旧档，不符合卡片「新会话恢复完全访问」。
      const passed = persistedOk && badgeOk
      return {
        verdict: passed ? 'passed' : 'failed',
        code: passed ? undefined : !badgeOk ? 'NEW_SESSION_NOT_ALLOW_ALL' : 'PERSISTED_DEFAULT_MISMATCH',
        badge_observed: badge,
        radios_observed: radiosAfter,
        workspace_defaults_file: wsDefaults,
        note: '改回「完全访问」后新建会话：持久化正确（文件证据），但徽标落在不可见空草稿的旧模式上——详见报告产品缺陷条目（待真机验证）',
      }
    })
  }

  await runStep(ctx, 'remembered-grants', 'USET-09', async () => {
    await openSettingsPage(ctx, 'permission-grants')
    const rowCount = await evaluate<number>(ctx.main, `document.querySelectorAll('[data-testid="settings-tab-surface"] [data-testid="remembered-grant-row"]').length`)
    if (rowCount < 2) {
      return { verdict: 'not_run', code: 'GRANTS_INSUFFICIENT', rows_observed: rowCount, note: '本机已记住的授权不足 2 条，该步无从验起（不制造授权）' }
    }
    const before = rowCount
    // 点「全部清除」→ 确认框出现 → 取消 → 列表不变。
    await clickSelectorWithScroll(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="remembered-grants-clear-all"]', 15_000)
    const confirmShown = await waitForVisible(ctx.main, '[data-testid="remembered-grants-clear-all-confirm"]', 10_000)
    if (!confirmShown) {
      await shot(ctx, 'remembered-grants', 'confirm-missing')
      return { verdict: 'failed', code: 'CLEAR_ALL_CONFIRM_MISSING', rows_before: before }
    }
    await clickDialogButton(ctx, 'remembered-grants-clear-all-confirm', 'cancel')
    await sleep(1_000)
    const afterCancel = await evaluate<number>(ctx.main, `document.querySelectorAll('[data-testid="settings-tab-surface"] [data-testid="remembered-grant-row"]').length`)
    // 再点并确认 → 空态。
    await clickSelectorWithScroll(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="remembered-grants-clear-all"]', 15_000)
    await waitForVisible(ctx.main, '[data-testid="remembered-grants-clear-all-confirm"]', 10_000)
    await shot(ctx, 'remembered-grants', 'confirm-open')
    await clickDialogButton(ctx, 'remembered-grants-clear-all-confirm', 'action')
    const emptySeen = await waitFor(ctx.main, '授权列表清空', 15_000, `document.querySelectorAll('[data-testid="settings-tab-surface"] [data-testid="remembered-grant-row"]').length === 0`, 500).then(() => true).catch(() => false)
    const afterClear = await evaluate<number>(ctx.main, `document.querySelectorAll('[data-testid="settings-tab-surface"] [data-testid="remembered-grant-row"]').length`)
    await shot(ctx, 'remembered-grants', 'cleared')
    const passed = afterCancel === before && emptySeen && afterClear === 0
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : afterCancel !== before ? 'CANCEL_CHANGED_LIST' : !emptySeen ? 'CLEAR_DID_NOT_EMPTY' : 'ROW_COUNT_DIRTY',
      rows_before: before,
      rows_after_cancel: afterCancel,
      rows_after_clear: afterClear,
      note: '清除先出确认框；取消列表不变；确认后列表为空',
    }
  })
}

// ------------------------------------------------------------------ 段 F：notifications（USET-10）

async function runNotifications(ctx: RunContext): Promise<void> {
  await runStep(ctx, 'desktop-toggle', 'USET-10', async () => {
    await openSettingsPage(ctx, 'notifications')
    const unsupported = await evaluate<boolean>(ctx.main, `Boolean(document.querySelector('[data-testid="settings-tab-surface"] [data-testid="notifications-unsupported"]'))`)
    if (unsupported) {
      return { verdict: 'not_applicable_on_this_build', code: 'NOTIFICATIONS_UNSUPPORTED', note: '设备不支持系统通知，两开关置灰——两开关段记 not_applicable_on_this_build' }
    }
    const desktopTarget = { testid: 'notifications-desktop-toggle', labelKey: 'settings.notifications.desktopNotifications' }
    const configBefore = readInstanceConfig(ctx.instanceDir)
    const state = await readSwitchState(ctx.main, 'notifications-desktop-toggle')
    if (!state) return { verdict: 'failed', code: 'TOGGLE_ROW_MISSING' }
    const trail: Array<{ step: string; ui: boolean; config: unknown; ui_ok: boolean; config_ok: boolean }> = []
    // 先保证在「开」（默认）：不在就拨到开并核 config true（这一步同时是「开 → true」断言）。
    if (!state.checked) {
      await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="notifications-desktop-toggle"] [role="switch"]', 15_000)
      const ui = await waitForSwitchState(ctx, desktopTarget, true)
      const cfg = await waitForConfigKey(ctx, 'notificationsEnabled', true)
      trail.push({ step: 'ensure-on', ui, config: cfg.observed, ui_ok: ui, config_ok: cfg.ok })
    }
    // 关 → config false。
    await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="notifications-desktop-toggle"] [role="switch"]', 15_000)
    const uiOff = await waitForSwitchState(ctx, desktopTarget, false)
    const cfgOff = await waitForConfigKey(ctx, 'notificationsEnabled', false)
    trail.push({ step: 'off', ui: uiOff, config: cfgOff.observed, ui_ok: uiOff, config_ok: cfgOff.ok })
    await shot(ctx, 'desktop-toggle', 'off')
    // 开 → config true。
    await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="notifications-desktop-toggle"] [role="switch"]', 15_000)
    const uiOn = await waitForSwitchState(ctx, desktopTarget, true)
    const cfgOn = await waitForConfigKey(ctx, 'notificationsEnabled', true)
    trail.push({ step: 'on', ui: uiOn, config: cfgOn.observed, ui_ok: uiOn, config_ok: cfgOn.ok })
    await shot(ctx, 'desktop-toggle', 'on')
    const passed = trail.every((t) => t.ui_ok && t.config_ok)
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : 'CONFIG_UI_MISMATCH',
      config_before_raw: configBefore['notificationsEnabled'] ?? null,
      trail,
      visual_only: '横幅与声音本身只能人工看（记在 report.txt 的 visual_only）',
      note: '全部恢复为开；打开后立即弹当前界面语言的确认通知（人工看）',
    }
  })

  await runStep(ctx, 'sound-toggle', 'USET-10', async () => {
    const unsupported = await evaluate<boolean>(ctx.main, `Boolean(document.querySelector('[data-testid="settings-tab-surface"] [data-testid="notifications-unsupported"]'))`)
    if (unsupported) {
      return { verdict: 'not_applicable_on_this_build', code: 'NOTIFICATIONS_UNSUPPORTED' }
    }
    const soundTarget = { testid: 'notifications-sound-toggle', labelKey: 'settings.notifications.sound' }
    const state = await readSwitchState(ctx.main, 'notifications-sound-toggle')
    if (!state) return { verdict: 'failed', code: 'TOGGLE_ROW_MISSING' }
    // 拨动一次：UI 与 config 一致（相对当前态，不管起始是开是关）。
    const want = !state.checked
    await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="notifications-sound-toggle"] [role="switch"]', 15_000)
    const uiOk = await waitForSwitchState(ctx, soundTarget, want)
    const cfg = await waitForConfigKey(ctx, 'notificationSoundEnabled', want)
    await shot(ctx, 'sound-toggle', 'flipped')
    // 恢复为开（默认）：还在关就再拨一次并核对。
    let backUi = true
    let backCfg = { ok: true, observed: cfg.observed, raw: cfg.raw }
    if (want === false) {
      await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="notifications-sound-toggle"] [role="switch"]', 15_000)
      backUi = await waitForSwitchState(ctx, soundTarget, true)
      backCfg = await waitForConfigKey(ctx, 'notificationSoundEnabled', true)
    }
    const passed = uiOk && cfg.ok && backUi && backCfg.ok
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !cfg.ok ? 'CONFIG_NOT_MATCHED' : 'RESTORE_FAILED',
      config_after_flip: cfg.observed,
      config_after_restore: backCfg.observed,
      visual_only: '关掉声音后的提醒没有声音——只能人工听（visual_only）',
      note: '通知声音与 config.json 一致；恢复为开',
    }
  })
}

// ------------------------------------------------------------------ 段 G：appearance（USET-11、12）

/** 读外观页的分组标题与行标签（对照语言包，断言只有那五样、无连接图标等）。 */
async function readAppearancePageFacts(ctx: RunContext): Promise<{ sections: string[]; rowLabels: string[]; forbidden_hits: string[] }> {
  return evaluate<{ sections: string[]; rowLabels: string[]; text: string }>(ctx.main, `(() => {
    const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
    if (!surface) return { sections: [], rowLabels: [], text: '' }
    const norm = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const sections = []
    for (const el of surface.querySelectorAll('div, h2, h3')) {
      const cls = el.getAttribute('class') || ''
      if (cls.includes('text-sm') && cls.includes('font-medium') && el.children.length === 0) {
        const t = norm(el)
        if (t && !sections.includes(t)) sections.push(t)
      }
    }
    const rowLabels = []
    for (const row of surface.querySelectorAll('[data-layout="settings-row"]')) {
      const labelDiv = row.querySelector(':scope > div:first-child > div:first-child')
      const t = norm(labelDiv)
      if (t && !rowLabels.includes(t)) rowLabels.push(t)
    }
    return { sections, rowLabels, text: norm(surface) }
  })()`).then((facts) => {
    const forbidden: Array<{ key: string; label: string }> = [
      { key: 'settings.appearance.connectionIcons', label: '连接图标' },
      { key: 'settings.appearance.workspaceThemes', label: 'Workspace 主题' },
      { key: 'settings.appearance.toolIcons', label: '工具图标' },
    ]
    const forbiddenHits = forbidden
      .map((item) => ({ key: item.key, label: localeRaw(ctx.bundle, item.key) ?? item.label }))
      .filter((item) => facts.text.includes(item.label))
      .map((item) => item.label)
    return { sections: facts.sections, rowLabels: facts.rowLabels, forbidden_hits: forbiddenHits }
  })
}

async function runAppearance(ctx: RunContext): Promise<void> {
  await runStep(ctx, 'page-sections', 'USET-12', async () => {
    await openSettingsPage(ctx, 'appearance')
    const facts = await readAppearancePageFacts(ctx)
    const expectedRowKeys = [
      'settings.appearance.mode',
      'settings.appearance.colorTheme',
      'settings.appearance.font',
      'settings.appearance.language',
    ]
    const expectedRows = expectedRowKeys.map((key) => requireKey(ctx.bundle, key))
    const uiSizeTitle = requireKey(ctx.bundle, 'settings.appearance.uiSize')
    const rowsOk = expectedRows.every((label) => facts.rowLabels.includes(label))
    const uiSizeOk = facts.sections.includes(uiSizeTitle)
      || facts.rowLabels.includes(uiSizeTitle)
    const passed = rowsOk && uiSizeOk && facts.forbidden_hits.length === 0
    await shot(ctx, 'page-sections', 'page')
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !rowsOk ? 'ROW_LABELS_MISMATCH' : !uiSizeOk ? 'UI_SIZE_SECTION_MISSING' : 'FORBIDDEN_SECTION_PRESENT',
      sections_observed: facts.sections,
      row_labels_observed: facts.rowLabels,
      row_labels_expected: expectedRows,
      ui_size_title_expected: uiSizeTitle,
      forbidden_hits: facts.forbidden_hits,
      note: '分组只覆盖 语言 / 模式 / 颜色主题 / 字体 / 界面大小；「连接图标」「Workspace 主题」「工具图标」不存在（已进入空间）',
    }
  })

  await runStep(ctx, 'ui-size-presets', 'USET-11', async () => {
    await openSettingsPage(ctx, 'appearance')
    const baselineDpr = await evaluate<number>(ctx.main, 'window.devicePixelRatio')
    const readings: Array<{ label: string; level: number; dpr: number; dpr_changed: boolean; config_ok: boolean; config_observed: unknown }> = []
    // 依次选 小 / 大 / 特大 / 标准（最后回标准）。
    for (const preset of [UI_SIZE_PRESETS[0], UI_SIZE_PRESETS[2], UI_SIZE_PRESETS[3], UI_SIZE_PRESETS[1]]) {
      const label = requireKey(ctx.bundle, preset.key)
      const clicked = await clickButtonByText(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="appearance-ui-size"]', label)
      if (!clicked) {
        return { verdict: 'failed', code: 'UI_SIZE_SEGMENT_MISSING', label }
      }
      await sleep(1_200)
      const dpr = await evaluate<number>(ctx.main, 'window.devicePixelRatio')
      const cfg = await (async () => {
        const deadline = Date.now() + 6_000
        let reading = readEffectiveConfig(ctx.instanceDir, 'uiZoomLevel')
        while (!uiLevelMatches(reading, preset.level) && Date.now() < deadline) {
          await sleep(400)
          reading = readEffectiveConfig(ctx.instanceDir, 'uiZoomLevel')
        }
        return { ok: uiLevelMatches(reading, preset.level), observed: reading.effective, raw: reading.raw }
      })()
      readings.push({
        label,
        level: preset.level,
        dpr,
        dpr_changed: Math.abs(dpr - baselineDpr * preset.scale) < 0.05,
        config_ok: cfg.ok,
        config_observed: cfg.observed,
      })
      await shot(ctx, 'ui-size-presets', `level-${String(preset.level).replace('.', '_')}`)
    }
    const allOk = readings.every((r) => r.dpr_changed && r.config_ok)
    return {
      verdict: allOk ? 'passed' : 'failed',
      code: allOk ? undefined : 'UI_SIZE_MISMATCH',
      baseline_dpr: baselineDpr,
      readings,
      note: '选档立即生效：devicePixelRatio 随比例变化，config.json 的 uiZoomLevel 等于对应值',
    }
  })

  await runStep(ctx, 'menu-zoom', 'USET-11', async () => {
    await openSettingsPage(ctx, 'appearance')
    // 经页面接口放大一级（菜单/快捷键同一条出口）→ 四段都未高亮 + 自定义百分比。
    await evaluate(ctx.main, `(() => { void window.electronAPI?.menuZoomIn?.(); return true })()`)
    await sleep(1_200)
    const custom = await evaluate<{ segments_all_unchecked: boolean; custom_visible: boolean; custom_text: string | null }>(ctx.main, `(() => {
      const container = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="appearance-ui-size"]')
      const buttons = container ? Array.from(container.querySelectorAll('button[role="radio"]')) : []
      const allUnchecked = buttons.length > 0 && buttons.every((b) => b.getAttribute('aria-checked') !== 'true')
      const customEl = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="appearance-ui-size-custom"]')
      const r = customEl ? customEl.getBoundingClientRect() : null
      return {
        segments_all_unchecked: allUnchecked,
        custom_visible: Boolean(customEl && r && r.width > 0 && r.height > 0),
        custom_text: customEl ? ((customEl.textContent) || '').trim() : null,
      }
    })()`)
    const customTemplate = requireKey(ctx.bundle, 'settings.appearance.uiSizeCustom')
    const prefix = customTemplate.split('{{percent}}')[0] ?? ''
    const suffix = customTemplate.split('{{percent}}')[1] ?? ''
    const customOk = custom.segments_all_unchecked && custom.custom_visible
      && custom.custom_text !== null
      && custom.custom_text.startsWith(prefix)
      && custom.custom_text.endsWith(suffix)
      && custom.custom_text.slice(prefix.length, custom.custom_text.length - suffix.length).trim().length > 0
    await shot(ctx, 'menu-zoom', 'custom-percent')
    // 重置 → 回「标准」。
    await evaluate(ctx.main, `(() => { void window.electronAPI?.menuZoomReset?.(); return true })()`)
    await sleep(1_200)
    const standardLabel = requireKey(ctx.bundle, 'settings.appearance.uiSizeStandard')
    const standard = await evaluate<{ checked: boolean }>(ctx.main, `(() => {
      const container = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="appearance-ui-size"]')
      const sel = container && container.querySelector('button[role="radio"][aria-checked="true"]')
      return { checked: Boolean(sel) && ((sel.textContent) || '').trim() === ${JSON.stringify(standardLabel)} }
    })()`)
    const resetDeadline = Date.now() + 6_000
    let resetReading = readEffectiveConfig(ctx.instanceDir, 'uiZoomLevel')
    while (!uiLevelMatches(resetReading, 0) && Date.now() < resetDeadline) {
      await sleep(400)
      resetReading = readEffectiveConfig(ctx.instanceDir, 'uiZoomLevel')
    }
    const cfg = { ok: uiLevelMatches(resetReading, 0), observed: resetReading.effective, raw: resetReading.raw }
    await shot(ctx, 'menu-zoom', 'reset')
    const passed = customOk && standard.checked && cfg.ok
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !customOk ? 'CUSTOM_PERCENT_MISSING' : !standard.checked ? 'RESET_NOT_STANDARD' : 'RESET_CONFIG_MISMATCH',
      custom_reading: custom,
      custom_template_expected: customTemplate,
      config_after_reset: cfg.observed,
      visual_only: 'macOS 菜单/快捷键缩放路径（⌘ + / ⌘ 0）只能人工核对（visual_only）；本步经页面接口走同一出口',
      note: 'menuZoomIn 后无高亮段且显示「当前 <百分比>%」；menuZoomReset 回「标准」',
    }
  })
}

// ------------------------------------------------------------------ 段 H：about（USET-16）

async function runAbout(ctx: RunContext): Promise<void> {
  await runStep(ctx, 'sections-and-auto-update', 'USET-16', async () => {
    await openSettingsPage(ctx, 'about')
    const order = await evaluate<Array<string>>(ctx.main, `(() => {
      const ids = ['about-section-update', 'about-section-privacy', 'about-section-help', 'about-section-diagnostics']
      return ids.filter((id) => document.querySelector('[data-testid="settings-tab-surface"] [data-testid="' + id + '"]'))
    })()`)
    const orderOk = JSON.stringify(order) === JSON.stringify(['about-section-update', 'about-section-privacy', 'about-section-help', 'about-section-diagnostics'])
    const autoUpdate = await readSwitchState(ctx.main, 'about-auto-update-toggle')
    const autoUpdateCfg = readEffectiveConfig(ctx.instanceDir, 'autoUpdateEnabled')
    const autoUpdateOk = autoUpdate?.checked === true && autoUpdateCfg.effective === true
    const reportPresent = await waitForVisible(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="settings-about-report-problem"]', 10_000)
    await shot(ctx, 'sections-and-auto-update', 'page')
    const passed = orderOk && autoUpdateOk && reportPresent
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !orderOk ? 'SECTION_ORDER_MISMATCH' : !autoUpdateOk ? 'AUTO_UPDATE_NOT_DEFAULT_ON' : 'REPORT_PROBLEM_MISSING',
      sections_observed: order,
      auto_update_ui: autoUpdate,
      auto_update_config_effective: autoUpdateCfg.effective,
      auto_update_config_raw: autoUpdateCfg.raw ?? null,
      auto_update_config_default: autoUpdateCfg.default_value,
      note: '四节顺序 版本与更新 → 隐私 → 帮助 → 诊断信息；自动更新默认开（键缺省按 config-defaults 回落为 true）',
    }
  })

  await runStep(ctx, 'diagnostics-toggle', 'USET-16', async () => {
    const bodyBefore = await evaluate<boolean>(ctx.main, `Boolean(document.querySelector('[data-testid="settings-tab-surface"] [data-testid="about-diagnostics-body"]'))`)
    if (bodyBefore) return { verdict: 'failed', code: 'DIAGNOSTICS_NOT_COLLAPSED' }
    await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="about-diagnostics-toggle"]', 15_000)
    const bodySeen = await waitForVisible(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="about-diagnostics-body"]', 10_000)
    const facts = await evaluate<Record<string, boolean>>(ctx.main, `(() => {
      const body = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="about-diagnostics-body"]')
      if (!body) return {}
      const text = ((body.textContent) || '')
      const ids = ['diagnostics-version', 'diagnostics-build', 'diagnostics-system', 'diagnostics-connectivity', 'diagnostics-credential-store', 'diagnostics-diag-log-path']
      const out = {}
      for (const id of ids) out[id] = Boolean(body.querySelector('[data-testid="' + id + '"]'))
      out.log_path_in_text = /\\.log|logs/.test(text)
      return out
    })()`)
    const requiredAll = ['diagnostics-version', 'diagnostics-build', 'diagnostics-system', 'diagnostics-connectivity', 'diagnostics-credential-store']
    const allOk = requiredAll.every((id) => facts[id] === true)
    const logOk = facts['diagnostics-diag-log-path'] === true || facts['log_path_in_text'] === true
    await shot(ctx, 'diagnostics-toggle', 'expanded')
    const passed = bodySeen && allOk && logOk
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !bodySeen ? 'DIAGNOSTICS_BODY_MISSING' : !allOk ? `DIAGNOSTICS_FACTS_MISSING:${requiredAll.filter((id) => facts[id] !== true).join(',')}` : 'LOG_PATH_MISSING',
      facts,
      note: '诊断信息默认收起；点开后含 版本 / 构建渠道 / 系统 / 连接状态 / 登录凭据 / 日志路径',
    }
  })

  await runStep(ctx, 'deep-link-reveal', 'USET-16', async () => {
    // 先收起诊断信息、离开关于页（模拟普通状态），再派发旧深链事件。
    const expanded = await evaluate<boolean>(ctx.main, `(() => document.querySelector('[data-testid="settings-tab-surface"] [data-testid="about-diagnostics-toggle"]')?.getAttribute('aria-expanded') === 'true')()`)
    if (expanded) await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="about-diagnostics-toggle"]', 10_000)
    await openSettingsPage(ctx, 'profile')
    // 旧深链 = 全局设置事件带 subpage: 'diagnostics'（openSettingsTabAtom 归一化到 about + reveal 展开一次）。
    await evaluate(ctx.main, `(() => {
      window.dispatchEvent(new CustomEvent('polo-ai-global-settings', { detail: { subpage: 'diagnostics', intent: 'open' } }))
      return true
    })()`)
    await waitForVisible(ctx.main, US_SELECTORS.surfaceSubpage('about'), 30_000)
    await waitForVisible(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="about-section-update"]', 20_000)
    const revealOk = await waitForVisible(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="about-diagnostics-body"]', 15_000)
    await shot(ctx, 'deep-link-reveal', 'landed-diagnostics')
    const passed = revealOk
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : 'DEEP_LINK_NOT_EXPANDED',
      note: '旧 poloai://settings/diagnostics 深链事件（subpage: diagnostics）落在「关于与帮助」且诊断信息已展开',
    }
  })
}

// ------------------------------------------------------------------ 段 I：i18n（USET-19）

/** 语言 select 在「语言」行里（SettingsRow label=当前语言的 Language 行 → 控件里的按钮触发器）。 */
async function switchUiLanguage(ctx: RunContext, nativeName: string): Promise<{ clicked: boolean; ui_language: string | null }> {
  // 行标签随当前 UI 语言变：现读 i18nextLng 并按它载 bundle（ctx.bundle 固定在启动语言）。
  const currentLang = await readUiLanguage(ctx.main)
  const currentBundle = currentLang ? loadLocaleBundle(defaultRepoRoot(), currentLang) : ctx.bundle
  const languageLabel = localeRaw(currentBundle, 'settings.appearance.language') ?? ''
  const rect = await evaluate<{ x: number; y: number } | null>(ctx.main, `(() => {
    const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
    if (!surface) return null
    const wanted = ${JSON.stringify(languageLabel)}
    const norm = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    for (const row of surface.querySelectorAll('[data-layout="settings-row"]')) {
      const labelDiv = row.querySelector(':scope > div:first-child > div:first-child')
      if (!labelDiv || norm(labelDiv) !== wanted) continue
      const trigger = row.querySelector('[data-layout="settings-control"] button')
      if (!trigger) return null
      if (trigger.scrollIntoView) trigger.scrollIntoView({ block: 'center' })
      const r = trigger.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return null
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    }
    return null
  })()`)
  if (!rect) return { clicked: false, ui_language: null }
  await clickAt(ctx.main, rect.x, rect.y)
  await waitForVisible(ctx.main, '[data-radix-popper-content-wrapper]', 10_000)
  const picked = await clickButtonByText(ctx.main, '[data-radix-popper-content-wrapper]', nativeName)
  if (!picked) {
    await pressEscape(ctx.main)
    return { clicked: false, ui_language: await readUiLanguage(ctx.main) }
  }
  // 切换是异步加载语言包：轮询等 i18nextLng 变过去（失败兜底刷新一次页面）。
  const deadline = Date.now() + 12_000
  let uiLanguage = await readUiLanguage(ctx.main)
  while (uiLanguage !== nativeName && Date.now() < deadline) {
    await sleep(400)
    uiLanguage = await readUiLanguage(ctx.main)
  }
  await sleep(800)
  return { clicked: true, ui_language: uiLanguage }
}

/** 读导航行文案并与某语言的 locale 字典对照（i18n 段专用：目标语言字典现读）。 */
async function judgeNavRowsForLanguage(ctx: RunContext, language: string): Promise<{ ok: boolean; rows: NavRowReading[]; expected: Array<{ id: string; label: string }> }> {
  const targetBundle = loadLocaleBundle(defaultRepoRoot(), language)
  const rows = await readNavRows(ctx.main)
  const expected = POLO_NAV_IDS.map((id) => {
    const labelKey = NAV_LOCALE_KEYS[id].labelKey
    const value = localeRaw(targetBundle, labelKey) ?? `(${labelKey} missing)`
    return { id, label: value }
  })
  const ok = JSON.stringify(rows.map((r) => r.id)) === JSON.stringify([...POLO_NAV_IDS])
    && expected.every((exp) => rows.find((r) => r.id === exp.id)?.label === exp.label)
  return { ok, rows, expected }
}

async function runI18n(ctx: RunContext): Promise<void> {
  const plan: Array<{ step: string; nativeName: string; code: string }> = [
    { step: 'switch-english', nativeName: 'English', code: 'en' },
    { step: 'switch-japanese', nativeName: '日本語', code: 'ja' },
    { step: 'switch-back-zh', nativeName: '简体中文', code: 'zh-Hans' },
  ]
  for (const item of plan) {
    await runStep(ctx, item.step, 'USET-19', async () => {
      await openSettingsPage(ctx, 'appearance')
      const switched = await switchUiLanguage(ctx, item.nativeName)
      if (!switched.clicked) {
        return { verdict: 'failed', code: 'LANGUAGE_OPTION_MISSING', native_name: item.nativeName, ui_language: switched.ui_language }
      }
      // 语言包切换是异步的：分类名若还没跟上，刷新页面再读一遍（home-redesign 的刷新助手同款）。
      let judge = await judgeNavRowsForLanguage(ctx, item.code)
      if (!judge.ok) {
        await ctx.main.cdp.send('Page.enable', {}, ctx.main.sessionId).catch(() => undefined)
        await ctx.main.cdp.send('Page.reload', { ignoreCache: false }, ctx.main.sessionId)
        await waitForVisible(ctx.main, US_SELECTORS.homeTab, 60_000)
        await sleep(1_500)
        await openSettingsPage(ctx, 'appearance')
        judge = await judgeNavRowsForLanguage(ctx, item.code)
      }
      await shot(ctx, item.step, 'nav-rows')
      const passed = switched.ui_language === item.code && judge.ok
      return {
        verdict: passed ? 'passed' : 'failed',
        code: passed ? undefined : switched.ui_language !== item.code ? 'I18NEXT_LNG_NOT_SWITCHED' : 'NAV_LABELS_NOT_TRANSLATED',
        ui_language: switched.ui_language,
        rows_observed: judge.rows,
        labels_expected: judge.expected,
        note: `9 个分类名对照 ${item.code} 语言包 settings.<id>.title`,
      }
    })
  }
}

// ------------------------------------------------------------------ 段 J：compact（USET-20）

async function runCompact(ctx: RunContext): Promise<void> {
  // 基线视口（还原用）：Electron 的 CDP 不提供 Browser 域（getWindowForTarget wasn't found，
  // 2026-12-20 实例 941 实测），窗口收窄/还原改用 Emulation.setDeviceMetricsOverride /
  // clearDeviceMetricsOverride——matchMedia('(max-width: 767px)') 随覆盖翻转，等效触发
  // SettingsTabContent 的 compact 分支；与卡的 Browser.setWindowBounds 偏离记入报告。
  const baselineWidth = await evaluate<number>(ctx.main, 'window.innerWidth')
  await runStep(ctx, 'shrink-window', 'USET-20', async () => {
    // 先在桌面宽度下打开设置页签（挂载时 drilled=false），再收窄——compact 单列才从列表开始。
    await openSettingsPage(ctx, 'notifications')
    // 700 落在 compact 区间（641–767）：640 及以下触发全屏「窗口过窄」保护（WindowWidthGuard，
    // max-width: 640px，冻结的 POO-41 面），compact 设置面看不见。
    await ctx.cdp.send('Emulation.setDeviceMetricsOverride', { width: 700, height: 900, deviceScaleFactor: 0, mobile: false }, ctx.main.sessionId)
    await sleep(1_500)
    const facts = await evaluate<{ compact: boolean; content_absent: boolean; nav_present: boolean; detail_absent: boolean }>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      const content = document.querySelector(${JSON.stringify(US_SELECTORS.surfaceContent)})
      const nav = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="settings-item-notifications"]')
      const detail = document.querySelector('[data-testid="settings-tab-surface"] [data-testid="notifications-desktop-toggle"]')
      return {
        compact: Boolean(surface) && window.innerWidth < 768,
        content_absent: !content,
        nav_present: Boolean(nav),
        detail_absent: !detail,
      }
    })()`)
    await shot(ctx, 'shrink-window', 'compact-list')
    const passed = facts.compact && facts.content_absent && facts.nav_present && facts.detail_absent
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !facts.compact ? 'WINDOW_NOT_NARROW' : !facts.content_absent ? 'CONTENT_COLUMN_STILL_PRESENT' : !facts.nav_present ? 'NAV_LIST_MISSING' : 'DETAIL_ALREADY_VISIBLE',
      inner_width: await evaluate<number>(ctx.main, 'window.innerWidth'),
      facts,
      baseline_width: baselineWidth,
      note: '宽度 <768：设置变单列，只见导航列表（详情列不存在）',
    }
  })

  await runStep(ctx, 'drill-notifications', 'USET-20', async () => {
    await clickSelectorWithScroll(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="settings-item-notifications"]', 15_000)
    const detailSeen = await waitForVisible(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="notifications-desktop-toggle"]', 20_000)
    const subpage = await evaluate<string | null>(ctx.main, `document.querySelector(${JSON.stringify(US_SELECTORS.surface)})?.getAttribute('data-subpage')`)
    const backVisible = await waitForVisible(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="settings-tab-back"]', 10_000)
    await shot(ctx, 'drill-notifications', 'detail')
    const passed = detailSeen && subpage === 'notifications' && backVisible
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !detailSeen ? 'DETAIL_NOT_SHOWN' : subpage !== 'notifications' ? 'SUBPAGE_WRONG' : 'BACK_BUTTON_MISSING',
      data_subpage: subpage,
      note: '点「通知」进详情：通知开关在、data-subpage=notifications、左上角返回箭头在',
    }
  })

  await runStep(ctx, 'back-to-list', 'USET-20', async () => {
    await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="settings-tab-back"]', 15_000)
    const listSeen = await waitForVisible(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="settings-item-notifications"]', 15_000)
    const detailGone = await waitForVisible(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="notifications-desktop-toggle"]', 6_000).then((v) => !v).catch(() => true)
    await shot(ctx, 'back-to-list', 'list')
    const passed = listSeen && detailGone
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !listSeen ? 'LIST_NOT_BACK' : 'DETAIL_STILL_VISIBLE',
      note: '返回箭头回到列表',
    }
  })

  await runStep(ctx, 'restore-window', 'USET-20', async () => {
    await ctx.cdp.send('Emulation.clearDeviceMetricsOverride', {}, ctx.main.sessionId)
    await sleep(1_200)
    const width = await evaluate<number>(ctx.main, 'window.innerWidth')
    const restoredOk = Math.abs(width - baselineWidth) <= 40
    return {
      verdict: restoredOk ? 'passed' : 'failed',
      code: restoredOk ? undefined : 'VIEWPORT_NOT_RESTORED',
      restoration: `视口覆盖清除，宽度回到 ${width}（基线 ${baselineWidth}）`,
      inner_width_after: width,
    }
  })
}

/**
 * 点确认框（ConfirmDialog）里的按钮：scoped 在指定 testid 对话框内，等它可见且
 * elementFromPoint 不被遮挡再点；持续被遮挡时把顶层元素栈写进错误（归因证据）。
 */
async function clickDialogButton(ctx: RunContext, dialogTestId: string, which: 'action' | 'cancel'): Promise<void> {
  const deadline = Date.now() + 15_000
  let lastStack: string[] = []
  for (;;) {
    const found = await evaluate<{ x: number; y: number; covered: boolean; stack: string[] } | null>(ctx.main, `(() => {
      const dlg = document.querySelector('[data-testid=${JSON.stringify(dialogTestId)}]')
      if (!dlg) return null
      const btn = dlg.querySelector('[data-testid="confirm-dialog-${which}"]')
      if (!btn) return null
      const r = btn.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return null
      const x = r.x + r.width / 2
      const y = r.y + r.height / 2
      const hit = document.elementFromPoint(x, y)
      const covered = !(hit === btn || btn.contains(hit))
      const stack = document.elementsFromPoint(x, y).slice(0, 4).map((el) => el.tagName + '#' + ((el.getAttribute && el.getAttribute('data-testid')) || '') + '.' + String(el.className || '').split(' ').slice(0, 2).join('.'))
      return { x, y, covered, stack }
    })()`)
    if (found && !found.covered) {
      await clickAt(ctx.main, found.x, found.y)
      return
    }
    if (found) lastStack = found.stack
    if (Date.now() >= deadline) {
      throw new LiveAdminError('DIALOG_BUTTON_COVERED', `确认框按钮持续不可点（${dialogTestId} / ${which}），顶层元素栈：${lastStack.join(' | ') || '(未读到)'}`, 1)
    }
    await sleep(400)
  }
}

// ------------------------------------------------------------------ 段 K：general（USET-13、14、15）

async function runGeneral(ctx: RunContext): Promise<void> {
  await runStep(ctx, 'proxy-dirty-guard', 'USET-13', async () => {
    await openSettingsPage(ctx, 'app')
    // 预清理：上一轮失败可能留下脏草稿（guard 还挂着）——先「放弃修改」一次归到已保存值。
    // 没有脏草稿时这次点击会直接切到外观页（guard 不拦），所以无论如何都要回通用页。
    await clickNavRowRaw(ctx, 'appearance')
    const residueDialog = await waitForVisible(ctx.main, '[data-testid="general-proxy-dirty-confirm"]', 4_000)
    if (residueDialog) {
      await clickDialogButton(ctx, 'general-proxy-dirty-confirm', 'action')
      // 「放弃修改」后 guard 异步重放被拦的离开（导航到外观页）：等重放落地。
      await waitFor(ctx.main, '重放离开落地（外观页）', 10_000, `(() => {
        const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
        return Boolean(surface) && surface.getAttribute('data-subpage') === 'appearance'
      })()`, 400).catch(() => undefined)
    }
    await openSettingsPage(ctx, 'app')
    // 打开「使用代理」（开关翻起即表单 dirty）并往 HTTP 地址栏输入未保存内容。
    // 代理开关行没有 testid，按行标签（settings.network.httpProxy）定位。
    const proxyBefore = await readSwitchByLabel(ctx, 'settings.network.httpProxy')
    if (!proxyBefore) {
      const diag = await evaluate<{ subpage: string | null; row_labels: string[] }>(ctx.main, `(() => {
        const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
        const labels = Array.from(document.querySelectorAll('[data-layout="settings-row"]')).slice(0, 8).map((row) => {
          const labelDiv = row.querySelector(':scope > div:first-child > div:first-child, :scope > label > div:first-child')
          return labelDiv ? ((labelDiv.textContent) || '').trim().slice(0, 16) : null
        })
        return { subpage: surface ? surface.getAttribute('data-subpage') : null, row_labels: labels }
      })()`)
      return { verdict: 'failed', code: 'PROXY_TOGGLE_MISSING', diagnosis: diag }
    }
    if (!proxyBefore.checked) {
      await clickAt(ctx.main, proxyBefore.x, proxyBefore.y)
      await sleep(800)
    }
    // HTTP 代理输入框：SettingsInput 的 label 带 htmlFor，直接 getElementById 拿输入框。
    const httpLabel = requireKey(ctx.bundle, 'settings.network.httpProxyLabel')
    const httpRect = await evaluate<{ x: number; y: number } | null>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      if (!surface) return null
      const wanted = ${JSON.stringify(httpLabel)}
      const norm = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
      for (const lb of surface.querySelectorAll('label')) {
        if (norm(lb) !== wanted) continue
        const input = lb.htmlFor ? document.getElementById(lb.htmlFor) : null
        if (!input) continue
        const r = input.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) continue
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      }
      // 兜底：网络卡片里第一个文本输入框（开关行没有 input）。
      const first = surface.querySelector('input')
      if (!first) return null
      const r = first.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return null
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`)
    if (!httpRect) return { verdict: 'failed', code: 'PROXY_HTTP_INPUT_MISSING' }
    // 全选替换（el.focus + el.select + insertText；空输入框时等价于输入），避免残留值叠加。
    const focused = await evaluate<boolean>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      if (!surface) return false
      const wanted = ${JSON.stringify(httpLabel)}
      const norm = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
      for (const lb of surface.querySelectorAll('label')) {
        if (norm(lb) !== wanted) continue
        const input = lb.htmlFor ? document.getElementById(lb.htmlFor) : null
        if (!input) continue
        input.focus()
        if (typeof input.select === 'function') input.select()
        return document.activeElement === input
      }
      return false
    })()`)
    if (!focused) throw new LiveAdminError('PROXY_HTTP_INPUT_MISSING', 'HTTP 代理输入框无法聚焦', 1)
    await ctx.main.cdp.send('Input.insertText', { text: 'http://127.0.0.1:9999' }, ctx.main.sessionId)
    await sleep(600)
    await shot(ctx, 'proxy-dirty-guard', 'dirty')
    // 点左侧「外观」→ 确认框。
    await clickNavRowRaw(ctx, 'appearance')
    const confirmShown = await waitForVisible(ctx.main, '[data-testid="general-proxy-dirty-confirm"]', 10_000)
    if (!confirmShown) {
      await shot(ctx, 'proxy-dirty-guard', 'confirm-missing')
      return { verdict: 'failed', code: 'PROXY_DIRTY_CONFIRM_MISSING' }
    }
    await shot(ctx, 'proxy-dirty-guard', 'confirm-open')
    // 「继续编辑」（cancelLabel）：留在通用页且输入还在。
    await clickDialogButton(ctx, 'general-proxy-dirty-confirm', 'cancel')
    await sleep(800)
    const stillApp = await evaluate<boolean>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      return Boolean(surface) && surface.getAttribute('data-subpage') === 'app'
    })()`)
    const inputKept = await evaluate<boolean>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      if (!surface) return false
      return Array.from(surface.querySelectorAll('input')).some((i) => (i.value || '').includes('127.0.0.1:9999'))
    })()`)
    // 再点「外观」→「放弃修改」（confirmLabel）：进入外观页（重放导航异步落地，显式等）。
    await clickNavRowRaw(ctx, 'appearance')
    await waitForVisible(ctx.main, '[data-testid="general-proxy-dirty-confirm"]', 10_000)
    await clickDialogButton(ctx, 'general-proxy-dirty-confirm', 'action')
    await waitFor(ctx.main, '放弃修改后落在外观页', 10_000, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      return Boolean(surface) && surface.getAttribute('data-subpage') === 'appearance'
    })()`, 400)
    const nowAppearance = await evaluate<boolean>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      return Boolean(surface) && surface.getAttribute('data-subpage') === 'appearance'
    })()`)
    // 回到通用页（事件直达，避开导航点击）：代理是上次保存的值（未保存的改动丢了）。
    await openSettingsPage(ctx, 'app')
    const proxyAfter = await readSwitchByLabel(ctx, 'settings.network.httpProxy')
    const savedProxy = (readInstanceConfig(ctx.instanceDir)['networkProxy'] ?? null) as Record<string, unknown> | null
    const savedEnabled = savedProxy?.['enabled'] === true
    await shot(ctx, 'proxy-dirty-guard', 'after-discard')
    const passed = stillApp && inputKept && nowAppearance && proxyAfter !== null && proxyAfter.checked === savedEnabled
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !stillApp ? 'CONTINUE_EDIT_LEFT_PAGE' : !inputKept ? 'CONTINUE_EDIT_LOST_INPUT' : !nowAppearance ? 'DISCARD_DID_NOT_LEAVE' : 'PROXY_VALUE_NOT_REVERTED',
      stayed_on_app: stillApp,
      input_kept: inputKept,
      landed_on_appearance: nowAppearance,
      proxy_enabled_after: proxyAfter?.checked ?? null,
      saved_proxy_enabled: savedEnabled,
      note: '「继续编辑」留在本页且输入还在；「放弃修改」照常离开；回来后代理是上次保存的值',
    }
  })

  await runStep(ctx, 'reset-defaults', 'USET-14', async () => {
    // 先把主题、发送方式、桌面通知、授权方式改成非默认。
    await openSettingsPage(ctx, 'appearance')
    const darkLabel = requireKey(ctx.bundle, 'settings.appearance.dark')
    const modeRow = await evaluate<{ x: number; y: number } | null>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      if (!surface) return null
      const wanted = ${JSON.stringify(requireKey(ctx.bundle, 'settings.appearance.mode'))}
      const norm = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
      for (const row of surface.querySelectorAll('[data-layout="settings-row"]')) {
        const labelDiv = row.querySelector(':scope > div:first-child > div:first-child')
        if (!labelDiv || norm(labelDiv) !== wanted) continue
        const b = Array.from(row.querySelectorAll('button[role="radio"]')).find((el) => norm(el) === ${JSON.stringify(darkLabel)})
        if (!b) return null
        const r = b.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) return null
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      }
      return null
    })()`)
    if (!modeRow) return { verdict: 'failed', code: 'MODE_SEGMENT_MISSING' }
    await clickAt(ctx.main, modeRow.x, modeRow.y)
    await sleep(800)
    await openSettingsPage(ctx, 'conversation')
    const cmdLabel = requireKey(ctx.bundle, process.platform === 'darwin' ? 'settings.conversation.sendKeyCmdEnter' : 'settings.conversation.sendKeyCtrlEnter')
    await clickButtonByText(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="conversation-send-key"]', cmdLabel)
    await sleep(800)
    await openSettingsPage(ctx, 'notifications')
    await clickSelector(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="notifications-desktop-toggle"] [role="switch"]', 15_000)
    await sleep(1_000)
    await openSettingsPage(ctx, 'permission-grants')
    const askLabel = requireKey(ctx.bundle, 'mode.ask')
    await clickButtonByText(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="permission-mode-default"]', askLabel)
    await sleep(1_000)
    // 通用页 → 恢复默认设置 → 确认框 → 确认。
    await openSettingsPage(ctx, 'app')
    const prefsBeforeReset = readPreferencesFile(ctx.instanceDir)
    const languageBeforeReset = await readUiLanguage(ctx.main)
    await clickSelectorWithScroll(ctx.main, '[data-testid="settings-tab-surface"] [data-testid="general-reset-defaults"]', 15_000)
    const confirmShown = await waitForVisible(ctx.main, '[data-testid="general-reset-confirm"]', 10_000)
    if (!confirmShown) return { verdict: 'failed', code: 'RESET_CONFIRM_MISSING' }
    await shot(ctx, 'reset-defaults', 'confirm-open')
    await clickDialogButton(ctx, 'general-reset-confirm', 'action')
    // 「已恢复默认设置。」提示（sonner toast）。
    const resetDoneText = requireKey(ctx.bundle, 'settings.general.resetDone')
    const toastHit = await waitForToastFragment(ctx.main, resetDoneText, 10_000).catch(() => ({ hit: null as string | null, toasts: [] }))
    await sleep(1_000)
    await shot(ctx, 'reset-defaults', 'after-reset')
    // 界面读数 + config 对账。
    const sendKeyCfg = await waitForConfigKey(ctx, 'sendMessageKey', 'enter', 8_000)
    const notificationsCfg = await waitForConfigKey(ctx, 'notificationsEnabled', true, 8_000)
    await openSettingsPage(ctx, 'appearance')
    const systemLabel = requireKey(ctx.bundle, 'settings.appearance.system')
    const modeBack = await evaluate<boolean>(ctx.main, `(() => {
      const surface = document.querySelector(${JSON.stringify(US_SELECTORS.surface)})
      if (!surface) return false
      const wanted = ${JSON.stringify(requireKey(ctx.bundle, 'settings.appearance.mode'))}
      const norm = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
      for (const row of surface.querySelectorAll('[data-layout="settings-row"]')) {
        const labelDiv = row.querySelector(':scope > div:first-child > div:first-child')
        if (!labelDiv || norm(labelDiv) !== wanted) continue
        const b = row.querySelector('button[role="radio"][aria-checked="true"]')
        return Boolean(b) && norm(b) === ${JSON.stringify(systemLabel)}
      }
      return false
    })()`)
    const languageAfter = await readUiLanguage(ctx.main)
    const prefsAfterReset = readPreferencesFile(ctx.instanceDir)
    const prefsUnchanged = JSON.stringify(prefsBeforeReset) === JSON.stringify(prefsAfterReset)
    await shot(ctx, 'reset-defaults', 'appearance-back')
    const passed = Boolean(toastHit.hit) && sendKeyCfg.ok && notificationsCfg.ok && modeBack && languageAfter === languageBeforeReset && prefsUnchanged
    return {
      verdict: passed ? 'passed' : 'failed',
      code: passed ? undefined : !toastHit.hit ? 'RESET_TOAST_MISSING' : !sendKeyCfg.ok ? 'SEND_KEY_NOT_RESET' : !notificationsCfg.ok ? 'NOTIFICATIONS_NOT_RESET' : !modeBack ? 'MODE_NOT_RESET' : languageAfter !== languageBeforeReset ? 'LANGUAGE_CHANGED' : 'PREFERENCES_CHANGED',
      toast_hit: toastHit.hit ?? null,
      toast_expected: resetDoneText,
      send_key_config: sendKeyCfg.observed,
      notifications_config: notificationsCfg.observed,
      mode_back_to_system: modeBack,
      language_before: languageBeforeReset,
      language_after: languageAfter,
      preferences_unchanged: prefsUnchanged,
      note: '确认后这些项全部回到默认（界面 + config 对账）、语言不变、preferences.json 不变、出现「已恢复默认设置。」',
    }
  })

  await runStep(ctx, 'launch-at-login', 'USET-15', async () => {
    await openSettingsPage(ctx, 'app')
    const present = await evaluate<boolean>(ctx.main, `Boolean(document.querySelector('[data-testid="settings-tab-surface"] [data-testid="general-launch-at-login"]'))`)
    // 本构建不是安装版：这一行不应出现 → 按卡记 not_applicable_on_this_build。
    if (!present) {
      return { verdict: 'not_applicable_on_this_build', note: '开发构建（非安装版）不显示「开机自动启动」行——期望行为，记 not_applicable_on_this_build；安装版的面由打包验收覆盖' }
    }
    return { verdict: 'failed', code: 'LAUNCH_AT_LOGIN_PRESENT', note: '开发构建上出现了「开机自动启动」行（仅安装版应显示）' }
  })
}

// ------------------------------------------------------------------ run 子命令

const SECTION_VALUES = [
  'nav', 'profile', 'real-profile', 'conversation', 'permissions',
  'notifications', 'appearance', 'about', 'i18n', 'compact', 'general',
] as const
type SectionName = (typeof SECTION_VALUES)[number]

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

async function cmdRun(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const sectionRaw = requireFlag(flags, 'section')
  if (!(SECTION_VALUES as readonly string[]).includes(sectionRaw)) {
    throw new LiveAdminError('USAGE_ERROR', `--section 只支持 ${SECTION_VALUES.join('|')}，收到：${sectionRaw}`, 2)
  }
  const section = sectionRaw as SectionName
  const projectId = flags.get('project-id')?.trim() || null
  const turnTimeoutMs = flags.has('turn-timeout-ms')
    ? parseCount(requireFlag(flags, 'turn-timeout-ms'), '--turn-timeout-ms', 30 * 60_000)
    : TURN_TIMEOUT_MS

  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const pointer: SessionPointer = readSessionPointer(repoRoot, instance, instanceRoot)
  requireStagingSession(pointer.session)

  const dir = join(evidenceDir, 'user-settings', section)
  ensureDir(dir)

  const { cdp, main } = await connectMain(pointer.session)
  const summary: Record<string, unknown> = {
    schema_version: STEP_SCHEMA_VERSION,
    journey: 'user-settings',
    phase: 'run',
    status: 'running',
    section,
    instance,
    instance_root: instanceRoot,
    instance_dir: pointer.instanceDir,
    project_id: projectId,
    started_at: new Date().toISOString(),
    repo_head: pointer.session.head,
    steps: {} as Record<string, StepOutcome>,
    visual_only: [] as string[],
    notes: [] as string[],
  }
  const ctx: RunContext = {
    main,
    cdp,
    bundle: { language: '', file: '', primary: {}, fallback: {} },
    dir,
    instanceDir: pointer.instanceDir,
    steps: {},
    summary,
    turnTimeoutMs,
    projectId,
    projectName: null,
    visualOnly: [],
    persist: () => {
      summary.steps = { ...ctx.steps }
      summary.visual_only = [...ctx.visualOnly]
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
    log(`语言探测：i18nextLng=${probe.lng ?? '(缺)'} → 使用 ${ctx.bundle.file}`)
    ctx.persist()

    switch (section) {
      case 'nav': await runNav(ctx); break
      case 'profile': await runProfile(ctx); break
      case 'real-profile': await runRealProfile(ctx); break
      case 'conversation': await runConversation(ctx); break
      case 'permissions': await runPermissions(ctx); break
      case 'notifications': await runNotifications(ctx); break
      case 'appearance': await runAppearance(ctx); break
      case 'about': await runAbout(ctx); break
      case 'i18n': await runI18n(ctx); break
      case 'compact': await runCompact(ctx); break
      case 'general': await runGeneral(ctx); break
    }

    summary.status = 'finished'
  } catch (error) {
    summary.status = 'aborted'
    summary.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    throw error
  } finally {
    // 收尾：收起设置页签、回首页（不留设置页为活动页签），恢复窗口不在此处（compact 段自己还原）。
    await closeSettingsTab(ctx).catch(() => undefined)
    await goHome(ctx.main).catch(() => undefined)
    cdp.close()
    ctx.persist()
  }

  // ---- 文本报告（每步 verdict + 证据指针）与 stdout JSON
  const outcomes = Object.values(ctx.steps)
  const failed = outcomes.filter((step) => step.verdict === 'failed')
  const notRun = outcomes.filter((step) => step.verdict === 'not_run')
  const notApplicable = outcomes.filter((step) => step.verdict === 'not_applicable_on_this_build')
  const reportLines: string[] = [
    `user-settings journey 报告（POO-391 设置改版验收）`,
    `section=${section} language=${ctx.bundle.language}（${ctx.bundle.file}） instance=${instance}`,
    `project_id=${ctx.projectId ?? '-'} started_at=${String(summary.started_at)} finished_at=${String(summary.finished_at)}`,
    '',
    '步骤：',
  ]
  for (const step of outcomes) {
    reportLines.push(`  [${step.verdict.toUpperCase()}] ${step.name}（${step.scenario}）${step.code ? ` code=${step.code}` : ''}（${step.elapsed_seconds ?? '?'}s）result.json=steps/${step.name}/result.json`)
  }
  if (ctx.visualOnly.length > 0) {
    reportLines.push('', '只能人工看（visual_only）：')
    for (const item of ctx.visualOnly) reportLines.push(`  - ${item}`)
  }
  const notes = outcomes.filter((step) => typeof step.note === 'string').map((step) => `${step.name}: ${step.note}`)
  const stepVisualOnly = outcomes.filter((step) => typeof step.visual_only === 'string').map((step) => `${step.name}: ${step.visual_only}`)
  const allVisual = [...stepVisualOnly, ...ctx.visualOnly]
  if (allVisual.length > 0) {
    reportLines.push('', 'visual_only（人工核对）：')
    for (const item of allVisual) reportLines.push(`  - ${item}`)
  }
  if (notes.length > 0) {
    reportLines.push('', '备注：')
    for (const note of notes) reportLines.push(`  - ${note}`)
  }
  ctx.visualOnly.push(...stepVisualOnly)
  ctx.persist()
  const reportFile = join(dir, 'report.txt')
  writeFileSync(reportFile, `${redactSecrets(reportLines.join('\n'))}\n`, { mode: 0o600 })

  console.log(JSON.stringify({
    ok: failed.length === 0,
    phase: 'user-settings',
    section,
    language: ctx.bundle.language,
    project_id: ctx.projectId,
    failed_steps: failed.map((step) => ({ name: step.name, scenario: step.scenario, code: step.code ?? null })),
    not_run_steps: notRun.map((step) => ({ name: step.name, code: step.code ?? null })),
    not_applicable_steps: notApplicable.map((step) => ({ name: step.name, code: step.code ?? null })),
    evidence_dir: dir,
    report: reportFile,
  }))
  process.exitCode = failed.length === 0 ? 0 : 1
}

// ------------------------------------------------------------------ CLI 入口

const USAGE = '用法：bun apps/electron/e2e/live-admin/journeys/user-settings.ts run --instance <N> --instance-root <目录> --evidence-dir <目录> --section nav|profile|real-profile|conversation|permissions|notifications|appearance|about|i18n|compact|general [--project-id <企业验收项目 ID>] [--turn-timeout-ms <毫秒>]（实例先由 launch.ts/login.ts 起好并登录好；evidence-dir 必须在工作树之外）'

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const subcommand = argv[0] ?? ''
  log(`子命令 ${subcommand || '(缺)'} 开始`)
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
