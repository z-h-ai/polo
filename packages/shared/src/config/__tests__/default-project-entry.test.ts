import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProductSpaceContextKey } from '../../product-spaces/index.ts'
import {
  PmEnsureDefaultProjectInputSchema,
  PmEnsureDefaultProjectResultSchema,
  PmEnsureDefaultProjectScopeSchema,
} from '../../protocol/default-project-entry.ts'
import { PmListProjectsInputR2Schema } from '../../protocol/project-members.ts'
import {
  MAX_DEFAULT_PROJECT_ENTRY_CONTEXT_KEY_LENGTH,
  decideDefaultProjectEntry,
  getDefaultProjectEntry,
  setDefaultProjectEntry,
  sanitizeDefaultProjectEntry,
  type DefaultProjectEntryDecisionInput,
} from '../default-project-entry.ts'

/**
 * POO-240 P1/P4 unit tests: the pure decision table (both space kinds, the
 * read-only enterprise rule, the marker's dominance) and the device-local
 * marker round-trip, including the two-devices boundary (each device's
 * preferences.json is its own config dir).
 */

const ACCOUNT_ID = 'account-1'
const SPACE_ID = 'space-1'
const CONTEXT_KEY = createProductSpaceContextKey(ACCOUNT_ID as never, SPACE_ID as never)

function decisionInput(overrides: Partial<DefaultProjectEntryDecisionInput>): DefaultProjectEntryDecisionInput {
  return {
    spaceKind: 'enterprise',
    marker: null,
    listState: 'loaded',
    projectCount: 0,
    spaceWritable: true,
    ...overrides,
  }
}

describe('decideDefaultProjectEntry — P1 decision table (both space kinds)', () => {
  it('enterprise, unmarked, loaded, empty → create', () => {
    expect(decideDefaultProjectEntry(decisionInput({}))).toEqual({ action: 'create' })
  })

  it('enterprise, unmarked, loaded, non-empty → observe', () => {
    expect(decideDefaultProjectEntry(decisionInput({ projectCount: 3 })))
      .toEqual({ action: 'observe' })
  })

  it('enterprise, marked, empty list → skip/marked (removed-from-all never re-creates)', () => {
    expect(decideDefaultProjectEntry(decisionInput({
      marker: { version: 1, settledAt: 1, origin: 'created', defaultProjectId: 'proj-1' },
      projectCount: 0,
    }))).toEqual({ action: 'skip', reason: 'marked' })
  })

  it('enterprise, unmarked, list failed → abort/list-failed', () => {
    expect(decideDefaultProjectEntry(decisionInput({ listState: 'failed' })))
      .toEqual({ action: 'abort', reason: 'list-failed' })
  })

  it('personal, unmarked, unsupported → abort/unsupported', () => {
    expect(decideDefaultProjectEntry(decisionInput({
      spaceKind: 'personal',
      listState: 'unsupported',
    }))).toEqual({ action: 'abort', reason: 'unsupported' })
  })

  it('personal, marked → skip/marked (regardless of the list)', () => {
    expect(decideDefaultProjectEntry(decisionInput({
      spaceKind: 'personal',
      marker: { version: 1, settledAt: 2, origin: 'observed', defaultProjectId: null },
      projectCount: 5,
    }))).toEqual({ action: 'skip', reason: 'marked' })
  })

  it('a read-only space aborts without a marker — never creates, never observes (correction to P1)', () => {
    // An `observe` settle here would permanently deny the member a default
    // project once the space becomes writable again; `abort/read-only`
    // re-judges on the next entry instead.
    expect(decideDefaultProjectEntry(decisionInput({
      spaceWritable: false,
      projectCount: 0,
    }))).toEqual({ action: 'abort', reason: 'read-only' })
    expect(decideDefaultProjectEntry(decisionInput({
      spaceWritable: false,
      projectCount: 4,
    }))).toEqual({ action: 'abort', reason: 'read-only' })
  })

  it('the same space once writable again judges per the original table', () => {
    expect(decideDefaultProjectEntry(decisionInput({
      spaceWritable: true,
      projectCount: 0,
    }))).toEqual({ action: 'create' })
    expect(decideDefaultProjectEntry(decisionInput({
      spaceWritable: true,
      projectCount: 4,
    }))).toEqual({ action: 'observe' })
  })

  it('a settled marker still dominates a read-only space (skip/marked)', () => {
    expect(decideDefaultProjectEntry(decisionInput({
      marker: { version: 1, settledAt: 9, origin: 'created', defaultProjectId: 'proj-1' },
      spaceWritable: false,
    }))).toEqual({ action: 'skip', reason: 'marked' })
  })

  it('the decision table is shared: personal unmarked loaded empty → create', () => {
    expect(decideDefaultProjectEntry(decisionInput({ spaceKind: 'personal' })))
      .toEqual({ action: 'create' })
  })

  it('abort decisions are exactly { action, reason } — no marker or target fields ever ride them (P1)', () => {
    expect(decideDefaultProjectEntry(decisionInput({ spaceKind: 'personal', listState: 'failed' })))
      .toEqual({ action: 'abort', reason: 'list-failed' })
    expect(decideDefaultProjectEntry(decisionInput({ spaceKind: 'personal', listState: 'unsupported' })))
      .toEqual({ action: 'abort', reason: 'unsupported' })
  })
})

