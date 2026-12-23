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
 * channel is attempted once. Definitive verdicts (billing declined, in-flight
 * limit) are identical on both channels — same capability, same wallet — so
 * they skip the backup attempt. 401/403 are NOT definitive (POO-488 review
 * P1-A): a provider key rollover or a gateway guard rejection cannot be told
 * apart from a channel-specific refusal, failing a search request refunds
 * nothing, so they still try the backup. When both channels fail the error
 * propagates to the tool's existing fallback chain (DuckDuckGo).
 *
 * Error text is model-facing: no error codes, no field names, no URLs.
 */

import type { SearchRecency, WebSearchOutcome, WebSearchProvider, WebSearchResult } from '../types.ts';
import { DEEPSEEK_SEARCH_MODEL, buildDeepSeekSearchPayload, parseDeepSeekSearchResponse } from './deepseek.ts';
import { KIMI_SEARCH_MODEL, buildKimiSearchPayload, parseKimiSearchResponse } from './kimi.ts';
import { describeSearchResponseEmptiness } from './managed-search-parse.ts';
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
  // Definitive verdicts: the same wallet and the same in-flight wallet ceiling
  // answer for the backup channel, so retrying there cannot change the outcome.
  // Everything else — including 401/403, whose gateway cause (provider key
  // rollover vs guard rejection) a backup channel can genuinely survive —
  // fails over (POO-488 review P1-A).
  if (status === 402) return new ManagedSearchChannelError(false, 'search is not covered by the current billing');
  if (status === 409) return new ManagedSearchChannelError(false, 'search is busy, try again shortly');
  if (status === 401 || status === 403) return new ManagedSearchChannelError(true, 'the search request was not authorized');
  return new ManagedSearchChannelError(true, 'the search channel is temporarily unavailable');
}

/**
 * POO-488 review P1-B: the local credential proxy rejects billing declines
 * with a `POLO_INSUFFICIENT_CREDIT: <localized reason>` body (the same copy
 * the host's existing insufficient-credit interception shows). Surface the
 * reason text itself — never the sentinel prefix — so the model sees the
 * balance context; a gateway-side 402 without the sentinel keeps the generic
 * fallback text.
 */
async function insufficientCreditMessage(response: Response): Promise<string> {
  const FALLBACK = 'search is not covered by the current billing';
  try {
    const body = await response.text();
    const marker = 'POLO_INSUFFICIENT_CREDIT:';
    const at = body.indexOf(marker);
    if (at >= 0) {
      const reason = body.slice(at + marker.length).trim().replace(/\s+/g, ' ').slice(0, 300);
      if (reason) return reason;
    }
  } catch { /* an unreadable body keeps the fallback text */ }
  return FALLBACK;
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
  if (!response.ok) {
    const failure = channelFailure(response.status);
    if (response.status === 402) failure.message = await insufficientCreditMessage(response);
    throw failure;
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new ManagedSearchChannelError(true, 'the search channel returned an unreadable response');
  }
  const results = channel.parseResponse(data);
  if (results.length === 0) {
    // POO-488 review P2-7: a 2xx body that parses but yields zero rows is a
    // channel health signal. The pi worker cannot import diag-log (its import
    // graph reaches the main-process-only koffi module), so this rides the
    // worker's stderr diagnostic-line convention, like the credential proxy's
    // rejection line. Fixed tokens only — never the query or body content.
    console.error(`[managed-search] ${channel.model}: 2xx response carried no usable rows (${describeSearchResponseEmptiness(data)})`);
    throw new ManagedSearchChannelError(true, 'the search channel returned no results');
  }
  return results;
}

export class ManagedSearchProvider implements WebSearchProvider {
  name = 'Managed Search';

  /** POO-488 review P1-D: the primary DeepSeek channel applies the recency
   * window via the `after:` query operator; the Kimi backup does not (the
   * degradation note says so when it serves). */
  supportsRecency = true;

  constructor(private readonly credentialProxy: SearchCredentialProxyConfig) {}

  async search(query: string, count: number, recency?: SearchRecency): Promise<WebSearchOutcome> {
    const url = managedSearchUrl(this.credentialProxy.baseUrl);
    const primary = MANAGED_SEARCH_CHANNELS[0]!;
    const backups = MANAGED_SEARCH_CHANNELS.slice(1);
    const failures: string[] = [];

    try {
      return { results: await requestChannel(primary, url, this.credentialProxy.capability, query, count, recency) };
    } catch (error) {
      failures.push(`${primary.model}: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof ManagedSearchChannelError && !error.retryable) {
        throw new Error(`Search is unavailable: ${failures.join('; ')}`);
      }
    }

    for (const backup of backups) {
      try {
        const results = await requestChannel(backup, url, this.credentialProxy.capability, query, count, recency);
        // POO-488 review P1-C: the Kimi basic channel cannot apply a time
        // window (time filtering is a search_pro parameter it does not take),
        // so a recency request that lands on the backup must say so instead
        // of implying fresh results.
        // POO-488 review P2-6: the note rides the returned outcome — per
        // call, never a mutable shared slot concurrent calls could race on.
        const note = recency && backup.model === KIMI_SEARCH_MODEL
          ? 'The primary search channel was unavailable, so these results came from the backup channel; the requested time window was not applied because the backup channel does not support time filtering.'
          : 'The primary search channel was unavailable, so these results came from the backup channel.';
        return { results, note };
      } catch (error) {
        failures.push(`${backup.model}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    throw new Error(`Both managed search channels failed: ${failures.join('; ')}`);
  }
}
