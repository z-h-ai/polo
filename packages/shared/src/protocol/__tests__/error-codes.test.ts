import { describe, expect, it } from 'bun:test'
import { isErrorCode } from '../types'

/**
 * POO-205: the project & my-apps wire codes (poo205-contract-r1) must be
 * members of KNOWN_ERROR_CODES — the transport preserves only codes it
 * knows, so a missing prj_* member is silently rewritten to HANDLER_ERROR
 * on the wire and the renderer's per-code recovery copy never branches.
 */
describe('isErrorCode (transport whitelist)', () => {
  it('recognizes the project contract prj_* codes', () => {
    expect(isErrorCode('prj_last_owner')).toBe(true)
    expect(isErrorCode('prj_not_found')).toBe(true)
  })

  it('recognizes the POL-309 (poo205-contract-r2) account-owned project codes', () => {
    expect(isErrorCode('prj_name_conflict')).toBe(true)
    expect(isErrorCode('prj_members_unavailable_in_personal')).toBe(true)
  })

  it('recognizes the POL-309 regenerated skills-contract proposal code', () => {
    // Unit A2: PROJECT_SKILLS_ERROR_CODES is spread into KNOWN_ERROR_CODES,
    // so the regenerated contract's 422 code rides the transport verbatim.
    expect(isErrorCode('pskill_proposal_unavailable_in_personal')).toBe(true)
  })
})
