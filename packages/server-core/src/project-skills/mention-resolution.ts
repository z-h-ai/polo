/**
 * Skill Mention Resolution (POO-293)
 *
 * Pure helpers for the send-time resolution of `[skill:slug]` mentions in a
 * project session's message:
 * - `parseSkillMentionSlugs` extracts the mentioned slugs (order of
 *   appearance, de-duplicated) via the shared mentions parser.
 * - `classifySkillMentions` maps each slug to `resolved` / `disabled` /
 *   `not_found` against the catalog from
 *   `loadEnterpriseProjectSkillCatalog` (callable wins on same slug).
 * - `buildSkillMentionContext` assembles the `<invoked_skills>` block whose
 *   per-skill bodies are inlined into the turn's message, plus the
 *   `<system-reminder>` listing unavailable mentions. 64KiB per skill body,
 *   256KiB total; skills that no longer fit are left out entirely (they fall
 *   back to the agent's existing directive + prerequisite path).
 */

import { parseMentions } from '@polo-ai/shared/mentions'
import type { LoadedSkill } from '@polo-ai/shared/skills'
import type { SkillMentionResolution } from '@polo-ai/core/types'
import type { EnterpriseProjectSkillCatalog } from './projection'

/** Per-skill inline ceiling for `LoadedSkill.content` (UTF-8 bytes). */
export const SKILL_MENTION_INLINE_MAX_BYTES = 64 * 1024
/** Total `<invoked_skills>` block ceiling (UTF-8 bytes). */
export const SKILL_MENTION_INLINE_TOTAL_MAX_BYTES = 256 * 1024

/** One callable skill prepared for inlining (server-side, from `catalog.callable`). */
export interface SkillMentionInlineInput {
  slug: string
  name: string
  source: 'project' | 'space'
  skillId?: string
  /** Absolute path of the skill directory (LoadedSkill.path) */
  dir: string
  /** LoadedSkill.content — the SKILL.md body */
  content: string
}

/** One unavailable mention entry for the reminder (`state` is never `resolved`). */
export interface SkillMentionUnavailable {
  slug: string
  state: Exclude<SkillMentionResolution['state'], 'resolved'>
}

/**
 * All `[skill:slug]` slugs in the message, in order of appearance,
 * de-duplicated. Parsed with the shared mentions parser: with an empty
 * allow-list every mention lands in `invalidSkills`, which is exactly the
 * server-side "classify everything the user named" view (the agent's own
 * validity notion is irrelevant here). `excludeSlugs` removes slugs this
 * resolution must not judge — app-bundled skills, which stay resolvable
 * agent-side in every space, are outside this project/space-scoped view.
 */
export function parseSkillMentionSlugs(message: string, excludeSlugs?: readonly string[]): string[] {
  const slugs = parseMentions(message, [], []).invalidSkills
  if (!excludeSlugs || excludeSlugs.length === 0) return slugs
  const excluded = new Set(excludeSlugs)
  return slugs.filter(slug => !excluded.has(slug))
}

/**
 * Classify mentioned slugs against the session skill catalog.
 * `resolved` when the slug is callable (project skill wins on same slug via
 * the catalog's own precedence), `disabled` when it exists but this account
 * turned it off, `not_found` otherwise.
 */
export function classifySkillMentions(
  slugs: readonly string[],
  catalog: Pick<EnterpriseProjectSkillCatalog, 'callable' | 'unavailable'>
): SkillMentionResolution[] {
  const resolutions: SkillMentionResolution[] = []
  for (const slug of slugs) {
    const callable = catalog.callable.find(skill => skill.slug === slug)
    if (callable) {
      resolutions.push({
        slug,
        state: 'resolved',
        source: callable.projectSkill ? 'project' : 'space',
        name: callable.metadata.name,
        skillId: callable.projectSkill?.id,
      })
      continue
    }
    const disabled = catalog.unavailable.find(entry => entry.slug === slug)
    if (disabled) {
      resolutions.push({ slug, state: 'disabled', source: disabled.source, name: disabled.name })
      continue
    }
    resolutions.push({ slug, state: 'not_found' })
  }
  return resolutions
}

const utf8Bytes = new TextEncoder()

