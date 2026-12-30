import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ADMIN_CLIENT_IDENTITY_HEADER_NAME,
  ADMIN_TRACE_ID_HEADER_NAME,
  ADMIN_TRACE_ID_PATTERN,
  AdminClient,
  classifyAdminClientIdentity,
  getSafeAdminErrorMessage,
  setAdminClientIdentity,
  setAdminRequestObserver,
  type AdminRequestFailureObservation,
} from '../client.ts';
import {
  ADMIN_DEVICE_ID_HEADER_NAME,
  ADMIN_DEVICE_NAME_HEADER_NAME,
  resetDeviceIdentityForTests,
} from '../../device-identity.ts';
import { AdminValidateResponseSchema } from '../schemas.ts';
import { AVATAR_IMAGE_MAX_BYTES } from '../me-profile.ts';
import { AdminError, LOCAL_ADMIN_ERROR_CODES } from '../types.ts';
import { CredentialStorageError, type CredentialStorageErrorCode } from '../../credentials/index.ts';
import { parseProductSpaceCatalogResponseForProductSpace } from '../../product-spaces/index.ts';

let originalFetch: typeof globalThis.fetch;
let fetchCalls: { url: string; init: RequestInit }[] = [];

/** POO-224: every request carries a fresh `req_` + lowercase UUID v4 trace id. */
const TRACE_ID_MATCHER = expect.stringMatching(ADMIN_TRACE_ID_PATTERN);
/** POO-314: the auth-boundary requests carry the stable random device identity. */
const DEVICE_ID_MATCHER = expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
// POO-314 review F4: an empty string is never a device name (the CJK fallback
// mints `Desktop` at minimum), so assert non-empty instead of `expect.any`.
const DEVICE_NAME_MATCHER = expect.stringMatching(/.+/);

function mockJsonFetch(responseBody: unknown, status = 200) {
  fetchCalls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    fetchCalls.push({ url, init: init ?? {} });
    return new Response(JSON.stringify(responseBody), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
}

/** POO-401: a valid DesktopLoginInitResponse body for the init tests. */
const DESKTOP_LOGIN_FLOW = {
  flowId: 'a'.repeat(43),
  pollToken: 'b'.repeat(43),
  authorizeUrl: 'https://admin.example.com/desktop-login?flow=' + 'a'.repeat(43),
  pollIntervalMs: 1000,
  expiresAt: '2026-12-16T12:00:00.000Z',
};

/** Await a request that must reject and hand back the typed AdminError. */
async function captureAdminError(promise: Promise<unknown>): Promise<AdminError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AdminError);
    return error as AdminError;
  }
  throw new Error('expected the admin request to reject');
}

// POO-314 review F4: this suite drives the real client through login/refresh/
// validate, which mint and persist the device identity. Sandbox
// POLO_AI_CONFIG_DIR at a per-test mkdtemp dir (same pattern as
// device-identity.test.ts) so the suite never writes device-identity.json
// into the real ~/.polo-ai.
let configDirSandbox: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
  configDirSandbox = mkdtempSync(join(tmpdir(), 'polo-admin-client-test-'));
  process.env.POLO_AI_CONFIG_DIR = configDirSandbox;
  resetDeviceIdentityForTests();
});

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
  resetDeviceIdentityForTests();
  rmSync(configDirSandbox, { recursive: true, force: true });
});

