import { describe, expect, it } from 'bun:test'
import { createRequire } from 'node:module'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  applyDragFallbackDmgConfig,
  assertConnectorRuntimeArtifacts,
  runElectronDist,
  usesDragFallbackDmgLayout,
  writeDragFallbackBuilderConfig,
  type ElectronDistOptions,
} from '../electron-dist'
import type { Arch, Platform } from '../build/common'

const require = createRequire(import.meta.path)
// electron-builder itself loads configs with js-yaml; the fallback config
// written by writeDragFallbackBuilderConfig must survive that exact parser.
const jsYaml = require('js-yaml') as { load: (text: string) => Record<string, unknown> }

const DRAG_FALLBACK_CONTENTS = [
  { x: 130, y: 200 },
  { x: 410, y: 200, type: 'link', path: '/Applications' },
]

describe('target-aware Electron release entry', () => {
  it('keeps macOS notarization enabled except for explicit development smoke', () => {
    const source = readFileSync(join(import.meta.dir, '..', 'electron-dist.ts'), 'utf8')
    const builder = readFileSync(
      join(import.meta.dir, '..', '..', 'apps', 'electron', 'electron-builder.yml'),
      'utf8',
    )
    expect(builder).toContain('notarize: true')
    expect(source).toContain("'--config.mac.notarize=false'")
    expect(source).toContain("options.platform === 'darwin' && options.dev")
  })

  it('always prepares the complete target runtime and finalizes artifacts after packaging', async () => {
    const calls: string[] = []
    const options: ElectronDistOptions = {
      platform: process.platform as Platform,
      arch: (process.arch === 'arm64' ? 'arm64' : 'x64') as Arch,
      dev: false,
      rootDir: '/fixture/root',
      electronDir: '/fixture/root/apps/electron',
    }

    await runElectronDist(options, {
      ensureConnectorRuntime: async (runtime) => {
        calls.push(`connector-runtime:${runtime.platform}-${runtime.arch}`)
      },
      prepareRuntime: async (runtime) => {
        calls.push(`prepare:${runtime.platform}-${runtime.arch}`)
      },
      build: async (_dist, env) => {
        expect(env.POLO_AI_REQUIRE_BUNDLED_RUNTIME).toBe('1')
        expect(env.POLO_AI_TARGET_PLATFORM).toBe(options.platform)
        expect(env.POLO_AI_TARGET_ARCH).toBe(options.arch)
        expect(env.POLO_AI_DEV_RUNTIME).toBeUndefined()
        calls.push('build')
      },
      stageHelpers: () => {
        calls.push('helpers')
      },
      package: async () => {
        calls.push('package')
      },
      finalizeArtifacts: async () => {
        calls.push('finalize')
      },
    })

    expect(calls).toEqual([
      `connector-runtime:${options.platform}-${options.arch}`,
      `prepare:${options.platform}-${options.arch}`,
      'build',
      'helpers',
      'package',
      'finalize',
    ])
  })

  it('refuses a non-native release target before mutating runtime state', async () => {
    const foreignPlatform = process.platform === 'darwin' ? 'linux' : 'darwin'
    let prepared = false
    let connectorRuntimeEnsured = false

    await expect(runElectronDist({
      platform: foreignPlatform,
      arch: 'x64',
      dev: false,
      rootDir: '/fixture/root',
      electronDir: '/fixture/root/apps/electron',
    }, {
      ensureConnectorRuntime: async () => {
        connectorRuntimeEnsured = true
      },
      prepareRuntime: async () => {
        prepared = true
      },
      build: async () => {},
      stageHelpers: () => {},
      package: async () => {},
      finalizeArtifacts: async () => {},
    })).rejects.toThrow('must run on its native platform')
    expect(prepared).toBe(false)
    expect(connectorRuntimeEnsured).toBe(false)
  })
})

