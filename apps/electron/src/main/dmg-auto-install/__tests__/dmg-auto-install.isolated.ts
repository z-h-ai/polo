/**
 * POO-484 — dmg-auto-install 模块单测（isolated：不 import electron，外部
 * 进程全部走注入的 InstallRuntime fake；fs 用 tmpdir 真目录断言真实状态）。
 *
 * 覆盖（plan.md「测试」节）：
 * - classify 全矩阵（每个 reasonCode 至少一例）；
 * - bundle 路径反推 / App Translocation / /Volumes 解析 / 已在 Applications；
 * - POSIX 单引号 + AppleScript 字符串转义、osascript 命令拼装、提权脚本内容
 *   与脚本本体在 /bin/sh 下的真实执行（darwin）；
 * - argv 豁免集合（--type/--version/--help/--polo-cli/--polo-terminal-integration/deeplink）；
 * - 并发锁 acquire / 活持有者 / 陈旧锁清理 / 只删自己的锁；
 * - 停旧 PID 解析（喂 ps 输出样本，含排除自身）与 SIGTERM→SIGKILL 链；
 * - locale zh/en 键集合一致 + 覆盖全部 reasonCode 的文案；
 * - 目标降级链三条路径（fake runtime）：/Applications 直装成功、权限转提权
 *   （fake osascript 校验语句形态并模拟装成）、提权取消落 ~/Applications。
 *   附：复制失败（copy/disk_full）、校验失败、替换失败、停旧打不死、启动
 *   降级链、弹卷把关。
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
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { execFile as execFileCallback } from 'node:child_process'
import { join } from 'node:path'

import { DmgInstallError, classifyNodeError, classifyInstallError, isOsascriptUserCancel } from '../classify'
import {
  bundlePathFromExecPath,
  hasNonInteractiveArgv,
  inspectLaunchContext,
  isInsideApplications,
  isPathReadOnly,
  markerPathForBundle,
  needsStartupHandoff,
  resolveVolumeRoot,
  shouldPromptReadOnlyMove,
  MARKER_FILE_NAME,
  ORIGINAL_EXECUTABLE_ENV,
} from '../context'
import {
  acquireInstallLock,
  installLockPathFor,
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
  cleanedLaunchEnvironment,
  installBundle,
  launchInstalledBundle,
  parseRunningPids,
  resolveEjectTarget,
  spawnDeferredEject,
  stopRunningInstances,
  type InstallRequest,
  type InstallRuntime,
} from '../installer'
import {
  failureHint,
  installCopyFor,
  reasonLine,
  resolveLocale,
  stageLabel,
} from '../locale'

// ── fixtures ─────────────────────────────────────────────────────────────────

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

interface ExecCall {
  file: string
  args: string[]
  options?: { timeout?: number; env?: NodeJS.ProcessEnv }
}

type PrivilegedBehavior =
  | { kind: 'cancel' }
  | { kind: 'fail' }
  | { kind: 'succeed' }
  | null

interface FakeRuntime {
  runtime: InstallRuntime
  calls: ExecCall[]
  spawns: ExecCall[]
  signals: Array<{ pid: number; signal: string }>
  osascriptStatements: string[]
  setPsOutput(output: string): void
  setDittoBehavior(behavior: 'copy' | 'noop' | 'explode'): void
  setPrivilegedBehavior(behavior: PrivilegedBehavior): void
  setOpenBehavior(behavior: 'ok' | 'explode'): void
}

function makeFakeRuntime(): FakeRuntime {
  const calls: ExecCall[] = []
  const spawns: ExecCall[] = []
  const signals: Array<{ pid: number; signal: string }> = []
  const osascriptStatements: string[] = []
  let psOutput = ''
  let dittoBehavior: 'copy' | 'noop' | 'explode' = 'copy'
  let privileged: PrivilegedBehavior = null
  let openBehavior: 'ok' | 'explode' = 'ok'
  let tokenCounter = 0

  const runtime: InstallRuntime = {
    execFile: async (file, args, options) => {
      calls.push({ file, args, options })
      if (file === '/usr/bin/ditto') {
        if (dittoBehavior === 'explode') throw Object.assign(new Error('ditto exploded'), { code: 'EIO' })
        if (dittoBehavior === 'noop') return { stdout: '', stderr: '' }
        cpSync(args[1], args[2], { recursive: true })
        return { stdout: '', stderr: '' }
      }
      if (file === '/usr/bin/xattr') return { stdout: '', stderr: '' }
      if (file === '/bin/ps') return { stdout: psOutput, stderr: '' }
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
    spawnDetached: (file, args) => {
      spawns.push({ file, args })
    },
    signalPid: (pid, signal) => {
      signals.push({ pid, signal })
    },
    isPidAlive: () => false,
    sleep: async () => { /* 测试不等真实时间 */ },
    randomToken: () => `t${String(tokenCounter++).padStart(7, '0')}`,
    log: () => { /* 静默 */ },
  }

  return {
    runtime,
    calls,
    spawns,
    signals,
    osascriptStatements,
    setPsOutput: output => { psOutput = output },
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
    stubborn.setPsOutput(`  4242 ${target}/Contents/MacOS/Polo AI\n`)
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

  it('Translocation：有 POLO_MAC_ORIGINAL_EXECUTABLE_PATH 用原始路径，无则退回当前', () => {
    const translocatedExec = '/private/var/folders/x/C/AppTranslocation/d/com.apple.installer/Polo AI.app/Contents/MacOS/Polo AI'
    const originalExec = '/Volumes/DMG/Polo AI.app/Contents/MacOS/Polo AI'

    const withEnv = inspectTestContext({
      execPath: translocatedExec,
      env: { [ORIGINAL_EXECUTABLE_ENV]: originalExec },
    })
    expect(withEnv.bundlePath).toBe('/Volumes/DMG/Polo AI.app')
    expect(withEnv.volumeRoot).toBe('/Volumes/DMG')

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

describe('context：触发判定（needsStartupHandoff 三条件）', () => {
  it('带标记的 DMG bundle → true（标记文件在 bundle 旁 = 卷根）', () => {
    const volume = join(root, 'DMG')
    const src = makeSourceBundle(volume)
    writeFileSync(markerPathForBundle(src), 'polo-dmg-auto-install-v1\n')
    const context = inspectTestContext({ execPath: join(src, 'Contents/MacOS/Polo AI'), env: {} })
    expect(context.markerPresent).toBe(true)
    expect(context.inApplications).toBe(false)
    expect(handoffCheck({ execPath: join(src, 'Contents/MacOS/Polo AI'), env: {} })).toBe(true)
    expect(existsSync(join(volume, MARKER_FILE_NAME))).toBe(true)
  })

  it('无标记 → false；已在 Applications → false（旁边有标记也不触发）', () => {
    const src = makeSourceBundle(join(root, 'DMG'))
    const execPath = join(src, 'Contents/MacOS/Polo AI')
    expect(handoffCheck({ execPath, env: {} })).toBe(false)

    const appsBundle = join(root, 'Apps', 'Polo AI.app')
    mkdirSync(join(appsBundle, 'Contents/MacOS'), { recursive: true })
    writeFileSync(join(appsBundle, 'Contents/Info.plist'), '<plist/>')
    writeFileSync(markerPathForBundle(appsBundle), 'x')
    expect(handoffCheck({ execPath: join(appsBundle, 'Contents/MacOS/Polo AI'), env: {} })).toBe(false)
  })

  it('非 darwin / 非 packaged → false', () => {
    const src = makeSourceBundle(join(root, 'DMG'))
    writeFileSync(markerPathForBundle(src), 'x')
    const execPath = join(src, 'Contents/MacOS/Polo AI')
    expect(handoffCheck({ execPath, env: {}, platform: 'win32' })).toBe(false)
    expect(handoffCheck({ execPath, env: {}, isPackaged: false })).toBe(false)
  })

  it('只读卷兜底判定：Translocation + 无标记 + 不在 Applications → true；带标记 DMG → false', () => {
    const translocatedExec = '/private/var/folders/x/C/AppTranslocation/d/Polo AI.app/Contents/MacOS/Polo AI'
    expect(shouldPromptReadOnlyMove({
      platform: 'darwin',
      isPackaged: true,
      execPath: translocatedExec,
      argv: ['Polo AI'],
      env: {},
      homeDir: root,
      systemAppsDir: join(root, 'Apps'),
      userAppsDir: join(root, 'UserApps'),
    })).toBe(true)

    const src = makeSourceBundle(join(root, 'DMG'))
    writeFileSync(markerPathForBundle(src), 'x')
    expect(shouldPromptReadOnlyMove({
      platform: 'darwin',
      isPackaged: true,
      execPath: join(src, 'Contents/MacOS/Polo AI'),
      argv: ['Polo AI'],
      env: {},
      homeDir: root,
      systemAppsDir: join(root, 'Apps'),
      userAppsDir: join(root, 'UserApps'),
    })).toBe(false)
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

// ── process-lock ─────────────────────────────────────────────────────────────

describe('process-lock：acquire / 活持有者 / 陈旧清理（DMG-A09 的单测层）', () => {
  it('锁路径净化：polo-dmg-install-Polo_AI.lock', () => {
    expect(installLockPathFor('Polo AI', root)).toBe(join(root, 'polo-dmg-install-Polo_AI.lock'))
  })

  it('acquire → 写入 pid；release → 删除', () => {
    const result = acquireInstallLock({ lockDir: root, currentPid: 100, isPidAlive: () => true })
    expect(result.status).toBe('acquired')
    if (result.status !== 'acquired') return
    expect(readFileSync(result.path, 'utf8')).toBe('100')
    expect(readLockHolderPid(result.path)).toBe(100)
    result.release()
    expect(existsSync(result.path)).toBe(false)
  })

  it('活持有者 → held 并带回 holderPid（快速双击第二实例的去重依据）', () => {
    acquireInstallLock({ lockDir: root, currentPid: 200, isPidAlive: () => true })
    const second = acquireInstallLock({ lockDir: root, currentPid: 300, isPidAlive: () => true })
    expect(second).toMatchObject({ status: 'held', holderPid: 200, staleCleaned: false })
  })

  it('陈旧锁（持有 pid 已死）→ 删锁重抢成功', () => {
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

  it('parseRunningPids：前缀匹配目标 bundle、排除自身、放过别家与卷路径', () => {
    const psOutput = [
      `  123 ${TARGET}/Contents/MacOS/Polo AI`,
      `  124 ${TARGET}/Contents/MacOS/Polo AI --type=gpu-process`,
      `  130 ${TARGET}/Contents/Frameworks/Helper.app/Contents/MacOS/Helper (Renderer)`,
      '  200 /Volumes/DMG/Polo AI.app/Contents/MacOS/Polo AI',
      '  210 /Applications/PoloNot.app/Contents/MacOS/PoloNot',
      '  220 /bin/zsh -l',
      `${process.pid} ${TARGET}/Contents/MacOS/Polo AI`,
      '',
    ].join('\n')
    expect(parseRunningPids(psOutput, TARGET, process.pid)).toEqual([123, 124, 130])
  })

  it('SIGTERM 后退出 → 不升级 SIGKILL', async () => {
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

  it('SIGTERM 打不死 → 升级 SIGKILL', async () => {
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
})

// ── locale ───────────────────────────────────────────────────────────────────

describe('locale：zh/en 键集合一致与全 reasonCode 文案', () => {
  it('zh 与 en 的键集合完全一致', () => {
    expect(Object.keys(installCopyFor('zh')).sort()).toEqual(Object.keys(installCopyFor('en')).sort())
  })

  it('resolveLocale：zh 开头选 zh，其余 en', () => {
    expect(resolveLocale('zh-CN')).toBe('zh')
    expect(resolveLocale('zh_TW')).toBe('zh')
    expect(resolveLocale('en-US')).toBe('en')
    expect(resolveLocale('fr')).toBe('en')
    expect(resolveLocale(undefined)).toBe('en')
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

  it('路径 2：/Applications EACCES → 提权（osascript 语句形态 + 模拟装成，scope=system_privileged）', async () => {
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

  it('路径 3：提权用户取消（-128）→ 静默落 ~/Applications（mkdir -p，scope=user）', async () => {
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

  it('提权脚本失败（非取消）→ 同样降级用户目录（spec Q3：取消/失败都落 ~/Applications）', async () => {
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

  it('open 全败 → spawnDetached 指向 Contents/MacOS 可执行', async () => {
    const fake = makeFakeRuntime()
    const appPath = makeInstalledBundle()
    fake.setOpenBehavior('explode')
    await launchInstalledBundle(fake.runtime, appPath, {})
    expect(fake.spawns).toEqual([{ file: join(appPath, 'Contents', 'MacOS', 'Polo AI'), args: [] }])
  })

  it('cleanedLaunchEnvironment：拷贝底表、只剥清单键', () => {
    const cleaned = cleanedLaunchEnvironment({
      PATH: '/bin', HOME: '/u', POLO_AI_INSTANCE_NUMBER: '2', POLO_AI_APP_NAME: 'dev',
    })
    expect(cleaned).toEqual({ PATH: '/bin', HOME: '/u' })
  })
})

// ── 弹卷 ─────────────────────────────────────────────────────────────────────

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
