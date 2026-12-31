import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  cnbRecordCredible,
  evaluateCloudGate,
  evaluateCnbGate,
  evaluateReleaseLane,
  extractCnbBuildRecords,
  fetchCnbBuildRecords,
  isLaneEnabled,
  markerTreeForRef,
  parseGateGreenRefs,
  parseGateOverrideMessage,
  cloudGateCnbCheck,
  parseLaneSha,
  readCloudGateBackend,
  readCloudGateMode,
  readRemoteLane,
  RELEASE_LANE_NEXT_STEP,
  RELEASE_LANE_REF,
  type CnbBuildRecord,
  type CnbCheckIo,
  type CnbFetchLike,
  type OverrideRead,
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

// ---------------------------------------------------------------------------
// POO-622 — 云门三态与树等闸：三态读取、绿标记列表解析、override 标注解析、
// 纯判定（树等才放行），以及 check CLI 在真实 git 夹具上的完整核对路径。
// ---------------------------------------------------------------------------

describe('readCloudGateMode (the cloud-gate tri-state switch)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-cloud-gate-mode-'))
  const config = join(dir, '.release-lane.json')
  it('is off when the file or the key is missing, and parses the three legal values', () => {
    // 缺失（无文件）＝ off。
    expect(readCloudGateMode(config)).toBe('off')
    writeFileSync(config, JSON.stringify({ version: 1, enabled: true }))
    expect(readCloudGateMode(config)).toBe('off')
    for (const mode of ['off', 'shadow', 'enforce'] as const) {
      writeFileSync(config, JSON.stringify({ version: 1, enabled: true, cloud_gate: mode }))
      expect(readCloudGateMode(config)).toBe(mode)
    }
  })
  it('refuses illegal values and unreadable files (fail closed, never silent)', () => {
    for (const bad of ['live', 'OFF', 'true', 1, null, ['enforce']]) {
      writeFileSync(config, JSON.stringify({ version: 1, enabled: true, cloud_gate: bad }))
      expect(() => readCloudGateMode(config)).toThrow(/非法值|非法值拒绝/)
    }
    writeFileSync(config, '{ "cloud_gate": ')
    expect(() => readCloudGateMode(config)).toThrow(/读不了/)
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
})

describe('parseGateGreenRefs', () => {
  it('parses the lightweight-ref listing (one line per marker)', () => {
    expect(parseGateGreenRefs('')).toEqual([])
    expect(parseGateGreenRefs(`${commit}\trefs/release/gate-green/${commit}\n`)).toEqual([
      { ref: `refs/release/gate-green/${commit}`, sha: commit },
    ])
    expect(
      parseGateGreenRefs(`${commit} refs/release/gate-green/${commit}\n${otherCommit}\trefs/release/gate-green/${otherCommit}\n`),
    ).toHaveLength(2)
  })
  it('throws on lines it cannot read (fail closed)', () => {
    expect(() => parseGateGreenRefs('garbage\trefs/release/gate-green/x\n')).toThrow(/读不到/)
    expect(() => parseGateGreenRefs(`${commit}\trefs/heads/main\n`)).toThrow(/读不到/)
  })
})

describe('parseGateOverrideMessage', () => {
  it('reads approver / reason / expected-tree, tolerating case and spacing', () => {
    const parsed = parseGateOverrideMessage(
      `gate-override v1.2.3\nApprover: 用户(会话代推)\nreason:  已人工核实负载假红，三条证据链见卡 POO-621\nExpected-Tree: ${'a'.repeat(40).toUpperCase()}\n`,
    )
    expect(parsed).toEqual({ approver: '用户(会话代推)', reason: '已人工核实负载假红，三条证据链见卡 POO-621', expectedTree: 'a'.repeat(40) })
  })
  it('is null when any field is missing or the tree is not a full sha', () => {
    expect(parseGateOverrideMessage('approver: x\nreason: y\n')).toBeNull()
    expect(parseGateOverrideMessage(`reason: y\nexpected-tree: ${commit}\n`)).toBeNull()
    expect(parseGateOverrideMessage(`approver: x\nreason: y\nexpected-tree: abc\n`)).toBeNull()
  })
})

