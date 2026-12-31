/**
 * POO-484/POO-580 — dmg-auto-install 模块单测（isolated：不 import electron，
 * 外部进程全部走注入的 InstallRuntime fake；fs 用 tmpdir 真目录断言真实状态）。
 *
 * 覆盖（plan.md「测试」节 + POO-484 审查修复 + POO-580 判定矩阵）：
 * - classify 全矩阵（每个 reasonCode 至少一例）；
 * - bundle 路径反推 / App Translocation（env 兜底路径必须真实存在）/ /Volumes
 *   解析 / 已在 Applications；
 * - POO-580 六类启动语境矩阵（在 Applications／非交互 argv／有标记／
 *   translocated／/Volumes 只读无标记／普通目录副本 → 只有两类触发静默安装，
 *   其余正常启动不弹框不安装；只读确认框链路已整体移除）；
 * - POO-580 translocated 安装源三级优先（env 真包→卷扫描→影子副本）+
 *   卷扫描 recoverOriginalBundleFromVolumes（fs 注入）+ 审查修复：命中候选
 *   与被双击影子副本的 Info.plist 版本比对（防静默降级）、影子路径接线；
 * - 审查缺口：inspectLaunchContext（env 真包判据真检测）→ resolveInstallSource
 *   组合用例；
 * - 失败框按钮（zh「先这样用」/en「Keep Using」）与对话框降级；
 * - POSIX 单引号 + AppleScript 字符串转义、osascript 命令拼装、提权脚本内容
 *   与脚本本体在 /bin/sh 下的真实执行（darwin）；
 * - argv 豁免集合（--type/--version/--help/--polo-cli/--polo-terminal-integration/deeplink）；
 * - 并发锁：acquire(JSON {pid,phase,at}) / 活持有者（installing/handed_off 两态）/
 *   陈旧锁认领（重装 vs recent_handoff 冷却窗聚焦）/ 损坏锁 mtime 裁决 /
 *   claimStaleInstallLock rename 原子认领（串行交错模拟，真并发无进程内交错点）/
 *   markHandedOff / 只删自己的锁；
 * - 停旧 PID 解析（精确前缀，`X.app copy.app` 不误杀；排除自身）、ps 失败
 *   fail-closed、SIGTERM 40×200ms 宽限轮询→SIGKILL 链；
 * - locale zh/en 键集合一致 + 覆盖全部 reasonCode 的文案（只读框键已删）；
 * - 目标降级链三条路径（fake runtime）+ 失败路径暂存清理 + 外部命令超时
 *   （ditto 15min/xattr 60s/ps 10s）+ backup leftoverBackupPath；
 * - 启动降级链（CFBundleExecutable 解析、spawn 带清洗 env）、launch 后
 *   waitForLaunchedProcess 确认窗口、弹卷把关、进度窗阶段文案缓存。
 *
 * 运行：cd apps/electron && bun test ./src/main/dmg-auto-install/__tests__/dmg-auto-install.isolated.ts
 */
import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { execFile as execFileCallback } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'

import { DmgInstallError, classifyNodeError, classifyInstallError, isOsascriptUserCancel } from '../classify'
import {
  bundlePathFromExecPath,
  hasNonInteractiveArgv,
  inspectLaunchContext,
  isInsideApplications,
  isPathReadOnly,
  markerPathForBundle,
  needsStartupHandoff,
  readBundleVersionPair,
  recoverOriginalBundleFromVolumes,
  resolveInstallSource,
  resolveInstalledCopyPath,
  resolveVolumeRoot,
  MARKER_FILE_NAME,
  ORIGINAL_EXECUTABLE_ENV,
  type ResolvedLaunchContext,
} from '../context'
import { showInstallFailureDialog } from '../dialogs'
import {
  acquireInstallLock,
  claimStaleInstallLock,
  CLAIM_MUTEX_STALE_AFTER_MS,
  CORRUPT_LOCK_STALE_AFTER_MS,
  HANDOFF_FOCUS_COOLDOWN_MS,
  installLockPathFor,
  readLockContents,
  readLockHolderPid,
} from '../process-lock'
import {
  appleScriptStringLiteral,
  buildOsascriptCommand,
  buildPrivilegedInstallScript,
  posixShellQuoted,
} from '../privileged'
import {
  buildEjectShellCommand,
  canonicalizeExistingPath,
  cleanedLaunchEnvironment,
  detachedSpawnOptions,
  DITTO_TIMEOUT_MS,
  installBundle,
  LAUNCH_VERIFY_POLL_MS,
  LAUNCH_VERIFY_WINDOW_MS,
  launchInstalledBundle,
  parseRunningPids,
  PS_TIMEOUT_MS,
  resolveBundleExecutableName,
  resolveEjectTarget,
  SIGTERM_POLL_ROUNDS,
  spawnDeferredEject,
  stopRunningInstances,
  waitForLaunchedProcess,
  XATTR_TIMEOUT_MS,
  type InstallRequest,
  type InstallRuntime,
} from '../installer'
import { createStageTextBuffer } from '../progress-stage-buffer'
import {
  failureHint,
  installCopyFor,
  reasonLine,
  resolveLocale,
  stageLabel,
} from '../locale'

// ── fixtures ─────────────────────────────────────────────────────────────────

// POO-628 用例级平台守卫（CNB r3 实录 7 条红 → 用例级 skipIf，替代整文件清单
// 条目）：root 家族（提权链 chmod 0o555 制造不可写、backup 链 chmod 0o500 制造
// 删除失败——root 下权限位失效，同仓 skipIf(process.getuid?.()===0) 先例）。
const isRoot = process.getuid?.() === 0

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'poo484-dmg-'))
})

afterEach(() => {
  // 权限测试把目录 chmod 555，先恢复再删。
  try {
    chmodSync(join(root, 'Apps'), 0o755)
  } catch { /* 不存在则忽略 */ }
  rmSync(root, { recursive: true, force: true })
})

/** 造一个最小但结构完整的 .app bundle（Info.plist + 非空 Contents/MacOS）。 */
function makeSourceBundle(volumeDir: string): string {
  const appPath = join(volumeDir, 'Polo AI.app')
  mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(join(appPath, 'Contents', 'Info.plist'), '<?xml version="1.0"?><plist><dict/></plist>')
  writeFileSync(join(appPath, 'Contents', 'MacOS', 'Polo AI'), '#!/bin/sh\nexit 0\n')
  return appPath
}

/** 带两个版本键的 Info.plist XML（版本比对用例的真实形态）。 */
function plistWithVersions(shortVersion: string, version: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleShortVersionString</key>',
    `  <string>${shortVersion}</string>`,
    '  <key>CFBundleVersion</key>',
    `  <string>${version}</string>`,
    '</dict>',
    '</plist>',
  ].join('\n')
}

interface ExecCall {
  file: string
  args: string[]
  options?: { timeout?: number; env?: NodeJS.ProcessEnv }
}

interface SpawnCall {
  file: string
  args: string[]
  env?: NodeJS.ProcessEnv
}

type PrivilegedBehavior =
  | { kind: 'cancel' }
  | { kind: 'fail' }
  | { kind: 'succeed' }
  | null

interface FakeRuntime {
  runtime: InstallRuntime
  calls: ExecCall[]
  spawns: SpawnCall[]
  signals: Array<{ pid: number; signal: string }>
  osascriptStatements: string[]
  sleepCount: number
  setPsOutput(output: string): void
  setPsBehavior(behavior: 'ok' | 'explode'): void
  setDittoBehavior(behavior: 'copy' | 'noop' | 'copy_junk' | 'copy_then_explode' | 'explode'): void
  setPrivilegedBehavior(behavior: PrivilegedBehavior): void
  setOpenBehavior(behavior: 'ok' | 'explode'): void
}

function makeFakeRuntime(): FakeRuntime {
  const calls: ExecCall[] = []
  const spawns: SpawnCall[] = []
  const signals: Array<{ pid: number; signal: string }> = []
  const osascriptStatements: string[] = []
  let psOutput = ''
  let psBehavior: 'ok' | 'explode' = 'ok'
  let dittoBehavior: 'copy' | 'noop' | 'copy_junk' | 'copy_then_explode' | 'explode' = 'copy'
  let privileged: PrivilegedBehavior = null
  let openBehavior: 'ok' | 'explode' = 'ok'
  let tokenCounter = 0
  let sleepCount = 0

  const runtime: InstallRuntime = {
    execFile: async (file, args, options) => {
      calls.push({ file, args, options })
      if (file === '/usr/bin/ditto') {
        if (dittoBehavior === 'explode') throw Object.assign(new Error('ditto exploded'), { code: 'EIO' })
        if (dittoBehavior === 'copy_then_explode') {
          // 先拷出残缺内容再炸：制造「暂存目录已存在但安装失败」的清理场景。
          mkdirSync(args[2], { recursive: true })
          writeFileSync(join(args[2], 'partial.bin'), 'partial')
          throw Object.assign(new Error('ditto exploded mid-copy'), { code: 'EIO' })
        }
        if (dittoBehavior === 'noop') return { stdout: '', stderr: '' }
        if (dittoBehavior === 'copy_junk') {
          // 拷出非 bundle 内容：暂存存在但校验不过。
          mkdirSync(args[2], { recursive: true })
          writeFileSync(join(args[2], 'junk.bin'), 'junk')
          return { stdout: '', stderr: '' }
        }
        cpSync(args[1], args[2], { recursive: true })
        return { stdout: '', stderr: '' }
      }
      if (file === '/usr/bin/xattr') return { stdout: '', stderr: '' }
      if (file === '/bin/ps') {
        if (psBehavior === 'explode') throw Object.assign(new Error('ps exploded'), { code: 1 })
        return { stdout: psOutput, stderr: '' }
      }
      if (file === '/usr/bin/osascript') {
        osascriptStatements.push(args[1] ?? '')
        if (!privileged) return { stdout: '', stderr: '' }
        if (privileged.kind === 'cancel') {
          throw Object.assign(new Error('user canceled'), {
            stderr: 'execution error: User canceled. (-128)',
            stdout: '',
          })
        }
        if (privileged.kind === 'fail') {
          throw Object.assign(new Error('script error'), {
            stderr: 'execution error: mv failed (2)',
            stdout: '',
          })
        }
        // kind 'succeed'：语句形态已记录；只校验脚本往返转义，不模拟 fs 写入
        // （目标目录此时是只读的，真机提权由 root 完成；脚本本体另有 /bin/sh 真跑用例）。
        const script = extractShellScript(args[1] ?? '')
        expect(script).toContain('set -euo pipefail')
        expect(script).toContain('/usr/bin/ditto --rsrc')
        return { stdout: '', stderr: '' }
      }
      if (file.includes('lsregister')) return { stdout: '', stderr: '' }
      if (file === '/usr/bin/open') {
        if (openBehavior === 'explode') throw Object.assign(new Error('LS error'), { code: 1 })
        return { stdout: '', stderr: '' }
      }
      throw new Error(`unexpected execFile: ${file} ${args.join(' ')}`)
    },
    spawnDetached: (file, args, env) => {
      spawns.push({ file, args, env })
    },
    signalPid: (pid, signal) => {
      signals.push({ pid, signal })
    },
    isPidAlive: () => false,
    sleep: async () => { sleepCount += 1 /* 测试不等真实时间 */ },
    randomToken: () => `t${String(tokenCounter++).padStart(7, '0')}`,
    log: () => { /* 静默 */ },
  }

  return {
    runtime,
    calls,
    spawns,
    signals,
    osascriptStatements,
    get sleepCount() {
      return sleepCount
    },
    setPsOutput: output => { psOutput = output },
    setPsBehavior: behavior => { psBehavior = behavior },
    setDittoBehavior: behavior => { dittoBehavior = behavior },
    setPrivilegedBehavior: behavior => { privileged = behavior },
    setOpenBehavior: behavior => { openBehavior = behavior },
  }
}

