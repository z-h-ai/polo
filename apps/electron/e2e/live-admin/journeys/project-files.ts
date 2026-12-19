// 试点旅程二：项目文件（界面侧，Plan POL-327 第 5 节）。
// 四个子命令：prepare（离线生成两个文本夹具与 fixtures.json）、run（执行该账号名下
// via=run 的用例：上传→等已索引→搜索框按名称找到）、fault-observe（在故障窗口核对
// 失败徽标与重试入口，只看不点）、conclude（汇总 run 的全部结果写 ui-conclusions.json，
// 并删夹具目录）。
//
// 只引用上游卡的 ../cdp.ts 与 ../launch.ts（不改它们）；不改任何产品代码。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets；证据与夹具目录都在工作树之外。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  CdpClient,
  CdpError,
  attachMainWindow,
  clickSelector,
  evaluate,
  redactSecrets,
  screenshot,
  sleep,
  typeInto,
  waitFor,
  type CdpSession,
} from '../cdp.ts'
import {
  assertOutsideRepo,
  resolveInstanceDir,
  LiveAdminError,
  type SessionInfo,
} from '../launch.ts'

// ------------------------------------------------------------------ 常量与类型

const LOG_PREFIX = '[project-files-journey]'
const STAGING_HOSTNAME = 'staging.admin.z-h-ai.com'

/** 上传成功提示（zh-Hans.json projectContext 文案，Plan 事实表）。 */
export const UPLOADED_TOAST_TEXT = '文件已上传'
/** 失败徽标与重试菜单项的期望文字（zh-Hans.json，Plan 事实表）。 */
export const FAILED_BADGE_TEXT = '处理失败，可重试'
export const RETRY_ITEM_TEXT = '重试索引'

/** prepare 的记号（缺省当前 UTC 时间戳）；显式给时按运行编号同一规则校验。 */
export const STAMP_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export type AccountName = 'enterprise' | 'personal'

/** conclude 的阻塞类错误码（Plan 5.2）：遇到时由验收 Agent 手工把 failed 改成
 * blocked、infrastructure，脚本不自动改。LIBRARY_NOT_FOUND 与 STATE_MISSING 是
 * 环境条件（库未就绪 30 秒没出文件面板 / 状态文件缺 assets.A 的键），fault-observe
 * 与 run 都可能产生，与服务端 BLOCKING_UI_ERROR_CODES 保持同步。 */
export const BLOCKING_ERROR_CODES = [
  'ADMIN_URL_NOT_STAGING',
  'SCREEN_UNEXPECTED',
  'PROJECT_CARD_NOT_FOUND',
  'FILES_TAB_NOT_FOUND',
  'LIBRARY_BLOCKED',
  'LIBRARY_NOT_FOUND',
  'STATE_MISSING',
  'DIALOG_NOT_REACHED',
  'DIALOG_HOOK_INEFFECTIVE',
  'pc_feature_disabled',
  'pc_library_not_ready',
] as const

export interface UiStepResult {
  name: string
  passed: boolean
  code?: string
  screenshot?: string | null
  dialog_calls?: number
  toast_type?: string | null
  toast_text?: string | null
  size_text?: string | null
  elapsed_seconds?: number
  processing?: string | null
  query?: string
  rows?: number
}

export interface UiScenarioResult {
  scenario_id: string
  account: string
  passed: boolean
  steps: UiStepResult[]
}

