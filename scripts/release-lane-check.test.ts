import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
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
  const script = join(import.meta.dir, 'release-lane-check.ts')
  let remote = ''
  let config = ''
  let tagged = ''
  let other = ''
  beforeAll(() => {
    remote = mkdtempSync(join(tmpdir(), 'polo-lane-cli-'))
    config = join(remote, 'config.json')
    expect(spawnSync('git', ['init', '-q', '--bare', remote]).status).toBe(0)
    tagged = blob('tagged commit')
    other = blob('another release')
  })
  afterAll(() => {
    if (remote !== '') rmSync(remote, { recursive: true, force: true })
  })

  function blob(content: string): string {
    return spawnSync('git', ['-C', remote, 'hash-object', '-w', '--stdin'], {
      input: content,
      encoding: 'utf8',
    }).stdout.trim()
  }
  function setLane(sha: string): void {
    const args = sha === '' ? ['update-ref', '-d', RELEASE_LANE_REF] : ['update-ref', RELEASE_LANE_REF, sha]
    expect(spawnSync('git', ['-C', remote, ...args]).status).toBe(0)
  }
  function runCli(tagCommit: string, env: Record<string, string> = {}, extraArgs: string[] = []) {
    const result = spawnSync(
      'bun',
      [
        script,
        'check',
        '--tag',
        'v1.2.3',
        '--commit',
        tagCommit,
        '--remote',
        remote,
        '--config',
        config,
        ...extraArgs,
      ],
      // POO-579 U1 复审条目 10：密封 env 成对透传隔离变量与守卫标记（都为空时
      // 子进程退回未标记状态，行为不变）。
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR ?? '', POLO_AI_REAL_CONFIG_GUARD: process.env.POLO_AI_REAL_CONFIG_GUARD ?? '', ...env } },
    )
    return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
  }

  it('tells a free lane, another release on the lane and a match apart', () => {
    setLane('')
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

  it('annotates the failure, with the next step, for GitHub Actions', () => {
    setLane('')
    const result = runCli(tagged, { GITHUB_ACTIONS: 'true' })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('::error title=发号道校验未通过::')
    expect(result.stdout).toContain('下一步')
    for (const line of result.stdout.split('\n').filter((line) => line !== '')) {
      expect(line.startsWith('::')).toBe(true)
    }
  })

  it('escapes workflow commands that ride in through the tag name', () => {
    setLane('')
    const result = spawnSync(
      'bun',
      [
        script,
        'check',
        '--tag',
        'v1%0A::warning::injected',
        '--commit',
        tagged,
        '--remote',
        remote,
        '--config',
        config,
      ],
      // POO-579 U1：密封 env 也透传隔离变量（preload 已设的一次性配置目录）与守卫标记（复审条目 10）。
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR ?? '', POLO_AI_REAL_CONFIG_GUARD: process.env.POLO_AI_REAL_CONFIG_GUARD ?? '', GITHUB_ACTIONS: 'true' } },
    )
    expect(result.status).toBe(1)
    const lines = result.stdout.trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('::error title=发号道校验未通过::')
    expect(lines[0]).toContain('v1%250A%3A%3Awarning%3A%3Ainjected')
  })

  it('turns a thrown error into the same refusal instead of a raw stack', () => {
    const badCommit = runCli('not-a-sha')
    expect(badCommit.status).toBe(1)
    expect(badCommit.stderr).toContain('发号道校验未通过')
    expect(badCommit.stderr).toContain('下一步')
    const usage = spawnSync('bun', [script, 'nonsense'], {
      encoding: 'utf8',
      // POO-579 U1：密封 env 也透传隔离变量（preload 已设的一次性配置目录）与守卫标记（复审条目 10）。
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR ?? '', POLO_AI_REAL_CONFIG_GUARD: process.env.POLO_AI_REAL_CONFIG_GUARD ?? '' },
    })
    expect(usage.status).toBe(1)
    expect(usage.stderr).toContain('Usage:')
    expect(usage.stderr).toContain('下一步')
  })

  it('skips the gate, visibly, when the repository switch is off', () => {
    writeFileSync(config, JSON.stringify({ version: 1, enabled: false }))
    const result = runCli(blob('any commit'))
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('发号器已关闭')
    rmSync(config)
  })
})

