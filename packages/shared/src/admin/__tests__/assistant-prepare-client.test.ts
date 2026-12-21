import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdminClient } from '../client.ts';
import { AdminError } from '../types.ts';

// POO-409 W1 (POO-194 route A): the assistant prepare/capability boundary.
// The capability probe is interface discovery (never an authorization grant)
// and must not touch the token/refresh state; the prepare call posts the
// strict combined contract and only echoes validated original identity.
let originalFetch: typeof globalThis.fetch;
let fetchCalls: { url: string; init: RequestInit }[] = [];
let configDirSandbox: string;
let previousConfigDir: string | undefined;

const RUN_ID = '00000000-0000-4000-8000-00000000000a';
const REQUEST_ID = '11111111-1111-4111-8111-11111111111b';
const admission = {
  productSpaceId: '22222222-2222-4222-8222-22222222222c',
  requestId: REQUEST_ID,
  model: 'deepseek-chat',
  hostRequestId: `host-${'33333333'}-${'3333'}-4${'333'}-8${'333'}-${'3'.repeat(12)}`,
  transportBaseUrl: 'https://provider.example/v1',
  credentialFingerprint: 'b'.repeat(64),
};

function mockJsonFetch(responseBody: unknown, status = 200) {
  fetchCalls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    fetchCalls.push({ url, init: init ?? {} });
    return new Response(JSON.stringify(responseBody), { status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof globalThis.fetch;
}

async function captureAdminError(promise: Promise<unknown>): Promise<AdminError> {
  try { await promise } catch (error) {
    expect(error).toBeInstanceOf(AdminError);
    return error as AdminError;
  }
  throw new Error('expected the admin request to reject');
}

beforeEach(() => {
  previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
  configDirSandbox = mkdtempSync(join(tmpdir(), 'polo-assistant-prepare-client-'));
  process.env.POLO_AI_CONFIG_DIR = configDirSandbox;
  originalFetch = globalThis.fetch;
  fetchCalls = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
  rmSync(configDirSandbox, { recursive: true, force: true });
});

describe('assistant billing capabilities', () => {
  // POO-409 review H2: the RECORDED real Admin /api/auth/config payload
  // (POO-408 dev track). The real server advertises preparation and
  // settlement and NEVER assistantRecoveryVersion — so the deferred
  // `admitted/` journal protocol stays dormant and the client keeps the
  // legacy journal timing against every deployment that exists today.
  const RECORDED_ADMIN_CONFIG = { phoneAuthEnabled: false, assistantPreparationVersion: 1, assistantSettlementVersion: 1, selfRegistrationEnabled: true, browserLoginEnabled: true };

  it('the recorded real Admin config resolves preparation+settlement with recovery dormant', async () => {
    mockJsonFetch(RECORDED_ADMIN_CONFIG);
    const client = new AdminClient('https://admin.example.com');
    expect(await client.getAssistantBillingCapabilities()).toEqual({ preparation: true, recovery: false, settlement: true });
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/auth/config');
    expect(fetchCalls[0]!.init.method).toBe('GET');
    // Interface discovery is public: it must never send credentials, so a
    // stale token can never trip the 401 refresh boundary on a probe.
    const headers = fetchCalls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });

  it('the recovery capability activates only if a future Admin actually advertises the flag', async () => {
    // This payload is NOT what any current server sends: POO-408's three
    // admin worktrees never declare assistantRecoveryVersion. The deferred
    // journal stays dormant until an Admin genuinely owns the offline
    // recovery of an unknown prepare outcome and starts advertising it here.
    mockJsonFetch({ ...RECORDED_ADMIN_CONFIG, assistantRecoveryVersion: 1 });
    const client = new AdminClient('https://admin.example.com');
    expect(await client.getAssistantBillingCapabilities()).toEqual({ preparation: true, recovery: true, settlement: true });
  });

  it('reads a validated old config as the legacy two-step (all flags absent)', async () => {
    mockJsonFetch({ phoneAuthEnabled: true, browserLoginEnabled: false });
    const client = new AdminClient('https://admin.example.com');
    expect(await client.getAssistantBillingCapabilities()).toEqual({ preparation: false, recovery: false, settlement: false });
  });

  it('does not treat a zero or non-numeric version as an advertised contract', async () => {
    mockJsonFetch({ assistantPreparationVersion: 0, assistantSettlementVersion: '1' });
    const client = new AdminClient('https://admin.example.com');
    expect(await client.getAssistantBillingCapabilities()).toEqual({ preparation: false, recovery: false, settlement: false });
  });

  // POO-409 review N1: only the EXACT supported version speaks this client's
  // contract — a future version must resolve to false, never be called with
  // v1 request bodies.
  it('treats only the exact supported version as advertised (a future 2 resolves to false)', async () => {
    mockJsonFetch({ assistantPreparationVersion: 2, assistantSettlementVersion: 2 });
    const client = new AdminClient('https://admin.example.com');
    expect(await client.getAssistantBillingCapabilities()).toEqual({ preparation: false, recovery: false, settlement: false });
    mockJsonFetch({ assistantPreparationVersion: 1.5 });
    const client2 = new AdminClient('https://admin.example.com');
    expect(await client2.getAssistantBillingCapabilities()).toEqual({ preparation: false, recovery: false, settlement: false });
  });
});

describe('prepareAssistantRequest', () => {
  it('posts the strict combined contract and echoes validated identity', async () => {
    mockJsonFetch({ request: { requestId: REQUEST_ID, state: 'admitted', providerCorrelation: { nonce: 'a'.repeat(32), header: 'X-Polo-Request-Id' } }, idempotent: false, runId: RUN_ID }, 201);
    const client = new AdminClient('https://admin.example.com');
    const result = await client.prepareAssistantRequest('access-token', { runId: RUN_ID, admission });
    expect(result).toEqual({ request: { requestId: REQUEST_ID, state: 'admitted', providerCorrelation: { nonce: 'a'.repeat(32), header: 'X-Polo-Request-Id' } }, idempotent: false, runId: RUN_ID });
    expect(fetchCalls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(fetchCalls[0]!.init.body))).toEqual({ runId: RUN_ID, admission });
    const headers = fetchCalls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer access-token');
  });

  it('rejects a response that names another run or request', async () => {
    mockJsonFetch({ request: { requestId: REQUEST_ID, state: 'admitted', providerCorrelation: { nonce: 'a'.repeat(32), header: 'X-Polo-Request-Id' } }, idempotent: false, runId: 'ffffffff-ffff-4fff-8fff-fffffffffff0' }, 201);
    const client = new AdminClient('https://admin.example.com');
    const error = await captureAdminError(client.prepareAssistantRequest('access-token', { runId: RUN_ID, admission }));
    expect(error.errorCode).toBe('SERVER_ERROR');
  });

  it('carries the validated start_rejected refusal receipt on the error', async () => {
    mockJsonFetch({
      error: 'insufficient_credit',
      message: 'No credit',
      details: { assistantPreparation: { runId: RUN_ID, requestId: REQUEST_ID, phase: 'start_rejected' } },
    }, 402);
    const client = new AdminClient('https://admin.example.com');
    const error = await captureAdminError(client.prepareAssistantRequest('access-token', { runId: RUN_ID, admission }));
    expect(error.errorCode).toBe('insufficient_credit');
    expect(error.status).toBe(402);
    expect(error.details?.assistantPreparation).toEqual({ runId: RUN_ID, requestId: REQUEST_ID, phase: 'start_rejected' });
  });

  it('drops an off-shape refusal receipt instead of trusting it', async () => {
    mockJsonFetch({
      error: 'insufficient_credit',
      message: 'No credit',
      details: { assistantPreparation: { runId: RUN_ID, requestId: 'not-a-uuid', phase: 'start_rejected' } },
    }, 402);
    const client = new AdminClient('https://admin.example.com');
    const error = await captureAdminError(client.prepareAssistantRequest('access-token', { runId: RUN_ID, admission }));
    expect(error.details?.assistantPreparation).toBeUndefined();
  });

  it('keeps the legacy start call working unchanged', async () => {
    mockJsonFetch({ run: { runId: RUN_ID, status: 'running' }, idempotent: false });
    const client = new AdminClient('https://admin.example.com');
    expect(await client.startAssistantRun('access-token', { runId: RUN_ID, productSpaceId: admission.productSpaceId, subjectKind: 'polo_assistant' })).toEqual({ run: { runId: RUN_ID, status: 'running' } });
  });
});

// POO-409 W7 (POO-194 route A): the single-round-trip settlement. One POST
// carries the usage and the terminal decision; a refused closure after the
// usage was banked still hands back the settled acknowledgement, so the fact
// is never lost and never re-sent blindly.
describe('settleAssistantRequest', () => {
  const usage = { ...admission, runId: RUN_ID, inputTokens: 10, outputTokens: 2, outputDisposition: 'usable' as const, provenance: 'provider_final' as const };
  const settlementAnswer = {
    receipt: { requestId: REQUEST_ID },
    recorded: true,
    idempotent: false,
    settlement: 'confirmed',
    request: { requestId: REQUEST_ID },
    run: { runId: RUN_ID, status: 'completed' },
  };

  it('posts the settlement contract to the run-scoped route and maps the flat answer', async () => {
    mockJsonFetch(settlementAnswer, 200);
    const client = new AdminClient('https://admin.example.com');
    const result = await client.settleAssistantRequest('access-token', { usage, status: 'completed' });
    expect(result).toEqual({ runId: RUN_ID, requestId: REQUEST_ID, recorded: true, settlement: 'confirmed', run: { runId: RUN_ID, status: 'completed' } });
    expect(fetchCalls[0]!.init.method).toBe('POST');
    expect(fetchCalls[0]!.url).toBe(`https://admin.example.com/api/billing/assistant-requests/${RUN_ID}/settlement`);
    expect(JSON.parse(String(fetchCalls[0]!.init.body))).toEqual({ usage, status: 'completed' });
    const headers = fetchCalls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer access-token');
  });

  it('omits a withheld terminal decision from the body', async () => {
    mockJsonFetch({ ...settlementAnswer, run: undefined }, 200);
    const client = new AdminClient('https://admin.example.com');
    await client.settleAssistantRequest('access-token', { usage });
    expect(JSON.parse(String(fetchCalls[0]!.init.body))).toEqual({ usage });
  });

  it('banks a validated settled acknowledgement instead of failing a refused closure', async () => {
    let calls = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init: init ?? {} });
      calls += 1;
      return new Response(JSON.stringify({
        error: 'run_finalized',
        message: 'This run is already finalized',
        details: { assistantSettlement: { receipt: { requestId: REQUEST_ID }, recorded: true, idempotent: false, settlement: 'confirmed', request: { requestId: REQUEST_ID } } },
      }), { status: 409, headers: { 'Content-Type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = new AdminClient('https://admin.example.com');
    const result = await client.settleAssistantRequest('access-token', { usage, status: 'completed' });
    // The report succeeded and replays idempotently: the acknowledgement IS
    // the answer, and the request was never replayed to discover it.
    expect(result).toEqual({ runId: RUN_ID, requestId: REQUEST_ID, recorded: true, settlement: 'confirmed' });
    expect(calls).toBe(1);
  });

  it('keeps failing when the refusal annex is missing or off-contract', async () => {
    for (const details of [undefined, { assistantSettlement: { recorded: true } }]) {
      mockJsonFetch({ error: 'run_finalized', message: 'This run is already finalized', ...(details ? { details } : {}) }, 409);
      const client = new AdminClient('https://admin.example.com');
      const error = await captureAdminError(client.settleAssistantRequest('access-token', { usage, status: 'completed' }));
      expect(error.errorCode).toBe('run_finalized');
      expect(error.details?.assistantSettlement).toBeUndefined();
    }
  });

  it('propagates an unrelated settlement failure unchanged', async () => {
    mockJsonFetch({ error: 'idempotency_conflict', message: 'Original usage observation is immutable' }, 409);
    const client = new AdminClient('https://admin.example.com');
    const error = await captureAdminError(client.settleAssistantRequest('access-token', { usage, status: 'completed' }));
    expect(error.errorCode).toBe('idempotency_conflict');
  });
});
