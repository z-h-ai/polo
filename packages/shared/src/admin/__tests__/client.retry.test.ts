import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADMIN_TRACE_ID_HEADER_NAME, AdminClient, resetAdminRefreshSingleFlightForTests } from '../client.ts';
import { resetDeviceIdentityForTests } from '../../device-identity.ts';
import { AdminError } from '../types.ts';

/**
 * POO-382 U3 — the opt-in read retry budget (`retryBudgetMs`, PFR-46).
 *
 * - GET retries the transient transport classes (TIMEOUT / NETWORK_ERROR /
 *   429) and ANY 5xx by status (review F4: a body-coded 503 such as
 *   pc_library_not_ready lands on its own errorCode, not SERVER_ERROR);
 *   non-GET retries ONLY on `definitelyNotSent` proof that the request
 *   never left the client — and since review F3 that proof excludes the
 *   TLS/protocol family (EPROTO, ERR_TLS_*), which can also fire on an
 *   established socket's read/write path.
 * - The first attempt of a non-GET keeps the instance's full single-attempt
 *   timeout (review F2); the budget caps only GET attempts and retries.
 * - Never retried: an aborted caller signal, streaming reads, the refresh
 *   endpoint itself, any 4xx except 429.
 * - The retrying promise stays pending across attempts; all attempts share
 *   one trace id; instances WITHOUT `retryBudgetMs` keep the exact
 *   single-attempt behavior.
 */

let originalFetch: typeof globalThis.fetch;
let fetchCalls: { url: string; method: string; traceId: string | null }[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** `TypeError: fetch failed` shape with the real code on the cause chain. */
function wireFailure(code: string, message = `connect ${code} 127.0.0.1:443`): Error {
  return new Error('fetch failed', { cause: Object.assign(new Error(message), { code }) });
}

const ORGANIZATIONS_OK = { organizations: [] };

function recordFetch(input: string | URL | Request, init?: RequestInit): { url: string; method: string } {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const method = init?.method ?? 'GET';
  fetchCalls.push({
    url,
    method,
    traceId: (init?.headers as Record<string, string> | undefined)?.[ADMIN_TRACE_ID_HEADER_NAME] ?? null,
  });
  return { url, method };
}

async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
  try {
    return await pending;
  } catch (error) {
    return error;
  }
}

// POO-314: the refresh case mints the device identity; sandbox the config dir
// like client.test.ts so nothing lands in the real ~/.polo-ai.
let configDirSandbox: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
  configDirSandbox = mkdtempSync(join(tmpdir(), 'polo-admin-retry-test-'));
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

