import { classifyMarkdownLinkTarget as classifyLinkTarget } from '@polo-ai/shared/utils/markdown-link-target'
import type { MarkdownLinkTarget } from '@polo-ai/shared/utils/markdown-link-target'

export type ResolvedMarkdownLinkTarget =
  | { kind: 'file'; path: string }
  | { kind: 'url'; url: string }

export { resolveFileUrlPath } from '@polo-ai/shared/utils/markdown-link-target'

/**
 * Resolve markdown link targets for the citation click dispatch.
 *
 * This is the TWO-KIND view of the POO-304 seven-step classifier (D1) kept
 * for callers that predate project-file/fact-entry targets — the full
 * classification lives in `@polo-ai/shared/utils/markdown-link-target` and
 * `Markdown.tsx` dispatches on it directly. The mapping is:
 *
 * - `file` → `file`
 * - `url` / `external` → `url` (the caller re-classifies externals itself)
 * - `project-file` / `fact-entry` / `none` → `url` of the raw target, the
 *   same treatment the pre-POO-304 code gave them (a citation source that is
 *   a reference link keeps today's external-open behavior until the
 *   reference-open work lands; `none` targets are rejected downstream).
 */
export function resolveMarkdownLinkTarget(target: string): ResolvedMarkdownLinkTarget {
  const trimmed = target.trim()
  const classified = classifyLinkTarget(trimmed)
  switch (classified.kind) {
    case 'file':
      return { kind: 'file', path: classified.path }
    case 'url':
      return { kind: 'url', url: classified.url }
    case 'external':
      return { kind: 'url', url: classified.url }
    default:
      return { kind: 'url', url: trimmed }
  }
}

/**
 * Backward-compatible classifier for tests and existing callers that only need the kind.
 */
export function classifyMarkdownLinkTarget(target: string): 'file' | 'url' {
  return resolveMarkdownLinkTarget(target).kind
}

/** Exported for typing only — see the shared module for the full contract. */
export type { MarkdownLinkTarget }

/**
 * Whether anchor text that has to stand in for a missing href is actually
 * openable (POO-172/CITE-02). Plain-text citation references ("Source 1",
 * "见来源 A") resolve to nothing openable and must render as non-interactive
 * text instead of a misleading fake link. With the POO-304 classifier (D1)
 * everything except `none` resolves to something clickable — files, web
 * URLs, external schemes and `polo-file://` references included; dangerous
 * schemes (`javascript:` etc.) and `#anchors` classify as `none`.
 */
export function isOpenableMarkdownLinkText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  return classifyLinkTarget(trimmed).kind !== 'none'
}
