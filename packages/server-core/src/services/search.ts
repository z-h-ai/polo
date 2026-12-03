/**
 * Session Content Search Service
 *
 * Uses ripgrep to search session content (JSONL files).
 * Returns matches with session IDs and context snippets.
 */

import { spawn, ChildProcess } from 'child_process';
import { existsSync } from 'fs';
// NOTE: imported as `resolvePath` — a bare `resolve` would be shadowed by
// the Promise executor's `resolve` parameter inside searchSessions below.
import { resolve as resolvePath, sep } from 'path';
import { resolveBackendHostTooling } from '@polo-ai/shared/agent/backend';
import { createScopedLogger, CONSOLE_LOGGER, type PlatformServices, type Logger } from '../runtime/platform';

/**
 * Thrown when the search service cannot run (e.g. ripgrep binary not found).
 * Clients should catch this and show an "unavailable" state instead of "0 results".
 */
export class SearchUnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'SearchUnavailableError';
  }
}

// Track current search process to cancel on new search
let currentSearchProcess: ChildProcess | null = null;

// Module-level platform ref — set once during init via setSearchPlatform()
let _platform: PlatformServices | null = null;

// Scoped loggers — upgraded from console fallback when setSearchPlatform() is called
let handlerLog: Logger = createScopedLogger(CONSOLE_LOGGER, 'handler');
let searchLog: Logger = createScopedLogger(CONSOLE_LOGGER, 'search');

export function setSearchPlatform(platform: PlatformServices): void {
  _platform = platform;
  handlerLog = createScopedLogger(platform.logger, 'handler');
  searchLog = createScopedLogger(platform.logger, 'search');
}

/**
 * Search result for a single match
 */
export interface SearchMatch {
  /** Session ID (extracted from file path) */
  sessionId: string;
  /** Line number in the JSONL file */
  lineNumber: number;
  /** The matched text snippet with context */
  snippet: string;
  /** The raw matched text (without context) */
  matchText: string;
}

/**
 * Aggregated search results for a session
 */
export interface SessionSearchResult {
  sessionId: string;
  /** Number of matches found in this session */
  matchCount: number;
  /** First few matches with context */
  matches: SearchMatch[];
}

/**
 * Options for session search
 */
export interface SearchOptions {
  /** Maximum time to wait for search (ms). Default: 5000 */
  timeout?: number;
  /** Maximum matches per session. Default: 3 */
  maxMatchesPerSession?: number;
  /** Maximum total sessions to return. Default: 50 */
  maxSessions?: number;
  /** Case insensitive search. Default: true */
  ignoreCase?: boolean;
  /** Search ID for correlating logs across stages */
  searchId?: string;
  /**
   * POO-254: optional authoritative-directory allowlist. The callback receives
   * the RESOLVED directory containing the matched session.jsonl; returning
   * false drops the hit entirely (not counted, no snippet extracted).
   */
  acceptSessionDir?: (sessionDir: string) => boolean;
}

/**
 * Get the path to the ripgrep binary.
 * Path discovery is delegated to backend runtime tooling resolvers.
 */
function getRipgrepPath(): string | undefined {
  if (!_platform) throw new Error('setSearchPlatform() must be called before search');
  const { ripgrepPath } = resolveBackendHostTooling({
    hostRuntime: {
      appRootPath: _platform.appRootPath,
      resourcesPath: _platform.resourcesPath,
      isPackaged: _platform.isPackaged,
    },
  });
  return ripgrepPath;
}

/**
 * Escape special regex characters in a string
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract a snippet from raw JSON line without full parsing.
 * Uses regex to extract content field and a window around the match.
 * This avoids expensive JSON.parse() on large message lines.
 */
