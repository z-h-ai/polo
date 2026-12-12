import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  adminConsolePartitionForAccount,
  adminConsoleSideFromPartition,
  isAdminConsolePartition,
  isPaymentCenterPartition,
  legacyTabAppPartitionForScope,
  paymentCenterPartitionForScope,
  tabAppPartitionForScope,
  PAYMENT_CENTER_PARTITION_PREFIX,
} from '../tab-browser-partition'

/** Reference SHA-256 computed with Node crypto for the same UTF-8 input. */
function referenceSha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

describe('tab-app partition identity', () => {
  it('implements SHA-256 correctly (known vectors vs Node crypto)', () => {
    // The partition naming depends on this pure-JS SHA-256 matching the
    // reference in both renderer and Main. Replicate the module's
    // length-prefixed encoding and compare with Node's digest.
    for (const vector of [
      '',
      'abc',
      'product-space',
      '账号/空间/工作区 ✓ multi-byte',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(63),
      'a'.repeat(64),
      'a'.repeat(65),
      'a'.repeat(200),
    ]) {
      const encodedTuple = [
        vector.length, vector,
        0, '',
        0, '',
      ].join('\u0000')
      const expected = `persist:tab-app-${referenceSha256(encodedTuple).slice(0, 32)}`
      expect(tabAppPartitionForScope({
        accountId: vector,
        productSpaceId: '',
        workspaceId: '',
      })).toBe(expected)
    }
  })

  it('separates every account, ProductSpace, and Workspace tuple', () => {
    const base = { accountId: 'account-a', productSpaceId: 'space-a', workspaceId: 'ws-1' }
    const variants = [
      { ...base },
      { ...base, workspaceId: 'ws-2' },
      { ...base, accountId: 'account-b' },
      { ...base, productSpaceId: 'space-b' },
      // Unambiguous even when fields merely concatenate into each other.
      { accountId: 'account-x1', productSpaceId: 'space-y', workspaceId: 'ws' },
      { accountId: 'account-x', productSpaceId: '1space-y', workspaceId: 'ws' },
    ]
    const partitions = variants.map(variant => tabAppPartitionForScope(variant))
    expect(new Set(partitions).size).toBe(partitions.length)
    for (const partition of partitions) {
      expect(partition).toMatch(/^persist:tab-app-[0-9a-f]{32}$/)
    }
  })

  it('stays collision-free for inputs the superseded 32-bit digest collapsed', () => {
    // Synthetic workspace IDs whose 32-bit FNV-1a digests collide — the
    // regression the old scheme failed. The SHA-256-based names must differ.
    const collisions: Array<[string, string]> = []
    const seen = new Map<string, string>()
    for (let index = 0; collisions.length === 0 && index < 500_000; index += 1) {
      const workspaceId = `ws-collision-probe-${index}`
      let hash = 0x811c9dc5
      for (let position = 0; position < workspaceId.length; position += 1) {
        hash ^= workspaceId.charCodeAt(position)
        hash = Math.imul(hash, 0x01000193) >>> 0
      }
      const digest = hash.toString(36)
      const previous = seen.get(digest)
      if (previous !== undefined) {
        collisions.push([previous, workspaceId])
      } else {
        seen.set(digest, workspaceId)
      }
    }
    expect(collisions).toHaveLength(1)
    const [left, right] = collisions[0]!
    const leftPartition = tabAppPartitionForScope({ accountId: 'account-a', productSpaceId: 'space-a', workspaceId: left })
    const rightPartition = tabAppPartitionForScope({ accountId: 'account-a', productSpaceId: 'space-a', workspaceId: right })
    expect(leftPartition).not.toBe(rightPartition)
  })

  it('reproduces the superseded 425e90a1 partition name exactly', () => {
    // The cleanup must target the REAL orphaned partitions, so the legacy
    // helper is pinned to the historical algorithm byte-for-byte:
    // `persist:tab-app-${fnv1a32(JSON.stringify([account, space, workspace]))
    //   .toString(36).padStart(7, '0')}`.
    const legacyHash = (input: string): string => {
      let hash = 0x811c9dc5
      for (let index = 0; index < input.length; index += 1) {
        hash ^= input.charCodeAt(index)
        hash = Math.imul(hash, 0x01000193) >>> 0
      }
      return hash.toString(36).padStart(7, '0')
    }
    for (const [accountId, productSpaceId, workspaceId] of [
      ['account-a', 'space-a', 'ws-1'],
      ['账号', '空间：研发', '工作区-42'],
      ['account-victim', 'space-victim', 'ws-victim'],
    ]) {
      const expected = `persist:tab-app-${legacyHash(JSON.stringify([accountId, productSpaceId, workspaceId]))}`
      expect(legacyTabAppPartitionForScope({ accountId, productSpaceId, workspaceId })).toBe(expected)
    }
    // The review's concrete example shape.
    expect(legacyTabAppPartitionForScope({
      accountId: 'account-a',
      productSpaceId: 'space-a',
      workspaceId: 'ws-1',
    })).toMatch(/^persist:tab-app-[a-z0-9]{7}$/)
    // And it differs from every current SHA-based partition.
    expect(legacyTabAppPartitionForScope({ accountId: 'account-a', productSpaceId: 'space-a', workspaceId: 'ws-1' }))
      .not.toBe(tabAppPartitionForScope({ accountId: 'account-a', productSpaceId: 'space-a', workspaceId: 'ws-1' }))
  })
})

