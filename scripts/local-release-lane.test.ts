import { describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseReleaseContract, RELEASE_CONTRACT_SCHEMA_VERSION } from './electron-release-contract'
import { RELEASE_ASSET_NAMES } from './electron-release-draft-identity'
import {
  assertReleaseMetadata,
  assertReleaseSourceFileSet,
  buildBookkeepingDebt,
  buildGithubDraftPlan,
  buildPublishPlan,
  buildReleaseRecord,
  buildServerDirectPlan,
  collectTagBindingEvidence,
  detectMagic,
  evaluateBunAvailability,
  evaluateDiskHeadroom,
  evaluateDiskSpace,
  evaluateGhAuth,
  evaluateGithubReachability,
  evaluateImportCandidates,
  evaluateNodeModules,
  evaluateNotarizationCredentials,
  evaluatePackageCheck,
  evaluatePublishGuard,
  evaluatePublisherCapability,
  evaluateSelfCheck,
  evaluateSigningAudits,
  evaluateSigningIdentity,
  evaluateTagBinding,
  evaluateValidation,
  executePublishPlan,
  githubDraftStepsAfterSelect,
  isDraftNotFound,
  LANE_DIR,
  MIN_FREE_DISK_BYTES,
  missingBundleInputs,
  normalizeSigningIdentity,
  parseDeveloperIdentities,
  parseEnvFile,
  parseRepositoryFromRemote,
  parseSshPort,
  requiredCheckIdsForMode,
  resolveMacValidationMode,
  runImportAssets,
  runValidationCore,
  shellQuote,
  type CheckItem,
  type ExecResult,
  type LaneExec,
  type PublishExecutorDeps,
  type PublishStep,
  type TagBindingEvidence,
} from './local-release-lane'

function check(id: string, status: CheckItem['status']): CheckItem {
  return { id, label: id, status, detail: 'test' }
}

const greenBase = [
  check('bun', 'green'),
  check('node-modules', 'green'),
  check('disk', 'green'),
  check('updates-server', 'green'),
  check('mac-signing-identity', 'green'),
]

const metadata = {
  version: '0.119.0',
  tag: 'v0.119.0',
  commit: 'a'.repeat(40),
  repository: 'z-h-ai/polo',
}

const planInput = {
  version: metadata.version,
  tag: metadata.tag,
  commit: metadata.commit,
  repository: metadata.repository,
  sourceDir: '.pipeline/local-release-lane/0.119.0/release',
}

const ok: ExecResult = { exitCode: 0, stdout: '', stderr: '', timedOut: false }
const fail: ExecResult = { exitCode: 1, stdout: '', stderr: '', timedOut: false }

interface RecordedCall {
  command: string
  args: string[]
}

function commandOf(call: RecordedCall): string {
  return `${call.command} ${call.args.join(' ')}`
}

/** 记录调用的假 exec；handler 可按调用内容返回不同结果。 */
function fakeExec(handler?: (call: RecordedCall) => ExecResult): { exec: LaneExec, calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const exec: LaneExec = async (command, args) => {
    const call = { command, args }
    calls.push(call)
    return handler ? handler(call) : ok
  }
  return { exec, calls }
}

/** 执行器注入依赖：记录命令、日志与 sleep；缺省全绿（df 探针返回可用输出）。 */
function makeExecutor(handler?: (call: RecordedCall) => ExecResult, sleepImpl?: (ms: number) => Promise<void>): {
  deps: PublishExecutorDeps
  calls: RecordedCall[]
  logs: string[]
  sleeps: number[]
} {
  const { exec, calls } = fakeExec(handler)
  const logs: string[] = []
  const sleeps: number[] = []
  const deps: PublishExecutorDeps = {
    exec,
    sleep: sleepImpl ?? (async ms => { sleeps.push(ms) }),
    appendLog: async (_root, slug, content) => {
      logs.push(`${slug}\n${content}`)
      return join(tmpdir(), slug)
    },
  }
  return { deps, calls, logs, sleeps }
}

async function tempRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'lane-test-'))
}

const stepCommand = (call: RecordedCall): string => call.args[1] ?? ''

describe('self-check verdicts', () => {
  it('is ready when every item is green or yellow, and blocked listing exactly the red IDs', () => {
    const ready = evaluateSelfCheck([...greenBase, check('gh-auth', 'green'), check('notarization-credentials', 'yellow')])
    expect(ready.verdict).toBe('ready')
    expect(ready.blockedBy).toEqual([])
    const blocked = evaluateSelfCheck([
      ...greenBase.map(item => item.status === 'green' ? check(item.id, 'green') : item),
      check('updates-server', 'red'),
      check('mac-signing-identity', 'red'),
      check('gh-auth', 'yellow'),
      check('notarization-credentials', 'yellow'),
    ])
    expect(blocked.verdict).toBe('blocked')
    expect(blocked.blockedBy).toEqual(['updates-server', 'mac-signing-identity'])
  })

  it('grades notarization credentials yellow (does not block builds) and gh red when unauthenticated', () => {
    const full = evaluateNotarizationCredentials({
      APPLE_ID: 'a', APPLE_APP_SPECIFIC_PASSWORD: 'b', APPLE_TEAM_ID: 'c',
    })
    expect(full.status).toBe('green')
    const missing = evaluateNotarizationCredentials({ APPLE_ID: 'a' })
    expect(missing.status).toBe('yellow')
    expect(evaluateGhAuth(false, false).status).toBe('red')
    expect(evaluateGhAuth(true, false).status).toBe('green')
    expect(evaluateBunAvailability(true, '1.3.10').status).toBe('green')
    expect(evaluateBunAvailability(false, '').status).toBe('red')
    expect(evaluateNodeModules(false).status).toBe('red')
  })

  it('keeps the 40GB disk gate at the exact boundary', () => {
    expect(evaluateDiskSpace(MIN_FREE_DISK_BYTES).status).toBe('green')
    expect(evaluateDiskSpace(MIN_FREE_DISK_BYTES - 1).status).toBe('red')
  })

  it('parses Developer ID Application identities and rejects missing or wrong-type identities', () => {
    const output = [
      '1) AAAABBBBCCCCDDDD000011112222333344455566 "Developer ID Application: Polo AI Ltd (TEAM1234)"',
      '2) BBBBCCCCDDDDEEEE11112222333344445555666677 "Developer ID Installer: Polo AI Ltd (TEAM1234)"',
      '3) CCCCDDDDEEEEFFFF2222333344445555666677778888 "Apple Development: someone@example.com (XXXXXXXXXX)"',
      '    1 valid identities found',
    ].join('\n')
    expect(parseDeveloperIdentities(output)).toEqual(['Developer ID Application: Polo AI Ltd (TEAM1234)'])
    expect(evaluateSigningIdentity([]).status).toBe('red')
    expect(evaluateSigningIdentity(parseDeveloperIdentities(output)).status).toBe('green')
  })

  it('strips the Developer ID Application prefix for CSC_NAME (environment pitfall fix)', () => {
    expect(normalizeSigningIdentity('Developer ID Application: minglong ou (ZH2RDLUUAB)')).toBe('minglong ou (ZH2RDLUUAB)')
    expect(normalizeSigningIdentity('Developer ID Application:   spaced (TEAM)')).toBe('spaced (TEAM)')
    expect(normalizeSigningIdentity('minglong ou (ZH2RDLUUAB)')).toBe('minglong ou (ZH2RDLUUAB)')
    const identity = evaluateSigningIdentity(parseDeveloperIdentities([
      '1) AAAABBBBCCCCDDDD000011112222333344455566 "Developer ID Application: Polo AI Ltd (TEAM1234)"',
    ].join('\n') + '\n'))
    expect(identity.status).toBe('green')
    expect(identity.detail).toContain('已剥前缀')
    expect(identity.detail).toContain('Polo AI Ltd (TEAM1234)')
  })

  it('grades github.com unreachability yellow and points at the lane env file with mirror keys', () => {
    const reachable = evaluateGithubReachability(true, [])
    expect(reachable.status).toBe('green')
    const unreachable = evaluateGithubReachability(false, ['ELECTRON_MIRROR'])
    expect(unreachable.status).toBe('yellow')
    expect(unreachable.detail).toContain('ELECTRON_MIRROR')
    expect(unreachable.remediation).toContain('.pipeline/local-release-lane.env')
  })

  it('requires the exact publisher capability probe lines and reports unreachable servers as red', () => {
    const okProbe = evaluatePublisherCapability({
      executed: true, exitCode: 0,
      output: 'POLO_RELEASE_PUBLISHER_SCHEMA=3\nPOLO_RELEASE_PUBLISHER_ASSETS=10\n',
      missingSshEnv: false,
    })
    expect(okProbe.status).toBe('green')
    const stale = evaluatePublisherCapability({
      executed: true, exitCode: 0,
      output: 'POLO_RELEASE_PUBLISHER_SCHEMA=2\nPOLO_RELEASE_PUBLISHER_ASSETS=8\n',
      missingSshEnv: false,
    })
    expect(stale.status).toBe('red')
    const unreachable = evaluatePublisherCapability({
      executed: false, exitCode: -1, output: '', missingSshEnv: false,
    })
    expect(unreachable.status).toBe('red')
    expect(unreachable.detail).toContain('超时')
    const noEnv = evaluatePublisherCapability({ executed: false, exitCode: -1, output: '', missingSshEnv: true })
    expect(noEnv.status).toBe('red')
  })

  it('degrades mac build validation to smoke without signing identity or notarization credentials', () => {
    expect(resolveMacValidationMode({ signingIdentityPresent: true, notarizationCredentialsPresent: true })).toBe('signing')
    expect(resolveMacValidationMode({ signingIdentityPresent: true, notarizationCredentialsPresent: false })).toBe('smoke')
    expect(resolveMacValidationMode({ signingIdentityPresent: false, notarizationCredentialsPresent: true })).toBe('smoke')
  })
})

