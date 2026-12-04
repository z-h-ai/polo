import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { validateWindowsMainNativePayload } = require('../../apps/electron/scripts/packaged-cli-layout.cjs')

describe('Windows App main native dependencies', () => {
  it('rejects missing sharp or libvips payloads before shipping a container whose image features cannot load', () => {
    const resources = mkdtempSync(join(tmpdir(), 'polo-windows-native-'))
    const img = join(resources, 'app', 'node_modules', '@img')
    try {
      expect(() => validateWindowsMainNativePayload(resources)).toThrow('native dependency is missing')
      for (const file of [
        'sharp-win32-x64/package.json',
        'sharp-win32-x64/lib/sharp-win32-x64.node',
        'sharp-win32-x64/lib/libvips-42.dll',
      ]) {
        mkdirSync(dirname(join(img, file)), { recursive: true })
        writeFileSync(join(img, file), '')
      }
      expect(() => validateWindowsMainNativePayload(resources)).toThrow('libvips library is missing')
      writeFileSync(join(img, 'sharp-win32-x64/lib/libvips-cpp-8.17.3.dll'), '')
      expect(() => validateWindowsMainNativePayload(resources)).not.toThrow()
    } finally {
      rmSync(resources, { recursive: true, force: true })
    }
  })

  it('stages the win32 native package and gates the final App layout', () => {
    const root = join(import.meta.dir, '..', '..')
    const builder = readFileSync(join(root, 'apps/electron/electron-builder.yml'), 'utf8')
    expect(builder).toContain('from: ../../node_modules/@img/sharp-win32-x64')
    expect(builder).toContain('to: app/node_modules/@img/sharp-win32-x64')
    const hook = readFileSync(join(root, 'apps/electron/scripts/afterPack.cjs'), 'utf8')
    expect(hook).toContain('if (isWindows) validateWindowsMainNativePayload(resourcesDir)')
  })
})
