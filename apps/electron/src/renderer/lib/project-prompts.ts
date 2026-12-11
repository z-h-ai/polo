/**
 * POO-305 (CMD-03 / CMD-08): client-side project prompt mechanics.
 *
 * `expandPromptInvocation` runs right before send (both send entries: the
 * conversation input and the project "new conversation" landing page). The
 * message the user sees stays `/名称 参数`; only the stored message is the
 * expanded body. A name that does not match a project prompt exactly
 * (trimmed, Latin case-insensitive) is sent verbatim as plain text.
 *
 * The draft pre-check mirrors the generated contract's input rules so the
 * page and the draft card can surface field errors before hitting the wire;
 * the server stays authoritative. POO-324: the description is no longer a
 * user field — every write path builds the wire input through
 * `buildProjectPromptWriteInput`, which derives the description from the
 * body's first non-blank line.
 */
import {
  PROJECT_PROMPT_BODY_MAX_BYTES,
  PROJECT_PROMPT_NAME_MAX_CHARS,
  PROJECT_PROMPT_NAME_PATTERN,
  PROJECT_PROMPT_RESERVED_NAMES,
  deriveProjectPromptDescription,
} from '@polo-ai/shared/protocol'
import type { CreateProjectPromptInput } from '@polo-ai/shared/protocol'

/** The slice of a project prompt the expansion and panel flows need. */
export interface PromptTemplateRef {
  name: string
  body: string
}

const ARGUMENTS_PLACEHOLDER = /\$ARGUMENTS/g

/** CMD-03: names compare trimmed and case-insensitively. P3-13: the fold is
 * `toLowerCase()` — the SAME Unicode folding the server's validation applies —
 * so `Übung` and `übung` hit each other; Chinese characters compare verbatim. */
export function normalizePromptName(name: string): string {
  return name.trim().toLowerCase()
}

/** CMD-04 / CMD-12: picking a prompt inserts `/名称 ` at the start of the
 * message body — the name IS what the user typed, so selection re-derives it
 * from the prompt (not from the typed filter). */
export function formatPromptInvocation(name: string): string {
  return `/${name.trim()} `
}

/**
 * CMD-03. `message` must start with `/`; the name runs to the first
 * whitespace, everything after that first whitespace is the (single,
 * verbatim) argument. Non-matching names return the message unchanged.
 */
export function expandPromptInvocation(message: string, prompts: ReadonlyArray<PromptTemplateRef>): string {
  if (!message.startsWith('/')) return message

  const afterSlash = message.slice(1)
  const firstWhitespace = /\s/.exec(afterSlash)
  const rawName = firstWhitespace ? afterSlash.slice(0, firstWhitespace.index) : afterSlash
  if (!rawName) return message
  const args = firstWhitespace ? afterSlash.slice(firstWhitespace.index + 1) : ''
  // Whitespace-only "arguments" count as no arguments: a trailing blank after
  // the name must not be appended to the body nor crowd out an empty slot.
  const hasArguments = args.trim().length > 0

  const normalized = normalizePromptName(rawName)
  const hit = prompts.find(prompt => normalizePromptName(prompt.name) === normalized)
  if (!hit) return message

  const replacement = hasArguments ? args : ''
  // Detect with a stateless check: a module-level global regex would carry
  // lastIndex across calls and misjudge later bodies.
  if (hit.body.includes('$ARGUMENTS')) {
    // P1-1: the replacement is DATA, not a replacement pattern — the function
    // form keeps `$$`, `$&` or `` $` `` in the user's arguments verbatim
    // instead of letting String.replace interpret them.
    return hit.body.replace(ARGUMENTS_PLACEHOLDER, () => replacement)
  }
  // Plan default: a body without $ARGUMENTS still must not silently drop the
  // arguments — they join after the body, separated by a blank line.
  return hasArguments ? `${hit.body}\n\n${args}` : hit.body
}

export type ProjectPromptFieldName = 'name' | 'body'

export type ProjectPromptFieldIssue =
  | 'name_blank'
  | 'name_too_long'
  | 'name_invalid_characters'
  | 'name_reserved'
  | 'name_conflicts_with_existing'
  | 'body_blank'
  | 'body_contains_nul'
  | 'body_too_large'

export interface ProjectPromptDraftInput {
  name: string
  body: string
  /** Names already in the project; the Latin case-insensitive uniqueness key. */
  existingNames?: ReadonlyArray<string>
  /** When editing, pass the prompt's own current name so it does not collide with itself. */
  ignoreExistingName?: string
}

const codePointLength = (value: string): number => [...value].length

/**
 * CMD-08: client pre-check of one draft against the contract's rules —
 * name pattern/length/reserved/uniqueness, body presence and UTF-8 byte
 * ceiling. POO-324: the description is derived from the body (see
 * `deriveProjectPromptDescription`), so there is no description field left
 * to pre-check. Returns every violated field issue; the server stays
 * authoritative.
 */
export function collectProjectPromptDraftIssues(input: ProjectPromptDraftInput): ProjectPromptFieldIssue[] {
  const issues: ProjectPromptFieldIssue[] = []
  const name = input.name.trim()

  if (!name) issues.push('name_blank')
  else {
    if (codePointLength(name) > PROJECT_PROMPT_NAME_MAX_CHARS) issues.push('name_too_long')
    if (!PROJECT_PROMPT_NAME_PATTERN.test(name)) issues.push('name_invalid_characters')
    if ((PROJECT_PROMPT_RESERVED_NAMES as readonly string[]).includes(name.toLowerCase())) {
      issues.push('name_reserved')
    }
    const normalizedInput = normalizePromptName(name)
    const ignored = input.ignoreExistingName ? normalizePromptName(input.ignoreExistingName) : null
    if (
      input.existingNames?.some(existing => {
        const normalizedExisting = normalizePromptName(existing)
        return normalizedExisting !== ignored && normalizedExisting === normalizedInput
      })
    ) {
      issues.push('name_conflicts_with_existing')
    }
  }

  const body = input.body
  // P3-14 / POO-324: the contract bounds the body by min(1) + NUL + the byte
  // ceiling — a whitespace-only body carries no derivable description and
  // reads as blank to the user, so blank means "trim() is empty" here (the
  // server's own min(1) stays authoritative for the wire shape).
  if (body.trim().length === 0) issues.push('body_blank')
  else {
    if (body.includes('\u0000')) issues.push('body_contains_nul')
    if (new TextEncoder().encode(body).byteLength > PROJECT_PROMPT_BODY_MAX_BYTES) issues.push('body_too_large')
  }

  return issues
}

/** The two user-facing fields of a prompt write (POO-324: no description). */
export interface ProjectPromptWriteFields {
  name: string
  body: string
}

/**
 * POO-324: the ONE constructor for every write payload (create, update,
 * submit-proposal, draft-card save). The name is trimmed; the body travels
 * verbatim; the description is derived from the body's first non-blank line
 * (see `deriveProjectPromptDescription`). The derivation satisfies the
 * generated contract's `nonBlank(500)` whenever the body itself has a
 * non-blank line; a blank-only body yields '' and a first line containing
 * NUL trips the NUL guard — both are gated by the callers' draft pre-check
 * (`collectProjectPromptDraftIssues`) before this constructor runs.
 */
export function buildProjectPromptWriteInput({ name, body }: ProjectPromptWriteFields): CreateProjectPromptInput {
  return {
    name: name.trim(),
    description: deriveProjectPromptDescription(body),
    body,
  }
}