describe('drag-to-install DMG fallback layout (POO-485)', () => {
  it('activates only for darwin targets with the explicit =0 switch', () => {
    expect(usesDragFallbackDmgLayout('darwin', { POLO_DMG_AUTO_INSTALL: '0' })).toBe(true)
    expect(usesDragFallbackDmgLayout('darwin', {})).toBe(false)
    expect(usesDragFallbackDmgLayout('darwin', { POLO_DMG_AUTO_INSTALL: '1' })).toBe(false)
    expect(usesDragFallbackDmgLayout('win32', { POLO_DMG_AUTO_INSTALL: '0' })).toBe(false)
    expect(usesDragFallbackDmgLayout('linux', { POLO_DMG_AUTO_INSTALL: '0' })).toBe(false)
  })

  it('replaces the dmg section with the pre-POO-485 drag layout and leaves the rest untouched', () => {
    const config: Record<string, unknown> = {
      appId: 'com.poloai.app',
      mac: { notarize: true },
      dmg: {
        artifactName: 'Polo-AI-${arch}.dmg',
        background: 'resources/dmg-background.tiff',
        icon: 'resources/icon.icns',
        iconSize: 80,
        contents: [{ x: 270, y: 144 }],
        window: { width: 540, height: 380 },
      },
    }

    const fallback = applyDragFallbackDmgConfig(config)

    expect(fallback.dmg).toEqual({
      artifactName: 'Polo-AI-${arch}.dmg',
      icon: 'resources/icon.icns',
      iconSize: 80,
      window: { width: 540, height: 380 },
      // Exactly the old layout: contents is REPLACED, not merged on top of
      // the auto-install icon (electron-builder's own merge concatenates
      // arrays, which is why the override goes through a full config file).
      background: 'resources/dmg-background-drag.tiff',
      contents: DRAG_FALLBACK_CONTENTS,
    })
    expect(fallback.appId).toBe('com.poloai.app')
    expect(fallback.mac).toEqual({ notarize: true })
    // The input config is never mutated.
    expect(config.dmg).toMatchObject({ background: 'resources/dmg-background.tiff', contents: [{ x: 270, y: 144 }] })
  })

  it('writes a patched copy beside the original that js-yaml parses back to the drag layout', async () => {
    const electronDir = mkdtempSync(join(tmpdir(), 'polo-electron-dist-test-'))
    // Use the real repository config so the test proves Bun.YAML can parse
    // and re-serialize the actual electron-builder.yml for electron-builder.
    const baseConfigPath = join(electronDir, 'electron-builder.yml')
    copyFileSync(
      resolve(import.meta.dir, '..', '..', 'apps', 'electron', 'electron-builder.yml'),
      baseConfigPath,
    )
    try {
      const fallbackPath = await writeDragFallbackBuilderConfig(electronDir)
      expect(fallbackPath.startsWith(electronDir)).toBe(true)

      // Full deep equality through electron-builder's own parser: every key —
      // dmg.contents/background AND everything outside the dmg section — must
      // survive the serialize->parse round trip exactly as assembled by
      // applyDragFallbackDmgConfig over what the function itself parsed.
      const expectedConfig = applyDragFallbackDmgConfig(
        Bun.YAML.parse(readFileSync(baseConfigPath, 'utf8')) as Record<string, unknown>,
      )
      const parsed = jsYaml.load(readFileSync(fallbackPath, 'utf8'))
      // P1 regression anchor: Bun.YAML.stringify corrupted `©` (U+00A9) into a
      // literal `\P`, which js-yaml 4.1.1 reads back as U+2029 — that value
      // would land verbatim in the packaged Info.plist copyright string.
      expect(parsed.copyright).toBe('Copyright © 2026 Polo AI')
      expect(isDeepStrictEqual(parsed, expectedConfig)).toBe(true)
    } finally {
      rmSync(electronDir, { recursive: true, force: true })
    }
  })
})

