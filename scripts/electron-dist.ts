#!/usr/bin/env bun

import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { dump, load } from 'js-yaml'
import {
  preparePlatformRuntime,
  stagePlatformRuntimeHelpers,
  type PreparePlatformRuntimeOptions,
} from './prepare-platform-runtime'
import {
  ensureBundledDwsCli,
  ensureBundledLarkCli,
  getBundledDwsCliPath,
  getBundledLarkCliPath,
  type Arch,
  type Platform,
} from './build/common'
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
  ensureConnectorRuntime: (options: ElectronDistOptions, env: Record<string, string>) => Promise<void>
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

/**
 * POO-486 hard packaging gate: the pinned lark-cli/dws binaries and the built
 * WhatsApp/WeChat worker bundles MUST exist for the target platform before
 * electron-builder runs. electron-builder silently skips absent sources in
 * `files`/extraResources, so a package produced without them ships unable to
 * connect (real devices observed CONNECT_CLI_MISSING for Feishu/DingTalk and
 * the WeChat worker dying with spawn exit 1). Failing the release loudly is
 * the only acceptable outcome; runElectronDist bootstraps all four before the
 * build, so a throw here means that bootstrap failed or its output was
 * removed.
 */
export function assertConnectorRuntimeArtifacts(options: ElectronDistOptions): void {
  const platformKey = `${options.platform}-${options.arch}`
  const required = [
    {
      name: 'bundled lark-cli (Feishu connector)',
      path: getBundledLarkCliPath(options.platform, options.arch, options.electronDir),
    },
    {
      name: 'bundled dws (DingTalk connector)',
      path: getBundledDwsCliPath(options.platform, options.arch, options.electronDir),
    },
    {
      name: 'WhatsApp worker bundle',
      path: resolve(options.rootDir, 'packages', 'messaging-whatsapp-worker', 'dist', 'worker.cjs'),
    },
    {
      name: 'WeChat worker bundle',
      path: resolve(options.rootDir, 'packages', 'messaging-wechat-worker', 'dist', 'worker.cjs'),
    },
  ]
  for (const { name, path } of required) {
    if (!existsSync(path)) {
      throw new Error(
        `Required packaged artifact is missing for ${platformKey}: ${name} at ${path} — `
        + `electron-builder skips absent sources, so the app would ship unable to connect `
        + `(POO-486: CONNECT_CLI_MISSING / worker spawn exit 1). Refusing to package; the `
        + `connector-runtime bootstrap must produce it before the electron-builder run.`,
      )
    }
  }
}

const defaultDependencies: ElectronDistDependencies = {
  // POO-486: the DMG must carry the pinned lark-cli/dws binaries AND the built
  // WhatsApp/WeChat worker bundles. All four previously existed only via
  // dev-chain side effects (scripts/electron-dev.ts) or stale worktree
  // artifacts, so release packaging silently shipped without them. Bootstrap
  // BEFORE electron:build (its electron:validate:cli chain re-asserts the
  // artifacts), and assertConnectorRuntimeArtifacts hard-gates again right
  // before electron-builder inside `package`.
  async ensureConnectorRuntime(options, env) {
    await ensureBundledLarkCli(options.platform, options.arch, options.electronDir)
    await ensureBundledDwsCli(options.platform, options.arch, options.electronDir)
    // Same worker builds the dev entry runs (build:wa-worker/build:wechat-worker).
    await runCommand(
      [process.execPath, 'run', 'scripts/build-wa-worker.ts'],
      options.rootDir,
      env,
    )
    await runCommand(
      [process.execPath, 'run', 'scripts/build-wechat-worker.ts'],
      options.rootDir,
      env,
    )
  },
  prepareRuntime: preparePlatformRuntime,
  async build(options, env) {
    await runCommand([process.execPath, 'run', 'electron:build'], options.rootDir, env)
  },
  stageHelpers: stagePlatformRuntimeHelpers,
  async package(options, env) {
    // POO-486: final gate immediately before electron-builder — never let a
    // broken bootstrap turn into a silently broken DMG.
    assertConnectorRuntimeArtifacts(options)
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
    // POO-589 backup release lane: cross-platform packaging stays fail-closed
    // unless explicitly opted in per invocation, so the default release path
    // (CI and every manual run) keeps its native-platform guarantee.
    const allowCrossPlatform = process.env.POLO_AI_ALLOW_CROSS_PLATFORM_PACKAGING === '1'
    if (!allowCrossPlatform) {
      throw new Error(
        `Electron release packaging must run on its native platform: `
        + `target=${options.platform}, host=${process.platform}. `
        + `Set POLO_AI_ALLOW_CROSS_PLATFORM_PACKAGING=1 to explicitly allow a backup-lane cross-build `
        + `(the target platform cannot be launch-verified on this host).`,
      )
    }
    console.warn(
      `[electron-dist] POLO_AI_ALLOW_CROSS_PLATFORM_PACKAGING=1: cross-build for target=${options.platform} `
      + `on host=${process.platform} — skip platform-native launch verification by design`,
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

  // POO-486: bootstrap the target platform's connector runtime (pinned
  // lark-cli/dws downloads + WhatsApp/WeChat worker builds) BEFORE the build
  // chain — electron:validate:cli inside it re-asserts their existence.
  await dependencies.ensureConnectorRuntime(options, env)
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
