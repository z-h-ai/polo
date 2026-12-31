import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
    upsertConnectorInstance(ACCOUNT_A, SPACE_1, instance('dingtalk', 'connected'))

    const space1 = readConnectorInstances(ACCOUNT_A, SPACE_1)
    expect(space1.map(row => row.connectorId).sort()).toEqual(['dingtalk', 'feishu'])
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
    expect(after.map(row => row.connectorId).sort()).toEqual(['dingtalk', 'feishu'])
    expect(readConnectorInstances(ACCOUNT_A, SPACE_1)).toEqual(after)
  })

  it('rejects invalid rows instead of writing them', () => {
    expect(() => upsertConnectorInstance(ACCOUNT_A, SPACE_1, { connectorId: 'feishu', status: 'idle' } as ConnectionInstance)).toThrow()
    expect(() => upsertConnectorInstance(ACCOUNT_A, SPACE_1, { connectorId: 'feishu', status: 'connected', connectedAt: 42 } as unknown as ConnectionInstance)).toThrow()
    // Nothing was written by the failed upserts.
    expect(readConnectorInstances(ACCOUNT_A, SPACE_1).map(row => row.connectorId).sort()).toEqual(['dingtalk', 'feishu'])
  })

  it('drops a disconnected row and leaves the scope clean (断开 = 清状态)', () => {
    upsertConnectorInstance(ACCOUNT_A, SPACE_2, instance('wechat', 'connected'))
    const stored = readConnectorInstances(ACCOUNT_A, SPACE_2).find(row => row.connectorId === 'wechat')
    expect(stored?.status).toBe('connected')

    // 断开: the row disappears; nothing else in the account file is touched.
    const after = removeConnectorInstance(ACCOUNT_A, SPACE_2, 'wechat')
    expect(after.map(row => row.connectorId)).toEqual(['feishu'])
  })
})

/**
 * POO-512/513 U1 — the owner/messaging row fields: legacy rows (without the
 * new fields) keep round-tripping untouched, correct shapes survive a
 * round-trip, the READ path drops only the bad FIELD (the row survives),
 * and the WRITE path throws CONNECTORS_INSTANCE_INVALID on a bad shape.
 */
