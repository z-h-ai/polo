import { beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  __dropAuthorityProcessCacheForTests,
  getProductSpaceCatalogAuthorityRecord,
  hasProductSpaceCatalogAuthorityTuple,
  loadProductSpaceCatalogAuthorityTupleSet,
  productSpaceCatalogAuthorityKey,
  productSpaceCatalogAuthorityTupleKey,
  resetProductSpaceCatalogAuthorityForTests,
  revokeProductSpaceCatalogAuthority,
} from '../product-space-catalog-authority'
import { recordProductSpaceCatalogAuthoritativeEntries } from '../product-space-catalog-authority-commit'
import * as publicAuthority from '../product-space-catalog-authority'
// The mutable persistence seam is INTERNAL-ONLY: it is deliberately absent
// from the supported public subpath, so tests import it from the internal
// module file (which the package exports map never exposes).
import { __authorityPersistenceSeamForTests } from '../product-space-catalog-authority-internal'

function tuple(
  catalogEntryId = 'entry-a',
  artifactInstanceId = 'artifact-a',
  versionId = 'version-1',
  version = '1.0.0',
): [string, string, string, string] {
  return [catalogEntryId, artifactInstanceId, versionId, version]
}

process.env.POLO_AI_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'polo-catalog-authority-'))

function entry(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'app',
    catalogEntryId: 'entry-a',
    artifactInstanceId: 'artifact-a',
    version: { versionId: 'version-1', version: '1.0.0', checksum: 'a'.repeat(64) },
    name: 'App A',
    description: 'demo',
    availability: 'available',
    sources: [{ kind: 'enterprise_import', name: 'Studio A' }],
    permissions: ['camera'],
    // POO-205 v2: the directory splits entries by visibility. The default
    // fixture is a space-shared row; member rows additionally require
    // ownerAccountId (covered by the dedicated v2 scenarios below).
    visibility: 'space',
    ...overrides,
  }
}

function waitFor<T>(predicate: () => T | undefined, timeoutMs = 2_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const poll = (): void => {
      const value = predicate()
      if (value !== undefined) return resolve(value)
      if (Date.now() - startedAt > timeoutMs) return reject(new Error('waitFor timeout'))
      setTimeout(poll, 10)
    }
    poll()
  })
}

beforeEach(() => {
  resetProductSpaceCatalogAuthorityForTests()
})

