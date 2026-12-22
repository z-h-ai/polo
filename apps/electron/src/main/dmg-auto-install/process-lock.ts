/**
 * POO-484 — DMG 双击自动安装：并发进程锁（独立文件锁）。
 *
 * 不能借 Electron 的单实例锁：已装旧版正在运行时它持着那把锁，安装交接
 * 恰恰要在抢那把锁**之前**完成（facts.md §9 的移植关键约束）。这里用
 * os.tmpdir() 下的 O_EXCL 文件锁 + 持有者 pid 存活检测：
 * - 抢到 → 安装；
 * - 被活着的持有者占用（Finder 快速双击的另一个实例）→ 调用方聚焦已装
 *   副本后 exit(0)；
 * - 锁是陈旧的（持有 pid 已死）→ 删锁重试一次。
 */

import { closeSync, openSync, readFileSync, rmSync, unlinkSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface InstallLockOptions {
  /** 进锁文件名的应用名（会做文件名净化），默认 'Polo AI'。 */
  appName?: string
  /** 锁目录，默认 os.tmpdir()（测试注入）。 */
  lockDir?: string
  /** 当前进程 pid，默认 process.pid（测试注入）。 */
  currentPid?: number
  /** pid 存活探测，默认 kill(pid,0)（测试注入）。 */
  isPidAlive?: (pid: number) => boolean
}

export type InstallLockResult =
  | { status: 'acquired'; path: string; release: () => void }
  | { status: 'held'; path: string; holderPid: number | null; staleCleaned: boolean }

/** `polo-dmg-install-<sanitize('Polo AI')>.lock`；非文件名字符折成 '_'。 */
export function installLockPathFor(appName: string, lockDir?: string): string {
  const sanitized = appName.replace(/[^A-Za-z0-9._-]/g, '_')
  return join(lockDir ?? tmpdir(), `polo-dmg-install-${sanitized}.lock`)
}

/** kill(pid,0) 探活：ESRCH = 不存在；EPERM = 存在但属别人（视为活着）。 */
export function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code !== 'ESRCH'
  }
}

export function readLockHolderPid(lockPath: string): number | null {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim()
    const pid = Number.parseInt(raw, 10)
    return Number.isFinite(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

function writeLockFile(lockPath: string, pid: number): void {
  const fd = openSync(lockPath, 'wx') // O_EXCL：存在即抛 EEXIST
  try {
    writeSync(fd, String(pid))
  } finally {
    closeSync(fd)
  }
}

/** 释放只删「内容仍是自己 pid」的锁，避免误删继任者的新锁；失败无副作用。 */
function makeRelease(lockPath: string, ownerPid: number): () => void {
  return () => {
    try {
      if (readLockHolderPid(lockPath) === ownerPid) {
        rmSync(lockPath, { force: true })
      }
    } catch {
      // 释放失败无关紧要：陈旧锁会被下一次 acquire 清理。
    }
  }
}

/**
 * 抢锁。`held` 结果里带持有者 pid 与「是否清理过一次陈旧锁」：
 * 陈旧锁（pid 不存活）删除后重试一次，仍失败按 held 处理。
 */
export function acquireInstallLock(options: InstallLockOptions = {}): InstallLockResult {
  const appName = options.appName ?? 'Polo AI'
  const currentPid = options.currentPid ?? process.pid
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive
  const lockPath = installLockPathFor(appName, options.lockDir)

  const tryWrite = (): boolean => {
    try {
      writeLockFile(lockPath, currentPid)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw error
      return false
    }
  }

  if (tryWrite()) {
    return { status: 'acquired', path: lockPath, release: makeRelease(lockPath, currentPid) }
  }

  const holderPid = readLockHolderPid(lockPath)
  if (holderPid !== null && !isPidAlive(holderPid)) {
    // 陈旧锁：持有进程已死，删掉重抢一次（调用方语义：重装而非聚焦退出）。
    try {
      unlinkSync(lockPath)
    } catch {
      // 删不掉（被并发清走等）→ 直接重抢，O_EXCL 仍会把关。
    }
    if (tryWrite()) {
      return { status: 'acquired', path: lockPath, release: makeRelease(lockPath, currentPid) }
    }
    return {
      status: 'held',
      path: lockPath,
      holderPid: readLockHolderPid(lockPath),
      staleCleaned: true,
    }
  }

  return { status: 'held', path: lockPath, holderPid, staleCleaned: false }
}