/** 从 osascript -e 的整句里还原 `do shell script "<script>"` 的脚本正文。 */
function extractShellScript(statement: string): string {
  const match = /^do shell script "((?:[^"\\]|\\.)*)"(?: with prompt "(?:[^"\\]|\\.)*")? with administrator privileges$/.exec(statement)
  if (!match) throw new Error(`unexpected osascript statement: ${statement}`)
  return match[1].replace(/\\(["\\])/g, '$1')
}

function makeRequest(): InstallRequest {
  return {
    sourceAppPath: join(root, 'DMG', 'Polo AI.app'),
    systemAppsDir: join(root, 'Apps'),
    userAppsDir: join(root, 'UserApps'),
    selfPid: process.pid,
    adminPrompt: 'Polo AI 需要管理员权限才能安装到“应用程序”。',
    baseEnv: { PATH: '/usr/bin:/bin', POLO_AI_INSTANCE: '3', POLO_MAC_ORIGINAL_EXECUTABLE_PATH: '/x' },
    volumeRootToEject: null,
    skipEject: true,
  }
}

/** inspectLaunchContext 的测试入口：真 tmpdir 假 DMG 结构。 */
function inspectTestContext(input: { execPath: string; env: NodeJS.ProcessEnv }) {
  return inspectLaunchContext({
    platform: 'darwin',
    isPackaged: true,
    homeDir: root,
    systemAppsDir: join(root, 'Apps'),
    userAppsDir: join(root, 'UserApps'),
    argv: ['Polo AI'],
    ...input,
  })
}

function handoffCheck(input: {
  execPath: string
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  isPackaged?: boolean
}): boolean {
  return needsStartupHandoff({
    platform: input.platform ?? 'darwin',
    isPackaged: input.isPackaged ?? true,
    homeDir: root,
    systemAppsDir: join(root, 'Apps'),
    userAppsDir: join(root, 'UserApps'),
    argv: ['Polo AI'],
    ...input,
  })
}

// ── classify 全矩阵 ──────────────────────────────────────────────────────────

describe('classify：reasonCode 全矩阵（每码至少一例）', () => {
  it('source_missing ← ENOENT', () => {
    expect(classifyNodeError('preparing', Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe('source_missing')
  })

  it('disk_full ← ENOSPC（errno 与文本双路）', () => {
    expect(classifyNodeError('copying', Object.assign(new Error('x'), { code: 'ENOSPC' }))).toBe('disk_full')
    expect(classifyNodeError('copying', new Error('No space left on device'))).toBe('disk_full')
  })

  it('permission_denied ← EACCES/EPERM/EROFS 与文本', () => {
    for (const code of ['EACCES', 'EPERM', 'EROFS']) {
      expect(classifyNodeError('preparing', Object.assign(new Error('x'), { code }))).toBe('permission_denied')
    }
    expect(classifyNodeError('replacing', new Error('Operation not permitted'))).toBe('permission_denied')
  })

  it('admin_cancelled ← osascript -128 文本（stderr/stdout）', () => {
    expect(isOsascriptUserCancel({ stderr: 'execution error: User canceled. (-128)' })).toBe(true)
    expect(isOsascriptUserCancel({ stdout: 'script error: user cancelled.' })).toBe(true)
    expect(isOsascriptUserCancel({ stderr: 'execution error: mv failed (2)' })).toBe(false)
    expect(classifyInstallError('preparing', Object.assign(new Error('x'), { stderr: '… (-128)' }))).toBe('admin_cancelled')
  })

  it('unknown_error：无码无文本匹配走兜底', () => {
    expect(classifyNodeError('preparing', new Error('mysterious'))).toBe('unknown_error')
  })

  it('DmgInstallError 保留 phase/reasonCode（source_missing 由 preparing 阶段抛出）', async () => {
    const fake = makeFakeRuntime()
    mkdirSync(join(root, 'Apps'), { recursive: true })
    await expect(installBundle(fake.runtime, makeRequest(), () => {})).rejects.toMatchObject({
      phase: 'preparing',
      reasonCode: 'source_missing',
    })
  })

  it('copy_failed / verify_failed / replace_failed / stop_running_failed / launch_failed（installer 层特化）', async () => {
    // copy_failed：ditto 通用失败（unknown errno）在 copying 阶段特化为 copy_failed。
    const copyFail = makeFakeRuntime()
    makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    copyFail.setDittoBehavior('explode')
    try {
      await installBundle(copyFail.runtime, makeRequest(), () => {})
      throw new Error('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(DmgInstallError)
      expect((error as DmgInstallError).reasonCode).toBe('copy_failed')
      expect((error as DmgInstallError).phase).toBe('copying')
    }

    // verify_failed：ditto 假拷贝（无内容）→ 暂存校验不过。
    const verifyFail = makeFakeRuntime()
    makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    verifyFail.setDittoBehavior('noop')
    try {
      await installBundle(verifyFail.runtime, makeRequest(), () => {})
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as DmgInstallError).reasonCode).toBe('verify_failed')
      expect((error as DmgInstallError).phase).toBe('verifying')
    }

    // replace_failed：目标已存在，backup rename 撞上非空目录 → ENOTEMPTY → replace_failed。
    const replaceFail = makeFakeRuntime()
    const src = makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    cpSync(src, join(root, 'Apps', 'Polo AI.app'), { recursive: true }) // 旧目标
    const originalExec = replaceFail.runtime.execFile
    replaceFail.runtime.execFile = async (file, args, options) => {
      const result = await originalExec(file, args, options)
      if (file === '/usr/bin/ditto') {
        // 提前占住 backup 路径（非空目录），让 mv "$TARGET" "$BACKUP" 报 ENOTEMPTY。
        const backupDir = join(root, 'Apps', '.Polo AI.app.polo-backup-t0000000')
        mkdirSync(join(backupDir, 'junk'), { recursive: true })
        writeFileSync(join(backupDir, 'junk', 'f'), 'x')
      }
      return result
    }
    try {
      await installBundle(replaceFail.runtime, makeRequest(), () => {})
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as DmgInstallError).reasonCode).toBe('replace_failed')
      expect((error as DmgInstallError).phase).toBe('replacing')
      // 回滚语义：backup rename 失败即抛，旧目标原地不动。
      expect(existsSync(join(root, 'Apps', 'Polo AI.app'))).toBe(true)
    }

    // stop_running_failed：旧实例 SIGTERM/SIGKILL 都打不死。
    const target = join(root, 'Apps', 'Polo AI.app')
    const stubborn = makeFakeRuntime()
    // ps 命令行是 realpath 形态（macOS tmpdir 在 /private/var 下）；目标侧
    // 由 stopRunningInstances canonicalize（E2E bug①），夹具须用真机 ps 拼写。
    stubborn.setPsOutput(`  4242 ${realpathSync(target)}/Contents/MacOS/Polo AI\n`)
    stubborn.runtime.isPidAlive = () => true
    try {
      await stopRunningInstances(stubborn.runtime, target, process.pid)
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as DmgInstallError).reasonCode).toBe('stop_running_failed')
      expect((error as DmgInstallError).phase).toBe('replacing')
    }

    // launch_failed：open 两连败 + spawn 也抛。
    const launcher = makeFakeRuntime()
    const launchTarget = join(root, 'Launch', 'Polo AI.app')
    mkdirSync(join(launchTarget, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(launchTarget, 'Contents', 'MacOS', 'Polo AI'), '#!/bin/sh\n')
    launcher.setOpenBehavior('explode')
    const throwingLauncher: InstallRuntime = {
      ...launcher.runtime,
      spawnDetached: () => { throw new Error('spawn failed') },
    }
    try {
      await launchInstalledBundle(throwingLauncher, launchTarget, {})
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as DmgInstallError).reasonCode).toBe('launch_failed')
      expect((error as DmgInstallError).phase).toBe('launching')
    }
  })
})

// ── context：路径反推 / Translocation / Volumes / Applications ───────────────

describe('context：bundle 路径反推与解析', () => {
  it('execPath → bundle 反推（主二进制取外层 .app；Helper 进程会被 argv 豁免，不进路径判定）', () => {
    expect(bundlePathFromExecPath('/Volumes/DMG/Polo AI.app/Contents/MacOS/Polo AI')).toBe('/Volumes/DMG/Polo AI.app')
    expect(bundlePathFromExecPath('/Applications/Polo AI.app/Contents/MacOS/Polo AI --flag')).toBe('/Applications/Polo AI.app')
    // Helper 的 execPath 只在自己那层有 /Contents/MacOS/：反推落在 Helper.app。
    // 实际运行里 Helper 带 --type argv，在 needsStartupHandoff 一票否决，走不到这里。
    expect(bundlePathFromExecPath('/Applications/Polo AI.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper'))
      .toBe('/Applications/Polo AI.app/Contents/Frameworks/Helper.app')
    expect(bundlePathFromExecPath('/usr/local/bin/polo')).toBeNull()
    expect(bundlePathFromExecPath('')).toBeNull()
  })

  it('/Volumes/<一级> 解析：恰好一级才算卷根', () => {
    expect(resolveVolumeRoot('/Volumes/My Disk/Polo AI.app/Contents/MacOS/x')).toBe('/Volumes/My Disk')
    expect(resolveVolumeRoot('/Volumes/a/b/Polo AI.app/Contents/MacOS/x')).toBe('/Volumes/a')
    expect(resolveVolumeRoot('/Applications/Polo AI.app/Contents/MacOS/x')).toBeNull()
    expect(resolveVolumeRoot('/Volumes')).toBeNull()
  })

  it('已在 Applications：/Applications 与 ~/Applications 都算，且不吃前缀混淆', () => {
    expect(isInsideApplications('/Applications/Polo AI.app/Contents/MacOS/x', { userAppsDir: '/Users/u/Applications' })).toBe(true)
    expect(isInsideApplications('/Users/u/Applications/Polo AI.app/Contents/MacOS/x', { userAppsDir: '/Users/u/Applications' })).toBe(true)
    expect(isInsideApplications('/ApplicationsFoo/Polo AI.app/Contents/MacOS/x', { userAppsDir: '/Users/u/Applications' })).toBe(false)
    expect(isInsideApplications('/Users/u/Desktop/Polo AI.app/Contents/MacOS/x', { userAppsDir: '/Users/u/Applications' })).toBe(false)
  })

  it('Translocation：有 POLO_MAC_ORIGINAL_EXECUTABLE_PATH 且路径真实存在才用原始路径，否则退回当前（审查 P2-12）', () => {
    const translocatedExec = '/private/var/folders/x/C/AppTranslocation/d/com.apple.installer/Polo AI.app/Contents/MacOS/Polo AI'
    // 原始 bundle 真实存在（tmpdir 造的 DMG 结构）→ 用原始路径。
    const real = makeSourceBundle(join(root, 'DMG'))
    const withEnv = inspectTestContext({
      execPath: translocatedExec,
      env: { [ORIGINAL_EXECUTABLE_ENV]: join(real, 'Contents/MacOS/Polo AI') },
    })
    expect(withEnv.bundlePath).toBe(real)
    expect(withEnv.volumeRoot).toBeNull() // tmpdir 不在 /Volumes

    // env 指向的位置已不存在（卷已弹出等）→ 不信 env，退回影子路径。
    const staleEnv = inspectTestContext({
      execPath: translocatedExec,
      env: { [ORIGINAL_EXECUTABLE_ENV]: '/Volumes/Gone/Polo AI.app/Contents/MacOS/Polo AI' },
    })
    expect(staleEnv.bundlePath).toBe('/private/var/folders/x/C/AppTranslocation/d/com.apple.installer/Polo AI.app')

    const withoutEnv = inspectTestContext({
      execPath: translocatedExec,
      env: {},
    })
    // 退回的是从影子 execPath 反推的 bundle 路径（影子目录里没有标记文件）。
    expect(withoutEnv.bundlePath).toBe('/private/var/folders/x/C/AppTranslocation/d/com.apple.installer/Polo AI.app')
    expect(withoutEnv.translocated).toBe(true)
    expect(withoutEnv.volumeRoot).toBeNull()
  })

  it('isPathReadOnly：可写与 EACCES 都不算只读（仅 EROFS 算，facts §2）', () => {
    const dir = join(root, 'writable')
    mkdirSync(dir)
    expect(isPathReadOnly(dir)).toBe(false)
    chmodSync(dir, 0o555)
    expect(isPathReadOnly(dir)).toBe(false)
    chmodSync(dir, 0o755)
  })
})

describe('context：POO-580 判定矩阵（needsStartupHandoff 六类启动语境）', () => {
  it('① 在 Applications → 正常启动（旁边有标记也不触发）', () => {
    const appsBundle = join(root, 'Apps', 'Polo AI.app')
    mkdirSync(join(appsBundle, 'Contents/MacOS'), { recursive: true })
    writeFileSync(join(appsBundle, 'Contents/Info.plist'), '<plist/>')
    writeFileSync(markerPathForBundle(appsBundle), 'x')
    const execPath = join(appsBundle, 'Contents/MacOS/Polo AI')
    expect(handoffCheck({ execPath, env: {} })).toBe(false)
    const context = inspectTestContext({ execPath, env: {} })
    expect(context.inApplications).toBe(true)
    expect(context.markerPresent).toBe(false)
  })

  it('② 非交互 argv → 正常启动（一票否决，有标记也不触发）', () => {
    const volume = join(root, 'DMG')
    const src = makeSourceBundle(volume)
    writeFileSync(markerPathForBundle(src), 'x')
    const execPath = join(src, 'Contents/MacOS/Polo AI')
    expect(needsStartupHandoff({
      platform: 'darwin',
      isPackaged: true,
      homeDir: root,
      systemAppsDir: join(root, 'Apps'),
      userAppsDir: join(root, 'UserApps'),
      argv: ['Polo AI', '--type=renderer'],
      execPath,
      env: {},
    })).toBe(false)
  })

  it('③ 有标记的 DMG bundle → 静默安装（标记文件在 bundle 旁 = 卷根）', () => {
    const volume = join(root, 'DMG')
    const src = makeSourceBundle(volume)
    writeFileSync(markerPathForBundle(src), 'polo-dmg-auto-install-v1\n')
    const execPath = join(src, 'Contents/MacOS/Polo AI')
    const context = inspectTestContext({ execPath, env: {} })
    expect(context.markerPresent).toBe(true)
    expect(context.inApplications).toBe(false)
    expect(handoffCheck({ execPath, env: {} })).toBe(true)
    expect(existsSync(join(volume, MARKER_FILE_NAME))).toBe(true)
  })

  it('④ translocated（env 找回失败退影子路径）→ 静默安装，不再弹只读确认框', () => {
    const translocatedExec = '/private/var/folders/x/C/AppTranslocation/d/Polo AI.app/Contents/MacOS/Polo AI'
    const context = inspectTestContext({ execPath: translocatedExec, env: {} })
    expect(context.translocated).toBe(true)
    expect(context.markerPresent).toBe(false)
    expect(handoffCheck({ execPath: translocatedExec, env: {} })).toBe(true)
    // env 找回成功的形态（bundlePath 已是真包）同样触发 —— 已在「路径反推与
    // 解析」的 Translocation 用例覆盖找回语义，这里补触发位。
    const real = makeSourceBundle(join(root, 'DMG'))
    expect(handoffCheck({
      execPath: translocatedExec,
      env: { [ORIGINAL_EXECUTABLE_ENV]: join(real, 'Contents/MacOS/Polo AI') },
    })).toBe(true)
  })

  it('⑤ /Volumes 只读无标记的老拖拽式 DMG → 正常启动不弹框不安装', () => {
    // tmpdir 里造不出 EROFS（isPathReadOnly 另有覆盖）；新矩阵不读只读标志，
    // 判定只看「有标记或 translocated」——无标记且非 translocated 一律放行。
    // 用 /Volumes 形态路径还原真实语境（卷不存在 → 无标记、非 translocated）。
    const execPath = '/Volumes/POO580-readonly-dmg-fixture/Polo AI.app/Contents/MacOS/Polo AI'
    expect(handoffCheck({ execPath, env: {} })).toBe(false)
    const context = inspectTestContext({ execPath, env: {} })
    expect(context.volumeRoot).toBe('/Volumes/POO580-readonly-dmg-fixture')
    expect(context.markerPresent).toBe(false)
    expect(context.translocated).toBe(false)
  })

  it('⑥ 普通目录副本无标记 → 正常启动', () => {
    const src = makeSourceBundle(join(root, 'Desktop'))
    const execPath = join(src, 'Contents/MacOS/Polo AI')
    expect(handoffCheck({ execPath, env: {} })).toBe(false)
  })

  it('非 darwin / 非 packaged → false', () => {
    const src = makeSourceBundle(join(root, 'DMG'))
    writeFileSync(markerPathForBundle(src), 'x')
    const execPath = join(src, 'Contents/MacOS/Polo AI')
    expect(handoffCheck({ execPath, env: {}, platform: 'win32' })).toBe(false)
    expect(handoffCheck({ execPath, env: {}, isPackaged: false })).toBe(false)
  })

  // Translocation env 兜底（原始路径必须真实存在，审查 P2-12）已在
  // 「bundle 路径反推与解析」的 Translocation 用例中覆盖。
})