describe('AdminClient', () => {
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchCalls = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('sends login request as JSON', async () => {
    const response = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresIn: 3600,
      user: {
        id: 'user-1',
        username: 'admin',
        displayName: 'Admin',
        role: 'admin',
        groupIds: ['group-1'],
      },
    };
    mockJsonFetch(response);

    const client = new AdminClient('https://admin.example.com/');
    const result = await client.login('admin', 'secret');

    // POO-487: the fixture is a pre-avatar server payload — the schema reads
    // the missing field as null instead of failing the login.
    expect(result).toEqual({
      ...response,
      user: { ...response.user, avatarUrl: null },
    });
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/auth/login');
    expect(fetchCalls[0]!.init.method).toBe('POST');
    // x-client is the provider login boundary (POO-77 API-AUTH-01a): the
    // desktop declares its consumption-grade client so business accounts
    // are not defaulted into the staff-only admin-console boundary.
    // POO-314: login also declares the stable random device identity.
    expect(fetchCalls[0]!.init.headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'x-client': 'polo-webui',
      [ADMIN_DEVICE_ID_HEADER_NAME]: DEVICE_ID_MATCHER,
      [ADMIN_DEVICE_NAME_HEADER_NAME]: DEVICE_NAME_MATCHER,
      [ADMIN_TRACE_ID_HEADER_NAME]: TRACE_ID_MATCHER,
    });
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({
      identifier: 'admin',
      password: 'secret',
    }));
  });

  it('returns only the supported auth config fields', async () => {
    mockJsonFetch({
      phoneAuthEnabled: true,
      // POO-338: the browser-login flag rides the same public config body.
      browserLoginEnabled: true,
      selfRegistrationEnabled: true,
      internalProvider: 'must-not-leak',
    });

    const client = new AdminClient('https://admin.example.com');
    const result = await client.getAuthConfig();

    expect(result).toEqual({ phoneAuthEnabled: true, browserLoginEnabled: true });
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/auth/config');
    expect(fetchCalls[0]!.init.method).toBe('GET');
  });

  // POO-338: a backend that predates the browser-login flag reads as "off" —
  // the login screen keeps its existing forms untouched.
  it('defaults the browser-login flag to false when absent', async () => {
    mockJsonFetch({ phoneAuthEnabled: false });

    const client = new AdminClient('https://admin.example.com');
    const result = await client.getAuthConfig();

    expect(result).toEqual({ phoneAuthEnabled: false, browserLoginEnabled: false });
  });

  // POO-401: the optional UI language rides the init body so the browser page
  // matches the app; absent language keeps the historical empty body.
  it('forwards the UI language on the desktop-login init body', async () => {
    mockJsonFetch(DESKTOP_LOGIN_FLOW);

    const client = new AdminClient('https://admin.example.com');
    await client.initDesktopLogin({ lang: 'zh' });

    expect(fetchCalls).toHaveLength(1);
    expect(JSON.parse(String(fetchCalls[0]!.init.body))).toEqual({ lang: 'zh' });
  });

  it('keeps the desktop-login init body empty when no language is given', async () => {
    mockJsonFetch(DESKTOP_LOGIN_FLOW);

    const client = new AdminClient('https://admin.example.com');
    await client.initDesktopLogin();

    expect(fetchCalls).toHaveLength(1);
    expect(JSON.parse(String(fetchCalls[0]!.init.body))).toEqual({});
  });

  it('retries the desktop-login init once with an empty body when an old server rejects the language field', async () => {
    fetchCalls = [];
    const responses: Response[] = [
      new Response(JSON.stringify({ message: 'Validation failed' }), { status: 400 }),
      new Response(JSON.stringify(DESKTOP_LOGIN_FLOW), { status: 200 }),
    ];
    let call = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init: init ?? {} });
      return responses[call++]!;
    }) as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com');
    const result = await client.initDesktopLogin({ lang: 'en' });

    expect(result.flowId).toBe(DESKTOP_LOGIN_FLOW.flowId);
    expect(fetchCalls).toHaveLength(2);
    expect(JSON.parse(String(fetchCalls[0]!.init.body))).toEqual({ lang: 'en' });
    expect(JSON.parse(String(fetchCalls[1]!.init.body))).toEqual({});
  });

  it('surfaces desktop-login rate limiting and disable answers without retrying', async () => {
    for (const status of [429, 403]) {
      fetchCalls = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        fetchCalls.push({ url, init: init ?? {} });
        return new Response(
          JSON.stringify({ error: status === 429 ? 'rate_limited' : 'browser_login_disabled' }),
          { status },
        );
      }) as typeof globalThis.fetch;

      const client = new AdminClient('https://admin.example.com');
      const error = await captureAdminError(client.initDesktopLogin({ lang: 'en' }));

      expect(error.status).toBe(status);
      expect(fetchCalls).toHaveLength(1);
    }
  });

  it('discovers the public browser redirect challenge contract', async () => {
    mockJsonFetch({
      type: 'browser_redirect',
      issuerUrl: 'https://challenge.example.com/phone-auth',
      verifierUrl: 'https://secret.example.com/must-not-leak',
    });

    const client = new AdminClient('https://admin.example.com');
    const result = await client.getPhoneAuthChallengeConfig();

    expect(result).toEqual({
      type: 'browser_redirect',
      issuerUrl: 'https://challenge.example.com/phone-auth',
    });
    expect(fetchCalls[0]!.url).toBe(
      'https://admin.example.com/api/auth/phone/challenge/config',
    );
    expect(fetchCalls[0]!.init.method).toBe('GET');
  });

  it('fails closed when the challenge discovery payload is invalid', async () => {
    mockJsonFetch({
      type: 'unknown',
      issuerUrl: 'https://challenge.example.com/phone-auth',
    });

    const client = new AdminClient('https://admin.example.com');

    await expect(client.getPhoneAuthChallengeConfig()).rejects.toMatchObject({
      errorCode: 'phone_auth_configuration_error',
    });
  });

  it('sends phone code input and returns stable timing fields', async () => {
    mockJsonFetch({
      accepted: true,
      expiresIn: 300,
      resendAfter: 60,
      providerRequestId: 'must-not-leak',
    });

    const client = new AdminClient('https://admin.example.com');
    const result = await client.sendPhoneAuthCode({
      phone: '13800138000',
      challengeToken: 'verified-challenge',
    });

    expect(result).toEqual({ accepted: true, expiresIn: 300, resendAfter: 60 });
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({
      phone: '13800138000',
      challengeToken: 'verified-challenge',
    }));
  });

  it('verifies a phone code without returning server-only fields', async () => {
    const response = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresIn: 3600,
      user: {
        id: 'user-1',
        username: 'phone_user',
        displayName: null,
        role: 'user',
        groupIds: [],
        phone: '13800138000',
        internalSecret: 'must-not-leak',
        profile: {
          internalSecret: 'nested-must-not-leak',
        },
      },
      isNewUser: true,
      internalGrant: 'must-not-leak',
    };
    mockJsonFetch(response);

    const client = new AdminClient('https://admin.example.com');
    const result = await client.verifyPhoneAuthCode({
      phone: '13800138000',
      code: '123456',
    });

    expect(result).toEqual({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresIn: 3600,
      user: {
        id: 'user-1',
        username: 'phone_user',
        displayName: null,
        avatarUrl: null,
        role: 'user',
        groupIds: [],
      },
      isNewUser: true,
    });
    expect(JSON.stringify(result)).not.toContain('13800138000');
    expect(JSON.stringify(result)).not.toContain('internalSecret');
  });

  it('rejects malformed Admin users at the response boundary', async () => {
    mockJsonFetch({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresIn: 3600,
      user: {
        id: 'user-1',
        username: 'phone_user',
        displayName: null,
        role: 'user',
        groupIds: 'not-an-array',
      },
      isNewUser: false,
    });

    const client = new AdminClient('https://admin.example.com');

    await expect(client.verifyPhoneAuthCode({
      phone: '13800138000',
      code: '123456',
    })).rejects.toMatchObject({
      errorCode: 'SERVER_ERROR',
      message: 'Admin response is invalid',
    });
  });

  it('rejects malformed phone auth success fields before returning credentials', async () => {
    const user = {
      id: 'user-1',
      username: 'phone_user',
      displayName: null,
      role: 'user',
      groupIds: [],
    };
    const invalidResponses = [
      {
        accessToken: { token: 'object-token' },
        refreshToken: 'refresh-token',
        expiresIn: 3600,
        user,
        isNewUser: false,
      },
      {
        accessToken: 'access-token',
        refreshToken: null,
        expiresIn: 3600,
        user,
        isNewUser: false,
      },
      {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresIn: -1,
        user,
        isNewUser: false,
      },
      {
        accessToken: 'x'.repeat(16_385),
        refreshToken: 'refresh-token',
        expiresIn: 3600,
        user,
        isNewUser: false,
      },
      {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresIn: 3600,
        user,
        isNewUser: 'true',
      },
    ];

    for (const response of invalidResponses) {
      mockJsonFetch(response);
      const client = new AdminClient('https://admin.example.com');

      await expect(client.verifyPhoneAuthCode({
        phone: '13800138000',
        code: '123456',
      })).rejects.toMatchObject({
        errorCode: 'SERVER_ERROR',
        message: 'Admin response is invalid',
      });
    }
  });

  it('rejects malformed send-code timing fields', async () => {
    for (const response of [
      { accepted: true, expiresIn: '300', resendAfter: 60 },
      { accepted: true, expiresIn: 300, resendAfter: -1 },
      { accepted: 'true', expiresIn: 300, resendAfter: 60 },
    ]) {
      mockJsonFetch(response);
      const client = new AdminClient('https://admin.example.com');

      await expect(client.sendPhoneAuthCode({
        phone: '13800138000',
        challengeToken: 'verified-challenge',
      })).rejects.toMatchObject({
        errorCode: 'SERVER_ERROR',
        message: 'Admin response is invalid',
      });
    }
  });

  it('sets a password with bearer auth', async () => {
    mockJsonFetch({ success: true, authorizationChanged: true });

    const client = new AdminClient('https://admin.example.com');
    const result = await client.setPassword('access-token', { password: 'password-123' });

    expect(result).toEqual({ success: true });
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/auth/password');
    expect(fetchCalls[0]!.init.headers).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer access-token',
      'Content-Type': 'application/json',
      [ADMIN_TRACE_ID_HEADER_NAME]: TRACE_ID_MATCHER,
    });
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({ password: 'password-123' }));
  });

  it('keeps only retryAfter from stable phone auth errors', async () => {
    mockJsonFetch({
      error: 'sms_rate_limited',
      message: 'sms_rate_limited',
      details: { retryAfter: 31.2 },
      providerSecret: 'must-not-leak',
    }, 429);

    const client = new AdminClient('https://admin.example.com');

    await expect(client.sendPhoneAuthCode({
      phone: '13800138000',
      challengeToken: 'verified-challenge',
    })).rejects.toMatchObject({
      errorCode: 'sms_rate_limited',
      status: 429,
      details: { retryAfter: 32 },
    });
  });

  it('uses a safe message for provider and server failures', async () => {
    mockJsonFetch({
      error: 'sms_send_failed',
      message: 'provider secret and stack',
    }, 502);

    const client = new AdminClient('https://admin.example.com');

    await expect(client.sendPhoneAuthCode({
      phone: '13800138000',
      challengeToken: 'verified-challenge',
    })).rejects.toMatchObject({
      errorCode: 'sms_send_failed',
      message: 'Admin service is temporarily unavailable',
    });
  });

  it('sends refresh request as JSON', async () => {
    const response = {
      accessToken: 'new-access-token',
      refreshToken: 'new-refresh-token',
      expiresIn: 3600,
    };
    mockJsonFetch(response);

    const client = new AdminClient('https://admin.example.com');
    const result = await client.refresh('old-refresh-token');

    expect(result).toEqual(response);
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/auth/refresh');
    expect(fetchCalls[0]!.init.method).toBe('POST');
    // POO-314: the refresh boundary declares the device identity too.
    expect(fetchCalls[0]!.init.headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      [ADMIN_DEVICE_ID_HEADER_NAME]: DEVICE_ID_MATCHER,
      [ADMIN_DEVICE_NAME_HEADER_NAME]: DEVICE_NAME_MATCHER,
      [ADMIN_TRACE_ID_HEADER_NAME]: TRACE_ID_MATCHER,
    });
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({
      refreshToken: 'old-refresh-token',
    }));
  });

  it('applies strict session response validation to login and refresh', async () => {
    mockJsonFetch({
      accessToken: ' ',
      refreshToken: 'refresh-token',
      expiresIn: 3600,
      user: {
        id: 'user-1',
        username: 'admin',
        displayName: 'Admin',
        role: 'admin',
        groupIds: [],
      },
    });
    const loginClient = new AdminClient('https://admin.example.com');
    await expect(loginClient.login('admin', 'secret')).rejects.toMatchObject({
      errorCode: 'SERVER_ERROR',
    });

    mockJsonFetch({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresIn: 31_536_001,
    });
    const refreshClient = new AdminClient('https://admin.example.com');
    await expect(refreshClient.refresh('old-refresh-token')).rejects.toMatchObject({
      errorCode: 'SERVER_ERROR',
    });
  });

  it('R8 HTTP200 valid=true/null configVersion is an online valid session', async () => {
    const payload = { valid: true, configVersion: null, user: { id: 'user-1', username: 'admin', displayName: null, role: 'admin', groupIds: [] } }
    mockJsonFetch(payload)
    // POO-487: a pre-avatar server payload parses with avatarUrl read as null.
    expect(await new AdminClient('https://admin.example.com').validate('r8-owned-token')).toEqual({ ...payload, user: { ...payload.user, avatarUrl: null } })
  })

  it('sends validate request with bearer access token', async () => {
    const response = {
      valid: true,
      configVersion: 'config-v1',
      user: {
        id: 'user-1',
        username: 'admin',
        displayName: 'Admin',
        avatarUrl: null,
        role: 'admin',
        groupIds: [],
      },
    };
    mockJsonFetch(response);

    const client = new AdminClient('https://admin.example.com');
    const result = await client.validate('access-token');

    expect(result).toEqual(response);
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/auth/validate');
    expect(fetchCalls[0]!.init.method).toBe('POST');
    // POO-314: the validate boundary declares the device identity too.
    expect(fetchCalls[0]!.init.headers).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer access-token',
      [ADMIN_DEVICE_ID_HEADER_NAME]: DEVICE_ID_MATCHER,
      [ADMIN_DEVICE_NAME_HEADER_NAME]: DEVICE_NAME_MATCHER,
      [ADMIN_TRACE_ID_HEADER_NAME]: TRACE_ID_MATCHER,
    });
    expect(fetchCalls[0]!.init.body).toBeUndefined();
  });

  it('carries the device identity on the phone verify boundary but not on business requests', async () => {
    // POO-314: exactly four requests declare the device identity — login,
    // verifyPhoneAuthCode, refresh and validate. Business requests stay
    // header-unchanged.
    mockJsonFetch({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresIn: 3600,
      isNewUser: false,
      user: {
        id: 'user-1',
        username: 'admin',
        displayName: 'Admin',
        role: 'admin',
        groupIds: [],
      },
    });
    await new AdminClient('https://admin.example.com').verifyPhoneAuthCode({
      phone: '13800138000',
      code: '000000',
    });
    expect(fetchCalls[0]!.init.headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      [ADMIN_DEVICE_ID_HEADER_NAME]: DEVICE_ID_MATCHER,
      [ADMIN_DEVICE_NAME_HEADER_NAME]: DEVICE_NAME_MATCHER,
      [ADMIN_TRACE_ID_HEADER_NAME]: TRACE_ID_MATCHER,
    });

    mockJsonFetch({ phoneAuthEnabled: true });
    await new AdminClient('https://admin.example.com').getAuthConfig();
    expect(fetchCalls[0]!.init.headers).toEqual({
      Accept: 'application/json',
      [ADMIN_TRACE_ID_HEADER_NAME]: TRACE_ID_MATCHER,
    });
  });

  it('strictly validates both validate response variants', async () => {
    mockJsonFetch({ valid: false, internalReason: 'must-not-leak' });
    const invalidSessionClient = new AdminClient('https://admin.example.com');
    expect(await invalidSessionClient.validate('access-token')).toEqual({
      valid: false,
    });

    mockJsonFetch({
      valid: true,
      configVersion: 42,
      user: {
        id: 'user-1',
        username: 'admin',
        displayName: 'Admin',
        role: 'admin',
        groupIds: [],
      },
    });
    const malformedClient = new AdminClient('https://admin.example.com');
    await expect(malformedClient.validate('access-token')).rejects.toMatchObject({
      errorCode: 'SERVER_ERROR',
    });
  });

  it('parses the real validate schema with the optional negative-verdict code', () => {
    // POO-314 review: the negative branch carries the server's machine code —
    // pinned against the REAL schema (no `as unknown as` cast), so the wire
    // shape the server handler branches on cannot drift.
    expect(AdminValidateResponseSchema.safeParse({ valid: false, code: 'token_expired' })).toEqual({
      success: true,
      data: { valid: false, code: 'token_expired' },
    });
    // A bare `{valid:false}` still parses (undiagnosed verdict, no deletion).
    expect(AdminValidateResponseSchema.safeParse({ valid: false })).toEqual({
      success: true,
      data: { valid: false },
    });
    // Unknown fields never survive into the verdict the handler reads.
    expect(AdminValidateResponseSchema.safeParse({ valid: false, code: 'forbidden', internalReason: 'must-not-leak' })).toEqual({
      success: true,
      data: { valid: false, code: 'forbidden' },
    });
    // An empty/whitespace code is not a machine code: parsing fails.
    expect(AdminValidateResponseSchema.safeParse({ valid: false, code: '   ' }).success).toBe(false);
  });

  it('logs out with the current access token and no refresh-token body', async () => {
    mockJsonFetch({ success: true });

    const client = new AdminClient('https://admin.example.com');
    await client.logout('access-token');

    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/auth/logout');
    expect(fetchCalls[0]!.init.method).toBe('POST');
    expect(fetchCalls[0]!.init.headers).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer access-token',
      [ADMIN_TRACE_ID_HEADER_NAME]: TRACE_ID_MATCHER,
    });
    expect(fetchCalls[0]!.init.body).toBeUndefined();
  });

  // POO-326 U5 (rule 14) + acceptance fix (2026-12-11 staging walkthrough):
  // the embedded console logout — the `x-logout-client` header names the
  // console client to revoke, and the side's session cookie value rides as a
  // COOKIE header (the logout route's side-aware branch reads the named
  // cookie from the request's Cookie header; the Bearer path is desktop-only
  // and was never consulted once the side header was present).
  it.each([
    ['enterprise-admin' as const, 'enterprise_session'],
    ['creator-workbench' as const, 'creator_session'],
  ])('logs out a console session with the %s header and the side cookie', async (logoutClient, cookieName) => {
    mockJsonFetch({ success: true });

    const client = new AdminClient('https://admin.example.com');
    await client.logoutConsoleSession('console-cookie-token', logoutClient);

    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/auth/logout');
    expect(fetchCalls[0]!.init.method).toBe('POST');
    expect(fetchCalls[0]!.init.headers).toEqual({
      Accept: 'application/json',
      'x-logout-client': logoutClient,
      Cookie: `${cookieName}=console-cookie-token`,
      [ADMIN_TRACE_ID_HEADER_NAME]: TRACE_ID_MATCHER,
    });
    expect(fetchCalls[0]!.init.body).toBeUndefined();
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('throws AdminError for server error responses', async () => {
    mockJsonFetch({
      errorCode: 'INVALID_CREDENTIALS',
      message: 'Invalid username or password',
    }, 401);

    const client = new AdminClient('https://admin.example.com');

    try {
      await client.login('admin', 'wrong');
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(AdminError);
      expect((error as AdminError).errorCode).toBe('INVALID_CREDENTIALS');
      expect((error as AdminError).status).toBe(401);
      expect((error as AdminError).message).toBe('Invalid username or password');
    }
  });

  it('never exposes unknown 4xx upstream messages, secrets, or stacks', async () => {
    mockJsonFetch({
      error: 'upstream_private_failure',
      message: 'AccessKeyId=LTAI-DO-NOT-LEAK',
      error_description: 'Error: private failure\\n    at /srv/admin/secret.ts:42',
      stack: 'private-stack',
    }, 418);

    const client = new AdminClient('https://admin.example.com');

    try {
      await client.login('admin', 'secret');
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(AdminError);
      expect(error).toMatchObject({
        errorCode: 'VALIDATION_ERROR',
        status: 418,
        message: 'Admin request was rejected',
      });
      const serialized = JSON.stringify({
        message: (error as AdminError).message,
        details: (error as AdminError).details,
      });
      expect(serialized).not.toContain('LTAI');
      expect(serialized).not.toContain('/srv/admin');
      expect(serialized).not.toContain('private-stack');
    }
  });

  it('uses a local generic message for non-JSON and 5xx responses', async () => {
    fetchCalls = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      fetchCalls.push({ url, init: init ?? {} });
      return new Response(
        'AccessKeySecret=do-not-leak\\nError at /srv/private.ts:9',
        { status: 502, statusText: 'Private upstream exception' },
      );
    }) as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com');

    await expect(client.login('admin', 'secret')).rejects.toMatchObject({
      errorCode: 'SERVER_ERROR',
      status: 502,
      message: 'Admin service is temporarily unavailable',
    });
  });

  it('times out both a hanging fetch and a hanging response body', async () => {
    for (const phase of ['fetch', 'body'] as const) {
      let capturedSignal: AbortSignal | undefined;
      let abortCount = 0;
      const hangUntilAbort = (signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          const onAbort = () => {
            abortCount += 1;
            signal.removeEventListener('abort', onAbort);
            reject(signal.reason);
          };
          signal.addEventListener('abort', onAbort);
        });
      globalThis.fetch = (async (
        _input: string | URL | Request,
        init?: RequestInit,
      ) => {
        capturedSignal = init?.signal as AbortSignal;
        if (phase === 'fetch') return hangUntilAbort(capturedSignal);
        return {
          ok: true,
          status: 200,
          text: () => hangUntilAbort(capturedSignal!),
        } as unknown as Response;
      }) as typeof globalThis.fetch;

      const client = new AdminClient('https://admin.example.com', {
        requestTimeoutMs: 10,
      });
      await expect(client.getAuthConfig()).rejects.toMatchObject({
        errorCode: 'TIMEOUT',
        message: 'Admin request timed out',
      });
      expect(capturedSignal?.aborted).toBe(true);
      expect(abortCount).toBe(1);
    }
  });

  it('preserves 401 and 403 response authorization when their bodies never finish', async () => {
    for (const [status, errorCode] of [
      [401, 'UNAUTHORIZED'],
      [403, 'FORBIDDEN'],
    ] as const) {
      let capturedSignal: AbortSignal | undefined;
      let abortCount = 0;
      globalThis.fetch = (async (
        _input: string | URL | Request,
        init?: RequestInit,
      ) => {
        capturedSignal = init?.signal as AbortSignal;
        return {
          ok: false,
          status,
          text: () => new Promise<never>((_resolve, reject) => {
            const onAbort = () => {
              abortCount += 1;
              capturedSignal!.removeEventListener('abort', onAbort);
              reject(capturedSignal!.reason);
            };
            capturedSignal!.addEventListener('abort', onAbort);
          }),
        } as unknown as Response;
      }) as typeof globalThis.fetch;

      const client = new AdminClient('https://admin.example.com', {
        requestTimeoutMs: 10,
      });
      await expect(client.getAppCatalog(
        'access-token',
        '11111111-1111-4111-8111-111111111111',
      )).rejects.toMatchObject({
        errorCode,
        status,
      });
      expect(capturedSignal?.aborted).toBe(true);
      expect(abortCount).toBe(1);
      await Bun.sleep(20);
      expect(abortCount).toBe(1);
    }
  });

  it('clears the request deadline after the response body is consumed', async () => {
    let capturedSignal: AbortSignal | undefined;
    globalThis.fetch = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      capturedSignal = init?.signal as AbortSignal;
      return new Response(JSON.stringify({ phoneAuthEnabled: true, browserLoginEnabled: false }), {
        status: 200,
      });
    }) as typeof globalThis.fetch;
    const client = new AdminClient('https://admin.example.com', {
      requestTimeoutMs: 10,
    });

    await expect(client.getAuthConfig()).resolves.toEqual({
      phoneAuthEnabled: true,
      browserLoginEnabled: false,
    });
    await Bun.sleep(20);
    expect(capturedSignal?.aborted).toBe(false);
  });

  it('drops retryAfter values outside the stable numeric range', async () => {
    for (const retryAfter of [-1, 0, 86_401, '60', { seconds: 60 }]) {
      mockJsonFetch({
        error: 'sms_rate_limited',
        message: 'AccessKeyId=LTAI-DO-NOT-LEAK',
        retryAfter,
      }, 429);
      const client = new AdminClient('https://admin.example.com');

      try {
        await client.sendPhoneAuthCode({
          phone: '13800138000',
          challengeToken: 'verified-challenge',
        });
        throw new Error('expected throw');
      } catch (error) {
        expect(error).toBeInstanceOf(AdminError);
        expect((error as AdminError).details).toBeUndefined();
        expect((error as AdminError).message).toBe(
          'Phone authentication request was rate limited',
        );
      }
    }
  });

  it('normalizes lowercase admin auth errors used by polo-admin', async () => {
    mockJsonFetch({
      error: 'account_disabled',
      message: 'account_disabled',
    }, 403);

    const client = new AdminClient('https://admin.example.com');

    await expect(client.login('admin', 'secret')).rejects.toMatchObject({
      errorCode: 'ACCOUNT_DISABLED',
      status: 403,
    });
  });

  it('preserves explicit membership loss codes on non-auth HTTP statuses', async () => {
    for (const [errorCode, status, safeMessage] of [
      [
        'MEMBERSHIP_REMOVED',
        409,
        'Organization membership is no longer available',
      ],
      [
        'MEMBERSHIP_SUSPENDED',
        423,
        'Organization membership is suspended',
      ],
      [
        'ORGANIZATION_UNAVAILABLE',
        409,
        'Organization is no longer available',
      ],
    ] as const) {
      mockJsonFetch({
        errorCode,
        message: 'private server authorization detail',
      }, status);
      const client = new AdminClient('https://admin.example.com');

      await expect(client.listOrganizations('access-token')).rejects.toMatchObject({
        errorCode,
        status,
        message: safeMessage,
      });
    }
  });

  it('refreshes tokens and retries once on authenticated 401 responses', async () => {
    fetchCalls = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init: init ?? {} });

      if (url.endsWith('/api/auth/validate') && fetchCalls.length === 1) {
        return new Response(JSON.stringify({ errorCode: 'TOKEN_EXPIRED', message: 'expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.endsWith('/api/auth/refresh')) {
        return new Response(JSON.stringify({
          accessToken: 'fresh-access-token',
          refreshToken: 'fresh-refresh-token',
          expiresIn: 3600,
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({
        valid: true,
        configVersion: 'config-v2',
        user: {
          id: 'user-1',
          username: 'admin',
          displayName: 'Admin',
          role: 'admin',
          groupIds: [],
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof globalThis.fetch;

    const refreshedTokens: unknown[] = [];
    const client = new AdminClient('https://admin.example.com', {
      tokenStore: {
        getRefreshToken: () => 'old-refresh-token',
        onTokensRefreshed: tokens => {
          refreshedTokens.push(tokens);
        },
      },
    });

    const result = await client.validate('stale-access-token');

    expect(result.valid).toBe(true);
    expect(refreshedTokens).toEqual([{
      accessToken: 'fresh-access-token',
      refreshToken: 'fresh-refresh-token',
      expiresIn: 3600,
    }]);
    expect(fetchCalls.map(call => call.url)).toEqual([
      'https://admin.example.com/api/auth/validate',
      'https://admin.example.com/api/auth/refresh',
      'https://admin.example.com/api/auth/validate',
    ]);
    expect((fetchCalls[2]!.init.headers as Record<string, string>).Authorization).toBe('Bearer fresh-access-token');
  });

  it('surfaces temporary refresh failures instead of the protected 401', async () => {
    // POO-314 review F7: a TEMPORARY refresh failure (network, 5xx, 429,
    // timeout) says nothing about the validity of these tokens, so it
    // propagates and callers classify the request retryable-offline — the
    // refresh boundary keeps the stored credentials instead of reading the
    // stale 401 as a definite refusal. (Definitive refresh refusals still
    // preserve the original 401; see the POO-314 refresh-boundary block.)
    const temporaryCases: Array<{
      name: string;
      protectedPath: string;
      invoke: (client: AdminClient) => Promise<unknown>;
      refreshResponse: Response | null;
      expected: { errorCode: string; status?: number };
    }> = [
      {
        name: 'validate-network',
        protectedPath: '/api/auth/validate',
        invoke: (client: AdminClient) => client.validate('locally-unexpired-token'),
        refreshResponse: null,
        expected: { errorCode: 'NETWORK_ERROR' },
      },
      {
        name: 'catalog-5xx',
        protectedPath: '/api/organizations/organization-1/apps',
        invoke: (client: AdminClient) => client.getAppCatalog(
          'locally-unexpired-token',
          'organization-1',
        ),
        refreshResponse: new Response(JSON.stringify({
          errorCode: 'SERVER_ERROR',
          message: 'temporarily unavailable',
        }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }),
        expected: { errorCode: 'SERVER_ERROR', status: 503 },
      },
    ];
    for (const testCase of temporaryCases) {
      fetchCalls = [];
      globalThis.fetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
        fetchCalls.push({ url, init: init ?? {} });
        if (url.endsWith('/api/auth/refresh')) {
          if (!testCase.refreshResponse) {
            throw new TypeError('network disconnected');
          }
          return testCase.refreshResponse.clone();
        }
        expect(url).toContain(testCase.protectedPath);
        return new Response(JSON.stringify({
          errorCode: 'TOKEN_REVOKED',
          message: 'definitive protected endpoint rejection',
        }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof globalThis.fetch;
      const client = new AdminClient('https://admin.example.com', {
        tokenStore: {
          getRefreshToken: () => 'refresh-token',
        },
      });

      await expect(testCase.invoke(client)).rejects.toMatchObject(testCase.expected);
      expect(fetchCalls.map(call => call.url)).toHaveLength(2);
      expect(fetchCalls[1]!.url).toBe(
        'https://admin.example.com/api/auth/refresh',
      );
    }
  });

  it('lists organizations and strips fields outside the client contract', async () => {
    mockJsonFetch({
      organizations: [{
        id: 'organization-1',
        type: 'creator_space',
        name: 'Studio',
        purpose: 'Publish apps',
        visibility: 'private',
        status: 'active',
        createdAt: '2026-07-29T12:00:00.000Z',
        updatedAt: '2026-07-29T12:00:00.000Z',
        membership: {
          id: 'membership-1',
          role: 'owner',
          status: 'active',
          joinedAt: '2026-07-29T12:00:00.000Z',
          updatedAt: '2026-07-29T12:00:00.000Z',
          internalPolicy: 'must-not-leak',
        },
        memberCount: 1,
        billingPlan: 'must-not-leak',
      }],
    });

    const client = new AdminClient('https://admin.example.com');
    const result = await client.listOrganizations('organization-access-token');

    expect(result).toEqual({
      organizations: [{
        id: 'organization-1',
        type: 'creator_space',
        name: 'Studio',
        purpose: 'Publish apps',
        visibility: 'private',
        status: 'active',
        createdAt: '2026-07-29T12:00:00.000Z',
        updatedAt: '2026-07-29T12:00:00.000Z',
        membership: {
          id: 'membership-1',
          role: 'owner',
          status: 'active',
          joinedAt: '2026-07-29T12:00:00.000Z',
          updatedAt: '2026-07-29T12:00:00.000Z',
        },
        memberCount: 1,
      }],
    });
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/me/organizations');
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization)
      .toBe('Bearer organization-access-token');
  });

  it('fetches a validated organization app catalog with version comparison', async () => {
    mockJsonFetch({
      appConfigVersion: 2,
      apps: [{
        id: 'app-1',
        organizationId: 'organization-1',
        name: 'Knowledge base',
        description: 'Internal documentation',
        iconUrl: 'https://cdn.example.com/icon.png',
        creatorName: 'Acme',
        deliveryMode: 'local_bundle',
        permissions: ['Read files selected by you'],
        currentRelease: {
          id: 'release-2',
          version: '2.0.0',
          runtime: 'static',
          checksum: `sha256:${'A'.repeat(64)}`,
          sizeBytes: 1024,
          platform: 'any',
          arch: 'any',
          internalBuildId: 'must-not-leak',
        },
        sortOrder: 1,
        groupIds: ['must-not-leak'],
      }],
    });

    const client = new AdminClient('https://admin.example.com');
    const result = await client.getAppCatalog(
      'organization-access-token',
      'organization-1',
      '1',
    );

    expect(result).toEqual({
      notModified: false,
      appConfigVersion: '2',
      apps: [{
        id: 'app-1',
        organizationId: 'organization-1',
        name: 'Knowledge base',
        description: 'Internal documentation',
        iconUrl: 'https://cdn.example.com/icon.png',
        creatorName: 'Acme',
        deliveryMode: 'local_bundle',
        permissions: ['Read files selected by you'],
        currentRelease: {
          id: 'release-2',
          version: '2.0.0',
          runtime: 'static',
          checksum: 'a'.repeat(64),
          sizeBytes: 1024,
        },
        sortOrder: 1,
      }],
    });
    expect(fetchCalls[0]!.url).toBe(
      'https://admin.example.com/api/organizations/organization-1/apps?version=1',
    );
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization)
      .toBe('Bearer organization-access-token');
  });

  it('requests a short-lived POL-52 download grant and normalizes its metadata', async () => {
    mockJsonFetch({
      releaseId: 'release-2',
      downloadUrl: 'https://admin.example.com/api/download/file?token=signed',
      expiresAt: '2026-08-01T12:10:00.000Z',
      checksum: `sha256:${'B'.repeat(64)}`,
      sizeBytes: 2048,
      runtime: 'static',
      platform: 'any',
      arch: 'any',
    });

    const client = new AdminClient('https://admin.example.com');
    await expect(client.getAppReleaseDownload(
      'organization-access-token',
      'organization-1',
      'app-1',
      'release-2',
    )).resolves.toEqual({
      releaseId: 'release-2',
      downloadUrl: 'https://admin.example.com/api/download/file?token=signed',
      expiresAt: '2026-08-01T12:10:00.000Z',
      checksum: 'b'.repeat(64),
      sizeBytes: 2048,
      runtime: 'static',
    });
    expect(fetchCalls[0]!.url).toBe(
      'https://admin.example.com/api/organizations/organization-1/apps/app-1/releases/release-2/download',
    );
    expect(fetchCalls[0]!.init).toMatchObject({ method: 'POST' });
    expect(fetchCalls[0]!.init.body).toBeUndefined();
  });

  it('rejects an app catalog containing another organization identity', async () => {
    mockJsonFetch({
      appConfigVersion: 'apps-v2',
      apps: [{
        id: 'remote-app',
        organizationId: 'organization-b',
        name: 'Remote App',
        description: '',
        deliveryMode: 'remote_url',
        remoteUrl: 'https://catalog.example.com/remote',
        sortOrder: 0,
      }],
    });

    const client = new AdminClient('https://admin.example.com');
    await expect(client.getAppCatalog(
      'organization-access-token',
      'organization-a',
    )).rejects.toMatchObject({
      errorCode: 'SERVER_ERROR',
      message: 'Admin app catalog contains an app from another organization',
    });
  });

  it('returns notModified for a 304 app catalog response', async () => {
    fetchCalls = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init: init ?? {} });
      return new Response(null, { status: 304 });
    }) as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com');
    await expect(client.getAppCatalog(
      'organization-access-token',
      'organization-1',
      'apps-v2',
    )).resolves.toEqual({ notModified: true });
  });

  it('accepts the POL-56 member response shape when user.phone is omitted', async () => {
    mockJsonFetch({
      members: [{
        id: 'membership-1',
        role: 'manager',
        status: 'active',
        joinedAt: '2026-07-29T12:00:00.000Z',
        updatedAt: '2026-07-29T12:00:00.000Z',
        user: {
          id: 'user-1',
          username: 'manager-user',
          displayName: 'Manager User',
          internalProfile: 'must-not-leak',
        },
      }],
    });

    const client = new AdminClient('https://admin.example.com');
    const result = await client.listOrganizationMembers(
      'organization-access-token',
      'organization-1',
    );

    expect(result).toEqual({
      members: [{
        id: 'membership-1',
        role: 'manager',
        status: 'active',
        joinedAt: '2026-07-29T12:00:00.000Z',
        updatedAt: '2026-07-29T12:00:00.000Z',
        user: {
          id: 'user-1',
          username: 'manager-user',
          displayName: 'Manager User',
        },
      }],
    });
    expect(fetchCalls[0]!.url)
      .toBe('https://admin.example.com/api/organizations/organization-1/members');
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization)
      .toBe('Bearer organization-access-token');
  });

  it('creates organizations with an idempotency key in both trusted boundaries', async () => {
    mockJsonFetch({
      organization: {
        id: 'organization-1',
        type: 'enterprise_workspace',
        name: 'Acme',
        purpose: 'Internal apps',
      },
      membership: {
        id: 'membership-1',
        role: 'owner',
        status: 'active',
      },
      replayed: false,
    }, 201);

    const client = new AdminClient('https://admin.example.com');
    const input = {
      type: 'enterprise_workspace' as const,
      name: 'Acme',
      purpose: 'Internal apps',
      idempotencyKey: 'organization-request-1',
    };
    const result = await client.createOrganization('organization-access-token', input);

    expect(result).toMatchObject({
      organization: { id: 'organization-1' },
      membership: { role: 'owner' },
      replayed: false,
    });
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/organizations');
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify(input));
    expect(fetchCalls[0]!.init.headers).toMatchObject({
      Authorization: 'Bearer organization-access-token',
      'Idempotency-Key': 'organization-request-1',
    });
  });

  it('previews join links publicly and accepts them with the current account', async () => {
    const token = 'join-token-12345678901234567890';
    const preview = {
      organization: {
        id: 'organization-1',
        type: 'creator_space',
        name: 'Studio',
        purpose: 'Publish apps',
      },
      join: {
        kind: 'join_link',
        effectiveStatus: 'active',
        expiresAt: null,
        usesRemaining: null,
        requiresPhoneMatch: false,
      },
    } as const;
    mockJsonFetch(preview);
    const client = new AdminClient('https://admin.example.com');

    expect(await client.previewOrganizationJoin(token)).toEqual(preview);
    expect(fetchCalls[0]!.url).toBe(
      `https://admin.example.com/api/join/${token}/preview`,
    );
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization)
      .toBeUndefined();

    mockJsonFetch({
      membership: {
        id: 'membership-1',
        organizationId: 'organization-1',
        userId: 'user-1',
        role: 'member',
        status: 'active',
      },
      replayed: true,
    });
    expect(await client.acceptOrganizationJoin('organization-access-token', token))
      .toMatchObject({
        membership: { organizationId: 'organization-1', role: 'member' },
        replayed: true,
      });
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization)
      .toBe('Bearer organization-access-token');
  });

  it('lists Creator Skills through the capability-filtered catalog boundary', async () => {
    mockJsonFetch({
      artifacts: [{
        id: 'artifact-1',
        organizationId: 'organization-1',
        type: 'skill',
        slug: 'review-helper',
        name: 'Review Helper',
        status: 'published',
        latestPublishedVersion: '1.0.0',
        createdByUserId: 'user-1',
        createdAt: '2026-07-30T00:00:00.000Z',
        updatedAt: '2026-07-30T00:00:00.000Z',
        serverStorageKey: 'must-not-leak',
      }],
      nextCursor: 'next',
      internalPolicy: 'must-not-leak',
    });
    const client = new AdminClient('https://admin.example.com');

    const result = await client.listCreatorArtifacts('creator-access-token', {
      organizationId: 'organization-1',
      type: 'skill',
      includeDrafts: true,
      cursor: 'current',
    });

    expect(result).toEqual({
      artifacts: [{
        id: 'artifact-1',
        organizationId: 'organization-1',
        type: 'skill',
        slug: 'review-helper',
        name: 'Review Helper',
        status: 'published',
        latestPublishedVersion: '1.0.0',
        createdByUserId: 'user-1',
        createdAt: '2026-07-30T00:00:00.000Z',
        updatedAt: '2026-07-30T00:00:00.000Z',
      }],
      nextCursor: 'next',
    });
    expect(fetchCalls[0]!.url).toBe(
      'https://admin.example.com/api/organizations/organization-1/artifacts'
      + '?type=skill&includeDrafts=true&cursor=current&capability=creatorSkillArtifacts',
    );
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization)
      .toBe('Bearer creator-access-token');
  });

  it('binds Creator Artifact mutations to an idempotency key', async () => {
    mockJsonFetch({
      artifact: {
        id: 'artifact-1',
        organizationId: 'organization-1',
        type: 'skill',
        slug: 'review-helper',
        status: 'draft',
        createdByUserId: 'user-1',
        createdAt: '2026-07-30T00:00:00.000Z',
        updatedAt: '2026-07-30T00:00:00.000Z',
      },
      replayed: false,
    }, 201);
    const client = new AdminClient('https://admin.example.com');

    await client.createCreatorArtifact('creator-access-token', {
      organizationId: 'organization-1',
      type: 'skill',
      slug: 'review-helper',
      idempotencyKey: 'artifact-request-1',
    });

    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({
      slug: 'review-helper',
    }));
    expect(fetchCalls[0]!.init.headers).toMatchObject({
      Authorization: 'Bearer creator-access-token',
      'Idempotency-Key': 'artifact-request-1',
    });
  });

  it('parses redacted Member detail and strips an accidental upload generation', async () => {
    mockJsonFetch({
      artifact: {
        id: 'artifact-1',
        organizationId: 'organization-1',
        type: 'skill',
        slug: 'review-helper',
        status: 'published',
        latestPublishedVersion: '1.0.0',
        createdByUserId: 'user-1',
        createdAt: '2026-07-30T00:00:00.000Z',
        updatedAt: '2026-07-30T00:00:00.000Z',
      },
      versions: [{
        id: 'version-1',
        artifactId: 'artifact-1',
        version: '1.0.0',
        status: 'published',
        archiveChecksum: 'a'.repeat(64),
        sizeBytes: 123,
        createdAt: '2026-07-30T00:00:00.000Z',
        publishedAt: '2026-07-30T00:01:00.000Z',
        uploadGeneration: 9,
      }],
      selectedVersion: '1.0.0',
    });
    const client = new AdminClient('https://admin.example.com');

    const detail = await client.getCreatorArtifact(
      'member-access-token',
      'organization-1',
      'artifact-1',
      '1.0.0',
    );

    expect(detail.versions[0]).not.toHaveProperty('uploadGeneration');
    expect(detail.versions[0]).toMatchObject({
      id: 'version-1',
      status: 'published',
      archiveChecksum: 'a'.repeat(64),
    });
  });

  it('binds upload grant and completion requests to size and checksum', async () => {
    const archiveChecksum = 'a'.repeat(64);
    const baseVersion = {
      id: 'version-1',
      artifactId: 'artifact-1',
      version: '1.0.0',
      status: 'uploaded',
      archiveChecksum,
      sizeBytes: 123,
      createdAt: '2026-07-30T00:00:00.000Z',
      uploadGeneration: 2,
    };
    mockJsonFetch({
      method: 'PUT',
      url: 'https://uploads.example.test/object',
      headers: { 'content-type': 'application/zip', 'x-cos-meta-sha256': archiveChecksum },
      expiresAt: '2030-01-01T00:00:00.000Z',
      uploadGeneration: 2,
      expectedSizeBytes: 123,
      expectedArchiveChecksum: archiveChecksum,
    });
    const client = new AdminClient('https://admin.example.com');
    const binding = {
      organizationId: 'organization-1',
      artifactId: 'artifact-1',
      version: '1.0.0',
      sizeBytes: 123,
      archiveChecksum,
      idempotencyKey: 'upload-grant-1',
    };

    await client.createCreatorSkillUploadGrant('creator-access-token', binding);
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({ sizeBytes: 123, archiveChecksum }));

    mockJsonFetch(baseVersion);
    await client.completeCreatorSkillUpload('creator-access-token', {
      ...binding,
      uploadGeneration: 2,
      idempotencyKey: 'upload-complete-1',
    });
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({
      uploadGeneration: 2,
      sizeBytes: 123,
      archiveChecksum,
    }));
  });

  it('queries authoritative Creator Skill safety by exact installed identity', async () => {
    mockJsonFetch({
      statuses: [{
        artifactId: 'artifact-1',
        version: '1.0.0',
        archiveChecksum: 'a'.repeat(64),
        status: 'active',
        internalTombstoneId: 'must-not-leak',
      }],
    });
    const client = new AdminClient('https://admin.example.com');
    const input = {
      artifactId: 'artifact-1',
      version: '1.0.0',
      archiveChecksum: 'a'.repeat(64),
    };

    expect(await client.getCreatorSkillSafetyStatus(
      'creator-access-token',
      input,
    )).toEqual({
      ...input,
      status: 'active',
    });
    expect(fetchCalls[0]!.url).toBe(
      'https://admin.example.com/api/installed-artifacts/status',
    );
    expect(fetchCalls[0]!.init.method).toBe('POST');
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({
      identities: [{
        ...input,
        archiveChecksum: `sha256:${input.archiveChecksum}`,
      }],
    }));
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization)
      .toBe('Bearer creator-access-token');
  });

  it('matches the production Creator App and Release HTTP contract', async () => {
    const client = new AdminClient('https://admin.example.com');
    mockJsonFetch({
      app: {
        id: 'app-1',
        organizationId: 'organization-1',
        name: 'Published site',
        deliveryMode: 'remote_url',
        internalField: 'must-not-leak',
      },
    }, 201);

    expect(await client.createPlatformApp('creator-access-token', 'organization-1', {
      name: 'Published site',
      visibility: 'all_members',
      deliveryMode: 'remote_url',
      remoteUrl: 'https://app.example.test',
    })).toEqual({
      id: 'app-1',
      organizationId: 'organization-1',
      name: 'Published site',
      deliveryMode: 'remote_url',
    });
    expect(fetchCalls[0]).toMatchObject({
      url: 'https://admin.example.com/api/organizations/organization-1/admin/apps',
      init: {
        method: 'POST',
        body: JSON.stringify({
          name: 'Published site',
          deliveryMode: 'remote_url',
          remoteUrl: 'https://app.example.test',
          visibilityPolicy: 'all_members',
          status: 'active',
        }),
      },
    });

    mockJsonFetch({
      release: { id: 'release-1', appId: 'app-1', version: '1.0.0' },
      upload: { method: 'PUT', url: 'https://admin.example.com/signed-upload' },
    }, 201);
    const input = {
      version: '1.0.0',
      runtime: 'static' as const,
      checksum: `sha256:${'a'.repeat(64)}`,
      sizeBytes: 123,
      platform: 'any' as const,
      arch: 'any' as const,
    };
    const created = await client.createPlatformRelease(
      'creator-access-token', 'organization-1', 'app-1', input,
    );
    expect(created).toEqual({
      release: { id: 'release-1', appId: 'app-1', version: '1.0.0' },
      upload: { method: 'PUT', url: 'https://admin.example.com/signed-upload' },
    });
    expect(fetchCalls[0]!.url).toBe(
      'https://admin.example.com/api/organizations/organization-1/admin/apps/app-1/releases',
    );
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify(input));
  });

  it('uploads a Creator App Bundle with authentication then completes and publishes it', async () => {
    const client = new AdminClient('https://admin.example.com');
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (request: string | URL | Request, init?: RequestInit) => {
      const url = typeof request === 'string' ? request : request instanceof URL ? request.toString() : request.url;
      calls.push({ url, init: init ?? {} });
      return url.endsWith('/signed-upload')
        ? new Response(null, { status: 204 })
        : new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof globalThis.fetch;

    await client.uploadPlatformReleaseBundle(
      'creator-access-token',
      { method: 'PUT', url: 'https://admin.example.com/signed-upload' },
      new Uint8Array([1, 2, 3]),
    );
    await client.completeAndPublishPlatformRelease(
      'creator-access-token', 'organization-1', 'app-1', 'release-1',
    );

    expect(calls.map(call => call.url)).toEqual([
      'https://admin.example.com/signed-upload',
      'https://admin.example.com/api/organizations/organization-1/admin/apps/app-1/releases/release-1/upload-complete',
      'https://admin.example.com/api/organizations/organization-1/admin/apps/app-1/releases/release-1/publish',
    ]);
    expect(calls[0]!.init.headers).toMatchObject({
      Authorization: 'Bearer creator-access-token',
      'Content-Type': 'application/zip',
    });
    for (const call of calls.slice(1)) {
      expect(call.init.body).toBe('{}');
      expect(call.init.headers).toMatchObject({
        Authorization: 'Bearer creator-access-token',
        'Content-Type': 'application/json',
      });
    }
  });

  it('resolves an App launch against the exact trusted ProductSpace Catalog tuple', async () => {
    const context = {
      id: 'space-a',
      kind: 'enterprise',
      enterpriseId: 'enterprise-a',
      name: 'Studio A',
      role: 'member',
      accessMode: 'active',
      payer: { kind: 'enterprise', enterpriseId: 'enterprise-a' },
    } as const;
    const catalog = {
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogRevision: 'revision-a',
      entries: [
        // POO-205 v2: built_in_app directory entries are retired — the
        // assistant rides as an ordinary space-visible app row, keeping a
        // non-target entry in the fixture so the tuple check is still proven
        // to key on the exact resolved entry.
        {
          kind: 'app',
          catalogEntryId: 'polo-entry',
          artifactInstanceId: 'artifact-polo-assistant',
          version: { versionId: 'version-polo', version: '1.0.0' },
          name: 'Polo',
          description: '',
          availability: 'available',
          sources: [{ kind: 'self', name: 'Polo' }],
          permissions: [],
          visibility: 'space',
        },
        {
          kind: 'app',
          catalogEntryId: 'entry-a',
          artifactInstanceId: 'artifact-a',
          version: { versionId: 'version-a', version: '1.2.3' },
          name: 'App A',
          description: '',
          availability: 'available',
          sources: [{ kind: 'enterprise_import', name: 'Studio A' }],
          permissions: [],
          visibility: 'space',
        },
      ],
    } as const;
    mockJsonFetch({
      contractVersion: 1,
      productSpaceId: 'space-a',
      catalogEntryId: 'entry-a',
      resolvedAt: '2026-09-04T12:00:00.000Z',
      expiresAt: '2026-09-04T12:10:00.000Z',
      subject: {
        kind: 'artifact_instance',
        artifactType: 'app',
        artifactInstanceId: 'artifact-a',
        versionId: 'version-a',
        version: '1.2.3',
      },
      payer: { kind: 'enterprise', enterpriseId: 'enterprise-a' },
      delivery: {
        kind: 'web_url',
        url: 'https://app.example.test',
        launchToken: 'fresh-launch-token',
      },
    });
    const client = new AdminClient('https://admin.example.com');

    const launch = await client.resolveProductSpaceLaunch(
      'access-token',
      context as never,
      parseProductSpaceCatalogResponseForProductSpace(catalog, context as never),
      'entry-a' as never,
      { platform: 'darwin', arch: 'arm64' },
    );

    expect(launch.subject).toMatchObject({ artifactInstanceId: 'artifact-a' });
    expect(fetchCalls[0]).toMatchObject({
      url: 'https://admin.example.com/api/product-spaces/space-a/catalog/entry-a/resolve-launch',
      init: {
        method: 'POST',
        body: JSON.stringify({ platform: 'darwin', arch: 'arm64' }),
      },
    });

    mockJsonFetch({
      ...launch,
      subject: { ...launch.subject, artifactInstanceId: 'artifact-from-another-entry' },
    });
    await expect(client.resolveProductSpaceLaunch(
      'access-token',
      context as never,
      parseProductSpaceCatalogResponseForProductSpace(catalog, context as never),
      'entry-a' as never,
      { platform: 'darwin', arch: 'arm64' },
    )).rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });

    mockJsonFetch({
      ...launch,
      subject: { ...launch.subject, versionId: 'version-b', version: '2.0.0' },
    });
    await expect(client.resolveProductSpaceLaunch(
      'access-token',
      context as never,
      parseProductSpaceCatalogResponseForProductSpace(catalog, context as never),
      'entry-a' as never,
      { platform: 'darwin', arch: 'arm64' },
    )).rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
  });
});

