// POO-587 打包版自动登录入口：一条命令「起打包实例 → 登录 → 落证据 → 收尾」。
//
// 与 launch.ts（dev 形态）的差别：打包产物没有 wrapper、没有 session.json，也没有
// launch.ts 的七项核对——这里直接跑 .app 二进制（dist release 副本或隔离安装目录副本，
// 绝不碰 /Applications 与 DMG 卷内副本），隔离靠 buildChildEnv 同款 env
// （POLO_AI_CONFIG_DIR / POLO_AI_INSTANCE / POLO_AI_APP_NAME / HOME，launch.ts:555）。
//
// openExternal 护栏（Plan 决定 5 的降级结果，PoC 实证 2026-12-30）：CDP 注入拦
// window.electronAPI.openUrl 在打包形态不可行——contextBridge 把 window.electronAPI
// 定义成 { writable:false, configurable:false }（赋值静默失效、delete 失败、
// defineProperty 抛「Cannot redefine property: electronAPI」），renderer 侧换不掉它。
// 所以走方案 B：不注入，点「开始」会把 authorizeUrl 真开进系统浏览器（产品正常路径）；
// 本工具在系统侧探测真开（浏览器进程集合差分 + 到 admin origin/更新服务的新连接差分），
// 事件落 run/open-external-system.jsonl 并复制进证据目录（guard='none'）。journey 以
// openExternalRecordPolicy='system-side' 跳过 wrapper 录制断言（dev 链缺省 'require'，
// 行为不变，见 browser-login-real.ts）。
//
// 实例归属：归属记录 <实例目录>/run/packaged-login-owner.json（pid/端口/命令行/启动时间/
// 任务号/工作树）。启动前发现该实例已有存活进程时：本工具的记录且命令行匹配 → 复用
// （不重启）；无记录或不匹配 → INSTANCE_ALREADY_RUNNING，绝不碰他方实例。
//
// 收尾顺序（默认路径）：证据落盘并校验可解析 → SIGTERM 等 5s → SIGKILL → 核验调试端口
// 已关 → 只删 instance-<N> 内可重建数据（home/runtime/run；config、credentials、user-data
// 留作幂等重跑的登录态）。--keep-running 跳过停进程，但必须报告仍在跑的实例。
//
// 用法：
//   bun apps/electron/e2e/live-admin/packaged-login.ts --app auto --account enterprise \
//     --instance 5871 --evidence-dir <工作树之外的目录>

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  assertOutsideRepo,
  buildChildEnv,
  loadAccountProfile,
  LiveAdminError,
  pickEvidenceDir,
  stderrTail,
  validateAdminUrl,
  validateInstanceRoot,
} from './launch.ts'
import {
  attachMainWindow,
  CdpClient,
  fetchBrowserWsUrl,
  registerSecret,
  screenshot,
  sleep,
} from './cdp.ts'
import { runBrowserLoginRealJourney, type BrowserLoginRealResult, type BrowserLoginRealScenario } from './browser-login-real.ts'
import { whichScreen } from './login.ts'

// ------------------------------------------------------------------ 常量

/** 打包产物固定名（electron-builder 产物；安装副本同名）。 */
export const APP_BASENAME = 'Polo AI'
/** 二进制相对路径：Contents/MacOS/<应用名>。 */
export const APP_BINARY_RELATIVE = join('Contents', 'MacOS', APP_BASENAME)
/** 归属记录文件名（实例 run 目录下）。 */
export const OWNER_RECORD_BASENAME = 'packaged-login-owner.json'
/** 系统侧真开事件文件名（实例 run 目录下；JSONL，一行一条）。 */
export const SYSTEM_OPEN_LOG_BASENAME = 'open-external-system.jsonl'
/** 隔离 config.json 缺省 adminUrl（staging；可用 --admin-origin 覆盖，过生产主机名硬检查）。 */
export const PACKAGED_ADMIN_URL_DEFAULT = 'https://staging.admin.z-h-ai.com'
/** 打包实例缺省根目录（真实路径；/var、/tmp、/private 由 validateInstanceRoot 拦）。 */
export const PACKAGED_INSTANCE_ROOT_DEFAULT = join(homedir(), 'polo-acceptance-packaged')
/** 自动更新服务主机（auto-update.ts:5；连接观测用于「检查跑过」的间接证据）。 */
export const UPDATE_HOST = 'updates.polo.z-h-ai.com'
/** 等调试端口就绪的窗口（polo-boot-gate.sh:45-61 先例是 60s）。 */
export const BOOT_TIMEOUT_MS = 60000
/** SIGTERM 之后的宽限（超时 SIGKILL）。 */
export const TERM_WAIT_MS = 5000
/** 系统侧真开探测的采样间隔。 */
export const SYSTEM_OPEN_POLL_INTERVAL_MS = 500

/** macOS 常见浏览器 .app 包名片段：进程命令行含它即视为系统浏览器进程。 */
export const BROWSER_APP_PATTERNS = [
  '/Safari.app/',
  '/Google Chrome.app/',
  '/Chromium.app/',
  '/Arc.app/',
  '/Microsoft Edge.app/',
  '/Brave Browser.app/',
  '/Firefox.app/',
  '/Opera.app/',
  '/Vivaldi.app/',
  '/Dia.app/',
] as const

// ------------------------------------------------------------------ 类型

export interface PackagedLoginOptions {
  /** --app：'.app 绝对路径' 或 'auto'（先 release/mac-arm64 再 --install-dir 安装副本）。 */
  app: string
  /** --account：账号档案名（必填，走 loadAccountProfile）。 */
  account: string
  /** --instance：实例号（必填）。 */
  instance: number
  /** --instance-root：实例根目录；缺省 ~/polo-acceptance-packaged。 */
  instanceRoot?: string
  /** --install-dir：auto 时的安装副本查找目录。 */
  installDir?: string
  /** --admin-origin：缺省 staging。 */
  adminOrigin?: string
  /** --evidence-dir（或 POLO_ACCEPTANCE_EVIDENCE_DIR）：必填，不得落在工作树内。 */
  evidenceDir?: string
  /** --port：调试端口；缺省自动选空闲端口。 */
  port?: number
  /** --keep-running：不收尾（跳过停进程与清理）。 */
  keepRunning?: boolean
  /** --timeout-ms：登录等待预算；缺省 5 分钟（journey 缺省）。 */
  timeoutMs?: number
  /** --repo-root / --accounts-file：与链上其他入口同名同义。 */
  repoRoot?: string
  accountsFile?: string
}