function extractSnippetFast(rawLine: string, matchText: string, maxLength = 150): string {
  try {
    // Extract the "content" field value using regex
    // Handles both string content and the start of array content
    const contentMatch = rawLine.match(/"content"\s*:\s*"((?:[^"\\]|\\.)*)"/);

    if (contentMatch) {
      // Simple string content - unescape and extract window around match
      const content = contentMatch[1]
        .replace(/\\n/g, ' ')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');

      const lowerContent = content.toLowerCase();
      const lowerMatch = matchText.toLowerCase();
      const matchPos = lowerContent.indexOf(lowerMatch);

      if (matchPos >= 0) {
        const halfLength = Math.floor(maxLength / 2);
        const start = Math.max(0, matchPos - halfLength);
        const end = Math.min(content.length, start + maxLength);

        let snippet = content.slice(start, end);
        if (start > 0) snippet = '...' + snippet;
        if (end < content.length) snippet = snippet + '...';
        return snippet;
      }

      // Match not in content field, return start of content
      if (content.length > maxLength) {
        return content.slice(0, maxLength) + '...';
      }
      return content;
    }

    // Content might be an array (Claude format) - extract first text block
    const textBlockMatch = rawLine.match(/"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (textBlockMatch) {
      const text = textBlockMatch[1]
        .replace(/\\n/g, ' ')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');

      if (text.length > maxLength) {
        return text.slice(0, maxLength) + '...';
      }
      return text;
    }

    // Fallback: extract a window around the match from raw line
    const lowerLine = rawLine.toLowerCase();
    const lowerMatch = matchText.toLowerCase();
    const matchPos = lowerLine.indexOf(lowerMatch);

    if (matchPos >= 0) {
      const halfLength = Math.floor(maxLength / 2);
      const start = Math.max(0, matchPos - halfLength);
      const end = Math.min(rawLine.length, start + maxLength);
      let snippet = rawLine.slice(start, end).replace(/\\n/g, ' ');
      if (start > 0) snippet = '...' + snippet;
      if (end < rawLine.length) snippet = snippet + '...';
      return snippet;
    }

    return '';
  } catch {
    return '';
  }
}

/**
 * Search session content using ripgrep.
 *
 * @param query - Search query (plain text, will be escaped)
 * @param sessionsDir - Path to the sessions directory, or POO-254: an
 *   authoritative set of session roots (legacy root + in-scope project
 *   stores), deduped/resolved internally and filtered to existing dirs
 * @param options - Search options
 * @returns Promise resolving to array of session search results
 */
