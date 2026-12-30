import { describe, expect, it } from 'bun:test'
import {
  ListProjectsResponseR4Schema,
  ListProjectsResponseR5NegotiatedSchema,
  ListProjectsResponseR5Schema,
  ListProjectsResponseSchema,
  PROJECT_CONTRACT_R5_QUERY_VALUE,
  PROJECT_CONTRACT_VERSION,
  PROJECT_CONTRACT_VERSION_R4,
  PROJECT_CONTRACT_VERSION_R5,
  PROJECT_MEMBERS_SUMMARY_LIMIT_MAX,
  ProjectMembersSummaryItemSchema,
  ProjectSummaryR5Schema,
} from '../project-contract'

/**
 * POO-624 (POL-422, poo205 r5 members-summary slice). This file pins the SOT
 * append zone: the enterprise list response gains an R5 envelope — the frozen
 * r4 rows plus the per-project `members` preview (≤8 items, joined-time
 * ascending on the wire). The parse vectors the AdminClient's r5-negotiated
 * read relies on:
 *
 * - an r5 body (R5 literal, members on every row) parses ONLY through the R5
 *   branch (the r4/r3/r1 strict schemas reject the foreign version literal);
 * - an r4 body parses through the r4 branch of the union (no `members` key —
 *   the R5 summary requires it, 键缺席即旧后台);
 * - a frozen r1 body parses through the r1 branch the same way;
 * - any OTHER contractVersion value parses through NO branch — fail closed.
 *
 * POL-422 admin implements the same append zone in parallel; fields/types are
 * verbatim, only the quote style follows this file.
 */

const R5_VERSION = 'poo205-contract-r5'

/** One r1-minimal project row (everything r5 inherits is layered on top). */
function projectRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'proj-1',
    organizationEnterpriseId: 'ent-1',
    organizationProductSpaceId: 'space-1',
    name: '华东区资料库',
    createdByAccountId: 'account-1',
    createdAt: '2026-11-08T00:00:00.000Z',
    updatedAt: '2026-11-08T00:00:00.000Z',
    myRole: 'member' as const,
    memberCount: 5,
    ...overrides,
  }
}

function r5Row() {
  return {
    ...projectRow(),
    // r3 layer: the edit policy (r4/r5 rows inherit it).
    fileEditPolicy: 'everyone' as const,
    // r4 layer: the archive stamp (nullable-optional; the r5 `.extend`
    // inherits it — an r5 row still carries archivedAt).
    archivedAt: null,
    // r5 layer: the members preview (≤8, joined-time ascending).
    members: [
      { accountId: 'account-1', displayName: '李明', avatarUrl: '/api/avatars/account-1?v=beef02' },
      { accountId: 'account-2', displayName: null, avatarUrl: null },
    ],
  }
}

const r5Body = {
  contractVersion: R5_VERSION,
  organizationEnterpriseId: 'ent-1',
  projects: [r5Row()],
}

describe('poo205 r5 constants', () => {
  it('the r5 version literal and the negotiation query value are the same token', () => {
    expect(PROJECT_CONTRACT_VERSION_R5).toBe('poo205-contract-r5')
    expect(PROJECT_CONTRACT_R5_QUERY_VALUE).toBe('poo205-contract-r5')
    // The frozen lower versions stay verbatim — the legacy wires are untouched.
    expect(PROJECT_CONTRACT_VERSION).toBe('poo205-contract-r1')
    expect(PROJECT_CONTRACT_VERSION_R4).toBe('poo205-contract-r4')
  })

  it('the members preview cap is 8', () => {
    expect(PROJECT_MEMBERS_SUMMARY_LIMIT_MAX).toBe(8)
  })
})

describe('ProjectMembersSummaryItemSchema', () => {
  it('accepts named and unnamed members (displayName/avatarUrl nullable)', () => {
    expect(ProjectMembersSummaryItemSchema.safeParse({
      accountId: 'account-1',
      displayName: '李明',
      avatarUrl: '/api/avatars/account-1?v=beef02',
    }).success).toBe(true)
    expect(ProjectMembersSummaryItemSchema.safeParse({
      accountId: 'account-2',
      displayName: null,
      avatarUrl: null,
    }).success).toBe(true)
  })

  it('rejects a missing/empty accountId and non-string nullable fields', () => {
    expect(ProjectMembersSummaryItemSchema.safeParse({ displayName: null, avatarUrl: null }).success).toBe(false)
    expect(ProjectMembersSummaryItemSchema.safeParse({ accountId: '', displayName: null, avatarUrl: null }).success).toBe(false)
    expect(ProjectMembersSummaryItemSchema.safeParse({ accountId: 'a', displayName: 3, avatarUrl: null }).success).toBe(false)
    expect(ProjectMembersSummaryItemSchema.safeParse({ accountId: 'a', displayName: null, avatarUrl: true }).success).toBe(false)
  })

  it('is strict — an unknown extra key is a contract breach', () => {
    expect(ProjectMembersSummaryItemSchema.safeParse({
      accountId: 'a',
      displayName: null,
      avatarUrl: null,
      role: 'member',
    }).success).toBe(false)
  })
})