describe('lane env file parser and ssh port guard', () => {
  it('parses KEY=VALUE lines, strips quotes, skips comments and invalid keys', () => {
    expect(parseEnvFile([
      '# 镜像配置',
      'ELECTRON_MIRROR="https://mirror.example.com/electron/"',
      '',
      "ELECTRON_BUILDER_BINARIES_MIRROR='https://example.invalid/binaries'",
      'not a assignment',
      'BAD-KEY=1',
      'EMPTY=',
      'URL=https://host/?a=1&b=2',
    ].join('\n'))).toEqual({
      ELECTRON_MIRROR: 'https://mirror.example.com/electron/',
      ELECTRON_BUILDER_BINARIES_MIRROR: 'https://example.invalid/binaries',
      EMPTY: '',
      URL: 'https://host/?a=1&b=2',
    })
    expect(parseEnvFile('')).toEqual({})
  })

  it('quotes shell values and rejects non-positive-integer UPDATES_SSH_PORT', () => {
    expect(shellQuote('plain path')).toBe("'plain path'")
    expect(shellQuote("it's")).toBe("'it'\\''s'")
    expect(parseSshPort(undefined)).toBe(22)
    expect(parseSshPort('22')).toBe(22)
    expect(parseSshPort(' 2222 ')).toBe(2222)
    expect(parseSshPort('65535')).toBe(65535)
    expect(() => parseSshPort('0')).toThrow(/UPDATES_SSH_PORT/)
    expect(() => parseSshPort('-1')).toThrow(/UPDATES_SSH_PORT/)
    expect(() => parseSshPort('22e')).toThrow(/UPDATES_SSH_PORT/)
    expect(() => parseSshPort('65536')).toThrow(/UPDATES_SSH_PORT/)
  })
})

describe('release metadata guards', () => {
  it('accepts strict metadata and rejects tag/version mismatch, bad commit, and bad repository', () => {
    expect(() => assertReleaseMetadata(metadata)).not.toThrow()
    expect(() => assertReleaseMetadata({ ...metadata, tag: 'v0.118.0' })).toThrow('v<version>')
    expect(() => assertReleaseMetadata({ ...metadata, commit: 'short' })).toThrow('40-character')
    expect(() => assertReleaseMetadata({ ...metadata, repository: 'not a repo' })).toThrow('Repository')
    expect(() => assertReleaseMetadata({ ...metadata, version: '01.2.3' })).toThrow('strict SemVer')
  })

  it('parses owner/name from https and ssh remote URLs', () => {
    expect(parseRepositoryFromRemote('https://github.com/z-h-ai/polo.git')).toBe('z-h-ai/polo')
    expect(parseRepositoryFromRemote('git@github.com:z-h-ai/polo.git')).toBe('z-h-ai/polo')
    expect(parseRepositoryFromRemote('ssh://git@github.com/z-h-ai/polo.git')).toBe('z-h-ai/polo')
    expect(parseRepositoryFromRemote('gitlab:z-h-ai/polo')).toBeUndefined()
  })
})

