/**
 * POO-376 — the project file line tools' plain-text source, cached.
 *
 * The line tools (`project_context_grep` / `project_context_read_lines`)
 * answer LINE NUMBERS, so both must read ONE consistent plain-text view of a
 * file. This module is that view, entirely on the trusted side:
 *
 * - the text comes from the file's LOCAL copy in the on-device project folder
 *   (the registry-maintained download from local-files.ts — its version
 *   judgment is the authority); files over the conversion pipeline's byte
 *   ceiling are answered null straight from the same stat (review P1-5 —
 *   they never reach memory or the worker);
 * - plain-text extensions are read directly and decoded as STRICT UTF-8
 *   (review P2-1 — a non-UTF-8 plain text has no honest line view here; a
 *   read is not a heavy parse); binary formats (docx/pdf/xlsx/pptx/…) go
 *   through the SHARED markitdown worker pipeline (document-text-runner.ts —
 *   POO-318: heavy parses never run on the main loop, one conversion at a
 *   time, no in-process fallback);
 * - the converted body is cached IN MEMORY keyed by
 *   `(file record path, version)` — a version change lands on a new key and
 *   is re-read automatically (PFL-04). A same-version entry additionally
 *   re-checks the file's mtime+size+ino before reuse, so an in-place edit
 *   AND a rename-over replacement of the local copy (red line ⑥ allows
 *   both) invalidate the stale view too — the inode makes the replacement
 *   structural, not clock-dependent;
 * - racing misses for the SAME key merge into one load (review P1-3b: a
 *   failed load clears its in-flight entry, never poisons a retry), and the
 *   LRU cap covers a full full-library sweep (≥ the 20-file per-call bound;
 *   review P1-3a);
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
 * The cache: LRU by insertion order, sized to cover a FULL full-library grep
 * sweep in one pass (the per-call bound is 20 files; review P1-3a set the
 * cap above that so back-to-back sweeps keep hitting). Keyed
 * `<record path>\u0000<version>` — the version is part of the key, so PFL-04
 * invalidation is structural, not bookkeeping.
 */
const LINE_TEXT_CACHE_MAX_ENTRIES = 32
/** The stat-identity values exactly as `stat` reports them (the typings allow
 * the bigint flavor; runtime default is number — equality is what matters). */
type StatIdentity = number | bigint
interface LineTextCacheEntry {
  version: number
  text: ProjectLineText
  statMs: StatIdentity
  statSize: StatIdentity
  /** The file identity's inode — a rename-over replacement is a NEW inode
   * even when size and a coarse mtime match (review 附加: structural). */
  statIno: StatIdentity
}
const lineTextCache = new Map<string, LineTextCacheEntry>()

/** Racing same-key misses merge into ONE load (review P1-3b): a full-library
 * grep fires up to 20 file loads per call, and two racing calls for the same
 * file must not read/convert twice. Entries are removed the moment they
 * settle — a FAILED load never poisons a later retry. */
const lineTextInflight = new Map<string, Promise<ProjectLineText | null>>()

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

/** Plain-text files decode STRICTLY as UTF-8 (review P2-1) — one shared
 * decoder; `fatal` makes invalid byte sequences throw instead of mojibake. */
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true })

/**
 * The plain-text view of one local file copy at one version. `null` = the
 * text could not be made readable (unreadable file, non-UTF-8 text, oversized
 * file, converter failure, unsupported format, worker chunk missing) — the
 * caller answers the stable pc_* error, never fabricated content.
 */
export async function getProjectFileLineText(input: {
  path: string
  version: number
  logger: HandlerDeps['platform']['logger']
}): Promise<ProjectLineText | null> {
  const key = cacheKey(input.path, input.version)

  let info: Awaited<ReturnType<typeof stat>> | null = null
  try {
    info = await stat(input.path)
  } catch {
    return null
  }
  // Review P1-5: the byte-ceiling pre-check rides the SAME stat, BEFORE any
  // read or conversion is queued — an oversized file answers null without
  // entering main-process memory or waking the worker (the exact gate
  // rpc/files.ts applies to its own extraction path).
  if (info.size > EXTRACT_DOCUMENT_TEXT_LIMITS.maxBytes) return null

  // Cache hit requires the file's identity (mtime+size+ino) to be UNCHANGED —
  // a same-version in-place edit (red line ⑥) and a rename-over replacement
  // must not serve a stale view; the inode makes the replacement structural.
  const cached = lineTextCache.get(key)
  if (
    cached
    && cached.statMs === info.mtimeMs
    && cached.statSize === info.size
    && cached.statIno === info.ino
  ) {
    // Refresh LRU recency.
    lineTextCache.delete(key)
    lineTextCache.set(key, cached)
    return cached.text
  }
  // Stale (or new): the bytes at this path changed since any recorded entry —
  // older versions' entries at the same record path are dead now (PFL-04).
  dropPathEntries(input.path)

  // Racing same-key misses share one load (review P1-3b).
  const pending = lineTextInflight.get(key)
  if (pending) return pending
  const task = loadLineText(input, key, info)
  lineTextInflight.set(key, task)
  try {
    return await task
  } finally {
    // Identity-guarded: a later caller's fresh load for the same key must
    // survive this earlier caller's settle.
    if (lineTextInflight.get(key) === task) lineTextInflight.delete(key)
  }
}

/** The miss path, exactly one per key at a time (the in-flight map serializes
 * racing callers onto the first load). */
async function loadLineText(
  input: {
    path: string
    version: number
    logger: HandlerDeps['platform']['logger']
  },
  key: string,
  info: Awaited<ReturnType<typeof stat>>,
): Promise<ProjectLineText | null> {
  let body: { text: string; truncated: boolean } | null = null
  const lower = input.path.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const extension = dot >= 0 ? lower.slice(dot) : ''
  if (PLAIN_TEXT_EXTENSIONS.has(extension)) {
    // A direct read is not a heavy parse — the worker discipline (POO-318)
    // is about CONVERTERS. The character cap still applies, and neither the
    // converter seam nor the worker is ever consulted for plain text.
    // Strict UTF-8 (review P2-1): non-UTF-8 bytes throw → null → the caller
    // counts the file as skipped (mojibake is never "searched").
    try {
      const raw = await readFile(input.path)
      const decoded = strictUtf8Decoder.decode(raw)
      const truncated = decoded.length > EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars
      body = { text: truncated ? decoded.slice(0, EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars) : decoded, truncated }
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
  lineTextCache.set(key, {
    version: input.version,
    text,
    statMs: info.mtimeMs,
    statSize: info.size,
    statIno: info.ino,
  })
  // Evict the oldest entries beyond the LRU cap.
  while (lineTextCache.size > LINE_TEXT_CACHE_MAX_ENTRIES) {
    const oldest = lineTextCache.keys().next().value
    if (oldest === undefined) break
    lineTextCache.delete(oldest)
  }
  return text
}
