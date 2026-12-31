import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { build } from 'esbuild'

import { isErrorCode, KNOWN_ERROR_CODES, PROTOCOL_VERSION, REQUEST_TIMEOUT_MS, getRpcRequestTimeoutMs } from '../types'
import * as contractCodes from '../../admin/contract-codes'
import * as projectContextContract from '../../admin/project-context-contract'
import * as projectContract from '../../admin/project-contract'
import * as clientEnterpriseContract from '../../admin/client-enterprise-contract'
import * as projectSkillsContract from '../../admin/project-skills-contract'
import * as projectAutomationsContract from '../../admin/project-automations-contract'
import * as projectContext from '../project-context'
import * as projectContextCodes from '../project-context-codes'
import * as projectSkills from '../project-skills'
import * as projectSkillsCodes from '../project-skills-codes'
import * as projectAutomations from '../project-automations'
import * as projectAutomationsCodes from '../project-automations-codes'
import * as projectMembers from '../project-members'
import * as projectMembersCodes from '../project-members-codes'
import * as myApps from '../my-apps'
import * as myAppsCodes from '../my-apps-codes'
import * as subAgentCodes from '../sub-agent-codes'
import * as externalAccessCodes from '../external-access-codes'
import * as cliFrozenChannels from '../cli-frozen-channels'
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
 *    arrays of five GENERATED/frozen contract modules (their headers forbid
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
  'protocol/project-automations-codes.ts',
  'protocol/project-members-codes.ts',
  'protocol/my-apps-codes.ts',
  'protocol/sub-agent-codes.ts',
  // POO-667 C0: the extAccess codes leaf and the CLI frozen-channel list —
  // both ride the preload graph with the rest of the leaves.
  'protocol/external-access-codes.ts',
  'protocol/cli-frozen-channels.ts',
  'admin/contract-codes.ts',
]

const SHARED_SRC_DIR = join(import.meta.dir, '../..')

/** The repo root (import.meta.dir = packages/shared/src/protocol/__tests__). */
const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..', '..')

/** Every textual zod-import shape a leaf source must never carry — single-
 * and double-quoted, package root and /v4 subpath, static and dynamic. */
const ZOD_IMPORT_SHAPES = [
  "from 'zod'",
  'from "zod"',
  "from 'zod/v4'",
  'from "zod/v4"',
  "require('zod')",
  'require("zod")',
  "import('zod')",
  'import("zod")',
]

