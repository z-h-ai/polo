/**
 * POO-484/POO-580 — DMG 双击自动安装：主进程交接编排器（模块公开入口）。
 *
 * spec.md / plan.md 的行为规格（POO-580 收窄：双击免确认）：
 * - needsStartupHandoff()：同步快速路径（existsSync 级，几十微秒），主入口
 *   在 `app.requestSingleInstanceLock()` **之前**调用（已装旧版持锁在跑时，
 *   DMG 副本抢锁会被当第二实例 quit —— 判定必须更早）。POO-580 矩阵：有标记
 *   或 translocated → 静默安装；其余（含只读卷无标记的老拖拽式 DMG，以及无
 *   隔离属性或经 Finder 移动的普通目录副本；带隔离属性、未经 Finder 移动就
 *   启动的副本如 zip 解压后直接双击，会被 translocation → 按矩阵静默安装）
 *   一律正常启动，不弹框。
 * - runStartupHandoff()：等 app ready → tmp 并发锁去重（快速双击只装一次，
 *   第二实例聚焦已装副本退出）→ 进度窗（preparing）→ 安装源三级优先（env
 *   真包 → 卷扫描（候选须与被双击的影子副本版本一致）→ 影子副本）→ 目标
 *   降级链安装 → 启动新副本 → 延时弹卷 → exit(0)。任何失败给
 *   警告对话框 [先这样用（默认）/ 退出]；「先这样用」返回 'continue'，由主
 *   入口照常启动（从当前位置运行）。
 * - 安装界面语言读系统偏好语言（app.getPreferredSystemLanguages()[0]，
 *   POO-580）：应用只声明英文本地化时 app.getLocale() 在中文系统也返回 en。
 *
 * 交接结束一律 `app.exit(0)`：先关进度窗、写诊断日志干净退出标、给 Sentry
 * 打交接标（崩溃统计可过滤），再退出 —— 'handed_off' 语义 = 「本进程到此为
 * 止，不要继续正常启动」。
 */

