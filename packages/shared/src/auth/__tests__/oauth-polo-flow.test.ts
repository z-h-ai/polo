/**
 * POO-635 card B (TCB-05, class level) — the PoloOAuth behaviors the tool
 * connector flow depends on:
 *   - the constructor's clientName override rides dynamic registration
 *     (评审修订 9: 'Polo AI' from the flow; the module default untouched);
 *   - authenticate({ clientId }) skips dynamic registration entirely
 *     (a DECLARED static client from the package declaration);
 *   - a 401/403 registration falls back to the default public client
 *     'polo-ai' and PROCEEDS (评审修订 4 — registerClient throws the TYPED
 *     McpClientRegistrationError, otherwise the fallback is unreachable);
 *   - cancel() rejects the PENDING code promise (评审修订 5 / 易错④) — a
 *     cancelled flow fails fast instead of hanging forever.
 *
 * The localhost callback server binds for real (the only way the parked
 * authenticate() promise exists at all); the browser open and every network
 * fetch are mocked. Every flow ends in cancel()/server close — no handle
 * outlives a test.
 */

import { describe, it, expect, mock, afterEach } from 'bun:test';
import { connect as netConnect } from 'node:net';
import { PoloOAuth } from '../oauth';
import type { OAuthMetadata } from '../oauth';

// The real openUrl would spawn a browser (the 'open' package fallback) —
// patch the module BEFORE any flow runs; the capture lets assertions read
// the authorization URL the flow built.
const openedUrls: string[] = [];
mock.module('../../utils/open-url.ts', () => ({
  openUrl: async (url: string) => {
    openedUrls.push(url);
  },
}));

const MCP_URL = 'https://tool-mcp.example.com/v1/mcp';
const METADATA: OAuthMetadata = {
  authorization_endpoint: 'https://auth.example.com/authorize',
  token_endpoint: 'https://auth.example.com/token',
  registration_endpoint: 'https://auth.example.com/register',
};

interface FetchCall { url: string; init?: RequestInit }

const originalFetch = globalThis.fetch;
const fetchCalls: FetchCall[] = [];
let registrationResponse: { status: number; body: unknown } | null = null;

