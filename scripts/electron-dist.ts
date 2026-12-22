#!/usr/bin/env bun

import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { dump, load } from 'js-yaml'
import {
  preparePlatformRuntime,
  stagePlatformRuntimeHelpers,
  type PreparePlatformRuntimeOptions,
} from './prepare-platform-runtime'
import type { Arch, Platform } from './build/common'
import { finalizeMacUpdateManifest } from './finalize-electron-update-manifest'

export interface ElectronDistOptions {
  platform: Platform
  arch: Arch
  dev: boolean
  rootDir: string
  electronDir: string
}

// POO-485: electron-builder.yml carries the double-click auto-install DMG
// layout (new background, no Applications link). POLO_DMG_AUTO_INSTALL=0 must
// ship the original drag-to-install layout instead — the marker script skips
// on the same switch, so both halves of the fallback live on one flag.
//
// electron-builder's config merge (builder-util deepAssign) CONCATENATES
// arrays instead of replacing them, so `dmg.contents` cannot be restored via
// `--config.dmg.*` CLI overrides (the old icons would survive next to the
// restored ones). Instead, for such runs we write a patched full copy of
// electron-builder.yml next to the original (same directory, so every
// relative path inside it resolves exactly like the original) and point
// `--config` at it for this one invocation; the copy is removed afterwards.
const DRAG_FALLBACK_ENV = 'POLO_DMG_AUTO_INSTALL'

export const DRAG_FALLBACK_DMG_CONFIG = {
  // Byte-for-byte the dmg section of electron-builder.yml before POO-485.
  background: 'resources/dmg-background-drag.tiff',
  contents: [
    { x: 130, y: 200 },
    { x: 410, y: 200, type: 'link', path: '/Applications' },
  ],
} as const

export function usesDragFallbackDmgLayout(
  platform: Platform,
  env: Record<string, string | undefined>,
): boolean {
  return platform === 'darwin' && env[DRAG_FALLBACK_ENV] === '0'
}

/** Pure: returns a copy of `config` whose `dmg` section carries the
 * drag-to-install fallback layout; everything outside `dmg` is untouched and
 * the input is never mutated. */
export function applyDragFallbackDmgConfig(
  config: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...config,
    dmg: {
      ...(typeof config.dmg === 'object' && config.dmg !== null ? config.dmg : {}),
      ...DRAG_FALLBACK_DMG_CONFIG,
    },
  }
}

/** Writes the patched builder config for a drag-fallback run and returns its
 * absolute path; the caller must remove it once electron-builder exits. */
export async function writeDragFallbackBuilderConfig(electronDir: string): Promise<string> {
  const baseConfigPath = resolve(electronDir, 'electron-builder.yml')
  const config = applyDragFallbackDmgConfig(
    (await Bun.YAML.parse(await Bun.file(baseConfigPath).text())) as Record<string, unknown>,
  )
  const fallbackConfigPath = resolve(electronDir, `.electron-builder-drag-fallback-${process.pid}.yml`)
  // Serialize with the repo's js-yaml — the same library electron-builder uses
  // to read configs. Bun.YAML.stringify escapes U+00A9 (©) as the literal `\P`,
  // which js-yaml 4.1.1 parses back as U+2029: the packaged Info.plist would
  // carry `Copyright <U+2029> 2026 Polo AI` instead of
  // `copyright: Copyright © 2026 Polo AI` from electron-builder.yml.
  // Options match finalize-electron-update-manifest.ts (no folding, no anchors).
  const serialized = dump(config, { lineWidth: -1, noRefs: true })
  // Round-trip guard: what electron-builder will read back must deep-equal the
  // config assembled here — checked BEFORE writing, so a lossy serialization
  // fails the build instead of shipping a silently altered fallback layout.
  if (!isDeepStrictEqual(load(serialized), config)) {
    throw new Error(
      `Drag-fallback builder config for ${baseConfigPath} does not survive a `
      + `js-yaml round trip; refusing to write a config that would package a `
      + `different layout than the assembled one`,
    )
  }
  await Bun.write(fallbackConfigPath, serialized)
  console.log(
    `${DRAG_FALLBACK_ENV}=0: packaging the drag-to-install DMG layout via ${fallbackConfigPath}`,
  )
  return fallbackConfigPath
}

