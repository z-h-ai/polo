import { afterEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  preparePlatformRuntime,
  stageUvRuntime,
  stagePlatformRuntimeHelpers,
} from '../prepare-platform-runtime'
import {
  getUvRuntimeManifestPath,
  isPinnedUvRuntime,
  isPinnedUvVersionOutput,
  sha256File,
  validateUvRuntimeManifest,
  type Arch,
  type BuildConfig,
  type Platform,
} from '../build/common'

const roots: string[] = []

function writeUvFixture(path: string, platform: Platform, arch: Arch): void {
  const bytes = Buffer.alloc(256)
  if (platform === 'darwin') {
    bytes.writeUInt32LE(0xfeedfacf, 0)
    bytes.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4)
  } else if (platform === 'linux') {
    bytes[0] = 0x7f
    bytes.write('ELF', 1, 'ascii')
    bytes[5] = 1
    bytes.writeUInt16LE(arch === 'arm64' ? 183 : 62, 18)
  } else {
    bytes.write('MZ', 0, 'ascii')
    bytes.writeUInt32LE(0x80, 0x3c)
    bytes.write('PE\u0000\u0000', 0x80, 'binary')
    bytes.writeUInt16LE(arch === 'arm64' ? 0xaa64 : 0x8664, 0x84)
  }
  writeFileSync(path, bytes)
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('preparePlatformRuntime', () => {
  it('accepts only the pinned uv version with an optional official build suffix', () => {
    expect(isPinnedUvVersionOutput('uv 0.10.6')).toBe(true)
    expect(isPinnedUvVersionOutput('uv 0.10.6 (a91bcf268 2026-02-24)')).toBe(true)
    expect(isPinnedUvVersionOutput('uv 0.10.60 (a91bcf268 2026-02-24)')).toBe(false)
    expect(isPinnedUvVersionOutput('uv 0.10.6 malicious')).toBe(false)
    expect(isPinnedUvVersionOutput('uv 0.10.6 ()')).toBe(false)
  })

  it('materializes every ignored runtime dependency into a clean Electron tree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'polo clean runtime 根目录 '))
    roots.push(root)
    const electronDir = join(root, 'apps', 'electron clean')
    const modules = join(root, 'node_modules')
    const sdkScope = join(modules, '@anthropic-ai')
    const sdkCore = join(sdkScope, 'claude-agent-sdk')
    const sdkBinary = join(sdkScope, 'claude-agent-sdk-darwin-x64')
    const ripgrep = join(modules, '@vscode', 'ripgrep')
    const shared = join(root, 'packages', 'shared', 'src')
    const piServer = join(root, 'packages', 'pi-agent-server', 'src')
    const koffi = join(modules, 'koffi')
    const photonNode = join(modules, '@silvia-odwyer', 'photon-node')
    const bunFixture = join(root, 'fixture bun')
    const uvFixture = join(root, 'fixture uv')

    mkdirSync(sdkCore, { recursive: true })
    mkdirSync(sdkBinary, { recursive: true })
    mkdirSync(join(ripgrep, 'bin'), { recursive: true })
    mkdirSync(shared, { recursive: true })
    mkdirSync(piServer, { recursive: true })
    mkdirSync(join(koffi, 'lib'), { recursive: true })
    mkdirSync(photonNode, { recursive: true })
    mkdirSync(join(koffi, 'build', 'koffi', 'darwin_x64'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: { '@anthropic-ai/claude-agent-sdk': '0.2.113' },
    }))
    writeFileSync(join(sdkCore, 'sdk.mjs'), 'export {}\n')
    writeFileSync(join(sdkCore, 'package.json'), '{"name":"@anthropic-ai/claude-agent-sdk"}\n')
    writeFileSync(join(sdkBinary, 'package.json'), '{"name":"fixture-sdk-binary"}\n')
    writeFileSync(join(sdkBinary, 'claude'), '')
    truncateSync(join(sdkBinary, 'claude'), 50_000_001)
    writeFileSync(join(ripgrep, 'bin', 'rg'), '#!/bin/sh\n')
    writeFileSync(join(piServer, 'index.ts'), 'export const piFixture = true\n')
    writeFileSync(join(koffi, 'package.json'), '{"name":"koffi"}\n')
    writeFileSync(join(koffi, 'index.js'), 'module.exports = {}\n')
    writeFileSync(join(koffi, 'indirect.js'), 'module.exports = {}\n')
    writeFileSync(join(koffi, 'index.d.ts'), 'export {}\n')
    writeFileSync(join(koffi, 'build', 'koffi', 'darwin_x64', 'koffi.node'), 'fixture')
    // POO-399: the photon image-library wasm the helpers staging must carry
    // next to the pi bundle.
    writeFileSync(join(photonNode, 'photon_rs_bg.wasm'), 'photon wasm fixture bytes')
    for (const file of [
      'unified-network-interceptor.ts',
      'interceptor-common.ts',
      'feature-flags.ts',
      'interceptor-request-utils.ts',
    ]) {
      writeFileSync(join(shared, file), 'export {}\n')
    }
    writeFileSync(bunFixture, '#!/bin/sh\n')
    writeUvFixture(uvFixture, 'darwin', 'x64')

    expect(existsSync(join(electronDir, 'vendor'))).toBe(false)
    await preparePlatformRuntime({
      platform: 'darwin',
      arch: 'x64',
      rootDir: root,
      electronDir,
      bunSource: bunFixture,
      uvSource: uvFixture,
    })
    stagePlatformRuntimeHelpers({
      platform: 'darwin',
      arch: 'x64',
      rootDir: root,
      electronDir,
    })

    for (const path of [
      join(electronDir, 'vendor', 'bun', 'bun'),
      join(electronDir, 'resources', 'bin', 'darwin-x64', 'uv'),
      join(electronDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs'),
      join(electronDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk-binary', 'claude'),
      join(electronDir, 'node_modules', '@vscode', 'ripgrep', 'bin', 'rg'),
      join(electronDir, 'packages', 'shared', 'src', 'unified-network-interceptor.ts'),
      join(electronDir, 'resources', 'pi-agent-server', 'index.js'),
      // POO-399: the helpers staging copies the image-library wasm as well.
      join(electronDir, 'resources', 'pi-agent-server', 'photon_rs_bg.wasm'),
    ]) {
      expect(existsSync(path)).toBe(true)
    }
  })

  it('stages and architecture-checks uv for every supported target', async () => {
    const root = mkdtempSync(join(tmpdir(), 'polo uv runtime targets '))
    roots.push(root)
    const targets: Array<[Platform, Arch]> = [
      ['darwin', 'x64'],
      ['darwin', 'arm64'],
      ['linux', 'x64'],
      ['linux', 'arm64'],
      ['win32', 'x64'],
      ['win32', 'arm64'],
    ]

    for (const [platform, arch] of targets) {
      const electronDir = join(root, `${platform}-${arch}`)
      const fixture = join(root, `fixture-${platform}-${arch}`)
      writeUvFixture(fixture, platform, arch)
      const config: BuildConfig = {
        platform,
        arch,
        upload: false,
        uploadLatest: false,
        uploadScript: false,
        rootDir: root,
        electronDir,
      }
      const staged = await stageUvRuntime(config, fixture)
      expect(existsSync(staged)).toBe(true)
      expect(validateUvRuntimeManifest(config)).toMatchObject({
        schemaVersion: 1,
        platform,
        arch,
        source: 'fixture',
        binary: platform === 'win32' ? 'uv.exe' : 'uv',
      })
    }
  })

  it('rejects a same-architecture stale or polluted uv cache', () => {
    const root = mkdtempSync(join(tmpdir(), 'polo uv polluted cache '))
    roots.push(root)
    const cached = join(root, 'uv')
    writeUvFixture(cached, 'darwin', 'arm64')

    expect(isPinnedUvRuntime(cached, 'darwin', 'arm64')).toBe(false)
  })

  it('atomically replaces a polluted cache with the verified staged binary', async () => {
    const root = mkdtempSync(join(tmpdir(), 'polo uv atomic replacement '))
    roots.push(root)
    const electronDir = join(root, 'electron')
    const targetDir = join(electronDir, 'resources', 'bin', 'darwin-arm64')
    const cached = join(targetDir, 'uv')
    const verifiedSource = join(root, 'verified-uv')
    mkdirSync(targetDir, { recursive: true })
    writeUvFixture(cached, 'darwin', 'arm64')
    writeUvFixture(verifiedSource, 'darwin', 'arm64')
    const config: BuildConfig = {
      platform: 'darwin',
      arch: 'arm64',
      upload: false,
      uploadLatest: false,
      uploadScript: false,
      rootDir: root,
      electronDir,
    }

    await stageUvRuntime(config, verifiedSource)

    expect(sha256File(cached)).toBe(sha256File(verifiedSource))
    expect(validateUvRuntimeManifest(config)).toMatchObject({
      source: 'fixture',
      version: '0.10.6',
      platform: 'darwin',
      arch: 'arm64',
    })
  })

  it('rejects a runtime manifest after its staged uv is modified', async () => {
    const root = mkdtempSync(join(tmpdir(), 'polo uv manifest tamper '))
    roots.push(root)
    const electronDir = join(root, 'electron')
    const fixture = join(root, 'uv')
    writeUvFixture(fixture, 'linux', 'x64')
    const config: BuildConfig = {
      platform: 'linux',
      arch: 'x64',
      upload: false,
      uploadLatest: false,
      uploadScript: false,
      rootDir: root,
      electronDir,
    }
    const staged = await stageUvRuntime(config, fixture)
    expect(existsSync(getUvRuntimeManifestPath(config))).toBe(true)
    writeFileSync(staged, Buffer.concat([Buffer.from(readFileSync(staged)), Buffer.from('polluted')]))

    expect(() => validateUvRuntimeManifest(config)).toThrow(
      'uv runtime manifest validation failed',
    )
  })

  it('rejects a uv binary for the wrong architecture', async () => {
    const root = mkdtempSync(join(tmpdir(), 'polo uv wrong arch '))
    roots.push(root)
    const fixture = join(root, 'uv')
    writeUvFixture(fixture, 'linux', 'arm64')
    await expect(stageUvRuntime({
      platform: 'linux',
      arch: 'x64',
      upload: false,
      uploadLatest: false,
      uploadScript: false,
      rootDir: root,
      electronDir: join(root, 'electron'),
    }, fixture)).rejects.toThrow('architecture mismatch')
  })
})
