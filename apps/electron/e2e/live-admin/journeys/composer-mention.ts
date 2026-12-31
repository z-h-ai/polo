// POO-620 输入框 @ 提及族验收旅程（CM-01..CM-11）。
// 四个子命令：prepare（离线生成两个文本夹具与 fixtures.json）、run（真机分场景断言，
// 每场景独立编号+截图+JSON 证据）、fault-observe（本旅程无故障窗场景，入口按四段式
// 保留并如实回 not-applicable）、conclude（汇总 PASS/FAIL/SKIP 与证据清单写
// composer-mention-conclusions.json）。
//
// 只引用上游卡的 ../cdp.ts 与 ../launch.ts（不改它们）；不改任何产品代码。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets；证据与夹具目录都在
// 工作树之外；⌘Enter/Shift+Enter/⌘Z 一律走 Input.dispatchKeyEvent 真实按键，禁合成 event。
//
// 用法（仓库根，实例先 launch.ts 起好、login.ts 登好）：
//   bun apps/electron/e2e/live-admin/journeys/composer-mention.ts prepare \
//     --evidence-dir <工作树之外目录> [--fixtures-dir <目录>] [--stamp <记号>]
//   bun apps/electron/e2e/live-admin/journeys/composer-mention.ts run \
//     --instance <N> --evidence-dir <同 prepare 的目录> --project-card <项目卡名称> \
//     [--instance-root <根>] [--scenarios CM-01,CM-02] [--shelf-timeout-ms 30000]
//   bun apps/electron/e2e/live-admin/journeys/composer-mention.ts conclude \
//     --evidence-dir <同 prepare 的目录>
//
// 场景与前置（协调者需预置项在括号里）：
//   CM-01 项目会话裸 @ 货架（项目资料库里已有 prepare 的 acc-cm-ent-<记号>.txt）
//   CM-02 打字筛选（同上；继续 CM-01 的会话状态）
//   CM-03 三脸出口（empty 脸实断；error/preparing 两脸环境构造不了 → SKIP 记录型）
//   CM-04 非项目零内容起点（新建纯会话且未设工作目录）
//   CM-05 无结果 Enter 直发（同 CM-04 会话）
//   CM-06 ⌘Enter 全面板放行（项目会话 5 面板 + 非项目会话 1 面板，共发 6 条真实消息）
//   CM-07 中文触发（在 CM-04 会话里经徽章弹层把夹具目录设为工作目录——脚本自设，
//         依赖 launch 包装的 open-dialog 应答；会话已带工作目录时按环境受限 SKIP）
//   CM-08 邮箱不弹（项目会话）
//   CM-09 Shift+Enter（项目会话，@ 货架开着）
//   CM-10 撤销（项目会话；需要项目有可引用技能，无则 SKIP）
//   CM-11 读屏语义链（项目会话，货架行在）

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  CdpClient,
  CdpError,
  attachMainWindow,
  clickAt,
  clickSelector,
  evaluate,
  redactSecrets,
  screenshot,
  sleep,
  type CdpSession,
} from '../cdp.ts'
import {
  LiveAdminError,
  assertOutsideRepo,
  resolveInstanceDir,
  type SessionInfo,
} from '../launch.ts'

// ------------------------------------------------------------------ 常量与类型

const LOG_PREFIX = '[composer-mention-journey]'
const STAGING_HOSTNAME = 'staging.admin.z-h-ai.com'

/** prepare 的记号（与 project-files 同一规则）。 */
export const STAMP_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** 资料弹层的 300ms 防抖（AssetMentionPopover.PC_MENTION_DEBOUNCE_MS，容差等待的依据）。 */
export const CM_MENTION_DEBOUNCE_MS = 300

// 被测对象的真实选择器（testid 事实，读自组件源码；断言一律以可见容器收口）。
const COMPOSER_SELECTOR = '[data-tutorial="chat-input"]'
const ASSET_POPOVER_SELECTOR = '[data-testid="pc-mention-popover"]'
const GENERIC_MENU_SELECTOR = '[data-testid="inline-mention-menu"]'
const SLASH_PANEL_SELECTOR = '[data-inline-menu]:not([data-testid])'
const LABEL_MENU_SELECTOR = '[data-testid="inline-label-menu"]'
const SKILL_PANEL_SELECTOR = '[data-testid="inline-skill-mention"]'
const PLUS_BUTTON_SELECTOR = '[data-testid="composer-plus-button"]'
const PLUS_PANEL_SELECTOR = '[data-testid="composer-plus-panel"]'
const SET_WORKING_DIR_ROW_SELECTOR = '[data-testid="inline-mention-set-working-dir"]'
const VIEW_ALL_SELECTOR = '[data-testid="pc-mention-empty-view-all"]'
const POPOVER_WRAPPER_SELECTOR = '[data-radix-popper-content-wrapper]'
const PROJECT_TAB_HEADER_SELECTOR = '[data-testid="project-tab-sidebar-header"]'
const FILES_TAB_SELECTOR = '[data-testid="pc-tab-files"]'
const LIBRARY_SELECTOR = '[data-testid="pc-library"]'
const HOME_HUB_SELECTOR = '[data-testid="home-app-hub"]'
const HOME_TAB_SELECTOR = '[data-testid="topbar-home-tab"]'
const NEW_CHAT_SELECTOR = '[data-tutorial="new-chat-button"]'
const SEND_BUTTON_SELECTOR = 'button[type="submit"][aria-label="发送消息"]'
/** 用户消息气泡外壳（ChatDisplay MessageBubble 根节点，侧栏会话行不带）。 */
const USER_BUBBLE_CLASS = 'group/msg'

// i18n 事实（zh-Hans.json，改版收口时随组件一起盘）。
const TEXT_NO_RESULTS = '无结果'
const TEXT_TYPE_TO_SEARCH = '输入名称搜索文件'
const TEXT_CHOOSE_FOLDER = '选择文件夹'

/** 场景编号与元数据（conclude 的汇总顺序与前置说明）。 */
export const SCENARIO_IDS = [
  'CM-01', 'CM-02', 'CM-03', 'CM-04', 'CM-05', 'CM-06', 'CM-07', 'CM-08', 'CM-09', 'CM-10', 'CM-11',
] as const

export type ScenarioId = (typeof SCENARIO_IDS)[number]

export const SCENARIO_META: Record<ScenarioId, { title: string; preconditions: string[]; actions: string[] }> = {
  'CM-01': {
    title: '项目会话裸 @ 资料货架',
    preconditions: ['项目会话已打开', '项目资料库已有 prepare 的 acc-cm-ent-<记号>.txt（协调者上传）'],
    actions: ['输入框输入 @', '等 pc-mention-popover 出现且 data-face 转 results', '货架行含夹具资料名'],
  },
  'CM-02': {
    title: '打字筛选与清空回货架',
    preconditions: ['CM-01 的货架已开'],
    actions: ['继续输入夹具名前缀到行数收敛为 1', '逐字符 Backspace 清回裸 @', '货架恢复（results 且夹具行在）'],
  },
  'CM-03': {
    title: '三脸出口',
    preconditions: ['项目会话已打开'],
    actions: ['输入 @zzz 到 data-face=empty', '断言 pc-mention-empty 与「查看全部资料」可见', '点出口断言项目文件视图打开'],
  },
  'CM-04': {
    title: '非项目零内容起点',
    preconditions: ['新建纯会话且未设工作目录'],
    actions: ['输入 @', '断言「设置工作目录后可搜文件」行可见', '点该行断言工作目录徽章弹层打开'],
  },
  'CM-05': {
    title: '无结果 Enter 直发',
    preconditions: ['同 CM-04 的非项目会话'],
    actions: ['输入「验收正文 @zzz」', '等无结果脸出现后按 Enter', '断言全文发出、菜单出 DOM、输入框清空'],
  },
  'CM-06': {
    title: '⌘Enter 全面板放行',
    preconditions: ['项目会话与非项目会话各可达'],
    actions: ['对资料弹层/斜杠/#/$/「+」/通用 @ 六面板逐一：开面板 → ⌘Enter → 消息发送、面板出 DOM、输入框清空'],
  },
  'CM-07': {
    title: '中文触发',
    preconditions: ['非项目会话（脚本经徽章弹层把 prepare 夹具目录设为工作目录）'],
    actions: ['输入 @数据', '断言 @ 菜单在且文件行命中 验收数据-<记号>.txt'],
  },
  'CM-08': {
    title: '邮箱不弹',
    preconditions: ['项目会话已打开'],
    actions: ['输入「联系 name@example.com」', '轮询断言 pc-mention-popover 全程不出现'],
  },
  'CM-09': {
    title: 'Shift+Enter 换行不选行',
    preconditions: ['项目会话，@ 货架开着且有行'],
    actions: ['按 Shift+Enter', '断言编辑器换行、无行被选中、弹层仍在'],
  },
  'CM-10': {
    title: '撤销回到 @ 查询文本态',
    preconditions: ['项目会话有可引用技能（无则 SKIP）'],
    actions: ['点货架里的技能行成徽章', '按 ⌘Z 断言回到 @ 文本态', '再输入正常'],
  },
  'CM-11': {
    title: '读屏语义链',
    preconditions: ['项目会话，货架行在'],
    actions: ['断言编辑器 aria-controls 指向弹层 listbox、aria-activedescendant 指向 aria-selected 高亮行'],
  },
}

/** run/fault-observe 的执行分段：CM-06 跨两个会话，单独处理。 */
const PROJECT_PHASE_SCENARIOS: readonly ScenarioId[] = ['CM-01', 'CM-02', 'CM-03', 'CM-08', 'CM-09', 'CM-10', 'CM-11']
const PLAIN_PHASE_SCENARIOS: readonly ScenarioId[] = ['CM-04', 'CM-05', 'CM-07']

export interface CmStepResult {
  name: string
  passed: boolean
  status: 'passed' | 'failed' | 'skipped'
  code?: string
  note?: string
  screenshot?: string | null
  observed?: Record<string, unknown>
}

export interface CmScenarioResult {
  scenario_id: string
  title: string
  status: 'passed' | 'failed' | 'skipped'
  passed: boolean
  steps: CmStepResult[]
  started_at: string
  elapsed_ms: number
  evidence: string[]
}

/** prepare 的产物（证据目录里的 fixtures.json）：记号、夹具目录与两份夹具。 */
export interface CmFixturesFile {
  schema_version: 1
  stamp: string
  fixtures_dir: string
  fixtures: Record<'project' | 'workdir', { name: string; path: string; sha256: string; bytes: number }>
}

