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
 *   认领（mkdir 互斥量串行化认领段，复核内容一致后 rename 把锁名原子移走，
 *   两个实例同时判陈旧只有一方成功）后重抢，走重装；
 * - 空/损坏锁（pid 不可解析）：mtime 超过 10s 才认领；10s 内视为短暂
 *   held 只退出 —— 绝不永久静默退出。
 *
 * 兼容：旧版本的纯 pid 文本锁按 `{pid, phase:null}` 读取；持有者死则照旧
 * 认领重装。
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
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
/** 认领互斥量 mtime 超过该时长视为持有者崩溃遗留，可清掉重抢；之内视为有人正在认领。 */
export const CLAIM_MUTEX_STALE_AFTER_MS = 5_000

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
 * 原子认领陈旧锁（POO-484 审查 P2-10；复审修复改 rename，点验收口再加
 * mkdir 互斥量）：`judgedRaw` 是判陈旧时读到的原文。认领段用
 * `${lockPath}.claiming` 目录做互斥量串行化 —— 单靠 rename 的胜负判定仍有
 * 锁名空窗：rename 移走陈旧锁到校验之间，第三方实例的 O_EXCL 首写可以落进
 * 窗口成为新持有者，随后迟到认领方 rename 会把继任者的新锁误移进自己的快
 * 照，校验发现不一致后「放回」撞上认领方刚写的新锁 EEXIST 被吞、finally
 * 删快照，继任者的活锁内容随之消失，出现双 acquired（点验者实测 3 实例
 * 90 轮 1 次、4 实例 80 轮 4 次）。流程：
 * - mkdir 互斥量独占；已有人持有时看 mtime：超过 CLAIM_MUTEX_STALE_AFTER_MS
 *   视为持有者崩溃遗留 → 清掉重试一次 mkdir（陈旧清理不能省：否则一次崩溃
 *   就让后续所有实例在这里认领失败、永久静默退出）；仍拿不到 → return
 *   false（落到 held 语义，不抛）。
 * - 互斥量在手：先复核锁名内容仍与判定一致 —— 不一致（名下已是继任者的新
 *   锁，或锁名已消失）→ 不动锁名直接 return false；一致 → renameSync 把
 *   锁名原子移到本实例专属快照名（两个实例同时判陈旧只有一方成功；ENOENT
 *   = 锁名已被并发对手移走，return false）。校验在 rename 之前、互斥量保
 *   护之下完成，锁名在校验前不让出，无需放回。
 * - finally 释放快照与互斥量，全部 try/catch best-effort。
 */
export function claimStaleInstallLock(lockPath: string, judgedRaw: string): boolean {
  const mutex = `${lockPath}.claiming`
  const snapshot = claimPathFor(lockPath)
  let holdingMutex = false
  try {
    try {
      mkdirSync(mutex)
      holdingMutex = true
    } catch {
      // mkdir 失败 = 互斥量已被占：mtime 超过阈值视为崩溃遗留，清掉重试一次。
      try {
        const mutexAgeMs = Math.max(0, Date.now() - statSync(mutex).mtimeMs)
        if (mutexAgeMs >= CLAIM_MUTEX_STALE_AFTER_MS) {
          rmSync(mutex, { force: true, recursive: true })
          mkdirSync(mutex)
          holdingMutex = true
        }
      } catch {
        return false // 并发对手抢先清理/重建，或 stat 失败：认领失败，不抛
      }
      if (!holdingMutex) return false // 互斥量年轻：有人正在认领，落到 held 语义
    }
    if (readLockRaw(lockPath) !== judgedRaw) {
      // 名下已是继任者的新锁（或锁名已消失）→ 不动锁名，放弃认领。
      return false
    }
    try {
      renameSync(lockPath, snapshot)
    } catch {
      return false // 锁名已消失（被并发对手 rename 走）→ 认领失败，不抛
    }
    return true
  } finally {
    try {
      unlinkSync(snapshot)
    } catch { /* 快照清理：名字唯一且无人再读，失败无副作用 */ }
    if (holdingMutex) {
      try {
        rmdirSync(mutex)
      } catch { /* 互斥量释放失败由陈旧清理兜底，不影响认领结果 */ }
    }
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