/** .app 解析结果（二进制存在才认；DMG 卷内副本在解析层就拒）。 */
export interface ResolvedPackagedApp {
  appPath: string
  binaryPath: string
  resolvedFrom: 'explicit' | 'release-dist' | 'install-dir'
}

export interface OwnerRecord {
  pid: number
  port: number
  command: string
  started_at: string
  task: string
  worktree: string
}

/** 启动前的实例归属判定结论。 */
export type ExistingInstanceDecision = 'reuse' | 'stale' | 'foreign'

/** 系统侧真开/外联事件（run/open-external-system.jsonl 的一行）。 */
export interface SystemOpenEvent {
  ts: string
  kind: 'browser-process' | 'external-connection'
  detail: string
  pid: number
}

/** 进程表一行（ps -axo pid=,command= 的解析结果）。 */
export interface ProcessRow {
  pid: number
  command: string
}

/** 系统侧快照：浏览器进程行 + 观测主机的既有 TCP 连接。 */
export interface SystemOpenSnapshot {
  processes: ProcessRow[]
  connections: ConnectionRow[]
  takenAt: string
}

/**
 * 一条到观测主机的既有 TCP 连接（lsof）。pid 直接取自 lsof 的机器可读字段（-F pcn 的
 * p 记录），不从空格分隔的列里猜——lsof 的命令名本身可以带空格（如「Polo AI」）。
 */
export interface ConnectionRow {
  pid: number
  command: string
  /** lsof 的 n 字段：local->remote 地址。 */
  name: string
}

/** 连接的身份键（基线差分用）：pid + 对端地址。 */
export function connectionKey(row: ConnectionRow): string {
  return `${row.pid} ${row.name}`
}

/** 自动更新证据（打包构建关闭了 electron-log 落盘，检查结果不能从日志取证）。 */
export interface AutoUpdateEvidence {
  /** 隔离 config.json 里实际生效的开关（null = 配置不可读或未写）。 */
  auto_update_enabled: boolean | null
  /** 更新缓存 pending 目录里有没有安装包（无 = 没下载）。 */
  downloaded: boolean
  pending_dirs: { path: string; exists: boolean; files: string[] }[]
  /** 运行窗口内是否观测到到更新服务的连接（间接证明启动检查跑过）。 */
  check_observed: 'network-connection-detected' | 'not-observed'
  /** 打包形态拿不到检查结果（electron-log 在打包构建不落盘），如实置 null 不编值。 */
  available: null
  note: string
}

/** 打包登录结果 JSON（packaged-login-result.json，0600）。 */
export interface PackagedLoginResult {
  ok: boolean
  /** 成功时为 'OK'；失败时是 journey/LiveAdminError 的错误码。 */
  code: string
  message: string
  hint?: string
  /** 登录落点（幂等命中或登录成功时才有）。 */
  screen?: 'home' | 'space-select' | 'other'
  account_profile: string
  /** 启动时已登录（PKGL-02）：没重走登录，只补证据。 */
  already_logged_in: boolean
  /** openExternal 护栏档位：打包形态恒为 'none'（方案 B，见文件头）。 */
  guard: 'injected' | 'none' | 'unknown'
  /** 系统侧记录到的真开/外联事件数（run/open-external-system.jsonl 行数）。 */
  open_external_recorded: number
  open_external_real_opened: boolean
  auto_update: AutoUpdateEvidence
  candidate: {
    app_path: string
    app_version: string
    /** 本工具不构建产物；候选包由构建步骤单独产出并记录退出码（Plan 步骤 6）。 */
    build_exit_code: number | null
    resolved_from: 'explicit' | 'release-dist' | 'install-dir'
  }
  instance_dir: string
  debug_port: number
  reused: boolean
  client_pid: number
  screenshots: string[]
  teardown: { attempted: boolean; ok: boolean; client_exited: boolean; port_closed: boolean; detail: string }
  stderr_tail: string
}

export interface PackagedLoginOutcome {
  result: PackagedLoginResult
  resultPath: string
}

// ------------------------------------------------------------------ 纯函数（单测钉形状）

/** .app 的二进制路径（Contents/MacOS/<应用名>）。 */
export function appBinaryPath(appPath: string): string {
  return join(appPath, APP_BINARY_RELATIVE)
}

/**
 * 路径是否落在 DMG 挂载卷内（如 /Volumes/Polo AI 1/Polo AI.app）：卷内副本启动会走
 * startup handoff（index.ts:602-622），把安装动作交给已装副本，不能自动化。
 */
export function isDmgMountedPath(path: string): boolean {
  return path.includes('/Volumes/')
}

/**
 * .app 解析（--app 显式优先，auto 按顺序找候选）。二进制不存在才报 APP_NOT_FOUND；
 * DMG 卷内副本报 DMG_HANDOFF_RISK。
 */
export function resolvePackagedApp(input: {
  app: string
  repoRoot: string
  installDir?: string
}): ResolvedPackagedApp {
  const app = input.app.trim()
  if (!app) throw new LiveAdminError('USAGE_ERROR', '--app 必填（.app 路径或 auto）', 2)
  if (app !== 'auto' && !app.endsWith('.app')) {
    throw new LiveAdminError('USAGE_ERROR', `--app 要么是 auto，要么指向 .app 目录：${app}`, 2)
  }

  const candidates: { path: string; from: ResolvedPackagedApp['resolvedFrom'] }[] = []
  if (app === 'auto') {
    candidates.push({ path: join(input.repoRoot, 'apps', 'electron', 'release', 'mac-arm64', `${APP_BASENAME}.app`), from: 'release-dist' })
    const installDir = input.installDir?.trim()
    if (installDir) {
      candidates.push({ path: installDir.endsWith('.app') ? installDir : join(installDir, `${APP_BASENAME}.app`), from: 'install-dir' })
    }
  } else {
    candidates.push({ path: resolve(app), from: 'explicit' })
  }

  for (const candidate of candidates) {
    const appPath = resolve(candidate.path)
    if (isDmgMountedPath(appPath)) {
      throw new LiveAdminError(
        'DMG_HANDOFF_RISK',
        `拒绝使用 DMG 挂载卷内的副本：${appPath}（卷内副本启动会走 startup handoff，把安装动作交给已装副本，不能自动化）`,
        1,
        '先把 .app 拷到隔离安装目录（--install-dir）再用 --app 指过去，或用 --app auto 取 release 产物。',
      )
    }
    const binaryPath = appBinaryPath(appPath)
    if (existsSync(binaryPath)) return { appPath, binaryPath, resolvedFrom: candidate.from }
  }
  throw new LiveAdminError(
    'APP_NOT_FOUND',
    `找不到带 ${APP_BINARY_RELATIVE} 的候选包（按顺序找过：${candidates.map((candidate) => `${candidate.from}=${candidate.path}`).join('、')}）`,
    1,
    '先构建候选产物（bun run electron:dist:mac）或用 --app 指向现成的 .app。',
  )
}