describe('default-project entry marker — sanitize', () => {
  it('accepts a fully-formed v1 marker', () => {
    expect(sanitizeDefaultProjectEntry({
      version: 1,
      settledAt: 42,
      origin: 'created',
      defaultProjectId: 'proj-1',
    })).toEqual({ version: 1, settledAt: 42, origin: 'created', defaultProjectId: 'proj-1' })
    expect(sanitizeDefaultProjectEntry({
      version: 1,
      settledAt: 0,
      origin: 'observed',
      defaultProjectId: null,
    })).toEqual({ version: 1, settledAt: 0, origin: 'observed', defaultProjectId: null })
  })

  it('discards anything that is not a fully-formed v1 marker', () => {
    const bad: unknown[] = [
      null,
      'marker',
      [],
      {},
      { version: 2, settledAt: 1, origin: 'created', defaultProjectId: 'p' },
      { version: 1, settledAt: -1, origin: 'created', defaultProjectId: 'p' },
      { version: 1, settledAt: Number.NaN, origin: 'created', defaultProjectId: 'p' },
      { version: 1, settledAt: 1, origin: 'marked', defaultProjectId: 'p' },
      { version: 1, settledAt: 1, origin: 'created', defaultProjectId: 7 },
      { version: 1, settledAt: 1, origin: 'created', defaultProjectId: '' },
    ]
    for (const value of bad) expect(sanitizeDefaultProjectEntry(value)).toBeNull()
  })

  it('caps defaultProjectId at the server project-id bound (512) — over-length is discarded', () => {
    expect(sanitizeDefaultProjectEntry({
      version: 1,
      settledAt: 1,
      origin: 'created',
      defaultProjectId: 'p'.repeat(512),
    })).toEqual({ version: 1, settledAt: 1, origin: 'created', defaultProjectId: 'p'.repeat(512) })
    expect(sanitizeDefaultProjectEntry({
      version: 1,
      settledAt: 1,
      origin: 'created',
      defaultProjectId: 'p'.repeat(513),
    })).toBeNull()
  })
})

