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
function createFakeHdiutil(options: { failFirstConvert?: boolean; simulateMountedContent?: boolean } = {}) {
  const { failFirstConvert = false, simulateMountedContent = true } = options
  const calls: string[] = []
  const mounted: string[] = []
  let convertCount = 0
  const run = (command: string, args: string[]): HdiutilResult => {
    calls.push([command, ...args].join(' '))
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
      return { status: 0 }
    }
    if (args[0] === 'detach') {
      // Unmounting does not erase the volume content; keep the snapshot so a
      // later read-only attach can still see files written earlier.
      return { status: 0 }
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
  it('writes the marker via UDRW repack and verifies on a read-only mount', () => {
    const dmgPath = createFixtureDmg()
    const fake = createFakeHdiutil()

    const written = marker.writeDmgAutoInstallMarker(dmgPath, { run: fake.run })

    expect(written).toBe(true)
    expect(fake.calls.map((call) => call.split(' ')[1])).toEqual([
      'convert', 'attach', 'detach', 'convert', 'attach', 'detach',
    ])
    expect(fake.calls[0]).toContain('-format UDRW')
    expect(fake.calls[3]).toContain('-format UDZO')
    expect(fake.calls[4]).toContain('-readonly')
    expect(fake.calls[4]).toContain(dmgPath)
    expect(readFileSync(dmgPath, 'utf8')).toBe('simulated image')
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