/** Info.plist 的 CFBundleShortVersionString（读不到返回空串；不阻断）。 */
export function readAppBundleVersion(appPath: string): string {
  const result = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', join(appPath, 'Contents', 'Info.plist')], {
    encoding: 'utf8',
    timeout: 10000,
  })
  const raw = (result.stdout ?? '').trim()
  // plist 缺失时 PlistBuddy 把「File Doesn't Exist, Will Create: …」打到 stdout——那不是版本号。
  return /^\d[\w.+-]*$/.test(raw) ? raw : ''
}

/**
 * 打包实例的 userData 路径（index.ts:597-599：POLO_AI_INSTANCE 让 userData 多一层
 * instance-<N>；POLO_AI_APP_NAME 决定 Application Support 下的目录名）。Electron helper
 * 的 --user-data-dir 就是它——存活扫描按这个找，不靠猜。
 */
export function instanceUserDataPath(instance: number, appName = `Polo AI Acceptance ${instance}`): string {
  return join(homedir(), 'Library', 'Application Support', appName, `instance-${instance}`)
}

/**
 * 进程表行解析（ps -axo pid=,command= 的一行）：首个空白段是 pid，其余整段是命令行。
 * 命令行可能带换行转义，绝不按空格切尾部。
 */
export function parseProcessRow(line: string): ProcessRow | null {
  const match = /^\s*(\d+)\s+(.+)$/.exec(line)
  if (!match) return null
  const pid = Number.parseInt(match[1] ?? '', 10)
  if (!Number.isFinite(pid) || pid <= 0) return null
  return { pid, command: match[2] ?? '' }
}

/** 进程命令行是否属于系统浏览器（按 .app 包名片段；验收用的 Chrome for Testing 不在其中）。 */
export function isBrowserProcessCommand(command: string): boolean {
  return BROWSER_APP_PATTERNS.some((pattern) => command.includes(pattern))
}

/**
 * 启动前的实例归属判定：
 * - 'foreign'：实例号下已有存活进程，但不是本工具记录的那一个 → 报 INSTANCE_ALREADY_RUNNING，绝不碰。
 * - 'reuse'：本工具记录的进程还活着且命令行以当前候选包二进制开头 → 复用，不重启。
 * - 'stale'：记录缺失/损坏/进程已退出 → 可以重新起，覆盖记录。
 */
export function decideExistingInstance(input: {
  record: OwnerRecord | null
  binaryPath: string
  liveInstanceProcesses: ProcessRow[]
}): ExistingInstanceDecision {
  const record = input.record
  const recordUsable = record !== null
    && typeof record.command === 'string' && record.command.startsWith(input.binaryPath)
    && Number.isFinite(record.pid) && record.pid > 0
  if (recordUsable && record) {
    const alive = (() => { try { process.kill(record.pid, 0); return true } catch { return false } })()
    if (!alive) return 'stale'
    return 'reuse'
  }
  // 记录缺失/不匹配：进程表里仍出现本实例的 userData 路径 → 他方实例，不碰。
  if (input.liveInstanceProcesses.length > 0) return 'foreign'
  return 'stale'
}

/**
 * 系统侧真开/外联事件的差分：快照里新出现的系统浏览器进程、以及不属于本进程树的到观测
 * 主机的新连接。基线里已有的不算（浏览器本就常驻）；本实例自己的连接不算（admin 轮询）。
 */
export function diffSystemOpenEvents(input: {
  baseline: SystemOpenSnapshot
  current: SystemOpenSnapshot
  appPids: number[]
}): SystemOpenEvent[] {
  const events: SystemOpenEvent[] = []
  const ts = input.current.takenAt
  const knownPids = new Set(input.baseline.processes.map((row) => row.pid))
  const baselineConnections = new Set(input.baseline.connections.map(connectionKey))
  for (const row of input.current.processes) {
    if (knownPids.has(row.pid)) continue
    if (!isBrowserProcessCommand(row.command)) continue
    events.push({ ts, kind: 'browser-process', detail: row.command.slice(0, 200), pid: row.pid })
  }
  for (const row of input.current.connections) {
    if (baselineConnections.has(connectionKey(row))) continue
    if (input.appPids.includes(row.pid)) continue
    events.push({ ts, kind: 'external-connection', detail: `${row.command} pid=${row.pid} ${row.name}`.slice(0, 200), pid: row.pid })
  }
  return events
}

/**
 * 自动更新证据组装（纯函数）：开关读自隔离 config.json，downloaded 看 electron-updater 的
 * pending 目录（auto-update.ts:40-45）。available 恒为 null：打包构建关掉了 electron-log
 * 落盘（logger.ts 的 production 分支），启动检查结果拿不到，如实标注而不是编值。
 */
export function autoUpdateEvidence(input: {
  config: { autoUpdateEnabled?: boolean } | null
  pendingDirs: { path: string; exists: boolean; files: string[] }[]
  checkObserved: boolean
}): AutoUpdateEvidence {
  return {
    auto_update_enabled: input.config && typeof input.config.autoUpdateEnabled === 'boolean' ? input.config.autoUpdateEnabled : null,
    downloaded: input.pendingDirs.some((dir) => dir.files.length > 0),
    pending_dirs: input.pendingDirs,
    check_observed: input.checkObserved ? 'network-connection-detected' : 'not-observed',
    available: null,
    note: '打包构建关闭 electron-log 落盘，启动检查结果不能从日志取证；以隔离 config 开关 + 更新缓存 pending 目录为空 + 网络连接观测为准。',
  }
}

/** electron-updater 在 macOS 的更新缓存 pending 目录（auto-update.ts:40-45）；app home 与实例 home 两处都看。 */
export function updatePendingDirs(instanceDir: string, instance: number): { path: string; exists: boolean; files: string[] }[] {
  const appName = `Polo AI Acceptance ${instance}`
  const candidates = [
    join(instanceDir, 'home', 'Library', 'Caches', `${appName}-updater`, 'pending'),
    join(homedir(), 'Library', 'Caches', `${appName}-updater`, 'pending'),
  ]
  return candidates.map((path) => {
    try {
      return { path, exists: true, files: readdirSync(path) }
    } catch {
      return { path, exists: false, files: [] }
    }
  })
}

