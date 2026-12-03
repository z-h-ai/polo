import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Isolate config storage in a temporary directory BEFORE importing config modules.
const originalConfigDir = process.env.POLO_AI_CONFIG_DIR
const tempConfigDir = mkdtempSync(join(tmpdir(), 'payment-center-test-config-'))
process.env.POLO_AI_CONFIG_DIR = tempConfigDir

type StoredCookie = {
  name: string
  value: string
  url?: string
  path?: string
  httpOnly?: boolean
  sameSite?: string
  secure?: boolean
  expirationDate?: number
}

type FakeSession = {
  partition: string
  cookiesByName: Map<string, StoredCookie[]>
  setCookieCalls: Array<Record<string, unknown>>
  getCookieCalls: Array<Record<string, unknown>>
  clearStorageDataCalls: number
  cookies: {
    get: (filter: { url?: string; name?: string }) => Promise<StoredCookie[]>
    set: (details: Record<string, unknown>) => Promise<void>
  }
  clearStorageData: () => Promise<void>
}

const sessions = new Map<string, FakeSession>()
const logoutCalls: Array<{ adminUrl: string; requestTimeoutMs?: number; token: string }> = []
let logoutError: Error | null = null
const logEntries: unknown[][] = []

function getOrCreateSession(partition: string): FakeSession {
  let ses = sessions.get(partition)
  if (!ses) {
    ses = {
      partition,
      cookiesByName: new Map(),
      setCookieCalls: [],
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
        set: async (details) => {
          ses!.setCookieCalls.push(details)
          const name = String(details.name ?? '')
          ses!.cookiesByName.set(name, [{
            name,
            value: String(details.value ?? ''),
            url: typeof details.url === 'string' ? details.url : undefined,
            path: typeof details.path === 'string' ? details.path : undefined,
            httpOnly: typeof details.httpOnly === 'boolean' ? details.httpOnly : undefined,
            sameSite: typeof details.sameSite === 'string' ? details.sameSite : undefined,
            secure: typeof details.secure === 'boolean' ? details.secure : undefined,
            expirationDate: typeof details.expirationDate === 'number' ? details.expirationDate : undefined,
          }])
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

let injectedPolicy: { adminOrigin: string } | null | undefined = undefined
let injectedRegistrar: ((partition: string, scope: { accountId: string; productSpaceId: string; workspaceId: string }) => void) | null = null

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
  setPaymentCenterPolicy: (policy: { adminOrigin: string } | null) => {
    injectedPolicy = policy
  },
  setPaymentCenterPartitionRegistrar: (registrar: typeof injectedRegistrar) => {
    injectedRegistrar = registrar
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
    async logout(token: string): Promise<void> {
      logoutCalls.push({
        adminUrl: this.adminUrl,
        requestTimeoutMs: this.requestTimeoutMs,
        token,
      })
      if (logoutError) {
        throw logoutError
      }
    }
  },
}))

const {
  __resetPaymentCenterForTests,
  installPaymentCenterPolicy,
  registerPaymentCenterPartition,
  resolvePaymentCenterEntry,
  revokePaymentCenterSessions,
  schedulePaymentCenterRevokeAfter,
  setPaymentCenterTheme,
} = await import('../payment-center')
const { paymentCenterPartitionForScope } = await import('../../shared/tab-browser-partition')
const { loadStoredConfig } = await import('@polo-ai/shared/config/storage')
const {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} = await import('@polo-ai/server-core/runtime/product-space-executions')
const { setTrustedProductSpaceAccountProvider } = await import(
  '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
)

const ACCOUNT_A = 'account-a'
const ACCOUNT_B = 'account-b'
const SPACE_A = 'space-a'
const WORKSPACE_1 = 'ws-1'
const SCOPE_A = { accountId: ACCOUNT_A, productSpaceId: SPACE_A, workspaceId: WORKSPACE_1 }
const PARTITION_A = paymentCenterPartitionForScope(SCOPE_A)
const PARTITION_A_PERSISTED = paymentCenterPartitionForScope({
  accountId: ACCOUNT_A,
  productSpaceId: 'space-old',
  workspaceId: 'ws-old',
})
const PARTITION_B = paymentCenterPartitionForScope({
  accountId: ACCOUNT_B,
  productSpaceId: 'space-b',
  workspaceId: 'ws-b',
})

function writeTestConfig(config: {
  adminUrl?: string
  tabBrowser?: { installedApps: unknown[]; paymentCenterPartitions?: Record<string, string[]> }
}): void {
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

describe('payment-center Main module (POO-259 U3/U6)', () => {
  beforeEach(() => {
    sessions.clear()
    logoutCalls.length = 0
    logoutError = null
    logEntries.length = 0
    injectedPolicy = undefined
    injectedRegistrar = null

    __resetPaymentCenterForTests()
    setRuntimeActiveProductSpace(null)
    writeTestConfig({ adminUrl: 'https://polo-admin.example.com/base' })
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_A)
    setRuntimeActiveProductSpaceAccount(ACCOUNT_A)
    setRuntimeActiveProductSpace(SPACE_A)
    installPaymentCenterPolicy({
      getWorkspaceForWindow: (id) => (id === 1 ? WORKSPACE_1 : null),
    })
  })

  afterAll(() => {
    if (originalConfigDir === undefined) {
      delete process.env.POLO_AI_CONFIG_DIR
    } else {
      process.env.POLO_AI_CONFIG_DIR = originalConfigDir
    }
    rmSync(tempConfigDir, { recursive: true, force: true })
  })

  it('installPaymentCenterPolicy injects the configured admin origin and fails closed when unconfigured', () => {
    expect(injectedPolicy).toEqual({ adminOrigin: 'https://polo-admin.example.com' })
    expect(injectedRegistrar).toBe(registerPaymentCenterPartition)

    writeTestConfig({ adminUrl: '' })
    installPaymentCenterPolicy()
    expect(injectedPolicy).toBeNull()
  })

  it('resolvePaymentCenterEntry returns direct when organization_session cookie is present and unexpired', async () => {
    const ses = getOrCreateSession(PARTITION_A)
    ses.cookiesByName.set('organization_session', [{
      name: 'organization_session',
      value: 'sess-token-123',
      expirationDate: Math.floor(Date.now() / 1000) + 3600,
    }])

    const result = await resolvePaymentCenterEntry(1)
    expect(result).toEqual({
      mode: 'direct',
      url: `https://polo-admin.example.com/pay/${encodeURIComponent(SPACE_A)}/credits/consumption`,
    })
    expect(ses.getCookieCalls).toEqual([{
      url: 'https://polo-admin.example.com',
      name: 'organization_session',
    }])

    // Session cookie (expirationDate === undefined) is also considered live.
    ses.cookiesByName.set('organization_session', [{
      name: 'organization_session',
      value: 'sess-token-session',
    }])
    expect(await resolvePaymentCenterEntry(1)).toEqual({
      mode: 'direct',
      url: `https://polo-admin.example.com/pay/${encodeURIComponent(SPACE_A)}/credits/consumption`,
    })
  })

  it('resolvePaymentCenterEntry returns handoff when cookie is absent or expired', async () => {
    expect(await resolvePaymentCenterEntry(1)).toEqual({ mode: 'handoff' })

    const ses = getOrCreateSession(PARTITION_A)
    ses.cookiesByName.set('organization_session', [{
      name: 'organization_session',
      value: 'expired-token',
      expirationDate: Math.floor(Date.now() / 1000) - 60,
    }])
    expect(await resolvePaymentCenterEntry(1)).toEqual({ mode: 'handoff' })
  })

  it('resolvePaymentCenterEntry throws PAYMENT_CENTER_SCOPE_REQUIRED on incomplete scope and AdminError when adminUrl is missing', async () => {
    // Missing window mapping.
    await expect(resolvePaymentCenterEntry(99)).rejects.toThrow('PAYMENT_CENTER_SCOPE_REQUIRED')
    await expect(resolvePaymentCenterEntry(null)).rejects.toThrow('PAYMENT_CENTER_SCOPE_REQUIRED')

    // Missing fence.
    setRuntimeActiveProductSpace(null)
    await expect(resolvePaymentCenterEntry(1)).rejects.toThrow('PAYMENT_CENTER_SCOPE_REQUIRED')

    // Signed out.
    setRuntimeActiveProductSpaceAccount(ACCOUNT_A)
    setRuntimeActiveProductSpace(SPACE_A)
    setTrustedProductSpaceAccountProvider(async () => null)
    await expect(resolvePaymentCenterEntry(1)).rejects.toThrow('PAYMENT_CENTER_SCOPE_REQUIRED')

    // Admin URL not configured -> AdminError('VALIDATION_ERROR').
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_A)
    writeTestConfig({ adminUrl: '' })
    let caught: unknown
    try {
      await resolvePaymentCenterEntry(1)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AdminError)
    expect((caught as InstanceType<typeof AdminError>).errorCode).toBe('VALIDATION_ERROR')
  })

  it('setPaymentCenterTheme writes polo_theme with the locked attributes (https secure=true, http secure=false)', async () => {
    const beforeSeconds = Math.floor(Date.now() / 1000)
    await setPaymentCenterTheme('dark', 1)
    const afterSeconds = Math.floor(Date.now() / 1000)

    const ses = getOrCreateSession(PARTITION_A)
    expect(ses.setCookieCalls).toHaveLength(1)
    const call = ses.setCookieCalls[0]!
    expect(call.url).toBe('https://polo-admin.example.com')
    expect(call.name).toBe('polo_theme')
    expect(call.value).toBe('dark')
    expect(call.path).toBe('/')
    expect(call.httpOnly).toBe(false)
    expect(call.sameSite).toBe('lax')
    expect(call.secure).toBe(true)
    const expectedTtl = 400 * 24 * 60 * 60
    expect(call.expirationDate as number).toBeGreaterThanOrEqual(beforeSeconds + expectedTtl)
    expect(call.expirationDate as number).toBeLessThanOrEqual(afterSeconds + expectedTtl)

    // Loopback http adminUrl -> secure: false.
    writeTestConfig({ adminUrl: 'http://127.0.0.1:4321' })
    await setPaymentCenterTheme('light', 1)
    const httpCall = ses.setCookieCalls[1]!
    expect(httpCall.url).toBe('http://127.0.0.1:4321')
    expect(httpCall.value).toBe('light')
    expect(httpCall.secure).toBe(false)
  })

  it('revokePaymentCenterSessions reads cookie, calls logout with 3s timeout, clears storage, and touches only the target account', async () => {
    writeTestConfig({
      adminUrl: 'https://polo-admin.example.com',
      tabBrowser: {
        installedApps: [],
        paymentCenterPartitions: {
          [ACCOUNT_A]: [PARTITION_A_PERSISTED],
          [ACCOUNT_B]: [PARTITION_B],
        },
      },
    })
    registerPaymentCenterPartition(PARTITION_A, SCOPE_A)

    const sesInMemory = getOrCreateSession(PARTITION_A)
    sesInMemory.cookiesByName.set('organization_session', [{
      name: 'organization_session',
      value: 'token-in-memory',
    }])
    const sesPersisted = getOrCreateSession(PARTITION_A_PERSISTED)
    sesPersisted.cookiesByName.set('organization_session', [{
      name: 'organization_session',
      value: 'token-persisted',
    }])
    const sesOtherAccount = getOrCreateSession(PARTITION_B)
    sesOtherAccount.cookiesByName.set('organization_session', [{
      name: 'organization_session',
      value: 'token-account-b',
    }])

    await revokePaymentCenterSessions(ACCOUNT_A)

    expect(logoutCalls).toHaveLength(2)
    expect(logoutCalls.map(c => c.token).sort()).toEqual(['token-in-memory', 'token-persisted'])
    for (const call of logoutCalls) {
      expect(call.adminUrl).toBe('https://polo-admin.example.com')
      expect(call.requestTimeoutMs).toBe(3000)
    }

    expect(sesInMemory.clearStorageDataCalls).toBe(1)
    expect(sesPersisted.clearStorageDataCalls).toBe(1)
    // Account B's partition and persisted index entry MUST remain untouched.
    expect(sesOtherAccount.clearStorageDataCalls).toBe(0)
    expect(sesOtherAccount.cookiesByName.get('organization_session')?.[0]?.value).toBe('token-account-b')

    const storedAfter = loadStoredConfig()?.tabBrowser?.paymentCenterPartitions
    expect(storedAfter?.[ACCOUNT_A]).toBeUndefined()
    expect(storedAfter?.[ACCOUNT_B]).toEqual([PARTITION_B])
  })

  it('revokePaymentCenterSessions still clears storage and never throws when remote logout fails', async () => {
    registerPaymentCenterPartition(PARTITION_A, SCOPE_A)
    const ses = getOrCreateSession(PARTITION_A)
    ses.cookiesByName.set('organization_session', [{
      name: 'organization_session',
      value: 'token-will-fail',
    }])
    logoutError = new Error('network timeout')

    await expect(revokePaymentCenterSessions(ACCOUNT_A)).resolves.toBeUndefined()
    expect(logoutCalls).toHaveLength(1)
    expect(ses.clearStorageDataCalls).toBe(1)
    expect(ses.cookiesByName.size).toBe(0)
  })

  it('schedulePaymentCenterRevokeAfter starts the revoke only after the teardown chain settles', async () => {
    registerPaymentCenterPartition(PARTITION_A, SCOPE_A)
    const ses = getOrCreateSession(PARTITION_A)
    ses.cookiesByName.set('organization_session', [{
      name: 'organization_session',
      value: 'token-deferred',
    }])

    let settleTeardown!: () => void
    const teardown = new Promise<void>((resolve) => { settleTeardown = resolve })
    schedulePaymentCenterRevokeAfter(ACCOUNT_A, teardown)

    // While the runtime teardown chain is still running, nothing is revoked,
    // cleared, or dropped from the index — a fresh payment attach during the
    // window is still covered by the later cleanup.
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(logoutCalls).toHaveLength(0)
    expect(ses.clearStorageDataCalls).toBe(0)
    expect(loadStoredConfig()?.tabBrowser?.paymentCenterPartitions?.[ACCOUNT_A]).toEqual([PARTITION_A])

    settleTeardown()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(logoutCalls.map(call => call.token)).toEqual(['token-deferred'])
    expect(ses.clearStorageDataCalls).toBe(1)
    expect(loadStoredConfig()?.tabBrowser?.paymentCenterPartitions?.[ACCOUNT_A]).toBeUndefined()
  })

  it('schedulePaymentCenterRevokeAfter still revokes when the teardown chain rejects', async () => {
    registerPaymentCenterPartition(PARTITION_A, SCOPE_A)
    const ses = getOrCreateSession(PARTITION_A)
    ses.cookiesByName.set('organization_session', [{
      name: 'organization_session',
      value: 'token-after-failure',
    }])

    // The handler is attached synchronously, so this rejection is observed —
    // and a failed teardown must still revoke the payment sessions.
    schedulePaymentCenterRevokeAfter(ACCOUNT_A, Promise.reject(new Error('teardown failed')))
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(logoutCalls.map(call => call.token)).toEqual(['token-after-failure'])
    expect(ses.clearStorageDataCalls).toBe(1)
    expect(loadStoredConfig()?.tabBrowser?.paymentCenterPartitions?.[ACCOUNT_A]).toBeUndefined()
  })

  it('deferred partition index persistence merges with existing persisted accounts without wiping them', async () => {
    writeTestConfig({
      adminUrl: 'https://polo-admin.example.com',
      tabBrowser: {
        installedApps: [],
        paymentCenterPartitions: {
          [ACCOUNT_B]: [PARTITION_B],
        },
      },
    })

    registerPaymentCenterPartition(PARTITION_A, SCOPE_A)
    // Synchronous write must NOT have happened yet (deferred).
    expect(loadStoredConfig()?.tabBrowser?.paymentCenterPartitions?.[ACCOUNT_A]).toBeUndefined()

    await new Promise(resolve => setTimeout(resolve, 20))

    const persisted = loadStoredConfig()?.tabBrowser?.paymentCenterPartitions
    expect(persisted?.[ACCOUNT_A]).toEqual([PARTITION_A])
    expect(persisted?.[ACCOUNT_B]).toEqual([PARTITION_B])
  })
})
