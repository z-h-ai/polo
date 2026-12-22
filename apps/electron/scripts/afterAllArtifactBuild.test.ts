import { describe, expect, it } from 'bun:test'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.path)
const hook = require('./afterAllArtifactBuild.cjs') as ((
  context: { artifactPaths?: string[]; outDir?: string },
  dependencies?: {
    markerInjector?: (dmgPath: string) => void
    run?: (
      command: string,
      args: string[],
      options?: Record<string, unknown>,
    ) => { status: number; error?: Error }
    env?: NodeJS.ProcessEnv
  },
) => Promise<void>) & {
  notarizeMacDmgArtifacts: (
    artifacts: string[],
    options: {
      env: NodeJS.ProcessEnv
      run: (command: string, args: string[]) => { status: number }
    },
  ) => void
}

const macNotaryEnv = {
  APPLE_ID: 'release@example.com',
  APPLE_APP_SPECIFIC_PASSWORD: 'fixture-password',
  APPLE_TEAM_ID: 'ABCDE12345',
}

describe('outer macOS DMG notarization', () => {
  it('submits and staples only DMG artifacts before release validation', () => {
    const calls: Array<[string, string[]]> = []
    hook.notarizeMacDmgArtifacts(
      ['/tmp/Polo-AI-arm64.dmg', '/tmp/Polo-AI-arm64.zip'],
      {
        env: macNotaryEnv,
        run(command, args) {
          calls.push([command, args])
          return { status: 0 }
        },
      },
    )

    expect(calls).toEqual([
      [
        'xcrun',
        [
          'notarytool', 'submit', '/tmp/Polo-AI-arm64.dmg',
          '--apple-id', 'release@example.com',
          '--password', 'fixture-password',
          '--team-id', 'ABCDE12345',
          '--wait',
        ],
      ],
      ['xcrun', ['stapler', 'staple', '/tmp/Polo-AI-arm64.dmg']],
    ])
  })

  it('fails closed when release credentials or a DMG are absent', () => {
    expect(() => hook.notarizeMacDmgArtifacts([], { env: macNotaryEnv, run: () => ({ status: 0 }) }))
      .toThrow('did not produce a DMG')
    expect(() => hook.notarizeMacDmgArtifacts(['/tmp/Polo-AI-x64.dmg'], {
      env: { ...macNotaryEnv, APPLE_TEAM_ID: '' },
      run: () => ({ status: 0 }),
    })).toThrow('teamId')
  })
})

// PKG-D05 guard: the marker repack rewrites the DMG image and its hash, so it
// MUST land before notarytool submit and stapler staple (and everything before
// the final release audit).
describe.skipIf(process.platform !== 'darwin')('darwin artifact hook ordering', () => {
  it('injects the auto-install marker before notary submit and stapler staple', async () => {
    const calls: string[] = []
    await hook(
      {
        artifactPaths: ['/tmp/release/Polo-AI-arm64.dmg', '/tmp/release/Polo-AI-arm64.zip'],
        outDir: '/tmp/release',
      },
      {
        markerInjector: (dmgPath: string) => {
          calls.push(`marker:${dmgPath}`)
        },
        run: (command: string, args: string[]) => {
          calls.push([command, ...args].join(' '))
          return { status: 0 }
        },
        env: {
          POLO_AI_ARTIFACT_VALIDATION_MODE: 'signing',
          ...macNotaryEnv,
        },
      },
    )

    expect(calls[0]).toBe('marker:/tmp/release/Polo-AI-arm64.dmg')
    expect(calls[1]).toContain('notarytool submit /tmp/release/Polo-AI-arm64.dmg')
    expect(calls[2]).toContain('stapler staple /tmp/release/Polo-AI-arm64.dmg')
    expect(calls[calls.length - 1]).toContain('validate-final-artifacts')
    // Only DMGs get the marker; the zip artifact is untouched by the repack.
    expect(calls.filter((call) => call.startsWith('marker:')).length).toBe(1)
  })

  it('skips notarization in smoke mode but still injects markers', async () => {
    const calls: string[] = []
    await hook(
      {
        artifactPaths: ['/tmp/release/Polo-AI-arm64.dmg'],
        outDir: '/tmp/release',
      },
      {
        markerInjector: (dmgPath: string) => {
          calls.push(`marker:${dmgPath}`)
        },
        run: (command: string, args: string[]) => {
          calls.push([command, ...args].join(' '))
          return { status: 0 }
        },
        env: {},
      },
    )

    expect(calls[0]).toBe('marker:/tmp/release/Polo-AI-arm64.dmg')
    expect(calls.filter((call) => call.includes('notarytool') || call.includes('stapler'))).toEqual([])
    expect(calls[calls.length - 1]).toContain('validate-final-artifacts')
  })
})
