/**
 * Managed search provider (POO-488) — routed through the local credential
 * proxy to the gateway's managed search channels (`POST /v1/tools/search`).
 *
 * The channel is selected by a pseudo-model name in the body:
 *   { model: 'deepseek-web-search' | 'kimi-web-search', payload: {...} }
 * The gateway forwards `payload` verbatim to the provider channel and bills a
 * fixed price per admitted request.
 *
 * Failover: the DeepSeek channel is primary; on a retryable failure the Kimi
 * channel is attempted once. Definitive verdicts (access rejected, billing
 * declined, in-flight limit) are identical on both channels — same capability,
 * same wallet — so they skip the backup attempt. When both channels fail the
 * error propagates to the tool's existing fallback chain (DuckDuckGo).
 *
 * Error text is model-facing: no error codes, no field names, no URLs.
 */

import type { SearchRecency, WebSearchProvider, WebSearchResult } from '../types.ts';
import { DEEPSEEK_SEARCH_MODEL, buildDeepSeekSearchPayload, parseDeepSeekSearchResponse } from './deepseek.ts';
import { KIMI_SEARCH_MODEL, buildKimiSearchPayload, parseKimiSearchResponse } from './kimi.ts';
import type { SearchCredentialProxyConfig } from '../resolve-provider.ts';

const REQUEST_TIMEOUT_MS = 30_000;

export interface ManagedSearchChannel {
  model: string;
  buildPayload: (query: string, count: number, recency?: SearchRecency) => object;
  parseResponse: (response: unknown) => WebSearchResult[];
}

export const MANAGED_SEARCH_CHANNELS: readonly ManagedSearchChannel[] = [
  { model: DEEPSEEK_SEARCH_MODEL, buildPayload: buildDeepSeekSearchPayload, parseResponse: parseDeepSeekSearchResponse },
  { model: KIMI_SEARCH_MODEL, buildPayload: buildKimiSearchPayload, parseResponse: parseKimiSearchResponse },
];

/**
 * The credential proxy fronts the gateway base URL; callers see either the
 * bare proxy origin or its `/v1`-suffixed form. The wire path must always be
 * exactly `/v1/tools/search`, so any trailing `/v1` is normalized away first.
 */
export function managedSearchUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  const origin = trimmed.endsWith('/v1') ? trimmed.slice(0, -'/v1'.length) : trimmed;
  return `${origin}/v1/tools/search`;
}

class ManagedSearchChannelError extends Error {
  constructor(readonly retryable: boolean, message: string) {
    super(message);
    this.name = 'ManagedSearchChannelError';
  }
}

function channelFailure(status: number): ManagedSearchChannelError {
  // Definitive verdicts: the same capability and wallet answer for the backup
  // channel, so retrying there cannot change the outcome.
  if (status === 401 || status === 403) return new ManagedSearchChannelError(false, 'the search request was not authorized');
  if (status === 402) return new ManagedSearchChannelError(false, 'search is not covered by the current billing');
  if (status === 409) return new ManagedSearchChannelError(false, 'search is busy, try again shortly');
  return new ManagedSearchChannelError(true, 'the search channel is temporarily unavailable');
}

async function requestChannel(
  channel: ManagedSearchChannel,
  url: string,
  capability: string,
  query: string,
  count: number,
  recency?: SearchRecency,
): Promise<WebSearchResult[]> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${capability}`,
      },
      body: JSON.stringify({
        model: channel.model,
        payload: channel.buildPayload(query, count, recency),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new ManagedSearchChannelError(true, 'the search channel did not answer in time');
  }
  if (!response.ok) throw channelFailure(response.status);
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new ManagedSearchChannelError(true, 'the search channel returned an unreadable response');
  }
  const results = channel.parseResponse(data);
  if (results.length === 0) throw new ManagedSearchChannelError(true, 'the search channel returned no results');
  return results;
}

export class ManagedSearchProvider implements WebSearchProvider {
  name = 'Managed Search';

  /**
   * Note describing the primary→backup degradation of the LAST search() call;
   * cleared whenever the primary channel serves. Surfaced in tool output.
   */
  lastSearchNote: string | undefined;

  constructor(private readonly credentialProxy: SearchCredentialProxyConfig) {}

  async search(query: string, count: number, recency?: SearchRecency): Promise<WebSearchResult[]> {
    this.lastSearchNote = undefined;
    const url = managedSearchUrl(this.credentialProxy.baseUrl);
    const primary = MANAGED_SEARCH_CHANNELS[0]!;
    const backups = MANAGED_SEARCH_CHANNELS.slice(1);
    const failures: string[] = [];

    try {
      return await requestChannel(primary, url, this.credentialProxy.capability, query, count, recency);
    } catch (error) {
      failures.push(`${primary.model}: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof ManagedSearchChannelError && !error.retryable) {
        throw new Error(`Search is unavailable: ${failures.join('; ')}`);
      }
    }

    for (const backup of backups) {
      try {
        const results = await requestChannel(backup, url, this.credentialProxy.capability, query, count, recency);
        this.lastSearchNote = 'The primary search channel was unavailable, so these results came from the backup channel.';
        return results;
      } catch (error) {
        failures.push(`${backup.model}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    throw new Error(`Both managed search channels failed: ${failures.join('; ')}`);
  }
}
