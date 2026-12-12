import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Isolate config storage in a temporary directory BEFORE importing config
// modules (same pattern as payment-center.isolated.ts).
const originalConfigDir = process.env.POLO_AI_CONFIG_DIR
const tempConfigDir = mkdtempSync(join(tmpdir(), 'admin-console-test-config-'))
process.env.POLO_AI_CONFIG_DIR = tempConfigDir

type StoredCookie = { name: string; value: string; expirationDate?: number }

type FakeSession = {
  partition: string
  cookiesByName: Map<string, StoredCookie[]>
  getCookieCalls: Array<Record<string, unknown>>
  clearStorageDataCalls: number
  cookies: {
    get: (filter: { url?: string; name?: string }) => Promise<StoredCookie[]>
  }
  clearStorageData: () => Promise<void>
}

const sessions = new Map<string, FakeSession>()
const logoutConsoleCalls: Array<{
  adminUrl: string
  requestTimeoutMs?: number
  token: string
  logoutClient: string
}> = []
let logoutError: Error | null = null
const logEntries: unknown[][] = []
let injectedPolicy: { adminOrigin: string } | null | undefined = undefined
let injectedDownloadInstaller: ((partition: string) => void) | null = null

function getOrCreateSession(partition: string): FakeSession {
  let ses = sessions.get(partition)
  if (!ses) {
    ses = {
      partition,
      cookiesByName: new Map(),
      getCookieCalls: [],
      clearStorageDataCalls: 0,
      cookies: {
        get: async (filter) => {
          ses!.getCookieCalls.push(filter)
          if (filter.name) {
            return ses!.cookiesByName.get(filter.name) ?? []
          }
          return [...ses!.cookiesByName.values()].flat()
        },
      },
      clearStorageData: async () => {
        ses!.clearStorageDataCalls += 1
        ses!.cookiesByName.clear()
      },
    }
    sessions.set(partition, ses)
  }
  return ses
}

mock.module('electron', () => ({
  session: {
    fromPartition: (partition: string) => getOrCreateSession(partition),
  },
}))
mock.module('../logger', () => ({
  windowLog: {
    info: (...args: unknown[]) => logEntries.push(args),
    warn: (...args: unknown[]) => logEntries.push(args),
    error: (...args: unknown[]) => logEntries.push(args),
    debug: (...args: unknown[]) => logEntries.push(args),
  },
}))
mock.module('../webview-security', () => ({
  // The mock replaces the module for EVERY importer in this file — including
  // payment-center.ts (imported via admin-console's resolveAdminOrigin use),
  // whose static imports need the complete payment setter surface.
  setPaymentCenterPolicy: () => {},
  setPaymentCenterPartitionRegistrar: () => {},
  setAdminConsolePolicy: (policy: { adminOrigin: string } | null) => {
    injectedPolicy = policy
  },
  setAdminConsoleDownloadInstaller: (installer: ((partition: string) => void) | null) => {
    injectedDownloadInstaller = installer
  },
}))

const { AdminError } = await import('@polo-ai/shared/admin/types')

mock.module('@polo-ai/shared/admin', () => ({
  AdminError,
  AdminClient: class FakeAdminClient {
    private readonly adminUrl: string
    private readonly requestTimeoutMs?: number
    constructor(adminUrl: string, options?: { requestTimeoutMs?: number }) {
      this.adminUrl = adminUrl
      this.requestTimeoutMs = options?.requestTimeoutMs
    }
    async logout(): Promise<void> {
      throw new Error('logout() must not be used for console sessions')
    }
    async logoutConsoleSession(token: string, logoutClient: string): Promise<void> {
      logoutConsoleCalls.push({
        adminUrl: this.adminUrl,
        requestTimeoutMs: this.requestTimeoutMs,
        token,
        logoutClient,
      })
      if (logoutError) {
        throw logoutError
      }
    }
  },
}))