describe('AdminClient read retry budget (POO-382 PFR-46)', () => {
  it('GET ECONNREFUSED x3 then 200 succeeds on the 4th attempt; every attempt shares one trace id', async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      attempts += 1;
      if (attempts <= 3) throw wireFailure('ECONNREFUSED');
      return json(ORGANIZATIONS_OK);
    }) as unknown as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com', { retryBudgetMs: 24_000 });
    const result = await client.listOrganizations('access-token');
    expect(result.organizations).toEqual([]);
    expect(fetchCalls.length).toBe(4);
    const traceIds = new Set(fetchCalls.map(call => call.traceId));
    expect(traceIds.size).toBe(1);
    expect(fetchCalls.every(call => call.method === 'GET')).toBe(true);
  });

  it('GET 5xx x4 rejects with SERVER_ERROR (budget exhausted after the third backoff)', async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      return json({ message: 'gateway exploded' }, 503);
    }) as unknown as typeof globalThis.fetch;

    // A small budget pins the attempt count: attempts at t=0/500/1500/3500,
    // and after the 4th failure `budget - now - backoff = 6500-3500-2000 =
    // 1000` fails the `> 1000` gate — reject, never hang towards 24s.
    const client = new AdminClient('https://admin.example.com', { retryBudgetMs: 6_500 });
    const rejection = await rejectionOf(client.listOrganizations('access-token'));
    expect(rejection).toBeInstanceOf(AdminError);
    expect((rejection as AdminError).errorCode).toBe('SERVER_ERROR');
    expect((rejection as AdminError).status).toBe(503);
    expect(fetchCalls.length).toBe(4);
  });

  it('401 without a tokenStore, 403 and 404 are never retried — exactly one call each', async () => {
    const client = new AdminClient('https://admin.example.com', { retryBudgetMs: 24_000 });

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      return json({ errorCode: 'TOKEN_EXPIRED', message: 'expired' }, 401);
    }) as unknown as typeof globalThis.fetch;
    const e401 = await rejectionOf(client.listOrganizations('access-token'));
    expect(e401).toBeInstanceOf(AdminError);
    expect((e401 as AdminError).status).toBe(401);
    expect(fetchCalls.length).toBe(1);

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      return json({ errorCode: 'FORBIDDEN', message: 'no' }, 403);
    }) as unknown as typeof globalThis.fetch;
    const e403 = await rejectionOf(client.listOrganizations('access-token'));
    expect((e403 as AdminError).status).toBe(403);
    expect(fetchCalls.length).toBe(2);

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      return json({ message: 'Not Found' }, 404);
    }) as unknown as typeof globalThis.fetch;
    const e404 = await rejectionOf(client.logout('access-token'));
    expect((e404 as AdminError).status).toBe(404);
    expect(fetchCalls.length).toBe(3);
  });

  it('POST ECONNREFUSED is retried on the definitelyNotSent proof and succeeds on attempt 2', async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      attempts += 1;
      if (attempts === 1) throw wireFailure('ECONNREFUSED');
      return json({});
    }) as unknown as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com', { retryBudgetMs: 24_000 });
    await client.logout('access-token');
    expect(attempts).toBe(2);
    expect(fetchCalls.every(call => call.method === 'POST')).toBe(true);
  });

  it('POST ECONNRESET is NOT retried — the request may have reached the server', async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      throw wireFailure('ECONNRESET');
    }) as unknown as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com', { retryBudgetMs: 24_000 });
    const rejection = await rejectionOf(client.logout('access-token'));
    expect(rejection).toBeInstanceOf(AdminError);
    expect((rejection as AdminError).errorCode).toBe('NETWORK_ERROR');
    expect((rejection as AdminError).definitelyNotSent).toBeUndefined();
    expect(fetchCalls.length).toBe(1);
  });

  it('POST EPROTO is NOT retried (review F3) — a TLS failure may have carried the request', async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      throw wireFailure('EPROTO');
    }) as unknown as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com', { retryBudgetMs: 24_000 });
    const rejection = await rejectionOf(client.logout('access-token'));
    expect(rejection).toBeInstanceOf(AdminError);
    expect((rejection as AdminError).errorCode).toBe('NETWORK_ERROR');
    expect((rejection as AdminError).definitelyNotSent).toBeUndefined();
    expect(fetchCalls.length).toBe(1);
  });

  it('GET 503 with a body machine code (pc_library_not_ready) IS retried — 5xx by status, not only SERVER_ERROR (review F4)', async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      attempts += 1;
      if (attempts === 1) {
        // The nested pc_* envelope lands on AdminError.errorCode — under the
        // old errorCode-keyed rule this 503 was NOT retried.
        return json({ error: { code: 'pc_library_not_ready', message: 'organizing' } }, 503);
      }
      return json(ORGANIZATIONS_OK);
    }) as unknown as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com', { retryBudgetMs: 24_000 });
    const result = await client.listOrganizations('access-token');
    expect(result.organizations).toEqual([]);
    expect(attempts).toBe(2);
  });

  it('the first attempt of a non-GET keeps the full single-attempt timeout — the budget does not cap it (review F2)', async () => {
    // The my-apps shape: T=60s single-attempt timeout, 24s retry budget. A
    // POST whose wire never answers must run its FULL 60s attempt timeout —
    // the read-optimized budget must not press 24s onto the first write.
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      return new Promise<Response>(() => {});
    }) as unknown as typeof globalThis.fetch;

    const realNow = Date.now;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let now = 0;
    let nextTimerId = 1;
    const timers = new Map<number, { at: number; fn: () => void }>();
    Date.now = () => now;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = nextTimerId++;
      timers.set(id, { at: now + Math.max(0, ms ?? 0), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof globalThis.setTimeout;
    globalThis.clearTimeout = ((id: number) => {
      timers.delete(id as unknown as number);
    }) as typeof globalThis.clearTimeout;

    try {
      const drain = () => new Promise<void>(resolve => realSetTimeout(resolve, 0));
      let settled = false;
      let outcome: unknown;
      const pending = (async () => {
        const client = new AdminClient('https://admin.example.com', {
          requestTimeoutMs: 60_000,
          retryBudgetMs: 24_000,
        });
        outcome = await rejectionOf(client.logout('access-token'));
        settled = true;
      })();
      for (let guard = 0; guard < 10_000 && !settled; guard += 1) {
        await drain();
        if (settled) break;
        let earliestId: number | undefined;
        let earliestAt = Number.POSITIVE_INFINITY;
        let earliestFn: (() => void) | undefined;
        for (const [id, timer] of timers) {
          if (timer.at < earliestAt) {
            earliestAt = timer.at;
            earliestId = id;
            earliestFn = timer.fn;
          }
        }
        if (earliestId === undefined) throw new Error('fake clock stalled');
        now = Math.max(now, earliestAt);
        timers.delete(earliestId);
        earliestFn!();
      }
      await pending;
      expect(settled).toBe(true);
      expect(outcome).toBeInstanceOf(AdminError);
      expect((outcome as AdminError).errorCode).toBe('TIMEOUT');
      // The attempt deadline was min(no caller deadline, now + 60s) = 60s —
      // under the old cap it would have died at the 24s budget.
      expect(now).toBe(60_000);
      // A POST timeout carries no definitelyNotSent proof — no replay.
      expect(fetchCalls.length).toBe(1);
    } finally {
      Date.now = realNow;
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });

  it('an already-aborted caller signal is never retried — exactly one call', async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      attempts += 1;
      if (init?.signal?.aborted) throw init.signal.reason;
      return json({});
    }) as unknown as typeof globalThis.fetch;

    const controller = new AbortController();
    controller.abort();
    const client = new AdminClient('https://admin.example.com', { retryBudgetMs: 24_000 });
    const rejection = await rejectionOf(client.getBrowserPolicy('access-token', 'space-1', { signal: controller.signal }));
    expect(rejection).toBeInstanceOf(AdminError);
    expect((rejection as AdminError).errorCode).toBe('NETWORK_ERROR');
    expect(attempts).toBe(1);
  });

  it('under a fake clock the whole always-failing budget stays within 24s', async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      throw wireFailure('ECONNREFUSED');
    }) as unknown as typeof globalThis.fetch;

    const realNow = Date.now;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let now = 0;
    let nextTimerId = 1;
    const timers = new Map<number, { at: number; fn: () => void }>();
    Date.now = () => now;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = nextTimerId++;
      timers.set(id, { at: now + Math.max(0, ms ?? 0), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof globalThis.setTimeout;
    globalThis.clearTimeout = ((id: number) => {
      timers.delete(id as unknown as number);
    }) as typeof globalThis.clearTimeout;

    try {
      const drain = () => new Promise<void>(resolve => realSetTimeout(resolve, 0));
      let settled = false;
      let outcome: unknown;
      const pending = (async () => {
        const client = new AdminClient('https://admin.example.com', { retryBudgetMs: 24_000 });
        outcome = await rejectionOf(client.listOrganizations('access-token'));
        settled = true;
      })();
      for (let guard = 0; guard < 10_000 && !settled; guard += 1) {
        await drain();
        if (settled) break;
        let earliestId: number | undefined;
        let earliestAt = Number.POSITIVE_INFINITY;
        let earliestFn: (() => void) | undefined;
        for (const [id, timer] of timers) {
          if (timer.at < earliestAt) {
            earliestAt = timer.at;
            earliestId = id;
            earliestFn = timer.fn;
          }
        }
        if (earliestId === undefined) throw new Error('fake clock stalled');
        now = Math.max(now, earliestAt);
        timers.delete(earliestId);
        earliestFn!();
      }
      await pending;
      expect(settled).toBe(true);
      expect(outcome).toBeInstanceOf(AdminError);
      expect((outcome as AdminError).errorCode).toBe('NETWORK_ERROR');
      // Attempts ride 500/1000/2000ms backoffs until the budget refuses the
      // next one; the total MUST stay inside the configured 24s.
      expect(now).toBeLessThanOrEqual(24_000);
      expect(fetchCalls.length).toBeGreaterThanOrEqual(5);
    } finally {
      Date.now = realNow;
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });

  it('an instance WITHOUT retryBudgetMs keeps single-attempt behavior (still marked definitelyNotSent)', async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      throw wireFailure('ECONNREFUSED');
    }) as unknown as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com');
    const rejection = await rejectionOf(client.listOrganizations('access-token'));
    expect(rejection).toBeInstanceOf(AdminError);
    expect((rejection as AdminError).errorCode).toBe('NETWORK_ERROR');
    expect((rejection as AdminError).definitelyNotSent).toBe(true);
    expect(fetchCalls.length).toBe(1);
  });

  it('/api/auth/refresh is NEVER retried, even on definitelyNotSent failures', async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      throw wireFailure('ECONNREFUSED');
    }) as unknown as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com', { retryBudgetMs: 24_000 });
    const rejection = await rejectionOf(client.refresh('refresh-token'));
    expect(rejection).toBeInstanceOf(AdminError);
    expect((rejection as AdminError).errorCode).toBe('NETWORK_ERROR');
    expect((rejection as AdminError).definitelyNotSent).toBe(true);
    expect(fetchCalls.length).toBe(1);
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/auth/refresh');
  });
});

