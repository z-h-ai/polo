import { describe, expect, it } from 'bun:test'
import { createRequire } from 'node:module'
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.path)
const marker = require('./dmg-auto-install-marker.cjs') as {
  writeDmgAutoInstallMarker: (
    dmgPath: string,
    options?: {
      env?: NodeJS.ProcessEnv
      run?: (command: string, args: string[]) => HdiutilResult
    },
  ) => boolean
  MARKER_FILE_NAME: string
  MARKER_CONTENT: string
}

type HdiutilResult = { status: number; stderr?: string; stdout?: string }

/**
 * Simulates hdiutil: convert materializes the -o target, attach records the
 * mountpoint (read-only attach receives the union of files written to earlier
 * read-write mounts, standing in for the volume content), detach unmounts.
 */
function createFakeHdiutil(options: {
  failFirstConvert?: boolean
  simulateMountedContent?: boolean
  failCleanDetach?: boolean
  failForceDetach?: boolean
} = {}) {
  const {
    failFirstConvert = false,
    simulateMountedContent = true,
    failCleanDetach = false,
    failForceDetach = false,
  } = options
  const calls: string[] = []
  const mounted: string[] = []
  let convertCount = 0
  const run = (command: string, args: string[]): HdiutilResult => {
    calls.push([command, ...args].join(' '))
    if (command === 'sleep') return { status: 0 }
    if (command !== 'hdiutil') return { status: 1, stderr: 'unexpected command' }
    if (args[0] === 'convert') {
      convertCount += 1
      if (failFirstConvert && convertCount === 1) return { status: 1, stderr: 'hdiutil: convert failed' }
      writeFileSync(args[args.indexOf('-o') + 1]!, 'simulated image')
      return { status: 0 }
    }
    if (args[0] === 'attach') {
      const mountpoint = args[args.indexOf('-mountpoint') + 1]!
      if (args.includes('-readonly')) {
        if (simulateMountedContent) {
          for (const dir of mounted) {
            for (const entry of readdirSync(dir)) copyFileSync(join(dir, entry), join(mountpoint, entry))
          }
        }
      } else {
        mounted.push(mountpoint)
      }
      return {
        status: 0,
        stdout: '<plist><dict><key>system-entities</key><array><dict>'
          + '<key>dev-entry</key><string>/dev/disk4s1</string>'
          + '</dict></array></dict></plist>',
      }
    }
    if (args[0] === 'detach') {
      // Unmounting does not erase the volume content; keep the snapshot so a
      // later read-only attach can still see files written earlier.
      if (args.includes('-force')) {
        return failForceDetach ? { status: 1, stderr: 'hdiutil: detach failed' } : { status: 0 }
      }
      return failCleanDetach ? { status: 1, stderr: 'hdiutil: detach failed - resource busy' } : { status: 0 }
    }
    return { status: 0 }
  }
  return { calls, run }
}

function createFixtureDmg(): string {
  const dir = mkdtempSync(join(tmpdir(), 'polo-dmg-marker-test-'))
  const dmgPath = join(dir, 'Polo-AI-arm64.dmg')
  writeFileSync(dmgPath, 'fixture dmg')
  return dmgPath
}

function removeFixture(dmgPath: string): void {
  rmSync(join(dmgPath, '..'), { recursive: true, force: true })
}