export async function searchSessions(
  query: string,
  sessionsDir: string | readonly string[],
  options: SearchOptions = {}
): Promise<SessionSearchResult[]> {
  const {
    timeout = 5000,
    maxMatchesPerSession = 3,
    maxSessions = 50,
    ignoreCase = true,
    searchId = Date.now().toString(36),
    acceptSessionDir,
  } = options;

  if (!query.trim()) {
    return [];
  }

  const startTime = Date.now();
  searchLog.info('ripgrep:start', { searchId, query });

  const rgPath = getRipgrepPath();
  handlerLog.debug('[search] Ripgrep path:', rgPath);
  if (!rgPath || !existsSync(rgPath)) {
    handlerLog.error('[search] ripgrep binary not found:', rgPath);
    throw new SearchUnavailableError(`ripgrep binary not found: ${rgPath ?? 'undefined'}`);
  }

  let searchDirs: string[];
  if (Array.isArray(sessionsDir)) {
    // POO-254: dedupe resolved roots and scan only the ones that exist.
    const roots: readonly string[] = sessionsDir;
    searchDirs = [...new Set(roots.map(dir => resolvePath(dir)))].filter(dir => existsSync(dir));
    if (searchDirs.length === 0) {
      handlerLog.warn('[search] None of the requested session directories exist');
      return [];
    }
    handlerLog.debug('[search] Session roots:', searchDirs.length);
  } else {
    // Manual narrowing: Array.isArray does not discriminate readonly arrays.
    const sessionsRoot: string = sessionsDir as string;
    handlerLog.debug('[search] Sessions directory:', sessionsRoot);
    if (!existsSync(sessionsRoot)) {
      handlerLog.warn('[search] Sessions directory not found:', sessionsRoot);
      return [];
    }
    searchDirs = [sessionsRoot];
  }

  return new Promise((resolve) => {
    const results = new Map<string, SessionSearchResult>();
    let buffer = '';

    // Build ripgrep arguments
    const args = [
      '--json',           // JSON output format (NDJSON)
      '--max-count', '10', // Limit matches per file to prevent huge results
      '-g', '**/session.jsonl', // Only search session.jsonl files
    ];

    if (ignoreCase) {
      args.push('-i');
    }

    // Use regex pattern that:
    // 1. Only matches user/assistant message lines (skips huge tool_result lines)
    // 2. Requires the query to appear somewhere in the line
    // This filters at ripgrep level, avoiding 70x more data being sent to Node.js
    //
    // Note: "type" field position varies — messageToStored() uses rest-spread before
    // adding type, so "type" can appear anywhere in the JSON line, not just after "id".
    const escapedQuery = escapeRegex(query);
    args.push('-e', `"type":"(user|assistant)".*${escapedQuery}|${escapedQuery}.*"type":"(user|assistant)"`);
    args.push(...searchDirs);

    // Cancel previous search if still running (user typed new query)
    if (currentSearchProcess) {
      // Platform-aware termination (SIGTERM doesn't exist on Windows)
      if (process.platform === 'win32') {
        currentSearchProcess.kill();
      } else {
        currentSearchProcess.kill('SIGTERM');
      }
      currentSearchProcess = null;
    }

    const rg = spawn(rgPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
    });
    currentSearchProcess = rg;

    // Set up timeout
    const timeoutHandle = setTimeout(() => {
      // Platform-aware termination (SIGTERM doesn't exist on Windows)
      if (process.platform === 'win32') {
        rg.kill();
      } else {
        rg.kill('SIGTERM');
      }
      handlerLog.warn('[search] Search timed out after', timeout, 'ms');
    }, timeout);

    rg.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();

      // Process complete lines
      const lines = buffer.split('\n');
      buffer = lines.pop() || ''; // Keep incomplete line in buffer

      for (const line of lines) {
        if (!line.trim()) continue;

        try {
          const result = JSON.parse(line);

          // We only care about 'match' type results
          if (result.type !== 'match') continue;

          const data = result.data;
          const filePath = data.path?.text;
          if (!filePath) continue;

          // Extract session ID from path: .../sessions/{sessionId}/session.jsonl
          const pathParts = filePath.split(/[/\\]/);
          const jsonlIndex = pathParts.findIndex((p: string) => p === 'session.jsonl');
          if (jsonlIndex < 1) continue;

          const sessionId = pathParts[jsonlIndex - 1];
          if (!sessionId) continue;

          // POO-254: authoritative-directory allowlist. pathParts comes from
          // splitting on BOTH separators — re-join with the platform
          // separator and resolve so the callback receives the same
          // normalized directory form its allowlist set was built with.
          const sessionDir = resolvePath(pathParts.slice(0, jsonlIndex).join(sep));
          if (acceptSessionDir && !acceptSessionDir(sessionDir)) continue;

          // Skip header line (line 1)
          const lineNumber = data.line_number;
          if (lineNumber === 1) continue;

          // Get the raw line content
          const rawLine = data.lines?.text || '';

          // Skip intermediate messages using fast string search (no JSON.parse needed)
          // This is much faster than parsing the entire message JSON
          if (rawLine.includes('"isIntermediate":true')) continue;

          // Skip messages with base64-encoded content (images, attachments)
          // The query can match inside base64 noise, producing false positives.
          // Covers both content blocks ("type":"base64") and attachment thumbnails.
          if (rawLine.includes('base64')) continue;

          // Get or create session result
          let sessionResult = results.get(sessionId);
          if (!sessionResult) {
            sessionResult = {
              sessionId,
              matchCount: 0,
              matches: [],
            };
            results.set(sessionId, sessionResult);
          }

          sessionResult.matchCount += data.submatches?.length || 1;

          // Only extract snippets for first maxSessions (skip expensive work for the rest)
          // ripgrep continues to count total sessions for "showing X of Y" display
          if (results.size <= maxSessions && sessionResult.matches.length < maxMatchesPerSession) {
            const matchText = data.submatches?.[0]?.match?.text || query;

            // Use fast snippet extraction (no JSON.parse)
            sessionResult.matches.push({
              sessionId,
              lineNumber,
              snippet: extractSnippetFast(rawLine, matchText),
              matchText,
            });
          }
        } catch (e) {
          // Skip malformed JSON lines
          handlerLog.debug('[search] Failed to parse ripgrep output:', e);
        }
      }
    });

    rg.stderr.on('data', (data: Buffer) => {
      handlerLog.warn('[search] ripgrep stderr:', data.toString());
    });

    // Log the command being executed
    handlerLog.debug('[search] Running ripgrep:', rgPath, args.join(' '));

    rg.on('close', (code) => {
      clearTimeout(timeoutHandle);
      // Clear reference if this is still the current search
      if (currentSearchProcess === rg) {
        currentSearchProcess = null;
      }

      if (code !== 0 && code !== 1) {
        // Exit code 1 means no matches found (not an error)
        handlerLog.debug('[search] ripgrep exited with code:', code);
      }

      // Convert map to array, sorted by match count (descending)
      const resultArray = Array.from(results.values());
      resultArray.sort((a, b) => b.matchCount - a.matchCount);

      // POO-254: the cap used to gate only snippet extraction — the full
      // array was resolved regardless. Honor maxSessions for real.
      const limited = resultArray.slice(0, maxSessions);

      searchLog.info('ripgrep:complete', {
        searchId,
        durationMs: Date.now() - startTime,
        totalSessions: resultArray.length,
        returnedSessions: limited.length,
      });

      resolve(limited);
    });

    rg.on('error', (error) => {
      clearTimeout(timeoutHandle);
      handlerLog.error('[search] ripgrep error:', error);
      resolve([]);
    });
  });
}
