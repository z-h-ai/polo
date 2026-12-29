import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

// The seam reads window.electronAPI — register Happy DOM when this file is
// the first in the bun process to need a window (same guard as the isolated
// interaction files; .test.ts files usually run alone here).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
import {
  __resetProjectArchiveCapabilityForTests,
  normalizeArchivedRow,
  parseArchivedMonthDay,
  probeProjectArchiveCapability,
  projectArchiveRoleCanManage,
  splitProjectDirectoryByArchive,
  unarchiveFailureCopy,
} from '../project-archive'
import type { ProjectDirectoryEntry } from '../project-directory'
import { encodeRpcErrorCodeInMessage } from '../../../shared/rpc-error-bridge'

/**
 * POO-537 — the project-archive lib's PURE helpers and the C-02 capability
 * probe, in a mock-free unit lane (the isolated UI lane mocks this whole
 * module, so the real seam behavior lives here):
 * - the 项目管理员 role gate (owner/manager; C10 personal owner);
 * - the active/archived partition (无键即未归档; newest archive first);
 * - the literal M 月 D 日 parse (never `new Date('YYYY-MM-DD')`);
 * - the capability probe: `contractVersion === 'poo205-contract-r4'` =
 *   served, cached per account+space; a frozen body, a missing bridge and a
 *   failure all read as not-served (C-02 keeps every entry hidden).
 * POO-586 review fix (P0-1): the shared 取消归档 failure copy — the coded-403
 * fork HomePage and the TopBar badge executor must speak identically.
 */

function entry(overrides: Partial<ProjectDirectoryEntry>): ProjectDirectoryEntry {
  return {
    id: 'pj-x',
    name: '项目甲',
    role: 'member',
    organizationEnterpriseId: 'ent-1',
    organizationProductSpaceId: 'sp-1',
    ...overrides,
  }
}

describe('POO-537 project-archive 纯函数', () => {
  it('projectArchiveRoleCanManage: manager/owner 管理归档，member 不行（D3 + C10 个人项目所有者）', () => {
    expect(projectArchiveRoleCanManage('manager')).toBe(true)
    expect(projectArchiveRoleCanManage('owner')).toBe(true)
    expect(projectArchiveRoleCanManage('member')).toBe(false)
  })

  it('unarchiveFailureCopy: coded prj_forbidden/forbidden → 管理员文案，其余 → 通用文案（HOME5-A-07/A-13）', () => {
    const translate = (key: string) => (key === 'home.projects.archivedRestoreAdminHint' ? '恢复需联系管理员' : '取消归档失败，请稍后重试')
    expect(unarchiveFailureCopy(new Error(encodeRpcErrorCodeInMessage('prj_forbidden', 'forbidden')), translate)).toBe('恢复需联系管理员')
    expect(unarchiveFailureCopy(new Error(encodeRpcErrorCodeInMessage('forbidden', 'forbidden')), translate)).toBe('恢复需联系管理员')
    expect(unarchiveFailureCopy(new Error('transport down'), translate)).toBe('取消归档失败，请稍后重试')
    expect(unarchiveFailureCopy('not an error object', translate)).toBe('取消归档失败，请稍后重试')
  })

  it('splitProjectDirectoryByArchive: 无 archivedAt 的行全部视为未归档（D9 后台未上线同效），已归档按时间从新到旧', () => {
    const { active, archived } = splitProjectDirectoryByArchive([
      entry({ id: 'a1', name: '甲' }),
      entry({ id: 'a2', archivedAt: '2026-01-05T00:00:00Z', name: '旧归档' }),
      entry({ id: 'a3', archivedAt: '2026-12-01T00:00:00Z', name: '新归档' }),
      entry({ id: 'a4', archivedAt: undefined, name: '乙' }),
    ])
    expect(active.map(e => e.id)).toEqual(['a1', 'a4'])
    // newest archive first; a stamp that cannot parse sinks below dated rows.
    expect(archived.map(e => e.id)).toEqual(['a3', 'a2'])
  })

  it('parseArchivedMonthDay: 字面解析 YYYY-MM-DD 前缀（绝不过 new Date——西时区不偏日）', () => {
    expect(parseArchivedMonthDay('2026-03-01')).toEqual({ month: 3, day: 1 })
    expect(parseArchivedMonthDay('2026-12-31T23:30:00+08:00')).toEqual({ month: 12, day: 31 })
    expect(parseArchivedMonthDay('not-a-date')).toBeNull()
    expect(parseArchivedMonthDay('2026-13-01')).toBeNull()
    expect(parseArchivedMonthDay(undefined)).toBeNull()
  })

  it('normalizeArchivedRow：行归一化（无 archivedAt 的行丢弃、enterprise id 容错、回退空间 id）', () => {
    expect(normalizeArchivedRow({ id: 'pj-1', name: '甲', myRole: 'manager', archivedAt: '2026-12-20T00:00:00Z', organizationProductSpaceId: 'sp' }, 'sp'))
      .toMatchObject({ id: 'pj-1', role: 'manager', archivedAt: '2026-12-20T00:00:00Z' })
    // null/absent archivedAt → null（无事实不造数，P4）
    expect(normalizeArchivedRow({ id: 'pj-2', name: '乙', archivedAt: null, organizationProductSpaceId: 'sp' }, 'sp')).toBeNull()
    expect(normalizeArchivedRow({ id: 'pj-3', name: '丙', organizationProductSpaceId: 'sp' }, 'sp')).toBeNull()
    // 缺 organizationProductSpaceId → 回退调用方的空间 id
    expect(normalizeArchivedRow({ id: 'pj-4', name: '丁', archivedAt: '2026-01-01T00:00:00Z' }, 'sp-fallback'))
      .toMatchObject({ organizationProductSpaceId: 'sp-fallback' })
    // 非法/缺失角色 → member（最保守）
    expect(normalizeArchivedRow({ id: 'pj-5', name: '戊', myRole: 'wizard', archivedAt: '2026-01-01T00:00:00Z', organizationProductSpaceId: 'sp' }, 'sp'))
      .toMatchObject({ role: 'member' })
    expect(normalizeArchivedRow({ id: 'pj-6', name: '己', archivedAt: '2026-01-01T00:00:00Z', organizationProductSpaceId: 'sp' }, 'sp'))
      .toMatchObject({ role: 'member' })
  })
})

