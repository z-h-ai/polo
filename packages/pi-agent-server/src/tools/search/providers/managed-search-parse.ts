/**
 * Shared parser for the managed-search channel adapters (POO-488 review
 * P2-7) — deepseek.ts and kimi.ts used to carry this verbatim in duplicate.
 *
 * Reads result items from the first result array found among the common
 * container keys (`data`, `results`, `search_results`, `result`, `items`)
 * and maps them as title/url → title/url, summary|snippet → description,
 * plus optional date/siteName enrichment. `authority` is mapped ONLY for
 * channels that define the field in their own scale (DeepSeek 0-4); it is
 * never normalized across channels.
 *
 * No network I/O here — transport lives in the managed search proxy provider.
 */

import type { WebSearchResult } from '../types.ts';

const RESULT_CONTAINERS = ['data', 'results', 'search_results', 'result', 'items'] as const;

export interface SearchParseOptions {
  /**
   * Map the provider's `authority` score (in the provider's own scale,
   * e.g. DeepSeek 0-4). Off by default: channels that don't define the
   * field must not output a dimension-less number.
   */
  mapAuthority?: boolean;
}

export interface SearchResultContainer {
  array: unknown[];
  /** True when one of the known container keys held an array. */
  found: boolean;
}

export function findResultContainer(response: unknown): SearchResultContainer {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return { array: [], found: false };
  const row = response as Record<string, unknown>;
  for (const key of RESULT_CONTAINERS) {
    const value = row[key];
    if (Array.isArray(value)) return { array: value, found: true };
  }
  return { array: [], found: false };
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Maps one provider-native item; undefined rows are skipped by the parser. */
export function parseSearchItem(item: unknown, options: SearchParseOptions = {}): WebSearchResult | undefined {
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
  if (options.mapAuthority) {
    const authority = row.authority;
    if (typeof authority === 'number' && Number.isFinite(authority)) result.authority = authority;
  }
  const siteName = asString(row.siteName) ?? asString(row.site_name);
  if (siteName) result.siteName = siteName;
  return result;
}

export function parseSearchResponse(response: unknown, options: SearchParseOptions = {}): WebSearchResult[] {
  return findResultContainer(response)
    .array
    .map(item => parseSearchItem(item, options))
    .filter((item): item is WebSearchResult => item !== undefined);
}

/**
 * POO-488 review P2-7: why a 2xx response yielded zero rows — a health
 * signal for the diagnostics line, never carrying query or body content.
 */
export function describeSearchResponseEmptiness(response: unknown): 'missing_container' | 'empty_container' | 'zero_mapped_rows' {
  const container = findResultContainer(response);
  if (!container.found) return 'missing_container';
  return container.array.length === 0 ? 'empty_container' : 'zero_mapped_rows';
}
