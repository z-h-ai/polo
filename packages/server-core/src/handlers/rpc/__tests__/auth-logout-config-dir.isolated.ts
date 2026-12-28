/**
 * POO-551 / HCP-02：设置了配置目录（POLO_AI_CONFIG_DIR）的实例退出登录时，
 * 只删除该实例自己的 config.json（CONFIG_DIR/config.json），绝不落到写死的
 * ~/.polo-ai。
 *
 * unlink 被 mock 成只记录路径的桩——即使产品代码将来退回写死路径，本测试也
 * 只会红、不会删到本机真实档案。mock 必须先于被测模块的动态导入（沿用
 * prerequisite-manager.isolated.ts 的「先 mock.module、再 await import」）。
 *
 * POO-579 U2 review 3：真实登出路径现在先走 markExplicitConfigReset()（同一
 * 把配置事务锁内写 .config-reset-at 标记、删 config.last-good.json），再
 * unlink config.json——否则下一次启动的自救会把登出前的身份复活（把上一个
 * 人的工作区列出来）。新增「登出后重启不复活」用例。
 */
import { describe, expect, it, mock, afterAll } from 'bun:test'
import * as fsPromises from 'fs/promises'
import { mkdirSync, mkdtempSync, rmSync, existsSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { CredentialManager } from '@polo-ai/shared/credentials'
import type { HandlerDeps } from '../../handler-deps'
import type { AdminSessionControl } from '../admin'

/** 本测试自建的一次性配置目录（HCP-02 的「设置了配置目录的实例」）。 */
const testConfigDir = mkdtempSync(join(tmpdir(), 'polo-auth-logout-config-dir-'))
// 在导入任何产品模块之前指向本实例的目录；paths.ts 在被导入时读取该值。
process.env.POLO_AI_CONFIG_DIR = testConfigDir

/** 被传给 unlink 的路径清单（桩，不真删）。 */
const unlinkedPaths: string[] = []
/** 被删除的凭据 id 清单（本测试的凭证管理器 list() 为空，应始终为空）。 */
const deletedCredentialIds: string[] = []

/** 复审 round 2（顺序断言用）：unlink 触发时 marker 必须已在磁盘上。 */
let unlinkSawResetMarker = false

mock.module('fs/promises', () => ({
  ...fsPromises,
  unlink: async (path: string) => {
    // POO-579 review 3 的顺序契约：先盖重置标记，后 unlink config.json。
    if (path === join(testConfigDir, 'config.json')) {
      unlinkSawResetMarker = existsSync(join(testConfigDir, '.config-reset-at'))
    }
    unlinkedPaths.push(path)
  },
}))

const { registerAuthHandlers } = await import('../auth')
const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')
const { CONFIG_DIR } = await import('@polo-ai/shared/config/paths')
// POO-579 review 3: 登出路径的配套断言需要配置层的写入/初始化/自救入口。
const { ensureConfigDir, initializeStoredConfigIfMissing, saveConfig, loadStoredConfigReadonly, decideWorkspaceStartupAction } = await import('@polo-ai/shared/config')

// 本测试目录不是 preload 预置的隔离目录（自建 mkdtemp），先补一次
// ensureConfigDir 让 config-defaults.json 就位，saveConfig 才可写。
ensureConfigDir()

/** 最小假 server：只收集 handle 注册。 */
const handlers = new Map<string, (ctx?: unknown) => unknown>()
const fakeServer = {
  handle: (channel: string, handler: (ctx?: unknown) => unknown) => {
    handlers.set(channel, handler)
  },
} as unknown as RpcServer

/** 凭证管理器假对象：list() 为空 → 退出登录不应删除任何凭据。 */
const fakeCredentialManager = {
  list: async () => [] as string[],
  delete: async (id: string) => {
    deletedCredentialIds.push(id)
  },
} as unknown as CredentialManager

const fakeAdminSessions: AdminSessionControl = {
  endCurrentSession: async (beforeDelete) => {
    if (beforeDelete) await beforeDelete(fakeCredentialManager)
    return 'ended'
  },
}

const fakeDeps = {
  sessionManager: {},
  oauthFlowStore: {},
  platform: {
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
  },
} as unknown as HandlerDeps

afterAll(() => {
  rmSync(testConfigDir, { recursive: true, force: true })
})

describe('logout deletes only the configured instance config.json (POO-551 HCP-02)', () => {
  it('unlinks CONFIG_DIR/config.json and nothing else, stamping the reset marker first (POO-579 review 3)', async () => {
    registerAuthHandlers(fakeServer, fakeDeps, fakeAdminSessions)
    const logoutHandler = handlers.get(RPC_CHANNELS.auth.LOGOUT)
    expect(logoutHandler).toBeTypeOf('function')

    // 登出前先有一份好配置：标记必须盖过它（last-good 会被删、config.json
    // 会被 unlink）。
    saveConfig({
      workspaces: [],
      activeWorkspaceId: null,
      activeSessionId: null,
    })
    expect(existsSync(join(CONFIG_DIR, 'config.last-good.json'))).toBe(true)

    const result = await logoutHandler!()

    expect(result).toEqual({ success: true })
    expect(unlinkedPaths).toEqual([join(CONFIG_DIR, 'config.json')])
    expect(deletedCredentialIds).toEqual([])
    // POO-579 review 3: the deliberate-reset marker was stamped and the
    // last-good copy dropped BEFORE the unlink.
    expect(existsSync(join(CONFIG_DIR, '.config-reset-at'))).toBe(true)
    expect(unlinkSawResetMarker).toBe(true)
    expect(existsSync(join(CONFIG_DIR, 'config.last-good.json'))).toBe(false)
  })

  it('CONFIG_DIR 本身就是本实例的一次性目录（实例隔离前提）', () => {
    expect(CONFIG_DIR).toBe(testConfigDir)
  })

  // POO-579 review 3: the U2 revival bug — after a REAL logout the next
  // startup's self-healing must NOT resurrect the pre-logout identity from
  // the data directories / anchors that survived on disk.
  it('登出后重启不复活：logout → initializeStoredConfigIfMissing yields a fresh identity', async () => {
    const workspaceRoot = join(testConfigDir, 'roots', 'previous-account')
    mkdirSync(workspaceRoot, { recursive: true })
    const workspaceId = 'b007cafe-0000-4000-8000-00000000c001'
    const identityPath = join(CONFIG_DIR, 'workspaces', workspaceId, 'identity.json')
    mkdirSync(join(CONFIG_DIR, 'workspaces', workspaceId), { recursive: true })
    writeFileSync(identityPath, JSON.stringify({
      id: workspaceId, name: 'Previous Account', rootPath: workspaceRoot, slug: 'previous-account', createdAt: 123,
    }), 'utf-8')
    saveConfig({
      workspaces: [{ id: workspaceId, name: 'Previous Account', slug: 'previous-account', rootPath: workspaceRoot, createdAt: 123 }],
      activeWorkspaceId: workspaceId,
      activeSessionId: 'sess-old',
    })

    // The REAL logout path (marker + last-good drop + config.json unlink).
    const logoutResult = await handlers.get(RPC_CHANNELS.auth.LOGOUT)!()
    expect(logoutResult).toEqual({ success: true })
    const markerMs = (await import('node:fs')).statSync(join(CONFIG_DIR, '.config-reset-at')).mtimeMs
    // The mocked unlink only records — simulate its real effect.
    rmSync(join(CONFIG_DIR, 'config.json'), { force: true })
    rmSync(join(CONFIG_DIR, 'config.last-good.json'), { force: true })
    // A leftover anchor predates the reset (a crash-mid-cleanup remnant).
    utimesSync(identityPath, new Date(markerMs - 60_000), new Date(markerMs - 60_000))

    // The next startup's init: nothing of the old identity may come back.
    const outcome = initializeStoredConfigIfMissing({
      workspaces: [],
      activeWorkspaceId: null,
      activeSessionId: null,
    })
    expect(outcome.initialized).toBe(true)
    expect(outcome.source).toBe('created')
    expect(outcome.notes).toBe('reset-marker')
    const stored = loadStoredConfigReadonly()
    expect(stored?.workspaces).toEqual([])
    expect(stored?.activeWorkspaceId).toBeNull()

    // Review round 2 (composed): that exact outcome must render as「create
    // the default workspace, tell nobody」— a deliberate reset NEVER shows
    // the「工作区已重置」toast, contradicting the logout confirmation.
    expect(outcome.deliberateReset).toBe(true)
    expect(decideWorkspaceStartupAction(0, outcome)).toEqual({ kind: 'create-default', notice: null })
  })
})
