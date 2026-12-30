// POO-588（承 POO-548）—— 连接器身份（lark-cli）收尾回采：实例收尾（stop）时把实例里
// 还活着的身份采回夹具，夹具不因「副本用新废旧」或实例目录重建而作废。与分区夹具
// （connector-auth-partition.ts）同一套口径：存在即采、先验活再写、每次收尾都采（D4）。
//
// 验活：随包 `lark-cli auth status --json`（POO-546 判据），HOME/XDG_CONFIG_HOME 指到
// 实例身份目录，30s 超时——语义与 scripts/e2e-preflight.ts 的 readUserIdentityStatus /
// identityEnv 相同，但在这里独立实现：预检的实现带保活与注入缝（G 系列），本模块不反向
// import scripts/（POO-546 审查 P3-5 同一条引用纪律）。
// valid / needs_refresh → 可采（needs_refresh 说明刷新凭据还活着，工具下次用会自刷）；
// stale / 读不出（超时、退出非 0、输出无法解析、工具报 missing）→ 不采，夹具保持原样
// 并写明原因（ACR-02）。
// 逐平台逐作用域整体替换夹具的作用域目录（原子换名，connector-identity-fixture.ts 的
// replaceIdentityTreeAtomically）；该平台有任一作用域采回时，把实例 config/connectors/
// 顶层的账号记录（<账号id>.json，连接行不含令牌）一并拷回，夹具保持一份完整快照。
// 输出卫生：detail 只含平台/作用域名、状态、原因短语与 sanitizeIso 后的时间——CLI 的
// stdout/stderr 原文、令牌一律不透传（命令输出读完即丢）。

import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { connectorCliPathFor } from './connector-identity-paths.ts'
import { replaceIdentityTreeAtomically } from './connector-identity-fixture.ts'

/** 本模块能验活也能回采的平台：lark-cli 是飞书的 CLI，其他平台没有等价判据，不采。 */
const LARK_CLI_PLATFORMS = ['feishu'] as const

/** 与 scripts/e2e-preflight.ts 的 AUTH_STATUS_TIMEOUT_MS 同一个预算：状态查询 30s。 */
const AUTH_STATUS_TIMEOUT_MS = 30_000

/** 命令跑器：env 由本模块构造（HOME/XDG_CONFIG_HOME 指到实例身份目录）。 */
export type CliRunner = (cmd: string[], env: Record<string, string>, timeoutMs: number) => {
  exitCode: number | null
  stdout: string
}

/**
 * 缺省真跑器（与预检 defaultCliRunner 同规：spawnSync 出错按退出码 null 交付）。
 * killSignal 用 SIGKILL：本模块跑在 stop 收尾路径上，30s 超时后必须立刻放弃，
 * 不能被卡死不退的 lark-cli 挂住整个收尾。
 */