/** 收尾断言：客户端必须退出、调试端口必须真的关了（无监听且端点不可达）。 */
export function teardownVerdict(input: { clientExited: boolean; portListeners: number[]; wsReachable: boolean }): {
  ok: boolean
  clientExited: boolean
  portClosed: boolean
  detail: string
} {
  const portClosed = input.portListeners.length === 0 && !input.wsReachable
  const ok = portClosed && input.clientExited
  const detail = ok
    ? '客户端已退出，调试端口已关闭'
    : [
      input.clientExited ? '客户端已退出' : '客户端进程仍在（收尾失败）',
      input.portListeners.length > 0 ? `端口仍有监听者 pid=${input.portListeners.join(',')}` : '',
      input.wsReachable ? '调试端点仍可达' : '',
    ].filter(Boolean).join('；')
  return { ok, clientExited: input.clientExited, portClosed, detail }
}

/**
 * 归属判定 → 失败（只有 foreign 失败）：本工具实例复用（reuse）、过期记录重启（stale）都放行，
 * 他方实例一律 INSTANCE_ALREADY_RUNNING 且绝不碰（Plan 决定 4）。
 */
export function existingInstanceFailure(
  decision: ExistingInstanceDecision,
  detail: { instance: number; recordFound: boolean; liveCount: number; ownerRecordPath: string; userDataPath: string },
): LiveAdminError | null {
  if (decision !== 'foreign') return null
  return new LiveAdminError(
    'INSTANCE_ALREADY_RUNNING',
    `实例 ${detail.instance} 已有存活进程但不是本工具起的（归属记录${detail.recordFound ? '与当前候选包不匹配' : '缺失'}；进程表按 userData 命中 ${detail.liveCount} 条）`,
    1,
    `核对是谁在跑（非本工具实例一律不碰）：归属记录 ${detail.ownerRecordPath}；进程 --user-data-dir 含 ${detail.userDataPath}。`,
  )
}

/**
 * 收尾要删的可重建数据（端口确认关闭才删）：home/runtime/run 是每次启动重建的；
 * config、credentials、user-data 是登录态（幂等重跑靠它），永远不在清理目标里。
 */
export function rebuildableCleanupTargets(instanceDir: string, verdictOk: boolean): string[] {
  if (!verdictOk) return []
  return ['home', 'runtime', 'run'].map((dir) => join(instanceDir, dir))
}

/** CLI 参数解析（用法错误退出码 2；其余核对在启动链里做）。 */
export function parsePackagedLoginArgs(argv: string[]): PackagedLoginOptions {
  const getArg = (name: string): string | undefined => {
    const index = argv.indexOf(name)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const hasFlag = (name: string): boolean => argv.includes(name)
  const boundedInt = (raw: string | undefined, label: string, max: number): number | undefined => {
    if (raw === undefined) return undefined
    if (!/^\d+$/.test(raw)) throw new LiveAdminError('USAGE_ERROR', `${label} 必须是正整数，收到：${raw}`, 2)
    const value = Number.parseInt(raw, 10)
    if (value < 1 || value > max) throw new LiveAdminError('USAGE_ERROR', `${label} 必须在 1 到 ${max} 之间，收到：${raw}`, 2)
    return value
  }

  const app = getArg('--app') ?? 'auto'
  const account = getArg('--account') ?? ''
  if (!account) throw new LiveAdminError('USAGE_ERROR', 'packaged-login.ts 需要 --account <档案名>（如 enterprise）', 2)
  const instance = boundedInt(getArg('--instance') ?? process.env.POLO_LIVE_ADMIN_INSTANCE, '--instance', 99999)
  if (instance === undefined) throw new LiveAdminError('USAGE_ERROR', 'packaged-login.ts 需要 --instance <正整数>', 2)
  const port = boundedInt(getArg('--port'), '--port', 65535)
  const timeoutMs = boundedInt(getArg('--timeout-ms'), '--timeout-ms', 2_147_483_647)

  const evidenceDir = getArg('--evidence-dir') ?? process.env.POLO_ACCEPTANCE_EVIDENCE_DIR
  if (!evidenceDir) throw new LiveAdminError('USAGE_ERROR', 'packaged-login.ts 需要 --evidence-dir（或环境变量 POLO_ACCEPTANCE_EVIDENCE_DIR）', 2)

  return {
    app,
    account,
    instance,
    instanceRoot: getArg('--instance-root') ?? undefined,
    installDir: getArg('--install-dir') ?? undefined,
    adminOrigin: getArg('--admin-origin') ?? undefined,
    evidenceDir,
    ...(port !== undefined ? { port } : {}),
    keepRunning: hasFlag('--keep-running'),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    repoRoot: getArg('--repo-root') ?? undefined,
    accountsFile: getArg('--accounts-file') ?? undefined,
  }
}

// ------------------------------------------------------------------ 进程与系统观测（薄封装）

function psProcessRows(): ProcessRow[] {
  const out = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 15000 }).stdout ?? ''
  return out.split('\n').map(parseProcessRow).filter((row): row is ProcessRow => row !== null)
}

function browserProcessRows(): ProcessRow[] {
  return psProcessRows().filter((row) => isBrowserProcessCommand(row.command))
}

function resolveHostIps(host: string): string[] {
  const out = spawnSync('dscacheutil', ['-q', 'host', '-a', 'name', host], { encoding: 'utf8', timeout: 10000 }).stdout ?? ''
  return [...out.matchAll(/ip_address:\s*(\S+)/g)].map((match) => match[1] ?? '').filter(Boolean)
}

/** 观测主机集合解析成去重后的 IP 列表（dscacheutil 失败的主机只是贡献 0 条）。 */
function resolveObservedIps(hosts: string[]): string[] {
  return [...new Set(hosts.flatMap(resolveHostIps))]
}

/**
 * 解析 lsof -nP -iTCP -sTCP:ESTABLISHED -F pcn 的机器可读输出：每条记录是 p<pid>、
 * c<命令名>、n<地址> 三行。命令名带空格也不歧义；残缺记录（缺 pid 或地址）跳过。
 */
