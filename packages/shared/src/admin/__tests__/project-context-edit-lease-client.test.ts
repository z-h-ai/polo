import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdminClient } from '../client.ts';
import { AdminError } from '../types.ts';
import {
  resetDeviceIdentityForTests,
} from '../../device-identity.ts';

/**
 * POO-450 U3 (POL-403): the asset edit lease client methods — the three
 * command endpoints (acquire / renew / release, all carrying the device
 * identity headers and the projectId query), the `includeEditLease` optional
 * detail parameter, and the 409 holder annex (`details.editLease`) surviving
 * the error parse chain. Success parses ride the GENERATED contract schemas;
 * the frozen old shape (no `editLease` key) must keep strict-parsing.
 */

let originalFetch: typeof globalThis.fetch;
let fetchCalls: Array<{ url: string; init?: RequestInit }> = [];

const TOKEN = 'token';
const SPACE = 'space-1';
const PROJECT = 'prj_abc';
const ASSET = 'asset-9';

const LEASE_DTO = {
  holderUserId: 'user-1',
  holderDisplayName: '苏晴',
  holderDeviceName: 'MacBook Pro · macOS',
  acquiredAt: '2026-12-21T08:00:00.000Z',
  expiresAt: '2026-12-21T08:05:00.000Z',
};

function mockOkJson(responseBody: unknown) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    fetchCalls.push({ url, init });
    return new Response(JSON.stringify(responseBody), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
}

function mockStatusJson(status: number, responseBody: unknown) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    fetchCalls.push({ url, init });
    return new Response(typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
}

function lastCall(): { url: URL; init?: RequestInit } {
  const call = fetchCalls[fetchCalls.length - 1]!;
  return { url: new URL(call.url), init: call.init };
}

function parseBody(init?: RequestInit): unknown {
  if (!init || init.body === undefined) return undefined;
  return JSON.parse(String(init.body));
}

function headerValue(init: RequestInit | undefined, name: string): string | undefined {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  return headers[name];
}

let configDir: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  fetchCalls = [];
  // The lease commands declare the device identity headers, which mints the
  // identity file — pin it to a throwaway config dir (device-identity.test.ts
  // pattern) so the suite never touches the real ~/.polo-ai.
  previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
  configDir = mkdtempSync(join(tmpdir(), 'polo-edit-lease-client-'));
  process.env.POLO_AI_CONFIG_DIR = configDir;
  resetDeviceIdentityForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
  resetDeviceIdentityForTests();
  rmSync(configDir, { recursive: true, force: true });
});

