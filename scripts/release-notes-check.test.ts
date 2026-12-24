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

// The CLI as the release workflow runs it, against a scratch repo that
// mirrors the lane's real shape: a squash release commit tagged v9.9.9 on
// main, plus the surviving release branch (byte-identical tree) whose
// per-card commits carry the attribution the squash destroyed.
const script = join(import.meta.dir, 'release-notes-check.ts')
let repo = ''
let notesFile = ''
const commit: Record<string, string> = {}

function git(args: string[]): string {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
  })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

function writeCommit(message: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(repo, name, '..'), { recursive: true })
    writeFileSync(join(repo, name), content)
  }
  git(['add', '-A'])
  git(['commit', '-m', message])
}

function runCli(args: string[], env: Record<string, string> = {}): {
  status: number
  stdout: string
  stderr: string
} {
  const result = spawnSync('bun', [script, 'check', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
  })
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'polo-notes-check-'))
  notesFile = join(repo, 'notes.txt')
  git(['init', '-q', '-b', 'main', repo])
  git(['config', 'user.email', 'gate@example.com'])
  git(['config', 'user.name', 'gate'])
  writeCommit('base', { 'base.txt': 'base\n' })
  commit.base = git(['rev-parse', 'HEAD']).trim()

  // The release branch: one per-card commit (the manifest's attribution
  // source), tree = base + feature-a.ts.
  git(['checkout', '-q', '-b', 'release/pre-v9.9.9'])
  writeCommit('POO-101: 清单功能第一班——feature a 落地', { 'feature-a.ts': 'feature a (POO-101)\n' })
  git(['checkout', '-q', 'main'])

  // Squash onto main with the over-claiming notes the lane would write, then
  // tag (lightweight, exactly like git-flow-release-finish).
  git(['merge', '--squash', 'release/pre-v9.9.9'])
  git(['commit', '-m', 'release: v9.9.9 - first train（POO-101/102）'])
  commit.release = git(['rev-parse', 'HEAD']).trim()
  git(['tag', 'v9.9.9'])

  // A second release whose only claim is verified through diff content: the
  // squashed feature-b.ts cites POO-201 in its added lines and the release
  // branch is gone (as after lane_drop_branch).
  writeCommit('release: v9.9.10 - second train（POO-201）', { 'feature-b.ts': 'feature b cites POO-201 in code\n' })
  commit.release2 = git(['rev-parse', 'HEAD']).trim()
  git(['tag', 'v9.9.10'])
})

afterAll(() => {
  if (repo !== '') rmSync(repo, { recursive: true, force: true })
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

  it('returns empty for a notes text without card references', () => {
    expect(extractCardRefs('v9.9.9 — 旧格式说明，只有一句话')).toEqual([])
    expect(extractCardRefs('merge POO-488/feat/web-search-providers 分支名不带卡号')).toEqual(['POO-488'])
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
  it('verifies by subject attribution, by diff content, and lists the rest missing', () => {
    const verdict = reconcileCards({
      cards: ['POO-101', 'POO-201', 'POO-999'],
      diffFiles: ['feature-a.ts', 'feature-b.ts'],
      commits: [{ subject: 'POO-101: feature a', files: ['feature-a.ts'] }],
      diffAddedText: '+feature b cites POO-201 in code\n',
    })
    expect(verdict.verified['POO-101']).toEqual(['feature-a.ts'])
    expect(verdict.verified['POO-201']).toEqual(['(diff 内容引用)'])
    expect(verdict.missing).toEqual(['POO-999'])
  })

  it('does not let branch commits vouch for files outside the release diff', () => {
    const verdict = reconcileCards({
      cards: ['POO-101'],
      diffFiles: ['unrelated.txt'],
      commits: [{ subject: 'POO-101: feature a', files: ['feature-a.ts'] }],
      diffAddedText: '',
    })
    expect(verdict.missing).toEqual(['POO-101'])
  })
})

describe('release-notes-check CLI (RB-03)', () => {
  // Built per call: beforeAll populates `commit` only when it runs.
  const laneArgs = (): string[] => ['--tag', 'v9.9.9', '--commit', commit.release, '--remote', 'origin']

  it('blocks notes that claim a card the train does not carry, listing it (default notes = tag message)', () => {
    const result = runCli(laneArgs())
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('发布说明对账未通过')
    expect(result.stderr).toContain('POO-102') // claimed by POO-101/102 shorthand, absent from the diff
    expect(result.stderr).not.toContain('POO-101、')
    expect(result.stderr).toContain(RELEASE_NOTES_MISSING_NEXT_STEP.slice(0, 20))
  })

  it('annotates the refusal for GitHub Actions with the missing card in the annotation', () => {
    const result = runCli(laneArgs(), { GITHUB_ACTIONS: 'true' })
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

  it('passes when the notes match the train', () => {
    writeFileSync(notesFile, 'release: v9.9.9 - first train（POO-101）\n')
    const result = runCli([...laneArgs(), '--notes-file', notesFile])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('发布说明对账通过')
    expect(result.stdout).toContain('POO-101')
    expect(result.stdout).toContain('release/pre-v9.9.9') // attribution via the intact release branch
  })

  it('passes old-format notes without any card references', () => {
    writeFileSync(notesFile, 'release: v9.9.9 - 旧格式说明一句话\n')
    const result = runCli([...laneArgs(), '--notes-file', notesFile])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('旧格式')
  })

  it('verifies a claim through diff content alone when the release branch is gone', () => {
    writeFileSync(notesFile, 'release: v9.9.10 - second train（POO-201）\n')
    const result = runCli([
      '--tag',
      'v9.9.10',
      '--commit',
      commit.release2,
      '--notes-file',
      notesFile,
    ])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('发布说明对账通过')
  })

  it('skips visibly when the repository switch is off', () => {
    const config = join(repo, 'lane-off.json')
    writeFileSync(config, JSON.stringify({ version: 1, enabled: false }))
    const result = runCli([...laneArgs(), '--config', config])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('发号器已关闭')
  })

  it('fails closed on an unreadable commit instead of passing', () => {
    const result = runCli(['--tag', 'v9.9.9', '--commit', 'not-a-sha'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('发布说明对账未通过')
  })
})
