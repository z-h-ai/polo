/**
 * POO-484 — DMG 双击自动安装：安装器（facts.md §4–5 的原创实现）。
 *
 * 职责链（plan.md「安装器算法」节逐条）：
 * 1. 目标降级链：/Applications 可写直装 → EACCES/EPERM 转 osascript 提权 →
 *    取消/失败落 ~/Applications（mkdir -p）。
 * 2. 原子装：暂存目录 `.Polo AI.app.polo-install-<8位随机>` → `ditto --rsrc`
 *    → `xattr -dr com.apple.quarantine`（失败不致命）→ 校验（Info.plist 可读
 *    + Contents/MacOS 非空）→ 停旧实例 → 旧目标 rename→backup → 暂存
 *    rename→目标（失败回滚）→ 删 backup。暂存目录创建后任一步失败都会
 *    递归清理暂存（best-effort，POO-484 审查 P1-1），失败仅告警不掩盖原错。
 * 3. 停旧：`ps -axo pid=,command=` 精确前缀匹配目标 bundle（`=== target` 或
 *    `target + '/'` 开头，防 `X.app copy.app` 误杀；目标先 realpath 归一，
 *    E2E bug①：/tmp 软链环境裸拼写与 ps 里的 /private/tmp 形态失配）、排除
 *    自身；ps 本身失败按 fail-closed 抛错中止替换（审查 P2-6）；SIGTERM
 *    轮询 40×200ms（8s，给被停实例的 app.quit 刷盘留时间，审查 P1-3）→
 *    SIGKILL 5×200ms。
 * 4. 启动：`lsregister -f`（3s 尽力）→ `open -n`（15s，env 清洗）→ 退化
 *    `open` → detached spawn 可执行（env 同样清洗，可执行名读 Info.plist 的
 *    CFBundleExecutable，退第一个条目）→ 全败抛 launch_failed。
 * 5. 启动确认：launch 后 3s 内轮询 ps 确认新副本进程出现（审查 P2-13），
 *    未出现返回 false 由编排层走 launch_failed 失败对话框；installedPath
 *    同样先 realpath 归一（E2E bug①）再前缀匹配。
 * 6. 弹卷：detached `sh -c 'sleep 2; hdiutil detach -quiet 卷 || (sleep 3;
 *    hdiutil detach -force -quiet 卷)'`；仅接受 /Volumes/<一级>；失败绝不影响结果。
 *
 * 外部进程一律走可注入的 InstallRuntime（execFile 类操作不散落
 * child_process 直调），fs 用 node:fs 真实现 —— 单测里 exec 用 fake、fs 用
 * tmpdir 真目录，三条目标链路可端到端断言。
 */

