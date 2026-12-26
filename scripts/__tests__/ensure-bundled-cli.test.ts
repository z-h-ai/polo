import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  ensureBundledDwsCli,
  ensureBundledLarkCli,
  getBundledDwsCliPath,
  getBundledLarkCliPath,
  type Arch,
  type BuildConfig,
  type Platform,
} from '../build/common'

const roots: string[] = []
const platform = process.platform as Platform
const arch: Arch = process.arch === 'arm64' ? 'arm64' : 'x64'

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

/** Fake downloader standing in for the network downloadLarkCli/downloadDwsCli. */
function recordingDownloader(configs: BuildConfig[]): (config: BuildConfig) => Promise<void> {
  return async (config) => {
    configs.push(config)
  }
}

describe('bundled connector CLI bootstrap shared with packaging (POO-486)', () => {
  it('computes the exact bundled paths the DMG glob packages, per platform naming', () => {
    expect(getBundledLarkCliPath('darwin', 'arm64', '/root/apps/electron')).toBe(
      join('/root/apps/electron', 'resources', 'bin', 'darwin-arm64', 'lark-cli'),
    )
    expect(getBundledLarkCliPath('win32', 'x64', '/root/apps/electron')).toBe(
      join('/root/apps/electron', 'resources', 'bin', 'win32-x64', 'lark-cli.exe'),
    )
    expect(getBundledDwsCliPath('linux', 'arm64', '/root/apps/electron')).toBe(
      join('/root/apps/electron', 'resources', 'bin', 'linux-arm64', 'dws'),
    )
    expect(getBundledDwsCliPath('win32', 'x64', '/root/apps/electron')).toBe(
      join('/root/apps/electron', 'resources', 'bin', 'win32-x64', 'dws.exe'),
    )
  })

  it('skips an existing binary without invoking the downloader (idempotent)', async () => {
    for (const [label, ensure, binaryPath] of [
      [
        'lark-cli',
        ensureBundledLarkCli,
        (electronDir: string) => getBundledLarkCliPath(platform, arch, electronDir),
      ],
      [
        'dws',
        ensureBundledDwsCli,
        (electronDir: string) => getBundledDwsCliPath(platform, arch, electronDir),
      ],
    ] as const) {
      const electronDir = tempDir(`polo-ensure-${label}-skip-`)
      const cliPath = binaryPath(electronDir)
      mkdirSync(join(cliPath, '..'), { recursive: true })
      // NOT the pinned release bytes — the ensure contract is presence-only
      // (same semantics the dev chain always had; checksum pinning happens
      // inside the real download when it does run).
      writeFileSync(cliPath, 'not-the-pinned-binary')
      const configs: BuildConfig[] = []

      await ensure(platform, arch, electronDir, recordingDownloader(configs))

      expect(configs).toHaveLength(0)
      expect(readFileSync(cliPath, 'utf8')).toBe('not-the-pinned-binary')
    }
  })

  it('downloads with the exact pinned BuildConfig when the binary is missing', async () => {
    for (const [label, ensure] of [
      ['lark-cli', ensureBundledLarkCli],
      ['dws', ensureBundledDwsCli],
    ] as const) {
      // Mirror the real layout <tmpRoot>/apps/electron to pin the rootDir
      // derivation the shared helper performs for the BuildConfig.
      const tmpRoot = tempDir(`polo-ensure-${label}-download-`)
      const electronDir = join(tmpRoot, 'apps', 'electron')
      const configs: BuildConfig[] = []

      await ensure(platform, arch, electronDir, recordingDownloader(configs))

      expect(configs).toHaveLength(1)
      expect(configs[0].platform).toBe(platform)
      expect(configs[0].arch).toBe(arch)
      expect(configs[0].electronDir).toBe(electronDir)
      expect(configs[0].rootDir).toBe(resolve(electronDir, '..', '..'))
      expect(configs[0].upload).toBe(false)
      expect(configs[0].uploadLatest).toBe(false)
      expect(configs[0].uploadScript).toBe(false)
    }
  })

  it('fails loudly when the downloader reports a checksum verification failure', async () => {
    const failingDownloader = () => async (): Promise<never> => {
      throw new Error('lark-cli download failed checksum verification for darwin-arm64')
    }

    for (const [label, ensure, binaryPath] of [
      [
        'lark-cli',
        ensureBundledLarkCli,
        (electronDir: string) => getBundledLarkCliPath(platform, arch, electronDir),
      ],
      [
        'dws',
        ensureBundledDwsCli,
        (electronDir: string) => getBundledDwsCliPath(platform, arch, electronDir),
      ],
    ] as const) {
      const electronDir = tempDir(`polo-ensure-${label}-fail-`)

      await expect(ensure(platform, arch, electronDir, failingDownloader()))
        .rejects.toThrow('checksum verification')
      // Nothing is half-installed behind the failed download.
      expect(existsSync(binaryPath(electronDir))).toBe(false)
    }
  })
})
