/**
 * POO-226 K3 · OBS-FB-03/04 — feedback submission: the receipt, the
 * anonymous fallback when the stored token is refused, and every refusal
 * mapped onto a reason the renderer can word. Nothing in here may throw.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { ADMIN_TRACE_ID_PATTERN, setAdminRequestObserver, type AdminRequestFailureObservation } from '../../admin/client.ts';
import { submitSupportReport } from '../report-client.ts';
import { LOCAL_SUPPORT_REPORT_ERROR_CODES, SUPPORT_REPORT_PATH, type SupportReportPayload } from '../report-contract.ts';

const ADMIN_URL = 'https://admin.test';
const RECEIPT = { reportNumber: 'FB-ABCD-EFGH', receivedAt: '2026-11-30T01:00:00.000Z' };
const PAYLOAD: SupportReportPayload = {
  category: 'bug',
  message: 'Login fails every time.',
  attachments: [{ name: 'notes.txt', contentType: 'text/plain', content: 'hello' }],
  clientVersion: '0.33.2',
};

let originalFetch: typeof globalThis.fetch;
let calls: { url: string; method?: string; headers: Record<string, string>; body: string; redirect?: string }[] = [];
let responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> } | 'network-error' | 'hang'> = [];

function readHeaders(init: RequestInit | undefined): Record<string, string> {
  const headers = init?.headers;
  if (!headers) return {};
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers.map(([k, v]) => [k, String(v)]));
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)]));
}

function installFetch(queue: typeof responses) {
  responses = queue;
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, method: init?.method, headers: readHeaders(init), body: typeof init?.body === 'string' ? init.body : '', redirect: init?.redirect });
    const next = responses.shift() ?? { status: 500 };
    if (next === 'network-error') throw new TypeError('fetch failed');
    if (next === 'hang') return new Promise<Response>(() => {});
    return new Response(next.body === undefined ? '' : JSON.stringify(next.body), {
      status: next.status,
      headers: { 'Content-Type': 'application/json', ...(next.headers ?? {}) },
    });
  }) as typeof globalThis.fetch;
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  installFetch([]);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setAdminRequestObserver(null);
});

describe('submitSupportReport receipt (OBS-FB-03)', () => {
  it('posts the package as JSON and returns the receipt', async () => {
    installFetch([{ status: 201, body: RECEIPT }]);
    const outcome = await submitSupportReport(ADMIN_URL, PAYLOAD, 'stored-access-token');
    expect(outcome).toEqual({ ok: true, ...RECEIPT, anonymous: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${ADMIN_URL}${SUPPORT_REPORT_PATH}`);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers['Content-Type']).toBe('application/json');
    expect(calls[0]!.headers.Authorization).toBe('Bearer stored-access-token');
    expect(JSON.parse(calls[0]!.body)).toEqual(PAYLOAD);
  });

  it('submits anonymously when no token is stored', async () => {
    installFetch([{ status: 201, body: RECEIPT }]);
    const outcome = await submitSupportReport(ADMIN_URL, PAYLOAD);
    expect(outcome).toEqual({ ok: true, ...RECEIPT, anonymous: true });
    expect(calls[0]!.headers.Authorization).toBeUndefined();
    installFetch([{ status: 201, body: RECEIPT }]);
    expect(await submitSupportReport(ADMIN_URL, PAYLOAD, null)).toMatchObject({ ok: true, anonymous: true });
    expect(calls[0]!.headers.Authorization).toBeUndefined();
  });

  it('normalizes a trailing slash on the admin URL', async () => {
    installFetch([{ status: 201, body: RECEIPT }]);
    await submitSupportReport(`${ADMIN_URL}/`, PAYLOAD);
    expect(calls[0]!.url).toBe(`${ADMIN_URL}${SUPPORT_REPORT_PATH}`);
  });

  it('treats a 2xx without a valid receipt as a failure, never as success', async () => {
    installFetch([{ status: 201, body: { reportNumber: 'not-a-number', receivedAt: 'x' } }]);
    const outcome = await submitSupportReport(ADMIN_URL, PAYLOAD);
    expect(outcome.ok).toBe(false);
    expect(outcome).toMatchObject({ reason: 'unreachable', errorCode: 'SERVER_ERROR' });
  });
});

describe('submitSupportReport anonymous fallback', () => {
  it('retries once without the token after 401 and reports the report as anonymous', async () => {
    installFetch([
      { status: 401, body: { error: 'invalid_token', message: 'expired', requestId: 'req_11111111-1111-4111-8111-111111111111' } },
      { status: 201, body: RECEIPT },
    ]);
    const outcome = await submitSupportReport(ADMIN_URL, PAYLOAD, 'expired-token');
    expect(outcome).toEqual({ ok: true, ...RECEIPT, anonymous: true });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.headers.Authorization).toBe('Bearer expired-token');
    expect(calls[1]!.headers.Authorization).toBeUndefined();
    // The very same package goes out the second time.
    expect(calls[1]!.body).toBe(calls[0]!.body);
  });

  it('does not retry anonymously when the first attempt was already anonymous', async () => {
    installFetch([{ status: 403, body: { error: 'forbidden', message: 'no' } }]);
    const outcome = await submitSupportReport(ADMIN_URL, PAYLOAD);
    expect(outcome).toMatchObject({ ok: false, reason: 'rejected', errorCode: 'FORBIDDEN', status: 403, anonymous: true });
    expect(calls).toHaveLength(1);
  });

  it('does not retry anonymously for non-auth refusals', async () => {
    installFetch([{ status: 429, body: { error: 'rate_limited', message: 'slow down', details: { retryAfter: 42, window: 'minute' } } }]);
    await submitSupportReport(ADMIN_URL, PAYLOAD, 'stored-access-token');
    expect(calls).toHaveLength(1);
  });

  it('surfaces the anonymous retry failure when both attempts are refused', async () => {
    installFetch([
      { status: 401, body: { error: 'invalid_token', message: 'expired' } },
      { status: 503, body: { error: 'support_report_unavailable', message: 'later' } },
    ]);
    const outcome = await submitSupportReport(ADMIN_URL, PAYLOAD, 'expired-token');
    expect(outcome).toMatchObject({ ok: false, reason: 'unreachable', errorCode: 'support_report_unavailable', status: 503, anonymous: true });
  });
});

describe('submitSupportReport refusals (OBS-FB-04)', () => {
  it('maps rate limiting with the retry delay, the quota window and the request id', async () => {
    installFetch([{ status: 429, body: { error: 'rate_limited', message: 'slow down', requestId: 'req_22222222-2222-4222-8222-222222222222', details: { retryAfter: 90, window: 'day' } } }]);
    expect(await submitSupportReport(ADMIN_URL, PAYLOAD)).toEqual({
      ok: false,
      reason: 'rate_limited',
      errorCode: 'rate_limited',
      anonymous: true,
      status: 429,
      retryAfterSeconds: 90,
      rateLimitWindow: 'day',
      requestId: 'req_22222222-2222-4222-8222-222222222222',
    });
  });

  it('carries every quota window through and drops one the server does not define (fix1)', async () => {
    // The K6 contract (POL-294): `details.window` is minute | day | global.
    // The dialog's copy branches on it — the daily quotas are worded as
    // "tomorrow" instead of a count of seconds.
    for (const window of ['minute', 'day', 'global'] as const) {
      installFetch([{ status: 429, body: { error: 'rate_limited', message: 'slow down', details: { retryAfter: 86395, window } } }]);
      expect(await submitSupportReport(ADMIN_URL, PAYLOAD)).toMatchObject({ ok: false, reason: 'rate_limited', retryAfterSeconds: 86395, rateLimitWindow: window });
    }
    // An unknown window is not passed on as if it were one of the three.
    installFetch([{ status: 429, body: { error: 'rate_limited', message: 'slow down', details: { retryAfter: 30, window: 'fortnight' } } }]);
    const outcome = await submitSupportReport(ADMIN_URL, PAYLOAD);
    expect(outcome).toMatchObject({ ok: false, reason: 'rate_limited', retryAfterSeconds: 30 });
    expect(outcome.ok || 'rateLimitWindow' in outcome).toBe(false);
    // A 429 without a body (a proxy's own limiter): no window, no delay.
    installFetch([{ status: 429 }]);
    const bare = await submitSupportReport(ADMIN_URL, PAYLOAD);
    expect(bare).toMatchObject({ ok: false, reason: 'rate_limited', status: 429 });
    expect(bare.ok || 'rateLimitWindow' in bare || 'retryAfterSeconds' in bare).toBe(false);
  });

  it('sends the package with a manual redirect policy and does not follow a redirect (fix1)', async () => {
    // Same rule as the payment handoff: the public endpoint has no reason to
    // redirect, and following one could carry the Bearer to another origin.
    installFetch([{ status: 201, body: RECEIPT }]);
    await submitSupportReport(ADMIN_URL, PAYLOAD, 'stored-access-token');
    expect(calls[0]!.redirect).toBe('manual');

    installFetch([{ status: 302, body: '', headers: { Location: 'https://elsewhere.test/collect' } }]);
    const outcome = await submitSupportReport(ADMIN_URL, PAYLOAD, 'stored-access-token');
    expect(outcome).toMatchObject({ ok: false, reason: 'unreachable', anonymous: false });
    // Exactly the one request: the redirect target was never contacted.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${ADMIN_URL}${SUPPORT_REPORT_PATH}`);
  });

  it('maps the server size ceiling', async () => {
    installFetch([{ status: 413, body: { error: 'payload_too_large', message: 'too big' } }]);
    expect(await submitSupportReport(ADMIN_URL, PAYLOAD)).toMatchObject({ ok: false, reason: 'too_large', errorCode: 'payload_too_large', status: 413 });
  });

  it('maps validation and media-type refusals as rejected', async () => {
    // `AdminClient` normalizes the server's lowercase `validation_error` to
    // its own `VALIDATION_ERROR` spelling; the status still tells them apart.
    installFetch([{ status: 400, body: { error: 'validation_error', message: 'bad', details: { fields: ['message'] } } }]);
    expect(await submitSupportReport(ADMIN_URL, PAYLOAD)).toMatchObject({ ok: false, reason: 'rejected', errorCode: 'VALIDATION_ERROR', status: 400 });
    installFetch([{ status: 415, body: { error: 'unsupported_media_type', message: 'no' } }]);
    expect(await submitSupportReport(ADMIN_URL, PAYLOAD)).toMatchObject({ ok: false, reason: 'rejected', errorCode: 'unsupported_media_type', status: 415 });
  });

  it('maps server-side outages and configuration errors as unreachable', async () => {
    installFetch([{ status: 503, body: { error: 'support_report_unavailable', message: 'later' } }]);
    expect(await submitSupportReport(ADMIN_URL, PAYLOAD)).toMatchObject({ ok: false, reason: 'unreachable', errorCode: 'support_report_unavailable', status: 503 });
    installFetch([{ status: 503, body: { error: 'support_report_configuration_error', message: 'later' } }]);
    expect(await submitSupportReport(ADMIN_URL, PAYLOAD)).toMatchObject({ ok: false, reason: 'unreachable', errorCode: 'support_report_configuration_error' });
    installFetch([{ status: 500, body: { error: 'boom' } }]);
    expect(await submitSupportReport(ADMIN_URL, PAYLOAD)).toMatchObject({ ok: false, reason: 'unreachable', errorCode: 'SERVER_ERROR', status: 500 });
  });

  it('never throws on network failure or timeout', async () => {
    installFetch(['network-error']);
    expect(await submitSupportReport(ADMIN_URL, PAYLOAD)).toMatchObject({ ok: false, reason: 'unreachable', errorCode: 'NETWORK_ERROR' });
    installFetch(['hang']);
    expect(await submitSupportReport(ADMIN_URL, PAYLOAD, null, { requestTimeoutMs: 20 })).toMatchObject({ ok: false, reason: 'unreachable', errorCode: 'TIMEOUT' });
  });

  it('refuses locally when no admin URL is configured, without a request', async () => {
    const outcome = await submitSupportReport('', PAYLOAD);
    expect(outcome).toEqual({ ok: false, reason: 'not_configured', errorCode: LOCAL_SUPPORT_REPORT_ERROR_CODES.notConfigured, anonymous: true });
    expect(await submitSupportReport(undefined, PAYLOAD)).toMatchObject({ ok: false, reason: 'not_configured' });
    expect(await submitSupportReport('   ', PAYLOAD)).toMatchObject({ ok: false, reason: 'not_configured' });
    expect(calls).toHaveLength(0);
  });
});

describe('submitSupportReport diagnostics', () => {
  it('lets the admin request observer see a refused submission', async () => {
    const observed: AdminRequestFailureObservation[] = [];
    setAdminRequestObserver(observation => observed.push(observation));
    installFetch([{ status: 429, body: { error: 'rate_limited', message: 'slow down' } }]);
    await submitSupportReport(ADMIN_URL, PAYLOAD);
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ method: 'POST', pathTemplate: SUPPORT_REPORT_PATH, errorCode: 'rate_limited', status: 429 });
    expect(observed[0]!.traceId).toMatch(ADMIN_TRACE_ID_PATTERN);
  });

  it('records both attempts of an anonymous fallback as separate failures when both fail', async () => {
    const observed: AdminRequestFailureObservation[] = [];
    setAdminRequestObserver(observation => observed.push(observation));
    installFetch([
      { status: 401, body: { error: 'invalid_token', message: 'expired' } },
      { status: 429, body: { error: 'rate_limited', message: 'slow down' } },
    ]);
    await submitSupportReport(ADMIN_URL, PAYLOAD, 'expired-token');
    expect(observed.map(entry => entry.status)).toEqual([401, 429]);
  });
});
