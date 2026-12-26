#!/usr/bin/env bun
/**
 * POO-494 — E2E 起跑环境预检（polo-acceptance-facts SKILL.md §1 七项自检的脚本化）。
 *
 * 用法：
 *   bun scripts/e2e-preflight.ts --instance-root <路径> --worktree <路径> \
 *     [--require-model <modelId>]… [--port <端口>]… [--space-id <uuid>] \
 *     [--build-cmd <命令>] [--log-dir <目录>] [--staging-base-url <url>]
 *
 * 输出：逐项 JSON 行 {id, status: "pass"|"autofixed"|"blocked", detail}，
 * 末行四字段汇总（总结论 / 检查项数与通过数 / blocked 清单 / 日志文件路径）。
 * 退出码：全绿或全部自愈成功 = 0；任何 blocked = 2。
 *
 * 检查项与分级行为（对应 SKILL.md §1）：
 *   dir-realpath    实例目录/工作树必须 realpath（软链 → autofixed 改用真实路径继续）
 *   build-freshness 构建产物 vs 源树新鲜度 + 生产形态证明。陈旧 → 自动重构建并显式
 *                   检查退出码（非 0 或拿不到退出码一律 blocked——BUILD_EXIT=1 被吞
 *                   假绿是实证坑）；重构建在第 1 项解析后的真实路径执行——构建脚本
 *                   相对自身所在树解析（import.meta.dir/ROOT_DIR 与 cwd 无关），以
 *                   真实路径为 cwd 跑 worktree 自己的 scripts，产物确定落本候选树，
 *                   报告路径与产物路径一致，避免软链歧义（原「esbuild 相对 --alias
 *                   因此指向本树」的说法有误：alias 锚定在脚本所在树，不随 cwd 变）。
 *                   产物「新鲜」还不够：mtime 比较对 dev 形态是盲的（electron-dev.ts
 *                   把 main 与 E2E preload 写进同一 dist、watch 产物比源新，dev 产物
 *                   mtime 永远新鲜但不是生产形态）——所以新鲜之后追加跑既有
 *                   `bun run scripts/assert-production-electron-output.ts
 *                   --require-output` 作为生产形态证明（dev 构建无 dist/renderer/*.html
 *                   会 fail-closed），不通过 → 重构建；重构建后仍不通过 → blocked。
 *                   重构建排在依赖安装之后（client-driving.md §1.3：native worker 包
 *                   没链接时构建「成功」但跑的是别的旧产物）。
 *   worker-link     messaging-whatsapp/wechat-worker 产物存在且 realpath 指向本候选树
 *                   （外指/缺失 → autofixed 重建链接后重检，仍坏 → blocked）；
 *                   本项先于 build-freshness 执行，保证 bun install 先于构建
 *   staging-config  --require-model 列表按 staging-admin-verification.md §2 只读检测是否点亮
 *                   （缺 → blocked 并列出缺项；点亮动作由调用方 Agent 按绿单自主完成后重跑，
 *                   本脚本绝不写任何 staging 配置；--staging-base-url 指向生产主机
 *                   直接拒绝，账号档案必须 0600，fetch 全程 30s 超时且拒绝跟随
 *                   重定向（redirect: 'error'，含密码请求体不得重发））
 *   port-free       lsof 检查端口占用；被占 → blocked 并输出占用者 pid 与 cwd，
 *                   任何情况下不 kill 进程
 *   open-external-guard（POO-544）
 *                   读 --worktree 下 apps/electron/e2e/live-admin/launch.ts 源码，静态断言
 *                   WRAPPER_SOURCE 内嵌 shell.openExternal 拦截（录制不真开）与 wrapper
 *                   config 的 open_external_log 接线；任一缺失 → blocked（旧候选树不起跑：
 *                   验收实例会把 polo-admin /desktop-login?flow=… 页真开进用户日常浏览器）
 *   connector-identity（POO-546）
 *                   连接器身份夹具保活。夹具根 = POLO_ACCEPTANCE_CONNECTOR_IDENTITIES_DIR
 *                   或 ~/.polo-acceptance/connector-identities（与 launch 侧
 *                   connector-identity-fixture.ts 同一解析规则）；不存在/无可识别身份 → pass
 *                   跳过。lark-cli 优先随包（resources/bin/darwin-<arch>/lark-cli），找不到再
 *                   用 PATH；都没有 → pass 不阻塞。feishu 身份跑 `lark-cli auth status --json`
 *                   （HOME/XDG_CONFIG_HOME 指到身份目录，30s 超时）：tokenStatus=valid →
 *                   pass；needs_refresh 且刷新凭据未过期 → 发一次保活调用（60s 超时）后复检，
 *                   变 valid → autofixed，否则 pass 带「未能保活」原因类别；刷新凭据已过期/
 *                   未配置/解析不出 → pass 带「身份夹具已失效」与采集处置。本项永远不阻塞
 *                   （夹具只影响需要已连接状态的旅程）。输出卫生：detail 只含平台、状态、
 *                   ISO 时间与固定文案，CLI 原文/令牌/结果内容一律不透传。
 *
 * 检测本体目标 ≤1 分钟（自愈触发的重构建/重装时间不计入检测，见日志 detection_ms）。
 */

import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { formatGateSummary } from './gate-summary.ts'

export type PreflightStatus = 'pass' | 'autofixed' | 'blocked'

export interface PreflightItem {
  id: string
  status: PreflightStatus
  detail: string
}

/** 同步命令跑器：exitCode=null 表示无法确认退出码（按 blocked 处理）。 */
export interface SyncRunResult {
  exitCode: number | null
  stdout: string
  stderrTail: string
}
export type SyncRunner = (cmd: string[], cwd: string) => SyncRunResult

/**
 * 自愈/检查命令的上限：maxBuffer 防 ENOBUFS 把成功构建读成 exitCode=null 假
 * blocked（已实证方向）；timeout 兜底挂死命令（10 分钟，超时 killSignal 结束，
 * exitCode=null → blocked，fail-closed）。
 */
export const RUNNER_MAX_BUFFER_BYTES = 64 * 1024 * 1024
export const RUNNER_TIMEOUT_MS = 600_000

export const defaultRunner: SyncRunner = (cmd, cwd) => {
  const res = spawnSync(cmd[0], cmd.slice(1), {
    cwd,
    encoding: 'utf8',
    maxBuffer: RUNNER_MAX_BUFFER_BYTES,
    timeout: RUNNER_TIMEOUT_MS,
  })
  if (res.error) return { exitCode: null, stdout: '', stderrTail: String(res.error) }
  return {
    exitCode: res.status,
    stdout: res.stdout ?? '',
    stderrTail: (res.stderr ?? '').trim().split('\n').slice(-8).join('\n'),
  }
}

export interface StagingQueryInput {
  baseUrl: string
  spaceId?: string
  models: string[]
  /** 可注入更短超时（测试用）；缺省 30s（STAGING_FETCH_TIMEOUT_MS） */
  fetchTimeoutMs?: number
}
export interface StagingQueryResult {
  lit: string[]
  missing: string[]
  /** 只读查询失败/缺前置时的一句话说明；成功时缺省 */
  note?: string
}
export type StagingQuery = (input: StagingQueryInput) => Promise<StagingQueryResult>