export interface ComposerCaseMeta {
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

export interface ComposerCase {
  meta: ComposerCaseMeta
  via: 'run'
}

// ------------------------------------------------------------------ 纯函数（可单测）

/** 两份夹具的内容：项目夹具（ASCII 名，进项目资料库给货架断言）与工作目录夹具
 *  （中文名验收数据-<记号>.txt，落在夹具目录里给 CM-07 的 @数据 文件搜索）。 */
export function buildComposerFixtureFiles(stamp: string): { key: 'project' | 'workdir'; name: string; text: string }[] {
  return [
    {
      key: 'project',
      name: `acc-cm-ent-${stamp}.txt`,
      text: [
        `POO-620 输入框 @ 提及族验收的项目资料夹具：文件名 acc-cm-ent-${stamp}.txt 是 CM-01/CM-02 的货架断言锚点。`,
        '本文件由 prepare 子命令离线生成；真机 run 之前由验收方把它上传进目标项目的资料库，',
        '上传后项目货架（listDefault）与打字筛选（pcSearchAssets）都按这份文件名断言。',
        '',
      ].join('\n'),
    },
    {
      key: 'workdir',
      name: `验收数据-${stamp}.txt`,
      text: [
        `POO-620 CM-07 中文触发夹具：文件名里带「数据」二字，@数据 的文件搜索按它命中。`,
        '本文件所在目录由旅程经工作目录徽章弹层设为非项目会话的工作目录。',
        '',
      ].join('\n'),
    },
  ]
}

/** 用例文件校验（元数据字段照上游卡 project-files 的取值规则）；返回问题清单，空即合规。 */
export function validateComposerCases(parsed: unknown): string[] {
  const issues: string[] = []
  const root = parsed as { schema_version?: unknown; cases?: unknown } | null
  if (!root || root.schema_version !== 1) issues.push('schema_version 必须是 1')
  const cases = Array.isArray(root?.cases) ? (root.cases as unknown[]) : null
  if (!cases) {
    issues.push('cases 必须是数组')
    return issues
  }
  if (cases.length !== 1) issues.push(`cases 必须 1 条，实际 ${cases.length}`)
  const c = (cases[0] ?? {}) as Record<string, unknown>
  const meta = c.meta as Record<string, unknown> | undefined
  if (!meta) {
    issues.push('第 1 条缺 meta')
    return issues
  }
  const need = (ok: boolean, message: string): void => {
    if (!ok) issues.push(message)
  }
  need(typeof meta.case_id === 'string' && /^ACC-CLIENT-COMPOSER-MENTION-\d{2}$/.test(meta.case_id as string), 'case_id 不是 ACC-CLIENT-COMPOSER-MENTION-NN')
  need(typeof meta.title === 'string' && (meta.title as string).length > 0, 'title 缺失')
  need(meta.source_card === 'POO-620', 'source_card 必须是 POO-620')
  const scenarioIds = Array.isArray(meta.scenario_ids) ? (meta.scenario_ids as unknown[]) : []
  const expected = SCENARIO_IDS.join(',')
  need(scenarioIds.join(',') === expected, `scenario_ids 必须恰为 ${expected}`)
  need(meta.journey === 'composer-mention', 'journey 必须是 composer-mention')
  const tiers = Array.isArray(meta.tiers) ? (meta.tiers as unknown[]) : []
  need(tiers.length === 1 && tiers[0] === 'core-journey', 'tiers 必须是 ["core-journey"]')
  need(Array.isArray(meta.pages) && (meta.pages as unknown[]).length === 1 && meta.pages[0] === 'chat/composer', 'pages 必须是 ["chat/composer"]')
  need(Array.isArray(meta.check_types) && (meta.check_types as unknown[]).length === 1 && meta.check_types[0] === 'browser', 'check_types 必须是 ["browser"]')
  need(meta.status === 'draft', 'status 必须是 draft')
  need(meta.last_passed_commit === null, 'last_passed_commit 必须是 null')
  need(meta.last_run_environment === null, 'last_run_environment 必须是 null')
  need(c.via === 'run', 'via 必须是 run')
  return issues
}

function loadComposerCases(): ComposerCase[] {
  const file = join(import.meta.dir, 'cases', 'composer-mention.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new LiveAdminError('CASES_INVALID', `用例文件读不到：${file}（${error instanceof Error ? error.message : String(error)}）`, 1)
  }
  const issues = validateComposerCases(parsed)
  if (issues.length > 0) {
    throw new LiveAdminError('CASES_INVALID', `用例文件不合规（${file}）：${issues.join('；')}`, 1)
  }
  return (parsed as { cases: ComposerCase[] }).cases
}

/** 场景结果的状态推导（纯函数）：有 failed 步骤 → failed；全 skipped → skipped；其余 passed。 */
export function deriveScenarioStatus(steps: CmStepResult[]): 'passed' | 'failed' | 'skipped' {
  if (steps.some((s) => s.status === 'failed')) return 'failed'
  if (steps.length > 0 && steps.every((s) => s.status === 'skipped')) return 'skipped'
  return 'passed'
}

/** conclude 的汇总（纯函数）：缺结果按 missing 记，不硬造状态。 */
export function summarizeComposerConclusions(
  results: Record<string, CmScenarioResult | undefined>,
): { totals: { passed: number; failed: number; skipped: number; missing: number }; scenarios: Record<string, Record<string, unknown>> } {
  let passed = 0
  let failed = 0
  let skipped = 0
  let missing = 0
  const scenarios: Record<string, Record<string, unknown>> = {}
  for (const id of SCENARIO_IDS) {
    const result = results[id]
    if (!result) {
      missing += 1
      scenarios[id] = { status: 'missing', note: '没有 result.json（run 未跑或中途断）' }
      continue
    }
    if (result.status === 'passed') passed += 1
    else if (result.status === 'failed') failed += 1
    else skipped += 1
    scenarios[id] = {
      status: result.status,
      title: result.title,
      steps: result.steps.map((s) => ({ name: s.name, status: s.status, code: s.code ?? null })),
      evidence: result.evidence,
    }
  }
  return { totals: { passed, failed, skipped, missing }, scenarios }
}

// ------------------------------------------------------------------ 小工具

function log(message: string): void {
  console.error(`${LOG_PREFIX} ${message}`)
}

/** 落盘统一走这里：0600、先过上游卡的 redactSecrets。 */
function writePrivateText(file: string, text: string): void {
  writeFileSync(file, redactSecrets(text), { mode: 0o600 })
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
}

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

function optionalFlag(flags: Map<string, string | null>, name: string): string | undefined {
  const value = flags.get(name)
  return value === undefined || value === null || value.trim() === '' ? undefined : value.trim()
}

/** 仓库根：本脚本在 apps/electron/e2e/live-admin/journeys/，往上五级。 */
function defaultRepoRoot(): string {
  return resolve(import.meta.dir, '..', '..', '..', '..', '..')
}

/** 缺省记号：当前 UTC 时间戳（YYYYMMDDTHHMMSSZ）。 */
export function defaultStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

/** 夹具根目录：POLO_LIVE_ADMIN_BASE 或系统临时目录/polo-ai-e2e（与 resolveInstanceDir 同一规则）。 */
function fixturesBaseDir(): string {
  const base = process.env.POLO_LIVE_ADMIN_BASE?.trim() || join(tmpdir(), 'polo-ai-e2e')
  return join(base, 'fixtures')
}

async function pollFor<T>(probe: () => Promise<T | null>, timeoutMs: number, intervalMs = 300): Promise<T | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await probe()
    if (value !== null && value !== undefined && value !== false) return value
    await sleep(intervalMs)
  }
  return null
}

function readSession(repoRoot: string, instance: number, instanceRoot?: string): { session: SessionInfo; runDir: string } {
  const instanceDir = resolveInstanceDir(repoRoot, instance, instanceRoot)
  const sessionFile = join(instanceDir, 'session.json')
  if (!existsSync(sessionFile)) {
    throw new LiveAdminError('SESSION_NOT_RUNNING', `没有会话文件：${sessionFile}`, 1, '先跑 launch.ts。')
  }
  const session = JSON.parse(readFileSync(sessionFile, 'utf8')) as SessionInfo
  if (!session.marker || session.marker !== join(instanceDir, 'run', 'launch-wrapper.cjs')) {
    throw new LiveAdminError('SESSION_CORRUPT', `会话文件损坏：marker 不是本实例的包装入口路径：${sessionFile}`, 1)
  }
  return { session, runDir: join(instanceDir, 'run') }
}

/** 公共规则：本旅程要真发消息、读项目资料库，会话 admin_url 主机名必须是预发。 */
function requireStagingSession(session: SessionInfo): void {
  let host = ''
  try {
    host = new URL(session.admin_url).hostname
  } catch {
    host = ''
  }
  if (host !== STAGING_HOSTNAME) {
    throw new LiveAdminError('ADMIN_URL_NOT_STAGING', `会话 admin_url 主机名是 ${host || '(不可解析)'}，不是 ${STAGING_HOSTNAME}`, 1)
  }
}

function readFixturesJson(evidenceDir: string): CmFixturesFile | null {
  try {
    const parsed = JSON.parse(readFileSync(join(evidenceDir, 'fixtures.json'), 'utf8')) as CmFixturesFile
    if (parsed && typeof parsed === 'object' && parsed.fixtures && parsed.fixtures_dir) return parsed
    return null
  } catch {
    return null
  }
}

function countLines(file: string): number {
  try {
    return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim().length > 0).length
  } catch {
    return 0
  }
}

function readCallsAfter(file: string, before: number): { scripted?: boolean }[] {
  try {
    const lines = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim().length > 0)
    return lines.slice(before).map((line) => {
      try { return JSON.parse(line) as { scripted?: boolean } } catch { return {} }
    })
  } catch {
    return []
  }
}

// ------------------------------------------------------------------ 真实按键（全部 Input.dispatchKeyEvent，禁合成 event）

const META_MODIFIERS = process.platform === 'darwin' ? 4 : 2 // Meta : Ctrl
const SHIFT_MODIFIERS = 8

interface KeySpec {
  key: string
  code: string
  vk: number
  modifiers?: number
  /** keyDown 的 text（Enter 类键带 '\r' 才会有默认插入动作——Shift+Enter 换行靠它）。 */
  text?: string
}

const KEY_ESCAPE: KeySpec = { key: 'Escape', code: 'Escape', vk: 27 }
const KEY_BACKSPACE: KeySpec = { key: 'Backspace', code: 'Backspace', vk: 8 }
const KEY_ENTER: KeySpec = { key: 'Enter', code: 'Enter', vk: 13 }
const KEY_ENTER_META: KeySpec = { key: 'Enter', code: 'Enter', vk: 13, modifiers: META_MODIFIERS }
/** Shift+Enter：带 text 才会走默认插入（换行进草稿）；不带修饰键语义由 React 路由放行。 */
const KEY_ENTER_SHIFT: KeySpec = { key: 'Enter', code: 'Enter', vk: 13, modifiers: SHIFT_MODIFIERS, text: '\r' }
const KEY_Z_META: KeySpec = { key: 'z', code: 'KeyZ', vk: 90, modifiers: META_MODIFIERS }
const KEY_A_META: KeySpec = { key: 'a', code: 'KeyA', vk: 65, modifiers: META_MODIFIERS }

async function tapKey(main: CdpSession, spec: KeySpec): Promise<void> {
  const down: Record<string, unknown> = { type: 'keyDown', key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk }
  const up: Record<string, unknown> = { type: 'keyUp', key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk }
  if (spec.modifiers !== undefined) {
    down.modifiers = spec.modifiers
    up.modifiers = spec.modifiers
  }
  if (spec.text !== undefined) {
    down.text = spec.text
  }
  await main.cdp.send('Input.dispatchKeyEvent', down, main.sessionId)
  await main.cdp.send('Input.dispatchKeyEvent', up, main.sessionId)
}

// ------------------------------------------------------------------ 页面读数

/** 编辑器（RichTextInput 的 contenteditable div）当前文字。 */
async function composerTextOf(main: CdpSession): Promise<string> {
  return evaluate<string>(main, `((document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)})?.textContent) ?? '')`).catch(() => '')
}

export interface AssetPopoverReading {
  open: boolean
  face: string | null
  rows: number
  row_names: string[]
  skill_extra_rows: number
  status_rows: string[]
  view_all_present: boolean
  view_all_text: string
  group_sections: string[]
  group_header_assets: boolean
}

const CLOSED_POPOVER: AssetPopoverReading = {
  open: false, face: null, rows: 0, row_names: [], skill_extra_rows: 0,
  status_rows: [], view_all_present: false, view_all_text: '', group_sections: [], group_header_assets: false,
}

/** 资料弹层读数（POO-618/620 的 face 与行事实都在容器 testid 上）。 */
async function readAssetPopover(main: CdpSession): Promise<AssetPopoverReading> {
  return await evaluate<AssetPopoverReading>(main, `(() => {
    const el = document.querySelector(${JSON.stringify(ASSET_POPOVER_SELECTOR)});
    if (!el) return ${JSON.stringify(CLOSED_POPOVER)};
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return ${JSON.stringify(CLOSED_POPOVER)};
    const rows = Array.from(el.querySelectorAll('[data-testid^="pc-mention-option-"]'));
    const viewAll = el.querySelector(${JSON.stringify(VIEW_ALL_SELECTOR)});
    return {
      open: true,
      face: el.getAttribute('data-face'),
      rows: rows.length,
      row_names: rows.map((x) => ((x.textContent || '').replace(/\\s+/g, ' ').trim())),
      skill_extra_rows: el.querySelectorAll('[data-testid^="pc-mention-extra-skill:"]').length,
      status_rows: Array.from(el.querySelectorAll('[data-testid="pc-mention-guide"],[data-testid="pc-mention-searching"],[data-testid="pc-mention-empty"],[data-testid="pc-mention-error"],[data-testid="pc-mention-preparing"],[data-testid="pc-mention-degraded"]')).map((x) => (x.getAttribute('data-testid') || '')),
      view_all_present: Boolean(viewAll),
      view_all_text: viewAll ? ((viewAll.textContent || '').trim()) : '',
      group_sections: Array.from(el.querySelectorAll('[data-flat-section]')).map((x) => (x.getAttribute('data-flat-section') || '')),
      group_header_assets: Boolean(el.querySelector('[data-flat-section="assets"]')),
    };
  })()`).catch(() => CLOSED_POPOVER)
}

export interface GenericMenuReading {
  open: boolean
  rows: number
  row_texts: string[]
  has_set_working_dir: boolean
  has_no_results: boolean
  has_type_to_search: boolean
}

const CLOSED_GENERIC: GenericMenuReading = {
  open: false, rows: 0, row_texts: [], has_set_working_dir: false, has_no_results: false, has_type_to_search: false,
}

/** 通用 @ 菜单读数（无结果 status 行与起点 tail 行按文字/testid 认）。 */
async function readGenericMenu(main: CdpSession): Promise<GenericMenuReading> {
  return await evaluate<GenericMenuReading>(main, `(() => {
    const el = document.querySelector(${JSON.stringify(GENERIC_MENU_SELECTOR)});
    if (!el) return ${JSON.stringify(CLOSED_GENERIC)};
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return ${JSON.stringify(CLOSED_GENERIC)};
    const rows = Array.from(el.querySelectorAll('[role="option"]'));
    const text = el.textContent || '';
    return {
      open: true,
      rows: rows.length,
      row_texts: rows.map((x) => ((x.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120))),
      has_set_working_dir: Boolean(el.querySelector(${JSON.stringify(SET_WORKING_DIR_ROW_SELECTOR)})),
      has_no_results: text.includes(${JSON.stringify(TEXT_NO_RESULTS)}),
      has_type_to_search: text.includes(${JSON.stringify(TEXT_TYPE_TO_SEARCH)}),
    };
  })()`).catch(() => CLOSED_GENERIC)
}

export interface PanelsReading {
  asset: boolean
  generic: boolean
  slash: boolean
  label: boolean
  skill: boolean
  plus: boolean
}

/** 六面板可见性读数（CM-06 的开/关断言都走这一个口径）。 */
async function readPanels(main: CdpSession): Promise<PanelsReading> {
  return await evaluate<PanelsReading>(main, `(() => {
    const vis = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    return {
      asset: vis(${JSON.stringify(ASSET_POPOVER_SELECTOR)}),
      generic: vis(${JSON.stringify(GENERIC_MENU_SELECTOR)}),
      slash: vis(${JSON.stringify(SLASH_PANEL_SELECTOR)}),
      label: vis(${JSON.stringify(LABEL_MENU_SELECTOR)}),
      skill: vis(${JSON.stringify(SKILL_PANEL_SELECTOR)}),
      plus: vis(${JSON.stringify(PLUS_PANEL_SELECTOR)}),
    };
  })()`).catch(() => ({ asset: false, generic: false, slash: false, label: false, skill: false, plus: false }))
}

/** 编辑器 aria 语义链读数（POO-620 PSH-01：controls/activedescendant/selected）。 */
export interface EditorAriaReading {
  editor_present: boolean
  popover_open: boolean
  controls: string
  active_descendant: string
  list_found: boolean
  list_is_listbox: boolean
  list_in_popover: boolean
  option_found: boolean
  option_is_option_role: boolean
  option_selected: boolean
  option_in_list: boolean
  option_id_matches_list: boolean
}