describe('context：卷扫描恢复安装源 recoverOriginalBundleFromVolumes（POO-580）', () => {
  /** tmpdir 造「卷」目录 + 带标记的 bundle，形态与真实 /Volumes 挂载一致。 */
  function makeMarkedVolume(
    volumesDir: string,
    volumeName: string,
    versions?: { shortVersion: string; version: string },
  ): string {
    const volumeRoot = join(volumesDir, volumeName)
    const bundle = join(volumeRoot, 'Polo AI.app')
    mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(bundle, 'Contents', 'Info.plist'), versions ? plistWithVersions(versions.shortVersion, versions.version) : '<plist/>')
    writeFileSync(join(volumeRoot, MARKER_FILE_NAME), 'x')
    return bundle
  }

  /** 造「影子副本」bundle（tmpdir 下，带版本 Info.plist）。 */
  function makeShadowBundle(shortVersion: string, version: string): string {
    const bundle = join(mkdtempSync(join(root, 'shadow-')), 'Polo AI.app')
    mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(bundle, 'Contents', 'Info.plist'), plistWithVersions(shortVersion, version))
    return bundle
  }

  it('命中：bundle 存在且旁有标记 → 返回 bundle 与卷根（真实 fs）', () => {
    const volumesDir = join(root, 'Volumes')
    const bundle = makeMarkedVolume(volumesDir, 'Polo 安装盘')
    expect(recoverOriginalBundleFromVolumes({
      bundleName: 'Polo AI.app',
      volumesDir,
    })).toEqual({ bundlePath: bundle, volumeRoot: join(volumesDir, 'Polo 安装盘') })
  })

  it('bundle 存在但旁无标记 → 跳过；全卷无候选 → null（真实 fs）', () => {
    const volumesDir = join(root, 'Volumes')
    // 有 bundle 无标记的卷。
    const bare = join(volumesDir, 'BareDisk', 'Polo AI.app')
    mkdirSync(bare, { recursive: true })
    // 有标记但 bundle 名不符的卷。
    const other = join(volumesDir, 'OtherDisk')
    mkdirSync(join(other, 'Other.app'), { recursive: true })
    writeFileSync(join(other, MARKER_FILE_NAME), 'x')
    expect(recoverOriginalBundleFromVolumes({ bundleName: 'Polo AI.app', volumesDir })).toBeNull()
    // 再放一个带标记卷 → 命中它。
    const marked = makeMarkedVolume(volumesDir, 'MarkedDisk')
    expect(recoverOriginalBundleFromVolumes({ bundleName: 'Polo AI.app', volumesDir }))
      .toEqual({ bundlePath: marked, volumeRoot: join(volumesDir, 'MarkedDisk') })
  })

  it('/Volumes 枚举失败（readDir 抛）→ null 不抛；目录缺失同理', () => {
    expect(recoverOriginalBundleFromVolumes({
      bundleName: 'Polo AI.app',
      volumesDir: join(root, 'Gone'),
    })).toBeNull()
    expect(recoverOriginalBundleFromVolumes({
      bundleName: 'Polo AI.app',
      volumesDir: '/Volumes',
      readDir: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }) },
    })).toBeNull()
  })

  it('fs 注入：bundle 缺失与标记缺失各自短路，注入序即扫描序', () => {
    const seen: string[] = []
    const result = recoverOriginalBundleFromVolumes({
      bundleName: 'Polo AI.app',
      volumesDir: '/Volumes',
      readDir: () => ['A', 'B'],
      pathExists: path => {
        seen.push(path)
        // 卷 A：bundle 存在但标记不存在；卷 B：bundle 不存在。
        return path === '/Volumes/A/Polo AI.app'
      },
    })
    expect(result).toBeNull()
    expect(seen).toEqual([
      '/Volumes/A/Polo AI.app',
      join('/Volumes/A', MARKER_FILE_NAME),
      '/Volumes/B/Polo AI.app',
    ])
  })

  it('版本比对（审查修复）：两张带标记卷一新一旧 → 只选与影子副本版本一致的那张，枚举序无关', () => {
    const volumesDir = join(root, 'Volumes')
    const oldBundle = makeMarkedVolume(volumesDir, 'OldDisk', { shortVersion: '0.9.0', version: '101' })
    const newBundle = makeMarkedVolume(volumesDir, 'NewDisk', { shortVersion: '1.2.0', version: '200' })
    const shadow = makeShadowBundle('1.2.0', '200')
    const scan = (order: string[]) => recoverOriginalBundleFromVolumes({
      bundleName: 'Polo AI.app',
      volumesDir,
      shadowBundlePath: shadow,
      readDir: () => order,
    })
    // 旧卷排前面也不许被它抢先（防静默降级的原场景）；排后面同样选新卷。
    expect(scan(['OldDisk', 'NewDisk']))
      .toEqual({ bundlePath: newBundle, volumeRoot: join(volumesDir, 'NewDisk') })
    expect(scan(['NewDisk', 'OldDisk']))
      .toEqual({ bundlePath: newBundle, volumeRoot: join(volumesDir, 'NewDisk') })
    // 反向：影子是旧版（陈旧 DMG 还挂着）→ 选旧卷，绝不拿新版顶替。
    const staleShadow = makeShadowBundle('0.9.0', '101')
    expect(recoverOriginalBundleFromVolumes({
      bundleName: 'Polo AI.app',
      volumesDir,
      shadowBundlePath: staleShadow,
      readDir: () => ['NewDisk', 'OldDisk'],
    })).toEqual({ bundlePath: oldBundle, volumeRoot: join(volumesDir, 'OldDisk') })
    // 两键必须同时一致：CFBundleShortVersionString 同、CFBundleVersion 异 → 未命中。
    expect(recoverOriginalBundleFromVolumes({
      bundleName: 'Polo AI.app',
      volumesDir,
      shadowBundlePath: makeShadowBundle('1.2.0', '201'),
      readDir: () => ['OldDisk', 'NewDisk'],
    })).toBeNull()
  })

  it('版本比对：候选版本读不出（缺键/Info.plist 缺失）→ 视为未命中继续扫，全卷读不出 → null', () => {
    const volumesDir = join(root, 'Volumes')
    const keyless = makeMarkedVolume(volumesDir, 'KeylessDisk')
    const versioned = makeMarkedVolume(volumesDir, 'VersionedDisk', { shortVersion: '1.2.0', version: '200' })
    const shadow = makeShadowBundle('1.2.0', '200')
    // 无键卷排前面：跳过它继续扫，命中带版本的一致卷。
    expect(recoverOriginalBundleFromVolumes({
      bundleName: 'Polo AI.app',
      volumesDir,
      shadowBundlePath: shadow,
      readDir: () => ['KeylessDisk', 'VersionedDisk'],
    })).toEqual({ bundlePath: versioned, volumeRoot: join(volumesDir, 'VersionedDisk') })
    // 剩下的候选 Info.plist 整个缺失 → 未命中 → null（落回影子副本）。
    rmSync(join(keyless, 'Contents', 'Info.plist'))
    expect(recoverOriginalBundleFromVolumes({
      bundleName: 'Polo AI.app',
      volumesDir,
      shadowBundlePath: shadow,
      readDir: () => ['KeylessDisk'],
    })).toBeNull()
  })

  it('版本比对：影子副本版本读不出 → 保守拒绝所有候选（宁可落回影子副本也不盲装）', () => {
    const volumesDir = join(root, 'Volumes')
    makeMarkedVolume(volumesDir, 'VersionedDisk', { shortVersion: '1.2.0', version: '200' })
    const unreadableShadow = makeShadowBundle('1.2.0', '200')
    rmSync(join(unreadableShadow, 'Contents', 'Info.plist'))
    expect(recoverOriginalBundleFromVolumes({
      bundleName: 'Polo AI.app',
      volumesDir,
      shadowBundlePath: unreadableShadow,
      readDir: () => ['VersionedDisk'],
    })).toBeNull()
  })

  it('未传 shadowBundlePath（仅单测直调形态）→ 退化为不比对，命中即用（既有行为）', () => {
    const volumesDir = join(root, 'Volumes')
    const bundle = makeMarkedVolume(volumesDir, 'AnyDisk', { shortVersion: '9.9.9', version: '999' })
    expect(recoverOriginalBundleFromVolumes({ bundleName: 'Polo AI.app', volumesDir }))
      .toEqual({ bundlePath: bundle, volumeRoot: join(volumesDir, 'AnyDisk') })
  })
})

describe('context：readBundleVersionPair（审查修复 P1 的版本对读取）', () => {
  it('两键各恰好一次 → 读出 {shortVersion, version}；键值同行压缩形态也认', () => {
    const bundle = join(root, 'App.app')
    mkdirSync(join(bundle, 'Contents'), { recursive: true })
    const plistPath = join(bundle, 'Contents', 'Info.plist')
    writeFileSync(plistPath, plistWithVersions('1.2.0', '200'))
    expect(readBundleVersionPair(bundle)).toEqual({ shortVersion: '1.2.0', version: '200' })
    writeFileSync(
      plistPath,
      '<plist><dict><key>CFBundleShortVersionString</key><string>2.0.0</string>'
        + '<key>CFBundleVersion</key><string>300</string></dict></plist>',
    )
    expect(readBundleVersionPair(bundle)).toEqual({ shortVersion: '2.0.0', version: '300' })
  })

  it('缺任一键 / 键重复出现 / 空值 / 文件缺失 → null（读不出保守处理）', () => {
    const bundle = join(root, 'App.app')
    mkdirSync(join(bundle, 'Contents'), { recursive: true })
    const plistPath = join(bundle, 'Contents', 'Info.plist')
    writeFileSync(plistPath, '<plist><dict><key>CFBundleShortVersionString</key><string>1.0</string></dict></plist>')
    expect(readBundleVersionPair(bundle)).toBeNull() // 缺 CFBundleVersion
    writeFileSync(plistPath, plistWithVersions('1.0', '1') + plistWithVersions('2.0', '2'))
    expect(readBundleVersionPair(bundle)).toBeNull() // 两键各出现两次
    writeFileSync(
      plistPath,
      '<plist><dict><key>CFBundleShortVersionString</key><string></string>'
        + '<key>CFBundleVersion</key><string>1</string></dict></plist>',
    )
    expect(readBundleVersionPair(bundle)).toBeNull() // 空值
    rmSync(plistPath)
    expect(readBundleVersionPair(bundle)).toBeNull() // 文件缺失
  })

  it('readFile 注入：抛错 → null；注入实现生效（单次出现提取）', () => {
    expect(readBundleVersionPair('/any/bundle.app', () => { throw new Error('EIO') })).toBeNull()
    expect(readBundleVersionPair('/any/bundle.app', () => plistWithVersions('3.1.4', '159'))).toEqual({
      shortVersion: '3.1.4',
      version: '159',
    })
  })
})

