// 试点旅程一：技能导入（界面侧，Plan POL-326 4.2 节）。
// 四个子命令：prepare（生成夹具与期望提示）、dialog-probe（对话框拦截放行检查）、
// run（执行该账号名下的用例，逐场景写 result.json 与截图）、conclude（汇总外部结论）。
//
// 只引用上游卡的 ../cdp.ts 与 ../launch.ts（不改它们）与仓库已有的 fflate；不改产品代码。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets；证据与夹具目录都在工作树之外。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { zipSync } from 'fflate'
import {
  CdpClient,
  CdpError,
  attachMainWindow,
  clickAt,
  clickSelector,
  evaluate,
  fetchBrowserWsUrl,
  redactSecrets,
  registerSecret,
  screenshot,
  sleep,
  typeInto,
  waitFor,
  type CdpSession,
} from '../cdp.ts'
import {
  assertOutsideRepo,
  loadAccountProfile,
  resolveInstanceDir,
  LiveAdminError,
  type SessionInfo,
} from '../launch.ts'

// ------------------------------------------------------------------ 常量与类型

const LOG_PREFIX = '[skill-import-journey]'
const STAGING_HOSTNAME = 'staging.admin.z-h-ai.com'
const MIB = 1024 * 1024

/** 超限夹具比限额多出的字节数（1 MiB）。 */
export const OVERSIZE_EXTRA_BYTES = MIB

/** 五个夹具名，顺序即 prepare 写 fixtures.json 的键序（Plan 第 2 节）。 */
export const FIXTURE_NAMES = [
  'acc-basic.zip',
  'acc-space-enterprise.zip',
  'acc-space-personal.zip',
  'acc-legacy.zip',
  'acc-oversize.zip',
] as const

export type AccountName = 'enterprise' | 'personal'

export interface StepResult {
  name: string
  account: string
  dialog_calls: number
  toast_type: string | null
  toast_text: string | null
  screenshot: string | null
  passed: boolean
  row_slug?: string
  count_before?: number
  count_after?: number
  code?: string
}

export interface ScenarioResult {
  scenario_id: string
  account: string
  passed: boolean
  steps: StepResult[]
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
  toast_text_from_limits?: string
  conflict_text?: string
  rename_to?: string
  row_slug?: string
}

export interface ClientCase {
  meta: ClientCaseMeta
  account: AccountName
  space_kind: string
  project_key: string
  kind: 'import' | 'import-conflict-retry' | 'limits-compare'
  fixture?: string
  expect?: ClientCaseExpect
}

/** prepare 的产物（证据目录里的 fixtures.json）。 */
export interface FixturesFile {
  schema_version: 1
  source: 'offline' | 'staging'
  limits: { maxArchiveBytes: number }
  oversize_bytes: number
  expected_oversize_toast: string
  fixtures_dir: string
  fixtures: Record<string, { sha256: string; bytes: number }>
}

interface ToastInfo {
  kind: 'toast' | 'conflict'
  type: string | null
  text: string | null
}

/** conclude 里六个外部场景的固定前置与动作文案（Plan 第 5 节）。 */
export const SCENARIO_META: Record<string, { preconditions: string[]; actions: string[] }> = {
  'RAC-D1-01': {
    preconditions: ['以企业验收账号在隔离客户端登录', '验收企业的项目 A 已建好且没有 acc- 前缀的技能'],
    actions: ['进入项目 A 的技能视图', '点「+」再点「导入技能（文件）」，选 acc-basic.zip'],
  },
  'RAC-D1-02': {
    preconditions: ['以企业验收账号在隔离客户端登录'],
    actions: ['点「+」再点「导入技能（文件）」，选 acc-oversize.zip'],
  },
  'RAC-D1-03': {
    preconditions: ['项目 A 已有 acc-basic'],
    actions: ['再次导入 acc-basic.zip', '在改名对话框输入 Acceptance Retry 并确认'],
  },
  'RAC-D1-05': {
    preconditions: ['企业验收账号与个人验收账号各登录一次隔离客户端'],
    actions: ['企业空间项目 A 导入 acc-space-enterprise.zip', '个人空间项目 P 导入 acc-space-personal.zip'],
  },
  'RAC-D1-06': {
    preconditions: ['以企业验收账号在隔离客户端登录'],
    actions: ['导入 acc-legacy.zip（带包裹目录、技能文档名为 Skill.md）'],
  },
  'RAC-D1-07': {
    preconditions: ['RAC-D1-02 的提示已取到'],
    actions: ['读限额接口', '与超限提示里的上限比对'],
  },
}

// ------------------------------------------------------------------ 纯函数（单测覆盖）