describe('AdminClient POO-450 edit-lease commands', () => {
  it('acquire POSTs /assets/{assetId}/edit-lease with the projectId query, an empty body and the device identity headers', async () => {
    mockOkJson({ lease: LEASE_DTO });
    const client = new AdminClient('https://admin.example.com');
    const result = await client.acquireProjectContextEditLease(TOKEN, SPACE, PROJECT, ASSET);
    expect(result).toEqual({ lease: LEASE_DTO });
    const { url, init } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/assets/asset-9/edit-lease');
    expect(init?.method).toBe('POST');
    expect(parseBody(init)).toEqual({});
    expect(url.searchParams.get('projectId')).toBe(PROJECT);
    expect(headerValue(init, 'x-polo-device-id')).toBeTruthy();
    expect(headerValue(init, 'x-polo-device-name')).toBeTruthy();
  });

  it('renew POSTs /assets/{assetId}/edit-lease/renew under the project scope', async () => {
    mockOkJson({ lease: { ...LEASE_DTO, expiresAt: '2026-12-21T08:30:00.000Z' } });
    const client = new AdminClient('https://admin.example.com');
    const result = await client.renewProjectContextEditLease(TOKEN, SPACE, PROJECT, ASSET);
    expect(result.lease!.expiresAt).toBe('2026-12-21T08:30:00.000Z');
    const { url, init } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/assets/asset-9/edit-lease/renew');
    expect(init?.method).toBe('POST');
    expect(parseBody(init)).toEqual({});
    expect(url.searchParams.get('projectId')).toBe(PROJECT);
    expect(headerValue(init, 'x-polo-device-id')).toBeTruthy();
  });

  it('release DELETEs /assets/{assetId}/edit-lease and answers { released }', async () => {
    mockOkJson({ released: true });
    const client = new AdminClient('https://admin.example.com');
    const result = await client.releaseProjectContextEditLease(TOKEN, SPACE, PROJECT, ASSET);
    expect(result).toEqual({ released: true });
    const { url, init } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/assets/asset-9/edit-lease');
    expect(init?.method).toBe('DELETE');
    expect(url.searchParams.get('projectId')).toBe(PROJECT);
  });

  it('surfaces the 409 pc_edit_lease_held code WITH the valid holder annex from details.editLease', async () => {
    mockStatusJson(409, {
      error: 'pc_edit_lease_held',
      message: 'Someone else is editing this file',
      details: { editLease: LEASE_DTO },
    });
    const client = new AdminClient('https://admin.example.com');
    const error = await client.acquireProjectContextEditLease(TOKEN, SPACE, PROJECT, ASSET).then(
      () => null,
      (e: unknown) => e,
    ) as AdminError;
    expect(error).toBeInstanceOf(AdminError);
    expect(error.errorCode).toBe('pc_edit_lease_held');
    expect(error.status).toBe(409);
    expect(error.details?.editLease).toEqual(LEASE_DTO);
  });

  it('drops an off-contract holder annex (the client never trusts a loose body about WHO holds)', async () => {
    mockStatusJson(409, {
      error: 'pc_edit_lease_held',
      message: 'Someone else is editing this file',
      details: { editLease: { holderUserId: 'user-2', sneaky: 'rejected' } },
    });
    const client = new AdminClient('https://admin.example.com');
    const error = await client.renewProjectContextEditLease(TOKEN, SPACE, PROJECT, ASSET).then(
      () => null,
      (e: unknown) => e,
    ) as AdminError;
    expect(error.errorCode).toBe('pc_edit_lease_held');
    expect(error.details?.editLease).toBeUndefined();
  });

  it('a body-less 404 (an admin predating POL-403) surfaces the status-derived NOT_FOUND', async () => {
    mockStatusJson(404, '<html>404</html>');
    const client = new AdminClient('https://admin.example.com');
    const error = await client.releaseProjectContextEditLease(TOKEN, SPACE, PROJECT, ASSET).then(
      () => null,
      (e: unknown) => e,
    ) as AdminError;
    expect(error.status).toBe(404);
    expect(error.errorCode).toBe('NOT_FOUND');
    expect(error.codeFromStatus).toBe(true);
  });
});

describe('AdminClient getProjectContextAsset includeEditLease (POO-450 U3 / PEL-08)', () => {
  // A minimal but contract-complete asset: every REQUIRED PcAssetDto key.
  const ASSET_DTO = {
    id: ASSET,
    name: '方案.md',
    uploaderUserId: 'user-1',
    uploaderDisplayName: '苏晴',
    source: { kind: 'file', note: null },
    status: 'active',
    currentVersion: 3,
    revision: 7,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    current: {
      version: 3,
      sizeBytes: 1024,
      mime: 'text/markdown',
      checksumSha256: 'a'.repeat(64),
      createdAt: '2026-12-20T00:00:00.000Z',
      createdById: 'user-1',
      processing: 'indexed',
      confirmedAt: null,
      confirmedByUserId: null,
    },
  };

  it('without the option the request carries NO includeEditLease parameter and the OLD shape (no editLease key) still strict-parses', async () => {
    mockOkJson({ asset: ASSET_DTO });
    const client = new AdminClient('https://admin.example.com');
    const result = await client.getProjectContextAsset(TOKEN, SPACE, PROJECT, ASSET);
    expect(result.asset.id).toBe(ASSET);
    expect((result.asset as Record<string, unknown>).editLease).toBeUndefined();
    const { url } = lastCall();
    expect(url.searchParams.get('projectId')).toBe(PROJECT);
    expect(url.searchParams.get('includeEditLease')).toBeNull();
  });

  it('with the option the request rides includeEditLease=true and the augmented shape parses', async () => {
    mockOkJson({ asset: { ...ASSET_DTO, editLease: LEASE_DTO } });
    const client = new AdminClient('https://admin.example.com');
    const result = await client.getProjectContextAsset(TOKEN, SPACE, PROJECT, ASSET, { includeEditLease: true });
    expect(result.asset.editLease).toEqual(LEASE_DTO);
    const { url } = lastCall();
    expect(url.searchParams.get('includeEditLease')).toBe('true');
    expect(url.searchParams.get('projectId')).toBe(PROJECT);
  });

  it('with the option a null editLease (no valid marker) parses', async () => {
    mockOkJson({ asset: { ...ASSET_DTO, editLease: null } });
    const client = new AdminClient('https://admin.example.com');
    const result = await client.getProjectContextAsset(TOKEN, SPACE, PROJECT, ASSET, { includeEditLease: true });
    expect(result.asset.editLease).toBeNull();
  });
});
