import { describe, expect, it } from 'bun:test'
import {
  PmCreateProjectInputR2Schema,
  PmCreateProjectInputSchema,
  PmListProjectsInputR2Schema,
  PmListProjectsInputSchema,
  PmPersonalProjectScopeSchema,
  PmPersonalScopeSchema,
  PmUpdateProjectInputR2Schema,
  PmUpdateProjectInputSchema,
} from '../project-members'

/**
 * POL-309: the personal-space scopes and the R2 union inputs are strictly
 * additive — the frozen organization-scope schemas must keep rejecting
 * personal-only payloads, and the unions must accept exactly the two scope
 * shapes (discriminated by `organizationEnterpriseId`).
 */
const orgScope = {
  accountId: 'acc_1',
  productSpaceId: 'ps_org_1',
  organizationEnterpriseId: 'ent_1',
}
const personalScope = {
  accountId: 'acc_1',
  productSpaceId: 'ps_personal_1',
}

describe('PmPersonalScopeSchema (POL-309)', () => {
  it('accepts the account + personal product space pair', () => {
    expect(PmPersonalScopeSchema.safeParse(personalScope).success).toBe(true)
    expect(PmPersonalProjectScopeSchema.safeParse({
      ...personalScope,
      projectId: 'prj_1',
    }).success).toBe(true)
  })

  it('is strict: an organization field fails the personal scope', () => {
    expect(PmPersonalScopeSchema.safeParse({
      ...personalScope,
      organizationEnterpriseId: 'ent_1',
    }).success).toBe(false)
    expect(PmPersonalProjectScopeSchema.safeParse({
      ...personalScope,
      projectId: 'prj_1',
      organizationEnterpriseId: 'ent_1',
    }).success).toBe(false)
  })
})

describe('R2 union inputs (POL-309)', () => {
  it('accepts both scopes on pm:listProjects while the frozen org schema stays org-only', () => {
    expect(PmListProjectsInputR2Schema.safeParse(orgScope).success).toBe(true)
    expect(PmListProjectsInputR2Schema.safeParse(personalScope).success).toBe(true)
    expect(PmListProjectsInputSchema.safeParse(orgScope).success).toBe(true)
    expect(PmListProjectsInputSchema.safeParse(personalScope).success).toBe(false)
  })

  it('accepts both scopes on pm:createProject while the frozen org schema stays org-only', () => {
    const personalInput = { ...personalScope, command: { name: 'Demo' } }
    const orgInput = { ...orgScope, command: { name: 'Demo' } }
    expect(PmCreateProjectInputR2Schema.safeParse(orgInput).success).toBe(true)
    expect(PmCreateProjectInputR2Schema.safeParse(personalInput).success).toBe(true)
    expect(PmCreateProjectInputSchema.safeParse(orgInput).success).toBe(true)
    expect(PmCreateProjectInputSchema.safeParse(personalInput).success).toBe(false)
  })

  it('validates command on the personal create branch: an empty command fails', () => {
    expect(
      PmCreateProjectInputR2Schema.safeParse({ ...personalScope, command: {} }).success,
    ).toBe(false)
  })

  it('accepts both scopes on pm:updateProject while the frozen org schema stays org-only', () => {
    const personalInput = { ...personalScope, projectId: 'prj_1', command: { name: 'Renamed' } }
    const orgInput = { ...orgScope, projectId: 'prj_1', command: { name: 'Renamed' } }
    expect(PmUpdateProjectInputR2Schema.safeParse(orgInput).success).toBe(true)
    expect(PmUpdateProjectInputR2Schema.safeParse(personalInput).success).toBe(true)
    expect(PmUpdateProjectInputSchema.safeParse(orgInput).success).toBe(true)
    expect(PmUpdateProjectInputSchema.safeParse(personalInput).success).toBe(false)
  })

  it('requires command on the personal update branch: a missing command fails', () => {
    expect(
      PmUpdateProjectInputR2Schema.safeParse({ ...personalScope, projectId: 'prj_1' }).success,
    ).toBe(false)
  })
})