describe('evaluateCloudGate (tree equality is the only machine proof)', () => {
  const tag = 'v1.2.3'
  it('passes when a marker tree equals the tag tree (squash/no-ff shape)', () => {
    const verdict = evaluateCloudGate({
      tag,
      tagTree: commit,
      markers: [
        { ref: `refs/release/gate-green/${otherCommit}`, tree: otherCommit },
        { ref: `refs/release/gate-green/${'c'.repeat(40)}`, tree: commit },
      ],
      override: null,
    })
    expect(verdict.ok).toBe(true)
    if (verdict.ok) expect(verdict.via).toBe('gate-green')
  })
  it('refuses a tree mismatch naming both sides, ignoring unreadable markers', () => {
    const verdict = evaluateCloudGate({
      tag,
      tagTree: commit,
      markers: [
        { ref: `refs/release/gate-green/${otherCommit}`, tree: otherCommit, note: '对象缺失标记' },
        { ref: `refs/release/gate-green/${'c'.repeat(40)}`, tree: null, note: 'fetch 失败（对象可能已删）' },
      ],
      override: null,
    })
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.reason).toBe('tree-mismatch')
      expect(verdict.message).toContain(commit)
      expect(verdict.message).toContain(otherCommit)
      expect(verdict.message).toContain('已忽略')
      // note 字段真正输出（每条失败原因都随 message 打印，不再静默丢弃）。
      expect(verdict.message).toContain('对象缺失标记')
      expect(verdict.message).toContain('fetch 失败（对象可能已删）')
    }
  })
  it('refuses when no marker exists at all', () => {
    const verdict = evaluateCloudGate({ tag, tagTree: commit, markers: [], override: null })
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toBe('no-marker')
  })
  it('truncates the marker list in the refusal message (复核 P3h：最多 5 条＋共 N 条)', () => {
    // marker 不自动清理后数量会涨：拒绝信息最多列 5 条，其余用「…共 N 条已比对」。
    const markers = ['1', '2', '3', '4', '5', '6', '7'].map((n) => ({ ref: `refs/release/gate-green/${n.repeat(40)}`, tree: n.repeat(40) }))
    const verdict = evaluateCloudGate({ tag, tagTree: commit, markers, override: null })
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.message).toContain('…共 7 条已比对')
      expect(verdict.message).toContain('1'.repeat(40))
      expect(verdict.message).toContain('5'.repeat(40))
      expect(verdict.message).not.toContain('6'.repeat(40))
      expect(verdict.message).not.toContain('7'.repeat(40))
    }
  })
  it('passes via a well-formed override and echoes its annotation faithfully', () => {
    const verdict = evaluateCloudGate({
      tag,
      tagTree: commit,
      markers: [{ ref: `refs/release/gate-green/${otherCommit}`, tree: otherCommit }],
      override: { ref: 'refs/release/gate-override/v1.2.3', approver: '用户', reason: '带病发车（明说）', expectedTree: commit },
    })
    expect(verdict.ok).toBe(true)
    if (verdict.ok) {
      expect(verdict.via).toBe('gate-override')
      expect(verdict.message).toContain('用户')
      expect(verdict.message).toContain('带病发车（明说）')
    }
  })
  it('refuses an override whose expected tree does not match the tag tree', () => {
    const verdict = evaluateCloudGate({
      tag,
      tagTree: commit,
      markers: [],
      override: { ref: 'refs/release/gate-override/v1.2.3', approver: '用户', reason: 'x', expectedTree: otherCommit },
    })
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.reason).toBe('override-tree-mismatch')
      expect(verdict.message).toContain('不能挪用')
    }
  })
})

