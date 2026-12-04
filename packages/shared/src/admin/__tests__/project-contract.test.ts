import { describe, expect, it } from 'bun:test'
import {
  ListPersonalProjectsResponseSchema,
  PersonalProjectMutationResponseSchema,
  PersonalProjectSummarySchema,
  PROJECT_CONTRACT_VERSION,
  PROJECT_CONTRACT_VERSION_R2,
  PROJECT_ERROR_CODES,
  ProjectSummarySchema,
} from '../project-contract'

/**
 * POL-309 (poo205-contract-r2). The r1 wire surface is frozen — enterprise
 * routes keep answering r1 forever, and both repos hand-copy this file — so
 * the freeze is pinned first; the r2 append below must be strictly additive.
 */
const R1_ERROR_CODES = [
  'prj_forbidden',
  'prj_not_found',
  'prj_validation_error',
  'prj_space_mismatch',
  'prj_member_not_in_organization',
  'prj_last_owner',
  'prj_service_unavailable',
  'prj_signin_required',
  'myapps_forbidden',
  'myapps_not_found',
  'myapps_validation_error',
  'myapps_publish_unavailable_in_personal',
  'myapps_quota_exceeded',
  'myapps_payload_invalid',
  'myapps_payload_too_large',
  'myapps_service_unavailable',
  'myapps_signin_required',
  'myapps_space_restricted',
] as const

/** A personal summary in the owner shape the r2 routes answer. */
function personalSummary() {
  return {
    id: 'prj_6f9619a9-8c58-4d0e-a3c1-2b1e5a1d2f3e',
    name: 'Demo project',
    createdByAccountId: 'acc_1',
    createdAt: '2026-12-04T00:00:00Z',
    updatedAt: '2026-12-04T00:00:00Z',
    myRole: 'owner',
    memberCount: 1,
  }
}

describe('poo205-contract-r1 freeze', () => {
  it('keeps the r1 contract version literal', () => {
    expect(PROJECT_CONTRACT_VERSION).toBe('poo205-contract-r1')
  })

  it('keeps the existing 18 error codes exactly, in order, with only the two r2 codes appended', () => {
    expect([...PROJECT_ERROR_CODES].slice(0, R1_ERROR_CODES.length)).toEqual([...R1_ERROR_CODES])
    expect([...PROJECT_ERROR_CODES].slice(R1_ERROR_CODES.length)).toEqual([
      'prj_name_conflict',
      'prj_members_unavailable_in_personal',
    ])
  })

  it('r1 project schema rejects a summary missing the organization fields', () => {
    const result = ProjectSummarySchema.safeParse(personalSummary())
    expect(result.success).toBe(false)
    if (!result.success) {
      const paths = result.error.issues.map(issue => issue.path.join('.'))
      expect(paths).toContain('organizationEnterpriseId')
      expect(paths).toContain('organizationProductSpaceId')
    }
  })
})

describe('poo205-contract-r2 personal project schemas', () => {
  it('accepts the owner-shaped summary without organization fields', () => {
    const result = PersonalProjectSummarySchema.safeParse(personalSummary())
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.myRole).toBe('owner')
      expect(result.data.memberCount).toBe(1)
      expect('organizationEnterpriseId' in result.data).toBe(false)
      expect('organizationProductSpaceId' in result.data).toBe(false)
    }
  })

  it('rejects the summary as strict: organization fields, non-owner role, memberCount ≠ 1', () => {
    expect(
      PersonalProjectSummarySchema.safeParse({
        ...personalSummary(),
        organizationEnterpriseId: 'ent_1',
        organizationProductSpaceId: 'ps_1',
      }).success,
    ).toBe(false)
    expect(
      PersonalProjectSummarySchema.safeParse({
        ...personalSummary(),
        myRole: 'manager',
      }).success,
    ).toBe(false)
    expect(
      PersonalProjectSummarySchema.safeParse({
        ...personalSummary(),
        memberCount: 2,
      }).success,
    ).toBe(false)
  })

  it('pins the personal list and mutation responses to the r2 contract version', () => {
    const listBody = {
      contractVersion: PROJECT_CONTRACT_VERSION_R2,
      productSpaceId: 'ps_personal_1',
      projects: [personalSummary()],
    }
    expect(ListPersonalProjectsResponseSchema.safeParse(listBody).success).toBe(true)
    expect(
      ListPersonalProjectsResponseSchema.safeParse({
        ...listBody,
        contractVersion: PROJECT_CONTRACT_VERSION,
      }).success,
    ).toBe(false)

    const mutationBody = {
      contractVersion: PROJECT_CONTRACT_VERSION_R2,
      project: personalSummary(),
    }
    expect(PersonalProjectMutationResponseSchema.safeParse(mutationBody).success).toBe(true)
    expect(
      PersonalProjectMutationResponseSchema.safeParse({
        ...mutationBody,
        contractVersion: PROJECT_CONTRACT_VERSION,
      }).success,
    ).toBe(false)
  })
})
