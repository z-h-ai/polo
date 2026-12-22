/**
 * POO-484 — DMG 双击自动安装：主进程交接编排器（模块公开入口）。
 *
 * spec.md / plan.md 的行为规格：
 * - needsStartupHandoff()：同步快速路径（existsSync 级，几十微秒），主入口
 *   在 `app.requestSingleInstanceLock()` **之前**调用（已装旧版持锁在跑时，
 *   DMG 副本抢锁会被当第二实例 quit —— 判定必须更早）。
 * - runStartupHandoff()：等 app ready → tmp 并发锁去重（快速双击只装一次，
 *   第二实例聚焦已装副本退出）→ 目标降级链安装 → 启动新副本 → 延时弹卷 →
 *   exit(0)。任何失败给警告对话框 [仍打开（默认）/ 退出]；「仍打开」返回
 *   'continue'，由主入口照常启动（从 DMG 原地运行）。
 * - promptReadOnlyMoveIfNeeded()：只读卷兜底（无标记 + 卷只读/Translocation，
 *   DMG-A07）→ 确认框 [移动（默认）/ 继续]，移动走同一安装器；不适用返回
 *   null（零开销直通正常启动）。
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
  resolveInstalledCopyPath,
  shouldPromptReadOnlyMove,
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
  showReadOnlyMoveDialog,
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
 * 同步快速路径：macOS + isPackaged + 不在 Applications + bundle 旁有
 * `.polo-dmg-auto-install` 标记（三条件同时；非交互 argv 一票否决）。
 * 对正常启动（无标记/已在 Applications）只有几次 existsSync 的开销。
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

/**
 * 只读卷兜底入口。不适用（绝大多数启动）返回 null，主入口直接走正常启动；
 * 适用时返回与 runStartupHandoff 同型的交接 promise（先确认框再安装）。
 */
export function promptReadOnlyMoveIfNeeded(): Promise<StartupHandoffOutcome> | null {
  try {
    if (!shouldPromptReadOnlyMove(launchContextInput())) return null
  } catch (error) {
    mainLog.warn('[dmg-install] read-only check failed, skipping guard', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
  mainLog.info('[dmg-install] read-only volume detected, prompting move dialog')
  return runStartupHandoff('readonly_guard')
}

/** 安装目标目录（测试注入口，plan §安装器算法 7 —— 仅测试设置，默认不设）。 */
function installTargetDirs(): { systemAppsDir: string; userAppsDir: string } {
  return {
    // POLO_DMG_INSTALL_SYSTEM_DIR / POLO_DMG_INSTALL_USER_DIR：E2E 隔离目标。
    systemAppsDir: process.env.POLO_DMG_INSTALL_SYSTEM_DIR || '/Applications',
    userAppsDir: process.env.POLO_DMG_INSTALL_USER_DIR || join(homedir(), 'Applications'),
  }
}

function safeAppLocale(): string {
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
 * before-quit，不受影响）；用户在失败对话框选「仍打开」等 continue 路径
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
 * 交接主体。mode：'marker' = 标记触发的自动安装；'readonly_guard' = 只读卷
 * 兜底（先确认框）。返回 'handed_off'（已 exit(0)，调用方不得继续启动）或
 * 'continue'（用户选了仍打开/继续；或兜底异常 —— 调用方照常启动）。
 */
export async function runStartupHandoff(
  mode: 'marker' | 'readonly_guard' = 'marker',
): Promise<StartupHandoffOutcome> {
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

  try {
    // 只读卷兜底确认框（DMG-A07）：继续 → 原地运行（正常启动继续）。
    if (mode === 'readonly_guard') {
      const choice = await showReadOnlyMoveDialog({ showMessageBox: messageBoxShim(), locale })
      if (choice === 'continue') {
        mainLog.info('[dmg-install] user chose to continue from the current location')
        releaseLock()
        return 'continue'
      }
    }

    const bundlePath = context.bundlePath
    if (!bundlePath) {
      // 理论不可达（触发条件保证 bundlePath 非空）；防御性直通正常启动。
      releaseLock()
      return 'continue'
    }

    const progress: ProgressUiHandle = createInstallProgressUi(copy)
    // 交接主体开始：挂 before-quit 守卫（审查 P2-14），交接结束解除。
    installHandoffQuitGuard()
    setHandoffInProgress(true)
    try {
      const { systemAppsDir, userAppsDir } = installTargetDirs()
      const request: InstallRequest = {
        sourceAppPath: bundlePath,
        systemAppsDir,
        userAppsDir,
        selfPid: process.pid,
        adminPrompt: copy.adminPrompt,
        baseEnv: process.env,
        volumeRootToEject: context.volumeRoot,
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
      // 「仍打开」：从 DMG 原地继续正常启动（DMG-A05）。
      releaseLock()
      return 'continue'
    }
  } catch (error) {
    // 交接自身意外崩溃 → 保底继续正常启动。
    mainLog.error('[dmg-install] handoff crashed unexpectedly, continuing normal startup', {
      error: error instanceof Error ? error.message : String(error),
    })
    releaseLock()
    return 'continue'
  }
}