describe('readRemoteLane timeouts', () => {
  it('gives up on a hung ls-remote after the time limit and says so', () => {
    // A truly unroutable address black-holes the TCP connection: git hangs
    // on connect until our own spawnSync timeout kills it. (The previous
    // approach — a fake `git` shadowed via a mutated process.env.PATH —
    // was unreliable: under `bun test` the runtime does not honor runtime
    // PATH mutations for executable resolution, so the REAL git ran and
    // the test false-failed whenever the real lane ref happened to exist,
    // e.g. while another release was in flight. 2026-12-26.)
    const started = Date.now()
    const result = readRemoteLane('https://10.255.255.1/polo-lane-blackhole.git', 'refs/heads/any', 1, 800)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.message).toContain('读不到远端发号道')
      expect(result.message).toContain('秒内没有返回')
      expect(result.message).not.toContain('undefined')
    }
  })
})

// POO-492 review P1-12: the real config parsed against the documented shapes
// of the nine POO-492 keys — the keys.md claims a validation, so one must
// actually exist.
describe('.release-lane.json POO-492 key shapes', () => {
  const configPath = join(import.meta.dir, '..', '.release-lane.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>

  it('parses the real config with all nine POO-492 keys present', () => {
    for (const key of [
      'auto_deploy',
      'artifact_urls',
      'watch_timeout_minutes',
      'watch_poll_seconds',
      'notify_cmd',
      'card_status_cmd',
      'disk_check_cmd',
      'disk_clean_safe_cmd',
      'disk_min_free_gb',
    ]) {
      expect(config[key]).not.toBeUndefined()
    }
  })

  it('keeps the safe defaults and array/number shapes as documented', () => {
    // auto_deploy: boolean false (读不到视为 false, but the shipped value IS false).
    expect(config.auto_deploy).toBe(false)
    // Command keys are arrays of strings; artifact_urls is an array of arrays.
    for (const key of ['notify_cmd', 'card_status_cmd', 'disk_check_cmd', 'disk_clean_safe_cmd']) {
      expect(Array.isArray(config[key])).toBe(true)
      for (const part of config[key] as unknown[]) expect(typeof part).toBe('string')
    }
    expect(Array.isArray(config.artifact_urls)).toBe(true)
    for (const probe of config.artifact_urls as unknown[]) {
      expect(Array.isArray(probe)).toBe(true)
      for (const part of probe as unknown[]) expect(typeof part).toBe('string')
    }
    // Numeric keys are numbers, not strings.
    expect(typeof config.watch_timeout_minutes).toBe('number')
    expect(typeof config.watch_poll_seconds).toBe('number')
    expect(typeof config.disk_min_free_gb).toBe('number')
  })

  it('carries the reviewed notify/cleanup wiring (ai_notify, --resolve-online)', () => {
    const notify = config.notify_cmd as string[]
    // Round 2 (P2-7): bash -c shape like card_status_cmd, so $HOME expands —
    // no machine-specific absolute path may survive.
    expect(notify[0]).toBe('bash')
    expect(notify[1]).toBe('-c')
    expect(JSON.stringify(notify)).toContain('ai_notify.py')
    expect(JSON.stringify(notify)).not.toContain('/Users/wow')
    expect(JSON.stringify(notify)).toContain('$HOME')
    expect(JSON.stringify(notify)).toContain('--force')
    expect(JSON.stringify(notify)).toContain('align')
    // No unresolved chat-id placeholder may survive the channel switch.
    expect(JSON.stringify(notify)).not.toContain('REPLACE-WITH')
    // The safe cleaner resolves the online version itself; callers pass none.
    expect(config.disk_clean_safe_cmd as string[]).toContain('--resolve-online')
    expect(config.disk_clean_safe_cmd as string[]).toContain('--apply')
  })

  it('lists the adjudicated distortion tags as a string array (round 2 P1b-b)', () => {
    const tags = config.notes_check_confirmed_distortion_tags
    expect(Array.isArray(tags)).toBe(true)
    for (const tag of tags as unknown[]) {
      expect(typeof tag).toBe('string')
      expect(tag).toMatch(/^v[0-9]+\.[0-9]+\.[0-9]+/)
    }
  })
})
