import { describe, expect, it } from 'bun:test'
import { createRequire } from 'node:module'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  applyDragFallbackDmgConfig,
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

    await expect(runElectronDist({
      platform: foreignPlatform,
      arch: 'x64',
      dev: false,
      rootDir: '/fixture/root',
      electronDir: '/fixture/root/apps/electron',
    }, {
      prepareRuntime: async () => {
        prepared = true
      },
      build: async () => {},
      stageHelpers: () => {},
      package: async () => {},
      finalizeArtifacts: async () => {},
    })).rejects.toThrow('must run on its native platform')
    expect(prepared).toBe(false)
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