/** 客户端同一规则的大小格式化（project-skills-utils.ts formatSkillFileSize）。 */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < MIB) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / MIB).toFixed(1)} MB`
}

/** 超限夹具的字节数：限额 + 1 MiB。 */
export function oversizeBytesFor(maxArchiveBytes: number): number {
  return maxArchiveBytes + OVERSIZE_EXTRA_BYTES
}

/** 按客户端规则拼超限提示原文（zh-Hans.json projectSkills.importFailure.archiveTooLarge）。 */
export function buildOversizeToast(actualBytes: number, limitBytes: number): string {
  return `压缩包 ${formatSize(actualBytes)}，超过 ${formatSize(limitBytes)} 的压缩包上限。请精简包内大文件后重新打包，或联系管理员调高上限。`
}

/** 从超限提示原文里取「实际大小」与「上限」两段文字；不是超限提示返回 null。 */
export function parseOversizeToast(text: string | null | undefined): { actual: string; limit: string } | null {
  if (!text) return null
  const match = /^压缩包 (.+)，超过 (.+) 的压缩包上限。/.exec(text.trim())
  if (!match) return null
  return { actual: match[1] ?? '', limit: match[2] ?? '' }
}

interface FixtureContent {
  name: string
  entries?: Record<string, string>
  zeros?: number
}

/** 五个夹具的内容定义（Plan 第 2 节）：平铺或一层包裹目录；超限包不必是合法压缩包。 */
export function buildFixtureSet(maxArchiveBytes: number): FixtureContent[] {
  return [
    {
      name: 'acc-basic.zip',
      entries: {
        'SKILL.md': [
          '---',
          'name: acc-basic',
          'description: 验收技能导入用的合规技能包',
          '---',
          '',
          '# 验收技能',
          '',
          '发布验收界面导入用的技能包。',
          '',
        ].join('\n'),
        'references/checklist.md': ['# 验收清单', '', '- 第一步', '- 第二步', ''].join('\n'),
      },
    },
    {
      name: 'acc-space-enterprise.zip',
      entries: {
        'SKILL.md': [
          '---',
          'name: acc-space-enterprise',
          'description: 企业空间导入一次的验收技能包',
          '---',
          '',
          '# 企业空间技能',
          '',
        ].join('\n'),
      },
    },
    {
      name: 'acc-space-personal.zip',
      entries: {
        'SKILL.md': [
          '---',
          'name: acc-space-personal',
          'description: 个人空间导入一次的验收技能包',
          '---',
          '',
          '# 个人空间技能',
          '',
        ].join('\n'),
      },
    },
    {
      name: 'acc-legacy.zip',
      entries: {
        // 旧格式：一层包裹目录、技能文档名为大小写变体 Skill.md、frontmatter 只有 name 与 description。
        'acc-legacy/Skill.md': [
          '---',
          'name: acc-legacy',
          'description: 旧格式的验收技能包',
          '---',
          '',
          '# 旧格式技能',
          '',
        ].join('\n'),
        'acc-legacy/references/notes.md': ['# 旧格式备注', '', '带包裹目录的包。', ''].join('\n'),
      },
    },
    { name: 'acc-oversize.zip', zeros: oversizeBytesFor(maxArchiveBytes) },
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
  if (cases.length !== 7) issues.push(`cases 必须 7 条，实际 ${cases.length}`)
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
    need(typeof meta.case_id === 'string' && /^ACC-CLIENT-SKILL-IMPORT-\d{2}$/.test(meta.case_id as string), 'case_id 不是 ACC-CLIENT-SKILL-IMPORT-NN')
    need(typeof meta.title === 'string' && (meta.title as string).length > 0, 'title 缺失')
    need(meta.source_card === 'POL-326', 'source_card 必须是 POL-326')
    const scenarioIds = Array.isArray(meta.scenario_ids) ? (meta.scenario_ids as unknown[]) : []
    need(scenarioIds.length > 0 && scenarioIds.every((s) => typeof s === 'string' && /^RAC-D1-\d{2}$/.test(s)), 'scenario_ids 必须是非空的 RAC-D1-NN 数组')
    need(meta.journey === 'skill-import', 'journey 必须是 skill-import')
    const tiers = Array.isArray(meta.tiers) ? (meta.tiers as unknown[]) : []
    need(tiers.length > 0 && tiers.every((t) => t === 'core-journey' || t === 'full-matrix'), 'tiers 取值必须是 core-journey 或 full-matrix')
    need(Array.isArray(meta.pages) && (meta.pages as unknown[]).every((p) => p === 'project-tab/skills'), 'pages 必须是 ["project-tab/skills"]')
    need(Array.isArray(meta.check_types) && (meta.check_types as unknown[]).length === 1 && meta.check_types[0] === 'browser', 'check_types 必须是 ["browser"]')
    need(meta.status === 'draft', 'status 必须是 draft')
    need(meta.last_passed_commit === null, 'last_passed_commit 必须是 null')
    need(meta.last_run_environment === null, 'last_run_environment 必须是 null')
    need(c.account === 'enterprise' || c.account === 'personal', 'account 取值必须是 enterprise 或 personal')
    need(c.space_kind === 'enterprise' || c.space_kind === 'personal', 'space_kind 取值必须是 enterprise 或 personal')
    need(c.project_key === 'a' || c.project_key === 'b' || c.project_key === 'personal', 'project_key 取值必须是 a、b 或 personal')
    need(c.kind === 'import' || c.kind === 'import-conflict-retry' || c.kind === 'limits-compare', 'kind 取值必须是 import、import-conflict-retry 或 limits-compare')
    if (c.kind === 'limits-compare') {
      need(c.fixture === undefined, 'limits-compare 不带 fixture')
    } else {
      need(typeof c.fixture === 'string' && (FIXTURE_NAMES as readonly string[]).includes(`acc-${String(c.fixture)}.zip`), 'fixture 必须是五个夹具名之一')
      need(typeof c.expect === 'object' && c.expect !== null, 'expect 缺失')
    }
    for (const s of scenarioIds) scenarioSeen.add(String(s))
  }
  for (const required of ['RAC-D1-01', 'RAC-D1-02', 'RAC-D1-03', 'RAC-D1-05', 'RAC-D1-06', 'RAC-D1-07']) {
    if (!scenarioSeen.has(required)) issues.push(`缺场景 ${required}`)
  }
  return issues
}

/**
 * conclude 的汇总（纯函数）：一个场景名下所有结果都过才是 passed；否则写齐
 * category/origin/blocking/note 四个键（错误码改 blocked 由验收 Agent 手工做）。
 */
export function summarizeConclusions(
  results: Record<string, ScenarioResult | undefined>,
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
        observed: observedText(steps, true),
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
        observed: observedText(steps, false),
        note: codes.length > 0 ? `未过步骤的错误码：${codes.join('、')}（是否改 blocked、infrastructure 由验收 Agent 按错误码清单手工判）` : '界面旅程未过，见 result.json',
        evidence: `external/${scenarioId}/result.json`,
      }
    }
  }
  return out
}

function observedText(steps: StepResult[], passed: boolean): string {
  if (passed) {
    return steps
      .map((s) => {
        const toast = s.toast_text ? `提示「${s.toast_text}」` : '无提示'
        const row = s.row_slug ? `，出现 ${s.row_slug}` : ''
        return `${s.name}：${toast}${row}`
      })
      .join('；')
  }
  const failed = steps.filter((s) => !s.passed)
  return failed.map((s) => `步骤 ${s.name} 未过${s.code ? `（${s.code}）` : ''}`).join('；') || '无步骤结果'
}

/** conclude 完整性的第一半（审查 P2）：从用例文件推出每个外部场景应有的账号
 * 集合——RAC-D1-05 是 enterprise+personal 两份，其余单份。 */
export function expectedAccountsByScenario(cases: ClientCase[]): Record<string, AccountName[]> {
  const out: Record<string, AccountName[]> = {}
  for (const testCase of cases) {
    const scenarioId = testCase.meta.scenario_ids[0] as string
    const list = out[scenarioId] ?? (out[scenarioId] = [])
    if (!list.includes(testCase.account)) list.push(testCase.account)
  }
  return out
}

/** conclude 完整性的第二半（审查 P2）：result.json 按「场景×账号」核对——每个
 * 应有账号在该场景的 result.json 里都要有至少一步是它跑的；文件缺、scenario_id
 * 对不上、或该账号一步都没有，都按对计入 missing（格式 "场景编号/账号"）。 */
export function collectScenarioResults(
  cases: ClientCase[],
  readResult: (scenarioId: string) => ScenarioResult | null,
): { missing: string[]; results: Record<string, ScenarioResult> } {
  const expected = expectedAccountsByScenario(cases)
  const missing: string[] = []
  const results: Record<string, ScenarioResult> = {}
  for (const [scenarioId, accounts] of Object.entries(expected)) {
    const parsed = readResult(scenarioId)
    if (!parsed || parsed.scenario_id !== scenarioId || !Array.isArray(parsed.steps)) {
      for (const account of accounts) missing.push(`${scenarioId}/${account}`)
      continue
    }
    results[scenarioId] = parsed
    for (const account of accounts) {
      if (!parsed.steps.some((s) => s.account === account)) missing.push(`${scenarioId}/${account}`)
    }
  }
  return { missing, results }
}

/** RAC-D1-07 的限额比对（审查应改 4）：fixtures.json 的 source 必须是 staging
 * （生效限额必须现读自预发接口；offline 只用于造夹具），否则以专用码
 * LIMITS_SOURCE_NOT_STAGING 判未过；比对记录里写明 source。 */
export interface LimitsCompareRecord {
  source: string
  toast_text: string | null
  actual_from_toast: string | null
  limit_from_toast: string | null
  actual_expected: string
  limit_expected: string
  equal: boolean
  code: 'LIMITS_SOURCE_NOT_STAGING' | 'LIMITS_MISMATCH' | null
}

export function compareLimits(fixtures: FixturesFile, toastText: string | null): LimitsCompareRecord {
  const parsed = parseOversizeToast(toastText)
  const limitExpected = formatSize(fixtures.limits.maxArchiveBytes)
  const actualExpected = formatSize(fixtures.oversize_bytes)
  const sourceOk = fixtures.source === 'staging'
  const valuesEqual = Boolean(parsed) && parsed?.limit === limitExpected && parsed?.actual === actualExpected
  return {
    source: fixtures.source,
    toast_text: toastText,
    actual_from_toast: parsed?.actual ?? null,
    limit_from_toast: parsed?.limit ?? null,
    actual_expected: actualExpected,
    limit_expected: limitExpected,
    equal: sourceOk && valuesEqual,
    code: !sourceOk ? 'LIMITS_SOURCE_NOT_STAGING' : valuesEqual ? null : 'LIMITS_MISMATCH',
  }
}

/** RAC-D1-01 的计数判据（审查建议采纳）：项目 A 每轮清理后是空面板，导入一条
 * 应由 0 变 1；其余场景不卡计数（只随步骤记录）。 */
export function countDeltaOk(scenarioId: string, countBefore: number, countAfter: number): boolean {
  if (scenarioId !== 'RAC-D1-01') return true
  return countBefore === 0 && countAfter === 1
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

function readFixturesJson(evidenceDir: string): FixturesFile | null {
  try {
    const parsed = JSON.parse(readFileSync(join(evidenceDir, 'fixtures.json'), 'utf8')) as FixturesFile
    return parsed && typeof parsed === 'object' && parsed.fixtures ? parsed : null
  } catch {
    return null
  }
}

function loadClientCases(): ClientCase[] {
  const file = join(import.meta.dir, 'cases', 'skill-import.json')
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

/** 资源登记文件里的项目编号映射（审查 P6：循环前早退）。文件读不到、不是 JSON、
 * 或本账号用例需要的 project_key 缺一，都以 RESOURCES_MISSING 退出 1——不再逐场景
 * 记产品失败。 */
function loadProjectIds(resourcesFile: string, neededKeys: readonly string[]): Record<string, string> {
  let parsed: { skillImport?: { projects?: Record<string, string> } }
  try {
    parsed = JSON.parse(readFileSync(resourcesFile, 'utf8'))
  } catch (error) {
    throw new LiveAdminError(
      'RESOURCES_MISSING',
      `资源登记文件读不到或不是合法 JSON：${resourcesFile}（${error instanceof Error ? error.message : String(error)}；先跑服务端 setup）`,
      1,
    )
  }
  const projects = parsed.skillImport?.projects ?? {}
  const missing = neededKeys.filter((key) => !projects[key])
  if (missing.length > 0) {
    throw new LiveAdminError(
      'RESOURCES_MISSING',
      `资源登记文件缺 skillImport.projects 的 ${missing.join('、')}：${resourcesFile}（先跑服务端 setup）`,
      1,
    )
  }
  info(`资源登记文件 ${resourcesFile}：项目编号 ${Object.keys(projects).length > 0 ? Object.keys(projects).join('、') : '(缺)'}`)
  return projects
}

// ------------------------------------------------------------------ 夹具生成（prepare）

async function writeFixtures(fixturesDir: string, maxArchiveBytes: number): Promise<Record<string, { sha256: string; bytes: number }>> {
  mkdirSync(fixturesDir, { recursive: true, mode: 0o700 })
  const out: Record<string, { sha256: string; bytes: number }> = {}
  for (const fixture of buildFixtureSet(maxArchiveBytes)) {
    let bytes: Uint8Array
    if (fixture.zeros !== undefined) {
      bytes = new Uint8Array(fixture.zeros) // 全零
    } else {
      const entries: Record<string, Uint8Array> = {}
      for (const [path, text] of Object.entries(fixture.entries ?? {})) {
        entries[path] = new TextEncoder().encode(text)
      }
      bytes = zipSync(entries, { level: 0 })
    }
    const file = join(fixturesDir, fixture.name)
    writeFileSync(file, bytes, { mode: 0o600 })
    out[fixture.name] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length }
  }
  return out
}

/** prepare 的 --admin-url 判定，照服务端 resolveStagingOrigin 的同款规则：
 * https、主机名严格相等（末尾多点不算相等）、无端口/路径/查询串/锚点、无 userinfo；
 * 不合要求按用法错误退出 2，不发任何请求。合法时返回归一后的 origin。 */
export function resolveStagingOrigin(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new LiveAdminError('USAGE_ERROR', `--admin-url 不是合法 URL：${raw}`, 2)
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== STAGING_HOSTNAME) {
    throw new LiveAdminError('USAGE_ERROR', `--admin-url 必须是 https 且主机名恰为 ${STAGING_HOSTNAME}：${parsed.host || raw}`, 2)
  }
  if (
    parsed.port !== '' ||
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new LiveAdminError('USAGE_ERROR', `--admin-url 必须是精确 origin（无端口、无路径、无查询串、无锚点）：${raw}`, 2)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new LiveAdminError('USAGE_ERROR', `--admin-url 不允许带 userinfo：${raw}`, 2)
  }
  return parsed.origin
}

/** prepare 在线一侧：企业账号登录预发、读限额接口。密码与令牌只进 registerSecret，
 * 不进任何输出；fetch 一律不跟随重定向（redirect: 'manual'）。 */
async function fetchStagingLimit(adminUrl: string): Promise<number> {
  const profile = await loadAccountProfile('enterprise')
  registerSecret(profile.password)
  const loginRes = await fetch(new URL('/api/auth/login', adminUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client': 'polo-webui' },
    body: JSON.stringify({ identifier: profile.identifier, password: profile.password }),
    redirect: 'manual',
    signal: AbortSignal.timeout(30000),
  })
  if (!loginRes.ok) {
    throw new LiveAdminError('STAGING_LOGIN_FAILED', `预发登录失败：HTTP ${loginRes.status}`, 1)
  }
  const loginBody = await loginRes.json() as { accessToken?: string }
  if (!loginBody.accessToken) {
    throw new LiveAdminError('STAGING_LOGIN_FAILED', '预发登录响应里没有令牌', 1)
  }
  registerSecret(loginBody.accessToken)
  const limitsRes = await fetch(new URL('/api/project-skills/limits', adminUrl), {
    headers: { authorization: `Bearer ${loginBody.accessToken}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(30000),
  })
  if (!limitsRes.ok) {
    throw new LiveAdminError('LIMITS_FETCH_FAILED', `限额接口失败：HTTP ${limitsRes.status}`, 1)
  }
  const limitsBody = await limitsRes.json() as { limits?: { maxArchiveBytes?: number } }
  const limit = limitsBody.limits?.maxArchiveBytes
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    throw new LiveAdminError('LIMITS_UNEXPECTED', `限额接口的 limits.maxArchiveBytes 不是正数：${String(limit)}`, 1)
  }
  return limit
}