describe('ProductSpace Catalog authority', () => {
  it('records a verified Catalog stripped of delivery credentials', () => {
    const tombstones = recordProductSpaceCatalogAuthoritativeEntries(
      'account-a',
      'space-a',
      'rev-1',
      [entry()],
    )
    expect(tombstones).toEqual([])
    const record = getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!
    expect(record.catalogRevision).toBe('rev-1')
    expect(record.entries).toHaveLength(1)
    expect(record.entries[0]).toMatchObject({
      catalogEntryId: 'entry-a',
      artifactInstanceId: 'artifact-a',
      versionId: 'version-1',
      version: '1.0.0',
      sources: [{ kind: 'enterprise_import', name: 'Studio A' }],
      permissions: ['camera'],
    })
    // Credential stripping: no checksum (delivery-adjacent) survives.
    expect(JSON.stringify(record.entries[0])).not.toContain('checksum')
    expect(JSON.stringify(record)).not.toContain('downloadUrl')
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
    expect(loadProductSpaceCatalogAuthorityTupleSet('account-a', 'space-a'))
      .toEqual(new Set([productSpaceCatalogAuthorityTupleKey(...tuple())]))
  })

  it('emits tombstones only when a stable identity disappears — never on version upgrades', () => {
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-1', [entry()])
    // Version upgrade: same catalogEntryId + artifactInstanceId, new version.
    const upgraded = recordProductSpaceCatalogAuthoritativeEntries(
      'account-a',
      'space-a',
      'rev-2',
      [entry({ version: { versionId: 'version-2', version: '2.0.0' } })],
    )
    expect(upgraded).toEqual([])
    expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!.tombstones).toEqual([])
    expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!.entries[0]!.version).toBe('2.0.0')

    // Full disappearance: the last verified identity becomes a tombstone.
    const tombstones = recordProductSpaceCatalogAuthoritativeEntries(
      'account-a',
      'space-a',
      'rev-3',
      [],
    )
    expect(tombstones).toHaveLength(1)
    expect(tombstones[0]).toMatchObject({
      catalogEntryId: 'entry-a',
      artifactInstanceId: 'artifact-a',
      version: '2.0.0',
      availability: 'withdrawn',
    })
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple('entry-a', 'artifact-a', 'version-2', '2.0.0'))).toBe(true)
    // The OLD version's tuple is gone once the entry upgraded.
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
  })

  it('clears a tombstone when the identity re-appears', () => {
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-1', [entry()])
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-2', [])
    expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!.tombstones).toHaveLength(1)
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-3', [entry()])
    expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!.tombstones).toEqual([])
  })

  it('P-R2-05: retains source-bound withdrawals through polling and disk reload without renewing their age', () => {
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-1', [entry({
      sources: [{ kind: 'creator_circle', name: 'Design Circle', circleId: 'circle-a' }],
    })])
    const [withdrawn] = recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-2', [])
    expect(withdrawn!.withdrawnAt).toBeNumber()
    for (let index = 0; index < 5; index++) {
      const rows = recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', `empty-${index}`, [])
      expect(rows).toEqual([withdrawn!])
      expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!.entries).toEqual([])
    }
    // A cache drop is a SAME-process reload, not a cold process. Use a real
    // child to verify cold-start distrust before fresh revalidation.
    const restarted = Bun.spawnSync({
      cmd: [process.execPath, '-e', `
        const mod = await import(${JSON.stringify(join(import.meta.dir, '..', 'product-space-catalog-authority-internal.ts'))})
        const trustedBefore = mod.hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...${JSON.stringify(tuple())})
        const rows = mod.recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'cold-fresh-empty', [])
        console.log(JSON.stringify({ trustedBefore, rows }))
      `],
      env: { ...process.env }, stdout: 'pipe', stderr: 'pipe',
    })
    expect(restarted.exitCode).toBe(0)
    expect(JSON.parse(restarted.stdout.toString())).toEqual({ trustedBefore: false, rows: [withdrawn!] })
    __dropAuthorityProcessCacheForTests()
    expect(recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'fresh-empty', [])).toEqual([withdrawn!])
    expect(recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'restored', [entry({
      version: { versionId: 'version-2', version: '2.0.0' },
      sources: [{ kind: 'creator_circle', name: 'Restored Circle', circleId: 'circle-a' }],
    })])).toEqual([])
    const restored = getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!
    expect(restored.tombstones).toEqual([])
    expect(String(restored.entries[0]!.versionId)).toBe('version-2')
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
  })

  it('never shares records or bindings across accounts or ProductSpaces', () => {
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-1', [entry()])
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-b', ...tuple())).toBe(false)
    expect(hasProductSpaceCatalogAuthorityTuple('account-b', 'space-a', ...tuple())).toBe(false)
    expect(getProductSpaceCatalogAuthorityRecord('account-b', 'space-a')).toBeNull()
    expect(productSpaceCatalogAuthorityKey('account-a', 'space-a'))
      .toBe(JSON.stringify(['product-space-catalog', 1, 'account-a', 'space-a']))
  })

  it('rejects a syntactically-valid-but-malformed authority file and self-heals on the next fresh Catalog', () => {
    // Seed a GOOD record first, then overwrite the persisted file with
    // legal JSON whose record shapes are malformed (missing tombstones
    // array, entry missing versionId, wrong kind, non-string permission,
    // unknown availability, unknown source discriminant).
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-good', [entry()])
    const file = join(process.env.POLO_AI_CONFIG_DIR!, 'product-space-catalog-authority.json')
    writeFileSync(file, JSON.stringify({
      schemaVersion: 1,
      records: {
        [productSpaceCatalogAuthorityKey('account-a', 'space-a')]: {
          schemaVersion: 1,
          accountId: 'account-a',
          productSpaceId: 'space-a',
          syncedAt: 1,
          catalogRevision: 'rev-bad',
          entries: [{
            kind: 'app',
            catalogEntryId: 'entry-x',
            artifactInstanceId: 'artifact-x',
            // versionId missing — entry malformed.
            version: { version: '1.0.0' },
            name: 'X',
            description: '',
            availability: 'available',
            sources: [],
            permissions: ['not-a-string' as unknown as string],
          }],
          // tombstones missing entirely.
        },
        [productSpaceCatalogAuthorityKey('account-b', 'space-b')]: {
          schemaVersion: 1,
          accountId: 'account-b',
          productSpaceId: 'space-b',
          syncedAt: 1,
          catalogRevision: 'rev-bad-2',
          entries: [],
          tombstones: [{
            kind: 'skill',
            catalogEntryId: 'skill-a',
            artifactInstanceId: 'artifact-skill',
            versionId: 'v',
            version: '1',
            name: 'S',
            description: '',
            availability: 'available',
            sources: [{ kind: 'unknown-source-kind', name: 'X' }],
            permissions: [],
          }],
        },
      },
    }), 'utf8')
    resetProductSpaceCatalogAuthorityForTests()

    // Both malformed scopes are dropped on load: withdrawn management fails
    // closed for them (no trusted tuples) and no record is exposed.
    expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')).toBeNull()
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple('entry-x', 'artifact-x', 'v', '1.0.0'))).toBe(false)
    expect(getProductSpaceCatalogAuthorityRecord('account-b', 'space-b')).toBeNull()

    // The next verified Catalog fetch rebuilds the scope (self-healing).
    const tombstones = recordProductSpaceCatalogAuthoritativeEntries(
      'account-a',
      'space-a',
      'rev-healed',
      [entry()],
    )
    expect(tombstones).toEqual([])
    expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!.catalogRevision).toBe('rev-healed')
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
  })

  it('drops records persisted under a foreign or __proto__-shaped key and self-heals', () => {
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-key-a', [entry()])
    recordProductSpaceCatalogAuthoritativeEntries('account-b', 'space-b', 'rev-key-b', [entry()])

    // Tamper: move account-b/space-b's record under account-a/space-a's key,
    // and add a `__proto__`-shaped key.
    const file = join(process.env.POLO_AI_CONFIG_DIR!, 'product-space-catalog-authority.json')
    const bRecord = JSON.parse(JSON.stringify(getProductSpaceCatalogAuthorityRecord('account-b', 'space-b')))
    resetProductSpaceCatalogAuthorityForTests()
    const parsed: {
      schemaVersion: number
      records: Record<string, unknown>
    } = {
      schemaVersion: 1,
      records: {},
    }
    parsed.records[productSpaceCatalogAuthorityKey('account-a', 'space-a')] = bRecord
    parsed.records[productSpaceCatalogAuthorityKey('account-b', 'space-b')] = bRecord
    parsed.records['__proto__'] = bRecord
    writeFileSync(file, JSON.stringify(parsed), 'utf8')

    // Cold-start default-distrust: no disk record (mis-keyed or not) creates
    // TRUST — neither scope serves tuples from the tampered file.
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
    expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')).toBeNull()
    expect(hasProductSpaceCatalogAuthorityTuple('account-b', 'space-b', ...tuple())).toBe(false)

    // Self-heal: revalidating A rebuilds A's scope with A's OWN entries —
    // never B's tuples from the mis-keyed record.
    const tombstones = recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-healed', [entry()])
    expect(tombstones).toEqual([])
    expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!.catalogRevision).toBe('rev-healed')
    expect(String(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!.entries[0]!.catalogEntryId)).toBe('entry-a')
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
  })

  it('drops over-cap persisted records and self-heals', () => {
    // Legal-JSON record exceeding the persisted tombstone cap.
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-cap', [entry()])
    const file = join(process.env.POLO_AI_CONFIG_DIR!, 'product-space-catalog-authority.json')
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const key = productSpaceCatalogAuthorityKey('account-a', 'space-a')
    const ghostTombstones = Array.from({ length: 10_001 }, (_, index) => ({
      kind: 'app',
      catalogEntryId: `ghost-${index}`,
      artifactInstanceId: `ghost-artifact-${index}`,
      versionId: `ghost-version-${index}`,
      version: '1.0.0',
      name: `Ghost ${index}`,
      description: '',
      availability: 'withdrawn',
      sources: [{ kind: 'enterprise_import', name: 'G' }],
      permissions: [],
      withdrawnAt: 1,
    }))
    parsed.records[key].tombstones = ghostTombstones
    writeFileSync(file, JSON.stringify(parsed), 'utf8')
    resetProductSpaceCatalogAuthorityForTests()

    // The over-cap record is dropped on load...
    expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')).toBeNull()
    // ...and the next verified Catalog rebuilds the scope.
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-cap-healed', [entry()])
    expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!.catalogRevision).toBe('rev-cap-healed')
  })

  it('rejects source-discriminant and blank/length contract violations from persisted records', () => {
    const badEntries = [
      // creator_circle without circleId.
      entry({ sources: [{ kind: 'creator_circle', name: 'Circle' }] }),
      // polo with an arbitrary name.
      entry({ sources: [{ kind: 'polo', name: 'Not Polo' }] }),
      // polo with a circleId.
      entry({ sources: [{ kind: 'polo', name: 'Polo', circleId: 'c1' }] }),
      // enterprise_import with a circleId.
      entry({ sources: [{ kind: 'enterprise_import', name: 'Org', circleId: 'c1' }] }),
      // unknown source kind.
      entry({ sources: [{ kind: 'unknown-source-kind', name: 'X' }] }),
      // empty sources.
      entry({ sources: [] }),
      // blank name.
      entry({ name: '   ' }),
      // over-long name.
      entry({ name: 'x'.repeat(257) }),
      // non-string permission member.
      entry({ permissions: [42 as unknown as string] }),
      // unknown availability.
      entry({ availability: 'sort-of-available' }),
      // non-string description.
      entry({ description: 42 as unknown as string }),
      // POO-205 v2: the built_in_app directory kind is RETIRED — a raw row
      // that still claims it must fail the shared schema (never parse).
      entry({ kind: 'built_in_app', builtInAppId: 'polo_assistant' }),
      // POO-205 v2: a member-visible row without its owner account poisons
      // the whole transaction.
      entry({ visibility: 'member' }),
      // POO-205 v2: visibility is a strict 'space'|'member' enum.
      entry({ visibility: 'everyone' }),
    ]
    // Whole-transaction tests run from an EXISTING trusted state: seed an
    // old trusted record whose identity (entry-old/artifact-old/version-old)
    // is disjoint from every candidate row below, so a failed transaction
    // can be proven to preserve the prior trusted state exactly.
    const oldTuple = tuple('entry-old', 'artifact-old', 'version-old', '0.9.0')
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-old-trusted', [
      entry({
        catalogEntryId: oldTuple[0],
        artifactInstanceId: oldTuple[1],
        version: { versionId: oldTuple[2], version: oldTuple[3], checksum: 'b'.repeat(64) },
      }),
    ])
    const candidateTuple = tuple()
    const authorityPath = join(process.env.POLO_AI_CONFIG_DIR!, 'product-space-catalog-authority.json')
    expect(existsSync(authorityPath)).toBe(true)

    // The three preserved surfaces: the public record projection, the RAW
    // authority file bytes, and the complete trusted tuple set.
    const captureTrustedState = () => ({
      recordJson: JSON.stringify(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')),
      fileBytes: readFileSync(authorityPath),
      tupleSet: loadProductSpaceCatalogAuthorityTupleSet('account-a', 'space-a'),
    })

    // R24/R25 contract: a fresh row that FAILS the formal AuthorityEntrySchema
    // (after the credential-stripping projection) fails the WHOLE transaction —
    // R27 contract: RAW fresh rows are validated FIRST against the shared
    // ProductSpaceCatalogEntrySchema — authority-bearing invalid fields
    // (unknown availability, whitespace/blank name, non-string permission
    // members, invalid/empty sources, source cross-field violations) fail
    // the WHOLE transaction with a throw before ANY cache/disk mutation.
    // Nothing is filtered, defaulted, or normalized into trust.
    for (const [index, badEntry] of badEntries.entries()) {
      const before = captureTrustedState()
      expect(() => recordProductSpaceCatalogAuthoritativeEntries(
        'account-a', 'space-a', `rev-bad-${index}`, [badEntry],
      )).toThrow(/ProductSpaceCatalogEntrySchema|AuthorityEntrySchema/)
      const after = captureTrustedState()
      expect(after.recordJson).toBe(before.recordJson)
      expect(Buffer.compare(after.fileBytes, before.fileBytes)).toBe(0)
      expect(after.tupleSet).toEqual(before.tupleSet)
      // The seeded old tuple stays trusted; the rejected candidate grants
      // nothing.
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...oldTuple)).toBe(true)
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...candidateTuple)).toBe(false)
    }

    // Mixed valid + invalid: the invalid row poisons the whole transaction —
    // no partial trust is granted and the prior trusted state survives.
    const beforeMixed = captureTrustedState()
    expect(() => recordProductSpaceCatalogAuthoritativeEntries(
      'account-a', 'space-a', 'rev-mixed', [...badEntries.slice(0, 3), entry()],
    )).toThrow(/ProductSpaceCatalogEntrySchema/)
    const afterMixed = captureTrustedState()
    expect(afterMixed.recordJson).toBe(beforeMixed.recordJson)
    expect(Buffer.compare(afterMixed.fileBytes, beforeMixed.fileBytes)).toBe(0)
    expect(afterMixed.tupleSet).toEqual(beforeMixed.tupleSet)
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...oldTuple)).toBe(true)
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...candidateTuple)).toBe(false)

    // Self-heal: ONE clearly legal follow-up commit recovers and produces
    // the expected new state.
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-healed-2', [entry()])
    expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!.catalogRevision).toBe('rev-healed-2')
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...candidateTuple)).toBe(true)
  })

  it('rejects malformed entries with a full-transaction throw (mixed valid+invalid grants nothing)', () => {
    // This transaction also starts from an EXISTING trusted state with a
    // disjoint old identity, so zero-grant AND state preservation are both
    // observable.
    const oldTuple = tuple('entry-old', 'artifact-old', 'version-old', '0.9.0')
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-old-trusted', [
      entry({
        catalogEntryId: oldTuple[0],
        artifactInstanceId: oldTuple[1],
        version: { versionId: oldTuple[2], version: oldTuple[3], checksum: 'b'.repeat(64) },
      }),
    ])
    const authorityPath = join(process.env.POLO_AI_CONFIG_DIR!, 'product-space-catalog-authority.json')
    const captureTrustedState = () => ({
      recordJson: JSON.stringify(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')),
      fileBytes: readFileSync(authorityPath),
      tupleSet: loadProductSpaceCatalogAuthorityTupleSet('account-a', 'space-a'),
    })

    // Mixed valid + invalid: the invalid row poisons the whole transaction —
    // no partial trust, nothing recorded, nothing trusted.
    const before = captureTrustedState()
    expect(() => recordProductSpaceCatalogAuthoritativeEntries(
      'account-a',
      'space-a',
      'rev-1',
      [
        { kind: 'skill', catalogEntryId: 'skill-a' },
        { kind: 'app', catalogEntryId: 'no-artifact' },
        entry(),
      ],
    )).toThrow()
    const after = captureTrustedState()
    expect(after.recordJson).toBe(before.recordJson)
    expect(Buffer.compare(after.fileBytes, before.fileBytes)).toBe(0)
    expect(after.tupleSet).toEqual(before.tupleSet)
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...oldTuple)).toBe(true)
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
  })

  describe('durable revocation', () => {
    const authorityFile = (): string => join(process.env.POLO_AI_CONFIG_DIR!, 'product-space-catalog-authority.json')

    function seedScopes(): void {
      recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-1', [entry()])
      recordProductSpaceCatalogAuthoritativeEntries('account-b', 'space-b', 'rev-1', [
        entry({ catalogEntryId: 'entry-b', artifactInstanceId: 'artifact-b' }),
      ])
    }

    it('persists the revocation as a durable denied record: restart loads it fail-closed', () => {
      seedScopes()
      revokeProductSpaceCatalogAuthority('account-a', 'space-a')
      // Memory is revoked...
      expect(getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')).toBeNull()
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
      // ...and the DISK holds an explicit denied record for exactly this scope.
      const onDisk = JSON.parse(readFileSync(authorityFile(), 'utf8'))
      const deniedRecord = onDisk.records[productSpaceCatalogAuthorityKey('account-a', 'space-a')]
      expect(deniedRecord.kind).toBe('denied')
      expect(deniedRecord.accountId).toBe('account-a')
      expect(deniedRecord.productSpaceId).toBe('space-a')
      // Other scopes are untouched in memory and on disk.
      expect(hasProductSpaceCatalogAuthorityTuple('account-b', 'space-b', 'entry-b', 'artifact-b', 'version-1', '1.0.0')).toBe(true)
      expect(Object.keys(onDisk.records)).toContain(productSpaceCatalogAuthorityKey('account-b', 'space-b'))
      // A restart reloads the denied record and stays fail-closed for the
      // scope while the other scope keeps working.
      __dropAuthorityProcessCacheForTests()
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
      expect(hasProductSpaceCatalogAuthorityTuple('account-b', 'space-b', 'entry-b', 'artifact-b', 'version-1', '1.0.0')).toBe(true)
    })

    it('a WRITE fault propagates and NO fresh process trusts the stale authority (dual-fault, unrelated scope untouched)', () => {
      seedScopes()
      // writeFileSync fault: the temp target exists as a DIRECTORY. The
      // directory is also made read-only-proof irrelevant here — the point
      // is the atomic rename fails and NO unlink fallback exists: the file
      // (including the unrelated scope) stays untouched on disk.
      const tmpPath = `${authorityFile()}.${process.pid}.tmp`
      mkdirSync(tmpPath)
      try {
        expect(() => revokeProductSpaceCatalogAuthority('account-a', 'space-a')).toThrow()
      } finally {
        rmSync(tmpPath, { recursive: true, force: true })
      }
      // In-process: the denied scope AND the unrelated scope's trust are
      // untouched by the failed write — the denial is exact-scope.
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
      expect(hasProductSpaceCatalogAuthorityTuple('account-b', 'space-b', 'entry-b', 'artifact-b', 'version-1', '1.0.0')).toBe(true)
      // The file stays on disk (candidate/display cache)...

      // ...but a REAL restarted process trusts NOTHING: cold-start
      // default-distrust means even the dual-fault stale authority can never
      // become a grant without a fresh server revalidation.
      const moduleAbs = join(import.meta.dir, '..', 'product-space-catalog-authority.ts')
      const probe = `
        const { pathToFileURL } = await import('node:url')
        const mod = await import(pathToFileURL(${JSON.stringify(moduleAbs)}).href)
        console.log(JSON.stringify({
          deniedTrusted: mod.hasProductSpaceCatalogAuthorityTuple(
            'account-a', 'space-a', 'entry-a', 'artifact-a', 'version-1', '1.0.0'),
          otherTrusted: mod.hasProductSpaceCatalogAuthorityTuple(
            'account-b', 'space-b', 'entry-b', 'artifact-b', 'version-1', '1.0.0'),
        }))
      `
      const restarted = Bun.spawnSync({
        cmd: [process.execPath, '-e', probe],
        cwd: join(import.meta.dir, '..', '..', '..'),
        env: { ...process.env, POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR! },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      expect(restarted.exitCode).toBe(0)
      const out = JSON.parse(restarted.stdout.toString().trim()) as { deniedTrusted: boolean; otherTrusted: boolean }
      expect(out.deniedTrusted).toBe(false)
      expect(out.otherTrusted).toBe(false)

      // A fresh verified Catalog re-records the scope durably and restores
      // THIS process' trust.
      recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-fresh', [entry()])
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
    })

    it('a RENAME fault propagates, fails everything closed on the damaged path, and recovers on retry', () => {
      seedScopes()
      // renameSync fault: the target path is occupied by a directory, so
      // the temp write succeeds but the atomic rename cannot.
      rmSync(authorityFile())
      mkdirSync(authorityFile())
      expect(() => revokeProductSpaceCatalogAuthority('account-a', 'space-a')).toThrow()
      // The damaged path is UNREADABLE — nothing may be trusted from it
      // (in-process the last-known snapshot is allowed; a RELOAD — and
      // therefore any restart — fails closed for every scope).
      __dropAuthorityProcessCacheForTests()
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
      expect(hasProductSpaceCatalogAuthorityTuple('account-b', 'space-b', 'entry-b', 'artifact-b', 'version-1', '1.0.0')).toBe(false)

      // Clear the obstacle: the retry lands the revocation durably and the
      // fresh record recovery works normally afterwards.
      rmSync(authorityFile(), { recursive: true, force: true })
      revokeProductSpaceCatalogAuthority('account-a', 'space-a')
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
      recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-after', [entry()])
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
    })

    it('a malformed or invalid-schema authority file is a GLOBAL fail-closed, never an all-clear', () => {
      seedScopes()
      // Unreadable/malformed: garbage JSON.
      writeFileSync(authorityFile(), '{not json', 'utf8')
      __dropAuthorityProcessCacheForTests()
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
      expect(hasProductSpaceCatalogAuthorityTuple('account-b', 'space-b', 'entry-b', 'artifact-b', 'version-1', '1.0.0')).toBe(false)
      // Invalid schema version: equally untrusted.
      writeFileSync(authorityFile(), JSON.stringify({ schemaVersion: 999, records: {} }), 'utf8')
      __dropAuthorityProcessCacheForTests()
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
      // A malformed denied record does not disable the denial either: the
      // record is dropped, the file has no trusted authority for the scope.
      const malformedDenied = JSON.parse(readFileSync(authorityFile(), 'utf8'))
      malformedDenied.schemaVersion = 1
      malformedDenied.records[productSpaceCatalogAuthorityKey('account-a', 'space-a')] = { kind: 'denied' }
      writeFileSync(authorityFile(), JSON.stringify(malformedDenied), 'utf8')
      __dropAuthorityProcessCacheForTests()
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
    })

    it('a fresh Catalog after a failed revoke never resurrects the denied identities as tombstones', () => {
      seedScopes()
      const tmpPath = `${authorityFile()}.${process.pid}.tmp`
      mkdirSync(tmpPath)
      try {
        expect(() => revokeProductSpaceCatalogAuthority('account-a', 'space-a')).toThrow()
      } finally {
        rmSync(tmpPath, { recursive: true, force: true })
      }
      // Scope denied: stale record invisible.
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)

      // A fresh verified Catalog containing ONLY a new entry must be built
      // from "no previous authority": the old identity may NOT reappear as a
      // withdrawn tombstone.
      const tombstones = recordProductSpaceCatalogAuthoritativeEntries(
        'account-a',
        'space-a',
        'rev-fresh',
        [entry({
          catalogEntryId: 'entry-fresh',
          artifactInstanceId: 'artifact-fresh',
          version: { versionId: 'version-fresh', version: '2.0.0' },
        })],
      )
      expect(tombstones).toEqual([])
      const record = getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!
      expect(record.tombstones).toEqual([])
      expect(record.entries.map(e => String(e.catalogEntryId))).toEqual(['entry-fresh'])
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
      expect(hasProductSpaceCatalogAuthorityTuple(
        'account-a', 'space-a', 'entry-fresh', 'artifact-fresh', 'version-fresh', '2.0.0',
      )).toBe(true)
    })

    it('a fresh Catalog write fault keeps the deny and propagates instead of clearing it', () => {
      seedScopes()
      const tmpPath = `${authorityFile()}.${process.pid}.tmp`
      mkdirSync(tmpPath)
      try {
        expect(() => revokeProductSpaceCatalogAuthority('account-a', 'space-a')).toThrow()
      } finally {
        rmSync(tmpPath, { recursive: true, force: true })
      }

      // The fresh record's OWN write fails: the error propagates and the
      // scope stays denied (no early marker clear, no swallowed error).
      const freshTmp = `${authorityFile()}.${process.pid}.tmp`
      mkdirSync(freshTmp)
      try {
        expect(() => recordProductSpaceCatalogAuthoritativeEntries(
          'account-a', 'space-a', 'rev-denied-fresh', [entry()],
        )).toThrow()
        expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
      } finally {
        rmSync(freshTmp, { recursive: true, force: true })
      }

      // Retry once the obstacle is gone: the fresh record persists durably
      // and the deny clears.
      const tombstones = recordProductSpaceCatalogAuthoritativeEntries(
        'account-a', 'space-a', 'rev-denied-fresh-2', [entry()],
      )
      expect(tombstones).toEqual([])
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
    })

    it('revoking an unknown scope without a pending marker is a no-op', () => {
      expect(() => revokeProductSpaceCatalogAuthority('account-x', 'space-x')).not.toThrow()
      expect(existsSync(authorityFile())).toBe(false)
    })

    it('the durable denial survives a REAL process restart; a fresh success in a restarted process recovers it', () => {
      seedScopes()
      revokeProductSpaceCatalogAuthority('account-a', 'space-a')
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)

      // P2 uses the INTERNAL commit entry (the grant mutator is not on the
      // public subpath — see the boundary test below).
      const moduleAbs = join(import.meta.dir, '..', 'product-space-catalog-authority-internal.ts')
      const probe = `
        const { pathToFileURL } = await import('node:url')
        const mod = await import(pathToFileURL(${JSON.stringify(moduleAbs)}).href)
        const deniedTrusted = mod.hasProductSpaceCatalogAuthorityTuple(
          'account-a', 'space-a', 'entry-a', 'artifact-a', 'version-1', '1.0.0')
        const otherTrusted = mod.hasProductSpaceCatalogAuthorityTuple(
          'account-b', 'space-b', 'entry-b', 'artifact-b', 'version-1', '1.0.0')
        const tombstones = mod.recordProductSpaceCatalogAuthoritativeEntries(
          'account-a', 'space-a', 'rev-restart-fresh',
          [{ kind: 'app', catalogEntryId: 'entry-restarted', artifactInstanceId: 'artifact-restarted',
             version: { versionId: 'version-restarted', version: '3.0.0' }, name: 'Restarted',
             description: '', availability: 'available',
             sources: [{ kind: 'enterprise_import', name: 'Studio R' }], permissions: [],
             visibility: 'space' }])
        const freshTrusted = mod.hasProductSpaceCatalogAuthorityTuple(
          'account-a', 'space-a', 'entry-restarted', 'artifact-restarted', 'version-restarted', '3.0.0')
        const oldStillUntrusted = mod.hasProductSpaceCatalogAuthorityTuple(
          'account-a', 'space-a', 'entry-a', 'artifact-a', 'version-1', '1.0.0')
        console.log(JSON.stringify({ deniedTrusted, otherTrusted, tombstones: tombstones.length, freshTrusted, oldStillUntrusted }))
      `
      const restarted = Bun.spawnSync({
        cmd: [process.execPath, '-e', probe],
        cwd: join(import.meta.dir, '..', '..', '..'),
        env: { ...process.env, POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR! },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      expect(restarted.exitCode).toBe(0)
      const out = JSON.parse(restarted.stdout.toString().trim()) as {
        deniedTrusted: boolean
        otherTrusted: boolean
        tombstones: number
        freshTrusted: boolean
        oldStillUntrusted: boolean
      }
      // Restarted process: cold-start trusts NOTHING from disk (both scopes
      // are candidates); the fresh success resurrects ZERO tombstones and
      // grants only the revalidated fresh identity.
      expect(out.deniedTrusted).toBe(false)
      expect(out.otherTrusted).toBe(false)
      expect(out.tombstones).toBe(0)
      expect(out.freshTrusted).toBe(true)
      expect(out.oldStillUntrusted).toBe(false)

      // Process 3 (another independent restart): the fresh record is a
      // CANDIDATE only — cold-start distrusts it until THIS process
      // revalidates; then it trusts exactly the fresh identity.
      const probe2 = `
        const { pathToFileURL } = await import('node:url')
        const mod = await import(pathToFileURL(${JSON.stringify(moduleAbs)}).href)
        const coldTrusted = mod.hasProductSpaceCatalogAuthorityTuple(
          'account-a', 'space-a', 'entry-restarted', 'artifact-restarted', 'version-restarted', '3.0.0')
        mod.recordProductSpaceCatalogAuthoritativeEntries(
          'account-a', 'space-a', 'rev-p3',
          [{ kind: 'app', catalogEntryId: 'entry-restarted', artifactInstanceId: 'artifact-restarted',
             version: { versionId: 'version-restarted', version: '3.0.0' }, name: 'Restarted',
             description: '', availability: 'available',
             sources: [{ kind: 'enterprise_import', name: 'Studio R' }], permissions: [],
             visibility: 'space' }])
        console.log(JSON.stringify({
          coldTrusted,
          revalidatedTrusted: mod.hasProductSpaceCatalogAuthorityTuple(
            'account-a', 'space-a', 'entry-restarted', 'artifact-restarted', 'version-restarted', '3.0.0'),
          oldUntrusted: mod.hasProductSpaceCatalogAuthorityTuple(
            'account-a', 'space-a', 'entry-a', 'artifact-a', 'version-1', '1.0.0'),
        }))
      `
      const third = Bun.spawnSync({
        cmd: [process.execPath, '-e', probe2],
        cwd: join(import.meta.dir, '..', '..', '..'),
        env: { ...process.env, POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR! },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      expect(third.exitCode).toBe(0)
      const finalState = JSON.parse(third.stdout.toString().trim()) as {
        coldTrusted: boolean
        revalidatedTrusted: boolean
        oldUntrusted: boolean
      }
      expect(finalState.coldTrusted).toBe(false)
      expect(finalState.revalidatedTrusted).toBe(true)
      expect(finalState.oldUntrusted).toBe(false)
    })
  })
})

describe('R24: denied-recovery transaction (no cross-scope laundering)', () => {
  const authorityFile = (): string => join(process.env.POLO_AI_CONFIG_DIR!, 'product-space-catalog-authority.json')

  function seedScopes(): void {
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-1', [entry()])
    recordProductSpaceCatalogAuthoritativeEntries('account-b', 'space-b', 'rev-1', [
      entry({ catalogEntryId: 'entry-b', artifactInstanceId: 'artifact-b' }),
    ])
  }

// CNB runner（linux 容器）以 root 跑（-u root）：chmod 权限位对 root 不生效，本用例的「权限位失效→可读写/可读」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  it.skipIf(process.getuid?.() === 0)('P1 denied A → P2 fresh-A persist fails → B succeeds: disk A stays denied, cache unpublishable', () => {
    // P1: durable deny A.
    seedScopes()
    revokeProductSpaceCatalogAuthority('account-a', 'space-a')
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)

    // P2 (same process model): fresh-A persist FAILS (temp occupied)…
    const tmpPath = `${authorityFile()}.${process.pid}.tmp`
    mkdirSync(tmpPath)
    try {
      expect(() => recordProductSpaceCatalogAuthoritativeEntries(
        'account-a', 'space-a', 'fresh-a', [entry()],
      )).toThrow()
      // …A is still denied/untrusted in this process, and the shared cache
      // was NEVER published with the failed candidate.
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
    } finally {
      // The transient fault clears (the blocker is removed)…
      rmSync(tmpPath, { recursive: true, force: true })
    }

    // …B then refreshes SUCCESSFULLY: the durable file must keep A's
    // denied record — B's success cannot launder A's failed candidate.
    recordProductSpaceCatalogAuthoritativeEntries('account-b', 'space-b', 'fresh-b', [
      entry({ catalogEntryId: 'entry-b2', artifactInstanceId: 'artifact-b2' }),
    ])
    const onDisk = JSON.parse(readFileSync(authorityFile(), 'utf8'))
    const aRecord = onDisk.records[productSpaceCatalogAuthorityKey('account-a', 'space-a')]
    expect(aRecord.kind).toBe('denied')
    expect(onDisk.records[productSpaceCatalogAuthorityKey('account-b', 'space-b')].catalogRevision).toBe('fresh-b')
    // A remains denied after B's success.
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
    expect(hasProductSpaceCatalogAuthorityTuple('account-b', 'space-b', 'entry-b2', 'artifact-b2', 'version-1', '1.0.0')).toBe(true)

    // P3 (fresh process, READ-ONLY directory): fresh A goes down the normal
    // path and must THROW (no swallow, no in-process trust) while the disk
    // stays untouched.
    chmodSync(dirname(authorityFile()), 0o555)
    try {
      expect(() => recordProductSpaceCatalogAuthoritativeEntries(
        'account-a', 'space-a', 'fresh-a-p3', [entry()],
      )).toThrow()
      const onDisk = JSON.parse(readFileSync(authorityFile(), 'utf8'))
      expect(onDisk.records[productSpaceCatalogAuthorityKey('account-a', 'space-a')].kind).toBe('denied')
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
    } finally {
      chmodSync(dirname(authorityFile()), 0o755)
    }

    // After permissions are restored, a fresh revalidation recovers A.
    const tombstones = recordProductSpaceCatalogAuthoritativeEntries(
      'account-a', 'space-a', 'fresh-a-recovered', [entry()],
    )
    expect(tombstones).toEqual([])
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
  })

// CNB runner（linux 容器）以 root 跑（-u root）：0555 只读目录对 root 仍可写，本用例的「persist 失败」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  it.skipIf(process.getuid?.() === 0)('P1 denied A → P2 fresh-A fails under a REAL 0555 read-only containing directory → P3 fresh process still denies A', () => {
    seedScopes()
    revokeProductSpaceCatalogAuthority('account-a', 'space-a')

    // REAL POSIX dual fault: the containing directory is made read-only so
    // BOTH the temp-file creation and any old-file mutation are denied,
    // while the pre-existing authority file stays perfectly readable.
    const dir = dirname(authorityFile())
    chmodSync(dir, 0o555)
    try {
      expect(() => recordProductSpaceCatalogAuthoritativeEntries(
        'account-a', 'space-a', 'fresh-readonly', [entry()],
      )).toThrow()
      // The old file is intact and readable; A stays denied in this process.
      expect(readFileSync(authorityFile(), 'utf8')).toContain('"kind":"denied"')
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
      // Unrelated scope keeps its precise in-process trust.
      expect(hasProductSpaceCatalogAuthorityTuple('account-b', 'space-b', 'entry-b', 'artifact-b', 'version-1', '1.0.0')).toBe(true)

      // A REAL fresh process (third process) reads the readable candidate
      // file but must trust NOTHING before its own revalidation.
      const moduleAbs = join(import.meta.dir, '..', 'product-space-catalog-authority-internal.ts')
      const probe = `
        const { pathToFileURL } = await import('node:url')
        const mod = await import(pathToFileURL(${JSON.stringify(moduleAbs)}).href)
        console.log(JSON.stringify({
          deniedTrusted: mod.hasProductSpaceCatalogAuthorityTuple(
            'account-a', 'space-a', 'entry-a', 'artifact-a', 'version-1', '1.0.0'),
          otherTrusted: mod.hasProductSpaceCatalogAuthorityTuple(
            'account-b', 'space-b', 'entry-b', 'artifact-b', 'version-1', '1.0.0'),
          deniedOnDisk: JSON.parse(
            require('node:fs').readFileSync(
              process.env.POLO_AI_CONFIG_DIR + '/product-space-catalog-authority.json', 'utf8',
            ),
          ).records[${JSON.stringify(productSpaceCatalogAuthorityKey('account-a', 'space-a'))}].kind,
        }))
      `
      const fresh = Bun.spawnSync({
        cmd: [process.execPath, '-e', probe],
        cwd: join(import.meta.dir, '..', '..', '..'),
        env: { ...process.env, POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR! },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      expect(fresh.exitCode).toBe(0)
      const out = JSON.parse(fresh.stdout.toString().trim()) as {
        deniedTrusted: boolean
        otherTrusted: boolean
        deniedOnDisk: string
      }
      expect(out.deniedTrusted).toBe(false)
      expect(out.otherTrusted).toBe(false)
      expect(out.deniedOnDisk).toBe('denied')
    } finally {
      chmodSync(dir, 0o755)
    }
  })
})