import { app, dialog } from 'electron'
import { execFile as nodeExecFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import * as Sentry from '@sentry/electron/main'

import { mainLog } from '../logger'
import { shutdownDiagEvents } from '../diag-events'
import { isErrorReportingConfigured } from '../error-reporting'
import {
  classifyInstallError,
  DmgInstallError,
  type InstallReasonCode,
} from './classify'
import {
  inspectLaunchContext,
  needsStartupHandoff as contextNeedsStartupHandoff,
  recoverOriginalBundleFromVolumes,
  resolveInstallSource,
  resolveInstalledCopyPath,
  type LaunchContextInput,
  type ResolvedLaunchContext,
} from './context'
import { installCopyFor, resolveLocale, type InstallLocale } from './locale'
import {
  acquireInstallLock,
  defaultIsPidAlive,
  type InstallLockResult,
} from './process-lock'
import {
  detachedSpawnOptions,
  installBundle,
  launchInstalledBundle,
  spawnDeferredEject,
  waitForLaunchedProcess,
  type InstallRequest,
  type InstallRuntime,
} from './installer'
import { createInstallProgressUi, type ProgressUiHandle } from './progress-window'
import {
  showInstallFailureDialog,
  type MessageBoxLike,
} from './dialogs'

export type StartupHandoffOutcome = 'handed_off' | 'continue'

/** 交接锁的应用名：锁文件 `polo-dmg-install-Polo_AI.lock`（facts.md §3 同构）。 */
const HANDOFF_LOCK_APP_NAME = 'Polo AI'

function launchContextInput(): LaunchContextInput {
  return {
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    argv: process.argv,
    env: process.env,
  }
}

/**
 * 同步快速路径：macOS + isPackaged + 不在 Applications + （bundle 旁有
 * `.polo-dmg-auto-install` 标记 或 处于 App Translocation）（POO-580 矩阵；
 * 非交互 argv 一票否决）。对正常启动（无标记/已在 Applications/无隔离属性
 * 或经 Finder 移动的普通副本）只有几次 existsSync 的开销；带隔离属性、未经
 * Finder 移动就启动的副本（zip 解压后直接双击）会被 translocation → 静默
 * 安装，不属于这一类。
 */
export function needsStartupHandoff(): boolean {
  try {
    return contextNeedsStartupHandoff(launchContextInput())
  } catch (error) {
    // 判定自身异常绝不能挡住正常启动。
    mainLog.warn('[dmg-install] startup check failed, assuming no handoff', {
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

/** 安装目标目录（测试注入口，plan §安装器算法 7 —— 仅测试设置，默认不设）。 */
function installTargetDirs(): { systemAppsDir: string; userAppsDir: string } {
  return {
    // POLO_DMG_INSTALL_SYSTEM_DIR / POLO_DMG_INSTALL_USER_DIR：E2E 隔离目标。
    systemAppsDir: process.env.POLO_DMG_INSTALL_SYSTEM_DIR || '/Applications',
    userAppsDir: process.env.POLO_DMG_INSTALL_USER_DIR || join(homedir(), 'Applications'),
  }
}

/**
 * 安装界面语言判定（POO-580）：Electron 应用只声明英文本地化时，macOS 按
 * 应用声明回话 —— app.getLocale() 在中文系统也返回 en，中文表永远选不上。
 * 改读系统偏好语言列表首位（Electron 39 的 API 名为
 * app.getPreferredSystemLanguages()，返回从最偏好到最不偏好的语言表，
 * zh-Hans-CN 等，resolveLocale 按 zh 开头选 zh 表）；取不到/异常再退
 * app.getLocale()，再退 'en'。
 */
function safeAppLocale(): string {
  try {
    const preferred = app.getPreferredSystemLanguages()?.[0]
    if (preferred) return preferred
  } catch { /* 尽力而为，往下退 */ }
  try {
    return app.getLocale()
  } catch {
    return 'en'
  }
}

function messageBoxShim(): MessageBoxLike {
  return (options) => dialog.showMessageBox(options)
}

/** child_process → InstallRuntime 适配（execFile 错误对象带 stdout/stderr）。 */
function createInstallRuntime(): InstallRuntime {
  return {
    execFile: (file, args, options) => new Promise((resolve, reject) => {
      nodeExecFile(
        file,
        args,
        {
          timeout: options?.timeout,
          env: options?.env,
          // stdout 上限：`ps -axo pid=,command=` 可能很长，给足余量且防失控。
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error) {
            const enriched = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
            enriched.stdout = String(stdout ?? '')
            enriched.stderr = String(stderr ?? '')
            reject(enriched)
            return
          }
          resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        },
      )
    }),
    spawnDetached: (file, args, env) => {
      // 复审修复：env 必须透传（直启兜底 spawn 用清洗后的环境）。
      spawn(file, args, detachedSpawnOptions(env)).unref()
    },
    signalPid: (pid, signal) => {
      try {
        process.kill(pid, signal)
      } catch {
        // ESRCH（已退出）/EPERM（属主不同）都按「停不掉」由探活轮询兜底。
      }
    },
    isPidAlive: defaultIsPidAlive,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    randomToken: length => randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length),
    log: (level, message, meta) => mainLog[level](message, meta),
  }
}

/**
 * 交接收尾：关窗已由调用方负责；这里打标（诊断日志干净退出 + Sentry 交接
 * 标，安装交接的退出不计入崩溃统计）然后 app.exit(0)。
 */
function finalizeHandoffExit(reason: string): void {
  try {
    if (isErrorReportingConfigured()) {
      Sentry.setTag('dmg_install_handoff', reason)
      Sentry.addBreadcrumb({ category: 'dmg-install', message: `handoff exit: ${reason}`, level: 'info' })
    }
  } catch { /* 打标尽力而为 */ }
  try {
    shutdownDiagEvents(`dmg-auto-install:${reason}`)
  } catch { /* 尽力而为 */ }
  app.exit(0)
}

/** 已装副本候选名：DMG bundle 名（'Polo AI.app'）；探测失败退 'Polo AI.app'。 */
function installedBundleName(context: ResolvedLaunchContext | null): string {
  const fromBundle = context?.bundlePath ? basename(context.bundlePath) : null
  return fromBundle ?? `${HANDOFF_LOCK_APP_NAME}.app`
}

/**
 * 聚焦已装副本（`open -a`）：并发锁拿不到 / 交接后抢不到单实例锁时，把
 * 已装的 Polo 拉到前台（DMG-A09 的「第二实例聚焦退出」）。knownPath 非空且
 * 存在时优先用它（锁记录的 handed_off installedPath）；否则按 bundle 名在
 * 系统/用户 Applications 目录里找（候选解析见 context.resolveInstalledCopyPath，
 * 复审修复：探测 bundle 级路径而非目录本身）。尽力而为，不抛。
 */
export function focusInstalledCopyIfKnown(knownPath?: string): void {
  try {
    const name = installedBundleName(inspectLaunchContext(launchContextInput()))
    const { systemAppsDir, userAppsDir } = installTargetDirs()
    const candidate = resolveInstalledCopyPath({
      knownPath: knownPath ?? null,
      bundleName: name,
      directories: [systemAppsDir, userAppsDir],
    })
    if (!candidate) return
    spawn('/usr/bin/open', ['-a', candidate], { detached: true, stdio: 'ignore' }).unref()
  } catch (error) {
    mainLog.warn('[dmg-install] focus installed copy failed (non-fatal)', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * 交接期间禁止退出（审查 P2-14）：交接进行中（handoffInProgress）时
 * before-quit 一律 preventDefault，交接收尾自身走 app.exit(0)（绕过
 * before-quit，不受影响）；用户在失败对话框选「先这样用」等 continue 路径
 * 结束交接时移除守卫，正常启动与正常退出不受影响。
 *
 * 系统关停的取舍（复审修复）：Electron 没有可靠手段区分「用户 Cmd+Q」与
 * 「macOS 注销/重启/关机触发的 quit」—— before-quit 的 event 无 source/
 * isTrusted 可用，`session-end` 事件是 Windows 专属（本特性仅 mac，规格
 * Q6），因此守卫对系统关停的 quit 一样 preventDefault。配套豁口：
 * - 交接期极简菜单已移除「退出」项（progress-window.applyMinimalMenu），
 *   剩余主动退出路径收窄到 Cmd+Q、Dock 退出、菜单/系统事件触发的 quit
 *   （before-quit 都会经过本守卫被吞掉，交接结束后再放行）；
 * - 系统关停在 Apple Event 之后最终会发 SIGTERM，main index.ts 的
 *   SIGTERM 处理器走 app.quit() 清理链 + 4s 兜底强退 / 二次 SIGTERM 立即
 *   app.exit(0)，关停最多被交接拖住约 4 秒，不会永久卡死。
 * 真机覆盖点（无编排层测试基建，逐项分别验证）：交接中 Cmd+Q 被吞、Dock
 * 退出被吞、菜单无「退出」项；交接完成后再试各路径正常生效；**注销/重启
 * 时交接是否被守卫卡住（应在数秒内随 SIGTERM 兜底退出，安装不中断则更
 * 优）**；SIGTERM 4s 兜底仍能强退。
 */
let handoffInProgress = false
let handoffQuitGuardInstalled = false
const blockQuitDuringHandoff = (event: { preventDefault(): void }): void => {
  if (!handoffInProgress) return
  event.preventDefault()
  mainLog.info('[dmg-install] quit requested during handoff; deferred until handoff settles')
}
function installHandoffQuitGuard(): void {
  if (handoffQuitGuardInstalled) return
  handoffQuitGuardInstalled = true
  try {
    app.on('before-quit', blockQuitDuringHandoff)
  } catch (error) {
    // 守卫挂不上只是退化为旧行为（交接中可被退出），不影响安装本身。
    mainLog.warn('[dmg-install] handoff quit guard unavailable', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
function setHandoffInProgress(active: boolean): void {
  handoffInProgress = active
  if (!active && handoffQuitGuardInstalled) {
    try {
      app.removeListener('before-quit', blockQuitDuringHandoff)
    } catch { /* 尽力而为 */ }
    handoffQuitGuardInstalled = false
  }
}

/**
 * 交接主体（POO-580：双击即静默安装，无确认框）。返回 'handed_off'（已
 * exit(0)，调用方不得继续启动）或 'continue'（用户选了「先这样用」；或交接
 * 自身异常 —— 调用方照常启动）。
 */
export async function runStartupHandoff(): Promise<StartupHandoffOutcome> {
  const context = inspectLaunchContext(launchContextInput())
  const locale: InstallLocale = resolveLocale(safeAppLocale())
  const copy = installCopyFor(locale)
  const runtime = createInstallRuntime()

  // 进度窗/对话框都需要 ready；ready 前 Electron 自己完成 pre-ready 初始化
  // （Polo 没有 enableSandbox / chromium switches 时序问题，plan 已核实）。
  await app.whenReady()

  // 并发锁（facts.md §3）：快速双击只装一次。抢不到 → 聚焦已装副本并退出；
  // 锁机制自身异常 → 记日志继续装（宁重不卡）。
  let lock: InstallLockResult | null = null
  try {
    lock = acquireInstallLock({ appName: HANDOFF_LOCK_APP_NAME })
  } catch (error) {
    mainLog.warn('[dmg-install] install lock unavailable, continuing without it', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
  const releaseLock = (): void => {
    try {
      if (lock?.status === 'acquired') lock.release()
    } catch { /* 忽略 */ }
    lock = null
  }
  if (lock && lock.status === 'held') {
    // 持有者存活的裁决（审查 P1-2）：phase=installing → 只安静退出，**不**
    // open -a 拉起旧副本（另一个交接正在进行，拉起会把它带前台打断安装）；
    // phase=handed_off → 持有者正要退出，聚焦它刚装好的副本。
    mainLog.info('[dmg-install] another handoff holds the lock', {
      holderPid: lock.holderPid,
      phase: lock.phase,
      staleCleaned: lock.staleCleaned,
    })
    if (lock.phase === 'handed_off') focusInstalledCopyIfKnown(lock.installedPath ?? undefined)
    finalizeHandoffExit('second_instance')
    return 'handed_off'
  }
  if (lock && lock.status === 'recent_handoff') {
    // 锁陈旧但刚交接完（冷却窗内）且已装副本仍在：聚焦已装副本退出，
    // 不清锁重装（审查 P1-2）。
    mainLog.info('[dmg-install] recent handoff detected; focusing installed copy', {
      holderPid: lock.holderPid,
      installedPath: lock.installedPath,
    })
    focusInstalledCopyIfKnown(lock.installedPath)
    finalizeHandoffExit('focus_recent_handoff')
    return 'handed_off'
  }

  // 源解析阶段意外崩溃时兜底要先关掉可能已建出的进度窗 —— 窗柄提升到 try 外
  // （审查修复：进度窗先建、卷扫描后做，窗的存在范围随之前移到源解析阶段）。
  let earlyProgress: ProgressUiHandle | null = null
  try {
    const bundlePath = context.bundlePath
    if (!bundlePath) {
      // 理论不可达（触发条件保证 bundlePath 非空）；防御性直通正常启动。
      releaseLock()
      return 'continue'
    }

    // 进度窗先建（preparing 阶段，审查修复）：源解析里的同步卷扫描是
    // existsSync 级，慢网络卷可能阻塞数秒，先建窗再解析，不再无窗死等。
    const progress: ProgressUiHandle = createInstallProgressUi(copy)
    earlyProgress = progress

    // 安装源三级优先（POO-580，translocated 语境）：env 真包 → 卷扫描 →
    // 影子副本；弹卷卷根取扫描命中卷，取不到静默跳过（不报错）。卷扫描收到
    // 被双击的影子路径（context.bundlePath），命中候选与影子副本版本一致才
    // 采用（防挂着的旧版安装卷把升级静默打回降级）。
    const source = resolveInstallSource({
      context,
      volumeScan: shadowBundlePath => recoverOriginalBundleFromVolumes({
        bundleName: basename(bundlePath),
        shadowBundlePath,
      }),
    })
    if (context.translocated) {
      mainLog.info('[dmg-install] translocated; install source resolved', {
        sourceAppPath: source.sourceAppPath,
        volumeRootToEject: source.volumeRootToEject,
      })
    }

    // 交接主体开始：挂 before-quit 守卫（审查 P2-14），交接结束解除。
    installHandoffQuitGuard()
    setHandoffInProgress(true)
    try {
      const { systemAppsDir, userAppsDir } = installTargetDirs()
      const request: InstallRequest = {
        sourceAppPath: source.sourceAppPath,
        systemAppsDir,
        userAppsDir,
        selfPid: process.pid,
        adminPrompt: copy.adminPrompt,
        baseEnv: process.env,
        volumeRootToEject: source.volumeRootToEject,
        // POLO_DMG_SKIP_EJECT=1：E2E 观察挂载状态用（plan §安装器算法 7）。
        skipEject: process.env.POLO_DMG_SKIP_EJECT === '1',
      }

      const outcome = await installBundle(runtime, request, phase => {
        // 五阶段 → 四展示阶段（replacing 归入 copying，spec 定四段副标题）。
        progress.setStage(phase === 'replacing' ? 'copying' : phase)
      })
      mainLog.info('[dmg-install] installed', {
        installedPath: outcome.installedPath,
        scope: outcome.scope,
        ...(outcome.leftoverBackupPath ? { leftoverBackupPath: outcome.leftoverBackupPath } : {}),
      })

      progress.setStage('launching')
      await launchInstalledBundle(runtime, outcome.installedPath, process.env)
      // 启动确认（审查 P2-13）：3 秒内新副本进程没出现 = 真实启动失败，
      // 走 launch_failed 失败对话框，而不是静默收场。
      const launched = await waitForLaunchedProcess(runtime, outcome.installedPath, process.pid)
      if (!launched) {
        throw new DmgInstallError('launching', 'launch_failed', 'new instance did not appear within launch verify window')
      }
      spawnDeferredEject(runtime, request.volumeRootToEject, request.skipEject)

      // 交接完成：锁打 handed_off 标（冷却窗内引导后来者聚焦已装副本而非
      // 重装），**不释放** —— 锁由下一次触发按冷却窗裁决清理。
      if (lock?.status === 'acquired') lock.markHandedOff(outcome.installedPath)
      progress.close()
      setHandoffInProgress(false)
      finalizeHandoffExit('installed')
      return 'handed_off'
    } catch (error) {
      progress.close()
      setHandoffInProgress(false)
      const phase = error instanceof DmgInstallError ? error.phase : 'preparing'
      const reasonCode: InstallReasonCode = classifyInstallError(phase, error)
      mainLog.error('[dmg-install] install failed', {
        phase,
        reasonCode,
        error: error instanceof Error ? error.message : String(error),
      })
      const choice = await showInstallFailureDialog({
        showMessageBox: messageBoxShim(),
        locale,
        reasonCode,
      })
      if (choice === 'quit') {
        finalizeHandoffExit('install_failed')
        return 'handed_off'
      }
      // 「先这样用」：从当前位置继续正常启动（DMG-A05）。
      releaseLock()
      return 'continue'
    }
  } catch (error) {
    // 交接自身意外崩溃 → 保底继续正常启动。进度窗若已建（源解析阶段崩溃），
    // 先关窗再放行；安装主体阶段的窗由内层 catch 关闭，这里只兜早段。
    try {
      earlyProgress?.close()
    } catch { /* 尽力而为 */ }
    mainLog.error('[dmg-install] handoff crashed unexpectedly, continuing normal startup', {
      error: error instanceof Error ? error.message : String(error),
    })
    releaseLock()
    return 'continue'
  }
}
