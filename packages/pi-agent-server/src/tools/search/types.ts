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
   * POO-488: optional note describing intra-provider degradation of the LAST
   * search() call (e.g. the primary channel failed and the backup served).
   * The tool output text includes it when present; providers that never
   * degrade simply leave it unset.
   */
  lastSearchNote?: string;
}
