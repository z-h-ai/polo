/**
 * load_tools Handler (POO-349 U2b, skills via POO-350 U3)
 *
 * The on-demand loading entry for session tools: the model names the tools it
 * needs (exact names or a keyword query over THIS turn's catalog) and the
 * host activates them for the rest of the session. Full definitions travel to
 * the model through `tool_execute_response.activeSessionTools` → the next
 * request's `body.tools` — this handler deliberately does NOT dump JSON
 * schemas into the conversation; it returns a short human-readable summary.
 *
 * `skills` (POO-350 U3) returns skill details as RETURN TEXT only: the full
 * description, matching globs and the exact SKILL.md path for each slug the
 * host resolves against this turn's skill snapshot — never an activation, so
 * skills never alter `activeSessionTools` or `body.tools`. Reading the
 * returned SKILL.md stays on the existing read-first authorization path.
 *
 * POO-356 Plan A Step 3a adds the `deliveryMode: 'inline-schema'` dispatcher
 * variant: instead of activating into the header, the result text carries the
 * full description + input JSON Schema of each requested tool (exact spike
 * format) and the model invokes via `mcp__session__use_tool` — activateTools
 * never runs in this mode and the header stays byte-frozen.
 *
 * Strictly catalog-scoped: names/slugs outside the current turn's eligible
 * lists are reported as unavailable and never leaked beyond echoing the
 * model's own input back.
 */

import { z } from 'zod';
import type { SessionToolContext, ToolResult } from '../index.ts';
import { errorResponse, successResponse } from '../response.ts';

/** Canonical load_tools tool name (bare, no `mcp__session__` prefix). */
export const LOAD_TOOLS_TOOL_NAME = 'load_tools';

/**
 * POO-356 Plan A Step 3a: canonical use_tool dispatcher entry name (bare, no
 * `mcp__session__` prefix). Defined HERE beside LOAD_TOOLS_TOOL_NAME — this
 * module is the leaf of the tool-defs ↔ load-tools import graph (tool-defs
 * imports it, never the reverse), so both the resident predicate below and
 * tool-defs can share one definition without an initialization cycle.
 */
export const USE_TOOL_TOOL_NAME = 'use_tool';

/** Session-scope name prefix used by the Pi proxy registration. */
export const SESSION_TOOL_NAME_PREFIX = 'mcp__session__';

/** POO-356 Plan A Step 3a: the prefixed use_tool name the Pi proxy registers. */
export const USE_TOOL_TOOL_NAME_PREFIXED = `mcp__session__${USE_TOOL_TOOL_NAME}`;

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
    .describe(
      'Skill slugs from the <skill_catalog> block whose full description, matching globs and exact SKILL.md path you need. Can be combined with `tools` in one call. Read the returned SKILL.md with the Read tool before using a skill.'
    ),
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

// ============================================================
// POO-356 Plan A Step 3a — inline-schema delivery (dispatcher)
// ============================================================

/**
 * POO-356 Plan A Step 3a: the full resident bare-name predicate of the
 * on-demand flow — the two ON_DEMAND_RESIDENT_TOOL_NAMES members (load_tools,
 * request_user_input) plus the use_tool dispatcher entry. Resident tools are
 * always invocable by name, must NEVER be listed in `<tool_catalog>`, never
 * delivered by load_tools (neither activated into the header nor delivered
 * inline), and never counted into the loaded/header set.
 *
 * Deliberately a HELPER instead of a new ON_DEMAND_RESIDENT_TOOL_NAMES member
 * so every existing consumer of that constant (header resident-core assembly,
 * promotion bookkeeping, tests that pin its contents) keeps its exact previous
 * behavior. Lives here beside summarizeDescription (the shared pure-helper home
 * used by both the tool-defs catalog builder and this handler) and reads the
 * names from local definitions — importing ON_DEMAND_RESIDENT_TOOL_NAMES back
 * from tool-defs would create an initialization cycle. tool-defs
 * (ON_DEMAND_RESIDENT_TOOL_NAMES) and this predicate must stay in sync; the
 * session-tools-core tests pin the containment.
 */
export function isOnDemandResidentBareName(bare: string): boolean {
  return bare === LOAD_TOOLS_TOOL_NAME || bare === 'request_user_input' || bare === USE_TOOL_TOOL_NAME;
}

