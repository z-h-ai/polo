/**
 * POO-242: Read-only loader for Skills bundled inside an installed Polo App
 * package (`<bundleDir>/skills/<slug>/SKILL.md`).
 *
 * Security boundaries:
 * - Strictly refuses symbolic links at `skills/`, `<slug>/`, and `SKILL.md` (`lstat` + `O_NOFOLLOW`).
 * - Enforces slug pattern `^[a-z0-9-]+$`, max 32 skills, and max 256 KiB per `SKILL.md`.
 * - Validates every `SKILL.md` via `@polo-ai/shared/creator-skills` (`validatePortableSkillContent`).
 * - Invalid entries are skipped and logged into `diagnostics` without failing valid skills.
 * - Formats `discoveryPrompt` via `@polo-ai/shared/agent/canonical-skill-discovery` with `source: 'bundled'`.
 */
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { formatCanonicalSkillDiscovery } from '@polo-ai/shared/agent/canonical-skill-discovery'
import {
  isValidSkillSlug,
  readValidatedSkillMetadata,
  validatePortableSkillContent,
} from '@polo-ai/shared/creator-skills'
import type { LoadedSkill } from '@polo-ai/shared/skills'
import type { BundledSkillSummary } from '../../../../packages/sdk/src/protocol'

export const MAX_BUNDLED_APP_SKILLS = 32
export const MAX_BUNDLED_SKILL_BYTES = 256 * 1024

const READ_ONLY_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)

export interface LoadedAppBundledSkill extends LoadedSkill {
  readonly source: 'bundled'
  readonly skillFilePath: string
}

export interface LoadBundledAppSkillsResult {
  skillsDir: string | null
  skills: LoadedAppBundledSkill[]
  summaries: BundledSkillSummary[]
  discoveryPrompt: string
  diagnostics: string[]
}

export async function loadBundledAppSkills(
  bundleDir: string,
  options?: { message?: string },
): Promise<LoadBundledAppSkillsResult> {
  const diagnostics: string[] = []
  const empty = (): LoadBundledAppSkillsResult => ({
    skillsDir: null,
    skills: [],
    summaries: [],
    discoveryPrompt: '',
    diagnostics,
  })

  if (!bundleDir || typeof bundleDir !== 'string') {
    return empty()
  }

  const candidateDir = join(bundleDir, 'skills')
  let dirStats
  try {
    dirStats = await lstat(candidateDir)
  } catch (error) {
    const code = (error as { code?: string } | null)?.code
    if (code !== 'ENOENT') {
      diagnostics.push(`skills directory unreadable (${code ?? 'UNKNOWN'})`)
    }
    return empty()
  }

  if (dirStats.isSymbolicLink()) {
    diagnostics.push('skills directory must not be a symbolic link')
    return empty()
  }
  if (!dirStats.isDirectory()) {
    diagnostics.push('skills entry is not a directory')
    return empty()
  }

  let realSkillsDir: string
  try {
    realSkillsDir = await realpath(candidateDir)
  } catch {
    diagnostics.push('skills directory could not be resolved')
    return empty()
  }

  let entries
  try {
    entries = await readdir(realSkillsDir, { withFileTypes: true })
  } catch {
    diagnostics.push('failed to read skills directory')
    return empty()
  }

  entries.sort((a, b) => a.name.localeCompare(b.name))

  const skills: LoadedAppBundledSkill[] = []
  const summaries: BundledSkillSummary[] = []

  for (const entry of entries) {
    const slug = entry.name
    if (slug.startsWith('.')) {
      diagnostics.push(`skipped hidden entry "${slug}"`)
      continue
    }
    if (!isValidSkillSlug(slug)) {
      diagnostics.push(`skipped invalid skill slug "${slug}"`)
      continue
    }
    if (skills.length >= MAX_BUNDLED_APP_SKILLS) {
      diagnostics.push(`skipped "${slug}": exceeded max bundled skills (${MAX_BUNDLED_APP_SKILLS})`)
      continue
    }

    const skillDir = join(realSkillsDir, slug)
    let subStats
    try {
      subStats = await lstat(skillDir)
    } catch {
      diagnostics.push(`skipped "${slug}": unable to stat directory`)
      continue
    }
    if (subStats.isSymbolicLink() || !subStats.isDirectory()) {
      diagnostics.push(`skipped "${slug}": symlinks and non-directories are forbidden`)
      continue
    }

    const skillFile = join(skillDir, 'SKILL.md')
    let fileStats
    try {
      fileStats = await lstat(skillFile)
    } catch {
      diagnostics.push(`skipped "${slug}": missing SKILL.md`)
      continue
    }
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
      diagnostics.push(`skipped "${slug}": SKILL.md must be a regular non-symlink file`)
      continue
    }
    if (fileStats.size <= 0 || fileStats.size > MAX_BUNDLED_SKILL_BYTES) {
      diagnostics.push(`skipped "${slug}": SKILL.md size ${fileStats.size} out of bounds (1..${MAX_BUNDLED_SKILL_BYTES})`)
      continue
    }

    let rawBytes: Uint8Array
    try {
      const handle = await open(skillFile, READ_ONLY_NOFOLLOW)
      try {
        rawBytes = await handle.readFile()
      } finally {
        await handle.close()
      }
    } catch {
      diagnostics.push(`skipped "${slug}": failed to read SKILL.md`)
      continue
    }
    if (rawBytes.byteLength > MAX_BUNDLED_SKILL_BYTES) {
      diagnostics.push(`skipped "${slug}": SKILL.md exceeds ${MAX_BUNDLED_SKILL_BYTES} bytes`)
      continue
    }

    let markdown: string
    try {
      markdown = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)
    } catch {
      diagnostics.push(`skipped "${slug}": SKILL.md is not valid UTF-8`)
      continue
    }

    const validation = validatePortableSkillContent(markdown, slug)
    if (!validation.valid) {
      diagnostics.push(`skipped "${slug}": ${validation.errors.map(e => e.message).join('; ')}`)
      continue
    }

    const parsed = readValidatedSkillMetadata(markdown, slug)
    if (!parsed) {
      diagnostics.push(`skipped "${slug}": failed to parse validated metadata`)
      continue
    }

    skills.push({
      slug,
      metadata: parsed.metadata,
      content: parsed.body,
      path: skillDir,
      skillFilePath: skillFile,
      source: 'bundled',
    })
    summaries.push({
      slug,
      name: parsed.metadata.name,
      description: parsed.metadata.description,
    })
  }

  const discoveryPrompt = skills.length > 0
    ? formatCanonicalSkillDiscovery(skills, options?.message ?? '', [], false)
    : ''

  return {
    skillsDir: skills.length > 0 ? realSkillsDir : null,
    skills,
    summaries,
    discoveryPrompt,
    diagnostics,
  }
}