// The CLI against a real work repo + bare remote: lane gate passes first, then
// the cloud gate rides the same git surface (ls-remote / fetch / rev-parse).
describe('release-lane-check CLI cloud gate (POO-622)', () => {
  const script = join(import.meta.dir, 'release-lane-check.ts')
  let base = ''
  let work = ''
  let remote = ''
  let config = ''
  let tagCommit = ''
  let tagTree = ''
  let otherTree = ''

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'polo-cloud-gate-cli-'))
    work = join(base, 'work')
    remote = join(base, 'remote.git')
    config = join(base, 'config.json')
    expect(spawnSync('git', ['init', '-q', '--bare', remote]).status).toBe(0)
    expect(spawnSync('git', ['init', '-q', '-b', 'main', work]).status).toBe(0)
    writeFileSync(join(work, 'release.txt'), 'v1\n')
    git(work, ['add', '.'])
    git(work, ['-c', 'user.email=gate@test', '-c', 'user.name=gate', 'commit', '-m', 'release content v1'])
    tagCommit = git(work, ['rev-parse', 'HEAD']).trim()
    tagTree = git(work, ['rev-parse', 'HEAD^{tree}']).trim()
    // 另一棵树：tag 提交的子提交，内容不同（树哈希不同）。
    writeFileSync(join(work, 'release.txt'), 'v2\n')
    git(work, ['add', '.'])
    git(work, ['-c', 'user.email=gate@test', '-c', 'user.name=gate', 'commit', '-m', 'unrelated forward work'])
    otherTree = git(work, ['rev-parse', 'HEAD^{tree}']).trim()
    // bare 侧没有对象，update-ref 写不了：从工作仓把 lane 引用推过去（对象＋引用一步到位）。
    git(work, ['push', '-q', remote, `${tagCommit}:${RELEASE_LANE_REF}`])
  })
  afterAll(() => {
    if (base !== '') rmSync(base, { recursive: true, force: true })
  })

  function git(cwd: string, args: string[]): string {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
    return result.stdout
  }
  function setMode(mode: string | null): void {
    const cfg: Record<string, unknown> = { version: 1, enabled: true }
    if (mode !== null) cfg.cloud_gate = mode
    writeFileSync(config, JSON.stringify(cfg))
  }
  function pushMarker(ref: string, sha: string): void {
    git(work, ['push', '-q', remote, `${sha}:${ref}`])
  }
  // squash 形状的等价提交：同一棵树、不同提交号（发号器收尾的真实形状）。
  function commitTreeAtTag(message: string): string {
    return git(work, ['commit-tree', tagTree, '-m', message]).trim()
  }
  function runCli(env: Record<string, string> = {}) {
    const result = spawnSync(
      'bun',
      [script, 'check', '--tag', 'v1.2.3', '--commit', tagCommit, '--remote', remote, '--config', config, '--cwd', work],
      // POO-579 U1 复审条目 10：密封 env 与其他 runCli 面同款，成对透传隔离变量与守卫标记。
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR ?? '', POLO_AI_REAL_CONFIG_GUARD: process.env.POLO_AI_REAL_CONFIG_GUARD ?? '', ...env } },
    )
    return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
  }

  it('keeps cloud_gate missing = off: markers are not even read (zero behavior change)', () => {
    setMode(null)
    pushMarker(`refs/release/gate-green/${otherTree.slice(0, 20)}`, tagCommit)
    const result = runCli()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('发号道校验通过')
    expect(result.stdout).not.toContain('云门')
    git(remote, ['update-ref', '-d', `refs/release/gate-green/${otherTree.slice(0, 20)}`])
  })

  it('enforce passes on tree equality (squash-shaped commit, different sha same tree)', () => {
    const squash = commitTreeAtTag('squash-merge equivalent of the release branch')
    pushMarker(`refs/release/gate-green/${squash}`, squash)
    setMode('enforce')
    const result = runCli()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('云门树校验通过')
    expect(result.stdout).toContain(squash)
    git(remote, ['update-ref', '-d', `refs/release/gate-green/${squash}`])
  })

  it('enforce refuses a tree mismatch and names both trees', () => {
    setMode('enforce')
    const forward = git(work, ['rev-parse', 'HEAD']).trim()
    pushMarker(`refs/release/gate-green/${forward}`, forward)
    const result = runCli()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('云门树校验未通过')
    expect(result.stderr).toContain(tagTree)
    expect(result.stderr).toContain(otherTree)
    git(remote, ['update-ref', '-d', `refs/release/gate-green/${forward}`])
  })

  it('enforce refuses when no marker exists remotely', () => {
    setMode('enforce')
    const result = runCli()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('没有任何 refs/release/gate-green/')
  })

  it('shadow records a mismatch visibly but does not block (exit 0)', () => {
    const forward = git(work, ['rev-parse', 'HEAD']).trim()
    pushMarker(`refs/release/gate-green/${forward}`, forward)
    setMode('shadow')
    const result = runCli()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('shadow 只记录')
    expect(result.stdout).toContain(tagTree)
    git(remote, ['update-ref', '-d', `refs/release/gate-green/${forward}`])
  })

  it('refuses an illegal cloud_gate value (fail closed, not silent)', () => {
    setMode('live')
    const result = runCli()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('cloud_gate 非法值')
  })

  it('lets a well-formed override through and echoes its annotation faithfully', () => {
    setMode('enforce')
    const forward = git(work, ['rev-parse', 'HEAD']).trim()
    pushMarker(`refs/release/gate-green/${forward}`, forward)
    const override = commitTreeAtTag(
      `gate-override v1.2.3\napprover: 用户（会话代推）\nreason: 云端失联，用户明说放行\nexpected-tree: ${tagTree}\n`,
    )
    pushMarker('refs/release/gate-override/v1.2.3', override)
    const result = runCli()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('按 gate-override 放行')
    expect(result.stdout).toContain('用户（会话代推）')
    expect(result.stdout).toContain('云端失联，用户明说放行')
    expect(result.stdout).toContain(tagTree)
    git(remote, ['update-ref', '-d', 'refs/release/gate-override/v1.2.3'])
    git(remote, ['update-ref', '-d', `refs/release/gate-green/${forward}`])
  })

  it('refuses an override whose expected tree does not match the tag tree', () => {
    setMode('enforce')
    const override = commitTreeAtTag(
      `gate-override v1.2.3\napprover: 用户\nreason: x\nexpected-tree: ${otherTree}\n`,
    )
    pushMarker('refs/release/gate-override/v1.2.3', override)
    const result = runCli()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('不能挪用')
    git(remote, ['update-ref', '-d', 'refs/release/gate-override/v1.2.3'])
  })

  it('refuses an override annotation missing fields', () => {
    setMode('enforce')
    const override = commitTreeAtTag(`gate-override v1.2.3\napprover: 用户\nreason: 缺 expected-tree\n`)
    pushMarker('refs/release/gate-override/v1.2.3', override)
    const result = runCli()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('缺 approver / reason / expected-tree')
    git(remote, ['update-ref', '-d', 'refs/release/gate-override/v1.2.3'])
  })

  it('does not read cloud_gate at all when enabled=false — an illegal value stays unreported (总闸先于三态)', () => {
    // 红钉：把三态读取挪回总闸之前，这个用例就会红（非法值报错 → 出口 1）。
    writeFileSync(config, JSON.stringify({ version: 1, enabled: false, cloud_gate: 'live' }))
    const result = runCli()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('发号器已关闭')
    expect(result.stdout).not.toContain('云门')
    expect(result.stderr).not.toContain('非法值')
    rmSync(config)
  })

  it('off mode still refuses an unreadable config file (除解析失败拒绝外零变化)', () => {
    // keys.md 的措辞口径：off/缺失对旧现状的唯一偏差＝文件读不了/非法值按
    // fail-closed 拒绝，不静默放行。
    writeFileSync(config, '{ "version": 1, ')
    const result = runCli()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('读不了 .release-lane.json')
    writeFileSync(config, JSON.stringify({ version: 1, enabled: true, cloud_gate: true }))
    const illegal = runCli()
    expect(illegal.status).toBe(1)
    expect(illegal.stderr).toContain('cloud_gate 非法值')
    rmSync(config)
  })

  it('evaluates the green markers before ever reading the override ref (复核 P3i：夹具含坏 override)', () => {
    // 绿标记命中即放行：即使远端存在一个无效 override（缺字段标注）也不读它
    // ——若实现先读 override，这里会因「缺 approver / reason / expected-tree」拒绝。
    setMode('enforce')
    const squash = commitTreeAtTag('squash equivalent, marker hit, invalid override must be ignored')
    pushMarker(`refs/release/gate-green/${squash}`, squash)
    const badOverride = commitTreeAtTag('gate-override v1.2.3\napprover: 用户\nreason: 缺 expected-tree，无效标注\n')
    pushMarker('refs/release/gate-override/v1.2.3', badOverride)
    const result = runCli()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('云门树校验通过')
    expect(result.stdout).toContain(squash)
    expect(result.stdout).not.toContain('gate-override 放行')
    expect(result.stdout).not.toContain('视为无效')
    git(remote, ['update-ref', '-d', `refs/release/gate-green/${squash}`])
    git(remote, ['update-ref', '-d', 'refs/release/gate-override/v1.2.3'])
  })

  it('sweeps stale refs/poo622-gate-read/* left by a killed process (复核 P3a)', () => {
    // 上一次超时被杀的进程会在 work 仓残留一次性临时引用；本次核对开头必须清掉。
    setMode('shadow')
    git(work, ['update-ref', 'refs/poo622-gate-read/leftover-killed-pid', tagCommit])
    const result = runCli()
    expect(result.status).toBe(0)
    const leftover = spawnSync('git', ['-C', work, 'rev-parse', '--verify', 'refs/poo622-gate-read/leftover-killed-pid'], { encoding: 'utf8' })
    expect(leftover.status).not.toBe(0)
  })
})