export function parseLsofConnectionRows(raw: string): ConnectionRow[] {
  const rows: ConnectionRow[] = []
  let current: Partial<ConnectionRow> | null = null
  for (const line of raw.split('\n')) {
    if (line.startsWith('p')) {
      if (current && current.pid !== undefined && current.pid > 0 && current.name) rows.push({ pid: current.pid, command: current.command ?? '', name: current.name })
      const pid = Number.parseInt(line.slice(1), 10)
      current = { pid: Number.isFinite(pid) ? pid : 0 }
    } else if (line.startsWith('c')) {
      if (current) current.command = line.slice(1)
    } else if (line.startsWith('n')) {
      if (current) current.name = line.slice(1)
    }
  }
  if (current && current.pid !== undefined && current.pid > 0 && current.name) rows.push({ pid: current.pid, command: current.command ?? '', name: current.name })
  return rows
}

/** 到观测 IP 集合的既有 TCP 连接（lsof 机器可读格式）；解析不出 IP 返回空。 */
function connectionsToIps(ips: string[]): ConnectionRow[] {
  if (ips.length === 0) return []
  const out = spawnSync('lsof', ['-nP', '-iTCP', '-sTCP:ESTABLISHED', '-F', 'pcn'], { encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024 }).stdout ?? ''
  return parseLsofConnectionRows(out).filter((row) => ips.some((ip) => row.name.includes(`->${ip}:`)))
}

function portListenerPids(port: number): number[] {
  const out = spawnSync('lsof', ['-t', '-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 15000 }).stdout ?? ''
  return out.split('\n').map((line) => Number.parseInt(line.trim(), 10)).filter((pid) => Number.isFinite(pid) && pid > 0)
}

/** 端口占用者的描述（进程名 + 启动时间）；只报告，不杀。 */
function portListenerDescription(port: number): string {
  const pids = portListenerPids(port)
  if (pids.length === 0) return ''
  const rows = psProcessRows()
  return pids.map((pid) => {
    const row = rows.find((candidate) => candidate.pid === pid)
    const started = (spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 10000 }).stdout ?? '').trim()
    return `pid=${pid}${started ? `（启动于 ${started}）` : ''} ${row?.command.slice(0, 160) ?? ''}`
  }).join('；')
}

function descendantPids(root: number): number[] {
  const out = spawnSync('pgrep', ['-P', String(root)], { encoding: 'utf8', timeout: 10000 }).stdout ?? ''
  const children = out.split('\n').map((line) => Number.parseInt(line.trim(), 10)).filter((pid) => Number.isFinite(pid) && pid > 0)
  const all = [...children]
  for (const child of children) all.push(...descendantPids(child))
  return all
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

/** 自动选空闲端口（绑定后立刻释放；竞态窗口由启动后的监听者归属核对兜住）。 */
async function pickFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer()
    server.once('error', (error) => rejectPort(error))
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolvePort(port) : rejectPort(new Error('无法取得空闲端口'))))
    })
  })
}

// ------------------------------------------------------------------ 系统侧真开探测

interface SystemOpenWatcher {
  stop: () => void
}

/**
 * journey 期间的真开探测：边跑边把差分事件追加进 run/open-external-system.jsonl
 * （打包形态方案 B 的「系统侧记录」，替代 wrapper 的 open-external.jsonl）。
 * 停止后由调用方读全量事件落证据。
 */
function runSystemOpenWatcher(input: {
  systemOpenLogPath: string
  baseline: SystemOpenSnapshot
  ips: string[]
  appPids: () => number[]
}): SystemOpenWatcher {
  let stopped = false
  void (async () => {
    while (!stopped) {
      const current: SystemOpenSnapshot = {
        processes: browserProcessRows(),
        connections: connectionsToIps(input.ips),
        takenAt: new Date().toISOString(),
      }
      for (const event of diffSystemOpenEvents({ baseline: input.baseline, current, appPids: input.appPids() })) {
        try { appendFileSync(input.systemOpenLogPath, `${JSON.stringify(event)}\n`, { mode: 0o600 }) } catch { /* 记录失败不挡流程 */ }
      }
      await sleep(SYSTEM_OPEN_POLL_INTERVAL_MS)
    }
  })()
  return { stop: () => { stopped = true } }
}

function readSystemOpenEvents(path: string): SystemOpenEvent[] {
  if (!existsSync(path)) return []
  const events: SystemOpenEvent[] = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as { ts?: unknown; kind?: unknown; detail?: unknown; pid?: unknown }
      if (typeof parsed.ts === 'string' && (parsed.kind === 'browser-process' || parsed.kind === 'external-connection') && typeof parsed.detail === 'string') {
        events.push({ ts: parsed.ts, kind: parsed.kind, detail: parsed.detail, pid: typeof parsed.pid === 'number' ? parsed.pid : 0 })
      }
    } catch { /* 坏行跳过 */ }
  }
  return events
}

/** 附着主窗口取当前落点（幂等命中检测；失败返回 undefined）。 */
async function probeScreen(wsUrl: string): Promise<PackagedLoginResult['screen'] | undefined> {
  try {
    const cdp = await CdpClient.connect(wsUrl, 5000)
    try {
      const main = await attachMainWindow(cdp, 10000)
      const screen = await whichScreen(main)
      return screen === 'other' ? undefined : screen
    } finally {
      cdp.close()
    }
  } catch {
    return undefined
  }
}

// ------------------------------------------------------------------ 编排

/**
 * 打包登录主链。先做所有不碰进程的核对（参数、.app、证据目录、实例归属、账号档案、端口），
 * 这些核对失败直接抛 LiveAdminError（没有进程需要收尾）；起进程之后的失败一律
 * 「先收尾进程，再写失败证据」，不留孤儿实例。
 */