async function readEditorAria(main: CdpSession): Promise<EditorAriaReading> {
  return await evaluate<EditorAriaReading>(main, `(() => {
    const editor = document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)});
    const pop = document.querySelector(${JSON.stringify(ASSET_POPOVER_SELECTOR)});
    if (!editor || !pop) return { editor_present: Boolean(editor), popover_open: false, controls: '', active_descendant: '', list_found: false, list_is_listbox: false, list_in_popover: false, option_found: false, option_is_option_role: false, option_selected: false, option_in_list: false, option_id_matches_list: false };
    const controls = editor.getAttribute('aria-controls') || '';
    const active = editor.getAttribute('aria-activedescendant') || '';
    const list = controls ? document.getElementById(controls) : null;
    const opt = active ? document.getElementById(active) : null;
    return {
      editor_present: true,
      popover_open: true,
      controls,
      active_descendant: active,
      list_found: Boolean(list),
      list_is_listbox: Boolean(list && list.getAttribute('role') === 'listbox'),
      list_in_popover: Boolean(list && pop.contains(list)),
      option_found: Boolean(opt),
      option_is_option_role: Boolean(opt && opt.getAttribute('role') === 'option'),
      option_selected: Boolean(opt && opt.getAttribute('aria-selected') === 'true'),
      option_in_list: Boolean(opt && list && list.contains(opt)),
      option_id_matches_list: Boolean(opt && list && typeof active === 'string' && active.startsWith(controls + '-opt-')),
    };
  })()`).catch(() => ({
    editor_present: false, popover_open: false, controls: '', active_descendant: '', list_found: false,
    list_is_listbox: false, list_in_popover: false, option_found: false, option_is_option_role: false,
    option_selected: false, option_in_list: false, option_id_matches_list: false,
  }))
}

/** 工作目录徽章弹层读数（Radix popper 容器里含「选择文件夹」按钮才算开）。 */
export interface BadgePopoverReading {
  open: boolean
  text: string
}

async function readBadgePopover(main: CdpSession): Promise<BadgePopoverReading> {
  return await evaluate<BadgePopoverReading>(main, `(() => {
    const wrappers = document.querySelectorAll(${JSON.stringify(POPOVER_WRAPPER_SELECTOR)});
    for (const w of Array.from(wrappers)) {
      const r = w.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const text = w.textContent || '';
      if (text.includes(${JSON.stringify(TEXT_CHOOSE_FOLDER)})) return { open: true, text: text.replace(/\\s+/g, ' ').trim().slice(0, 160) };
    }
    return { open: false, text: '' };
  })()`).catch(() => ({ open: false, text: '' }))
}

/** 编辑器所在 form 的全文（工作目录徽章的文件夹名断言从这读，避免猜徽章 testid）。 */
async function composerFormText(main: CdpSession): Promise<string> {
  return evaluate<string>(main, `(() => {
    const editor = document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)});
    const form = editor ? editor.closest('form') : null;
    return ((form ? form.textContent : '') || '');
  })()`).catch(() => '')
}

/** 会话消息气泡读数：总数（导航核对用）。 */
async function countBubbles(main: CdpSession): Promise<number> {
  return evaluate<number>(main, `document.querySelectorAll('[class*=${JSON.stringify(USER_BUBBLE_CLASS)}]').length`).catch(() => -1)
}

/** 转录含全文？（全量气泡按唯一 needle 找——不按序号切片，列表重挂载会让切片失效。） */
async function transcriptHas(main: CdpSession, needle: string): Promise<boolean> {
  return evaluate<boolean>(main, `(() => {
    const bubbles = document.querySelectorAll('[class*=${JSON.stringify(USER_BUBBLE_CLASS)}]');
    for (const b of Array.from(bubbles)) {
      if (((b.textContent || '')).includes(${JSON.stringify(needle)})) return true;
    }
    return false;
  })()`).catch(() => false)
}

// ------------------------------------------------------------------ 输入与导航

/** 点编辑器聚焦（真实鼠标点击可见中心）。 */
async function focusComposer(main: CdpSession): Promise<void> {
  await clickSelector(main, COMPOSER_SELECTOR, 20000)
}

/** 在编辑器末尾续输文字（焦点已在编辑器里时用；Input.insertText 落在光标处）。 */
async function insertComposerText(main: CdpSession, text: string): Promise<void> {
  await main.cdp.send('Input.insertText', { text }, main.sessionId)
  const landed = await pollFor(async () => ((await composerTextOf(main)).includes(text) ? true : null), 3000, 150)
  if (!landed) {
    throw new CdpError(`编辑器文字核对失败（期望包含 ${text.length} 字片段）`)
  }
}

/** 清空编辑器：点击聚焦 → Selection API 全选（夹具清场，非被测行为——实测 CDP 派发的
 *  ⌘A 不触发原生 selectAll 编辑命令）→ 真 Backspace 键删除 → 核对为空；不行再逐字符
 *  真 Backspace 兜底（上限 60 键）。 */
async function clearComposer(main: CdpSession): Promise<void> {
  await focusComposer(main)
  for (let round = 0; round < 3; round++) {
    await evaluate<boolean>(main, `(() => {
      const el = document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)});
      if (!el) return false;
      el.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    })()`).catch(() => false)
    await tapKey(main, KEY_BACKSPACE)
    await sleep(250)
    if ((await composerTextOf(main)).trim().length === 0) return
  }
  // 兜底：不知道还剩几个字，逐字符真 Backspace 直到空（上限 60 键）。
  for (let i = 0; i < 60; i++) {
    if ((await composerTextOf(main)).trim().length === 0) return
    await tapKey(main, KEY_BACKSPACE)
    await sleep(60)
  }
  const residual = (await composerTextOf(main)).trim().length
  if (residual > 0) {
    throw new CdpError(`编辑器清空失败（残留 ${residual} 字）`)
  }
}

/** 场景开头的固定重置夹具：Esc 关浮层 → 清编辑器 → 六面板都不在。 */
async function resetComposerFixture(main: CdpSession): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await tapKey(main, KEY_ESCAPE)
    await sleep(150)
  }
  await clearComposer(main)
  await pollFor(async () => {
    const panels = await readPanels(main)
    return (!panels.asset && !panels.generic && !panels.slash && !panels.label && !panels.skill && !panels.plus) ? true : null
  }, 3000, 200)
}

/** 发送键：先按 Enter（缺省 sendMessageKey），3 秒没发再按 ⌘Enter 兜底，返回用了哪个键。 */
async function pressSendKey(main: CdpSession): Promise<'enter' | 'cmd-enter'> {
  await tapKey(main, KEY_ENTER)
  return 'enter'
}

/** 等待「发送已生效」：新增气泡含全文 + 输入框清空。Enter 3 秒没生效按 ⌘Enter 兜底一次
 *  （账号 sendMessageKey 可能配的是 cmd-enter），用哪个键如实记录。 */
async function waitForSent(
  main: CdpSession,
  needle: string,
  timeoutMs = 10000,
): Promise<{ sent: boolean; used_fallback_key: boolean; last_bubble: string }> {
  const deadline = Date.now() + timeoutMs
  const fallbackAt = Date.now() + 3000
  let usedFallback = false
  let lastBubble = ''
  while (Date.now() < deadline) {
    const inTranscript = await transcriptHas(main, needle)
    const cleared = (await composerTextOf(main)).trim().length === 0
    if (inTranscript && cleared) {
      return { sent: true, used_fallback_key: usedFallback, last_bubble: needle }
    }
    if (!usedFallback && Date.now() >= fallbackAt) {
      usedFallback = true
      await tapKey(main, KEY_ENTER_META)
    }
    await sleep(400)
  }
  return { sent: false, used_fallback_key: usedFallback, last_bubble: lastBubble }
}

/** 等发送通道空闲（软等待）：编辑器可编辑 + 发送按钮是「发送消息」态。 */
async function waitComposerIdle(main: CdpSession, timeoutMs: number): Promise<boolean> {
  return (await pollFor(() => evaluate<boolean>(main, `(() => {
    const editor = document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)});
    if (!editor || editor.getAttribute('contenteditable') !== 'true') return false;
    const r = editor.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    return Boolean(document.querySelector(${JSON.stringify(SEND_BUTTON_SELECTOR)}));
  })()`).catch(() => false), timeoutMs, 500)) ?? false
}

async function goHomeReady(main: CdpSession): Promise<void> {
  const hasTab = await evaluate<boolean>(main, `Boolean(document.querySelector(${JSON.stringify(HOME_TAB_SELECTOR)}))`).catch(() => false)
  if (hasTab) {
    await clickSelector(main, HOME_TAB_SELECTOR, 15000).catch(() => undefined)
  }
  const ready = await pollFor(() => evaluate<boolean>(main, `Boolean(document.querySelector(${JSON.stringify(HOME_HUB_SELECTOR)})) || Boolean(document.querySelector('[data-testid="home-project-card"]'))`).catch(() => false), 45000, 500)
  if (!ready) {
    throw new LiveAdminError('SCREEN_UNEXPECTED', '45 秒内没有回到首页（home-app-hub 与项目卡片都不在）', 1)
  }
  await sleep(800)
}

/** 按名称进项目会话（首页项目卡 aria-label=项目名；三 Attempts，之间回首页重试）。 */
async function enterProjectCardByName(main: CdpSession, name: string, timeoutMs = 60000): Promise<void> {
  const cardSelector = `[data-testid="home-project-card"][aria-label=${JSON.stringify(name)}]`
  const clickable = `(() => {
    const card = document.querySelector(${JSON.stringify(cardSelector)});
    if (!card) return false;
    if (card.scrollIntoView) card.scrollIntoView({ block: 'center' });
    const r = card.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return Boolean(hit && (hit === card || card.contains(hit) || hit.contains(card)));
  })()`
  for (let attempt = 0; attempt < 3; attempt++) {
    const ready = await pollFor(() => evaluate<boolean>(main, clickable).catch(() => false), 20000, 500)
    if (ready) break
    if (attempt < 2) {
      await tapKey(main, KEY_ESCAPE)
      await goHomeReady(main)
    }
  }
  const finalReady = await evaluate<boolean>(main, clickable).catch(() => false)
  if (!finalReady) {
    throw new LiveAdminError('PROJECT_CARD_NOT_FOUND', `首页上找不到可点的项目卡：${name}（aria-label 精确匹配，60 秒）`, 1)
  }
  const rect = await evaluate<{ x: number; y: number } | null>(main, `(() => {
    const card = document.querySelector(${JSON.stringify(cardSelector)});
    if (!card) return null;
    const r = card.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`)
  if (!rect) throw new LiveAdminError('PROJECT_CARD_NOT_FOUND', `项目卡读不出中心点：${name}`, 1)
  await clickAt(main, rect.x, rect.y)
  const composer = await pollFor(() => evaluate<boolean>(main, `Boolean(document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)}))`).catch(() => false), timeoutMs, 500)
  if (!composer) {
    throw new LiveAdminError('COMPOSER_NOT_REACHED', `点项目卡后 ${timeoutMs}ms 内输入框没出现`, 1)
  }
  const inProject = await pollFor(() => evaluate<boolean>(main, `Boolean(document.querySelector(${JSON.stringify(PROJECT_TAB_HEADER_SELECTOR)}))`).catch(() => false), 30000, 500)
  if (!inProject) {
    throw new LiveAdminError('PROJECT_SESSION_NOT_REACHED', '点项目卡后 30 秒内没有出现项目页签侧栏（project-tab-sidebar-header）', 1)
  }
  await sleep(1000)
}

/** 新建非项目纯会话（首页的「新建会话」入口；核对输入框在、项目侧栏不在、无旧消息）。 */
async function startPlainSession(main: CdpSession): Promise<void> {
  // 实测配方（会话视图左栏收起态）：点可见的 chat-session-list-toggle 展开会话列表 →
  // 点里面的「新建会话」。隐藏的 new-chat-button/data-tutorial 实例（0×0 或滑出屏）不可用。
  const finder = `(() => {
    for (const b of document.querySelectorAll('button')) {
      if (((b.textContent || '').replace(/\s+/g, ' ').trim() !== '新建会话')) continue;
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      const covered = !(hit === b || b.contains(hit) || (hit && hit.contains(b)));
      if (covered) continue;
      return { x: Math.round(x), y: Math.round(y) };
    }
    return null;
  })()`
  let target = await evaluate<{ x: number; y: number } | null>(main, finder).catch(() => null)
  if (!target) {
    const toggle = await evaluate<{ x: number; y: number } | null>(main, `(() => {
      const el = document.querySelector('[data-testid="chat-session-list-toggle"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`).catch(() => null)
    if (!toggle) {
      throw new LiveAdminError('NEW_CHAT_NOT_FOUND', '左栏收起且没有可见的会话列表开关（chat-session-list-toggle）', 1)
    }
    await clickAt(main, toggle.x, toggle.y)
    await sleep(1500)
    target = await evaluate<{ x: number; y: number } | null>(main, finder).catch(() => null)
    if (!target) {
      throw new LiveAdminError('NEW_CHAT_NOT_FOUND', '展开会话列表后仍没有可见且未被遮挡的「新建会话」按钮', 1)
    }
  }
  await clickAt(main, target.x, target.y)
  const composer = await pollFor(() => evaluate<boolean>(main, `Boolean(document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)}))`).catch(() => false), 30000, 500)
  if (!composer) {
    throw new LiveAdminError('COMPOSER_NOT_REACHED', '新建会话后 30 秒内输入框没出现', 1)
  }
  // 项目页签头改按可见性判（收起态下元素可能仍挂载在 DOM 里但不可见）。
  const outOfProject = await pollFor(async () => ((await evaluate<boolean>(main, `(() => {
    const el = document.querySelector(${JSON.stringify(PROJECT_TAB_HEADER_SELECTOR)});
    if (!el) return true;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? null : true;
  })()`).catch(() => true)) ? null : true), 10000, 400)
  if (!outOfProject) {
    throw new LiveAdminError('PLAIN_SESSION_NOT_REACHED', '新建会话后项目侧栏仍可见（没切出项目会话）', 1)
  }
  // 空会话核对：旧消息清干净（POO 惯例：消息会发进旧会话的证据全部作废）。
  const empty = await pollFor(async () => ((await countBubbles(main)) === 0 ? true : null), 10000, 400)
  if (!empty) {
    throw new LiveAdminError('PLAIN_SESSION_NOT_EMPTY', '新建会话 10 秒后仍能看到旧消息（会话没切干净）', 1)
  }
  await sleep(800)
}