const {
  __resetAdminConsoleForTests,
  attachAdminConsoleDownloadHandler,
  installAdminConsolePolicy,
  revokeAdminConsoleSessions,
  scheduleAdminConsoleRevokeAfter,
} = await import('../admin-console')
const { adminConsolePartitionForAccount } = await import('../../shared/tab-browser-partition')

const ADMIN_URL = 'https://polo-admin.example.com'
const ACCOUNT = 'account-a'
const ENTERPRISE_PARTITION = adminConsolePartitionForAccount(ACCOUNT, 'enterprise')
const CREATOR_PARTITION = adminConsolePartitionForAccount(ACCOUNT, 'creator')

function writeTestConfig(config: { adminUrl?: string }): void {
  writeFileSync(
    join(tempConfigDir, 'config-defaults.json'),
    JSON.stringify({
      version: '1.0',
      description: 'test',
      defaults: {},
      workspaceDefaults: { thinkingLevel: 'medium', permissionMode: 'ask', cyclablePermissionModes: ['safe', 'ask'] },
    }),
  )
  writeFileSync(
    join(tempConfigDir, 'config.json'),
    JSON.stringify({
      workspaces: [],
      activeWorkspaceId: null,
      activeSessionId: null,
      ...config,
    }),
  )
}

beforeEach(() => {
  sessions.clear()
  logoutConsoleCalls.length = 0
  logoutError = null
  logEntries.length = 0
  injectedPolicy = undefined
  injectedDownloadInstaller = null
  writeTestConfig({ adminUrl: ADMIN_URL })
  __resetAdminConsoleForTests()
})

afterAll(() => {
  if (originalConfigDir === undefined) {
    delete process.env.POLO_AI_CONFIG_DIR
  } else {
    process.env.POLO_AI_CONFIG_DIR = originalConfigDir
  }
  rmSync(tempConfigDir, { recursive: true, force: true })
})

