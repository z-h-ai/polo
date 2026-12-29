import { describe, expect, it } from 'bun:test'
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
  detectMagic,
  evaluateBunAvailability,
  evaluateDiskSpace,
  evaluateGhAuth,
  evaluateNodeModules,
  evaluateNotarizationCredentials,
  evaluatePackageCheck,
  evaluatePublishGuard,
  evaluatePublisherCapability,
  evaluateSelfCheck,
  evaluateSigningAudits,
  evaluateSigningIdentity,
  evaluateValidation,
  MIN_FREE_DISK_BYTES,
  parseDeveloperIdentities,
  parseRepositoryFromRemote,
  requiredCheckIdsForMode,
  resolveMacValidationMode,
  type CheckItem,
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

const planInput = {
  version: '0.119.0',
  tag: 'v0.119.0',
  commit: 'a'.repeat(40),
  repository: 'z-h-ai/polo',
  sourceDir: '.pipeline/local-release-lane/0.119.0/release',
  ssh: { host: 'updates.example.invalid', user: 'ubuntu', port: 22 },
}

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

  it('requires the exact publisher capability probe lines and reports unreachable servers as red', () => {
    const ok = evaluatePublisherCapability({
      executed: true, exitCode: 0,
      output: 'POLO_RELEASE_PUBLISHER_SCHEMA=3\nPOLO_RELEASE_PUBLISHER_ASSETS=10\n',
      missingSshEnv: false,
    })
    expect(ok.status).toBe('green')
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

describe('release metadata guards', () => {
  it('accepts strict metadata and rejects tag/version mismatch, bad commit, and bad repository', () => {
    const metadata = { version: '0.119.0', tag: 'v0.119.0', commit: 'a'.repeat(40), repository: 'z-h-ai/polo' }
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

describe('package and signing-audit validation', () => {
  it('detects zip/exe/AppImage magic from file headers', () => {
    expect(detectMagic(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]))).toBe('zip')
    expect(detectMagic(new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0, 0, 0, 0]))).toBe('mz')
    expect(detectMagic(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]))).toBe('elf')
    expect(detectMagic(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toBe('unknown')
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
    const unlisted = evaluatePackageCheck({
      name: 'Polo-AI-x64.dmg', target: 'mac', exists: true, sizeBytes: 5, magic: 'unknown', listable: null,
    })
    expect(unlisted.status).toBe('green')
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

describe('release source file set', () => {
  it('matches the RELEASE_ASSET_NAMES whitelist exactly and reports missing and unexpected names', () => {
    expect(RELEASE_ASSET_NAMES).toHaveLength(10)
    expect(() => assertReleaseSourceFileSet([...RELEASE_ASSET_NAMES])).not.toThrow()
    expect(() => assertReleaseSourceFileSet(RELEASE_ASSET_NAMES.slice(1))).toThrow(/missing=/)
    expect(() => assertReleaseSourceFileSet([...RELEASE_ASSET_NAMES, 'extra.bin'])).toThrow(/unexpected=\[extra\.bin\]/)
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

describe('publish plans', () => {
  it('mode 乙 plans prepare → scp staging → publish → public verify → confirm, with rollback-failed compensation', () => {
    const plan = buildServerDirectPlan(planInput)
    const ids = plan.map(step => step.id)
    expect(ids).toEqual([
      'probe-capability', 'probe-disk-headroom', 'prepare-rollback', 'stage-mkdir', 'stage-upload',
      'publish-source', 'public-verify', 'confirm', 'assert-confirmed',
      'rollback-failed', 'assert-rollback-target',
    ])
    const publish = plan.find(step => step.id === 'publish-source')!
    expect(publish.command).toContain('/usr/local/bin/bun /app/publish-electron-release.ts publish')
    expect(publish.command).toContain('--releases-dir /data/releases')
    expect(publish.command).toContain(`.incoming-local-${planInput.version}`)
    expect(publish.command).toContain(`--commit ${planInput.commit}`)
    expect(plan.find(step => step.id === 'stage-upload')!.command).toContain('scp -i "$POLO_RELEASE_LANE_SSH_KEYFILE"')
    expect(plan.find(step => step.id === 'stage-upload')!.command).toContain(`${planInput.ssh.user}@${planInput.ssh.host}`)
    expect(plan.find(step => step.id === 'public-verify')!.command).toContain('electron-release-bundle.ts verify')
    expect(plan.find(step => step.id === 'confirm')!.command).toContain(' confirm ')
    const compensation = plan.filter(step => step.compensation)
    expect(compensation.map(step => step.id)).toEqual(['rollback-failed', 'assert-rollback-target'])
    // SSH 写操作全部经 updates-server-exec.sh 同通道（读 UPDATES_SSH_*，不落命令串）。
    for (const step of plan.filter(candidate => !candidate.compensation && candidate.command)) {
      const isScpOrLocal = step.id === 'stage-upload' || step.id === 'public-verify'
      if (!isScpOrLocal) expect(step.command).toContain('bash scripts/updates-server-exec.sh')
    }
  })

  it('mode 甲 plans draft selection, ten-asset upload, identity snapshot, and a manual recovery dispatch', () => {
    const plan = buildGithubDraftPlan(planInput)
    const upload = plan.find(step => step.id === 'upload-assets')!
    expect(upload.command).toContain('gh release upload v0.119.0')
    expect(upload.command).toContain('--clobber')
    for (const asset of RELEASE_ASSET_NAMES) expect(upload.command).toContain(asset)
    const select = plan.find(step => step.id === 'select-draft')!
    expect(select.command).toContain('electron-release-draft-identity.ts select')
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

  it('never embeds the SSH key material in plan commands', () => {
    for (const mode of ['github-draft', 'server-direct'] as const) {
      for (const step of buildPublishPlan(mode, planInput)) {
        if (step.command) {
          expect(step.command).not.toContain('UPDATES_SSH_KEY=')
          expect(step.command).not.toMatch(/BEGIN OPENSSH PRIVATE KEY/)
        }
      }
    }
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
      metadata: { version: '0.119.0', tag: 'v0.119.0', commit: 'a'.repeat(40), repository: 'z-h-ai/polo' },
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
  })

  it('computes mode-specific GitHub bookkeeping debts', () => {
    expect(buildBookkeepingDebt('github-draft').join(';')).toContain('workflow_dispatch')
    const debts = buildBookkeepingDebt('server-direct')
    expect(debts.join(';')).toContain('GitHub Release 尚未创建')
    expect(debts.join(';')).toContain('finalize')
  })
})
