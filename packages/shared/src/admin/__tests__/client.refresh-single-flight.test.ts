import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdminClient, resetAdminRefreshSingleFlightForTests } from '../client.ts';
import { resetDeviceIdentityForTests } from '../../device-identity.ts';
import { AdminError, type AdminRefreshResponse } from '../types.ts';

/**
 * POO-382 U1 — the process-wide refresh single flight (PFR-41..44).
 *
 * Two AdminClient instances riding the SAME backing credential snapshot (the
 * shape every adapter pair is in: two `new AdminClient(...)` over one
 * CredentialManager) must never race the same refresh token against the
 * server's rotation:
 * - PFR-41: concurrent 401s collapse into exactly ONE refresh wire call; both
 *   retries carry the fresh token.
 * - PFR-42: a LATE 401 carrying the pre-refresh token retries directly with
 *   the store's current token — no second refresh.
 * - PFR-43: a refresh that fails TEMPORARILY (503) rejects the whole joined
 *   pair with SERVER_ERROR, persists nothing, and the NEXT 401 starts a fresh
 *   refresh (failures are never cached).
 * - PFR-44: a refresh answered 401 token_revoked hands every caller ITS OWN
 *   original 401 (never the refresh verdict) and clears the flight so a later
 *   caller can attempt a new refresh.
 */

let originalFetch: typeof globalThis.fetch;
let fetchCalls: { url: string; method: string; authorization: string | null }[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const VALIDATE_OK = {
  valid: true,
  configVersion: 'config-v2',
  user: {
    id: 'user-1',
    username: 'member',
    displayName: 'Member',
    role: 'member',
    groupIds: [],
  },
};

const REFRESHED: AdminRefreshResponse = {
  accessToken: 'fresh-access',
  refreshToken: 'rotated-refresh',
  expiresIn: 3600,
};

/** The credential snapshot both clients ride, plus the persistence counter. */
interface Harness {
  creds: { accessToken: string; refreshToken: string };
  events: { refreshed: number };
}

function tokenStoreFor(harness: Harness) {
  return {
    async getRefreshToken(): Promise<string | null> {
      return harness.creds.refreshToken;
    },
    async getAccessToken(): Promise<string | null | undefined> {
      return harness.creds.accessToken;
    },
    async onTokensRefreshed(refreshed: AdminRefreshResponse): Promise<void> {
      harness.events.refreshed += 1;
      harness.creds.accessToken = refreshed.accessToken;
      harness.creds.refreshToken = refreshed.refreshToken;
    },
  };
}

/** Poll (real clock, coarse 5ms) until the condition holds or the budget dies. */
async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: condition not reached');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
  try {
    await pending;
    return null;
  } catch (error) {
    return error;
  }
}

// POO-314: refresh mints the device identity; sandbox the config dir exactly
// like client.test.ts so the suite never writes into the real ~/.polo-ai.
let configDirSandbox: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
  configDirSandbox = mkdtempSync(join(tmpdir(), 'polo-admin-refresh-sf-test-'));
  process.env.POLO_AI_CONFIG_DIR = configDirSandbox;
  resetDeviceIdentityForTests();
  resetAdminRefreshSingleFlightForTests();
  fetchCalls = [];
});

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
  resetDeviceIdentityForTests();
  resetAdminRefreshSingleFlightForTests();
  globalThis.fetch = originalFetch;
  rmSync(configDirSandbox, { recursive: true, force: true });
});

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

function recordFetch(input: string | URL | Request, init?: RequestInit): { url: string; authorization: string | null } {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
  const record = { url, authorization };
  fetchCalls.push({ ...record, method: init?.method ?? 'GET' });
  return record;
}

