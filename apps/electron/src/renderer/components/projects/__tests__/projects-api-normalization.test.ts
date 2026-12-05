import { describe, expect, it } from 'bun:test'
import type { PersonalProjectSummary, ProjectSummary } from '@polo-ai/shared/protocol'
import {
  createProjectInput,
  isPersonalProjectsUnsupportedError,
  organizationScope,
  personalScope,
  projectActionErrorKey,
  toLightweightProjectInput,
  updateProjectInput,
} from '../projects-api'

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

describe('pm R2 input builders (POO-269 U7a)', () => {
  it('a PERSONAL create carries NO organizationEnterpriseId own property — not even undefined (strict wire)', () => {
    const sent = createProjectInput(personalScope('account-a', 'space-personal'), { name: '默认项目' })
    expect(Object.hasOwn(sent, 'organizationEnterpriseId')).toBe(false)
    expect('organizationEnterpriseId' in sent).toBe(false)
    expect(sent).toEqual({ accountId: 'account-a', productSpaceId: 'space-personal', command: { name: '默认项目' } })
  })

  it('a PERSONAL update carries NO organizationEnterpriseId own property', () => {
    const sent = updateProjectInput(personalScope('account-a', 'space-personal'), 'pj-personal-1', { name: '改名' })
    expect(Object.hasOwn(sent, 'organizationEnterpriseId')).toBe(false)
    expect(sent).toEqual({
      accountId: 'account-a',
      productSpaceId: 'space-personal',
      projectId: 'pj-personal-1',
      command: { name: '改名' },
    })
  })

  it('the ENTERPRISE create/update bodies are byte-identical to the pre-POO-269 r1 request bodies', () => {
    // The exact objects the r1 builders produced before this unit — compared
    // as JSON so key ORDER is pinned too (the wire is strict, not order
    // sensitive, but the regression bar is byte equality).
    expect(JSON.stringify(createProjectInput(organizationScope('account-a', 'space-org', 'ent-org'), {
      name: '华东区资料库',
      purpose: '区域销售资料',
    }))).toBe(JSON.stringify({
      accountId: 'account-a',
      productSpaceId: 'space-org',
      organizationEnterpriseId: 'ent-org',
      command: { name: '华东区资料库', purpose: '区域销售资料' },
    }))
    expect(JSON.stringify(updateProjectInput(organizationScope('account-a', 'space-org', 'ent-org'), 'pj-ent-1', {
      name: '华东区主资料库',
    }))).toBe(JSON.stringify({
      accountId: 'account-a',
      productSpaceId: 'space-org',
      organizationEnterpriseId: 'ent-org',
      projectId: 'pj-ent-1',
      command: { name: '华东区主资料库' },
    }))
    // An EMPTY purpose still travels as its absent form, exactly as before.
    expect(JSON.stringify(createProjectInput(organizationScope('account-a', 'space-org', 'ent-org'), {
      name: '交付资料库',
    }))).toBe(JSON.stringify({
      accountId: 'account-a',
      productSpaceId: 'space-org',
      organizationEnterpriseId: 'ent-org',
      command: { name: '交付资料库' },
    }))
  })
})

describe('isPersonalProjectsUnsupportedError (POO-269 U7a/D8 verdict codes)', () => {
  it('answers TRUE for the three not-serving-personal codes', () => {
    expect(isPersonalProjectsUnsupportedError('pm_personal_projects_unsupported')).toBe(true)
    expect(isPersonalProjectsUnsupportedError('contract_version_unsupported')).toBe(true)
    expect(isPersonalProjectsUnsupportedError('pm_unavailable_in_personal')).toBe(true)
  })

  it('answers FALSE for the codes that are NOT the unsupported verdict', () => {
    expect(isPersonalProjectsUnsupportedError('validation_error')).toBe(false)
    expect(isPersonalProjectsUnsupportedError('prj_not_found')).toBe(false)
    expect(isPersonalProjectsUnsupportedError('pm_signin_required')).toBe(false)
    expect(isPersonalProjectsUnsupportedError(null)).toBe(false)
  })
})

describe('projectActionErrorKey POO-269 additions', () => {
  it('maps prj_name_conflict to the named conflict copy', () => {
    expect(projectActionErrorKey('prj_name_conflict')).toBe('poo205.projects.error.nameConflict')
  })

  it('maps pm_personal_projects_unsupported to the named unavailable copy', () => {
    expect(projectActionErrorKey('pm_personal_projects_unsupported')).toBe('poo205.projects.error.personalUnsupported')
  })
})