export const DEFAULT_STAGING_BASE_URL = 'https://staging.admin.z-h-ai.com/'
export const DEFAULT_BUILD_CMD = 'bun run electron:build'

/**
 * 生产形态证明命令（既有脚本，--require-output 断言渲染页/补丁形状/预算全过；
 * dev 构建无 dist/renderer/*.html 会 fail-closed）。POO_E2E_PREFLIGHT_SHAPE_CMD
 * 仅供测试替换成假命令（同 POO_LANE_TEST_BIN 惯例），覆盖时打醒目横幅（stdout +
 * 日志）、明细行与日志头打印实际生效的命令，正常使用不要设置。
 */
export const PRODUCTION_SHAPE_CMD =
  'bun run scripts/assert-production-electron-output.ts --require-output'
export const PRODUCTION_SHAPE_CMD_ENV = 'POO_E2E_PREFLIGHT_SHAPE_CMD'

/** dev/E2E 形态下客户端按 cwd 解析的 native worker 产物（apps/electron/src/main/index.ts）。 */
export const WORKER_PACKAGES = [
  { id: 'messaging-whatsapp-worker', buildCmd: 'bun run build:wa-worker' },
  { id: 'messaging-wechat-worker', buildCmd: 'bun run build:wechat-worker' },
]

export interface PreflightOptions {
  instanceRoot: string
  worktree: string
  requireModels: string[]
  ports: number[]
  spaceId?: string
  buildCmd?: string
  logDir?: string
  stagingBaseUrl?: string
  /** 可注入：命令跑器（单测用 stub，不真跑构建） */
  runner?: SyncRunner
  /** 可注入：staging 只读查询（单测用 stub，不真连 staging） */
  queryStaging?: StagingQuery
  /** 第 7 项可注入：连接器身份夹具根目录；缺省按 POLO_ACCEPTANCE_CONNECTOR_IDENTITIES_DIR / 默认路径解析（POO-546） */
  connectorIdentitiesDir?: string
  /** 第 7 项可注入：lark-cli 路径（null=按找不到处理）；缺省随包 → PATH 自动解析 */
  connectorCliPath?: string | null
  /** 第 7 项可注入：lark-cli 命令跑器（单测假 CLI） */
  connectorCliRunner?: CliRunner
}

export interface PreflightReport {
  items: PreflightItem[]
  /** 四字段汇总行（与逐项 JSON 一起输出） */
  summaryLine: string
  exitCode: 0 | 2
  logPath: string
  /** 自愈后实际生效的路径（realpath 解析后） */
  effectiveInstanceRoot: string
  effectiveWorktree: string
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

export function isInsideDir(dir: string, candidate: string): boolean {
  const base = dir.endsWith(sep) ? dir : dir + sep
  return candidate === dir || candidate.startsWith(base)
}

/** 源树新鲜度扫描要跳过的目录名（生成物/依赖不是“源树”）。 */
const FRESHNESS_SKIP_DIRS = new Set([
  'node_modules', 'dist', 'out', 'build', 'release', 'generated', '.git', '.turbo', '.gate-cache',
])

/** 新鲜度扫描跳过的文件：测试文件的改动不影响产物新鲜度（改测试不用重构建）。 */
function isTestFile(name: string): boolean {
  return /\.test\.tsx?$/.test(name)
}

/** 找出 mtime 晚于 threshold 的源文件；凑够 50 个即可判定陈旧，提前收口。 */
export function findSourcesNewerThan(root: string, thresholdMs: number, limit = 50): string[] {
  const newer: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (newer.length >= limit || depth > 12) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (FRESHNESS_SKIP_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
      } else if (entry.isFile()) {
        if (isTestFile(entry.name)) continue
        try {
          if (statSync(full).mtimeMs > thresholdMs) newer.push(full)
        } catch {
          /* 消失的文件不参与判定 */
        }
        if (newer.length >= limit) return
      }
    }
  }
  walk(root, 0)
  return newer
}

/**
 * 构建产物 vs 源树的新鲜度判定：产物缺失或存在更新的源文件 = 陈旧。
 * 目录扫描之外，直接点名构建输入 vite.config.ts 与 package.json——它们的改动
 * 影响产物但不在任何 src/ 根下。
 */
export function inspectBuildFreshness(
  worktree: string,
): { fresh: boolean; artifact: string; newerSources: string[] } {
  const artifact = join(worktree, 'apps', 'electron', 'dist', 'main.cjs')
  let artifactMs: number
  try {
    artifactMs = statSync(artifact).mtimeMs
  } catch {
    return { fresh: false, artifact, newerSources: [] }
  }
  const sourceRoots = [join(worktree, 'apps', 'electron', 'src')]
  const packagesDir = join(worktree, 'packages')
  try {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) sourceRoots.push(join(packagesDir, entry.name, 'src'))
    }
  } catch {
    /* 没有 packages 目录的布局就只看 apps/electron/src */
  }
  const newerSources = sourceRoots.flatMap((root) =>
    existsSync(root) ? findSourcesNewerThan(root, artifactMs) : [],
  )
  for (const buildInput of ['apps/electron/vite.config.ts', 'apps/electron/package.json']) {
    const path = join(worktree, ...buildInput.split('/'))
    try {
      if (statSync(path).mtimeMs > artifactMs) newerSources.push(path)
    } catch {
      /* 不存在的不参与判定 */
    }
    if (newerSources.length >= 50) break
  }
  return { fresh: newerSources.length === 0, artifact, newerSources }
}

/** worker 产物链接检查：存在，且 realpath 不逃出本候选树（先解析真实路径再比较）。 */
export function inspectWorkerLink(
  worktree: string,
  workerPackage: string,
): { ok: boolean; expected: string; reason?: string } {
  const expected = join(worktree, 'packages', workerPackage, 'dist', 'worker.cjs')
  if (!existsSync(expected)) {
    return { ok: false, expected, reason: `产物缺失：${expected}` }
  }
  const real = realpathSync(expected)
  let base = worktree
  try {
    base = realpathSync(worktree)
  } catch {
    /* 目录不在了由上游 blocked */
  }
  if (!isInsideDir(base, real)) {
    return { ok: false, expected, reason: `产物 realpath 外指本树之外：${real}` }
  }
  return { ok: true, expected }
}

export interface PortOccupant {
  pid: string
  process?: string
  cwd?: string
}

/** lsof 只读查询端口占用者；不 kill、不发信号。 */
export function inspectPort(port: number, runner: SyncRunner = defaultRunner): {
  occupied: boolean
  error?: string
  occupant?: PortOccupant
} {
  const listed = runner(['lsof', '-iTCP:' + port, '-sTCP:LISTEN', '-Fp'], process.cwd())
  if (listed.exitCode === null) {
    return { occupied: true, error: 'lsof 不可用，无法确认端口空闲' }
  }
  const pidMatches = [...listed.stdout.matchAll(/^p(\d+)$/gm)].map((m) => m[1])
  if (pidMatches.length === 0) return { occupied: false }
  const pid = pidMatches[0]
  const cwdRes = runner(['lsof', '-a', '-p', pid, '-d', 'cwd', '-Fn'], process.cwd())
  const cwd = cwdRes.stdout.match(/^n(.+)$/m)?.[1]
  const commRes = runner(['ps', '-p', pid, '-o', 'comm='], process.cwd())
  const comm = commRes.stdout.trim()
  return { occupied: true, occupant: { pid, cwd, process: comm || undefined } }
}