describe('AdminClient POL-309 personal projects (poo205-contract-r2)', () => {
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  const personalSpaceId = 'space-personal-1';
  // `as const` keeps myRole/memberCount at their literal types so the
  // toEqual calls below stay assignable to the strict r2 zod output.
  const summary = {
    id: 'prj_11111111-1111-4111-8111-111111111111',
    name: '默认项目',
    createdByAccountId: 'user-1',
    createdAt: '2026-12-04T12:00:00.000Z',
    updatedAt: '2026-12-04T12:00:00.000Z',
    myRole: 'owner',
    memberCount: 1,
  } as const;

  it('lists personal projects over GET without query parameters and parses the r2 body', async () => {
    mockJsonFetch({
      contractVersion: 'poo205-contract-r2',
      productSpaceId: personalSpaceId,
      projects: [summary],
    });
    const client = new AdminClient('https://admin.example.com');

    const result = await client.listPersonalProjects('personal-token', personalSpaceId);

    expect(result).toEqual({
      contractVersion: 'poo205-contract-r2',
      productSpaceId: personalSpaceId,
      projects: [summary],
    });
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/client/product-spaces/space-personal-1/projects');
    expect(fetchCalls[0]!.url.includes('?')).toBe(false);
    expect(fetchCalls[0]!.init.method).toBe('GET');
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer personal-token');
  });

  it('fails closed on a non-r2 or non-2xx list answer — never an empty list', async () => {
    const client = new AdminClient('https://admin.example.com');

    // An r1-shaped (enterprise/legacy) body is a parse failure, not success.
    mockJsonFetch({
      contractVersion: 'poo205-contract-r1',
      organizationEnterpriseId: 'enterprise-1',
      projects: [],
    });
    await expect(client.listPersonalProjects('personal-token', personalSpaceId))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });

    // An admin without the route answers 404 with no prj_ envelope at all.
    mockJsonFetch({ message: 'Route not found' }, 404);
    await expect(client.listPersonalProjects('personal-token', personalSpaceId))
      .rejects.toMatchObject({ errorCode: 'NOT_FOUND', status: 404 });
  });

  it('creates a personal project over POST with the strict create input', async () => {
    mockJsonFetch({
      contractVersion: 'poo205-contract-r2',
      project: summary,
    }, 201);
    const client = new AdminClient('https://admin.example.com');

    const result = await client.createPersonalProject('personal-token', personalSpaceId, { name: '默认项目' });

    expect(result).toEqual({ contractVersion: 'poo205-contract-r2', project: summary });
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/client/product-spaces/space-personal-1/projects');
    expect(fetchCalls[0]!.init.method).toBe('POST');
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({ name: '默认项目' }));
  });

  it('passes prj_name_conflict through verbatim on the 409 create answer', async () => {
    // The real project routes answer with the server error envelope
    // (`error` + `message` + `requestId`, polo-admin src/lib/errors.ts), so the
    // mock uses that shape: the wire envelope, not the client's own field name.
    mockJsonFetch({
      error: 'prj_name_conflict',
      message: 'A project with this name already exists',
      requestId: 'req-personal-conflict-1',
    }, 409);
    const client = new AdminClient('https://admin.example.com');

    await expect(client.createPersonalProject('personal-token', personalSpaceId, { name: '默认项目' }))
      .rejects.toMatchObject({ errorCode: 'prj_name_conflict', status: 409 });
  });

  it('reads the authoritative personal project detail over GET without query parameters', async () => {
    mockJsonFetch({ contractVersion: 'poo205-contract-r2', project: summary });
    const client = new AdminClient('https://admin.example.com');

    const result = await client.getPersonalProject('personal-token', personalSpaceId, summary.id);

    expect(result).toEqual({ contractVersion: 'poo205-contract-r2', project: summary });
    expect(fetchCalls[0]!.url).toBe(`https://admin.example.com/api/client/product-spaces/space-personal-1/projects/${summary.id}`);
    expect(fetchCalls[0]!.url.includes('?')).toBe(false);
    expect(fetchCalls[0]!.init.method).toBe('GET');
  });

  it('patches a personal project with the update input semantics', async () => {
    mockJsonFetch({
      contractVersion: 'poo205-contract-r2',
      project: { ...summary, purpose: 'fresh purpose' },
    });
    const client = new AdminClient('https://admin.example.com');

    const result = await client.updatePersonalProject(
      'personal-token',
      personalSpaceId,
      summary.id,
      { purpose: 'fresh purpose' },
    );

    expect(result).toEqual({
      contractVersion: 'poo205-contract-r2',
      project: { ...summary, purpose: 'fresh purpose' },
    });
    expect(fetchCalls[0]!.url).toBe(`https://admin.example.com/api/client/product-spaces/space-personal-1/projects/${summary.id}`);
    expect(fetchCalls[0]!.init.method).toBe('PATCH');
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({ purpose: 'fresh purpose' }));
  });

  it('the vendored route manifest contains both personal project routes with their methods', () => {
    const manifest = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'api-routes.vendored.json'), 'utf8'),
    ) as { routes: { path: string; methods: string[] }[] };

    const listRoute = manifest.routes.find(
      route => route.path === '/api/client/product-spaces/[productSpaceId]/projects',
    );
    expect(listRoute).toBeDefined();
    expect(listRoute!.methods).toEqual(['GET', 'POST']);

    const projectRoute = manifest.routes.find(
      route => route.path === '/api/client/product-spaces/[productSpaceId]/projects/[projectId]',
    );
    expect(projectRoute).toBeDefined();
    expect(projectRoute!.methods).toEqual(['GET', 'PATCH']);
  });
});

