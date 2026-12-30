import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  extractCardRefs,
  parseCommitSubjectsAndFiles,
  readConfirmedDistortionTags,
  reconcileCards,
  RELEASE_NOTES_MISSING_NEXT_STEP,
} from './release-notes-check'

// Scratch repos mirroring the lane's real shapes (POO-492 review, round 2):
//
// `repo` — clean calibration history. v9.9.9 squash-releases POO-101 with its
// release branch intact; v9.9.10 releases POO-201 through its own pre-tag
// branch commit. The replay over these tags reconciles clean, so a current
// refusal is a HARD block (exit 1).
//
// `dirtyRepo` — one "history-distortion" tag (v8.8.2 claims POO-401 through a
// branch that EXISTS but touches nothing in the release diff), so the
// calibration replay stays dirty and the gate runs in hint mode: refusals
// become warnings with exit 0.
//
// `branchlessRepo` — v7.7.2 claims POO-501 with the release branch DELETED:
// the replay marks it skipped (undeterminable, round 2 P1b), never blocked.
//
// `guardRepo` — every replayed tag is skipped or old-format, so the replay has
// no subject-attribution pass: a current refusal must degrade to a hint
// ("empty replay is not clean history", round 2 P1b-e), never hard-block.
//
// Branch commits carry a pinned past committer date so the round 2 P2-5 time
// filter (branch commits must strictly precede the tag commit) holds
// deterministically — same-second fixture commits are excluded by design.
const PAST_DATES = { GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' }
const script = join(import.meta.dir, 'release-notes-check.ts')
const repos: string[] = []
const commit: Record<string, string> = {}
const dirtyCommit: Record<string, string> = {}
const branchlessCommit: Record<string, string> = {}
const guardCommit: Record<string, string> = {}
let repo = ''
let dirtyRepo = ''
let branchlessRepo = ''
let guardRepo = ''
let preIssueRepo = ''
let lateCardRepo = ''
let notesFile = ''

function git(inRepo: string, args: string[], extraEnv: Record<string, string> = {}): string {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: inRepo,
    encoding: 'utf8',
    // POO-579 U1 复审条目 10：密封 env 成对透传隔离变量与守卫标记。
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR ?? '', POLO_AI_REAL_CONFIG_GUARD: process.env.POLO_AI_REAL_CONFIG_GUARD ?? '', ...extraEnv },
  })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

function writeCommit(
  inRepo: string,
  message: string,
  files: Record<string, string>,
  extraEnv: Record<string, string> = {},
): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(inRepo, name, '..'), { recursive: true })
    writeFileSync(join(inRepo, name), content)
  }
  git(inRepo, ['add', '-A'])
  git(inRepo, ['commit', '-m', message], extraEnv)
}

function runCli(
  inRepo: string,
  args: string[],
  env: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('bun', [script, 'check', ...args], {
    cwd: inRepo,
    encoding: 'utf8',
    // POO-579 U1 复审条目 10：密封 env 成对透传隔离变量与守卫标记。
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR ?? '', POLO_AI_REAL_CONFIG_GUARD: process.env.POLO_AI_REAL_CONFIG_GUARD ?? '', ...env },
  })
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}