describe('AdminClient refresh single flight (POO-382)', () => {
  it('PFR-41: concurrent 401s on two instances sharing a store start exactly ONE refresh; both retries carry the new token', async () => {
    const harness: Harness = {
      creds: { accessToken: 'stale-access', refreshToken: 'shared-refresh-token' },
      events: { refreshed: 0 },
    };
    // Hold the refresh wire open so the second caller is provably joining an
    // IN-FLIGHT refresh (the production race: project open fans out and every
    // channel hits the expired token inside the same second).
    let releaseRefresh: () => void = () => {};
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
    let refreshCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const { url } = recordFetch(input, init);
      if (url.endsWith('/api/auth/validate')) {
        return fetchCalls.at(-1)!.authorization === 'Bearer stale-access'
          ? json({ errorCode: 'TOKEN_EXPIRED', message: 'expired' }, 401)
          : json(VALIDATE_OK);
      }
      if (url.endsWith('/api/auth/refresh')) {
        refreshCalls += 1;
        await refreshGate;
        return json(REFRESHED);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const client1 = new AdminClient('https://admin.example.com', { tokenStore: tokenStoreFor(harness) });
    const client2 = new AdminClient('https://admin.example.com', { tokenStore: tokenStoreFor(harness) });

    const p1 = client1.validate('stale-access');
    const p2 = client2.validate('stale-access');
    // Both requests hit their 401 while the single refresh sits on the gate.
    await waitFor(() => fetchCalls.filter(call => call.url.endsWith('/api/auth/validate')).length === 2 && refreshCalls === 1);
    releaseRefresh();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.valid).toBe(true);
    expect(r2.valid).toBe(true);
    // One refresh wire call for both callers. Review F1: the write-back is
    // the flight INITIATOR's job — exactly one onTokensRefreshed, never one
    // per joiner; both clients' views share the harness store, so both
    // retries still carry the rotated tokens.
    expect(refreshCalls).toBe(1);
    expect(harness.events.refreshed).toBe(1);
    expect(harness.creds.accessToken).toBe('fresh-access');
    expect(harness.creds.refreshToken).toBe('rotated-refresh');
    const retried = fetchCalls.filter(call => call.url.endsWith('/api/auth/validate') && call.authorization === 'Bearer fresh-access');
    expect(retried.length).toBe(2);
  });

  it('PFR-42: a late 401 with the already-rotated-away token retries directly with the store token — refresh count unchanged', async () => {
    const harness: Harness = {
      creds: { accessToken: 'stale-access', refreshToken: 'shared-refresh-token' },
      events: { refreshed: 0 },
    };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const { url } = recordFetch(input, init);
      if (url.endsWith('/api/auth/validate')) {
        return fetchCalls.at(-1)!.authorization === 'Bearer fresh-access'
          ? json(VALIDATE_OK)
          : json({ errorCode: 'TOKEN_EXPIRED', message: 'expired' }, 401);
      }
      if (url.endsWith('/api/auth/refresh')) return json(REFRESHED);
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com', { tokenStore: tokenStoreFor(harness) });

    // First request lapses and refreshes through the ordinary path.
    const first = await client.validate('stale-access');
    expect(first.valid).toBe(true);
    expect(harness.creds.accessToken).toBe('fresh-access');
    const refreshCallsAfterFirst = fetchCalls.filter(call => call.url.endsWith('/api/auth/refresh')).length;
    expect(refreshCallsAfterFirst).toBe(1);

    // Second request STILL carries the pre-refresh token (the caller's local
    // snapshot lagged). The store already holds the fresh token — retry
    // directly, never refresh again.
    const second = await client.validate('stale-access');
    expect(second.valid).toBe(true);
    expect(fetchCalls.filter(call => call.url.endsWith('/api/auth/refresh')).length).toBe(1);
    expect(harness.events.refreshed).toBe(1);
    const secondFlight = fetchCalls.slice(3);
    expect(secondFlight.map(call => call.authorization)).toEqual([
      'Bearer stale-access', // the late 401
      'Bearer fresh-access', // the direct retry with the store token
    ]);
  });

  it('PFR-43: a refresh answering 503 rejects the joined pair with SERVER_ERROR, persists nothing, and the next 401 refreshes again', async () => {
    const harness: Harness = {
      creds: { accessToken: 'stale-access', refreshToken: 'shared-refresh-token' },
      events: { refreshed: 0 },
    };
    let releaseRefresh: () => void = () => {};
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
    let refreshCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const { url } = recordFetch(input, init);
      if (url.endsWith('/api/auth/validate')) {
        return fetchCalls.at(-1)!.authorization === 'Bearer fresh-access'
          ? json(VALIDATE_OK)
          : json({ errorCode: 'TOKEN_EXPIRED', message: 'expired' }, 401);
      }
      if (url.endsWith('/api/auth/refresh')) {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          await refreshGate;
          return json({ message: 'gateway exploded' }, 503);
        }
        return json(REFRESHED);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const client1 = new AdminClient('https://admin.example.com', { tokenStore: tokenStoreFor(harness) });
    const client2 = new AdminClient('https://admin.example.com', { tokenStore: tokenStoreFor(harness) });

    const p1 = client1.validate('stale-access');
    const p2 = client2.validate('stale-access');
    await waitFor(() => fetchCalls.filter(call => call.url.endsWith('/api/auth/validate')).length === 2 && refreshCalls === 1);
    releaseRefresh();

    // A TEMPORARY refresh verdict says nothing about the tokens: propagate the
    // SERVER_ERROR to both joiners instead of the stale 401, and keep the
    // stored credentials untouched.
    const e1 = await rejectionOf(p1);
    const e2 = await rejectionOf(p2);
    expect(e1).toBeInstanceOf(AdminError);
    expect((e1 as AdminError).errorCode).toBe('SERVER_ERROR');
    expect((e1 as AdminError).status).toBe(503);
    expect(e2).toBeInstanceOf(AdminError);
    expect((e2 as AdminError).errorCode).toBe('SERVER_ERROR');
    expect(harness.events.refreshed).toBe(0);
    expect(harness.creds.refreshToken).toBe('shared-refresh-token');
    expect(refreshCalls).toBe(1);

    // The failed flight was NOT cached: the next 401 starts a fresh refresh,
    // which now answers 200 and the retry succeeds.
    const third = await client1.validate('stale-access');
    expect(third.valid).toBe(true);
    expect(refreshCalls).toBe(2);
    expect(harness.events.refreshed).toBe(1);
    expect(harness.creds.accessToken).toBe('fresh-access');
  });

  it('PFR-44: a refresh answered 401 token_revoked hands each caller its OWN original 401 and clears the flight', async () => {
    const harness: Harness = {
      creds: { accessToken: 'stale-access', refreshToken: 'shared-refresh-token' },
      events: { refreshed: 0 },
    };
    let releaseRefresh: () => void = () => {};
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
    let refreshCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const { url } = recordFetch(input, init);
      if (url.endsWith('/api/auth/validate')) {
        return fetchCalls.at(-1)!.authorization === 'Bearer stale-access'
          ? json({ errorCode: 'TOKEN_EXPIRED', message: 'expired' }, 401)
          : json(VALIDATE_OK);
      }
      if (url.endsWith('/api/auth/refresh')) {
        refreshCalls += 1;
        await refreshGate;
        return json({ errorCode: 'TOKEN_REVOKED', message: 'revoked' }, 401);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const client1 = new AdminClient('https://admin.example.com', { tokenStore: tokenStoreFor(harness) });
    const client2 = new AdminClient('https://admin.example.com', { tokenStore: tokenStoreFor(harness) });

    const p1 = client1.validate('stale-access');
    const p2 = client2.validate('stale-access');
    await waitFor(() => fetchCalls.filter(call => call.url.endsWith('/api/auth/validate')).length === 2 && refreshCalls === 1);
    releaseRefresh();

    // A DEFINITE refresh refusal never masks the original 401 — and each
    // caller sees ITS OWN original error (one shared flight, two requests).
    const e1 = await rejectionOf(p1);
    const e2 = await rejectionOf(p2);
    expect(e1).toBeInstanceOf(AdminError);
    expect(e2).toBeInstanceOf(AdminError);
    expect((e1 as AdminError).errorCode).toBe('TOKEN_EXPIRED');
    expect((e1 as AdminError).status).toBe(401);
    expect((e2 as AdminError).errorCode).toBe('TOKEN_EXPIRED');
    expect(e1).not.toBe(e2);
    expect(harness.events.refreshed).toBe(0);
    expect(refreshCalls).toBe(1);

    // The Map cleared on the failure: a later 401 reaches the refresh
    // endpoint again (here it is revoked again, and again the ORIGINAL 401
    // is what surfaces).
    const e3 = await rejectionOf(client1.validate('stale-access'));
    expect(e3).toBeInstanceOf(AdminError);
    expect((e3 as AdminError).errorCode).toBe('TOKEN_EXPIRED');
    expect(refreshCalls).toBe(2);
  });

  // Review F1 scenario ①: the write-back lives in the flight's wire-settling
  // continuation, so a waiter that gives up (its deadline lost the race)
  // can no longer drop the rotation — the server already consumed the old
  // refresh token, and the fresh one must still be persisted.
  it('a lone waiter that times out still persists the rotation (review F1)', async () => {
    const harness: Harness = {
      creds: { accessToken: 'stale-access', refreshToken: 'shared-refresh-token' },
      events: { refreshed: 0 },
    };
    let releaseRefresh: () => void = () => {};
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const { url } = recordFetch(input, init);
      if (url.endsWith('/api/auth/refresh')) {
        await refreshGate;
        return json(REFRESHED);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com', { tokenStore: tokenStoreFor(harness) });

    // The lone waiter, in exactly the shape the 401 branch awaits it
    // (`withRequestDeadline(this.refresh(R0), deadline)`): the deadline
    // wins and the waiter abandons the still-in-flight refresh.
    const loneWaiter = Promise.race([
      client.refresh('shared-refresh-token'),
      new Promise(resolve => setTimeout(() => resolve('deadline'), 50)),
    ]);
    expect(await loneWaiter).toBe('deadline');

    // The wire completes anyway — the rotation MUST still land exactly once.
    releaseRefresh();
    await waitFor(() => harness.events.refreshed === 1);
    expect(harness.creds.accessToken).toBe('fresh-access');
    expect(harness.creds.refreshToken).toBe('rotated-refresh');
    expect(fetchCalls.filter(call => call.url.endsWith('/api/auth/refresh')).length).toBe(1);
  });

  // Review F1 scenario ②: between wire settle and write-back the store
  // still holds the CONSUMED refresh token — the map key must survive that
  // window so a late 401 JOINS the flight (and adopts the fresh token)
  // instead of re-putting the consumed token on the wire.
  it('a late 401 after settle does not replay the consumed refresh token (review F1)', async () => {
    const harness: Harness = {
      creds: { accessToken: 'stale-access', refreshToken: 'shared-refresh-token' },
      events: { refreshed: 0 },
    };
    let writeBackEntered = 0;
    let releaseWriteBack: () => void = () => {};
    const writeBackGate = new Promise<void>(resolve => { releaseWriteBack = resolve; });
    const gatedStore = {
      async getRefreshToken(): Promise<string | null> {
        return harness.creds.refreshToken;
      },
      async getAccessToken(): Promise<string | null | undefined> {
        return harness.creds.accessToken;
      },
      async onTokensRefreshed(refreshed: AdminRefreshResponse): Promise<void> {
        writeBackEntered += 1;
        await writeBackGate;
        harness.events.refreshed += 1;
        harness.creds.accessToken = refreshed.accessToken;
        harness.creds.refreshToken = refreshed.refreshToken;
      },
    };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const { url } = recordFetch(input, init);
      if (url.endsWith('/api/auth/validate')) {
        return fetchCalls.at(-1)!.authorization === 'Bearer fresh-access'
          ? json(VALIDATE_OK)
          : json({ errorCode: 'TOKEN_EXPIRED', message: 'expired' }, 401);
      }
      if (url.endsWith('/api/auth/refresh')) return json(REFRESHED);
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com', { tokenStore: gatedStore });

    // Request A lapses; the wire settles and the write-back is held INSIDE
    // the flight continuation. The retried validate resolves without
    // waiting for the persistence.
    const first = await client.validate('stale-access');
    expect(first.valid).toBe(true);
    await waitFor(() => writeBackEntered === 1);
    expect(harness.creds.refreshToken).toBe('shared-refresh-token');

    // The late 401 (same stale token snapshot) lands inside that window:
    // getAccessToken still serves the stale token, getRefreshToken still
    // serves the consumed R0 — the surviving map key makes this a JOIN.
    const second = await client.validate('stale-access');
    expect(second.valid).toBe(true);

    releaseWriteBack();
    await waitFor(() => harness.events.refreshed === 1);
    expect(harness.creds.accessToken).toBe('fresh-access');
    expect(harness.creds.refreshToken).toBe('rotated-refresh');
    // EXACTLY one refresh wire call — the consumed R0 was never replayed.
    expect(fetchCalls.filter(call => call.url.endsWith('/api/auth/refresh')).length).toBe(1);
  });
});
