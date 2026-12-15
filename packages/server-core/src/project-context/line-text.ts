/**
 * POO-376 — the project file line tools' plain-text source, cached.
 *
 * The line tools (`project_context_grep` / `project_context_read_lines`)
 * answer LINE NUMBERS, so both must read ONE consistent plain-text view of a
 * file. This module is that view, entirely on the trusted side:
 *
 * - the text comes from the file's LOCAL copy in the on-device project folder
 *   (the registry-maintained download from local-files.ts — its version
 *   judgment is the authority);
 * - plain-text extensions are read as UTF-8 directly (a read is not a heavy
 *   parse); binary formats (docx/pdf/xlsx/pptx/…) go through the SHARED
 *   markitdown worker pipeline (document-text-runner.ts — POO-318: heavy
 *   parses never run on the main loop, one conversion at a time, no
 *   in-process fallback);
 * - the converted body is cached IN MEMORY keyed by
 *   `(file record path, version)` — a version change lands on a new key and
 *   is re-read automatically (PFL-04). A same-version entry additionally
 *   re-checks the file's mtime+size before reuse, so an in-place edit of the
 *   local copy (red line ⑥ allows it) invalidates the stale view too;
 * - the cache never touches disk (no cleanup lifecycle, nothing to leak) and
 *   its existence never appears in any tool description or result (PFL-03).
 */

import { readFile, stat } from 'node:fs/promises'
import type { HandlerDeps } from '../handlers/handler-deps'
import {
  convertDocumentTextInWorker,
  documentTextWorkerFactory,
  enqueueDocumentTextConversion,
  EXTRACT_DOCUMENT_TEXT_LIMITS,
} from '../handlers/rpc/document-text-runner'

/** One file's plain-text view: 1-based lines without trailing empties. */
export interface ProjectLineText {
  lines: string[]
  totalLines: number
  /** True when the converted body was cut at the character cap. */
  truncated: boolean
}

/** Plain-text extensions read directly as UTF-8 (line-faithful, no parse). */
const PLAIN_TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.mdx', '.rst', '.csv', '.tsv', '.log',
  '.json', '.yaml', '.yml', '.toml', '.ini', '.xml', '.html', '.htm',
  '.tex', '.srt', '.vtt',
])

/**
 * The cache: LRU by insertion order, small on purpose (a handful of textbook
 * -sized bodies). Keyed `<record path>\u0000<version>` — the version is part
 * of the key, so PFL-04 invalidation is structural, not bookkeeping.
 */
const LINE_TEXT_CACHE_MAX_ENTRIES = 8
interface LineTextCacheEntry {
  version: number
  text: ProjectLineText
  statMs: number
  statSize: number
}
const lineTextCache = new Map<string, LineTextCacheEntry>()

/** Test seams: swap the conversion step (no worker chunk under bun test) and
 * wipe the cache between tests. */
let lineTextConverterOverride: ((path: string) => Promise<{ text: string; truncated?: boolean }>) | null = null

export function setProjectContextLineTextConverterForTests(
  converter: ((path: string) => Promise<{ text: string; truncated?: boolean }>) | null,
): void {
  lineTextConverterOverride = converter
}

export function resetProjectContextLineTextCacheForTests(): void {
  lineTextCache.clear()
  lineTextConverterOverride = null
}

function cacheKey(path: string, version: number): string {
  return `${path}\u0000${version}`
}

/** Drop EVERY entry recorded for one file path. The module serves the CURRENT
 * bytes at a path under the caller-passed (current) version — when the bytes
 * change, entries of older versions at the same record path can never be
 * validated again (those bytes are gone), so they are dead weight. */
function dropPathEntries(path: string): void {
  const prefix = `${path}\u0000`
  for (const key of [...lineTextCache.keys()]) {
    if (key.startsWith(prefix)) lineTextCache.delete(key)
  }
}

/** Split converted body text into 1-based lines (CRLF normalized; a trailing
 * newline does not create a phantom last line). */
function splitLines(text: string): ProjectLineText {
  const normalized = text.replace(/\r\n?/g, '\n')
  const endedWithNewline = normalized.endsWith('\n')
  const raw = normalized.split('\n')
  if (endedWithNewline && raw.length > 0) raw.pop()
  return { lines: raw, totalLines: raw.length, truncated: false }
}

/**
 * The plain-text view of one local file copy at one version. `null` = the
 * text could not be made readable (unreadable file, converter failure,
 * unsupported format, worker chunk missing) — the caller answers the stable
 * pc_* error, never fabricated content.
 */
export async function getProjectFileLineText(input: {
  path: string
  version: number
  logger: HandlerDeps['platform']['logger']
}): Promise<ProjectLineText | null> {
  const key = cacheKey(input.path, input.version)

  // Cache hit requires the file's identity (mtime+size) to be UNCHANGED — a
  // same-version in-place edit (red line ⑥) must not serve a stale view.
  let info: Awaited<ReturnType<typeof stat>> | null = null
  try {
    info = await stat(input.path)
  } catch {
    return null
  }
  const cached = lineTextCache.get(key)
  if (cached && cached.statMs === info.mtimeMs && cached.statSize === info.size) {
    // Refresh LRU recency.
    lineTextCache.delete(key)
    lineTextCache.set(key, cached)
    return cached.text
  }
  // Stale (or new): the bytes at this path changed since any recorded entry —
  // older versions' entries at the same record path are dead now (PFL-04).
  dropPathEntries(input.path)

  let body: { text: string; truncated: boolean } | null = null
  const lower = input.path.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const extension = dot >= 0 ? lower.slice(dot) : ''
  if (PLAIN_TEXT_EXTENSIONS.has(extension)) {
    // A direct read is not a heavy parse — the worker discipline (POO-318)
    // is about CONVERTERS. The character cap still applies, and neither the
    // converter seam nor the worker is ever consulted for plain text.
    try {
      const raw = await readFile(input.path, 'utf8')
      const truncated = raw.length > EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars
      body = { text: truncated ? raw.slice(0, EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars) : raw, truncated }
    } catch {
      return null
    }
  } else if (lineTextConverterOverride) {
    // Test seam: replaces the CONVERTER step only (never the direct read).
    try {
      const converted = await lineTextConverterOverride(input.path)
      body = { text: converted.text, truncated: converted.truncated ?? false }
    } catch {
      return null
    }
  } else {
    // Binary format: the SHARED worker pipeline (one conversion at a time
    // process-wide). A missing chunk / timeout / unsupported format answers
    // null — honestly unreadable, never an in-process fallback.
    try {
      body = await enqueueDocumentTextConversion(async () => {
        const workerScript = documentTextWorkerFactory.resolveScript()
        const result = await convertDocumentTextInWorker(workerScript, input.path, input.logger)
        if (result.status !== 'ok') return null
        return { text: result.text, truncated: result.truncated }
      })
    } catch (error) {
      input.logger.warn?.(
        `project line text: conversion failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      return null
    }
    if (!body) return null
  }
  if (body.text.length === 0) return null

  const text = splitLines(body.text)
  text.truncated = body.truncated
  dropPathEntries(input.path)
  lineTextCache.set(key, { version: input.version, text, statMs: info.mtimeMs, statSize: info.size })
  // Evict the oldest entries beyond the small LRU cap.
  while (lineTextCache.size > LINE_TEXT_CACHE_MAX_ENTRIES) {
    const oldest = lineTextCache.keys().next().value
    if (oldest === undefined) break
    lineTextCache.delete(oldest)
  }
  return text
}