/**
 * 第 6 项（POO-544）：open-external 拦截接线静态检查。读候选树 launch.ts 源码，七处
 * 缺一不可：WRAPPER_SOURCE 内的主进程 shell.openExternal 拦截（钉真挂钩语句
 * `electron.shell.openExternal = function`，注释字面量不算）、poo544:record-open-external
 * IPC 录制接线（preload 侧上报通道）、registerPreloadScript 注册接线（guard-preload 注入
 * preload 世界——CLIENT_OPEN_EXTERNAL 能力处理器跑在 preload 进程，只 patch 主进程够不着）；
 * 「剔掉 WRAPPER_SOURCE 正文后」再查的 open_external_log 接线行与 guard-preload.cjs
 * 生成（WRAPPER_SOURCE 自己就含这些标记串，不剔掉则接线检查形同虚设）；以及
 * GUARD_PRELOAD_SOURCE 模板在且带 ipcRenderer.send / poo544 通道关键标记（防被清空的树
 * 过闸后注册出无效 preload）。任一缺失 = blocked（旧候选树不起跑，起跑会把登录确认页
 * 真开进用户日常浏览器）；文件不可读同样 blocked（fail-closed）。
 */
export function inspectOpenExternalGuard(worktree: string): { ok: boolean; missing: string[] } {
  const launchTs = join(worktree, 'apps', 'electron', 'e2e', 'live-admin', 'launch.ts')
  let source: string
  try {
    source = readFileSync(launchTs, 'utf8')
  } catch {
    return { ok: false, missing: [`launch.ts 不可读：${launchTs}`] }
  }
  const missing: string[] = []
  const wrapperMatch = /const WRAPPER_SOURCE = String\.raw`([\s\S]*?)`/.exec(source)
  if (!wrapperMatch) {
    missing.push('launch.ts 缺 WRAPPER_SOURCE 定义')
  } else {
    if (!wrapperMatch[1].includes('electron.shell.openExternal = function')) missing.push('WRAPPER_SOURCE 缺主进程 shell.openExternal 拦截（electron.shell.openExternal = function）')
    if (!wrapperMatch[1].includes('poo544:record-open-external')) missing.push('WRAPPER_SOURCE 缺 poo544:record-open-external IPC 录制接线')
    if (!wrapperMatch[1].includes('registerPreloadScript')) missing.push('WRAPPER_SOURCE 缺 registerPreloadScript（guard-preload 注入）接线')
  }
  const withoutWrapper = wrapperMatch ? source.replace(wrapperMatch[0], '') : source
  if (!withoutWrapper.includes('open_external_log: join(runDir,')) missing.push('launch.ts 缺 wrapper config 的 open_external_log 接线')
  // 接线形态钉到 join(runDir, 'guard-preload.cjs')（config 值 + writePrivate 落盘两处共用），
  // 不被 verifyAfterLaunch 失败提示等其他 'guard-preload' 字面量糊弄。
  if (!withoutWrapper.includes("join(runDir, 'guard-preload.cjs')")) missing.push('launch.ts 缺 guard-preload.cjs 生成与接线')
  // GUARD_PRELOAD_SOURCE（preload 侧拦截脚本模板）也要在且带关键标记——防被清空的树
  // （wrapper 完好、preload 模板被删/掏空）过闸后注册出无效 preload。
  const guardSourceMatch = /const GUARD_PRELOAD_SOURCE = String\.raw`([\s\S]*?)`/.exec(source)
  if (!guardSourceMatch) {
    missing.push('launch.ts 缺 GUARD_PRELOAD_SOURCE 定义')
  } else {
    if (!guardSourceMatch[1].includes('ipcRenderer.send')) missing.push('GUARD_PRELOAD_SOURCE 缺 ipcRenderer.send 上报标记')
    if (!guardSourceMatch[1].includes('poo544:record-open-external')) missing.push('GUARD_PRELOAD_SOURCE 缺 poo544:record-open-external 通道标记')
  }
  return { ok: missing.length === 0, missing }
}

// ---------------------------------------------------------------------------
// 第 7 项：连接器身份夹具保活（POO-546；本项永远不阻塞）
// ---------------------------------------------------------------------------

/** 连接器身份夹具根目录的环境变量覆盖（与 launch 侧 connector-identity-fixture.ts 同名同义）。 */
export const CONNECTOR_IDENTITIES_DIR_ENV = 'POLO_ACCEPTANCE_CONNECTOR_IDENTITIES_DIR'

/** 夹具根目录：环境变量优先，缺省 ~/.polo-acceptance/connector-identities（与 launch 侧同一解析规则）。 */
export function resolveConnectorIdentitiesDir(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): string {
  const raw = env[CONNECTOR_IDENTITIES_DIR_ENV]?.trim()
  return raw ? resolve(raw) : join(homedir(), '.polo-acceptance', 'connector-identities')
}

export interface ConnectorIdentityDir {
  platform: string
  dir: string
}

/**
 * 身份目录识别：<根>/<平台>/config/connectors/<平台>-home/<作用域>/，且其下有
 * .lark-cli 或 Library/Application Support/lark-cli。找不出按没有身份处理。
 */
