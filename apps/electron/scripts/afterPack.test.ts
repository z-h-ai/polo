import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.path)
const { packMainNativePackages } = require('./afterPack.cjs') as {
  packMainNativePackages: (context: {
    electronPlatformName: string
    arch: string | number
    appOutDir: string
    packager: { projectDir: string }
  }) => void
}

type FakeContext = {
  electronPlatformName: string
  arch: string | number
  appOutDir: string
  packager: { projectDir: string }
}

// Plant a fake @img package inside a monorepo-shaped fixture root:
// <root>/apps/electron is the projectDir, <root>/node_modules/@img/<pkg> is the
// source bun install would have provided on a native runner.
function makeFixture(planted: Array<{ pkg: string, files: string[] }>): { root: string, context: FakeContext } {
  const root = mkdtempSync(join(tmpdir(), 'polo-afterpack-'))
  const projectDir = join(root, 'apps', 'electron')
  const appOutDir = join(root, 'release', 'target')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(appOutDir, { recursive: true })
  for (const { pkg, files } of planted) {
    for (const file of files) {
      const target = join(root, 'node_modules', '@img', pkg, ...file.split('/'))
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, 'native-bytes')
    }
  }
  return {
    root,
    context: {
      electronPlatformName: '',
      arch: 'x64',
      appOutDir,
      packager: { projectDir },
    },
  }
}

describe('afterPack sharp native packaging (POO-130/POO-280)', () => {
  it('copies the win32 sharp addon into the unpacked resources/app tree', () => {
    const { root, context } = makeFixture([
      { pkg: 'sharp-win32-x64', files: ['package.json', 'lib/sharp-win32-x64.node', 'lib/libvips-42.dll'] },
    ])
    try {
      context.electronPlatformName = 'win32'
      expect(() => packMainNativePackages(context)).not.toThrow()
      const dest = join(context.appOutDir, 'resources', 'app', 'node_modules', '@img', 'sharp-win32-x64')
      expect(existsSync(join(dest, 'lib', 'sharp-win32-x64.node'))).toBe(true)
      expect(existsSync(join(dest, 'lib', 'libvips-42.dll'))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fails the win32 build loudly when the native addon was never installed', () => {
    const { root, context } = makeFixture([])
    try {
      context.electronPlatformName = 'win32'
      expect(() => packMainNativePackages(context))
        .toThrow('@img/sharp-win32-x64 is not installed')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps the mac skip-when-absent semantics and copies both darwin packages when present', () => {
    const absent = makeFixture([])
    try {
      absent.context.electronPlatformName = 'darwin'
      // electron-builder's Arch enum: Arch.arm64 === 3
      absent.context.arch = 3
      expect(() => packMainNativePackages(absent.context)).not.toThrow()
    } finally {
      rmSync(absent.root, { recursive: true, force: true })
    }

    const present = makeFixture([
      { pkg: 'sharp-darwin-arm64', files: ['package.json', 'lib/sharp-darwin-arm64.node'] },
      { pkg: 'sharp-libvips-darwin-arm64', files: ['package.json', 'lib/index.js'] },
    ])
    try {
      present.context.electronPlatformName = 'darwin'
      // electron-builder's Arch enum: Arch.arm64 === 3
      present.context.arch = 3
      expect(() => packMainNativePackages(present.context)).not.toThrow()
      const dest = join(
        present.context.appOutDir,
        'Polo AI.app',
        'Contents',
        'Resources',
        'app',
        'node_modules',
        '@img',
      )
      expect(existsSync(join(dest, 'sharp-darwin-arm64', 'lib', 'sharp-darwin-arm64.node'))).toBe(true)
      expect(existsSync(join(dest, 'sharp-libvips-darwin-arm64', 'lib', 'index.js'))).toBe(true)
    } finally {
      rmSync(present.root, { recursive: true, force: true })
    }
  })

  it('copies the linux sharp packages into resources/app', () => {
    const { root, context } = makeFixture([
      { pkg: 'sharp-linux-x64', files: ['package.json', 'lib/sharp-linux-x64.node'] },
      { pkg: 'sharp-libvips-linux-x64', files: ['package.json', 'lib/index.js'] },
    ])
    try {
      context.electronPlatformName = 'linux'
      expect(() => packMainNativePackages(context)).not.toThrow()
      const dest = join(context.appOutDir, 'resources', 'app', 'node_modules', '@img')
      expect(existsSync(join(dest, 'sharp-linux-x64', 'lib', 'sharp-linux-x64.node'))).toBe(true)
      expect(existsSync(join(dest, 'sharp-libvips-linux-x64', 'lib', 'index.js'))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
