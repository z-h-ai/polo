/**
 * Creates a `web_search` ToolDefinition backed by the given search provider.
 *
 * The tool name is always `web_search` regardless of the underlying provider,
 * so the model doesn't need to know which backend is used.
 */

import { Type } from '@sinclair/typebox';
import type { ToolDefinition } from '@mariozechner/pi-coding-agent';
import type { WebSearchProvider, WebSearchResult } from './types.ts';
import { DDGSearchProvider } from './providers/ddg.ts';

const schema = Type.Object({
  query: Type.String({ description: 'The search query' }),
  count: Type.Optional(
    Type.Number({
      description: 'Max results (1-10, default 5)',
      minimum: 1,
      maximum: 10,
    }),
  ),
  recency: Type.Optional(
    Type.Union(
      [
        Type.Literal('oneDay'),
        Type.Literal('oneWeek'),
        Type.Literal('oneMonth'),
        Type.Literal('oneYear'),
      ],
      {
        description:
          'Restrict results to a recent time window: oneDay, oneWeek, oneMonth, or oneYear. Use for time-sensitive queries (news, releases, recent changes).',
      },
    ),
  ),
});

/** POO-488 review P2-5: hard cap per result description so one bloated
 * snippet cannot crowd out the rest of the payload. */
const MAX_DESCRIPTION_CHARS = 500;

function formatResultRow(result: WebSearchResult, index: number): string {
  const description = result.description.length > MAX_DESCRIPTION_CHARS
    ? `${result.description.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`
    : result.description;
  const line = `${index + 1}. **${result.title}**\n   ${result.url}\n   ${description}`;
  const meta: string[] = [];
  if (result.date) meta.push(`date: ${result.date}`);
  if (result.siteName) meta.push(`site: ${result.siteName}`);
  if (result.authority !== undefined) meta.push(`authority: ${result.authority}`);
  return meta.length > 0 ? `${line}\n   ${meta.join(' | ')}` : line;
}

function formatResults(
  query: string,
  providerName: string,
  results: WebSearchResult[],
  note?: string,
) {
  const formatted = results.map(formatResultRow).join('\n\n');

  const noteText = note ? `${note}\n\n` : '';

  return {
    content: [
      {
        type: 'text' as const,
        text: `${noteText}Search results for "${query}" (via ${providerName}):\n\n${formatted}`,
      },
    ],
    details: {},
  };
}

function formatErrorSnippet(message: string, max = 180): string {
  const compact = message.replace(/\s+/g, ' ').trim();
  if (!compact) return 'unknown error';
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

/**
 * POO-488 review P1-D: a recency request served by a provider that cannot
 * filter by time must say so instead of implying fresh results.
 */
function recencyNotAppliedNote(providerName: string): string {
  return `The requested time window could not be applied: ${providerName} does not support recency filtering.`;
}

function joinNotes(...notes: Array<string | undefined>): string | undefined {
  const merged = notes.filter((note): note is string => !!note).join(' ');
  return merged.length > 0 ? merged : undefined;
}

export function createSearchTool(
  provider: WebSearchProvider,
  fallbackProvider: WebSearchProvider = new DDGSearchProvider(),
): ToolDefinition<typeof schema> {
  return {
    name: 'web_search',
    label: 'Web Search',
    description:
      'Search the web for current information. Returns titles, URLs, and snippets, plus publication date, site name, and authority when available. Use for current information, documentation lookups, or fact-checking.',
    promptSnippet:
      'Use web_search for up-to-date information, documentation lookups, or fact-checking. Returns titles, URLs, and snippets (with date/site/authority when available). Accepts a query string, an optional count (1-10), and an optional recency window (oneDay, oneWeek, oneMonth, oneYear) for time-sensitive queries.',
    parameters: schema,
    async execute(toolCallId, params) {
      const { query, recency } = params;
      const count = Math.max(1, Math.min(10, params.count ?? 5));

      try {
        // POO-488 review P2-6: the degradation note rides the search outcome
        // itself (per call) — no mutable shared slot between tool executions.
        const { results, note } = await provider.search(query, count, recency);
        const recencyNote = recency && provider.supportsRecency === false
          ? recencyNotAppliedNote(provider.name)
          : undefined;
        return formatResults(query, provider.name, results, joinNotes(note, recencyNote));
      } catch (err) {
        const primaryMsg = err instanceof Error ? err.message : String(err);

        const canFallback = provider.name !== fallbackProvider.name;
        if (canFallback) {
          try {
            const { results: fallbackResults } = await fallbackProvider.search(query, count);
            const fallbackRecencyNote = recency && fallbackProvider.supportsRecency === false
              ? recencyNotAppliedNote(fallbackProvider.name)
              : undefined;
            return formatResults(
              query,
              fallbackProvider.name,
              fallbackResults,
              joinNotes(
                `Primary search provider (${provider.name}) failed (${formatErrorSnippet(primaryMsg)}), automatically fell back to ${fallbackProvider.name}.`,
                fallbackRecencyNote,
              ),
            );
          } catch (fallbackErr) {
            const fallbackMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Search failed for "${query}": primary (${provider.name}) failed with "${primaryMsg}"; fallback (${fallbackProvider.name}) failed with "${fallbackMsg}"`,
                },
              ],
              details: { isError: true },
            };
          }
        }

        return {
          content: [
            {
              type: 'text' as const,
              text: `Search failed for "${query}": ${primaryMsg}`,
            },
          ],
          details: { isError: true },
        };
      }
    },
  };
}