export interface ClientCaseMeta {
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

export interface ClientCaseExpect {
  toast_type?: string
  toast_text?: string
  final_processing?: string
  processing?: string
  badge_text?: string
  retry_item_text?: string
}

export interface ClientCase {
  meta: ClientCaseMeta
  account: AccountName
  space_kind: string
  project_key?: string
  via: 'run' | 'fault-observe'
  fixture?: string
  expect: ClientCaseExpect
}

/** prepare 的产物（证据目录里的 fixtures.json）：记号、每个夹具的名字、路径、sha256。 */
export interface FixturesFile {
  schema_version: 1
  stamp: string
  fixtures_dir: string
  fixtures: Record<string, { name: string; path: string; sha256: string; bytes: number }>
}

/** fault-observe 的状态文件（上游卡取证脚本写入 <WF>/e2e-state.json）。 */
export interface FaultStateFile {
  assets?: { A?: { projectId?: string; assetId?: string; name?: string } }
}

/** fault-observe 在页面上的读数。 */
export interface FaultPageReading {
  row_found: boolean
  processing: string
  badge_text: string
  retry_item_text: string
}

export interface FaultJudgement {
  passed: boolean
  code: string | null
  asset_id: string | null
}

/** conclude 里两个 run 场景的固定前置与动作文案（Plan 第 7 节）。 */
export const SCENARIO_META: Record<string, { preconditions: string[]; actions: string[] }> = {
  'RAC-D2-01': {
    preconditions: ['以企业验收账号在隔离客户端登录', '企业项目 A 的索引库已就绪'],
    actions: ['进入项目 A 的文件视图', '点「上传」，选 acc-pf-ui-ent-<记号>.txt', '等行走到已索引', '在搜索框输入文件名'],
  },
  'RAC-D2-05': {
    preconditions: ['以个人验收账号在隔离客户端登录'],
    actions: ['进入个人项目 P 的文件视图', '点「上传」，选 acc-pf-ui-personal-<记号>.txt', '等行走到已索引', '在搜索框输入文件名'],
  },
}

// ------------------------------------------------------------------ 纯函数（单测覆盖）

/** 去掉扩展名的文件名（run 的搜索框输入）。 */
export function stripExt(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  return dot > 0 ? fileName.slice(0, dot) : fileName
}

/** 两个文本夹具的内容：一行中文藏检索词，再两行中文垫到几百字节；文件名里不出现检索词。 */
export function buildFixtureContents(stamp: string): { name: string; text: string }[] {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const term = () => `zebraquokka${Array.from({ length: 6 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')}`
  const entTerm = term()
  const personalTerm = term()
  return [
    {
      name: `acc-pf-ui-ent-${stamp}.txt`,
      text: [
        `发布验收企业项目的界面夹具：本文件内容里藏了检索词 ${entTerm}，文件名里没有它。`,
        '隔离客户端经上传对话框把本文件送进项目文件库，旅程脚本随后等行走到已索引，再在文件库的搜索框输入文件名核对能找到。',
        '本夹具由 prepare 子命令离线生成，验收收尾时随夹具目录一起删除，证据里只保留 fixtures.json 的清单。',
        '',
      ].join('\n'),
    },
    {
      name: `acc-pf-ui-personal-${stamp}.txt`,
      text: [
        `发布验收个人空间的界面夹具：本文件内容里藏了检索词 ${personalTerm}，文件名里没有它。`,
        '个人空间没有索引库就绪的门槛，上传后同样等行走到已索引，再按名称搜索核对。',
        '本夹具由 prepare 子命令离线生成，验收收尾时随夹具目录一起删除，证据里只保留 fixtures.json 的清单。',
        '',
      ].join('\n'),
    },
  ]
}

/** 用例文件校验（元数据规则照上游卡 POL-323 的索引脚本取值）；返回问题清单，空即合规。 */
export function validateClientCases(parsed: unknown): string[] {
  const issues: string[] = []
  const root = parsed as { schema_version?: unknown; cases?: unknown } | null
  if (!root || root.schema_version !== 1) issues.push('schema_version 必须是 1')
  const cases = Array.isArray(root?.cases) ? (root.cases as unknown[]) : null
  if (!cases) {
    issues.push('cases 必须是数组')
    return issues
  }
  if (cases.length !== 3) issues.push(`cases 必须 3 条，实际 ${cases.length}`)
  const scenarioSeen = new Set<string>()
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
    need(typeof meta.case_id === 'string' && /^ACC-CLIENT-PROJECT-FILES-\d{2}$/.test(meta.case_id as string), 'case_id 不是 ACC-CLIENT-PROJECT-FILES-NN')
    need(typeof meta.title === 'string' && (meta.title as string).length > 0, 'title 缺失')
    need(meta.source_card === 'POL-327', 'source_card 必须是 POL-327')
    const scenarioIds = Array.isArray(meta.scenario_ids) ? (meta.scenario_ids as unknown[]) : []
    need(scenarioIds.length > 0 && scenarioIds.every((s) => typeof s === 'string' && /^RAC-D2-\d{2}$/.test(s)), 'scenario_ids 必须是非空的 RAC-D2-NN 数组')
    need(meta.journey === 'project-file-upload', 'journey 必须是 project-file-upload')
    const tiers = Array.isArray(meta.tiers) ? (meta.tiers as unknown[]) : []
    need(tiers.length > 0 && tiers.every((t) => t === 'core-journey' || t === 'full-matrix'), 'tiers 取值必须是 core-journey 或 full-matrix')
    need(Array.isArray(meta.pages) && (meta.pages as unknown[]).length === 1 && meta.pages[0] === 'project-tab/files', 'pages 必须是 ["project-tab/files"]')
    need(Array.isArray(meta.check_types) && (meta.check_types as unknown[]).length === 1 && meta.check_types[0] === 'browser', 'check_types 必须是 ["browser"]')
    need(meta.status === 'draft', 'status 必须是 draft')
    need(meta.last_passed_commit === null, 'last_passed_commit 必须是 null')
    need(meta.last_run_environment === null, 'last_run_environment 必须是 null')
    need(c.account === 'enterprise' || c.account === 'personal', 'account 取值必须是 enterprise 或 personal')
    need(c.space_kind === 'enterprise' || c.space_kind === 'personal', 'space_kind 取值必须是 enterprise 或 personal')
    need(c.via === 'run' || c.via === 'fault-observe', 'via 取值必须是 run 或 fault-observe')
    const expect = c.expect
    if (c.via === 'run') {
      need(c.project_key === 'a' || c.project_key === 'personal', 'run 用例的 project_key 取值必须是 a 或 personal')
      need(c.fixture === 'enterprise' || c.fixture === 'personal', 'run 用例的 fixture 必须是 enterprise 或 personal')
      need(typeof expect === 'object' && expect !== null
        && typeof (expect as ClientCaseExpect).toast_type === 'string'
        && typeof (expect as ClientCaseExpect).toast_text === 'string'
        && typeof (expect as ClientCaseExpect).final_processing === 'string', 'run 用例缺 expect（toast_type/toast_text/final_processing）')
    } else {
      need(c.project_key === undefined, 'fault-observe 用例不带 project_key（项目编号来自状态文件）')
      need(c.fixture === undefined, 'fault-observe 用例不带 fixture')
      need(typeof expect === 'object' && expect !== null
        && typeof (expect as ClientCaseExpect).processing === 'string'
        && typeof (expect as ClientCaseExpect).badge_text === 'string'
        && typeof (expect as ClientCaseExpect).retry_item_text === 'string', 'fault-observe 用例缺 expect（processing/badge_text/retry_item_text）')
    }
    for (const s of scenarioIds) scenarioSeen.add(String(s))
  }
  for (const required of ['RAC-D2-01', 'RAC-D2-03', 'RAC-D2-05']) {
    if (!scenarioSeen.has(required)) issues.push(`缺场景 ${required}`)
  }
  return issues
}

/** run 只挑 via 为 run 且属于该账号的条目（fault-observe 的条目归故障窗口命令）。 */
export function selectRunCases(cases: ClientCase[], account: AccountName): ClientCase[] {
  return cases.filter((c) => c.via === 'run' && c.account === account)
}

/**
 * conclude 的汇总（纯函数）：一个场景名下所有步骤都过才是 passed；否则写齐
 * category/origin/blocking/note 四个键（错误码改 blocked 由验收 Agent 按清单手工做）。
 */
export function summarizeConclusions(
  results: Record<string, UiScenarioResult | undefined>,
  scenarioMeta: Record<string, { preconditions: string[]; actions: string[] }>,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {}
  for (const [scenarioId, result] of Object.entries(results)) {
    const meta = scenarioMeta[scenarioId] ?? { preconditions: [], actions: [] }
    const steps = result?.steps ?? []
    const passed = steps.length > 0 && steps.every((s) => s.passed)
    if (passed) {
      out[scenarioId] = {
        status: 'passed',
        source: 'live-product-experience-loop',
        preconditions: meta.preconditions,
        actions: meta.actions,
        observed: observedText(steps),
        evidence: `external/${scenarioId}/result.json`,
      }
    } else {
      const codes = steps.filter((s) => !s.passed && s.code).map((s) => s.code as string)
      out[scenarioId] = {
        status: 'failed',
        category: 'product',
        origin: 'pre_existing',
        blocking: true,
        source: 'live-product-experience-loop',
        observed: observedText(steps),
        note: codes.length > 0
          ? `未过步骤的错误码：${codes.join('、')}（是否改 blocked、infrastructure 由验收 Agent 按错误码清单手工判）`
          : '界面旅程未过，见 result.json',
        evidence: `external/${scenarioId}/result.json`,
      }
    }
  }
  return out
}

function observedText(steps: UiStepResult[]): string {
  const upload = steps.find((s) => s.name === 'upload')
  const indexed = steps.find((s) => s.name === 'indexed')
  const search = steps.find((s) => s.name === 'search')
  const parts: string[] = []
  if (upload) parts.push(upload.passed ? `提示「${upload.toast_text ?? ''}」` : `上传未过（${upload.code ?? '原因见 result.json'}）`)
  if (indexed) parts.push(indexed.passed ? `行在 ${indexed.elapsed_seconds ?? '?'} 秒后走到已索引` : `行未走到已索引（${indexed.code ?? '原因见 result.json'}）`)
  if (search) parts.push(search.passed ? '搜索框按名称命中这一行' : `搜索未命中（${search.code ?? '原因见 result.json'}）`)
  return parts.join('；') || '无步骤结果'
}

/**
 * fault-observe 的判据（纯函数）：状态文件与页面读数的组合判定。
 * 状态文件缺 assets.A 的键 → STATE_MISSING；行没找到 → ROW_NOT_FOUND；
 * 处理状态不是期望值（如轮询超时仍 processing）→ PROCESSING_NOT_EXPECTED；
 * 徽标或菜单项文字不符 → BADGE_TEXT_MISMATCH / RETRY_ITEM_TEXT_MISMATCH。
 */