describe('AdminClient POO-223 local error codes and request-id correlation', () => {
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    setAdminRequestObserver(null);
  });

  it('gives every local failure code a specific safe message instead of the generic fallback', () => {
    for (const code of Object.values(LOCAL_ADMIN_ERROR_CODES)) {
      expect(getSafeAdminErrorMessage(code)).not.toBe('Admin request failed');
    }
    expect(getSafeAdminErrorMessage(LOCAL_ADMIN_ERROR_CODES.credentialStoreUnreadable))
      .toBe('Local credential file cannot be read; sign-in was not saved');
    expect(getSafeAdminErrorMessage(LOCAL_ADMIN_ERROR_CODES.credentialWriteFailed))
      .toBe('Local credentials could not be written; sign-in was not saved');
    expect(getSafeAdminErrorMessage(LOCAL_ADMIN_ERROR_CODES.accountTransitionPending))
      .toBe('The previous account is still shutting down. Retry the sign-in.');
  });

  it('gives all 6 POO-253 project-skill collaboration codes specific safe messages', () => {
    const pskillCodes = [
      'pskill_revision_conflict',
      'pskill_note_required',
      'pskill_not_direct_editor',
      'pskill_proposal_forbidden',
      'pskill_proposal_not_pending',
      'pskill_local_state_unknown',
    ] as const;
    for (const code of pskillCodes) {
      const msg = getSafeAdminErrorMessage(code);
      expect(msg).not.toBe('Admin request failed');
      expect(msg.length).toBeGreaterThan(10);
    }
    expect(getSafeAdminErrorMessage('pskill_local_state_unknown'))
      .toBe('The local copy state could not be verified; discard the local changes and try again');
  });

  it('registers every CredentialStorageError code so the same identifier reaches the UI and the log', () => {
    // `credentials` must not import `admin`, so the two lists are kept apart on
    // purpose; this pins them together at the type level.
    const storageCodes: CredentialStorageErrorCode[] = ['LOCAL_CREDENTIAL_STORE_UNREADABLE', 'LOCAL_CREDENTIAL_WRITE_FAILED'];
    const localCodes: ReadonlySet<string> = new Set(Object.values(LOCAL_ADMIN_ERROR_CODES));
    for (const code of storageCodes) {
      expect(localCodes.has(code)).toBe(true);
      expect(getSafeAdminErrorMessage(code)).not.toBe('Admin request failed');
    }
    expect(new CredentialStorageError('LOCAL_CREDENTIAL_WRITE_FAILED', 'x', { cause: new Error('disk') }))
      .toMatchObject({ name: 'CredentialStorageError', errorCode: 'LOCAL_CREDENTIAL_WRITE_FAILED', message: 'x' });
  });

  it('keeps the polo-admin body request id on the AdminError for correlation', async () => {
    const requestId = 'req_5f2c9d1e-8a4b-4c3d-9e7f-0a1b2c3d4e5f';
    globalThis.fetch = (async () => new Response(JSON.stringify({
      errorCode: 'SERVER_ERROR',
      message: 'private upstream detail',
      requestId,
    }), { status: 503, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof globalThis.fetch;

    const error = await captureAdminError(new AdminClient('https://admin.example.com').getAuthConfig());
    expect(error.details).toEqual({ requestId });
    expect(error.message).toBe('Admin service is temporarily unavailable');
  });

  it('prefers the proxy x-request-id header and also accepts snake_case body ids', async () => {
    const cases: Array<[Record<string, string>, unknown, string]> = [
      [{ 'x-request-id': 'req_header' }, { errorCode: 'NOT_FOUND', requestId: 'req_body' }, 'req_header'],
      [{}, { errorCode: 'NOT_FOUND', request_id: 'req_snake' }, 'req_snake'],
      [{}, { errorCode: 'NOT_FOUND', details: { retryAfter: 30 }, requestId: 'req_body' }, 'req_body'],
    ];
    for (const [headers, body, expected] of cases) {
      globalThis.fetch = (async () => new Response(JSON.stringify(body), {
        status: 404,
        headers: { 'Content-Type': 'application/json', ...headers },
      })) as unknown as typeof globalThis.fetch;
      const error = await captureAdminError(new AdminClient('https://admin.example.com').getAuthConfig());
      expect(error.details?.requestId).toBe(expected);
    }
  });

  it('ignores request ids that are not short opaque tokens and leaves details absent otherwise', async () => {
    for (const requestId of ['has space', 'x'.repeat(200), 'line\nbreak', '']) {
      globalThis.fetch = (async () => new Response(JSON.stringify({ errorCode: 'NOT_FOUND', requestId }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof globalThis.fetch;
      const error = await captureAdminError(new AdminClient('https://admin.example.com').getAuthConfig());
      expect(error.details).toBeUndefined();
    }
  });

  it('reports one failure observation per request with the route template, not the raw path', async () => {
    const seen: AdminRequestFailureObservation[] = [];
    setAdminRequestObserver(observation => { seen.push(observation); });
    globalThis.fetch = (async () => new Response(JSON.stringify({
      errorCode: 'MEMBERSHIP_SUSPENDED',
      requestId: 'req_5f2c9d1e-8a4b-4c3d-9e7f-0a1b2c3d4e5f',
    }), { status: 403, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof globalThis.fetch;

    const client = new AdminClient('https://admin.example.com');
    await expect(client.listOrganizationMembers('token', '11111111-2222-4333-8444-555555555555'))
      .rejects.toMatchObject({ errorCode: 'MEMBERSHIP_SUSPENDED' });
    await expect(client.getLlmConnections('token', 'space with spaces'))
      .rejects.toMatchObject({ errorCode: 'MEMBERSHIP_SUSPENDED' });

    expect(seen.map(({ method, pathTemplate, errorCode, status, requestId }) => ({ method, pathTemplate, errorCode, status, requestId }))).toEqual([
      { method: 'GET', pathTemplate: '/api/organizations/:id/members', errorCode: 'MEMBERSHIP_SUSPENDED', status: 403, requestId: 'req_5f2c9d1e-8a4b-4c3d-9e7f-0a1b2c3d4e5f' },
      { method: 'GET', pathTemplate: '/api/llm-connections', errorCode: 'MEMBERSHIP_SUSPENDED', status: 403, requestId: 'req_5f2c9d1e-8a4b-4c3d-9e7f-0a1b2c3d4e5f' },
    ]);
    expect(seen.every(observation => typeof observation.durationMs === 'number' && observation.durationMs >= 0)).toBe(true);
    expect(JSON.stringify(seen)).not.toContain('11111111');
    expect(JSON.stringify(seen)).not.toContain('space with spaces');
  });

  it('still classifies NETWORK_ERROR and TIMEOUT for the observer and keeps the request outcome when the observer throws', async () => {
    const seen: AdminRequestFailureObservation[] = [];
    setAdminRequestObserver(observation => { seen.push(observation); throw new Error('observer blew up'); });

    globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof globalThis.fetch;
    await expect(new AdminClient('https://admin.example.com', { requestTimeoutMs: 50 }).getAuthConfig())
      .rejects.toMatchObject({ errorCode: 'NETWORK_ERROR' });

    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')); });
    })) as unknown as typeof globalThis.fetch;
    await expect(new AdminClient('https://admin.example.com', { requestTimeoutMs: 20 }).getAuthConfig())
      .rejects.toMatchObject({ errorCode: 'TIMEOUT' });

    expect(seen.map(observation => observation.errorCode)).toEqual(['NETWORK_ERROR', 'TIMEOUT']);
    expect(seen.every(observation => observation.status === undefined && observation.requestId === undefined)).toBe(true);
  });

  it('stops observing after the observer is cleared', async () => {
    const seen: AdminRequestFailureObservation[] = [];
    setAdminRequestObserver(observation => { seen.push(observation); });
    setAdminRequestObserver(null);
    globalThis.fetch = (async () => new Response(JSON.stringify({ errorCode: 'NOT_FOUND' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof globalThis.fetch;
    await expect(new AdminClient('https://admin.example.com').getAuthConfig()).rejects.toBeInstanceOf(AdminError);
    expect(seen).toEqual([]);
  });
});

/**
 * POO-224 K5 · OBS-SRV-01 (client side) / OBS-SRV-05 — every admin request
 * carries the desktop identity and a trace id; failures keep both the client
 * trace id and the server request id for the feedback package.
 */
describe('AdminClient POO-224 client identity and trace headers', () => {
  const DESKTOP = { version: '0.33.2', os: 'darwin', arch: 'arm64' };
  const loginBody = {
    accessToken: 'access-token', refreshToken: 'refresh-token', expiresIn: 3600,
    user: { id: 'user-1', username: 'admin', displayName: 'Admin', role: 'admin', groupIds: ['group-1'] },
  };

  function headersOf(call: { init: RequestInit } | undefined): Record<string, string> {
    return (call?.init.headers ?? {}) as Record<string, string>;
  }

  /** Mock that answers per URL and records every call; `onCall` lets a test
   * capture the headers actually sent for a given path. */
  function installFetch(answer: (url: string, index: number) => Response) {
    fetchCalls = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init: init ?? {} });
      return answer(url, fetchCalls.length - 1);
    }) as typeof globalThis.fetch;
  }

  const okJson = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });

  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    setAdminClientIdentity(null);
    setAdminRequestObserver(null);
  });

  it('sends no identity header until one is injected (tests, CLI, WebUI server)', async () => {
    mockJsonFetch(loginBody);
    await new AdminClient('https://admin.example.com').login('admin', 'secret');
    const headers = headersOf(fetchCalls[0]);
    expect(ADMIN_CLIENT_IDENTITY_HEADER_NAME in headers).toBe(false);
    expect('User-Agent' in headers).toBe(false);
    expect('user-agent' in headers).toBe(false);
  });

  it('declares desktop/<version>/<os>/<arch> and a matching User-Agent on the login request', async () => {
    setAdminClientIdentity(DESKTOP);
    mockJsonFetch(loginBody);
    await new AdminClient('https://admin.example.com').login('admin', 'secret');
    const headers = headersOf(fetchCalls[0]);
    expect(headers[ADMIN_CLIENT_IDENTITY_HEADER_NAME]).toBe('desktop/0.33.2/darwin/arm64');
    expect(headers['User-Agent']).toBe('Polo-AI-Desktop/0.33.2 (darwin; arm64)');
    // The POO-77 login boundary header is untouched by the identity.
    expect(headers['x-client']).toBe('polo-webui');
    expect(headers[ADMIN_TRACE_ID_HEADER_NAME]).toMatch(ADMIN_TRACE_ID_PATTERN);
  });

  it('carries the same identity on authenticated requests and on every platform vocabulary', async () => {
    setAdminClientIdentity(DESKTOP);
    mockJsonFetch({ organizations: [] });
    await new AdminClient('https://admin.example.com').listOrganizations('access-token');
    const headers = headersOf(fetchCalls[0]);
    expect(headers.Authorization).toBe('Bearer access-token');
    expect(headers[ADMIN_CLIENT_IDENTITY_HEADER_NAME]).toBe('desktop/0.33.2/darwin/arm64');
    expect(headers['User-Agent']).toBe('Polo-AI-Desktop/0.33.2 (darwin; arm64)');

    const windows = { version: '1.2.3-beta.1+build.7', os: 'win32', arch: 'x64' };
    setAdminClientIdentity(windows);
    mockJsonFetch({ organizations: [] });
    await new AdminClient('https://admin.example.com').listOrganizations('access-token');
    const win = headersOf(fetchCalls[0]);
    expect(win[ADMIN_CLIENT_IDENTITY_HEADER_NAME]).toBe('desktop/1.2.3-beta.1+build.7/win32/x64');
    expect(win['User-Agent']).toBe('Polo-AI-Desktop/1.2.3-beta.1+build.7 (win32; x64)');
  });

  it('refuses a malformed identity outright instead of sending a header the server would discard', async () => {
    for (const bad of [
      { version: '0.33.2 beta', os: 'darwin', arch: 'arm64' },   // space in version
      { version: '0.33.2', os: 'Darwin', arch: 'arm64' },         // uppercase platform
      { version: '0.33.2', os: 'darwin', arch: '' },              // empty arch
      { version: '', os: 'darwin', arch: 'arm64' },               // empty version
      { version: 'x'.repeat(40), os: 'darwin', arch: 'arm64' },   // too long
    ]) {
      expect(setAdminClientIdentity(bad)).toBe(false);
      mockJsonFetch({ organizations: [] });
      await new AdminClient('https://admin.example.com').listOrganizations('access-token');
      const headers = headersOf(fetchCalls[0]);
      expect(ADMIN_CLIENT_IDENTITY_HEADER_NAME in headers).toBe(false);
      expect('User-Agent' in headers).toBe(false);
    }
  });

  it('reports whether the identity took effect: false for a refusal, true for valid and for a clear', () => {
    expect(setAdminClientIdentity({ version: '0.33.2 beta', os: 'darwin', arch: 'arm64' })).toBe(false);
    expect(setAdminClientIdentity({ version: 'x'.repeat(40), os: 'darwin', arch: 'arm64' })).toBe(false);
    expect(setAdminClientIdentity({ version: '0.33.2', os: 'Darwin', arch: 'arm64' })).toBe(false);
    expect(setAdminClientIdentity(DESKTOP)).toBe(true);
    // Clearing is a normal operation, not a refusal — twice, including when
    // nothing is in effect.
    expect(setAdminClientIdentity(null)).toBe(true);
    expect(setAdminClientIdentity(null)).toBe(true);
  });

  it('names the segment the server would refuse: the version first, then platform/arch', () => {
    expect(classifyAdminClientIdentity(DESKTOP)).toBeNull();
    expect(classifyAdminClientIdentity({ version: '1.2.3-beta.1+build.7', os: 'win32', arch: 'x64' })).toBeNull();
    expect(classifyAdminClientIdentity({ version: '0.33.2 beta', os: 'Darwin', arch: '' })).toBe('version');
    expect(classifyAdminClientIdentity({ version: 'x'.repeat(40), os: 'darwin', arch: 'arm64' })).toBe('version');
    expect(classifyAdminClientIdentity({ version: '', os: 'darwin', arch: 'arm64' })).toBe('version');
    expect(classifyAdminClientIdentity({ version: '0.33.2', os: 'Darwin', arch: 'arm64' })).toBe('platform_or_arch');
    expect(classifyAdminClientIdentity({ version: '0.33.2', os: 'darwin', arch: '' })).toBe('platform_or_arch');
    expect(classifyAdminClientIdentity({ version: '0.33.2', os: 'darwin', arch: 'ARM64' })).toBe('platform_or_arch');
  });

  it('stops sending the identity once it is cleared', async () => {
    setAdminClientIdentity(DESKTOP);
    setAdminClientIdentity(null);
    mockJsonFetch({ organizations: [] });
    await new AdminClient('https://admin.example.com').listOrganizations('access-token');
    const headers = headersOf(fetchCalls[0]);
    expect(ADMIN_CLIENT_IDENTITY_HEADER_NAME in headers).toBe(false);
    // The trace id does not depend on the identity.
    expect(headers[ADMIN_TRACE_ID_HEADER_NAME]).toMatch(ADMIN_TRACE_ID_PATTERN);
  });

  it('mints a distinct lowercase UUID v4 trace id per logical request', async () => {
    mockJsonFetch({ organizations: [] });
    const client = new AdminClient('https://admin.example.com');
    await client.listOrganizations('access-token');
    await client.listOrganizations('access-token');
    const [first, second] = fetchCalls.map(call => headersOf(call)[ADMIN_TRACE_ID_HEADER_NAME]);
    expect(first).toMatch(ADMIN_TRACE_ID_PATTERN);
    expect(second).toMatch(ADMIN_TRACE_ID_PATTERN);
    expect(first).not.toBe(second);
    expect(first).toMatch(/^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // Fits the server's `[A-Za-z0-9._-]{1,128}` header charset and the log sanitizer's exemption.
    expect(first).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
    expect(first).not.toContain('[REDACTED]');
  });

  it('reuses one trace id across the 401→refresh→retry path while the refresh call gets its own', async () => {
    setAdminClientIdentity(DESKTOP);
    let meCalls = 0;
    installFetch((url) => {
      if (url.endsWith('/api/auth/refresh')) {
        return okJson({ accessToken: 'fresh-access-token', refreshToken: 'fresh-refresh-token', expiresIn: 3600 });
      }
      meCalls += 1;
      return meCalls === 1 ? okJson({ errorCode: 'unauthorized' }, 401) : okJson({ organizations: [] });
    });

    const client = new AdminClient('https://admin.example.com', {
      tokenStore: { getRefreshToken: () => 'refresh-token', onTokensRefreshed: () => {} },
    });
    await expect(client.listOrganizations('expired')).resolves.toEqual({ organizations: [] });

    expect(fetchCalls.map(call => call.url)).toEqual([
      'https://admin.example.com/api/me/organizations',
      'https://admin.example.com/api/auth/refresh',
      'https://admin.example.com/api/me/organizations',
    ]);
    const firstAttempt = headersOf(fetchCalls[0]);
    const refreshCall = headersOf(fetchCalls[1]);
    const retryAttempt = headersOf(fetchCalls[2]);
    const trace = firstAttempt[ADMIN_TRACE_ID_HEADER_NAME];
    expect(trace).toMatch(ADMIN_TRACE_ID_PATTERN);
    // One logical request → one trace id, including the retried attempt.
    expect(retryAttempt[ADMIN_TRACE_ID_HEADER_NAME]).toBe(trace);
    // The token refresh is its own request through the wrapper → its own trace.
    expect(refreshCall[ADMIN_TRACE_ID_HEADER_NAME]).toMatch(ADMIN_TRACE_ID_PATTERN);
    expect(refreshCall[ADMIN_TRACE_ID_HEADER_NAME]).not.toBe(trace);
    // Identity rides on all three.
    for (const headers of [firstAttempt, refreshCall, retryAttempt]) {
      expect(headers[ADMIN_CLIENT_IDENTITY_HEADER_NAME]).toBe('desktop/0.33.2/darwin/arm64');
      expect(headers['User-Agent']).toBe('Polo-AI-Desktop/0.33.2 (darwin; arm64)');
    }
  });

  it('observes the client trace id next to the server request id on failure (OBS-SRV-05)', async () => {
    setAdminClientIdentity(DESKTOP);
    const seen: AdminRequestFailureObservation[] = [];
    setAdminRequestObserver(observation => { seen.push(observation); });
    const serverRequestId = 'req_5f2c9d1e-8a4b-4c3d-9e7f-0a1b2c3d4e5f';
    mockJsonFetch({ errorCode: 'SERVER_ERROR', requestId: serverRequestId }, 503);

    await expect(new AdminClient('https://admin.example.com').getAuthConfig())
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });

    const sentTrace = headersOf(fetchCalls[0])[ADMIN_TRACE_ID_HEADER_NAME];
    expect(seen).toHaveLength(1);
    expect(seen[0]!.traceId).toBe(sentTrace);
    expect(seen[0]!.requestId).toBe(serverRequestId);
    // Both ids survive as-is (the sanitizer's opaque-run rule exempts the req_ shape).
    expect(JSON.stringify(seen)).not.toContain('[REDACTED');
    expect(JSON.stringify(seen)).toContain(sentTrace!);
    expect(JSON.stringify(seen)).toContain(serverRequestId);
  });

  it('keeps the client trace id when the server never answered (no request id)', async () => {
    const seen: AdminRequestFailureObservation[] = [];
    setAdminRequestObserver(observation => { seen.push(observation); });
    globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof globalThis.fetch;

    await expect(new AdminClient('https://admin.example.com').getAuthConfig())
      .rejects.toMatchObject({ errorCode: 'NETWORK_ERROR' });

    expect(seen).toHaveLength(1);
    expect(seen[0]!.requestId).toBeUndefined();
    expect(seen[0]!.traceId).toMatch(ADMIN_TRACE_ID_PATTERN);
  });

  it('reports one observation with the trace id when the refresh itself fails', async () => {
    const seen: AdminRequestFailureObservation[] = [];
    setAdminRequestObserver(observation => { seen.push(observation); });
    installFetch((url) => url.endsWith('/api/auth/refresh')
      ? okJson({ errorCode: 'TOKEN_EXPIRED' }, 401)
      : okJson({ errorCode: 'UNAUTHORIZED' }, 401));

    const client = new AdminClient('https://admin.example.com', { tokenStore: { getRefreshToken: () => 'refresh-token' } });
    await expect(client.listOrganizations('expired')).rejects.toMatchObject({ errorCode: 'UNAUTHORIZED' });

    expect(seen.map(({ pathTemplate, traceId }) => ({ pathTemplate, traceId }))).toEqual([
      { pathTemplate: '/api/auth/refresh', traceId: headersOf(fetchCalls[1])[ADMIN_TRACE_ID_HEADER_NAME] },
      { pathTemplate: '/api/me/organizations', traceId: headersOf(fetchCalls[0])[ADMIN_TRACE_ID_HEADER_NAME] },
    ]);
    expect(seen[0]!.traceId).not.toBe(seen[1]!.traceId);
  });
});

