/**
 * POO-260 批 3 真机修复（P1-②）— 统一记忆客户端解析器（session-funnel）：
 *
 * 真机缺陷：remember 报「未登录，个人记忆通道不可用」而同轮 forget 成功、
 * 后台提取同轮成功——三条路径各自独立跑 `ensureValidTokens`（admin 会话
 * 快照 capture/isCurrent 是异步两步），快照在轮中过渡时一个调用方拿到
 * tokens:null 而另一个成功＝同轮判定分裂（api-error.json 有 401 佐证）。
 *
 * 修复＝每 (accountId, productSpaceId) 单飞＋成功 TTL 缓存，全部调用方
 * （facade remember/forget/search、提取排水、迁移、开关刷新）经同一解析面：
 * - 并发同 scope → 单飞共享一次工厂调用（同轮判定一致）；
 * - **null 绝不缓存**（瞬态失败下一调用立即可重试，不放大）；
 * - TTL 内成功解析不重复进工厂（同轮时间邻域内判定一致）；
 * - TTL 过后重新解析（bearer 刷新节奏不变）；
 * - 工厂换装清空单飞与缓存（不跨工厂串）。
 *
 * `getMemoryAdminSessionFactory()` 返回的工厂经统一解析面——SessionManager
 * 的 facade/提取/迁移、开关刷新、first-run 首识写入全部自动同源。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

import {
  getMemoryAdminSessionFactory,
  resolveMemoryAdminClient,
  resetMemoryAdminClientResolverForTests,
  setMemoryClientResolverTtlForTests,
  setMemoryAdminSessionFactory,
  type MemoryAdminSessionFactory,
} from './session-funnel.ts'
import type { MemoryAdminClient } from '@polo-ai/shared/admin/memory-admin-client'

const SCOPE = { accountId: 'acc-resolver', productSpaceId: 'space-resolver' }

let factoryCalls = 0
let factoryScript: (() => Promise<MemoryAdminClient | null>) | null = null

const fakeClient = { marker: 'client' } as unknown as MemoryAdminClient

function installFactory(): void {
  const impl: MemoryAdminSessionFactory = async scope => {
    factoryCalls += 1
    void scope
    return factoryScript ? factoryScript() : fakeClient
  }
  setMemoryAdminSessionFactory(impl)
}

beforeEach(() => {
  factoryCalls = 0
  factoryScript = null
  setMemoryClientResolverTtlForTests(null)
  resetMemoryAdminClientResolverForTests()
  installFactory()
})

afterEach(() => {
  setMemoryAdminSessionFactory(null)
  setMemoryClientResolverTtlForTests(null)
  resetMemoryAdminClientResolverForTests()
})

describe('POO-260 批 3 真机修复 P1-② — 统一记忆客户端解析器', () => {
  it('并发同 scope 调用单飞：工厂只调一次（同轮判定一致）', async () => {
    // 工厂慢一点模拟 ensureValidTokens 的异步窗口。
    factoryScript = async () => {
      await new Promise(resolve => setTimeout(resolve, 15))
      return fakeClient
    }
    const [a, b, c] = await Promise.all([
      resolveMemoryAdminClient(SCOPE),
      resolveMemoryAdminClient(SCOPE),
      resolveMemoryAdminClient(SCOPE),
    ])
    expect(factoryCalls).toBe(1)
    expect(a).toBe(fakeClient)
    expect(b).toBe(fakeClient)
    expect(c).toBe(fakeClient)
  })

  it('null 绝不缓存：瞬态「未登录」下一调用立即重试（真机 turn6 失败 turn7 自愈的反面）', async () => {
    // 第一次工厂解析失败（会话快照过渡）→ null；紧接着第二次成功。
    factoryScript = async () => (factoryCalls === 1 ? null : fakeClient)
    const first = await resolveMemoryAdminClient(SCOPE)
    expect(first).toBeNull()
    const second = await resolveMemoryAdminClient(SCOPE)
    expect(second).toBe(fakeClient)
    expect(factoryCalls).toBe(2)
  })

  it('TTL 内成功解析不重复进工厂（同轮时间邻域判定一致）', async () => {
    await resolveMemoryAdminClient(SCOPE)
    await resolveMemoryAdminClient(SCOPE)
    await resolveMemoryAdminClient(SCOPE)
    expect(factoryCalls).toBe(1)
  })

  it('TTL 过后重新解析（bearer 刷新节奏不变；TTL 0＝每次都重解析）', async () => {
    setMemoryClientResolverTtlForTests(0)
    await resolveMemoryAdminClient(SCOPE)
    await resolveMemoryAdminClient(SCOPE)
    expect(factoryCalls).toBe(2)
  })

  it('getMemoryAdminSessionFactory 返回的工厂经同一解析面（SessionManager 各路径自动同源）', async () => {
    const wrapped = getMemoryAdminSessionFactory()
    expect(wrapped).not.toBeNull()
    const [a, b] = await Promise.all([wrapped!(SCOPE), wrapped!(SCOPE)])
    expect(factoryCalls).toBe(1)
    expect(a).toBe(fakeClient)
    expect(b).toBe(fakeClient)
  })

  it('工厂换装清空单飞与缓存（不跨工厂串客户端）', async () => {
    await resolveMemoryAdminClient(SCOPE)
    expect(factoryCalls).toBe(1)
    // 换装：新工厂脚本返回不同客户端。
    const otherClient = { marker: 'other' } as unknown as MemoryAdminClient
    setMemoryAdminSessionFactory(async () => {
      factoryCalls += 1
      return otherClient
    })
    const next = await resolveMemoryAdminClient(SCOPE)
    expect(next).toBe(otherClient)
  })

  it('工厂未装配（CLI/测试缺省）→ null（语义不变）', async () => {
    setMemoryAdminSessionFactory(null)
    const result = await resolveMemoryAdminClient(SCOPE)
    expect(result).toBeNull()
  })
})
