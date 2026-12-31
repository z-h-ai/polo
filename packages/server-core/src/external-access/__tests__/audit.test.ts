/**
 * POO-668 C1 · AC-C1-5 — 审计日志单测。
 *
 * 单行结构=r1（AuditLine）；summary 由 manifest.summarizeArgs 生成 ≤200 字，
 * 永不含原始入参与凭据（探针字符串断言）；5MiB 轮转留 1 份；seq 跨轮转
 * 与跨重启续接；tail ≤200。
 */

import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync, statSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuditLog, getAuditLogPath, AUDIT_TAIL_MAX } from '../audit'

const PROBE_SECRET = 'PROBE-SECRET-VALUE-SHOULD-NOT-APPEAR'

describe('AuditLog — AC-C1-5', () => {
  let root: string
  let path: string
  let log: AuditLog

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'extaccess-audit-'))
    path = join(root, 'external-access', 'audit.jsonl')
    log = new AuditLog(path)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('单行结构=r1：v/seq/ts/source/capability/risk/summary/outcome/durationMs', () => {
    const line = log.append({
      source: 'cli-direct',
      capability: 'project.create',
      // summarizeArgs 只摘要 name——其余字段（如长 instructions）不落盘，
      // 探针字符串放那里验证「不落原始入参」。
      args: { name: '项目甲', instructions: PROBE_SECRET },
      outcome: 'allowed',
      pairId: 'pair-1',
      pairName: 'dev-cli',
      durationMs: 12,
      now: new Date('2026-01-01T00:00:00Z'),
    })
    expect(line).not.toBeNull()
    expect(line!.v).toBe(1)
    expect(line!.seq).toBe(1)
    expect(line!.ts).toBe('2026-01-01T00:00:00.000Z')
    expect(line!.source).toBe('cli-direct')
    expect(line!.capability).toBe('project.create')
    expect(line!.risk).toBe('standard')
    expect(line!.outcome).toBe('allowed')
    expect(line!.durationMs).toBe(12)
    expect(line!.pairId).toBe('pair-1')
    expect(line!.pairName).toBe('dev-cli')
    // 落盘内容不含未摘要的原始入参（探针字符串绝不出现）。
    const raw = readFileSync(path, 'utf8')
    expect(raw).not.toContain(PROBE_SECRET)
    // 复审 P2-7：行带结构化摘要键+插值参数（manifest.summarizeArgs 现读）。
    expect(line!.summaryKey).toBe('capability.project.create.summary.default')
    expect(line!.summaryParams).toEqual({ name: '项目甲' })
    // summary 是服务端渲染的回退文案（非空、≤200、不含未摘要入参）。
    expect(line!.summary.length).toBeGreaterThan(0)
    expect(line!.summary.length).toBeLessThanOrEqual(200)
  })

  it('summaryKey 在七语 locale 都存在（现读 manifest 键 + locale 文件）', () => {
    const line = log.append({
      source: 'cli-direct',
      capability: 'project.create',
      args: { name: '项目甲' },
      outcome: 'allowed',
      durationMs: 1,
    })
    const summaryKey = line!.summaryKey!
    expect(summaryKey).toBe('capability.project.create.summary.default')
    const localesDir = join(import.meta.dir, '../../../../shared/src/i18n/locales')
    for (const lang of ['de', 'en', 'es', 'hu', 'ja', 'pl', 'zh-Hans']) {
      const messages = JSON.parse(readFileSync(join(localesDir, `${lang}.json`), 'utf8')) as Record<string, string>
      expect(`${lang}:${summaryKey}`).toBe(`${lang}:${summaryKey in messages ? summaryKey : 'MISSING'}`)
      expect(messages[summaryKey]).toBeTruthy()
    }
  })

  it('未知能力 id 的行不落原始入参；seq 单调递增', () => {
    const l1 = log.append({ source: 'chat', capability: 'not.in.manifest', args: { x: PROBE_SECRET }, outcome: 'denied', durationMs: 1 })
    const l2 = log.append({ source: 'chat', capability: 'not.in.manifest', args: {}, outcome: 'denied', durationMs: 2 })
    expect(l1!.seq).toBe(1)
    expect(l2!.seq).toBe(2)
    expect(l1!.summary).toBe('not.in.manifest')
    expect(readFileSync(path, 'utf8')).not.toContain(PROBE_SECRET)
  })

  it('seq 跨重启续接（读现存文件最后一行）', () => {
    log.append({ source: 'chat', capability: 'project.list', args: {}, outcome: 'allowed', durationMs: 1 })
    log.append({ source: 'chat', capability: 'project.list', args: {}, outcome: 'allowed', durationMs: 1 })
    const restarted = new AuditLog(path)
    const line = restarted.append({ source: 'chat', capability: 'project.list', args: {}, outcome: 'allowed', durationMs: 1 })
    expect(line!.seq).toBe(3)
  })

  it('tail：读末尾 N 条，文件序（旧→新），limit 钳到 200', () => {
    for (let i = 0; i < 5; i++) {
      log.append({ source: 'chat', capability: 'project.list', args: {}, outcome: 'allowed', durationMs: 1 })
    }
    expect(log.tail(2).map(l => l.seq)).toEqual([4, 5])
    expect(log.tail().length).toBe(5)
    expect(log.tail(9999).length).toBe(5)
    expect(log.tail(0).length).toBe(1) // clamp 到 ≥1
    expect(new AuditLog(join(root, 'missing.jsonl')).tail()).toEqual([])
  })

  ;(process.platform !== 'win32' ? it : it.skip)('5MiB 轮转留 1 份；seq 跨轮转续接；权限 0600', () => {
    // 写一条 >5MiB 的伪轮转件：直接摆一个超阈值文件再 append。
    const big = 'x'.repeat(5 * 1024 * 1024 + 1)
    // 先放一条合法行供 seq 续接，再灌大文件。
    log.append({ source: 'chat', capability: 'project.list', args: {}, outcome: 'allowed', durationMs: 1 })
    const raw = readFileSync(path, 'utf8')
    writeFileSync(path, raw + big + '\n', 'utf8')
    const rotated = new AuditLog(path)
    const line = rotated.append({ source: 'chat', capability: 'project.list', args: {}, outcome: 'allowed', durationMs: 1 })
    expect(line!.seq).toBe(2)
    // 轮转发生：audit.jsonl.1 存在（含大文件），新 audit.jsonl 只有一行。
    const rotatedPath = `${path}.1`
    expect(existsSync(rotatedPath)).toBe(true)
    expect(statSync(rotatedPath).size).toBeGreaterThan(5 * 1024 * 1024)
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(1)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    // 重启后再 append：seq 续接轮转件里的最大值。
    const restarted = new AuditLog(path)
    expect(restarted.append({ source: 'chat', capability: 'project.list', args: {}, outcome: 'allowed', durationMs: 1 })!.seq).toBe(3)
    unlinkSync(rotatedPath)
  })

  it('getAuditLogPath 从 CONFIG_DIR 派生', () => {
    expect(getAuditLogPath('/cfg')).toBe(join('/cfg', 'external-access', 'audit.jsonl'))
  })

  it('AUDIT_TAIL_MAX = 200（auditTail 契约上限）', () => {
    expect(AUDIT_TAIL_MAX).toBe(200)
  })
})
