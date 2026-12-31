import { describe, expect, it } from 'bun:test'

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  EXT_ACCESS_AND_PM_CHANNELS,
  allowedCliChannels,
  collectCliChannelLiterals,
  extractInvokeChannelLiterals,
  runCapabilityManifestChecks,
  type ManifestCheckInputs,
  type ManifestEntryProbe,
} from '../check-capability-manifest.ts'

/**
 * POO-667 capability manifest guard (AC-C0-6) — the guard must go RED on:
 * 1. an UNREGISTERED new tool (missing capabilityId, or a capabilityId the
 *    manifest does not resolve) — INCLUDING the review P1-2 production-shape
 *    mutation: a frozen whitelist that was DERIVED from the same table (the
 *    old implementation) must also go red once a tool joins the registry;
 * 2. a DANGLING channel (a frozen/manifest channel string with no
 *    RPC_CHANNELS registration, or a manifest channel off LOCAL_ONLY);
 * 3. a MISSING/UNPARITY capability.<id>.summary.* structured-summary key
 *    (review P2-7).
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
          ...['project.list', 'project.create', 'library.search', 'project.delete'].flatMap((id) => [
            [`capability.${id}.title`, 't'],
            [`capability.${id}.summary`, 's'],
            // Rule 8b (review P2-7): every manifest id needs ≥1
            // capability.<id>.summary.<leaf> structured-summary leaf key.
            [`capability.${id}.summary.default`, 'd'],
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

  it('mutation 1c (review P1-2, production shape): a registry-gained tool breaks the frozen whitelist even when the list was derived, not hand-written', () => {
    // The review's vacuity proof: when NON_CAPABILITY_SESSION_TOOLS was
    // DERIVED from SESSION_TOOL_DEFS, appending a rogue tool to the
    // registry-shaped input auto-whitelisted it and rule 4 stayed green.
    // Reproduce exactly that input construction — the whitelist is built by
    // the real derivation path over the BASELINE registry (what
    // tool-defs.ts does at module load; it does not re-derive afterwards) —
    // then let a tool join the registry without a capabilityId. The
    // equality assertion must now go RED on the same production-shape input.
    const inputs = validInputs()
    inputs.nonCapabilitySessionTools = inputs.toolDefs
      .filter((def) => !def.capabilityId)
      .map((def) => def.name)
    inputs.toolDefs = [...inputs.toolDefs, { name: 'rogue_new_tool' }]
    const result = runCapabilityManifestChecks(inputs)
    expect(result.ok).toBe(false)
    expect(result.violations.some((violation) => violation.includes('未登记的新工具') && violation.includes('rogue_new_tool'))).toBe(true)
    expect(
      result.violations.some((violation) =>
        violation.includes('NON_CAPABILITY_SESSION_TOOLS 字面量与派生集不一致') && violation.includes('rogue_new_tool'),
      ),
    ).toBe(true)
  })

  it('mutation 1d: a stale whitelist entry (tool gone from the registry) is RED via the equality assertion', () => {
    const inputs = validInputs()
    // config_validate leaves the registry but the frozen literal keeps it.
    inputs.toolDefs = inputs.toolDefs.filter((def) => def.name !== 'config_validate')
    const result = runCapabilityManifestChecks(inputs)
    expect(result.ok).toBe(false)
    expect(result.violations.some((violation) => violation.includes('仅在字面量') && violation.includes('config_validate'))).toBe(true)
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

  it('mutation 5 (review P2-7): a capability without any capability.<id>.summary.* leaf key is RED', () => {
    const inputs = validInputs()
    for (const messages of Object.values(inputs.locales)) {
      delete messages['capability.library.search.summary.default']
    }
    const result = runCapabilityManifestChecks(inputs)
    expect(result.ok).toBe(false)
    expect(
      result.violations.some((violation) =>
        violation.includes('capability.library.search.summary.* 结构化摘要键缺失'),
      ),
    ).toBe(true)
  })

  it('mutation 6 (review P2-7): a summary.* leaf missing from ONE locale is RED', () => {
    const inputs = validInputs()
    delete inputs.locales.ja['capability.project.create.summary.default']
    const result = runCapabilityManifestChecks(inputs)
    expect(result.ok).toBe(false)
    expect(
      result.violations.some((violation) => violation.includes('ja.json') && violation.includes('叶键面与其他 locale 不一致')),
    ).toBe(true)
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

  it('invokeWithTimeout second-arg literals are collected from the real apps/cli surface (C2 client helper)', () => {
    // Review P2-5: C2 adds `invokeWithTimeout(<opts>, '<channel>', …)` in
    // apps/cli and routes ALL external-access calls through it. Before C2
    // merges there is no such call in this tree (pre-C2: no-op); once the
    // helper lands, every literal it passes must be picked up from real
    // sources and reach the rule-7 allowlist check.
    const clientSource = readFileSync(join(cliSrc, 'client.ts'), 'utf8')
    if (!clientSource.includes('invokeWithTimeout')) return // pre-C2 tree
    const literals = collectCliChannelLiterals(cliSrc)
    for (const literal of extractInvokeChannelLiterals(clientSource)) {
      expect(literals).toContain(literal)
    }
  })
})

describe('extractInvokeChannelLiterals (review P2-5: invokeWithTimeout shapes)', () => {
  it('takes the FIRST arg of .invoke( and the SECOND arg of .invokeWithTimeout(', () => {
    const snippet = [
      "const a = client.invoke('sessions:sendMessage', payload)",
      "const b = client.invokeWithTimeout(t, 'pm:createProject', payload, 3000)",
      'const c = await client.invokeWithTimeout(',
      '  RPC_CHANNELS.EXT_ACCESS.INVOKE,',
      "  'extAccess:invoke',",
      '  payload,',
      ')',
      "const d = client.invokeWithTimeout(options, 'LLM_Connection:save');",
    ].join('\n')
    expect(extractInvokeChannelLiterals(snippet)).toEqual([
      'LLM_Connection:save',
      'extAccess:invoke',
      'pm:createProject',
      'sessions:sendMessage',
    ])
  })

  it('does not mistake a non-literal channel (constant first arg) or method names for literals', () => {
    const snippet = [
      'const a = client.invoke(RPC_CHANNELS.sessions.SEND_MESSAGE, payload)',
      "const b = client.invokeWithTimeout(RPC_CHANNELS.extAccess.PAIR_STATUS, payload, 3000)",
      '.invokeWithTimeoutMany(x) // not a real call name',
    ].join('\n')
    expect(extractInvokeChannelLiterals(snippet)).toEqual([])
  })
})

describe('extractDottedIdLiterals（POO-667 审查后修正：三段式 id 必须被吃进去）', () => {
  it('two- and three-segment ids both extracted; prose ids in comments also count (documented)', async () => {
    const { extractDottedIdLiterals } = await import('../check-capability-manifest.ts')
    const source = [
      "export const CLI_CAPABILITY_IDS = [",
      "  'project.list',",
      "  'connector.feishu.connect',",
      "  'library.upload',",
      "] as const",
    ].join('\n')
    const ids = extractDottedIdLiterals(source)
    expect(ids.has('project.list')).toBe(true)
    expect(ids.has('connector.feishu.connect')).toBe(true)
    expect(ids.has('library.upload')).toBe(true)
  })
})