import {
  accessSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { W_OK, X_OK } from 'node:constants'
import { DmgInstallError, classifyNodeError } from './classify'
import {
  buildOsascriptCommand,
  buildPrivilegedInstallScript,
  posixShellQuoted,
  runPrivilegedInstall,
} from './privileged'
import { ORIGINAL_EXECUTABLE_ENV } from './context'

/** 注入边界：全部外部进程/时间/随机/pid 操作（单测用 fake 实现）。 */
export interface InstallRuntime {
  /** 带超时与可选 env 的 execFile；错误对象按 child_process 惯例携带 stdout/stderr。 */
  execFile(
    file: string,
    args: string[],
    options?: { timeout?: number; env?: NodeJS.ProcessEnv },
  ): Promise<{ stdout: string; stderr: string }>
  /** 不等待、不接 stdio 的 detached spawn；env 为清洗后的启动环境。 */
  spawnDetached(file: string, args: string[], env?: NodeJS.ProcessEnv): void
  /** 对 pid 发信号（ESRCH 时静默即可，由调用方探活兜底）。 */
  signalPid(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void
  isPidAlive(pid: number): boolean
  sleep(ms: number): Promise<void>
  randomToken(length: number): string
  log(level: 'info' | 'warn' | 'error', message: string, meta?: unknown): void
}

export interface InstallRequest {
  /** 当前运行的 DMG bundle（ditto 源），形如 /Volumes/X/Polo AI.app。 */
  sourceAppPath: string
  /** /Applications（或测试注入）。 */
  systemAppsDir: string
  /** ~/Applications（或测试注入）。 */
  userAppsDir: string
  /** 自身 pid（停旧时排除）。 */
  selfPid: number
  /** osascript with prompt 的提示文案（本地化）。 */
  adminPrompt?: string
  /** 启动新副本时清洗的底 env（默认 process.env）。 */
  baseEnv?: NodeJS.ProcessEnv
  /** 安装成功后延时弹出的卷根（null/undefined 不弹）。 */
  volumeRootToEject?: string | null
  /** 测试注入口（plan §安装器算法 7）：POLO_DMG_SKIP_EJECT=1 供 E2E 观察挂载状态。 */
  skipEject?: boolean
}

export type InstallScope = 'system' | 'system_privileged' | 'user'

export interface InstallOutcome {
  installedPath: string
  scope: InstallScope
  /** 旧 bundle backup 删除失败时残留的路径（best-effort 清理失败不掩盖成功）。 */
  leftoverBackupPath?: string
}

export type PhaseCallback = (
  phase: 'preparing' | 'copying' | 'verifying' | 'replacing' | 'launching',
) => void

const DITTO = '/usr/bin/ditto'
const XATTR = '/usr/bin/xattr'
const PS = '/bin/ps'
const OPEN = '/usr/bin/open'
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
/** SIGTERM 宽限：40×200ms = 8s（原 15×200ms；给 app.quit 刷盘留时间，审查 P1-3）。 */
export const SIGTERM_POLL_ROUNDS = 40
export const SIGKILL_POLL_ROUNDS = 5
export const POLL_INTERVAL_MS = 200
export const LSREGISTER_TIMEOUT_MS = 3000
export const OPEN_TIMEOUT_MS = 15000
/** 外部命令超时（经 runtime execFile 的 timeout 机制，审查 P2-15）。 */
export const DITTO_TIMEOUT_MS = 15 * 60 * 1000
export const XATTR_TIMEOUT_MS = 60 * 1000
export const PS_TIMEOUT_MS = 10 * 1000
/** 启动确认窗口：launch 后 3s 内轮询 ps 确认新副本进程出现（审查 P2-13）。 */
export const LAUNCH_VERIFY_WINDOW_MS = 3000
export const LAUNCH_VERIFY_POLL_MS = 200

/** 新副本启动环境里要剥掉的键：交接痕迹与开发多实例注入（facts.md §5 env 清洗）。 */
export const LAUNCH_ENV_STRIPPED_KEYS: readonly string[] = [
  ORIGINAL_EXECUTABLE_ENV,
  'POLO_AI_INSTANCE',
  'POLO_AI_INSTANCE_NUMBER',
  'POLO_AI_DEEPLINK_SCHEME',
  'POLO_AI_APP_NAME',
]

export function cleanedLaunchEnvironment(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  for (const key of LAUNCH_ENV_STRIPPED_KEYS) delete env[key]
  return env
}

/**
 * detached spawn 的选项组装（复审修复：真实适配器曾把 env 丢掉，直启兜底
 * spawn 落地时带着交接痕迹环境）。env 非空才放进 options；纯函数供单测，
 * 真实 child_process.spawn 调用点（main/dmg-auto-install/index.ts 适配器）
 * 的行为在真机覆盖（无 electron 的单测基建）。
 */
export function detachedSpawnOptions(env?: NodeJS.ProcessEnv): {
  detached: boolean
  stdio: 'ignore'
  env?: NodeJS.ProcessEnv
} {
  return { detached: true, stdio: 'ignore', ...(env ? { env } : {}) }
}

/**
 * 把可能经过软链的路径解析成真实路径（E2E bug①：macOS 的 /tmp 是
 * /private/tmp 的软链，目标传 /tmp/... 而 ps 命令行里的进程路径是
 * /private/tmp/... 形态，裸字符串前缀匹配永远失配）。存在时 realpathSync
 * 解析全部软链；不存在或解析失败退 path.resolve（仅词法归一，调用点语义
 * 不变 —— 绝对路径 resolve 后与原拼写一致）。
 * 只归一化目标侧：Finder/open 启动的进程命令行本身就是 realpath 形态，
 * ps 输出行不改写（parseRunningPids 保持纯函数）。
 */
export function canonicalizeExistingPath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/**
 * ps 输出 → 需要停掉的 pid 列表：命令行恰好等于目标 bundle 路径、或以
 * `目标路径 + '/'` 为前缀（排除自身；`X.app copy.app` 这类只共享前缀文本的
 * 目录绝不能误杀，POO-484 审查 P2-5）。DMG 副本自身的前缀是卷路径，永远不会
 * 撞目标前缀，selfPid 只是双保险。
 * targetBundlePath 必须是 realpath 归一后的形态（调用方先过
 * canonicalizeExistingPath）：ps 命令行是进程的真实路径，软链拼写会失配。
 */
export function parseRunningPids(
  psOutput: string,
  targetBundlePath: string,
  selfPid: number,
): number[] {
  const pids: number[] = []
  const commandPrefix = targetBundlePath.endsWith('/') ? targetBundlePath : `${targetBundlePath}/`
  for (const rawLine of psOutput.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^(\d+)\s+(.*)$/.exec(line)
    if (!match) continue
    const pid = Number.parseInt(match[1], 10)
    if (!Number.isFinite(pid) || pid === selfPid) continue
    if (match[2] === targetBundlePath || match[2].startsWith(commandPrefix)) pids.push(pid)
  }
  return pids
}

/**
 * 停掉正在运行的目标 bundle 实例（DMG-A04：不弹确认）。无人可停时静默返回；
 * ps 本身失败按 fail-closed 抛错中止替换（审查 P2-6：定位不到旧实例就替换，
 * 可能造成新旧混跑的不一致状态）。targetAppPath 先 realpath 归一再前缀匹配
 * （E2E bug①：目标目录在软链下时 ps 命令行是 realpath 形态，裸拼写失配）。
 */
export async function stopRunningInstances(
  runtime: InstallRuntime,
  targetAppPath: string,
  selfPid: number,
): Promise<void> {
  if (!existsSync(targetAppPath)) return
  let psOutput: string
  try {
    psOutput = (await runtime.execFile(PS, ['-axo', 'pid=,command='], { timeout: PS_TIMEOUT_MS })).stdout
  } catch (error) {
    throw new DmgInstallError(
      'replacing',
      'stop_running_failed',
      `ps failed while locating old instances: ${errorText(error)}`,
    )
  }
  const pids = parseRunningPids(psOutput, canonicalizeExistingPath(targetAppPath), selfPid)
  if (pids.length === 0) return
  runtime.log('info', '[dmg-install] stopping old instances', { pids })

  for (const pid of pids) runtime.signalPid(pid, 'SIGTERM')
  for (let i = 0; i < SIGTERM_POLL_ROUNDS; i++) {
    await runtime.sleep(POLL_INTERVAL_MS)
    if (!pids.some(pid => isAlive(runtime, pid))) return
  }

  for (const pid of pids) if (isAlive(runtime, pid)) runtime.signalPid(pid, 'SIGKILL')
  for (let i = 0; i < SIGKILL_POLL_ROUNDS; i++) {
    await runtime.sleep(POLL_INTERVAL_MS)
    if (!pids.some(pid => isAlive(runtime, pid))) return
  }

  throw new DmgInstallError('replacing', 'stop_running_failed', `pids ${pids.join(',')} survived SIGKILL`)
}

function isAlive(runtime: InstallRuntime, pid: number): boolean {
  try {
    return runtime.isPidAlive(pid)
  } catch {
    return false
  }
}

/** 目标目录是否可写可执行（/Applications 直装判据：access W_OK|X_OK）。 */
function isDirWritable(dir: string): boolean {
  try {
    accessSync(dir, W_OK | X_OK)
    return true
  } catch {
    return false
  }
}

/** bundle 基本完整性：Info.plist 存在 + Contents/MacOS 非空。 */
function assertBundleShape(appPath: string): boolean {
  if (!existsSync(join(appPath, 'Contents', 'Info.plist'))) return false
  const macOsDir = join(appPath, 'Contents', 'MacOS')
  return existsSync(macOsDir) && readdirSync(macOsDir).length > 0
}

/**
 * 单目录原子安装（直装与用户目录共用）。返回目标 bundle 路径。
 * 提权分支不走这里 —— 同一套逻辑在 privileged.ts 里拼 shell。
 *
 * 暂存目录创建后的任何一步（ditto/校验/停旧/两次 rename）失败都会先递归
 * 清理暂存再重抛（best-effort：删除失败仅告警，不掩盖原错，审查 P1-1）。
 */
async function atomicInstallInto(
  runtime: InstallRuntime,
  request: InstallRequest,
  targetDir: string,
  scope: Exclude<InstallScope, 'system_privileged'>,
  onPhase: PhaseCallback,
): Promise<{ installedPath: string; leftoverBackupPath?: string }> {
  onPhase('preparing')
  if (!assertBundleShape(request.sourceAppPath)) {
    throw new DmgInstallError('preparing', 'source_missing', `incomplete source bundle ${request.sourceAppPath}`)
  }

  try {
    if (scope === 'user') mkdirSync(targetDir, { recursive: true })
    accessSync(targetDir, W_OK | X_OK)
  } catch (error) {
    throw new DmgInstallError('preparing', classifyNodeError('preparing', error))
  }

  const appName = basename(request.sourceAppPath)
  const targetAppPath = join(targetDir, appName)
  const token = runtime.randomToken(8)
  const stagingDir = join(targetDir, `.${appName}.polo-install-${token}`)
  const backupPath = join(targetDir, `.${appName}.polo-backup-${token}`)

  try {
    onPhase('copying')
    rmSync(stagingDir, { recursive: true, force: true })
    try {
      await runtime.execFile(DITTO, ['--rsrc', request.sourceAppPath, stagingDir], { timeout: DITTO_TIMEOUT_MS })
    } catch (error) {
      const reason = classifyNodeError('copying', error)
      throw new DmgInstallError(
        'copying',
        reason === 'unknown_error' ? 'copy_failed' : reason,
        `ditto failed: ${errorText(error)}`,
      )
    }
    try {
      // 剥隔离标记：失败不致命（facts.md §4），只是已装副本可能再弹一次 Gatekeeper。
      await runtime.execFile(XATTR, ['-dr', 'com.apple.quarantine', stagingDir], { timeout: XATTR_TIMEOUT_MS })
    } catch (error) {
      runtime.log('warn', '[dmg-install] quarantine strip failed (non-fatal)', { error: errorText(error) })
    }

    onPhase('verifying')
    if (!assertBundleShape(stagingDir)) {
      throw new DmgInstallError('verifying', 'verify_failed', `staged bundle failed verification at ${stagingDir}`)
    }

    onPhase('replacing')
    await stopRunningInstances(runtime, targetAppPath, request.selfPid)

    if (existsSync(targetAppPath)) {
      try {
        renameSync(targetAppPath, backupPath)
      } catch (error) {
        const reason = classifyNodeError('replacing', error)
        throw new DmgInstallError(
          'replacing',
          reason === 'permission_denied' ? 'permission_denied' : 'replace_failed',
          `backup rename failed: ${errorText(error)}`,
        )
      }
    }
    try {
      renameSync(stagingDir, targetAppPath)
    } catch (error) {
      // swap 失败回滚：backup 还原成目标（尽力），然后报 replace_failed。
      try {
        if (existsSync(backupPath)) renameSync(backupPath, targetAppPath)
      } catch (rollbackError) {
        runtime.log('error', '[dmg-install] rollback of old bundle failed', { error: errorText(rollbackError) })
      }
      const reason = classifyNodeError('replacing', error)
      throw new DmgInstallError(
        'replacing',
        reason === 'permission_denied' ? 'permission_denied' : 'replace_failed',
        `staging rename failed: ${errorText(error)}`,
      )
    }
  } catch (error) {
    // 失败路径清理暂存（审查 P1-1）：best-effort，删除失败仅告警不掩盖原错。
    try {
      rmSync(stagingDir, { recursive: true, force: true })
    } catch (cleanupError) {
      runtime.log('warn', '[dmg-install] staging cleanup after failure failed (non-fatal)', {
        stagingDir,
        error: errorText(cleanupError),
      })
    }
    throw error
  }

  let leftoverBackupPath: string | undefined
  try {
    rmSync(backupPath, { recursive: true, force: true })
  } catch (error) {
    // 旧 bundle 删除失败：保持 best-effort（审查接受项 P2-9），但告警可见，
    // 并把残留路径带回结果，与 Today 的 leftover 语义一致。
    runtime.log('warn', '[dmg-install] backup cleanup failed (non-fatal)', {
      backupPath,
      error: errorText(error),
    })
    leftoverBackupPath = backupPath
  }

  return { installedPath: targetAppPath, leftoverBackupPath }
}

/**
 * 目标降级链入口（facts.md §4）。任何分支成功返回 InstallOutcome；
 * 全链失败抛 DmgInstallError（phase 已归位，交给对话框/分类文案）。
 */
export async function installBundle(
  runtime: InstallRuntime,
  request: InstallRequest,
  onPhase: PhaseCallback,
): Promise<InstallOutcome> {
  const appName = basename(request.sourceAppPath)

  // 1. /Applications 可写 → 直装。
  if (isDirWritable(request.systemAppsDir)) {
    const direct = await atomicInstallInto(runtime, request, request.systemAppsDir, 'system', onPhase)
    return { installedPath: direct.installedPath, scope: 'system', leftoverBackupPath: direct.leftoverBackupPath }
  }

  // 2. 不可写：权限类（含 root/MDM 属主、App Management 保护）→ 提权；
  //    其他（磁盘满等）直接报，不该去要密码。
  try {
    accessSync(request.systemAppsDir, W_OK | X_OK)
  } catch (error) {
    const reason = classifyNodeError('preparing', error)
    if (reason !== 'permission_denied') {
      throw new DmgInstallError('preparing', reason, `/Applications access failed: ${errorText(error)}`)
    }
  }

  onPhase('preparing')
  if (!assertBundleShape(request.sourceAppPath)) {
    throw new DmgInstallError('preparing', 'source_missing', `incomplete source bundle ${request.sourceAppPath}`)
  }

  const token = runtime.randomToken(8)
  const targetAppPath = join(request.systemAppsDir, appName)
  const stagingDir = join(request.systemAppsDir, `.${appName}.polo-install-${token}`)
  const backupPath = join(request.systemAppsDir, `.${appName}.polo-backup-${token}`)

  // 提权前先停旧（不需要 root；facts.md §4：先停旧再拼脚本）。
  await stopRunningInstances(runtime, targetAppPath, request.selfPid)

  onPhase('copying')
  const script = buildPrivilegedInstallScript({ sourceAppPath: request.sourceAppPath, stagingDir, targetAppPath, backupPath })
  const command = buildOsascriptCommand(script, { prompt: request.adminPrompt })
  const outcome = await runPrivilegedInstall(command, runtime.execFile)

  if (outcome.ok) {
    onPhase('verifying')
    onPhase('replacing')
    return { installedPath: targetAppPath, scope: 'system_privileged' }
  }

  runtime.log(
    outcome.cancelled ? 'info' : 'warn',
    `[dmg-install] privileged install ${outcome.cancelled ? 'cancelled by user' : 'failed'}`,
    { stderr: outcome.stderr.slice(0, 500) },
  )

  // 3. 取消/失败 → 静默落 ~/Applications（mkdir -p；行为完全一致）。
  const userInstall = await atomicInstallInto(runtime, request, request.userAppsDir, 'user', onPhase)
  return { installedPath: userInstall.installedPath, scope: 'user', leftoverBackupPath: userInstall.leftoverBackupPath }
}

/**
 * 直启兜底的可执行文件名：优先读 Info.plist 的 CFBundleExecutable（真实主
 * 可执行名可能与 bundle 名不同，审查 P2-8），读不到/没声明再退 MacOS 目录
 * 第一个条目。只取 basename，防止异常 plist 把路径引出 MacOS 目录。
 */
export function resolveBundleExecutableName(appPath: string): string | null {
  try {
    const plist = readFileSync(join(appPath, 'Contents', 'Info.plist'), 'utf8')
    const match = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)
    const declared = match?.[1]?.trim()
    if (declared) return basename(declared)
  } catch {
    // plist 读不了 → 落到目录扫描。
  }
  const macOsDir = join(appPath, 'Contents', 'MacOS')
  if (!existsSync(macOsDir)) return null
  return readdirSync(macOsDir)[0] ?? null
}

/**
 * 启动新装副本（facts.md §5 的降级链）。全败抛 launch_failed。
 * 启动环境先清洗：剥掉交接痕迹 env 与开发多实例注入；detached spawn 传入
 * 同一份清洗后的 env（审查 P2-7：不能把交接痕迹带进新副本）。
 */
export async function launchInstalledBundle(
  runtime: InstallRuntime,
  installedPath: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<void> {
  const env = cleanedLaunchEnvironment(baseEnv)

  try {
    // 让 LaunchServices 立刻认出新 bundle：尽力而为，失败不阻断。
    await runtime.execFile(LSREGISTER, ['-f', installedPath], { timeout: LSREGISTER_TIMEOUT_MS })
  } catch (error) {
    runtime.log('warn', '[dmg-install] lsregister failed (non-fatal)', { error: errorText(error) })
  }

  try {
    await runtime.execFile(OPEN, ['-n', installedPath], { timeout: OPEN_TIMEOUT_MS, env })
    return
  } catch (error) {
    runtime.log('warn', '[dmg-install] open -n failed, falling back', { error: errorText(error) })
  }
  try {
    await runtime.execFile(OPEN, [installedPath], { timeout: OPEN_TIMEOUT_MS, env })
    return
  } catch (error) {
    runtime.log('warn', '[dmg-install] open failed, falling back to direct spawn', { error: errorText(error) })
  }

  const macOsDir = join(installedPath, 'Contents', 'MacOS')
  const executableName = resolveBundleExecutableName(installedPath)
  if (!executableName) {
    throw new DmgInstallError('launching', 'launch_failed', `no executable under ${macOsDir}`)
  }
  try {
    runtime.spawnDetached(join(macOsDir, executableName), [], env)
  } catch (error) {
    throw new DmgInstallError('launching', 'launch_failed', `direct spawn failed: ${errorText(error)}`)
  }
}

/**
 * 启动确认（审查 P2-13）：LAUNCH_VERIFY_WINDOW_MS 内轮询 ps，确认有目标
 * bundle（`<installedPath>/Contents/MacOS/` 前缀）的新进程且排除自身。
 * installedPath 先 realpath 归一（E2E bug①：installedPath 带软链拼写时，
 * ps 命令行是 realpath 形态，裸前缀匹配永远失配 → 误判 launch_failed）。
 * ps 单轮失败按「本轮未确认」继续轮询；全程未出现返回 false，编排层据此
 * 走 launch_failed 失败对话框（真实失败而非静默收场）。
 */
export async function waitForLaunchedProcess(
  runtime: InstallRuntime,
  installedPath: string,
  selfPid: number,
): Promise<boolean> {
  const executableDir = join(canonicalizeExistingPath(installedPath), 'Contents', 'MacOS')
  for (let elapsed = 0; elapsed <= LAUNCH_VERIFY_WINDOW_MS; elapsed += LAUNCH_VERIFY_POLL_MS) {
    try {
      const psOutput = (await runtime.execFile(PS, ['-axo', 'pid=,command='], { timeout: PS_TIMEOUT_MS })).stdout
      if (parseRunningPids(psOutput, executableDir, selfPid).length > 0) return true
    } catch (error) {
      runtime.log('warn', '[dmg-install] launch verification ps failed this round', { error: errorText(error) })
    }
    await runtime.sleep(LAUNCH_VERIFY_POLL_MS)
  }
  return false
}

/** 弹卷目标把关：只接受恰好 /Volumes/<一级>（多级或非 /Volumes 一律拒绝）。 */
export function resolveEjectTarget(volumeRoot: string | null | undefined): string | null {
  if (!volumeRoot) return null
  return /^\/Volumes\/[^/]+$/.test(volumeRoot) ? volumeRoot : null
}

/** facts.md §5：detached shell —— sleep 2; detach -quiet，失败再 sleep 3; detach -force -quiet。 */
export function buildEjectShellCommand(volumeRoot: string): { file: '/bin/sh'; args: string[] } {
  const vol = posixShellQuoted(volumeRoot)
  const script = `sleep 2; /usr/bin/hdiutil detach ${vol} -quiet || (sleep 3; /usr/bin/hdiutil detach ${vol} -force -quiet)`
  return { file: '/bin/sh', args: ['-c', script] }
}

/** 安装成功后延时弹卷。绝不抛（弹卷失败绝不影响安装结果）。 */
export function spawnDeferredEject(
  runtime: InstallRuntime,
  volumeRoot: string | null | undefined,
  skipEject?: boolean,
): boolean {
  const target = resolveEjectTarget(volumeRoot)
  if (!target || skipEject) return false
  try {
    const command = buildEjectShellCommand(target)
    runtime.spawnDetached(command.file, command.args)
    return true
  } catch (error) {
    runtime.log('warn', '[dmg-install] deferred eject could not be scheduled (non-fatal)', {
      error: errorText(error),
    })
    return false
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return ''
}
