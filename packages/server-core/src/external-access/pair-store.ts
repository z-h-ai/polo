/**
 * 能力直通（POO-668 C1）— 配对存储（~/.polo-ai/external-access/pairs.json）。
 *
 * plan「CLI 安全门机制」+ 补丁 36/39：
 * - 路径从 CONFIG_DIR 派生（POO-551 纪律——永不硬编码 ~/.polo-ai）；
 * - 目录 0700、文件 0600、原子写、读时校验（runtime-discovery 同款纪律）；
 * - 顶层 { enabled, pairs }；每行 PairRecord（wire 形状见 protocol/types.ts，
 *   不含 secret 与 secretHash）+ 服务端侧 secretHash；
 * - pairRequest：5min TTL、pairId 一次性（已存在不重建，幂等回现状）、
 *   最多 3 条 pending（第 4 条 EXT_ACCESS_RATE_LIMITED 不建记录）；
 * - 过期惰性清扫：任何读写前把过期待确认标 'expired'；
 * - resolveTokenIdentity 的对表：sha256(secret) 命中活跃（approved 未撤销
 *   未过期）配对 → {kind:'pair', pairId} 并触 lastSeenAt；
 * - 撤销：标 revoked + revokedAt（关连接/拒确认/审计/推送由服务层做）。
 *
 * 同步 fs（runtime-discovery 先例）：配对操作是低频管理面（配对请求、
 * 批准、撤销、握手），同步 I/O 不在热路径上。
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  chmodSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import type { PairRecord } from '@polo-ai/shared/protocol'

/** 服务端侧内部行：wire PairRecord + secretHash（永不外发）。 */
export interface StoredPairRecord extends PairRecord {
  /** sha256(cli secret) hex——只存哈希，原文只在 CLI 本地（J2）。 */
  secretHash: string
}

interface PairFile {
  v: 1
  /** 总开关（默认开；关=拒新配对并暂停全部配对——独立于文件存在性）。 */
  enabled: boolean
  pairs: StoredPairRecord[]
}

/** pending 待确认上限（第 4 条 RATE_LIMITED 不建记录，补丁 39）。 */
export const MAX_PENDING_PAIR_REQUESTS = 3
/** 待确认 TTL：5 分钟。 */
export const PAIR_REQUEST_TTL_MS = 5 * 60 * 1000

/** CONFIG_DIR → pairs.json 路径（POO-551：跟配置目录）。 */
export function getExternalAccessDir(configDir: string): string {
  return join(configDir, 'external-access')
}

export function getPairStorePath(configDir: string): string {
  return join(getExternalAccessDir(configDir), 'pairs.json')
}

/** sha256 hex（CLI 上传的 secretHash 与本地 secret 的统一口径）。 */
export function hashPairSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 读时校验（runtime-discovery 同款）：形状坏 → 视为空库（不抛，fail-closed 到「未配对」）。 */
function parsePairFile(raw: unknown): PairFile {
  if (!isRecord(raw)) return { v: 1, enabled: true, pairs: [] }
  const enabled = raw.enabled === false ? false : true
  const pairsRaw = Array.isArray(raw.pairs) ? raw.pairs : []
  const pairs: StoredPairRecord[] = []
  for (const entry of pairsRaw) {
    if (!isRecord(entry)) continue
    if (typeof entry.pairId !== 'string' || typeof entry.secretHash !== 'string') continue
    if (typeof entry.name !== 'string' || typeof entry.createdAt !== 'string') continue
    const status = entry.status
    if (status !== 'pending' && status !== 'approved' && status !== 'denied' && status !== 'revoked' && status !== 'expired') continue
    pairs.push({
      pairId: entry.pairId,
      name: entry.name,
      status,
      createdAt: entry.createdAt,
      ...(typeof entry.expiresAt === 'string' ? { expiresAt: entry.expiresAt } : {}),
      ...(typeof entry.approvedAt === 'string' ? { approvedAt: entry.approvedAt } : {}),
      ...(typeof entry.approvedByAccountId === 'string' ? { approvedByAccountId: entry.approvedByAccountId } : {}),
      ...(typeof entry.approvedByWorkspaceId === 'string' ? { approvedByWorkspaceId: entry.approvedByWorkspaceId } : {}),
      ...(typeof entry.revokedAt === 'string' ? { revokedAt: entry.revokedAt } : {}),
      ...(typeof entry.lastSeenAt === 'string' ? { lastSeenAt: entry.lastSeenAt } : {}),
      secretHash: entry.secretHash,
    })
  }
  return { v: 1, enabled, pairs }
}