describe('AdminClient POO-112 browser payment handoff', () => {
  const ticketBase = {
    ticket: 'A'.repeat(43),
    expiresAt: '2026-10-19T12:01:00.000Z',
    accountId: 'account-a',
    productSpaceId: 'space-a',
  };

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchCalls = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('issues a handoff with the Bearer, the exact space, and a manual redirect policy', async () => {
    mockJsonFetch(ticketBase);
    const client = new AdminClient('https://admin.example.com');
    const ticket = await client.issuePaymentHandoff('access-token', 'space-a');
    expect(ticket).toEqual(ticketBase);
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/auth/payment-handoff/issue');
    expect(fetchCalls[0]!.init.method).toBe('POST');
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({ productSpaceId: 'space-a' }));
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer access-token');
    expect(fetchCalls[0]!.init.redirect).toBe('manual');
  });

  it('fails closed on a response that carries a URL, token, or any extra field', async () => {
    const client = new AdminClient('https://admin.example.com');
    // The old server contract answered with a browser URL; the strict ticket
    // DTO must reject it instead of opening a page that demands login.
    mockJsonFetch({ ...ticketBase, url: 'https://admin.example.com/pay/space-a/credits/consumption' });
    await expect(client.issuePaymentHandoff('access-token', 'space-a'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
    mockJsonFetch({ ...ticketBase, accessToken: 'leaked-session-token' });
    await expect(client.issuePaymentHandoff('access-token', 'space-a'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
    mockJsonFetch({ ...ticketBase, ticket: 'short' });
    await expect(client.issuePaymentHandoff('access-token', 'space-a'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
  });

  it('refuses to follow a redirect answer instead of leaking the Bearer onwards', async () => {
    fetchCalls = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init: init ?? {} });
      return new Response(null, { status: 302, headers: { Location: 'https://admin.example.com/login' } });
    }) as typeof globalThis.fetch;
    const client = new AdminClient('https://admin.example.com');
    await expect(client.issuePaymentHandoff('access-token', 'space-a')).rejects.toBeInstanceOf(AdminError);
    expect(fetchCalls).toHaveLength(1);
  });

  it('maps honest handoff denials onto their status codes without retrying', async () => {
    const client = new AdminClient('https://admin.example.com');
    mockJsonFetch({ error: 'payer_required' }, 403);
    await expect(client.issuePaymentHandoff('access-token', 'space-a'))
      .rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    mockJsonFetch({ error: 'rate_limited' }, 429);
    // POO-226: `rate_limited` is a registered wire code now (it is what the
    // public feedback endpoint answers), so it passes through verbatim
    // instead of degrading to the status-derived VALIDATION_ERROR.
    await expect(client.issuePaymentHandoff('access-token', 'space-a'))
      .rejects.toMatchObject({ errorCode: 'rate_limited', status: 429 });
    // mockJsonFetch resets the call log per answer: exactly one request behind
    // each denial, so no denial silently became a retry.
    expect(fetchCalls).toHaveLength(1);
  });
});

describe('AdminClient POO-326 admin-entries', () => {
  const entriesBase = {
    enterprise: { visible: true, entry: '/enterprise/org-a/members', canCreate: false },
    creator: { visible: true, qualification: 'active', entry: '/creator-center' },
    consoleHandoff: { landing: '/console/handoff', targets: ['enterprise', 'creator'] },
  };

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchCalls = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('reads the entries endpoint with the Bearer and returns the normalized payload', async () => {
    mockJsonFetch(entriesBase);
    const client = new AdminClient('https://admin.example.com');
    const entries = await client.listAdminEntries('access-token');
    expect(entries).toEqual(entriesBase);
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/me/admin-entries');
    expect(fetchCalls[0]!.init.method).toBe('GET');
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer access-token');
  });

  it('keeps the response parseable when canCreate and consoleHandoff are missing (backend not upgraded)', async () => {
    mockJsonFetch({
      enterprise: { visible: true, entry: '/enterprise/org-a/members' },
      creator: { visible: false, entry: '/creator-workbench/login' },
    });
    const client = new AdminClient('https://admin.example.com');
    const entries = await client.listAdminEntries('access-token');
    expect(entries.enterprise.visible).toBe(true);
    expect(entries.enterprise.canCreate).toBeUndefined();
    expect(entries.creator.entry).toBe('/creator-workbench/login');
    expect(entries.consoleHandoff).toBeUndefined();
  });

  it('keeps unknown server fields without failing the read', async () => {
    mockJsonFetch({
      ...entriesBase,
      enterprise: { ...entriesBase.enterprise, enterprises: [{ id: 'org-a', role: 'owner' }] },
      newServerField: { whatever: true },
    });
    const client = new AdminClient('https://admin.example.com');
    const entries = await client.listAdminEntries('access-token');
    expect(entries.enterprise.canCreate).toBe(false);
  });

  it('fails closed when a core gate field is missing or of the wrong type', async () => {
    const client = new AdminClient('https://admin.example.com');
    mockJsonFetch({ ...entriesBase, creator: { qualification: 'active', entry: '/creator-center' } });
    await expect(client.listAdminEntries('access-token'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
    mockJsonFetch({ ...entriesBase, enterprise: { visible: 'yes', entry: '/enterprise/x' } });
    await expect(client.listAdminEntries('access-token'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
  });
});

describe('AdminClient POO-326 console handoff ticket', () => {
  const ticketBase = {
    ticket: 'A'.repeat(43),
    expiresAt: '2026-12-11T12:01:00.000Z',
    accountId: 'account-a',
    target: 'enterprise' as const,
  };

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchCalls = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('issues a handoff with the Bearer, the exact target, and a manual redirect policy', async () => {
    mockJsonFetch(ticketBase);
    const client = new AdminClient('https://admin.example.com');
    const ticket = await client.issueConsoleHandoff('access-token', 'enterprise');
    expect(ticket).toEqual(ticketBase);
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/auth/console-handoff/issue');
    expect(fetchCalls[0]!.init.method).toBe('POST');
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({ target: 'enterprise' }));
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer access-token');
    expect(fetchCalls[0]!.init.redirect).toBe('manual');
  });

  it('fails closed on a response that carries a URL, landing, or any extra field', async () => {
    const client = new AdminClient('https://admin.example.com');
    mockJsonFetch({ ...ticketBase, url: 'https://admin.example.com/console/handoff' });
    await expect(client.issueConsoleHandoff('access-token', 'enterprise'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
    mockJsonFetch({ ...ticketBase, landing: '/console/handoff' });
    await expect(client.issueConsoleHandoff('access-token', 'enterprise'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
    mockJsonFetch({ ...ticketBase, target: 'workspace' });
    await expect(client.issueConsoleHandoff('access-token', 'enterprise'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
  });

  it('maps the three handoff wire codes without degrading them to status codes', async () => {
    const client = new AdminClient('https://admin.example.com');
    // 403 phone_verification_required: no verified phone on the enterprise target.
    mockJsonFetch({ errorCode: 'phone_verification_required' }, 403);
    await expect(client.issueConsoleHandoff('access-token', 'enterprise'))
      .rejects.toMatchObject({ errorCode: 'phone_verification_required', status: 403 });
    // 403 creator_qualification_required: no creator qualification row.
    mockJsonFetch({ errorCode: 'creator_qualification_required' }, 403);
    await expect(client.issueConsoleHandoff('access-token', 'creator'))
      .rejects.toMatchObject({ errorCode: 'creator_qualification_required', status: 403 });
    // 401 source_session_invalid: the desktop Bearer's source session is gone.
    mockJsonFetch({ errorCode: 'source_session_invalid' }, 401);
    await expect(client.issueConsoleHandoff('access-token', 'enterprise'))
      .rejects.toMatchObject({ errorCode: 'source_session_invalid', status: 401 });
    // 404 not-upgraded backend: NOT_FOUND carries the status for the fallback.
    mockJsonFetch({ error: 'not_found' }, 404);
    await expect(client.issueConsoleHandoff('access-token', 'enterprise'))
      .rejects.toMatchObject({ errorCode: 'NOT_FOUND', status: 404 });
    // Each denial is backed by exactly one request — no silent retries.
    expect(fetchCalls).toHaveLength(1);
  });
});

describe('AdminClient POO-229 AirDrop single sign-on ticket', () => {
  const ticket = 'A'.repeat(43);

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchCalls = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('issues a ticket with the Bearer and a manual redirect policy', async () => {
    mockJsonFetch({ ticket, expiresAt: '2026-11-30T12:01:00.000Z' });
    const client = new AdminClient('https://admin.example.com');
    expect(await client.issueAirdropSsoTicket('access-token')).toEqual({ ticket, expiresAt: '2026-11-30T12:01:00.000Z' });
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/auth/sso/airdrop/issue');
    expect(fetchCalls[0]!.init.method).toBe('POST');
    expect(fetchCalls[0]!.init.body).toBe('{}');
    expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer access-token');
    expect(fetchCalls[0]!.init.redirect).toBe('manual');
  });

  it('bounds the ticket shape, ignores additive server fields and does not rely on expiresAt', async () => {
    const client = new AdminClient('https://admin.example.com');
    mockJsonFetch({ ticket, expiresAt: 1_800_000_000_000, provider: 'airdrop' });
    expect(await client.issueAirdropSsoTicket('access-token')).toEqual({ ticket, expiresAt: 1_800_000_000_000 });
    mockJsonFetch({ ticket });
    expect(await client.issueAirdropSsoTicket('access-token')).toEqual({ ticket });
    mockJsonFetch({ ticket: 'polo_sso_' + 'b'.repeat(58) });
    expect(await client.issueAirdropSsoTicket('access-token')).toMatchObject({ ticket: 'polo_sso_' + 'b'.repeat(58) });
    for (const bad of [{ ticket: 'short' }, { ticket: '' }, { ticket: 'has space ' + 'c'.repeat(20) }, { ticket: 'x'.repeat(1025) },
      { ticket: 'd'.repeat(43) + '\n' }, { ticket: 42 }, { url: 'https://evil.example' }, { accessToken: 'leaked' }]) {
      mockJsonFetch(bad);
      await expect(client.issueAirdropSsoTicket('access-token')).rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
    }
  });

  it('never follows a redirect and maps honest denials without retrying', async () => {
    const client = new AdminClient('https://admin.example.com');
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init: init ?? {} });
      return new Response(null, { status: 302, headers: { Location: 'https://admin.example.com/login' } });
    }) as typeof globalThis.fetch;
    await expect(client.issueAirdropSsoTicket('access-token')).rejects.toBeInstanceOf(AdminError);
    expect(fetchCalls).toHaveLength(1);
    for (const [status, errorCode] of [[401, 'UNAUTHORIZED'], [403, 'FORBIDDEN'], [404, 'NOT_FOUND'], [429, 'VALIDATION_ERROR']] as const) {
      mockJsonFetch({ error: 'denied' }, status);
      await expect(client.issueAirdropSsoTicket('access-token')).rejects.toMatchObject({ errorCode });
      expect(fetchCalls).toHaveLength(1);
    }
  });
});

describe('AdminClient POL-102 App billing (POO-54)', () => {
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchCalls = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('starts an App run at the frozen path with derived-identity fields only', async () => {
    mockJsonFetch({ run: { runId: '11111111-1111-4111-8111-111111111111', status: 'running', payerId: 'server-only', costMicrosPerToken: '1' }, idempotent: false });
    const client = new AdminClient('https://admin.example.com');
    const result = await client.startAppRun('access-token', {
      runId: '11111111-1111-4111-8111-111111111111',
      subjectKind: 'app',
      productSpaceId: '33333333-3333-4333-8333-333333333333',
      artifactInstanceId: '44444444-4444-4444-8444-444444444444',
      artifactVersionId: '55555555-5555-4555-8555-555555555555',
    }, { signal: new AbortController().signal });
    expect(result).toEqual({ run: { runId: '11111111-1111-4111-8111-111111111111', status: 'running' } });
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/billing/runs');
    expect(fetchCalls[0]!.init.method).toBe('POST');
    expect(fetchCalls[0]!.init.headers).toMatchObject({ Authorization: 'Bearer access-token' });
  });

  it('records idempotent usage receipts on the frozen path', async () => {
    mockJsonFetch({ receipt: { requestId: '22222222-2222-4222-8222-222222222222', payerId: 'server-only' }, recorded: true, idempotent: false });
    const client = new AdminClient('https://admin.example.com');
    const result = await client.recordAppUsage('access-token', {
      runId: '11111111-1111-4111-8111-111111111111',
      requestId: '22222222-2222-4222-8222-222222222222',
      productSpaceId: '33333333-3333-4333-8333-333333333333',
      inputTokens: 11,
      outputTokens: 0,
    });
    expect(result).toEqual({ runId: '11111111-1111-4111-8111-111111111111', requestId: '22222222-2222-4222-8222-222222222222', recorded: true });
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/billing/usage');
    expect(fetchCalls[0]!.init.body).toBe(JSON.stringify({
      runId: '11111111-1111-4111-8111-111111111111', requestId: '22222222-2222-4222-8222-222222222222', productSpaceId: '33333333-3333-4333-8333-333333333333', inputTokens: 11, outputTokens: 0,
    }));
  });

  it('finishes an App run with PATCH and rejects invalid success shapes', async () => {
    mockJsonFetch({ run: { runId: '11111111-1111-4111-8111-111111111111', status: 'completed', totalCostMicros: '9' }, idempotent: false });
    const client = new AdminClient('https://admin.example.com');
    const result = await client.finishAppRun('access-token', '11111111-1111-4111-8111-111111111111', { status: 'completed' });
    expect(result).toEqual({ runId: '11111111-1111-4111-8111-111111111111', status: 'completed' });
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/billing/runs/11111111-1111-4111-8111-111111111111');
    expect(fetchCalls[0]!.init.method).toBe('PATCH');

    mockJsonFetch({ run: { runId: '11111111-1111-4111-8111-111111111111', status: 'unexpected' }, idempotent: true });
    await expect(client.finishAppRun('access-token', '11111111-1111-4111-8111-111111111111', { status: 'completed' }))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
  });

  it('surfaces schema-validated typed billing errors as stable AdminError codes', async () => {
    const client = new AdminClient('https://admin.example.com');
    mockJsonFetch({ errorCode: 'insufficient_credit' }, 402);
    await expect(client.startAppRun('access-token', {
      runId: '11111111-1111-4111-8111-111111111111', subjectKind: 'app', productSpaceId: '33333333-3333-4333-8333-333333333333',
      artifactInstanceId: '44444444-4444-4444-8444-444444444444', artifactVersionId: '55555555-5555-4555-8555-555555555555',
    })).rejects.toMatchObject({ errorCode: 'insufficient_credit' });
    mockJsonFetch({ errorCode: 'run_finalized' }, 409);
    await expect(client.finishAppRun('access-token', '11111111-1111-4111-8111-111111111111', { status: 'completed' }))
      .rejects.toMatchObject({ errorCode: 'run_finalized' });
    mockJsonFetch({ errorCode: 'idempotency_conflict' }, 409);
    await expect(client.recordAppUsage('access-token', {
      productSpaceId: '33333333-3333-4333-8333-333333333333', runId: '11111111-1111-4111-8111-111111111111', requestId: '22222222-2222-4222-8222-222222222222', inputTokens: 0, outputTokens: 0,
    })).rejects.toMatchObject({ errorCode: 'idempotency_conflict' });
    // Ordinary upstream failures stay generic and never become credit errors.
    mockJsonFetch({ errorCode: 'something_else' }, 500);
    await expect(client.recordAppUsage('access-token', {
      productSpaceId: '33333333-3333-4333-8333-333333333333', runId: '11111111-1111-4111-8111-111111111111', requestId: '22222222-2222-4222-8222-222222222222', inputTokens: 0, outputTokens: 0,
    })).rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
  });

  it('POO-239: a 409 in_flight_limit rejection surfaces as its own stable code on start and admission', async () => {
    const client = new AdminClient('https://admin.example.com');
    // The wire spelling of the new code is `{ error: "in_flight_limit" }` —
    // the plain `error` field, like other billing rejections on this client.
    mockJsonFetch({ error: 'in_flight_limit', message: 'Too many in-flight requests' }, 409);
    await expect(client.startAppRun('access-token', {
      runId: '11111111-1111-4111-8111-111111111111', subjectKind: 'app', productSpaceId: '33333333-3333-4333-8333-333333333333',
      artifactInstanceId: '44444444-4444-4444-8444-444444444444', artifactVersionId: '55555555-5555-4555-8555-555555555555',
    })).rejects.toMatchObject({ errorCode: 'in_flight_limit', status: 409 });
    mockJsonFetch({ error: 'in_flight_limit', message: 'Too many in-flight requests' }, 409);
    await expect(client.admitAppRequest('access-token', '11111111-1111-4111-8111-111111111111', {
      productSpaceId: '33333333-3333-4333-8333-333333333333',
      requestId: '22222222-2222-4222-8222-222222222222',
      model: 'managed-model',
      hostRequestId: 'host-33333333-3333-4333-8333-333333333333',
      transportBaseUrl: 'https://provider.example/v1',
      credentialFingerprint: 'a'.repeat(64),
    })).rejects.toMatchObject({ errorCode: 'in_flight_limit', status: 409 });
  });

  it('honors an aborted caller signal on billing requests', async () => {
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }) as typeof globalThis.fetch;
    const client = new AdminClient('https://admin.example.com');
    const controller = new AbortController();
    const pending = client.startAppRun('access-token', {
      runId: '11111111-1111-4111-8111-111111111111', subjectKind: 'app', productSpaceId: '33333333-3333-4333-8333-333333333333',
      artifactInstanceId: '44444444-4444-4444-8444-444444444444', artifactVersionId: '55555555-5555-4555-8555-555555555555',
    }, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ errorCode: 'NETWORK_ERROR' });
    globalThis.fetch = originalFetch;
  });
});

describe('App billing deployed acknowledgements', () => {
  const runId = '11111111-1111-4111-8111-111111111111';
  const requestId = '22222222-2222-4222-8222-222222222222';
  const input = {runId, productSpaceId:'33333333-3333-4333-8333-333333333333', subjectKind:'app' as const, artifactInstanceId:'44444444-4444-4444-8444-444444444444', artifactVersionId:'55555555-5555-4555-8555-555555555555'};
  beforeEach(() => { originalFetch = globalThis.fetch; fetchCalls = []; });
  afterEach(() => { globalThis.fetch = originalFetch; });
  it('retains recorded=false for an accepted exact usage retry', async () => {
    mockJsonFetch({receipt:{requestId, payerId:'private-payer', totalCostMicros:'9'}, recorded:false, idempotent:true});
    expect(await new AdminClient('https://admin.example.com').recordAppUsage('token',{productSpaceId:input.productSpaceId,runId,requestId,inputTokens:2,outputTokens:3})).toEqual({runId,requestId,recorded:false});
  });
  it('rejects terminal start replay with stable run_finalized', async () => {
    mockJsonFetch({run:{runId,status:'completed'},idempotent:true});
    await expect(new AdminClient('https://admin.example.com').startAppRun('token',input)).rejects.toMatchObject({errorCode:'run_finalized'});
  });
  it('treats a server timeout start replay as finalized', async () => {
    mockJsonFetch({run:{runId,status:'timed_out'},idempotent:true});
    await expect(new AdminClient('https://admin.example.com').startAppRun('token',input)).rejects.toMatchObject({errorCode:'run_finalized'});
  });
  it('rejects a success response belonging to another run', async () => {
    mockJsonFetch({run:{runId:requestId,status:'running'},idempotent:false});
    await expect(new AdminClient('https://admin.example.com').startAppRun('token',input)).rejects.toMatchObject({errorCode:'SERVER_ERROR'});
  });
  it('rejects another receipt and inconsistent replay acknowledgements', async () => {
    const client=new AdminClient('https://admin.example.com');
    const usage={productSpaceId:input.productSpaceId,runId,requestId,inputTokens:2,outputTokens:3};
    mockJsonFetch({receipt:{requestId:runId},recorded:true,idempotent:false});
    await expect(client.recordAppUsage('token',usage)).rejects.toMatchObject({errorCode:'SERVER_ERROR'});
    mockJsonFetch({receipt:{requestId},recorded:false,idempotent:false});
    await expect(client.recordAppUsage('token',usage)).rejects.toMatchObject({errorCode:'SERVER_ERROR'});
    mockJsonFetch({receipt:null,recorded:false,idempotent:true,legacy:true});
    await expect(client.recordAppUsage('token',usage)).rejects.toMatchObject({errorCode:'idempotency_conflict'});
  });
  it('does not accept a different terminal result as the requested finish', async () => {
    mockJsonFetch({run:{runId,status:'failed'},idempotent:true});
    await expect(new AdminClient('https://admin.example.com').finishAppRun('token',runId,{status:'completed'})).rejects.toMatchObject({errorCode:'SERVER_ERROR'});
  });

  // POO-177 (POL-288 consumer): the manual billing refresh reads the caller's
  // own availability for exactly one requested space, keeps amounts and
  // owner-only projections out, and never downgrades an unreadable DTO.
  describe('getSelfBillingAvailability', () => {
    const SPACE_ID = '11111111-2222-3333-4444-555555555555';
    const PATH = `/api/product-spaces/${SPACE_ID}/billing/self-availability`;

    function availabilityBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        productSpaceId: SPACE_ID,
        computedAt: '2026-10-29T08:00:00.000Z',
        billingMode: 'provider_metered',
        preflightOnly: true,
        availability: { state: 'available', reason: null },
        quota: null,
        ...overrides,
      };
    }

    it('issues one bearer GET without query or body for the requested space', async () => {
      mockJsonFetch(availabilityBody());
      const client = new AdminClient('https://admin.example.com');
      const result = await client.getSelfBillingAvailability('controlled-token', SPACE_ID);
      expect(result.availability).toEqual({ state: 'available', reason: null });
      expect(result.productSpaceId).toBe(SPACE_ID);
      expect(result.quota).toBeNull();
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]!.url).toBe(`https://admin.example.com${PATH}`);
      expect(fetchCalls[0]!.init.method).toBe('GET');
      expect(fetchCalls[0]!.init.body).toBeUndefined();
      expect((fetchCalls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer controlled-token');
    });

    it('passes blocked and unknown outcomes through verbatim', async () => {
      const client = new AdminClient('https://admin.example.com');
      mockJsonFetch(availabilityBody({ availability: { state: 'blocked', reason: 'budget_exhausted' } }));
      expect(await client.getSelfBillingAvailability('token', SPACE_ID))
        .toMatchObject({ availability: { state: 'blocked', reason: 'budget_exhausted' } });
      mockJsonFetch(availabilityBody({ availability: { state: 'unknown', reason: 'billing_migration_in_progress' } }));
      expect(await client.getSelfBillingAvailability('token', SPACE_ID))
        .toMatchObject({ availability: { state: 'unknown', reason: 'billing_migration_in_progress' } });
    });

    it('keeps legacy token quota as strings without rounding through Number', async () => {
      mockJsonFetch(availabilityBody({
        quota: {
          unit: 'tokens', period: '2026-10', enforcement: 'not_applied_to_provider_metered',
          configuredLimitTokens: '900719925474099300000', override: null,
          usedTokens: '12345678901234', reservedTokens: '0',
        },
      }));
      const client = new AdminClient('https://admin.example.com');
      const result = await client.getSelfBillingAvailability('token', SPACE_ID);
      expect(result.quota).toMatchObject({ configuredLimitTokens: '900719925474099300000' });
    });

    it('fails closed with billing_contract_unsupported on HTML, unknown reasons, and finance fields', async () => {
      const client = new AdminClient('https://admin.example.com');
      globalThis.fetch = (async () => new Response('<html>not json</html>', {
        status: 200, headers: { 'Content-Type': 'text/html' },
      })) as unknown as typeof globalThis.fetch;
      await expect(client.getSelfBillingAvailability('token', SPACE_ID))
        .rejects.toMatchObject({ errorCode: 'billing_contract_unsupported' });
      mockJsonFetch(availabilityBody({ availability: { state: 'blocked', reason: 'brand_new_reason' } }));
      await expect(client.getSelfBillingAvailability('token', SPACE_ID))
        .rejects.toMatchObject({ errorCode: 'billing_contract_unsupported' });
      mockJsonFetch(availabilityBody({ remainingTokens: '42' }));
      await expect(client.getSelfBillingAvailability('token', SPACE_ID))
        .rejects.toMatchObject({ errorCode: 'billing_contract_unsupported' });
      mockJsonFetch(availabilityBody({ payerId: 'payer-1' }));
      await expect(client.getSelfBillingAvailability('token', SPACE_ID))
        .rejects.toMatchObject({ errorCode: 'billing_contract_unsupported' });
    });

    it('rejects a valid DTO answered for a different space instead of hydrating it', async () => {
      mockJsonFetch(availabilityBody({ productSpaceId: '99999999-8888-7777-6666-555555555555' }));
      const client = new AdminClient('https://admin.example.com');
      await expect(client.getSelfBillingAvailability('token', SPACE_ID))
        .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
    });

    it('maps a missing route (404) to NOT_FOUND instead of a billing verdict', async () => {
      mockJsonFetch({ errorCode: 'NOT_FOUND', message: 'no such route' }, 404);
      const client = new AdminClient('https://admin.example.com');
      await expect(client.getSelfBillingAvailability('token', SPACE_ID))
        .rejects.toMatchObject({ errorCode: 'NOT_FOUND', status: 404 });
    });

    it('retries the read once after a controlled 401 refresh, keeping auth and business calls apart', async () => {
      fetchCalls = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        fetchCalls.push({ url, init: init ?? {} });
        if (url.endsWith('/api/auth/refresh')) {
          return new Response(JSON.stringify({
            accessToken: 'fresh-access-token', refreshToken: 'fresh-refresh-token', expiresIn: 3600,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (fetchCalls.length === 1) {
          return new Response(JSON.stringify({ errorCode: 'TOKEN_EXPIRED', message: 'expired' }), {
            status: 401, headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(availabilityBody()), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof globalThis.fetch;
      const client = new AdminClient('https://admin.example.com', {
        tokenStore: { getRefreshToken: () => 'old-refresh-token' },
      });
      const result = await client.getSelfBillingAvailability('stale-token', SPACE_ID);
      expect(result.availability).toEqual({ state: 'available', reason: null });
      expect(fetchCalls.map(call => call.url)).toEqual([
        `https://admin.example.com${PATH}`,
        'https://admin.example.com/api/auth/refresh',
        `https://admin.example.com${PATH}`,
      ]);
      expect((fetchCalls[2]!.init.headers as Record<string, string>).Authorization).toBe('Bearer fresh-access-token');
    });

    it('honors an aborted caller signal instead of settling a stale read', async () => {
      originalFetch = globalThis.fetch;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => (
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
      )) as typeof globalThis.fetch;
      const controller = new AbortController();
      const client = new AdminClient('https://admin.example.com');
      const pending = client.getSelfBillingAvailability('token', SPACE_ID, { signal: controller.signal });
      controller.abort();
      await expect(pending).rejects.toMatchObject({ errorCode: 'NETWORK_ERROR' });
    });
  });
});

describe('AdminClient POO-226 support report', () => {
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('keeps the quota window of a rate limit beside retryAfter, and only a window the endpoint defines (fix1)', async () => {
    const client = new AdminClient('https://admin.example.com');
    const payload = { category: 'bug' as const, message: 'Login fails every time.', attachments: [] };

    // The K6 refusal (POL-294): flat envelope, `details.retryAfter` seconds,
    // `details.window` which quota. Only those two survive `details`.
    mockJsonFetch({
      error: 'rate_limited',
      message: 'server detail that must not leak',
      details: { retryAfter: 86395.2, window: 'day', ipHash: 'must-not-leak' },
    }, 429);
    const day = await captureAdminError(client.submitSupportReport(payload));
    expect(day).toMatchObject({ errorCode: 'rate_limited', status: 429 });
    expect(day.details).toEqual({ retryAfter: 86396, window: 'day' });
    // The package goes out with the manual redirect policy, like the handoff.
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.init.redirect).toBe('manual');

    for (const window of ['minute', 'global'] as const) {
      mockJsonFetch({ error: 'rate_limited', details: { retryAfter: 30, window } }, 429);
      const error = await captureAdminError(client.submitSupportReport(payload));
      expect(error.details).toEqual({ retryAfter: 30, window });
    }
    // A window the endpoint does not define adds no key; neither does no details at all.
    mockJsonFetch({ error: 'rate_limited', details: { retryAfter: 30, window: 'fortnight' } }, 429);
    expect((await captureAdminError(client.submitSupportReport(payload))).details).toEqual({ retryAfter: 30 });
    mockJsonFetch({ error: 'rate_limited', message: 'no details' }, 429);
    expect((await captureAdminError(client.submitSupportReport(payload))).details).toBeUndefined();
  });
});

describe('AdminClient POO-343 submitClientErrors', () => {
  /** One scrubbed-and-compacted mirror event, the shape the sink builds. */
  const mirrorEvent = {
    occurredAt: '2026-12-12T00:00:00.000Z',
    level: 'error' as const,
    kind: 'uncaught_exception' as const,
    name: 'TypeError',
    message: 'e2e sink probe',
    tags: { error_code: 'E2E', account_hash: 'a'.repeat(32) },
  };

  /** The identity the desktop main process injects. */
  const DESKTOP = { version: '0.33.2', os: 'darwin', arch: 'arm64' };

  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    setAdminClientIdentity(null);
  });

  it('posts the batch anonymously to /api/client-errors with the identity and trace headers and a manual redirect policy', async () => {
    setAdminClientIdentity(DESKTOP);
    fetchCalls = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init: init ?? {} });
      return new Response(JSON.stringify({ accepted: 1, rejected: 0 }), {
        status: 202, headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof globalThis.fetch;

    const receipt = await new AdminClient('https://admin.example.com').submitClientErrors([mirrorEvent]);

    expect(receipt).toEqual({ accepted: 1, rejected: 0 });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/client-errors');
    const init = fetchCalls[0]!.init;
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    // The body is the events array under `events` — nothing else rides.
    expect(JSON.parse(init.body as string)).toEqual({ events: [mirrorEvent] });
    const headers = init.headers as Record<string, string>;
    // Anonymous by contract: no Authorization header at all.
    expect('Authorization' in headers).toBe(false);
    expect(headers[ADMIN_CLIENT_IDENTITY_HEADER_NAME]).toBe('desktop/0.33.2/darwin/arm64');
    expect(headers[ADMIN_TRACE_ID_HEADER_NAME]).toMatch(ADMIN_TRACE_ID_PATTERN);
  });

  it('tolerates extra fields in the 202 receipt but refuses a body without both counts', async () => {
    mockJsonFetch({ accepted: 3, rejected: 1, batchId: 'opaque-server-detail' }, 202);
    const receipt = await new AdminClient('https://admin.example.com').submitClientErrors([mirrorEvent]);
    // The passthrough schema tolerates extra fields (the counts are what the
    // sink reads); the two counts are exact.
    expect(receipt).toMatchObject({ accepted: 3, rejected: 1 });
    expect((receipt as unknown as Record<string, unknown>).batchId).toBe('opaque-server-detail');
    // Missing or non-numeric counts fail closed (SERVER_ERROR, no upstream detail).
    mockJsonFetch({ accepted: 3 }, 202);
    await expect(new AdminClient('https://admin.example.com').submitClientErrors([mirrorEvent]))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
    mockJsonFetch({ accepted: '3', rejected: 0 }, 202);
    await expect(new AdminClient('https://admin.example.com').submitClientErrors([mirrorEvent]))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
  });

  it('maps 404 (an admin that predates POL-360), 429 and 503 onto their ordinary AdminError codes', async () => {
    const client = new AdminClient('https://admin.example.com');

    mockJsonFetch({ errorCode: 'NOT_FOUND', message: 'no such route' }, 404);
    await expect(client.submitClientErrors([mirrorEvent]))
      .rejects.toMatchObject({ errorCode: 'NOT_FOUND', status: 404 });

    mockJsonFetch({ error: 'rate_limited', details: { retryAfter: 30, window: 'minute' } }, 429);
    const limited = await captureAdminError(client.submitClientErrors([mirrorEvent]));
    expect(limited).toMatchObject({ errorCode: 'rate_limited', status: 429 });

    mockJsonFetch({ errorCode: 'SERVER_ERROR' }, 503);
    await expect(client.submitClientErrors([mirrorEvent]))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR', status: 503 });
  });

  it('maps a hanging endpoint onto TIMEOUT within the client timeout', async () => {
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => (
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('should have timed out first')), 5_000);
      })
    )) as unknown as typeof globalThis.fetch;
    const client = new AdminClient('https://admin.example.com', { requestTimeoutMs: 50 });
    await expect(client.submitClientErrors([mirrorEvent]))
      .rejects.toMatchObject({ errorCode: 'TIMEOUT' });
  });
});