export async function runPackagedLogin(options: PackagedLoginOptions): Promise<PackagedLoginOutcome> {
  const startedAt = new Date().toISOString()
  const repoRoot = resolve(options.repoRoot ?? resolve(import.meta.dir, '..', '..', '..', '..'))

  // ---- 阶段 1：不碰进程的核对。 ----
  const app = resolvePackagedApp({ app: options.app, repoRoot, installDir: options.installDir })
  const appVersion = readAppBundleVersion(app.appPath)
  const adminOrigin = validateAdminUrl(options.adminOrigin?.trim() || PACKAGED_ADMIN_URL_DEFAULT, repoRoot).origin
  const adminOriginHost = new URL(adminOrigin).hostname

  const evidenceDirRaw = pickEvidenceDir(options.evidenceDir)
  if (!evidenceDirRaw) throw new LiveAdminError('USAGE_ERROR', 'packaged-login.ts 需要 --evidence-dir（或环境变量 POLO_ACCEPTANCE_EVIDENCE_DIR）', 2)
  const evidenceDir = evidenceDirRaw
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })

  const instanceRoot = validateInstanceRoot(options.instanceRoot) ?? PACKAGED_INSTANCE_ROOT_DEFAULT
  const instanceDir = join(resolve(instanceRoot), `instance-${options.instance}`)
  const runDir = join(instanceDir, 'run')
  const configPath = join(instanceDir, 'config', 'config.json')
  const ownerRecordPath = join(runDir, OWNER_RECORD_BASENAME)
  const systemOpenLogPath = join(runDir, SYSTEM_OPEN_LOG_BASENAME)
  const clientStderrPath = join(runDir, 'client-stderr.log')

  // 账号档案（0600 校验与秘密安全错误信息都在 loadAccountProfile 里）；秘密只进 evaluate
  // 表达式，登记后所有 redactSecrets 出口（cdp.ts 的错误/等待回显）都会遮掉。
  const accountProfile = await loadAccountProfile(options.account, options.accountsFile)
  registerSecret(accountProfile.password)
  registerSecret(accountProfile.identifier)

  // 实例归属核对（任何进程启动之前）。
  let record: OwnerRecord | null = null
  try { record = JSON.parse(readFileSync(ownerRecordPath, 'utf8')) as OwnerRecord } catch { record = null }
  const liveInstanceProcesses = psProcessRows().filter((row) => row.command.includes(instanceUserDataPath(options.instance)))
  const decision = decideExistingInstance({ record, binaryPath: app.binaryPath, liveInstanceProcesses })
  const reused = decision === 'reuse'
  if (decision === 'foreign') {
    const failure = existingInstanceFailure(decision, {
      instance: options.instance,
      recordFound: record !== null,
      liveCount: liveInstanceProcesses.length,
      ownerRecordPath,
      userDataPath: instanceUserDataPath(options.instance),
    })
    if (failure) throw failure
  }

  // 端口：复用时用归属记录里的端口；否则显式指定或自动选空闲端口。
  let debugPort = reused ? record?.port ?? 0 : options.port ?? 0
  if (!debugPort) debugPort = await pickFreePort()
  if (debugPort < 1 || debugPort > 65535) throw new LiveAdminError('USAGE_ERROR', `--port 必须在 1 到 65535 之间，收到：${String(debugPort)}`, 2)
  if (!reused) {
    const occupier = portListenerDescription(debugPort)
    if (occupier) {
      throw new LiveAdminError('DEBUG_PORT_IN_USE', `调试端口 ${debugPort} 已被占用：${occupier}`, 1, '换 --port 或不指定让工具自动选空闲端口；本工具不代杀占用进程。')
    }
  }

  // ---- 阶段 2：起进程之后的链路；任何失败先收尾进程再落失败证据。
  let clientPid = 0
  let wsUrl = ''
  let child: ChildProcess | null = null
  let spawnAttempted = false
  let spawnError = ''
  let journey: BrowserLoginRealResult | null = null
  let watcher: SystemOpenWatcher | null = null
  const resultPath = join(evidenceDir, 'packaged-login-result.json')
  try {
    // 隔离 config（staging adminUrl + 关自动下载）。复用时不动实例现有配置。
    if (!reused) {
      for (const dir of [instanceDir, runDir, join(instanceDir, 'config'), join(instanceDir, 'home'), join(instanceDir, 'credentials')]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
      }
      writeFileSync(
        configPath,
        `${JSON.stringify({ workspaces: [], adminUrl: `${adminOrigin}/`, activeSessionId: 'x', autoUpdateEnabled: false }, null, 2)}\n`,
        { mode: 0o600 },
      )
      try { rmSync(systemOpenLogPath, { force: true }) } catch { /* 不存在 */ }
    }

    // 系统侧真开探测基线（点「开始」之前取）：admin origin 与更新服务的既有连接、常驻浏览器进程。
    const observedHosts = [adminOriginHost, UPDATE_HOST]
    const observedIps = resolveObservedIps(observedHosts)
    const baseline: SystemOpenSnapshot = {
      processes: browserProcessRows(),
      connections: connectionsToIps(observedIps),
      takenAt: new Date().toISOString(),
    }

    if (reused) {
      const probe = await fetchBrowserWsUrl(debugPort, 3000).catch(() => '')
      if (!probe) {
        throw new LiveAdminError('SESSION_NOT_RUNNING', `归属记录指向的调试端口 ${debugPort} 连不上（记录 ${ownerRecordPath}）`, 1, '记录可能过期：确认实例进程还在，或清掉记录重新起。')
      }
      wsUrl = probe
      clientPid = record?.pid ?? 0
      console.error(`[packaged-login] 复用本工具实例：pid ${clientPid}，调试端口 ${debugPort}`)
    } else {
      const env = buildChildEnv(process.env as Record<string, string | undefined>, instanceDir, options.instance)
      console.error(`[packaged-login] 启动打包实例：${app.appPath}（版本 ${appVersion || '(未知)'}），调试端口 ${debugPort}`)
      // spawn 失败（二进制不可执行等）走 child 的 error 事件而不是抛异常：吞掉它会让
      // 未处理的 error 事件直接崩掉 CLI，连失败证据都落不了盘。
      spawnAttempted = true
      child = spawn(app.binaryPath, [`--remote-debugging-port=${debugPort}`], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      clientPid = child.pid ?? 0
      child.on('error', (error) => { spawnError = error instanceof Error ? error.message : String(error) })
      writeFileSync(
        ownerRecordPath,
        `${JSON.stringify({ pid: clientPid, port: debugPort, command: `${app.binaryPath} --remote-debugging-port=${debugPort}`, started_at: startedAt, task: 'POO-587', worktree: repoRoot } satisfies OwnerRecord, null, 2)}\n`,
        { mode: 0o600 },
      )
      child.stderr?.on('data', (chunk: Buffer) => {
        try { appendFileSync(clientStderrPath, chunk, { mode: 0o600 }) } catch { /* 日志失败不挡流程 */ }
      })
      child.on('exit', (code) => {
        if (typeof code === 'number' && code !== 0) console.error(`[packaged-login] 客户端退出：code=${code}`)
      })
      const bootDeadline = Date.now() + BOOT_TIMEOUT_MS
      while (Date.now() < bootDeadline) {
        if (spawnError) break
        try {
          wsUrl = await fetchBrowserWsUrl(debugPort, 2000)
          break
        } catch { await sleep(500) }
      }
      if (!wsUrl) {
        const spawnDetail = spawnError ? `spawn 失败：${spawnError}。` : ''
        throw new LiveAdminError('BOOT_TIMEOUT', `${BOOT_TIMEOUT_MS}ms 内调试端口未就绪（${debugPort}）。${spawnDetail}`, 1, `查看 ${clientStderrPath}；客户端可能被单实例锁挡住或启动即崩。`)
      }
      // 端口归属核对：监听者必须全在本进程树里（选中的端口被别人抢了就报，不杀）。
      const listeners = portListenerPids(debugPort)
      const subtree = [clientPid, ...descendantPids(clientPid)]
      const foreign = listeners.filter((pid) => !subtree.includes(pid))
      if (foreign.length > 0) {
        throw new LiveAdminError('DEBUG_PORT_IN_USE', `调试端口 ${debugPort} 的监听者不属于本次启动的进程树（pid=${foreign.join(',')}）`, 1, '换 --port；本工具不代杀占用进程。')
      }
      console.error(`[packaged-login] 调试端口就绪（pid ${clientPid}）`)
    }

    // 幂等（PKGL-02）：启动时已在主页/空间选择就不起 journey（不起验收浏览器、不点开始、
    // 也就没有 openExternal），只补证据。否则照常走真链路 journey。
    const preScreen = await probeScreen(wsUrl)
    if (preScreen !== undefined) {
      console.error(`[packaged-login] 已登录（screen=${preScreen}），跳过登录链只补证据`)
      const shots: string[] = []
      try {
        const cdp = await CdpClient.connect(wsUrl, 5000)
        try {
          const main = await attachMainWindow(cdp, 10000)
          await screenshot(main, join(evidenceDir, 'packaged-login-already-logged-in.png'))
          shots.push(join(evidenceDir, 'packaged-login-already-logged-in.png'))
        } finally {
          cdp.close()
        }
      } catch { /* 截图失败不挡流程 */ }
      journey = {
        ok: true,
        scenario: 'approve' as BrowserLoginRealScenario,
        screen: preScreen,
        screenshots: shots,
        account_profile: options.account,
        open_external_recorded: 0,
      }
    } else {
      watcher = runSystemOpenWatcher({
        systemOpenLogPath,
        baseline,
        ips: observedIps,
        appPids: () => [clientPid, ...descendantPids(clientPid)],
      })
      try {
        journey = await runBrowserLoginRealJourney(
          { cdp_ws_url: wsUrl },
          {
            instanceDir,
            scenario: 'approve' as BrowserLoginRealScenario,
            adminOrigin,
            evidenceDir,
            accountProfile: options.account,
            identifier: accountProfile.identifier,
            password: accountProfile.password,
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            clientStderrPath,
            openExternalLogPath: systemOpenLogPath,
            openExternalRecordPolicy: 'system-side',
          },
        )
      } finally {
        watcher.stop()
        watcher = null
      }
    }

    // 事件与落点：真开事件复制进证据目录（实例 run/ 收尾会被清）。
    const openEvents = readSystemOpenEvents(systemOpenLogPath)
    if (existsSync(systemOpenLogPath)) {
      try { copyFileSync(systemOpenLogPath, join(evidenceDir, SYSTEM_OPEN_LOG_BASENAME)) } catch { /* 复制失败不挡流程 */ }
    }
    if (journey.ok) {
      console.error(`[packaged-login] journey 成功：screen=${journey.screen}，系统侧真开/外联事件 ${openEvents.length} 条`)
    } else {
      console.error(`[packaged-login] journey 失败：code=${journey.code}（${journey.message.slice(0, 200)}）`)
    }

    const result: PackagedLoginResult = {
      ok: journey.ok,
      code: journey.ok ? 'OK' : journey.code,
      message: journey.ok ? `登录完成（screen=${journey.screen}）` : journey.message,
      ...(journey.ok ? {} : journey.hint ? { hint: journey.hint } : {}),
      ...(journey.ok ? { screen: journey.screen } : {}),
      account_profile: options.account,
      already_logged_in: journey.ok && preScreen !== undefined,
      guard: 'none',
      open_external_recorded: openEvents.length,
      open_external_real_opened: openEvents.length > 0,
      auto_update: autoUpdateEvidence({
        config: readConfigJson(configPath),
        pendingDirs: updatePendingDirs(instanceDir, options.instance),
        // 打包构建不落 electron-log，「检查跑过」只能靠观测到到更新服务 IP 的外联（间接证据）。
        checkObserved: readSystemOpenEvents(systemOpenLogPath).some(
          (event) => event.kind === 'external-connection' && observedIps.some((ip) => event.detail.includes(ip)),
        ),
      }),
      candidate: {
        app_path: app.appPath,
        app_version: appVersion,
        build_exit_code: null,
        resolved_from: app.resolvedFrom,
      },
      instance_dir: instanceDir,
      debug_port: debugPort,
      reused,
      client_pid: clientPid,
      screenshots: journey.screenshots,
      teardown: { attempted: false, ok: false, client_exited: false, port_closed: false, detail: '尚未收尾' },
      stderr_tail: journey.ok ? '' : journey.stderrTail || stderrTail(clientStderrPath) || '',
    }

    // ---- 收尾（默认路径）：证据先落盘并校验可解析，再停进程。
    writeResult(resultPath, result)
    if (options.keepRunning) {
      result.teardown = {
        attempted: false,
        ok: true,
        client_exited: false,
        port_closed: false,
        detail: `--keep-running：实例仍在跑 pid=${clientPid} 端口=${debugPort} 归属记录=${ownerRecordPath}`,
      }
      writeResult(resultPath, result)
      console.error(`[packaged-login] ${result.teardown.detail}`)
      return { result, resultPath }
    }
    result.teardown = await teardownClient({ clientPid, debugPort, instanceDir })
    writeResult(resultPath, result)
    console.error(`[packaged-login] 收尾：${result.teardown.detail}`)
    return { result, resultPath }
  } catch (error) {
    // 起进程之后的失败：先收尾进程（尽力而为），失败证据落盘后再抛。
    // spawn 失败（没有 pid）也算「起过」——config/home/credentials 已经写出来了，照样清。
    const touchedInstance = clientPid > 0 || spawnAttempted
    if (clientPid > 0) {
      try { process.kill(clientPid, 'SIGTERM') } catch { /* 已退出 */ }
      const deadline = Date.now() + TERM_WAIT_MS
      while (Date.now() < deadline && alive(clientPid)) await sleep(200)
      if (alive(clientPid)) { try { process.kill(clientPid, 'SIGKILL') } catch { /* 已退出 */ } }
    }
    if (touchedInstance) {
      for (const target of rebuildableCleanupTargets(instanceDir, true)) {
        try { rmSync(target, { recursive: true, force: true }) } catch { /* 不存在 */ }
      }
    }
    const failure: PackagedLoginResult = {
      ok: false,
      code: error instanceof LiveAdminError ? error.code : 'INTERNAL_ERROR',
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof LiveAdminError && error.hint ? { hint: error.hint } : {}),
      account_profile: options.account,
      already_logged_in: false,
      guard: 'none',
      open_external_recorded: 0,
      open_external_real_opened: false,
      auto_update: autoUpdateEvidence({ config: null, pendingDirs: [], checkObserved: false }),
      candidate: { app_path: app.appPath, app_version: appVersion, build_exit_code: null, resolved_from: app.resolvedFrom },
      instance_dir: instanceDir,
      debug_port: debugPort,
      reused,
      client_pid: clientPid,
      screenshots: [],
      teardown: {
        attempted: touchedInstance,
        ok: clientPid === 0 || !alive(clientPid),
        client_exited: clientPid === 0 || !alive(clientPid),
        port_closed: clientPid === 0 || portListenerPids(debugPort).length === 0,
        detail: !touchedInstance
          ? '失败发生在起进程之前，无需收尾'
          : clientPid > 0
            ? '失败路径：已尽力停掉本次起的实例'
            : `失败路径：客户端没起来（${spawnError || 'spawn 未返回 pid'}），已清掉本次写出的可重建数据`,
      },
      stderr_tail: stderrTail(clientStderrPath) || '',
    }
    writeResult(resultPath, failure)
    throw error
  }
}

