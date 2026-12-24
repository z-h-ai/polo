import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  extractCardRefs,
  parseCommitSubjectsAndFiles,
  reconcileCards,
  RELEASE_NOTES_MISSING_NEXT_STEP,
} from './release-notes-check'

// Two scratch repos mirroring the lane's real shapes (POO-492 review):
//
// `repo` — clean calibration history. v9.9.9 squash-releases POO-101 with its
// release branch intact; v9.9.10 releases POO-201 through its own branch.
// The replay over these tags reconciles clean, so a current refusal is a
// HARD block (exit 1).
//
// `dirtyRepo` — one "history-distortion" tag (v8.8.2 claims POO-401 with no
// attributable content), so the calibration replay stays dirty and the gate
// runs in hint mode: refusals become warnings with exit 0.
const script = join(import.meta.dir, 'release-notes-check.ts')
const repos: string[] = []
const commit: Record<string, string> = {}
const dirtyCommit: Record<string, string> = {}
let repo = ''
let dirtyRepo = ''
let notesFile = ''

function git(inRepo: string, args: string[]): string {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: inRepo,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
  })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

function writeCommit(inRepo: string, message: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(inRepo, name, '..'), { recursive: true })
    writeFileSync(join(inRepo, name), content)
  }
  git(inRepo, ['add', '-A'])
  git(inRepo, ['commit', '-m', message])
}

function runCli(
  inRepo: string,
  args: string[],
  env: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('bun', [script, 'check', ...args], {
    cwd: inRepo,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
  })
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}

function runReplayCli(inRepo: string): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('bun', [script, 'replay'], {
    cwd: inRepo,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
  })
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}

/** Fixture lane config so CLI tests never read the real repo's switch (P2-15). */
function writeLaneOn(inRepo: string): string {
  const config = join(inRepo, 'lane-on.json')
  writeFileSync(config, JSON.stringify({ version: 1, enabled: true }))
  return config
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'polo-notes-check-'))
  repos.push(repo)
  notesFile = join(repo, 'notes.txt')
  writeLaneOn(repo)
  git(repo, ['init', '-q', '-b', 'main', repo])
  git(repo, ['config', 'user.email', 'gate@example.com'])
  git(repo, ['config', 'user.name', 'gate'])
  writeCommit(repo, 'base', { 'base.txt': 'base\n' })
  commit.base = git(repo, ['rev-parse', 'HEAD']).trim()

  // The release branch: one per-card commit (the manifest's attribution
  // source), tree = base + feature-a.ts.
  git(repo, ['checkout', '-q', '-b', 'release/pre-v9.9.9'])
  writeCommit(repo, 'POO-101: 清单功能第一班——feature a 落地', { 'feature-a.ts': 'feature a (POO-101)\n' })
  git(repo, ['checkout', '-q', 'main'])

  // Squash onto main, then tag (lightweight, exactly like
  // git-flow-release-finish). The tag message claims only what the branch can
  // attribute — the calibration replay must stay clean.
  git(repo, ['merge', '--squash', 'release/pre-v9.9.9'])
  git(repo, ['commit', '-m', 'release: v9.9.9 - first train（POO-101）'])
  commit.release = git(repo, ['rev-parse', 'HEAD']).trim()
  git(repo, ['tag', 'v9.9.9'])

  // A second release with its own branch, so its claim (POO-201) attributes
  // through the branch's commit subject. The file content also cites
  // POO-202 — which NO commit claims, pinning that diff text alone vouches
  // for nothing (review P0-3).
  writeCommit(repo, 'release: v9.9.10 - second train（POO-201）', {
    'feature-b.ts': 'feature b cites POO-201 and POO-202 in code\n',
  })
  commit.release2 = git(repo, ['rev-parse', 'HEAD']).trim()
  git(repo, ['branch', 'release/pre-v9.9.10'])
  git(repo, ['tag', 'v9.9.10'])

  // The dirty repo: v8.8.2's notes claim POO-401 but its diff carries no
  // attributable card work (the history-distortion case), so the calibration
  // replay stays dirty and the gate degrades to hint mode.
  dirtyRepo = mkdtempSync(join(tmpdir(), 'polo-notes-check-dirty-'))
  repos.push(dirtyRepo)
  writeLaneOn(dirtyRepo)
  git(dirtyRepo, ['init', '-q', '-b', 'main', dirtyRepo])
  git(dirtyRepo, ['config', 'user.email', 'gate@example.com'])
  git(dirtyRepo, ['config', 'user.name', 'gate'])
  writeCommit(dirtyRepo, 'release: v8.8.1 - old format', { 'a.txt': 'a\n' })
  dirtyCommit.release1 = git(dirtyRepo, ['rev-parse', 'HEAD']).trim()
  git(dirtyRepo, ['tag', 'v8.8.1'])
  writeCommit(dirtyRepo, 'release: v8.8.2 - ghost train（POO-401）', { 'b.txt': 'no card commits here\n' })
  dirtyCommit.release2 = git(dirtyRepo, ['rev-parse', 'HEAD']).trim()
  git(dirtyRepo, ['tag', 'v8.8.2'])
  writeCommit(dirtyRepo, 'release: v8.8.3 - third train（POO-402）', { 'c.txt': 'c\n' })
  dirtyCommit.release3 = git(dirtyRepo, ['rev-parse', 'HEAD']).trim()
  git(dirtyRepo, ['branch', 'release/pre-v8.8.3'])
  git(dirtyRepo, ['tag', 'v8.8.3'])
})