describe('connector runtime packaging gate (POO-486)', () => {
  const platform = process.platform as Platform
  const arch: Arch = process.arch === 'arm64' ? 'arm64' : 'x64'

  function writeBundledClis(
    electronDir: string,
    platformKey: string,
    binaryNames: string[],
  ): void {
    const binDir = join(electronDir, 'resources', 'bin', platformKey)
    mkdirSync(binDir, { recursive: true })
    for (const binaryName of binaryNames) writeFileSync(join(binDir, binaryName), '#!/bin/sh\n')
  }

  function writeWorkerBundles(
    rootDir: string,
    workers: Array<'messaging-whatsapp-worker' | 'messaging-wechat-worker'>,
  ): void {
    for (const worker of workers) {
      const distDir = join(rootDir, 'packages', worker, 'dist')
      mkdirSync(distDir, { recursive: true })
      writeFileSync(join(distDir, 'worker.cjs'), 'module.exports = {};\n')
    }
  }

  function gateOptions(overrides: Partial<ElectronDistOptions> = {}): ElectronDistOptions {
    return {
      platform,
      arch,
      dev: false,
      rootDir: '/fixture/root',
      electronDir: '/fixture/root/apps/electron',
      ...overrides,
    }
  }

  function writeAllGateArtifacts(rootDir: string, electronDir: string): void {
    writeBundledClis(electronDir, `${platform}-${arch}`, [
      platform === 'win32' ? 'lark-cli.exe' : 'lark-cli',
      platform === 'win32' ? 'dws.exe' : 'dws',
    ])
    writeWorkerBundles(rootDir, ['messaging-whatsapp-worker', 'messaging-wechat-worker'])
  }

  it('passes when the pinned connector CLIs and both worker bundles exist', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'polo-gate-pass-'))
    const electronDir = join(rootDir, 'apps', 'electron')
    try {
      writeAllGateArtifacts(rootDir, electronDir)
      expect(() => assertConnectorRuntimeArtifacts(gateOptions({ rootDir, electronDir }))).not.toThrow()
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  it('throws naming the missing artifact instead of silently packaging a broken app', () => {
    const cases: Array<{
      skip: 'lark' | 'dws' | 'waWorker' | 'wechatWorker'
      expected: string
    }> = [
      { skip: 'lark', expected: platform === 'win32' ? 'lark-cli.exe' : 'bundled lark-cli' },
      { skip: 'dws', expected: platform === 'win32' ? 'dws.exe' : 'bundled dws' },
      { skip: 'waWorker', expected: 'WhatsApp worker bundle' },
      { skip: 'wechatWorker', expected: 'WeChat worker bundle' },
    ]
    for (const { skip, expected } of cases) {
      const rootDir = mkdtempSync(join(tmpdir(), `polo-gate-missing-${skip}-`))
      const electronDir = join(rootDir, 'apps', 'electron')
      try {
        if (skip !== 'lark') {
          writeBundledClis(electronDir, `${platform}-${arch}`, [platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'])
        }
        if (skip !== 'dws') {
          writeBundledClis(electronDir, `${platform}-${arch}`, [platform === 'win32' ? 'dws.exe' : 'dws'])
        }
        if (skip !== 'waWorker') {
          writeWorkerBundles(rootDir, ['messaging-whatsapp-worker'])
        }
        if (skip !== 'wechatWorker') {
          writeWorkerBundles(rootDir, ['messaging-wechat-worker'])
        }
        expect(() => assertConnectorRuntimeArtifacts(gateOptions({ rootDir, electronDir })))
          .toThrow(expected)
        expect(() => assertConnectorRuntimeArtifacts(gateOptions({ rootDir, electronDir })))
          .toThrow('Refusing to package')
      } finally {
        rmSync(rootDir, { recursive: true, force: true })
      }
    }
  })

  it('resolves the windows .exe binary names for the gated paths', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'polo-gate-win32-'))
    const electronDir = join(rootDir, 'apps', 'electron')
    try {
      writeWorkerBundles(rootDir, ['messaging-whatsapp-worker', 'messaging-wechat-worker'])
      writeBundledClis(electronDir, 'win32-x64', ['dws.exe'])
      const options = gateOptions({ rootDir, electronDir, platform: 'win32', arch: 'x64' })
      expect(() => assertConnectorRuntimeArtifacts(options)).toThrow('lark-cli.exe')
      writeBundledClis(electronDir, 'win32-x64', ['lark-cli.exe'])
      expect(() => assertConnectorRuntimeArtifacts(options)).not.toThrow()
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  it('keeps the bootstrap ahead of the build and the gate inside packaging before electron-builder', () => {
    const source = readFileSync(join(import.meta.dir, '..', 'electron-dist.ts'), 'utf8')
    const ensureCall = source.indexOf('await dependencies.ensureConnectorRuntime(options, env)')
    const prepareCall = source.indexOf('await dependencies.prepareRuntime(runtimeOptions)')
    expect(ensureCall).toBeGreaterThan(-1)
    expect(ensureCall).toBeLessThan(prepareCall)

    const packageStart = source.indexOf('async package(options, env)')
    const gateCall = source.indexOf('assertConnectorRuntimeArtifacts(options)', packageStart)
    const builderCall = source.indexOf("'electron-builder'", packageStart)
    expect(gateCall).toBeGreaterThan(-1)
    expect(gateCall).toBeLessThan(builderCall)

    // The default bootstrap mirrors the dev chain: pinned CLI downloads plus
    // both worker builds the dev entry runs.
    const ensureStart = source.indexOf('async ensureConnectorRuntime(options, env)')
    const ensureBody = source.slice(ensureStart, source.indexOf('prepareRuntime: preparePlatformRuntime'))
    expect(ensureBody).toContain('ensureBundledLarkCli(options.platform, options.arch, options.electronDir)')
    expect(ensureBody).toContain('ensureBundledDwsCli(options.platform, options.arch, options.electronDir)')
    expect(ensureBody).toContain("'run', 'scripts/build-wa-worker.ts'")
    expect(ensureBody).toContain("'run', 'scripts/build-wechat-worker.ts'")
  })
})
