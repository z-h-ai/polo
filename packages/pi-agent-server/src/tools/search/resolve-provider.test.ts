import { afterEach, describe, expect, it } from 'bun:test';
import { resolveSearchProvider } from './resolve-provider.ts';
import { ResponsesApiSearchProvider } from './providers/openai.ts';
import { ChatGPTBackendSearchProvider } from './providers/chatgpt.ts';
import { GoogleSearchProvider } from './providers/google.ts';
import { DDGSearchProvider } from './providers/ddg.ts';
import { ManagedSearchProvider } from './providers/search-proxy.ts';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Build a minimal JWT with a chatgpt_account_id claim. */
function makeJwt(accountId: string): string {
  const header = btoa(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = btoa(
    JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_account_id: accountId },
    }),
  );
  return `${header}.${payload}.fakesig`;
}

const PROXY = { baseUrl: 'http://127.0.0.1:45832/v1', capability: 'polo-cap-test-capability-value' };

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
}

function captureFetch(body: unknown): { requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: typeof input === 'string' ? input : input.toString(),
      headers: (init?.headers as Record<string, string>) || {},
    });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return { requests };
}

describe('resolveSearchProvider', () => {
  // --- Managed turns (explicit managedSearch flag + proxy, POO-488 review P0-1) ---
  //
  // The credential proxy alone is NOT the managed fact: CLI self-supplied-key
  // turns also carry a passthrough proxy (no managedPolicy). Only the explicit
  // `managedSearch` marker — derived upstream from managedBilling — may route
  // search to the gateway's managed channels.

  it('selects ManagedSearchProvider for managed turns (flag + proxy)', () => {
    const provider = resolveSearchProvider(
      { provider: 'openai', credential: { type: 'api_key', key: PROXY.capability } },
      PROXY,
      true,
    );

    expect(provider).toBeInstanceOf(ManagedSearchProvider);
    expect(provider.name).toBe('Managed Search');
  });

  it('RED LINE: desktop managed turns (managedBilling) keep ManagedSearchProvider even for a codex-shaped connection', () => {
    const provider = resolveSearchProvider(
      {
        provider: 'openai-codex',
        credential: {
          type: 'oauth',
          access: PROXY.capability,
          refresh: PROXY.capability,
          expires: Number.MAX_SAFE_INTEGER,
        },
      },
      PROXY,
      true,
    );

    expect(provider).toBeInstanceOf(ManagedSearchProvider);
  });

  it('selects ManagedSearchProvider for managed turns even without piAuth when the proxy is present', () => {
    const provider = resolveSearchProvider(undefined, PROXY, true);

    expect(provider).toBeInstanceOf(ManagedSearchProvider);
  });

  it('does NOT select ManagedSearchProvider from proxy presence alone (no flag)', () => {
    const provider = resolveSearchProvider(undefined, PROXY);

    expect(provider).not.toBeInstanceOf(ManagedSearchProvider);
    expect(provider).toBeInstanceOf(DDGSearchProvider);
  });

  // --- CLI self-supplied key + passthrough proxy (no managed flag) ---
  //
  // These turns keep provider-native search; the proxy fronts it transparently
  // (same wire shape, capability bearer swapped in by the proxy caller).

  it('routes CLI openai + api_key through the passthrough proxy to /v1/responses', async () => {
    const provider = resolveSearchProvider(
      { provider: 'openai', credential: { type: 'api_key', key: PROXY.capability } },
      PROXY,
    );
    expect(provider).toBeInstanceOf(ResponsesApiSearchProvider);

    const { requests } = captureFetch({ output_text: 'A summary of results.' });
    const { results } = await provider.search('bun release notes', 3);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('http://127.0.0.1:45832/v1/responses');
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${PROXY.capability}`);
    expect(results[0]?.description).toBe('A summary of results.');
  });

  it('routes CLI openai-codex oauth through the passthrough proxy to /codex/responses (not the managed channels)', async () => {
    const access = makeJwt('acc_cli');
    const provider = resolveSearchProvider(
      {
        provider: 'openai-codex',
        credential: {
          type: 'oauth',
          access,
          refresh: access,
          expires: Number.MAX_SAFE_INTEGER,
        },
      },
      PROXY,
    );
    expect(provider).toBeInstanceOf(ChatGPTBackendSearchProvider);

    const { requests } = captureFetch({ output_text: 'Codex search summary.' });
    const { results } = await provider.search('bun release notes', 3);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('http://127.0.0.1:45832/v1/codex/responses');
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${access}`);
    expect(requests[0]!.headers['chatgpt-account-id']).toBe('acc_cli');
    expect(results[0]?.description).toBe('Codex search summary.');
  });

  it('routes CLI openrouter + api_key through the passthrough proxy to /responses', async () => {
    const provider = resolveSearchProvider(
      { provider: 'openrouter', credential: { type: 'api_key', key: PROXY.capability } },
      PROXY,
    );
    expect(provider).toBeInstanceOf(ResponsesApiSearchProvider);

    const { requests } = captureFetch({ output_text: 'OpenRouter summary.' });
    await provider.search('q', 3);

    expect(requests[0]!.url).toBe('http://127.0.0.1:45832/v1/responses');
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${PROXY.capability}`);
  });

  it('routes CLI google + api_key through the passthrough proxy Gemini endpoint', async () => {
    const provider = resolveSearchProvider(
      { provider: 'google', credential: { type: 'api_key', key: PROXY.capability } },
      PROXY,
    );
    expect(provider).toBeInstanceOf(GoogleSearchProvider);

    const { requests } = captureFetch({
      candidates: [{ content: { parts: [{ text: 'Google summary.' }] } }],
    });
    await provider.search('q', 3);

    expect(requests[0]!.url).toBe('http://127.0.0.1:45832/v1/gemini-2.5-flash:generateContent');
    expect(requests[0]!.headers['x-goog-api-key']).toBe(PROXY.capability);
  });

  // --- OpenAI (API key) ---

  it('selects ResponsesApiSearchProvider for openai + api_key', () => {
    const provider = resolveSearchProvider({
      provider: 'openai',
      credential: { type: 'api_key', key: 'sk-test' },
    });

    expect(provider).toBeInstanceOf(ResponsesApiSearchProvider);
    expect(provider.name).toBe('OpenAI');
  });

  // --- ChatGPT Plus (OAuth) ---

  it('selects ChatGPTBackendSearchProvider for openai-codex + oauth with valid JWT', () => {
    const provider = resolveSearchProvider({
      provider: 'openai-codex',
      credential: {
        type: 'oauth',
        access: makeJwt('acc_123'),
        refresh: 'r',
        expires: Date.now() + 60_000,
      },
    });

    expect(provider).toBeInstanceOf(ChatGPTBackendSearchProvider);
    expect(provider.name).toBe('ChatGPT');
  });

  it('selects ChatGPTBackendSearchProvider for openai-codex + api_key with valid JWT token', () => {
    const provider = resolveSearchProvider({
      provider: 'openai-codex',
      credential: { type: 'api_key', key: makeJwt('acc_999') },
    });

    expect(provider).toBeInstanceOf(ChatGPTBackendSearchProvider);
    expect(provider.name).toBe('ChatGPT');
  });

  it('falls back to DDG for openai-codex + oauth with malformed JWT', () => {
    const provider = resolveSearchProvider({
      provider: 'openai-codex',
      credential: {
        type: 'oauth',
        access: 'not-a-jwt',
        refresh: 'r',
        expires: Date.now() + 60_000,
      },
    });

    expect(provider).toBeInstanceOf(DDGSearchProvider);
  });

  it('falls back to DDG for openai-codex + api_key with malformed non-JWT token', () => {
    const provider = resolveSearchProvider({
      provider: 'openai-codex',
      credential: { type: 'api_key', key: 'not-a-jwt' },
    });

    expect(provider).toBeInstanceOf(DDGSearchProvider);
  });

  // --- OpenRouter ---

  it('selects ResponsesApiSearchProvider for openrouter + api_key', () => {
    const provider = resolveSearchProvider({
      provider: 'openrouter',
      credential: { type: 'api_key', key: 'sk-or-test' },
    });

    expect(provider).toBeInstanceOf(ResponsesApiSearchProvider);
    expect(provider.name).toBe('OpenRouter');
  });

  // --- Google ---

  it('selects Google provider for google + api_key', () => {
    const provider = resolveSearchProvider({
      provider: 'google',
      credential: { type: 'api_key', key: 'g-test' },
    });

    expect(provider).toBeInstanceOf(GoogleSearchProvider);
  });

  // --- Fallback cases ---

  it('falls back to DDG for openai + oauth (no ChatGPT backend for plain openai)', () => {
    const provider = resolveSearchProvider({
      provider: 'openai',
      credential: {
        type: 'oauth',
        access: 'a',
        refresh: 'r',
        expires: Date.now() + 60_000,
      },
    });

    expect(provider).toBeInstanceOf(DDGSearchProvider);
  });

  it('falls back to DDG when provider is unknown', () => {
    const provider = resolveSearchProvider({
      provider: 'unknown',
      credential: { type: 'api_key', key: 'x' },
    });

    expect(provider).toBeInstanceOf(DDGSearchProvider);
  });

  it('falls back to DDG when key is empty', () => {
    const provider = resolveSearchProvider({
      provider: 'openai',
      credential: { type: 'api_key', key: '' },
    });

    expect(provider).toBeInstanceOf(DDGSearchProvider);
  });

  it('falls back to DDG when no piAuth is provided', () => {
    expect(resolveSearchProvider()).toBeInstanceOf(DDGSearchProvider);
    expect(resolveSearchProvider(undefined)).toBeInstanceOf(DDGSearchProvider);
  });

  it('falls back to DDG for github-copilot (no search API available)', () => {
    const provider = resolveSearchProvider({
      provider: 'github-copilot',
      credential: {
        type: 'oauth',
        access: 'ghu_token',
        refresh: 'r',
        expires: Date.now() + 60_000,
      },
    });

    expect(provider).toBeInstanceOf(DDGSearchProvider);
  });

  it('falls back to DDG for vercel-ai-gateway (not yet wired for provider-native search)', () => {
    const provider = resolveSearchProvider({
      provider: 'vercel-ai-gateway',
      credential: { type: 'api_key', key: 'vercel-test-key' },
    });

    expect(provider).toBeInstanceOf(DDGSearchProvider);
  });
});
