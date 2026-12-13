/**
 * load_tools Handler (POO-349 U2b)
 *
 * The on-demand loading entry for session tools: the model names the tools it
 * needs (exact names or a keyword query over THIS turn's catalog) and the
 * host activates them for the rest of the session. Full definitions travel to
 * the model through `tool_execute_response.activeSessionTools` → the next
 * request's `body.tools` — this handler deliberately does NOT dump JSON
 * schemas into the conversation; it returns a short human-readable summary.
 *
 * Strictly catalog-scoped: names outside the current turn's eligible list are
 * reported as unavailable and never leaked beyond echoing the model's own
 * input back.
 */

import { z } from 'zod';
import type { SessionToolContext, ToolResult } from '../index.ts';
import { errorResponse, successResponse } from '../response.ts';

/** Canonical load_tools tool name (bare, no `mcp__session__` prefix). */
export const LOAD_TOOLS_TOOL_NAME = 'load_tools';

/** Session-scope name prefix used by the Pi proxy registration. */
export const SESSION_TOOL_NAME_PREFIX = 'mcp__session__';

/** Keyword search auto-activates at most this many tools per call. */
export const LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT = 5;

/** Max characters of a description's first line shown in the result text. */
const SUMMARY_MAX_CHARS = 160;

export const LoadToolsArgsSchema = z.object({
  tools: z
    .array(z.string())
    .optional()
    .describe(
      'Exact names of the tools to load, from the <tool_catalog> block. Bare names (render_ui) or prefixed names (mcp__session__render_ui) are both accepted.'
    ),
  query: z
    .string()
    .optional()
    .describe(
      'Keyword search over this turn\'s tool catalog (matches tool names and descriptions). At most 5 matching tools are activated automatically.'
    ),
  skills: z
    .array(z.string())
    .optional()
    .describe('Reserved for loading skill details. Not available yet — omit it.'),
});

export type LoadToolsArgs = z.infer<typeof LoadToolsArgsSchema>;

/** Strip the optional `mcp__session__` prefix and trim surrounding whitespace. */
export function canonicalLoadToolsName(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith(SESSION_TOOL_NAME_PREFIX)
    ? trimmed.slice(SESSION_TOOL_NAME_PREFIX.length)
    : trimmed;
}

/**
 * One-line summary of a description — the ONE shared pure helper for both the
 * <tool_catalog> index block (tool-defs.ts) and the load_tools result text
 * (this file; review item 8 deduplicated the two near-identical copies).
 *
 * Takes the first non-empty line (or the text before the first sentence
 * break), collapses internal whitespace, and truncates to a sane one-liner
 * length.
 */
