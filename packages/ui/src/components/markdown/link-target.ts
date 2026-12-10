import { classifyMarkdownLinkTarget as classifyLinkTarget } from '@polo-ai/shared/utils/markdown-link-target'
import type { MarkdownLinkTarget } from '@polo-ai/shared/utils/markdown-link-target'

export type ResolvedMarkdownLinkTarget =
  | { kind: 'file'; path: string }
  | { kind: 'url'; url: string }
  /** `project-file` / `fact-entry` / `none` targets — never a URL (复查 P2-2). */
  | { kind: 'blocked'; reason: 'reference-target' }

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
 * - `project-file` / `fact-entry` / `none` → `blocked` (复查 P2-2: the raw
 *   `polo-file:` text must never resurface as an external open — the caller
 *   re-classifying the raw target itself would hand it to the OS handler).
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
      return { kind: 'blocked', reason: 'reference-target' }
  }
}

/** Exported for typing only — see the shared module for the full contract. */
export type { MarkdownLinkTarget }