describe('context：translocated 安装源三级优先 resolveInstallSource（POO-580）', () => {
  const SHADOW_BUNDLE = '/private/var/folders/x/C/AppTranslocation/d/com.apple.installer/Polo AI.app'
  const VOLUME_BUNDLE = '/Volumes/DMG/Polo AI.app'

  /** 构造 ResolvedLaunchContext，只填判定相关的字段。 */
  function makeContext(overrides: Partial<ResolvedLaunchContext>): ResolvedLaunchContext {
    return {
      bundlePath: SHADOW_BUNDLE,
      bundleDir: '/private/var/folders/x/C/AppTranslocation/d/com.apple.installer',
      translocated: true,
      volumeRoot: null,
      inApplications: false,
      markerPresent: false,
      ...overrides,
    }
  }

  it('一级：env 找回真包（bundlePath 已不在 AppTranslocation 下）→ 源=真包、弹卷=其卷根，卷扫描不调用', () => {
    let scanCalls = 0
    const result = resolveInstallSource({
      context: makeContext({ bundlePath: VOLUME_BUNDLE, volumeRoot: '/Volumes/DMG' }),
      volumeScan: () => {
        scanCalls += 1
        throw new Error('一级命中不应触发卷扫描')
      },
    })
    expect(result).toEqual({ sourceAppPath: VOLUME_BUNDLE, volumeRootToEject: '/Volumes/DMG' })
    expect(scanCalls).toBe(0)
  })

  it('二级：仍处影子路径 + 卷扫描命中 → 源=命中 bundle、弹卷=命中卷根；扫描入参是被双击的影子路径', () => {
    const scanned = { bundlePath: '/Volumes/Polo 安装盘/Polo AI.app', volumeRoot: '/Volumes/Polo 安装盘' }
    const receivedShadowPaths: string[] = []
    const result = resolveInstallSource({
      context: makeContext({}),
      volumeScan: shadowBundlePath => {
        receivedShadowPaths.push(shadowBundlePath)
        return scanned
      },
    })
    expect(result).toEqual({ sourceAppPath: scanned.bundlePath, volumeRootToEject: scanned.volumeRoot })
    // 审查修复：resolveInstallSource 负责把 context.bundlePath（影子）传给扫描
    // 侧供版本比对 —— 接线遗漏就等于比对形同虚设，这里钉住契约。
    expect(receivedShadowPaths).toEqual([SHADOW_BUNDLE])
  })

  it('三级：仍处影子路径 + 扫描未命中 → 源=影子副本、弹卷=null（静默跳过不报错）', () => {
    let scanCalls = 0
    const result = resolveInstallSource({
      context: makeContext({}),
      volumeScan: () => {
        scanCalls += 1
        return null
      },
    })
    expect(result).toEqual({ sourceAppPath: SHADOW_BUNDLE, volumeRootToEject: null })
    expect(scanCalls).toBe(1)
  })

  it('非 translocated 语境 → 源=bundlePath、弹卷=context.volumeRoot（既有行为不变）', () => {
    const result = resolveInstallSource({
      context: makeContext({
        translocated: false,
        bundlePath: '/Users/u/Downloads/Polo AI.app',
        volumeRoot: null,
        markerPresent: true,
      }),
      volumeScan: () => null,
    })
    expect(result).toEqual({ sourceAppPath: '/Users/u/Downloads/Polo AI.app', volumeRootToEject: null })
  })

  it('与卷扫描的生产接线形态：volumeScan 注入 recoverOriginalBundleFromVolumes 并传影子路径（真实 fs 端到端）', () => {
    const volumesDir = join(root, 'Volumes')
    const volumeRoot = join(volumesDir, 'Polo 安装盘')
    const bundle = join(volumeRoot, 'Polo AI.app')
    mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(bundle, 'Contents', 'Info.plist'), plistWithVersions('1.2.0', '200'))
    writeFileSync(join(volumeRoot, MARKER_FILE_NAME), 'x')
    // 影子副本本体也落真盘（translocated 判据是路径含 /AppTranslocation/ 子串，
    // tmpdir 里仿真该形态），版本与命中卷一致 —— 端到端两侧都是真实 Info.plist
    // 读取：影子读不出时本接线会保守落回三级，此处影子可读才走二级命中。
    const shadow = join(mkdtempSync(join(root, 'sim-apptranslocation-')), 'AppTranslocation', 'd', 'Polo AI.app')
    mkdirSync(join(shadow, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(shadow, 'Contents', 'Info.plist'), plistWithVersions('1.2.0', '200'))
    const result = resolveInstallSource({
      context: makeContext({ bundlePath: shadow, bundleDir: dirname(shadow) }),
      volumeScan: shadowBundlePath => recoverOriginalBundleFromVolumes({
        bundleName: 'Polo AI.app',
        volumesDir,
        shadowBundlePath,
      }),
    })
    expect(result).toEqual({ sourceAppPath: bundle, volumeRootToEject: volumeRoot })
  })

  it('组合用例（审查缺口）：inspectLaunchContext 一级 env 判据走真检测 → resolveInstallSource 直接用真包，扫描不触发', () => {
    // 真 fs：带标记带版本的「安装卷」目录（tmpdir 形态，非 /Volumes）+ 影子 execPath。
    const volumeRoot = join(root, 'Volumes', 'Polo 安装盘')
    const bundle = join(volumeRoot, 'Polo AI.app')
    mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(bundle, 'Contents', 'Info.plist'), plistWithVersions('1.2.0', '200'))
    writeFileSync(join(volumeRoot, MARKER_FILE_NAME), 'x')

    const context = inspectTestContext({
      execPath: '/private/var/folders/x/C/AppTranslocation/d/com.apple.installer/Polo AI.app/Contents/MacOS/Polo AI',
      env: { [ORIGINAL_EXECUTABLE_ENV]: join(bundle, 'Contents/MacOS/Polo AI') },
    })
    // 一级判据由 inspectLaunchContext 真实检测得出（env 指向的存在真包），
    // 不手搭 context：translocated 仍为真（启动形态），bundlePath 已换到真包。
    expect(context.translocated).toBe(true)
    expect(context.bundlePath).toBe(bundle)
    expect(context.markerPresent).toBe(true)

    let scanCalls = 0
    const result = resolveInstallSource({
      context,
      volumeScan: () => {
        scanCalls += 1
        throw new Error('一级命中不应触发卷扫描')
      },
    })
    expect(result).toEqual({ sourceAppPath: bundle, volumeRootToEject: null })
    expect(scanCalls).toBe(0)
  })
})

// ── argv 豁免集合 ────────────────────────────────────────────────────────────

describe('context：argv 豁免（DMG-A08 的单测层）', () => {
  it('Chromium 辅助进程与查询旗标豁免', () => {
    expect(hasNonInteractiveArgv(['--type=renderer'])).toBe(true)
    expect(hasNonInteractiveArgv(['--type'])).toBe(true)
    expect(hasNonInteractiveArgv(['--version'])).toBe(true)
    expect(hasNonInteractiveArgv(['-v'])).toBe(true)
    expect(hasNonInteractiveArgv(['--help'])).toBe(true)
    expect(hasNonInteractiveArgv(['-h'])).toBe(true)
  })

  it('Polo 自有非交互入口豁免：--polo-cli / --polo-terminal-integration / deeplink', () => {
    expect(hasNonInteractiveArgv(['--polo-cli', 'sessions'])).toBe(true)
    expect(hasNonInteractiveArgv(['--polo-terminal-integration', 'install'])).toBe(true)
    expect(hasNonInteractiveArgv(['poloai://auth-complete?x=1'])).toBe(true)
    expect(hasNonInteractiveArgv(['polo://open?target=1'])).toBe(true)
    expect(hasNonInteractiveArgv(['POLOAI://X=1'])).toBe(true)
    expect(hasNonInteractiveArgv(['poloai1://x'], 'poloai1')).toBe(true)
  })

  it('普通双击 argv 不豁免；--type 前缀不误伤（--typescript ≠ --type）', () => {
    expect(hasNonInteractiveArgv(['/Volumes/DMG/Polo AI.app/Contents/MacOS/Polo AI'])).toBe(false)
    expect(hasNonInteractiveArgv(['--typescript', 'strict'])).toBe(false)
    expect(hasNonInteractiveArgv(['--polo-clio'])).toBe(false)
  })
})

// ── 聚焦候选解析（复审修复 P1 的纯函数） ─────────────────────────────────────

describe('context：聚焦候选解析 resolveInstalledCopyPath（复审修复 P1）', () => {
  it('knownPath 命中 → 直接返回，不再探测目录', () => {
    const known = join(root, 'Elsewhere', 'Polo AI.app')
    const probed: string[] = []
    const result = resolveInstalledCopyPath({
      knownPath: known,
      bundleName: 'Polo AI.app',
      directories: ['/Applications', join(root, 'UserApps')],
      pathExists: path => {
        probed.push(path)
        return true
      },
    })
    expect(result).toBe(known)
    expect(probed).toEqual([known])
  })

  it('knownPath 不存在 → 拼目录回落系统目录（join(dir, name)，而非目录本身）', () => {
    const systemApps = join(root, 'SystemApps')
    const expected = join(systemApps, 'Polo AI.app')
    // 复审发现的回归：探测目录本身（永远存在）会 open -a 整个 Applications
    // 目录而不是 Polo —— 候选必须是 bundle 级完整路径。
    const result = resolveInstalledCopyPath({
      knownPath: join(root, 'gone', 'Polo AI.app'),
      bundleName: 'Polo AI.app',
      directories: [systemApps, join(root, 'UserApps')],
      pathExists: path => path === expected,
    })
    expect(result).toBe(expected)
  })

  it('两目录都无 bundle（真实 existsSync）→ null，调用方静默放弃', () => {
    // 不注入 pathExists：root 目录真实存在，但 join(root, name) 不存在 ——
    // 同时验证默认 existsSync 注入路径与「目录存在 ≠ bundle 存在」。
    const result = resolveInstalledCopyPath({
      knownPath: null,
      bundleName: 'Polo AI.app',
      directories: [root, join(root, 'UserApps')],
    })
    expect(result).toBeNull()
  })

  it('knownPath 无、系统目录无、用户目录有 → 按目录顺序回落到用户目录 bundle（真实 existsSync）', () => {
    // 回落顺序覆盖点：系统目录（第一顺位）没有候选 bundle 时，必须继续探测
    // 用户目录而不是放弃 —— 提权取消降级 ~/Applications 的聚焦走这条路径。
    const userBundle = join(root, 'UserApps', 'Polo AI.app')
    mkdirSync(userBundle, { recursive: true })
    const result = resolveInstalledCopyPath({
      knownPath: null,
      bundleName: 'Polo AI.app',
      directories: [join(root, 'Apps'), join(root, 'UserApps')],
    })
    expect(result).toBe(userBundle)
  })
})

// ── process-lock ─────────────────────────────────────────────────────────────