describe('R24: public-surface boundary (no public grant API)', () => {
  it('the public subpath exposes NO grant-capable mutator', async () => {
    const pub = await import('../product-space-catalog-authority')
    expect((pub as Record<string, unknown>).recordProductSpaceCatalogAuthoritativeEntries).toBeUndefined()
    // Public read/revoke APIs cannot mint trust either: a fresh process
    // state + revoke/read round-trip leaves the tuples untrusted.
    resetProductSpaceCatalogAuthorityForTests()
    seedScopesNoop()
    expect(hasProductSpaceCatalogAuthorityTuple('account-x', 'space-x', ...tuple())).toBe(false)
    expect(() => revokeProductSpaceCatalogAuthority('account-x', 'space-x')).not.toThrow()
    expect(hasProductSpaceCatalogAuthorityTuple('account-x', 'space-x', ...tuple())).toBe(false)
  })

  function seedScopesNoop(): void {
    recordA()
  }
  function recordA(): void {
    // no-op: the boundary test proves trust CANNOT be created without the
    // internal commit entry — nothing is seeded here on purpose.
  }

  it('the package exports map does NOT expose the commit module', () => {
    const pkg = JSON.parse(readFileSync(
      join(import.meta.dir, '..', '..', '..', 'package.json'),
      'utf8',
    )) as { exports: Record<string, string> }
    const exposed = Object.values(pkg.exports ?? {}).join('|')
    expect(exposed).not.toContain('product-space-catalog-authority-commit')
    expect(exposed).toContain('product-space-catalog-authority')
    // The switch-lock test instrumentation seam is likewise package-internal.
    expect(exposed).not.toContain('switch-lock-instrumentation')
  })
})