/**
 * POO-314 review F7: the embedded 401→refresh path must not mask a TEMPORARY
 * refresh failure behind the original 401 (which the refresh boundary reads
 * as a definite refusal), and the boundary-definite FORBIDDEN requires a
 * body machine code — a bare 403 (HTML/WAF page) is marked codeFromStatus.
 */
describe('AdminClient POO-314 refresh boundary', () => {
  /** Mock that answers per URL and records every call. */
  function installFetch(answer: (url: string) => Response) {
    fetchCalls = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init: init ?? {} });
      return answer(url);
    }) as typeof globalThis.fetch;
  }

  const okJson = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchCalls = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('propagates a temporary refresh failure (429) instead of the original 401', async () => {
    let tokensRefreshed = 0;
    installFetch(url => url.endsWith('/api/auth/refresh')
      ? okJson({ errorCode: 'rate_limited', message: 'Too many requests' }, 429)
      : okJson({ errorCode: 'unauthorized' }, 401));

    const client = new AdminClient('https://admin.example.com', {
      tokenStore: {
        getRefreshToken: () => 'refresh-token',
        onTokensRefreshed: () => { tokensRefreshed += 1; },
      },
    });
    const error = await captureAdminError(client.listOrganizations('expired'));

    // The caller sees the temporary answer, not the stale 401: the refresh
    // boundary classifies it temporary/offline and keeps the credentials.
    expect(error.status).toBe(429);
    expect(error.errorCode).toBe('rate_limited');
    // The refresh never landed, so no fresh tokens were stored.
    expect(tokensRefreshed).toBe(0);
    expect(fetchCalls.map(call => call.url)).toEqual([
      'https://admin.example.com/api/me/organizations',
      'https://admin.example.com/api/auth/refresh',
    ]);
  });

  it('propagates a 5xx refresh failure instead of the original 401', async () => {
    installFetch(url => url.endsWith('/api/auth/refresh')
      ? okJson({ errorCode: 'SERVER_ERROR' }, 503)
      : okJson({ errorCode: 'unauthorized' }, 401));

    const client = new AdminClient('https://admin.example.com', {
      tokenStore: { getRefreshToken: () => 'refresh-token' },
    });
    const error = await captureAdminError(client.listOrganizations('expired'));

    expect(error.status).toBe(503);
    expect(error.errorCode).toBe('SERVER_ERROR');
  });

  it('keeps the original 401 when the refresh fails definitively', async () => {
    installFetch(url => url.endsWith('/api/auth/refresh')
      ? okJson({ errorCode: 'token_revoked' }, 401)
      : okJson({ errorCode: 'unauthorized' }, 401));

    const client = new AdminClient('https://admin.example.com', {
      tokenStore: { getRefreshToken: () => 'refresh-token' },
    });
    const error = await captureAdminError(client.listOrganizations('expired'));

    expect(error.status).toBe(401);
    expect(error.errorCode).toBe('UNAUTHORIZED');
  });

  it('marks a bare 403 without a body machine code as codeFromStatus', async () => {
    installFetch(() => new Response('<html>blocked by edge</html>', {
      status: 403,
      headers: { 'Content-Type': 'text/html' },
    }));

    const error = await captureAdminError(new AdminClient('https://admin.example.com').refresh('refresh-token'));

    // The status fallback yields FORBIDDEN, but flagged: the refresh boundary
    // must not read an HTML/WAF interstitial as a definite account verdict.
    expect(error.errorCode).toBe('FORBIDDEN');
    expect(error.status).toBe(403);
    expect(error.codeFromStatus).toBe(true);
  });

  it('does not mark a 403 that carries a body machine code', async () => {
    installFetch(() => okJson({ code: 'forbidden' }, 403));

    const error = await captureAdminError(new AdminClient('https://admin.example.com').refresh('refresh-token'));

    expect(error.errorCode).toBe('FORBIDDEN');
    expect(error.status).toBe(403);
    expect(error.codeFromStatus).toBeUndefined();
  });
});