describe('default-project entry marker — preferences.json read/write', () => {
  const tempDirs: string[] = []
  let originalConfigDir: string | undefined

  function freshConfigDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'polo-default-project-entry-'))
    tempDirs.push(dir)
    process.env.POLO_AI_CONFIG_DIR = dir
    return dir
  }

  beforeEach(() => {
    originalConfigDir = process.env.POLO_AI_CONFIG_DIR
  })

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR
    else process.env.POLO_AI_CONFIG_DIR = originalConfigDir
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('round-trips a settled marker through preferences.json', () => {
    const configDir = freshConfigDir()
    const marker = { version: 1 as const, settledAt: 7, origin: 'created' as const, defaultProjectId: 'proj-9' }
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()

    setDefaultProjectEntry(CONTEXT_KEY, marker)
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toEqual(marker)

    // The marker lands under the top-level preferences key, not a partition.
    const preferences = JSON.parse(readFileSync(join(configDir, 'preferences.json'), 'utf8'))
    expect(preferences.defaultProjectEntry[CONTEXT_KEY]).toEqual(marker)
  })

  it('keeps scopes isolated by their context key', () => {
    freshConfigDir()
    const otherKey = createProductSpaceContextKey('account-2' as never, SPACE_ID as never)
    setDefaultProjectEntry(CONTEXT_KEY, { version: 1, settledAt: 1, origin: 'created', defaultProjectId: 'proj-a' })
    expect(getDefaultProjectEntry(otherKey)).toBeNull()
    expect(getDefaultProjectEntry('')).toBeNull()
  })

  it('read-modify-write preserves other top-level keys and sibling context markers', () => {
    const configDir = freshConfigDir()
    const preferencesPath = join(configDir, 'preferences.json')
    // Other tenants of preferences.json, exactly as their features left them.
    writeFileSync(preferencesPath, JSON.stringify({
      includeCoAuthoredBy: false,
      someFuturePreference: { nested: [1, 2, 3] },
    }), 'utf-8')

    const siblingKey = createProductSpaceContextKey('account-2' as never, SPACE_ID as never)
    setDefaultProjectEntry(CONTEXT_KEY, { version: 1, settledAt: 1, origin: 'created', defaultProjectId: 'proj-a' })
    setDefaultProjectEntry(siblingKey, { version: 1, settledAt: 2, origin: 'observed', defaultProjectId: 'proj-b' })
    // Re-settling the first scope must not clobber the sibling marker.
    setDefaultProjectEntry(CONTEXT_KEY, { version: 1, settledAt: 3, origin: 'observed', defaultProjectId: 'proj-c' })

    const preferences = JSON.parse(readFileSync(preferencesPath, 'utf8')) as Record<string, unknown>
    expect(preferences.includeCoAuthoredBy).toBe(false)
    expect(preferences.someFuturePreference).toEqual({ nested: [1, 2, 3] })
    expect(preferences.defaultProjectEntry).toEqual({
      [CONTEXT_KEY]: { version: 1, settledAt: 3, origin: 'observed', defaultProjectId: 'proj-c' },
      [siblingKey]: { version: 1, settledAt: 2, origin: 'observed', defaultProjectId: 'proj-b' },
    })
    expect(getDefaultProjectEntry(CONTEXT_KEY)?.defaultProjectId).toBe('proj-c')
    expect(getDefaultProjectEntry(siblingKey)?.defaultProjectId).toBe('proj-b')
  })

  it('treats a corrupted preferences file as no marker', () => {
    const configDir = freshConfigDir()
    setDefaultProjectEntry(CONTEXT_KEY, { version: 1, settledAt: 1, origin: 'observed', defaultProjectId: 'proj-b' })
    writeFileSync(join(configDir, 'preferences.json'), '{broken', 'utf-8')
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
  })

  it('discards a stored marker that fails sanitization (behaves like no marker)', () => {
    freshConfigDir()
    setDefaultProjectEntry(CONTEXT_KEY, { version: 1, settledAt: 1, origin: 'created', defaultProjectId: 'proj-c' })
    const preferencesPath = join(process.env.POLO_AI_CONFIG_DIR!, 'preferences.json')
    const preferences = JSON.parse(readFileSync(preferencesPath, 'utf8'))
    preferences.defaultProjectEntry[CONTEXT_KEY] = { version: 1, settledAt: -5, origin: 'created', defaultProjectId: 'proj-c' }
    writeFileSync(preferencesPath, JSON.stringify(preferences), 'utf-8')
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()
  })

  it('accepts the exact worst-case context key and rejects one glyph beyond', () => {
    freshConfigDir()
    const nul = '\0'.repeat(512)
    const worstKey = createProductSpaceContextKey(nul as never, nul as never)
    expect(worstKey.length).toBe(MAX_DEFAULT_PROJECT_ENTRY_CONTEXT_KEY_LENGTH)
    setDefaultProjectEntry(worstKey, { version: 1, settledAt: 3, origin: 'observed', defaultProjectId: null })
    expect(getDefaultProjectEntry(worstKey)).toEqual({
      version: 1, settledAt: 3, origin: 'observed', defaultProjectId: null,
    })
    expect(() => setDefaultProjectEntry(`${worstKey}x`, {
      version: 1, settledAt: 3, origin: 'observed', defaultProjectId: null,
    })).toThrow('Default project entry context is invalid')
  })

  it('rejects an unusable marker on write', () => {
    freshConfigDir()
    expect(() => setDefaultProjectEntry(CONTEXT_KEY, {
      version: 2 as never, settledAt: 1, origin: 'created', defaultProjectId: 'p',
    })).toThrow('Default project entry marker is invalid')
    expect(existsSync(join(process.env.POLO_AI_CONFIG_DIR!, 'preferences.json'))).toBe(false)
  })
})