export function findConnectorIdentityDirs(identitiesRoot: string): ConnectorIdentityDir[] {
  const out: ConnectorIdentityDir[] = []
  let platforms: string[] = []
  try {
    platforms = readdirSync(identitiesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return out
  }
  for (const platform of platforms) {
    const homeDir = join(identitiesRoot, platform, 'config', 'connectors', `${platform}-home`)
    let scopes: string[] = []
    try {
      scopes = readdirSync(homeDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    } catch {
      continue
    }
    for (const scope of scopes) {
      const dir = join(homeDir, scope)
      if (
        existsSync(join(dir, '.lark-cli')) ||
        existsSync(join(dir, 'Library', 'Application Support', 'lark-cli'))
      ) {
        out.push({ platform, dir })
      }
    }
  }
  return out
}

export interface CliRunResult {
  exitCode: number | null
  stdout: string
  stderrTail: string
}

/**
 * lark-cli 命令跑器：env 由检查项构造（HOME/XDG_CONFIG_HOME 指到身份目录）；
 * timeoutMs 区分状态查询（30s）与保活调用（60s）。单测注入假 CLI（脚本 + 状态文件）。
 */
export type CliRunner = (cmd: string[], env: Record<string, string>, timeoutMs: number) => CliRunResult

export const defaultCliRunner: CliRunner = (cmd, env, timeoutMs) => {
  const res = spawnSync(cmd[0], cmd.slice(1), { env, encoding: 'utf8', timeout: timeoutMs })
  if (res.error) return { exitCode: null, stdout: '', stderrTail: String(res.error) }
  return {
    exitCode: res.status,
    stdout: res.stdout ?? '',
    stderrTail: (res.stderr ?? '').trim().split('\n').slice(-8).join('\n'),
  }
}

/** 随包 lark-cli：<仓库根>/apps/electron/resources/bin/darwin-<arch>/lark-cli（arch 按 process.arch 映射）。 */
export function bundledLarkCliPath(worktree: string): string | null {
  const dirName = process.arch === 'arm64' ? 'darwin-arm64' : process.arch === 'x64' ? 'darwin-x64' : null
  if (!dirName) return null
  const path = join(worktree, 'apps', 'electron', 'resources', 'bin', dirName, 'lark-cli')
  return existsSync(path) ? path : null
}

/** lark-cli 解析：随包优先，找不到再 PATH（which）；都没有返回 null（不阻塞）。 */
function resolveLarkCli(worktree: string): string | null {
  const bundled = bundledLarkCliPath(worktree)
  if (bundled) return bundled
  const which = defaultRunner(['which', 'lark-cli'], process.cwd())
  if (which.exitCode === 0) {
    const first = which.stdout.trim().split('\n')[0]?.trim()
    if (first) return first
  }
  return null
}

/** `lark-cli auth status --json` 只读的 user 身份形状（stdout JSON 的 identities.user）。 */
interface LarkUserIdentity {
  status?: string
  available?: boolean
  tokenStatus?: string
  expiresAt?: string
  refreshExpiresAt?: string
}

/** 身份目录专用的 CLI 环境：HOME 与 XDG_CONFIG_HOME 都指到身份目录。 */
function identityEnv(identityDir: string): Record<string, string> {
  return { ...process.env, HOME: identityDir, XDG_CONFIG_HOME: join(identityDir, '.config') } as Record<string, string>
}

const AUTH_STATUS_TIMEOUT_MS = 30_000
const KEEPALIVE_TIMEOUT_MS = 60_000

/**
 * 查一次 user 身份状态。退出码非 0（未配置=3）、超时/拿不到退出码、stdout 空、
 * JSON 解析失败、缺 identities.user——统一按「读不出」返回 null，不区分给 CLI 任何原文。
 */
function readUserIdentity(cliPath: string, identityDir: string, cliRunner: CliRunner): LarkUserIdentity | null {
  const run = cliRunner([cliPath, 'auth', 'status', '--json'], identityEnv(identityDir), AUTH_STATUS_TIMEOUT_MS)
  if (run.exitCode !== 0) return null
  try {
    const parsed = JSON.parse(run.stdout) as { identities?: { user?: LarkUserIdentity } }
    return parsed.identities?.user ?? null
  } catch {
    return null
  }
}

function isFuture(iso: string | undefined, now: Date): boolean {
  if (!iso) return false
  const time = new Date(iso).getTime()
  return Number.isFinite(time) && time > now.getTime()
}

/** 单个身份的判定结果。 */
type IdentityOutcome =
  | { kind: 'valid'; refreshExpiresAt?: string }
  | { kind: 'autofixed'; refreshExpiresAt?: string }
  | { kind: 'keepalive-failed'; reason: string } // 原因类别是固定文案，不含 CLI 原文
  | { kind: 'stale' }

/**
 * 对一个 feishu 身份目录做保活：valid 直接过（不联网）；needs_refresh 且刷新凭据
 * 未过期 → 发一次随机词搜索触发滚动刷新（60s 超时），复检变 valid 即 autofixed；
 * 其余（刷新凭据已过期、未配置、解析不出、保活失败）按各自类别返回，永不阻塞。
 * 命令输出读完即丢——只进日志计数，不进 detail。
 */
function keepaliveIdentity(
  cliPath: string,
  identityDir: string,
  cliRunner: CliRunner,
  now: Date,
  notes: string[],
): IdentityOutcome {
  const user = readUserIdentity(cliPath, identityDir, cliRunner)
  if (!user) return { kind: 'stale' }
  if (user.tokenStatus === 'valid') {
    notes.push(`# token valid, refresh until ${user.refreshExpiresAt ?? '-'}`)
    return { kind: 'valid', refreshExpiresAt: user.refreshExpiresAt }
  }
  if (user.tokenStatus === 'needs_refresh' && isFuture(user.refreshExpiresAt, now)) {
    const query = `preflight-keepalive-${Math.random().toString(36).slice(2, 10)}`
    const run = cliRunner(
      [cliPath, 'drive', '+search', '--query', query, '--page-size', '1'],
      identityEnv(identityDir),
      KEEPALIVE_TIMEOUT_MS,
    )
    notes.push(`# keepalive call exit ${run.exitCode ?? 'unknown'}`)
    if (run.exitCode !== 0) return { kind: 'keepalive-failed', reason: '保活调用未成功' }
    const after = readUserIdentity(cliPath, identityDir, cliRunner)
    if (after?.tokenStatus === 'valid') {
      notes.push(`# refreshed, valid until ${after.expiresAt ?? '-'}, refresh until ${after.refreshExpiresAt ?? '-'}`)
      return { kind: 'autofixed', refreshExpiresAt: after.refreshExpiresAt }
    }
    return { kind: 'keepalive-failed', reason: '保活后令牌仍未刷新' }
  }
  notes.push(`# token ${user.tokenStatus ?? 'unknown'}, refresh until ${user.refreshExpiresAt ?? '-'}`)
  return { kind: 'stale' }
}

export interface ConnectorIdentityInspectionInput {
  /** 注入夹具根（单测）；缺省按环境变量/默认路径解析 */
  identitiesDir?: string
  /** 候选树：随包 lark-cli 从这里解析；缺省按 cwd */
  worktree?: string
  /** 注入 CLI 路径；null=按找不到处理；缺省自动解析（随包 → PATH） */
  cliPath?: string | null
  /** 注入命令跑器（单测假 CLI）；缺省 spawnSync */
  cliRunner?: CliRunner
  /** 注入当前时间（单测定死「过期/未过期」边界） */
  now?: Date
}

export interface ConnectorIdentityInspection {
  status: PreflightStatus
  detail: string
  /** 日志明细（可含路径/退出码/时间）；detail 只允许平台、状态、ISO 时间与固定文案 */
  notes: string[]
}

/**
 * 第 7 项本体：连接器身份夹具保活（POO-546）。判定见文件头注释；输出卫生硬要求：
 * detail 只含平台、状态、ISO 时间与固定文案，CLI 的 stdout/stderr 原文、令牌、
 * 搜索结果内容一律不透传（命令输出读完即丢）。
 */
export function inspectConnectorIdentity(input: ConnectorIdentityInspectionInput = {}): ConnectorIdentityInspection {
  const root = input.identitiesDir ? resolve(input.identitiesDir) : resolveConnectorIdentitiesDir()
  const notes: string[] = []
  if (!existsSync(root)) {
    return { status: 'pass', detail: '无连接器身份夹具，跳过保活', notes: [...notes, `# no identities dir: ${root}`] }
  }
  notes.push(`# identities dir: ${root}`)
  const identities = findConnectorIdentityDirs(root)
  if (identities.length === 0) {
    return { status: 'pass', detail: '连接器身份夹具里没有可识别的身份目录，跳过保活', notes }
  }
  const feishuIdentities = identities.filter((identity) => identity.platform === 'feishu')
  const unsupported = [...new Set(identities.filter((identity) => identity.platform !== 'feishu').map((identity) => identity.platform))].sort()
  const unsupportedNote = unsupported.length > 0 ? `；${unsupported.join('、')} 未支持保活` : ''
  notes.push(`# feishu identities: ${feishuIdentities.length}; unsupported: ${unsupported.join(',') || '-'}`)
  if (feishuIdentities.length === 0) {
    return { status: 'pass', detail: `无 feishu 身份目录，跳过保活${unsupportedNote}`, notes }
  }

  const cliPath = input.cliPath === undefined ? resolveLarkCli(input.worktree ?? process.cwd()) : input.cliPath
  if (!cliPath) {
    return {
      status: 'pass',
      detail: `找不到 lark-cli，本次未保活（安装随包 CLI 后预检会自动保活）${unsupportedNote}`,
      notes: [...notes, '# lark-cli not found (bundled & PATH)'],
    }
  }
  notes.push(`# lark-cli: ${cliPath}`)

  const cliRunner = input.cliRunner ?? defaultCliRunner
  const now = input.now ?? new Date()
  const outcomes = feishuIdentities.map((identity) => {
    notes.push(`# identity: ${identity.dir}`)
    return keepaliveIdentity(cliPath, identity.dir, cliRunner, now, notes)
  })

  // detail：问题短语在前（「⚠️ 身份夹具已失效」「⚠️ 未能保活」要在开头），健康短语在后。
  const problemParts: string[] = []
  const okParts: string[] = []
  let sawAutofixed = false
  let sawProblem = false
  for (const outcome of outcomes) {
    if (outcome.kind === 'valid') {
      okParts.push(`feishu 身份已连接，刷新凭据有效至 ${outcome.refreshExpiresAt ?? '(未知)'}`)
    } else if (outcome.kind === 'autofixed') {
      sawAutofixed = true
      okParts.push(`feishu 身份已自动保活，刷新凭据有效至 ${outcome.refreshExpiresAt ?? '(未知)'}`)
    } else if (outcome.kind === 'keepalive-failed') {
      sawProblem = true
      problemParts.push(`⚠️ 未能保活（${outcome.reason}）`)
    } else {
      sawProblem = true
      problemParts.push('⚠️ 身份夹具已失效：需要重新真实授权一次，再把验收实例 config/connectors/ 的账号记录与 feishu-home/<作用域> 采集成夹具')
    }
  }
  const status: PreflightStatus = sawProblem ? 'pass' : sawAutofixed ? 'autofixed' : 'pass'
  return {
    status,
    detail: [...problemParts, ...okParts].join('；') + unsupportedNote,
    notes,
  }
}

// ---------------------------------------------------------------------------
// staging 只读查询（默认实现；单测一律注入 stub，不真连 staging）
// ---------------------------------------------------------------------------

/**
 * staging 只读查询的 fetch 超时：登录 + 连接查询共享一个 30s 死线，保证
 * 「检测本体 ≤1 分钟」的承诺（超时 fail-closed 进 note，不假 blocked 假绿）。
 * 测试可用 fetchTimeoutMs 注入更短超时。
 */
export const STAGING_FETCH_TIMEOUT_MS = 30_000

function readAcceptanceAccount(): { identifier: string; password: string } | { error: string } {
  const file =
    process.env.POLO_ACCEPTANCE_ACCOUNTS_FILE ?? join(homedir(), '.polo-acceptance', 'accounts.json')
  if (!existsSync(file)) return { error: `缺存档账号档案：${file}（SKILL.md §3）` }
  // 与 launch.ts 同规：账号文件必须 0600，放宽权限拒绝读取（凭据防泄露）。
  const mode = statSync(file).mode & 0o777
  if (mode !== 0o600) {
    return { error: `账号文件权限不是 0600：${file}（当前 ${(mode & 0o777).toString(8)}）——chmod 600 后重试` }
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      accounts?: Record<string, { identifier?: string; password?: string }>
    }
    const account = parsed.accounts?.enterprise
    if (!account?.identifier || !account?.password) {
      return { error: `账号档案缺 enterprise 档 identifier/password：${file}` }
    }
    return { identifier: account.identifier, password: account.password }
  } catch {
    // 解析器的原始错误会回显出错处的标识符原文，可能带着密码段——只报文件路径
    // 与「格式错误」，错误对象原文不落任何输出（与 launch.ts 同规）。
    return { error: `账号档案不是合法 JSON：${file}（格式错误，详情不回显）` }
  }
}

/**
 * --staging-base-url 生产主机拒绝（与 launch.ts validateAdminUrl 同规）：传入
 * 地址的主机名与仓库 config-defaults.json defaults.adminUrl 的主机名相同（不分
 * 大小写、去尾部点）就拒绝——生产地址永不作为验收目标。返回 null = 放行。
 */
export function validateStagingBaseUrl(baseUrl: string, worktree: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch {
    return `--staging-base-url 不是合法地址：${baseUrl}`
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '--staging-base-url 只接受 http 与 https 地址'
  }
  const defaultsFile = join(worktree, 'apps', 'electron', 'resources', 'config-defaults.json')
  let productionHost = ''
  try {
    const defaults = JSON.parse(readFileSync(defaultsFile, 'utf8')) as { defaults?: { adminUrl?: string } }
    productionHost = new URL(defaults.defaults?.adminUrl ?? '').hostname
  } catch {
    return null // 读不到仓库默认配置就不比对（与 launch.ts 的 DEFAULTS_UNREADABLE 不同：这里只读检测，不拦运行）
  }
  const requestHost = parsed.hostname.replace(/\.+$/, '').toLowerCase()
  const prodHost = productionHost.replace(/\.+$/, '').toLowerCase()
  if (prodHost && requestHost === prodHost) {
    return `拒绝：--staging-base-url 的主机名 ${parsed.host} 与生产地址主机名相同——生产地址不作为验收目标，请用预发地址`
  }
  return null
}

/**
 * 只读验证 staging 模型点亮（staging-admin-verification.md §2 第 7 步口径）：
 * 业务登录（x-client: polo-webui）→ GET /api/llm-connections?productSpaceId=… →
 * connections 里的模型 id 覆盖 --require-model 列表。绝不写任何配置。
 */
export const defaultStagingQuery: StagingQuery = async (input) => {
  const models = input.models
  if (models.length === 0) return { lit: [], missing: [] }
  if (!input.spaceId) {
    return { lit: [], missing: models, note: '缺 --space-id：空间成员验证需要 productSpaceId' }
  }
  const account = readAcceptanceAccount()
  if ('error' in account) return { lit: [], missing: models, note: account.error }
  const base = input.baseUrl.endsWith('/') ? input.baseUrl : input.baseUrl + '/'
  // 登录与连接查询共享一个死线：任一步超时即整段 fail-closed。
  const deadline = AbortSignal.timeout(input.fetchTimeoutMs ?? STAGING_FETCH_TIMEOUT_MS)
  try {
    const loginRes = await fetch(base + 'api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client': 'polo-webui' },
      body: JSON.stringify({ identifier: account.identifier, password: account.password }),
      signal: deadline,
      // 307/308 会把含密码的请求体原样重发到重定向目标——拒绝跟随，fail-closed。
      redirect: 'error',
    })
    if (!loginRes.ok) {
      return { lit: [], missing: models, note: `staging 业务登录失败：HTTP ${loginRes.status}` }
    }
    const login = (await loginRes.json()) as { accessToken?: string }
    if (!login.accessToken) {
      return { lit: [], missing: models, note: 'staging 登录响应没有 accessToken' }
    }
    const connRes = await fetch(
      `${base}api/llm-connections?productSpaceId=${encodeURIComponent(input.spaceId)}`,
      {
        headers: { authorization: `Bearer ${login.accessToken}`, 'x-client': 'polo-webui' },
        signal: deadline,
        redirect: 'error',
      },
    )
    if (!connRes.ok) {
      return { lit: [], missing: models, note: `llm-connections 查询失败：HTTP ${connRes.status}` }
    }
    const payload = (await connRes.json()) as {
      connections?: Array<{ models?: Array<string | { id?: string; model?: string; slug?: string }> }>
    }
    const available = new Set<string>()
    for (const connection of payload.connections ?? []) {
      for (const model of connection.models ?? []) {
        if (typeof model === 'string') available.add(model)
        else for (const key of [model.id, model.model, model.slug] as const) {
          if (typeof key === 'string') available.add(key)
        }
      }
    }
    const missing = models.filter((model) => !available.has(model))
    return { lit: models.filter((model) => available.has(model)), missing }
  } catch (error) {
    // 网络错误消息只含 URL/协议层信息；超时归超时说清，凭据永不进 note。
    const errName = error instanceof Error ? error.name : ''
    const timedOut = errName === 'TimeoutError' || errName === 'AbortError'
    return {
      lit: [],
      missing: models,
      note: timedOut
        ? `staging 只读查询超时（>${input.fetchTimeoutMs ?? STAGING_FETCH_TIMEOUT_MS}ms 死线）——按只读查询失败处理`
        : `staging 只读查询失败：${errName || String(error)}`,
    }
  }
}