export const defaultCliRunner: CliRunner = (cmd, env, timeoutMs) => {
  const res = spawnSync(cmd[0], cmd.slice(1), { env, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' })
  if (res.error) return { exitCode: null, stdout: '' }
  return { exitCode: res.status, stdout: res.stdout ?? '' }
}

// ------------------------------------------------------------------ 验活（独立实现，语义同预检）

/** `lark-cli auth status --json` stdout 里 identities.user 的原始形状（只校验不透传）。 */
interface RawLarkUserIdentity {
  status?: unknown
  tokenStatus?: unknown
  expiresAt?: unknown
  refreshExpiresAt?: unknown
}

/** 输出卫生的安全视图：tokenStatus 白名单、时间经 Date.parse 校验后 toISOString。 */
interface SanitizedUserIdentity {
  tokenStatus: 'valid' | 'needs_refresh' | 'unknown'
  /** 工具报的 identities.user.status 原始类别；'missing' 是工具读不出身份的信号。 */
  reportedStatus: string | null
  expiresAt?: string
  refreshExpiresAt?: string
}

/** 时间白名单：能 Date.parse 才转 ISO（非法/缺失不带字段），任意文本进不了输出。 */
function sanitizeIso(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

function sanitizeUserIdentity(raw: RawLarkUserIdentity | null | undefined): SanitizedUserIdentity | null {
  if (!raw || typeof raw !== 'object') return null
  const tokenStatus = raw.tokenStatus === 'valid' || raw.tokenStatus === 'needs_refresh' ? raw.tokenStatus : 'unknown'
  return {
    tokenStatus,
    reportedStatus: typeof raw.status === 'string' ? raw.status : null,
    expiresAt: sanitizeIso(raw.expiresAt),
    refreshExpiresAt: sanitizeIso(raw.refreshExpiresAt),
  }
}

/** 实例身份目录专用的 CLI 环境：HOME 与 XDG_CONFIG_HOME 都指到该目录。 */
export function identityEnv(identityDir: string): Record<string, string> {
  return { ...process.env, HOME: identityDir, XDG_CONFIG_HOME: join(identityDir, '.config') } as Record<string, string>
}

/** 状态查询的一次读取结果（按原因分流，不再全折成「已失效」）。 */
type StatusRead =
  | { kind: 'ok'; user: SanitizedUserIdentity | null }
  | { kind: 'no-answer' }
  | { kind: 'nonzero-exit'; exitCode: number }
  | { kind: 'unparseable' }

function readUserIdentityStatus(cliPath: string, identityDir: string, cliRunner: CliRunner): StatusRead {
  const run = cliRunner([cliPath, 'auth', 'status', '--json'], identityEnv(identityDir), AUTH_STATUS_TIMEOUT_MS)
  if (run.exitCode === null) return { kind: 'no-answer' }
  if (run.exitCode !== 0) return { kind: 'nonzero-exit', exitCode: run.exitCode }
  try {
    const parsed = JSON.parse(run.stdout) as { identities?: { user?: RawLarkUserIdentity } }
    return { kind: 'ok', user: sanitizeUserIdentity(parsed.identities?.user ?? null) }
  } catch {
    return { kind: 'unparseable' }
  }
}

/**
 * 一次验活的判定：可采（valid / needs_refresh，带 sanitizeIso 后的有效期）或不可采
 * （原因短语是固定文案，可含数字；CLI 原文与令牌进不了这里）。
 */
type IdentityVerdict =
  | { kind: 'recapturable'; refreshExpiresAt?: string }
  | { kind: 'stale' }
  | { kind: 'unreadable'; reason: string }

function verdictFor(user: SanitizedUserIdentity | null, now: Date): IdentityVerdict {
  if (!user || user.reportedStatus === 'missing') {
    return { kind: 'unreadable', reason: '工具读不出这份身份（未完成授权、授权已被撤销，或工具版本与建立夹具时不一致）' }
  }
  // 刷新凭据明确已过期（「恰好等于现在」按过期）→ 判 stale，不论 tokenStatus 是什么：
  // 保活救不回，夹具不能被盖成失效身份。
  const refreshKnownExpired = user.refreshExpiresAt !== undefined && new Date(user.refreshExpiresAt).getTime() <= now.getTime()
  if (refreshKnownExpired) return { kind: 'stale' }
  if (user.tokenStatus === 'valid' || user.tokenStatus === 'needs_refresh') {
    return { kind: 'recapturable', refreshExpiresAt: user.refreshExpiresAt }
  }
  return { kind: 'unreadable', reason: '状态查询输出无法解析（tokenStatus 不在白名单）' }
}

// ------------------------------------------------------------------ 回采本体

export interface RecaptureOutcome {
  status: 'recaptured' | 'skipped' | 'kept-fixture'
  /** 只含平台/作用域名、状态、原因短语与脱敏 ISO 时间；不含令牌与任何身份文件内容。 */
  detail: string
}

export interface RecaptureConnectorsInput {
  /** 随包 lark-cli 路径；null=按未安装处理（读不出判据 → 不采）；缺省按随包候选路径存在性解析。 */
  larkCli?: string | null
  /** 注入命令跑器（单测假 CLI）；缺省 spawnSync。 */
  cliRunner?: CliRunner
  /** 候选树根（解析随包 lark-cli 用）；缺省本仓库根（脚本在 <root>/apps/electron/e2e/… 往上四级）。 */
  worktree?: string
  /** 注入当前时间（单测定死「过期/未过期」边界）；缺省 now。 */
  now?: Date
}

/** 实例 config/connectors 下的作用域身份目录（`<平台>-home/<作用域>/`）。 */
interface InstanceScope {
  platform: string
  scope: string
  dir: string
}

/**
 * 收尾回采连接器身份（POO-548/POO-588；每次 stop 在 rmSync 之前调用）：
 * - 实例没有 config/connectors、或里面没有可验活的身份 → skipped（ACR-04：与现状一致）；
 * - 随包 lark-cli 未安装 → kept-fixture（读不出判据绝不覆盖夹具，也不回落 PATH 上的版本）；
 * - 逐平台逐作用域：先验活，可采才整体替换夹具的该作用域目录（原子换名）；该平台有
 *   任一作用域采回时，实例顶层的账号记录一并拷回夹具（夹具保持一份完整快照）。
 * 返回聚合三态：≥1 个作用域采回 → recaptured；有身份但一个都没采成 → kept-fixture。
 */
export function recaptureConnectors(
  instanceDir: string,
  identitiesDir: string,
  input: RecaptureConnectorsInput = {},
): RecaptureOutcome {
  const connectorsDir = join(instanceDir, 'config', 'connectors')
  const scopes = findInstanceScopes(connectorsDir)
  if (scopes.length === 0) {
    return { status: 'skipped', detail: '实例里没有连接器身份，未回采' }
  }
  const worktree = input.worktree ?? resolve(import.meta.dir, '..', '..', '..', '..')
  const cliPath = input.larkCli !== undefined
    ? input.larkCli
    : pickBundledLarkCli(worktree)
  if (!cliPath) {
    return { status: 'kept-fixture', detail: `随包 lark-cli 未安装（${connectorCliPathFor(worktree)}），身份验不了活，夹具保持原样` }
  }
  const cliRunner = input.cliRunner ?? defaultCliRunner
  const now = input.now ?? new Date()

  const recapturedParts: string[] = []
  const keptParts: string[] = []
  const recapturedPlatforms = new Set<string>()
  for (const scope of scopes) {
    const read = readUserIdentityStatus(cliPath, scope.dir, cliRunner)
    const verdict = read.kind === 'ok'
      ? verdictFor(read.user, now)
      : read.kind === 'no-answer'
        ? { kind: 'unreadable', reason: '状态查询超时或无法执行' } as const
        : read.kind === 'nonzero-exit'
          ? { kind: 'unreadable', reason: `状态查询退出码 ${read.exitCode}` } as const
          : { kind: 'unreadable', reason: '状态查询输出无法解析' } as const
    if (verdict.kind !== 'recapturable') {
      const reason = verdict.kind === 'stale' ? '身份已失效（刷新凭据已过期）' : verdict.reason
      keptParts.push(`${scope.platform}/${scope.scope} 未采（${reason}）`)
      continue
    }
    replaceIdentityTreeAtomically(scope.dir, join(identitiesDir, scope.platform, 'config', 'connectors', `${scope.platform}-home`, scope.scope))
    recapturedPlatforms.add(scope.platform)
    recapturedParts.push(`${scope.platform}/${scope.scope} 已采${verdict.refreshExpiresAt ? `（刷新凭据有效至 ${verdict.refreshExpiresAt}）` : ''}`)
  }
  if (recapturedParts.length === 0) {
    return { status: 'kept-fixture', detail: `实例身份验活全不过，夹具保持原样：${keptParts.join('；')}` }
  }
  for (const platform of recapturedPlatforms) copyAccountRecords(connectorsDir, join(identitiesDir, platform, 'config', 'connectors'))
  const keptSuffix = keptParts.length > 0 ? `；未采：${keptParts.join('；')}` : ''
  return { status: 'recaptured', detail: `实例身份已采回夹具：${recapturedParts.join('；')}${keptSuffix}` }
}

/** 随包 lark-cli 候选路径存在才返回；不回落 PATH（版本不一致会读不懂凭据）。 */
function pickBundledLarkCli(worktree: string): string | null {
  const path = connectorCliPathFor(worktree)
  return existsSync(path) ? path : null
}

/**
 * 实例 config/connectors 下能验活的作用域目录：只认 `<支持平台>-home/<作用域>/`（目录）。
 * 其他平台没有等价的验活判据，不采也不报错。
 */
function findInstanceScopes(connectorsDir: string): InstanceScope[] {
  const out: InstanceScope[] = []
  let homes: string[] = []
  try {
    homes = readdirSync(connectorsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => LARK_CLI_PLATFORMS.some((platform) => name === `${platform}-home`))
  } catch {
    return out
  }
  for (const home of homes) {
    const platform = home.replace(/-home$/, '')
    let scopes: string[] = []
    try {
      scopes = readdirSync(join(connectorsDir, home), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    } catch {
      continue
    }
    for (const scope of scopes) out.push({ platform, scope, dir: join(connectorsDir, home, scope) })
  }
  return out.sort((a, b) => (a.platform + a.scope < b.platform + b.scope ? -1 : 1))
}

/**
 * 把实例顶层的账号记录（<账号id>.json，连接行不含令牌）拷回夹具（该平台有任一作用域
 * 采回时才调）：不是合法 JSON 的记录跳过不拷（夹具不被坏记录污染），locks/ 与 *.tmp
 * 照 copyIdentityTree 的跳过名单忽略。逐文件临时名换名落盘，半截文件不会出现在夹具里。
 */
function copyAccountRecords(instanceConnectorsDir: string, fixtureConnectorsDir: string): void {
  mkdirSync(fixtureConnectorsDir, { recursive: true, mode: 0o700 })
  let entries: { name: string; isFile: boolean; isDirectory: boolean }[] = []
  try {
    entries = readdirSync(instanceConnectorsDir, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      isFile: entry.isFile(),
      isDirectory: entry.isDirectory(),
    }))
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isFile || !entry.name.endsWith('.json')) continue
    if (entry.name.includes('.tmp.') || entry.name.endsWith('.tmp')) continue
    const from = join(instanceConnectorsDir, entry.name)
    try {
      JSON.parse(readFileSync(from, 'utf8'))
    } catch {
      continue
    }
    const to = join(fixtureConnectorsDir, entry.name)
    const staged = join(fixtureConnectorsDir, `.${entry.name}.${process.pid}.recapture.tmp`)
    copyFileSync(from, staged)
    chmodLikeSource(from, staged)
    try {
      renameSync(staged, to)
    } catch {
      rmSync(staged, { force: true })
    }
  }
}

/** 记录文件按源权限 chmod（身份文件含凭据不放宽；与 copyIdentityTree 同规）。 */
function chmodLikeSource(from: string, to: string): void {
  try {
    chmodSync(to, statSync(from).mode & 0o777)
  } catch {
    /* 权限对不上不致命：账号记录不含令牌 */
  }
}