describe('tag binding guard (P1-5)', () => {
  const goodEvidence: TagBindingEvidence = {
    tagCommit: metadata.commit,
    headCommit: metadata.commit,
    rootVersionAtTag: metadata.version,
    electronVersionAtTag: metadata.version,
    laneCheckExitCode: 0,
    worktreeClean: true,
  }

  it('accepts the fully bound evidence', () => {
    expect(evaluateTagBinding(goodEvidence, metadata).allowed).toBe(true)
  })

  it('refuses when the tag does not resolve, points elsewhere, or HEAD is off the tag commit', () => {
    const noTag = evaluateTagBinding({ ...goodEvidence, tagCommit: null }, metadata)
    expect(noTag.allowed).toBe(false)
    expect(noTag.reasons.join(';')).toContain('不存在')

    const mismatch = evaluateTagBinding({ ...goodEvidence, tagCommit: 'b'.repeat(40) }, metadata)
    expect(mismatch.allowed).toBe(false)
    expect(mismatch.reasons.join(';')).toContain('不一致')

    const headOff = evaluateTagBinding({ ...goodEvidence, headCommit: 'c'.repeat(40) }, metadata)
    expect(headOff.allowed).toBe(false)
    expect(headOff.reasons.join(';')).toContain('HEAD')
  })

  it('refuses when either package.json at the tag disagrees with the version', () => {
    const rootOnly = evaluateTagBinding({ ...goodEvidence, rootVersionAtTag: '0.118.0' }, metadata)
    expect(rootOnly.reasons.join(';')).toContain('根 package.json')
    const electronOnly = evaluateTagBinding({ ...goodEvidence, electronVersionAtTag: null }, metadata)
    expect(electronOnly.reasons.join(';')).toContain('apps/electron/package.json')
    expect(rootOnly.allowed).toBe(false)
    expect(electronOnly.allowed).toBe(false)
  })

  it('refuses a dirty worktree and a failed issuer (release-lane-check) gate', () => {
    const dirty = evaluateTagBinding({ ...goodEvidence, worktreeClean: false }, metadata)
    expect(dirty.allowed).toBe(false)
    expect(dirty.reasons.join(';')).toContain('工作树不干净')
    const issuer = evaluateTagBinding({ ...goodEvidence, laneCheckExitCode: 1 }, metadata)
    expect(issuer.allowed).toBe(false)
    expect(issuer.reasons.join(';')).toContain('发号器校验')
  })

  it('collects evidence through git and the issuer CLI (injected exec)', async () => {
    const root = await tempRoot()
    const { exec, calls } = fakeExec(call => {
      const args = call.args
      if (call.command === 'git' && args[0] === 'rev-list') return { ...ok, stdout: `${'b'.repeat(40)}\n` }
      if (call.command === 'git' && args[0] === 'rev-parse') return { ...ok, stdout: `${'b'.repeat(40)}\n` }
      if (call.command === 'git' && args[0] === 'show') return { ...ok, stdout: JSON.stringify({ version: '0.119.0' }) }
      if (call.command === 'git' && args[0] === 'status') return { ...ok, stdout: ' M scripts/x.ts\n' }
      return ok
    })
    const evidence = await collectTagBindingEvidence(root, metadata, exec)
    expect(evidence.tagCommit).toBe('b'.repeat(40))
    expect(evidence.headCommit).toBe('b'.repeat(40))
    expect(evidence.rootVersionAtTag).toBe('0.119.0')
    expect(evidence.electronVersionAtTag).toBe('0.119.0')
    expect(evidence.worktreeClean).toBe(false)
    expect(calls.some(call => call.command === 'bun'
      && call.args.includes('scripts/release-lane-check.ts')
      && call.args.includes('check')
      && call.args.includes('--tag')
      && call.args.includes(metadata.tag)
      && call.args.includes('--commit')
      && call.args.includes(metadata.commit))).toBe(true)
    const verdict = evaluateTagBinding(evidence, metadata)
    expect(verdict.allowed).toBe(false)
    expect(verdict.reasons.join(';')).toContain('工作树不干净')
    await rm(root, { recursive: true, force: true })
  })
})

describe('package and signing-audit validation', () => {
  it('detects zip/exe/AppImage magic from file headers', () => {
    expect(detectMagic(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]))).toBe('zip')
    expect(detectMagic(new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0, 0, 0, 0]))).toBe('mz')
    expect(detectMagic(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]))).toBe('elf')
    expect(detectMagic(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toBe('unknown')
  })

  it('detects a DMG by its zlib stream header (P2-10: verified against local artifacts 78 da)', () => {
    // 本机两份真实 electron-builder DMG 首四字节均为 78 da 63 60。
    expect(detectMagic(new Uint8Array([0x78, 0xda, 0x63, 0x60, 0x18, 0x05, 0x43, 0x18]))).toBe('dmg')
    // 其他 zlib 级别的合法头（78 01 / 78 9c）也算 DMG。
    expect(detectMagic(new Uint8Array([0x78, 0x01, 0x63, 0x60, 0, 0, 0, 0]))).toBe('dmg')
    expect(detectMagic(new Uint8Array([0x78, 0x9c, 0x63, 0x60, 0, 0, 0, 0]))).toBe('dmg')
    // 0x78 后跟非法 FLG（(0x78<<8|0x62) % 31 !== 0）不是 zlib 头。
    expect(detectMagic(new Uint8Array([0x78, 0x62, 0x63, 0x60, 0, 0, 0, 0]))).toBe('unknown')
    expect(detectMagic(new Uint8Array([0x78]))).toBe('unknown')
  })

  it('flags zero-size, wrong-magic, and unlistable packages; keeps 未真机验证 note on green', () => {
    const good = evaluatePackageCheck({
      name: 'Polo-AI-x64.exe', target: 'win', exists: true, sizeBytes: 1024, magic: 'mz', listable: true,
    })
    expect(good.status).toBe('green')
    expect(good.detail).toContain('未真机验证')
    expect(evaluatePackageCheck({ name: 'Polo-AI-x64.exe', target: 'win', exists: true, sizeBytes: 0, magic: 'mz', listable: true }).status).toBe('red')
    expect(evaluatePackageCheck({ name: 'Polo-AI-x64.exe', target: 'win', exists: true, sizeBytes: 10, magic: 'zip', listable: true }).status).toBe('red')
    expect(evaluatePackageCheck({ name: 'Polo-AI-x64.AppImage', target: 'linux', exists: true, sizeBytes: 10, magic: 'elf', listable: false }).status).toBe('red')
    expect(evaluatePackageCheck({ name: 'Polo-AI-x64.AppImage', target: 'linux', exists: false, sizeBytes: 0, magic: 'unknown', listable: null }).status).toBe('red')
  })

  it('judges DMG magic strictly now that the header rule is real (P2-10 fix)', () => {
    // 修正前：未知魔数的 dmg 被判绿（死分支钉住了错误行为）；修正后魔数必须对上。
    const goodDmg = evaluatePackageCheck({
      name: 'Polo-AI-x64.dmg', target: 'mac', exists: true, sizeBytes: 4096, magic: 'dmg', listable: null,
    })
    expect(goodDmg.status).toBe('green')
    const badDmg = evaluatePackageCheck({
      name: 'Polo-AI-x64.dmg', target: 'mac', exists: true, sizeBytes: 4096, magic: 'unknown', listable: null,
    })
    expect(badDmg.status).toBe('red')
    expect(badDmg.detail).toContain('dmg')
  })

  it('requires both per-arch signing audits with the workflow-pinned labels, and marks mac red without identity', () => {
    const goodAudits = (['x64', 'arm64'] as const).map(arch => ({
      arch, exists: true, nonEmpty: true,
      labelsFound: ['"label":"DMG outer"', '"label":"DMG"', '"label":"ZIP"'],
    }))
    expect(evaluateSigningAudits(goodAudits).status).toBe('green')
    const missingArm64 = evaluateSigningAudits([goodAudits[0]!, { arch: 'arm64', exists: false, nonEmpty: false, labelsFound: [] }])
    expect(missingArm64.status).toBe('red')
    const missingLabel = evaluateSigningAudits(goodAudits.map(audit => ({
      ...audit, labelsFound: audit.labelsFound.filter(label => label !== '"label":"ZIP"'),
    })))
    expect(missingLabel.status).toBe('red')
    expect(missingLabel.detail).toContain('"label":"ZIP"')

    const outcome = evaluateValidation({
      packages: [{ name: 'Polo-AI-x64.exe', target: 'win', exists: true, sizeBytes: 1024, magic: 'mz', listable: true }],
      signingAudits: goodAudits,
      signingIdentityPresent: false,
    })
    expect(outcome.publishable).toBe(false)
    expect(outcome.signing.status).toBe('red')
    const publishable = evaluateValidation({
      packages: [
        { name: 'Polo-AI-x64.exe', target: 'win', exists: true, sizeBytes: 1024, magic: 'mz', listable: true },
        { name: 'Polo-AI-x64.AppImage', target: 'linux', exists: true, sizeBytes: 2048, magic: 'elf', listable: null },
      ],
      signingAudits: goodAudits,
      signingIdentityPresent: true,
    })
    expect(publishable.publishable).toBe(true)
  })
})