export function summarizeDescription(description: string, maxChars = SUMMARY_MAX_CHARS): string {
  const firstNonEmptyLine = description
    .split('\n')
    .map(line => line.trim())
    .find(line => line.length > 0) ?? '';
  const sentenceEnd = firstNonEmptyLine.search(/[.!?。](\s|$)/);
  const firstSentence = sentenceEnd >= 0 ? firstNonEmptyLine.slice(0, sentenceEnd + 1) : firstNonEmptyLine;
  const base = (firstSentence.trim() || firstNonEmptyLine.trim()).replace(/\s+/g, ' ');
  if (base.length <= maxChars) return base;
  return `${base.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** Lowercase-insensitive tokens of a query (letters/digits/CJK runs). */
function queryTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .map(token => token.trim())
    .filter(token => token.length > 0);
}

interface MatchCandidate {
  name: string;
  description: string;
  score: number;
}

/**
 * Rank catalog tools against a query: case-insensitive token matching over
 * name and description, ordered by hit count desc, then name code-point order
 * for stability.
 */
export function rankToolsByQuery(
  eligibleTools: ReadonlyArray<{ name: string; description: string }>,
  query: string,
): MatchCandidate[] {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [];
  const candidates: MatchCandidate[] = [];
  for (const tool of eligibleTools) {
    const haystack = `${tool.name}\n${tool.description}`.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) score++;
    }
    if (score > 0) {
      candidates.push({ name: tool.name, description: tool.description, score });
    }
  }
  // Score desc, then stable code-point order on the bare name.
  return candidates.sort((a, b) =>
    b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export async function handleLoadTools(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const parsed = LoadToolsArgsSchema.safeParse(args ?? {});
  if (!parsed.success) {
    return errorResponse(`Invalid load_tools arguments: ${parsed.error.issues.map(i => i.message).join('; ')}`);
  }

  const onDemand = ctx.onDemandTools;
  if (!onDemand) {
    return errorResponse(
      'load_tools is not available in this session: on-demand tool loading is not enabled here. '
      + 'Use the tools already listed in your toolset instead.'
    );
  }

  const eligibleTools = onDemand.getEligibleTools();
  const eligibleByName = new Map(eligibleTools.map(tool => [tool.name, tool]));

  const requestedTools = parsed.data.tools ?? [];
  const query = parsed.data.query?.trim() ?? '';
  const requestedSkills = parsed.data.skills ?? [];
  const skillsRequestedOnly = requestedSkills.length > 0 && requestedTools.length === 0 && query === '';

  if (requestedTools.length === 0 && query === '' && requestedSkills.length === 0) {
    return errorResponse(
      'load_tools needs something to load: pass `tools` (exact names from the <tool_catalog> block) '
      + `or \`query\` (keyword search). This turn's catalog currently lists ${eligibleTools.length} loadable tool(s).`
    );
  }

  const lines: string[] = [];

  // Skill loading is a U3 placeholder — friendly degradation, never an error
  // unless it was the ONLY thing requested (nothing else would happen).
  if (requestedSkills.length > 0) {
    if (skillsRequestedOnly) {
      return errorResponse(
        'Loading skills via load_tools is not available yet. Load the tools you need with `tools` or `query`, and read skill instructions from their files directly.'
      );
    }
    lines.push('Note: loading skills via load_tools is not available yet — skill slugs were ignored.');
  }

  // 1. Exact-name matches (bare or mcp__session__-prefixed), catalog-scoped.
  const exactMatches: string[] = [];
  const unavailable: string[] = [];
  const seen = new Set<string>();
  for (const rawName of requestedTools) {
    const bare = canonicalLoadToolsName(rawName);
    if (eligibleByName.has(bare)) {
      if (!seen.has(bare)) {
        seen.add(bare);
        exactMatches.push(bare);
      }
    } else {
      // Echo only the model's own input back — never any catalog name.
      if (!unavailable.includes(rawName)) unavailable.push(rawName);
    }
  }

  // 2. Keyword matches over the catalog — ordered, capped for auto-activation.
  let autoActivated: string[] = [];
  let queryOverflow: string[] = [];
  let queryHadNoMatch = false;
  if (query !== '') {
    const ranked = rankToolsByQuery(eligibleTools, query);
    // POO-349 review item 6: an empty result includes punctuation-only
    // queries (tokenization yields no tokens) — report it explicitly instead
    // of leaving only the generic Tip.
    queryHadNoMatch = ranked.length === 0;
    autoActivated = ranked
      .slice(0, LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT)
      .map(candidate => candidate.name)
      .filter(name => !seen.has(name));
    for (const name of autoActivated) seen.add(name);
    // POO-349 review item 6: names already activated via `tools` (or by the
    // auto-activation above) are never double-listed as overflow.
    queryOverflow = ranked
      .slice(LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT)
      .map(candidate => candidate.name)
      .filter(name => !seen.has(name));
  }

  const toActivate = [...exactMatches, ...autoActivated];
  const { newlyActivated, alreadyActive } = onDemand.activateTools(toActivate);

  // 3. Human-readable summary — names + one-line purposes, never schemas.
  if (newlyActivated.length > 0) {
    lines.push(`Activated ${newlyActivated.length} tool(s) for the rest of this session. You can call them right away on your next turn:`);
    for (const name of newlyActivated) {
      const tool = eligibleByName.get(name);
      lines.push(`- ${SESSION_TOOL_NAME_PREFIX}${name} — ${summarizeDescription(tool?.description ?? '')}`);
    }
  }
  if (alreadyActive.length > 0) {
    lines.push(`Already active (no change): ${alreadyActivatedLine(alreadyActive)}.`);
  }
  if (unavailable.length > 0) {
    lines.push(
      `Not loaded — the following requested name(s) do not exist or are not available this turn: ${unavailable.join(', ')}.`
    );
  }
  if (query !== '' && queryHadNoMatch) {
    lines.push(
      `No eligible tools matched query "${query}". Check the exact names in the <tool_catalog> block and load them with the \`tools\` argument instead.`
    );
  }
  if (queryOverflow.length > 0) {
    lines.push(
      `Additional query matches beyond the auto-activation limit of ${LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT}: ${queryOverflow.join(', ')}. Load specific ones with the \`tools\` argument.`
    );
  }
  if (newlyActivated.length === 0 && alreadyActive.length > 0 && unavailable.length === 0 && queryOverflow.length === 0) {
    lines.push('Everything you asked for is already active — call it directly.');
  }
  lines.push(
    'Tip: if you expect to need several catalog tools this turn, load them all with a single load_tools call BEFORE reading large files.'
  );

  return successResponse(lines.join('\n'));
}

function alreadyActivatedLine(names: readonly string[]): string {
  return names.map(name => `${SESSION_TOOL_NAME_PREFIX}${name}`).join(', ');
}
