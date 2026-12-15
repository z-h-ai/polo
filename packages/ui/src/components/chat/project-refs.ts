/**
 * POO-261 C7 / D12 「参考了」— the renderer-side parser for the machine-
 * readable reference line the `project_context_search` /
 * `project_context_read` tools — and, since POO-376 review P1-2, the
 * `project_context_grep` / `project_context_read_lines` tools — append to
 * every successful tool_result:
 *
 *   PC_REFS_V1 {"items":[{"kind":"asset","id":"…","version":3,"name":"…","layer":"fact","via":"read"},…]}
 *
 * `structuredContent` never reaches the renderer, so the trailing line IS the
 * transport. This module lives in packages/ui ON PURPOSE and must not import
 * session-tools-core at runtime (红线③) — the marker string is copied here
 * and pinned on both sides by fixture tests.
 *
 * Parsing rules (D12): only COMPLETED tool messages of the known lookup-tool
 * names count; the marker is looked for inside the LAST 4000 characters of
 * the message text; a malformed line is ignored (never breaks the turn);
 * across messages items dedupe by `kind+id`; when the same id surfaces again
 * with a different `via`, `read` wins (the fuller provenance); the merged
 * list is capped at 100 items.
 */

/** Copied string twin of session-tools-core's PC_REFS_V1_MARKER (红线③). */
const PC_REFS_V1_MARKER = 'PC_REFS_V1'

/** The marker is only trusted inside this trailing window of the text. */
const PC_REFS_TAIL_WINDOW_CHARS = 4_000

/** Hard cap on the merged cross-message item list (D12). */
const PC_REFS_MAX_ITEMS = 100

export interface ProjectRefItem {
  kind: 'asset' | 'entry'
  id: string
  version: number
  /** File name (assets) or entry title (entries). */
  name: string
  layer: 'fact' | 'material'
  /** Which tool call surfaced the item: search or read (read wins on clash). */
  via: 'search' | 'read'
}

export interface ProjectRefsResult {
  count: number
  items: ProjectRefItem[]
}

/**
 * The structural slice of a chat message / activity the parser reads. Both
 * the raw message shape (`role`/`content`) and TurnCard's ActivityItem
 * (`type`/`toolName`/`status`/`content`) satisfy it — the parser only relies
 * on these optional fields, so the caller can pass either without mapping.
 */
export interface ProjectRefSourceMessage {
  role?: string
  type?: string
  status?: string
  toolName?: string
  content?: string
}

/** Tool-name predicate: the project lookup tools whose results carry the
 * reference line — search/read plus the POO-376 line-level pair (review
 * P1-2). Registry tools surface under the bare name and the session MCP
 * prefix (same twin-shape convention as the distill card). */
export function isProjectRefsToolName(name: string | undefined): boolean {
  return name === 'project_context_search'
    || name === 'project_context_read'
    || name === 'project_context_grep'
    || name === 'project_context_read_lines'
    || name === 'mcp__session__project_context_search'
    || name === 'mcp__session__project_context_read'
    || name === 'mcp__session__project_context_grep'
    || name === 'mcp__session__project_context_read_lines'
}

/** Structural guard for one parsed item — a wrong-shaped item voids the LINE
 * (the producer writes whole lines; a partial line is a broken line). */
function isProjectRefItem(value: unknown): value is ProjectRefItem {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Record<string, unknown>
  return (item.kind === 'asset' || item.kind === 'entry')
    && typeof item.id === 'string' && item.id.length > 0
    && typeof item.version === 'number' && Number.isFinite(item.version) && item.version >= 1
    && typeof item.name === 'string' && item.name.length > 0
    && (item.layer === 'fact' || item.layer === 'material')
    && (item.via === 'search' || item.via === 'read')
}

/** Extracts this message's items from its trailing PC_REFS_V1 line, or null
 * when the message carries no (valid) marker line. */
function parseRefsLine(content: string): ProjectRefItem[] | null {
  const tail = content.length > PC_REFS_TAIL_WINDOW_CHARS
    ? content.slice(-PC_REFS_TAIL_WINDOW_CHARS)
    : content
  // The producer appends the line as the LAST line; scan from the bottom and
  // take the first (== last) line that carries the marker prefix.
  const lines = tail.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (line === undefined || !line.startsWith(`${PC_REFS_V1_MARKER} `)) continue
    try {
      const parsed = JSON.parse(line.slice(PC_REFS_V1_MARKER.length + 1)) as { items?: unknown }
      if (!Array.isArray(parsed.items)) return null
      const items: ProjectRefItem[] = []
      for (const raw of parsed.items) {
        if (isProjectRefItem(raw)) items.push(raw)
        if (items.length >= PC_REFS_MAX_ITEMS) break
      }
      return items
    } catch {
      // A malformed line is ignored (D12: bad line → no refs from this
      // message), and the scan keeps looking upward for an earlier marker.
      return null
    }
  }
  return null
}

/**
 * Merges the PC_REFS_V1 lines of every qualifying tool message into one
 * deduplicated item list. Messages that are not completed search/read tool
 * results (streaming, errored, other tools, user/assistant text) contribute
 * nothing; a turn with no references yields `{ count: 0, items: [] }` — the
 * row simply does not render.
 */
export function parseProjectRefs(messages: ProjectRefSourceMessage[] | undefined | null): ProjectRefsResult {
  const items: ProjectRefItem[] = []
  const byKey = new Map<string, ProjectRefItem>()
  if (!messages) return { count: 0, items }
  for (const message of messages) {
    const isToolMessage = message.type === 'tool' || message.role === 'tool'
    if (!isToolMessage) continue
    if (!isProjectRefsToolName(message.toolName)) continue
    if (message.status !== 'completed') continue
    if (typeof message.content !== 'string' || message.content.length === 0) continue
    const messageItems = parseRefsLine(message.content)
    if (!messageItems) continue
    for (const item of messageItems) {
      const key = `${item.kind}:${item.id}`
      const existing = byKey.get(key)
      if (!existing) {
        if (items.length >= PC_REFS_MAX_ITEMS) break
        byKey.set(key, item)
        items.push(item)
        continue
      }
      // Same id again: `read` is the fuller provenance and wins the clash.
      if (item.via === 'read') existing.via = 'read'
    }
  }
  return { count: items.length, items }
}
