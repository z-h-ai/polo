import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { ManagedSearchProvider, managedSearchUrl } from './search-proxy.ts';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  setSystemTime();
});

const PROXY_CONFIG = {
  baseUrl: 'http://127.0.0.1:45832/v1',
  capability: 'polo-cap-test-capability-value',
};

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
  body: { model?: string; payload?: Record<string, unknown> };
}

function captureFetch(respond: (request: CapturedRequest, attempt: number) => Response): {
  requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  let attempt = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    attempt += 1;
    const request: CapturedRequest = {
      url: typeof input === 'string' ? input : input.toString(),
      headers: (init?.headers as Record<string, string>) || {},
      body: init?.body ? JSON.parse(String(init.body)) : {},
    };
    requests.push(request);
    return respond(request, attempt);
  }) as typeof fetch;
  return { requests };
}

function resultsResponse(): Response {
  return new Response(
    JSON.stringify({
      data: [{ title: 'Hit', url: 'https://example.com/hit', summary: 'A hit.' }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('managedSearchUrl', () => {
  it('normalizes a /v1-suffixed proxy base to the exact gateway path', () => {
    expect(managedSearchUrl('http://127.0.0.1:45832/v1')).toBe('http://127.0.0.1:45832/v1/tools/search');
  });

  it('appends the full path when the base has no /v1 suffix', () => {
    expect(managedSearchUrl('http://127.0.0.1:45832')).toBe('http://127.0.0.1:45832/v1/tools/search');
  });

  it('strips trailing slashes before normalizing', () => {
    expect(managedSearchUrl('http://127.0.0.1:45832/v1/')).toBe('http://127.0.0.1:45832/v1/tools/search');
  });
});

describe('ManagedSearchProvider', () => {
  it('posts the primary channel through the credential proxy with bearer auth', async () => {
    const { requests } = captureFetch(() => resultsResponse());
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    const results = await provider.search('bun release notes', 5);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('http://127.0.0.1:45832/v1/tools/search');
    expect(requests[0]?.headers.Authorization).toBe('Bearer polo-cap-test-capability-value');
    expect(requests[0]?.body.model).toBe('deepseek-web-search');
    expect(requests[0]?.body.payload).toEqual({ query: 'bun release notes', count: 5, need_content: false });
    expect(results).toEqual([{ title: 'Hit', url: 'https://example.com/hit', description: 'A hit.' }]);
    expect(provider.lastSearchNote).toBeUndefined();
  });

  it('passes recency through to the channel payload', async () => {
    setSystemTime(new Date('2026-12-23T10:00:00'));
    const { requests } = captureFetch(() => resultsResponse());
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    await provider.search('q', 3, 'oneWeek');

    expect(requests[0]?.body.payload).toEqual({ query: 'q after:2026-12-16', count: 3, need_content: false });
  });

  it('fails over to the backup channel in order when the primary is retryable-failed', async () => {
    const { requests } = captureFetch((request, attempt) =>
      attempt === 1 ? new Response('upstream unavailable', { status: 502 }) : resultsResponse(),
    );
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    const results = await provider.search('q', 5);

    expect(requests).toHaveLength(2);
    expect(requests.map(r => r.body.model)).toEqual(['deepseek-web-search', 'kimi-web-search']);
    expect(results).toHaveLength(1);
    expect(provider.lastSearchNote).toBe('The primary search channel was unavailable, so these results came from the backup channel.');
  });

  it('attempts the backup when the primary returns no usable results', async () => {
    const { requests } = captureFetch((request, attempt) =>
      attempt === 1
        ? new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        : resultsResponse(),
    );
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    const results = await provider.search('q', 5);

    expect(requests).toHaveLength(2);
    expect(results).toHaveLength(1);
    expect(provider.lastSearchNote).toContain('backup channel');
  });

  it('attempts the backup when the primary returns an unreadable response', async () => {
    const { requests } = captureFetch((request, attempt) =>
      attempt === 1
        ? new Response('not json at all', { status: 200, headers: { 'Content-Type': 'application/json' } })
        : resultsResponse(),
    );
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    const results = await provider.search('q', 5);

    expect(requests).toHaveLength(2);
    expect(results).toHaveLength(1);
  });

  it('does not attempt the backup on definitive verdicts (billing decline) and surfaces the localized insufficient-credit reason', async () => {
    const { requests } = captureFetch(() => new Response('POLO_INSUFFICIENT_CREDIT: Insufficient balance. Recharge to continue.', { status: 402 }));
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    let thrown: unknown;
    try {
      await provider.search('q', 5);
    } catch (error) {
      thrown = error;
    }
    const message = thrown instanceof Error ? thrown.message : String(thrown);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.body.model).toBe('deepseek-web-search');
    // POO-488 review P1-B: the sentinel's localized reason rides into the
    // error text; the sentinel prefix itself never leaks.
    expect(message).toContain('Insufficient balance. Recharge to continue.');
    expect(message).not.toContain('POLO_');
  });

  it('keeps the fallback billing text for a 402 without the sentinel', async () => {
    captureFetch(() => new Response('{"error":{"message":"quota exceeded"}}', { status: 402 }));
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    await expect(provider.search('q', 5)).rejects.toThrow('search is not covered by the current billing');
  });

  it('does not attempt the backup on the in-flight ceiling (409)', async () => {
    const { requests } = captureFetch(() => new Response('in flight', { status: 409 }));
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    await expect(provider.search('q', 5)).rejects.toThrow('search is busy');

    expect(requests).toHaveLength(1);
  });

  it('attempts the backup on access rejection (401 is not definitive)', async () => {
    const { requests } = captureFetch((request, attempt) =>
      attempt === 1 ? new Response('Unauthorized', { status: 401 }) : resultsResponse(),
    );
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    const results = await provider.search('q', 5);

    expect(requests).toHaveLength(2);
    expect(requests.map(r => r.body.model)).toEqual(['deepseek-web-search', 'kimi-web-search']);
    expect(results).toHaveLength(1);
    expect(provider.lastSearchNote).toContain('backup channel');
  });

  it('attempts the backup on 403 and reports both channels when both refuse', async () => {
    const { requests } = captureFetch(() => new Response('Forbidden', { status: 403 }));
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    await expect(provider.search('q', 5)).rejects.toThrow('not authorized');

    expect(requests).toHaveLength(2);
    expect(requests.map(r => r.body.model)).toEqual(['deepseek-web-search', 'kimi-web-search']);
  });

  it('notes that the time window was not applied when a recency request lands on the kimi backup', async () => {
    const { requests } = captureFetch((request, attempt) =>
      attempt === 1 ? new Response('boom', { status: 502 }) : resultsResponse(),
    );
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    const results = await provider.search('q', 5, 'oneWeek');

    expect(requests).toHaveLength(2);
    // POO-488 review P1-C: the kimi basic channel never receives a time
    // window; the note must say the requested window was not applied.
    expect(requests[1]?.body.model).toBe('kimi-web-search');
    expect(requests[1]?.body.payload).toEqual({ text_query: 'q', limit: 5, include_content: false, timeout_seconds: 25 });
    expect(provider.lastSearchNote).toContain('backup channel');
    expect(provider.lastSearchNote).toContain('time window was not applied');
    expect(results).toHaveLength(1);
  });

  it('throws an aggregated model-facing error when both channels fail, without codes or URLs', async () => {
    captureFetch((request, attempt) =>
      attempt === 1
        ? new Response('boom', { status: 500 })
        : new Response('later', { status: 429 }),
    );
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    let thrown: unknown;
    try {
      await provider.search('q', 5);
    } catch (error) {
      thrown = error;
    }
    const message = thrown instanceof Error ? thrown.message : String(thrown);

    expect(message).toContain('Both managed search channels failed');
    expect(message).toContain('deepseek-web-search');
    expect(message).toContain('kimi-web-search');
    expect(message).not.toContain('http');
    expect(message).not.toContain('500');
    expect(message).not.toContain('429');
    expect(message).not.toContain('POLO_');
    expect(provider.lastSearchNote).toBeUndefined();
  });

  it('keeps a clean slate for the next call after a degraded success', async () => {
    let attempt = 0;
    captureFetch(() => {
      attempt += 1;
      return attempt === 1 ? new Response('boom', { status: 500 }) : resultsResponse();
    });
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    await provider.search('q', 5);
    expect(provider.lastSearchNote).toContain('backup channel');

    await provider.search('q', 5);
    expect(provider.lastSearchNote).toBeUndefined();
  });

  it('treats network failures as retryable and fails over', async () => {
    const { requests } = captureFetch((request, attempt) => {
      void request;
      if (attempt === 1) throw new Error('fetch failed');
      return resultsResponse();
    });
    const provider = new ManagedSearchProvider(PROXY_CONFIG);

    const results = await provider.search('q', 5);

    expect(requests).toHaveLength(2);
    expect(results).toHaveLength(1);
  });
});