export function judgeFaultObservation(
  state: FaultStateFile | null,
  reading: FaultPageReading,
  expect: { processing?: string; badge_text?: string; retry_item_text?: string } = {},
): FaultJudgement {
  const asset = state?.assets?.A
  const assetId = typeof asset?.assetId === 'string' ? asset.assetId : null
  if (!asset || !asset.projectId || !assetId || !asset.name) {
    return { passed: false, code: 'STATE_MISSING', asset_id: assetId }
  }
  if (!reading.row_found) {
    return { passed: false, code: 'ROW_NOT_FOUND', asset_id: assetId }
  }
  if (reading.processing !== (expect.processing ?? 'failed')) {
    return { passed: false, code: 'PROCESSING_NOT_EXPECTED', asset_id: assetId }
  }
  if (reading.badge_text !== (expect.badge_text ?? FAILED_BADGE_TEXT)) {
    return { passed: false, code: 'BADGE_TEXT_MISMATCH', asset_id: assetId }
  }
  if (reading.retry_item_text !== (expect.retry_item_text ?? RETRY_ITEM_TEXT)) {
    return { passed: false, code: 'RETRY_ITEM_TEXT_MISMATCH', asset_id: assetId }
  }
  return { passed: true, code: null, asset_id: assetId }
}

/**
 * run 搜索步的错误码（纯函数，映射与 README 错误码表保持一致）：空态 →
 * SEARCH_EMPTY_FILTERED；行数不是 1 → SEARCH_ROWS_UNEXPECTED；恰好一行但
 * 不是本文件 → SEARCH_ROW_MISMATCH。返回 undefined 即通过（恰好一行且是
 * 这个文件、没有空态）。
 */
export function searchStepCode(search: SearchReading, fileName: string): string | undefined {
  const exactRow = search.rows === 1 && (search.titles[0] ?? '') === fileName
  if (exactRow && !search.empty_filtered) return undefined
  if (search.empty_filtered) return 'SEARCH_EMPTY_FILTERED'
  if (search.rows !== 1) return 'SEARCH_ROWS_UNEXPECTED'
  return 'SEARCH_ROW_MISMATCH'
}

/** 删夹具（conclude 收尾）：只删 fixtures.json 里登记的两个夹具文件再 rmdir，不递归
 * 强删——目录里出现别的文件时保留现场。 */
export function removeFixtureFiles(fixtures: FixturesFile): { filesGone: boolean; dirGone: boolean } {
  const names = Object.values(fixtures.fixtures ?? {}).map((f) => f.name)
  for (const name of names) {
    try { rmSync(join(fixtures.fixtures_dir, name), { force: true }) } catch { /* 单个失败继续 */ }
  }
  try { rmdirSync(fixtures.fixtures_dir) } catch { /* 目录里还有别的文件：保留现场 */ }
  const filesGone = names.every((name) => !existsSync(join(fixtures.fixtures_dir, name)))
  return { filesGone, dirGone: !existsSync(fixtures.fixtures_dir) }
}

/**
 * run/fault-observe 开始时的会话地址核对（纯函数）：主机名必须是预发；假服务实例
 * （admin_url_source 为 fake-admin）只放行回环主机名（127.0.0.1、localhost、[::1]）——
 * 负向冒烟要能连上主窗口走到屏幕识别（Plan 施工顺序 4 与命令块二期望 6），
 * 但 fake-admin 实例的地址若是别的机器名同样不算可放行的会话。
 */
export function isStagingSessionLike(session: Pick<SessionInfo, 'admin_url' | 'admin_url_source'>): boolean {
  let hostname = ''
  try {
    hostname = new URL(session.admin_url).hostname
  } catch {
    return false
  }
  const loopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
  if (session.admin_url_source === 'fake-admin') return loopback
  return hostname === STAGING_HOSTNAME
}

// ------------------------------------------------------------------ 小工具

function info(message: string): void {
  console.error(`${LOG_PREFIX} ${message}`)
}

