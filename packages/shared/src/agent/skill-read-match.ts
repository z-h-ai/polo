/**
 * Skill Read Matching (POO-293)
 *
 * Pure function that decides whether a tool call reads inside a known skill
 * directory. Used by the SessionManager `tool_start` handler to tag the tool
 * display metadata with the skill that was read (the "已使用技能" signal).
 *
 * This is a statistics/visibility signal, NOT the security gate: the
 * conservative authority checks stay in `BaseAgent.checkCanonicalSkillUse`.
 * Unlike the gate, this matcher never treats arbitrary Bash tokens as path
 * candidates — only `parseReadCommand`-parsed read commands count.
 */

import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { expandPath } from '../utils/paths.ts'
import { parseReadCommand } from './backend/read-patterns.ts'

export interface SkillReadTarget {
  slug: string
  name: string
  source: 'project' | 'space'
  /** Absolute path to the skill directory */
  dir: string
  /** Present only for project skills */
  skillId?: string
}

/**
 * Mirror of the canonicalization used by `checkCanonicalSkillUse`: expand
 * `~`/relative segments against the working directory, realpath the nearest
 * existing ancestor, then re-append the non-existing suffix.
 */
function canonicalizeSkillPath(raw: string, workingDirectory?: string): string {
  let candidate = expandPath(raw, workingDirectory)
  const suffix: string[] = []
  while (!existsSync(candidate) && dirname(candidate) !== candidate) {
    suffix.unshift(basename(candidate))
    candidate = dirname(candidate)
  }
  try {
    return resolve(realpathSync(candidate), ...suffix)
  } catch {
    return resolve(candidate, ...suffix)
  }
}

/**
 * Match a tool call against the turn's skill index.
 *
 * Path candidates, in order: the string `file_path`, `filePath`, `path`;
 * the strings of a `paths` array; for `toolName === 'Bash'`, the file path
 * parsed out of a read command (`cat`/`head`/`tail`/`sed`) via
 * `parseReadCommand` — a command that is not a read yields no candidate.
 *
 * A candidate hits a skill when the canonicalized path equals the skill
 * directory, equals `<dir>/SKILL.md`, or lives under `<dir>/`. Candidates
 * are tried in order, skills in `skillIndex` order; the first hit wins.
 */
export function matchSkillRead(
  toolName: string,
  toolInput: Record<string, unknown> | null | undefined,
  skillIndex: readonly SkillReadTarget[],
  workingDirectory?: string
): SkillReadTarget | null {
  if (!toolInput || skillIndex.length === 0) return null

  const candidates: string[] = []
  for (const key of ['file_path', 'filePath', 'path']) {
    if (typeof toolInput[key] === 'string') candidates.push(toolInput[key] as string)
  }
  if (Array.isArray(toolInput.paths)) {
    for (const path of toolInput.paths) {
      if (typeof path === 'string') candidates.push(path)
    }
  }
  if (toolName === 'Bash' && typeof toolInput.command === 'string') {
    const read = parseReadCommand(toolInput.command)
    if (read) candidates.push(read.filePath)
  }
  if (candidates.length === 0) return null

  const normalizedSkills = skillIndex.map(target => ({
    target,
    dir: canonicalizeSkillPath(target.dir, workingDirectory),
  }))

  for (const candidate of candidates) {
    const normalized = canonicalizeSkillPath(candidate, workingDirectory)
    for (const { target, dir } of normalizedSkills) {
      if (
        normalized === dir
        || normalized === join(dir, 'SKILL.md')
        || normalized.startsWith(`${dir}${sep}`)
      ) {
        return target
      }
    }
  }
  return null
}