interface ElectronDistDependencies {
  prepareRuntime: (options: PreparePlatformRuntimeOptions) => Promise<void>
  build: (options: ElectronDistOptions, env: Record<string, string>) => Promise<void>
  stageHelpers: (
    options: Omit<PreparePlatformRuntimeOptions, 'bunSource' | 'uvSource'>,
  ) => void
  package: (options: ElectronDistOptions, env: Record<string, string>) => Promise<void>
  finalizeArtifacts: (options: ElectronDistOptions) => Promise<void>
}

function inheritedEnvironment(overrides: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries({ ...process.env, ...overrides })
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  )
}

async function runCommand(
  command: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<void> {
  const processHandle = Bun.spawn(command, {
    cwd,
    env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  const exitCode = await processHandle.exited
  if (exitCode !== 0) {
    throw new Error(`Command failed (${exitCode}): ${command.join(' ')}`)
  }
}

const defaultDependencies: ElectronDistDependencies = {
  prepareRuntime: preparePlatformRuntime,
  async build(options, env) {
    await runCommand([process.execPath, 'run', 'electron:build'], options.rootDir, env)
  },
  stageHelpers: stagePlatformRuntimeHelpers,
  async package(options, env) {
    const targetFlag = {
      darwin: '--mac',
      win32: '--win',
      linux: '--linux',
    }[options.platform]
    const dragFallbackConfigPath = usesDragFallbackDmgLayout(options.platform, env)
      ? await writeDragFallbackBuilderConfig(options.electronDir)
      : null
    try {
      await runCommand(
        [
          process.execPath,
          'x',
          'electron-builder',
          '--config',
          dragFallbackConfigPath ?? 'electron-builder.yml',
          targetFlag,
          `--${options.arch}`,
          ...(options.platform === 'darwin' && options.dev
            ? ['--config.mac.notarize=false']
            : []),
        ],
        options.electronDir,
        env,
      )
    } finally {
      if (dragFallbackConfigPath) {
        await rm(dragFallbackConfigPath, { force: true })
      }
    }
  },
  async finalizeArtifacts(options) {
    if (options.platform === 'darwin') {
      await finalizeMacUpdateManifest(resolve(options.electronDir, 'release'), options.arch)
      console.log(`Finalized latest-mac.yml for ${options.arch} from final ZIP and DMG bytes`)
    }
  },
}

export async function runElectronDist(
  options: ElectronDistOptions,
  dependencies: ElectronDistDependencies = defaultDependencies,
): Promise<void> {
  if (process.env.POLO_AI_CLI_ARTIFACT_OUTPUT_DIR) {
    throw new Error(
      'POLO_AI_CLI_ARTIFACT_OUTPUT_DIR is test-only and requires the direct artifact builder '
      + 'flag --allow-test-output-override; production electron:build/electron:dist fail closed.',
    )
  }
  if (options.platform !== process.platform) {
    throw new Error(
      `Electron release packaging must run on its native platform: `
      + `target=${options.platform}, host=${process.platform}`,
    )
  }

  const runtimeOptions = {
    platform: options.platform,
    arch: options.arch,
    rootDir: options.rootDir,
    electronDir: options.electronDir,
  }
  const env = inheritedEnvironment({
    POLO_AI_REQUIRE_BUNDLED_RUNTIME: '1',
    POLO_AI_TARGET_PLATFORM: options.platform,
    POLO_AI_TARGET_ARCH: options.arch,
    ...(options.dev ? { POLO_AI_DEV_RUNTIME: '1' } : {}),
  })

  await dependencies.prepareRuntime(runtimeOptions)
  await dependencies.build(options, env)
  dependencies.stageHelpers(runtimeOptions)
  await dependencies.package(options, env)
  await dependencies.finalizeArtifacts(options)
}

if (import.meta.main) {
  const rootDir = resolve(import.meta.dir, '..')
  const { values } = parseArgs({
    options: {
      platform: { type: 'string', default: process.platform },
      arch: {
        type: 'string',
        default: process.arch === 'arm64' ? 'arm64' : 'x64',
      },
      dev: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (!['darwin', 'win32', 'linux'].includes(values.platform!)) {
    throw new Error(`Unsupported Electron release platform: ${values.platform}`)
  }
  if (!['x64', 'arm64'].includes(values.arch!)) {
    throw new Error(`Unsupported Electron release architecture: ${values.arch}`)
  }

  const options: ElectronDistOptions = {
    platform: values.platform as Platform,
    arch: values.arch as Arch,
    dev: values.dev!,
    rootDir,
    electronDir: resolve(rootDir, 'apps', 'electron'),
  }
  console.log(`Preparing Electron release target ${options.platform}-${options.arch}`)
  await runElectronDist(options)
}