describe('POO-512/513 owner/messaging row fields', () => {
  const ACCOUNT_U1 = 'account-u1-fields'
  const CONNECTORS_DIR = join(sandboxConfigDir, 'connectors')

  /** Write an account store file DIRECTLY (bypasses write validation) so the read path can be exercised against raw on-disk shapes. */
  function writeRawStore(accountId: string, spaces: Record<string, unknown[]>): void {
    mkdirSync(CONNECTORS_DIR, { recursive: true, mode: 0o700 })
    writeFileSync(join(CONNECTORS_DIR, connectorStoreFileName(accountId)), `${JSON.stringify({ version: 1, spaces }, null, 2)}\n`, 'utf-8')
  }

  it('round-trips a legacy row without the new fields exactly as it was', () => {
    writeRawStore(ACCOUNT_U1, {
      'space-legacy': [
        { connectorId: 'feishu', status: 'connected', connectedAt: '2026-01-01T00:00:00.000Z' },
        { connectorId: 'dingtalk', status: 'connecting' },
      ],
    })
    expect(readConnectorInstances(ACCOUNT_U1, 'space-legacy')).toEqual([
      { connectorId: 'feishu', status: 'connected', connectedAt: '2026-01-01T00:00:00.000Z' },
      { connectorId: 'dingtalk', status: 'connecting' },
    ])
  })

  it('round-trips correct owner/messaging shapes (write + read)', () => {
    upsertConnectorInstance(ACCOUNT_U1, 'space-u1', instance('feishu', 'connected', {
      connectedAt: '2026-12-25T00:00:00.000Z',
      owner: { ids: ['ou_owner_primary', 'ou_owner_alias'], source: 'connect_identity', claimedAt: '2026-12-25T00:00:01.000Z' },
      messaging: { state: 'ready', firstInboundAt: '2026-12-25T00:00:02.000Z' },
    }))
    upsertConnectorInstance(ACCOUNT_U1, 'space-u1', instance('wechat', 'connected', {
      owner: { ids: ['wxid_main'], source: 'claim_code', claimedAt: '2026-12-25T00:00:03.000Z' },
      messaging: { state: 'starting' },
    }))

    const feishu = readConnectorInstances(ACCOUNT_U1, 'space-u1').find(row => row.connectorId === 'feishu')
    expect(feishu?.owner).toEqual({ ids: ['ou_owner_primary', 'ou_owner_alias'], source: 'connect_identity', claimedAt: '2026-12-25T00:00:01.000Z' })
    expect(feishu?.messaging).toEqual({ state: 'ready', firstInboundAt: '2026-12-25T00:00:02.000Z' })
    // firstInboundAt is optional — a messaging state without it survives too.
    const wechat = readConnectorInstances(ACCOUNT_U1, 'space-u1').find(row => row.connectorId === 'wechat')
    expect(wechat?.owner).toEqual({ ids: ['wxid_main'], source: 'claim_code', claimedAt: '2026-12-25T00:00:03.000Z' })
    expect(wechat?.messaging).toEqual({ state: 'starting' })
  })

  it('drops only the bad FIELD on read and keeps the row (读宽容)', () => {
    writeRawStore(ACCOUNT_U1, {
      'space-corrupt': [
        // Bad owner shape AND bad messaging shape on one row: both fields go, row stays.
        { connectorId: 'feishu', status: 'connected', owner: 'ou_not_an_object', messaging: { state: 'bogus' } },
        // ids must be a non-empty string array; source must be a known literal.
        { connectorId: 'wecom', status: 'connected', owner: { ids: [], source: 'claim_code', claimedAt: '2026-12-25T00:00:00.000Z' } },
        { connectorId: 'dingtalk', status: 'connected', owner: { ids: ['ou_x'], source: 'mind_control', claimedAt: '2026-12-25T00:00:00.000Z' } },
        // firstInboundAt must be a string when present; unknown keys are stripped.
        { connectorId: 'wechat', status: 'connected', messaging: { state: 'ready', firstInboundAt: 42 } },
        { connectorId: 'wecom', status: 'connecting', owner: { ids: ['ou_y'], source: 'connect_identity', claimedAt: 'x', hijacked: true } },
        // connectorId/status being wrong still kills the WHOLE row (unchanged rule).
        { connectorId: 'feishu', status: 'idle', owner: { ids: ['ou_z'], source: 'connect_identity', claimedAt: 'x' } },
        { status: 'connected' },
      ],
    })

    const rows = readConnectorInstances(ACCOUNT_U1, 'space-corrupt')
    expect(rows.map(row => row.connectorId)).toEqual(['feishu', 'wecom', 'dingtalk', 'wechat', 'wecom'])

    const feishu = rows[0]
    expect(feishu?.owner).toBeUndefined()
    expect(feishu?.messaging).toBeUndefined()
    expect(rows[1]?.owner).toBeUndefined()
    expect(rows[2]?.owner).toBeUndefined()
    expect(rows[3]?.messaging).toBeUndefined()
    // The valid-shaped owner with an EXTRA key survives, extra key stripped.
    expect(rows[4]?.owner).toEqual({ ids: ['ou_y'], source: 'connect_identity', claimedAt: 'x' })
    // No row from the invalid pair made it to the store: only valid statuses.
    expect(rows.every(row => row.status === 'connecting' || row.status === 'connected')).toBe(true)
    expect(rows.every(row => typeof row.connectorId === 'string')).toBe(true)
  })

  it('throws CONNECTORS_INSTANCE_INVALID when the write path sees a bad shape (写严格)', () => {
    const BAD_ROWS: Array<Record<string, unknown>> = [
      { owner: 'ou_not_an_object' },
      { owner: { source: 'claim_code', claimedAt: 'x' } },
      { owner: { ids: [], source: 'claim_code', claimedAt: 'x' } },
      { owner: { ids: [42], source: 'claim_code', claimedAt: 'x' } },
      { owner: { ids: ['ou_x'], source: 'mind_control', claimedAt: 'x' } },
      { owner: { ids: ['ou_x'], source: 'claim_code' } },
      { messaging: 'ready' },
      { messaging: { state: 'bogus' } },
      { messaging: { state: 'ready', firstInboundAt: 42 } },
    ]
    for (const bad of BAD_ROWS) {
      const extra = bad as Partial<ConnectionInstance>
      expect(() => upsertConnectorInstance(ACCOUNT_U1, 'space-strict', instance('feishu', 'connected', extra))).toThrow('CONNECTORS_INSTANCE_INVALID')
    }
    // None of the failed upserts wrote anything.
    expect(readConnectorInstances(ACCOUNT_U1, 'space-strict')).toEqual([])
  })

  it('replaces owner/messaging wholesale on upsert (merging old fields is the caller duty)', () => {
    upsertConnectorInstance(ACCOUNT_U1, 'space-merge', instance('feishu', 'connected', {
      owner: { ids: ['ou_owner'], source: 'connect_identity', claimedAt: '2026-12-25T00:00:00.000Z' },
      messaging: { state: 'unavailable' },
    }))
    // A caller that rewrites the row WITH the fields replaces them verbatim.
    upsertConnectorInstance(ACCOUNT_U1, 'space-merge', instance('feishu', 'connected', {
      connectedAt: '2026-12-25T00:00:00.000Z',
      owner: { ids: ['ou_owner'], source: 'claim_code', claimedAt: '2026-12-25T00:00:05.000Z' },
      messaging: { state: 'ready', firstInboundAt: '2026-12-25T00:00:06.000Z' },
    }))
    const merged = readConnectorInstances(ACCOUNT_U1, 'space-merge').find(row => row.connectorId === 'feishu')
    expect(merged?.owner?.source).toBe('claim_code')
    expect(merged?.messaging).toEqual({ state: 'ready', firstInboundAt: '2026-12-25T00:00:06.000Z' })
  })
})