function readConfigJson(path: string): { autoUpdateEnabled?: boolean } | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as { autoUpdateEnabled?: boolean }
  } catch {
    return null
  }
}

function writeResult(path: string, result: PackagedLoginResult): void {
  writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
  try { JSON.parse(readFileSync(path, 'utf8')) } catch (error) {
    throw new LiveAdminError('EVIDENCE_UNREADABLE', `证据 JSON 落盘后不可解析：${path}（${error instanceof Error ? error.message : String(error)}）`, 1)
  }
}

/**
 * 收尾（默认路径）：SIGTERM 等 5s → SIGKILL → 核验调试端口已关 → 只删 instance-<N> 内
 * 可重建数据（home/runtime/run；config、credentials、user-data 留作幂等重跑的登录态）。
 * 端口没关就不清目录（客户端可能还要写），如实报收尾失败。
 */
async function teardownClient(input: { clientPid: number; debugPort: number; instanceDir: string }): Promise<PackagedLoginResult['teardown']> {
  const { clientPid, debugPort, instanceDir } = input
  if (alive(clientPid)) {
    try { process.kill(clientPid, 'SIGTERM') } catch { /* 已退出 */ }
    const termDeadline = Date.now() + TERM_WAIT_MS
    while (Date.now() < termDeadline && alive(clientPid)) await sleep(200)
    if (alive(clientPid)) {
      console.error(`[packaged-login] SIGTERM ${TERM_WAIT_MS}ms 后仍在，升级 SIGKILL`)
      try { process.kill(clientPid, 'SIGKILL') } catch { /* 已退出 */ }
      await sleep(1000)
    }
  }
  const wsReachable = await fetchBrowserWsUrl(debugPort, 1500).then(() => true).catch(() => false)
  const verdict = teardownVerdict({ clientExited: !alive(clientPid), portListeners: portListenerPids(debugPort), wsReachable })
  if (verdict.ok) {
    for (const target of rebuildableCleanupTargets(instanceDir, verdict.ok)) {
      try { rmSync(target, { recursive: true, force: true }) } catch { /* 不存在 */ }
    }
    // 同级 sentry/ 里本实例的产物（如有）一并清，绝不越出本实例。
    const sentryDir = join(instanceDir, '..', 'sentry', basename(instanceDir))
    try { rmSync(sentryDir, { recursive: true, force: true }) } catch { /* 不存在 */ }
  }
  return {
    attempted: true,
    ok: verdict.ok,
    client_exited: verdict.clientExited,
    port_closed: verdict.portClosed,
    detail: verdict.detail + (verdict.ok ? '（已清 home/runtime/run；登录态 config、credentials、user-data 保留）' : '（未清可重建数据）'),
  }
}