function installFetchMock(): void {
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const urlText = String(url);
    fetchCalls.push({ url: urlText, init });
    if (urlText === MCP_URL) {
      // RFC 9728 leg: a non-401 (404) short-circuits protected-resource
      // discovery; the RFC 8414 candidates below answer.
      return new Response('Not Found', { status: 404 });
    }
    if (urlText === 'https://tool-mcp.example.com/.well-known/oauth-authorization-server') {
      return new Response(JSON.stringify(METADATA), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlText === METADATA.registration_endpoint!) {
      const scripted = registrationResponse ?? { status: 200, body: { client_id: 'dyn-client' } };
      return new Response(JSON.stringify(scripted.body), { status: scripted.status, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('Not Found', { status: 404 });
  }) as unknown as typeof fetch;
}

function registrationBody(): Record<string, unknown> {
  const call = fetchCalls.find(c => c.url === METADATA.registration_endpoint);
  expect(call).toBeDefined();
  return JSON.parse(String(call!.init?.body)) as Record<string, unknown>;
}

function clientIdFromAuthUrl(): string {
  expect(openedUrls.length).toBeGreaterThan(0);
  return new URL(openedUrls[openedUrls.length - 1]!).searchParams.get('client_id') ?? '';
}

const noopCallbacks = { onStatus: () => {}, onError: () => {} };

afterEach(() => {
  globalThis.fetch = originalFetch;
  fetchCalls.length = 0;
  openedUrls.length = 0;
  registrationResponse = null;
});

describe('PoloOAuth client identity (POO-635 card B)', () => {
  it('dynamic registration rides the CONSTRUCTOR clientName (Polo AI), module default untouched elsewhere', async () => {
    installFetchMock();
    const oauth = new PoloOAuth({ mcpUrl: MCP_URL, clientName: 'Polo AI' }, noopCallbacks);
    const pending = oauth.authenticate().catch((error: Error) => error);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(registrationBody().client_name).toBe('Polo AI');
    oauth.cancel();
    await pending;
  });

  it('a DECLARED clientId skips dynamic registration; the auth URL carries it', async () => {
    installFetchMock();
    const oauth = new PoloOAuth({ mcpUrl: MCP_URL, clientName: 'Polo AI' }, noopCallbacks);
    const pending = oauth.authenticate({ clientId: 'declared-client-42' }).catch((error: Error) => error);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // No registration call at all.
    expect(fetchCalls.some(c => c.url === METADATA.registration_endpoint)).toBe(false);
    expect(clientIdFromAuthUrl()).toBe('declared-client-42');
    oauth.cancel();
    await pending;
  });

  it('a 403-gated registration falls back to polo-ai and PROCEEDS (typed error reachable)', async () => {
    installFetchMock();
    registrationResponse = { status: 403, body: { error: 'unapproved client' } };
    const oauth = new PoloOAuth({ mcpUrl: MCP_URL, clientName: 'Polo AI' }, noopCallbacks);
    const pending = oauth.authenticate().catch((error: Error) => error);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(registrationBody().client_name).toBe('Polo AI');
    expect(clientIdFromAuthUrl()).toBe('polo-ai');
    oauth.cancel();
    await pending;
  });

  it('a 401 registration falls back to polo-ai too', async () => {
    installFetchMock();
    registrationResponse = { status: 401, body: { error: 'nope' } };
    const oauth = new PoloOAuth({ mcpUrl: MCP_URL }, noopCallbacks);
    const pending = oauth.authenticate().catch((error: Error) => error);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(clientIdFromAuthUrl()).toBe('polo-ai');
    oauth.cancel();
    await pending;
  });

  it('a 500 registration still FAILS the flow (only 401/403 fall back)', async () => {
    installFetchMock();
    registrationResponse = { status: 500, body: { error: 'boom' } };
    const oauth = new PoloOAuth({ mcpUrl: MCP_URL, clientName: 'Polo AI' }, noopCallbacks);
    let message = '';
    try {
      await oauth.authenticate();
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toContain('Failed to register OAuth client');
  });
});

/** True when nothing is listening on the port (connect refused/timed out). */
function isPortClosed(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect(port, '127.0.0.1');
    const done = (closed: boolean) => {
      socket.destroy();
      resolve(closed);
    };
    socket.setTimeout(500);
    socket.once('timeout', () => done(true));
    socket.once('connect', () => done(false));
    socket.once('error', () => done(true));
  });
}

describe('PoloOAuth cancel (评审修订 5 / 易错④)', () => {
  it('cancel() during SLOW DISCOVERY rejects fast — no browser, no port bound (评审修复 P1-1)', async () => {
    // The RFC 8414 metadata leg is held OPEN until the test releases it, so
    // the cancel lands mid-discovery — the phase where rejectPendingCode/
    // callbackTimeout do not exist yet (the P1-1 blind spot).
    let releaseDiscovery: (() => void) | null = null;
    let discoveryEntered = false;
    globalThis.fetch = (async (url: unknown) => {
      const urlText = String(url);
      fetchCalls.push({ url: urlText });
      if (urlText === MCP_URL) {
        return new Response('Not Found', { status: 404 });
      }
      if (urlText === 'https://tool-mcp.example.com/.well-known/oauth-authorization-server') {
        discoveryEntered = true;
        await new Promise<void>((resolve) => {
          releaseDiscovery = resolve;
        });
        return new Response(JSON.stringify(METADATA), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    const oauth = new PoloOAuth({ mcpUrl: MCP_URL, clientName: 'Polo AI' }, noopCallbacks);
    const pending = oauth.authenticate().catch((error: Error) => error);
    for (let i = 0; i < 200 && !discoveryEntered; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(discoveryEntered).toBe(true);

    oauth.cancel();
    releaseDiscovery!();
    const error = await pending;
    // The checkpoint right after discovery honors the cancel.
    expect(error instanceof Error && error.message).toBe('OAuth flow cancelled');
    // The browser never opened, registration never ran.
    expect(openedUrls).toHaveLength(0);
    expect(fetchCalls.some(c => c.url === METADATA.registration_endpoint)).toBe(false);
    // No callback port is listening anywhere in the range.
    for (let port = 8914; port <= 8924; port++) {
      expect(await isPortClosed(port)).toBe(true);
    }
  });

  it('cancel() rejects the PENDING flow — authenticate fails fast, never hangs', async () => {
    installFetchMock();
    const oauth = new PoloOAuth({ mcpUrl: MCP_URL, clientName: 'Polo AI' }, noopCallbacks);
    const pending = oauth.authenticate();
    await new Promise((resolve) => setTimeout(resolve, 50));
    oauth.cancel();
    let message = '';
    try {
      await pending;
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toBe('OAuth flow cancelled');
  });

  it('cancel() without a live flow is a silent no-op (no throw)', () => {
    const oauth = new PoloOAuth({ mcpUrl: MCP_URL, clientName: 'Polo AI' }, noopCallbacks);
    expect(() => oauth.cancel()).not.toThrow();
  });

  it('cancel() is idempotent after a settle — no second rejection of a settled promise', async () => {
    installFetchMock();
    const oauth = new PoloOAuth({ mcpUrl: MCP_URL, clientName: 'Polo AI' }, noopCallbacks);
    const pending = oauth.authenticate();
    await new Promise((resolve) => setTimeout(resolve, 50));
    oauth.cancel();
    await pending.catch(() => {});
    expect(() => oauth.cancel()).not.toThrow();
  });
});