// 复核 P3d：归类三路（成功 fetch／对象缺失／网络性）＋临时引用必删。
describe('markerTreeForRef (exported for review pins)', () => {
  let base = ''
  let builder = ''
  let work = ''
  let remote = ''
  let commitSha = ''
  let commitTree = ''

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'polo-marker-tree-'))
    builder = join(base, 'builder')
    work = join(base, 'work')
    remote = join(base, 'remote.git')
    expect(spawnSync('git', ['init', '-q', '--bare', remote]).status).toBe(0)
    expect(spawnSync('git', ['init', '-q', '-b', 'main', builder]).status).toBe(0)
    // work 是空仓（无对象）：逼 markerTreeForRef 走 fetch 路径。
    expect(spawnSync('git', ['init', '-q', '-b', 'main', work]).status).toBe(0)
    writeFileSync(join(builder, 'f.txt'), 'v1\n')
    spawnSync('git', ['-C', builder, 'add', '.'])
    spawnSync('git', ['-C', builder, '-c', 'user.email=gate@test', '-c', 'user.name=gate', 'commit', '-m', 'c1'])
    commitSha = spawnSync('git', ['-C', builder, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
    commitTree = spawnSync('git', ['-C', builder, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).stdout.trim()
    expect(spawnSync('git', ['-C', builder, 'push', '-q', remote, 'main'], { encoding: 'utf8' }).status).toBe(0)
  })
  afterAll(() => {
    if (base !== '') rmSync(base, { recursive: true, force: true })
  })

  function noTempRefsLeft(): boolean {
    const listed = spawnSync('git', ['-C', work, 'for-each-ref', '--format=%(refname)', 'refs/poo622-gate-read/'], { encoding: 'utf8' })
    return listed.stdout.trim() === ''
  }

  it('success path: fetches the object, returns the tree, deletes the temp ref', () => {
    const read = markerTreeForRef(remote, 'refs/heads/main', commitSha, work)
    expect(read.tree).toBe(commitTree)
    expect(noTempRefsLeft()).toBe(true)
  })

  it('missing path: remote has no such ref → ls-remote --exit-code 2 → ignored (not fatal)', () => {
    const read = markerTreeForRef(remote, 'refs/heads/never-pushed', 'd'.repeat(40), work)
    expect(read.tree).toBeNull()
    if (read.tree === null) {
      expect(read.fatal).toBe(false)
      expect(read.note).toContain('远端已无该引用')
      expect(read.note).toContain('已忽略')
    }
    expect(noTempRefsLeft()).toBe(true)
  })

  it('network path: unreachable remote → not exit 2 → fatal (unreadable, stops the check)', () => {
    const read = markerTreeForRef(join(base, 'no-such-remote.git'), 'refs/heads/main', 'e'.repeat(40), work)
    expect(read.tree).toBeNull()
    if (read.tree === null) {
      expect(read.fatal).toBe(true)
      expect(read.note).toContain('网络性')
    }
    expect(noTempRefsLeft()).toBe(true)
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

// ---------------------------------------------------------------------------
// POO-628 — 判据绑定面：cloud_gate_backend（github|cnb）六组合语义。
// 读取顺序＝总闸 → 三态 → backend → 核对；off 不读 backend（零变化）；
// shadow+cnb 未配 token/查不到/不可达一律 notice 不拦；enforce+cnb 未配
// CNB_TOKEN＝单独拒绝＋配 token 指引；已配而核对体未落地（第二批）＝拒绝，
// 保证不静默放行。非法值 fail-closed。
// ---------------------------------------------------------------------------
describe('readCloudGateBackend (POO-628 backend key)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'poo628-backend-mode-'))
  const config = join(dir, '.release-lane.json')
  it('缺失文件/缺失键＝github（沿用现行为）；两个合法值都解析', () => {
    expect(readCloudGateBackend(config)).toBe('github')
    writeFileSync(config, JSON.stringify({ version: 1, enabled: true }))
    expect(readCloudGateBackend(config)).toBe('github')
    writeFileSync(config, JSON.stringify({ version: 1, enabled: true, cloud_gate_backend: 'cnb' }))
    expect(readCloudGateBackend(config)).toBe('cnb')
    writeFileSync(config, JSON.stringify({ version: 1, enabled: true, cloud_gate_backend: 'github' }))
    expect(readCloudGateBackend(config)).toBe('github')
  })
  it('非法值拒绝（fail-closed，不静默）；文件读不了也拒绝', () => {
    for (const bad of ['gitee', 'CNB', 'GITHUB', true, 1, null, ['cnb']]) {
      writeFileSync(config, JSON.stringify({ version: 1, enabled: true, cloud_gate_backend: bad }))
      expect(() => readCloudGateBackend(config)).toThrow(/非法值/)
    }
    writeFileSync(config, '{ "cloud_gate_backend": ')
    expect(() => readCloudGateBackend(config)).toThrow(/读不了/)
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
})

describe('release-lane-check CLI cloud_gate_backend 六组合（POO-628）', () => {
  const script = join(import.meta.dir, 'release-lane-check.ts')
  let base = ''
  let work = ''
  let remote = ''
  let config = ''
  let tagCommit = ''

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'poo628-backend-cli-'))
    work = join(base, 'work')
    remote = join(base, 'remote.git')
    config = join(base, 'config.json')
    expect(spawnSync('git', ['init', '-q', '--bare', remote]).status).toBe(0)
    expect(spawnSync('git', ['init', '-q', '-b', 'main', work]).status).toBe(0)
    writeFileSync(join(work, 'release.txt'), 'v1\n')
    git(work, ['add', '.'])
    git(work, ['-c', 'user.email=gate@test', '-c', 'user.name=gate', 'commit', '-m', 'release content v1'])
    tagCommit = git(work, ['rev-parse', 'HEAD']).trim()
    git(work, ['push', '-q', remote, `${tagCommit}:${RELEASE_LANE_REF}`])
  })
  afterAll(() => {
    if (base !== '') rmSync(base, { recursive: true, force: true })
  })

  function git(cwd: string, args: string[]): string {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
    return result.stdout
  }
  function setConfig(mode: string | null, backend: string | null): void {
    const cfg: Record<string, unknown> = { version: 1, enabled: true }
    if (mode !== null) cfg.cloud_gate = mode
    if (backend !== null) cfg.cloud_gate_backend = backend
    writeFileSync(config, JSON.stringify(cfg))
  }
  function runCli(env: Record<string, string> = {}) {
    const result = spawnSync(
      'bun',
      [script, 'check', '--tag', 'v1.2.3', '--commit', tagCommit, '--remote', remote, '--config', config, '--cwd', work],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } },
    )
    return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
  }

  it('off×cnb：backend 不读、云门不跑，零变化（exit 0，无云门输出）', () => {
    setConfig('off', 'cnb')
    const result = runCli()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('发号道校验通过')
    expect(result.stdout).not.toContain('云门')
    expect(result.stdout).not.toContain('CNB')
  })

  it('off×非法 backend：off 不读 backend，零变化（不因非法值报错）', () => {
    setConfig('off', 'gitlab')
    const result = runCli()
    expect(result.status).toBe(0)
    expect(result.stdout).not.toContain('云门')
  })

  // POO-628 第二批：配了 token 的路径会真的调 CNB API——CLI 层不为它打真网，
  // 语义钉在纯函数层（fetchCnbBuildRecords／evaluateCnbGate，见下方独立 describe）。
  it('shadow×cnb 未配 CNB_TOKEN：只 notice 不拦（exit 0，指引可见）', () => {
    setConfig('shadow', 'cnb')
    const result = runCli()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('shadow 只记录，不拦')
    expect(result.stdout).toContain('CNB_TOKEN')
    expect(result.stdout).toContain('repo-cnb-history:r')
  })

  it('enforce×cnb 未配 CNB_TOKEN：单独拒绝＋配 token 指引（exit 1）', () => {
    setConfig('enforce', 'cnb')
    const result = runCli()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('未配 CNB_TOKEN')
    expect(result.stderr).toContain('repo-cnb-history:r')
    expect(result.stderr).toContain('~/.config/polo-release/cnb-token')
  })

  // （配 token 的 enforce+cnb 拒绝/放行路径由下方 evaluateCnbGate 与
  // fetchCnbBuildRecords 的纯函数钉覆盖——CLI 层不注入网络夹具。）

  it('shadow×非法 backend：非法值拒绝（fail-closed，exit 1）', () => {
    setConfig('shadow', 'gitlab')
    const result = runCli()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('cloud_gate_backend 非法值')
  })

  it('backend 缺失×shadow：github 现状语义不变（gate-green 树等核对路径）', () => {
    setConfig('shadow', null)
    const result = runCli()
    expect(result.status).toBe(0)
    // backend=github（缺省）走 gate-green 读取面：远端无绿标记 → shadow 记录不拦。
    expect(result.stdout).toContain('shadow 只记录')
    expect(result.stdout).not.toContain('CNB')
  })
})

