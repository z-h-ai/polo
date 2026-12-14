import { describe, expect, it } from 'bun:test'
import {
  ListProjectsResponseNegotiatedSchema,
  ListProjectsResponseR3Schema,
  ListProjectsResponseSchema,
  PROJECT_CONTRACT_R3_QUERY_VALUE,
  PROJECT_CONTRACT_VERSION,
  PROJECT_CONTRACT_VERSION_R3,
  PROJECT_FILE_EDIT_POLICIES,
  PROJECT_ROLES,
  PROJECT_ASSIGNABLE_ROLES,
  ProjectMutationResponseNegotiatedSchema,
  ProjectMutationResponseR3Schema,
  ProjectSummaryR3Schema,
  ProjectSummarySchema,
  UpdateProjectInputR3Schema,
  UpdateProjectInputSchema,
} from '../project-contract'

/**
 * POL-379 (poo205-contract-r3). The r1 wire surface is frozen — the r3
 * negotiation is strictly additive: an r3 request adds ONE query parameter,
 * an r3 answer adds ONE key per enterprise summary. This file pins the r3
 * append zone AND the r1/r3 negotiated unions the AdminClient parses with:
 *
 * - an r3 body (with `fileEditPolicy`) parses ONLY through the r3 branch;
 * - an r1 body (no policy key — what an OLD backend answers when it ignores
 *   the negotiation parameter) parses ONLY through the r1 branch;
 * - the two branches are mutually exclusive (both schemas are `.strict()`),
 *   so a negotiated response's parse result is unambiguous.
 */

/** A minimal r1-conformant enterprise project summary (POO-269-era shape). */
function r1Summary() {
  return {
    id: 'prj_1',
    organizationEnterpriseId: 'ent_1',
    organizationProductSpaceId: 'ps_1',
    name: 'Demo project',
    createdByAccountId: 'acc_1',
    createdAt: '2026-12-04T00:00:00Z',
    updatedAt: '2026-12-04T00:00:00Z',
    myRole: 'member',
    memberCount: 3,
  }
}

describe('poo205-contract-r3 constants', () => {
  it('pins the negotiation literal, the version literal and the policy vocabulary', () => {
    expect(PROJECT_CONTRACT_VERSION_R3).toBe('poo205-contract-r3')
    expect(PROJECT_CONTRACT_R3_QUERY_VALUE).toBe('poo205-contract-r3')
    // The negotiated version literal IS the query parameter value — the admin
    // matches the parameter byte-for-byte (projectContractNegotiationOf only
    // answers r3 on the exact literal).
    expect(PROJECT_CONTRACT_VERSION_R3).toBe(PROJECT_CONTRACT_R3_QUERY_VALUE)
    expect([...PROJECT_FILE_EDIT_POLICIES]).toEqual(['everyone', 'managers'])
    // r1 zone untouched: the frozen version and the three-value role
    // vocabulary stay verbatim.
    expect(PROJECT_CONTRACT_VERSION).toBe('poo205-contract-r1')
    expect([...PROJECT_ROLES]).toEqual(['owner', 'manager', 'member'])
    // POL-379: the assignable role vocabulary is the two-tier subset.
    expect([...PROJECT_ASSIGNABLE_ROLES]).toEqual(['manager', 'member'])
  })
})

