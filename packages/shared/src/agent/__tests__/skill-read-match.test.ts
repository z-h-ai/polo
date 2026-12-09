import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { matchSkillRead, type SkillReadTarget } from '../skill-read-match.ts'

function makeSkillDir(root: string, slug: string): string {
  const dir = join(root, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: ${slug}\n---\nbody`)
  return dir
}

describe('matchSkillRead', () => {
  let root: string
  let dirA: string
  let dirB: string
  let index: SkillReadTarget[]

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'polo-skill-read-match-'))
    dirA = makeSkillDir(root, 'release-checklist')
    dirB = makeSkillDir(root, 'meeting-notes')
    index = [
      { slug: 'release-checklist', name: 'Release Checklist', source: 'project', dir: dirA, skillId: 'skill-1' },
      { slug: 'meeting-notes', name: 'Meeting Notes', source: 'space', dir: dirB },
    ]
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('hits a direct Read of SKILL.md, the skill directory itself, and a companion file inside the directory', () => {
    expect(matchSkillRead('Read', { file_path: join(dirA, 'SKILL.md') }, index, root)?.slug).toBe('release-checklist')
    expect(matchSkillRead('Read', { file_path: dirA }, index, root)?.slug).toBe('release-checklist')
    mkdirSync(join(dirA, 'references'), { recursive: true })
    writeFileSync(join(dirA, 'references', 'x.md'), 'companion')
    expect(matchSkillRead('Read', { file_path: join(dirA, 'references', 'x.md') }, index, root)?.slug).toBe('release-checklist')
  })

  it('matches the filePath/path aliases and the paths array', () => {
    expect(matchSkillRead('Read', { filePath: join(dirB, 'SKILL.md') }, index, root)?.slug).toBe('meeting-notes')
    expect(matchSkillRead('Read', { path: join(dirB, 'SKILL.md') }, index, root)?.slug).toBe('meeting-notes')
    expect(matchSkillRead('Read', { paths: [join(dirB, 'SKILL.md')] }, index, root)?.slug).toBe('meeting-notes')
    expect(matchSkillRead('Read', { paths: [join(root, 'elsewhere.md'), join(dirA, 'SKILL.md')] }, index, root)?.slug).toBe('release-checklist')
  })

  it('matches Bash read commands (cat/head) parsed by parseReadCommand', () => {
    expect(matchSkillRead('Bash', { command: `cat '${join(dirA, 'SKILL.md')}'` }, index, root)?.slug).toBe('release-checklist')
    expect(matchSkillRead('Bash', { command: `head -n 5 ${join(dirA, 'SKILL.md')}` }, index, root)?.slug).toBe('release-checklist')
  })

  it('does not match non-read Bash commands (ls, grep, echo)', () => {
    expect(matchSkillRead('Bash', { command: `ls ${dirA}` }, index, root)).toBeNull()
    expect(matchSkillRead('Bash', { command: `grep -x ${join(dirA, 'SKILL.md')}` }, index, root)).toBeNull()
    expect(matchSkillRead('Bash', { command: `echo ${join(dirA, 'SKILL.md')}` }, index, root)).toBeNull()
  })

  it('does not match a same-named SKILL.md outside the skill directory', () => {
    const foreign = makeSkillDir(join(root, 'other-project'), 'release-checklist')
    expect(matchSkillRead('Read', { file_path: join(foreign, 'SKILL.md') }, index, root)).toBeNull()
  })

  it('returns null for empty toolInput or an empty skill index', () => {
    expect(matchSkillRead('Read', null, index, root)).toBeNull()
    expect(matchSkillRead('Read', undefined, index, root)).toBeNull()
    expect(matchSkillRead('Read', {}, index, root)).toBeNull()
    expect(matchSkillRead('Read', { file_path: join(dirA, 'SKILL.md') }, [], root)).toBeNull()
  })

  it('prefers the first candidate in order when file_path and paths both hit different skills', () => {
    const hit = matchSkillRead(
      'Read',
      { file_path: join(dirB, 'SKILL.md'), paths: [join(dirA, 'SKILL.md')] },
      index,
      root,
    )
    expect(hit?.slug).toBe('meeting-notes')
  })

  it('tries skills in skillIndex order for one candidate', () => {
    const hit = matchSkillRead('Read', { file_path: dirA }, [...index].reverse(), root)
    expect(hit?.slug).toBe('release-checklist')
    // Sanity: the reversed index still finds the second entry first when it matches.
    expect(matchSkillRead('Read', { file_path: dirB }, [...index].reverse(), root)?.slug).toBe('meeting-notes')
  })
})