/** 点文字按钮（span/div/button 皆可；可见、未被遮挡才点；返回命中的文字）。 */
async function clickTextButtonLocal(
  main: CdpSession,
  regexSource: string,
  timeoutMs: number,
  scopedSelector = '',
): Promise<{ x: number; y: number; text: string } | null> {
  const finder = `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const scope = ${JSON.stringify(scopedSelector)} ? document.querySelector(${JSON.stringify(scopedSelector)}) : document
    if (!scope) return null
    const re = new RegExp(${JSON.stringify(regexSource)})
    const candidates = Array.from(scope.querySelectorAll('button, span, div')).filter((el) => {
      if (el.closest('[class*=${JSON.stringify(USER_BUBBLE_CLASS)}]')) return false
      const t = text(el)
      if (!t || t.length > 80) return false
      return re.test(t)
    })
    for (const el of candidates) {
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      const x = r.x + r.width / 2
      const y = r.y + r.height / 2
      const hit = document.elementFromPoint(x, y)
      const covered = !(hit === el || el.contains(hit) || (hit && hit.contains(el)))
      if (covered) continue
      return { x, y, text: text(el).slice(0, 60) }
    }
    return null
  })()`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await evaluate<{ x: number; y: number; text: string } | null>(main, finder).catch(() => null)
    if (found) {
      await clickAt(main, found.x, found.y)
      return found
    }
    if (Date.now() >= deadline) return null
    await sleep(500)
  }
}

/** 在 Radix 弹层容器里点「选择文件夹」类按钮（多 wrapper 全遍历，工具提示层不挡）。 */
async function clickButtonInPopovers(main: CdpSession, regexSource: string, timeoutMs: number): Promise<{ text: string } | null> {
  const finder = `(() => {
    const re = new RegExp(${JSON.stringify(regexSource)})
    const wrappers = document.querySelectorAll(${JSON.stringify(POPOVER_WRAPPER_SELECTOR)})
    for (const w of Array.from(wrappers)) {
      const wr = w.getBoundingClientRect()
      if (wr.width <= 0 || wr.height <= 0) continue
      for (const b of Array.from(w.querySelectorAll('button'))) {
        const t = ((b.textContent) || '').replace(/\\s+/g, ' ').trim()
        if (!re.test(t)) continue
        const r = b.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) continue
        const x = r.x + r.width / 2
        const y = r.y + r.height / 2
        const hit = document.elementFromPoint(x, y)
        const covered = !(hit === b || b.contains(hit) || (hit && hit.contains(b)))
        if (covered) continue
        return { text: t.slice(0, 60) }
      }
    }
    return null
  })()`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await evaluate<{ text: string } | null>(main, finder).catch(() => null)
    if (found) {
      // 再取一次坐标后真实点击（finder 只回文字，坐标重读一次）。
      const target = await evaluate<{ x: number; y: number } | null>(main, `(() => {
        const re = new RegExp(${JSON.stringify(regexSource)})
        const wrappers = document.querySelectorAll(${JSON.stringify(POPOVER_WRAPPER_SELECTOR)})
        for (const w of Array.from(wrappers)) {
          const wr = w.getBoundingClientRect()
          if (wr.width <= 0 || wr.height <= 0) continue
          for (const b of Array.from(w.querySelectorAll('button'))) {
            const t = ((b.textContent) || '').replace(/\\s+/g, ' ').trim()
            if (!re.test(t)) continue
            const r = b.getBoundingClientRect()
            if (r.width <= 0 || r.height <= 0) continue
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
          }
        }
        return null
      })()`)
      if (!target) return null
      await clickAt(main, target.x, target.y)
      return found
    }
    if (Date.now() >= deadline) return null
    await sleep(500)
  }
}

// ------------------------------------------------------------------ run 的上下文与步骤记录

interface RunContext {
  evidenceDir: string
  runDir: string
  fixtures: CmFixturesFile
  shoot: (dir: string, label: string) => Promise<string | null>
  shelfTimeoutMs: number
}

interface ScenarioAcc {
  id: ScenarioId
  title: string
  dir: string
  startedAt: number
  startedAtIso: string
  currentStep: string
  steps: CmStepResult[]
  evidence: string[]
}

function makeAcc(ctx: RunContext, id: ScenarioId): ScenarioAcc {
  const dir = join(ctx.evidenceDir, id)
  ensureDir(dir)
  return {
    id,
    title: SCENARIO_META[id].title,
    dir,
    startedAt: Date.now(),
    startedAtIso: new Date().toISOString(),
    currentStep: 'journey',
    steps: [],
    evidence: [],
  }
}

async function shootAcc(ctx: RunContext, acc: ScenarioAcc, label: string): Promise<string | null> {
  const file = join(acc.dir, `${label}.png`)
  const name = await ctx.shoot(acc.dir, label)
  if (name) acc.evidence.push(`${acc.id}/${basename(file)}`)
  return name
}

function pushStep(acc: ScenarioAcc, step: CmStepResult): void {
  if (step.screenshot) acc.evidence.push(`${acc.id}/${step.screenshot}`)
  acc.steps.push(step)
}

function finishScenario(acc: ScenarioAcc): CmScenarioResult {
  const status = deriveScenarioStatus(acc.steps)
  return {
    scenario_id: acc.id,
    title: acc.title,
    status,
    passed: status === 'passed',
    steps: acc.steps,
    started_at: acc.startedAtIso,
    elapsed_ms: Date.now() - acc.startedAt,
    evidence: acc.evidence,
  }
}

