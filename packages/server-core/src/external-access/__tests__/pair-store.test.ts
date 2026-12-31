/**
 * POO-668 C1 — 配对存储单测（AC-C1-4 存储半 / AC-C1-21 / 权限纪律）。
 *
 * 0600/0700/原子写/读时校验（文件权限断言限非 Windows）；pairRequest
 * 5min TTL / pairId 一次性 / 最多 3 条 pending（第 4 条 RATE_LIMITED 不建
 * 记录）；撤销/过期；secretHash 命中只认活跃配对。
 */

import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, existsSync, readFileSync, statSync, rmSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PairStore, MAX_PENDING_PAIR_REQUESTS, PAIR_REQUEST_TTL_MS, hashPairSecret, getPairStorePath } from '../pair-store'

const isWin = process.platform === 'win32'

describe('PairStore — AC-C1-4/21', () => {
  let root: string
  let store: PairStore
  /** 注入时钟（过期清扫与记录时间同源——测试可推进）。 */
  let testNow: Date

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'extaccess-pairs-'))
    testNow = new Date('2026-01-01T00:00:00Z')
    store = new PairStore(join(root, 'external-access', 'pairs.json'), { now: () => testNow })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function requestPair(i: number, now?: Date): { ok: boolean; error?: string; status?: string; expiresAt?: string } {
    return store.requestPair({
      pairId: `pair-${i}`.padEnd(8, '0'),
      name: `cli-${i}`,
      secretHash: hashPairSecret(`secret-${i}`),
      workspaceId: 'ws-1',
      ...(now ? { now } : {}),
    })
  }

  it(`第 ${MAX_PENDING_PAIR_REQUESTS + 1} 条 pending 得 RATE_LIMITED 且不建立记录（AC-C1-21）`, () => {
    for (let i = 1; i <= MAX_PENDING_PAIR_REQUESTS; i++) {
      expect(requestPair(i).ok).toBe(true)
    }
    const fourth = requestPair(MAX_PENDING_PAIR_REQUESTS + 1)
    expect(fourth).toEqual({ ok: false, error: 'EXT_ACCESS_RATE_LIMITED' })
    expect(store.findPair(`pair-${MAX_PENDING_PAIR_REQUESTS + 1}`.padEnd(8, '0'))).toBeNull()
    expect(store.listPairs()).toHaveLength(MAX_PENDING_PAIR_REQUESTS)
  })

  it('TTL=5min；同 pairId 幂等回现状（一次性，不重建）；过期惰性转 expired', () => {
    const now = new Date('2026-01-01T00:00:00Z')
    const outcome = requestPair(1, now)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.status !== 'pending') throw new Error('unreachable')
    const expectedExpiry = new Date(now.getTime() + PAIR_REQUEST_TTL_MS).toISOString()
    expect(outcome.expiresAt).toBe(expectedExpiry)
    // 同 pairId 重试：幂等，同一条 pending（不新建、不改 expiresAt）。
    const again = store.requestPair({
      pairId: 'pair-1'.padEnd(8, '0'),
      name: 'cli-1',
      secretHash: hashPairSecret('secret-1'),
      workspaceId: 'ws-1',
      now: new Date('2026-01-01T00:01:00Z'),
    })
    expect(again.ok).toBe(true)
    if (again.ok && again.status === 'pending') expect(again.expiresAt).toBe(expectedExpiry)
    expect(store.listPairs()).toHaveLength(1)
    // 过期后 pairStatus → expired（惰性清扫在 load 时跑；时钟推进）。
    testNow = new Date('2026-01-01T00:06:00Z')
    expect(store.pairStatus('pair-1'.padEnd(8, '0'))).toEqual({ status: 'expired' })
  })

  it('批准记录 approvedBy；拒绝终态；撤销置 revoked+revokedAt（AC-C1-4 存储半）', () => {
    const now = new Date('2026-01-01T00:00:00Z')
    requestPair(1, now)
    const pairId = 'pair-1'.padEnd(8, '0')
    expect(store.approvePair(pairId, { accountId: 'acc-1', workspaceId: 'ws-9' }, now)).toBe(true)
    expect(store.pairStatus(pairId)).toEqual({ status: 'approved', workspaceId: 'ws-9' })
    const record = store.listPairs()[0]!
    expect(record.approvedByAccountId).toBe('acc-1')
    expect(record.approvedByWorkspaceId).toBe('ws-9')
    // wire 记录不带 secretHash。
    expect((record as unknown as Record<string, unknown>).secretHash).toBeUndefined()
    // 撤销终态。
    const revokeAt = new Date('2026-01-01T01:00:00Z')
    expect(store.revokePair(pairId, revokeAt)).toBe(true)
    expect(store.pairStatus(pairId)).toEqual({ status: 'revoked' })
    expect(store.revokePair(pairId)).toBe(false)
    // 已撤销的 pair 不能再批准。
    expect(store.approvePair(pairId, { accountId: 'a', workspaceId: 'w' })).toBe(false)
  })

  it('secretHash 命中只认 approved 活跃配对；撤销后不命中；触 lastSeenAt', () => {
    const now = new Date('2026-01-01T00:00:00Z')
    requestPair(1, now)
    const pairId = 'pair-1'.padEnd(8, '0')
    const hash = hashPairSecret('secret-1')
    // pending 不命中。
    expect(store.findActiveBySecretHash(hash, now)).toBeNull()
    store.approvePair(pairId, { accountId: 'a', workspaceId: 'w' }, now)
    const hit = store.findActiveBySecretHash(hash, new Date('2026-01-01T00:30:00Z'))
    expect(hit?.pairId).toBe(pairId)
    // lastSeenAt 被触。
    expect(store.listPairs()[0]!.lastSeenAt).toBe('2026-01-01T00:30:00.000Z')
    // 撤销后不命中。
    store.revokePair(pairId)
    expect(store.findActiveBySecretHash(hash)).toBeNull()
  })

  it('总开关关闭时握手对表不判配对身份（findActiveBySecretHash → null；P1-2e：关=暂停全部配对）', () => {
    const now = new Date('2026-01-01T00:00:00Z')
    requestPair(1, now)
    const pairId = 'pair-1'.padEnd(8, '0')
    const hash = hashPairSecret('secret-1')
    store.approvePair(pairId, { accountId: 'a', workspaceId: 'w' }, now)
    expect(store.findActiveBySecretHash(hash, now)).not.toBeNull()
    // 关总开关 → 握手对表不命中（连接回落非配对类，配对通道整体不可用）。
    store.setEnabled(false)
    expect(store.findActiveBySecretHash(hash)).toBeNull()
    // 重新打开 → 恢复命中（配对记录本身未被撤销）。
    store.setEnabled(true)
    expect(store.findActiveBySecretHash(hash)).not.toBeNull()
  })

  it('总开关：关闭拒新配对（DISABLED）；重启读盘一致（原子写落盘）', () => {
    expect(store.isEnabled()).toBe(true)
    store.setEnabled(false)
    expect(requestPair(1)).toEqual({ ok: false, error: 'EXT_ACCESS_DISABLED' })
    expect(store.listPairs()).toHaveLength(0)
    expect(new PairStore(store.filePath).isEnabled()).toBe(false)
  })

  ;(!isWin ? it : it.skip)('文件权限：目录 0700、文件 0600；损坏文件视为空库（读时校验）', () => {
    requestPair(1)
    const dir = join(root, 'external-access')
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(store.filePath).mode & 0o777).toBe(0o600)
    // 损坏 → 空库（不抛，fail-closed 到「未配对」）。
    writeFileSync(store.filePath, '{{{', 'utf8')
    const broken = new PairStore(store.filePath)
    expect(broken.listPairs()).toEqual([])
    expect(broken.pairStatus('whatever')).toEqual({ status: 'unknown' })
    // 缺多级目录也能建（mkdirSync recursive，落盘时创建）。
    const fresh = new PairStore(join(root, 'deep', 'nested', 'pairs.json'), { now: () => testNow })
    expect(fresh.isEnabled()).toBe(true)
    expect(fresh.setEnabled(false)).toBeUndefined()
    expect(new PairStore(join(root, 'deep', 'nested', 'pairs.json')).isEnabled()).toBe(false)
    expect(existsSync(join(root, 'deep', 'nested'))).toBe(true)
  })

  ;(!isWin ? it : it.skip)('读时校验：目录权限放开 → 视为空库（fail-closed）', () => {
    if (typeof process.getuid !== 'function') return
    const dir = join(root, 'external-access')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'pairs.json')
    writeFileSync(path, JSON.stringify({ v: 1, enabled: true, pairs: [] }), 'utf8')
    chmodSync(dir, 0o777)
    const loose = new PairStore(path)
    expect(loose.listPairs()).toEqual([])
  })

  it('getPairStorePath 从 CONFIG_DIR 派生（不硬编码 ~/.polo-ai）；落盘字段=补丁 36 形状', () => {
    expect(getPairStorePath('/cfg')).toBe(join('/cfg', 'external-access', 'pairs.json'))
    expect(existsSync('/cfg')).toBe(false)
    requestPair(1)
    const raw = JSON.parse(readFileSync(store.filePath, 'utf8')) as { v: number; enabled: boolean; pairs: Array<Record<string, unknown>> }
    expect(raw.v).toBe(1)
    expect(raw.enabled).toBe(true)
    const keys = Object.keys(raw.pairs[0]!).sort()
    // 服务端内部行含 secretHash；wire PairRecord 的可选字段未设时不落。
    expect(keys).toEqual(['createdAt', 'expiresAt', 'name', 'pairId', 'secretHash', 'status'])
    expect(keys).toContain('secretHash')
    expect(keys).not.toContain('secret')
  })
})