describe('DMG auto-install marker injection', () => {
  it('writes the marker via UDRW repack, zlib-9 UDZO, verifies on a read-only mount, then replaces', () => {
    const dmgPath = createFixtureDmg()
    const fake = createFakeHdiutil()

    const written = marker.writeDmgAutoInstallMarker(dmgPath, { run: fake.run })

    expect(written).toBe(true)
    expect(fake.calls.map((call) => call.split(' ')[1])).toEqual([
      'convert', 'attach', 'detach', 'convert', 'attach', 'detach',
    ])
    expect(fake.calls[0]).toContain('-format UDRW')
    expect(fake.calls[3]).toContain('-format UDZO')
    // zlib-level 9 keeps the repacked image byte-comparable to
    // electron-builder's own UDZO output.
    expect(fake.calls[3]).toContain('-imagekey zlib-level=9')
    // The read-only self-verification mounts the STAGED repacked image, not
    // the artifact path — a failing verification must not touch the original.
    expect(fake.calls[4]).toContain('-readonly')
    expect(fake.calls[4]).toContain('.marker-udzo.dmg -readonly')
    expect(readFileSync(dmgPath, 'utf8')).toBe('simulated image')
    removeFixture(dmgPath)
  })

  it('leaves the original DMG byte-identical when self-verification fails', () => {
    const dmgPath = createFixtureDmg()
    const fake = createFakeHdiutil({ simulateMountedContent: false })

    expect(() => marker.writeDmgAutoInstallMarker(dmgPath, { run: fake.run }))
      .toThrow('self-verification failed')

    // The repacked image never replaced the original artifact.
    expect(readFileSync(dmgPath, 'utf8')).toBe('fixture dmg')
    removeFixture(dmgPath)
  })

  it('retries detach, falls back to -force, and continues on forced success', () => {
    const dmgPath = createFixtureDmg()
    const fake = createFakeHdiutil({ failCleanDetach: true })
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (message: string) => warnings.push(String(message))
    try {
      expect(marker.writeDmgAutoInstallMarker(dmgPath, { run: fake.run })).toBe(true)
    } finally {
      console.warn = originalWarn
    }

    const detachCalls = fake.calls.filter((call) => call.startsWith('hdiutil detach'))
    const cleanAttempts = detachCalls.filter((call) => !call.includes('-force'))
    const forcedAttempts = detachCalls.filter((call) => call.includes('-force'))
    expect(cleanAttempts.length).toBe(6) // 3 attempts x 2 detach points
    expect(forcedAttempts.length).toBe(2) // one fallback per detach point
    expect(fake.calls.filter((call) => call === 'sleep 1.5').length).toBe(4)
    expect(warnings.join('\n')).toContain('needed -force')
    expect(readFileSync(dmgPath, 'utf8')).toBe('simulated image')
    removeFixture(dmgPath)
  })

  it('fails loudly when even the forced detach cannot unwind', () => {
    const dmgPath = createFixtureDmg()
    const fake = createFakeHdiutil({ failCleanDetach: true, failForceDetach: true })
    expect(() => marker.writeDmgAutoInstallMarker(dmgPath, { run: fake.run }))
      .toThrow('after 3 attempts and a forced detach')
    removeFixture(dmgPath)
  })

  it('skips entirely when POLO_DMG_AUTO_INSTALL=0 (drag-to-install fallback)', () => {
    const fake = createFakeHdiutil()
    const logCalls: string[] = []
    const originalLog = console.log
    console.log = (message: string) => logCalls.push(String(message))
    try {
      expect(marker.writeDmgAutoInstallMarker('/tmp/Polo-AI-arm64.dmg', {
        env: { POLO_DMG_AUTO_INSTALL: '0' },
        run: fake.run,
      })).toBe(false)
    } finally {
      console.log = originalLog
    }
    expect(fake.calls).toEqual([])
    expect(logCalls.join('\n')).toContain('POLO_DMG_AUTO_INSTALL=0')
  })

  it('skips non-DMG artifacts', () => {
    const fake = createFakeHdiutil()
    expect(marker.writeDmgAutoInstallMarker('/tmp/Polo-AI-arm64.zip', { run: fake.run })).toBe(false)
    expect(fake.calls).toEqual([])
  })

  it('fails loudly when an hdiutil step exits nonzero', () => {
    const dmgPath = createFixtureDmg()
    const fake = createFakeHdiutil({ failFirstConvert: true })
    expect(() => marker.writeDmgAutoInstallMarker(dmgPath, { run: fake.run }))
      .toThrow('hdiutil convert failed while converting to read-write')
    removeFixture(dmgPath)
  })

  it('fails loudly when the repacked DMG lacks the marker', () => {
    const dmgPath = createFixtureDmg()
    const fake = createFakeHdiutil({ simulateMountedContent: false })
    expect(() => marker.writeDmgAutoInstallMarker(dmgPath, { run: fake.run }))
      .toThrow('self-verification failed')
    removeFixture(dmgPath)
  })

  it('exports the marker convention shared with src/main/dmg-auto-install/context.ts', () => {
    expect(marker.MARKER_FILE_NAME).toBe('.polo-dmg-auto-install')
    expect(marker.MARKER_CONTENT).toBe('polo-dmg-auto-install-v1\n')
  })
})