describe('process-lock：acquire / 活持有者 / 陈旧清理（DMG-A09 的单测层）', () => {
  it('锁路径净化：polo-dmg-install-Polo_AI.lock', () => {
    expect(installLockPathFor('Polo AI', root)).toBe(join(root, 'polo-dmg-install-Polo_AI.lock'))
  })

  it('acquire → 写入 JSON {pid, phase:installing, at}；release → 删除', () => {
    const before = Date.now()
    const result = acquireInstallLock({ lockDir: root, currentPid: 100, isPidAlive: () => true })
    expect(result.status).toBe('acquired')
    if (result.status !== 'acquired') return
    const record = JSON.parse(readFileSync(result.path, 'utf8'))
    expect(record).toMatchObject({ pid: 100, phase: 'installing', installedPath: null })
    expect(record.at).toBeGreaterThanOrEqual(before)
    expect(readLockContents(result.path)).toMatchObject({ pid: 100, phase: 'installing' })
    expect(readLockHolderPid(result.path)).toBe(100)
    result.release()
    expect(existsSync(result.path)).toBe(false)
  })

  it('活持有者 → held 并带回 holderPid 与 phase=installing（快速双击第二实例的去重依据）', () => {
    acquireInstallLock({ lockDir: root, currentPid: 200, isPidAlive: () => true })
    const second = acquireInstallLock({ lockDir: root, currentPid: 300, isPidAlive: () => true })
    expect(second).toMatchObject({
      status: 'held',
      holderPid: 200,
      staleCleaned: false,
      phase: 'installing',
      installedPath: null,
    })
  })

  it('活持有者 phase=handed_off → held 带回 phase 与 installedPath（编排层据此聚焦而非安静退出）', () => {
    const lockPath = installLockPathFor('Polo AI', root)
    writeFileSync(lockPath, JSON.stringify({
      pid: 200,
      phase: 'handed_off',
      installedPath: '/Applications/Polo AI.app',
      at: Date.now(),
    }))
    const second = acquireInstallLock({ lockDir: root, currentPid: 300, isPidAlive: () => true })
    expect(second).toMatchObject({
      status: 'held',
      holderPid: 200,
      phase: 'handed_off',
      installedPath: '/Applications/Polo AI.app',
      staleCleaned: false,
    })
    // 锁原样保留。
    expect(readLockContents(lockPath)).toMatchObject({ pid: 200, phase: 'handed_off' })
  })

  it('陈旧锁（持有 pid 已死，旧版纯 pid 文本兼容）→ 认领重抢成功', () => {
    const lockPath = installLockPathFor('Polo AI', root)
    writeFileSync(lockPath, '42421')
    const result = acquireInstallLock({
      lockDir: root,
      currentPid: 400,
      isPidAlive: pid => pid !== 42421,
    })
    expect(result.status).toBe('acquired')
    expect(readLockHolderPid(lockPath)).toBe(400)
  })

  it('陈旧锁（JSON，phase=installing，持有 pid 已死）→ 认领重抢（重装而非聚焦）', () => {
    const lockPath = installLockPathFor('Polo AI', root)
    writeFileSync(lockPath, JSON.stringify({ pid: 42421, phase: 'installing', installedPath: null, at: Date.now() }))
    const result = acquireInstallLock({
      lockDir: root,
      currentPid: 400,
      isPidAlive: () => false,
      now: () => Date.now(),
    })
    expect(result.status).toBe('acquired')
    expect(readLockContents(lockPath)).toMatchObject({ pid: 400, phase: 'installing' })
    // 认领快照无残留。
    expect(readdirSync(root).filter(name => name.includes('.claim-'))).toEqual([])
  })

  it('陈旧锁 phase=handed_off 且 installedPath 仍在且未过冷却窗 → recent_handoff（不清锁、不重装）', () => {
    const fixedNow = 1_000_000_000_000
    const installed = join(root, 'Apps', 'Polo AI.app')
    mkdirSync(installed, { recursive: true })
    const lockPath = installLockPathFor('Polo AI', root)
    writeFileSync(lockPath, JSON.stringify({
      pid: 42421,
      phase: 'handed_off',
      installedPath: installed,
      at: fixedNow - 5_000, // 冷却窗（30s）内
    }))
    const result = acquireInstallLock({
      lockDir: root,
      currentPid: 400,
      isPidAlive: () => false,
      now: () => fixedNow,
    })
    expect(result).toMatchObject({ status: 'recent_handoff', holderPid: 42421, installedPath: installed })
    // 锁未被清、未被改写：后来者仍能读到同一裁决。
    expect(readLockContents(lockPath)).toMatchObject({ pid: 42421, phase: 'handed_off', at: fixedNow - 5_000 })
  })

  it('陈旧锁 phase=handed_off 但超过冷却窗 → 认领重装', () => {
    const fixedNow = 1_000_000_000_000
    const installed = join(root, 'Apps', 'Polo AI.app')
    mkdirSync(installed, { recursive: true })
    const lockPath = installLockPathFor('Polo AI', root)
    writeFileSync(lockPath, JSON.stringify({
      pid: 42421,
      phase: 'handed_off',
      installedPath: installed,
      at: fixedNow - HANDOFF_FOCUS_COOLDOWN_MS - 1,
    }))
    const result = acquireInstallLock({
      lockDir: root,
      currentPid: 400,
      isPidAlive: () => false,
      now: () => fixedNow,
    })
    expect(result.status).toBe('acquired')
    expect(readLockContents(lockPath)).toMatchObject({ pid: 400, phase: 'installing' })
  })

  it('陈旧锁 phase=handed_off 冷却窗内但已装路径消失 → 认领重装', () => {
    const fixedNow = 1_000_000_000_000
    const lockPath = installLockPathFor('Polo AI', root)
    writeFileSync(lockPath, JSON.stringify({
      pid: 42421,
      phase: 'handed_off',
      installedPath: join(root, 'Apps', 'gone', 'Polo AI.app'), // 不存在
      at: fixedNow - 1_000,
    }))
    const result = acquireInstallLock({
      lockDir: root,
      currentPid: 400,
      isPidAlive: () => false,
      now: () => fixedNow,
    })
    expect(result.status).toBe('acquired')
    expect(readLockContents(lockPath)).toMatchObject({ pid: 400 })
  })

  it('损坏锁（pid 不可解析）mtime 年轻 → held 只退出（绝不永久静默）', () => {
    const lockPath = installLockPathFor('Polo AI', root)
    writeFileSync(lockPath, 'not-a-pid{{')
    const result = acquireInstallLock({
      lockDir: root,
      currentPid: 400,
      isPidAlive: () => false,
      now: () => Date.now(),
    })
    expect(result).toMatchObject({ status: 'held', holderPid: null, phase: null, staleCleaned: false })
    expect(existsSync(lockPath)).toBe(true)
  })

  it(`损坏锁 mtime 超过 ${CORRUPT_LOCK_STALE_AFTER_MS}ms → 认领重抢`, () => {
    const lockPath = installLockPathFor('Polo AI', root)
    writeFileSync(lockPath, '')
    const old = new Date(Date.now() - CORRUPT_LOCK_STALE_AFTER_MS - 1_000)
    utimesSync(lockPath, old, old)
    const result = acquireInstallLock({
      lockDir: root,
      currentPid: 400,
      isPidAlive: () => false,
      now: () => Date.now(),
    })
    expect(result.status).toBe('acquired')
    expect(readLockContents(lockPath)).toMatchObject({ pid: 400, phase: 'installing' })
  })

  it('claimStaleInstallLock：陈旧锁认领成功后锁名消失；对手已抢走后重复认领 → false 不抛（串行交错模拟）', () => {
    const lockPath = installLockPathFor('Polo AI', root)
    writeFileSync(lockPath, JSON.stringify({ pid: 42421, phase: 'installing', installedPath: null, at: 1 }))
    const judged = readFileSync(lockPath, 'utf8')
    expect(claimStaleInstallLock(lockPath, judged)).toBe(true)
    expect(existsSync(lockPath)).toBe(false)
    expect(readdirSync(root).filter(name => name.includes('.claim'))).toEqual([])
    // 串行交错：模拟「另一方已把锁名 rename 走」之后本方迟到认领 —— 互斥量
    // 下的内容复核发现锁名与判定不一致（已消失），不动锁名返回 false，绝不抛。
    expect(claimStaleInstallLock(lockPath, judged)).toBe(false)
    expect(existsSync(lockPath)).toBe(false)
  })

  it('claimStaleInstallLock：判定后内容已被继任者重写 → 互斥量下复核不一致，不动锁名放弃（串行交错模拟）', () => {
    const lockPath = installLockPathFor('Polo AI', root)
    // 实例 B 判定陈旧时读到的原文。
    const judgedRaw = JSON.stringify({ pid: 42421, phase: 'installing', installedPath: null, at: 1 })
    // 实例 A 先一步认领并写了自己的新锁。
    const freshRaw = JSON.stringify({ pid: 999, phase: 'installing', installedPath: null, at: 2 })
    writeFileSync(lockPath, freshRaw)
    // B 拿着旧的 judgedRaw 来认领：mkdir 互斥量成功，但锁名内容复核发现与
    // 判定不一致（名下已是 A 的新锁）→ 不动锁名直接放弃，新锁原样保留
    // （点验收口前的实现会把新锁 rename 进快照再「放回」，窗口里可能毁锁）。
    expect(claimStaleInstallLock(lockPath, judgedRaw)).toBe(false)
    expect(readFileSync(lockPath, 'utf8')).toBe(freshRaw)
    expect(readLockContents(lockPath)).toMatchObject({ pid: 999 })
    // 快照与互斥量无残留。
    expect(readdirSync(root).filter(name => name.includes('.claim'))).toEqual([])
  })

  it('claimStaleInstallLock：判定后锁名已被并发对手 rename 走 → 本方 false 不抛异常（串行交错模拟）', () => {
    const lockPath = installLockPathFor('Polo AI', root)
    // 模拟对手认领已完成的结果：锁名已被 rename 走（此轮不写锁文件）。
    expect(() => claimStaleInstallLock(lockPath, JSON.stringify({ pid: 42421, phase: 'installing', installedPath: null, at: 1 }))).not.toThrow()
    expect(claimStaleInstallLock(lockPath, JSON.stringify({ pid: 42421, phase: 'installing', installedPath: null, at: 1 }))).toBe(false)
    expect(existsSync(lockPath)).toBe(false)
    expect(readdirSync(root).filter(name => name.includes('.claim'))).toEqual([])
  })

  it('claimStaleInstallLock：认领互斥量被他人新鲜持有 → false 不动锁名，别人的互斥量原样保留', () => {
    const lockPath = installLockPathFor('Polo AI', root)
    const mutex = `${lockPath}.claiming`
    const freshRaw = JSON.stringify({ pid: 999, phase: 'installing', installedPath: null, at: 1 })
    writeFileSync(lockPath, freshRaw)
    mkdirSync(mutex) // 模拟另一实例正在认领（mtime 年轻）
    const judgedRaw = JSON.stringify({ pid: 42421, phase: 'installing', installedPath: null, at: 0 })
    expect(claimStaleInstallLock(lockPath, judgedRaw)).toBe(false)
    // 锁未被触碰；别人的新鲜互斥量不能删（删了互斥就失效，等于没修竞态）。
    expect(readFileSync(lockPath, 'utf8')).toBe(freshRaw)
    expect(existsSync(mutex)).toBe(true)
  })

  it(`claimStaleInstallLock：互斥量 mtime 超过 ${CLAIM_MUTEX_STALE_AFTER_MS}ms 视为崩溃遗留 → 清掉重抢成功且无残留`, () => {
    const lockPath = installLockPathFor('Polo AI', root)
    const mutex = `${lockPath}.claiming`
    mkdirSync(mutex)
    const stale = new Date(Date.now() - CLAIM_MUTEX_STALE_AFTER_MS - 1_000)
    utimesSync(mutex, stale, stale)
    writeFileSync(lockPath, JSON.stringify({ pid: 42421, phase: 'installing', installedPath: null, at: 1 }))
    const judgedRaw = readFileSync(lockPath, 'utf8')
    // 崩溃遗留的互斥量若不清理，后续所有实例都会在这里认领失败、永久静默
    // 退出 —— 陈旧清理是修法的必备半边。
    expect(claimStaleInstallLock(lockPath, judgedRaw)).toBe(true)
    expect(existsSync(lockPath)).toBe(false) // 陈旧锁已被 rename 走（认领成立）
    expect(readdirSync(root).filter(name => name.includes('.claim'))).toEqual([])
  })

  it('acquireInstallLock 串行交错：对手完整认领并写新锁后，迟到方 → held 不产生双 acquired', () => {
    const lockPath = installLockPathFor('Polo AI', root)
    // A 时刻：写锁后死亡，锁残留（phase=installing，陈旧）。
    writeFileSync(lockPath, JSON.stringify({ pid: 42421, phase: 'installing', installedPath: null, at: 1 }))
    // B 时刻：判陈旧 → 原子认领 → 写自己的新锁（pid 300，存活）。
    const judgedRaw = readFileSync(lockPath, 'utf8')
    expect(claimStaleInstallLock(lockPath, judgedRaw)).toBe(true)
    writeFileSync(lockPath, JSON.stringify({ pid: 300, phase: 'installing', installedPath: null, at: 2 }))
    // A 的迟到 acquire（旧实现的 ENOENT 会穿出被吞成无锁并发 = 双 acquired；
    // rename 后只可能一方拿到）：读到 B 的活锁 → held。
    const lateA = acquireInstallLock({ lockDir: root, currentPid: 42421, isPidAlive: pid => pid === 300 })
    expect(lateA.status).toBe('held')
    if (lateA.status === 'held') {
      expect(lateA.holderPid).toBe(300)
      expect(lateA.staleCleaned).toBe(false)
    }
    expect(readLockContents(lockPath)).toMatchObject({ pid: 300 })
  })

  it('markHandedOff → 锁转 handed_off 并记录 installedPath；冷却窗内后来者聚焦不重装', () => {
    const fixedNow = 1_000_000_000_000
    const installed = join(root, 'Apps', 'Polo AI.app')
    const first = acquireInstallLock({
      lockDir: root,
      currentPid: 100,
      isPidAlive: () => true,
      now: () => fixedNow,
    })
    if (first.status !== 'acquired') throw new Error('expected acquired')
    first.markHandedOff(installed)
    expect(readLockContents(first.path)).toMatchObject({
      pid: 100,
      phase: 'handed_off',
      installedPath: installed,
    })
    // 路径尚不存在 → 不进 recent_handoff，直接认领重装（目标消失裁决）。
    const second = acquireInstallLock({
      lockDir: root,
      currentPid: 200,
      isPidAlive: () => false,
      now: () => fixedNow + 1_000,
    })
    expect(second.status).toBe('acquired')
  })

  it('release 只删自己的锁（内容已是别人 pid 时不删）', () => {
    const result = acquireInstallLock({ lockDir: root, currentPid: 500, isPidAlive: () => true })
    if (result.status !== 'acquired') throw new Error('expected acquired')
    writeFileSync(result.path, '501')
    result.release()
    expect(existsSync(result.path)).toBe(true)
    expect(readLockHolderPid(result.path)).toBe(501)
  })
})

// ── 停旧 PID 解析（ps 输出样本） ─────────────────────────────────────────────