describe('admin console revoke, policy install and scheduling (POO-326 U5)', () => {
  it('installAdminConsolePolicy injects the configured origin and registers the download installer', () => {
    installAdminConsolePolicy()
    expect(injectedPolicy).toEqual({ adminOrigin: ADMIN_URL })
    expect(typeof injectedDownloadInstaller).toBe('function')

    // Without a configured admin origin the policy fails closed (null).
    writeTestConfig({})
    installAdminConsolePolicy()
    expect(injectedPolicy).toBeNull()
    expect(typeof injectedDownloadInstaller).toBe('function')
  })

  it('revoke covers BOTH sides: per-side cookie logout with the side header, then always clearStorageData', async () => {
    const enterprise = getOrCreateSession(ENTERPRISE_PARTITION)
    enterprise.cookiesByName.set('enterprise_session', [{ name: 'enterprise_session', value: 'ent-token-1' }])
    const creator = getOrCreateSession(CREATOR_PARTITION)
    creator.cookiesByName.set('creator_session', [{ name: 'creator_session', value: 'creator-token-1' }])

    await expect(revokeAdminConsoleSessions(ACCOUNT)).resolves.toBeUndefined()

    expect(logoutConsoleCalls).toEqual([
      { adminUrl: ADMIN_URL, requestTimeoutMs: 3000, token: 'ent-token-1', logoutClient: 'enterprise-admin' },
      { adminUrl: ADMIN_URL, requestTimeoutMs: 3000, token: 'creator-token-1', logoutClient: 'creator-workbench' },
    ])
    // Each side's cookie read filtered by its own cookie name.
    expect(enterprise.getCookieCalls[0]).toMatchObject({ name: 'enterprise_session' })
    expect(creator.getCookieCalls[0]).toMatchObject({ name: 'creator_session' })
    // Storage is ALWAYS cleared on both partitions.
    expect(enterprise.clearStorageDataCalls).toBe(1)
    expect(creator.clearStorageDataCalls).toBe(1)
  })

  it('a remote revoke failure never throws and never skips the local clear', async () => {
    const enterprise = getOrCreateSession(ENTERPRISE_PARTITION)
    enterprise.cookiesByName.set('enterprise_session', [{ name: 'enterprise_session', value: 'ent-token-2' }])
    const creator = getOrCreateSession(CREATOR_PARTITION)
    creator.cookiesByName.set('creator_session', [{ name: 'creator_session', value: 'creator-token-2' }])
    logoutError = new Error('remote logout refused')

    await expect(revokeAdminConsoleSessions(ACCOUNT)).resolves.toBeUndefined()
    expect(logoutConsoleCalls).toHaveLength(2)
    expect(enterprise.clearStorageDataCalls).toBe(1)
    expect(creator.clearStorageDataCalls).toBe(1)
    expect(JSON.stringify(logEntries)).toContain('remote logout refused')
  })

  it('no cookies and no configured adminUrl both skip the remote call but still clear storage', async () => {
    await expect(revokeAdminConsoleSessions(ACCOUNT)).resolves.toBeUndefined()
    expect(logoutConsoleCalls).toEqual([])
    expect(getOrCreateSession(ENTERPRISE_PARTITION).clearStorageDataCalls).toBe(1)
    expect(getOrCreateSession(CREATOR_PARTITION).clearStorageDataCalls).toBe(1)

    writeTestConfig({})
    const enterprise = getOrCreateSession(ENTERPRISE_PARTITION)
    enterprise.cookiesByName.set('enterprise_session', [{ name: 'enterprise_session', value: 'ent-token-3' }])
    await expect(revokeAdminConsoleSessions(ACCOUNT)).resolves.toBeUndefined()
    expect(logoutConsoleCalls).toEqual([])
    expect(getOrCreateSession(ENTERPRISE_PARTITION).clearStorageDataCalls).toBe(2)
  })

  it('revocation is purely account-derived: no registration step is needed or consulted', async () => {
    // No partition was ever registered anywhere — the two partitions still
    // derive from the account alone and both get cleaned (plan decision 8:
    // the payment-style persisted index was explicitly rejected).
    await expect(revokeAdminConsoleSessions('account-nobody')).resolves.toBeUndefined()
    expect(getOrCreateSession(adminConsolePartitionForAccount('account-nobody', 'enterprise')).clearStorageDataCalls).toBe(1)
    expect(getOrCreateSession(adminConsolePartitionForAccount('account-nobody', 'creator')).clearStorageDataCalls).toBe(1)
    expect(logoutConsoleCalls).toEqual([])
  })

  it('scheduleAdminConsoleRevokeAfter runs after the teardown settles — on fulfill and on reject', async () => {
    let releaseTeardown!: (outcome: 'ok' | Error) => void
    const teardown = new Promise<'ok' | Error>((resolve) => {
      releaseTeardown = resolve
    })
    const enterprise = getOrCreateSession(ENTERPRISE_PARTITION)
    enterprise.cookiesByName.set('enterprise_session', [{ name: 'enterprise_session', value: 'ent-token-4' }])

    scheduleAdminConsoleRevokeAfter(ACCOUNT, teardown)
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Strictly AFTER the teardown: nothing revoked yet.
    expect(logoutConsoleCalls).toEqual([])

    releaseTeardown('ok')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(logoutConsoleCalls).toHaveLength(1)

    // Reject path: the revoke still runs (detached, never affects teardown).
    logoutConsoleCalls.length = 0
    const creator = getOrCreateSession(CREATOR_PARTITION)
    creator.cookiesByName.set('creator_session', [{ name: 'creator_session', value: 'creator-token-5' }])
    scheduleAdminConsoleRevokeAfter(ACCOUNT, Promise.reject(new Error('teardown failed')))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(logoutConsoleCalls).toHaveLength(1)
    expect(logoutConsoleCalls[0]!.logoutClient).toBe('creator-workbench')
  })
})