// ------------------------------------------------------------------ CLI

async function main(): Promise<void> {
  let options: PackagedLoginOptions | null = null
  try {
    options = parsePackagedLoginArgs(process.argv.slice(2))
  } catch (error) {
    emitFailure(error)
    return
  }
  try {
    const { result, resultPath } = await runPackagedLogin(options)
    console.log(JSON.stringify(result, null, 2))
    process.exitCode = result.ok ? (result.teardown.ok ? 0 : 3) : 1
    if (!result.ok) console.error(`[packaged-login] 结果 JSON：${resultPath}`)
  } catch (error) {
    emitFailure(error, failureResultPath(options))
  }
}

/** 本次运行的失败证据落点（起进程之后的失败已写盘；阶段 1 失败没有文件）。 */
function failureResultPath(options: PackagedLoginOptions): string | null {
  const dir = pickEvidenceDir(options.evidenceDir)
  return dir ? join(dir, 'packaged-login-result.json') : null
}

/**
 * 失败输出：起进程之后的失败已经有完整证据 JSON 在盘上——stdout 打那份（guard=none、
 * 带收尾结论），两条通道不打架；阶段 1 失败没有文件，现拼一份最小失败 JSON（guard=unknown，
 * 表示连实例都没起）。文件里的 code 与本次错误对不上（旧一次运行的残留）就不用它。
 */
function emitFailure(error: unknown, resultPath: string | null = null): void {
  const expectedCode = error instanceof LiveAdminError ? error.code : 'INTERNAL_ERROR'
  const onDisk = (() => {
    if (!resultPath) return null
    try {
      const parsed = JSON.parse(readFileSync(resultPath, 'utf8')) as { ok?: unknown; code?: unknown }
      return parsed.ok === false && parsed.code === expectedCode ? parsed : null
    } catch { return null }
  })()
  const failure = onDisk ?? (error instanceof LiveAdminError
    ? { ok: false, code: error.code, message: error.message, ...(error.hint ? { hint: error.hint } : {}), guard: 'unknown' as const }
    : { ok: false, code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error), guard: 'unknown' as const })
  console.log(JSON.stringify(failure, null, 2))
  console.error(`[packaged-login] 失败：${failure.code} ${failure.message.slice(0, 200)}`)
  if (resultPath && onDisk) console.error(`[packaged-login] 结果 JSON：${resultPath}`)
  process.exitCode = error instanceof LiveAdminError ? error.exitCode : 1
}

if (import.meta.main) await main()
