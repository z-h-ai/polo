import { describe, expect, it } from 'bun:test'
import type { PersonalProjectSummary, ProjectSummary } from '@polo-ai/shared/protocol'
import { toLightweightProjectInput } from '../projects-api'

/**
 * POO-269 D11 — the ONE normalization a wire project row passes through on
 * its way into renderer state. Proven contracts:
 *
 * - an r2 PERSONAL summary enters WITHOUT an organizationEnterpriseId own
 *   property (reads back `undefined`, never an empty string), with
 *   `organizationProductSpaceId` = the committed personal space id and the
 *   contract-literal owner role;
 * - an r1 ENTERPRISE summary keeps its organization identity verbatim — the
 *   enterprise projection is byte-identical to what the pre-POO-269 enter
 *   path built (id / org ids / name / purpose / instructions / myRole).
 */

const personalSummary: PersonalProjectSummary = {
  id: 'pj-personal-1',
  name: '默认项目',
  purpose: undefined,
  instructions: '回答一律用中文',
  createdByAccountId: 'account-a',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
  myRole: 'owner',
  memberCount: 1,
}

const enterpriseSummary: ProjectSummary = {
  id: 'pj-ent-1',
  name: '华东区资料库',
  purpose: '区域销售资料与口径',
  instructions: undefined,
  createdByAccountId: 'account-a',
  createdAt: '2026-11-08T00:00:00.000Z',
  updatedAt: '2026-11-09T00:00:00.000Z',
  organizationEnterpriseId: 'ent-org',
  organizationProductSpaceId: 'space-org',
  myRole: 'manager',
  memberCount: 6,
}

describe('toLightweightProjectInput (POO-269 D11 reference normalization)', () => {
  it('a PERSONAL summary enters renderer state with NO organizationEnterpriseId own property and the personal space id', () => {
    const normalized = toLightweightProjectInput(personalSummary, 'space-personal')
    // The key must not EXIST — not even as an explicit undefined/empty string.
    expect(Object.hasOwn(normalized, 'organizationEnterpriseId')).toBe(false)
    expect('organizationEnterpriseId' in normalized).toBe(false)
    expect(normalized.organizationEnterpriseId).toBeUndefined()
    // The scope stamp is the committed PERSONAL space the list was read for.
    expect(normalized.organizationProductSpaceId).toBe('space-personal')
    expect(normalized.id).toBe('pj-personal-1')
    expect(normalized.name).toBe('默认项目')
    expect(normalized.instructions).toBe('回答一律用中文')
    expect(normalized.myRole).toBe('owner')
    // An absent purpose stays absent (no own property with a fake value).
    expect(Object.hasOwn(normalized, 'purpose')).toBe(false)
  })

  it('an ENTERPRISE summary keeps its organization identity and display fields verbatim', () => {
    const normalized = toLightweightProjectInput(enterpriseSummary, 'space-org')
    expect(normalized).toEqual({
      id: 'pj-ent-1',
      name: '华东区资料库',
      purpose: '区域销售资料与口径',
      organizationEnterpriseId: 'ent-org',
      organizationProductSpaceId: 'space-org',
      myRole: 'manager',
    })
    expect(Object.hasOwn(normalized, 'organizationEnterpriseId')).toBe(true)
  })

  it('an empty-string organization id on a wire row can never masquerade as an enterprise project', () => {
    // Defensive: a broken row carrying '' would read as personal (key absent
    // on the projection) — the normalization never propagates an empty id.
    const broken = { ...enterpriseSummary, organizationEnterpriseId: '' } as unknown as ProjectSummary
    const normalized = toLightweightProjectInput(broken, 'space-org')
    expect(Object.hasOwn(normalized, 'organizationEnterpriseId')).toBe(false)
  })
})