describe('payment-center partition identity (POO-259)', () => {
  const SCOPE = { accountId: 'account-a', productSpaceId: 'space-a', workspaceId: 'ws-1' }

  it('derives a deterministic, length-prefixed SHA-256 name (Node crypto reference)', () => {
    // Same encoding contract as the tab-app partition: length-prefixed
    // fields joined with NUL, SHA-256 truncated to 32 hex — pinned against
    // Node's digest so renderer and Main cannot drift apart.
    const encodedTuple = [
      SCOPE.accountId.length, SCOPE.accountId,
      SCOPE.productSpaceId.length, SCOPE.productSpaceId,
      SCOPE.workspaceId.length, SCOPE.workspaceId,
    ].join('\u0000')
    const expected = `${PAYMENT_CENTER_PARTITION_PREFIX}${referenceSha256(encodedTuple).slice(0, 32)}`
    expect(paymentCenterPartitionForScope(SCOPE)).toBe(expected)
    expect(paymentCenterPartitionForScope(SCOPE)).toBe(paymentCenterPartitionForScope({ ...SCOPE }))
    expect(paymentCenterPartitionForScope(SCOPE)).toMatch(/^persist:payment-center-[0-9a-f]{32}$/)
  })

  it('separates every account, ProductSpace, and Workspace tuple', () => {
    const variants = [
      { ...SCOPE },
      { ...SCOPE, workspaceId: 'ws-2' },
      { ...SCOPE, accountId: 'account-b' },
      { ...SCOPE, productSpaceId: 'space-b' },
      // Unambiguous even when fields merely concatenate into each other.
      { accountId: 'account-x1', productSpaceId: 'space-y', workspaceId: 'ws' },
      { accountId: 'account-x', productSpaceId: '1space-y', workspaceId: 'ws' },
    ]
    const partitions = variants.map(variant => paymentCenterPartitionForScope(variant))
    expect(new Set(partitions).size).toBe(partitions.length)
    for (const partition of partitions) {
      expect(partition).toMatch(/^persist:payment-center-[0-9a-f]{32}$/)
    }
  })

  it('never equals the tab-app partition for the same scope', () => {
    // The payment guest runs on the trusted admin origin; its partition must
    // stay disjoint from every third-party webapp tab's namespace.
    const scope = { accountId: 'account-a', productSpaceId: 'space-a', workspaceId: 'ws-1' }
    expect(paymentCenterPartitionForScope(scope)).not.toBe(tabAppPartitionForScope(scope))
    expect(paymentCenterPartitionForScope(scope).startsWith('persist:tab-app-')).toBe(false)
    expect(tabAppPartitionForScope(scope).startsWith(PAYMENT_CENTER_PARTITION_PREFIX)).toBe(false)
  })

  it('isPaymentCenterPartition accepts only payment-center names', () => {
    const payment = paymentCenterPartitionForScope(SCOPE)
    expect(isPaymentCenterPartition(payment)).toBe(true)
    expect(isPaymentCenterPartition('persist:payment-center-')).toBe(true)
    // Everything else — including the tab-app namespaces and non-strings —
    // is rejected.
    expect(isPaymentCenterPartition(tabAppPartitionForScope(SCOPE))).toBe(false)
    expect(isPaymentCenterPartition('persist:tab-app-0abcdef')).toBe(false)
    expect(isPaymentCenterPartition('persist:payment-center')).toBe(false)
    expect(isPaymentCenterPartition('persist:other')).toBe(false)
    expect(isPaymentCenterPartition(undefined)).toBe(false)
    expect(isPaymentCenterPartition(null)).toBe(false)
    expect(isPaymentCenterPartition(42 as unknown as string)).toBe(false)
  })
})

