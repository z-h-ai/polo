import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import {
  managedSkillEnablementFilePath,
  managedSkillEnablementFingerprint,
  readDisabledManagedSkillSlugs,
  readManagedSkillEnablementDocument,
  setManagedSkillsRoot,
  writeManagedSkillEnablement,
} from '../managed-skill-enablement'

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab'
const WORKSPACE_A = '/tmp/ws-a'
const WORKSPACE_B = '/tmp/ws-b'

let storageRoot: string

beforeEach(() => {
  storageRoot = mkdtempSync(join(tmpdir(), 'managed-skills-'))
  setManagedSkillsRoot(storageRoot)
})

afterEach(() => {
  setManagedSkillsRoot(null)
  rmSync(storageRoot, { recursive: true, force: true })
})

describe('managed skill enablement store', () => {
  it('resolves one document per account × workspace scope', () => {
    const sameScope = managedSkillEnablementFilePath(ACCOUNT, WORKSPACE_A)
    expect(sameScope).toBe(managedSkillEnablementFilePath(ACCOUNT, `${WORKSPACE_A}/`))
    expect(sameScope).not.toBe(managedSkillEnablementFilePath(ACCOUNT, WORKSPACE_B))
    expect(sameScope).not.toBe(managedSkillEnablementFilePath(OTHER_ACCOUNT, WORKSPACE_A))
    expect(sameScope.startsWith(storageRoot)).toBe(true)
  })

  it('reads an empty document before the first write', () => {
    const document = readManagedSkillEnablementDocument(ACCOUNT, WORKSPACE_A)
    expect(document.revision).toBe(0)
    expect(document.entries).toEqual({})
    expect(readDisabledManagedSkillSlugs(ACCOUNT, WORKSPACE_A)).toEqual(new Set())
  })

  it('persists a disabled slug and bumps the revision', () => {
    const result = writeManagedSkillEnablement({
      accountId: ACCOUNT,
      workspaceRoot: WORKSPACE_A,
      slug: 'review-skill',
      source: 'workspace',
      enabled: false,
    })
    expect(result).toEqual({ ok: true, revision: 1 })
    expect(readDisabledManagedSkillSlugs(ACCOUNT, WORKSPACE_A)).toEqual(new Set(['review-skill']))
    expect(readDisabledManagedSkillSlugs(ACCOUNT, WORKSPACE_B)).toEqual(new Set())
    expect(readDisabledManagedSkillSlugs(OTHER_ACCOUNT, WORKSPACE_A)).toEqual(new Set())
  })

  it('drops the entry when a skill is re-enabled, keeping the revision monotonic', () => {
    writeManagedSkillEnablement({ accountId: ACCOUNT, workspaceRoot: WORKSPACE_A, slug: 'review-skill', source: 'workspace', enabled: false })
    const second = writeManagedSkillEnablement({ accountId: ACCOUNT, workspaceRoot: WORKSPACE_A, slug: 'review-skill', source: 'workspace', enabled: true })
    expect(second).toEqual({ ok: true, revision: 2 })
    expect(readDisabledManagedSkillSlugs(ACCOUNT, WORKSPACE_A)).toEqual(new Set())
    expect(readManagedSkillEnablementDocument(ACCOUNT, WORKSPACE_A).revision).toBe(2)
  })

  it('rejects a stale expectedRevision without mutating the document', () => {
    const first = writeManagedSkillEnablement({ accountId: ACCOUNT, workspaceRoot: WORKSPACE_A, slug: 'a', source: 'global', enabled: false })
    const conflict = writeManagedSkillEnablement({
      accountId: ACCOUNT,
      workspaceRoot: WORKSPACE_A,
      slug: 'b',
      source: 'global',
      enabled: false,
      expectedRevision: 99,
    })
    expect(conflict).toEqual({ ok: false, errorCode: 'revision_conflict', revision: first.ok ? first.revision : 0 })
    expect(readDisabledManagedSkillSlugs(ACCOUNT, WORKSPACE_A)).toEqual(new Set(['a']))
  })

  it('accepts a write when the echoed revision still matches', () => {
    const first = writeManagedSkillEnablement({ accountId: ACCOUNT, workspaceRoot: WORKSPACE_A, slug: 'a', source: 'global', enabled: false })
    if (!first.ok) throw new Error('expected first write to succeed')
    const second = writeManagedSkillEnablement({
      accountId: ACCOUNT,
      workspaceRoot: WORKSPACE_A,
      slug: 'b',
      source: 'project',
      enabled: false,
      expectedRevision: first.revision,
    })
    expect(second).toEqual({ ok: true, revision: first.revision + 1 })
    expect(readDisabledManagedSkillSlugs(ACCOUNT, WORKSPACE_A)).toEqual(new Set(['a', 'b']))
  })

  it('falls back to the empty document for unreadable files', () => {
    const filePath = managedSkillEnablementFilePath(ACCOUNT, WORKSPACE_A)
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, '{ not json', { mode: 0o600 })
    expect(readManagedSkillEnablementDocument(ACCOUNT, WORKSPACE_A).revision).toBe(0)
    expect(readDisabledManagedSkillSlugs(ACCOUNT, WORKSPACE_A)).toEqual(new Set())
  })

  it('moves the fingerprint even when mtime and size repeat across writes (M2)', () => {
    const filePath = managedSkillEnablementFilePath(ACCOUNT, WORKSPACE_A)
    // rev 1: one 12-char slug disabled.
    writeManagedSkillEnablement({ accountId: ACCOUNT, workspaceRoot: WORKSPACE_A, slug: 'review-skill', source: 'workspace', enabled: false })
    // 首次读取前把文档 mtime 钉到整秒：Linux 整毫秒 FS 的 mtimeMs 浮点往返
    // （mtimeMs→/1000→utimesSync→statSync）约半数截断回前一毫秒（审查容器
    // 实录 141/300 失配；run cnb-76e-1kb47pr8l）——整秒值无亚秒可截，回拨
    // 同一整秒值精确往返（容器 1500/1500 实证）。mtime+size 碰撞复现目的不变。
    const pinnedMs = Math.floor(Date.now() / 1000) * 1000
    utimesSync(filePath, pinnedMs / 1000, pinnedMs / 1000)
    const stale = managedSkillEnablementFingerprint(ACCOUNT, WORKSPACE_A)
    const staleStats = statSync(filePath)
    expect(staleStats.mtimeMs).toBe(pinnedMs)
    // rev 2 empties the document, rev 3 disables another 12-char slug: same
    // byte length as rev 1. 回拨到同一整秒，复现 mtime+size 碰撞（mtime+size
    // -only 键会漏）。
    writeManagedSkillEnablement({ accountId: ACCOUNT, workspaceRoot: WORKSPACE_A, slug: 'review-skill', source: 'workspace', enabled: true })
    writeManagedSkillEnablement({ accountId: ACCOUNT, workspaceRoot: WORKSPACE_A, slug: 'rival-skillx', source: 'workspace', enabled: false })
    utimesSync(filePath, pinnedMs / 1000, pinnedMs / 1000)
    const repeated = statSync(filePath)
    expect(repeated.mtimeMs).toBe(pinnedMs)
    // size 相等是「mtime+size 碰撞」复现的前提——不钉住它，指纹变化可能被
    // 归因到 size 差异而非碰撞（审查 P2-5）。
    expect(repeated.size).toBe(staleStats.size)
    expect(managedSkillEnablementFingerprint(ACCOUNT, WORKSPACE_A)).not.toBe(stale)
    expect(readDisabledManagedSkillSlugs(ACCOUNT, WORKSPACE_A)).toEqual(new Set(['rival-skillx']))
  })
})