describe('AdminClient POO-437 submitClientTimings', () => {
  /** One validated turn-timing record, the shape the timing sink queues. */
  const timingRecord = {
    v: 1 as const,
    appVersion: '0.83.0',
    platform: 'darwin/arm64',
    sessionKind: 'desktop' as const,
    billing: 'v2' as const,
    newSession: false,
    modelFamily: 'deepseek' as const,
    stopReason: 'end_turn' as const,
    sendToAgentReadyMs: 120,
    agentReadyToChatStartingMs: 80,
    chatStartingToFirstActivityMs: 610,
    chatStartingToFirstTextMs: 1400,
    totalMs: 5200,
    steps: 3,
    retries: 0,
    httpErrors: 0,
  };

  /** The identity the desktop main process injects. */
  const DESKTOP = { version: '0.83.0', os: 'darwin', arch: 'arm64' };

  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    setAdminClientIdentity(null);
  });

  it('posts the records to /api/client-timings anonymously with the identity and trace headers and a manual redirect policy', async () => {
    setAdminClientIdentity(DESKTOP);
    mockJsonFetch({ accepted: 1, rejected: 0 }, 202);

    const receipt = await new AdminClient('https://admin.example.com').submitClientTimings([timingRecord]);

    expect(receipt).toEqual({ accepted: 1, rejected: 0 });
    expect(fetchCalls).toHaveLength(1);
    // Its own lightweight endpoint — NOT the client-errors mirror.
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/client-timings');
    const init = fetchCalls[0]!.init;
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    // The body is the records array under `records` (1..50 per request).
    expect(JSON.parse(init.body as string)).toEqual({ records: [timingRecord] });
    const headers = init.headers as Record<string, string>;
    // Anonymous by contract: no Authorization header at all.
    expect('Authorization' in headers).toBe(false);
    expect(headers[ADMIN_CLIENT_IDENTITY_HEADER_NAME]).toBe('desktop/0.83.0/darwin/arm64');
    expect(headers[ADMIN_TRACE_ID_HEADER_NAME]).toMatch(ADMIN_TRACE_ID_PATTERN);
  });

  it('reads the 202 count pair tolerantly and fails closed on a malformed body', async () => {
    mockJsonFetch({ accepted: 3, rejected: 1, unknownServerField: 'x' }, 202);
    const receipt = await new AdminClient('https://admin.example.com').submitClientTimings([timingRecord]);
    expect(receipt).toMatchObject({ accepted: 3, rejected: 1 });

    mockJsonFetch({ accepted: 3 }, 202);
    await expect(new AdminClient('https://admin.example.com').submitClientTimings([timingRecord]))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
    mockJsonFetch({ accepted: '3', rejected: 0 }, 202);
    await expect(new AdminClient('https://admin.example.com').submitClientTimings([timingRecord]))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
  });

  it('maps a 404 from an admin that predates the timings endpoint onto the ordinary NOT_FOUND error', async () => {
    mockJsonFetch({ error: 'not_found' }, 404);
    const error = await new AdminClient('https://admin.example.com')
      .submitClientTimings([timingRecord])
      .then(() => null, (caught: AdminError) => caught);
    // The sink reads `status === 404` off this error to back off for an hour;
    // nothing about it is surfaced to the user.
    expect(error?.status).toBe(404);
    expect(error?.errorCode).toBe('NOT_FOUND');
  });
});