describe('poo205-contract-r3 schemas', () => {
  it('ProjectSummaryR3Schema accepts the r1 summary plus fileEditPolicy and keeps strictness', () => {
    const r3 = { ...r1Summary(), fileEditPolicy: 'managers' }
    const result = ProjectSummaryR3Schema.safeParse(r3)
    expect(result.success).toBe(true)
    // Strictness: an unknown key is a contract breach, not an extension point.
    const extra = ProjectSummaryR3Schema.safeParse({ ...r3, surprise: 1 })
    expect(extra.success).toBe(false)
    // The r1 schema rejects the r3 body (the policy key is unknown to it) —
    // the negotiated union's branches stay mutually exclusive.
    expect(ProjectSummarySchema.safeParse(r3).success).toBe(false)
    // And the r3 schema rejects an r1 body (missing the policy key).
    expect(ProjectSummaryR3Schema.safeParse(r1Summary()).success).toBe(false)
  })

  it('ListProjectsResponseR3Schema answers the r3 contractVersion with policy-bearing rows', () => {
    const body = {
      contractVersion: 'poo205-contract-r3',
      organizationEnterpriseId: 'ent_1',
      projects: [
        { ...r1Summary(), fileEditPolicy: 'everyone' },
        { ...r1Summary(), id: 'prj_2', fileEditPolicy: 'managers' },
      ],
    }
    const result = ListProjectsResponseR3Schema.safeParse(body)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.projects.map(project => project.fileEditPolicy)).toEqual(['everyone', 'managers'])
    }
    // An r1 contractVersion never parses as r3.
    expect(ListProjectsResponseR3Schema.safeParse({ ...body, contractVersion: 'poo205-contract-r1' }).success).toBe(false)
  })

  it('ProjectMutationResponseR3Schema wraps the r3 summary under the r3 version', () => {
    const body = {
      contractVersion: 'poo205-contract-r3',
      project: { ...r1Summary(), fileEditPolicy: 'managers' },
    }
    expect(ProjectMutationResponseR3Schema.safeParse(body).success).toBe(true)
    expect(ProjectMutationResponseR3Schema.safeParse({ ...body, contractVersion: 'poo205-contract-r1' }).success).toBe(false)
  })

  it('UpdateProjectInputR3Schema takes an optional fileEditPolicy on top of the frozen r1 input', () => {
    // Absent = unchanged (PATCH semantics preserved).
    expect(UpdateProjectInputR3Schema.safeParse({ name: 'Renamed' }).success).toBe(true)
    expect(UpdateProjectInputR3Schema.safeParse({ name: 'Renamed', fileEditPolicy: 'managers' }).success).toBe(true)
    // The value vocabulary is the two policy tiers — nothing else.
    expect(UpdateProjectInputR3Schema.safeParse({ fileEditPolicy: 'owner' }).success).toBe(false)
    expect(UpdateProjectInputR3Schema.safeParse({ fileEditPolicy: null }).success).toBe(false)
    // The FROZEN r1 input still rejects the policy key (the personal branch
    // parses through it and the renderer never sends the key there).
    expect(UpdateProjectInputSchema.safeParse({ name: 'Renamed', fileEditPolicy: 'managers' }).success).toBe(false)
  })
})

describe('r1/r3 negotiated unions (old-backend degradation)', () => {
  it('parses an r1 answer — an old backend that ignores the r3 parameter — through the r1 branch, with no policy key', () => {
    const r1Body = {
      contractVersion: 'poo205-contract-r1',
      organizationEnterpriseId: 'ent_1',
      projects: [r1Summary()],
    }
    const result = ListProjectsResponseNegotiatedSchema.safeParse(r1Body)
    expect(result.success).toBe(true)
    if (result.success && result.data.contractVersion === 'poo205-contract-r1') {
      // The r1 branch spoke: contractVersion r1, and every summary reads
      // `fileEditPolicy: undefined` — the client's "unknown / old backend".
      for (const project of result.data.projects) {
        expect('fileEditPolicy' in project).toBe(false)
      }
    } else {
      throw new Error('the r1 body must parse through the r1 branch')
    }
  })

  it('parses an r3 answer through the r3 branch with the policy key present', () => {
    const r3Body = {
      contractVersion: 'poo205-contract-r3',
      organizationEnterpriseId: 'ent_1',
      projects: [{ ...r1Summary(), fileEditPolicy: 'managers' }],
    }
    const result = ListProjectsResponseNegotiatedSchema.safeParse(r3Body)
    expect(result.success).toBe(true)
    if (result.success && result.data.contractVersion === 'poo205-contract-r3') {
      expect(result.data.projects[0]!.fileEditPolicy).toBe('managers')
    } else {
      throw new Error('the r3 body must parse through the r3 branch')
    }
  })

  it('routes the PATCH/create mutation answers through the same r1/r3 union', () => {
    const r1Answer = {
      contractVersion: 'poo205-contract-r1',
      project: r1Summary(),
    }
    const r3Answer = {
      contractVersion: 'poo205-contract-r3',
      project: { ...r1Summary(), fileEditPolicy: 'everyone' },
    }
    const r1Parsed = ProjectMutationResponseNegotiatedSchema.safeParse(r1Answer)
    const r3Parsed = ProjectMutationResponseNegotiatedSchema.safeParse(r3Answer)
    expect(r1Parsed.success && r1Parsed.data.contractVersion).toBe('poo205-contract-r1')
    expect(r3Parsed.success && r3Parsed.data.contractVersion).toBe('poo205-contract-r3')
    // Off-contract bodies fail closed (neither branch parses).
    expect(ProjectMutationResponseNegotiatedSchema.safeParse({ contractVersion: 'poo205-contract-r9', project: r1Summary() }).success).toBe(false)
  })
})