/**
 * POO-496 B2 — the instance-level `noRetryErrorCodes` exclusion: a DETERMINISTIC
 * configuration state the admin answers with a dedicated machine code
 * (`pc_feature_disabled` — the whole deployment's project-context routes answer
 * it) must surface after ONE attempt, not burn the read-retry budget. Genuine
 * transients keep every existing rule: `pc_library_not_ready` (a real
 * library-organizing 503), plain 5xx, TIMEOUT/NETWORK_ERROR, 429.
 */
describe('AdminClient noRetryErrorCodes (POO-496 B2)', () => {
  it('a GET 503 whose body carries pc_feature_disabled is NOT retried — exactly one call', async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      return json({ error: { code: 'pc_feature_disabled', message: 'feature off' } }, 503);
    }) as unknown as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com', {
      // A small budget pins the attempt count on the red side too: without the
      // exclusion this 5xx rides the status rule into 4 attempts.
      retryBudgetMs: 6_500,
      noRetryErrorCodes: ['pc_feature_disabled'],
    });
    const rejection = await rejectionOf(client.listOrganizations('access-token'));
    expect(rejection).toBeInstanceOf(AdminError);
    expect((rejection as AdminError).errorCode).toBe('pc_feature_disabled');
    expect((rejection as AdminError).status).toBe(503);
    expect(fetchCalls.length).toBe(1);
  });

  it('pc_library_not_ready is STILL retried while noRetryErrorCodes is configured', async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      attempts += 1;
      if (attempts === 1) {
        return json({ error: { code: 'pc_library_not_ready', message: 'organizing' } }, 503);
      }
      return json(ORGANIZATIONS_OK);
    }) as unknown as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com', {
      retryBudgetMs: 24_000,
      noRetryErrorCodes: ['pc_feature_disabled'],
    });
    const result = await client.listOrganizations('access-token');
    expect(result.organizations).toEqual([]);
    expect(attempts).toBe(2);
  });

  it('a plain body-coded-fallback 5xx still retries — only the configured codes are excluded', async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      recordFetch(input, init);
      attempts += 1;
      if (attempts <= 2) return json({ message: 'gateway exploded' }, 503);
      return json(ORGANIZATIONS_OK);
    }) as unknown as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com', {
      retryBudgetMs: 6_500,
      noRetryErrorCodes: ['pc_feature_disabled'],
    });
    const result = await client.listOrganizations('access-token');
    expect(result.organizations).toEqual([]);
    expect(attempts).toBe(3);
  });
});
