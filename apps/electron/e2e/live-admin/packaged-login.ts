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
// 任务号/工作树）。启动前发现该实例已有存活进程时：本工具的记录且「活进程命令行」核对
// （含候选包二进制与它自己的调试端口）通过 → 复用（不重启）；pid 存活但命令行对不上
// （pid 被复用/换了候选包）绝不附着；无记录或不匹配但有本实例 userData 的活进程 →
// INSTANCE_ALREADY_RUNNING，绝不碰他方实例。
//
// 收尾顺序（默认路径）：证据落盘并校验可解析 → SIGTERM 等 5s → SIGKILL → 核验调试端口
// 已关 → 只删 instance-<N> 内可重建数据（home/runtime/run；config、credentials、user-data
// 留作幂等重跑的登录态）。失败路径同一条收尾路（teardownClient），且证据先落盘再停进程；
// --keep-running 跳过停进程，但必须报告仍在跑的实例（成功与失败路径一致）。
//
// 用法：
//   bun apps/electron/e2e/live-admin/packaged-login.ts --app auto --account enterprise \
//     --instance 5871 --evidence-dir <工作树之外的目录>

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import {
  assertOutsideRepo,
  buildChildEnv,
  commandLineOf,
  loadAccountProfile,
  LiveAdminError,
  pickEvidenceDir,
  safeRealpath,
  stderrTail,
  validateAdminUrl,
  validateInstanceRoot,
} from './launch.ts'
import {
  attachMainWindow,
  CdpClient,
  evaluate,
  fetchBrowserWsUrl,
  registerSecret,
  screenshot,
  sleep,
  type CdpSession,
} from './cdp.ts'
import { runBrowserLoginRealJourney, type BrowserLoginRealResult, type BrowserLoginRealScenario } from './browser-login-real.ts'
import { LOGIN_SELECTORS, whichScreen } from './login.ts'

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

/**
 * 幂等探测（PKGL-02）等待 renderer 渲染出落点的预算。已登录冷启动渲染实测秒级，
 * 15 秒足够宽；未登录路径会在登录卡出现时提前退出，只有 UI 卡死才等满，
 * 那时 journey 自己还要等登录卡 30 秒并给出 LOGIN_CARD_NOT_REACHED。
 */
export const PROBE_SCREEN_BUDGET_MS = 15000
/** SIGTERM 之后的宽限（超时 SIGKILL）。 */
export const TERM_WAIT_MS = 5000
/** 系统侧真开探测的采样间隔。 */
export const SYSTEM_OPEN_POLL_INTERVAL_MS = 500

/**
 * macOS 常见浏览器 .app 包名片段：进程命令行含它即视为系统浏览器进程。覆盖 Chrome 系全部
 * 变体（正式/Beta/Dev/Canary）、Edge、Brave、Arc、Firefox 系、Safari、Opera、Vivaldi 等。
 * 已知边界（如实记录，不夸大）：探测按这份已知名单，名单之外的浏览器（小众或新出的）
 * 进程与连接可能漏记——真开证据 `open_external_real_opened=false` 不等于「没有任何浏览器
 * 新页」，只等于「已知名单内没有观测到」。
 */