afterAll(() => {
  for (const path of repos) rmSync(path, { recursive: true, force: true })
})

describe('extractCardRefs', () => {
  it('extracts unique refs and expands the POO-481/482 shorthand', () => {
    expect(extractCardRefs('首班（POO-101/102）+ 显式 POO-344 与 POL-12')).toEqual([
      'POO-101',
      'POO-102',
      'POO-344',
      'POL-12',
    ])
    expect(extractCardRefs('重复 POO-101 与 POO-101')).toEqual(['POO-101'])
  })

  it('ignores tokens that are not this project card prefix (P0-5)', () => {
    expect(extractCardRefs('GPT-6 与 GLM-5、CTX-04 都不是卡号')).toEqual([])
    expect(extractCardRefs('model X-1 与 foo-BAR-123 也不是')).toEqual([])
  })

  it('takes only the card segment from a branch name like POO-488/feat/x', () => {
    // The `/feat` suffix is not a numeric shorthand segment, so exactly one
    // ref comes out: the card ID itself.
    expect(extractCardRefs('merge POO-488/feat/web-search-providers 分支名带卡号段')).toEqual(['POO-488'])
  })

  it('returns empty for a notes text without card references', () => {
    expect(extractCardRefs('v9.9.9 — 旧格式说明，只有一句话')).toEqual([])
  })
})

describe('parseCommitSubjectsAndFiles', () => {
  it('splits NUL-separated entries into subjects with their files', () => {
    const entries = parseCommitSubjectsAndFiles('\u0000POO-101: fix\nfeature-a.ts\n\u0000merge\n')
    expect(entries).toEqual([
      { subject: 'POO-101: fix', files: ['feature-a.ts'] },
      { subject: 'merge', files: [] },
    ])
  })
})

describe('reconcileCards', () => {
  it('verifies by subject attribution only, and lists the rest missing', () => {
    // POO-201 is cited inside the diff text but no commit claims it: without
    // the diff-text fallback (review P0-3) it is missing.
    const verdict = reconcileCards({
      cards: ['POO-101', 'POO-201', 'POO-999'],
      diffFiles: ['feature-a.ts', 'feature-b.ts'],
      commits: [{ subject: 'POO-101: feature a', files: ['feature-a.ts'] }],
    })
    expect(verdict.verified['POO-101']).toEqual(['feature-a.ts'])
    expect(verdict.missing).toEqual(['POO-201', 'POO-999'])
  })

  it('does not let branch commits vouch for files outside the release diff', () => {
    const verdict = reconcileCards({
      cards: ['POO-101'],
      diffFiles: ['unrelated.txt'],
      commits: [{ subject: 'POO-101: feature a', files: ['feature-a.ts'] }],
    })
    expect(verdict.missing).toEqual(['POO-101'])
  })
})