async function cmdPrepare(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const fixturesDirFlag = flags.get('fixtures-dir')?.trim() || undefined
  const adminUrl = flags.get('admin-url')?.trim() || undefined
  const maxArchiveRaw = flags.get('max-archive-bytes')?.trim() || undefined
  if (adminUrl && maxArchiveRaw) {
    throw new LiveAdminError('USAGE_ERROR', '--admin-url 与 --max-archive-bytes 只能二选一', 2)
  }
  if (!adminUrl && !maxArchiveRaw) {
    throw new LiveAdminError('USAGE_ERROR', '--admin-url 与 --max-archive-bytes 必须二选一', 2)
  }

  const repoRoot = defaultRepoRoot()
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })

  let maxArchiveBytes: number
  let source: 'offline' | 'staging'
  if (maxArchiveRaw) {
    maxArchiveBytes = parseCount(maxArchiveRaw, '--max-archive-bytes', 2147483647)
    source = 'offline'
  } else {
    const origin = resolveStagingOrigin(adminUrl as string)
    maxArchiveBytes = await fetchStagingLimit(origin)
    source = 'staging'
  }

  // 缺省夹具目录：<POLO_LIVE_ADMIN_BASE 或系统临时目录/polo-ai-e2e>/fixtures/<本轮记号>/。
  const mark = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid.toString(36)}`
  const fixturesDir = resolve(fixturesDirFlag ?? join(fixturesBaseDir(), mark))
  assertOutsideRepo(fixturesDir, repoRoot, '夹具目录')

  const fixtures = await writeFixtures(fixturesDir, maxArchiveBytes)
  const oversizeBytes = oversizeBytesFor(maxArchiveBytes)
  const fixturesFile: FixturesFile = {
    schema_version: 1,
    source,
    limits: { maxArchiveBytes },
    oversize_bytes: oversizeBytes,
    expected_oversize_toast: buildOversizeToast(oversizeBytes, maxArchiveBytes),
    fixtures_dir: fixturesDir,
    fixtures,
  }
  const fixturesJsonPath = join(evidenceDir, 'fixtures.json')
  writePrivateText(fixturesJsonPath, `${JSON.stringify(fixturesFile, null, 2)}\n`)
  console.log(JSON.stringify({
    ok: true,
    source,
    limits: fixturesFile.limits,
    oversize_bytes: oversizeBytes,
    expected_oversize_toast: fixturesFile.expected_oversize_toast,
    fixtures_dir: fixturesDir,
    fixtures: Object.keys(fixtures),
    evidence: fixturesJsonPath,
  }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ 对话框放行检查（dialog-probe）

async function cmdDialogProbe(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99999)
  const repoRoot = defaultRepoRoot()
  const { session, runDir } = readSession(repoRoot, instance)

  // 写应答文件（主进程在对话框被调起时才读它），记调用日志行数。
  const probePath = join(runDir, 'dialog-probe-answer.txt')
  const answerFile = join(runDir, 'open-dialog-answer.json')
  const callsFile = join(runDir, 'open-dialog-calls.jsonl')
  writePrivateText(answerFile, `${JSON.stringify({ filePaths: [probePath] })}\n`)
  const callsBefore = countLines(callsFile)

  const wsUrl = await fetchBrowserWsUrl(session.debug_port, 3000).catch(() => '')
  if (!wsUrl) {
    throw new LiveAdminError('SESSION_NOT_RUNNING', `调试端口 ${session.debug_port} 连不上`, 1)
  }
  const cdp = await CdpClient.connect(wsUrl, 5000)
  let result: { canceled?: boolean; filePaths?: string[] } | string[] | null = null
  let evalError = ''
  try {
    const main = await attachMainWindow(cdp, 15000)
    try {
      // 10 秒内返回应答的路径为通过；表达式里没有任何凭据。
      result = await Promise.race([
        evaluate<{ canceled?: boolean; filePaths?: string[] }>(main, 'window.electronAPI.openFileDialog()'),
        sleep(10000).then(() => null),
      ])
    } finally {
      cdp.close()
    }
  } catch (error) {
    try { cdp.close() } catch { /* 已关闭 */ }
    evalError = error instanceof Error ? error.message : String(error)
  }

  const filePaths = Array.isArray(result)
    ? result
    : Array.isArray(result?.filePaths) ? (result?.filePaths as string[]) : null
  const answered = Boolean(filePaths && filePaths.length === 1 && filePaths[0] === probePath)
  const newCalls = readCallsAfter(callsFile, callsBefore)
  const dialogScripted = newCalls.length >= 1 && newCalls[newCalls.length - 1]?.scripted === true
  // 探针应答文件用完即删，不影响实例上的后续真实操作。
  try { rmSync(answerFile, { force: true }) } catch { /* 清理失败不阻断 */ }

  if (answered) {
    console.log(JSON.stringify({ ok: true, answered: true, filePaths }))
    process.exitCode = 0
    return
  }
  console.error(`${LOG_PREFIX} 放行检查未过：求值${evalError ? `失败（${redactSecrets(evalError)}）` : '结果不等于应答路径'}；调用日志新增 ${newCalls.length} 行${dialogScripted ? '（末行 scripted）' : ''}`)
  console.log(JSON.stringify({ ok: false, code: 'DIALOG_HOOK_INEFFECTIVE' }))
  process.exitCode = 1
}

// ------------------------------------------------------------------ 导航与导入（run）

async function pollFor<T>(probe: () => Promise<T | null>, timeoutMs: number, intervalMs = 300): Promise<T | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await probe()
    if (value !== null && value !== undefined && value !== false) return value
    await sleep(intervalMs)
  }
  return null
}

async function detectScreen(session: CdpSession): Promise<'home' | 'space-select' | null> {
  const which = await evaluate<string>(session, `(() => {
    // POO-430 Fix-B：home-apps-title 相位面下不渲染，落点判定改首页根节点。
    if (document.querySelector('[data-testid="home-apps-hub"]')) return 'home';
    if (document.querySelector('[data-testid="product-space-select-screen"]')) return 'space-select';
    return '';
  })()`).catch(() => '')
  return which === 'home' ? 'home' : which === 'space-select' ? 'space-select' : null
}

async function countSkillRows(session: CdpSession): Promise<number> {
  return await evaluate<number>(session, `document.querySelectorAll('[data-testid^="project-skill-row-"]').length`).catch(() => -1)
}

async function waitForRow(session: CdpSession, slug: string, timeoutMs: number): Promise<boolean> {
  const expr = `Boolean(document.querySelector('[data-testid=${JSON.stringify(`project-skill-row-${slug}`)}]'))`
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await evaluate<boolean>(session, expr).catch(() => false)) return true
    await sleep(400)
  }
  return false
}

async function probeToastOrConflict(session: CdpSession): Promise<ToastInfo | null> {
  return await evaluate<ToastInfo | null>(session, `(() => {
    const conflict = document.querySelector('[data-testid="project-skills-import-conflict-dialog"]');
    if (conflict) return { kind: 'conflict', type: null, text: null };
    const toast = document.querySelector('[data-sonner-toast]');
    if (toast) return { kind: 'toast', type: toast.getAttribute('data-type'), text: ((toast.querySelector('[data-title]')?.textContent) ?? toast.textContent ?? '').trim() };
    return null;
  })()`).catch(() => null)
}

/**
 * 导航函数（Plan 4.2）：空间选择界面 → 主页项目卡片 → 项目侧栏头 → 侧栏「技能」按钮 → 技能列表面板。
 * 同一实例连续跑多条用例时已在项目页内：直接从找「技能」按钮开始。
 */
async function openSkillsView(
  session: CdpSession,
  projectId: string | undefined,
  spaceKind: string,
  shoot: (label: string) => Promise<string | null>,
): Promise<void> {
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
    // 2) 60 秒内等项目卡片出现，再点目标项目的卡片（属性名叫空间，值其实是项目编号）。
    await waitFor(session, '主页项目卡片', 60000, `Boolean(document.querySelector('[data-testid="home-project-card"]'))`, 400)
    if (!projectId) {
      await shoot('failed-project-id-missing')
      throw new LiveAdminError('PROJECT_ID_MISSING', '资源登记文件里没有目标项目编号（skillImport.projects）', 1)
    }
    await clickSelector(session, `[data-testid="home-project-card"][data-product-space-id=${JSON.stringify(projectId)}]`, 60000)
    // 3) 60 秒内等项目侧栏头。
    await waitFor(session, '项目侧栏头', 60000, `Boolean(document.querySelector('[data-testid="project-tab-sidebar-header"]'))`, 400)
  }
  // 4) 找文字去掉首尾空白后是「技能」的按钮；10 秒找不到点一次侧栏开关再找 10 秒。
  const findNav = `(() => {
    const buttons = [...document.querySelectorAll('button')];
    const el = buttons.find((b) => /^技能\\d*$/.test((b.textContent ?? '').trim()));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, label: (el.textContent ?? '').trim() };
  })()`
  const probeNav = () => evaluate<{ x: number; y: number; label: string } | null>(session, findNav).catch(() => null)
  let nav = await pollFor(probeNav, 10000)
  if (!nav) {
    await clickSelector(session, '[data-testid="navigator-sidebar-toggle"]', 10000).catch(() => undefined)
    nav = await pollFor(probeNav, 10000)
  }
  if (!nav) {
    await shoot('failed-skills-nav')
    throw new LiveAdminError('SKILLS_NAV_NOT_FOUND', '侧栏里没有找到「技能」按钮', 1)
  }
  await clickAt(session, nav.x, nav.y)
  // 5) 30 秒内等技能列表面板。
  await waitFor(session, '技能列表面板', 30000, `Boolean(document.querySelector('[data-testid="project-skills-list-panel"]'))`, 400)
}

/**
 * 导入函数（Plan 4.2）：等提示清空 → 写应答文件、记调用日志行数 → 加号菜单 → 本地文件 →
 * 每 200 毫秒看提示或改名对话框（最多 90 秒）→ 核对调用日志恰好多一行且 scripted → 截图由调用方立即做。
 */
async function importViaMenu(session: CdpSession, zipPath: string, runDir: string): Promise<{ outcome: ToastInfo; dialog_calls: number }> {
  // 1) 等提示清空（最多 12 秒），免得读到上一条残留的提示。
  const clearDeadline = Date.now() + 12000
  while (Date.now() < clearDeadline) {
    const busy = await evaluate<boolean>(session, `Boolean(document.querySelector('[data-sonner-toast]'))`).catch(() => true)
    if (!busy) break
    await sleep(300)
  }
  // 2) 写应答文件、记调用日志行数。
  const answerFile = join(runDir, 'open-dialog-answer.json')
  writePrivateText(answerFile, `${JSON.stringify({ filePaths: [zipPath] })}\n`)
  const callsFile = join(runDir, 'open-dialog-calls.jsonl')
  const callsBefore = countLines(callsFile)
  try {
    // 3) 加号菜单 → 导入本地文件。
    await clickSelector(session, '[data-testid="project-skills-add-trigger"]', 15000)
    await clickSelector(session, '[data-testid="project-skills-add-local"]', 15000)
    // 4) 每 200 毫秒看一次，最多 90 秒：提示与改名对话框取先到。
    const outcome = await pollFor(() => probeToastOrConflict(session), 90000, 200)
    // 5) 调用日志恰好多一行且 scripted 为 true，否则报 DIALOG_NOT_REACHED。
    const newCalls = readCallsAfter(callsFile, callsBefore)
    const scripted = newCalls.length === 1 && newCalls[0]?.scripted === true
    if (!scripted) {
      throw new LiveAdminError('DIALOG_NOT_REACHED', `文件对话框没有被包装入口应答（调用日志新增 ${newCalls.length} 行）`, 1)
    }
    if (!outcome) {
      throw new LiveAdminError('IMPORT_TIMEOUT', '90 秒内没有等到导入提示或改名对话框', 1)
    }
    return { outcome, dialog_calls: 1 }
  } finally {
    // 导入这一步无论成否都结束了对原生对话框的应答：删掉应答文件，免得本实例
    // 后续被调起的真实对话框被它误应答（dialog-probe 的探针应答文件同款做法）。
    try { rmSync(answerFile, { force: true }) } catch { /* 清理失败不阻断 */ }
  }
}

// ------------------------------------------------------------------ run：逐用例执行

interface RunContext {
  evidenceDir: string
  scenarioDir: string
  runDir: string
  projects: Record<string, string>
  fixturesDir: string
  fixturesJson: FixturesFile | null
  caseIndex: number
  shoot: (scenarioDir: string, label: string) => Promise<string | null>
}

function stepNameOf(testCase: ClientCase): string {
  if (testCase.kind === 'limits-compare') return 'limits-compare'
  const fixture = `acc-${testCase.fixture ?? 'unknown'}`
  return testCase.kind === 'import-conflict-retry' ? `import-retry-${fixture}` : `import-${fixture}`
}

function baseStep(testCase: ClientCase): StepResult {
  return {
    name: stepNameOf(testCase),
    account: testCase.account,
    dialog_calls: 0,
    toast_type: null,
    toast_text: null,
    screenshot: null,
    passed: false,
  }
}

async function shootFailed(session: CdpSession, ctx: RunContext, stepName: string): Promise<string | null> {
  return await ctx.shoot(ctx.scenarioDir, `failed-${stepName}`)
}

/** RAC-D1-07：拿 RAC-D1-02 记下的超限提示，与按接口限额格式化的结果比对，写 limits-compare.json。 */
function limitsCompareStep(testCase: ClientCase, ctx: RunContext): StepResult {
  const step = baseStep(testCase)
  if (!ctx.fixturesJson) {
    throw new LiveAdminError('FIXTURES_MISSING', '证据目录里没有 fixtures.json（先跑 prepare）', 1)
  }
  const oversizeResultFile = join(ctx.evidenceDir, 'RAC-D1-02', 'result.json')
  let toastText: string | null = null
  try {
    const oversize = JSON.parse(readFileSync(oversizeResultFile, 'utf8')) as ScenarioResult
    const withToast = oversize.steps.find((s) => s.toast_text)
    toastText = withToast?.toast_text ?? null
  } catch {
    toastText = null
  }
  const compare = compareLimits(ctx.fixturesJson, toastText)
  writePrivateText(join(ctx.scenarioDir, 'limits-compare.json'), `${JSON.stringify(compare, null, 2)}\n`)
  step.toast_type = 'error'
  step.toast_text = toastText
  step.passed = compare.equal
  if (compare.code) step.code = compare.code
  return step
}

async function executeCase(session: CdpSession, testCase: ClientCase, ctx: RunContext): Promise<StepResult> {
  const step = baseStep(testCase)
  const nn = String(ctx.caseIndex).padStart(2, '0')

  // RAC-D1-07 不碰界面：读 RAC-D1-02 的提示做比对（「紧接上一条」）。
  if (testCase.kind === 'limits-compare') {
    return limitsCompareStep(testCase, ctx)
  }

  const projectId = ctx.projects[testCase.project_key]
  await openSkillsView(session, projectId, testCase.space_kind, (label) => ctx.shoot(ctx.scenarioDir, label))

  if (!ctx.fixturesJson) {
    throw new LiveAdminError('FIXTURES_MISSING', '证据目录里没有 fixtures.json（先跑 prepare）', 1)
  }
  const fixtureFile = `acc-${testCase.fixture}.zip`
  const zipPath = join(ctx.fixturesDir, fixtureFile)
  if (!existsSync(zipPath)) {
    throw new LiveAdminError('FIXTURE_MISSING', `夹具不存在：${zipPath}`, 1)
  }

  const countBefore = await countSkillRows(session)
  const { outcome, dialog_calls } = await importViaMenu(session, zipPath, ctx.runDir)
  step.dialog_calls = dialog_calls
  step.toast_type = outcome.kind === 'toast' ? outcome.type : null
  step.toast_text = outcome.kind === 'toast' ? outcome.text : null

  const expect = testCase.expect ?? {}

  if (testCase.kind === 'import-conflict-retry') {
    // RAC-D1-03：服务端 409 重名 → 改名对话框 → 输入纯英文重试名 → 重试成功。
    const shotDialog = await ctx.shoot(ctx.scenarioDir, `${nn}-conflict-dialog`)
    if (shotDialog && !step.screenshot) step.screenshot = shotDialog
    if (outcome.kind !== 'conflict') {
      throw new LiveAdminError('CONFLICT_DIALOG_MISSING', `期望改名对话框，实际提示类型 ${outcome.type ?? '(超时)'}`, 1)
    }
    const conflictText = await evaluate<string>(session, `(() => {
      const el = document.querySelector('[data-testid="project-skills-import-conflict-error"]');
      return el ? (el.textContent ?? '').trim() : '';
    })()`).catch(() => '')
    const conflictOk = conflictText === expect.conflict_text
    await typeInto(session, '[data-testid="project-skills-import-conflict-input"]', expect.rename_to ?? '', 15000)
    await clickSelector(session, '[data-testid="project-skills-import-conflict-confirm"]', 10000)
    const retryToast = await pollFor(async () => {
      const toast = await probeToastOrConflict(session)
      return toast && toast.kind === 'toast' && toast.type === 'success' ? toast : null
    }, 30000)
    const shotToast = await ctx.shoot(ctx.scenarioDir, `${nn}-retry-toast`)
    if (shotToast) step.screenshot = shotToast
    const rowOk = expect.row_slug ? await waitForRow(session, expect.row_slug, 30000) : false
    const countAfter = await countSkillRows(session)
    step.row_slug = expect.row_slug
    step.count_before = countBefore
    step.count_after = countAfter
    step.toast_type = retryToast?.type ?? null
    step.toast_text = retryToast?.text ?? null
    step.passed = conflictOk && Boolean(retryToast) && (retryToast?.text ?? '') === (expect.toast_text ?? '') && rowOk
    if (!conflictOk) step.code = 'CONFLICT_TEXT_MISMATCH'
    else if (!retryToast) step.code = 'RETRY_TOAST_MISSING'
    else if (!rowOk) step.code = 'ROW_NOT_FOUND'
    return step
  }

  // 普通 import：RAC-D1-01、02、05（企业）、06。
  const shot = await ctx.shoot(ctx.scenarioDir, `${nn}-toast`)
  if (shot) step.screenshot = shot
  const rowOk = expect.row_slug ? await waitForRow(session, expect.row_slug, 30000) : false
  const countAfter = await countSkillRows(session)
  step.row_slug = expect.row_slug
  step.count_before = countBefore
  step.count_after = countAfter

  if (expect.toast_text_from_limits) {
    // RAC-D1-02：超限被本地拒绝，提示原文按限额拼；没有新增技能行。
    const expectedToast = ctx.fixturesJson.expected_oversize_toast
    const noNewRow = countBefore >= 0 && countAfter === countBefore
    step.passed = outcome.kind === 'toast' && outcome.type === (expect.toast_type ?? 'error') && outcome.text === expectedToast && noNewRow
    if (!noNewRow) step.code = 'UNEXPECTED_NEW_ROW'
    else if (outcome.text !== expectedToast) step.code = 'TOAST_TEXT_MISMATCH'
    return step
  }

  const countOk = countDeltaOk(testCase.meta.scenario_ids[0] as string, countBefore, countAfter)
  step.passed = outcome.kind === 'toast' && outcome.type === expect.toast_type && outcome.text === expect.toast_text && rowOk && countOk
  if (!countOk) step.code = 'COUNT_NOT_ZERO_TO_ONE'
  else if (!rowOk) step.code = 'ROW_NOT_FOUND'
  else if (outcome.text !== expect.toast_text) step.code = 'TOAST_TEXT_MISMATCH'
  return step
}

/** 逐场景写 result.json（审查应改 3）：按「场景+账号」落盘——同账号重跑时替换
 * 该账号的既有条目（每轮每个账号对一个场景只产一步），另一账号的既有条目保留、
 * 其后追加。 */
export function writeResult(scenarioDir: string, scenarioId: string, account: string, step: StepResult): ScenarioResult {
  const file = join(scenarioDir, 'result.json')
  let prior: ScenarioResult | null = null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as ScenarioResult
    if (parsed && parsed.scenario_id === scenarioId && Array.isArray(parsed.steps)) prior = parsed
  } catch {
    prior = null
  }
  const otherAccountSteps = prior ? prior.steps.filter((s) => s.account !== account) : []
  const steps = [...otherAccountSteps, step]
  const result: ScenarioResult = {
    scenario_id: scenarioId,
    account,
    passed: steps.every((s) => s.passed),
    steps,
  }
  writePrivateText(file, `${JSON.stringify(result, null, 2)}\n`)
  return result
}

async function cmdRun(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const accountRaw = requireFlag(flags, 'account')
  if (accountRaw !== 'enterprise' && accountRaw !== 'personal') {
    throw new LiveAdminError('USAGE_ERROR', `--account 只接受 enterprise 与 personal，收到：${accountRaw}`, 2)
  }
  const account = accountRaw
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99999)
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const fixturesDirFlag = flags.get('fixtures-dir')?.trim() || undefined
  const resourcesFlag = flags.get('resources')?.trim() || undefined

  const repoRoot = defaultRepoRoot()
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })

  // 公共规则：会话的 admin_url 主机名必须是预发。
  const { session, runDir } = readSession(repoRoot, instance)
  let sessionHost = ''
  try { sessionHost = new URL(session.admin_url).hostname } catch { sessionHost = '' }
  if (sessionHost !== STAGING_HOSTNAME) {
    throw new LiveAdminError('ADMIN_URL_NOT_STAGING', `会话 admin_url 主机名是 ${sessionHost || '(不可解析)'}，不是 ${STAGING_HOSTNAME}`, 1)
  }

  // 循环前早退（审查 P6）：资源登记文件或夹具备不齐就不进循环，不再逐场景记产品失败。
  const cases = loadClientCases()
  const selected = cases.filter((c) => c.account === account)
  if (selected.length === 0) {
    throw new LiveAdminError('NO_CASES_FOR_ACCOUNT', `用例文件里没有 ${account} 名下的用例`, 1)
  }
  const resourcesFile = resourcesFilePath(resourcesFlag)
  const neededProjectKeys = [...new Set(selected.map((c) => c.project_key))]
  const projects = loadProjectIds(resourcesFile, neededProjectKeys)

  const fixturesJson = readFixturesJson(evidenceDir)
  // 夹具目录的取值顺序：--fixtures-dir 显式给 → fixtures.json（prepare 记录的本轮目录）→ 环境变量。
  const fixturesDirRaw = fixturesDirFlag ?? fixturesJson?.fixtures_dir ?? process.env.POLO_ACCEPTANCE_FIXTURES_DIR?.trim() ?? ''
  const fixturesDir = fixturesDirRaw ? resolve(fixturesDirRaw) : ''
  const needsFixturesJson = selected.some((c) => c.kind === 'limits-compare' || c.expect?.toast_text_from_limits)
  if (!fixturesJson && needsFixturesJson) {
    throw new LiveAdminError('FIXTURES_MISSING', `证据目录里没有 fixtures.json（先跑 prepare）：${evidenceDir}`, 1)
  }
  if (!fixturesDir) {
    throw new LiveAdminError(
      'FIXTURES_MISSING',
      '没有可用的夹具目录（--fixtures-dir、fixtures.json、POLO_ACCEPTANCE_FIXTURES_DIR 都没给出；先跑 prepare）',
      1,
    )
  }
  assertOutsideRepo(fixturesDir, repoRoot, '夹具目录')
  if (!existsSync(fixturesDir)) {
    throw new LiveAdminError('FIXTURES_MISSING', `夹具目录不存在：${fixturesDir}（先跑 prepare）`, 1)
  }
  const neededFixtures = [...new Set(selected.filter((c) => c.fixture).map((c) => `acc-${c.fixture}.zip`))]
  const missingFixtures = neededFixtures.filter((name) => !existsSync(join(fixturesDir, name)))
  if (missingFixtures.length > 0) {
    throw new LiveAdminError('FIXTURE_MISSING', `夹具缺文件：${missingFixtures.join('、')}（目录 ${fixturesDir}）`, 1)
  }

  const cdp = await CdpClient.connect(session.cdp_ws_url, 15000)
  let ownFailures = 0
  const scenarioStatuses: { scenario_id: string; passed: boolean }[] = []
  try {
    const main = await attachMainWindow(cdp, 60000)
    const shoot = async (scenarioDir: string, label: string): Promise<string | null> => {
      const file = join(scenarioDir, `${label}.png`)
      try {
        await screenshot(main, file)
        return basename(file)
      } catch {
        return null
      }
    }
    for (const [index, testCase] of selected.entries()) {
      const scenarioId = testCase.meta.scenario_ids[0] as string
      const scenarioDir = join(evidenceDir, scenarioId)
      mkdirSync(scenarioDir, { recursive: true, mode: 0o700 })
      const ctx: RunContext = {
        evidenceDir,
        scenarioDir,
        runDir,
        projects,
        fixturesDir,
        fixturesJson,
        caseIndex: index + 1,
        shoot,
      }
      let step: StepResult
      try {
        step = await executeCase(main, testCase, ctx)
      } catch (error) {
        const code = error instanceof LiveAdminError ? error.code : error instanceof CdpError ? 'STEP_TIMEOUT' : 'STEP_FAILED'
        const message = error instanceof Error ? error.message : String(error)
        const shot = await shootFailed(main, ctx, stepNameOf(testCase)).catch(() => null)
        step = { ...baseStep(testCase), screenshot: shot, passed: false, code }
        info(`场景 ${scenarioId} 的步骤 ${step.name} 未过（${code}）：${redactSecrets(message)}`)
      }
      const merged = writeResult(scenarioDir, scenarioId, account, step)
      scenarioStatuses.push({ scenario_id: scenarioId, passed: merged.passed })
      if (!step.passed) ownFailures += 1
    }
  } finally {
    cdp.close()
  }

  console.log(JSON.stringify({ ok: ownFailures === 0, account, ran: selected.length, failed: ownFailures, scenarios: scenarioStatuses }))
  process.exitCode = ownFailures === 0 ? 0 : 1
}

// ------------------------------------------------------------------ conclude

/** 删夹具（审查建议采纳）：只删五个夹具文件再 rmdir，不递归强删——目录里出现
 * 别的文件时保留现场，证据目录里也不会被误删东西。 */
export function removeFixtureFiles(fixturesDir: string): { filesGone: boolean; dirGone: boolean } {
  for (const name of FIXTURE_NAMES) {
    try { rmSync(join(fixturesDir, name), { force: true }) } catch { /* 单个失败继续 */ }
  }
  try { rmdirSync(fixturesDir) } catch { /* 目录里还有别的文件：保留现场 */ }
  const filesGone = FIXTURE_NAMES.every((name) => !existsSync(join(fixturesDir, name)))
  return { filesGone, dirGone: !existsSync(fixturesDir) }
}

async function cmdConclude(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const repoRoot = defaultRepoRoot()
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')

  const cases = loadClientCases()
  // 完整性按「场景×账号」核对（审查 P2）：每个外部场景的 result.json 里，应有账号
  // 集合（RAC-D1-05 两份，其余单份）一个都不能少。
  const { missing, results } = collectScenarioResults(cases, (scenarioId) => {
    try {
      const parsed = JSON.parse(readFileSync(join(evidenceDir, scenarioId, 'result.json'), 'utf8')) as ScenarioResult
      return parsed && parsed.scenario_id === scenarioId && Array.isArray(parsed.steps) ? parsed : null
    } catch {
      return null
    }
  })
  const scenarioIds = Object.keys(expectedAccountsByScenario(cases))
  if (missing.length > 0) {
    console.log(JSON.stringify({ ok: false, code: 'CONCLUSIONS_INCOMPLETE', missing }))
    console.error(`${LOG_PREFIX} 场景×账号结果不齐：${missing.join('、')}`)
    process.exitCode = 1
    return
  }

  const conclusions = summarizeConclusions(results, SCENARIO_META)
  const outFile = resolve(evidenceDir, '..', 'external-conclusions.json')
  writePrivateText(outFile, `${JSON.stringify(conclusions, null, 2)}\n`)

  // 删夹具（prepare 在 fixtures.json 里记录的路径）：只删五个夹具文件再 rmdir；证据里只留清单。
  const fixturesJson = readFixturesJson(evidenceDir)
  if (fixturesJson?.fixtures_dir) {
    const { filesGone, dirGone } = removeFixtureFiles(fixturesJson.fixtures_dir)
    if (dirGone) info(`夹具目录已删除：${fixturesJson.fixtures_dir}`)
    else info(`夹具目录未整删（五个夹具${filesGone ? '已' : '未'}删净，目录里还有别的文件，保留现场）：${fixturesJson.fixtures_dir}`)
  }

  const statuses = Object.fromEntries(scenarioIds.map((id) => [id, (conclusions[id] as { status?: string } | undefined)?.status ?? null]))
  console.log(JSON.stringify({ ok: true, out: outFile, scenarios: statuses }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ CLI 入口

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const subcommand = argv[0] ?? ''
  try {
    if (subcommand === 'prepare') await cmdPrepare(argv.slice(1))
    else if (subcommand === 'dialog-probe') await cmdDialogProbe(argv.slice(1))
    else if (subcommand === 'run') await cmdRun(argv.slice(1))
    else if (subcommand === 'conclude') await cmdConclude(argv.slice(1))
    else {
      throw new LiveAdminError(
        'USAGE_ERROR',
        `未知子命令：${subcommand || '(缺)'}`,
        2,
        '用法：bun skill-import.ts <prepare|dialog-probe|run|conclude> [参数]（见 README.md）',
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
