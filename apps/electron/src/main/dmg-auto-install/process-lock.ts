/**
 * POO-484 — DMG 双击自动安装：并发进程锁（独立文件锁，带「阶段」语义）。
 *
 * 不能借 Electron 的单实例锁：已装旧版正在运行时它持着那把锁，安装交接
 * 恰恰要在抢那把锁**之前**完成（facts.md §9 的移植关键约束）。这里用
 * os.tmpdir() 下的 O_EXCL 文件锁 + 持有者 pid 存活检测，锁内容是 JSON：
 * `{ pid, phase: 'installing'|'handed_off', installedPath?, at }`。
 *
 * 裁决表（POO-484 审查 P1-2）：
 * - 抢到 → phase=installing，安装；
 * - 持有者存活且 phase=installing → 后来者只安静退出（**不** `open -a`
 *   拉起旧副本，避免打断正在进行的交接）；
 * - 持有者存活且 phase=handed_off → 返回 held（带 installedPath）：调用方
 *   聚焦已装副本后退出（交接即将收尾，不重装也不打断）；
 * - 持有者已死但 phase=handed_off、installedPath 仍在、距 at 未过冷却窗
 *   （30s）→ 返回 recent_handoff：调用方聚焦 installedPath 后退出，
 *   **不清锁重装**；
 * - 超过冷却窗 / installedPath 消失 / phase=installing 且持有者死 → 原子
 *   认领（rename 把锁名原子移走后校验内容，两个实例同时判陈旧只有一方
 *   成功）后重抢，走重装；
 * - 空/损坏锁（pid 不可解析）：mtime 超过 10s 才认领；10s 内视为短暂
 *   held 只退出 —— 绝不永久静默退出。
 *
 * 兼容：旧版本的纯 pid 文本锁按 `{pid, phase:null}` 读取；持有者死则照旧
 * 认领重装。
 */

import {
  closeSync,
  existsSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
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
  /** 现在的时间（epoch ms），默认 Date.now（测试注入，冷却窗判定用）。 */
  now?: () => number
}

/** 锁记录的阶段：installing = 安装进行中；handed_off = 已交接完（进程即将退出）。 */
export type InstallLockPhase = 'installing' | 'handed_off'

/** handed_off 锁的聚焦冷却窗：窗内后来者聚焦已装副本退出，过期才清锁重装。 */
export const HANDOFF_FOCUS_COOLDOWN_MS = 30_000
/** pid 不可解析的锁文件：mtime 超过该时长才认领；之内视为短暂 held（只退出）。 */
export const CORRUPT_LOCK_STALE_AFTER_MS = 10_000

interface InstallLockRecord {
  pid: number
  phase: InstallLockPhase | null
  installedPath: string | null
  at: number | null
}

/** 锁文件内容的解析视图（含旧版纯 pid 文本的兼容）；null = 文件读不到/解析不出。 */
export interface InstallLockContents extends InstallLockRecord {}

export type InstallLockResult =
  | {
      status: 'acquired'
      path: string
      release: () => void
      /** 交接完成后打标：锁转 phase=handed_off 并记录已装路径（冷却窗内引导后来者聚焦）。 */
      markHandedOff: (installedPath: string) => void
    }
  | {
      status: 'held'
      path: string
      holderPid: number | null
      staleCleaned: boolean
      /** 持有者声明的阶段；null = 旧版锁或损坏锁。 */
      phase: InstallLockPhase | null
      installedPath: string | null
    }
  | {
      /** 锁陈旧但刚交接完且已装副本仍在：聚焦该副本退出，不清锁重装。 */
      status: 'recent_handoff'
      path: string
      holderPid: number
      installedPath: string
    }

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

/** 读锁文件原文（不存在/读失败返回 null）。认领时用它做「内容未变」校验。 */
function readLockRaw(lockPath: string): string | null {
  try {
    return readFileSync(lockPath, 'utf8')
  } catch {
    return null
  }
}

/** 锁文件 → 结构化记录。JSON 优先；旧版纯 pid 文本按 {pid, phase:null} 兼容。 */
export function readLockContents(lockPath: string): InstallLockContents | null {
  const raw = readLockRaw(lockPath)
  if (raw === null) return null
  const text = raw.trim()
  if (!text) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Partial<InstallLockRecord>
      const holderPid = record.pid
      if (typeof holderPid !== 'number' || !Number.isFinite(holderPid) || holderPid <= 0) return null
      return {
        pid: holderPid,
        phase: record.phase === 'installing' || record.phase === 'handed_off' ? record.phase : null,
        installedPath: typeof record.installedPath === 'string' ? record.installedPath : null,
        at: typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : null,
      }
    }
  } catch {
    // 非 JSON：落到旧版纯 pid 兼容。
  }
  const legacyPid = Number.parseInt(text, 10)
  return Number.isFinite(legacyPid) && legacyPid > 0
    ? { pid: legacyPid, phase: null, installedPath: null, at: null }
    : null
}

/** 兼容旧 API：锁持有者 pid（读不出/损坏 → null）。 */
export function readLockHolderPid(lockPath: string): number | null {
  return readLockContents(lockPath)?.pid ?? null
}

