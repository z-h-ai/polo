/**
 * POO-551 / HCP-02：设置了配置目录（POLO_AI_CONFIG_DIR）的实例退出登录时，
 * 只删除该实例自己的 config.json（CONFIG_DIR/config.json），绝不落到写死的
 * ~/.polo-ai。
 *
 * unlink 被 mock 成只记录路径的桩——即使产品代码将来退回写死路径，本测试也
 * 只会红、不会删到本机真实档案。mock 必须先于被测模块的动态导入（沿用
 * prerequisite-manager.isolated.ts 的「先 mock.module、再 await import」）。
 */
import { describe, expect, it, mock, afterAll } from 'bun:test'
import * as fsPromises from 'fs/promises'
import { mkdtempSync, rmSync } from 'node:fs'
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

mock.module('fs/promises', () => ({
  ...fsPromises,
  unlink: async (path: string) => {
    unlinkedPaths.push(path)
  },
}))

const { registerAuthHandlers } = await import('../auth')
const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')
const { CONFIG_DIR } = await import('@polo-ai/shared/config/paths')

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
  it('unlinks CONFIG_DIR/config.json and nothing else', async () => {
    registerAuthHandlers(fakeServer, fakeDeps, fakeAdminSessions)
    const logoutHandler = handlers.get(RPC_CHANNELS.auth.LOGOUT)
    expect(logoutHandler).toBeTypeOf('function')

    const result = await logoutHandler!()

    expect(result).toEqual({ success: true })
    expect(unlinkedPaths).toEqual([join(CONFIG_DIR, 'config.json')])
    expect(deletedCredentialIds).toEqual([])
  })

  it('CONFIG_DIR 本身就是本实例的一次性目录（实例隔离前提）', () => {
    expect(CONFIG_DIR).toBe(testConfigDir)
  })
})
