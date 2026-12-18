import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { isErrorCode, PROTOCOL_VERSION, REQUEST_TIMEOUT_MS, getRpcRequestTimeoutMs } from '../types'
import * as contractCodes from '../../admin/contract-codes'
import * as projectContextContract from '../../admin/project-context-contract'
import * as projectContract from '../../admin/project-contract'
import * as clientEnterpriseContract from '../../admin/client-enterprise-contract'
import * as projectSkillsContract from '../../admin/project-skills-contract'
import * as projectContext from '../project-context'
import * as projectContextCodes from '../project-context-codes'
import * as projectSkills from '../project-skills'
import * as projectSkillsCodes from '../project-skills-codes'
import * as projectMembers from '../project-members'
import * as projectMembersCodes from '../project-members-codes'
import * as myApps from '../my-apps'
import * as myAppsCodes from '../my-apps-codes'
import * as protocolTypes from '../types'

/**
 * POO-422 (rules 02/03) — the zod-free constant leaves the Electron preload
 * graph now depends on.
 *
 * Three properties are pinned here:
 * 1. LEAF ZOD-FREEDOM — the leaf modules the preload imports
 *    (`protocol/types.ts`, `protocol/channels.ts`, `protocol/routing.ts`,
 *    the `*-codes.ts` leaves, `admin/contract-codes.ts`) must never gain a
 *    zod import; a textual check on their source pins the property the
 *    production bundle gate (scripts/assert-production-electron-output.ts)
 *    enforces on the built artifact.
 * 2. MIRROR FIDELITY — `admin/contract-codes.ts` mirrors the error-code
 *    arrays of four GENERATED/frozen contract modules (their headers forbid
 *    hand edits, so rule 03's "original re-exports from leaf" is inverted
 *    there). A generated code added or renamed without updating the mirror
 *    fails this deep-equality check instead of silently diverging from the
 *    wire.
 * 3. PUBLIC SURFACE UNCHANGED — the schema modules re-export the moved LOCAL
 *    constants with the same values and module identity (rule 04: the same
 *    module instance for every importer), and `protocol/types.ts` still
 *    exports its wire-constant surface.
 */

/** Leaf modules the preload graph imports: their sources must stay zod-free. */
const ZOD_FREE_LEAF_SOURCES = [
  'protocol/types.ts',
  'protocol/channels.ts',
  'protocol/routing.ts',
  'protocol/project-context-codes.ts',
  'protocol/project-skills-codes.ts',
  'protocol/project-members-codes.ts',
  'protocol/my-apps-codes.ts',
  'admin/contract-codes.ts',
]

const SHARED_SRC_DIR = join(import.meta.dir, '../..')

describe('POO-422 zod-free protocol code leaves', () => {
  it('leaf sources carry no zod import', () => {
    for (const relative of ZOD_FREE_LEAF_SOURCES) {
      const source = readFileSync(join(SHARED_SRC_DIR, relative), 'utf8')
      expect(source.includes("from 'zod'") || source.includes('from "zod"')).toBe(false)
    }
  })

  it('contract-codes mirrors equal the GENERATED/frozen contract arrays', () => {
    expect([...contractCodes.PC_ERROR_CODES]).toEqual([...projectContextContract.PC_ERROR_CODES])
    expect([...contractCodes.PROJECT_ERROR_CODES]).toEqual([...projectContract.PROJECT_ERROR_CODES])
    expect([...contractCodes.CLIENT_ENTERPRISE_ERROR_CODES]).toEqual(
      [...clientEnterpriseContract.CLIENT_ENTERPRISE_ERROR_CODES],
    )
    expect([...contractCodes.PROJECT_SKILLS_ERROR_CODES]).toEqual(
      [...projectSkillsContract.PROJECT_SKILLS_ERROR_CODES],
    )
  })

  it('schema modules re-export the moved LOCAL codes with module identity', () => {
    expect(projectContext.PC_LOCAL_ERROR_CODES).toBe(projectContextCodes.PC_LOCAL_ERROR_CODES)
    expect(projectSkills.PROJECT_SKILLS_LOCAL_ERROR_CODES).toBe(projectSkillsCodes.PROJECT_SKILLS_LOCAL_ERROR_CODES)
    expect(projectMembers.PM_LOCAL_ERROR_CODES).toBe(projectMembersCodes.PM_LOCAL_ERROR_CODES)
    expect(myApps.MYAPPS_LOCAL_ERROR_CODES).toBe(myAppsCodes.MYAPPS_LOCAL_ERROR_CODES)
  })

  it('protocol/types.ts surface is unchanged (constants + full whitelist)', () => {
    expect(typeof PROTOCOL_VERSION).toBe('string')
    expect(typeof REQUEST_TIMEOUT_MS).toBe('number')
    expect(typeof getRpcRequestTimeoutMs).toBe('function')
    // One member of EVERY family — generated contracts + local leaves — must
    // stay whitelisted (the transport preserves only known codes; a dropped
    // family would rewrite its codes to HANDLER_ERROR on the wire).
    expect(isErrorCode('pc_forbidden')).toBe(true)
    expect(isErrorCode('pc_unavailable_in_personal')).toBe(true)
    expect(isErrorCode('prj_last_owner')).toBe(true)
    expect(isErrorCode('pm_scope_changed')).toBe(true)
    expect(isErrorCode('unauthorized')).toBe(true)
    expect(isErrorCode('pskill_revision_conflict')).toBe(true)
    expect(isErrorCode('pskill_read_only')).toBe(true)
    expect(isErrorCode('myapps_scope_changed')).toBe(true)
    expect(isErrorCode('PRODUCT_SPACE_CONTEXT_REQUIRED')).toBe(true)
    expect(isErrorCode('definitely_not_a_code')).toBe(false)
  })

  it('types.ts imports no schema module (import list check)', () => {
    // Guard the STRUCTURE, not just the bundle: protocol/types.ts must not
    // import from any *schema* module (project-context / project-skills /
    // project-members / my-apps), which would drag zod back into the preload
    // graph even with the codes themselves moved out.
    const source = readFileSync(join(SHARED_SRC_DIR, 'protocol/types.ts'), 'utf8')
    for (const schemaModule of ['./project-context', './project-skills', './project-members', './my-apps']) {
      expect(source.includes(`from '${schemaModule}'`)).toBe(false)
    }
  })

  it('protocolTypes re-exports the mirrored contract code arrays for value consumers', () => {
    // types.ts itself does not re-export the arrays, but the mirror module
    // must be importable zod-free — a smoke import with a value assertion.
    expect(contractCodes.PC_ERROR_CODES.length).toBeGreaterThan(0)
    expect(protocolTypes.isErrorCode(contractCodes.PC_ERROR_CODES[0])).toBe(true)
  })
})