// ---------------------------------------------------------------------------
// POO-628 第二批 — backend=cnb 判据核对体（r3.2 平台元数据绑定）纯函数钉：
// event=push 承重件（api_trigger 造绿不作证）、翻页封顶＝不可达、对象缺失跳过、
// 树等放行、三态指引各一例。fetcher 注入，不打真网。
// ---------------------------------------------------------------------------
describe('cnbRecordCredible（event=push 承重件，POO-628 第二批）', () => {
  const good: CnbBuildRecord = { sn: 'cnb-4fe-1kb34dr64', sha: commit, status: 'success', event: 'push' }
  it('push+success+40位sha 才作证', () => {
    expect(cnbRecordCredible(good)).toBe(true)
    // api_trigger 造绿样本：平台对 start-build 强制 event 以 api_trigger 开头。
    expect(cnbRecordCredible({ ...good, event: 'api_trigger' })).toBe(false)
    expect(cnbRecordCredible({ ...good, event: 'api_trigger_web' })).toBe(false)
    expect(cnbRecordCredible({ ...good, status: 'running' })).toBe(false)
    expect(cnbRecordCredible({ ...good, status: 'failure' })).toBe(false)
    expect(cnbRecordCredible({ ...good, sha: 'shortsha' })).toBe(false)
    expect(cnbRecordCredible({ ...good, event: undefined })).toBe(false)
  })
})