describe('validation core binds the publish guard (P1-2)', () => {
  const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  const dmgBytes = new Uint8Array([0x78, 0xda, 0x63, 0x60, 0x18, 0x05, 0x43, 0x18, 0xfc, 0xfb, 0xff, 0xff, 0x1d, 0x10, 0x33, 0x02])
  const exeBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0, 0, 0, 0x04, 0, 0, 0, 0xff, 0xff, 0, 0])
  const elfBytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0, 0, 0, 0, 0, 0, 0, 0])

  async function writeCollected(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true })
    const files: Array<[string, Uint8Array]> = [
      ['Polo-AI-x64.zip', zipBytes],
      ['Polo-AI-arm64.zip', zipBytes],
      ['Polo-AI-x64.dmg', dmgBytes],
      ['Polo-AI-arm64.dmg', dmgBytes],
      ['Polo-AI-x64.exe', exeBytes],
      ['Polo-AI-x64.AppImage', elfBytes],
    ]
    for (const [name, bytes] of files) await writeFile(join(dir, name), bytes)
  }

  const signingExec: LaneExec = async (command) => {
    if (command === 'security') {
      return { ...ok, stdout: ' 1) AAAABBBBCCCCDDDD000011112222333344455566 "Developer ID Application: Polo AI Ltd (TEAM1234)"\n' }
    }
    if (command === 'sh') return fail // command -v 7z → 无
    if (command === 'unzip') return ok
    return ok
  }

  const auditContent = ['{"label":"DMG outer"}', '{"label":"DMG"}', '{"label":"ZIP"}'].join('\n')

  it('smoke packages with a live signing identity stay unpublishable and the guard refuses', async () => {
    const root = await tempRoot()
    const sourceDir = join(root, 'source')
    await writeCollected(sourceDir)
    // 无审计（smoke 构建），但 keychain 里有证书（signingIdentityPresent=true）。
    const outcome = await runValidationCore(root, metadata, sourceDir, signingExec)
    expect(outcome.publishable).toBe(false)
    expect(outcome.signing.status).toBe('red')
    // 守卫以现场 runValidationCore 的 publishable 为准：即使自检全绿也拒。
    const guard = evaluatePublishGuard({
      mode: 'server-direct', execute: true, checks: [...greenBase], sourceReady: outcome.publishable,
    })
    expect(guard.allowed).toBe(false)
    expect(guard.reasons.join(';')).toContain('validateSource')
    await rm(root, { recursive: true, force: true })
  })

  it('audits from this build under <lane>/<version>/audits make the same source publishable', async () => {
    const root = await tempRoot()
    const sourceDir = join(root, 'source')
    await writeCollected(sourceDir)
    const auditsDir = join(root, LANE_DIR, metadata.version, 'audits')
    await mkdir(auditsDir, { recursive: true })
    await writeFile(join(auditsDir, 'release-signing-audit-macos-x64.jsonl'), auditContent)
    await writeFile(join(auditsDir, 'release-signing-audit-macos-arm64.jsonl'), auditContent)
    const outcome = await runValidationCore(root, metadata, sourceDir, signingExec)
    expect(outcome.publishable).toBe(true)
    expect(evaluatePublishGuard({
      mode: 'server-direct', execute: true, checks: [...greenBase], sourceReady: outcome.publishable,
    }).allowed).toBe(true)
    await rm(root, { recursive: true, force: true })
  })

  it('ignores audits left in apps/electron/release (P1-2c: fallback path removed)', async () => {
    const root = await tempRoot()
    const sourceDir = join(root, 'source')
    await writeCollected(sourceDir)
    const releaseDir = join(root, 'apps', 'electron', 'release')
    await mkdir(releaseDir, { recursive: true })
    await writeFile(join(releaseDir, 'release-signing-audit-macos-x64.jsonl'), auditContent)
    await writeFile(join(releaseDir, 'release-signing-audit-macos-arm64.jsonl'), auditContent)
    const outcome = await runValidationCore(root, metadata, sourceDir, signingExec)
    expect(outcome.publishable).toBe(false)
    await rm(root, { recursive: true, force: true })
  })
})

describe('release source file set', () => {
  it('matches the RELEASE_ASSET_NAMES whitelist exactly and reports missing and unexpected names', () => {
    expect(RELEASE_ASSET_NAMES).toHaveLength(10)
    expect(() => assertReleaseSourceFileSet([...RELEASE_ASSET_NAMES])).not.toThrow()
    expect(() => assertReleaseSourceFileSet(RELEASE_ASSET_NAMES.slice(1))).toThrow(/missing=/)
    expect(() => assertReleaseSourceFileSet([...RELEASE_ASSET_NAMES, 'extra.bin'])).toThrow(/unexpected=\[extra\.bin\]/)
  })

  it('lists missing assemble inputs and points the error at build or import-assets', () => {
    // 全齐（以空目录为「全缺」基准反推全集）。
    expect(missingBundleInputs(missingBundleInputs([]))).toEqual([])
    const missing = missingBundleInputs(['Polo-AI-x64.zip', 'latest-mac.yml'])
    expect(missing).toContain('Polo-AI-x64.exe')
    expect(missing).toContain('latest-mac-arm64.yml')
    expect(missing).toHaveLength(7)
  })
})

describe('schema-3 contract shape', () => {
  it('pins the schema-3 contract fields the assembled release-contract.json must carry', () => {
    const digest = 'a'.repeat(64)
    const contract = parseReleaseContract({
      schemaVersion: RELEASE_CONTRACT_SCHEMA_VERSION,
      repository: 'z-h-ai/polo',
      tag: 'v0.119.0',
      version: '0.119.0',
      commitSha: 'a'.repeat(40),
      publishedAt: '2026-12-28T00:00:00.000Z',
      artifacts: {
        macosZip: { fileName: 'Polo-AI-x64.zip', sha256: digest },
        macosArm64Zip: { fileName: 'Polo-AI-arm64.zip', sha256: digest },
        macosX64Dmg: { fileName: 'Polo-AI-x64.dmg', sha256: digest },
        macosArm64Dmg: { fileName: 'Polo-AI-arm64.dmg', sha256: digest },
        linuxAppImage: { fileName: 'Polo-AI-x64.AppImage', sha256: digest },
        windowsExe: { fileName: 'Polo-AI-x64.exe', sha256: digest },
      },
      installApp: { fileName: 'install-app.sh', sha256: digest },
    })
    expect(contract.schemaVersion).toBe(3)
    expect(Object.keys(contract.artifacts).sort()).toEqual([
      'linuxAppImage', 'macosArm64Dmg', 'macosArm64Zip', 'macosX64Dmg', 'macosZip', 'windowsExe',
    ].sort())
    expect(contract.installApp.fileName).toBe('install-app.sh')
    const names = [...Object.values(contract.artifacts).map(artifact => artifact.fileName), contract.installApp.fileName]
    for (const name of names) expect((RELEASE_ASSET_NAMES as readonly string[]).includes(name)).toBe(true)
  })
})