describe('two devices — the marker is device-local (P4 multi-device boundary)', () => {
  const tempDirs: string[] = []
  let originalConfigDir: string | undefined

  beforeEach(() => {
    originalConfigDir = process.env.POLO_AI_CONFIG_DIR
  })

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR
    else process.env.POLO_AI_CONFIG_DIR = originalConfigDir
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('device A (observed on a non-empty list) skips; device B (no marker) creates on the same empty list', () => {
    // Device A's preferences.json — it already settled first entry.
    const deviceA = mkdtempSync(join(tmpdir(), 'polo-dpe-device-a-'))
    const deviceB = mkdtempSync(join(tmpdir(), 'polo-dpe-device-b-'))
    tempDirs.push(deviceA, deviceB)

    process.env.POLO_AI_CONFIG_DIR = deviceA
    setDefaultProjectEntry(CONTEXT_KEY, {
      version: 1, settledAt: 11, origin: 'observed', defaultProjectId: 'proj-earliest',
    })
    const markerA = getDefaultProjectEntry(CONTEXT_KEY)
    expect(markerA).not.toBeNull()

    // Device B's preferences.json — a different file, no marker at all.
    process.env.POLO_AI_CONFIG_DIR = deviceB
    expect(getDefaultProjectEntry(CONTEXT_KEY)).toBeNull()

    // The same account × space, the same (empty) list: B creates, A skips.
    expect(decideDefaultProjectEntry(decisionInput({ marker: markerA, projectCount: 0 })))
      .toEqual({ action: 'skip', reason: 'marked' })
    expect(decideDefaultProjectEntry(decisionInput({ marker: null, projectCount: 0 })))
      .toEqual({ action: 'create' })
  })
})

describe('pm:ensureDefaultProject scope — re-pin ① (the A1 R2 union)', () => {
  it('the ensure scope schema IS the R2 union: both members parse, extra keys are rejected', () => {
    // The alias points at the A1 schema itself — no local personal-scope
    // shape is kept anywhere.
    expect(PmEnsureDefaultProjectScopeSchema).toBe(PmListProjectsInputR2Schema)

    const name = '默认项目'
    // Enterprise member (committed organization scope).
    expect(PmEnsureDefaultProjectInputSchema.safeParse({
      scope: { accountId: 'account-1', productSpaceId: 'space-1', organizationEnterpriseId: 'ent-1' },
      name,
    }).success).toBe(true)
    // Personal member (strict account × product space).
    expect(PmEnsureDefaultProjectInputSchema.safeParse({
      scope: { accountId: 'account-1', productSpaceId: 'space-1' },
      name,
    }).success).toBe(true)
    // Both members are strict: an extra key on either is rejected.
    expect(PmEnsureDefaultProjectInputSchema.safeParse({
      scope: { accountId: 'account-1', productSpaceId: 'space-1', extra: true },
      name,
    }).success).toBe(false)
    expect(PmEnsureDefaultProjectInputSchema.safeParse({
      scope: {
        accountId: 'account-1',
        productSpaceId: 'space-1',
        organizationEnterpriseId: 'ent-1',
        extra: true,
      },
      name,
    }).success).toBe(false)
  })
})

