import { describe, expect, it } from 'bun:test'
import {
  PROJECT_CONTRACT_VERSION,
  PROJECT_ERROR_CODES,
  ProjectSummarySchema,
} from '../project-contract'

/**
 * POL-309 freeze assertions (poo205-contract-r1): the r1 wire surface is
 * frozen — enterprise routes keep answering r1 forever, and both repos
 * hand-copy this file. Any rename, reorder or removal here breaks every
 * deployed client, so the freeze is pinned BEFORE the r2 append lands.
 */
describe('poo205-contract-r1 freeze', () => {
  it('keeps the r1 contract version literal', () => {
    expect(PROJECT_CONTRACT_VERSION).toBe('poo205-contract-r1')
  })

  it('keeps the existing 18 error codes exactly, in order', () => {
    expect([...PROJECT_ERROR_CODES]).toEqual([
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
    ])
  })

  it('r1 project schema rejects a summary missing the organization fields', () => {
    const summaryWithoutOrganizationFields = {
      id: 'prj_6f9619a9-8c58-4d0e-a3c1-2b1e5a1d2f3e',
      name: 'Demo project',
      createdByAccountId: 'acc_1',
      createdAt: '2026-12-04T00:00:00Z',
      updatedAt: '2026-12-04T00:00:00Z',
      myRole: 'owner',
      memberCount: 3,
    }
    const result = ProjectSummarySchema.safeParse(summaryWithoutOrganizationFields)
    expect(result.success).toBe(false)
    if (!result.success) {
      const paths = result.error.issues.map(issue => issue.path.join('.'))
      expect(paths).toContain('organizationEnterpriseId')
      expect(paths).toContain('organizationProductSpaceId')
    }
  })
})
