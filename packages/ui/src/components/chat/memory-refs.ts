/**
 * POO-260 U-C12 「参考了 N 条记忆」— the renderer-side parser for the
 * machine-readable result the `memory_search` tool answers with:
 *
 *   MEMORY_SEARCH_RESULT_V1 {"count":…,"hits":[{"id":"…","kind":"entry|digest",…}]}
 *
 * `structuredContent` never reaches the renderer, so the tool-result text IS
 * the transport — same discipline as project-refs (PC_REFS_V1). This module
 * lives in packages/ui ON PURPOSE and must not import session-tools-core at
 * runtime (红线③) — the marker string is copied here and pinned on both
 * sides by fixture tests.
 *
 * Merging rules: only COMPLETED memory_search tool messages count; the
 * marker is looked for inside the LAST 4000 characters of the message text;
 * a malformed body is ignored (never breaks the turn); across messages items
 * dedupe by id; injected items (预召回注入集，服务端盖在最终答复消息上) arrive
 * separately and merge INTO this list — a tool hit's title wins the clash
 * (the fuller provenance), entries keep their via.
 */

/** Copied string twin of session-tools-core's MEMORY_SEARCH_RESULT_V1 (红线③). */
const MEMORY_SEARCH_RESULT_MARKER = 'MEMORY_SEARCH_RESULT_V1'

/** The marker is only trusted inside this trailing window of the text. */
const MEMORY_REFS_TAIL_WINDOW_CHARS = 4_000

/** Hard cap on the merged cross-message item list. */
const MEMORY_REFS_MAX_ITEMS = 100

import type { MemoryReferenceItem } from './MemoryReferencesLine'

/** Same structural slice the project-refs parser reads. */
export interface MemoryRefSourceMessage {
  role?: string
  type?: string
  status?: string
  toolName?: string
  content?: string
}

function isMemorySearchToolName(toolName: string | undefined): boolean {
  return toolName === 'memory_search'
}

function parseHitsFromText(content: string): Array<Record<string, unknown>> | null {
  const window = content.slice(-MEMORY_REFS_TAIL_WINDOW_CHARS)
  const markerIndex = window.indexOf(MEMORY_SEARCH_RESULT_MARKER)
  if (markerIndex < 0) return null
  // The marker rides INSIDE the envelope (its first field) — the opening
  // brace is the nearest '{' at-or-before the marker (also matches a bare
  // "MARKER {…}" prefix shape).
  const jsonStart = window.lastIndexOf('{', markerIndex)
  if (jsonStart < 0) return null
  // The envelope is a single JSON line; find its end by brace matching from
  // the first '{' after the marker (the marker line carries no nested text).
  let depth = 0
  let end = -1
  let inString = false
  let escaped = false
  for (let i = jsonStart; i < window.length; i++) {
    const char = window[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth++
    else if (char === '}') {
      depth--
      if (depth === 0) {
        end = i + 1
        break
      }
    }
  }
  if (end < 0) return null
  try {
    const parsed = JSON.parse(window.slice(jsonStart, end)) as { hits?: unknown }
    if (!Array.isArray(parsed.hits)) return null
    return parsed.hits as Array<Record<string, unknown>>
  } catch {
    return null
  }
}

/**
 * Merges the memory_search tool results of every qualifying message into one
 * deduplicated item list (via 'tool_hit'). Injected items merge in with
 * `mergeInjected` — a tool hit's title wins, the via keeps whichever came
 * first ('injected' is the fuller provenance of "the model actually saw it").
 * A turn with nothing yields an empty list — the row does not render.
 */
export function parseMemoryRefs(
  messages: MemoryRefSourceMessage[] | undefined | null,
  injected?: Array<{ id: string; title?: string }>,
): MemoryReferenceItem[] {
  const items: MemoryReferenceItem[] = []
  const byId = new Map<string, MemoryReferenceItem>()
  if (injected) {
    for (const ref of injected) {
      if (!ref.id || byId.has(ref.id)) continue
      const item: MemoryReferenceItem = { id: ref.id, via: 'injected', ...(ref.title ? { title: ref.title } : {}) }
      byId.set(ref.id, item)
      items.push(item)
    }
  }
  if (!messages) return items
  for (const message of messages) {
    const isToolMessage = message.type === 'tool' || message.role === 'tool'
    if (!isToolMessage) continue
    if (!isMemorySearchToolName(message.toolName)) continue
    if (message.status !== 'completed') continue
    if (typeof message.content !== 'string' || message.content.length === 0) continue
    const hits = parseHitsFromText(message.content)
    if (!hits) continue
    for (const hit of hits) {
      const id = typeof hit.id === 'string' ? hit.id : undefined
      if (!id || items.length >= MEMORY_REFS_MAX_ITEMS) continue
      const sourceSessionId = typeof hit.sourceSessionId === 'string' && hit.sourceSessionId.length > 0
        ? hit.sourceSessionId
        : undefined
      const existing = byId.get(id)
      if (existing) {
        // Same id again: the tool hit is the fuller provenance — its title
        // (and category/sourceSessionId) wins; `via` keeps whichever came
        // first ('injected' means the model actually saw it in context).
        if (typeof hit.title === 'string' && hit.title.length > 0) existing.title = hit.title
        if (typeof hit.category === 'string') existing.category = hit.category
        if (sourceSessionId) existing.sourceSessionId = sourceSessionId
        continue
      }
      const item: MemoryReferenceItem = {
        id,
        via: 'tool_hit',
        ...(typeof hit.title === 'string' && hit.title.length > 0 ? { title: hit.title } : {}),
        ...(typeof hit.category === 'string' ? { category: hit.category } : {}),
        ...(sourceSessionId ? { sourceSessionId } : {}),
        // 批 3 复查 P1-4：occurredAt 透传（工具结果里有——memory-search
        // envelope 的 digest 命中项），回链定位「该用户消息」靠它。
        ...(typeof hit.occurredAt === 'string' || typeof hit.occurredAt === 'number'
          ? { occurredAt: (typeof hit.occurredAt === 'number' ? hit.occurredAt : Date.parse(hit.occurredAt)) || undefined }
          : {}),
      }
      byId.set(id, item)
      items.push(item)
    }
  }
  return items
}