/** 落盘统一走这里：0600、先过上游卡的 redactSecrets。 */
function writePrivateText(file: string, text: string): void {
  writeFileSync(file, redactSecrets(text), { mode: 0o600 })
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

function readSession(repoRoot: string, instance: number): { session: SessionInfo; instanceDir: string; runDir: string } {
  const instanceDir = resolveInstanceDir(repoRoot, instance)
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

/** 公共规则：核对会话 admin_url。主机名是预发放行；假服务实例（admin_url_source 为
 * fake-admin）也放行，负向冒烟要能走到屏幕识别；其余 ADMIN_URL_NOT_STAGING 退出 1。 */
function requireStagingSession(session: SessionInfo): void {
  if (isStagingSessionLike(session)) return
  let host = ''
  try { host = new URL(session.admin_url).hostname } catch { host = '' }
  throw new LiveAdminError(
    'ADMIN_URL_NOT_STAGING',
    `会话 admin_url 主机名是 ${host || '(不可解析)'}，不是 ${STAGING_HOSTNAME}（admin_url_source=${session.admin_url_source}）`,
    1,
  )
}

function readFixturesJson(evidenceDir: string): FixturesFile | null {
  try {
    const parsed = JSON.parse(readFileSync(join(evidenceDir, 'fixtures.json'), 'utf8')) as FixturesFile
    return parsed && typeof parsed === 'object' && parsed.fixtures && parsed.fixtures_dir ? parsed : null
  } catch {
    return null
  }
}

function loadClientCases(): ClientCase[] {
  const file = join(import.meta.dir, 'cases', 'project-files.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new LiveAdminError('CASES_INVALID', `用例文件读不到：${file}（${error instanceof Error ? error.message : String(error)}）`, 1)
  }
  const issues = validateClientCases(parsed)
  if (issues.length > 0) {
    throw new LiveAdminError('CASES_INVALID', `用例文件不合规（${file}）：${issues.join('；')}`, 1)
  }
  return (parsed as { cases: ClientCase[] }).cases
}

/** 资源登记文件的缺省路径：环境变量 POLO_ACCEPTANCE_RESOURCES_FILE 优先（与服务端
 * 同名变量对齐），没设就是服务端的缺省位置。 */
function resourcesFilePath(resourcesFlag: string | undefined): string {
  return (
    resourcesFlag?.trim() ||
    process.env.POLO_ACCEPTANCE_RESOURCES_FILE?.trim() ||
    join(homedir(), '.config', 'polo-admin', 'acceptance', 'acceptance-resources.json')
  )
}

/** 资源登记文件里的项目编号映射（projectFiles.projects）。文件读不到、不是 JSON、
 * 或本账号用例需要的 project_key 缺一，都以 RESOURCES_MISSING 退出 1——循环前早退。 */
function loadProjectIds(resourcesFile: string, neededKeys: readonly string[]): Record<string, string> {
  let parsed: { projectFiles?: { projects?: Record<string, string> } }
  try {
    parsed = JSON.parse(readFileSync(resourcesFile, 'utf8'))
  } catch (error) {
    throw new LiveAdminError(
      'RESOURCES_MISSING',
      `资源登记文件读不到或不是合法 JSON：${resourcesFile}（${error instanceof Error ? error.message : String(error)}；先跑服务端 setup）`,
      1,
    )
  }
  const projects = parsed.projectFiles?.projects ?? {}
  const missing = neededKeys.filter((key) => !projects[key])
  if (missing.length > 0) {
    throw new LiveAdminError(
      'RESOURCES_MISSING',
      `资源登记文件缺 projectFiles.projects 的 ${missing.join('、')}：${resourcesFile}（先跑服务端 setup）`,
      1,
    )
  }
  info(`资源登记文件 ${resourcesFile}：项目编号 ${Object.keys(projects).length > 0 ? Object.keys(projects).join('、') : '(缺)'}`)
  return projects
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

// ------------------------------------------------------------------ 导航（openFilesView）

async function detectScreen(session: CdpSession): Promise<'home' | 'space-select' | null> {
  const which = await evaluate<string>(session, `(() => {
    // POO-430 Fix-B：home-apps-title 相位面下不渲染，落点判定改首页根节点。
    if (document.querySelector('[data-testid="home-apps-hub"]')) return 'home';
    if (document.querySelector('[data-testid="product-space-select-screen"]')) return 'space-select';
    return '';
  })()`).catch(() => '')
  return which === 'home' ? 'home' : which === 'space-select' ? 'space-select' : null
}

/**
 * 导航函数（Plan 5.1）：主页或空间选择界面 → 空间选择 → 主页项目卡片 → 文件页签 →
 * 文件列表面板；企业空间再等上传按钮可点（索引库就绪前它带 disabled）。
 * 同一实例连续跑多条用例时已在项目页内：直接从找「文件」页签开始。
 * requireUploadEnabled=false（fault-observe）时不等上传按钮——它不上传，只读一次
 * 可点状态记进读数，索引库未就绪也继续走它自己的判据；返回按钮可点状态
 * （null 表示本次导航不涉及）。
 */
async function openFilesView(
  session: CdpSession,
  projectKey: string,
  spaceKind: string,
  projects: Record<string, string>,
  shoot: (label: string) => Promise<string | null>,
  opts: { requireUploadEnabled?: boolean } = {},
): Promise<{ upload_button_enabled: boolean | null }> {
  const requireUploadEnabled = opts.requireUploadEnabled ?? true
  const inProject = await evaluate<boolean>(session, `Boolean(document.querySelector('[data-testid="project-tab-sidebar-header"]'))`).catch(() => false)
  if (!inProject) {
    // 1) 30 秒内等主页或空间选择界面出现。
    let screen = await pollFor(() => detectScreen(session), 30000)
    if (screen === 'space-select') {
      await clickSelector(session, `[data-testid="product-space-select-item"][data-space-kind=${JSON.stringify(spaceKind)}]`, 10000)
      await clickSelector(session, '[data-testid="product-space-select-confirm"]', 10000)
      screen = await pollFor(() => detectScreen(session), 30000)
    }
    if (screen !== 'home') {
      await shoot('failed-screen-unexpected')
      throw new LiveAdminError('SCREEN_UNEXPECTED', '30 秒内没有出现主页或空间选择界面', 1)
    }
    // 2) 60 秒内等目标项目的卡片（属性名叫空间，值其实是项目编号），没有就报 PROJECT_CARD_NOT_FOUND。
    const projectId = projects[projectKey]
    if (!projectId) {
      throw new LiveAdminError('PROJECT_ID_MISSING', `资源登记文件里没有 ${projectKey} 的项目编号（projectFiles.projects）`, 1)
    }
    const cardSelector = `[data-testid="home-project-card"][data-product-space-id=${JSON.stringify(projectId)}]`
    const cardThere = await pollFor(
      () => evaluate<boolean>(session, `Boolean(document.querySelector(${JSON.stringify(cardSelector)}))`).catch(() => false),
      60000,
      400,
    )
    if (!cardThere) {
      await shoot('failed-project-card-not-found')
      throw new LiveAdminError('PROJECT_CARD_NOT_FOUND', `主页上没有项目编号 ${projectId} 的项目卡片（60 秒）`, 1)
    }
    await clickSelector(session, cardSelector, 60000)
  }
  // 3) 60 秒内等「文件」页签；找不到截图并报 FILES_TAB_NOT_FOUND，找到就点。
  const tabThere = await pollFor(
    () => evaluate<boolean>(session, `Boolean(document.querySelector('[data-testid="pc-tab-files"]'))`).catch(() => false),
    60000,
    400,
  )
  if (!tabThere) {
    await shoot('failed-files-tab-not-found')
    throw new LiveAdminError('FILES_TAB_NOT_FOUND', '项目会话头部没有「文件」页签（60 秒）', 1)
  }
  await clickSelector(session, '[data-testid="pc-tab-files"]', 15000)
  // 4) 30 秒内等文件列表面板；先出现 pc-library-blocked 就报 LIBRARY_BLOCKED（阻塞）。
  const deadline = Date.now() + 30000
  let libraryReady = false
  while (Date.now() < deadline) {
    const blocked = await evaluate<boolean>(session, `Boolean(document.querySelector('[data-testid="pc-library-blocked"]'))`).catch(() => false)
    if (blocked) {
      await shoot('failed-library-blocked')
      throw new LiveAdminError('LIBRARY_BLOCKED', '文件面板显示被拦截（pc-library-blocked）', 1)
    }
    libraryReady = await evaluate<boolean>(session, `Boolean(document.querySelector('[data-testid="pc-library"]'))`).catch(() => false)
    if (libraryReady) break
    await sleep(400)
  }
  if (!libraryReady) {
    await shoot('failed-library-not-found')
    throw new LiveAdminError('LIBRARY_NOT_FOUND', '30 秒内没有出现文件列表面板（pc-library）', 1)
  }
  // 5) 企业空间：run 用例等 60 秒上传按钮可点（索引库就绪前它带 disabled）；
  //    fault-observe 不上传，只读一次状态记录，不等它，继续走观察判据。
  if (spaceKind !== 'enterprise') return { upload_button_enabled: null }
  if (requireUploadEnabled) {
    const enabled = await pollFor(
      () => evaluate<boolean>(session, `(() => {
        const el = document.querySelector('[data-testid="pc-upload-button"]');
        return Boolean(el && !el.hasAttribute('disabled') && el.getBoundingClientRect().width > 0);
      })()`).catch(() => false),
      60000,
      500,
    )
    if (!enabled) {
      await shoot('failed-upload-button-disabled')
      throw new LiveAdminError('UPLOAD_BUTTON_NOT_ENABLED', '企业空间的上传按钮 60 秒内没有变为可点（索引库可能未就绪）', 1)
    }
    return { upload_button_enabled: true }
  }
  const enabledNow = await evaluate<boolean>(session, `(() => {
    const el = document.querySelector('[data-testid="pc-upload-button"]');
    return Boolean(el && !el.hasAttribute('disabled') && el.getBoundingClientRect().width > 0);
  })()`).catch(() => false)
  info(`fault-observe：上传按钮可点=${enabledNow ? '是' : '否'}（不上传，不等待，继续观察判据）`)
  return { upload_button_enabled: enabledNow }
}

/** 重新加载函数（Plan 5.1）：点消息页签，等 2 秒，再点文件页签，等文件列表面板。 */
async function reloadFilesView(session: CdpSession): Promise<void> {
  await clickSelector(session, '[data-testid="pc-tab-messages"]', 15000)
  await sleep(2000)
  await clickSelector(session, '[data-testid="pc-tab-files"]', 15000)
  await waitFor(session, '文件列表面板', 30000, `Boolean(document.querySelector('[data-testid="pc-library"]'))`, 400)
}

// ------------------------------------------------------------------ 行读数（findRow）与搜索读数

export interface RowReading {
  found: boolean
  row_testid: string | null
  processing: string | null
  status_text: string
  title: string | null
}

/** 找行函数（Plan 5.1）：在 pc-list 里找 [title="<文件名>"]，向上取
 * data-testid^="pc-asset-row-" 的祖先行，返回它的 data-testid、data-processing、
 * 状态徽标文字（没有徽标就是空串）。 */
async function findRow(session: CdpSession, fileName: string): Promise<RowReading> {
  // 文件名只含 prepare 控制的安全字符；JSON.stringify 出带双引号的 CSS 属性值。
  const selector = `[title=${JSON.stringify(fileName)}]`
  return await evaluate<RowReading>(session, `(() => {
    const list = document.querySelector('[data-testid="pc-list"]');
    if (!list) return { found: false, row_testid: null, processing: null, status_text: '', title: null };
    const target = list.querySelector(${JSON.stringify(selector)});
    if (!target) return { found: false, row_testid: null, processing: null, status_text: '', title: null };
    const row = target.closest('[data-testid^="pc-asset-row-"]');
    if (!row) return { found: false, row_testid: null, processing: null, status_text: '', title: target.getAttribute('title') };
    const badge = row.querySelector('[data-testid^="pc-asset-status-"]');
    return {
      found: true,
      row_testid: row.getAttribute('data-testid'),
      processing: row.getAttribute('data-processing'),
      status_text: badge ? (badge.textContent ?? '').trim() : '',
      title: target.getAttribute('title'),
    };
  })()`).catch(() => ({ found: false, row_testid: null, processing: null, status_text: '', title: null }))
}

export interface SearchReading {
  rows: number
  empty_filtered: boolean
  titles: string[]
}

/** 搜索后的列表读数：行数、是否空态、每行的 title。 */
async function readSearchResults(session: CdpSession): Promise<SearchReading> {
  return await evaluate<SearchReading>(session, `(() => {
    const list = document.querySelector('[data-testid="pc-list"]');
    const rows = list ? Array.from(list.querySelectorAll('[data-testid^="pc-asset-row-"]')) : [];
    return {
      rows: rows.length,
      empty_filtered: Boolean(document.querySelector('[data-testid="pc-empty-filtered"]')),
      titles: rows.map((r) => { const t = r.querySelector('[title]'); return t ? t.getAttribute('title') : '' }),
    };
  })()`).catch(() => ({ rows: -1, empty_filtered: false, titles: [] }))
}

// ------------------------------------------------------------------ 上传（uploadViaDialog）

interface ToastReading {
  type: string | null
  text: string | null
}

async function probeToast(session: CdpSession): Promise<ToastReading | null> {
  return await evaluate<ToastReading | null>(session, `(() => {
    const toast = document.querySelector('[data-sonner-toast]');
    if (!toast) return null;
    return { type: toast.getAttribute('data-type'), text: ((toast.querySelector('[data-title]')?.textContent) ?? toast.textContent ?? '').trim() };
  })()`).catch(() => null)
}

/**
 * 上传函数（Plan 5.1 六步）：等提示清空 → 写应答文件、记调用日志行数 → 上传入口 →
 * 智能选文件、读大小文字 → 核对调用日志 → 提交后 90 秒内等提示并立刻截图。
 */
async function uploadViaDialog(
  session: CdpSession,
  filePath: string,
  runDir: string,
  shoot: (label: string) => Promise<string | null>,
): Promise<{ toast_type: string | null; toast_text: string | null; dialog_calls: number; screenshot: string | null; size_text: string | null }> {
  // 1) 等提示清空（最多 12 秒），免得读到上一条残留的提示；仍有残留就以
  //    TOAST_NOT_CLEARED 失败——继续走会把上一条提示误读成本次上传的结果。
  const clearDeadline = Date.now() + 12000
  let toastCleared = false
  while (Date.now() < clearDeadline) {
    const busy = await evaluate<boolean>(session, `Boolean(document.querySelector('[data-sonner-toast]'))`).catch(() => true)
    if (!busy) {
      toastCleared = true
      break
    }
    await sleep(300)
  }
  if (!toastCleared) {
    throw new LiveAdminError('TOAST_NOT_CLEARED', '12 秒后仍有上一条提示残留，为免误读跳过本次上传', 1)
  }
  // 2) 写应答文件（主进程在对话框被调起时才读它）、记调用日志行数。
  const answerFile = join(runDir, 'open-dialog-answer.json')
  writePrivateText(answerFile, `${JSON.stringify({ filePaths: [filePath] })}\n`)
  const callsFile = join(runDir, 'open-dialog-calls.jsonl')
  const callsBefore = countLines(callsFile)
  try {
    // 3) 上传入口：上传按钮可用时点它，列表为空时点空状态的上传按钮；30 秒内等上传对话框。
    const hasButton = await evaluate<boolean>(session, `(() => {
      const el = document.querySelector('[data-testid="pc-upload-button"]');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    })()`).catch(() => false)
    await clickSelector(session, hasButton ? '[data-testid="pc-upload-button"]' : '[data-testid="pc-empty-upload"]', 15000)
    await waitFor(session, '上传对话框', 30000, `Boolean(document.querySelector('[data-testid="pc-upload-dialog"]'))`, 300)
    // 4) 点「智能识别」选文件入口，30 秒内等文件摘要，读大小文字。
    await clickSelector(session, '[data-testid="pc-upload-pick-smart"]', 15000)
    await waitFor(session, '上传文件摘要', 30000, `Boolean(document.querySelector('[data-testid="pc-upload-file-summary"]'))`, 300)
    const sizeText = await evaluate<string>(session, `(() => {
      const el = document.querySelector('[data-testid="pc-upload-size"]');
      return el ? (el.textContent ?? '').trim() : '';
    })()`).catch(() => '')
    // 5) 调用日志恰好多一行且 scripted 为 true，否则报 DIALOG_NOT_REACHED。
    const newCalls = readCallsAfter(callsFile, callsBefore)
    const scripted = newCalls.length === 1 && newCalls[0]?.scripted === true
    if (!scripted) {
      throw new LiveAdminError('DIALOG_NOT_REACHED', `文件对话框没有被包装入口应答（调用日志新增 ${newCalls.length} 行）`, 1)
    }
    // 6) 点提交；90 秒内每 200 毫秒看一次提示，出现就读类型与标题文字并立刻截图。
    await clickSelector(session, '[data-testid="pc-upload-submit"]', 15000)
    const deadline = Date.now() + 90000
    let toast: ToastReading | null = null
    let shot: string | null = null
    while (Date.now() < deadline) {
      toast = await probeToast(session)
      if (toast) {
        shot = await shoot('01-uploaded')
        break
      }
      await sleep(200)
    }
    if (!toast) {
      throw new LiveAdminError('UPLOAD_TOAST_MISSING', '90 秒内没有等到上传提示', 1)
    }
    return { toast_type: toast.type, toast_text: toast.text, dialog_calls: 1, screenshot: shot, size_text: sizeText || null }
  } finally {
    // 上传这一步无论成否都结束了对原生对话框的应答：删掉应答文件，免得本实例
    // 后续被调起的真实对话框被它误应答。
    try { rmSync(answerFile, { force: true }) } catch { /* 清理失败不阻断 */ }
  }
}

// ------------------------------------------------------------------ prepare

async function cmdPrepare(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const fixturesDirFlag = flags.get('fixtures-dir')?.trim() || undefined
  const stampFlag = flags.get('stamp')?.trim() || undefined
  const stamp = stampFlag ?? defaultStamp()
  if (!STAMP_PATTERN.test(stamp)) {
    throw new LiveAdminError('USAGE_ERROR', `--stamp 只接受字母数字开头的字母数字、点、下划线、连字符（最长 128），收到：${stamp}`, 2)
  }

  const repoRoot = defaultRepoRoot()
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
  // 缺省夹具目录：<POLO_LIVE_ADMIN_BASE 或系统临时目录/polo-ai-e2e>/fixtures/<记号>/。
  const fixturesDir = resolve(fixturesDirFlag ?? join(fixturesBaseDir(), stamp))
  assertOutsideRepo(fixturesDir, repoRoot, '夹具目录')

  mkdirSync(fixturesDir, { recursive: true, mode: 0o700 })
  const fixtures: FixturesFile['fixtures'] = {}
  for (const fixture of buildFixtureContents(stamp)) {
    const file = join(fixturesDir, fixture.name)
    const bytes = Buffer.from(fixture.text, 'utf8')
    writeFileSync(file, bytes, { mode: 0o600 })
    fixtures[fixture.name.startsWith('acc-pf-ui-ent-') ? 'enterprise' : 'personal'] = {
      name: fixture.name,
      path: file,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
    }
  }
  const fixturesFile: FixturesFile = { schema_version: 1, stamp, fixtures_dir: fixturesDir, fixtures }
  const fixturesJsonPath = join(evidenceDir, 'fixtures.json')
  writePrivateText(fixturesJsonPath, `${JSON.stringify(fixturesFile, null, 2)}\n`)
  console.log(JSON.stringify({
    ok: true,
    stamp,
    fixtures_dir: fixturesDir,
    fixtures: Object.fromEntries(Object.entries(fixtures).map(([key, f]) => [key, { name: f.name, path: f.path, sha256: f.sha256, bytes: f.bytes }])),
    evidence: fixturesJsonPath,
  }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ run：逐用例执行

interface RunContext {
  evidenceDir: string
  scenarioDir: string
  runDir: string
  projects: Record<string, string>
  fixtures: FixturesFile
  shoot: (label: string) => Promise<string | null>
  /** 当前执行到的步骤名与已累计的步骤结果（同一数组引用）：兜底失败记录把
   * 失败步骤追加进既有 steps，截图按 failed-<步骤名>.png 命名，不再一律写
   * journey、也不再整份替换。 */
  stepTracker: { currentStep: string; steps: UiStepResult[] }
}

function resultStepsPass(steps: UiStepResult[]): boolean {
  return steps.length > 0 && steps.every((s) => s.passed)
}

/** 写场景的 result.json（整份替换：本卡一个场景只归一个账号）。 */
function writeRunResult(scenarioDir: string, scenarioId: string, account: AccountName, steps: UiStepResult[]): UiScenarioResult {
  const result: UiScenarioResult = { scenario_id: scenarioId, account, passed: resultStepsPass(steps), steps }
  writePrivateText(join(scenarioDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
  return result
}

/** 等行走到已索引：上传成功后先读一次，之后每 20 秒重新加载文件页再读，最多 180 秒
 * （Plan 5.2）。中途走到 failed / unsupported 提前终止。 */
async function waitUntilIndexed(
  session: CdpSession,
  fileName: string,
  shoot: (label: string) => Promise<string | null>,
): Promise<{ step: UiStepResult }> {
  const startedAt = Date.now()
  const deadline = startedAt + 180000
  let last: RowReading | null = null
  for (;;) {
    last = await findRow(session, fileName)
    if (last.found && last.processing === 'indexed') {
      const elapsed = Math.round((Date.now() - startedAt) / 1000)
      const shot = await shoot('02-indexed')
      return {
        step: {
          name: 'indexed',
          passed: true,
          elapsed_seconds: elapsed,
          processing: last.processing,
          screenshot: shot,
        },
      }
    }
    if (last.found && (last.processing === 'failed' || last.processing === 'unsupported')) {
      const shot = await shoot('failed-indexed')
      return {
        step: {
          name: 'indexed',
          passed: false,
          code: last.processing === 'failed' ? 'PROCESSING_FAILED' : 'PROCESSING_UNSUPPORTED',
          processing: last.processing,
          screenshot: shot,
        },
      }
    }
    if (Date.now() >= deadline) break
    await sleep(20000)
    await reloadFilesView(session)
  }
  const shot = await shoot('failed-indexed')
  return {
    step: {
      name: 'indexed',
      passed: false,
      code: last?.found ? 'INDEXED_TIMEOUT' : 'ROW_NOT_FOUND',
      processing: last?.processing ?? null,
      screenshot: shot,
    },
  }
}

async function executeRunCase(main: CdpSession, testCase: ClientCase, ctx: RunContext): Promise<UiStepResult[]> {
  const fixtureKey = testCase.fixture as string
  const fixture = ctx.fixtures.fixtures[fixtureKey]
  if (!fixture || !existsSync(fixture.path)) {
    throw new LiveAdminError('FIXTURE_MISSING', `fixtures.json 里没有夹具 ${fixtureKey} 或文件不存在（先跑 prepare）`, 1)
  }
  const fileName = fixture.name
  const query = stripExt(fileName)
  // 与 ctx.stepTracker.steps 同一引用：中途抛错时已完成的步骤能带回外层的兜底记录。
  const steps = ctx.stepTracker.steps

  // 步骤 1 upload：导航到文件页 → 对话框上传 → 提示与判据。
  ctx.stepTracker.currentStep = 'upload'
  await openFilesView(main, testCase.project_key as string, testCase.space_kind, ctx.projects, ctx.shoot)
  const upload = await uploadViaDialog(main, fixture.path, ctx.runDir, ctx.shoot)
  const expect = testCase.expect ?? {}
  const uploadOk = upload.toast_type === (expect.toast_type ?? 'success') && upload.toast_text === (expect.toast_text ?? UPLOADED_TOAST_TEXT)
  steps.push({
    name: 'upload',
    passed: uploadOk,
    code: uploadOk
      ? undefined
      : upload.toast_text === null ? 'UPLOAD_TOAST_MISSING' : upload.toast_text !== (expect.toast_text ?? UPLOADED_TOAST_TEXT) ? 'TOAST_TEXT_MISMATCH' : 'TOAST_TYPE_MISMATCH',
    dialog_calls: upload.dialog_calls,
    toast_type: upload.toast_type,
    toast_text: upload.toast_text,
    size_text: upload.size_text,
    screenshot: upload.screenshot,
  })
  if (!upload.toast_text) throw new LiveAdminError('UPLOAD_TOAST_MISSING', '上传后没有等到提示（不计入后续步骤）', 1)

  // 步骤 2 indexed：每 20 秒重新加载文件页再读，最多 180 秒。
  ctx.stepTracker.currentStep = 'indexed'
  const indexed = await waitUntilIndexed(main, fileName, ctx.shoot)
  steps.push(indexed.step)

  // 步骤 3 search：往搜索框输入去掉扩展名的文件名，等 3 秒，恰好一行且是这个文件。
  ctx.stepTracker.currentStep = 'search'
  await typeInto(main, '[data-testid="pc-search"]', query, 15000)
  await sleep(3000)
  const search = await readSearchResults(main)
  const shot = await ctx.shoot('03-search')
  const code = searchStepCode(search, fileName)
  steps.push({
    name: 'search',
    passed: code === undefined,
    code,
    query,
    rows: search.rows,
    screenshot: shot,
  })
  return steps
}

async function cmdRun(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const accountRaw = requireFlag(flags, 'account')
  if (accountRaw !== 'enterprise' && accountRaw !== 'personal') {
    throw new LiveAdminError('USAGE_ERROR', `--account 只接受 enterprise 与 personal，收到：${accountRaw}`, 2)
  }
  const account = accountRaw as AccountName
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99999)
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const resourcesFlag = flags.get('resources')?.trim() || undefined

  const repoRoot = defaultRepoRoot()
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })

  // 公共规则：会话的 admin_url 主机名必须是预发（假服务实例放行，见 isStagingSessionLike）。
  const { session, runDir } = readSession(repoRoot, instance)
  requireStagingSession(session)

  // 循环前早退：用例、资源、fixtures.json 与夹具文件备不齐就不进循环。
  const cases = loadClientCases()
  const selected = selectRunCases(cases, account)
  if (selected.length === 0) {
    throw new LiveAdminError('NO_CASES_FOR_ACCOUNT', `用例文件里没有 ${account} 名下 via=run 的用例`, 1)
  }
  const resourcesFile = resourcesFilePath(resourcesFlag)
  const neededProjectKeys = [...new Set(selected.map((c) => c.project_key as string))]
  const projects = loadProjectIds(resourcesFile, neededProjectKeys)

  const fixtures = readFixturesJson(evidenceDir)
  if (!fixtures) {
    throw new LiveAdminError('FIXTURES_MISSING', `证据目录里没有 fixtures.json（先跑 prepare）：${evidenceDir}`, 1)
  }
  assertOutsideRepo(fixtures.fixtures_dir, repoRoot, '夹具目录')
  const missingFixtures = selected
    .map((c) => c.fixture as string)
    .filter((key, index, all) => all.indexOf(key) === index)
    .filter((key) => {
      const entry = fixtures.fixtures[key]
      return !entry || !existsSync(entry.path)
    })
  if (missingFixtures.length > 0) {
    throw new LiveAdminError('FIXTURE_MISSING', `夹具缺文件：${missingFixtures.join('、')}（目录 ${fixtures.fixtures_dir}；先跑 prepare）`, 1)
  }

  const cdp = await CdpClient.connect(session.cdp_ws_url, 15000)
  let ownFailures = 0
  const scenarioStatuses: { scenario_id: string; passed: boolean }[] = []
  try {
    const main = await attachMainWindow(cdp, 60000)
    const shoot = (scenarioDir: string) => async (label: string): Promise<string | null> => {
      const file = join(scenarioDir, `${label}.png`)
      try {
        await screenshot(main, file)
        return basename(file)
      } catch {
        return null
      }
    }
    for (const testCase of selected) {
      const scenarioId = testCase.meta.scenario_ids[0] as string
      const scenarioDir = join(evidenceDir, scenarioId)
      mkdirSync(scenarioDir, { recursive: true, mode: 0o700 })
      const stepTracker: { currentStep: string; steps: UiStepResult[] } = { currentStep: 'journey', steps: [] }
      let steps: UiStepResult[] = []
      try {
        steps = await executeRunCase(main, testCase, {
          evidenceDir,
          scenarioDir,
          runDir,
          projects,
          fixtures,
          shoot: shoot(scenarioDir),
          stepTracker,
        })
      } catch (error) {
        const code = error instanceof LiveAdminError ? error.code : error instanceof CdpError ? 'STEP_TIMEOUT' : 'STEP_FAILED'
        const message = error instanceof Error ? error.message : String(error)
        // 失败步骤追加进既有步骤（executeRunCase 半路抛错时已完成的步骤保留在
        // stepTracker.steps 里），截图按 failed-<步骤名>.png 命名。
        const stepName = stepTracker.currentStep
        const shot = await shoot(scenarioDir)(`failed-${stepName}`).catch(() => null)
        steps = [...stepTracker.steps, { name: stepName, passed: false, code, screenshot: shot }]
        info(`场景 ${scenarioId} 未过（${code}，步骤 ${stepName}）：${redactSecrets(message)}`)
      }
      const merged = writeRunResult(scenarioDir, scenarioId, account, steps)
      scenarioStatuses.push({ scenario_id: scenarioId, passed: merged.passed })
      if (!merged.passed) ownFailures += 1
    }
  } finally {
    cdp.close()
  }

  console.log(JSON.stringify({ ok: ownFailures === 0, account, ran: selected.length, failed: ownFailures, scenarios: scenarioStatuses }))
  process.exitCode = ownFailures === 0 ? 0 : 1
}

// ------------------------------------------------------------------ fault-observe

async function pressEscape(session: CdpSession): Promise<void> {
  const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }
  await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key }, session.sessionId)
  await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, session.sessionId)
}

async function cmdFaultObserve(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99999)
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const stateFile = resolve(requireFlag(flags, 'state'))

  const repoRoot = defaultRepoRoot()
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const observeDir = join(evidenceDir, 'fault-observe')
  mkdirSync(observeDir, { recursive: true, mode: 0o700 })

  // 公共规则：会话地址核对（与 run 同一条）。
  const { session } = readSession(repoRoot, instance)
  requireStagingSession(session)

  // 读用例文件里 via=fault-observe 条目的期望。
  const cases = loadClientCases()
  const foCase = cases.find((c) => c.via === 'fault-observe')
  if (!foCase) {
    throw new LiveAdminError('CASES_INVALID', '用例文件里没有 via=fault-observe 的条目', 1)
  }
  const expect = foCase.expect ?? {}

  // 读状态文件（上游卡取证脚本写的 e2e-state.json）。
  let state: FaultStateFile | null = null
  try {
    state = JSON.parse(readFileSync(stateFile, 'utf8')) as FaultStateFile
  } catch {
    state = null
  }
  const asset = state?.assets?.A
  const projectId = typeof asset?.projectId === 'string' ? asset.projectId : ''
  const assetId = typeof asset?.assetId === 'string' ? asset.assetId : ''
  const assetName = typeof asset?.name === 'string' ? asset.name : ''

  const screenshots: string[] = []
  let processing = ''
  let badgeText = ''
  let retryItemText = ''
  let rowFound = false
  let uploadButtonEnabled: boolean | null = null

  const cdp = await CdpClient.connect(session.cdp_ws_url, 15000)
  try {
    const main = await attachMainWindow(cdp, 60000)
    const snap = async (label: string): Promise<string | null> => {
      const file = join(observeDir, `${label}.png`)
      try {
        await screenshot(main, file)
        return basename(file)
      } catch {
        return null
      }
    }

    // 1) 导航到「索引故障验收」项目的文件页（项目编号取自状态文件的 assets.A.projectId）。
    // fault-observe 不上传：不等上传按钮，库未就绪也继续走观察判据。
    if (!projectId) {
      throw new LiveAdminError('STATE_MISSING', `状态文件缺 assets.A.projectId：${stateFile}`, 1)
    }
    const nav = await openFilesView(main, 'A', foCase.space_kind, { A: projectId }, snap, { requireUploadEnabled: false })
    uploadButtonEnabled = nav.upload_button_enabled

    // 2) 找 assets.A.name 的行；还是 processing 时每 20 秒重新加载一次，最多 3 分钟。
    if (!assetName) {
      throw new LiveAdminError('STATE_MISSING', `状态文件缺 assets.A.name：${stateFile}`, 1)
    }
    const deadline = Date.now() + 180000
    for (;;) {
      const row = await findRow(main, assetName)
      rowFound = row.found
      processing = row.processing ?? ''
      badgeText = row.status_text
      if (rowFound && processing !== 'processing') break
      if (Date.now() >= deadline) break
      await sleep(20000)
      await reloadFilesView(main)
    }
    if (!rowFound) {
      await snap('failed-row-not-found')
      throw new LiveAdminError('ROW_NOT_FOUND', `文件列表里没有 ${assetName} 的行`, 1)
    }

    // 3) 核对失败徽标并截图。
    const shotBadge = await snap('01-failed-badge')
    if (shotBadge) screenshots.push(shotBadge)

    // 4) 点行尾菜单，10 秒内等「重试索引」项，读文字并截图；发送 Esc 关掉菜单再截一张。
    await clickSelector(main, `[data-testid="pc-asset-menu-${assetId}"]`, 15000)
    const retrySelector = `[data-testid="pc-asset-action-index-retry-${assetId}"]`
    const retryThere = await pollFor(
      () => evaluate<string | null>(main, `(() => {
        const el = document.querySelector(${JSON.stringify(retrySelector)});
        return el ? (el.textContent ?? '').trim() : null;
      })()`).catch(() => null),
      10000,
      300,
    )
    retryItemText = retryThere ?? ''
    const shotRetry = await snap('02-retry-item')
    if (shotRetry) screenshots.push(shotRetry)
    await pressEscape(main)
    await sleep(500)
    const shotClosed = await snap('03-menu-closed')
    if (shotClosed) screenshots.push(shotClosed)
  } catch (error) {
    // 任何一步失败：能连上主窗口就补一张现场截图，照常落一份未过的 result.json。
    try {
      const main = await attachMainWindow(cdp, 5000)
      await screenshot(main, join(observeDir, 'failed-observe.png'))
    } catch { /* 截图失败不掩盖原错误 */ }
    const code = error instanceof LiveAdminError ? error.code : error instanceof CdpError ? 'STEP_TIMEOUT' : 'STEP_FAILED'
    const message = error instanceof Error ? error.message : String(error)
    const judgement = judgeFaultObservation(state, { row_found: rowFound, processing, badge_text: badgeText, retry_item_text: retryItemText }, expect)
    const result = {
      scenario_id: foCase.meta.scenario_ids[0] as string,
      passed: false,
      code,
      asset_id: judgement.asset_id,
      processing: processing || null,
      badge_text: badgeText || null,
      retry_item_text: retryItemText || null,
      retry_clicked: false,
      upload_button_enabled: uploadButtonEnabled,
      screenshots,
      note: redactSecrets(message),
    }
    writePrivateText(join(observeDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
    console.log(JSON.stringify(result))
    console.error(`${LOG_PREFIX} 未过（${code}）：${redactSecrets(message)}`)
    process.exitCode = 1
    return
  } finally {
    cdp.close()
  }

  // 5) 不点重试。按判据组合出结论并写 result.json。
  const judgement = judgeFaultObservation(state, { row_found: rowFound, processing, badge_text: badgeText, retry_item_text: retryItemText }, expect)
  const result = {
    scenario_id: foCase.meta.scenario_ids[0] as string,
    passed: judgement.passed,
    ...(judgement.code ? { code: judgement.code } : {}),
    asset_id: judgement.asset_id,
    processing: processing || null,
    badge_text: badgeText || null,
    retry_item_text: retryItemText || null,
    retry_clicked: false,
    upload_button_enabled: uploadButtonEnabled,
    screenshots,
  }
  writePrivateText(join(observeDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
  console.log(JSON.stringify(result))
  process.exitCode = judgement.passed ? 0 : 1
}

// ------------------------------------------------------------------ conclude

async function cmdConclude(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const repoRoot = defaultRepoRoot()
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')

  const cases = loadClientCases()
  // conclude 只管 via=run 的场景（fault-observe 的结果由服务端 conclude 从故障窗口并进回执）。
  const runScenarios = [...new Set(selectRunCases(cases, 'enterprise').concat(selectRunCases(cases, 'personal')).map((c) => c.meta.scenario_ids[0] as string))]
  const missing: string[] = []
  const results: Record<string, UiScenarioResult> = {}
  for (const scenarioId of runScenarios) {
    try {
      const parsed = JSON.parse(readFileSync(join(evidenceDir, scenarioId, 'result.json'), 'utf8')) as UiScenarioResult
      if (parsed && parsed.scenario_id === scenarioId && Array.isArray(parsed.steps)) {
        results[scenarioId] = parsed
        continue
      }
    } catch { /* 读不到按缺处理 */ }
    missing.push(scenarioId)
  }
  if (missing.length > 0) {
    console.log(JSON.stringify({ ok: false, code: 'CONCLUSIONS_INCOMPLETE', missing }))
    console.error(`${LOG_PREFIX} 缺 run 的结果：${missing.join('、')}`)
    process.exitCode = 1
    return
  }

  const conclusions = summarizeConclusions(results, SCENARIO_META)
  const outFile = join(evidenceDir, 'ui-conclusions.json')
  writePrivateText(outFile, `${JSON.stringify(conclusions, null, 2)}\n`)

  // 删夹具目录（prepare 在 fixtures.json 里记录的路径）：只删登记的夹具文件再 rmdir。
  const fixtures = readFixturesJson(evidenceDir)
  if (fixtures?.fixtures_dir) {
    const { filesGone, dirGone } = removeFixtureFiles(fixtures)
    if (dirGone) info(`夹具目录已删除：${fixtures.fixtures_dir}`)
    else info(`夹具目录未整删（夹具${filesGone ? '已' : '未'}删净，目录里还有别的文件，保留现场）：${fixtures.fixtures_dir}`)
  }

  const statuses = Object.fromEntries(runScenarios.map((id) => [id, (conclusions[id] as { status?: string } | undefined)?.status ?? null]))
  console.log(JSON.stringify({ ok: true, out: outFile, scenarios: statuses }))
  process.exitCode = 0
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
        '用法：bun project-files.ts <prepare|run|fault-observe|conclude> [参数]（见 README.md）',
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