function writeLockFile(lockPath: string, record: InstallLockRecord): void {
  const fd = openSync(lockPath, 'wx') // O_EXCL：存在即抛 EEXIST
  try {
    writeSync(fd, JSON.stringify(record))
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

/** 认领用的唯一快照名（同目录，link 必须同文件系统）。 */
let claimCounter = 0
function claimPathFor(lockPath: string): string {
  claimCounter += 1
  return `${lockPath}.claim-${process.pid}-${Date.now()}-${claimCounter}`
}

/**
 * 原子认领陈旧锁（POO-484 审查 P2-10，复审修复改 rename）：`judgedRaw` 是
 * 判陈旧时读到的原文。用 renameSync 把锁名**原子**移到本实例专属快照名 ——
 * 与并发对手的胜负在 rename 一步定（输家拿到 ENOENT 直接返回 false），旧
 * 实现 link→校验→unlink 三步之间无互斥，两个实例可能都走到 unlink（后者
 * ENOENT 穿出，被编排层吞成「无锁并发」）。rename 成功后读快照校验：
 * - 内容与判定一致 → 认领成立（原锁已被移走，调用方随后写自己的新锁）；
 * - 不一致（判定后锁被继任者重写，rename 误移走了新锁）→ linkSync 尽力
 *   放回原名并返回 false，绝不让新锁消失。
 * 放回/清理全部 try/catch best-effort；残留快照总被清掉。
 */
export function claimStaleInstallLock(lockPath: string, judgedRaw: string): boolean {
  const snapshot = claimPathFor(lockPath)
  try {
    renameSync(lockPath, snapshot)
  } catch {
    return false // 锁名已消失（被并发对手 rename 走）→ 认领失败，不抛
  }
  try {
    if (readLockRaw(snapshot) !== judgedRaw) {
      // 内容与判定不一致：移走的是继任者的新锁 → 尽力放回原名，放弃认领。
      try {
        linkSync(snapshot, lockPath)
      } catch { /* 原名已被第三方占用/放不回去：无副作用，快照在 finally 清理 */ }
      return false
    }
    return true
  } finally {
    try {
      unlinkSync(snapshot)
    } catch { /* 快照清理：名字唯一且无人再读，失败无副作用 */ }
  }
}

/** 锁文件 mtime 距 now 的毫秒数；读不到按 Infinity（最老，视为可认领）。 */
function lockFileAgeMs(lockPath: string, now: () => number): number {
  try {
    return Math.max(0, now() - statSync(lockPath).mtimeMs)
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * 抢锁。`held` 结果带持有者 pid/阶段/已装路径；陈旧锁（持有 pid 已死）按
 * 裁决表处理：handed_off 冷却窗内且目标仍在 → recent_handoff（不清锁）；
 * 否则原子认领后重抢一次。损坏锁按 mtime 年轻/老化二分。
 */
export function acquireInstallLock(options: InstallLockOptions = {}): InstallLockResult {
  const appName = options.appName ?? 'Polo AI'
  const currentPid = options.currentPid ?? process.pid
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive
  const now = options.now ?? Date.now
  const lockPath = installLockPathFor(appName, options.lockDir)

  const tryWrite = (): boolean => {
    try {
      writeLockFile(lockPath, { pid: currentPid, phase: 'installing', installedPath: null, at: now() })
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw error
      return false
    }
  }

  const acquired = (): InstallLockResult => ({
    status: 'acquired',
    path: lockPath,
    release: makeRelease(lockPath, currentPid),
    markHandedOff: (installedPath: string) => {
      try {
        // 覆盖写自己的锁：phase 转 handed_off，冷却窗内引导后来者聚焦已装副本。
        writeFileSync(lockPath, JSON.stringify({
          pid: currentPid,
          phase: 'handed_off',
          installedPath,
          at: now(),
        }))
      } catch {
        // 打标失败 = 锁保持 installing：持有者死后走认领重装，行为可接受。
      }
    },
  })

  if (tryWrite()) return acquired()

  const judgedRaw = readLockRaw(lockPath)
  const contents = readLockContents(lockPath)

  // 持有者存活：按 held 交调用方裁决（phase=installing → 安静退出；
  // phase=handed_off → 聚焦已装副本）。
  if (contents !== null && isPidAlive(contents.pid)) {
    return {
      status: 'held',
      path: lockPath,
      holderPid: contents.pid,
      staleCleaned: false,
      phase: contents.phase,
      installedPath: contents.installedPath,
    }
  }

  // 锁陈旧（持有者死）但刚交接完且已装副本仍在：聚焦不清锁重装。
  if (
    contents !== null
    && contents.phase === 'handed_off'
    && contents.installedPath !== null
    && existsSync(contents.installedPath)
    && contents.at !== null
    && now() - contents.at < HANDOFF_FOCUS_COOLDOWN_MS
  ) {
    return { status: 'recent_handoff', path: lockPath, holderPid: contents.pid, installedPath: contents.installedPath }
  }

  // 锁消失竞态（复审修复）：EEXIST 与读锁之间锁被释放（原文读不到且文件已
  // 不在）→ 直接重试一次写；被并发对手抢先写回则落到下面的裁决，不抛。
  if (judgedRaw === null && !existsSync(lockPath) && tryWrite()) {
    return acquired()
  }

  // pid 不可解析（空/损坏锁）：mtime 年轻 → 短暂 held 只退出（绝不永久静默）；
  // 老了 → 落到认领重装。
  if (contents === null && lockFileAgeMs(lockPath, now) < CORRUPT_LOCK_STALE_AFTER_MS) {
    return {
      status: 'held',
      path: lockPath,
      holderPid: null,
      staleCleaned: false,
      phase: null,
      installedPath: null,
    }
  }

  // 陈旧锁（死持有者 / 冷却窗已过 / 目标消失 / 损坏且老化）：原子认领后重抢。
  if (judgedRaw !== null && claimStaleInstallLock(lockPath, judgedRaw)) {
    if (tryWrite()) return acquired()
  }
  // 认领失败（被并发认领/重写）→ 重读一次按 held 处理，绝不无限重试。
  const fresh = readLockContents(lockPath)
  return {
    status: 'held',
    path: lockPath,
    holderPid: fresh?.pid ?? null,
    staleCleaned: true,
    phase: fresh?.phase ?? null,
    installedPath: fresh?.installedPath ?? null,
  }
}
