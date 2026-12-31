import { describe, expect, it } from 'bun:test'

import { join } from 'node:path'

import {
  EXT_ACCESS_AND_PM_CHANNELS,
  allowedCliChannels,
  collectCliChannelLiterals,
  runCapabilityManifestChecks,
  type ManifestCheckInputs,
  type ManifestEntryProbe,
} from '../check-capability-manifest.ts'

/**
 * POO-667 C0 (AC-C0-6) — the capability manifest guard must go RED on:
 * 1. an UNREGISTERED new tool (missing capabilityId, or a capabilityId the
 *    manifest does not resolve);
 * 2. a DANGLING channel (a frozen/manifest channel string with no
 *    RPC_CHANNELS registration, or a manifest channel off LOCAL_ONLY).
 * Plus the C2 probe behavior (skip + exit 0 before C2; exact cli:true
 * coverage once the probe module exists).
 *
 * Inputs are synthetic (fully valid baseline + one mutated field per case)
 * so the rules are pinned independently of repo state (the REAL baseline
 * runs in validate:guards via `bun run scripts/check-capability-manifest.ts`).
 */

function validInputs(): ManifestCheckInputs {
  const manifest: ManifestEntryProbe[] = [
    { id: 'project.list', status: 'exposed', risk: 'standard', sessionTool: 'project_list', cli: true },
    { id: 'project.create', status: 'exposed', risk: 'standard', sessionTool: 'project_create', cli: true },
    { id: 'library.search', status: 'exposed', risk: 'standard', sessionTool: null, cli: true },
    { id: 'project.delete', status: 'not_exposed', risk: 'high', highRiskClass: 'destructive_data', sessionTool: null, cli: false },
  ]
  return {
    toolDefs: [
      { name: 'project_list', capabilityId: 'project.list' },
      { name: 'project_create', capabilityId: 'project.create' },
      { name: 'config_validate' },
    ],
    manifest,
    nonCapabilitySessionTools: ['config_validate'],
    capabilityToolNames: ['project_list', 'project_create'],
    allChannels: [
      ...EXT_ACCESS_AND_PM_CHANNELS,
      'sessions:get',
    ],
    localOnlyChannels: new Set([...EXT_ACCESS_AND_PM_CHANNELS]),
    remoteEligibleChannels: new Set(['sessions:get']),
    frozenChannels: ['sessions:get'],
    extAccessErrorCodes: Array.from({ length: 16 }, (_, index) => `EXT_ACCESS_CODE_${index}`),
    cliChannelLiterals: ['sessions:get', 'cliManaged.begin'],
    locales: Object.fromEntries(
      ['de', 'en', 'es', 'hu', 'ja', 'pl', 'zh-Hans'].map((locale) => [
        locale,
        Object.fromEntries([
          ...['project.list', 'project.create', 'library.search'].flatMap((id) => [
            [`capability.${id}.title`, 't'],
            [`capability.${id}.summary`, 's'],
          ]),
          ...Array.from({ length: 16 }, (_, index) => [`externalAccess.error.code-${index}`, 'e']),
        ]),
      ]),
    ),
    cliCapabilityIds: null,
  }
}