describe('ListProjectsResponseR5Schema vectors', () => {
  it('an r5 body parses through the R5 envelope with members and the inherited archivedAt', () => {
    const result = ListProjectsResponseR5Schema.safeParse(r5Body)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.contractVersion).toBe(R5_VERSION)
      expect(result.data.projects[0]).toMatchObject({
        archivedAt: null,
        members: [
          { accountId: 'account-1', displayName: '李明', avatarUrl: '/api/avatars/account-1?v=beef02' },
          { accountId: 'account-2', displayName: null, avatarUrl: null },
        ],
      })
    }
  })

  it('is strict — an unknown extra key is a contract breach', () => {
    expect(ListProjectsResponseR5Schema.safeParse({ ...r5Body, surprise: true }).success).toBe(false)
    expect(ProjectSummaryR5Schema.safeParse({ ...r5Row(), surprise: true }).success).toBe(false)
  })

  it('members max 8 — the 9th item is rejected', () => {
    const members = Array.from({ length: PROJECT_MEMBERS_SUMMARY_LIMIT_MAX + 1 }, (_, i) => ({
      accountId: `account-${i}`,
      displayName: null,
      avatarUrl: null,
    }))
    expect(ProjectSummaryR5Schema.safeParse({ ...r5Row(), members }).success).toBe(false)
    expect(ProjectSummaryR5Schema.safeParse({
      ...r5Row(),
      members: members.slice(0, PROJECT_MEMBERS_SUMMARY_LIMIT_MAX),
    }).success).toBe(true)
  })

  it('members is a required key — an r4-shaped row (no members) is rejected', () => {
    const { members: _dropped, ...rowWithoutMembers } = r5Row()
    expect(ProjectSummaryR5Schema.safeParse(rowWithoutMembers).success).toBe(false)
  })
})

describe('ListProjectsResponseR5NegotiatedSchema union', () => {
  const r4Body = {
    contractVersion: PROJECT_CONTRACT_VERSION_R4,
    organizationEnterpriseId: 'ent-1',
    projects: [{
      ...projectRow(),
      fileEditPolicy: 'everyone' as const,
      archivedAt: null,
    }],
  }
  const r1Body = {
    contractVersion: PROJECT_CONTRACT_VERSION,
    organizationEnterpriseId: 'ent-1',
    projects: [projectRow()],
  }

  it('an r5 body parses through the R5 branch', () => {
    const result = ListProjectsResponseR5NegotiatedSchema.safeParse(r5Body)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.contractVersion).toBe(R5_VERSION)
      // The union's parsed value IS the r5 shape — members rides along.
      expect('members' in result.data.projects[0]!).toBe(true)
    }
  })

  it('an r4 body falls through the union via the r4 branch (键缺席即旧后台)', () => {
    const result = ListProjectsResponseR5NegotiatedSchema.safeParse(r4Body)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.contractVersion).toBe(PROJECT_CONTRACT_VERSION_R4)
      expect(ListProjectsResponseR4Schema.safeParse(r4Body).success).toBe(true)
      expect(ListProjectsResponseR5Schema.safeParse(r4Body).success).toBe(false)
    }
  })

  it('a frozen r1 body falls through the union via the legacy branch', () => {
    const result = ListProjectsResponseR5NegotiatedSchema.safeParse(r1Body)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.contractVersion).toBe(PROJECT_CONTRACT_VERSION)
      expect(ListProjectsResponseSchema.safeParse(r1Body).success).toBe(true)
      expect(ListProjectsResponseR5Schema.safeParse(r1Body).success).toBe(false)
    }
  })

  it('an unknown contractVersion fails the whole union (fail closed, never downgraded)', () => {
    for (const version of ['poo205-contract-r9', 'poo205-contract-r6', '']) {
      expect(ListProjectsResponseR5NegotiatedSchema.safeParse({ ...r5Body, contractVersion: version }).success).toBe(false)
    }
  })
})
