import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createManagedSession, SessionManager } from '../SessionManager.ts'
import {
  PENDING_SHARE_REVOKES_DIR_NAME,
  PendingShareRevokeQueue,
  pendingShareRevokeFilePath,
  readPendingShareRevokeRecord,
  resolvePendingShareRevokesRoot,
} from '../pending-share-revokes.ts'
import { getSessionFilePath, readSessionHeader, writeSessionJsonl } from '@polo-ai/shared/sessions'
import type { StoredSession } from '@polo-ai/shared/sessions'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../../runtime/product-space-executions'
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '../../handlers/rpc/trusted-product-space-account'

// POO-432 (BUG-001) — deleteSession × share-revoke queue integration.
//
// A LOCAL stub viewer (127.0.0.1, Bun.serve, in-memory shares) plus a TEMP
// POLO_AI_CONFIG_DIR: every revoke here goes to the stub via
// POLO_AI_VIEWER_URL (allowed because the run is unpackaged and the origin is
// loopback) and every pending-revoke record lands in the temp config dir.
// NOTHING in this file may reach the production share service
// (app.polo.z-h-ai.com) or write into the real ~/.polo-ai.
//
// Scenarios (plan 测试一节):
//   (a) online 204 → storage deleted, no record left
//   (b) offline 503 → delete completes, record holds the token, stub saw 1
//       DELETE; a NEW SessionManager flush re-sends the SAME token and the
//       record disappears (offline → retry)
//   (c) 404 (share forgotten) → record disappears
//   (d) unshared session → no record, no request
//   (e) persist failure + offline → deleteSession refuses BEFORE declaring;
//       session stays listed, file + token intact, no tombstone record
//   (f) persist failure + online → immediate revoke settles it, delete
//       proceeds, no residual record
//   (g) persist failure + DELETE lies 404 while GET read-back returns 200 →
//       the immediate revoke does NOT settle (queue's runRevokeRound shared
//       by the fallback) → deletion refuses, session + token stay
//   (h) persist failure + DELETE 404 confirmed by GET read-back 404 →
//       settles, delete proceeds, no residual record
//   (i) directory fsync fails (best-effort write tail) → enqueue still
//       resolves, record counts as persisted, offline delete completes and
//       leaves the retry record

const TEST_ACCOUNT_ID = 'account-rvk'
const TEST_SPACE_ID = 'space-personal'

interface StubDeleteLog {
  shareId: string
  status: number
  /** 测试内存专用：用于断言「第 2 次 DELETE 带同一令牌」。不进任何产品日志。 */
  token: string | null
}

function createStubViewer(): {
  origin: string
  stop: () => void
  setOffline: (offline: boolean) => void
  /** DELETE 谎报 404 但分享仍在服务（GET 读回 200）——网关/部署窗口的残余风险模拟。 */
  setDeleteSays404: (value: boolean) => void
  forget: (shareId: string) => void
  addShare: (shareId: string, writeToken: string) => void
  deletes: StubDeleteLog[]
  resetDeletes: () => void
} {
  const shares = new Map<string, { writeToken: string }>()
  let shareCounter = 0
  let offline = false
  let deleteSays404 = false
  const deletes: StubDeleteLog[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      const createMatch = url.pathname === '/s/api' && request.method === 'POST'
      if (createMatch) {
        shareCounter++
        const id = `share${String(shareCounter).padStart(12, '0')}`
        const writeToken = `stok-${shareCounter}-${Date.now()}`
        shares.set(id, { writeToken })
        return Response.json({ id, url: `${url.origin}/s/${id}`, writeToken }, { status: 201 })
      }
      const match = url.pathname.match(/^\/s\/api\/([A-Za-z0-9_-]+)$/)
      if (match) {
        const shareId = match[1]!
        // 读回确认通道（与生产 apps/public-api 一致：GET 无需令牌、存在 200、缺失 404）
        if (request.method === 'GET') {
          if (!shares.has(shareId)) return new Response(null, { status: 404 })
          return Response.json({ id: shareId, payload: {} }, { status: 200 })
        }
        if (request.method === 'DELETE') {
          if (offline) {
            deletes.push({ shareId, status: 503, token: request.headers.get('X-Polo-Share-Token') })
            return new Response(null, { status: 503 })
          }
          if (deleteSays404) {
            // 谎报 404：分享仍在（GET 读回 200），与真被删区分开
            deletes.push({ shareId, status: 404, token: request.headers.get('X-Polo-Share-Token') })
            return new Response(null, { status: 404 })
          }
          const share = shares.get(shareId)
          if (!share) {
            deletes.push({ shareId, status: 404, token: request.headers.get('X-Polo-Share-Token') })
            return new Response(null, { status: 404 })
          }
          const token = request.headers.get('X-Polo-Share-Token')
          if (token !== share.writeToken) {
            deletes.push({ shareId, status: 401, token })
            return Response.json({ error: 'A valid write token is required' }, { status: 401 })
          }
          shares.delete(shareId)
          deletes.push({ shareId, status: 204, token })
          return new Response(null, { status: 204 })
        }
      }
      return new Response('not found', { status: 404 })
    },
  })
  return {
    origin: server.url.origin,
    stop: () => server.stop(true),
    setOffline: (value: boolean) => {
      offline = value
    },
    setDeleteSays404: (value: boolean) => {
      deleteSays404 = value
    },
    forget: (shareId: string) => {
      shares.delete(shareId)
    },
    addShare: (shareId: string, writeToken: string) => {
      shares.set(shareId, { writeToken })
    },
    deletes,
    resetDeletes: () => {
      deletes.length = 0
    },
  }
}