describe('POO-667 capability manifest guard (AC-C0-6)', () => {
  it('valid baseline passes with the C2 skip line', () => {
    const result = runCapabilityManifestChecks(validInputs())
    expect(result.ok).toBe(true)
    expect(result.violations).toEqual([])
    expect(result.skipped).toEqual(['SKIP: C2 未合入（apps/cli/src/external-access/capability-ids.ts 探针不存在）'])
  })

  it('mutation 1a: a new tool with a capabilityId the manifest does not resolve is RED', () => {
    const inputs = validInputs()
    inputs.toolDefs = [...inputs.toolDefs, { name: 'evil_new_tool', capabilityId: 'project.unknown' }]
    const result = runCapabilityManifestChecks(inputs)
    expect(result.ok).toBe(false)
    expect(result.violations.some((violation) => violation.includes('evil_new_tool') && violation.includes('不在清单'))).toBe(true)
  })

  it('mutation 1b: a new tool without capabilityId and absent from NON_CAPABILITY_SESSION_TOOLS is RED', () => {
    const inputs = validInputs()
    inputs.toolDefs = [...inputs.toolDefs, { name: 'rogue_new_tool' }]
    const result = runCapabilityManifestChecks(inputs)
    expect(result.ok).toBe(false)
    expect(result.violations.some((violation) => violation.includes('未登记的新工具') && violation.includes('rogue_new_tool'))).toBe(true)
  })

  it('mutation 2a: a dangling frozen channel (no RPC_CHANNELS registration) is RED', () => {
    const inputs = validInputs()
    inputs.frozenChannels = [...inputs.frozenChannels, 'ghost:danglingChannel']
    const result = runCapabilityManifestChecks(inputs)
    expect(result.ok).toBe(false)
    expect(result.violations.some((violation) => violation.includes('ghost:danglingChannel') && violation.includes('不在 RPC_CHANNELS'))).toBe(true)
  })

  it('mutation 2b: a manifest channel missing LOCAL_ONLY is RED', () => {
    const inputs = validInputs()
    inputs.localOnlyChannels.delete('projectMembers:changed')
    inputs.allChannels = [...inputs.allChannels]
    const result = runCapabilityManifestChecks(inputs)
    expect(result.ok).toBe(false)
    expect(result.violations.some((violation) => violation.includes('projectMembers:changed') && violation.includes('LOCAL_ONLY'))).toBe(true)
  })

  it('mutation 3: a high-risk capability without highRiskClass is RED; duplicate ids are RED', () => {
    const inputs = validInputs()
    ;(inputs.manifest.find((entry) => entry.id === 'project.delete') as ManifestEntryProbe).highRiskClass = undefined
    expect(runCapabilityManifestChecks(inputs).violations.some((violation) => violation.includes('缺 highRiskClass'))).toBe(true)
    const duplicated = validInputs()
    duplicated.manifest = [...duplicated.manifest, duplicated.manifest[0]]
    expect(runCapabilityManifestChecks(duplicated).violations.some((violation) => violation.includes('id 重复'))).toBe(true)
  })

  it('mutation 4: an out-of-allowlist CLI literal is RED (invoke-first-arg rule)', () => {
    const inputs = validInputs()
    inputs.cliChannelLiterals = [...inputs.cliChannelLiterals, 'pm:createProject']
    const result = runCapabilityManifestChecks(inputs)
    expect(result.ok).toBe(false)
    expect(result.violations.some((violation) => violation.includes('pm:createProject'))).toBe(true)
  })

  it('C2 probe present: exact cli:true coverage enforced — extra or missing ids are RED', () => {
    const extra = validInputs()
    extra.cliCapabilityIds = new Set(['project.list', 'project.create', 'library.search', 'project.delete'])
    const extraResult = runCapabilityManifestChecks(extra)
    expect(extraResult.ok).toBe(false)
    expect(extraResult.violations.some((violation) => violation.includes('多覆盖') && violation.includes('project.delete'))).toBe(true)
    expect(extraResult.skipped).toEqual([])

    const missing = validInputs()
    missing.cliCapabilityIds = new Set(['project.list'])
    const missingResult = runCapabilityManifestChecks(missing)
    expect(missingResult.ok).toBe(false)
    expect(missingResult.violations.some((violation) => violation.includes('缺覆盖') && violation.includes('project.create'))).toBe(true)

    const exact = validInputs()
    exact.cliCapabilityIds = new Set(['project.list', 'project.create', 'library.search'])
    expect(runCapabilityManifestChecks(exact).ok).toBe(true)
  })

  it('allowedCliChannels: frozen ∪ cliManaged.* ∪ 预授权三通道 ∪ {invoke, revokePair}', () => {
    const allowed = allowedCliChannels(['sessions:get'])
    for (const channel of ['sessions:get', 'cliManaged.attachRuntime', 'extAccess:pairRequest', 'extAccess:pairStatus', 'extAccess:capabilities', 'extAccess:invoke', 'extAccess:revokePair']) {
      expect(allowed(channel)).toBe(true)
    }
    for (const channel of ['pm:createProject', 'pc:uploadFile', 'extAccess:pairRespond']) {
      expect(allowed(channel)).toBe(false)
    }
  })
})

describe('collectCliChannelLiterals (real apps/cli surface)', () => {
  const cliSrc = join(import.meta.dir, '..', '..', 'apps', 'cli', 'src')

  it('extracts .invoke( first-arg literals; excludes tests, isolated tests, fixtures and the one-shot path', () => {
    const literals = collectCliChannelLiterals(cliSrc)
    // Production interactive-entry channels are in.
    expect(literals).toContain('sessions:sendMessage')
    expect(literals).toContain('LLM_Connection:save')
    // The --validate-server STEP NAME is not an invoke literal (补丁 29 提取规则).
    expect(literals).not.toContain('sessions:branch')
    // Isolated-test / one-shot exclusions (see collectCliChannelLiterals doc).
    expect(literals).not.toContain('LLM_Connection:listWithStatus')
    expect(literals).not.toContain('session:setModel')
  })
})