describe('AdminClient POO-487 avatar wire (JSON envelope + bounded image read)', () => {
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 3]);

  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('PUT /api/me/avatar sends the JSON {contentType, contentBase64} envelope (deployed POL-401 shape)', async () => {
    mockJsonFetch({ avatarUrl: '/api/avatars/user-1?v=abcd1234' });
    const client = new AdminClient('https://admin.example.com');
    const result = await client.uploadMyAvatar('access-token', PNG_BYTES, 'image/png');
    expect(result).toEqual({ avatarUrl: '/api/avatars/user-1?v=abcd1234' });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/me/avatar');
    const init = fetchCalls[0]!.init;
    expect(init.method).toBe('PUT');
    const headers = init.headers as Record<string, string>;
    // The route guards requireJsonContentType FIRST — the mime rides INSIDE
    // the envelope; the header is application/json (staging E2E IDNC-02).
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers.Authorization).toBe('Bearer access-token');
    // The body carries the EXACT bytes base64-encoded, no data: prefix.
    const sent = JSON.parse(init.body as string) as { contentType: string; contentBase64: string };
    expect(sent.contentType).toBe('image/png');
    expect(Buffer.from(sent.contentBase64, 'base64')).toEqual(Buffer.from(PNG_BYTES));
    expect(sent.contentBase64).not.toContain('data:');
  });

  it('uploadMyAvatar tolerates a null avatarUrl answer (back to initials block)', async () => {
    mockJsonFetch({ avatarUrl: null });
    const client = new AdminClient('https://admin.example.com');
    expect(await client.uploadMyAvatar('access-token', JPEG_BYTES, 'image/jpeg'))
      .toEqual({ avatarUrl: null });
    const sent = JSON.parse(fetchCalls[0]!.init.body as string) as { contentType: string };
    expect(sent.contentType).toBe('image/jpeg');
  });

  it('updateMyEnterpriseMembershipName parses the NARROW {enterpriseId, name} row then refetches the profile', async () => {
    fetchCalls = [];
    const bodies: unknown[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init: init ?? {} });
      bodies.push(init?.body);
      if (url.endsWith('/name')) {
        return new Response(JSON.stringify({ enterpriseId: 'e-1', name: '王小工' }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        displayName: '个人名', avatarUrl: null, phoneMasked: '139****1234',
        spaces: [{ enterpriseId: 'e-1', enterpriseName: '验收企业', name: '王小工' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = new AdminClient('https://admin.example.com');
    const profile = await client.updateMyEnterpriseMembershipName('access-token', 'e-1', '王小工');
    // The returned projection is the FULL profile (refetched), so the shell
    // publishes real data instead of failing the parse (staging E2E IDNC-03).
    expect(profile).toEqual({
      displayName: '个人名', avatarUrl: null, phoneMasked: '139****1234',
      spaces: [{ enterpriseId: 'e-1', enterpriseName: '验收企业', name: '王小工' }],
    });
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0]!.url).toBe('https://admin.example.com/api/me/enterprise-memberships/e-1/name');
    expect(fetchCalls[1]!.url).toBe('https://admin.example.com/api/me/profile');
    expect(JSON.parse(bodies[0] as string)).toEqual({ name: '王小工' });
  });

  it('updateMyEnterpriseMembershipName fails closed when the answer is not the narrow row', async () => {
    mockJsonFetch({ displayName: 'x', avatarUrl: null, phoneMasked: null, spaces: [] });
    const client = new AdminClient('https://admin.example.com');
    await expect(client.updateMyEnterpriseMembershipName('access-token', 'e-1', '名'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
    // No refetch after a contract breach.
    expect(fetchCalls).toHaveLength(1);
  });

  it('getAvatarImage rejects a non /api/avatars/ path before any request', async () => {
    let called = 0;
    globalThis.fetch = (async () => { called += 1; throw new Error('must not fetch'); }) as unknown as typeof globalThis.fetch;
    const client = new AdminClient('https://admin.example.com');
    await expect(client.getAvatarImage('access-token', 'https://evil.example.com/api/avatars/x'))
      .rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(called).toBe(0);
  });

  it('getAvatarImage streams a same-origin image within the cap and returns bytes+mime', async () => {
    globalThis.fetch = (async () => new Response(PNG_BYTES, {
      status: 200,
      headers: { 'Content-Type': 'image/png' },
    })) as unknown as typeof globalThis.fetch;
    const client = new AdminClient('https://admin.example.com');
    const image = await client.getAvatarImage('access-token', '/api/avatars/user_8ECSH8xT4GhEVCwj?v=abcd1234');
    expect(image.bytes).toEqual(PNG_BYTES);
    expect(image.mime).toBe('image/png');
  });

  // NOTE (review C3): the readResponse failures below surface through the
  // SHARED requestInner path. A readResponse throw on a 2xx answer is wrapped
  // as NETWORK_ERROR('Failed to reach admin server') there; a non-ok status
  // falls through to the status-derived createError. These tests PIN the
  // fail-closed behavior — the image never renders wrong bytes either way.
  it('getAvatarImage fails closed on wrong-format bytes (magic signature)', async () => {
    const text = new Uint8Array(1024).fill(0x41);
    globalThis.fetch = (async () => new Response(text, {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg' },
    })) as unknown as typeof globalThis.fetch;
    await expect(new AdminClient('https://admin.example.com').getAvatarImage('access-token', '/api/avatars/user-1?v=aa'))
      .rejects.toMatchObject({ errorCode: 'NETWORK_ERROR' });
  });

  it('getAvatarImage fails closed on a body over the size cap', async () => {
    const oversized = new Uint8Array(AVATAR_IMAGE_MAX_BYTES + 1);
    oversized[0] = 0x89; oversized[1] = 0x50;
    globalThis.fetch = (async () => new Response(oversized, {
      status: 200,
      headers: { 'Content-Type': 'image/png' },
    })) as unknown as typeof globalThis.fetch;
    await expect(new AdminClient('https://admin.example.com').getAvatarImage('access-token', '/api/avatars/user-1'))
      .rejects.toMatchObject({ errorCode: 'NETWORK_ERROR' });
  });

  it('getAvatarImage maps a non-ok answer to the status-derived code (404 → NOT_FOUND)', async () => {
    globalThis.fetch = (async () => new Response('{}', { status: 404 })) as unknown as typeof globalThis.fetch;
    await expect(new AdminClient('https://admin.example.com').getAvatarImage('access-token', '/api/avatars/user-1?v=aa'))
      .rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
  });
});

describe('AdminClient POO-487/IDNC-02 r4 identity negotiation (colleague options + roster)', () => {
  const ROSTER_URL_MATCHER = '/api/client/product-spaces/space-a/collaboration-roster?';
  const OPTIONS_URL_MATCHER = '/api/client/product-spaces/space-a/colleague-options?';
  /** Every negotiated request carries the exact r4 literal (unknown values are
   * the admin side's deterministic 409, so the client must send ONLY this). */
  const R4_QUERY = 'clientEnterpriseContract=poo196-client-enterprise-r4';

  const r4RosterBody = {
    contractVersion: 'poo196-client-enterprise-r4',
    productSpaceId: '11111111-1111-4111-8111-111111111111',
    enterpriseName: '道客',
    viewerRole: 'member',
    totalActiveMembers: 1,
    members: [{
      userId: '22222222-2222-4222-8222-222222222222',
      displayName: '李明（道客）',
      avatarUrl: '/api/avatars/22222222-2222-4222-8222-222222222222?v=beef02',
      role: 'member',
      isSelf: false,
    }],
    nextCursor: null,
  };
  /** The frozen legacy shape: NO contractVersion, explicit null identity. */
  const legacyRosterBody = {
    productSpaceId: '11111111-1111-4111-8111-111111111111',
    enterpriseName: '道客',
    viewerRole: 'member',
    totalActiveMembers: 1,
    members: [{
      userId: '22222222-2222-4222-8222-222222222222',
      displayName: '李明',
      avatarUrl: null,
      role: 'member',
      isSelf: false,
    }],
    nextCursor: null,
  };

  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('listCollaborationRoster negotiates r4, parses the versioned envelope, and returns the contractVersion', async () => {
    mockJsonFetch(r4RosterBody);
    const client = new AdminClient('https://admin.example.com');
    const roster = await client.listCollaborationRoster('access-token', 'space-a', {});
    expect('contractVersion' in roster && roster.contractVersion).toBe('poo196-client-enterprise-r4');
    expect(roster.members[0]).toMatchObject({
      displayName: '李明（道客）',
      avatarUrl: '/api/avatars/22222222-2222-4222-8222-222222222222?v=beef02',
    });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toContain(ROSTER_URL_MATCHER);
    expect(fetchCalls[0]!.url).toContain(R4_QUERY);
  });

  it('listCollaborationRoster falls back to the frozen legacy schema when the old admin answers without contractVersion', async () => {
    mockJsonFetch(legacyRosterBody);
    const client = new AdminClient('https://admin.example.com');
    const roster = await client.listCollaborationRoster('access-token', 'space-a', {});
    expect('contractVersion' in roster).toBe(false);
    expect(roster.members[0]).toMatchObject({ displayName: '李明', avatarUrl: null });
    expect(fetchCalls[0]!.url).toContain(R4_QUERY);
  });

  it('listCollaborationRoster fails closed on an unknown contract version instead of downgrading to legacy', async () => {
    mockJsonFetch({ ...r4RosterBody, contractVersion: 'poo196-client-enterprise-r9' });
    await expect(new AdminClient('https://admin.example.com').listCollaborationRoster('access-token', 'space-a', {}))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
  });

  it('listColleagueOptions negotiates r4 and branches explicitly between the versioned and legacy envelopes', async () => {
    mockJsonFetch({
      contractVersion: 'poo196-client-enterprise-r4',
      sourceState: 'available',
      source: { enterpriseId: '33333333-3333-4333-8333-333333333333', name: '道客' },
      members: [{
        userId: '22222222-2222-4222-8222-222222222222',
        displayName: '王芳（道客）',
        avatarUrl: '/api/avatars/22222222-2222-4222-8222-222222222222?v=cafe01',
        projectState: 'joined',
      }],
      nextCursor: null,
    });
    const client = new AdminClient('https://admin.example.com');
    const options = await client.listColleagueOptions('access-token', 'space-a', {});
    expect('contractVersion' in options && options.contractVersion).toBe('poo196-client-enterprise-r4');
    expect(fetchCalls[0]!.url).toContain(OPTIONS_URL_MATCHER);
    expect(fetchCalls[0]!.url).toContain(R4_QUERY);

    mockJsonFetch({
      sourceState: 'none',
      source: null,
      members: [],
      nextCursor: null,
    });
    const legacy = await client.listColleagueOptions('access-token', 'space-a', {});
    expect('contractVersion' in legacy).toBe(false);
    // mockJsonFetch resets the capture per stub, so this is the second call's URL.
    expect(fetchCalls[0]!.url).toContain(R4_QUERY);
  });
});

describe('AdminClient POO-487 poo205 r4 negotiation (project members + organization colleagues)', () => {
  const MEMBERS_URL_MATCHER = '/api/client/organizations/org-1/projects/proj-1/members?';
  const COLLEAGUES_URL_MATCHER = '/api/client/organizations/org-1/colleagues?';
  /** Every negotiated request carries the exact r4 literal (unknown values are
   * the admin side's deterministic 409, so the client must send ONLY this). */
  const R4_QUERY = 'clientEnterpriseContract=poo196-client-enterprise-r4';
  /** The frozen legacy literal these poo205 routes announce — an OLD admin
   * answers it even when the request negotiated r4. */
  const R1_QUERY_VALUE = 'poo205-contract-r1';

  const r4MembersBody = {
    contractVersion: 'poo196-client-enterprise-r4',
    projectId: 'proj-1',
    members: [{
      accountId: 'acc-1',
      displayName: '李明（华东区组织）',
      role: 'member',
      createdAt: '2026-11-08T00:00:00.000Z',
      avatarUrl: '/api/avatars/acc-1?v=beef02',
    }],
  };
  /** The frozen r1 shape: the r1 version literal, NO avatarUrl key. */
  const legacyMembersBody = {
    contractVersion: R1_QUERY_VALUE,
    projectId: 'proj-1',
    members: [{
      accountId: 'acc-1',
      displayName: '李明',
      role: 'member',
      createdAt: '2026-11-08T00:00:00.000Z',
    }],
  };
  const r4ColleaguesBody = {
    contractVersion: 'poo196-client-enterprise-r4',
    organizationEnterpriseId: 'org-1',
    colleagues: [{
      accountId: 'acc-2',
      displayName: '王芳（华东区组织）',
      organizationRole: 'member',
      avatarUrl: '/api/avatars/acc-2?v=cafe01',
    }],
  };
  const legacyColleaguesBody = {
    contractVersion: R1_QUERY_VALUE,
    organizationEnterpriseId: 'org-1',
    colleagues: [{
      accountId: 'acc-2',
      displayName: '王芳',
      organizationRole: 'member',
    }],
  };

  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('listProjectMembers negotiates r4, parses the versioned envelope, and returns the contractVersion', async () => {
    mockJsonFetch(r4MembersBody);
    const client = new AdminClient('https://admin.example.com');
    const response = await client.listProjectMembers('access-token', 'org-1', 'proj-1');
    expect('contractVersion' in response && response.contractVersion).toBe('poo196-client-enterprise-r4');
    expect(response.members[0]).toMatchObject({
      displayName: '李明（华东区组织）',
      avatarUrl: '/api/avatars/acc-1?v=beef02',
    });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toContain(MEMBERS_URL_MATCHER);
    expect(fetchCalls[0]!.url).toContain(R4_QUERY);
  });

  it('listProjectMembers falls back to the frozen r1 schema when an old admin answers the legacy literal', async () => {
    mockJsonFetch(legacyMembersBody);
    const client = new AdminClient('https://admin.example.com');
    const response = await client.listProjectMembers('access-token', 'org-1', 'proj-1');
    expect('contractVersion' in response && response.contractVersion).toBe(R1_QUERY_VALUE);
    // The legacy wire never carries avatarUrl; the tolerant key reads null.
    expect(response.members[0]).toMatchObject({ displayName: '李明', avatarUrl: null });
    expect(fetchCalls[0]!.url).toContain(R4_QUERY);
  });

  it('listProjectMembers fails closed on an unknown contract version instead of downgrading to legacy', async () => {
    mockJsonFetch({ ...r4MembersBody, contractVersion: 'poo205-contract-r9' });
    await expect(new AdminClient('https://admin.example.com').listProjectMembers('access-token', 'org-1', 'proj-1'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
    mockJsonFetch({ ...legacyMembersBody, contractVersion: 'poo196-client-enterprise-r5' });
    await expect(new AdminClient('https://admin.example.com').listProjectMembers('access-token', 'org-1', 'proj-1'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
  });

  it('listOrganizationColleagues negotiates r4, falls back to r1, and fails closed on an unknown version', async () => {
    mockJsonFetch(r4ColleaguesBody);
    const client = new AdminClient('https://admin.example.com');
    const negotiated = await client.listOrganizationColleagues('access-token', 'org-1');
    expect('contractVersion' in negotiated && negotiated.contractVersion).toBe('poo196-client-enterprise-r4');
    expect(negotiated.colleagues[0]).toMatchObject({
      displayName: '王芳（华东区组织）',
      avatarUrl: '/api/avatars/acc-2?v=cafe01',
    });
    expect(fetchCalls[0]!.url).toContain(COLLEAGUES_URL_MATCHER);
    expect(fetchCalls[0]!.url).toContain(R4_QUERY);

    mockJsonFetch(legacyColleaguesBody);
    const legacy = await client.listOrganizationColleagues('access-token', 'org-1');
    expect('contractVersion' in legacy && legacy.contractVersion).toBe(R1_QUERY_VALUE);
    expect(legacy.colleagues[0]).toMatchObject({ displayName: '王芳', avatarUrl: null });
    expect(fetchCalls[0]!.url).toContain(R4_QUERY);

    mockJsonFetch({ ...r4ColleaguesBody, contractVersion: 'poo205-contract-r9' });
    await expect(client.listOrganizationColleagues('access-token', 'org-1'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
  });

  it('the roster MUTATIONS stay frozen legacy — no negotiation parameter on their wire', async () => {
    mockJsonFetch(legacyMembersBody);
    const client = new AdminClient('https://admin.example.com');
    await client.addProjectMembers('access-token', 'org-1', 'proj-1', { accountIds: ['acc-2'], role: 'member' });
    // The frozen mutation URL carries NO query string at all — the admin
    // answers the byte-identical legacy r1 body for it.
    expect(fetchCalls[0]!.url).toContain('/api/client/organizations/org-1/projects/proj-1/members');
    expect(fetchCalls[0]!.url).not.toContain('?');
  });
});

describe('AdminClient POO-624 poo205 r5 negotiation (organization projects list)', () => {
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  /** One r5 enterprise row: the r1 fields plus the r3/r4/r5 layers. */
  const r5ProjectsBody = {
    contractVersion: 'poo205-contract-r5',
    organizationEnterpriseId: 'org-1',
    projects: [{
      id: 'proj-1',
      organizationEnterpriseId: 'org-1',
      organizationProductSpaceId: 'space-1',
      name: '华东区资料库',
      createdByAccountId: 'acc-1',
      createdAt: '2026-11-08T00:00:00.000Z',
      updatedAt: '2026-11-08T00:00:00.000Z',
      myRole: 'member',
      memberCount: 5,
      fileEditPolicy: 'everyone',
      archivedAt: null,
      members: [
        { accountId: 'acc-1', displayName: '李明', avatarUrl: null },
        { accountId: 'acc-2', displayName: null, avatarUrl: null },
      ],
    }],
  };
  /** The frozen r1 body an OLD backend (含 r4-aware) answers to the unknown
   * r5 literal — no fileEditPolicy/archivedAt/members anywhere. */
  const legacyProjectsBody = {
    contractVersion: 'poo205-contract-r1',
    organizationEnterpriseId: 'org-1',
    projects: [{
      id: 'proj-1',
      organizationEnterpriseId: 'org-1',
      organizationProductSpaceId: 'space-1',
      name: '华东区资料库',
      createdByAccountId: 'acc-1',
      createdAt: '2026-11-08T00:00:00.000Z',
      updatedAt: '2026-11-08T00:00:00.000Z',
      myRole: 'member',
      memberCount: 5,
    }],
  };

  it('listProjects negotiates r5 on the wire and parses the r5 envelope (members preview served)', async () => {
    mockJsonFetch(r5ProjectsBody);
    const client = new AdminClient('https://admin.example.com');
    const response = await client.listProjects('access-token', 'org-1', 'r5');
    expect('contractVersion' in response && response.contractVersion).toBe('poo205-contract-r5');
    // The parse landed on the R5 branch — the row carries the r4 archive
    // stamp and the r5 members preview (the union's legacy branch rows type
    // without those keys, hence the explicit r5 row view).
    const r5Row = response.projects[0] as { archivedAt: unknown; members: Array<{ accountId: string; displayName: string | null }> };
    expect(r5Row.archivedAt).toBeNull();
    expect(r5Row.members).toHaveLength(2);
    expect(r5Row.members[0]).toMatchObject({ accountId: 'acc-1', displayName: '李明' });
    expect(r5Row.members[1]).toMatchObject({ accountId: 'acc-2', displayName: null });
    expect(fetchCalls[0]!.url).toContain('/api/client/organizations/org-1/projects?');
    expect(fetchCalls[0]!.url).toContain('clientProjectContract=poo205-contract-r5');
  });

  it('listProjects falls through to the frozen r1 branch when an old backend answers the legacy literal', async () => {
    mockJsonFetch(legacyProjectsBody);
    const client = new AdminClient('https://admin.example.com');
    const response = await client.listProjects('access-token', 'org-1', 'r5');
    expect('contractVersion' in response && response.contractVersion).toBe('poo205-contract-r1');
    // The frozen rows carry none of the negotiated layers — the trusted pm
    // service re-reads with 'r4' from here (补读兜底).
    expect('members' in (response.projects[0] ?? {})).toBe(false);
    expect('fileEditPolicy' in (response.projects[0] ?? {})).toBe(false);
    expect('archivedAt' in (response.projects[0] ?? {})).toBe(false);
    expect(fetchCalls[0]!.url).toContain('clientProjectContract=poo205-contract-r5');
  });

  it('listProjects fails closed on an unknown contract version (never downgraded)', async () => {
    mockJsonFetch({ ...r5ProjectsBody, contractVersion: 'poo205-contract-r9' });
    await expect(new AdminClient('https://admin.example.com').listProjects('access-token', 'org-1', 'r5'))
      .rejects.toMatchObject({ errorCode: 'SERVER_ERROR' });
  });
});

