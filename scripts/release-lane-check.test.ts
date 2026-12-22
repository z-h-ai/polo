import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import {
  evaluateReleaseLane,
  isLaneEnabled,
  parseLaneSha,
  readRemoteLane,
  RELEASE_LANE_NEXT_STEP,
  RELEASE_LANE_REF,
  type ReleaseLaneVerdict,
} from './release-lane-check'

const commit = 'a'.repeat(40)
const otherCommit = 'b'.repeat(40)

function verdict(input: { laneSha: string; commit: string; tag: string }): ReleaseLaneVerdict {
  return evaluateReleaseLane(input)
}

describe('evaluateReleaseLane', () => {
  it('fails when the lane ref is missing (not an issued number)', () => {
    const result = verdict({ laneSha: '', commit, tag: 'v1.2.3' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('lane-missing')
      expect(result.message).toContain('refs/release/lane 不存在')
      expect(result.message).toContain('不是发号器发出的号')
      expect(result.message).toContain('v1.2.3')
    }
  })

  it('fails when the lane points at another commit (not an issued number)', () => {
    const result = verdict({ laneSha: otherCommit, commit, tag: 'v1.2.3' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('commit-mismatch')
      expect(result.message).toContain(otherCommit)
      expect(result.message).toContain(commit)
      expect(result.message).toContain('不是发号器发出的号')
    }
  })

  it('passes when the lane exists and points at the tagged commit', () => {
    const result = verdict({ laneSha: commit, commit, tag: 'v1.2.3' })
    expect(result).toEqual({ ok: true, tag: 'v1.2.3', commit, laneSha: commit })
  })

  it('fails closed on malformed commit or lane SHAs', () => {
    expect(() => verdict({ laneSha: commit, commit: 'not-a-sha', tag: 'v1.2.3' })).toThrow()
    expect(() => verdict({ laneSha: 'garbage', commit, tag: 'v1.2.3' })).toThrow()
  })
})

describe('parseLaneSha', () => {
  it('returns an empty string when ls-remote output is empty (ref absent)', () => {
    expect(parseLaneSha('')).toBe('')
    expect(parseLaneSha('\n')).toBe('')
  })

  it('extracts the SHA from a normal ls-remote line', () => {
    expect(parseLaneSha(`${commit}\trefs/release/lane\n`)).toBe(commit)
    expect(parseLaneSha(`  ${commit} refs/release/lane  \n`)).toBe(commit)
  })

  it('throws on unparseable ls-remote output (fail closed)', () => {
    expect(() => parseLaneSha('not-a-sha\trefs/release/lane\n')).toThrow('读不到')
  })
})

describe('isLaneEnabled (the repository switch)', () => {
  it('is on without a config file and off only for an explicit non-true enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'polo-lane-switch-'))
    const config = join(dir, '.release-lane.json')
    try {
      expect(isLaneEnabled(config)).toBe(true)
      writeFileSync(config, JSON.stringify({ version: 1, enabled: false }))
      expect(isLaneEnabled(config)).toBe(false)
      writeFileSync(config, JSON.stringify({ version: 1 }))
      expect(isLaneEnabled(config)).toBe(false)
      writeFileSync(config, JSON.stringify({ version: 1, enabled: true }))
      expect(isLaneEnabled(config)).toBe(true)
      // Unreadable must not open the gate.
      writeFileSync(config, '{ "enabled": ')
      expect(isLaneEnabled(config)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('readRemoteLane', () => {
  it('reports a transport failure as unreadable, not as a missing lane', () => {
    const result = readRemoteLane(join(tmpdir(), 'polo-lane-no-such-remote'), RELEASE_LANE_REF, 1)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('读不到')
  })

  it('reads the lane value from a real remote and "" when the lane is free', () => {
    const remote = mkdtempSync(join(tmpdir(), 'polo-lane-remote-'))
    try {
      expect(spawnSync('git', ['init', '-q', '--bare', remote]).status).toBe(0)
      expect(readRemoteLane(remote, RELEASE_LANE_REF, 1)).toEqual({ ok: true, sha: '' })
      const blob = spawnSync('git', ['-C', remote, 'hash-object', '-w', '--stdin'], {
        input: 'lane',
        encoding: 'utf8',
      }).stdout.trim()
      expect(spawnSync('git', ['-C', remote, 'update-ref', RELEASE_LANE_REF, blob]).status).toBe(0)
      expect(readRemoteLane(remote, RELEASE_LANE_REF, 1)).toEqual({ ok: true, sha: blob })
    } finally {
      rmSync(remote, { recursive: true, force: true })
    }
  })
})

// The CLI as the release workflow runs it, against a scratch bare "remote".
describe('release-lane-check CLI', () => {
  const remote = mkdtempSync(join(tmpdir(), 'polo-lane-cli-'))
  const config = join(remote, 'config.json')
  const script = join(import.meta.dir, 'release-lane-check.ts')
  afterAll(() => rmSync(remote, { recursive: true, force: true }))

  function blob(content: string): string {
    return spawnSync('git', ['-C', remote, 'hash-object', '-w', '--stdin'], {
      input: content,
      encoding: 'utf8',
    }).stdout.trim()
  }
  function setLane(sha: string): void {
    const args = sha === '' ? ['delete-ref', RELEASE_LANE_REF] : ['update-ref', RELEASE_LANE_REF, sha]
    expect(spawnSync('git', ['-C', remote, ...args]).status).toBe(0)
  }
  function runCli(tagCommit: string, env: Record<string, string> = {}) {
    const result = spawnSync(
      'bun',
      [script, 'check', '--tag', 'v1.2.3', '--commit', tagCommit, '--remote', remote, '--config', config],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } },
    )
    return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
  }

  it('tells a free lane, another release on the lane and a match apart', () => {
    expect(spawnSync('git', ['init', '-q', '--bare', remote]).status).toBe(0)
    const tagged = blob('tagged commit')
    const other = blob('another release')

    const missing = runCli(tagged)
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain(`${RELEASE_LANE_REF} 不存在`)
    expect(missing.stderr).toContain(RELEASE_LANE_NEXT_STEP['lane-missing'])

    setLane(other)
    const mismatch = runCli(tagged)
    expect(mismatch.status).toBe(1)
    expect(mismatch.stderr).toContain(`指向 ${other}`)
    expect(mismatch.stderr).toContain(RELEASE_LANE_NEXT_STEP['commit-mismatch'])

    setLane(tagged)
    const match = runCli(tagged)
    expect(match.status).toBe(0)
    expect(match.stdout).toContain('发号道校验通过')
    expect(match.stdout).not.toContain('下一步')
  })

  it('annotates the failure for GitHub Actions and keeps the plain text', () => {
    const result = runCli(blob('some commit'), { GITHUB_ACTIONS: 'true' })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('::error title=发号道校验未通过::')
    expect(result.stderr).toContain('下一步')
  })

  it('skips the gate, visibly, when the repository switch is off', () => {
    writeFileSync(config, JSON.stringify({ version: 1, enabled: false }))
    const result = runCli(blob('any commit'))
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('发号器已关闭')
    rmSync(config)
  })
})