describe('POO-422 zod-free protocol code leaves', () => {
  it('leaf sources carry no zod import (any shape)', () => {
    for (const relative of ZOD_FREE_LEAF_SOURCES) {
      const source = readFileSync(join(SHARED_SRC_DIR, relative), 'utf8')
      for (const shape of ZOD_IMPORT_SHAPES) {
        expect(source.includes(shape), `${relative} must not contain "${shape}"`).toBe(false)
      }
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
    expect([...contractCodes.PAUTO_ERROR_CODES]).toEqual(
      [...projectAutomationsContract.PROJECT_AUTOMATIONS_ERROR_CODES],
    )
  })

  it('schema modules re-export the moved LOCAL codes with module identity', () => {
    expect(projectContext.PC_LOCAL_ERROR_CODES).toBe(projectContextCodes.PC_LOCAL_ERROR_CODES)
    expect(projectSkills.PROJECT_SKILLS_LOCAL_ERROR_CODES).toBe(projectSkillsCodes.PROJECT_SKILLS_LOCAL_ERROR_CODES)
    expect(projectAutomations.PROJECT_AUTOMATIONS_LOCAL_ERROR_CODES).toBe(projectAutomationsCodes.PROJECT_AUTOMATIONS_LOCAL_ERROR_CODES)
    expect(projectMembers.PM_LOCAL_ERROR_CODES).toBe(projectMembersCodes.PM_LOCAL_ERROR_CODES)
    expect(myApps.MYAPPS_LOCAL_ERROR_CODES).toBe(myAppsCodes.MYAPPS_LOCAL_ERROR_CODES)
  })

  it('protocol/types.ts surface is unchanged (constants + full whitelist)', () => {
    expect(typeof PROTOCOL_VERSION).toBe('string')
    expect(typeof REQUEST_TIMEOUT_MS).toBe('number')
    expect(typeof getRpcRequestTimeoutMs).toBe('function')
    // EXHAUSTIVE over the REAL whitelist (POO-422 review: not a 10-sample):
    // every member of KNOWN_ERROR_CODES must stay recognized (the transport
    // preserves only known codes; a dropped member would rewrite its code to
    // HANDLER_ERROR on the wire and erase the receiver's branch distinction).
    expect(KNOWN_ERROR_CODES.size).toBeGreaterThan(0)
    for (const code of KNOWN_ERROR_CODES) {
      expect(isErrorCode(code), `${code} must stay whitelisted`).toBe(true)
    }
    expect(isErrorCode('definitely_not_a_code')).toBe(false)
  })

  it('leaf sources import no schema module (specifier check, every leaf, both quote styles)', () => {
    // Guard the STRUCTURE, not just the bundle: a leaf importing a *schema*
    // module (project-context / project-skills / project-members / my-apps)
    // would drag zod back into the preload graph even with the codes
    // themselves moved out. Every leaf is checked, against relative
    // ('./x', '../protocol/x') and subpath specifiers in both quote styles;
    // the *-codes.ts leaves are suffix-distinct ('/project-context-codes'
    // does not match '/project-context').
    for (const relative of ZOD_FREE_LEAF_SOURCES) {
      const source = readFileSync(join(SHARED_SRC_DIR, relative), 'utf8')
      for (const schemaModule of ['project-context', 'project-skills', 'project-automations', 'project-members', 'my-apps']) {
        expect(source.includes(`/${schemaModule}'`), `${relative} imports the ${schemaModule} schema module`).toBe(false)
        expect(source.includes(`/${schemaModule}"`), `${relative} imports the ${schemaModule} schema module`).toBe(false)
      }
    }
  })

  it('protocolTypes re-exports the mirrored contract code arrays for value consumers', () => {
    // types.ts itself does not re-export the arrays, but the mirror module
    // must be importable zod-free — a smoke import with a value assertion.
    expect(contractCodes.PC_ERROR_CODES.length).toBeGreaterThan(0)
    expect(protocolTypes.isErrorCode(contractCodes.PC_ERROR_CODES[0])).toBe(true)
    // POO-612: the sub-agent codes leaf rides the same preload path — the
    // smoke import + whitelist assertion pins it zod-free as well.
    expect(subAgentCodes.SUB_AGENTS_ERROR_CODES.length).toBeGreaterThan(0)
    expect(protocolTypes.isErrorCode(subAgentCodes.SUB_AGENTS_ERROR_CODES[0])).toBe(true)
    // POO-667 C0 (AC-C0-5/7): the extAccess codes leaf — all 16 codes must
    // pass the whitelist (a missing member would be rewritten to
    // HANDLER_ERROR on the wire), and the kebab i18n key derivation must
    // round-trip deterministically (键面与码面大小写纪律的单一换算点).
    expect(externalAccessCodes.EXT_ACCESS_ERROR_CODES).toHaveLength(16)
    for (const code of externalAccessCodes.EXT_ACCESS_ERROR_CODES) {
      expect(protocolTypes.isErrorCode(code), `${code} must stay whitelisted`).toBe(true)
      expect(externalAccessCodes.extAccessErrorI18nKey(code)).toMatch(/^externalAccess\.error\.[a-z0-9-]+$/)
    }
    expect(externalAccessCodes.EXT_ACCESS_ERROR_CODES).toContain('EXT_ACCESS_CONFLICT')
    // POO-667 C0: the CLI frozen-channel list — 34 entries, unique, zero zod
    // (the textual check above covers the leaf; here the CONTENT is pinned).
    expect(cliFrozenChannels.CLI_FROZEN_CHANNELS).toHaveLength(34)
    expect(new Set(cliFrozenChannels.CLI_FROZEN_CHANNELS).size).toBe(34)
  })

  it('esbuild metafile over the REAL preload entry pulls in no zod and no barrel', async () => {
    // The bundle-level property of POO-422 rule 01, proven on the REAL import
    // graph: bundle apps/electron/src/preload/bootstrap.ts with the same
    // flags electron-build-preload.ts uses (--bundle --platform=node
    // --format=cjs --external:electron) but write:false (nothing is written —
    // no temp dir needed) plus a metafile, and inspect the module INPUTS:
    // no node_modules/zod/ module, and none of the three barrels the graph
    // was de-barreled from.
    const entry = join(REPO_ROOT, 'apps/electron/src/preload/bootstrap.ts')
    expect(existsSync(entry)).toBe(true)
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
      write: false,
      metafile: true,
      logLevel: 'silent',
    })
    const inputs = Object.keys(result.metafile!.inputs)
    expect(inputs.length).toBeGreaterThan(0)
    for (const input of inputs) {
      expect(input.includes('node_modules/zod/'), `zod reached the preload graph: ${input}`).toBe(false)
    }
    // POO-667 C0 (AC-C0-7): the capability manifest (zod-carrying) must never
    // reach the preload graph — channels.ts / routing.ts / types.ts are
    // forbidden from importing it (it ships only via the
    // `@polo-ai/shared/capabilities` subpath). A stray import would drag zod
    // back onto the preload startup path, so assert the module itself is
    // absent, not just its zod dependency.
    for (const input of inputs) {
      expect(
        input.endsWith('packages/shared/src/capabilities/manifest.ts'),
        `capability manifest reached the preload graph: ${input}`,
      ).toBe(false)
    }
    for (const barrel of [
      'apps/electron/src/shared/types.ts',
      'packages/shared/src/protocol/index.ts',
      'packages/server-core/src/transport/index.ts',
    ]) {
      expect(
        inputs.some((input) => input.endsWith(barrel)),
        `barrel reached the preload graph: ${barrel}`,
      ).toBe(false)
    }
  }, 30_000)
})