// ---------------------------------------------------------------------------
// POO-664: 'reconnecting' joins the messaging-state whitelist — a round-trip
// survives; unknown values STILL drop the whole field (前向兼容不变).
// ---------------------------------------------------------------------------
describe('POO-664 reconnecting messaging state', () => {
  const U1 = 'acc-poo664'
  const SPACE_664 = 'space-664'
  const CONNECTORS_DIR_664 = join(sandboxConfigDir, 'connectors')

  /** Raw on-disk write (bypasses the strict write path) — read-path shapes. */
  function writeRawStore664(accountId: string, spaces: Record<string, unknown[]>): void {
    mkdirSync(CONNECTORS_DIR_664, { recursive: true, mode: 0o700 })
    writeFileSync(join(CONNECTORS_DIR_664, connectorStoreFileName(accountId)), `${JSON.stringify({ version: 1, spaces }, null, 2)}\n`, 'utf-8')
  }

  it('round-trips the reconnecting state with firstInboundAt preserved (write + read)', () => {
    upsertConnectorInstance(U1, SPACE_664, instance('feishu', 'connected', {
      messaging: { state: 'reconnecting', firstInboundAt: '2026-12-31T08:00:00.000Z' },
    }))
    const row = readConnectorInstances(U1, SPACE_664).find(r => r.connectorId === 'feishu')
    expect(row?.messaging).toEqual({ state: 'reconnecting', firstInboundAt: '2026-12-31T08:00:00.000Z' })
  })

  it('still drops an UNKNOWN messaging state on read (前向兼容: 旧客户端读新行丢字段不崩)', () => {
    writeRawStore664(U1, {
      [SPACE_664]: [
        { connectorId: 'feishu', status: 'connected', messaging: { state: 'something-new' } },
      ],
    })
    const row = readConnectorInstances(U1, SPACE_664).find(r => r.connectorId === 'feishu')
    expect(row?.status).toBe('connected')
    expect(row?.messaging).toBeUndefined()
  })
})