export interface PairRequestInput {
  pairId: string
  name: string
  secretHash: string
  workspaceId: string
  /** 宿主时刻（测试可注入冻结时钟）。 */
  now?: Date
}

export type PairRequestOutcome =
  | { ok: true; status: 'pending'; expiresAt: string }
  | { ok: false; error: 'EXT_ACCESS_DISABLED' | 'EXT_ACCESS_RATE_LIMITED' }

export type PairStatusOutcome =
  | { status: 'pending'; expiresAt: string }
  | { status: 'approved'; workspaceId?: string }
  | { status: 'denied' }
  | { status: 'revoked' }
  | { status: 'expired' }
  | { status: 'unknown' }

/**
 * 配对存储。CRUD 全走「读文件 → 改内存 → 原子写回」——多进程不共享此文件
 * （单桌面实例 + POLO_AI_CONFIG_DIR 隔离），跨进程一致性以锁文件纪律兜底。
 */
export class PairStore {
  private readonly path: string
  private readonly clock: () => Date
  private cached: PairFile | null = null

  constructor(filePath: string, options?: { now?: () => Date }) {
    this.path = filePath
    // 可注入时钟：过期清扫/lastSeen/撤销的时间基准与「记录字段写入的
    // now 参数」同源——混用真实时钟会把测试注入的历史时刻立刻判过期。
    this.clock = options?.now ?? (() => new Date())
  }

  /** 统一时钟入口（注入点；生产=真实时间）。 */
  private clockNow(): Date {
    return this.clock()
  }

  /** 测试隔离用。 */
  get filePath(): string {
    return this.path
  }

  private load(): PairFile {
    if (this.cached) {
      this.sweepExpired()
      return this.cached
    }
    if (!existsSync(this.path)) {
      this.cached = { v: 1, enabled: true, pairs: [] }
      return this.cached
    }
    // 权限复核（读时校验）：属主/权限不对 → 视为空库并告警（不自动修复）。
    try {
      if (process.platform !== 'win32' && typeof process.getuid === 'function') {
        const stats = statSync(this.path)
        const dirStats = statSync(dirname(this.path))
        if (dirStats.uid !== process.getuid() || (dirStats.mode & 0o077) !== 0 || stats.uid !== process.getuid() || (stats.mode & 0o077) !== 0) {
          this.cached = { v: 1, enabled: true, pairs: [] }
          return this.cached
        }
      }
      this.cached = parsePairFile(JSON.parse(readFileSync(this.path, 'utf8')))
    } catch {
      this.cached = { v: 1, enabled: true, pairs: [] }
    }
    this.sweepExpired()
    return this.cached
  }

