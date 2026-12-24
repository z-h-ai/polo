import { describe, expect, it } from 'bun:test'
import {
  ListOrganizationColleaguesResponseR4Schema,
  ListOrganizationColleaguesResponseSchema,
  ListProjectMembersResponseR4Schema,
  ListProjectMembersResponseSchema,
  PROJECT_CONTRACT_VERSION,
} from '../project-contract'
import { CLIENT_ENTERPRISE_CONTRACT_VERSION_R4 } from '../client-enterprise-contract'

/**
 * POO-487 (poo205 r4 identity-projection envelopes). Spec:
 * ~/reports/2026-12-23-user-identity/integration/poo205-r4-spec.md — admin
 * implements the same envelopes in parallel. This file pins the SOT append
 * zone: the two roster-list response schemas gain an R4 envelope
 * (`.extend({ contractVersion: z.literal(R4) }).strict()` on the frozen r1
 * base). The three parse vectors the AdminClient's negotiated reads rely on:
 *
 * - an r4 body (R4 literal, real avatarUrl) parses ONLY through the R4 branch;
 * - a legacy r1 body (the frozen r1 literal, no avatarUrl key — what an OLD
 *   admin answers when it ignores the negotiation parameter) parses ONLY
 *   through the legacy branch;
 * - any OTHER contractVersion value parses through NEITHER branch — the
 *   unknown version fails closed, it never downgrades to legacy.
 */

const R4_VERSION = 'poo196-client-enterprise-r4'

describe('poo205 r4 envelope constants', () => {
  it('reuses the generated poo196 r4 literal (no hand-copied string)', () => {
    expect(CLIENT_ENTERPRISE_CONTRACT_VERSION_R4).toBe(R4_VERSION)
    // The frozen r1 version stays verbatim — the legacy wire is untouched.
    expect(PROJECT_CONTRACT_VERSION).toBe('poo205-contract-r1')
  })
})

describe('ListProjectMembersResponseR4Schema vectors', () => {
  const r4Body = {
    contractVersion: R4_VERSION,
    projectId: 'proj-1',
    members: [{
      accountId: 'account-1',
      // r4: displayName = the organization space's name (admin COALESCE).
      displayName: '李明（华东区组织）',
      role: 'member' as const,
      createdAt: '2026-11-08T00:00:00.000Z',
      // r4: the real path-style avatar value rides the tolerant key.
      avatarUrl: '/api/avatars/account-1?v=beef02',
    }],
  }
  const legacyBody = {
    contractVersion: PROJECT_CONTRACT_VERSION,
    projectId: 'proj-1',
    members: [{
      accountId: 'account-1',
      displayName: '李明',
      role: 'member' as const,
      createdAt: '2026-11-08T00:00:00.000Z',
      // legacy keeps NO avatarUrl key on the wire (byte-identical to r1).
    }],
  }

  it('an r4 body parses through the R4 envelope with the space name and real avatar', () => {
    const result = ListProjectMembersResponseR4Schema.safeParse(r4Body)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.contractVersion).toBe(R4_VERSION)
      expect(result.data.members[0]).toMatchObject({
        displayName: '李明（华东区组织）',
        avatarUrl: '/api/avatars/account-1?v=beef02',
      })
    }
  })

  it('an r4 body is rejected by the legacy schema (strict, disjoint version literal)', () => {
    expect(ListProjectMembersResponseSchema.safeParse(r4Body).success).toBe(false)
  })

  it('a legacy r1 body parses through the legacy schema (avatarUrl reads null)', () => {
    const result = ListProjectMembersResponseSchema.safeParse(legacyBody)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.contractVersion).toBe(PROJECT_CONTRACT_VERSION)
      expect(result.data.members[0]).toMatchObject({ displayName: '李明', avatarUrl: null })
    } else {
      throw new Error('the legacy body must parse through the r1 branch')
    }
  })

  it('a legacy r1 body is rejected by the R4 envelope', () => {
    expect(ListProjectMembersResponseR4Schema.safeParse(legacyBody).success).toBe(false)
  })

  it('an unknown contractVersion value fails BOTH schemas (fail closed, never downgraded)', () => {
    for (const version of ['poo205-contract-r9', 'poo196-client-enterprise-r5', '']) {
      expect(ListProjectMembersResponseR4Schema.safeParse({ ...r4Body, contractVersion: version }).success).toBe(false)
      expect(ListProjectMembersResponseSchema.safeParse({ ...legacyBody, contractVersion: version }).success).toBe(false)
    }
    // A body with no version key at all parses through neither.
    const noVersion: Record<string, unknown> = { ...legacyBody }
    delete noVersion.contractVersion
    expect(ListProjectMembersResponseR4Schema.safeParse(noVersion).success).toBe(false)
    expect(ListProjectMembersResponseSchema.safeParse(noVersion).success).toBe(false)
  })

  it('the envelope stays strict — an unknown extra key is a contract breach', () => {
    expect(ListProjectMembersResponseR4Schema.safeParse({ ...r4Body, surprise: true }).success).toBe(false)
  })
})

describe('ListOrganizationColleaguesResponseR4Schema vectors', () => {
  const r4Body = {
    contractVersion: R4_VERSION,
    organizationEnterpriseId: 'ent-1',
    colleagues: [
      {
        accountId: 'user-1',
        displayName: '王芳（华东区组织）',
        organizationRole: 'member' as const,
        avatarUrl: '/api/avatars/user-1?v=cafe01',
      },
      { accountId: 'user-2', displayName: null, organizationRole: 'manager' as const, avatarUrl: null },
    ],
  }
  const legacyBody = {
    contractVersion: PROJECT_CONTRACT_VERSION,
    organizationEnterpriseId: 'ent-1',
    colleagues: [
      { accountId: 'user-1', displayName: '王芳', organizationRole: 'member' as const },
    ],
  }

  it('an r4 body parses through the R4 envelope with the space name and real avatars', () => {
    const result = ListOrganizationColleaguesResponseR4Schema.safeParse(r4Body)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.contractVersion).toBe(R4_VERSION)
      expect(result.data.colleagues[0]).toMatchObject({
        displayName: '王芳（华东区组织）',
        avatarUrl: '/api/avatars/user-1?v=cafe01',
      })
      expect(result.data.colleagues[1]).toMatchObject({ displayName: null, avatarUrl: null })
    }
  })

  it('an r4 body is rejected by the legacy schema (strict, disjoint version literal)', () => {
    expect(ListOrganizationColleaguesResponseSchema.safeParse(r4Body).success).toBe(false)
  })

  it('a legacy r1 body parses through the legacy schema (avatarUrl reads null)', () => {
    const result = ListOrganizationColleaguesResponseSchema.safeParse(legacyBody)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.contractVersion).toBe(PROJECT_CONTRACT_VERSION)
      expect(result.data.colleagues[0]).toMatchObject({ displayName: '王芳', avatarUrl: null })
    } else {
      throw new Error('the legacy body must parse through the r1 branch')
    }
  })

  it('a legacy r1 body is rejected by the R4 envelope', () => {
    expect(ListOrganizationColleaguesResponseR4Schema.safeParse(legacyBody).success).toBe(false)
  })

  it('an unknown contractVersion value fails BOTH schemas (fail closed, never downgraded)', () => {
    for (const version of ['poo205-contract-r9', 'poo196-client-enterprise-r5']) {
      expect(ListOrganizationColleaguesResponseR4Schema.safeParse({ ...r4Body, contractVersion: version }).success).toBe(false)
      expect(ListOrganizationColleaguesResponseSchema.safeParse({ ...legacyBody, contractVersion: version }).success).toBe(false)
    }
  })
})