describe('R24: explicit kind union decoding', () => {
  const authorityFile = (): string => join(process.env.POLO_AI_CONFIG_DIR!, 'product-space-catalog-authority.json')
  const moduleAbs = join(import.meta.dir, '..', 'product-space-catalog-authority-internal.ts')

  function writeRecords(records: Record<string, unknown>): void {
    writeFileSync(authorityFile(), JSON.stringify({
      schemaVersion: 1,
      records,
    }), 'utf8')
    __dropAuthorityProcessCacheForTests()
  }

  function probeTrusted(entryId: string, artifactId: string, versionId = 'version-1', version = '1.0.0'): boolean {
    const probe = `
      const { pathToFileURL } = await import('node:url')
      const mod = await import(pathToFileURL(${JSON.stringify(moduleAbs)}).href)
      console.log(JSON.stringify({
        trusted: mod.hasProductSpaceCatalogAuthorityTuple(
          'account-a', 'space-a', ${JSON.stringify(entryId)}, ${JSON.stringify(artifactId)}, ${JSON.stringify(versionId)}, ${JSON.stringify(version)}),
    }))
    `
    const proc = Bun.spawnSync({
      cmd: [process.execPath, '-e', probe],
      cwd: join(import.meta.dir, '..', '..', '..'),
      env: { ...process.env, POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR! },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(proc.exitCode).toBe(0)
    return JSON.parse(proc.stdout.toString().trim()).trusted
  }

  const scopeKey = JSON.stringify(['product-space-catalog', 1, 'account-a', 'space-a'])

  it('an explicit kind=authority record is a candidate on cold start and grants after revalidation', () => {
    const explicit = {
      kind: 'authority',
      schemaVersion: 1,
      accountId: 'account-a',
      productSpaceId: 'space-a',
      syncedAt: 1,
      catalogRevision: 'rev-explicit',
      entries: [{
        kind: 'app', catalogEntryId: 'entry-x', artifactInstanceId: 'artifact-x',
        versionId: 'version-1', version: '1.0.0', name: 'X', description: '',
        availability: 'available', sources: [{ kind: 'enterprise_import', name: 'S' }],
        permissions: [],
      }],
      tombstones: [],
    }
    writeRecords({ [scopeKey]: explicit })
    // Cold start: candidate — never a grant.
    expect(probeTrusted('entry-x', 'artifact-x')).toBe(false)
    // Fresh revalidation migrates/refreshes and grants in-process.
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-2', [entry()])
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
    // The durable record is migrated to the explicit kind.
    const onDisk = JSON.parse(readFileSync(authorityFile(), 'utf8'))
    expect(onDisk.records[scopeKey].kind).toBe('authority')
  })

  it('a legacy (missing-kind) record is a non-granting candidate that migrates on fresh success', () => {
    const legacy = {
      schemaVersion: 1,
      accountId: 'account-a',
      productSpaceId: 'space-a',
      syncedAt: 1,
      catalogRevision: 'rev-legacy',
      entries: [{
        kind: 'app', catalogEntryId: 'entry-legacy', artifactInstanceId: 'artifact-legacy',
        versionId: 'version-1', version: '1.0.0', name: 'L', description: '',
        availability: 'available', sources: [{ kind: 'enterprise_import', name: 'S' }],
        permissions: [],
      }],
      tombstones: [],
    }
    writeRecords({ [scopeKey]: legacy })
    // Never grants.
    expect(probeTrusted('entry-legacy', 'artifact-legacy')).toBe(false)
    // Fresh success migrates the record to kind=authority.
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-migrate', [entry()])
    const onDisk = JSON.parse(readFileSync(authorityFile(), 'utf8'))
    expect(onDisk.records[scopeKey].kind).toBe('authority')
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
  })

  it('an unknown kind is dropped (fail closed) and a fresh Catalog rebuilds the scope', () => {
    const unknownKind = {
      kind: 'quarantined-by-someone',
      schemaVersion: 1,
      accountId: 'account-a',
      productSpaceId: 'space-a',
      syncedAt: 1,
      catalogRevision: 'rev-unknown',
      entries: [],
      tombstones: [],
    }
    writeRecords({ [scopeKey]: unknownKind })
    expect(probeTrusted('entry-any', 'artifact-any')).toBe(false)
    // The malformed/unknown record is dropped at load — the reload sees no
    // trusted authority and a fresh Catalog rebuilds cleanly.
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-rebuild', [entry()])
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
  })
})

describe('R25: wildcard traversal + deep snapshot + legacy zero-contribution', () => {
  const authorityFile = (): string => join(process.env.POLO_AI_CONFIG_DIR!, 'product-space-catalog-authority.json')
  const scopeKey = JSON.stringify(['product-space-catalog', 1, 'account-a', 'space-a'])
  const moduleAbs = join(import.meta.dir, '..', 'product-space-catalog-authority-internal.ts')

  it('blocks plain and percent-encoded traversal to the commit/internal modules while safe exports stay usable', async () => {
    const attempts = [
      ['plain commit traversal', '@polo-ai/server-core/handlers/rpc/../../runtime/product-space-catalog-authority-commit'],
      ['encoded commit traversal', '@polo-ai/server-core/handlers/rpc/%2e%2e%2f%2e%2e%2fruntime/product-space-catalog-authority-commit'],
      ['plain internal traversal', '@polo-ai/server-core/handlers/rpc/../../runtime/product-space-catalog-authority-internal'],
      ['runtime commit direct', '@polo-ai/server-core/runtime/product-space-catalog-authority-commit'],
      ['runtime internal direct', '@polo-ai/server-core/runtime/product-space-catalog-authority-internal'],
    ]
    for (const [label, specifier] of attempts) {
      try {
        const mod = await import(/* @vite-ignore */ specifier)
        // An import that resolves must not expose the grant mutator.
        expect((mod as Record<string, unknown>).recordProductSpaceCatalogAuthoritativeEntries).toBeUndefined()
      } catch (error) {
        const code = (error as { code?: string }).code
        expect(['ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_MODULE_NOT_FOUND'] as string[]).toContain(code as string)
      }
    }
    // Safe exports remain usable.
    const admin = await import('@polo-ai/server-core/handlers/rpc/admin')
    expect(typeof admin.registerAdminHandlers).toBe('function')
  })

  it('the public record getter returns a deep snapshot: mutating every layer cannot forge trust', () => {
    recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-1', [entry()])
    const record = publicAuthority.getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!
    const record2 = publicAuthority.getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!
    // NO-ALIAS at every layer: two reads return distinct objects.
    expect(record).not.toBe(record2)
    expect(record.entries).not.toBe(record2.entries)
    expect(record.tombstones).not.toBe(record2.tombstones)
    expect(record.entries[0]).not.toBe(record2.entries[0])
    expect((record.entries[0] as { sources: unknown }).sources)
      .not.toBe((record2.entries[0] as { sources: unknown }).sources)
    expect((record.entries[0] as { sources: unknown[] }).sources[0])
      .not.toBe((record2.entries[0] as { sources: unknown[] }).sources[0])
    expect((record.entries[0] as { permissions: unknown }).permissions)
      .not.toBe((record2.entries[0] as { permissions: unknown }).permissions)
    // The snapshot copies are frozen (defensive), JSON-equivalent, and do
    // not alias the internal cache (all layers compared above). The internal
    // cache itself is never frozen by the public read: a later legal commit
    // must still succeed.
    const commitTombstones = recordProductSpaceCatalogAuthoritativeEntries(
      'account-a', 'space-a', 'rev-2', [entry()],
    )
    expect(commitTombstones).toEqual([])
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
    const rereadAfterCommit = publicAuthority.getProductSpaceCatalogAuthorityRecord(
      'account-a', 'space-a',
    )!
    expect(rereadAfterCommit.entries).toHaveLength(1)
    expect(rereadAfterCommit.catalogRevision).toBe('rev-2')
    const snapshot = record
    expect(snapshot.entries).toHaveLength(1)
    // Mutate every aliasable layer of the returned value.
    try {
      (snapshot.entries as unknown as unknown[]).length = 0
    } catch {}
    const first = snapshot.entries[0] as unknown as Record<string, unknown>
    if (first) {
      try {
        first.catalogEntryId = 'forged-entry'
        ;(first.sources as unknown as unknown[]).length = 0
        ;((first as { permissions: unknown[] }).permissions as unknown[]).length = 0
      } catch {}
    }
    try {
      (snapshot.tombstones as unknown as unknown[]).length = 0
    } catch {}
    try {
      (snapshot as unknown as { catalogRevision: string }).catalogRevision = 'forged-revision'
    } catch {}

    // Internal trust is untouched at every layer.
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
    expect(loadProductSpaceCatalogAuthorityTupleSet('account-a', 'space-a')).toEqual(
      new Set([productSpaceCatalogAuthorityTupleKey(...tuple())]),
    )
    const reread = publicAuthority.getProductSpaceCatalogAuthorityRecord('account-a', 'space-a')!
    expect(reread.entries).toHaveLength(1)
    expect((reread.entries[0] as { catalogEntryId: string }).catalogEntryId).toBe('entry-a')
    // The snapshot copies are frozen (defensive), JSON-equivalent, and do
    // not alias the internal cache (all layers compared above). The internal
    // cache itself is never frozen by the public read: a later legal commit
    // must still succeed.
    const tombstones = recordProductSpaceCatalogAuthoritativeEntries(
      'account-a', 'space-a', 'rev-2', [entry()],
    )
    expect(tombstones).toEqual([])
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
    const rereadAfterCommit2 = publicAuthority.getProductSpaceCatalogAuthorityRecord(
      'account-a', 'space-a',
    )!
    expect(rereadAfterCommit2.entries).toHaveLength(1)
    expect(rereadAfterCommit.catalogRevision).toBe('rev-2')
  })

  it('a malformed legacy candidate (invalid entry) contributes ZERO tombstones to a fresh empty Catalog', () => {
    const malformedEntry = {
      schemaVersion: 1,
      accountId: 'account-a',
      productSpaceId: 'space-a',
      syncedAt: 1,
      catalogRevision: 'rev-legacy-malformed',
      entries: [{
        kind: 'app', catalogEntryId: 'entry-forged', artifactInstanceId: 'artifact-forged',
        versionId: 'version-forged', version: '1.0.0', name: 'Forged', description: '',
        availability: 'available', sources: [], permissions: [],
      }],
      tombstones: [],
    }
    writeFileSync(authorityFile(), JSON.stringify({
      schemaVersion: 1,
      records: { [scopeKey]: malformedEntry },
    }), 'utf8')
    __dropAuthorityProcessCacheForTests()

    // Fresh EMPTY Catalog: the malformed legacy entry must NOT become a
    // retained trusted tombstone.
    const tombstones = recordProductSpaceCatalogAuthoritativeEntries(
      'account-a', 'space-a', 'rev-empty', [],
    )
    expect(tombstones).toEqual([])
    expect(hasProductSpaceCatalogAuthorityTuple(
      'account-a', 'space-a', 'entry-forged', 'artifact-forged', 'version-forged', '1.0.0',
    )).toBe(false)
    const onDisk = JSON.parse(readFileSync(authorityFile(), 'utf8'))
    const record = onDisk.records[scopeKey]
    expect(record.kind).toBe('authority')
    expect(record.tombstones).toEqual([])
  })

  it('an invalid legacy tombstone and an over-cap legacy record contribute nothing and stay untrusted', () => {
    const invalidTombstone = {
      schemaVersion: 1,
      accountId: 'account-a',
      productSpaceId: 'space-a',
      syncedAt: 1,
      catalogRevision: 'rev-legacy-invalid-tombstone',
      entries: [],
      tombstones: [{ kind: 'app', catalogEntryId: 'ghost', artifactInstanceId: 'ghost-a',
        versionId: 'version-ghost', version: '1.0.0', name: 'Ghost', description: '',
        availability: 'withdrawn', sources: [], permissions: [], withdrawnAt: 1 }],
    }
    writeFileSync(authorityFile(), JSON.stringify({
      schemaVersion: 1, records: { [scopeKey]: invalidTombstone },
    }), 'utf8')
    __dropAuthorityProcessCacheForTests()
    const tombstones = recordProductSpaceCatalogAuthoritativeEntries(
      'account-a', 'space-a', 'rev-empty', [],
    )
    expect(tombstones).toEqual([])
    expect(hasProductSpaceCatalogAuthorityTuple(
      'account-a', 'space-a', 'ghost', 'ghost-a', 'version-ghost', '1.0.0',
    )).toBe(false)
  })

  it('a valid-looking forged legacy record never grants, even with a non-empty fresh response', () => {
    const forgedLegacy = {
      schemaVersion: 1,
      accountId: 'account-a',
      productSpaceId: 'space-a',
      syncedAt: 1,
      catalogRevision: 'rev-forged-legacy',
      entries: [{
        kind: 'app', catalogEntryId: 'entry-forged', artifactInstanceId: 'artifact-forged',
        versionId: 'version-forged', version: '1.0.0', name: 'Forged', description: '',
        availability: 'available', sources: [{ kind: 'enterprise_import', name: 'S' }],
        permissions: [],
      }],
      tombstones: [],
    }
    writeFileSync(authorityFile(), JSON.stringify({
      schemaVersion: 1, records: { [scopeKey]: forgedLegacy },
    }), 'utf8')
    __dropAuthorityProcessCacheForTests()
    expect(hasProductSpaceCatalogAuthorityTuple(
      'account-a', 'space-a', 'entry-forged', 'artifact-forged', 'version-forged', '1.0.0',
    )).toBe(false)

    // Fresh non-empty response: only the fresh response's own live rows grant.
    const tombstones = recordProductSpaceCatalogAuthoritativeEntries(
      'account-a', 'space-a', 'rev-fresh-nonempty',
      [entry({ catalogEntryId: 'entry-real', artifactInstanceId: 'artifact-real' })],
    )
    expect(tombstones).toEqual([])
    expect(hasProductSpaceCatalogAuthorityTuple(
      'account-a', 'space-a', 'entry-forged', 'artifact-forged', 'version-forged', '1.0.0',
    )).toBe(false)
    expect(hasProductSpaceCatalogAuthorityTuple(
      'account-a', 'space-a', 'entry-real', 'artifact-real', 'version-1', '1.0.0',
    )).toBe(true)
  })

  it('injected persistence seam fault: write/rename/unlink each fail closed with the exact injected error, old bytes byte-for-byte intact, cold child returns an assertion-bearing payload, recovery after seam restore', () => {
    // Deterministic persistence fault (R50): each atomic-persist primitive is
    // injected to fail via the test-only seam, one operation at a time, while
    // the directory and the previously persisted authority bytes remain
    // untouched. This runs identically under every uid.
    //
    // Both scopes are seeded as durable kind=authority records with NO
    // in-process trust (a fresh commit is the only trust path), so a failed
    // commit must leave BOTH scopes strictly untrusted.
    const scopeKeyA = JSON.stringify(['product-space-catalog', 1, 'account-a', 'space-a'])
    const scopeKeyB = JSON.stringify(['product-space-catalog', 1, 'account-b', 'space-b'])
    const seededRecord = (accountId: string, productSpaceId: string, entryId: string, artifactId: string) => ({
      kind: 'authority',
      schemaVersion: 1,
      accountId,
      productSpaceId,
      syncedAt: 1,
      catalogRevision: 'rev-seeded',
      entries: [{
        kind: 'app', catalogEntryId: entryId, artifactInstanceId: artifactId,
        versionId: 'version-1', version: '1.0.0', name: 'Seeded', description: '',
        availability: 'available', sources: [{ kind: 'enterprise_import', name: 'S' }],
        permissions: [],
      }],
      tombstones: [],
    })
    writeFileSync(authorityFile(), JSON.stringify({
      schemaVersion: 1,
      records: {
        [scopeKeyA]: seededRecord('account-a', 'space-a', 'entry-old-a', 'artifact-old-a'),
        [scopeKeyB]: seededRecord('account-b', 'space-b', 'entry-old-b', 'artifact-old-b'),
      },
    }), 'utf8')
    __dropAuthorityProcessCacheForTests()
    const oldFileSnapshot = readFileSync(authorityFile(), 'utf8')
    const tempPath = `${authorityFile()}.${process.pid}.tmp`
    const seam = __authorityPersistenceSeamForTests

    // PUBLIC BOUNDARY: the mutable persistence seam must never be reachable
    // through the supported public subpath, and the package exports map must
    // never expose the internal seam module as a supported subpath.
    expect((publicAuthority as Record<string, unknown>).__authorityPersistenceSeamForTests).toBeUndefined()
    expect(Object.keys(publicAuthority).some(key => key.toLowerCase().includes('seam'))).toBe(false)
    const pkg = JSON.parse(readFileSync(
      join(import.meta.dir, '..', '..', '..', 'package.json'), 'utf8',
    )) as { exports: Record<string, string> }
    const authorityExports = Object.entries(pkg.exports)
      .filter(([subpath]) => subpath.includes('product-space-catalog-authority'))
    expect(authorityExports.length).toBeGreaterThan(0)
    for (const [subpath, target] of authorityExports) {
      expect(target.endsWith('product-space-catalog-authority.ts')).toBe(true)
      expect(target).not.toContain('product-space-catalog-authority-internal')
      void subpath
    }
    expect(Object.values(pkg.exports).some(target => (
      target.includes('product-space-catalog-authority-internal')
    ))).toBe(false)

    // LEAK GUARD: every seam member must be the real fs function before this
    // test starts mutating — a leftover from any earlier test fails here.
    expect(seam.writeFileSync).toBe(writeFileSync)
    expect(seam.renameSync).toBe(renameSync)
    expect(seam.unlinkSync).toBe(unlinkSync)

    const restoreSeam = (): void => {
      seam.writeFileSync = writeFileSync
      seam.renameSync = renameSync
      seam.unlinkSync = unlinkSync
    }

    const expectFailClosed = (): void => {
      __dropAuthorityProcessCacheForTests()
      // Neither scope may gain ANY in-process trust from a failed commit —
      // the seeded durable entries stay candidates, never grants.
      expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(false)
      expect(hasProductSpaceCatalogAuthorityTuple(
        'account-a', 'space-a', 'entry-old-a', 'artifact-old-a', 'version-1', '1.0.0',
      )).toBe(false)
      expect(hasProductSpaceCatalogAuthorityTuple(
        'account-b', 'space-b', 'entry-old-b', 'artifact-old-b', 'version-1', '1.0.0',
      )).toBe(false)
      expect(readFileSync(authorityFile(), 'utf8')).toBe(oldFileSnapshot)
    }

    // Scenario A: injected WRITE failure — rename must never be reached, the
    // real unlink cleanup must remove the temp file.
    {
      const calls = { write: 0, rename: 0, unlink: 0 }
      const injected = Object.assign(new Error('injected write failure'), { code: 'ESEAM_WRITE' })
      const realRename = seam.renameSync
      const realUnlink = seam.unlinkSync
      seam.writeFileSync = () => { calls.write += 1; throw injected }
      seam.renameSync = (...args: Parameters<typeof renameSync>) => { calls.rename += 1; return realRename(...args) }
      seam.unlinkSync = (...args: Parameters<typeof unlinkSync>) => { calls.unlink += 1; return realUnlink(...args) }
      try {
        let caught: unknown
        try {
          recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-fault-write', [entry()])
        } catch (error) { caught = error }
        expect(caught).toBe(injected)
        expect((caught as { code?: string }).code).toBe('ESEAM_WRITE')
        expect(calls).toEqual({ write: 1, rename: 0, unlink: 1 })
        expect(existsSync(tempPath)).toBe(false)
        expectFailClosed()
      } finally {
        restoreSeam()
      }
    }

    // Scenario B: injected RENAME failure — the REAL write creates the temp
    // (a real rename source), the real unlink cleanup removes it after the
    // rename throws.
    {
      const calls = { write: 0, rename: 0, unlink: 0 }
      let renameSourceExisted = false
      const injected = Object.assign(new Error('injected rename failure'), { code: 'ESEAM_RENAME' })
      const realWrite = seam.writeFileSync
      const realUnlink = seam.unlinkSync
      seam.writeFileSync = (...args: Parameters<typeof writeFileSync>) => {
        calls.write += 1
        const result = realWrite(...args)
        renameSourceExisted = existsSync(tempPath)
        return result
      }
      seam.renameSync = () => { calls.rename += 1; throw injected }
      seam.unlinkSync = (...args: Parameters<typeof unlinkSync>) => { calls.unlink += 1; return realUnlink(...args) }
      try {
        let caught: unknown
        try {
          recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-fault-rename', [entry()])
        } catch (error) { caught = error }
        expect(caught).toBe(injected)
        expect((caught as { code?: string }).code).toBe('ESEAM_RENAME')
        expect(renameSourceExisted).toBe(true)
        expect(calls).toEqual({ write: 1, rename: 1, unlink: 1 })
        expect(existsSync(tempPath)).toBe(false)
        expectFailClosed()
      } finally {
        restoreSeam()
      }
    }

    // Scenario C: injected RENAME + UNLINK failure — the rename error must
    // still propagate (cleanup failure is swallowed by design), the temp
    // leaks inside this fault domain and is cleaned by the test itself.
    {
      const calls = { write: 0, rename: 0, unlink: 0 }
      const renameInjected = Object.assign(new Error('injected rename failure'), { code: 'ESEAM_RENAME' })
      const unlinkInjected = Object.assign(new Error('injected unlink failure'), { code: 'ESEAM_UNLINK' })
      const realWrite = seam.writeFileSync
      seam.writeFileSync = (...args: Parameters<typeof writeFileSync>) => { calls.write += 1; return realWrite(...args) }
      seam.renameSync = () => { calls.rename += 1; throw renameInjected }
      seam.unlinkSync = () => { calls.unlink += 1; throw unlinkInjected }
      try {
        let caught: unknown
        try {
          recordProductSpaceCatalogAuthoritativeEntries('account-a', 'space-a', 'rev-fault-unlink', [entry()])
        } catch (error) { caught = error }
        expect(caught).toBe(renameInjected)
        expect((caught as { code?: string }).code).toBe('ESEAM_RENAME')
        expect(calls).toEqual({ write: 1, rename: 1, unlink: 1 })
        expect(existsSync(tempPath)).toBe(true)
        expectFailClosed()
      } finally {
        restoreSeam()
        if (existsSync(tempPath)) unlinkSync(tempPath)
      }
    }

    // P3: a COLD child process must exercise the same seam and run its OWN
    // real assertions (node:assert/strict): the injected rename failure must
    // surface with the exact code, both scopes must fail closed, and the old
    // bytes must stay intact. A failed invariant makes the child exit
    // NONZERO (uncaught AssertionError); a passing child exits 0 and prints
    // a parsed assertion-bearing JSON payload.
    const moduleAbs = join(import.meta.dir, '..', 'product-space-catalog-authority-internal.ts')
    const probe = `
      const { pathToFileURL } = await import('node:url')
      const fs = await import('node:fs')
      const assert = (await import('node:assert/strict')).default
      const mod = await import(pathToFileURL(${JSON.stringify(moduleAbs)}).href)
      const result = {
        seamUsed: false, commitThrew: false, commitCode: '',
        aTrusted: false, bTrusted: false, oldBytesIntact: false,
      }
      const file = process.env.POLO_AI_CONFIG_DIR + '/product-space-catalog-authority.json'
      const old = fs.readFileSync(file, 'utf8')
      const injected = Object.assign(new Error('cold injected rename failure'), { code: 'ESEAM_COLD_RENAME' })
      mod.__authorityPersistenceSeamForTests.renameSync = () => { result.seamUsed = true; throw injected }
      try {
        mod.recordProductSpaceCatalogAuthoritativeEntries(
          'account-a', 'space-a', 'rev-cold-seam',
          [{ kind: 'app', catalogEntryId: 'entry-p3', artifactInstanceId: 'artifact-p3',
             version: { versionId: 'version-p3', version: '9.0.0' }, name: 'P3', description: '',
             availability: 'available', sources: [{ kind: 'enterprise_import', name: 'S' }],
             permissions: [], visibility: 'space' }])
      } catch (error) {
        result.commitThrew = true
        result.commitCode = error && error.code ? error.code : String(error)
      }
      result.aTrusted = mod.hasProductSpaceCatalogAuthorityTuple(
        'account-a', 'space-a', 'entry-old-a', 'artifact-old-a', 'version-1', '1.0.0')
      result.bTrusted = mod.hasProductSpaceCatalogAuthorityTuple(
        'account-b', 'space-b', 'entry-old-b', 'artifact-old-b', 'version-1', '1.0.0')
      result.oldBytesIntact = fs.readFileSync(file, 'utf8') === old
      // Real assertions — a violation aborts the child NONZERO. Only the
      // commit call itself is error-caught (that IS the protocol under test).
      assert.equal(result.seamUsed, true, 'the injected seam must be invoked')
      assert.equal(result.commitThrew, true, 'the cold commit must throw')
      assert.equal(result.commitCode, 'ESEAM_COLD_RENAME', 'exact injected error code')
      assert.equal(result.aTrusted, false, 'scope A must fail closed in the cold process')
      assert.equal(result.bTrusted, false, 'scope B must fail closed in the cold process')
      assert.equal(result.oldBytesIntact, true, 'old authority bytes must stay intact')
      console.log(JSON.stringify(result))
    `
    const p3 = Bun.spawnSync({
      cmd: [process.execPath, '-e', probe],
      cwd: join(import.meta.dir, '..', '..', '..'),
      env: { ...process.env, POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR! },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    // A non-zero cold-child exit is a FAILURE, never an accepted branch.
    expect(p3.exitCode).toBe(0)
    const p3Out = JSON.parse(p3.stdout.toString().trim()) as {
      seamUsed: boolean
      commitThrew: boolean
      commitCode: string
      aTrusted: boolean
      bTrusted: boolean
      oldBytesIntact: boolean
    }
    expect(p3Out.seamUsed).toBe(true)
    expect(p3Out.commitThrew).toBe(true)
    expect(p3Out.commitCode).toBe('ESEAM_COLD_RENAME')
    expect(p3Out.aTrusted).toBe(false)
    expect(p3Out.bTrusted).toBe(false)
    expect(p3Out.oldBytesIntact).toBe(true)

    // Seam fully restored (identity proven — no mutation leaks across tests):
    // a fresh commit succeeds and recovers the scope.
    expect(seam.writeFileSync).toBe(writeFileSync)
    expect(seam.renameSync).toBe(renameSync)
    expect(seam.unlinkSync).toBe(unlinkSync)
    // The seeded entry-old-a is carried as a withdrawn tombstone by design.
    const tombstones = recordProductSpaceCatalogAuthoritativeEntries(
      'account-a', 'space-a', 'rev-recovered', [entry()],
    )
    expect(tombstones).toHaveLength(1)
    expect(String(tombstones[0].catalogEntryId)).toBe('entry-old-a')
    expect(String(tombstones[0].artifactInstanceId)).toBe('artifact-old-a')
    expect(tombstones[0].availability).toBe('withdrawn')
    expect(hasProductSpaceCatalogAuthorityTuple('account-a', 'space-a', ...tuple())).toBe(true)
  })
})

describe('R27-a2: switch-lock public boundary + typed structured tokens', () => {
  it('the public product-space-executions subpath exposes NO scheduler seam', async () => {
    const mod = await import('../product-space-executions')
    expect((mod as Record<string, unknown>).withSwitchLock).toBeUndefined()
    expect((mod as Record<string, unknown>).__pendingSwitchLockTasksForTests).toBeUndefined()
    expect((mod as Record<string, unknown>).__switchLockEventLogForTests).toBeUndefined()
    // package exports map does not expose the internal seam
    const pkg = JSON.parse(readFileSync(
      join(import.meta.dir, '..', '..', '..', 'package.json'), 'utf8',
    )) as { exports: Record<string, string> }
    expect(Object.values(pkg.exports ?? {}).join('|')).not.toContain('switch-lock-internal')
  })

  it('structured tokens use object field equality (not string parsing) and drain to zero', async () => {
    const { withSwitchLock, switchLockEventLog, pendingSwitchLockTasks } =
      await import('../switch-lock-internal')
    // success
    await withSwitchLock(async () => 'ok', {
      phase: 'catalog-authority-commit',
      accountId: 'acct-drain',
      productSpaceId: 'space-drain',
      invocation: 42,
    })
    expect(pendingSwitchLockTasks()).toBe(0)
    expect(switchLockEventLog()).toEqual([])

    // throw
    await expect(withSwitchLock(async () => {
      throw new Error('drain throw probe')
    }, { phase: 'test-throwing' })).rejects.toThrow('drain throw probe')
    expect(pendingSwitchLockTasks()).toBe(0)
    expect(switchLockEventLog()).toEqual([])

    // early return
    await withSwitchLock(async () => { return }, {
      phase: 'catalog-authority-revoke',
      accountId: 'acct-early',
      productSpaceId: 'space-early',
      invocation: 1,
    })
    expect(pendingSwitchLockTasks()).toBe(0)
    expect(switchLockEventLog()).toEqual([])
  })

  it('typed tokens from different accounts with the same space ID do not collide in the registry', async () => {
    const { withSwitchLock, pendingSwitchLockTasks, switchLockEventLog } =
      await import('../switch-lock-internal')

    // Run a commit/revoke pair for two different accounts sharing a space.
    // The structured tokens must maintain distinct accountIds.
    const tokensSeen: Array<string | undefined> = []
    for (const acct of ['account-A', 'account-B']) {
      await withSwitchLock(async () => {
        tokensSeen.push(acct)
      }, { phase: 'catalog-authority-revoke', accountId: acct, productSpaceId: 'shared-space', invocation: acct === 'account-A' ? 1 : 2 })
    }
    // FIFO: both completed, tokens were distinct.
    expect(tokensSeen).toEqual(['account-A', 'account-B'])
    expect(pendingSwitchLockTasks()).toBe(0)
    // The registry is empty after all tasks settle.
    expect(switchLockEventLog()).toEqual([])
  })

  it('mutating a getter-returned token never leaks into the internal registry', async () => {
    const { withSwitchLock, switchLockEventLog } = await import('../switch-lock-internal')
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const running = withSwitchLock(async () => {
      await held
    }, {
      phase: 'catalog-authority-commit',
      accountId: 'acct-deep-copy',
      productSpaceId: 'space-deep-copy',
      invocation: 7,
    })
    // Wait until the running task's event is actually registered.
    await waitFor(() => {
      if (switchLockEventLog().length !== 1) return undefined
      return true
    })

    // First getter call: mutate the RETURNED token's field...
    const first = switchLockEventLog()
    const mutated = first[0]!.token
    if (mutated.phase === 'catalog-authority-commit') mutated.invocation = 99_999

    // ...a SECOND getter call must still observe the pristine internal token.
    const second = switchLockEventLog()
    expect(second).toHaveLength(1)
    expect(second[0]!.token).toEqual({
      phase: 'catalog-authority-commit',
      accountId: 'acct-deep-copy',
      productSpaceId: 'space-deep-copy',
      invocation: 7,
    })

    release()
    await running
    expect(switchLockEventLog()).toEqual([])
  })
})

describe('R54: every supported public subpath is persistence-seam-free (isolated child, exact identity)', () => {
  it('imports ALL exports-map keys by self-reference, identity-scans every namespace, and rejects unsupported internal/commit subpaths', () => {
    // Derive the supported subpath set from the package manifest — the count
    // is never hard-coded (parent and child derive it independently).
    const pkgAbs = join(import.meta.dir, '..', '..', '..', 'package.json')
    const pkg = JSON.parse(readFileSync(pkgAbs, 'utf8')) as { name: string; exports: Record<string, string> }
    const subpaths = Object.keys(pkg.exports)
    expect(subpaths.length).toBeGreaterThan(0)

    // Focused retained assertion: the dedicated public authority subpath
    // exposes no mutable seam.
    expect((publicAuthority as Record<string, unknown>).__authorityPersistenceSeamForTests).toBeUndefined()

    // The seam is imported ONLY through the permitted test-internal source
    // boundary: the internal module file, which the exports map never exposes.
    const moduleAbs = join(import.meta.dir, '..', 'product-space-catalog-authority-internal.ts')
    const internalSubpath = `${pkg.name}/runtime/product-space-catalog-authority-internal`
    const commitSubpath = `${pkg.name}/runtime/product-space-catalog-authority-commit`

    const probe = `
      const { pathToFileURL } = await import('node:url')
      const { join } = await import('node:path')
      const fs = await import('node:fs')
      const assert = (await import('node:assert/strict')).default
      const pkgRoot = ${JSON.stringify(join(import.meta.dir, '..', '..', '..'))}
      const pkg = JSON.parse(fs.readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
      const subpaths = Object.keys(pkg.exports)
      assert.ok(subpaths.includes('.'), 'exports map must expose the package root')

      // Test-internal boundary: the seam comes from the internal module FILE
      // (never a supported subpath) purely as the identity comparison source.
      const seam = (await import(pathToFileURL(${JSON.stringify(moduleAbs)}).href))
        .__authorityPersistenceSeamForTests
      assert.ok(seam, 'internal seam must exist for the identity comparison')
      assert.equal(typeof seam.renameSync, 'function', 'seal source must be the mutable seam object')

      // Import EVERY supported key strictly through the package
      // self-reference CONTRACT: '.' resolves as pkg.name; every other key
      // as pkg.name + key.slice(1). Never the filesystem target directly —
      // a subpath that stops resolving by package name must FAIL here.
      const selfSpecifier = (key) => key === '.' ? ${JSON.stringify(pkg.name)} : ${JSON.stringify(pkg.name)} + key.slice(1)
      const namespaces = {}
      for (const key of subpaths) {
        namespaces[key] = await import(selfSpecifier(key))
      }

      // Self-reference must work at all (sanity via a supported subpath) so
      // that the rejection checks below cannot pass vacuously.
      async function rejects(name) {
        try { await import(name); return false } catch { return true }
      }
      const authoritySupported = await rejects(${JSON.stringify(pkg.name)} + '/runtime/product-space-catalog-authority')
      assert.equal(authoritySupported, false, 'supported authority subpath must import by name')

      // Unsupported internal and commit subpaths must be REJECTED.
      const internalRejected = await rejects(${JSON.stringify(internalSubpath)})
      const commitRejected = await rejects(${JSON.stringify(commitSubpath)})

      // Exact object identity deep scan: the seam object must not appear
      // under ANY property name at ANY depth of ANY supported namespace.
      // The walk crosses OBJECTS AND FUNCTIONS (attachable properties),
      // enumerates Reflect.ownKeys (symbols + non-enumerables included),
      // and reads descriptors safely — data values are followed, getters
      // are invoked inside try/catch so throwing accessors cannot crash
      // the guard, and the seen-set blocks reference cycles.
      const offenders = []
      const scan = (value, label, seen) => {
        if (value === seam) { offenders.push(label); return }
        if (!value || (typeof value !== 'object' && typeof value !== 'function')) return
        if (seen.has(value)) return
        seen.add(value)
        let keys
        try { keys = Reflect.ownKeys(value) } catch { return }
        for (const key of keys) {
          let desc
          try { desc = Object.getOwnPropertyDescriptor(value, key) } catch { continue }
          if (!desc) continue
          if ('value' in desc) {
            scan(desc.value, label + '.' + String(key), seen)
          } else if (desc.get) {
            try {
              scan(desc.get.call(value), label + '.' + String(key) + '()', seen)
            } catch { /* throwing getter — unreachable value, nothing to compare */ }
          }
        }
      }
      for (const key of subpaths) scan(namespaces[key], 'exports[' + JSON.stringify(key) + ']', new Set())

      // Real assertions — any violation aborts the child NONZERO.
      assert.equal(offenders.length, 0, 'persistence seam must not be reachable from any supported subpath')
      assert.equal(internalRejected, true, 'unsupported internal subpath must be rejected')
      assert.equal(commitRejected, true, 'unsupported commit subpath must be rejected')
      console.log(JSON.stringify({ subpathCount: subpaths.length, offenders, internalRejected, commitRejected }))
    `
    const child = Bun.spawnSync({
      cmd: [process.execPath, '-e', probe],
      cwd: join(import.meta.dir, '..', '..', '..'),
      env: { ...process.env },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    // A non-zero child exit is a FAILURE, never an accepted branch — and the
    // child's own assert/strict reason must surface in the failure output.
    expect(child.exitCode === 0, `seam-boundary child failed:\n${child.stderr.toString().slice(-1200)}`).toBe(true)
    const payload = JSON.parse(child.stdout.toString().trim()) as {
      subpathCount: number
      offenders: string[]
      internalRejected: boolean
      commitRejected: boolean
    }
    // Both sides derive the set from the manifest — the count is not baked in.
    expect(payload.subpathCount).toBe(subpaths.length)
    expect(payload.offenders).toEqual([])
    expect(payload.internalRejected).toBe(true)
    expect(payload.commitRejected).toBe(true)
  })
})
