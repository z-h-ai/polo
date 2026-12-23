export interface WebSearchResult {
  title: string;
  url: string;
  description: string;
  /** POO-488: result publication date when the provider reports one (YYYY-MM-DD). */
  date?: string;
  /** POO-488: provider authority/source-quality score when reported (0-100). */
  authority?: number;
  /** POO-488: display name of the source site when the provider reports one. */
  siteName?: string;
}

/** POO-488: optional time-window hint for recency-sensitive searches. */
export type SearchRecency = 'oneDay' | 'oneWeek' | 'oneMonth' | 'oneYear';

export interface WebSearchProvider {
  /** Display name shown in search results attribution (e.g. "Google", "OpenAI") */
  name: string;
  /** Execute a web search and return structured results. */
  search(query: string, count: number, recency?: SearchRecency): Promise<WebSearchResult[]>;
  /**
   * POO-488 review P1-D: whether this provider applies a requested recency
   * window at all. Providers that accept the parameter but cannot actually
   * filter by time (or ignore it entirely) must declare false so the tool
   * says "the time window was not applied" instead of implying fresh
   * results. Absent means the capability was never assessed (treated as
   * supported, no note).
   */
  supportsRecency?: boolean;
  /**
   * POO-488: optional note describing intra-provider degradation of the LAST
   * search() call (e.g. the primary channel failed and the backup served).
   * The tool output text includes it when present; providers that never
   * degrade simply leave it unset.
   */
  lastSearchNote?: string;
}
