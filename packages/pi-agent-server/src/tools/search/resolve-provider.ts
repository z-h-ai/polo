/**
 * Resolves the best web search provider based on the user's LLM connection.
 *
 * Priority:
 *   1. Managed search via the credential proxy — ONLY on explicitly managed
 *      turns (`managedSearch` flag, derived upstream from managedBilling) —
 *      gateway channels with automatic DeepSeek→Kimi failover (POO-488)
 *   2. Provider-native search (OpenAI, ChatGPT, OpenRouter, Google) — best
 *      quality; CLI self-supplied-key turns ride their proxy transparently
 *      (POO-488 review P0-1)
 *   3. DuckDuckGo — universal fallback, no API key required
 *
 * To add a new Responses API-compatible provider:
 *   1. Add a case here with the provider name and apiBase URL
 *   2. The ResponsesApiSearchProvider handles the rest
 */

import type { WebSearchProvider } from './types.ts';
import { ResponsesApiSearchProvider } from './providers/openai.ts';
import { ChatGPTBackendSearchProvider, extractChatGptAccountId } from './providers/chatgpt.ts';
import { GoogleSearchProvider } from './providers/google.ts';
import { DDGSearchProvider } from './providers/ddg.ts';
import { ManagedSearchProvider } from './providers/search-proxy.ts';

export type SearchProviderCredential =
  | { type: 'api_key'; key: string }
  | { type: 'oauth'; access: string; refresh: string; expires: number }
  | { type: string; key?: string; access?: string };

export interface SearchProviderAuthConfig {
  provider?: string;
  credential?: SearchProviderCredential;
}

export interface SearchCredentialProxyConfig {
  baseUrl: string;
  capability: string;
}

function getApiKey(piAuth?: SearchProviderAuthConfig): string | undefined {
  if (piAuth?.credential?.type !== 'api_key') return undefined;
  return typeof piAuth.credential.key === 'string' && piAuth.credential.key.length > 0
    ? piAuth.credential.key
    : undefined;
}

function getOAuthAccess(piAuth?: SearchProviderAuthConfig): string | undefined {
  if (piAuth?.credential?.type !== 'oauth') return undefined;
  const access = (piAuth.credential as { access?: string }).access;
  return typeof access === 'string' && access.length > 0 ? access : undefined;
}

/**
 * openai-codex tokens may arrive as either:
 *  - oauth.access (legacy/explicit oauth shape), or
 *  - api_key.key (current runtime shape for ChatGPT Plus OAuth bearer token)
 */
function getOpenAiCodexAccessToken(piAuth?: SearchProviderAuthConfig): string | undefined {
  if (piAuth?.provider !== 'openai-codex') return undefined;
  return getOAuthAccess(piAuth) ?? getApiKey(piAuth);
}

export function resolveSearchProvider(
  piAuth?: SearchProviderAuthConfig,
  credentialProxy?: SearchCredentialProxyConfig,
  managedSearch?: boolean,
): WebSearchProvider {
  const provider = piAuth?.provider;
  const apiKey = getApiKey(piAuth);
  const openAiCodexAccess = getOpenAiCodexAccessToken(piAuth);

  // Explicitly managed turns (managedBilling present) route search through the
  // credential proxy to the gateway's managed search channels (POO-488).
  // POO-488 review P0-1: the proxy's PRESENCE is not the managed fact — CLI
  // self-supplied-key turns also carry a passthrough proxy that only admits
  // the model routes, so without this flag those turns must keep provider-
  // native search below.
  if (managedSearch && credentialProxy) {
    return new ManagedSearchProvider(credentialProxy);
  }

  // OpenAI with API key → standard Responses API
  if (provider === 'openai' && apiKey) {
    return new ResponsesApiSearchProvider({
      apiBase: credentialProxy?.baseUrl ?? 'https://api.openai.com/v1',
      apiKey: credentialProxy?.capability ?? apiKey,
    });
  }

  // ChatGPT Plus (OpenAI OAuth bearer token) → ChatGPT backend endpoint
  // Supports both oauth.access and api_key.key token shapes.
  if (provider === 'openai-codex' && openAiCodexAccess) {
    const accountId = extractChatGptAccountId(openAiCodexAccess);
    if (accountId) {
      return new ChatGPTBackendSearchProvider(openAiCodexAccess, accountId, {
        apiBase: credentialProxy ? `${credentialProxy.baseUrl.replace(/\/$/, '')}/codex` : undefined,
      });
    }
    // Can't extract accountId (malformed/non-JWT token) → fall through to DDG
  }

  // OpenRouter → same Responses API format, different base URL
  if (provider === 'openrouter' && apiKey) {
    return new ResponsesApiSearchProvider({
      apiBase: credentialProxy?.baseUrl ?? 'https://openrouter.ai/api/v1',
      apiKey: credentialProxy?.capability ?? apiKey,
      model: 'openai/gpt-4o-mini',
    });
  }

  // Google → Gemini API with native Google Search grounding
  if (provider === 'google' && apiKey) {
    return new GoogleSearchProvider(
      credentialProxy?.capability ?? apiKey,
      credentialProxy?.baseUrl,
    );
  }

  // Vercel AI Gateway is currently not wired to provider-native search routing.
  // It intentionally falls back to DDG until we add an explicit Responses API mapping.

  // Universal fallback — no API key required
  return new DDGSearchProvider();
}