// ---------------------------------------------------------------------------
// 编排
// ---------------------------------------------------------------------------

function logLine(log: string[], message: string): void {
  log.push(message)
}

function buildCommand(buildCmd: string): string[] {
  return ['/bin/bash', '-c', buildCmd]
}

export async function runPreflight(options: PreflightOptions): Promise<PreflightReport> {
  const runner = options.runner ?? defaultRunner
  const queryStaging = options.queryStaging ?? defaultStagingQuery
  const items: PreflightItem[] = []
  const log: string[] = []
  const startedAt = new Date()
  let healMs = 0
  const timedHeal = <T>(action: () => T): T => {
    const start = Date.now()
    try {
      return action()
    } finally {
      healMs += Date.now() - start
    }
  }

  // ── 第 1 项：目录真实路径（实例目录 + 工作树都过 realpath） ──────────
  let instanceRoot = resolve(options.instanceRoot)
  let worktree = resolve(options.worktree)
  const symlinked: string[] = []
  if (!existsSync(instanceRoot)) {
    items.push({
      id: 'dir-realpath',
      status: 'blocked',
      detail: `实例目录不存在：${instanceRoot}`,
    })
    return finish(items, log, options, startedAt, healMs, instanceRoot, worktree)
  }
  if (!existsSync(worktree)) {
    items.push({
      id: 'dir-realpath',
      status: 'blocked',
      detail: `工作树不存在：${worktree}`,
    })
    return finish(items, log, options, startedAt, healMs, instanceRoot, worktree)
  }
  const realInstance = realpathSync(instanceRoot)
  if (realInstance !== instanceRoot) {
    symlinked.push(`实例目录 ${instanceRoot} → ${realInstance}`)
    instanceRoot = realInstance
  }
  const realWorktree = realpathSync(worktree)
  if (realWorktree !== worktree) {
    symlinked.push(`工作树 ${worktree} → ${realWorktree}`)
    worktree = realWorktree
  }
  logLine(log, `# instance-root resolved: ${instanceRoot}`)
  logLine(log, `# worktree resolved: ${worktree}`)
  if (symlinked.length > 0) {
    items.push({
      id: 'dir-realpath',
      status: 'autofixed',
      detail: `输入落在软链，已改用真实路径继续：${symlinked.join('；')}（软链目录会被文件校验拒绝）`,
    })
  } else {
    items.push({
      id: 'dir-realpath',
      status: 'pass',
      detail: `实例目录与工作树均为真实路径：${instanceRoot}`,
    })
  }

  // ── 先执行 worker 包链接检查/自愈（bun install 必须先于构建，
  //    client-driving.md §1.3：native worker 包没链接时构建「成功」但跑的是
  //    别的旧产物）；报告条目按 SKILL §1 顺序在后面统一排。 ─────────────────
  const workerVerdicts = WORKER_PACKAGES.map((pkg) => ({
    pkg: pkg.id,
    ...inspectWorkerLink(worktree, pkg.id),
  }))
  const badWorkers = workerVerdicts.filter((verdict) => !verdict.ok)
  let workerLinkItem: PreflightItem
  if (badWorkers.length === 0) {
    workerLinkItem = {
      id: 'worker-link',
      status: 'pass',
      detail: `worker 产物存在且指向本候选树（${WORKER_PACKAGES.map((p) => p.id).join('、')}）`,
    }
  } else {
    logLine(log, `# worker links bad: ${badWorkers.map((b) => `${b.pkg}(${b.reason})`).join(', ')}`)
    const install = timedHeal(() => runner(['bun', 'install'], worktree))
    logLine(
      log,
      `[heal] bun install (cwd=${worktree}) → exit ${install.exitCode}${install.stderrTail ? `\n[heal] bun install stderr tail:\n${install.stderrTail}` : ''}`,
    )
    if (install.exitCode !== 0) {
      workerLinkItem = {
        id: 'worker-link',
        status: 'blocked',
        detail: `worker 产物链接损坏（${badWorkers.map((b) => b.pkg).join('、')}）且重建链接失败（bun install exit ${install.exitCode ?? 'unknown'}）`,
      }
    } else {
      let workerBlocked: PreflightItem | undefined
      // 装完依赖后仍缺失的产物补跑对应 worker 构建（链接好了才构建）。
      for (const pkg of WORKER_PACKAGES) {
        const verdict = inspectWorkerLink(worktree, pkg.id)
        if (!verdict.ok && verdict.reason?.startsWith('产物缺失')) {
          const buildResult = timedHeal(() => runner(buildCommand(pkg.buildCmd), worktree))
          logLine(
            log,
            `[heal] ${pkg.buildCmd} (cwd=${worktree}) → exit ${buildResult.exitCode}${buildResult.stderrTail ? `\n[heal] ${pkg.id} stderr tail:\n${buildResult.stderrTail}` : ''}`,
          )
          if (buildResult.exitCode !== 0) {
            workerBlocked = {
              id: 'worker-link',
              status: 'blocked',
              detail: `${pkg.id} 产物缺失且构建失败（exit ${buildResult.exitCode ?? 'unknown'}）`,
            }
            break
          }
        } else if (!verdict.ok) {
          workerBlocked = {
            id: 'worker-link',
            status: 'blocked',
            detail: `${pkg.id} ${verdict.reason}：重建链接后仍外指本树之外，拒绝跑别人的旧产物`,
          }
          break
        }
      }
      workerLinkItem = workerBlocked ?? {
        id: 'worker-link',
        status: 'autofixed',
        detail: `worker 产物链接损坏，已重建（bun install + worker 构建）并指向本候选树`,
      }
    }
  }

  // ── 第 2 项执行：构建产物一致 + 生产形态证明 ──────────────────────────
  // mtime 新鲜 ≠ 生产形态：dev 形态（electron-dev 把 main 与 E2E preload 写同
  // 一 dist、watch 产物比源新）对 mtime 比较是盲区，必须追加既有
  // assert-production-electron-output --require-output 作为生产形态证明。
  // 测试旋钮显性化：覆盖生效必须打横幅（同 POO_LANE_TEST_BIN 惯例）——旋钮
  // 静默生效会让人误以为跑的是真实生产形态断言（明细谎报已实证）。
  const shapeCmd = process.env[PRODUCTION_SHAPE_CMD_ENV]?.trim() || PRODUCTION_SHAPE_CMD
  if (process.env[PRODUCTION_SHAPE_CMD_ENV]?.trim()) {
    const banner = `── ${PRODUCTION_SHAPE_CMD_ENV} 已覆盖生产形态断言命令：${shapeCmd}（仅供测试驱动，正常使用不要设置）`
    console.log(banner)
    logLine(log, banner)
  }
  const runShapeCheck = (): SyncRunResult => runner(buildCommand(shapeCmd), worktree)
  const freshness = inspectBuildFreshness(worktree)
  const freshShape = freshness.fresh ? runShapeCheck() : null
  let buildItem: PreflightItem
  if (freshness.fresh && freshShape?.exitCode === 0) {
    buildItem = {
      id: 'build-freshness',
      status: 'pass',
      detail: `构建产物与源树一致且为生产形态（${shapeCmd} exit 0）：${freshness.artifact}`,
    }
  } else {
    const staleReasons: string[] = []
    if (!freshness.fresh) {
      staleReasons.push(
        freshness.newerSources.length > 0
          ? `产物落后源树（${freshness.newerSources.length} 个源文件比 ${freshness.artifact} 新）`
          : `产物缺失 ${freshness.artifact}`,
      )
    }
    if (freshShape) {
      logLine(log, `[check] ${shapeCmd} (cwd=${worktree}) → exit ${freshShape.exitCode}`)
      staleReasons.push(
        freshShape.exitCode === null
          ? '生产形态断言无法确认退出码'
          : `生产形态断言未通过（exit ${freshShape.exitCode}）——dev 形态产物不能作为 E2E 目标`,
      )
      if (freshShape.stderrTail) logLine(log, `[check] shape stderr tail:\n${freshShape.stderrTail}`)
    } else {
      logLine(
        log,
        freshness.newerSources.length > 0
          ? `# stale: ${freshness.newerSources.length} source file(s) newer than ${freshness.artifact}`
          : `# stale: artifact missing ${freshness.artifact}`,
      )
    }
    logLine(log, `# stale: ${staleReasons.join('；')}`)
    const buildCmd = options.buildCmd ?? DEFAULT_BUILD_CMD
    const result = timedHeal(() => runner(buildCommand(buildCmd), worktree))
    logLine(
      log,
      `[heal] ${buildCmd} (cwd=${worktree}) → exit ${result.exitCode}${result.stderrTail ? `\n[heal] build stderr tail:\n${result.stderrTail}` : ''}`,
    )
    if (result.exitCode === null) {
      buildItem = {
        id: 'build-freshness',
        status: 'blocked',
        detail: `产物陈旧/非生产形态且无法确认构建退出码（${buildCmd}）：拒绝假绿`,
      }
    } else if (result.exitCode !== 0) {
      buildItem = {
        id: 'build-freshness',
        status: 'blocked',
        detail: `重构建退出码 ${result.exitCode}（BUILD_EXIT 非 0 不被吞，拒绝跑旧产物假绿）`,
      }
    } else {
      // 重构建成功后复跑生产形态断言：证明重建出来的是生产形态而不是又一次 dev 产物。
      const recheck = runShapeCheck()
      logLine(log, `[verify] ${shapeCmd} (cwd=${worktree}) → exit ${recheck.exitCode}`)
      if (recheck.exitCode === null) {
        buildItem = {
          id: 'build-freshness',
          status: 'blocked',
          detail: `重构建成功（exit 0）但生产形态断言无法确认退出码——拒绝无证明的假绿`,
        }
      } else if (recheck.exitCode !== 0) {
        buildItem = {
          id: 'build-freshness',
          status: 'blocked',
          detail: `重构建成功（exit 0）但生产形态断言仍不通过（exit ${recheck.exitCode}）——产物不是生产形态（dev 构建？），不能作为 E2E 目标`,
        }
      } else {
        buildItem = {
          id: 'build-freshness',
          status: 'autofixed',
          detail: `产物落后源树/非生产形态，已在真实路径 ${worktree} 重构建成功（exit 0）且生产形态断言通过`,
        }
      }
    }
  }

  // 报告条目按 SKILL §1 顺序：dir-realpath → build-freshness → worker-link → …
  items.push(buildItem, workerLinkItem)

  // ── 第 4 项：staging 配置点亮（只读；缺 → blocked 并列出缺项） ────────
  if (options.requireModels.length === 0) {
    items.push({
      id: 'staging-config',
      status: 'pass',
      detail: '未指定 --require-model，跳过 staging 配置点亮检测',
    })
  } else {
    const stagingBaseUrl = options.stagingBaseUrl ?? DEFAULT_STAGING_BASE_URL
    // 生产主机拒绝（launch.ts validateAdminUrl 同规）：传生产地址根本不发起查询。
    const stagingRejection = validateStagingBaseUrl(stagingBaseUrl, worktree)
    if (stagingRejection) {
      logLine(log, `# staging query rejected: ${stagingRejection}`)
      items.push({
        id: 'staging-config',
        status: 'blocked',
        detail: `${stagingRejection}——本脚本对 staging 只读，对生产不发包`,
      })
    } else {
      const staging = await queryStaging({
        baseUrl: stagingBaseUrl,
        spaceId: options.spaceId,
        models: options.requireModels,
      })
      logLine(
        log,
        `# staging query: lit=[${staging.lit.join(',')}] missing=[${staging.missing.join(',')}] note=${staging.note ?? '-'}`,
      )
      if (staging.missing.length === 0) {
        items.push({
          id: 'staging-config',
          status: 'pass',
          detail: `staging 配置已点亮：${staging.lit.join('、')}`,
        })
      } else {
        items.push({
          id: 'staging-config',
          status: 'blocked',
          detail: `staging 配置缺项：${staging.missing.join('、')}${staging.note ? `（${staging.note}）` : ''}——按绿单自主点亮后重跑预检；本脚本不写任何配置`,
        })
      }
    }
  }

  // ── 第 5 项：端口占用（被占 → blocked；绝不 kill） ───────────────────
  if (options.ports.length === 0) {
    items.push({
      id: 'port-free',
      status: 'pass',
      detail: '未指定 --port，跳过端口占用检测',
    })
  } else {
    const blockedPorts: string[] = []
    for (const port of options.ports) {
      const verdict = inspectPort(port, runner)
      logLine(
        log,
        `# port ${port}: ${verdict.error ? `error(${verdict.error})` : verdict.occupied ? `occupied by pid=${verdict.occupant?.pid}` : 'free'}`,
      )
      if (verdict.error) {
        blockedPorts.push(`${port}（${verdict.error}）`)
      } else if (verdict.occupied && verdict.occupant) {
        const who = [
          `pid=${verdict.occupant.pid}`,
          verdict.occupant.process ? `(${verdict.occupant.process})` : '',
          verdict.occupant.cwd ? `cwd=${verdict.occupant.cwd}` : '',
        ]
          .filter(Boolean)
          .join(' ')
        blockedPorts.push(`${port} 被占用：${who}`)
      } else if (verdict.occupied) {
        blockedPorts.push(`${port} 被占用（占用者信息读取失败）`)
      }
    }
    if (blockedPorts.length === 0) {
      items.push({
        id: 'port-free',
        status: 'pass',
        detail: `端口空闲：${options.ports.join('、')}`,
      })
    } else {
      items.push({
        id: 'port-free',
        status: 'blocked',
        detail: `${blockedPorts.join('；')}——报告占用者等人裁决，本脚本不 kill 任何进程`,
      })
    }
  }

  // ── 第 6 项：open-external 拦截接线（静态检查，POO-544） ───────────────
  const openExternalGuard = inspectOpenExternalGuard(worktree)
  logLine(log, `# open-external-guard: ${openExternalGuard.ok ? 'pass' : openExternalGuard.missing.join('; ')}`)
  items.push(
    openExternalGuard.ok
      ? {
          id: 'open-external-guard',
          status: 'pass',
          detail: '候选树 launch.ts 已内嵌 openExternal 录制不真开拦截与 open_external_log 接线（用户日常浏览器零新页）',
        }
      : {
          id: 'open-external-guard',
          status: 'blocked',
          detail: `候选树 launch.ts 缺 open-external 拦截接线（${openExternalGuard.missing.join('；')}）——旧候选树不起跑：会把登录确认页真开进用户日常浏览器`,
        },
  )

  // ── 第 7 项：连接器身份夹具保活（POO-546；夹具只影响需要已连接状态的旅程，永不阻塞） ──
  const connectorIdentity = inspectConnectorIdentity({
    identitiesDir: options.connectorIdentitiesDir,
    worktree,
    cliPath: options.connectorCliPath,
    cliRunner: options.connectorCliRunner,
  })
  for (const note of connectorIdentity.notes) logLine(log, note)
  items.push({ id: 'connector-identity', status: connectorIdentity.status, detail: connectorIdentity.detail })

  return finish(items, log, options, startedAt, healMs, instanceRoot, worktree)
}

