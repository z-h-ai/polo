/**
 * DeepSeek managed-search adapter (POO-488).
 *
 * Assembles the provider-native payload the gateway forwards verbatim and
 * parses the provider-native response into WebSearchResult rows. No network
 * I/O here — transport lives in the managed search proxy provider.
 *
 * Payload contract (gateway passes it through untouched):
 *   { query, count, need_content: false }
 * Recency is expressed as an `after:YYYY-MM-DD` query operator so the payload
 * shape itself stays stable as provider parameters evolve.
 *
 * Response items are read from the first result array found among the common
 * container keys (`data`, `results`, `search_results`, `result`, `items`) and
 * mapped as title/url → title/url, summary|snippet → description, plus the
 * optional date/authority/siteName enrichment fields.
 */

import type { SearchRecency, WebSearchResult } from '../types.ts';

export const DEEPSEEK_SEARCH_MODEL = 'deepseek-web-search';

/** ISO date (YYYY-MM-DD) marking the start of the requested recency window. */
export function recencyCutoffDate(recency: SearchRecency, now: Date = new Date()): string {
  const cutoff = new Date(now);
  if (recency === 'oneDay') cutoff.setDate(cutoff.getDate() - 1);
  else if (recency === 'oneWeek') cutoff.setDate(cutoff.getDate() - 7);
  else if (recency === 'oneMonth') cutoff.setMonth(cutoff.getMonth() - 1);
  else cutoff.setFullYear(cutoff.getFullYear() - 1);
  const month = String(cutoff.getMonth() + 1).padStart(2, '0');
  const day = String(cutoff.getDate()).padStart(2, '0');
  return `${cutoff.getFullYear()}-${month}-${day}`;
}

export interface DeepSeekSearchPayload {
  query: string;
  count: number;
  need_content: false;
}

export function buildDeepSeekSearchPayload(
  query: string,
  count: number,
  recency?: SearchRecency,
): DeepSeekSearchPayload {
  // Recency rides as a query operator; DeepSeek reads it from the query text.
  const scopedQuery = recency ? `${query} after:${recencyCutoffDate(recency)}` : query;
  return { query: scopedQuery, count, need_content: false };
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
export function parseDeepSeekSearchItem(item: unknown): WebSearchResult | undefined {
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

export function parseDeepSeekSearchResponse(response: unknown): WebSearchResult[] {
  return pickResultArray(response)
    .map(parseDeepSeekSearchItem)
    .filter((item): item is WebSearchResult => item !== undefined);
}