describe('stopRunningInstances：ps 解析与信号链（DMG-A04 的单测层）', () => {
  const TARGET = '/Applications/Polo AI.app'

  it('parseRunningPids：精确前缀匹配目标 bundle、排除自身、放过别家与卷路径与同前缀兄弟目录', () => {
    const psOutput = [
      `  123 ${TARGET}/Contents/MacOS/Polo AI`,
      `  124 ${TARGET}/Contents/MacOS/Polo AI --type=gpu-process`,
      `  130 ${TARGET}/Contents/Frameworks/Helper.app/Contents/MacOS/Helper (Renderer)`,
      '  200 /Volumes/DMG/Polo AI.app/Contents/MacOS/Polo AI',
      '  210 /Applications/PoloNot.app/Contents/MacOS/PoloNot',
      '  220 /bin/zsh -l',
      `${process.pid} ${TARGET}/Contents/MacOS/Polo AI`,
      // 前缀碰撞（审查 P2-5）：共享文本前缀的兄弟 bundle 绝不能误杀。
      `  240 ${TARGET} copy.app/Contents/MacOS/Polo AI`,
      `  250 ${TARGET}.backup/Contents/MacOS/Polo AI`,
      '',
    ].join('\n')
    expect(parseRunningPids(psOutput, TARGET, process.pid)).toEqual([123, 124, 130])
    // 命令行恰好等于目标路径本身也算（防御形态）。
    expect(parseRunningPids(`  300 ${TARGET}\n`, TARGET, process.pid)).toEqual([300])
  })

  it('canonicalizeExistingPath：软链路径归一成 realpath；不存在/坏链退 path.resolve（E2E bug① 纯辅助）', () => {
    const realDir = join(root, 'real')
    const appDir = join(realDir, 'Polo AI.app')
    mkdirSync(join(appDir, 'Contents', 'MacOS'), { recursive: true })
    const link = join(root, 'apps-link')
    symlinkSync(realDir, link)
    // macOS 的 tmpdir 本身在软链下（/var/folders → /private/var/folders），
    // 规范形以 realpathSync 为准 —— 与真实 ps 命令行的形态一致。
    const canonical = realpathSync(appDir)
    expect(canonicalizeExistingPath(join(link, 'Polo AI.app'))).toBe(canonical)
    // 已是规范形 → 原样返回。
    expect(canonicalizeExistingPath(canonical)).toBe(canonical)
    // 不存在 → 退词法归一（不抛）。
    const missing = join(root, 'absent', 'X.app')
    expect(canonicalizeExistingPath(missing)).toBe(resolve(missing))
    // 坏链（指向不存在的目标）→ 同样退 resolve。
    const broken = join(root, 'broken-link')
    symlinkSync(join(root, 'nowhere'), broken)
    expect(canonicalizeExistingPath(broken)).toBe(resolve(broken))
  })

  it('parseRunningPids + 软链目标：裸拼写失配、canonicalize 后才匹配（E2E bug① 形态复现，/tmp→/private/tmp 同型）', () => {
    const realDir = join(root, 'real')
    mkdirSync(join(realDir, 'Polo AI.app', 'Contents', 'MacOS'), { recursive: true })
    const link = join(root, 'apps-link')
    symlinkSync(realDir, link)
    // ps 命令行是 realpath 形态（macOS 上 /tmp、/var 拼写在 ps 里是
    // /private/tmp、/private/var 形态；Finder/open 启动的进程命令行本就如此）。
    const psOutput = `  4242 ${realpathSync(join(realDir, 'Polo AI.app'))}/Contents/MacOS/Polo AI\n`
    const linkTarget = join(link, 'Polo AI.app')
    // 原始 bug：软链拼写做前缀 → 永远匹配不到 realpath 形态的进程命令行。
    expect(parseRunningPids(psOutput, linkTarget, process.pid)).toEqual([])
    // 修复：目标侧先 realpath 归一 → 匹配到 pid。
    expect(parseRunningPids(psOutput, canonicalizeExistingPath(linkTarget), process.pid)).toEqual([4242])
  })

  it('ps 执行失败 → fail-closed 抛 stop_running_failed 中止替换（审查 P2-6）', async () => {
    const fake = makeFakeRuntime()
    const target = join(root, 'Apps', 'Polo AI.app')
    mkdirSync(join(target, 'Contents', 'MacOS'), { recursive: true })
    fake.setPsBehavior('explode')
    try {
      await stopRunningInstances(fake.runtime, target, process.pid)
      throw new Error('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(DmgInstallError)
      expect((error as DmgInstallError).phase).toBe('replacing')
      expect((error as DmgInstallError).reasonCode).toBe('stop_running_failed')
    }
  })

  // POO-628 用例级平台守卫（CNB r3 实录，替代整文件清单条目）：SIGTERM 三条
  // 用 TARGET='/Applications/Polo AI.app' 真实机路径，stopRunningInstances 对
  // 其做真实 fs 存在性短路（installer.ts:206）——目标不存在（linux 容器／未装
  // 本体的 darwin）时语义不可构造，按目标存在性跳过而非按平台。
  const realMachineTargetExists = existsSync('/Applications/Polo AI.app')
  it.skipIf(!realMachineTargetExists)(`SIGTERM 宽限轮询 = ${SIGTERM_POLL_ROUNDS} 轮（40×200ms = 8s，审查 P1-3）：第 40 轮才退出则不升级 SIGKILL`, async () => {
    const fake = makeFakeRuntime()
    fake.setPsOutput(`  123 ${TARGET}/Contents/MacOS/Polo AI\n`)
    let polls = 0
    // 前 39 轮探活为真，第 40 轮（polls=40）为假：恰好卡在宽限窗边缘。
    fake.runtime.isPidAlive = () => polls < SIGTERM_POLL_ROUNDS
    const originalSleep = fake.runtime.sleep
    fake.runtime.sleep = async ms => {
      polls += 1
      await originalSleep(ms)
    }
    await stopRunningInstances(fake.runtime, TARGET, process.pid)
    expect(fake.signals.map(s => s.signal)).toEqual(['SIGTERM'])
    // 40 轮各睡一次（200ms），一轮不少 —— 宽限窗确实被拉长到 8s。
    expect(fake.sleepCount).toBe(SIGTERM_POLL_ROUNDS)
    expect(SIGTERM_POLL_ROUNDS).toBe(40)
  })

  it.skipIf(!realMachineTargetExists)('SIGTERM 后退出 → 不升级 SIGKILL', async () => {
    const fake = makeFakeRuntime()
    fake.setPsOutput(`  123 ${TARGET}/Contents/MacOS/Polo AI\n`)
    let killed = false
    fake.runtime.isPidAlive = () => !killed
    fake.runtime.signalPid = (pid, signal) => {
      fake.signals.push({ pid, signal })
      if (signal === 'SIGTERM') killed = true
    }
    await stopRunningInstances(fake.runtime, TARGET, process.pid)
    expect(fake.signals).toEqual([{ pid: 123, signal: 'SIGTERM' }])
  })

  it.skipIf(!realMachineTargetExists)('SIGTERM 打不死 → 升级 SIGKILL', async () => {
    const fake = makeFakeRuntime()
    fake.setPsOutput(`  123 ${TARGET}/Contents/MacOS/Polo AI\n`)
    let sigkilled = false
    fake.runtime.isPidAlive = () => !sigkilled
    fake.runtime.signalPid = (pid, signal) => {
      fake.signals.push({ pid, signal })
      if (signal === 'SIGKILL') sigkilled = true
    }
    await stopRunningInstances(fake.runtime, TARGET, process.pid)
    expect(fake.signals.map(s => s.signal)).toEqual(['SIGTERM', 'SIGKILL'])
  })

  it('目标不存在 → 不跑 ps、不发信号', async () => {
    const fake = makeFakeRuntime()
    await stopRunningInstances(fake.runtime, join(root, 'Apps', 'absent.app'), process.pid)
    expect(fake.calls).toEqual([])
    expect(fake.signals).toEqual([])
  })

  it('stopRunningInstances：目标在软链目录下 → 归一后仍能定位旧实例（E2E bug① 回归）', async () => {
    const realDir = join(root, 'real')
    mkdirSync(join(realDir, 'Polo AI.app', 'Contents', 'MacOS'), { recursive: true })
    const link = join(root, 'apps-link')
    symlinkSync(realDir, link)
    const canonicalTarget = realpathSync(join(realDir, 'Polo AI.app'))
    // ps 命令行是 realpath 形态；目标传软链拼写（生产形态：open/Finder 启动
    // 的进程命令行本就是 realpath，而 /tmp 类目录传入的是软链拼写）。
    const fake = makeFakeRuntime()
    fake.setPsOutput(`  777 ${canonicalTarget}/Contents/MacOS/Polo AI\n`)
    await stopRunningInstances(fake.runtime, join(link, 'Polo AI.app'), process.pid)
    expect(fake.signals).toEqual([{ pid: 777, signal: 'SIGTERM' }])
    // 规范形目标（无软链拼写）行为不变。
    const direct = makeFakeRuntime()
    direct.setPsOutput(`  778 ${canonicalTarget}/Contents/MacOS/Polo AI\n`)
    await stopRunningInstances(direct.runtime, canonicalTarget, process.pid)
    expect(direct.signals).toEqual([{ pid: 778, signal: 'SIGTERM' }])
  })
})

// ── 转义与提权命令 ───────────────────────────────────────────────────────────

describe('privileged：POSIX / AppleScript 转义与命令拼装', () => {
  it('POSIX 单引号转义', () => {
    expect(posixShellQuoted('Polo AI')).toBe(`'Polo AI'`)
    expect(posixShellQuoted(`it's`)).toBe(`'it'\\''s'`)
    expect(posixShellQuoted(`a'b'c`)).toBe(`'a'\\''b'\\''c'`)
    expect(posixShellQuoted('')).toBe(`''`)
  })

  it('AppleScript 字符串转义（反斜杠 + 双引号）', () => {
    expect(appleScriptStringLiteral(`say "hi" \\ done`)).toBe(`"say \\"hi\\" \\\\ done"`)
    expect(appleScriptStringLiteral('plain')).toBe('"plain"')
  })

  it('osascript 命令：-e + do shell script + 可选 prompt + administrator privileges', () => {
    const command = buildOsascriptCommand('echo hi', { prompt: '授权提示' })
    expect(command.file).toBe('/usr/bin/osascript')
    expect(command.args[0]).toBe('-e')
    expect(command.args[1]).toBe(`do shell script "echo hi" with prompt "授权提示" with administrator privileges`)
    const noPrompt = buildOsascriptCommand('echo hi')
    expect(noPrompt.args[1]).toBe(`do shell script "echo hi" with administrator privileges`)
  })

  it('提权脚本：ditto/xattr/校验/backup swap 全在，路径单引号包裹', () => {
    const script = buildPrivilegedInstallScript({
      sourceAppPath: `/Volumes/Polo's Disk/Polo AI.app`,
      stagingDir: '/Applications/.Polo AI.app.polo-install-abcd1234',
      targetAppPath: '/Applications/Polo AI.app',
      backupPath: '/Applications/.Polo AI.app.polo-backup-abcd1234',
    })
    expect(script).toContain('set -euo pipefail')
    // 复审修复：EXIT trap 兜底清理暂存（root 退出不留 root 属主暂存目录），
    // 成功路径末尾解除。
    expect(script).toContain(`trap 'rm -rf "$STAGE"' EXIT`)
    expect(script).toContain('trap - EXIT')
    expect(script).toContain('/usr/bin/ditto --rsrc')
    expect(script).toContain('/usr/bin/xattr -dr com.apple.quarantine "$STAGE"')
    expect(script).toContain('test -f "$STAGE/Contents/Info.plist"')
    expect(script).toContain('test -n "$(ls -A "$STAGE/Contents/MacOS")"')
    expect(script).toContain('mv "$TARGET" "$BACKUP"')
    expect(script).toContain('mv "$BACKUP" "$TARGET"')
    expect(script).toContain(`/Volumes/Polo'\\''s Disk/Polo AI.app`)
  })

  it.skipIf(process.platform !== 'darwin')('提权脚本本体在 /bin/sh 下真实执行成功（暂存→校验→swap→清理）', async () => {
    const volume = join(root, 'DMG')
    const src = makeSourceBundle(volume)
    const system = join(root, 'Apps')
    mkdirSync(system)
    // 旧目标已存在：走 backup swap 分支。
    cpSync(src, join(system, 'Polo AI.app'), { recursive: true })
    const staging = join(system, '.Polo AI.app.polo-install-abcd1234')
    const backup = join(system, '.Polo AI.app.polo-backup-abcd1234')
    const script = buildPrivilegedInstallScript({ sourceAppPath: src, stagingDir: staging, targetAppPath: join(system, 'Polo AI.app'), backupPath: backup })

    await new Promise<void>((resolve, reject) => {
      execFileCallback('/bin/sh', ['-c', script], { timeout: 30000 }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr: String(stderr) }))
        else resolve()
      })
    })

    expect(existsSync(join(system, 'Polo AI.app', 'Contents', 'MacOS', 'Polo AI'))).toBe(true)
    // backup 已删、暂存已换名成目标。
    expect(existsSync(backup)).toBe(false)
    expect(existsSync(staging)).toBe(false)
    expect(readdirSync(system).filter(name => name.startsWith('.Polo AI.app.polo-'))).toEqual([])
  })

  it.skipIf(process.platform !== 'darwin')('提权脚本失败路径：校验不过 → 非 0 退出且 EXIT trap 清掉暂存（复审修复）', async () => {
    const volume = join(root, 'DMG')
    const src = makeSourceBundle(volume)
    // 拷贝能完成但校验必失败：ditto 之后 test -f Info.plist 不过 → set -e
    // 非 0 退出 → EXIT trap 兜底清暂存（root 场景下的真实覆盖点）。
    rmSync(join(src, 'Contents', 'Info.plist'))
    const system = join(root, 'Apps')
    mkdirSync(system)
    const staging = join(system, '.Polo AI.app.polo-install-badfeed1')
    const script = buildPrivilegedInstallScript({
      sourceAppPath: src,
      stagingDir: staging,
      targetAppPath: join(system, 'Polo AI.app'),
      backupPath: join(system, '.Polo AI.app.polo-backup-badfeed1'),
    })
    const code = await new Promise<number>((resolve) => {
      execFileCallback('/bin/sh', ['-c', script], { timeout: 30000 }, (error) => {
        resolve((error as { code?: number } | null)?.code ?? 0)
      })
    })
    expect(code).not.toBe(0)
    expect(existsSync(staging)).toBe(false)
    expect(readdirSync(system).filter(name => name.startsWith('.Polo AI.app.polo-'))).toEqual([])
  })
})

// ── locale ───────────────────────────────────────────────────────────────────

describe('locale：zh/en 键集合一致与全 reasonCode 文案', () => {
  it('zh 与 en 的键集合完全一致', () => {
    expect(Object.keys(installCopyFor('zh')).sort()).toEqual(Object.keys(installCopyFor('en')).sort())
  })

  it('resolveLocale：zh 开头选 zh（含系统偏好语言形态 zh-Hans-CN），其余 en', () => {
    expect(resolveLocale('zh-CN')).toBe('zh')
    expect(resolveLocale('zh_TW')).toBe('zh')
    expect(resolveLocale('zh-Hans-CN')).toBe('zh')
    expect(resolveLocale('zh-Hant-TW')).toBe('zh')
    expect(resolveLocale('en-US')).toBe('en')
    expect(resolveLocale('fr')).toBe('en')
    expect(resolveLocale(undefined)).toBe('en')
  })

  it('POO-580：失败框中文按钮「先这样用」/en「Keep Using」；只读兜底框键已移除', () => {
    for (const locale of ['zh', 'en'] as const) {
      const copy = installCopyFor(locale)
      expect('readonlyTitle' in copy).toBe(false)
      expect('readonlyDetail' in copy).toBe(false)
      expect('buttonMove' in copy).toBe(false)
      expect('buttonContinue' in copy).toBe(false)
    }
    expect(installCopyFor('zh').buttonStillOpen).toBe('先这样用')
    expect(installCopyFor('en').buttonStillOpen).toBe('Keep Using')
  })

  it('全部十个 reasonCode 都有非空原因文案；launch_failed 用装好专属提示', () => {
    const codes = [
      'source_missing', 'disk_full', 'permission_denied', 'admin_cancelled',
      'copy_failed', 'verify_failed', 'stop_running_failed', 'replace_failed',
      'launch_failed', 'unknown_error',
    ] as const
    for (const locale of ['zh', 'en'] as const) {
      const copy = installCopyFor(locale)
      for (const code of codes) {
        expect(reasonLine(copy, code).length).toBeGreaterThan(0)
      }
      expect(reasonLine(copy, 'nope')).toBe(reasonLine(copy, 'unknown_error'))
      expect(failureHint(copy, 'launch_failed')).toBe(copy.failureHintInstalled)
      expect(failureHint(copy, 'copy_failed')).toBe(copy.failureHint)
    }
  })

  it('四阶段副标题齐备（replacing 归 copying）', () => {
    const copy = installCopyFor('zh')
    expect(stageLabel(copy, 'preparing')).toBe(copy.phasePreparing)
    expect(stageLabel(copy, 'copying')).toBe(copy.phaseCopying)
    expect(stageLabel(copy, 'verifying')).toBe(copy.phaseVerifying)
    expect(stageLabel(copy, 'launching')).toBe(copy.phaseLaunching)
  })
})

