export interface WebSearchResult {
  title: string;
  url: string;
  description: string;
  /**
   * POO-488: result publication date exactly as the provider reported it —
   * passed through unmodified (RFC3339 or the provider's native date string,
   * never reformatted or timezone-normalized here).
   */
  date?: string;
  /**
   * POO-488: provider authority/source-quality score in the provider's OWN
   * scale — DeepSeek reports integer levels 0-4. Only surfaced by channels
   * that define the field (the kimi channel does not); never normalized or
   * compared across channels.
   */
  authority?: number;
  /** POO-488: display name of the source site when the provider reports one. */
  siteName?: string;
}

/** POO-488: optional time-window hint for recency-sensitive searches. */
export type SearchRecency = 'oneDay' | 'oneWeek' | 'oneMonth' | 'oneYear';

/**
 * POO-488 review P2-6: one search call's outcome — the results plus an
 * optional note describing how they were produced (intra-provider
 * degradation). Carried per call so concurrent tool executions can never
 * observe each other's notes through a mutable shared slot.
 */
export interface WebSearchOutcome {
  results: WebSearchResult[];
  note?: string;
}

export interface WebSearchProvider {
  /** Display name shown in search results attribution (e.g. "Google", "OpenAI") */
  name: string;
  /** Execute a web search and return results plus an optional degradation note. */
  search(query: string, count: number, recency?: SearchRecency): Promise<WebSearchOutcome>;
  /**
   * POO-488 review P1-D: whether this provider applies a requested recency
   * window at all. Providers that accept the parameter but cannot actually
   * filter by time (or ignore it entirely) must declare false so the tool
   * says "the time window was not applied" instead of implying fresh
   * results. Absent means the capability was never assessed (treated as
   * supported, no note).
   */
  supportsRecency?: boolean;
}