describe('POO-537 C-02 能力探测（pm:listArchivedProjects 的 contractVersion 判定）', () => {
  /** The seam reads window.electronAPI loosely (a stale preload may lack the
   * new bridges), so the tests stub it through the same loose shape. */
  type LooseElectron = { pmListArchivedProjects?: unknown }
  const loose = (): LooseElectron => {
    if (typeof (window as unknown as { electronAPI?: LooseElectron }).electronAPI !== 'object') {
      (window as unknown as { electronAPI: LooseElectron }).electronAPI = {}
    }
    return (window as unknown as { electronAPI: LooseElectron }).electronAPI!
  }
  afterEach(() => {
    __resetProjectArchiveCapabilityForTests()
    delete loose().pmListArchivedProjects
  })

  it('r4 应答即可用，且判定按账号+空间缓存（第二次调用不再触桥）', async () => {
    let hits = 0
    loose().pmListArchivedProjects = async () => {
      hits += 1
      return { contractVersion: 'poo205-contract-r4', projects: [] }
    }
    const scope = { accountId: 'acc-c', productSpaceId: 'sp-c' }
    expect(await probeProjectArchiveCapability(scope)).toBe(true)
    expect(await probeProjectArchiveCapability(scope)).toBe(true)
    expect(hits).toBe(1)
  })

  it('冻结 r1 体 → 不可用（确定判定，缓存）；缺桥 → 不可用；失败 → 本次不可用但不缓存（下次挂载重试，不钉死）', async () => {
    // Frozen r1 body — the definitive「不支持」verdict, cached.
    loose().pmListArchivedProjects = async () => ({ contractVersion: 'poo205-contract-r1', projects: [] })
    expect(await probeProjectArchiveCapability({ accountId: 'acc-r1', productSpaceId: 'sp' })).toBe(false)
    // Missing bridge.
    delete loose().pmListArchivedProjects
    expect(await probeProjectArchiveCapability({ accountId: 'acc-nob', productSpaceId: 'sp' })).toBe(false)
    // Transport failure → false NOW, not cached: the same scope retries and,
    // once the wire recovers, IS served.
    let throws = true
    loose().pmListArchivedProjects = async () => {
      if (throws) throw new Error('transport down')
      return { contractVersion: 'poo205-contract-r4', projects: [] }
    }
    const scope = { accountId: 'acc-fail', productSpaceId: 'sp' }
    expect(await probeProjectArchiveCapability(scope)).toBe(false)
    throws = false
    expect(await probeProjectArchiveCapability(scope)).toBe(true)
  })
})