describe('mode 乙 publish plan (exec-channel streaming upload)', () => {
  it('streams tar through updates-server-exec.sh instead of scp, and verifies integrity', () => {
    const plan = buildServerDirectPlan(planInput)
    const ids = plan.map(step => step.id)
    expect(ids).toEqual([
      'probe-capability', 'probe-disk-headroom', 'prepare-rollback', 'stage-upload', 'stage-verify',
      'publish-source', 'public-verify', 'confirm', 'assert-confirmed', 'cleanup-staging',
      'compensation-cancel', 'compensation-rollback-failed', 'compensation-assert-rollback-target',
    ])
    const upload = plan.find(step => step.id === 'stage-upload')!
    // P0-1：不再有 scp 与 lane 侧密钥文件；同通道 forced docker exec 通道接收
    // stdin tar 流并在远端解包到暂存目录。
    expect(upload.command).toContain(`tar -C ${shellQuote(planInput.sourceDir)} -cf - .`)
    expect(upload.command).toContain('| UPDATES_SSH_MAX_ATTEMPTS=1 bash scripts/updates-server-exec.sh')
    expect(upload.command).toContain(`mkdir -p /data/releases/electron/releases/.incoming-local-${planInput.version}`)
    expect(upload.command).toContain(`tar -x -C /data/releases/electron/releases/.incoming-local-${planInput.version}`)
    expect(upload.command).not.toContain('scp')
    expect(upload.command).not.toContain('POLO_RELEASE_LANE_SSH_KEYFILE')
    // 半截传输防线：远端逐文件 sha256 与本地对账。
    const verify = plan.find(step => step.id === 'stage-verify')!
    expect(verify.command).toContain('diff <(')
    expect(verify.command).toContain('shasum -a 256')
    expect(verify.command).toContain('sha256sum')
    expect(verify.command).toContain('updates-server-exec.sh')
    // confirm 后清理远端暂存目录（P2-2）。
    const cleanup = plan.find(step => step.id === 'cleanup-staging')!
    expect(cleanup.command).toContain(`rm -rf /data/releases/electron/releases/.incoming-local-${planInput.version}`)
  })

  it('keeps publisher sequence, retry metadata, gate, and compensation wiring intact', () => {
    const plan = buildServerDirectPlan(planInput)
    const publish = plan.find(step => step.id === 'publish-source')!
    expect(publish.command).toContain('/usr/local/bin/bun /app/publish-electron-release.ts publish')
    expect(publish.command).toContain('--releases-dir /data/releases')
    expect(publish.command).toContain(`.incoming-local-${planInput.version}`)
    expect(publish.command).toContain(`--commit ${planInput.commit}`)
    expect(publish.triggersCompensation).toBe(true)
    // P1-4：public-verify 6 次×10s（对齐 electron-release.yml:456-467）。
    const publicVerify = plan.find(step => step.id === 'public-verify')!
    expect(publicVerify.retry).toEqual({ attempts: 6, delayMs: 10_000 })
    expect(publicVerify.command).toContain('electron-release-bundle.ts verify')
    expect(publicVerify.triggersCompensation).toBe(true)
    // P2-3：磁盘余量闸挂在探针步上。
    expect(plan.find(step => step.id === 'probe-disk-headroom')!.gate).toBe('disk-headroom')
    // P2-1：补偿只在 publish 之后的步骤失败时触发（对齐 electron-release.yml:443,470,502）。
    expect(plan.filter(step => step.triggersCompensation).map(step => step.id))
      .toEqual(['publish-source', 'public-verify', 'confirm', 'assert-confirmed'])
    const compensation = plan.filter(step => step.compensation)
    expect(compensation.map(step => step.id)).toEqual([
      'compensation-cancel', 'compensation-rollback-failed', 'compensation-assert-rollback-target',
    ])
    expect(compensation[0]!.command).toContain('/app/polo-release-job cancel --version 0.119.0')
    expect(compensation[1]!.command).toContain('rollback-failed --releases-dir /data/releases')
    expect(compensation[2]!.command).toContain('assert-rollback-target --releases-dir /data/releases')
    // SSH 写操作全部经 updates-server-exec.sh 同通道（public-verify 是本地 bun）。
    for (const step of plan.filter(candidate => !candidate.compensation && candidate.command)) {
      const isLocal = step.id === 'public-verify'
      if (!isLocal) expect(step.command).toContain('bash scripts/updates-server-exec.sh')
    }
  })

  it('quotes external values in commands (P2-4)', () => {
    const plan = buildServerDirectPlan({ ...planInput, sourceDir: '/tmp/some dir with space' })
    expect(plan.find(step => step.id === 'stage-upload')!.command).toContain("tar -C '/tmp/some dir with space' -cf - .")
    expect(plan.find(step => step.id === 'stage-verify')!.command).toContain("cd '/tmp/some dir with space'")
  })
})

describe('mode 甲 publish plan (conditional create-draft)', () => {
  it('plans draft selection, assertion, ten-asset upload, identity snapshot, and a manual recovery dispatch', () => {
    const plan = buildGithubDraftPlan(planInput)
    const ids = plan.map(step => step.id)
    expect(ids).toEqual([
      'fetch-releases', 'select-draft', 'create-draft', 'assert-selected-draft', 'upload-assets',
      'fetch-selected-release', 'snapshot-identity', 'dispatch-recovery',
    ])
    const upload = plan.find(step => step.id === 'upload-assets')!
    expect(upload.command).toContain('gh release upload v0.119.0')
    expect(upload.command).toContain('--clobber')
    for (const asset of RELEASE_ASSET_NAMES) expect(upload.command).toContain(asset)
    const select = plan.find(step => step.id === 'select-draft')!
    expect(select.command).toContain('electron-release-draft-identity.ts select')
    // P2-8：上传前断言选中 release draft=true 且 tag/commit 一致。
    const assertStep = plan.find(step => step.id === 'assert-selected-draft')!
    expect(assertStep.command).toContain('jq -r .draft')
    expect(assertStep.command).toContain('= "true"')
    expect(assertStep.command).toContain('jq -r .tag_name')
    expect(assertStep.command).toContain(`= "${planInput.tag}"`)
    expect(assertStep.command).toContain('jq -r .target_commitish')
    const identity = plan.find(step => step.id === 'snapshot-identity')!
    expect(identity.command).toContain('electron-release-draft-identity.ts create')
    const dispatch = plan.find(step => step.id === 'dispatch-recovery')!
    expect(dispatch.manual).toBe(true)
    expect(dispatch.command).toContain('workflow run electron-release.yml')
    expect(dispatch.command).toContain(`recover_tag=${planInput.tag}`)
    expect(dispatch.command).toContain(`recover_commit=${planInput.commit}`)
    expect(buildPublishPlan('github-draft', planInput)).toEqual(plan)
    expect(buildPublishPlan('server-direct', planInput)).toEqual(buildServerDirectPlan(planInput))
  })

  it('adds a REST single-query fallback to select-draft when GITHUB_REPOSITORY is missing (P2-6)', () => {
    const fallback = buildGithubDraftPlan(planInput, { githubRepositoryKnown: false })
    const select = fallback.find(step => step.id === 'select-draft')!
    expect(select.command).toContain('/releases/tags/v0.119.0')
    expect(select.command).toContain('github-release-by-tag.json')
    expect(select.command).toContain('||')
    expect(select.note).toContain('GraphQL 回退不可用')
    const normal = buildGithubDraftPlan(planInput, { githubRepositoryKnown: true })
    expect(normal.find(step => step.id === 'select-draft')!.command).not.toContain('/releases/tags/')
  })

  it('steps after select-draft: skip create when found, create + reselect when not found (P1-1)', () => {
    const plan = buildGithubDraftPlan(planInput)
    const found = githubDraftStepsAfterSelect(plan, true).map(step => step.id)
    expect(found).toEqual(['assert-selected-draft', 'upload-assets', 'fetch-selected-release', 'snapshot-identity'])
    const notFound = githubDraftStepsAfterSelect(plan, false).map(step => step.id)
    expect(notFound).toEqual([
      'create-draft', 'fetch-releases', 'select-draft',
      'assert-selected-draft', 'upload-assets', 'fetch-selected-release', 'snapshot-identity',
    ])
    expect(isDraftNotFound({ exitCode: 0, stdout: '', stderr: '' })).toBe(false)
    expect(isDraftNotFound({ exitCode: 1, stdout: '', stderr: 'Expected exactly one Draft Release for v0.119.0 at a…; found 0' })).toBe(true)
    expect(isDraftNotFound({ exitCode: 1, stdout: '', stderr: 'HTTP 502' })).toBe(false)
  })
})

