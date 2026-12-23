/**
 * Kimi (Moonshot) managed-search adapter (POO-488).
 *
 * Assembles the provider-native payload the gateway forwards verbatim and
 * parses the provider-native response into WebSearchResult rows. No network
 * I/O here — transport lives in the managed search proxy provider.
 *
 * Payload contract (gateway passes it through untouched):
 *   { text_query, limit, include_content: false, timeout_seconds: 25 }
 * POO-488 review P1-C: the basic endpoint does NOT apply a time window (time
 * filtering is a search_pro parameter this channel does not take), so recency
 * is never assembled here — the managed proxy provider notes the degradation
 * when a recency request lands on this channel. `timeout_seconds` stays below
 * the client's 30s abort so an abandoned search stops costing on the
 * provider side.
 *
 * Response items are read from the first result array found among the common
 * container keys (`data`, `results`, `search_results`, `result`, `items`) and
 * mapped as title/url → title/url, summary|snippet → description, plus the
 * optional date/siteName enrichment fields.
 */

import type { SearchRecency, WebSearchResult } from '../types.ts';

export const KIMI_SEARCH_MODEL = 'kimi-web-search';

/** Provider-side search timeout; must stay below the client's 30s abort. */
export const KIMI_SEARCH_TIMEOUT_SECONDS = 25;

export interface KimiSearchPayload {
  text_query: string;
  limit: number;
  include_content: false;
  timeout_seconds: number;
}

export function buildKimiSearchPayload(
  query: string,
  count: number,
  recency?: SearchRecency,
): KimiSearchPayload {
  // `recency` is deliberately ignored: the basic endpoint silently ignores
  // time filtering, and sending a window that never applies would lie to the
  // caller about result freshness.
  void recency;
  return { text_query: query, limit: count, include_content: false, timeout_seconds: KIMI_SEARCH_TIMEOUT_SECONDS };
}

const RESULT_CONTAINERS = ['data', 'results', 'search_results', 'result', 'items'] as const;

function pickResultArray(response: unknown): unknown[] {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return [];
  const row = response as Record<string, unknown>;
  for (const key of RESULT_CONTAINERS) {
    const value = row[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asAuthority(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Maps one provider-native item; undefined rows are skipped by the parser. */
export function parseKimiSearchItem(item: unknown): WebSearchResult | undefined {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
  const row = item as Record<string, unknown>;
  const url = asString(row.url);
  if (!url) return undefined;
  const result: WebSearchResult = {
    title: asString(row.title) ?? url,
    url,
    description: asString(row.summary) ?? asString(row.snippet) ?? '',
  };
  const date = asString(row.date);
  if (date) result.date = date;
  const authority = asAuthority(row.authority);
  if (authority !== undefined) result.authority = authority;
  const siteName = asString(row.siteName) ?? asString(row.site_name);
  if (siteName) result.siteName = siteName;
  return result;
}

export function parseKimiSearchResponse(response: unknown): WebSearchResult[] {
  return pickResultArray(response)
    .map(parseKimiSearchItem)
    .filter((item): item is WebSearchResult => item !== undefined);
}