async function waitForCondition(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitForCondition timed out')
    await new Promise((r) => setTimeout(r, 25))
  }
}

describe('deleteSession × share-revoke queue (local stub viewer + temp config dir)', () => {
  let workspaceRoot: string
  let configDir: string
  let sm: InstanceType<typeof SessionManager>
  let stub: ReturnType<typeof createStubViewer>
  const seededSessionIds = new Set<string>()
  const ORIGINAL_ENV = {
    POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR,
    POLO_AI_VIEWER_URL: process.env.POLO_AI_VIEWER_URL,
    POLO_AI_IS_PACKAGED: process.env.POLO_AI_IS_PACKAGED,
  }

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'sm-share-revoke-ws-'))
    configDir = mkdtempSync(join(tmpdir(), 'sm-share-revoke-cfg-'))
    stub = createStubViewer()
    // 覆盖入口：未打包（POLO_AI_IS_PACKAGED 不为 true/1）+ 回环 origin 才生效
    process.env.POLO_AI_CONFIG_DIR = configDir
    process.env.POLO_AI_VIEWER_URL = stub.origin
    delete process.env.POLO_AI_IS_PACKAGED
    sm = new SessionManager()
    setTestRuntimeFences()
    sm.setEventSink(((_channel: string, _target: unknown, _event: Record<string, unknown>) => {}) as never)
  })

  afterEach(async () => {
    // 等待可能在途的定时器/冲刷，避免下一个用例的 env 改动被读到
    sm.stopPendingShareRevokes?.()
    const queue = (sm as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue
    for (const id of seededSessionIds) {
      try { queue.cancel(id) } catch { /* ignore */ }
    }
    seededSessionIds.clear()
    await new Promise((r) => setTimeout(r, 650))
    stub.stop()
    // (e)(f) 可能把配置目录设成只读——先恢复权限再清理
    try { chmodSync(configDir, 0o700) } catch { /* already gone */ }
    rmSync(workspaceRoot, { recursive: true, force: true })
    rmSync(configDir, { recursive: true, force: true })
    if (ORIGINAL_ENV.POLO_AI_CONFIG_DIR === undefined) delete process.env.POLO_AI_CONFIG_DIR
    else process.env.POLO_AI_CONFIG_DIR = ORIGINAL_ENV.POLO_AI_CONFIG_DIR
    if (ORIGINAL_ENV.POLO_AI_VIEWER_URL === undefined) delete process.env.POLO_AI_VIEWER_URL
    else process.env.POLO_AI_VIEWER_URL = ORIGINAL_ENV.POLO_AI_VIEWER_URL
    if (ORIGINAL_ENV.POLO_AI_IS_PACKAGED === undefined) delete process.env.POLO_AI_IS_PACKAGED
    else process.env.POLO_AI_IS_PACKAGED = ORIGINAL_ENV.POLO_AI_IS_PACKAGED
  })

  afterAll(() => {
    resetTestRuntimeFences()
  })

  function setTestRuntimeFences() {
    setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpace(TEST_SPACE_ID)
    setTrustedProductSpaceAccountProvider(async () => TEST_ACCOUNT_ID)
  }

  function resetTestRuntimeFences() {
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
  }

  function seedSharedSession(sessionId: string): { managed: ReturnType<typeof createManagedSession>; token: string; sharedId: string } {
    const sharedId = 'rvkshare000001'
    const token = `tok-${sessionId}`
    // stub 里预建对应分享：DELETE 才会走到令牌比对与 204
    stub.addShare(sharedId, token)
    const filePath = getSessionFilePath(workspaceRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: workspaceRoot,
      name: 'shared session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [] as unknown as StoredSession['messages'],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, contextTokens: 0 },
      sharedUrl: `${stub.origin}/s/${sharedId}`,
      sharedId,
      sharedWriteToken: token,
    } as StoredSession
    writeSessionJsonl(filePath, stored)

    const managed = createManagedSession(
      { id: sessionId, name: stored.name, createdAt: stored.createdAt },
      {
        id: 'ws_test',
        name: 'Test Workspace',
        rootPath: workspaceRoot,
        createdAt: Date.now(),
      } as never,
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    ;(managed as unknown as { sharedId?: string }).sharedId = sharedId
    ;(managed as unknown as { sharedUrl?: string }).sharedUrl = stored.sharedUrl
    ;(managed as unknown as { sharedWriteToken?: string }).sharedWriteToken = token
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    seededSessionIds.add(sessionId)
    return { managed, token, sharedId }
  }

  function seedUnsharedSession(sessionId: string): ReturnType<typeof createManagedSession> {
    const filePath = getSessionFilePath(workspaceRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: workspaceRoot,
      name: 'plain session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [] as unknown as StoredSession['messages'],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, contextTokens: 0 },
    } as StoredSession
    writeSessionJsonl(filePath, stored)
    const managed = createManagedSession(
      { id: sessionId, name: stored.name, createdAt: stored.createdAt },
      {
        id: 'ws_test',
        name: 'Test Workspace',
        rootPath: workspaceRoot,
        createdAt: Date.now(),
      } as never,
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    seededSessionIds.add(sessionId)
    return managed
  }

  function recordPath(shareId: string): string {
    // 队列在调用时解析 POLO_AI_CONFIG_DIR，落盘根是 <configDir>/pending-share-revokes
    return pendingShareRevokeFilePath(resolvePendingShareRevokesRoot(configDir), shareId)
  }

  /**
   * 真实失败注入（审查修正项 4/7）：不再手写 mock 替换队列——在配置目录下放
   * 一个名为 pending-share-revokes 的普通文件，让真实 enqueue 的 mkdir 以
   * EEXIST 失败。对 root 与 Windows 都成立，不依赖 chmod 语义。返回恢复函数，
   * 测试结束必须恢复，否则 afterEach 的 rmSync 无法清目录。
   */
  function installPersistFailure(): () => void {
    writeFileSync(join(configDir, PENDING_SHARE_REVOKES_DIR_NAME), '', { mode: 0o600 })
    return () => {
      try {
        unlinkSync(join(configDir, PENDING_SHARE_REVOKES_DIR_NAME))
      } catch {
        /* already gone */
      }
    }
  }

  /**
   * 复检项中 1 的注入：换上一个真实队列，仅注入目录 fsync 抛错（写入的尽力
   * 而为尾部）。enqueue 必须照常 resolve，记录视为已落盘。
   */
  function installQueueWithFailingDirSync(target: SessionManager): void {
    ;(target as unknown as { pendingShareRevokesQueue: PendingShareRevokeQueue | null }).pendingShareRevokesQueue =
      new PendingShareRevokeQueue({
        write: {
          syncDirectory: async () => {
            throw new Error('EIO: injected directory fsync failure')
          },
        },
      })
  }

  it('(a) 在线 204：存储删除，无待撤销记录', async () => {
    const { sharedId } = seedSharedSession('rvk-online')
    await sm.deleteSession('rvk-online')

    expect((sm as unknown as { sessions: Map<string, unknown> }).sessions.has('rvk-online')).toBe(false)
    expect(existsSync(getSessionFilePath(workspaceRoot, 'rvk-online'))).toBe(false)
    expect(existsSync(recordPath(sharedId))).toBe(false)
    const deleteLog = stub.deletes.filter((d) => d.shareId === sharedId)
    expect(deleteLog.length).toBe(1)
    expect(deleteLog[0]?.status).toBe(204)
  })

  it('(b) 断网 503：真实分享落盘 → 新建 SessionManager 水合 → 删除完成、记录含令牌；冲刷后记录消失且带同一令牌', async () => {
    // 审查修正项 4(b)：不再往内存 map 塞分享状态。走真实路径：
    // ① 未分享会话文件落盘；② sm.shareToViewer 经 stub 真实分享（ managed 拿到
    // sharedId/令牌并由 updateSessionMetadata 落盘）；③ 全新 SessionManager 用
    // 启动同款 loadSessionsFromDisk 从磁盘水合；④ 在水合出的记录上删除。
    const sessionId = 'rvk-offline'
    seedUnsharedSession(sessionId)
    const shareResult = await sm.shareToViewer(sessionId)
    expect(shareResult.success).toBe(true)
    const shared = (sm as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId) as unknown as { sharedId: string; sharedWriteToken: string }
    const sharedId = shared.sharedId
    const token = shared.sharedWriteToken
    expect(sharedId).toBeTruthy()
    expect(token).toBeTruthy()
    expect(stub.deletes.length).toBe(0) // 分享是 POST，不产生 DELETE

    stub.setOffline(true)
    const workspace = {
      id: 'ws_test',
      name: 'Test Workspace',
      rootPath: workspaceRoot,
      createdAt: Date.now(),
    } as never
    const sm2 = new SessionManager({ workspace })
    try {
      // 启动同款水合（loadSessionsFromDisk）：分享字段必须从磁盘上来
      ;(sm2 as unknown as { loadSessionsFromDisk(): void }).loadSessionsFromDisk()
      const hydrated = (sm2 as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId) as unknown as { sharedId?: string; sharedWriteToken?: string }
      expect(hydrated?.sharedId).toBe(sharedId)
      expect(hydrated?.sharedWriteToken).toBe(token)

      await sm2.deleteSession(sessionId)

      // 删除正常完成
      expect((sm2 as unknown as { sessions: Map<string, unknown> }).sessions.has(sessionId)).toBe(false)
      expect(existsSync(getSessionFilePath(workspaceRoot, sessionId))).toBe(false)
      // stub 收到 1 次 DELETE（503）
      expect(stub.deletes.filter((d) => d.shareId === sharedId)).toEqual([{ shareId: sharedId, status: 503, token }])
      // 记录落盘，含令牌，权限 0600
      expect(existsSync(recordPath(sharedId))).toBe(true)
      const record = await readPendingShareRevokeRecord(resolvePendingShareRevokesRoot(configDir), sharedId)
      expect(record?.writeToken).toBe(token)
      expect(record?.shareId).toBe(sharedId)
      expect(statSync(recordPath(sharedId)).mode & 0o777).toBe(0o600)
      expect(existsSync(join(configDir, PENDING_SHARE_REVOKES_DIR_NAME))).toBe(true)

      // 启动冲刷把记录重发出去（同一令牌），随后记录消失
      stub.setOffline(false)
      stub.resetDeletes()
      sm2.startPendingShareRevokes()
      await waitForCondition(() => !existsSync(recordPath(sharedId)))
      const second = stub.deletes.filter((d) => d.shareId === sharedId)
      expect(second.length).toBe(1)
      expect(second[0]?.status).toBe(204)
      expect(second[0]?.token).toBe(token)
    } finally {
      sm2.stopPendingShareRevokes()
      try {
        ;((sm2 as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue).cancel(sessionId)
      } catch { /* ignore */ }
    }
  })

  it('(c) 分享已不存在（404）：冲刷后记录消失', async () => {
    const { sharedId, token } = seedSharedSession('rvk-forgotten')
    stub.setOffline(true)
    await sm.deleteSession('rvk-forgotten')
    expect(existsSync(recordPath(sharedId))).toBe(true)

    stub.forget(sharedId)
    stub.setOffline(false)
    const sm2 = new SessionManager()
    sm2.startPendingShareRevokes()
    try {
      await waitForCondition(() => !existsSync(recordPath(sharedId)))
      const deleteLog = stub.deletes.filter((d) => d.shareId === sharedId)
      // 第 2 次 DELETE（本次冲刷）返回 404，终结记录
      expect(deleteLog[deleteLog.length - 1]?.status).toBe(404)
      expect(deleteLog[deleteLog.length - 1]?.token).toBe(token)
    } finally {
      sm2.stopPendingShareRevokes()
    }
  })

  it('(d) 未分享会话：无记录、无请求', async () => {
    seedUnsharedSession('rvk-plain')
    stub.resetDeletes()
    await sm.deleteSession('rvk-plain')

    expect((sm as unknown as { sessions: Map<string, unknown> }).sessions.has('rvk-plain')).toBe(false)
    expect(existsSync(join(configDir, PENDING_SHARE_REVOKES_DIR_NAME))).toBe(false)
    expect(stub.deletes.length).toBe(0)
  })

  it('(e) 落盘失败（pending-share-revokes 被普通文件占位）+ 断网：声明前拒绝，会话仍在列表，文件与令牌完好，无墓碑', async () => {
    const { sharedId, token } = seedSharedSession('rvk-persist-fail')
    stub.setOffline(true)
    const restore = installPersistFailure()

    // 注入有效性自证：占位普通文件让真实 enqueue 的 mkdir 以 EEXIST 失败
    //（对 root 与 Windows 都成立，不依赖 chmod 语义）
    await expect(
      new PendingShareRevokeQueue({ rootDir: resolvePendingShareRevokesRoot(configDir) }).enqueue({ shareId: sharedId, writeToken: token }),
    ).rejects.toThrow(/EEXIST/)

    let errorMessage: string | null = null
    try {
      await sm.deleteSession('rvk-persist-fail')
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error)
    } finally {
      restore()
    }
    expect(errorMessage).not.toBeNull()
    expect(errorMessage).toContain('did not settle')

    // 会话仍在列表（未声明删除）
    const managed = (sm as unknown as { sessions: Map<string, unknown> }).sessions.get('rvk-persist-fail') as unknown as { questionLifecycleTombstone?: unknown } | undefined
    expect(managed).toBeDefined()
    expect(managed?.questionLifecycleTombstone).toBeUndefined()
    // 文件与令牌完好
    const header = readSessionHeader(getSessionFilePath(workspaceRoot, 'rvk-persist-fail'))
    expect(header?.sharedWriteToken).toBe(token)
    expect(header?.sharedId).toBe(sharedId)
    // 真实 enqueue 失败：无墓碑记录
    expect(existsSync(recordPath(sharedId))).toBe(false)
    // 立即撤销试了一次（断网 503），未终结
    expect(stub.deletes.filter((d) => d.shareId === sharedId)).toEqual([{ shareId: sharedId, status: 503, token }])
    // 错误信息不含令牌
    expect(errorMessage).not.toContain(token)
  })

  it('(f) 落盘失败（pending-share-revokes 被普通文件占位）+ 在线：立即撤销终结，照常删除，无残留记录', async () => {
    const { sharedId, token } = seedSharedSession('rvk-persist-ok')
    stub.setOffline(false)
    const restore = installPersistFailure()

    await sm.deleteSession('rvk-persist-ok')
    restore()

    // 真实 enqueue 失败 → 立即撤销 204 终结 → 照常删除，无残留记录
    expect(existsSync(recordPath(sharedId))).toBe(false)
    expect((sm as unknown as { sessions: Map<string, unknown> }).sessions.has('rvk-persist-ok')).toBe(false)
    expect(existsSync(getSessionFilePath(workspaceRoot, 'rvk-persist-ok'))).toBe(false)
    expect(stub.deletes.filter((d) => d.shareId === sharedId)).toEqual([{ shareId: sharedId, status: 204, token }])
  })

  it('(g) 落盘失败 + DELETE 谎报 404 而 GET 读回 200：立即撤销未终结，声明前拒绝删除，会话与令牌保留', async () => {
    const { sharedId, token } = seedSharedSession('rvk-persist-404live')
    stub.setDeleteSays404(true) // 分享仍在服务（GET 读回 200），DELETE 却 404
    const restore = installPersistFailure()

    let errorMessage: string | null = null
    try {
      await sm.deleteSession('rvk-persist-404live')
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error)
    } finally {
      restore()
      stub.setDeleteSays404(false)
    }
    expect(errorMessage).not.toBeNull()

    // 回退路径与队列共用同一轮判定：404 + GET 200 ≠ 终结 → 声明前抛错
    expect(stub.deletes.filter((d) => d.shareId === sharedId)).toEqual([{ shareId: sharedId, status: 404, token }])
    // 会话仍在列表（未声明删除），文件与令牌完好
    const managed = (sm as unknown as { sessions: Map<string, unknown> }).sessions.get('rvk-persist-404live') as unknown as { questionLifecycleTombstone?: unknown } | undefined
    expect(managed).toBeDefined()
    expect(managed?.questionLifecycleTombstone).toBeUndefined()
    const header = readSessionHeader(getSessionFilePath(workspaceRoot, 'rvk-persist-404live'))
    expect(header?.sharedWriteToken).toBe(token)
    expect(header?.sharedId).toBe(sharedId)
    // 无记录、无临时残留（落盘失败，且立即撤销未终结不允许删会话）
    expect(existsSync(recordPath(sharedId))).toBe(false)
    expect(errorMessage).toContain('did not settle')
    expect(errorMessage).toContain('404')
    expect(errorMessage).not.toContain(token)
  })

  it('(h) 落盘失败 + DELETE 404 且 GET 读回 404：立即撤销终结，照常删除，无残留记录', async () => {
    const { sharedId, token } = seedSharedSession('rvk-persist-404gone')
    stub.forget(sharedId) // 分享真没了：DELETE 404 且 GET 读回 404
    const restore = installPersistFailure()

    await sm.deleteSession('rvk-persist-404gone')
    restore()

    expect(existsSync(recordPath(sharedId))).toBe(false)
    expect((sm as unknown as { sessions: Map<string, unknown> }).sessions.has('rvk-persist-404gone')).toBe(false)
    expect(existsSync(getSessionFilePath(workspaceRoot, 'rvk-persist-404gone'))).toBe(false)
    expect(stub.deletes.filter((d) => d.shareId === sharedId)).toEqual([{ shareId: sharedId, status: 404, token }])
  })

  it('(i) 目录 fsync 抛错（尽力而为）：enqueue 不拒绝、记录视为已落盘，断网下删除照常进行并留下重试记录', async () => {
    const { sharedId, token } = seedSharedSession('rvk-fsync-degraded')
    stub.setOffline(true)
    installQueueWithFailingDirSync(sm)

    // 修复前：目录 fsync 抛错 → enqueue reject → 不变式 P 回退撤销 → 断网未
    // 终结 → 声明前拒绝删除。修复后：fsync 尽力而为，记录已落盘，删除照常。
    await sm.deleteSession('rvk-fsync-degraded')

    expect((sm as unknown as { sessions: Map<string, unknown> }).sessions.has('rvk-fsync-degraded')).toBe(false)
    expect(existsSync(getSessionFilePath(workspaceRoot, 'rvk-fsync-degraded'))).toBe(false)
    // 记录已落盘待重试（断网 503 未终结）
    expect(existsSync(recordPath(sharedId))).toBe(true)
    const record = await readPendingShareRevokeRecord(resolvePendingShareRevokesRoot(configDir), sharedId)
    expect(record?.writeToken).toBe(token)
    expect(record?.shareId).toBe(sharedId)
    expect(statSync(recordPath(sharedId)).mode & 0o777).toBe(0o600)
    expect(stub.deletes.filter((d) => d.shareId === sharedId)).toEqual([{ shareId: sharedId, status: 503, token }])
  })
})