// ── 失败对话框（POO-580：只读确认框已移除，失败框是唯一弹窗） ────────────────

describe('dialogs：失败框按钮与降级（POO-580）', () => {
  /** 捕获 showMessageBox 选项的 fake（dialogs.ts 只 type-import electron，可直测）。 */
  function capturingMessageBox(
    respond: (buttons: readonly string[]) => number,
    capture: Array<{ buttons: readonly string[]; defaultId?: number; cancelId?: number }>,
  ) {
    // MessageBoxOptions 的 buttons 可选（string[] | undefined），fake 侧放宽并归一。
    return async (options: { buttons?: readonly string[]; defaultId?: number; cancelId?: number }) => {
      const buttons = options.buttons ?? []
      capture.push({ buttons, defaultId: options.defaultId, cancelId: options.cancelId })
      return { response: respond(buttons) }
    }
  }

  it('中文失败框按钮 [先这样用（默认）/ 退出]；选默认 → still_open', async () => {
    const capture: Array<{ buttons: readonly string[]; defaultId?: number; cancelId?: number }> = []
    const choice = await showInstallFailureDialog({
      showMessageBox: capturingMessageBox(() => 0, capture),
      locale: 'zh',
      reasonCode: 'copy_failed',
    })
    expect(choice).toBe('still_open')
    expect(capture).toHaveLength(1)
    expect(capture[0].buttons[0]).toBe('先这样用')
    expect(capture[0].buttons[1]).toBe('退出')
    expect(capture[0].defaultId).toBe(0)
    expect(capture[0].cancelId).toBe(1)
  })

  it('en 失败框按钮 [Keep Using / Quit]；选退出 → quit；对话框异常 → 降级 still_open', async () => {
    const capture: Array<{ buttons: readonly string[]; defaultId?: number; cancelId?: number }> = []
    const quit = await showInstallFailureDialog({
      showMessageBox: capturingMessageBox(() => 1, capture),
      locale: 'en',
      reasonCode: 'disk_full',
    })
    expect(quit).toBe('quit')
    expect(capture[0].buttons[0]).toBe('Keep Using')
    expect(capture[0].buttons[1]).toBe('Quit')
    const degraded = await showInstallFailureDialog({
      showMessageBox: async () => { throw new Error('dialog unavailable') },
      locale: 'zh',
      reasonCode: 'copy_failed',
    })
    expect(degraded).toBe('still_open')
  })
})

// ── 目标降级链（fake runtime，真实 fs） ──────────────────────────────────────

describe('installBundle：目标降级链三条路径', () => {
  it('路径 1：/Applications 可写 → 直装成功（scope=system，暂存/备份无残留，阶段齐）', async () => {
    const fake = makeFakeRuntime()
    const src = makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    const phases: string[] = []

    const outcome = await installBundle(fake.runtime, makeRequest(), p => phases.push(p))

    expect(outcome).toEqual({
      installedPath: join(root, 'Apps', 'Polo AI.app'),
      scope: 'system',
    })
    expect(existsSync(join(outcome.installedPath, 'Contents', 'MacOS', 'Polo AI'))).toBe(true)
    expect(readdirSync(join(root, 'Apps')).filter(name => name.startsWith('.Polo AI.app.polo-'))).toEqual([])
    // installBundle 只覆盖安装段；launching 阶段由编排器在启动新副本前发。
    expect(phases).toEqual(['preparing', 'copying', 'verifying', 'replacing'])
    expect(fake.calls.map(call => call.file)).toEqual(['/usr/bin/ditto', '/usr/bin/xattr'])
    expect(fake.calls[0].args).toEqual(['--rsrc', src, expect.any(String)])
    expect(fake.calls[0].args[2]).toContain('.Polo AI.app.polo-install-')
  })

  it.skipIf(isRoot)('路径 2：/Applications EACCES → 提权（osascript 语句形态 + 模拟装成，scope=system_privileged）', async () => {
    const fake = makeFakeRuntime()
    makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    chmodSync(join(root, 'Apps'), 0o555)
    fake.setPrivilegedBehavior({ kind: 'succeed' })

    try {
      const outcome = await installBundle(fake.runtime, makeRequest(), () => {})
      expect(outcome).toEqual({
        installedPath: join(root, 'Apps', 'Polo AI.app'),
        scope: 'system_privileged',
      })
      // osascript 命令形态：-e、do shell script、with prompt（本地化提示）、administrator privileges。
      expect(fake.osascriptStatements).toHaveLength(1)
      const statement = fake.osascriptStatements[0]
      expect(statement).toContain('do shell script ')
      expect(statement).toContain(' with prompt "Polo AI 需要管理员权限才能安装到“应用程序”。"')
      expect(statement.endsWith(' with administrator privileges')).toBe(true)
      // 提权分支不做本地校验（校验在脚本里）：不出现本地 ditto 调用。
      expect(fake.calls.some(call => call.file === '/usr/bin/ditto')).toBe(false)
    } finally {
      chmodSync(join(root, 'Apps'), 0o755)
    }
  })

  it.skipIf(isRoot)('路径 3：提权用户取消（-128）→ 静默落 ~/Applications（mkdir -p，scope=user）', async () => {
    const fake = makeFakeRuntime()
    makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    chmodSync(join(root, 'Apps'), 0o555)
    fake.setPrivilegedBehavior({ kind: 'cancel' })

    try {
      const phases: string[] = []
      const outcome = await installBundle(fake.runtime, makeRequest(), p => phases.push(p))

      expect(outcome).toEqual({
        installedPath: join(root, 'UserApps', 'Polo AI.app'),
        scope: 'user',
      })
      expect(existsSync(join(outcome.installedPath, 'Contents', 'MacOS', 'Polo AI'))).toBe(true)
      // 系统目录没被写（只读目录），用户目录是本次新建。
      expect(readdirSync(join(root, 'Apps'))).toEqual([])
      expect(existsSync(join(root, 'UserApps'))).toBe(true)
      // 两段复制：提权段（1）+ 用户目录段（2）；且提权失败后 osascript 只调了一次。
      expect(phases.filter(p => p === 'copying')).toHaveLength(2)
      expect(fake.osascriptStatements).toHaveLength(1)
    } finally {
      chmodSync(join(root, 'Apps'), 0o755)
    }
  })

  it.skipIf(isRoot)('提权脚本失败（非取消）→ 同样降级用户目录（spec Q3：取消/失败都落 ~/Applications）', async () => {
    const fake = makeFakeRuntime()
    makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    chmodSync(join(root, 'Apps'), 0o555)
    fake.setPrivilegedBehavior({ kind: 'fail' })

    try {
      const outcome = await installBundle(fake.runtime, makeRequest(), () => {})
      expect(outcome.scope).toBe('user')
      expect(existsSync(join(outcome.installedPath, 'Contents', 'MacOS', 'Polo AI'))).toBe(true)
    } finally {
      chmodSync(join(root, 'Apps'), 0o755)
    }
  })

  it('复制失败：ditto 通用错误 → copy_failed（copying 阶段）；ENOSPC → disk_full', async () => {
    const copyFail = makeFakeRuntime()
    makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    copyFail.setDittoBehavior('explode')
    try {
      await installBundle(copyFail.runtime, makeRequest(), () => {})
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as DmgInstallError).reasonCode).toBe('copy_failed')
    }

    const enospc = makeFakeRuntime()
    makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    const originalExec = enospc.runtime.execFile
    enospc.runtime.execFile = async (file, args, options) => {
      if (file === '/usr/bin/ditto') throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
      return originalExec(file, args, options)
    }
    try {
      await installBundle(enospc.runtime, makeRequest(), () => {})
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as DmgInstallError).reasonCode).toBe('disk_full')
    }
  })

  it('非权限类的 /Applications 判定失败（目录缺失）→ 直接在 preparing 抛出，不去要管理员密码', async () => {
    const fake = makeFakeRuntime()
    makeSourceBundle(join(root, 'DMG'))
    // 不创建 Apps 目录：accessSync 抛 ENOENT → 非 permission_denied → 不进提权分支。
    try {
      await installBundle(fake.runtime, {
        ...makeRequest(),
        systemAppsDir: join(root, 'Apps'),
        userAppsDir: join(root, 'UserApps'),
      }, () => {})
      throw new Error('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(DmgInstallError)
      expect((error as DmgInstallError).phase).toBe('preparing')
      expect((error as DmgInstallError).reasonCode).toBe('source_missing')
    }
    // 没走到 osascript，也没往用户目录装。
    expect(fake.osascriptStatements).toHaveLength(0)
    expect(existsSync(join(root, 'UserApps'))).toBe(false)
  })
})

describe('installBundle：失败路径清理暂存 / 超时常量 / backup leftover（审查 P1-1、P2-15、P2-9）', () => {
  /** 目标目录里不允许有 .polo-install- / .polo-backup- 前缀的残留。 */
  function expectNoResidue(dir: string): void {
    expect(readdirSync(dir).filter(name => name.startsWith('.Polo AI.app.polo-'))).toEqual([])
  }

  it('ditto 拷一半失败 → copy_failed 且暂存目录被递归清理', async () => {
    const fake = makeFakeRuntime()
    makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    fake.setDittoBehavior('copy_then_explode')
    try {
      await installBundle(fake.runtime, makeRequest(), () => {})
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as DmgInstallError).reasonCode).toBe('copy_failed')
      expect((error as DmgInstallError).phase).toBe('copying')
    }
    expectNoResidue(join(root, 'Apps'))
  })

  it('暂存校验失败（拷出非 bundle 内容）→ verify_failed 且暂存被清理', async () => {
    const fake = makeFakeRuntime()
    makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    fake.setDittoBehavior('copy_junk')
    try {
      await installBundle(fake.runtime, makeRequest(), () => {})
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as DmgInstallError).reasonCode).toBe('verify_failed')
    }
    expectNoResidue(join(root, 'Apps'))
  })

  it('停旧打不死 → stop_running_failed 且暂存被清理、旧目标原地不动', async () => {
    const fake = makeFakeRuntime()
    const src = makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    // 旧目标在跑（SIGTERM/SIGKILL 都打不死）。
    cpSync(src, join(root, 'Apps', 'Polo AI.app'), { recursive: true })
    const target = join(root, 'Apps', 'Polo AI.app')
    // ps 命令行是 realpath 形态（macOS tmpdir 在 /private/var 下）；目标侧
    // 由 stopRunningInstances canonicalize（E2E bug①），夹具须用真机 ps 拼写。
    fake.setPsOutput(`  4242 ${realpathSync(target)}/Contents/MacOS/Polo AI\n`)
    fake.runtime.isPidAlive = () => true
    try {
      await installBundle(fake.runtime, makeRequest(), () => {})
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as DmgInstallError).reasonCode).toBe('stop_running_failed')
      expect((error as DmgInstallError).phase).toBe('replacing')
    }
    expectNoResidue(join(root, 'Apps'))
    expect(existsSync(join(target, 'Contents', 'MacOS', 'Polo AI'))).toBe(true)
  })

  it('backup rename 失败（ENOTEMPTY）→ replace_failed 且暂存被清理', async () => {
    const fake = makeFakeRuntime()
    const src = makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    cpSync(src, join(root, 'Apps', 'Polo AI.app'), { recursive: true })
    const originalExec = fake.runtime.execFile
    fake.runtime.execFile = async (file, args, options) => {
      const result = await originalExec(file, args, options)
      if (file === '/usr/bin/ditto') {
        // 提前占住 backup 路径（非空目录），让 backup rename 报 ENOTEMPTY。
        const backupDir = join(root, 'Apps', '.Polo AI.app.polo-backup-t0000000')
        mkdirSync(join(backupDir, 'junk'), { recursive: true })
        writeFileSync(join(backupDir, 'junk', 'f'), 'x')
      }
      return result
    }
    try {
      await installBundle(fake.runtime, makeRequest(), () => {})
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as DmgInstallError).reasonCode).toBe('replace_failed')
    }
    // 暂存清掉了；被占位的 backup 是测试自己造的场景（非安装器产物），旧目标原样。
    expect(readdirSync(join(root, 'Apps')).filter(name => name.startsWith('.Polo AI.app.polo-install-'))).toEqual([])
    expect(existsSync(join(root, 'Apps', 'Polo AI.app'))).toBe(true)
  })

  it('ditto/xattr/ps 走 runtime timeout：15min / 60s / 10s（审查 P2-15）', async () => {
    const fake = makeFakeRuntime()
    makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    await installBundle(fake.runtime, makeRequest(), () => {})
    expect(DITTO_TIMEOUT_MS).toBe(15 * 60 * 1000)
    expect(XATTR_TIMEOUT_MS).toBe(60 * 1000)
    expect(PS_TIMEOUT_MS).toBe(10 * 1000)
    expect(fake.calls.find(call => call.file === '/usr/bin/ditto')?.options?.timeout).toBe(DITTO_TIMEOUT_MS)
    expect(fake.calls.find(call => call.file === '/usr/bin/xattr')?.options?.timeout).toBe(XATTR_TIMEOUT_MS)
  })

  it.skipIf(isRoot)('旧 bundle backup 删除失败（目录不可写）→ 安装成功 + mainLog 告警 + leftoverBackupPath（审查接受项 P2-9）', async () => {
    const fake = makeFakeRuntime()
    const logs: Array<{ level: string; message: string; meta?: unknown }> = []
    fake.runtime.log = (level, message, meta) => logs.push({ level, message, meta })
    const src = makeSourceBundle(join(root, 'DMG'))
    mkdirSync(join(root, 'Apps'), { recursive: true })
    const oldTarget = join(root, 'Apps', 'Polo AI.app')
    cpSync(src, oldTarget, { recursive: true })
    // 旧 bundle 里埋一个不可写子目录，让 rmSync -r 删 backup 时 EACCES。
    const lockedDir = join(oldTarget, 'Contents', 'MacOS', 'locked')
    mkdirSync(lockedDir)
    writeFileSync(join(lockedDir, 'f'), 'x')
    chmodSync(lockedDir, 0o500)
    const token = `t${'0'.repeat(7)}` // fake runtime 的首个 token
    const backupPath = join(root, 'Apps', `.Polo AI.app.polo-backup-${token}`)
    try {
      const outcome = await installBundle(fake.runtime, makeRequest(), () => {})
      expect(outcome.installedPath).toBe(oldTarget)
      expect(outcome.scope).toBe('system')
      expect(outcome.leftoverBackupPath).toBe(backupPath)
      expect(existsSync(outcome.leftoverBackupPath ?? '')).toBe(true)
      expect(logs.some(entry => entry.level === 'warn' && entry.message.includes('backup cleanup failed'))).toBe(true)
    } finally {
      // locked 目录随旧目标被 rename 成 backup；两处都尝试恢复，给 afterEach 留条能删的路。
      for (const candidate of [lockedDir, join(backupPath, 'Contents', 'MacOS', 'locked')]) {
        try {
          chmodSync(candidate, 0o700)
        } catch { /* 已随 swap 换名/清走 */ }
      }
    }
    // leftover 是本用例的预期结果（删除失败不掩盖成功），不算暂存残留。
  })
})