function finish(
  items: PreflightItem[],
  log: string[],
  options: PreflightOptions,
  startedAt: Date,
  healMs: number,
  instanceRoot: string,
  worktree: string,
): PreflightReport {
  const finishedAt = new Date()
  const blocked = items.filter((item) => item.status === 'blocked')
  const passed = items.filter((item) => item.status !== 'blocked').length
  const detectionMs = Math.max(0, finishedAt.getTime() - startedAt.getTime() - healMs)
  const logDir = resolve(options.logDir ?? join(process.cwd(), '.gate-cache'))
  const stamp = finishedAt.toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + String(finishedAt.getMilliseconds()).padStart(3, '0')

  // 日志目录/文件写失败不炸 finish：汇总行明示「日志未落盘」，逐项结果照常回传。
  let logPath: string
  try {
    mkdirSync(logDir, { recursive: true })
    logPath = join(logDir, `preflight-${stamp}.log`)
  } catch (error) {
    logPath = `(日志未落盘：log-dir 不可用 ${logDir}：${error instanceof Error ? error.name : String(error)})`
  }

  const summaryLine = formatGateSummary({
    verdict: blocked.length === 0 ? 'green' : 'red',
    counts: `${passed}/${items.length} 通过`,
    countsKey: '检查',
    failuresKey: 'blocked',
    failures: blocked.map((item) => item.id),
    logPath,
  })

  const header = [
    '# polo e2e preflight (POO-494)',
    `# started: ${startedAt.toISOString()} finished: ${finishedAt.toISOString()}`,
    `# instance-root: ${options.instanceRoot} -> ${instanceRoot}`,
    `# worktree: ${options.worktree} -> ${worktree}`,
    `# require-model: ${options.requireModels.join(',') || '-'}  ports: ${options.ports.join(',') || '-'}`,
    `# shape-cmd: ${process.env[PRODUCTION_SHAPE_CMD_ENV]?.trim() || PRODUCTION_SHAPE_CMD}`,
    `# detection_ms: ${detectionMs} (heal_ms excluded from detection: ${healMs})`,
  ]
  if (detectionMs > 60_000) header.push(`# WARNING: detection took ${detectionMs}ms > 60s budget`)
  const logContent =
    header.join('\n') + '\n' + log.map((line) => line + '\n').join('') +
    items.map((item) => JSON.stringify(item) + '\n').join('') +
    summaryLine + '\n'
  if (!logPath.startsWith('(')) {
    try {
      writeFileSync(logPath, logContent, { mode: 0o600 })
    } catch (error) {
      logPath = `(日志未落盘：写入失败 ${error instanceof Error ? error.name : String(error)})`
    }
  }

  const finalSummary = logPath.startsWith('(')
    ? formatGateSummary({
        verdict: blocked.length === 0 ? 'green' : 'red',
        counts: `${passed}/${items.length} 通过`,
        countsKey: '检查',
        failuresKey: 'blocked',
        failures: blocked.map((item) => item.id),
        logPath,
      })
    : summaryLine

  return {
    items,
    summaryLine: finalSummary,
    exitCode: blocked.length === 0 ? 0 : 2,
    logPath,
    effectiveInstanceRoot: instanceRoot,
    effectiveWorktree: worktree,
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      'instance-root': { type: 'string' },
      worktree: { type: 'string' },
      'require-model': { type: 'string', multiple: true },
      port: { type: 'string', multiple: true },
      'space-id': { type: 'string' },
      'build-cmd': { type: 'string' },
      'log-dir': { type: 'string' },
      'staging-base-url': { type: 'string' },
    },
    strict: true,
  })
  if (!values['instance-root'] || !values.worktree) {
    console.error(
      '用法：bun scripts/e2e-preflight.ts --instance-root <路径> --worktree <路径> [--require-model <id>]… [--port <n>]… [--space-id <uuid>]',
    )
    process.exit(2)
  }
  const ports = (values.port ?? []).map((raw) => Number.parseInt(raw, 10))
  if (ports.some((port) => !Number.isInteger(port) || port <= 0)) {
    console.error('--port 必须是正整数端口')
    process.exit(2)
  }
  // 预检自身异常的兜底：任何未预期抛错都按 fail-closed 输出四字段汇总并 exit 2，
  // 绝不静默退出（否则调用方把「没跑成」当「没跑」或当绿）。
  try {
    const report = await runPreflight({
      instanceRoot: values['instance-root'],
      worktree: values.worktree,
      requireModels: values['require-model'] ?? [],
      ports,
      spaceId: values['space-id'],
      buildCmd: values['build-cmd'],
      logDir: values['log-dir'],
      stagingBaseUrl: values['staging-base-url'],
    })
    for (const item of report.items) {
      console.log(JSON.stringify(item))
    }
    console.log(report.summaryLine)
    process.exit(report.exitCode)
  } catch (error) {
    const detail = `预检自身异常，未完成检查（fail-closed）：${error instanceof Error ? error.name : String(error)}`
    console.log(JSON.stringify({ id: 'preflight', status: 'blocked', detail }))
    console.log(
      formatGateSummary({
        verdict: 'red',
        counts: '0/1 通过',
        countsKey: '检查',
        failuresKey: 'blocked',
        failures: ['preflight'],
        logPath: '(日志未落盘：预检异常中断)',
      }),
    )
    process.exit(2)
  }
}

if (import.meta.main) {
  await main()
}