describe('release-notes-check CLI (RB-03)', () => {
  // Every case passes the fixture lane config (enabled: true) so the real
  // repo's `.release-lane.json` switch can never flip these tests (P2-15).
  const laneArgs = (extra: string[] = []): string[] => [
    '--config', join(repo, 'lane-on.json'),
    '--base', commit.base,
    ...extra,
  ]

  it('passes when the notes match the train (default notes = tag message)', () => {
    const result = runCli(repo, laneArgs(['--tag', 'v9.9.9', '--commit', commit.release]))
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('发布说明对账通过')
    expect(result.stdout).toContain('POO-101')
    expect(result.stdout).toContain('release/pre-v9.9.9') // attribution via the intact release branch
  })

  it('blocks notes that claim a card the train does not carry, listing it', () => {
    writeFileSync(notesFile, 'release: v9.9.9 - first train（POO-101/102）\n')
    const result = runCli(repo, laneArgs(['--tag', 'v9.9.9', '--commit', commit.release, '--notes-file', notesFile]))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('发布说明对账未通过')
    expect(result.stderr).toContain('POO-102') // claimed by POO-101/102 shorthand, absent from the diff
    expect(result.stderr).not.toContain('POO-101')
    expect(result.stderr).toContain(RELEASE_NOTES_MISSING_NEXT_STEP.slice(0, 20))
  })

  it('never lets diff text vouch for a card, even with a clean replay (P0-3)', () => {
    // POO-202 appears in the added diff content of feature-b.ts but no commit
    // subject claims it; the old fallback passed this, the gate must refuse.
    writeFileSync(notesFile, 'release: v9.9.10 - second train（POO-202）\n')
    const result = runCli(repo, laneArgs(['--tag', 'v9.9.10', '--commit', commit.release2, '--notes-file', notesFile]))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('POO-202')
  })

  it('annotates the refusal for GitHub Actions with the missing card in the annotation', () => {
    writeFileSync(notesFile, 'release: v9.9.9 - first train（POO-101/102）\n')
    const result = runCli(
      repo,
      laneArgs(['--tag', 'v9.9.9', '--commit', commit.release, '--notes-file', notesFile]),
      { GITHUB_ACTIONS: 'true' },
    )
    expect(result.status).toBe(1)
    const lines = result.stdout.trim().split('\n')
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) expect(line.startsWith('::')).toBe(true)
    expect(result.stdout).toContain('::error title=发布说明对账未通过::')
    expect(result.stdout).toContain('POO-102')
    // The error annotation is one physical line: no raw newline may ride inside it.
    const errorLines = result.stdout.trim().split('\n').filter((line) => line.startsWith('::error '))
    expect(errorLines).toHaveLength(1)
    expect(result.stdout).not.toContain('\n  下一步')
  })

  it('passes old-format notes without any card references', () => {
    writeFileSync(notesFile, 'release: v9.9.9 - 旧格式说明一句话\n')
    const result = runCli(repo, laneArgs(['--tag', 'v9.9.9', '--commit', commit.release, '--notes-file', notesFile]))
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('旧格式')
  })

  it('degrades to a hint with exit 0 while the calibration replay is dirty (P0-4)', () => {
    writeFileSync(notesFile, 'release: v8.8.3 - third train（POO-999）\n')
    const result = runCli(
      dirtyRepo,
      [
        '--config', join(dirtyRepo, 'lane-on.json'),
        '--tag', 'v8.8.3',
        '--commit', dirtyCommit.release3,
        '--base', dirtyCommit.release2,
        '--notes-file', notesFile,
      ],
    )
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('发布说明对账（提示模式）')
    expect(result.stderr).toContain('对账为提示模式：历史回放 1 拦 1 过 0')
    expect(result.stderr).toContain('POO-999') // this run's unattributed card, reported as a reminder
    expect(result.stderr).toContain('v8.8.2') // the history tag that keeps hint mode on
  })

  it('emits a ::warning annotation in hint mode for GitHub Actions', () => {
    writeFileSync(notesFile, 'release: v8.8.3 - third train（POO-999）\n')
    const result = runCli(
      dirtyRepo,
      [
        '--config', join(dirtyRepo, 'lane-on.json'),
        '--tag', 'v8.8.3',
        '--commit', dirtyCommit.release3,
        '--base', dirtyCommit.release2,
        '--notes-file', notesFile,
      ],
      { GITHUB_ACTIONS: 'true' },
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('::warning title=发布说明对账（提示模式）::')
    expect(result.stdout).toContain('历史回放 1 拦 1 过 0')
    const warningLines = result.stdout.trim().split('\n').filter((line) => line.startsWith('::warning '))
    expect(warningLines).toHaveLength(1)
    expect(result.stdout).not.toContain('\n  下一步')
  })

  it('degrades with a clear reason when the predecessor tag is missing (bootstrap)', () => {
    // Empty --base is what the workflow passes when the contract preflight
    // has no previous_tag: say so and downgrade to hint mode, never guess a
    // baseline and never block.
    writeFileSync(notesFile, 'release: v9.9.9 - first train（POO-999）\n')
    const result = runCli(
      repo,
      ['--config', join(repo, 'lane-on.json'), '--tag', 'v9.9.9', '--commit', commit.release, '--base', '', '--notes-file', notesFile],
    )
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('发布说明对账（提示模式）')
    expect(result.stderr).toContain('读不到线上前序版本 tag')
  })

  it('skips visibly when the repository switch is off', () => {
    const config = join(repo, 'lane-off.json')
    writeFileSync(config, JSON.stringify({ version: 1, enabled: false }))
    const result = runCli(repo, ['--config', config, '--tag', 'v9.9.9', '--commit', commit.release])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('发号器已关闭')
  })

  it('fails closed on an unreadable commit instead of passing', () => {
    const result = runCli(repo, [
      '--config', join(repo, 'lane-on.json'),
      '--tag', 'v9.9.9', '--commit', 'not-a-sha',
    ])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('发布说明对账未通过')
  })
})

describe('release-notes-check replay subcommand (P0-4 evidence)', () => {
  it('reports per-tag verdicts and the 拦/过 summary, read-only', () => {
    const result = runReplayCli(dirtyRepo)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('回放 v8.8.2（基线 v8.8.1）：拦——POO-401')
    expect(result.stdout).toContain('历史回放 2 拦 1 过 1')
    // Read-only: the replay created no commits and touched no refs.
    const head = git(dirtyRepo, ['rev-parse', 'HEAD']).trim()
    expect(head).toBe(dirtyCommit.release3)
  })

  it('reconciles the clean fixture history with zero blocked tags', () => {
    const result = runReplayCli(repo)
    expect(result.status).toBe(0)
    // v9.9.9 has no predecessor (skipped), v9.9.10 passes through its branch.
    expect(result.stdout).toContain('跳过')
    expect(result.stdout).toContain('回放 v9.9.10（基线 v9.9.9）：过（POO-201 全部归组）')
    expect(result.stdout).toContain('历史回放 1 拦 0 过 1')
  })
})
