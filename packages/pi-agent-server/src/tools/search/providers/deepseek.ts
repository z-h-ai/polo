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
 * Response parsing lives in the shared managed-search parser (POO-488 review
 * P2-7); this channel enables the `authority` enrichment, which DeepSeek
 * reports in its own 0-4 level scale.
 */

import type { SearchRecency } from '../types.ts';
import { parseSearchItem, parseSearchResponse } from './managed-search-parse.ts';

export const DEEPSEEK_SEARCH_MODEL = 'deepseek-web-search';

/** ISO date (YYYY-MM-DD) marking the start of the requested recency window. */
export function recencyCutoffDate(recency: SearchRecency, now: Date = new Date()): string {
  const cutoff = new Date(now);
  if (recency === 'oneDay') cutoff.setDate(cutoff.getDate() - 1);
  else if (recency === 'oneWeek') cutoff.setDate(cutoff.getDate() - 7);
  else if (recency === 'oneMonth') {
    // POO-488 review P2-3: keep the day-of-month anchor when the previous
    // month has one, and CLAMP to the month's last day otherwise
    // (Mar 31 → Feb 28/29, never spilling into March again as Mar 3).
    const previousMonth = cutoff.getMonth() - 1;
    const anchorYear = previousMonth < 0 ? cutoff.getFullYear() - 1 : cutoff.getFullYear();
    const anchorMonth = ((previousMonth % 12) + 12) % 12;
    const lastDay = new Date(anchorYear, anchorMonth + 1, 0).getDate();
    cutoff.setFullYear(anchorYear, anchorMonth, Math.min(cutoff.getDate(), lastDay));
  } else cutoff.setFullYear(cutoff.getFullYear() - 1);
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

/** Maps one provider-native item; undefined rows are skipped by the parser. */
export function parseDeepSeekSearchItem(item: unknown) {
  return parseSearchItem(item, { mapAuthority: true });
}

export function parseDeepSeekSearchResponse(response: unknown) {
  return parseSearchResponse(response, { mapAuthority: true });
}