describe('extractCnbBuildRecords（响应形状容忍）', () => {
  const record = { sn: 's1', sha: commit, status: 'success', event: 'push' }
  it('收敛到真网实测单一形状（顶层 {hasMore, data:[记录], timestamp}，评审修6）；形状不明＝空列表（fail-closed）', () => {
    expect(extractCnbBuildRecords(JSON.stringify({ hasMore: false, data: [record], timestamp: 1798650651242 }))).toHaveLength(1)
    // 旧多形状兜底（data.list／裸数组）退役：认不出＝空列表 → 查不到 → 拒绝（绝不误判绿）。
    expect(extractCnbBuildRecords(JSON.stringify({ data: { list: [record] } }))).toEqual([])
    expect(extractCnbBuildRecords(JSON.stringify([record]))).toEqual([])
    expect(extractCnbBuildRecords(JSON.stringify({ foo: 'bar' }))).toEqual([])
    expect(extractCnbBuildRecords('<html>502</html>')).toEqual([])
  })
  it('字段别名（buildSn/commitSha/conclusion）也归一', () => {
    const rec = extractCnbBuildRecords(JSON.stringify({ data: [{ buildSn: 'b9', commitSha: commit, conclusion: 'success', eventType: 'push' }] }))
    expect(rec[0]).toEqual({ sn: 'b9', sha: commit, status: 'success', event: 'push' })
  })
})

describe('evaluateCnbGate（树等放行；对象缺失不作证）', () => {
  const tag = 'v1.2.3'
  const tagTree = 'c'.repeat(40)
  const otherTree = 'd'.repeat(40)
  const pushSuccess = (sha: string): CnbBuildRecord => ({ sn: 'sn-1', sha, status: 'success', event: 'push' })

  it('有作证记录树等＝放行，结论行带 sha/sn 与树', () => {
    const verdict = evaluateCnbGate({
      tag,
      tagTree,
      records: [pushSuccess(otherCommit), pushSuccess(commit)],
      treeOf: (sha) => (sha === commit ? tagTree : otherTree),
    })
    expect(verdict.ok).toBe(true)
    if (verdict.ok) {
      expect(verdict.message).toContain(commit.slice(0, 12))
      expect(verdict.message).toContain('sn-1')
      expect(verdict.message).toContain(tagTree)
    }
  })
  it('对象缺失（treeOf=null）的记录不作证跳过；全部不中＝拒绝＋重跑轮次语义在 message 之外由调用方指引', () => {
    const verdict = evaluateCnbGate({
      tag,
      tagTree,
      records: [pushSuccess(otherCommit)],
      treeOf: (sha) => (sha === otherCommit ? null : otherTree), // 对象缺失
    })
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.reason).toBe('no-green-evidence')
      expect(verdict.message).toContain('够格记录 1 条')
    }
    // 事件不对的记录连「够格」都算不上。
    const onlyApiTrigger = evaluateCnbGate({ tag, tagTree, records: [{ ...pushSuccess(commit), event: 'api_trigger' }], treeOf: () => tagTree })
    expect(onlyApiTrigger.ok).toBe(false)
    if (!onlyApiTrigger.ok) expect(onlyApiTrigger.message).toContain('够格记录 0 条')
  })
  it('空记录列表＝查不到（拒绝方向）', () => {
    const verdict = evaluateCnbGate({ tag, tagTree, records: [], treeOf: () => tagTree })
    expect(verdict.ok).toBe(false)
  })
})

describe('fetchCnbBuildRecords（hasMore 终止，评审修6；fetcher 注入）', () => {
  /** 实测信封形状的一页：{hasMore, data, timestamp}。 */
  function envelope(hasMore: boolean, records: Array<Record<string, unknown>>): string {
    return JSON.stringify({ hasMore, data: records, timestamp: 1798650651242 })
  }
  const rec = () => ({ sn: 'cnb-olc-x', sha: 'a'.repeat(40), status: 'success', event: 'push' })

  function fakeFetch(pages: Array<{ body: string } | { httpStatus: number } | { throwBody: boolean }>): {
    impl: CnbFetchLike
    seenUrls: string[]
  } {
    const seenUrls: string[] = []
    let call = 0
    const impl: CnbFetchLike = async (url) => {
      seenUrls.push(url)
      const page = pages[Math.min(call, pages.length - 1)]
      call += 1
      if ('httpStatus' in page) return { ok: false, status: page.httpStatus, text: async () => 'gateway error' }
      if ('throwBody' in page) return { ok: true, status: 200, text: async () => { throw new Error('body stream broke') } }
      return { ok: true, status: 200, text: async () => (page as { body: string }).body }
    }
    return { impl, seenUrls }
  }

  it('hasMore=false 终止（评审修6：页数启发式退役）；查询带 event=push 且逐页递增', async () => {
    const { impl, seenUrls } = fakeFetch([
      { body: envelope(true, [rec(), rec()]) },
      { body: envelope(false, [rec()]) },
    ])
    const result = await fetchCnbBuildRecords(impl, 'tok')
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.records).toHaveLength(3)
      expect(result.pages).toBe(2)
    }
    expect(seenUrls.length).toBe(2)
    expect(seenUrls[0]).toContain('event=push')
    expect(seenUrls[0]).toContain('page=1')
    expect(seenUrls[1]).toContain('page=2')
  })

  it('服务端忽略 pageSize 也无妨：hasMore=true 就继续翻（10 页也不误判截断）', async () => {
    const many = Array.from({ length: 12 }, () => ({ body: envelope(true, [rec()]) }))
    many.push({ body: envelope(false, []) })
    const { impl } = fakeFetch(many)
    const result = await fetchCnbBuildRecords(impl, 'tok')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.pages).toBe(13)
  })

  it('hasMore 恒真＝预算兜底不可达（fail-closed，不拿半份历史判绿）', async () => {
    const endless = Array.from({ length: 50 }, () => ({ body: envelope(true, [rec()]) }))
    const { impl } = fakeFetch(endless)
    const result = await fetchCnbBuildRecords(impl, 'tok', { budgetMs: 0 })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('超出总预算')
  })

  it('HTTP 200 非 JSON 体＝不可达（不是查不到，评审修6 方向翻正）', async () => {
    const { impl } = fakeFetch([{ body: '<html>502 upstream</html>' }])
    const result = await fetchCnbBuildRecords(impl, 'tok')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('不是可解析的 JSON')
  })

  it('响应体读取抛错＝不可达（评审 P2：体读取在 try 内）', async () => {
    const { impl } = fakeFetch([{ throwBody: true }])
    const result = await fetchCnbBuildRecords(impl, 'tok')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('响应体')
  })

  it('HTTP 错误＝不可达（读不到就停，不静默当查不到）', async () => {
    const { impl } = fakeFetch([{ httpStatus: 502 }])
    const result = await fetchCnbBuildRecords(impl, 'tok')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('HTTP 502')
  })
})