function runReplayCli(inRepo: string, extraArgs: string[] = []): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('bun', [script, 'replay', ...extraArgs], {
    cwd: inRepo,
    encoding: 'utf8',
    // POO-579 U1：密封 env 也透传隔离变量（preload 已设的一次性配置目录）与守卫标记（复审条目 10）。
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR ?? '', POLO_AI_REAL_CONFIG_GUARD: process.env.POLO_AI_REAL_CONFIG_GUARD ?? '' },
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
  writeCommit(repo, 'POO-101: 清单功能第一班——feature a 落地', { 'feature-a.ts': 'feature a (POO-101)\n' }, PAST_DATES)
  git(repo, ['checkout', '-q', 'main'])

  // Squash onto main, then tag (lightweight, exactly like
  // git-flow-release-finish). The tag message claims only what the branch can
  // attribute — the calibration replay must stay clean.
  git(repo, ['merge', '--squash', 'release/pre-v9.9.9'])
  git(repo, ['commit', '-m', 'release: v9.9.9 - first train（POO-101）'])
  commit.release = git(repo, ['rev-parse', 'HEAD']).trim()
  git(repo, ['tag', 'v9.9.9'])

  // A second release with its own pre-tag branch commit, so its claim (POO-201)
  // attributes through the branch's commit subject. The file content also
  // cites POO-202 — which NO commit claims, pinning that diff text alone
  // vouches for nothing (review P0-3).
  git(repo, ['checkout', '-q', '-b', 'release/pre-v9.9.10'])
  writeCommit(
    repo,
    'POO-201: 清单功能第二班——feature b 落地',
    { 'feature-b.ts': 'feature b cites POO-201 and POO-202 in code\n' },
    PAST_DATES,
  )
  git(repo, ['checkout', '-q', 'main'])
  writeCommit(repo, 'release: v9.9.10 - second train（POO-201）', {
    'feature-b.ts': 'feature b cites POO-201 and POO-202 in code\n',
  })
  commit.release2 = git(repo, ['rev-parse', 'HEAD']).trim()
  git(repo, ['tag', 'v9.9.10'])

  // The dirty repo: v8.8.2's notes claim POO-401 and its release branch
  // EXISTS, but its only branch commit touches a file outside the release
  // diff — nothing attributes, so the calibration replay stays dirty (an
  // adjudicated-distortion shape, not an undeterminable skip) and the gate
  // degrades to hint mode.
  dirtyRepo = mkdtempSync(join(tmpdir(), 'polo-notes-check-dirty-'))
  repos.push(dirtyRepo)
  writeLaneOn(dirtyRepo)
  git(dirtyRepo, ['init', '-q', '-b', 'main', dirtyRepo])
  git(dirtyRepo, ['config', 'user.email', 'gate@example.com'])
  git(dirtyRepo, ['config', 'user.name', 'gate'])
  writeCommit(dirtyRepo, 'release: v8.8.1 - old format', { 'a.txt': 'a\n' })
  dirtyCommit.release1 = git(dirtyRepo, ['rev-parse', 'HEAD']).trim()
  git(dirtyRepo, ['tag', 'v8.8.1'])
  git(dirtyRepo, ['checkout', '-q', '-b', 'release/pre-v8.8.2'])
  writeCommit(dirtyRepo, 'POO-401: 幽灵班次——改动走了别的车', { 'ghost.txt': 'ghost\n' }, PAST_DATES)
  git(dirtyRepo, ['checkout', '-q', 'main'])
  writeCommit(dirtyRepo, 'release: v8.8.2 - ghost train（POO-401）', { 'b.txt': 'no card commits here\n' })
  dirtyCommit.release2 = git(dirtyRepo, ['rev-parse', 'HEAD']).trim()
  git(dirtyRepo, ['tag', 'v8.8.2'])
  git(dirtyRepo, ['checkout', '-q', '-b', 'release/pre-v8.8.3'])
  writeCommit(dirtyRepo, 'POO-402: 第三班——c 落地', { 'c.txt': 'c (POO-402)\n' }, PAST_DATES)
  git(dirtyRepo, ['checkout', '-q', 'main'])
  writeCommit(dirtyRepo, 'release: v8.8.3 - third train（POO-402）', { 'c.txt': 'c (POO-402)\n' })
  dirtyCommit.release3 = git(dirtyRepo, ['rev-parse', 'HEAD']).trim()
  git(dirtyRepo, ['tag', 'v8.8.3'])
  // A fourth release that passes cleanly, so a check of v8.8.3 still has a
  // calibrated replay after v8.8.2 is excluded (the confirmed-list tests).
  git(dirtyRepo, ['checkout', '-q', '-b', 'release/pre-v8.8.4'])
  writeCommit(dirtyRepo, 'POO-403: 第四班——d 落地', { 'd.txt': 'd (POO-403)\n' }, PAST_DATES)
  git(dirtyRepo, ['checkout', '-q', 'main'])
  writeCommit(dirtyRepo, 'release: v8.8.4 - fourth train（POO-403）', { 'd.txt': 'd (POO-403)\n' })
  dirtyCommit.release4 = git(dirtyRepo, ['rev-parse', 'HEAD']).trim()
  git(dirtyRepo, ['tag', 'v8.8.4'])

  // The branchless repo: v7.7.2 claims POO-501 with the release branch never
  // created (the issuer deletes branches on finish) — skipped, not blocked.
  branchlessRepo = mkdtempSync(join(tmpdir(), 'polo-notes-check-branchless-'))
  repos.push(branchlessRepo)
  writeLaneOn(branchlessRepo)
  git(branchlessRepo, ['init', '-q', '-b', 'main', branchlessRepo])
  git(branchlessRepo, ['config', 'user.email', 'gate@example.com'])
  git(branchlessRepo, ['config', 'user.name', 'gate'])
  writeCommit(branchlessRepo, 'release: v7.7.1 - old format', { 'a.txt': 'a\n' })
  branchlessCommit.release1 = git(branchlessRepo, ['rev-parse', 'HEAD']).trim()
  git(branchlessRepo, ['tag', 'v7.7.1'])
  writeCommit(branchlessRepo, 'release: v7.7.2 - branch deleted（POO-501）', { 'b.txt': 'b\n' })
  branchlessCommit.release2 = git(branchlessRepo, ['rev-parse', 'HEAD']).trim()
  git(branchlessRepo, ['tag', 'v7.7.2'])
  git(branchlessRepo, ['checkout', '-q', '-b', 'release/pre-v7.7.3'])
  writeCommit(branchlessRepo, 'POO-502: 第三班——c 落地', { 'c.txt': 'c (POO-502)\n' }, PAST_DATES)
  git(branchlessRepo, ['checkout', '-q', 'main'])
  writeCommit(branchlessRepo, 'release: v7.7.3 - third train（POO-502）', { 'c.txt': 'c (POO-502)\n' })
  branchlessCommit.release3 = git(branchlessRepo, ['rev-parse', 'HEAD']).trim()
  git(branchlessRepo, ['tag', 'v7.7.3'])

  // The guard repo: the only replayable tag is old-format, so the replay has
  // no subject-attribution pass; v6.6.3 claims POO-601 through a branch whose
  // commit touches nothing in the diff, and the check must degrade (empty
  // replay is not clean history), never hard-block.
  guardRepo = mkdtempSync(join(tmpdir(), 'polo-notes-check-guard-'))
  repos.push(guardRepo)
  writeLaneOn(guardRepo)
  git(guardRepo, ['init', '-q', '-b', 'main', guardRepo])
  git(guardRepo, ['config', 'user.email', 'gate@example.com'])
  git(guardRepo, ['config', 'user.name', 'gate'])
  writeCommit(guardRepo, 'release: v6.6.1 - old format', { 'a.txt': 'a\n' })
  guardCommit.release1 = git(guardRepo, ['rev-parse', 'HEAD']).trim()
  git(guardRepo, ['tag', 'v6.6.1'])
  writeCommit(guardRepo, 'release: v6.6.2 - old format again', { 'b.txt': 'b\n' })
  guardCommit.release2 = git(guardRepo, ['rev-parse', 'HEAD']).trim()
  git(guardRepo, ['tag', 'v6.6.2'])
  git(guardRepo, ['checkout', '-q', '-b', 'release/pre-v6.6.3'])
  writeCommit(guardRepo, 'POO-601: 幽灵班次——改动不在差异里', { 'ghost.txt': 'ghost\n' }, PAST_DATES)
  git(guardRepo, ['checkout', '-q', 'main'])
  writeCommit(guardRepo, 'release: v6.6.3 - ghost train（POO-601）', { 'c.txt': 'c\n' })
  guardCommit.release3 = git(guardRepo, ['rev-parse', 'HEAD']).trim()
  git(guardRepo, ['tag', 'v6.6.3'])

  // The pre-issuance repo (POO-593 U6): v5.5.0 is an old-format bootstrap
  // tag, v5.5.1 a calibrated squash release with its branch intact, and the
  // CURRENT train (v5.5.2) is squash-merged onto main but NOT tagged — the
  // exact state the content guard sees right before the issuer commits and
  // tags. Its tree object stands in for the guard's `git write-tree`.
  preIssueRepo = mkdtempSync(join(tmpdir(), 'polo-notes-check-preissue-'))
  repos.push(preIssueRepo)
  writeLaneOn(preIssueRepo)
  git(preIssueRepo, ['init', '-q', '-b', 'main', preIssueRepo])
  git(preIssueRepo, ['config', 'user.email', 'gate@example.com'])
  git(preIssueRepo, ['config', 'user.name', 'gate'])
  writeCommit(preIssueRepo, 'release: v5.5.0 - old format', { 'a.txt': 'a\n' })
  git(preIssueRepo, ['tag', 'v5.5.0'])
  git(preIssueRepo, ['checkout', '-q', '-b', 'release/pre-v5.5.1'])
  writeCommit(preIssueRepo, 'POO-701: 第一班——f1 落地', { 'f1.ts': 'f1 (POO-701)\n' }, PAST_DATES)
  git(preIssueRepo, ['checkout', '-q', 'main'])
  git(preIssueRepo, ['merge', '--squash', 'release/pre-v5.5.1'])
  git(preIssueRepo, ['commit', '-m', 'release: v5.5.1 - first（POO-701）'])
  git(preIssueRepo, ['tag', 'v5.5.1'])
  git(preIssueRepo, ['checkout', '-q', '-b', 'release/pre-v5.5.2'])
  writeCommit(preIssueRepo, 'POO-702: 第二班——f2 落地', { 'f2.ts': 'f2 (POO-702)\n' }, PAST_DATES)
  git(preIssueRepo, ['checkout', '-q', 'main'])
  git(preIssueRepo, ['merge', '--squash', 'release/pre-v5.5.2'])
  git(preIssueRepo, ['commit', '-m', 'release: v5.5.2 - second（POO-702）'])

  // POO-593 U6 review（应修3）：时间过滤关闭的行为钉。lateCardRepo 的卡提交
  // 时刻（00:00:02Z）晚于 squash 发布提交（00:00:00Z），且分支 tip 是占位提
  // 交（00:00:01Z）而非卡提交——与守卫真实 argv 同构（--commit 指向分支
  // tip）。发号前模式不读任何时间过滤：谁把 --commit（tip 时刻）或 squash
  // 时刻当 tagTime 用，卡提交（≥ 两者时刻）就会被「晚于发布提交不归组」规
  // 则滤掉，本例立刻红。
  lateCardRepo = mkdtempSync(join(tmpdir(), 'polo-notes-check-late-card-'))
  repos.push(lateCardRepo)
  writeLaneOn(lateCardRepo)
  git(lateCardRepo, ['init', '-q', '-b', 'main', lateCardRepo])
  git(lateCardRepo, ['config', 'user.email', 'gate@example.com'])
  git(lateCardRepo, ['config', 'user.name', 'gate'])
  writeCommit(lateCardRepo, 'release: v1.0.0 - old format', { 'a.txt': 'a\n' })
  git(lateCardRepo, ['tag', 'v1.0.0'])
  const SQUASH_DATE = { GIT_AUTHOR_DATE: '2030-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' }
  const TIP_DATE = { GIT_AUTHOR_DATE: '2030-01-01T00:00:01Z', GIT_COMMITTER_DATE: '2030-01-01T00:00:01Z' }
  const CARD_LATER_DATE = { GIT_AUTHOR_DATE: '2030-01-01T00:00:02Z', GIT_COMMITTER_DATE: '2030-01-01T00:00:02Z' }
  git(lateCardRepo, ['checkout', '-q', '-b', 'release/pre-v1.0.1'])
  writeCommit(lateCardRepo, 'POO-801: 卡提交（晚于 squash 与 tip 占位的时刻）', { 'f.ts': 'f (POO-801)\n' }, CARD_LATER_DATE)
  writeCommit(lateCardRepo, 'chore: 发版分支 tip 占位提交（不是卡提交）', { 'tip.txt': 'tip\n' }, TIP_DATE)
  git(lateCardRepo, ['checkout', '-q', 'main'])
  git(lateCardRepo, ['merge', '--squash', 'release/pre-v1.0.1'])
  git(lateCardRepo, ['commit', '-m', 'release: v1.0.1 - squash（POO-801）'], SQUASH_DATE)

  // The hint case needs an UNCALIBRATED repo (empty replay / 误拦未清零).
  // guardRepo qualifies; give it a current-train branch whose tip tree the
  // diff-tree flag can point at, then leave HEAD back on main.
  git(guardRepo, ['checkout', '-q', '-b', 'release/pre-v6.6.4'])
  writeCommit(guardRepo, 'POO-604: 第四班——e 落地', { 'e.ts': 'e (POO-604)\n' }, PAST_DATES)
  git(guardRepo, ['checkout', '-q', 'main'])
}, 60_000)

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

  it('carries the commit time when the log provides %ct before the subject (P2-5)', () => {
    const entries = parseCommitSubjectsAndFiles('\u000017000000000\u001fPOO-101: fix\nfeature-a.ts\n\u0000merge\n')
    expect(entries).toEqual([
      { subject: 'POO-101: fix', files: ['feature-a.ts'], time: 17000000000 },
      { subject: 'merge', files: [] },
    ])
  })

  it('keeps the entry when the timestamp prefix is unparseable, without a time', () => {
    const entries = parseCommitSubjectsAndFiles('\u0000not-a-number\u001fPOO-101: fix\n')
    expect(entries).toEqual([{ subject: 'POO-101: fix', files: [] }])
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

  it('does not let branch commits written at or after the tag commit vouch (P2-5)', () => {
    const verdict = reconcileCards({
      cards: ['POO-101'],
      diffFiles: ['feature-a.ts', 'feature-late.ts'],
      tagTime: 2000,
      commits: [
        { subject: 'POO-101: earlier work', files: ['feature-a.ts'], time: 1000 },
        // Same second as the tag commit or later: history written after the
        // fact can never vouch for the release.
        { subject: 'POO-101: same-second rewrite', files: ['feature-late.ts'], time: 2000 },
        { subject: 'POO-101: later rewrite', files: ['feature-late.ts'], time: 3000 },
      ],
    })
    expect(verdict.verified['POO-101']).toEqual(['feature-a.ts'])
    // Without a tagTime (legacy input) both commits would attribute.
    const unfiltered = reconcileCards({
      cards: ['POO-101'],
      diffFiles: ['feature-a.ts', 'feature-late.ts'],
      commits: [
        { subject: 'POO-101: earlier work', files: ['feature-a.ts'], time: 1000 },
        { subject: 'POO-101: later rewrite', files: ['feature-late.ts'], time: 3000 },
      ],
    })
    expect(unfiltered.verified['POO-101']).toEqual(['feature-a.ts', 'feature-late.ts'])
  })

  it('never lets dependency-churn files attribute a card (P2-5)', () => {
    const verdict = reconcileCards({
      cards: ['POO-101'],
      diffFiles: ['package.json', 'bun.lock', 'apps/electron/package.json', 'feature-a.ts'],
      commits: [
        {
          subject: 'POO-101: bump',
          files: ['package.json', 'bun.lock', 'apps/electron/package.json', 'feature-a.ts'],
        },
      ],
    })
    expect(verdict.verified['POO-101']).toEqual(['feature-a.ts'])
  })
})