// ── 启动降级链与 env 清洗 ────────────────────────────────────────────────────

describe('launchInstalledBundle：lsregister → open -n → open → spawn 降级链', () => {
  function makeInstalledBundle(): string {
    const appPath = join(root, 'Apps', 'Polo AI.app')
    mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(appPath, 'Contents', 'MacOS', 'Polo AI'), '#!/bin/sh\n')
    return appPath
  }

  it('open -n 成功 → 不走退化路径；env 清洗剥交接痕迹（facts §5）', async () => {
    const fake = makeFakeRuntime()
    const appPath = makeInstalledBundle()
    await launchInstalledBundle(fake.runtime, appPath, {
      PATH: '/usr/bin:/bin',
      POLO_AI_INSTANCE: '2',
      POLO_AI_DEEPLINK_SCHEME: 'poloai1',
      [ORIGINAL_EXECUTABLE_ENV]: '/Volumes/DMG/Polo AI.app/Contents/MacOS/Polo AI',
    })
    const files = fake.calls.map(call => call.file)
    expect(files.some(f => f.includes('lsregister'))).toBe(true)
    expect(files.filter(f => f === '/usr/bin/open')).toHaveLength(1)
    expect(fake.calls.find(call => call.file === '/usr/bin/open')?.args).toEqual(['-n', appPath])
    const env = fake.calls.find(call => call.file === '/usr/bin/open')?.options?.env ?? {}
    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.POLO_AI_INSTANCE).toBeUndefined()
    expect(env.POLO_AI_DEEPLINK_SCHEME).toBeUndefined()
    expect(env[ORIGINAL_EXECUTABLE_ENV]).toBeUndefined()
    expect(fake.spawns).toEqual([])
  })

  it('open -n 失败 → 不带 -n 的 open；再失败 → detached spawn 可执行', async () => {
    const fake = makeFakeRuntime()
    const appPath = makeInstalledBundle()
    let openCalls = 0
    const originalExec = fake.runtime.execFile
    fake.runtime.execFile = async (file, args, options) => {
      if (file === '/usr/bin/open') {
        openCalls++
        if (openCalls === 1) throw new Error('open -n failed')
        return { stdout: '', stderr: '' }
      }
      return originalExec(file, args, options)
    }
    await launchInstalledBundle(fake.runtime, appPath, {})
    expect(openCalls).toBe(2)
    expect(fake.spawns).toEqual([])
  })

  it('open 全败 → spawnDetached 指向 Contents/MacOS 可执行，并带清洗后的 env（审查 P2-7）', async () => {
    const fake = makeFakeRuntime()
    const appPath = makeInstalledBundle()
    fake.setOpenBehavior('explode')
    await launchInstalledBundle(fake.runtime, appPath, {
      PATH: '/usr/bin:/bin',
      POLO_AI_INSTANCE: '9',
      [ORIGINAL_EXECUTABLE_ENV]: '/Volumes/DMG/Polo AI.app/Contents/MacOS/Polo AI',
    })
    expect(fake.spawns).toEqual([{
      file: join(appPath, 'Contents', 'MacOS', 'Polo AI'),
      args: [],
      env: { PATH: '/usr/bin:/bin' },
    }])
  })

  it('直启兜底可执行名读 Info.plist 的 CFBundleExecutable（审查 P2-8）；读不到退第一个条目', async () => {
    const fake = makeFakeRuntime()
    const appPath = join(root, 'Apps', 'Polo AI.app')
    mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(appPath, 'Contents', 'Info.plist'), '<?xml version="1.0"?>\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>PoloCore</string></dict></plist>')
    // 目录里放两个条目：CFBundleExecutable 指向后者（不是第一个），证明真的读了 plist。
    writeFileSync(join(appPath, 'Contents', 'MacOS', 'bootstrap'), '#!/bin/sh\n')
    writeFileSync(join(appPath, 'Contents', 'MacOS', 'PoloCore'), '#!/bin/sh\n')
    fake.setOpenBehavior('explode')
    await launchInstalledBundle(fake.runtime, appPath, {})
    expect(fake.spawns).toEqual([{
      file: join(appPath, 'Contents', 'MacOS', 'PoloCore'),
      args: [],
      env: {},
    }])

    // 声明的可执行名带路径分隔符时只取 basename，不引出 MacOS 目录。
    expect(resolveBundleExecutableName(appPath)).toBe('PoloCore')
    const weird = join(root, 'Weird.app')
    mkdirSync(join(weird, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(weird, 'Contents', 'Info.plist'), '<plist><dict><key>CFBundleExecutable</key><string>../Escape/Bin</string></dict></plist>')
    expect(resolveBundleExecutableName(weird)).toBe('Bin')
    // 无声明 → 退 MacOS 目录第一个条目（与 readdir 对齐，不假设目录序）；目录缺失 → null。
    writeFileSync(join(appPath, 'Contents', 'Info.plist'), '<plist><dict/></plist>')
    expect(resolveBundleExecutableName(appPath)).toBe(readdirSync(join(appPath, 'Contents', 'MacOS'))[0])
    expect(resolveBundleExecutableName(join(root, 'Missing.app'))).toBeNull()
  })

  it('cleanedLaunchEnvironment：拷贝底表、只剥清单键', () => {
    const cleaned = cleanedLaunchEnvironment({
      PATH: '/bin', HOME: '/u', POLO_AI_INSTANCE_NUMBER: '2', POLO_AI_APP_NAME: 'dev', // real-config-exempt: 断言用的字面量 fixture，不会 spawn 任何子进程
    })
    expect(cleaned).toEqual({ PATH: '/bin', HOME: '/u' }) // real-config-exempt: 断言期望值字面量，不 spawn 子进程
  })

  it(`waitForLaunchedProcess：目标 bundle 进程出现即 true（排除自身，窗口 ${LAUNCH_VERIFY_WINDOW_MS}ms，审查 P2-13）`, async () => {
    const fake = makeFakeRuntime()
    const installed = join(root, 'Apps', 'Polo AI.app')
    // 第一轮 ps 就看到新副本 → true，只查一次。
    fake.setPsOutput(`  777 ${installed}/Contents/MacOS/Polo AI\n`)
    expect(await waitForLaunchedProcess(fake.runtime, installed, process.pid)).toBe(true)
    expect(fake.calls.filter(call => call.file === '/bin/ps')).toHaveLength(1)
    // ps 查询带 10s 超时（审查 P2-15）。
    expect(fake.calls.find(call => call.file === '/bin/ps')?.options?.timeout).toBe(PS_TIMEOUT_MS)

    // 只有自身和无关进程 → 轮询满整个窗口后 false。
    const quiet = makeFakeRuntime()
    quiet.setPsOutput(`${process.pid} ${installed}/Contents/MacOS/Polo AI\n  500 /bin/zsh\n`)
    expect(await waitForLaunchedProcess(quiet.runtime, installed, process.pid)).toBe(false)
    expect(quiet.sleepCount).toBe(LAUNCH_VERIFY_WINDOW_MS / LAUNCH_VERIFY_POLL_MS + 1)
    expect(LAUNCH_VERIFY_WINDOW_MS).toBe(3000)
    expect(LAUNCH_VERIFY_POLL_MS).toBe(200)

    // ps 全程失败 → false（不抛）。
    const broken = makeFakeRuntime()
    broken.setPsBehavior('explode')
    expect(await waitForLaunchedProcess(broken.runtime, installed, process.pid)).toBe(false)
  })

  it('waitForLaunchedProcess：installedPath 在软链目录下仍能确认新副本（E2E bug① 回归：/tmp→/private/tmp 形态）', async () => {
    const realDir = join(root, 'real')
    const installed = join(realDir, 'Polo AI.app')
    mkdirSync(join(installed, 'Contents', 'MacOS'), { recursive: true })
    const link = join(root, 'apps-link')
    symlinkSync(realDir, link)
    // ps 命令行是 realpath 形态（Finder/open 启动的进程本就如此）。
    const fake = makeFakeRuntime()
    fake.setPsOutput(`  888 ${realpathSync(installed)}/Contents/MacOS/Polo AI\n`)
    // 软链拼写 installedPath + realpath 形态 ps 输出：修复前永远 false
    // （误判 launch_failed → 弹失败对话框挂起原实例）。
    expect(await waitForLaunchedProcess(fake.runtime, join(link, 'Polo AI.app'), process.pid)).toBe(true)
    // 规范形 installedPath 行为不变。
    const direct = makeFakeRuntime()
    direct.setPsOutput(`  889 ${realpathSync(installed)}/Contents/MacOS/Polo AI\n`)
    expect(await waitForLaunchedProcess(direct.runtime, installed, process.pid)).toBe(true)
  })
})

// ── 弹卷 ─────────────────────────────────────────────────────────────────────

describe('detachedSpawnOptions：spawn 选项组装（复审修复 P2 的纯逻辑）', () => {
  it('带 env → 透传进选项；不给 env → 选项里没有 env 键（不能落回父进程全量环境）', () => {
    expect(detachedSpawnOptions({ POLO_AI: '1', PATH: '/usr/bin' })).toEqual({
      detached: true,
      stdio: 'ignore',
      env: { POLO_AI: '1', PATH: '/usr/bin' },
    })
    const without = detachedSpawnOptions()
    expect(without).toEqual({ detached: true, stdio: 'ignore' })
    expect('env' in without).toBe(false)
  })
  // 真实适配器（main/dmg-auto-install/index.ts 的 createInstallRuntime）依赖
  // electron 所在文件，单测不 import：其 spawn(file, args, detachedSpawnOptions(env))
  // + unref 行为的真机覆盖点 = 提权取消落 ~/Applications 后 open 全败的直启
  // 兜底路径（spawn 的副本 env 里无 POLO_MAC_ORIGINAL_EXECUTABLE_PATH）。
})

describe('弹卷：/Volumes/<一级> 把关与 detached shell', () => {
  it('resolveEjectTarget 只收恰好一级', () => {
    expect(resolveEjectTarget('/Volumes/DMG')).toBe('/Volumes/DMG')
    expect(resolveEjectTarget('/Volumes/My Disk')).toBe('/Volumes/My Disk')
    expect(resolveEjectTarget('/Volumes/a/b')).toBeNull()
    expect(resolveEjectTarget('/Users/u/Desktop')).toBeNull()
    expect(resolveEjectTarget(null)).toBeNull()
    expect(resolveEjectTarget(undefined)).toBeNull()
  })

  it('shell 命令：sleep 2 → detach -quiet → sleep 3 → detach -force -quiet，卷名单引号包裹', () => {
    const command = buildEjectShellCommand(`/Volumes/Polo's Disk`)
    expect(command.file).toBe('/bin/sh')
    expect(command.args[0]).toBe('-c')
    expect(command.args[1]).toContain(`sleep 2; /usr/bin/hdiutil detach '/Volumes/Polo'\\''s Disk' -quiet`)
    expect(command.args[1]).toContain(`|| (sleep 3; /usr/bin/hdiutil detach '/Volumes/Polo'\\''s Disk' -force -quiet)`)
  })

  it('skipEject / 非卷路径 → 不弹；合法卷 → spawn 一次', () => {
    const fake = makeFakeRuntime()
    expect(spawnDeferredEject(fake.runtime, '/Volumes/DMG', true)).toBe(false)
    expect(spawnDeferredEject(fake.runtime, '/Users/u/x', false)).toBe(false)
    expect(spawnDeferredEject(fake.runtime, null, false)).toBe(false)
    expect(spawnDeferredEject(fake.runtime, '/Volumes/DMG', false)).toBe(true)
    expect(fake.spawns).toEqual([{ file: '/bin/sh', args: ['-c', expect.any(String)] }])
  })
})

// ── 进度窗阶段文案缓存 ───────────────────────────────────────────────────────

describe('progress-stage-buffer：最新文案缓存（审查 P2-16 的纯逻辑）', () => {
  it('初值为 null；set/current 存最新一条，重复 set 覆盖', () => {
    const buffer = createStageTextBuffer()
    expect(buffer.current()).toBeNull()
    buffer.set('正在准备…')
    expect(buffer.current()).toBe('正在准备…')
    buffer.set('正在拷贝…')
    buffer.set('正在启动…')
    expect(buffer.current()).toBe('正在启动…')
  })

  it('实例间互不串扰', () => {
    const a = createStageTextBuffer()
    const b = createStageTextBuffer()
    a.set('A 阶段')
    expect(b.current()).toBeNull()
    expect(a.current()).toBe('A 阶段')
  })
})