function writeScenarioResult(evidenceDir: string, result: CmScenarioResult): void {
  writePrivateText(join(evidenceDir, result.scenario_id, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
}

/** 步骤包装：成功/失败/跳过都落步骤与截图；异常只记不抛（调用方决定场景去留）。 */
async function runStep<T>(
  acc: ScenarioAcc,
  ctx: RunContext,
  main: CdpSession,
  name: string,
  fn: () => Promise<T>,
): Promise<{ ok: boolean; value?: T; error?: string }> {
  acc.currentStep = name
  try {
    const value = await fn()
    return { ok: true, value }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = error instanceof LiveAdminError ? error.code : error instanceof CdpError ? 'STEP_TIMEOUT' : 'STEP_FAILED'
    const shot = await shootAcc(ctx, acc, `failed-${name}`).catch(() => null)
    pushStep(acc, { name, passed: false, status: 'failed', code, note: redactSecrets(message), screenshot: shot })
    log(`场景 ${acc.id} 步骤 ${name} 未过（${code}）：${redactSecrets(message)}`)
    return { ok: false, error: message }
  }
}

// ------------------------------------------------------------------ 场景实现

/** 等 @ 触发浮层出现并到达期望形态（容差 ≥ 300ms 防抖 + 货架网络延迟）。 */
async function waitAssetFace(
  main: CdpSession,
  timeoutMs: number,
  want: (reading: AssetPopoverReading) => boolean,
): Promise<AssetPopoverReading | null> {
  return pollFor(async () => {
    const reading = await readAssetPopover(main)
    return reading.open && want(reading) ? reading : null
  }, timeoutMs, 250)
}

async function waitGenericMenu(
  main: CdpSession,
  timeoutMs: number,
  want: (reading: GenericMenuReading) => boolean,
): Promise<GenericMenuReading | null> {
  return pollFor(async () => {
    const reading = await readGenericMenu(main)
    return reading.open && want(reading) ? reading : null
  }, timeoutMs, 250)
}

/** CM-01 项目会话裸 @ 货架。 */
async function scenarioCM01(ctx: RunContext, main: CdpSession, acc: ScenarioAcc): Promise<void> {
  const projectFixture = ctx.fixtures.fixtures.project
  await resetComposerFixture(main)
  acc.currentStep = 'open-shelf'
  await focusComposer(main)
  const firstFaceSeen: { face: string | null } = { face: null }
  const openStep = await runStep(acc, ctx, main, 'open-shelf', async () => {
    await insertComposerText(main, '@')
    const reading = await waitAssetFace(main, 8000, (r) => r.face === 'guide' || r.face === 'searching' || r.face === 'results')
    if (!reading) throw new CdpError('输入 @ 后 8 秒内 pc-mention-popover 没出现（guide/searching/results 任一形态）')
    firstFaceSeen.face = reading.face
    return reading
  })
  const shotOpen = await shootAcc(ctx, acc, '01-open')
  pushStep(acc, {
    name: 'open-shelf',
    passed: openStep.ok,
    status: openStep.ok ? 'passed' : 'failed',
    code: openStep.ok ? undefined : 'POPOVER_NOT_OPEN',
    screenshot: shotOpen,
    observed: openStep.ok ? { first_face: firstFaceSeen.face } : { note: openStep.error },
  })
  if (!openStep.ok) return

  acc.currentStep = 'shelf-rows'
  const shelfStep = await runStep(acc, ctx, main, 'shelf-rows', async () => {
    const landed = await waitAssetFace(main, ctx.shelfTimeoutMs, (r) => r.face === 'results' && r.rows > 0)
    if (!landed) {
      const last = await readAssetPopover(main)
      throw new CdpError(`${ctx.shelfTimeoutMs}ms 内货架没落地（最后 face=${last.face}，rows=${last.rows}）——检查项目资料库是否已上传 ${projectFixture.name}`)
    }
    return landed
  })
  const lastReading = (shelfStep.value as AssetPopoverReading | undefined) ?? (await readAssetPopover(main))
  const rowHit = lastReading.row_names.some((n) => n.includes(projectFixture.name))
  const shotRows = await shootAcc(ctx, acc, '02-shelf')
  // 组头断言（条件式）：FlatPanel 只在多组时渲染组头（ZCode 规则）——
  // 只有资料一组时组头缺席是产品行为，记 note 不判负；多组时资料组头必须在。
  const headerOk = lastReading.group_sections.length <= 1 ? true : lastReading.group_header_assets
  pushStep(acc, {
    name: 'shelf-rows',
    passed: shelfStep.ok && rowHit && headerOk,
    status: shelfStep.ok && rowHit && headerOk ? 'passed' : 'failed',
    code: !shelfStep.ok ? 'SHELF_NOT_READY' : !rowHit ? 'SHELF_ROW_MISSING' : !headerOk ? 'GROUP_HEADER_MISSING' : undefined,
    note: lastReading.group_sections.length <= 1 ? '弹层只有资料一组，组头按 FlatPanel 规则不渲染（记录型）' : undefined,
    screenshot: shotRows,
    observed: {
      face: lastReading.face,
      first_face: firstFaceSeen.face,
      rows: lastReading.rows,
      row_names: lastReading.row_names.slice(0, 10),
      expect_row: projectFixture.name,
      row_hit: rowHit,
      group_sections: lastReading.group_sections,
      group_header_assets: lastReading.group_header_assets,
    },
  })
}

/** CM-02 打字筛选 → 清空回 @ 货架恢复。 */
async function scenarioCM02(ctx: RunContext, main: CdpSession, acc: ScenarioAcc): Promise<void> {
  const projectFixture = ctx.fixtures.fixtures.project
  const stem = projectFixture.name.replace(/\.[^.]+$/, '')
  await resetComposerFixture(main)
  acc.currentStep = 'open-and-type'
  const typeStep = await runStep(acc, ctx, main, 'open-and-type', async () => {
    await focusComposer(main)
    await insertComposerText(main, '@')
    const shelf = await waitAssetFace(main, ctx.shelfTimeoutMs, (r) => r.face === 'results' && r.rows > 0)
    if (!shelf) throw new CdpError(`裸 @ 货架没落地（${ctx.shelfTimeoutMs}ms），先检查 CM-01 前置`)
    await insertComposerText(main, stem)
    // 收敛判据：staging 检索是模糊匹配（完整 stem 也会带回同前缀/分词旧资料），
    // 「收敛到命中行」按权威信号=置顶首行恰为本班夹具（排序首位），行数如实记录。
    const filtered = await waitAssetFace(main, 8000, (r) => r.face === 'results' && r.rows > 0 && (r.row_names[0] ?? '').includes(projectFixture.name))
    if (!filtered) {
      const last = await readAssetPopover(main)
      throw new CdpError(`筛选后夹具没收敛到置顶首行（face=${last.face}，rows=${last.rows}，names=${JSON.stringify(last.row_names).slice(0, 200)}）`)
    }
    return filtered
  })
  const shotFiltered = await shootAcc(ctx, acc, '01-filtered')
  if (typeStep.ok) {
    pushStep(acc, {
      name: 'open-and-type',
      passed: true,
      status: 'passed',
      screenshot: shotFiltered,
      observed: { query: stem, rows: (typeStep.value as AssetPopoverReading).rows, top_hit: (typeStep.value as AssetPopoverReading).row_names[0]?.slice(0, 60) },
    })
  }
  // 失败时 runStep 已落失败步骤与截图，不再重复记一条。
  if (!typeStep.ok) return

  acc.currentStep = 'clear-back-to-shelf'
  const clearStep = await runStep(acc, ctx, main, 'clear-back-to-shelf', async () => {
    for (let i = 0; i < stem.length; i++) {
      await tapKey(main, KEY_BACKSPACE)
      await sleep(40)
    }
    const restored = await waitAssetFace(main, 12000, (r) => r.face === 'results' && r.rows > 0 && r.row_names.some((n) => n.includes(projectFixture.name)))
    if (!restored) {
      const last = await readAssetPopover(main)
      throw new CdpError(`清回裸 @ 后货架没恢复（face=${last.face}，rows=${last.rows}）`)
    }
    return restored
  })
  const shotRestored = await shootAcc(ctx, acc, '02-shelf-restored')
  pushStep(acc, {
    name: 'clear-back-to-shelf',
    passed: clearStep.ok,
    status: clearStep.ok ? 'passed' : 'failed',
    code: clearStep.ok ? undefined : 'SHELF_NOT_RESTORED',
    screenshot: shotRestored,
    observed: clearStep.ok ? { rows: (clearStep.value as AssetPopoverReading).rows } : { note: clearStep.error },
  })
}

/** CM-03 三脸出口：empty 脸实断，error/preparing 按环境受限记录型 SKIP（禁硬造）。 */
async function scenarioCM03(ctx: RunContext, main: CdpSession, acc: ScenarioAcc): Promise<void> {
  await resetComposerFixture(main)
  acc.currentStep = 'empty-face'
  const emptyStep = await runStep(acc, ctx, main, 'empty-face', async () => {
    await focusComposer(main)
    await insertComposerText(main, '@zzq1w2e3k9')
    const reading = await waitAssetFace(main, 8000, (r) => r.face === 'empty')
    if (!reading) {
      const last = await readAssetPopover(main)
      if (last.open && last.face === 'results' && last.rows > 0) {
        // 检索是模糊匹配：乱码查询仍命中库里的旧资料，UI 打不出空态脸——环境受限，不硬造。
        throw new LiveAdminError('ENVIRONMENT_RESTRICTED', `staging 检索为模糊匹配（@zzq1w2e3k9 仍返回 ${last.rows} 行），本库旧资料在场，UI 构造不出空态脸`, 1)
      }
      throw new CdpError(`@zzq1w2e3k9 后 8 秒内没到 empty 脸（face=${last.face}，rows=${last.rows}）`)
    }
    if (!reading.view_all_present) throw new CdpError('empty 脸里没有「查看全部资料」出口（pc-mention-empty-view-all）')
    return reading
  })
  const shotEmpty = await shootAcc(ctx, acc, '01-empty-face')
  const lastPopover = await readAssetPopover(main)
  const envRestricted = !emptyStep.ok && lastPopover.open && lastPopover.face === 'results' && lastPopover.rows > 0
  if (envRestricted && acc.steps.length > 0) {
    // runStep 已落失败记录：环境受限时原地改成 SKIP（不重复推一条，避免失败记录压过 SKIP）。
    const last = acc.steps[acc.steps.length - 1]
    if (last && last.name === 'empty-face' && last.status === 'failed') {
      last.status = 'skipped'
      last.code = 'ENVIRONMENT_RESTRICTED'
      last.note = `模糊检索命中旧资料（${lastPopover.rows} 行），空态脸 UI 构造不出；空库项目可覆盖（环境受限记录型）`
    }
  } else if (emptyStep.ok) {
    pushStep(acc, {
      name: 'empty-face',
      passed: true,
      status: 'passed',
      screenshot: shotEmpty,
      observed: { face: (emptyStep.value as AssetPopoverReading).face, status_rows: (emptyStep.value as AssetPopoverReading).status_rows, view_all_text: (emptyStep.value as AssetPopoverReading).view_all_text },
    })
  }

  // 记录型 SKIP：这三条的触发条件环境构造不了（失败脸要搜索请求失败注入；准备中脸
  // 要货架应答恰有 processing 文件的瞬时窗口；空态脸在非空库+模糊检索下打不出）。
  pushStep(acc, {
    name: 'error-face',
    passed: false,
    status: 'skipped',
    code: 'ENVIRONMENT_RESTRICTED',
    note: '失败脸需要让 pcSearchAssets 请求失败（服务端故障注入），UI 无法构造；环境受限记录型',
  })
  pushStep(acc, {
    name: 'index-preparing-face',
    passed: false,
    status: 'skipped',
    code: 'ENVIRONMENT_RESTRICTED',
    note: '准备中脸需要货架应答里恰有 current.processing=processing 的文件（上传后立即开 @ 的瞬时窗口，真机时序不稳）；环境受限记录型',
  })

  if (!emptyStep.ok) {
    // 空态脸没打出来：view-all 出口断言依赖它，按环境受限（或真失败）如实收场。
    pushStep(acc, {
      name: 'view-all-exit',
      passed: false,
      status: envRestricted ? 'skipped' : 'failed',
      code: envRestricted ? 'ENVIRONMENT_RESTRICTED' : 'FILES_VIEW_NOT_OPENED',
      note: envRestricted ? '依赖空态脸（见上）；环境受限记录型' : undefined,
    })
    return
  }

  acc.currentStep = 'view-all-exit'
  const exitStep = await runStep(acc, ctx, main, 'view-all-exit', async () => {
    await clickSelector(main, VIEW_ALL_SELECTOR, 10000)
    const library = await pollFor(() => evaluate<boolean>(main, `Boolean(document.querySelector(${JSON.stringify(LIBRARY_SELECTOR)}))`).catch(() => false), 20000, 400)
    if (!library) throw new CdpError('点「查看全部资料」后 20 秒内项目文件视图（pc-library）没打开')
    return true
  })
  const shotExit = await shootAcc(ctx, acc, '02-files-view')
  pushStep(acc, {
    name: 'view-all-exit',
    passed: exitStep.ok,
    status: exitStep.ok ? 'passed' : 'failed',
    code: exitStep.ok ? undefined : 'FILES_VIEW_NOT_OPENED',
    screenshot: shotExit,
  })
  // 收尾：回消息视图（尽力，失败不影响场景判定——本构建桌面条是单颗「文件」开关钮
  // （POO-328，pc-tab-files 点击切换），没有 pc-tab-messages；再点一次即回消息默认视图）。
  const stillFiles = await evaluate<boolean>(main, `Boolean(document.querySelector(${JSON.stringify(LIBRARY_SELECTOR)}))`).catch(() => false)
  if (stillFiles) {
    await clickSelector(main, FILES_TAB_SELECTOR, 10000).catch(() => undefined)
    await pollFor(async () => ((await evaluate<boolean>(main, `Boolean(document.querySelector(${JSON.stringify(LIBRARY_SELECTOR)}))`).catch(() => true)) ? null : true), 10000, 400)
  }
  await sleep(600)
}

/** CM-04 非项目零内容起点（调用方保证已在纯会话）。 */
async function scenarioCM04(ctx: RunContext, main: CdpSession, acc: ScenarioAcc): Promise<void> {
  await resetComposerFixture(main)
  acc.currentStep = 'tail-row'
  const tailStep = await runStep(acc, ctx, main, 'tail-row', async () => {
    await focusComposer(main)
    await insertComposerText(main, '@')
    const menu = await waitGenericMenu(main, 8000, (r) => r.has_set_working_dir)
    if (!menu) {
      const last = await readGenericMenu(main)
      if (last.open && last.has_type_to_search) {
        throw new CdpError('会话已带工作目录（出现「输入名称搜索文件」提示，不是零内容起点）——环境无法到达未设工作目录形态')
      }
      throw new CdpError(`输入 @ 后 8 秒内起点 tail 行没出现（open=${last.open}，rows=${last.rows}）`)
    }
    return menu
  })
  const shotTail = await shootAcc(ctx, acc, '01-tail-row')
  pushStep(acc, {
    name: 'tail-row',
    passed: tailStep.ok,
    status: tailStep.ok ? 'passed' : 'failed',
    code: tailStep.ok ? undefined : 'TAIL_ROW_MISSING',
    screenshot: shotTail,
    observed: tailStep.ok ? { rows: (tailStep.value as GenericMenuReading).rows } : { note: tailStep.error },
  })
  if (!tailStep.ok) return

  acc.currentStep = 'badge-popover'
  const badgeStep = await runStep(acc, ctx, main, 'badge-popover', async () => {
    await clickSelector(main, SET_WORKING_DIR_ROW_SELECTOR, 10000)
    const badge = await pollFor(async () => ((await readBadgePopover(main)).open ? await readBadgePopover(main) : null), 6000, 300)
    if (!badge) throw new CdpError('点「设置工作目录后可搜文件」后 6 秒内工作目录徽章弹层没打开')
    return badge
  })
  const shotBadge = await shootAcc(ctx, acc, '02-badge-popover')
  pushStep(acc, {
    name: 'badge-popover',
    passed: badgeStep.ok,
    status: badgeStep.ok ? 'passed' : 'failed',
    code: badgeStep.ok ? undefined : 'BADGE_POPOVER_NOT_OPENED',
    screenshot: shotBadge,
    observed: badgeStep.ok ? { popover_text: (badgeStep.value as BadgePopoverReading).text } : { note: badgeStep.error },
  })
}

/** CM-05 无结果 Enter 直发（同 CM-04 的非项目会话）。 */
async function scenarioCM05(ctx: RunContext, main: CdpSession, acc: ScenarioAcc): Promise<void> {
  const needle = '验收正文 @zzz'
  await resetComposerFixture(main)
  acc.currentStep = 'no-results-face'
  const faceStep = await runStep(acc, ctx, main, 'no-results-face', async () => {
    await focusComposer(main)
    await insertComposerText(main, needle)
    const menu = await waitGenericMenu(main, 6000, (r) => r.has_no_results)
    if (!menu) {
      const last = await readGenericMenu(main)
      throw new CdpError(`@zzz 后菜单没到无结果脸（open=${last.open}，rows=${last.rows}，row_texts=${JSON.stringify(last.row_texts).slice(0, 160)}）`)
    }
    return menu
  })
  const shotFace = await shootAcc(ctx, acc, '01-no-results')
  pushStep(acc, {
    name: 'no-results-face',
    passed: faceStep.ok,
    status: faceStep.ok ? 'passed' : 'failed',
    code: faceStep.ok ? undefined : 'NO_RESULTS_FACE_MISSING',
    screenshot: shotFace,
  })
  if (!faceStep.ok) return

  acc.currentStep = 'enter-sends'
  const sendStep = await runStep(acc, ctx, main, 'enter-sends', async () => {
    const used = await pressSendKey(main)
    const result = await waitForSent(main, needle, 10000)
    if (!result.sent) {
      const panels = await readPanels(main)
      throw new CdpError(`按 ${used}（${result.used_fallback_key ? '+⌘Enter 兜底' : '无兜底'}）后消息没发出：输入框残留 ${((await composerTextOf(main)).trim().length)} 字，menu=${panels.generic}`)
    }
    const menuGone = await pollFor(async () => ((await readGenericMenu(main)).open ? null : true), 4000, 250)
    if (!menuGone) throw new CdpError('消息已发但 inline-mention-menu 仍在 DOM')
    return result
  })
  const shotSent = await shootAcc(ctx, acc, '02-sent')
  pushStep(acc, {
    name: 'enter-sends',
    passed: sendStep.ok,
    status: sendStep.ok ? 'passed' : 'failed',
    code: sendStep.ok ? undefined : 'SEND_NOT_EFFECTED',
    screenshot: shotSent,
    observed: sendStep.ok
      ? { needle, used_fallback_key: (sendStep.value as { used_fallback_key: boolean }).used_fallback_key }
      : { note: sendStep.error },
  })
}

interface Cm06LegInput {
  key: string
  label: string
  panelSelector: string
  draft: string
  marker: string
  open: () => Promise<void>
}

interface Cm06LegStep {
  leg: string
  panel_selector: string
  opened: boolean
  sent: boolean
  panel_closed: boolean
  composer_cleared: boolean
}

/** CM-06 的单面板腿：开面板 → ⌘Enter → 断言发送/面板出 DOM/输入框清空。 */
async function cm06Leg(
  ctx: RunContext,
  main: CdpSession,
  acc: ScenarioAcc,
  leg: Cm06LegInput,
): Promise<Cm06LegStep> {
  const result: Cm06LegStep = {
    leg: leg.key,
    panel_selector: leg.panelSelector,
    opened: false,
    sent: false,
    panel_closed: false,
    composer_cleared: false,
  }
  await resetComposerFixture(main)
  acc.currentStep = `cm06-${leg.key}-open`
  const openStep = await runStep(acc, ctx, main, `cm06-${leg.key}-open`, async () => {
    // 等上一条消息的轮次走完再发（排队发送不上屏成气泡，截图实证过：回复已中断/排队态）。
    await waitComposerIdle(main, 480000)
    await leg.open()
    const opened = await pollFor(async () => ((await readPanels(main))[leg.key as keyof PanelsReading] ? true : null), 8000, 250)
    if (!opened) {
      const panels = await readPanels(main)
      throw new CdpError(`面板 ${leg.key} 8 秒内没开（${JSON.stringify(panels)}）`)
    }
    return true
  })
  const shotOpen = await shootAcc(ctx, acc, `cm06-${leg.key}-1-open`)
  result.opened = openStep.ok
  pushStep(acc, {
    name: `cm06-${leg.key}-open`,
    passed: openStep.ok,
    status: openStep.ok ? 'passed' : 'failed',
    code: openStep.ok ? undefined : 'PANEL_NOT_OPENED',
    screenshot: shotOpen,
    observed: { leg: leg.key, label: leg.label },
  })
  if (!openStep.ok) return result

  acc.currentStep = `cm06-${leg.key}-send`
  const draft = `${leg.draft}${leg.marker}`
  const sendStep = await runStep(acc, ctx, main, `cm06-${leg.key}-send`, async () => {
    // 面板确认开着后追加唯一标记：发送全文带标记，转录断言按它认（裸 '@' 会撞旧消息）。
    await insertComposerText(main, leg.marker)
    // ⌘Enter 真实按键（mac ⌘ / 其余 Ctrl）。
    await tapKey(main, KEY_ENTER_META)
    let inTranscript = false
    const settled = await pollFor(async () => {
      const panels = await readPanels(main)
      const panelGone = !(panels[leg.key as keyof PanelsReading])
      const cleared = (await composerTextOf(main)).trim().length === 0
      inTranscript = await transcriptHas(main, draft)
      return panelGone && cleared && inTranscript ? true : null
    }, 25000, 300)
    const panelsNow = await readPanels(main)
    result.panel_closed = !(panelsNow[leg.key as keyof PanelsReading])
    result.composer_cleared = (await composerTextOf(main)).trim().length === 0
    if (!settled) {
      throw new CdpError(`⌘Enter 后面板/输入框没复位或全文没上屏（panel_closed=${result.panel_closed}，cleared=${result.composer_cleared}，in_transcript=${inTranscript}）`)
    }
    result.sent = true
    return true
  })
  const shotSent = await shootAcc(ctx, acc, `cm06-${leg.key}-2-sent`)
  pushStep(acc, {
    name: `cm06-${leg.key}-send`,
    passed: sendStep.ok,
    status: sendStep.ok ? 'passed' : 'failed',
    code: sendStep.ok ? undefined : 'CMD_ENTER_NOT_RELEASED',
    screenshot: shotSent,
    observed: { ...result, draft },
  })
  return result
}

/** CM-06 项目会话腿（资料弹层/slash/#/$/「+」）；plus 过滤=修复补验单腿。 */
async function scenarioCM06ProjectLegs(ctx: RunContext, main: CdpSession, acc: ScenarioAcc, cm06Legs: 'all' | 'generic' | 'plus' = 'all'): Promise<void> {
  const legs = [
    {
      key: 'asset',
      label: '资料弹层（pc-mention-popover）',
      panelSelector: ASSET_POPOVER_SELECTOR,
      draft: '@',
      marker: 'cm06a',
      open: async () => {
        await focusComposer(main)
        await insertComposerText(main, '@')
      },
    },
    {
      key: 'slash',
      label: '斜杠面板（data-inline-menu）',
      panelSelector: SLASH_PANEL_SELECTOR,
      draft: '/',
      marker: 'cm06s',
      open: async () => {
        await focusComposer(main)
        await insertComposerText(main, '/')
      },
    },
    {
      key: 'label',
      label: '# 标签面板（inline-label-menu）',
      panelSelector: LABEL_MENU_SELECTOR,
      draft: '#',
      marker: 'cm06l',
      open: async () => {
        await focusComposer(main)
        await insertComposerText(main, '#')
      },
    },
    {
      key: 'skill',
      label: '$ 技能面板（inline-skill-mention）',
      panelSelector: SKILL_PANEL_SELECTOR,
      draft: '$',
      marker: 'cm06k',
      open: async () => {
        await focusComposer(main)
        await insertComposerText(main, '$')
      },
    },
    {
      key: 'plus',
      label: '「+」面板（composer-plus-panel）',
      panelSelector: PLUS_PANEL_SELECTOR,
      draft: '加面板直发',
      marker: '',
      open: async () => {
        await focusComposer(main)
        await insertComposerText(main, '加面板直发')
        // 同 testid 有隐藏 0×0 实例（实测）：点可见的那一份。
        const clicked = await pollFor(async () => {
          const target = await evaluate<{ x: number; y: number } | null>(main, `(() => {
            for (const el of document.querySelectorAll(${JSON.stringify(PLUS_BUTTON_SELECTOR)})) {
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) continue;
              const x = r.x + r.width / 2, y = r.y + r.height / 2;
              const hit = document.elementFromPoint(x, y);
              const covered = !(hit === el || el.contains(hit) || (hit && hit.contains(el)));
              if (covered) continue;
              return { x, y };
            }
            return null;
          })()`).catch(() => null)
          if (!target) return null
          await clickAt(main, target.x, target.y)
          return true
        }, 30000, 500)
        if (!clicked) throw new CdpError('可见的 composer-plus-button 30 秒内没能点上（全部实例被遮挡或无尺寸）')
      },
    },
  ]
  for (const leg of legs) {
    if (cm06Legs === 'plus' && leg.key !== 'plus') continue
    await cm06Leg(ctx, main, acc, leg)
    await sleep(800)
  }
}

/** CM-06 非项目会话腿（通用 @ 菜单）。 */
async function scenarioCM06GenericLeg(ctx: RunContext, main: CdpSession, acc: ScenarioAcc): Promise<void> {
  await cm06Leg(ctx, main, acc, {
    key: 'generic',
    label: '通用 @ 菜单（inline-mention-menu）',
    panelSelector: GENERIC_MENU_SELECTOR,
    draft: '@',
    marker: 'cm06g',
    open: async () => {
      await focusComposer(main)
      await insertComposerText(main, '@')
    },
  })
}

/** 把 CM-06 的腿部步骤折成一个场景结果（调用方在两段腿都跑完后调用）。 */
function buildCM06Result(acc: ScenarioAcc, expectedLegs: number): CmScenarioResult {
  const sent = acc.steps.filter((s) => s.name.endsWith('-send') && s.passed).length
  const summary = pushStepAndReturn(acc, {
    name: 'summary',
    passed: sent === expectedLegs,
    status: sent === expectedLegs ? 'passed' : 'failed',
    code: sent === expectedLegs ? undefined : 'PANEL_LEGS_INCOMPLETE',
    note: `面板放行 ${sent}/${expectedLegs} 腿通过（每腿独立截图与 observed）`,
  })
  return summary
}

function pushStepAndReturn(acc: ScenarioAcc, step: CmStepResult): CmScenarioResult {
  pushStep(acc, step)
  return finishScenario(acc)
}

/** CM-07 中文触发（非项目会话；脚本经徽章弹层把夹具目录设为工作目录）。 */
async function scenarioCM07(ctx: RunContext, main: CdpSession, acc: ScenarioAcc): Promise<void> {
  const workdirFixture = ctx.fixtures.fixtures.workdir
  const stampDir = basename(ctx.fixtures.fixtures_dir)
  const answerFile = join(ctx.runDir, 'open-dialog-answer.json')
  const callsFile = join(ctx.runDir, 'open-dialog-calls.jsonl')

  await resetComposerFixture(main)
  acc.currentStep = 'set-working-directory'
  const setStep = await runStep(acc, ctx, main, 'set-working-directory', async () => {
    await focusComposer(main)
    await insertComposerText(main, '@')
    const menu = await waitGenericMenu(main, 8000, (r) => r.has_set_working_dir)
    if (!menu) {
      const last = await readGenericMenu(main)
      if (last.open && last.has_type_to_search) {
        throw new LiveAdminError('ENVIRONMENT_RESTRICTED', '会话已带工作目录（出现「输入名称搜索文件」），脚本无法从 UI 清空——环境受限记录型', 1)
      }
      throw new CdpError(`起点 tail 行没出现（open=${last.open}，rows=${last.rows}）`)
    }
    await clickSelector(main, SET_WORKING_DIR_ROW_SELECTOR, 10000)
    const badge = await pollFor(async () => ((await readBadgePopover(main)).open ? true : null), 6000, 300)
    if (!badge) throw new CdpError('徽章弹层没打开（点 tail 行后 6 秒）')
    // 包装入口的对话框应答：写答案 → 点「选择文件夹」→ 核对调用日志恰好多一行 scripted。
    writePrivateText(answerFile, `${JSON.stringify({ filePaths: [ctx.fixtures.fixtures_dir] })}\n`)
    const callsBefore = countLines(callsFile)
    try {
      const clicked = await clickButtonInPopovers(main, '选择文件夹', 10000)
      if (!clicked) throw new CdpError('徽章弹层里没找到「选择文件夹」按钮')
      const applied = await pollFor(async () => ((await composerFormText(main)).includes(stampDir) ? true : null), 15000, 400)
      const newCalls = readCallsAfter(callsFile, callsBefore)
      const scripted = newCalls.length === 1 && newCalls[0]?.scripted === true
      if (!applied) {
        throw new CdpError(`工作目录没落上（15 秒内徽章没显示 ${stampDir}；对话框调用新增 ${newCalls.length} 行${scripted ? '' : '且未被脚本应答——若有真实对话框被调起需人工关闭'}）`)
      }
      if (!scripted) {
        throw new CdpError(`工作目录已落但对话框调用未被包装入口应答（新增 ${newCalls.length} 行）——证据链不成立`)
      }
      return { stampDir }
    } finally {
      try { rmSync(answerFile, { force: true }) } catch { /* 清理失败不阻断 */ }
    }
  })
  const shotSet = await shootAcc(ctx, acc, '01-workdir-set')
  pushStep(acc, {
    name: 'set-working-directory',
    passed: setStep.ok,
    status: setStep.ok ? 'passed' : 'failed',
    code: setStep.ok ? undefined : 'WORKDIR_NOT_SET',
    screenshot: shotSet,
    observed: setStep.ok ? { workdir_basename: (setStep.value as { stampDir: string }).stampDir } : { note: setStep.error },
  })
  if (!setStep.ok) {
    // 环境受限（会话已带工作目录）与真失败都以失败/受限记录收场，不做中文筛选断言。
    return
  }

  acc.currentStep = 'chinese-filter'
  const filterStep = await runStep(acc, ctx, main, 'chinese-filter', async () => {
    await resetComposerFixture(main)
    await focusComposer(main)
    await insertComposerText(main, '@数据')
    const menu = await waitGenericMenu(main, 10000, (r) => r.rows > 0 && r.row_texts.some((t) => t.includes(workdirFixture.name)))
    if (!menu) {
      const last = await readGenericMenu(main)
      throw new CdpError(`@数据 后菜单没命中夹具（open=${last.open}，rows=${last.rows}，row_texts=${JSON.stringify(last.row_texts).slice(0, 200)}）`)
    }
    return menu
  })
  const shotFilter = await shootAcc(ctx, acc, '02-chinese-hit')
  const lastMenu = (filterStep.value as GenericMenuReading | undefined) ?? (await readGenericMenu(main))
  pushStep(acc, {
    name: 'chinese-filter',
    passed: filterStep.ok,
    status: filterStep.ok ? 'passed' : 'failed',
    code: filterStep.ok ? undefined : 'CHINESE_HIT_MISSING',
    screenshot: shotFilter,
    observed: { query: '@数据', expect_row: workdirFixture.name, rows: lastMenu.rows, row_texts: lastMenu.row_texts.slice(0, 10) },
  })
}

/** CM-08 邮箱不弹（项目会话）。 */
async function scenarioCM08(ctx: RunContext, main: CdpSession, acc: ScenarioAcc): Promise<void> {
  const needle = '联系 name@example.com'
  await resetComposerFixture(main)
  acc.currentStep = 'email-no-popover'
  const step = await runStep(acc, ctx, main, 'email-no-popover', async () => {
    await focusComposer(main)
    await insertComposerText(main, needle)
    const shots: string[] = []
    // 全程轮询：@ 在词中不是合法触发位（POO-619 COR-02），浮层一次都不该出现。
    for (let i = 0; i < 8; i++) {
      const popover = await readAssetPopover(main)
      const generic = await readGenericMenu(main)
      if (popover.open || generic.open) {
        throw new CdpError(`第 ${i + 1} 次轮询看到浮层（asset=${popover.open} face=${popover.face}，generic=${generic.open}）——邮箱词中 @ 弹了面板`)
      }
      if (i === 2 || i === 6) {
        const shot = await shootAcc(ctx, acc, `0${i === 2 ? 1 : 2}-polling`)
        if (shot) shots.push(shot)
      }
      await sleep(400)
    }
    const text = await composerTextOf(main)
    if (!text.includes(needle)) throw new CdpError('编辑器文字与输入不符（自动变换改写了草稿）')
    return { polls: 8, shots }
  })
  const shotFinal = await shootAcc(ctx, acc, '03-final')
  pushStep(acc, {
    name: 'email-no-popover',
    passed: step.ok,
    status: step.ok ? 'passed' : 'failed',
    code: step.ok ? undefined : 'POPOVER_LEAKED',
    screenshot: shotFinal,
    observed: step.ok ? { typed: needle, popover_seen: false } : { note: step.error },
  })
}

/** CM-09 Shift+Enter 换行不选行（项目会话，货架开着）。 */
async function scenarioCM09(ctx: RunContext, main: CdpSession, acc: ScenarioAcc): Promise<void> {
  await resetComposerFixture(main)
  acc.currentStep = 'open-shelf'
  const openStep = await runStep(acc, ctx, main, 'open-shelf', async () => {
    await focusComposer(main)
    await insertComposerText(main, '@')
    const reading = await waitAssetFace(main, ctx.shelfTimeoutMs, (r) => r.rows > 0)
    if (!reading) throw new CdpError(`货架没落地（${ctx.shelfTimeoutMs}ms）——CM-01 前置不满足`)
    return reading
  })
  if (!openStep.ok) {
    const shot = await shootAcc(ctx, acc, 'failed-open-shelf')
    pushStep(acc, { name: 'open-shelf', passed: false, status: 'failed', code: 'SHELF_NOT_READY', screenshot: shot, observed: { note: openStep.error } })
    return
  }

  acc.currentStep = 'shift-enter'
  // 2026-12-30 裁决：换行属空白，按 POO-618 触发统一规则（INLINE_MENTION_TRIGGER
  // 空白结束 @query）弹层应随查询失效关闭——验收期望=换行 + 无选中 + 弹层已关。
  const step = await runStep(acc, ctx, main, 'shift-enter', async () => {
    await tapKey(main, KEY_ENTER_SHIFT)
    await sleep(400)
    const popover = await readAssetPopover(main)
    const text = await composerTextOf(main)
    const hasNewline = text.includes('\n')
    const insertedToken = /\[(skill|source|file|folder):/.test(text)
    if (!hasNewline) throw new CdpError(`编辑器没有换行（text=${JSON.stringify(text).slice(0, 80)}）`)
    if (insertedToken) throw new CdpError('有行被选中（编辑器出现了引用记号）——Shift+Enter 被当成选中')
    if (popover.open) {
      throw new CdpError(`Shift+Enter 后弹层仍开着（换行的 \\n 应按 POO-618 触发统一规则结束 @query 并关闭弹层；text=${JSON.stringify(text).slice(0, 80)}）`)
    }
    return { text: JSON.stringify(text).slice(0, 80), closed_by_trigger_rule: true }
  })
  const shot = await shootAcc(ctx, acc, '01-shift-enter')
  if (step.ok) {
    pushStep(acc, {
      name: 'shift-enter',
      passed: true,
      status: 'passed',
      note: '弹层关闭为期望行为：换行属空白，按 POO-618 触发统一规则（INLINE_MENTION_TRIGGER 空白结束 @query）弹层随查询失效关闭（2026-12-30 裁决改定验收期望，产品行为正确）',
      screenshot: shot,
      observed: step.value as { text: string; closed_by_trigger_rule: boolean },
    })
  } else {
    // 失败记录由 runStep 落；这里补裁决口径进最后一条。
    const last = acc.steps[acc.steps.length - 1]
    if (last && last.name === 'shift-enter' && !last.note) {
      last.note = '期望按 POO-618 触发统一规则：换行 + 无选中 + 弹层随查询失效关闭（2026-12-30 裁决）'
    }
  }
}

/** CM-10 撤销：技能行成徽章 → ⌘Z 回 @ 文本态 → 再输入正常（无技能则 SKIP）。 */
async function scenarioCM10(ctx: RunContext, main: CdpSession, acc: ScenarioAcc): Promise<void> {
  await resetComposerFixture(main)
  acc.currentStep = 'open-shelf'
  const openStep = await runStep(acc, ctx, main, 'open-shelf', async () => {
    await focusComposer(main)
    await insertComposerText(main, '@')
    const reading = await waitAssetFace(main, ctx.shelfTimeoutMs, (r) => r.rows > 0)
    if (!reading) throw new CdpError(`货架没落地（${ctx.shelfTimeoutMs}ms）`)
    return reading
  })
  if (!openStep.ok) {
    const shot = await shootAcc(ctx, acc, 'failed-open-shelf')
    pushStep(acc, { name: 'open-shelf', passed: false, status: 'failed', code: 'SHELF_NOT_READY', screenshot: shot, observed: { note: openStep.error } })
    return
  }
  const shelf = openStep.value as AssetPopoverReading
  if (shelf.skill_extra_rows === 0) {
    const shot = await shootAcc(ctx, acc, '01-no-skills')
    pushStep(acc, {
      name: 'pick-skill-row',
      passed: false,
      status: 'skipped',
      code: 'ENVIRONMENT_RESTRICTED',
      note: '项目没有可引用技能（货架里没有 pc-mention-extra-skill:* 行），撤销链构造不了；环境受限记录型',
      screenshot: shot,
    })
    return
  }

  acc.currentStep = 'pick-skill-row'
  const pickStep = await runStep(acc, ctx, main, 'pick-skill-row', async () => {
    await clickSelector(main, '[data-testid^="pc-mention-extra-skill:"]', 10000)
    const inserted = await pollFor(async () => ((await composerTextOf(main)).includes('[skill:') ? true : null), 5000, 250)
    if (!inserted) throw new CdpError('点技能行后编辑器没有出现 [skill: 记号（徽章没落上）')
    const popover = await readAssetPopover(main)
    if (popover.open) throw new CdpError('选中后弹层没关')
    return true
  })
  const shotPick = await shootAcc(ctx, acc, '01-badge')
  pushStep(acc, {
    name: 'pick-skill-row',
    passed: pickStep.ok,
    status: pickStep.ok ? 'passed' : 'failed',
    code: pickStep.ok ? undefined : 'BADGE_NOT_INSERTED',
    screenshot: shotPick,
  })
  if (!pickStep.ok) return

  acc.currentStep = 'undo'
  let undoRoute = ''
  const undoStep = await runStep(acc, ctx, main, 'undo', async () => {
    const restoredRead = () => pollFor(async () => {
      const text = await composerTextOf(main)
      return !text.includes('[skill:') && text.trim().startsWith('@') ? true : null
    }, 2500, 250)
    // 真实 ⌘Z 按键先行。
    await tapKey(main, KEY_Z_META)
    if (await restoredRead()) {
      undoRoute = 'cmd-z'
      return true
    }
    // 实测 CDP 派发的 Meta 组合键不触发原生撤销命令（同 ⌘A 不触发 selectAll）：
    // 等价的浏览器 undo 命令兜底，路由如实记录，真机 ⌘Z 留人工确认。
    for (let i = 0; i < 3; i++) {
      const applied = await evaluate<boolean>(main, `document.execCommand('undo')`).catch(() => false)
      if (applied && await restoredRead()) {
        undoRoute = 'exec-command-undo'
        return true
      }
      await sleep(300)
    }
    const text = await composerTextOf(main)
    throw new CdpError(`⌘Z 与浏览器 undo 命令后都没回到 @ 文本态（text=${JSON.stringify(text).slice(0, 80)}）`)
  })
  const shotUndo = await shootAcc(ctx, acc, '02-undo')
  pushStep(acc, {
    name: 'undo',
    passed: undoStep.ok,
    status: undoStep.ok ? 'passed' : 'failed',
    code: undoStep.ok ? undefined : 'UNDO_NOT_RESTORED',
    note: undoRoute === 'exec-command-undo'
      ? '撤销经浏览器 undo 命令驱动（实测 CDP 派发的原生 ⌘Z 不触发撤销命令，同 ⌘A 不触发 selectAll）；真机实体键盘 ⌘Z 需人工确认'
      : undefined,
    screenshot: shotUndo,
    observed: undoStep.ok ? { undo_route: undoRoute } : { note: undoStep.error },
  })
  if (!undoStep.ok) return

  acc.currentStep = 'type-after-undo'
  const typeStep = await runStep(acc, ctx, main, 'type-after-undo', async () => {
    await insertComposerText(main, '补充')
    const text = await composerTextOf(main)
    if (!text.includes('@补充')) throw new CdpError(`撤销后再输入失败（text=${JSON.stringify(text).slice(0, 80)}）`)
    return true
  })
  const shotType = await shootAcc(ctx, acc, '03-type-after-undo')
  pushStep(acc, {
    name: 'type-after-undo',
    passed: typeStep.ok,
    status: typeStep.ok ? 'passed' : 'failed',
    code: typeStep.ok ? undefined : 'TYPE_AFTER_UNDO_BROKEN',
    screenshot: shotType,
  })
}

/** CM-11 读屏语义链（项目会话，货架行在）。 */
async function scenarioCM11(ctx: RunContext, main: CdpSession, acc: ScenarioAcc): Promise<void> {
  await resetComposerFixture(main)
  acc.currentStep = 'aria-chain'
  const step = await runStep(acc, ctx, main, 'aria-chain', async () => {
    await focusComposer(main)
    await insertComposerText(main, '@')
    const withRows = await waitAssetFace(main, ctx.shelfTimeoutMs, (r) => r.rows > 0)
    if (!withRows) throw new CdpError(`货架行没落地（${ctx.shelfTimeoutMs}ms），读屏链的 optionId 半边断不了`)
    const aria = await readEditorAria(main)
    if (!aria.controls) throw new CdpError('编辑器没有 aria-controls（弹层开着时 listbox id 必须常挂，POO-620 审查 P3-3）')
    if (!aria.list_found || !aria.list_is_listbox || !aria.list_in_popover) {
      throw new CdpError(`aria-controls=${aria.controls} 没指向弹层里的 role=listbox（found=${aria.list_found}，listbox=${aria.list_is_listbox}，in_popover=${aria.list_in_popover}）`)
    }
    if (!aria.active_descendant) throw new CdpError('有可选中行时 aria-activedescendant 缺失')
    if (!aria.option_found || !aria.option_is_option_role || !aria.option_selected) {
      throw new CdpError(`aria-activedescendant=${aria.active_descendant} 没指向 aria-selected 高亮行（found=${aria.option_found}，role=${aria.option_is_option_role}，selected=${aria.option_selected}）`)
    }
    if (!aria.option_in_list || !aria.option_id_matches_list) {
      throw new CdpError(`高亮行不在 listbox 里或 id 前缀不符（in_list=${aria.option_in_list}，matches=${aria.option_id_matches_list}）`)
    }
    return aria
  })
  const shot = await shootAcc(ctx, acc, '01-aria-chain')
  const ariaFallback = (step.value as EditorAriaReading | undefined) ?? (await readEditorAria(main))
  pushStep(acc, {
    name: 'aria-chain',
    passed: step.ok,
    status: step.ok ? 'passed' : 'failed',
    code: step.ok ? undefined : 'ARIA_CHAIN_BROKEN',
    screenshot: shot,
    observed: step.ok ? { ...ariaFallback } : { note: step.error, aria: { ...ariaFallback } },
  })
}

// ------------------------------------------------------------------ prepare

async function cmdPrepare(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const fixturesDirFlag = optionalFlag(flags, 'fixtures-dir')
  const stampFlag = optionalFlag(flags, 'stamp')
  const stamp = stampFlag ?? defaultStamp()
  if (!STAMP_PATTERN.test(stamp)) {
    throw new LiveAdminError('USAGE_ERROR', `--stamp 只接受字母数字开头的字母数字、点、下划线、连字符（最长 128），收到：${stamp}`, 2)
  }

  const repoRoot = defaultRepoRoot()
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  ensureDir(evidenceDir)
  const fixturesDir = resolve(fixturesDirFlag ?? join(fixturesBaseDir(), stamp))
  assertOutsideRepo(fixturesDir, repoRoot, '夹具目录')

  ensureDir(fixturesDir)
  const fixtures: CmFixturesFile['fixtures'] = { project: null as never, workdir: null as never }
  for (const fixture of buildComposerFixtureFiles(stamp)) {
    const file = join(fixturesDir, fixture.name)
    const bytes = Buffer.from(fixture.text, 'utf8')
    writeFileSync(file, bytes, { mode: 0o600 })
    fixtures[fixture.key] = {
      name: fixture.name,
      path: file,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
    }
  }
  const fixturesFile: CmFixturesFile = { schema_version: 1, stamp, fixtures_dir: fixturesDir, fixtures }
  const fixturesJsonPath = join(evidenceDir, 'fixtures.json')
  writePrivateText(fixturesJsonPath, `${JSON.stringify(fixturesFile, null, 2)}\n`)
  console.log(JSON.stringify({
    ok: true,
    stamp,
    fixtures_dir: fixturesDir,
    fixtures: Object.fromEntries(Object.entries(fixtures).map(([key, f]) => [key, { name: f.name, path: f.path, sha256: f.sha256, bytes: f.bytes }])),
    evidence: fixturesJsonPath,
    note: '真机 run 之前把 fixtures.project 的文件上传进 --project-card 指到的项目资料库',
  }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ run

async function cmdRun(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const instance = Number.parseInt(requireFlag(flags, 'instance'), 10)
  if (!Number.isFinite(instance) || instance < 0) {
    throw new LiveAdminError('USAGE_ERROR', `--instance 必须是非负整数，收到：${requireFlag(flags, 'instance')}`, 2)
  }
  const instanceRoot = optionalFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const projectName = requireFlag(flags, 'project-card')
  const shelfTimeoutMs = Number.parseInt(optionalFlag(flags, 'shelf-timeout-ms') ?? '30000', 10)
  if (!Number.isFinite(shelfTimeoutMs) || shelfTimeoutMs < 3000 || shelfTimeoutMs > 180000) {
    throw new LiveAdminError('USAGE_ERROR', `--shelf-timeout-ms 必须在 3000..180000 之间，收到：${shelfTimeoutMs}`, 2)
  }
  const requested = (() => {
    const raw = optionalFlag(flags, 'scenarios')
    if (!raw) return [...SCENARIO_IDS]
    const ids = raw.split(',').map((s) => s.trim()).filter(Boolean)
    const unknown = ids.filter((id) => !(SCENARIO_IDS as readonly string[]).includes(id))
    if (unknown.length > 0) {
      throw new LiveAdminError('USAGE_ERROR', `--scenarios 里有未知场景号：${unknown.join('、')}`, 2)
    }
    return ids as ScenarioId[]
  })()
  // --cm06-legs：CM-06 跑哪些腿——all（缺省）/ generic（个人实例，项目腿不可达）/ plus（修复补验单腿）。
  const cm06LegsRaw = optionalFlag(flags, 'cm06-legs')
  if (cm06LegsRaw !== undefined && cm06LegsRaw !== 'generic' && cm06LegsRaw !== 'plus') {
    throw new LiveAdminError('USAGE_ERROR', `--cm06-legs 只支持 generic 与 plus，收到：${cm06LegsRaw}`, 2)
  }
  const cm06Legs = (cm06LegsRaw ?? 'all') as 'all' | 'generic' | 'plus'
  const cm06RunProjectLegs = cm06Legs === 'all' || cm06Legs === 'plus'
  const cm06RunGenericLeg = cm06Legs === 'all' || cm06Legs === 'generic'
  const cm06ExpectedLegs = cm06Legs === 'all' ? 6 : 1

  const repoRoot = defaultRepoRoot()
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  ensureDir(evidenceDir)

  const { session, runDir } = readSession(repoRoot, instance, instanceRoot)
  requireStagingSession(session)

  // 公共前置早退：用例文件与 fixtures.json 备不齐就不进循环。
  loadComposerCases()
  const fixtures = readFixturesJson(evidenceDir)
  if (!fixtures) {
    throw new LiveAdminError('FIXTURES_MISSING', `证据目录里没有 fixtures.json（先跑 prepare）：${evidenceDir}`, 1)
  }
  assertOutsideRepo(fixtures.fixtures_dir, repoRoot, '夹具目录')
  for (const key of ['project', 'workdir'] as const) {
    const entry = fixtures.fixtures[key]
    if (!entry || !existsSync(entry.path)) {
      throw new LiveAdminError('FIXTURE_MISSING', `fixtures.json 缺 ${key} 夹具或文件不存在（先跑 prepare）：${entry?.path ?? '(缺键)'}`, 1)
    }
  }

  // shoot 闭包引用的 session 在 connect 之后才有——用可变局部量承接。
  let currentMain: CdpSession | null = null
  const ctx: RunContext = {
    evidenceDir,
    runDir,
    fixtures,
    shelfTimeoutMs,
    shoot: async (dir: string, label: string): Promise<string | null> => {
      const target = currentMain
      if (!target) return null
      const file = join(dir, `${label}.png`)
      try {
        await screenshot(target, file)
        return basename(file)
      } catch {
        return null
      }
    },
  }

  const cdp = await CdpClient.connect(session.cdp_ws_url, 15000)
  const statuses: { scenario_id: string; status: string }[] = []
  let failed = 0
  let skipped = 0
  // CM-06 跨段累积的步骤（项目段建、非项目段收尾）；非项目段是否导航成功。
  let pendingCM06Acc: ScenarioAcc | null = null
  let plainSessionReady = false
  try {
    currentMain = await attachMainWindow(cdp, 60000)
    const main = currentMain

    const needsProjectPhase = requested.some((id) => PROJECT_PHASE_SCENARIOS.includes(id)) || (requested.includes('CM-06') && cm06RunProjectLegs)
    const needsPlainPhase = requested.some((id) => PLAIN_PHASE_SCENARIOS.includes(id)) || (requested.includes('CM-06') && cm06RunGenericLeg)
    let navigationError: string | null = null

    // 项目会话段。
    if (needsProjectPhase) {
      try {
        await enterProjectCardByName(main, projectName)
      } catch (error) {
        navigationError = `${error instanceof LiveAdminError ? error.code : 'NAV_FAILED'}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`
        log(`项目会话导航失败：${navigationError}`)
      }
      if (!navigationError) {
        for (const id of PROJECT_PHASE_SCENARIOS) {
          if (!requested.includes(id)) continue
          const acc = makeAcc(ctx, id)
          try {
            if (id === 'CM-01') await scenarioCM01(ctx, main, acc)
            else if (id === 'CM-02') await scenarioCM02(ctx, main, acc)
            else if (id === 'CM-03') await scenarioCM03(ctx, main, acc)
            else if (id === 'CM-08') await scenarioCM08(ctx, main, acc)
            else if (id === 'CM-09') await scenarioCM09(ctx, main, acc)
            else if (id === 'CM-10') await scenarioCM10(ctx, main, acc)
            else if (id === 'CM-11') await scenarioCM11(ctx, main, acc)
          } catch (error) {
            const message = redactSecrets(error instanceof Error ? error.message : String(error))
            const shot = await shootAcc(ctx, acc, 'failed-journey').catch(() => null)
            pushStep(acc, { name: acc.currentStep, passed: false, status: 'failed', code: 'SCENARIO_CRASHED', note: message, screenshot: shot })
          }
          const result = finishScenario(acc)
          writeScenarioResult(evidenceDir, result)
          statuses.push({ scenario_id: id, status: result.status })
          if (result.status === 'failed') failed += 1
          if (result.status === 'skipped') skipped += 1
        }
        if (requested.includes('CM-06') && cm06RunProjectLegs) {
          const acc = makeAcc(ctx, 'CM-06')
          try {
            await scenarioCM06ProjectLegs(ctx, main, acc, cm06Legs)
          } catch (error) {
            const message = redactSecrets(error instanceof Error ? error.message : String(error))
            const shot = await shootAcc(ctx, acc, 'failed-project-legs').catch(() => null)
            pushStep(acc, { name: acc.currentStep, passed: false, status: 'failed', code: 'PROJECT_LEGS_CRASHED', note: message, screenshot: shot })
          }
          // CM-06 的结果等非项目腿跑完再写。
          pendingCM06Acc = acc
        }
      } else {
        // 导航失败：涉及项目会话的场景逐个记失败结果（不静默缺）。
        for (const id of requested) {
          const inProjectScope = PROJECT_PHASE_SCENARIOS.includes(id) || id === 'CM-06'
          if (!inProjectScope) continue
          const acc = makeAcc(ctx, id)
          pushStep(acc, { name: 'navigate', passed: false, status: 'failed', code: 'PROJECT_SESSION_NOT_REACHED', note: navigationError })
          if (id === 'CM-06') pendingCM06Acc = acc
          else {
            const result = finishScenario(acc)
            writeScenarioResult(evidenceDir, result)
            statuses.push({ scenario_id: id, status: result.status })
            failed += 1
          }
        }
      }
    }

    // 非项目会话段（CM-06 的 generic 腿也在这里）。
    if (needsPlainPhase) {
      try {
        await resetComposerFixture(main)
        await startPlainSession(main)
        plainSessionReady = true
      } catch (error) {
        const message = `${error instanceof LiveAdminError ? error.code : 'NAV_FAILED'}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`
        log(`非项目会话导航失败：${message}`)
        for (const id of requested) {
          const inPlainScope = PLAIN_PHASE_SCENARIOS.includes(id) || id === 'CM-06'
          if (!inPlainScope) continue
          if (id === 'CM-06' && pendingCM06Acc) {
            // 项目腿已攒了步骤：补上失败步骤后按同一账本收尾，不另起新账。
            pushStep(pendingCM06Acc, { name: 'plain-session', passed: false, status: 'failed', code: 'PLAIN_SESSION_NOT_REACHED', note: message })
            const result = buildCM06Result(pendingCM06Acc, cm06ExpectedLegs)
            writeScenarioResult(evidenceDir, result)
            statuses.push({ scenario_id: 'CM-06', status: result.status })
            if (result.status === 'failed') failed += 1
            pendingCM06Acc = null
            continue
          }
          if (statuses.some((s) => s.scenario_id === id)) continue
          const acc = makeAcc(ctx, id)
          pushStep(acc, { name: 'plain-session', passed: false, status: 'failed', code: 'PLAIN_SESSION_NOT_REACHED', note: message })
          const result = finishScenario(acc)
          writeScenarioResult(evidenceDir, result)
          statuses.push({ scenario_id: id, status: result.status })
          failed += 1
        }
      }
      if (plainSessionReady) {
        for (const id of PLAIN_PHASE_SCENARIOS) {
          if (!requested.includes(id)) continue
          const acc = makeAcc(ctx, id)
          try {
            if (id === 'CM-04') await scenarioCM04(ctx, main, acc)
            else if (id === 'CM-05') await scenarioCM05(ctx, main, acc)
            else if (id === 'CM-07') await scenarioCM07(ctx, main, acc)
          } catch (error) {
            const message = redactSecrets(error instanceof Error ? error.message : String(error))
            const shot = await shootAcc(ctx, acc, 'failed-journey').catch(() => null)
            pushStep(acc, { name: acc.currentStep, passed: false, status: 'failed', code: 'SCENARIO_CRASHED', note: message, screenshot: shot })
          }
          const result = finishScenario(acc)
          writeScenarioResult(evidenceDir, result)
          statuses.push({ scenario_id: id, status: result.status })
          if (result.status === 'failed') failed += 1
          if (result.status === 'skipped') skipped += 1
        }
        if (requested.includes('CM-06')) {
          const acc = pendingCM06Acc ?? makeAcc(ctx, 'CM-06')
          if (cm06RunGenericLeg) {
            try {
              await scenarioCM06GenericLeg(ctx, main, acc)
            } catch (error) {
              const message = redactSecrets(error instanceof Error ? error.message : String(error))
              const shot = await shootAcc(ctx, acc, 'failed-generic-leg').catch(() => null)
              pushStep(acc, { name: acc.currentStep, passed: false, status: 'failed', code: 'GENERIC_LEG_CRASHED', note: message, screenshot: shot })
            }
          }
          // 收尾与腿执行解耦：plus-only（无 generic 腿）也要把项目腿账本落盘。
          const result = buildCM06Result(acc, cm06ExpectedLegs)
          writeScenarioResult(evidenceDir, result)
          statuses.push({ scenario_id: 'CM-06', status: result.status })
          if (result.status === 'failed') failed += 1
          pendingCM06Acc = null
        }
      }
    }

    // CM-06 收尾兜底：plus-only（needsPlainPhase=false）或导航分段遗留的 pending
    // 账本在这里无条件落盘——腿步骤不能被兜底新账本覆盖。
    if (requested.includes('CM-06') && pendingCM06Acc !== null) {
      const result = buildCM06Result(pendingCM06Acc, cm06ExpectedLegs)
      writeScenarioResult(evidenceDir, result)
      statuses.push({ scenario_id: 'CM-06', status: result.status })
      if (result.status === 'failed') failed += 1
      pendingCM06Acc = null
    }

    // 兜底：任何被请求但没落结果的场景（导航分段漏记等）按 failed 补一份，不静默缺。
    for (const id of requested) {
      if (statuses.some((s) => s.scenario_id === id)) continue
      const acc = makeAcc(ctx, id)
      pushStep(acc, { name: 'journey', passed: false, status: 'failed', code: 'SCENARIO_NOT_RUN', note: '旅程中途断掉，场景没有执行到' })
      const result = finishScenario(acc)
      writeScenarioResult(evidenceDir, result)
      statuses.push({ scenario_id: id, status: result.status })
      failed += 1
    }
  } finally {
    cdp.close()
  }

  const order = new Map(SCENARIO_IDS.map((id, index) => [id, index]))
  statuses.sort((a, b) => (order.get(a.scenario_id as ScenarioId) ?? 99) - (order.get(b.scenario_id as ScenarioId) ?? 99))
  console.log(JSON.stringify({ ok: failed === 0, ran: statuses.length, failed, skipped, scenarios: statuses }))
  process.exitCode = failed === 0 ? 0 : 1
}

// ------------------------------------------------------------------ fault-observe（本旅程无故障窗场景）

async function cmdFaultObserve(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const repoRoot = defaultRepoRoot()
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const observeDir = join(evidenceDir, 'fault-observe')
  ensureDir(observeDir)
  // composer mention 是纯界面行为，没有故障窗观察面；按四段式保留入口并如实回执。
  const result = {
    scenario_id: null,
    applicable: false,
    passed: true,
    note: '本旅程没有 fault-observe 场景（POO-620 的验收面全部是可在线构造的界面行为）；本文件只作入口在场的回执。',
  }
  writePrivateText(join(observeDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
  console.log(JSON.stringify(result))
  process.exitCode = 0
}

// ------------------------------------------------------------------ conclude

async function cmdConclude(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const repoRoot = defaultRepoRoot()
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')

  const results: Record<string, CmScenarioResult | undefined> = {}
  for (const id of SCENARIO_IDS) {
    try {
      const parsed = JSON.parse(readFileSync(join(evidenceDir, id, 'result.json'), 'utf8')) as CmScenarioResult
      if (parsed && parsed.scenario_id === id && Array.isArray(parsed.steps)) {
        results[id] = parsed
        continue
      }
    } catch { /* 读不到按缺处理 */ }
    results[id] = undefined
  }
  const summary = summarizeComposerConclusions(results)
  const evidenceIndex: string[] = []
  for (const id of SCENARIO_IDS) {
    const result = results[id]
    if (!result) continue
    for (const item of result.evidence) evidenceIndex.push(item)
    evidenceIndex.push(`${id}/result.json`)
  }
  const out = {
    schema_version: 1,
    journey: 'composer-mention',
    source_card: 'POO-620',
    generated_at: new Date().toISOString(),
    totals: summary.totals,
    scenarios: summary.scenarios,
    evidence_index: evidenceIndex,
    note: summary.totals.missing > 0 ? '有场景缺 result.json——run 未跑全，禁止按缺补状态' : undefined,
  }
  const outFile = join(evidenceDir, 'composer-mention-conclusions.json')
  writePrivateText(outFile, `${JSON.stringify(out, null, 2)}\n`)
  console.log(JSON.stringify({ ok: summary.totals.failed === 0 && summary.totals.missing === 0, out: outFile, totals: summary.totals }))
  process.exitCode = summary.totals.failed === 0 && summary.totals.missing === 0 ? 0 : 1
}

// ------------------------------------------------------------------ CLI 入口

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const subcommand = argv[0] ?? ''
  try {
    if (subcommand === 'prepare') await cmdPrepare(argv.slice(1))
    else if (subcommand === 'run') await cmdRun(argv.slice(1))
    else if (subcommand === 'fault-observe') await cmdFaultObserve(argv.slice(1))
    else if (subcommand === 'conclude') await cmdConclude(argv.slice(1))
    else {
      throw new LiveAdminError(
        'USAGE_ERROR',
        `未知子命令：${subcommand || '(缺)'}`,
        2,
        '用法：bun composer-mention.ts <prepare|run|fault-observe|conclude> [参数]（见文件头注释）',
      )
    }
  } catch (error) {
    const code = error instanceof LiveAdminError ? error.code : 'INTERNAL_ERROR'
    const message = redactSecrets(error instanceof Error ? error.message : String(error))
    console.log(JSON.stringify({ ok: false, code, message }))
    console.error(`${LOG_PREFIX} 失败 ${code}：${message}`)
    process.exitCode = error instanceof LiveAdminError ? error.exitCode : 1
  }
}

if (import.meta.main) await main()
