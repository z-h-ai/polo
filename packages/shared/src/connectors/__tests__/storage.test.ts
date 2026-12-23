import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConnectionInstance } from '../types'

/**
 * POO-486 U0 — connector instance storage unit tests.
 *
 * Environment closure (same discipline as credentials/__tests__): the store
 * resolves CONFIG_DIR from POLO_AI_CONFIG_DIR at module load, so the sandbox
 * is built and exported BEFORE the product module is imported.
 */
const sandboxConfigDir = mkdtempSync(join(tmpdir(), 'polo-connectors-store-'))
const previousConfigDir = process.env.POLO_AI_CONFIG_DIR
process.env.POLO_AI_CONFIG_DIR = sandboxConfigDir

const { connectorStoreFileName, readConnectorInstances, readConnectorSpaces, removeConnectorInstance, upsertConnectorInstance } = await import('../storage')
const { connectorInstanceKey } = await import('../types')

beforeAll(() => {
  mkdirSync(sandboxConfigDir, { recursive: true, mode: 0o700 })
})

afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir
  rmSync(sandboxConfigDir, { recursive: true, force: true })
})

const ACCOUNT_A = 'account-a'
const ACCOUNT_B = 'account/b?weird id ✓'
const SPACE_1 = 'space-1'
const SPACE_2 = 'space-2'

function instance(connectorId: string, status: 'connecting' | 'connected', extra?: Partial<ConnectionInstance>): ConnectionInstance {
  return { connectorId: connectorId as ConnectionInstance['connectorId'], status, ...extra }
}

describe('connector store file naming', () => {
  it('is deterministic and filesystem-safe for hostile account ids', () => {
    expect(connectorStoreFileName(ACCOUNT_A)).toBe('account-a.json')
    expect(connectorStoreFileName(ACCOUNT_A)).toBe(connectorStoreFileName(ACCOUNT_A))
    const hostile = connectorStoreFileName(ACCOUNT_B)
    expect(hostile.match(/[/\\?*]/)).toBeNull()
    expect(hostile.endsWith('.json')).toBe(true)
    // Two different accounts never share a file.
    expect(connectorStoreFileName(ACCOUNT_A)).not.toBe(hostile)
  })

  it('keys instances as accountId::productSpaceId::connectorId', () => {
    expect(connectorInstanceKey(ACCOUNT_A, SPACE_1, 'feishu')).toBe('account-a::space-1::feishu')
    expect(connectorInstanceKey(ACCOUNT_A, SPACE_2, 'feishu')).toBe('account-a::space-2::feishu')
    expect(connectorInstanceKey(ACCOUNT_A, SPACE_1, 'dingtalk')).not.toBe(connectorInstanceKey(ACCOUNT_A, SPACE_1, 'feishu'))
  })
})

describe('connector instance storage', () => {
  it('starts empty: a missing file reads as [] and no file is created by reads', () => {
    expect(readConnectorInstances(ACCOUNT_A, SPACE_1)).toEqual([])
    const connectorsDir = join(sandboxConfigDir, 'connectors')
    const accountFile = connectorsDir && existsSync(connectorsDir)
      ? readdirSync(connectorsDir).filter(name => name.endsWith('.json'))
      : []
    expect(accountFile).toEqual([])
  })

  it('upserts into the account file, grouped by productSpaceId', () => {
    upsertConnectorInstance(ACCOUNT_A, SPACE_1, instance('feishu', 'connecting'))
    upsertConnectorInstance(ACCOUNT_A, SPACE_1, instance('feishu', 'connected', { connectedAt: '2026-12-22T00:00:00.000Z' }))
    upsertConnectorInstance(ACCOUNT_A, SPACE_1, instance('folder-desktop', 'connected'))

    const space1 = readConnectorInstances(ACCOUNT_A, SPACE_1)
    expect(space1.map(row => row.connectorId).sort()).toEqual(['feishu', 'folder-desktop'])
    expect(space1.find(row => row.connectorId === 'feishu')?.status).toBe('connected')

    // The second space of the SAME account stays untouched (键隔离).
    expect(readConnectorInstances(ACCOUNT_A, SPACE_2)).toEqual([])

    upsertConnectorInstance(ACCOUNT_A, SPACE_2, instance('feishu', 'connecting'))
    expect(readConnectorInstances(ACCOUNT_A, SPACE_2).map(row => row.status)).toEqual(['connecting'])
    expect(readConnectorInstances(ACCOUNT_A, SPACE_1).find(row => row.connectorId === 'feishu')?.status).toBe('connected')

    // Another account never sees account-a's rows (its file is separate).
    expect(readConnectorInstances(ACCOUNT_B, SPACE_1)).toEqual([])
    upsertConnectorInstance(ACCOUNT_B, SPACE_1, instance('wechat', 'connected'))
    expect(readConnectorSpaces(ACCOUNT_B)[SPACE_1]?.map(row => row.connectorId)).toEqual(['wechat'])
  })

  it('removes back to idle and keeps other rows', () => {
    upsertConnectorInstance(ACCOUNT_A, SPACE_1, instance('wecom', 'connected'))
    const after = removeConnectorInstance(ACCOUNT_A, SPACE_1, 'wecom')
    expect(after.map(row => row.connectorId).sort()).toEqual(['feishu', 'folder-desktop'])
    expect(readConnectorInstances(ACCOUNT_A, SPACE_1)).toEqual(after)
  })

  it('rejects invalid rows instead of writing them', () => {
    expect(() => upsertConnectorInstance(ACCOUNT_A, SPACE_1, { connectorId: 'feishu', status: 'idle' } as ConnectionInstance)).toThrow()
    expect(() => upsertConnectorInstance(ACCOUNT_A, SPACE_1, { connectorId: 'feishu', status: 'connected', connectedAt: 42 } as unknown as ConnectionInstance)).toThrow()
    // Nothing was written by the failed upserts.
    expect(readConnectorInstances(ACCOUNT_A, SPACE_1).map(row => row.connectorId).sort()).toEqual(['feishu', 'folder-desktop'])
  })

  it('persists the folder root path (U1 folder-custom survives a restart) and drops it on disconnect', () => {
    upsertConnectorInstance(ACCOUNT_A, SPACE_2, instance('folder-custom', 'connected', { path: '/Users/x/项目资料' }))
    const stored = readConnectorInstances(ACCOUNT_A, SPACE_2).find(row => row.connectorId === 'folder-custom')
    expect(stored?.path).toBe('/Users/x/项目资料')

    // A wrong-typed path is a caller bug and throws (strict write path).
    expect(() => upsertConnectorInstance(ACCOUNT_A, SPACE_2, instance('folder-custom', 'connected', { path: 42 } as unknown as Partial<ConnectionInstance>))).toThrow()

    // 断开 = 清状态: the row (and the stored path with it) disappears; nothing
    // else in the account file is touched.
    const after = removeConnectorInstance(ACCOUNT_A, SPACE_2, 'folder-custom')
    expect(after.map(row => row.connectorId)).toEqual(['feishu'])
    expect(after.some(row => row.path !== undefined)).toBe(false)
  })
})