  private save(): void {
    if (!this.cached) return
    const dir = dirname(this.path)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') chmodSync(dir, 0o700)
    const tempPath = `${this.path}.${process.pid}.tmp`
    try {
      writeFileSync(tempPath, `${JSON.stringify(this.cached, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      if (process.platform !== 'win32') chmodSync(tempPath, 0o600)
      renameSync(tempPath, this.path)
      if (process.platform !== 'win32') chmodSync(this.path, 0o600)
    } finally {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath)
      } catch { /* best-effort cleanup */ }
    }
  }

  /** 惰性过期清扫：pending 且 expiresAt 已过 → 'expired'（有变化才写盘）。 */
  private sweepExpired(): void {
    const file = this.cached
    if (!file) return
    const now = this.clockNow().getTime()
    let changed = false
    for (const pair of file.pairs) {
      if (pair.status === 'pending' && pair.expiresAt && Date.parse(pair.expiresAt) <= now) {
        pair.status = 'expired'
        changed = true
      }
    }
    if (changed) this.save()
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  isEnabled(): boolean {
    return this.load().enabled
  }

  setEnabled(enabled: boolean): void {
    const file = this.load()
    file.enabled = enabled
    this.save()
  }

  /** wire 行（不含 secretHash）。 */
  listPairs(): PairRecord[] {
    return this.load().pairs.map(({ secretHash: _hash, ...record }) => record)
  }

  findPair(pairId: string): StoredPairRecord | null {
    return this.load().pairs.find(p => p.pairId === pairId) ?? null
  }

  /** resolveTokenIdentity 对表：活跃（approved、未撤销未过期）哈希命中。
   *  总开关关闭时不判配对身份（补丁 30「关=暂停全部配对」的二轮收口
   *  P1-2e）：连接回落非配对类，配对通道与配对回合整体不可用。 */
  findActiveBySecretHash(secretHash: string, now?: Date): StoredPairRecord | null {
    const file = this.load()
    if (!file.enabled) return null
    const pair = file.pairs.find(p => p.secretHash === secretHash && p.status === 'approved')
    if (!pair) return null
    this.touchLastSeen(pair.pairId, now)
    return pair
  }

  /** 最近使用时间（approved 配对的握手触点）。 */
  touchLastSeen(pairId: string, now?: Date): void {
    const pair = this.findPair(pairId)
    if (!pair) return
    const stamp = (now ?? this.clockNow()).toISOString()
    if (pair.lastSeenAt === stamp) return
    pair.lastSeenAt = stamp
    this.save()
  }

  pairStatus(pairId: string): PairStatusOutcome {
    const pair = this.findPair(pairId)
    if (!pair) return { status: 'unknown' }
    if (pair.status === 'pending' && pair.expiresAt) return { status: 'pending', expiresAt: pair.expiresAt }
    if (pair.status === 'approved') return { status: 'approved', ...(pair.approvedByWorkspaceId ? { workspaceId: pair.approvedByWorkspaceId } : {}) }
    if (pair.status === 'denied') return { status: 'denied' }
    if (pair.status === 'revoked') return { status: 'revoked' }
    return { status: 'expired' }
  }

  // ---------------------------------------------------------------------------
  // Mutations
  // ---------------------------------------------------------------------------

  /** pairRequest：TTL 5min、pairId 一次性、最多 3 条 pending。 */
  requestPair(input: PairRequestInput): PairRequestOutcome {
    const file = this.load()
    if (!file.enabled) return { ok: false, error: 'EXT_ACCESS_DISABLED' }
    const existing = file.pairs.find(p => p.pairId === input.pairId)
    if (existing && existing.status === 'pending' && existing.expiresAt) {
      // pairId 一次性：重复请求不重建，幂等回现状（同一 pairId 的重试安全）。
      return { ok: true, status: 'pending', expiresAt: existing.expiresAt }
    }
    const pendingCount = file.pairs.filter(p => p.status === 'pending').length
    if (pendingCount >= MAX_PENDING_PAIR_REQUESTS) {
      // 第 4 条：RATE_LIMITED，不建立记录（AC-C1-21）。
      return { ok: false, error: 'EXT_ACCESS_RATE_LIMITED' }
    }
    const now = input.now ?? this.clockNow()
    const expiresAt = new Date(now.getTime() + PAIR_REQUEST_TTL_MS)
    file.pairs.push({
      pairId: input.pairId,
      name: input.name,
      status: 'pending',
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      secretHash: input.secretHash,
    })
    this.save()
    return { ok: true, status: 'pending', expiresAt: expiresAt.toISOString() }
  }

  /** 批准（仅渲染方入口；服务层不再复核窗口）。记录批准账号与工作区。 */
  approvePair(pairId: string, approvedBy: { accountId: string; workspaceId: string }, now?: Date): boolean {
    const pair = this.findPair(pairId)
    if (!pair || pair.status !== 'pending') return false
    pair.status = 'approved'
    pair.approvedAt = (now ?? this.clockNow()).toISOString()
    pair.approvedByAccountId = approvedBy.accountId
    pair.approvedByWorkspaceId = approvedBy.workspaceId
    this.save()
    return true
  }

  /** 拒绝（终态；记录保留供设置页清单展示）。 */
  denyPair(pairId: string): boolean {
    const pair = this.findPair(pairId)
    if (!pair || pair.status !== 'pending') return false
    pair.status = 'denied'
    this.save()
    return true
  }

  /** 撤销（渲染方撤任意 / 配对方撤自己——入口校验归 handler）。 */
  revokePair(pairId: string, now?: Date): boolean {
    const pair = this.findPair(pairId)
    if (!pair) return false
    if (pair.status === 'revoked') return false
    pair.status = 'revoked'
    pair.revokedAt = (now ?? this.clockNow()).toISOString()
    this.save()
    return true
  }
}
