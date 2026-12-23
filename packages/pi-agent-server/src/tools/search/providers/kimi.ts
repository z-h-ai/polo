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

import type { SearchRecency } from '../types.ts';
import { parseSearchItem, parseSearchResponse } from './managed-search-parse.ts';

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

/**
 * Maps one provider-native item. The kimi channel does NOT map `authority`:
 * it does not define the field, and cross-channel passthrough must not
 * fabricate a dimension-less score (POO-488 review P2-4/P2-7).
 */
export function parseKimiSearchItem(item: unknown) {
  return parseSearchItem(item);
}

export function parseKimiSearchResponse(response: unknown) {
  return parseSearchResponse(response);
}