describe('publish executor (--execute, injected exec; no network, no real commands)', () => {
  const dfOk = '/dev/vda1 102400000 40755200 61644800 42% /data'

  it('mode 乙 runs probes → prepare → upload → verify → publish → verify → confirm → assert → cleanup in order', async () => {
    const root = await tempRoot()
    const { deps, calls, logs } = makeExecutor(call => {
      const c = stepCommand(call)
      if (c.includes('df -P')) return { ...ok, stdout: dfOk }
      return ok
    })
    await executePublishPlan(root, metadata, 'server-direct', buildServerDirectPlan(planInput), deps)
    const commands = calls.map(stepCommand)
    expect(commands[0]).toContain('capability')
    expect(commands[1]).toContain('df -P')
    expect(commands[2]).toContain('prepare --releases-dir')
    expect(commands[3]).toContain('tar -C')
    expect(commands[4]).toContain('diff <(')
    expect(commands[5]).toContain('/app/publish-electron-release.ts publish')
    expect(commands[6]).toContain('electron-release-bundle.ts verify')
    expect(commands[7]).toContain(' confirm ')
    expect(commands[8]).toContain('assert-confirmed')
    expect(commands[9]).toContain('rm -rf')
    expect(logs.join('\n')).toContain(`publish ${metadata.version} mode=server-direct`)
    await rm(root, { recursive: true, force: true })
  })

  it('keeps SSH key bytes out of every command and out of the persisted log (replaces the tautology test)', async () => {
    const root = await tempRoot()
    const keyMaterial = 'FAKE-OPENSSH-PRIVATE-KEY-lane-test-0123456789abcdef'
    const previousKey = process.env.UPDATES_SSH_KEY
    process.env.UPDATES_SSH_KEY = keyMaterial
    try {
      const { deps, calls, logs } = makeExecutor(call => {
        const c = stepCommand(call)
        if (c.includes('df -P')) return { ...ok, stdout: dfOk }
        if (c.includes('/app/publish-electron-release.ts publish')) return { ...fail, stderr: 'boom' }
        return ok
      })
      await expect(
        executePublishPlan(root, metadata, 'server-direct', buildServerDirectPlan(planInput), deps),
      ).rejects.toThrow('publish-source')
      for (const call of calls) {
        expect(commandOf(call)).not.toContain(keyMaterial)
        expect(commandOf(call)).not.toContain('UPDATES_SSH_KEY=')
      }
      const log = logs.join('\n')
      expect(log).not.toContain(keyMaterial)
      // 补偿确实跑过并留痕（P1-3）。
      expect(log).toContain('[补偿]')
      expect(log).toContain('polo-release-job cancel')
      expect(log).toContain('exit=1')
      await rm(root, { recursive: true, force: true })
    } finally {
      if (previousKey === undefined) delete process.env.UPDATES_SSH_KEY
      else process.env.UPDATES_SSH_KEY = previousKey
    }
  })

  it('P2-1: a failure before publish does not compensate, a failure after publish does (cancel first)', async () => {
    const root = await tempRoot()
    // 上传失败（prepare 之后、publish 之前）→ 不补偿。
    const uploadFail = makeExecutor(call => {
      const c = stepCommand(call)
      if (c.includes('df -P')) return { ...ok, stdout: dfOk }
      if (c.startsWith('tar -C')) return { ...fail, stderr: 'tar: truncated' }
      return ok
    })
    await expect(
      executePublishPlan(root, metadata, 'server-direct', buildServerDirectPlan(planInput), uploadFail.deps),
    ).rejects.toThrow('stage-upload')
    expect(uploadFail.calls.some(call => commandOf(call).includes('polo-release-job cancel'))).toBe(false)

    // confirm 失败 → 补偿，先 cancel。
    const confirmFail = makeExecutor(call => {
      const c = stepCommand(call)
      if (c.includes('df -P')) return { ...ok, stdout: dfOk }
      if (c.includes(' confirm ')) return { ...fail, stderr: 'confirm lost' }
      return ok
    })
    await expect(
      executePublishPlan(root, metadata, 'server-direct', buildServerDirectPlan(planInput), confirmFail.deps),
    ).rejects.toThrow('confirm')
    const compensationCommands = confirmFail.calls.map(stepCommand).filter(c => c.includes('polo-release-job') || c.includes('rollback') || c.includes('assert-rollback'))
    expect(compensationCommands[0]).toContain('polo-release-job cancel')
    expect(compensationCommands.some(c => c.includes('rollback-failed'))).toBe(true)
    expect(compensationCommands.some(c => c.includes('assert-rollback-target'))).toBe(true)
    // 补偿整轮成功 → 不重试，不 sleep。
    expect(confirmFail.sleeps).toEqual([])
    await rm(root, { recursive: true, force: true })
  })

  it('P2-1: compensation retries the whole cancel→rollback→assert sequence 3× with 5s gaps (P1-3 log)', async () => {
    const root = await tempRoot()
    const { deps, calls, logs, sleeps } = makeExecutor(call => {
      const c = stepCommand(call)
      if (c.includes('df -P')) return { ...ok, stdout: dfOk }
      if (c.includes(' confirm ')) return { ...fail, stderr: 'confirm lost' }
      if (c.includes('/app/publish-electron-release.ts rollback-failed')) return { ...fail, stderr: 'rollback stuck' }
      return ok
    })
    await expect(
      executePublishPlan(root, metadata, 'server-direct', buildServerDirectPlan(planInput), deps),
    ).rejects.toThrow('confirm')
    expect(calls.map(stepCommand).filter(c => c.includes('rollback-failed'))).toHaveLength(3)
    expect(sleeps).toEqual([5_000, 5_000])
    const log = logs.join('\n')
    // P1-3：补偿每轮每步的命令/退出码/输出都进日志缓冲并落盘。
    expect(log).toContain('[补偿] 第 1/3 轮')
    expect(log).toContain('[补偿] 第 3/3 轮')
    expect(log).toContain('rollback-failed')
    expect(log).toContain('exit=1')
    expect(log).toContain('rollback stuck')
    await rm(root, { recursive: true, force: true })
  })

  it('P1-4: public-verify retries 6×10s and succeeds on the last attempt without compensating', async () => {
    const root = await tempRoot()
    let verifyAttempts = 0
    const { deps, calls, sleeps } = makeExecutor(call => {
      const c = stepCommand(call)
      if (c.includes('df -P')) return { ...ok, stdout: dfOk }
      if (c.includes('electron-release-bundle.ts verify')) {
        verifyAttempts += 1
        return verifyAttempts < 6 ? { ...fail, stderr: 'upstream stale' } : ok
      }
      return ok
    })
    await executePublishPlan(root, metadata, 'server-direct', buildServerDirectPlan(planInput), deps)
    expect(verifyAttempts).toBe(6)
    expect(sleeps).toEqual([10_000, 10_000, 10_000, 10_000, 10_000])
    expect(calls.some(call => commandOf(call).includes('polo-release-job cancel'))).toBe(false)
    await rm(root, { recursive: true, force: true })
  })

  it('P2-3: a >=70% releases volume refuses before anything is uploaded', async () => {
    const root = await tempRoot()
    const saturated = makeExecutor(call => {
      const c = stepCommand(call)
      if (c.includes('df -P')) return { ...ok, stdout: '/dev/vda1 102400000 101990400 409600 99% /data' }
      return ok
    })
    await expect(
      executePublishPlan(root, metadata, 'server-direct', buildServerDirectPlan(planInput), saturated.deps),
    ).rejects.toThrow('磁盘余量闸')
    expect(saturated.calls.some(call => stepCommand(call).startsWith('tar -C'))).toBe(false)
    expect(saturated.calls.some(call => stepCommand(call).includes('.ts publish --source'))).toBe(false)

    // 69%：过闸继续（临界对齐 workflow 的 -ge 70 拒绝）。
    const tight = makeExecutor(call => {
      const c = stepCommand(call)
      if (c.includes('df -P')) return { ...ok, stdout: '/dev/vda1 102400000 70656000 31744000 69% /data' }
      return ok
    })
    await executePublishPlan(root, metadata, 'server-direct', buildServerDirectPlan(planInput), tight.deps)
    expect(tight.calls.some(call => stepCommand(call).startsWith('tar -C'))).toBe(true)
    await rm(root, { recursive: true, force: true })
  })

  it('P1-1: mode 甲 skips create-draft when select found the Draft, creates + reselects on found 0', async () => {
    const root = await tempRoot()
    const found = makeExecutor()
    await executePublishPlan(root, metadata, 'github-draft', buildGithubDraftPlan(planInput), found.deps)
    const foundCommands = found.calls.map(stepCommand)
    expect(foundCommands.some(c => c.includes('gh release create'))).toBe(false)
    expect(foundCommands.filter(c => c.includes('electron-release-draft-identity.ts select'))).toHaveLength(1)
    expect(foundCommands.filter(c => c.includes('gh api --paginate'))).toHaveLength(1)

    const notFound = makeExecutor(call => {
      const c = stepCommand(call)
      if (c.includes('electron-release-draft-identity.ts select') && !c.includes('by-tag')) {
        const attempt = notFound.calls.filter(other => stepCommand(other).includes('electron-release-draft-identity.ts select')).length
        if (attempt === 1) {
          return { exitCode: 1, stdout: '', stderr: `Expected exactly one Draft Release for ${metadata.tag}; found 0`, timedOut: false }
        }
      }
      return ok
    })
    await executePublishPlan(root, metadata, 'github-draft', buildGithubDraftPlan(planInput), notFound.deps)
    const notFoundCommands = notFound.calls.map(stepCommand)
    expect(notFoundCommands.filter(c => c.includes('gh release create'))).toHaveLength(1)
    expect(notFoundCommands.filter(c => c.includes('electron-release-draft-identity.ts select'))).toHaveLength(2)
    expect(notFoundCommands.filter(c => c.includes('gh api --paginate'))).toHaveLength(2)
    expect(notFoundCommands[2]).toContain('gh release create')
    await rm(root, { recursive: true, force: true })
  })

  it('mode 甲: a select-draft error other than found 0 aborts without creating a Draft', async () => {
    const root = await tempRoot()
    const { deps, calls } = makeExecutor(call => {
      const c = stepCommand(call)
      if (c.includes('electron-release-draft-identity.ts select')) return { ...fail, stderr: 'HTTP 502' }
      return ok
    })
    await expect(
      executePublishPlan(root, metadata, 'github-draft', buildGithubDraftPlan(planInput), deps),
    ).rejects.toThrow('select-draft')
    expect(calls.some(call => stepCommand(call).includes('gh release create'))).toBe(false)
    await rm(root, { recursive: true, force: true })
  })

  it('cleanup-staging failure after assert-confirmed is non-fatal', async () => {
    const root = await tempRoot()
    const { deps } = makeExecutor(call => {
      const c = stepCommand(call)
      if (c.includes('df -P')) return { ...ok, stdout: dfOk }
      if (c.includes('rm -rf')) return { ...fail, stderr: 'permission denied' }
      return ok
    })
    await expect(
      executePublishPlan(root, metadata, 'server-direct', buildServerDirectPlan(planInput), deps),
    ).resolves.toBeUndefined()
    await rm(root, { recursive: true, force: true })
  })
})