describe('pm:ensureDefaultProject result — none carries its origin (POO-240 U4a R4)', () => {
  it('a none result REQUIRES origin (created | observed): observed run, created marker, observed marker', () => {
    // reason 'observed' → origin 'observed'.
    expect(PmEnsureDefaultProjectResultSchema.safeParse({
      outcome: 'none', reason: 'observed', targetProjectId: 'proj-1', origin: 'observed',
    }).success).toBe(true)
    // reason 'marked' → origin is the MARKER's own origin, created or observed.
    expect(PmEnsureDefaultProjectResultSchema.safeParse({
      outcome: 'none', reason: 'marked', targetProjectId: 'proj-1', origin: 'created',
    }).success).toBe(true)
    expect(PmEnsureDefaultProjectResultSchema.safeParse({
      outcome: 'none', reason: 'marked', targetProjectId: null, origin: 'observed',
    }).success).toBe(true)
    // The field is REQUIRED — a pre-R4 none result without origin is rejected.
    expect(PmEnsureDefaultProjectResultSchema.safeParse({
      outcome: 'none', reason: 'marked', targetProjectId: 'proj-1',
    }).success).toBe(false)
    // Strict: nothing else rides a none result.
    expect(PmEnsureDefaultProjectResultSchema.safeParse({
      outcome: 'none', reason: 'observed', targetProjectId: 'proj-1', origin: 'observed', extra: true,
    }).success).toBe(false)
  })

  it('created keeps its own shape (origin-less; the project IS the origin), aborted never carries origin', () => {
    // The ENTERPRISE member: the r1 summary with both organization fields.
    expect(PmEnsureDefaultProjectResultSchema.safeParse({
      outcome: 'created',
      project: {
        id: 'proj-1',
        organizationEnterpriseId: 'ent-1',
        organizationProductSpaceId: 'space-1',
        name: '默认项目',
        createdByAccountId: 'account-1',
        createdAt: '2026-12-04T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
        myRole: 'owner',
        memberCount: 1,
      },
      targetProjectId: 'proj-1',
    }).success).toBe(true)
    // The PERSONAL member (U4a): the r2 summary — no organization fields,
    // `myRole` literal owner, `memberCount` literal 1.
    expect(PmEnsureDefaultProjectResultSchema.safeParse({
      outcome: 'created',
      project: {
        id: 'proj-personal-1',
        name: '默认项目',
        createdByAccountId: 'account-1',
        createdAt: '2026-12-04T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
        myRole: 'owner',
        memberCount: 1,
      },
      targetProjectId: 'proj-personal-1',
    }).success).toBe(true)
    // A FAKE personal summary is rejected: a member row without its required
    // creator stamp fits neither union member.
    expect(PmEnsureDefaultProjectResultSchema.safeParse({
      outcome: 'created',
      project: {
        id: 'proj-fake',
        name: '默认项目',
        createdAt: '2026-12-04T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
        myRole: 'owner',
        memberCount: 1,
      },
      targetProjectId: 'proj-fake',
    }).success).toBe(false)
    expect(PmEnsureDefaultProjectResultSchema.safeParse({
      outcome: 'aborted', reason: 'list-failed',
    }).success).toBe(true)
    expect(PmEnsureDefaultProjectResultSchema.safeParse({
      outcome: 'aborted', reason: 'unsupported', errorCode: 'pm_personal_projects_unsupported',
    }).success).toBe(true)
    // U4a review gap (d): the aborted branch is strict — `origin` NEVER rides
    // an aborted result, from either origin value.
    expect(PmEnsureDefaultProjectResultSchema.safeParse({
      outcome: 'aborted', reason: 'list-failed', origin: 'observed',
    }).success).toBe(false)
    expect(PmEnsureDefaultProjectResultSchema.safeParse({
      outcome: 'aborted', reason: 'unsupported', errorCode: 'pm_personal_projects_unsupported', origin: 'created',
    }).success).toBe(false)
  })
})