export const BROWSER_APP_PATTERNS = [
  '/Safari.app/',
  '/Google Chrome.app/',
  '/Google Chrome Beta.app/',
  '/Google Chrome Dev.app/',
  '/Google Chrome Canary.app/',
  '/Chromium.app/',
  '/Arc.app/',
  '/Microsoft Edge.app/',
  '/Microsoft Edge Beta.app/',
  '/Microsoft Edge Dev.app/',
  '/Microsoft Edge Canary.app/',
  '/Brave Browser.app/',
  '/Firefox.app/',
  '/Firefox Developer Edition.app/',
  '/Firefox Nightly.app/',
  '/Opera.app/',
  '/Opera GX.app/',
  '/Vivaldi.app/',
  '/Dia.app/',
  '/Zen Browser.app/',
  '/LibreWolf.app/',
  '/Tor Browser.app/',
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
 * 判定在真实路径上做（safeRealpath：软链先解析，解析不出再往上是首存祖先；/var、/tmp
 * 同款口径），不按原始拼写——`/volumes/…`（macOS 文件系统大小写不敏感的真实挂载点拼写）
 * 与指到卷内副本的软链同样要拒。宁拒勿放：解析不出真实路径时按原始拼写做大小写不敏感判定。
 */
export function isDmgMountedPath(path: string): boolean {
  const real = safeRealpath(path) ?? resolve(path)
  return /\/volumes\//i.test(real)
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
 * 归属记录的活体探针：pid 是否存活，以及存活进程的命令行（ps -o command=）。
 * 只做 `process.kill(pid, 0)` 判活不够——pid 会被系统复用，那个 pid 可能已经是别人的进程；
 * 复用判定必须连命令行一起核对（M1）。pid 非正数、进程已退出、命令行取不到都按「不存活」。
 */
export interface OwnerRecordProbe {
  alive: boolean
  /** 存活进程的命令行；进程不在或取不到为空串。 */
  commandLine: string
}

/** 归属记录的活体探针（真实进程表查询）：kill(pid,0) 判活 + ps 取命令行。 */
export function probeOwnerRecord(record: OwnerRecord | null): OwnerRecordProbe {
  if (!record || !Number.isFinite(record.pid) || record.pid <= 0) return { alive: false, commandLine: '' }
  const alive = (() => { try { process.kill(record.pid, 0); return true } catch { return false } })()
  if (!alive) return { alive: false, commandLine: '' }
  const commandLine = commandLineOf(record.pid)
  return { alive: true, commandLine }
}

/**
 * 活进程命令行是否就是记录里的那个打包实例（候选包二进制 + 它自己的调试端口）：
 * 两条都要满足——只对二进制前缀会让「换了端口的另一个同包实例」被误附着，只对端口会让
 * 「同端口的其他进程」被误附着。
 */
export function ownerRecordMatchesLiveProcess(record: OwnerRecord, binaryPath: string, commandLine: string): boolean {
  if (!commandLine) return false
  return commandLine.includes(binaryPath) && commandLine.includes(`--remote-debugging-port=${record.port}`)
}

/**
 * 启动前的实例归属判定：
 * - 'reuse'：本工具记录的进程还活着，且活进程命令行核对通过（候选包二进制 + 记录里的调试
 *   端口）→ 复用，不重启。
 * - 'stale'：记录缺失/损坏/进程已退出 → 可以重新起，覆盖记录；pid 存活但命令行对不上
 *   （pid 被复用或换了候选包）且实例下没有别的本工具 userData 活进程，也走这条。
 * - 'foreign'：pid 对不上但实例 userData 下仍有存活进程 → 他方实例，报
 *   INSTANCE_ALREADY_RUNNING，绝不碰。
 */
export function decideExistingInstance(input: {
  record: OwnerRecord | null
  binaryPath: string
  liveInstanceProcesses: ProcessRow[]
  /** 记录 pid 的活体探针（probeOwnerRecord 的结果）。 */
  probe: OwnerRecordProbe
}): ExistingInstanceDecision {
  const record = input.record
  const recordUsable = record !== null
    && typeof record.command === 'string' && record.command.startsWith(input.binaryPath)
    && Number.isFinite(record.pid) && record.pid > 0
  if (recordUsable && record) {
    if (!input.probe.alive) return 'stale'
    if (ownerRecordMatchesLiveProcess(record, input.binaryPath, input.probe.commandLine)) return 'reuse'
    // pid 活着但命令行不是记录里的那个打包实例：可能是 pid 被复用（别人的进程）或换了
    // 候选包。绝不附着——实例 userData 下还有活进程就是他方实例，否则记录已过期。
  }
  if (input.liveInstanceProcesses.length > 0) return 'foreign'
  return 'stale'
}

/**
 * 系统侧真开/外联事件的差分：快照里新出现的系统浏览器进程、以及不属于排除集合的到观测
 * 主机的新连接。基线里已有的不算（浏览器本就常驻）；本实例自己的连接不算（admin 轮询）；
 * 本工具自己的进程树也不算（它经验收浏览器入口起的 Chrome for Testing 直连 admin 完成
 * 密码预登录与 consent，那是工具动作，不是「真开」）。
 *
 * 注意：这条差分通道排除 appPids，所以「客户端自己到更新服务的连接」进不了事件集——
 * 更新检查观测走 runUpdateConnectionWatcher 的独立通道（不排除客户端进程树）。
 */
export function diffSystemOpenEvents(input: {
  baseline: SystemOpenSnapshot
  current: SystemOpenSnapshot
  appPids: number[]
  /** 本工具自己的进程树（CLI + 验收浏览器）；它们的连接不算真开。 */
  toolPids?: number[]
}): SystemOpenEvent[] {
  const events: SystemOpenEvent[] = []
  const ts = input.current.takenAt
  const knownPids = new Set(input.baseline.processes.map((row) => row.pid))
  const baselineConnections = new Set(input.baseline.connections.map(connectionKey))
  const excluded = new Set([...input.appPids, ...(input.toolPids ?? [])])
  for (const row of input.current.processes) {
    if (knownPids.has(row.pid)) continue
    if (!isBrowserProcessCommand(row.command)) continue
    events.push({ ts, kind: 'browser-process', detail: row.command.slice(0, 200), pid: row.pid })
  }
  for (const row of input.current.connections) {
    if (baselineConnections.has(connectionKey(row))) continue
    if (excluded.has(row.pid)) continue
    events.push({ ts, kind: 'external-connection', detail: `${row.command} pid=${row.pid} ${row.name}`.slice(0, 200), pid: row.pid })
  }
  return events
}

/**
 * 自动更新证据组装（纯函数）：开关读自隔离 config.json，downloaded 看 electron-updater 的
 * pending 目录（auto-update.ts:40-45）。available 恒为 null：打包构建关掉了 electron-log
 * 落盘（logger.ts 的 production 分支），启动检查结果拿不到，如实标注而不是编值。
 * checkObserved 来自更新检查的独立观测通道（runUpdateConnectionWatcher：对客户端进程树
 * 直接采样到更新服务 IP 的连接），不来自真开差分——差分排除本实例进程树，观测不到它自己。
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
    note: '打包构建关闭 electron-log 落盘，启动检查结果不能从日志取证；以隔离 config 开关 + 更新缓存 pending 目录为空 + 更新检查观测通道（对客户端进程树直接采样到更新服务的 TCP 连接，不经真开差分）为准。check_observed 只证明「检查跑过」，不代表检查结果。',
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
 * 逐主机的 IP 映射（M4）：admin 主机与更新服务的 IP 分开记——真开差分与更新检查观测用的
 * 是不同主机、不同进程集合，混在一个扁平列表里就分不清一条连接是谁发起的。
 */
export function resolveObservedHostIps(hosts: string[]): { host: string; ips: string[] }[] {
  return hosts.map((host) => ({ host, ips: resolveHostIps(host) }))
}

/** 连接行的对端 IP（lsof n 字段 `local->remote`）；解析不出返回空串。 */
export function connectionRemoteIp(row: ConnectionRow): string {
  const arrow = row.name.indexOf('->')
  if (arrow < 0) return ''
  const remote = row.name.slice(arrow + 2)
  const colon = remote.lastIndexOf(':')
  return colon > 0 ? remote.slice(0, colon) : ''
}

/** 该连接是否打到目标 IP 集合里的任一个（按对端 IP 精确比较，不做子串）。 */
export function connectionTargetsIp(row: ConnectionRow, ips: string[]): boolean {
  return ips.includes(connectionRemoteIp(row))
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

/** 本机已建立的 TCP 连接（lsof 机器可读格式，一次扫描）。 */
function establishedConnectionRows(): ConnectionRow[] {
  const out = spawnSync('lsof', ['-nP', '-iTCP', '-sTCP:ESTABLISHED', '-F', 'pcn'], { encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024 }).stdout ?? ''
  return parseLsofConnectionRows(out)
}

/** 到观测 IP 集合的既有 TCP 连接；解析不出 IP 返回空。 */
function connectionsToIps(ips: string[]): ConnectionRow[] {
  if (ips.length === 0) return []
  return establishedConnectionRows().filter((row) => connectionTargetsIp(row, ips))
}

/**
 * pid 集合自己的已建立 TCP 连接（M4 的更新检查观测通道）：按 pid 过滤、不做任何进程树
 * 排除——客户端到更新服务的连接本来就在它的进程树里，真开差分那条通道永远看不见它。
 */
export function connectionsOfPids(pids: number[]): ConnectionRow[] {
  const wanted = new Set(pids.filter((pid) => Number.isFinite(pid) && pid > 0))
  if (wanted.size === 0) return []
  return establishedConnectionRows().filter((row) => wanted.has(row.pid))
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

/** pid<=0 不是进程号（kill(0,…) 会命中整个进程组，把本工具自己也算进去）——一律按不在处理。 */
function alive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false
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
  /** 本工具自己的进程树（CLI + 验收浏览器），连接差分要排除（应修 5）。 */
  toolPids: () => number[]
}): SystemOpenWatcher {
  let stopped = false
  void (async () => {
    while (!stopped) {
      const current: SystemOpenSnapshot = {
        processes: browserProcessRows(),
        connections: connectionsToIps(input.ips),
        takenAt: new Date().toISOString(),
      }
      for (const event of diffSystemOpenEvents({ baseline: input.baseline, current, appPids: input.appPids(), toolPids: input.toolPids() })) {
        try { appendFileSync(input.systemOpenLogPath, `${JSON.stringify(event)}\n`, { mode: 0o600 }) } catch { /* 记录失败不挡流程 */ }
      }
      await sleep(SYSTEM_OPEN_POLL_INTERVAL_MS)
    }
  })()
  return { stop: () => { stopped = true } }
}

/**
 * 更新检查观测（M4 的独立通道）：真开差分排除本实例进程树，客户端自己的更新检查连接永远
 * 进不了事件集；这里对客户端 pid 集合直接采样（connectionsOfPids，不排除任何进程）到更新
 * 服务 IP 的已建立连接，观测到一次就置位（只涨不清，代表「启动检查跑过」）。
 * 采样窗口从基线取完（spawn 之前）到 journey 结束——启动检查就发生在那段时间里。
 */
function runUpdateConnectionWatcher(input: {
  ips: string[]
  appPids: () => number[]
  onObserved: () => void
}): SystemOpenWatcher {
  let stopped = false
  void (async () => {
    while (!stopped) {
      const rows = connectionsOfPids(input.appPids())
      if (rows.some((row) => connectionTargetsIp(row, input.ips))) {
        try { input.onObserved() } catch { /* 回调失败不挡采样 */ }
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

/**
 * 幂等探测（PKGL-02）的决策循环。客户端冷启动后 renderer 要几百毫秒到几秒才渲染出落点，
 * 一次性 whichScreen 会把「已登录但还没渲染完」误判成未登录，误走真 journey 分支
 * （2026-12-30 run-2 PKGL-02 实测：`already_logged_in` 恒 false、缺
 * `packaged-login-already-logged-in.png`、白起一次验收浏览器；journey 自己的 settle 轮询
 * 兜住了结果，所以这条缺陷只污染证据字段，不破坏登录）。轮询到三种终止之一：
 * - `home`/`space-select`：已登录，幂等命中；
 * - `'login-card'`：登录卡已出现 = UI 已渲染完且未登录，立即按未登录处理（不白等满预算）；
 * - 预算用尽：按未登录处理，交给 journey 自己的等待与错误归因。
 * `probe` 抛错（主窗口还没建、evaluate 还没就绪）不算终局，按 `'other'` 进下一轮。
 *
 * 预算按墙上时钟算，probe 之前也查一次 deadline（m3）：单次 probe 可能比剩余预算还长
 * （connect 5s + attach 10s 实测可耗 20s），只在 probe 之后查会把 15s 预算跑成 30s+。
 * 调 probe 时把剩余预算传给它，让单次 connect/attach 超时跟着剩余预算走。
 */
export async function probeScreenWithRetry(
  probe: (remainingMs: number) => Promise<'home' | 'space-select' | 'login-card' | 'other'>,
  options: { budgetMs?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<'home' | 'space-select' | undefined> {
  const budgetMs = options.budgetMs ?? PROBE_SCREEN_BUDGET_MS
  const intervalMs = options.intervalMs ?? 500
  const wait = options.sleep ?? sleep
  const now = options.now ?? Date.now
  const deadline = now() + budgetMs
  for (;;) {
    if (now() >= deadline) return undefined
    const screen = await probe(deadline - now()).catch(() => 'other' as const)
    if (screen === 'home' || screen === 'space-select') return screen
    if (screen === 'login-card') return undefined
    if (now() >= deadline) return undefined
    await wait(intervalMs)
  }
}

/** 单轮落点探测：home/space-select 之外再看登录卡出没出现（出现 = 明确未登录）。 */
async function probeScreenOnce(main: CdpSession): Promise<'home' | 'space-select' | 'login-card' | 'other'> {
  const screen = await whichScreen(main)
  if (screen !== 'other') return screen
  const loginCard = await evaluate<boolean>(
    main,
    `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.loginStep)}))`,
  ).catch(() => false)
  return loginCard ? 'login-card' : 'other'
}

/** 附着主窗口取当前落点（幂等命中检测；失败返回 undefined）。 */
async function probeScreen(wsUrl: string): Promise<PackagedLoginResult['screen'] | undefined> {
  // 每轮独立 connect：attach 失败（窗口还没建）交给 probeScreenWithRetry 的下一轮。
  return probeScreenWithRetry(async (remainingMs) => {
    // 单次 connect+attach 实测可耗 20s（m3）：按剩余预算推导两段超时，绝不让一次 probe
    // 把预算整段吃光（15s 预算只够 2 次尝试、且第二次已越界）。connect 先拿一半（上限
    // 5s），attach 拿剩下的（上限 10s）；剩余不足 2s 时各保底 1s，单次最多超出预算 1s，
    // 比把最后一次 probe 压到毫秒级、每轮都超时失败更稳。
    const connectMs = Math.min(5000, Math.max(1000, Math.floor(remainingMs / 2)))
    const attachMs = Math.min(10000, Math.max(1000, remainingMs - connectMs))
    const cdp = await CdpClient.connect(wsUrl, connectMs)
    try {
      const main = await attachMainWindow(cdp, attachMs)
      return await probeScreenOnce(main)
    } finally {
      cdp.close()
    }
  })
}

/** 真开证据字段：观测到任何系统侧事件就算「真开过」。 */
export function openExternalRealOpened(events: SystemOpenEvent[]): boolean {
  return events.length > 0
}

/**
 * 这些 journey 码可能是「客户端连不上 admin」的表现：点开始后拿不到 flow（等待块不出）、
 * 拿不到授权链接、批准后轮询不收敛，以及登录卡根本没渲染出来——幂等重跑的实例带登录态时
 * admin 不可达会让启动事务的 adminValidate 失败、renderer 不进 onboarding，journey 报
 * LOGIN_CARD_NOT_REACHED（PKGL-04b 要关的形状，m1b）。
 * PRE_LOGIN_FAILED 默认是凭据裁决（401/403/429 都说明已经连上了 admin，绝不能改判成网络），
 * 只有 message 是网络层失败形状（HTTP 0，见 isPreLoginNetworkFailure）才纳入候选。
 */
const ADMIN_REACHABILITY_CANDIDATE_CODES = new Set([
  'WAITING_BLOCK_MISSING',
  'AUTHORIZE_URL_MISSING',
  'LOGIN_TIMEOUT',
  'LOGIN_CARD_NOT_REACHED',
])

/**
 * PRE_LOGIN_FAILED 是否网络层失败（m1a）：browser-login-real.ts 的密码预登录在浏览器侧
 * fetch 抛错时把状态映射成 0（browser-login-real.ts:508），message 就是
 * 「密码预登录失败：HTTP 0 …」。`(?![.\d])` 防 `HTTP 0.9`/`HTTP 01` 误命中；401/403/429
 * 是凭据/限流裁决，这里绝不匹配。
 */
function isPreLoginNetworkFailure(journey: Extract<BrowserLoginRealResult, { ok: false }>): boolean {
  return journey.code === 'PRE_LOGIN_FAILED' && /HTTP 0(?![.\d])/.test(journey.message)
}

/**
 * 探测抛错时的错误类别（m4）：类别取自身与 cause 的 name/code（实测 Bun 把连接拒绝报成
 * `Error` + `code: ConnectionRefused`，无 cause；Node 里网络层失败常是 TypeError('fetch
 * failed')，真实类别在 cause；TLS 证书错误在 cause 的 code；AbortSignal.timeout 报
 * TimeoutError）。只拼类别不拼整段 message，归因文案不被超长堆栈污染；取不到类别时归因
 * 退回「DNS/连接失败」。
 */
function describeProbeError(error: unknown): string {
  const codeOf = (candidate: unknown): string => {
    const code = (candidate as { code?: unknown } | null)?.code
    return typeof code === 'string' ? code : ''
  }
  if (!(error instanceof Error)) return String(error).slice(0, 120)
  const cause = (error as { cause?: unknown }).cause
  const parts = [error.name, codeOf(error), cause instanceof Error ? cause.name : '', codeOf(cause)]
  return [...new Set(parts.filter(Boolean))].join('/').slice(0, 120)
}

/**
 * 网络层可达性探测（PKGL-04b）：任何 HTTP 状态（含 4xx/5xx）都算「连上了」；
 * 只有 DNS/连接/TLS 层抛错才算不可达。默认 5 秒预算，fetchImpl 可注入供单测。
 * signal 必须接 AbortSignal.timeout：不接的话 fetch 永不 resolve 时探测无限挂。
 */
export async function probeAdminReachability(
  origin: string,
  timeoutMs = 5000,
  fetchImpl: typeof fetch = fetch,
): Promise<{ reachable: boolean; errorKind: string }> {
  try {
    await fetchImpl(origin, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' })
    return { reachable: true, errorKind: '' }
  } catch (error) {
    // 布尔结论不变（m4）：类别带出去给归因文案，别把 TLS 证书错误写成 DNS/连接失败。
    return { reachable: false, errorKind: describeProbeError(error) }
  }
}

/** 布尔结论版探测（要错误类别时用 probeAdminReachability）。 */
export async function probeAdminReachable(
  origin: string,
  timeoutMs = 5000,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  return (await probeAdminReachability(origin, timeoutMs, fetchImpl)).reachable
}

/**
 * journey 失败时的两级归因：先探 admin origin 可达性补网络归因（PKGL-04b），再按需把
 * `--accounts-file` 补进凭据类 hint（PKGL-04a）。成功 journey 返回 null。
 * 单独收成一个函数是因为 M2 的收窄要在 `journey.ok` 上直接判：在调用点的长函数里隔着
 * await 与事件读取，间接判收不回 journey 的判别。
 */
async function attributeJourneyFailure(
  journey: BrowserLoginRealResult,
  adminOrigin: string,
  accountsFile: string | undefined,
): Promise<Extract<BrowserLoginRealResult, { ok: false }> | null> {
  if (journey.ok) return null
  return attributeAccountsFileHint(await attributeAdminUnreachable(journey, adminOrigin), accountsFile)
}

/**
 * 打包链的网络归因增强（PKGL-04b，run-2 实证）：dev 链靠 stderr 的
 * `desktopLoginInit failed: Failed to reach admin server` 把 WAITING_BLOCK_MISSING 归因到
 * 网络瞬时（client-driving.md §4 同码行）；打包构建关闭 electron-log，这条日志不存在，
 * admin 不可达时只报出不带上下文的 journey 码，自救提示也指不到「等 10 秒重跑/查可达性」。
 * journey 失败后主动探一次 admin origin：连不上 → 改报 `ADMIN_ORIGIN_UNREACHABLE` 并给
 * 网络自救提示；连得上 → 保留 journey 原码原文案，不把产品/时序问题误报成网络。
 * 改判时带全 journey 的证据字段（M1）：screenshots/stderrTail/open_external_recorded 与
 * journey.message 的排障细节都要保留，不丢证据。
 */
export async function attributeAdminUnreachable(
  journey: Extract<BrowserLoginRealResult, { ok: false }>,
  adminOrigin: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Extract<BrowserLoginRealResult, { ok: false }>> {
  const candidate = ADMIN_REACHABILITY_CANDIDATE_CODES.has(journey.code) || isPreLoginNetworkFailure(journey)
  if (!candidate) return journey
  const probe = await probeAdminReachability(adminOrigin, 5000, fetchImpl)
  if (probe.reachable) return journey
  return {
    ...journey,
    code: 'ADMIN_ORIGIN_UNREACHABLE',
    message: `admin origin ${adminOrigin} 连不上（${probe.errorKind || 'DNS/连接失败'}）：${journey.code} 是网络瞬时的表现，不是凭据问题。原 journey：${journey.message}`,
    hint: '等 10 秒重跑一次（网络瞬时重跑即过）；持续失败则查该主机可达性（VPN/代理/DNS），或核对 --admin-origin 拼写；错误类别是证书/TLS（CERT_*、UNABLE_TO_VERIFY_*）时先核对系统代理与证书有效期——系统代理可能只在探测侧可达，别急着判 DNS。',
  }
}

/**
 * PRE_LOGIN_FAILED 的 hint 是 browser-login-real.ts 的固定文案，指向缺省档案
 * `~/.polo-acceptance/accounts.json`；用了 `--accounts-file` 时指错文件，排查会往缺省档案
 * 上找错密码（run-2 PKGL-04a 实测：错密码临时档案 + 固定 hint）。这里在确实用了自定义
 * 档案且失败码是凭据类时，把实际档案路径补进 hint。没有「hint 已含该路径就跳过」的守卫
 * （M3）：缺省 hint 本身含 `accounts.json`，传相对路径 `accounts.json` /
 * `.polo-acceptance/accounts.json` 时是它的子串，守卫会恰好在要修的场景上跳过替换。
 */
export function attributeAccountsFileHint(
  journey: Extract<BrowserLoginRealResult, { ok: false }>,
  accountsFile: string | undefined,
): Extract<BrowserLoginRealResult, { ok: false }> {
  const file = accountsFile?.trim()
  if (!file || journey.code !== 'PRE_LOGIN_FAILED') return journey
  return {
    ...journey,
    hint: `核对 --accounts-file 指向的 ${file} 里该档案的密码与账号状态；429 是限流（等一分钟再试）。`,
  }
}

/**
 * 复用路径把上一轮留在 run/ 的真开事件日志轮转出去再清空（M5）：不轮转会把上一轮的事件
 * 记进本轮证据——PKGL-02 幂等命中没有真开，却报 `open_external_real_opened: true`。
 * 归档名带上一轮的启动时间（归属记录里的 started_at），同一毫秒重跑加序号；轮转失败
 * （跨盘等）就退化为删除，绝不把旧事件留给本轮。返回归档路径；没有旧日志返回 null。
 */
export function archiveSystemOpenLog(logPath: string, previousStartedAt: string): string | null {
  if (!existsSync(logPath)) return null
  const dir = dirname(logPath)
  const tag = previousStartedAt.replace(/[:.]/g, '-') || 'unknown-round'
  let archive = join(dir, `open-external-system-${tag}.jsonl`)
  for (let n = 2; existsSync(archive); n += 1) archive = join(dir, `open-external-system-${tag}-${n}.jsonl`)
  try {
    renameSync(logPath, archive)
    return archive
  } catch {
    try {
      copyFileSync(logPath, archive)
      rmSync(logPath, { force: true })
      return archive
    } catch {
      try { rmSync(logPath, { force: true }) } catch { /* 连删都失败：本轮读到的会是旧事件 */ }
      return null
    }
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
  // 证据目录最先定（它是本次运行所有落盘的出口）：核实工作树外、建目录，并清掉上次运行
  // 留在盘上的结果 JSON——结果文件名固定，残留会让阶段 1 的失败回放旧结果（应修 6）。
  // 文档口径：起进程之前的核对失败，盘上没有本次的结果文件（guard='unknown' 的最小 JSON）。
  const evidenceDirRaw = pickEvidenceDir(options.evidenceDir)
  if (!evidenceDirRaw) throw new LiveAdminError('USAGE_ERROR', 'packaged-login.ts 需要 --evidence-dir（或环境变量 POLO_ACCEPTANCE_EVIDENCE_DIR）', 2)
  const evidenceDir = evidenceDirRaw
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
  const resultPath = join(evidenceDir, 'packaged-login-result.json')
  try { rmSync(resultPath, { force: true }) } catch { /* 不存在或删不掉：emitFailure 还有 code 比对兜底 */ }

  const app = resolvePackagedApp({ app: options.app, repoRoot, installDir: options.installDir })
  const appVersion = readAppBundleVersion(app.appPath)
  const adminOrigin = validateAdminUrl(options.adminOrigin?.trim() || PACKAGED_ADMIN_URL_DEFAULT, repoRoot).origin
  const adminOriginHost = new URL(adminOrigin).hostname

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

  // 实例归属核对（任何进程启动之前）。记录里的 pid 存活不等于「还是那个打包实例」——
  // pid 会被系统复用，必须连活进程命令行一起核对（M1），否则会附着并登录别人的实例，
  // 收尾还把它误杀。
  let record: OwnerRecord | null = null
  try { record = JSON.parse(readFileSync(ownerRecordPath, 'utf8')) as OwnerRecord } catch { record = null }
  const liveInstanceProcesses = psProcessRows().filter((row) => row.command.includes(instanceUserDataPath(options.instance)))
  const probe = probeOwnerRecord(record)
  const decision = decideExistingInstance({ record, binaryPath: app.binaryPath, liveInstanceProcesses, probe })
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

  // ---- 阶段 2：起进程之后的链路；任何失败先落失败证据（run/ 会被收尾清掉），再停进程与清理。
  let clientPid = 0
  let wsUrl = ''
  let child: ChildProcess | null = null
  let spawnAttempted = false
  let spawnError = ''
  let journey: BrowserLoginRealResult | null = null
  let watcher: SystemOpenWatcher | null = null
  let updateWatcher: SystemOpenWatcher | null = null
  const stopUpdateWatcher = (): void => {
    updateWatcher?.stop()
    updateWatcher = null
  }
  let updateConnectionSeen = false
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
    } else {
      // 复用路径（M5）：上一轮留在 run/ 的真开事件日志要轮转出去再清空，否则上一轮的事件
      // 会记进本轮证据——PKGL-02 幂等命中没有真开，却报 open_external_real_opened=true。
      const archived = archiveSystemOpenLog(systemOpenLogPath, record?.started_at ?? startedAt)
      if (archived) console.error(`[packaged-login] 上一轮真开事件已归档：${archived}`)
    }

    // 系统侧真开探测基线（点「开始」之前取）：admin origin 与更新服务的既有连接、常驻浏览器进程。
    // 两个主机的 IP 分开记（M4）：真开差分与更新检查观测用的是不同主机、不同进程集合。
    const observedHostIps = resolveObservedHostIps([adminOriginHost, UPDATE_HOST])
    const updateIps = observedHostIps.find((entry) => entry.host === UPDATE_HOST)?.ips ?? []
    const observedIps = [...new Set(observedHostIps.flatMap((entry) => entry.ips))]
    const baseline: SystemOpenSnapshot = {
      processes: browserProcessRows(),
      connections: connectionsToIps(observedIps),
      takenAt: new Date().toISOString(),
    }
    // 更新检查观测通道（M4）：对客户端进程树直接采样到更新服务的连接，从 spawn 前一直采到
    // journey 结束（启动检查就发生在那段时间里）；真开差分排除本实例进程树，看不见它自己。
    updateWatcher = runUpdateConnectionWatcher({
      ips: updateIps,
      appPids: () => (clientPid > 0 ? [clientPid, ...descendantPids(clientPid)] : []),
      onObserved: () => { updateConnectionSeen = true },
    })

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
        toolPids: () => [process.pid, ...descendantPids(process.pid)],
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
            // open-external 录制文件由 journey 自己推导（<instanceDir>/run/open-external.jsonl，
            // 打包形态没有 wrapper、文件不存在、计数恒 0）；真开证据走本工具的系统侧探测日志。
            openExternalRecordPolicy: 'system-side',
          },
        )
      } finally {
        watcher.stop()
        watcher = null
      }
    }
    // journey 结束后就不再采样：客户端侧的真开/外联发生在点「开始」到登录收敛之间，
    // 更新检查发生在启动窗口；再采下去只会把收尾期间的无关连接算进来。
    stopUpdateWatcher()

    // 失败归因增强（PKGL-04b）：dev 链靠 stderr 的 `desktopLoginInit failed: Failed to
    // reach admin server` 把 WAITING_BLOCK_MISSING 归因到网络瞬时（client-driving.md §4）；
    // 打包构建关闭 electron-log，这条日志不存在，网络不可达就只剩一个不带上下文的 journey 码
    // （2026-12-30 run-2 实测）。journey 失败后主动探一次 admin origin 补上这一环。
    // m5：归因（含 ≤5s 的可达性探测）先发起，与下面的真开事件读取、日志复制并行——
    // Promise.all 的等价写法：同步落盘的活儿在探测在途时先做完，不串行卡在 journey 结束与
    // 首次 writeResult 之间（外层超时杀掉 CLI 时盘上会连结果文件都没有）。
    const attributionPending = attributeJourneyFailure(journey, adminOrigin, options.accountsFile)

    // 事件与落点：真开事件复制进证据目录（实例 run/ 收尾会被清）。
    const openEvents = readSystemOpenEvents(systemOpenLogPath)
    if (existsSync(systemOpenLogPath)) {
      try { copyFileSync(systemOpenLogPath, join(evidenceDir, SYSTEM_OPEN_LOG_BASENAME)) } catch { /* 复制失败不挡流程 */ }
    }
    const attributedFailure = await attributionPending
    let outcomeFields: { code: string; message: string; hint?: string }
    let resultScreen: PackagedLoginResult['screen'] | undefined
    let resultStderrTail = ''
    if (journey.ok) {
      // M2：收窄必须直接在 journey.ok 上判——经 attributedFailure 间接判收不回 journey 的
      // 判别（tsc 报 journey.screen 不在并集上）。在收窄分支里固化成常量，跨过归因与事件
      // 读取之后仍保有收窄。
      const success = journey
      console.error(`[packaged-login] journey 成功：screen=${success.screen}，系统侧真开/外联事件 ${openEvents.length} 条`)
      // approve 场景不会落在登录卡（'login-card' 是 deny 的落点）；类型并集里有它，
      // 归不到 home/space-select 就按 'other' 记，不硬塞。
      resultScreen = success.screen === 'login-card' ? 'other' : success.screen
      outcomeFields = { code: 'OK', message: `登录完成（screen=${resultScreen}）` }
    } else {
      // 失败分支：journey 已收窄成失败形状；归因理论上有值（同一判别推导），万一为空就落回
      // 原始 journey，绝不因为归因失败丢掉失败证据。
      const failure = attributedFailure ?? journey
      console.error(`[packaged-login] journey 失败：code=${journey.code}（${journey.message.slice(0, 200)}）`)
      if (failure.code !== journey.code) {
        console.error(`[packaged-login] 归因修正：${journey.code} → ${failure.code}（admin origin 不可达）`)
      }
      outcomeFields = {
        code: failure.code,
        message: failure.message,
        ...(failure.hint ? { hint: failure.hint } : {}),
      }
      resultStderrTail = failure.stderrTail || stderrTail(clientStderrPath) || ''
    }

    const result: PackagedLoginResult = {
      ok: journey.ok,
      ...outcomeFields,
      ...(resultScreen ? { screen: resultScreen } : {}),
      account_profile: options.account,
      already_logged_in: journey.ok && preScreen !== undefined,
      guard: 'none',
      open_external_recorded: openEvents.length,
      open_external_real_opened: openExternalRealOpened(openEvents),
      auto_update: autoUpdateEvidence({
        config: readConfigJson(configPath),
        pendingDirs: updatePendingDirs(instanceDir, options.instance),
        // 打包构建不落 electron-log，「检查跑过」只能靠更新检查观测通道（对客户端进程树直接
        // 采样到更新服务的连接）；真开差分排除本实例进程树，从这里取不到（M4）。
        checkObserved: updateConnectionSeen,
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
      stderr_tail: resultStderrTail,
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
    // 起进程之后的失败（M2/M3）：先把失败证据落盘——系统侧真开日志与客户端标准错误末尾都
    // 在 run/ 里，收尾清目录后就没了，顺序反了 stderr_tail 恒空、hint 指向已删日志——再做
    // 停进程与清理。收尾走 teardownClient 同一条路（TERM 等 5s → KILL → 核验调试端口已关
    // → 端口关了才清可重建数据），不再自写弱化版本。
    stopUpdateWatcher()
    const touchedInstance = clientPid > 0 || spawnAttempted
    const failure = writeFailureEvidence({
      error,
      evidenceDir,
      resultPath,
      instanceDir,
      systemOpenLogPath,
      clientStderrPath,
      touchedInstance,
      reused,
      clientPid,
      debugPort,
      spawnError,
      app,
      appVersion,
      account: options.account,
      autoUpdate: autoUpdateEvidence({
        config: readConfigJson(configPath),
        pendingDirs: updatePendingDirs(instanceDir, options.instance),
        checkObserved: updateConnectionSeen,
      }),
    })
    const final = await finalizeFailureTeardown({
      failure,
      resultPath,
      instanceDir,
      ownerRecordPath,
      clientPid,
      debugPort,
      touchedInstance,
      spawnError,
      keepRunning: options.keepRunning === true,
    })
    console.error(`[packaged-login] 失败收尾：${final.teardown.detail}`)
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

/** 失败证据的输入（路径与本次运行的已知状态；不重新查询进程表——那部分是收尾的职责）。 */
export interface FailureEvidenceInput {
  error: unknown
  evidenceDir: string
  resultPath: string
  instanceDir: string
  systemOpenLogPath: string
  clientStderrPath: string
  /** 起进程之后才算「碰过实例」：run/ 里才有要抢救的日志。 */
  touchedInstance: boolean
  reused: boolean
  clientPid: number
  debugPort: number
  spawnError: string
  app: Pick<ResolvedPackagedApp, 'appPath' | 'resolvedFrom'>
  appVersion: string
  account: string
  autoUpdate: AutoUpdateEvidence
}

/**
 * 失败证据（M2）：先把随收尾消失的东西复制进证据目录——run/open-external-system.jsonl 的
 * 副本、客户端标准错误的脱敏末尾（红acted，秘密不进证据）——再组装并写失败结果 JSON。
 * 返回组装好的结果（teardown 字段是占位，由 finalizeFailureTeardown 覆盖后重写）。
 */
export function writeFailureEvidence(input: FailureEvidenceInput): PackagedLoginResult {
  // 没起过进程就没开过观测器：run/ 里就算有旧日志也是上一轮的（M5 同一口径），不计入本轮证据。
  const openEvents = input.touchedInstance ? readSystemOpenEvents(input.systemOpenLogPath) : []
  const systemOpenCopied = input.touchedInstance && existsSync(input.systemOpenLogPath)
  if (systemOpenCopied) {
    try { copyFileSync(input.systemOpenLogPath, join(input.evidenceDir, SYSTEM_OPEN_LOG_BASENAME)) } catch { /* 复制失败不挡流程 */ }
  }
  const tail = input.touchedInstance ? stderrTail(input.clientStderrPath) ?? '' : ''
  const stderrCopyPath = join(input.evidenceDir, 'client-stderr-tail.log')
  let stderrCopied = false
  if (tail) {
    try {
      writeFileSync(stderrCopyPath, `${tail}\n`, { mode: 0o600 })
      stderrCopied = true
    } catch { /* 写失败不挡流程 */ }
  }
  // hint 原文多半指向 run/ 下的日志（收尾会清掉）；副本已落证据目录时把新落点补进 hint，
  // 不让排障入口指向已删除的文件。
  const baseHint = input.error instanceof LiveAdminError && input.error.hint ? input.error.hint : undefined
  const stderrNote = stderrCopied ? `客户端标准错误末尾已存 ${stderrCopyPath}` : ''
  const hint = baseHint
    ? (stderrNote ? `${baseHint}（${stderrNote}）` : baseHint)
    : stderrNote || undefined
  const failure: PackagedLoginResult = {
    ok: false,
    code: input.error instanceof LiveAdminError ? input.error.code : 'INTERNAL_ERROR',
    message: input.error instanceof Error ? input.error.message : String(input.error),
    ...(hint ? { hint } : {}),
    account_profile: input.account,
    already_logged_in: false,
    guard: 'none',
    open_external_recorded: openEvents.length,
    open_external_real_opened: openExternalRealOpened(openEvents),
    auto_update: input.autoUpdate,
    candidate: {
      app_path: input.app.appPath,
      app_version: input.appVersion,
      build_exit_code: null,
      resolved_from: input.app.resolvedFrom,
    },
    instance_dir: input.instanceDir,
    debug_port: input.debugPort,
    reused: input.reused,
    client_pid: input.clientPid,
    screenshots: [],
    teardown: { attempted: false, ok: false, client_exited: false, port_closed: false, detail: '尚未收尾' },
    stderr_tail: tail,
  }
  writeResult(input.resultPath, failure)
  return failure
}

export interface FailureTeardownInput {
  failure: PackagedLoginResult
  resultPath: string
  instanceDir: string
  ownerRecordPath: string
  clientPid: number
  debugPort: number
  touchedInstance: boolean
  spawnError: string
  keepRunning: boolean
}

/**
 * 失败路径的收尾（M3/应修 3）：证据已落盘（writeFailureEvidence）之后才轮到它。
 * - 没碰过实例（起进程前失败）：无需收尾。
 * - --keep-running 且客户端还活着：与成功路径同一语义——不停进程、不清目录（run/ 里的
 *   归属记录要留给下次复用），报出仍在跑的 pid、端口与归属记录路径。
 * - 其余（含 spawn 失败没有 pid）：走 teardownClient 的端口闸，端口关了才清可重建数据。
 */
export async function finalizeFailureTeardown(input: FailureTeardownInput): Promise<PackagedLoginResult> {
  const { failure } = input
  if (!input.touchedInstance) {
    failure.teardown = { attempted: false, ok: true, client_exited: true, port_closed: true, detail: '失败发生在起进程之前，无需收尾' }
    writeResult(input.resultPath, failure)
    return failure
  }
  if (input.keepRunning && alive(input.clientPid)) {
    failure.teardown = {
      attempted: false,
      ok: true,
      client_exited: false,
      port_closed: false,
      detail: `--keep-running：失败未收尾，实例仍在跑 pid=${input.clientPid} 端口=${input.debugPort} 归属记录=${input.ownerRecordPath}`,
    }
    writeResult(input.resultPath, failure)
    console.error(`[packaged-login] ${failure.teardown.detail}`)
    return failure
  }
  failure.teardown = await teardownClient({ clientPid: input.clientPid, debugPort: input.debugPort, instanceDir: input.instanceDir })
  const prefix = input.clientPid > 0
    ? '失败路径：'
    : `失败路径：客户端没起来（${input.spawnError || 'spawn 未返回 pid'}）；`
  failure.teardown = { ...failure.teardown, detail: `${prefix}${failure.teardown.detail}` }
  try {
    writeResult(input.resultPath, failure)
  } catch { /* 收尾结论写不进证据：原始错误仍要抛出去 */ }
  return failure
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

/** 盘上结果文件的严格形状：字段不齐、code 对不上都不当本次的结果用（防回放旧结果）。 */
interface FailurePayload {
  ok: false
  code: string
  message: string
  hint?: string
  guard: 'none' | 'unknown'
}

/**
 * 失败输出：起进程之后的失败已经有完整证据 JSON 在盘上——stdout 打那份（guard=none、
 * 带收尾结论），两条通道不打架；阶段 1 失败没有文件（本次运行开头就清掉了旧文件，应修 6），
 * 现拼一份最小失败 JSON（guard=unknown，表示连实例都没起）。文件里的 code 与本次错误对不上
 * （旧一次运行的残留）就不用它。
 */
function emitFailure(error: unknown, resultPath: string | null = null): void {
  const expectedCode = error instanceof LiveAdminError ? error.code : 'INTERNAL_ERROR'
  const onDisk: FailurePayload | null = (() => {
    if (!resultPath) return null
    try {
      const parsed = JSON.parse(readFileSync(resultPath, 'utf8')) as { ok?: unknown; code?: unknown; message?: unknown; hint?: unknown; guard?: unknown }
      if (parsed.ok !== false || parsed.code !== expectedCode || typeof parsed.message !== 'string') return null
      return {
        ok: false,
        code: expectedCode,
        message: parsed.message,
        ...(typeof parsed.hint === 'string' ? { hint: parsed.hint } : {}),
        ...(parsed.guard === 'none' ? { guard: 'none' as const } : { guard: 'unknown' as const }),
      }
    } catch { return null }
  })()
  const failure: FailurePayload = onDisk ?? (error instanceof LiveAdminError
    ? { ok: false as const, code: error.code, message: error.message, ...(error.hint ? { hint: error.hint } : {}), guard: 'unknown' as const }
    : { ok: false as const, code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error), guard: 'unknown' as const })
  console.log(JSON.stringify(failure, null, 2))
  console.error(`[packaged-login] 失败：${failure.code} ${failure.message.slice(0, 200)}`)
  if (resultPath && onDisk) console.error(`[packaged-login] 结果 JSON：${resultPath}`)
  process.exitCode = error instanceof LiveAdminError ? error.exitCode : 1
}

if (import.meta.main) await main()