/**
 * One inline-schema entry — byte-identical to the POO-355 dispatcher spike's
 * `formatSchemaEntry` (`glm-dispatcher-spike.ts`), the validated model-facing
 * format: `### <bare>` / `Description: <full description>` / `Input JSON
 * Schema:` + a fenced ```json block carrying the SINGLE-LINE compact
 * `JSON.stringify(schema)`. Shared by the load_tools inline result and the
 * use_tool Zod self-healing error so both surfaces render one tool the same
 * way.
 */
export function formatInlineToolSchemaEntry(
  bare: string,
  description: string,
  schema: Record<string, unknown>,
): string {
  return [
    `### ${bare}`,
    `Description: ${description}`,
    'Input JSON Schema:',
    '```json',
    JSON.stringify(schema),
    '```',
  ].join('\n');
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
    const skillHint = onDemand.loadSkills ? ', `skills` (aliases from `<skill_catalog>`),' : '';
    return errorResponse(
      `load_tools needs something to load: pass \`tools\` (exact names from the <tool_catalog> block)${skillHint} `
      + `or \`query\` (keyword search). This turn's catalog currently lists ${eligibleTools.length} loadable tool(s).`
    );
  }

  // POO-356 Plan A Step 3a: 'inline-schema' = dispatcher delivery. The full
  // description + input JSON Schema ride the RESULT TEXT and the model invokes
  // via mcp__session__use_tool — the header (body.tools) NEVER changes, so
  // activateTools must NOT run in this mode. 'header' / undefined keeps the
  // byte-identical activation behavior below.
  const inlineMode = onDemand.deliveryMode === 'inline-schema';

  const lines: string[] = [];
  // Skills render into their own bucket so the inline (dispatcher) mode can
  // keep the spike's section order — tool schemas FIRST, skill text AFTER —
  // while the header mode preserves the historical skills-first order.
  const skillLines: string[] = [];

  // POO-350 U3: skill detail lookups. Strictly catalog-scoped like tools: the
  // host resolves slugs against THIS turn's available skill snapshot; slugs
  // outside it are reported as missing (echoing only the model's own input).
  // Skills ride as RETURN TEXT only — they never enter the activation set or
  // `body.tools`; reading the returned SKILL.md stays on the existing
  // read-first authorization path. Hosts without `loadSkills` (U2b-era) get
  // the same friendly degradation as before.
  if (requestedSkills.length > 0) {
    if (!onDemand.loadSkills) {
      if (skillsRequestedOnly) {
        return errorResponse(
          'Loading skills via load_tools is not available in this session. Load the tools you need with `tools` or `query`, and read skill instructions from their files directly.'
        );
      }
      skillLines.push('Note: skill slugs were ignored — skill loading is not available in this session.');
    } else {
      const { found, missing } = onDemand.loadSkills(requestedSkills);
      if (found.length > 0) {
        skillLines.push(`Skill details for ${found.length} skill(s). Read each SKILL.md with the Read tool BEFORE using the skill and follow its instructions (the read is turn-authorized):`);
        for (const skill of found) {
          const label = skill.name && skill.name !== skill.slug ? `${skill.slug} (${skill.name})` : skill.slug;
          skillLines.push(`- ${label}: ${skill.description}`);
          if (skill.globs?.length) {
            skillLines.push(`  Matching globs: ${skill.globs.join(', ')}`);
          }
          skillLines.push(`  SKILL.md: ${skill.readPath}`);
        }
      }
      if (missing.length > 0) {
        skillLines.push(
          `Skill(s) not loaded — the following slug(s) do not exist or are not available this turn: ${missing.join(', ')}. Check the exact slugs in the <skill_catalog> block.`
        );
      }
      if (found.length === 0 && missing.length === 0) {
        skillLines.push('No resolvable skill slugs were provided.');
      }
    }
  }
  if (!inlineMode) {
    // Header mode: keep the historical text order byte-for-byte.
    lines.push(...skillLines);
  }

  if (inlineMode) {
    // ── Dispatcher delivery: schemas in the result text, header untouched ──
    const hasToolsRequest = requestedTools.length > 0 || query !== '';
    const toolLines: string[] = [];
    let toolsError = false;
    if (hasToolsRequest) {
      // POO-356 review: deliverability LOOKS the full inline definition up to
      // decide if a tool can be served — capture that lookup so the render
      // loop below REUSES it instead of calling getInlineToolSchema a second
      // time per matched tool.
      const inlineSchemas = new Map<string, { description: string; inputSchema: Record<string, unknown> }>();
      /** A bare name is deliverable only when catalog-eligible AND the host can supply its full inline definition. */
      const deliverable = (bare: string): boolean => {
        if (isOnDemandResidentBareName(bare) || !eligibleByName.has(bare)) return false;
        if (inlineSchemas.has(bare)) return true;
        const inline = onDemand.getInlineToolSchema?.(bare);
        if (!inline) return false;
        inlineSchemas.set(bare, inline);
        return true;
      };

      // 1. Exact-name matches (bare or mcp__session__-prefixed), catalog-scoped.
      const loaded: string[] = [];
      const unavailable: string[] = [];
      const seen = new Set<string>();
      for (const rawName of requestedTools) {
        const bare = canonicalLoadToolsName(rawName);
        if (deliverable(bare)) {
          if (!seen.has(bare)) {
            seen.add(bare);
            loaded.push(bare);
          }
        } else {
          // Echo only the model's own input back — never any catalog name.
          if (!unavailable.includes(rawName)) unavailable.push(rawName);
        }
      }

      // 2. Keyword matches over the catalog — same ranking, same
      //    auto-delivery cap as the header mode.
      let queryOverflowCount = 0;
      if (query !== '') {
        const ranked = rankToolsByQuery(eligibleTools, query).filter(cand => deliverable(cand.name));
        for (const cand of ranked.slice(0, LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT)) {
          if (!seen.has(cand.name)) {
            seen.add(cand.name);
            loaded.push(cand.name);
          }
        }
        // POO-356 review: names already delivered via the exact `tools`
        // argument (or the auto-batch above) are never counted as overflow —
        // matching the header mode (POO-349 review item 6).
        queryOverflowCount = ranked
          .slice(LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT)
          .filter(cand => !seen.has(cand.name)).length;
      }

      if (loaded.length > 0) {
        // Exact spike format (glm-dispatcher-spike.ts): header line, then one
        // contiguous `### <bare>` block per tool with the single-line compact
        // JSON schema.
        // POO-534 MS-01 (real-machine smoke-3): the model filled `name` with
        // the DISPATCHER's own name ("mcp__session__use_tool") and nested the
        // real dispatch under `arguments` — the recursion guard correctly
        // rejected it, twice. Spell the shape out so the mistake cannot
        // happen: `name` is the INNER tool's name from the blocks below.
        toolLines.push(`Loaded ${loaded.length} tool schema(s). Invoke via mcp__session__use_tool({ "name": "<inner tool name from the blocks below — e.g. "delegate" — NEVER "mcp__session__use_tool" itself>", "arguments": { ...that tool's arguments... } }).`);
        toolLines.push(`Example: mcp__session__use_tool({ "name": "transform_data", "arguments": { "language": "python3", "script": "..." } }) — "name" is the tool YOU want to run, not the dispatcher.`);
        for (const bare of loaded) {
          // POO-356 review: reuse the definition captured during the
          // deliverable() lookup — one host lookup per tool, not two.
          const inline = inlineSchemas.get(bare);
          if (!inline) continue; // unreachable — deliverable() captured every loaded schema
          toolLines.push(formatInlineToolSchemaEntry(bare, inline.description, inline.inputSchema));
        }
        // Record "known schema" bookkeeping so the host can re-emit the
        // schemas after /compact (they live in conversation messages that
        // compaction removes). NEVER an activation: the header stays frozen.
        onDemand.markSchemaDelivered?.(loaded);
        if (queryOverflowCount > 0) {
          toolLines.push(`(${queryOverflowCount} further catalog match(es) beyond the auto-load limit were not loaded; call load_tools again if you need one of them.)`);
        }
      } else {
        toolsError = true;
        toolLines.push('[ERROR] No matching loadable tool for this request. Check the exact names in the <tool_catalog> block.');
      }
      if (unavailable.length > 0) {
        toolLines.push(`Not loaded — the following requested name(s) do not exist or are not available this turn: ${unavailable.join(', ')}.`);
      }
    }
    const text = [...toolLines, ...skillLines].filter(part => part.length > 0).join('\n');
    return { content: [{ type: 'text', text }], structuredContent: {}, isError: toolsError };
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