// ── POO-326 U5: embedded admin console partitions ───────────────────────────
describe('admin console partition identity (POO-326 U5)', () => {
  const ACCOUNT = 'account-admin'

  it('derives a stable per-account, per-side name with the disjoint prefixes', () => {
    const enterprise = adminConsolePartitionForAccount(ACCOUNT, 'enterprise')
    const creator = adminConsolePartitionForAccount(ACCOUNT, 'creator')
    expect(enterprise).toMatch(/^persist:admin-console-enterprise-[0-9a-f]{32}$/)
    expect(creator).toMatch(/^persist:admin-console-creator-[0-9a-f]{32}$/)
    // The two sides must never share a cookie jar.
    expect(enterprise).not.toBe(creator)
    // Account-scoped: a different account never collides.
    expect(adminConsolePartitionForAccount('account-other', 'enterprise')).not.toBe(enterprise)
  })

  it('reproduces the shared SHA-256 encoding against Node crypto', () => {
    const accountId = '账号/企业 ✓ multi-byte'
    const expected = `persist:admin-console-creator-${referenceSha256(
      [accountId.length, accountId, 'creator'.length, 'creator'].join('\u0000'),
    ).slice(0, 32)}`
    expect(adminConsolePartitionForAccount(accountId, 'creator')).toBe(expected)
  })

  it('is disjoint from the tab-app and payment namespaces', () => {
    const enterprise = adminConsolePartitionForAccount(ACCOUNT, 'enterprise')
    expect(enterprise.startsWith(PAYMENT_CENTER_PARTITION_PREFIX)).toBe(false)
    expect(enterprise.startsWith('persist:tab-app-')).toBe(false)
    expect(adminConsolePartitionForAccount(ACCOUNT, 'creator')).not.toBe(paymentCenterPartitionForScope({
      accountId: ACCOUNT, productSpaceId: 'space-a', workspaceId: 'ws-1',
    }))
  })

  it('isAdminConsolePartition / adminConsoleSideFromPartition parse both sides and reject everything else', () => {
    expect(isAdminConsolePartition(adminConsolePartitionForAccount(ACCOUNT, 'enterprise'))).toBe(true)
    expect(isAdminConsolePartition(adminConsolePartitionForAccount(ACCOUNT, 'creator'))).toBe(true)
    expect(adminConsoleSideFromPartition(adminConsolePartitionForAccount(ACCOUNT, 'enterprise'))).toBe('enterprise')
    expect(adminConsoleSideFromPartition(adminConsolePartitionForAccount(ACCOUNT, 'creator'))).toBe('creator')
    // Foreign namespaces and malformed shapes are rejected.
    expect(adminConsoleSideFromPartition('persist:admin-console-enterprise')).toBeNull()
    expect(adminConsoleSideFromPartition('persist:admin-console-forged')).toBeNull()
    expect(adminConsoleSideFromPartition(paymentCenterPartitionForScope({
      accountId: ACCOUNT, productSpaceId: 's', workspaceId: 'w',
    }))).toBeNull()
    expect(adminConsoleSideFromPartition(tabAppPartitionForScope({
      accountId: ACCOUNT, productSpaceId: 's', workspaceId: 'w',
    }))).toBeNull()
    expect(adminConsoleSideFromPartition(undefined)).toBeNull()
    expect(adminConsoleSideFromPartition(null)).toBeNull()
    expect(isAdminConsolePartition('persist:admin-console-')).toBe(false)
  })
})