describe('readConfirmedDistortionTags (round 2 P1b)', () => {
  it('reads the string list from the lane config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'polo-distortion-list-'))
    try {
      const config = join(dir, 'lane.json')
      writeFileSync(config, JSON.stringify({ version: 1, enabled: true, notes_check_confirmed_distortion_tags: ['v0.92.0', ' v0.93.0 '] }))
      expect(readConfirmedDistortionTags(config)).toEqual(['v0.92.0', 'v0.93.0'])
      // Missing key, non-array, and non-string entries all fail closed to [].
      writeFileSync(config, JSON.stringify({ version: 1, enabled: true }))
      expect(readConfirmedDistortionTags(config)).toEqual([])
      writeFileSync(config, JSON.stringify({ version: 1, notes_check_confirmed_distortion_tags: 'v0.92.0' }))
      expect(readConfirmedDistortionTags(config)).toEqual([])
      writeFileSync(config, JSON.stringify({ version: 1, notes_check_confirmed_distortion_tags: ['v0.92.0', 3, null] }))
      expect(readConfirmedDistortionTags(config)).toEqual(['v0.92.0'])
      // Unreadable JSON and a missing file stay strict too.
      writeFileSync(config, '{ "enabled": ')
      expect(readConfirmedDistortionTags(config)).toEqual([])
      expect(readConfirmedDistortionTags(join(dir, 'no-such.json'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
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

  it('writes result=pass to GITHUB_OUTPUT on a pass (round 2 P1b step output)', () => {
    const outputFile = join(repo, 'step-output-pass.txt')
    const result = runCli(repo, laneArgs(['--tag', 'v9.9.9', '--commit', commit.release]), {
      GITHUB_OUTPUT: outputFile,
    })
    expect(result.status).toBe(0)
    expect(readFileSync(outputFile, 'utf8')).toContain('result=pass')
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

  it('never lets diff text vouch for a card (P0-3, hint via the empty-replay guard)', () => {
    // POO-202 appears in the added diff content of feature-b.ts but no commit
    // subject claims it; the old fallback passed this, the gate must never
    // wave it through. With only v9.9.9 replayable behind it (round 2 P1b-e
    // guard: nothing passed attribution), the undelivered verdict surfaces as
    // a hint reminder naming POO-202 — still not a pass.
    writeFileSync(notesFile, 'release: v9.9.10 - second train（POO-202）\n')
    const result = runCli(repo, laneArgs(['--tag', 'v9.9.10', '--commit', commit.release2, '--notes-file', notesFile]))
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('发布说明对账（提示模式）')
    expect(result.stderr).toContain('POO-202')
    expect(result.stderr).toContain('归组路径未经验证')
    expect(result.stdout).not.toContain('发布说明对账通过')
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
    expect(result.stderr).toContain('对账为提示模式：历史回放 2 拦 1 过 1')
    expect(result.stderr).toContain('POO-999') // this run's unattributed card, reported as a reminder
    expect(result.stderr).toContain('v8.8.2') // the history tag that keeps hint mode on
    // The hint names the real way out (round 2 P1b-d): the confirmed-distortion list.
    expect(result.stderr).toContain('notes_check_confirmed_distortion_tags')
  })

  it('emits a ::warning annotation and result=hint in hint mode for GitHub Actions', () => {
    writeFileSync(notesFile, 'release: v8.8.3 - third train（POO-999）\n')
    const outputFile = join(dirtyRepo, 'step-output-hint.txt')
    const result = runCli(
      dirtyRepo,
      [
        '--config', join(dirtyRepo, 'lane-on.json'),
        '--tag', 'v8.8.3',
        '--commit', dirtyCommit.release3,
        '--base', dirtyCommit.release2,
        '--notes-file', notesFile,
      ],
      { GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: outputFile },
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('::warning title=发布说明对账（提示模式）::')
    expect(result.stdout).toContain('历史回放 2 拦 1 过 1')
    const warningLines = result.stdout.trim().split('\n').filter((line) => line.startsWith('::warning '))
    expect(warningLines).toHaveLength(1)
    expect(result.stdout).not.toContain('\n  下一步')
    expect(readFileSync(outputFile, 'utf8')).toContain('result=hint')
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

  it('degrades with a clear reason when the baseline tag does not resolve', () => {
    writeFileSync(notesFile, 'release: v9.9.9 - first train（POO-999）\n')
    const result = runCli(
      repo,
      [
        '--config', join(repo, 'lane-on.json'),
        '--tag', 'v9.9.9', '--commit', commit.release,
        '--base', 'v0.0.0-no-such-tag', '--notes-file', notesFile,
      ],
    )
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('发布说明对账（提示模式）')
    expect(result.stderr).toContain('读不到基线 tag v0.0.0-no-such-tag')
  })

  it('reconciles without --base on the first-parent baseline instead of hinting (round 2 P1a)', () => {
    // No --base at all: the check keeps the first-parent baseline and produces
    // a verdict — a matching train passes, saying which baseline it used.
    const result = runCli(repo, [
      '--config', join(repo, 'lane-on.json'),
      '--tag', 'v9.9.9', '--commit', commit.release,
    ])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('发布说明对账通过')
    expect(result.stdout).toContain('第一父')
  })

  it('hard-refuses without --base when the train does not carry the card (P0-3 + P1a + P2-4)', () => {
    // The refusal (not a hint) proves three round-2 halves at once: the
    // first-parent path reconciles (P1a), the replay of the remaining tags
    // still baselines on the true version predecessor despite the excluded
    // current tag (P2-4 — v9.9.10 judged against v9.9.9 keeps the replay
    // calibrated), and the diff-text-cited card (POO-202, P0-3) is refused.
    writeFileSync(notesFile, 'release: v9.9.9 - first train（POO-202）\n')
    const outputFile = join(repo, 'step-output-refusal.txt')
    const result = runCli(repo, [
      '--config', join(repo, 'lane-on.json'),
      '--tag', 'v9.9.9', '--commit', commit.release, '--notes-file', notesFile,
    ], { GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: outputFile })
    expect(result.status).toBe(1)
    // With GITHUB_ACTIONS=true the refusal is a ::error annotation on stdout.
    expect(result.stdout).toContain('发布说明对账未通过')
    expect(result.stdout).toContain('POO-202')
    expect(result.stdout + result.stderr).not.toContain('提示模式')
    // A refusal must not emit a step output: downstream auto_deploy keys off
    // result=pass, and an absent file must read as "not passed", never pass.
    expect(existsSync(outputFile)).toBe(false)
  })

  it('hints (undeterminable) when the release branch is missing instead of blocking (round 2 P1b-a)', () => {
    const outputFile = join(branchlessRepo, 'step-output-branchless.txt')
    const result = runCli(branchlessRepo, [
      '--config', join(branchlessRepo, 'lane-on.json'),
      '--tag', 'v7.7.2', '--commit', branchlessCommit.release2,
      '--base', branchlessCommit.release1,
    ], { GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: outputFile })
    expect(result.status).toBe(0)
    // With GITHUB_ACTIONS=true the hint is a ::warning annotation on stdout.
    expect(result.stdout).toContain('发布说明对账（提示模式）')
    expect(result.stdout).toContain('发布分支不存在')
    expect(result.stdout).toContain('归组不可判')
    expect(result.stdout).toContain('POO-501')
    // Branchless releases can never earn a pass: pin result=hint so the
    // auto_deploy condition (pass only) stays honest on this path.
    expect(readFileSync(outputFile, 'utf8')).toContain('result=hint')
  })

  it('hints per the adjudication when the tag is on the confirmed-distortion list (round 2 P1b-b)', () => {
    const config = join(branchlessRepo, 'lane-list.json')
    writeFileSync(
      config,
      JSON.stringify({ version: 1, enabled: true, notes_check_confirmed_distortion_tags: ['v7.7.2'] }),
    )
    const result = runCli(branchlessRepo, [
      '--config', config,
      '--tag', 'v7.7.2', '--commit', branchlessCommit.release2,
      '--base', branchlessCommit.release1,
    ])
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('发布说明对账（提示模式）')
    expect(result.stderr).toContain('已确认历史失真清单')
  })

  it('degrades instead of hard-blocking when the replay has no attribution pass (round 2 P1b-e)', () => {
    // guardRepo's only replayable tag is old-format: replayed=1 but nothing
    // passed through subject attribution, so the empty replay is not treated
    // as clean history and the refusal degrades to a hint.
    writeFileSync(join(guardRepo, 'notes.txt'), 'release: v6.6.3 - ghost train（POO-601）\n')
    const result = runCli(guardRepo, [
      '--config', join(guardRepo, 'lane-on.json'),
      '--tag', 'v6.6.3', '--commit', guardCommit.release3,
      '--base', guardCommit.release2,
      '--notes-file', join(guardRepo, 'notes.txt'),
    ])
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('发布说明对账（提示模式）')
    expect(result.stderr).toContain('历史回放 1 拦 0 过 1')
    expect(result.stderr).toContain('归组路径未经验证')
    expect(result.stderr).not.toContain('发布说明对账未通过')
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

describe('release-notes-check pre-issuance mode (POO-593 U6)', () => {
  // The content guard's subprocess contract: --release-branch + --commit
  // (branch tip) + --diff-tree + --json, with the notes text riding in via
  // RELEASE_NOTES (Q4-4A) — the exact argv release-content-guard.ts builds.
  // Every case passes the fixture lane config so the real repo's switch stays
  // out (P2-15), same rule as the CLI cases above.
  const preIssueArgs = (extra: Record<string, string>): string[] => [
    '--config', join(preIssueRepo, 'lane-on.json'),
    '--tag', 'v5.5.2',
    '--release-branch', 'release/pre-v5.5.2',
    '--commit', git(preIssueRepo, ['rev-parse', 'release/pre-v5.5.2']).trim(),
    '--diff-tree', extra.tree,
    '--base', 'v5.5.1',
    '--json',
  ]
  // Tree objects must be resolved lazily (per test): a describe body runs at
  // collection time, before beforeAll has built the fixture repos.
  const headTree = (): string => git(preIssueRepo, ['rev-parse', 'HEAD^{tree}']).trim()
  const ghostTree = (): string => git(guardRepo, ['rev-parse', 'release/pre-v6.6.4^{tree}']).trim()

  it('hard-fails (status fail, exit 1) when the notes claim a card the release branch does not carry (GD-09 red)', () => {
    // Calibrated history (v5.5.1 passes through attribution), intact explicit
    // branch, resolvable base — nothing degrades, so the ghost card refuses.
    const result = runCli(preIssueRepo, preIssueArgs({ tree: headTree() }), {
      RELEASE_NOTES: 'release: v5.5.2 - second（POO-709）',
    })
    expect(result.status).toBe(1)
    const verdict = JSON.parse(result.stdout.trim()) as { status: string; reason: string }
    expect(verdict.status).toBe('fail')
    expect(verdict.reason).toContain('POO-709')
  })

  it('passes (status pass, exit 0) when every claimed card attributes through the explicit branch', () => {
    const result = runCli(preIssueRepo, preIssueArgs({ tree: headTree() }), {
      RELEASE_NOTES: 'release: v5.5.2 - second（POO-702）',
    })
    expect(result.status).toBe(0)
    const verdict = JSON.parse(result.stdout.trim()) as { status: string; reason: string }
    expect(verdict.status).toBe('pass')
    expect(verdict.reason).toContain('POO-702')
  })

  it('degrades to a hint (status hint, exit 0) when the calibration replay never passed attribution', () => {
    // guardRepo's replay has no subject-attribution pass (old-format only, one
    // blocked tag), so the empty-replay guard keeps this a hint, never a block.
    const result = runCli(guardRepo, [
      '--config', join(guardRepo, 'lane-on.json'),
      '--tag', 'v6.6.4',
      '--release-branch', 'release/pre-v6.6.4',
      '--diff-tree', ghostTree(),
      '--base', 'v6.6.3',
      '--json',
    ], { RELEASE_NOTES: 'release: v6.6.4 - fourth（POO-609）' })
    expect(result.status).toBe(0)
    const verdict = JSON.parse(result.stdout.trim()) as { status: string; reason: string }
    expect(verdict.status).toBe('hint')
    expect(verdict.reason).toContain('POO-609')
  })

  it('reports a missing explicit release branch as skip (status skip, exit 0)', () => {
    // The explicit branch is authoritative: one the tool names but that does
    // not resolve locally is undeterminable — never a hint, never a block.
    const tree = git(repo, ['rev-parse', 'v9.9.10^{tree}']).trim()
    const result = runCli(repo, [
      '--config', join(repo, 'lane-on.json'),
      '--tag', 'v9.9.11',
      '--release-branch', 'release/pre-v9.9.11',
      '--diff-tree', tree,
      '--base', 'v9.9.10',
      '--json',
    ], { RELEASE_NOTES: 'release: v9.9.11 - ghost（POO-777）' })
    expect(result.status).toBe(0)
    const verdict = JSON.parse(result.stdout.trim()) as { status: string; reason: string }
    expect(verdict.status).toBe('skip')
    expect(verdict.reason).toContain('release/pre-v9.9.11')
  })

  it('keeps the legacy human output byte-identical when --json is absent (regression)', () => {
    // Same fixture and inputs the legacy CLI cases use, minus the new flags:
    // the human channel must be untouched by the pre-issuance upgrade.
    const result = runCli(repo, [
      '--config', join(repo, 'lane-on.json'),
      '--tag', 'v9.9.9',
      '--commit', commit.release,
      '--base', commit.base,
    ])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('发布说明对账通过')
    expect(result.stdout).toContain('release/pre-v9.9.9')
    expect(result.stdout).not.toContain('"status"')
    expect(result.stdout).not.toContain('{')
  })

  it('passes with no time filter even when the card commit is written at or after the squash commit (U6 review 应修3)', () => {
    // 发号前没有 tag 时刻可言：卡提交时刻（2030-01-01T00:00:02Z）≥ squash 发
    // 布提交（00:00:00Z），分支 tip 是占位提交（00:00:01Z）而非卡提交——
    // --commit 与守卫同构指向这个 tip。时间过滤若被读（tagTime 取 tip 或
    // squash 时刻），卡提交就会按「晚于发布提交」被滤掉，本例立刻红；现行为
    // 必须是 pass。
    const tree = git(lateCardRepo, ['rev-parse', 'HEAD^{tree}']).trim()
    const branchTip = git(lateCardRepo, ['rev-parse', 'release/pre-v1.0.1']).trim()
    expect(branchTip).not.toBe(git(lateCardRepo, ['rev-parse', 'release/pre-v1.0.1~1']).trim())
    const result = runCli(lateCardRepo, [
      '--config', join(lateCardRepo, 'lane-on.json'),
      '--tag', 'v1.0.1',
      '--release-branch', 'release/pre-v1.0.1',
      '--commit', branchTip,
      '--diff-tree', tree,
      '--base', 'v1.0.0',
      '--json',
    ], { RELEASE_NOTES: 'release: v1.0.1 - squash（POO-801）' })
    expect(result.status).toBe(0)
    const verdict = JSON.parse(result.stdout.trim()) as { status: string; reason: string }
    expect(verdict.status).toBe('pass')
    expect(verdict.reason).toContain('POO-801')
  })

  it('pins noTimeFilter: preIssuance in the source — the pre-issuance time filter stays off (U6 review 应修3)', () => {
    // 源码钉（仓内惯例：读文本断言），钉的是 reconcileRange 调用点那一行
    // （含尾逗号的实参形态，注释里不出现同形串）。行为上 --diff-tree 模式
    // 今天不读 --commit，故开关拐成 false 暂时无害；这颗钉拦的是未来任何
    // 「把 --commit 当 tagTime 读」的回归先把开关松掉的那一步。变异
    // `noTimeFilter: false` 必须红。
    const source = readFileSync(join(import.meta.dir, 'release-notes-check.ts'), 'utf8')
    expect(source).toContain('noTimeFilter: preIssuance,')
  })

  it('exits 2 through the Usage path when --release-branch is passed without --diff-tree (U6 review 应修7)', () => {
    // 发号前模式由两旗标成对定义（守卫总是同传）：只传其一既不算发号前、
    // 也不许静默当旧路径跑，而是参数错误退出 2。
    const result = runCli(repo, [
      '--config', join(repo, 'lane-on.json'),
      '--tag', 'v9.9.9',
      '--release-branch', 'release/pre-v9.9.9',
      '--base', commit.base,
      '--json',
    ])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--release-branch 与 --diff-tree 必须同时出现')
    expect(result.stderr).toContain('Usage:')
  })

  it('exits 2 through the Usage path when --diff-tree is passed without --release-branch (U6 review 应修7)', () => {
    const tree = headTree()
    const result = runCli(repo, [
      '--config', join(repo, 'lane-on.json'),
      '--tag', 'v9.9.9',
      '--diff-tree', tree,
      '--base', commit.base,
      '--json',
    ])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--release-branch 与 --diff-tree 必须同时出现')
    expect(result.stderr).toContain('Usage:')
  })
})

describe('release-notes-check replay subcommand (P0-4 evidence)', () => {
  it('reports per-tag verdicts and the 拦/过 summary, read-only', () => {
    const result = runReplayCli(dirtyRepo)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('回放 v8.8.2（基线 v8.8.1）：拦——POO-401')
    expect(result.stdout).toContain('历史回放 3 拦 1 过 2')
    // Read-only: the replay created no commits and touched no refs.
    const head = git(dirtyRepo, ['rev-parse', 'HEAD']).trim()
    expect(head).toBe(dirtyCommit.release4)
  })

  it('reconciles the clean fixture history with zero blocked tags', () => {
    const result = runReplayCli(repo)
    expect(result.status).toBe(0)
    // v9.9.9 has no predecessor (skipped), v9.9.10 passes through its branch.
    expect(result.stdout).toContain('跳过')
    expect(result.stdout).toContain('回放 v9.9.10（基线 v9.9.9）：过（POO-201 全部归组）')
    expect(result.stdout).toContain('历史回放 1 拦 0 过 1')
  })

  it('marks a deleted release branch skipped, never blocked (round 2 P1b-a)', () => {
    const result = runReplayCli(branchlessRepo)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('回放 v7.7.2（基线 v7.7.1）：跳过——发布分支不存在')
    expect(result.stdout).toContain('归组不可判')
    // Only v7.7.3 is judged; v7.7.1 has no predecessor, v7.7.2 has no branch.
    expect(result.stdout).toContain('历史回放 1 拦 0 过 1')
  })

  it('excludes confirmed-distortion tags from the window and says so (round 2 P1b-b)', () => {
    const config = join(branchlessRepo, 'lane-list.json')
    writeFileSync(
      config,
      JSON.stringify({ version: 1, enabled: true, notes_check_confirmed_distortion_tags: ['v7.7.2'] }),
    )
    const result = runReplayCli(branchlessRepo, ['--config', config])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('清单排除（已确认历史失真，不回放不拦截）：v7.7.2')
    expect(result.stdout).not.toContain('回放 v7.7.2')
  })

  it('lets the confirmed list clear the hint and hard-refuse a ghost card (round 2 P1b-b)', () => {
    const config = join(dirtyRepo, 'lane-list.json')
    writeFileSync(
      config,
      JSON.stringify({ version: 1, enabled: true, notes_check_confirmed_distortion_tags: ['v8.8.2'] }),
    )
    // v8.8.3 is NOT on the list; with the distorted v8.8.2 excluded the
    // replay is clean and calibrated (v8.8.3 passes via attribution), so the
    // ghost card refuses hard instead of hinting.
    writeFileSync(join(dirtyRepo, 'notes-listed.txt'), 'release: v8.8.3 - third train（POO-999）\n')
    const checkResult = runCli(dirtyRepo, [
      '--config', config,
      '--tag', 'v8.8.3', '--commit', dirtyCommit.release3,
      '--base', dirtyCommit.release2,
      '--notes-file', join(dirtyRepo, 'notes-listed.txt'),
    ])
    expect(checkResult.status).toBe(1)
    expect(checkResult.stderr).toContain('发布说明对账未通过')
    expect(checkResult.stderr).not.toContain('提示模式')
  })

  it('degrades to a hint per the adjudication when checking a listed tag (round 2 P1b-b)', () => {
    const config = join(dirtyRepo, 'lane-list.json')
    writeFileSync(
      config,
      JSON.stringify({ version: 1, enabled: true, notes_check_confirmed_distortion_tags: ['v8.8.2'] }),
    )
    writeFileSync(join(dirtyRepo, 'notes-v882.txt'), 'release: v8.8.2 - ghost train（POO-401）\n')
    const listedResult = runCli(dirtyRepo, [
      '--config', config,
      '--tag', 'v8.8.2', '--commit', dirtyCommit.release2,
      '--base', dirtyCommit.release1,
      '--notes-file', join(dirtyRepo, 'notes-v882.txt'),
    ])
    expect(listedResult.status).toBe(0)
    expect(listedResult.stderr).toContain('发布说明对账（提示模式）')
    expect(listedResult.stderr).toContain('已确认历史失真清单')
    expect(listedResult.stderr).toContain('清单排除')
  })
})