function utf8Length(text: string): number {
  return utf8Bytes.encode(text).length
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without splitting a
 * multi-byte sequence. Returns the input unchanged when it already fits.
 */
function truncateToUtf8Bytes(text: string, maxBytes: number): string {
  const bytes = utf8Bytes.encode(text)
  if (bytes.length <= maxBytes) return text
  let end = maxBytes
  // Walk back off continuation bytes until `end` sits on a lead byte (or 0).
  while (end > 0 && (bytes[end - 1]! & 0b1100_0000) === 0b1000_0000) end -= 1
  if (end > 0) {
    const lead = bytes[end - 1]!
    let sequenceLength = 1
    if ((lead & 0b1110_0000) === 0b1100_0000) sequenceLength = 2
    else if ((lead & 0b1111_0000) === 0b1110_0000) sequenceLength = 3
    else if ((lead & 0b1111_1000) === 0b1111_0000) sequenceLength = 4
    // A lead byte whose continuations were cut is itself incomplete — drop it.
    if (sequenceLength > 1 && end + (sequenceLength - 1) > maxBytes) end -= 1
  }
  return new TextDecoder().decode(bytes.slice(0, end))
}

/** Escape a value interpolated into a `<skill ...>` attribute. */
function escapeXmlAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

/**
 * POO-293 patch A3 (review P2-2): a skill body must not be able to close or
 * forge the surrounding frames. Start/end tags of the three frame tag names
 * (`skill`, `invoked_skills`, `system-reminder`) get their opening `<`
 * swapped for the full-width `＜` before inlining — a `</skill>` in the body
 * can no longer close its own block early and a forged `<system-reminder>`
 * cannot pose as server guidance. Only these three tag names are touched:
 * other markup (HTML examples, `<br>`, `<code>`, …) passes through
 * verbatim. Attribute-escaped values (slug/name/dir) never carry raw `<`.
 */
const FRAME_TAG_PATTERN = /<(\/?(?:skill|invoked_skills|system-reminder)(?=[\s/>]))/gi

function neutralizeFrameTags(body: string): string {
  return body.replace(FRAME_TAG_PATTERN, '＜$1')
}

/**
 * Mirror of the SessionManager reminder sanitizers: a quoted skill name must
 * not be able to close or forge the `<system-reminder>` frame.
 */
function sanitizeReminderText(value: string): string {
  return value.replace(/system-reminder/gi, '')
}

const INVOKED_SKILLS_HEADER =
  'The user explicitly invoked the project skills below. Their SKILL.md is included in full — follow these instructions for this request. You do not need to read these files again; companion files live under `dir`.'

function buildUnavailableReminder(
  unavailable: readonly SkillMentionUnavailable[],
  availableNames: readonly string[]
): string {
  const namedList = unavailable
    .map(entry => `"${sanitizeReminderText(entry.slug)}" (${entry.state})`)
    .join(', ')
  const availableList = availableNames.length > 0
    ? `(${availableNames.map(name => sanitizeReminderText(name)).join(', ')})`
    : '(none)'
  return `<system-reminder>\nThe user also named skill(s) that are not available: ${namedList}.\nReply in the user's language before doing anything else: say which named skills are unavailable and why, list the available project skills by name ${availableList}, and ask the user to choose one. Do not substitute another skill for an unavailable one and do not start the request yet.\n</system-reminder>`
}

/**
 * Assemble the model-facing context for one send:
 * - the `<invoked_skills>` block with each resolved skill's SKILL.md body
 *   (truncated per skill at 64KiB with a read-the-rest marker), and
 * - the `<system-reminder>` naming the unavailable mentions.
 * Skills past the 256KiB total ceiling are not inlined at all (and are not
 * reported satisfied); neither block yields `context: null`.
 */
export function buildSkillMentionContext(
  skills: readonly SkillMentionInlineInput[],
  unavailable: readonly SkillMentionUnavailable[],
  availableNames: readonly string[]
): { context: string | null; inlinedSlugs: string[] } {
  const inlinedSlugs: string[] = []
  const blocks: string[] = []
  let totalBytes = 0
  for (const skill of skills) {
    let body = truncateToUtf8Bytes(skill.content, SKILL_MENTION_INLINE_MAX_BYTES)
    if (body !== skill.content) {
      body = `${body}\n[truncated — read ${skill.dir}/SKILL.md for the rest]`
    }
    body = neutralizeFrameTags(body)
    const block = `<skill slug="${escapeXmlAttribute(skill.slug)}" name="${escapeXmlAttribute(skill.name)}" dir="${escapeXmlAttribute(skill.dir)}">\n${body}\n</skill>`
    const blockBytes = utf8Length(block)
    if (totalBytes + blockBytes > SKILL_MENTION_INLINE_TOTAL_MAX_BYTES) break
    blocks.push(block)
    totalBytes += blockBytes
    inlinedSlugs.push(skill.slug)
  }

  const parts: string[] = []
  if (blocks.length > 0) {
    parts.push(`<invoked_skills>\n${INVOKED_SKILLS_HEADER}\n${blocks.join('\n')}\n</invoked_skills>`)
  }
  if (unavailable.length > 0) {
    parts.push(buildUnavailableReminder(unavailable, availableNames))
  }
  return { context: parts.length > 0 ? parts.join('\n\n') : null, inlinedSlugs }
}

/** Collect the inline inputs for the resolved mentions, in mention order. */
export function collectInlineInputs(
  mentions: readonly SkillMentionResolution[],
  callable: readonly LoadedSkill[]
): SkillMentionInlineInput[] {
  const inputs: SkillMentionInlineInput[] = []
  for (const mention of mentions) {
    if (mention.state !== 'resolved') continue
    const skill = callable.find(candidate => candidate.slug === mention.slug)
    if (!skill) continue
    inputs.push({
      slug: skill.slug,
      name: skill.metadata.name,
      source: skill.projectSkill ? 'project' : 'space',
      skillId: skill.projectSkill?.id,
      dir: skill.path,
      content: skill.content,
    })
  }
  return inputs
}