describe('disk headroom gate evaluation (P2-3)', () => {
  it('parses the df -P capacity column at the 70% workflow threshold', () => {
    expect(evaluateDiskHeadroom('/dev/vda1 102400000 70656000 31744000 69% /data')).toEqual({ ok: true, usedPct: 69 })
    expect(evaluateDiskHeadroom('/dev/vda1 102400000 71680000 30720000 70% /data').ok).toBe(false)
    expect(evaluateDiskHeadroom('Filesystem 1K-blocks Used Available Use% Mounted\n/dev/vda1 102400000 101990400 409600 99% /data').ok).toBe(false)
    expect(evaluateDiskHeadroom('')).toEqual({ ok: false, usedPct: null })
    expect(evaluateDiskHeadroom('df: garbage').ok).toBe(false)
  })
})

describe('import-assets (P1-6b)', () => {
  it('accepts only whitelisted win/linux assets with non-zero size', () => {
    const result = evaluateImportCandidates([
      { name: 'Polo-AI-x64.exe', sizeBytes: 100 },
      { name: 'Polo-AI-x64.AppImage', sizeBytes: 1 },
      { name: 'latest-linux.yml', sizeBytes: 512 },
      { name: 'Polo-AI-x64.exe', sizeBytes: 0 },
      { name: 'notes.txt', sizeBytes: 3 },
      { name: 'Polo-AI-arm64.dmg', sizeBytes: 9 },
    ])
    expect(result.accepted.map(entry => entry.name)).toEqual(['Polo-AI-x64.exe', 'Polo-AI-x64.AppImage', 'latest-linux.yml'])
    expect(result.problems.join('\n')).toContain('体积为 0')
    expect(result.problems.join('\n')).toContain('notes.txt')
    expect(result.problems.join('\n')).toContain('Polo-AI-arm64.dmg')
  })

  it('imports win/linux assets, records sha256+size in the manifest, and copies into collected/', async () => {
    const root = await tempRoot()
    const fromDir = join(root, 'external-build')
    await mkdir(fromDir, { recursive: true })
    const exeBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 1, 2, 3, 4])
    const ymlContent = 'version: 0.119.0\npath: Polo-AI-x64.AppImage\n'
    await writeFile(join(fromDir, 'Polo-AI-x64.exe'), exeBytes)
    await writeFile(join(fromDir, 'latest-linux.yml'), ymlContent)
    await writeFile(join(fromDir, '.DS_Store'), 'junk')
    const exit = await runImportAssets(root, [
      '--from', fromDir, '--version', metadata.version, '--commit', metadata.commit, '--repository', metadata.repository,
    ])
    expect(exit).toBe(0)
    const manifest = JSON.parse(
      await readFile(join(root, LANE_DIR, metadata.version, 'imported-assets.json'), 'utf8'),
    ) as { assets: Array<{ name: string, sha256: string, sizeBytes: number }> }
    expect(manifest.assets.map(asset => asset.name)).toEqual(['latest-linux.yml', 'Polo-AI-x64.exe'])
    const exeEntry = manifest.assets.find(asset => asset.name === 'Polo-AI-x64.exe')!
    const hasher = new Bun.CryptoHasher('sha256')
    hasher.update(exeBytes)
    expect(exeEntry.sha256).toBe(hasher.digest('hex'))
    expect(exeEntry.sizeBytes).toBe(exeBytes.byteLength)
    const collected = join(root, LANE_DIR, metadata.version, 'collected')
    expect([...new Uint8Array(await readFile(join(collected, 'Polo-AI-x64.exe')))]).toEqual([...exeBytes])
    expect(await readFile(join(collected, 'latest-linux.yml'), 'utf8')).toBe(ymlContent)
    await rm(root, { recursive: true, force: true })
  })

  it('refuses the import when any directory entry is outside the whitelist', async () => {
    const root = await tempRoot()
    const fromDir = join(root, 'external-build')
    await mkdir(fromDir, { recursive: true })
    await writeFile(join(fromDir, 'Polo-AI-x64.exe'), new Uint8Array([0x4d, 0x5a]))
    await writeFile(join(fromDir, 'stray.txt'), 'not allowed')
    await expect(runImportAssets(root, [
      '--from', fromDir, '--version', metadata.version, '--commit', metadata.commit, '--repository', metadata.repository,
    ])).rejects.toThrow('stray.txt')
    await rm(root, { recursive: true, force: true })
  })
})