// ---------------------------------------------------------------------------
// 评审 P2-5 — 模式分派钉（cloudGateCnbCheck IO 注入，零真网）：enforce 三态
// 拒绝/放行与 shadow 三态只记录；评审 P1-3 — CNB 无绿证仍读 override（机制
// 沿用：有效且树等→放行回显、无效/树不等→拒绝、读不到→不可达口径）。
// ---------------------------------------------------------------------------
describe('cloudGateCnbCheck 模式分派（IO 注入，评审 P2-5/P1-3）', () => {
  const tag = 'v1.2.3'
  const commitSha = 'a'.repeat(40)
  const tagTree = 'c'.repeat(40)
  const otherTree = 'd'.repeat(40)

  interface CapturedIo {
    io: CnbCheckIo
    logs: Array<{ kind: 'error' | 'notice'; title: string; text: string; nextStep?: string }>
    exits: number[]
  }
  function makeIo(opts: {
    pages: Array<{ body?: string; httpStatus?: number; throwBody?: boolean }>
    treeOfSha?: (sha: string) => string | null
    override?: OverrideRead
    token?: string
    gitFails?: boolean
  }): CapturedIo {
    const logs: CapturedIo['logs'] = []
    const exits: number[] = []
    const rec = { sn: 'cnb-olc-pin', sha: commitSha, status: 'success', event: 'push' }
    const bodies = opts.pages.map((p) => ('body' in p ? p.body : ''))
    let call = 0
    const io: CnbCheckIo = {
      log: (kind, title, text, nextStep) => logs.push({ kind, title, text, nextStep }),
      exit: (code) => {
        exits.push(code)
        throw new Error(`EXIT_${code}`)
      },
      fetchImpl: async () => {
        const page = opts.pages[Math.min(call, opts.pages.length - 1)]
        call += 1
        if (page.httpStatus !== undefined) return { ok: false, status: page.httpStatus, text: async () => '' }
        if (page.throwBody) return { ok: true, status: 200, text: async () => { throw new Error('body broke') } }
        return { ok: true, status: 200, text: async () => page.body! }
      },
      gitRun: (args) => {
        if (opts.gitFails) return { exitCode: 128, stdout: '', stderr: 'fatal: bad object' }
        const target = args[2] ?? ''
        if (target.endsWith('^{tree}')) {
          const sha = target.slice(0, 40)
          // 默认解析：tag 提交→tagTree，其余 sha→另一棵树（no-green 夹具的语义基础）。
          const resolved = opts.treeOfSha ? opts.treeOfSha(sha) : sha === commitSha ? tagTree : otherTree
          return resolved === null
            ? { exitCode: 128, stdout: '', stderr: 'fatal: missing object' }
            : { exitCode: 0, stdout: `${resolved}\n`, stderr: '' }
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      readOverride: () => opts.override ?? { kind: 'none' },
    }
    return { io, logs, exits }
  }

  async function run(input: {
    mode: 'shadow' | 'enforce'
    pages: Array<{ body?: string; httpStatus?: number; throwBody?: boolean }>
    treeOfSha?: (sha: string) => string | null
    override?: OverrideRead
    token?: string
    gitFails?: boolean
  }): Promise<{ exits: number[]; logs: CapturedIo['logs'] }> {
    const captured = makeIo(input)
    try {
      await cloudGateCnbCheck({
        mode: input.mode,
        tag,
        commit: commitSha,
        cwd: '/unused',
        token: input.token ?? 'tok',
        remote: 'origin',
        io: captured.io,
      })
    } catch (error) {
      // exit 注入以抛错模拟 process.exit——分派钉只关心 exits 记录。
      if (!(error instanceof Error) || !error.message.startsWith('EXIT_')) throw error
    }
    return { exits: captured.exits, logs: captured.logs }
  }

  const greenPage = { body: JSON.stringify({ hasMore: false, data: [{ sn: 'cnb-olc-pin', sha: commitSha, status: 'success', event: 'push' }], timestamp: 1 }) }
  const noGreenPage = { body: JSON.stringify({ hasMore: false, data: [{ sn: 'cnb-olc-pin', sha: otherCommit, status: 'success', event: 'push' }], timestamp: 1 }) }
  const apiTriggerPage = { body: JSON.stringify({ hasMore: false, data: [{ sn: 'cnb-olc-pin', sha: commitSha, status: 'success', event: 'api_trigger' }], timestamp: 1 }) }

  it('enforce×树等＝exit 0，标题放行＋结论行带翻页数与记录数（评审修6）', async () => {
    const { exits, logs } = await run({ mode: 'enforce', pages: [greenPage] })
    expect(exits).toEqual([])
    expect(logs[0]!.kind).toBe('notice')
    expect(logs[0]!.title).toBe('云门 CNB 树校验通过')
    expect(logs[0]!.text).toContain('翻页 1、记录 1')
  })

  it('enforce×无绿证＝exit 1＋「换提交重跑轮次」指引；api_trigger 造绿不作证', async () => {
    for (const pages of [[noGreenPage], [apiTriggerPage]]) {
      const { exits, logs } = await run({ mode: 'enforce', pages })
      expect(exits).toEqual([1])
      expect(logs[0]!.kind).toBe('error')
      expect(logs[0]!.nextStep).toContain('换提交重跑 CNB 轮次')
    }
  })

  it('enforce×不可达（HTTP 502）＝exit 1＋「重跑本 job」指引', async () => {
    const { exits, logs } = await run({ mode: 'enforce', pages: [{ httpStatus: 502 }] })
    expect(exits).toEqual([1])
    expect(logs[0]!.nextStep).toBe('这是「读不到」不是「没绿」：多半是网络抖动，重跑本 job（Re-run failed jobs），不要改任何东西。')
  })

  it('enforce×体读取抛错＝exit 1（不可达口径，评审 P2-4 上半）', async () => {
    const { exits } = await run({ mode: 'enforce', pages: [{ throwBody: true }] })
    expect(exits).toEqual([1])
  })

  it('enforce×未配 token＝exit 1＋配 token 单独指引', async () => {
    const { exits, logs } = await run({ mode: 'enforce', pages: [greenPage], token: '' })
    expect(exits).toEqual([1])
    expect(logs[0]!.nextStep).toContain('repo-cnb-history:r')
  })

  it('enforce×对象缺失（不作证）无其余绿证＝exit 1', async () => {
    const { exits } = await run({ mode: 'enforce', pages: [greenPage], treeOfSha: () => null })
    expect(exits).toEqual([1])
  })

  for (const mode of ['shadow'] as const) {
    it(`${mode}×树等＝exit 0（notice 只记录）`, async () => {
      const { exits, logs } = await run({ mode, pages: [greenPage] })
      expect(exits).toEqual([])
      expect(logs[0]!.kind).toBe('notice')
      expect(logs[0]!.title).toContain('shadow 只记录')
    })
    it(`${mode}×无绿证＝exit 0（notice 只记录＋换提交指引）`, async () => {
      const { exits, logs } = await run({ mode, pages: [noGreenPage] })
      expect(exits).toEqual([])
      expect(logs[0]!.kind).toBe('notice')
      expect(logs[0]!.nextStep).toContain('换提交重跑 CNB 轮次')
    })
    it(`${mode}×不可达＝exit 0（notice 只记录）`, async () => {
      const { exits, logs } = await run({ mode, pages: [{ httpStatus: 502 }] })
      expect(exits).toEqual([])
      expect(logs[0]!.kind).toBe('notice')
      expect(logs[0]!.title).toContain('shadow 只记录')
    })
  }

  it('评审 P1-3：CNB 无绿证＋有效 override（期望树等）→ 放行并回显标注', async () => {
    const override: OverrideRead = {
      kind: 'ok',
      override: { ref: 'refs/release/gate-override/v1.2.3', approver: '用户（会话代推）', reason: '云端失联，用户明说放行', expectedTree: tagTree },
    }
    const { exits, logs } = await run({ mode: 'enforce', pages: [noGreenPage], override })
    expect(exits).toEqual([])
    const text = logs.map((l) => l.text).join('\n')
    expect(text).toContain('按 gate-override 放行')
    expect(text).toContain('用户（会话代推）')
    expect(text).toContain('云端失联，用户明说放行')
  })

  it('评审 P1-3：override 期望树≠tag 树＝拒绝（enforce exit 1）', async () => {
    const override: OverrideRead = {
      kind: 'ok',
      override: { ref: 'refs/release/gate-override/v1.2.3', approver: '用户', reason: 'x', expectedTree: otherTree },
    }
    const { exits, logs } = await run({ mode: 'enforce', pages: [noGreenPage], override })
    expect(exits).toEqual([1])
    expect(logs[0]!.text).toContain('不能挪用')
  })

  it('评审 P1-3：override 标注无效＝拒绝（enforce exit 1）', async () => {
    const { exits } = await run({ mode: 'enforce', pages: [noGreenPage], override: { kind: 'invalid', message: '缺 approver 字段' } })
    expect(exits).toEqual([1])
  })

  it('评审 P1-3：shadow×无绿证＋override 读不到＝exit 0（notice）', async () => {
    const { exits, logs } = await run({ mode: 'shadow', pages: [noGreenPage], override: { kind: 'unreadable', message: 'fetch 失败' } })
    expect(exits).toEqual([])
    expect(logs[0]!.kind).toBe('notice')
  })
})