describe('record shape', () => {
  it('carries version/commit/mode, per-item validation, win/linux 未真机验证 marker, and bookkeepingDebt', () => {
    const validation = evaluateValidation({
      packages: [{ name: 'Polo-AI-x64.exe', target: 'win', exists: true, sizeBytes: 1024, magic: 'mz', listable: true }],
      signingAudits: (['x64', 'arm64'] as const).map(arch => ({
        arch, exists: true, nonEmpty: true,
        labelsFound: ['"label":"DMG outer"', '"label":"DMG"', '"label":"ZIP"'],
      })),
      signingIdentityPresent: true,
    })
    const record = buildReleaseRecord({
      metadata,
      mode: 'server-direct',
      recordedAt: '2026-12-28T00:00:00.000Z',
      executed: true,
      checks: [check('mac-signing-identity', 'green'), check('notarization-credentials', 'yellow')],
      validation,
      extraDebts: ['自定义欠账'],
    })
    expect(record.schema).toBe('polo-local-release-lane-record/1')
    expect(record.version).toBe('0.119.0')
    expect(record.tag).toBe('v0.119.0')
    expect(record.commit).toBe('a'.repeat(40))
    expect(record.mode).toBe('server-direct')
    expect(record.executed).toBe(true)
    expect(record.checks).toEqual({ 'mac-signing-identity': 'green', 'notarization-credentials': 'yellow' })
    expect(record.validation.publishable).toBe(true)
    expect(record.winLinuxVerified).toBe(false)
    expect(record.winLinuxNote).toContain('未真机验证')
    expect(record.bookkeepingDebt).toContain('自定义欠账')
    expect(record.bookkeepingDebt.length).toBeGreaterThan(1)
    expect(record.crossBuiltTargets).toBeUndefined()
    expect(record.importedAssets).toBeUndefined()
    expect(record.notes).toBeUndefined()
  })

  it('carries cross-build annotations, imported assets, and build notes when provided (P1-6/P2-11)', () => {
    const validation = evaluateValidation({
      packages: [{ name: 'Polo-AI-x64.exe', target: 'win', exists: true, sizeBytes: 1024, magic: 'mz', listable: true }],
      signingAudits: (['x64', 'arm64'] as const).map(arch => ({
        arch, exists: true, nonEmpty: true,
        labelsFound: ['"label":"DMG outer"', '"label":"DMG"', '"label":"ZIP"'],
      })),
      signingIdentityPresent: true,
    })
    const record = buildReleaseRecord({
      metadata,
      mode: 'server-direct',
      recordedAt: '2026-12-28T00:00:00.000Z',
      executed: true,
      checks: [],
      validation,
      crossBuiltTargets: ['win', 'linux'],
      importedAssets: [{ name: 'Polo-AI-x64.exe', sha256: 'f'.repeat(64), sizeBytes: 12345 }],
      notes: ['交叉构建、未真机验证：win, linux', 'x64 mac 产物为本机交叉构建＋交叉签名，未在 Intel 真机验证（首次演练确认）'],
    })
    expect(record.crossBuiltTargets).toEqual(['win', 'linux'])
    expect(record.importedAssets).toEqual([{ name: 'Polo-AI-x64.exe', sha256: 'f'.repeat(64), sizeBytes: 12345 }])
    expect(record.notes?.join(';')).toContain('未在 Intel 真机验证')
    expect(record.notes?.join(';')).toContain('交叉构建、未真机验证')
  })

  it('computes mode-specific GitHub bookkeeping debts', () => {
    expect(buildBookkeepingDebt('github-draft').join(';')).toContain('workflow_dispatch')
    const debts = buildBookkeepingDebt('server-direct')
    expect(debts.join(';')).toContain('GitHub Release 尚未创建')
    expect(debts.join(';')).toContain('finalize')
  })
})

describe('publish execution guard', () => {
  it('refuses the default dry-run and only prints the plan', () => {
    const verdict = evaluatePublishGuard({ mode: 'server-direct', execute: false, checks: [], sourceReady: false })
    expect(verdict.allowed).toBe(false)
    expect(verdict.reasons[0]).toContain('dry-run')
  })

  it('refuses --execute when a mode-required check is not green, naming the check ID', () => {
    const refused = evaluatePublishGuard({
      mode: 'server-direct', execute: true,
      checks: [...greenBase.map(item => item.id === 'mac-signing-identity' ? check('mac-signing-identity', 'red') : item)],
      sourceReady: true,
    })
    expect(refused.allowed).toBe(false)
    expect(refused.reasons.join(';')).toContain('mac-signing-identity')
  })

  it('refuses --execute when the release source has not passed local validateSource', () => {
    const verdict = evaluatePublishGuard({ mode: 'server-direct', execute: true, checks: [...greenBase, check('gh-auth', 'green')], sourceReady: false })
    expect(verdict.allowed).toBe(false)
    expect(verdict.reasons.join(';')).toContain('validateSource')
  })

  it('allows --execute for mode 乙 without gh auth (GitHub fully unreachable) but requires it for mode 甲', () => {
    const noGh = [...greenBase, check('gh-auth', 'red')]
    expect(evaluatePublishGuard({ mode: 'server-direct', execute: true, checks: noGh, sourceReady: true }).allowed).toBe(true)
    expect(evaluatePublishGuard({ mode: 'github-draft', execute: true, checks: noGh, sourceReady: true }).allowed).toBe(false)
    const withGh = [...noGh.filter(item => item.id !== 'gh-auth'), check('gh-auth', 'green')]
    expect(evaluatePublishGuard({ mode: 'github-draft', execute: true, checks: withGh, sourceReady: true }).allowed).toBe(true)
    expect(requiredCheckIdsForMode('github-draft')).toContain('gh-auth')
    expect(requiredCheckIdsForMode('server-direct')).not.toContain('gh-auth')
    for (const mode of ['github-draft', 'server-direct'] as const) {
      expect(requiredCheckIdsForMode(mode)).toContain('mac-signing-identity')
      expect(requiredCheckIdsForMode(mode)).not.toContain('notarization-credentials')
    }
  })
})
