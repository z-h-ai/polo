import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { AdminClient } from '../client.ts';

/**
 * POO-261 C2: the fourteen new project-context client methods (fact sources,
 * entry family, facts page, digest) — every request rides the GENERATED
 * contract schema (parse before send, unknown keys dropped), every path hangs
 * off /api/project-context/{productSpaceId} with the projectId query, and the
 * entry-family bodies land on the admin route dirs verbatim.
 */

let originalFetch: typeof globalThis.fetch;
let fetchCalls: Array<{ url: string; init?: RequestInit }> = [];

const ENTRY_DTO = {
  id: 'entry-1',
  title: '结论',
  bodyPreview: '结',
  body: '结论正文',
  source: { kind: 'session', title: '周会' },
  sourceNotice: null,
  status: 'active',
  revision: 2,
  version: 3,
  createdById: 'user-1',
  createdByName: '张三',
  createdAt: '2026-01-01T00:00:00.000Z',
  lastEditedById: null,
  lastEditedByName: null,
  lastEditedAt: '2026-01-01T00:00:00.000Z',
  archivedAt: null,
  archivedById: null,
  archivedByName: null,
  trashedAt: null,
  trashExpiresAt: null,
  deletedById: null,
  deletedByName: null,
};

function entryMutationResponse() {
  return { entry: ENTRY_DTO };
}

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

function lastCall(): { url: URL; init?: RequestInit } {
  const call = fetchCalls[fetchCalls.length - 1]!;
  return { url: new URL(call.url), init: call.init };
}

function parseBody(init?: RequestInit): unknown {
  if (!init || init.body === undefined) return undefined;
  return JSON.parse(String(init.body));
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  fetchCalls = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const TOKEN = 'token';
const SPACE = 'space-1';
const PROJECT = 'prj_abc';
const ENTRY = 'entry-1';

describe('AdminClient POO-261 entry-family methods', () => {
  it('createProjectContextEntry POSTs /entries with the contract-parsed body and projectId query', async () => {
    mockOkJson(entryMutationResponse());
    const client = new AdminClient('https://admin.example.com');
    await client.createProjectContextEntry(TOKEN, SPACE, PROJECT, {
      title: '结论',
      body: '正文',
      source: { kind: 'session', title: null },
    });
    const { url, init } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/entries');
    expect(init?.method).toBe('POST');
    expect(parseBody(init)).toEqual({
      title: '结论',
      body: '正文',
      source: { kind: 'session', title: null },
    });
    expect(url.searchParams.get('projectId')).toBe(PROJECT);
  });

  it('createProjectContextEntry fails closed on unknown keys (strict contract parse)', async () => {
    mockOkJson(entryMutationResponse());
    const client = new AdminClient('https://admin.example.com');
    let threw = false;
    try {
      await client.createProjectContextEntry(TOKEN, SPACE, PROJECT, {
        title: '结论',
        body: '正文',
        source: null,
        sneaky: 'rejected',
      } as never);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(fetchCalls).toHaveLength(0);
  });

  it('getProjectContextEntry GETs /entries/{entryId}', async () => {
    mockOkJson(entryMutationResponse());
    const client = new AdminClient('https://admin.example.com');
    await client.getProjectContextEntry(TOKEN, SPACE, PROJECT, ENTRY);
    const { url, init } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/entries/entry-1');
    expect(init?.method).toBe('GET');
    expect(url.searchParams.get('projectId')).toBe(PROJECT);
  });

  it('updateProjectContextEntry PATCHes /entries/{entryId} with the whole-replacement body', async () => {
    mockOkJson(entryMutationResponse());
    const client = new AdminClient('https://admin.example.com');
    await client.updateProjectContextEntry(TOKEN, SPACE, PROJECT, ENTRY, {
      expectedRevision: 2,
      title: '新标题',
      body: '新正文',
      source: { kind: 'asset', assetId: 'asset-1', version: 3 },
    });
    const { url, init } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/entries/entry-1');
    expect(init?.method).toBe('PATCH');
    expect(parseBody(init)).toEqual({
      expectedRevision: 2,
      title: '新标题',
      body: '新正文',
      source: { kind: 'asset', assetId: 'asset-1', version: 3 },
    });
  });

  it('deleteProjectContextEntry DELETEs /entries/{entryId} with the CAS body', async () => {
    mockOkJson(entryMutationResponse());
    const client = new AdminClient('https://admin.example.com');
    await client.deleteProjectContextEntry(TOKEN, SPACE, PROJECT, ENTRY, { expectedRevision: 3 });
    const { url, init } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/entries/entry-1');
    expect(init?.method).toBe('DELETE');
    expect(parseBody(init)).toEqual({ expectedRevision: 3 });
  });

  it('listProjectContextEntryVersions GETs /entries/{entryId}/versions', async () => {
    mockOkJson({ currentVersion: 3, versions: [] });
    const client = new AdminClient('https://admin.example.com');
    await client.listProjectContextEntryVersions(TOKEN, SPACE, PROJECT, ENTRY);
    const { url, init } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/entries/entry-1/versions');
    expect(init?.method).toBe('GET');
  });

  it('getProjectContextEntryVersion GETs /entries/{entryId}/versions/{version}', async () => {
    mockOkJson({
      version: {
        version: 2,
        kind: 'edit',
        title: '旧标题',
        bodyPreview: '旧',
        body: '旧正文',
        source: null,
        restoredFromVersion: null,
        createdById: 'user-1',
        createdByName: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    });
    const client = new AdminClient('https://admin.example.com');
    await client.getProjectContextEntryVersion(TOKEN, SPACE, PROJECT, ENTRY, 2);
    const { url } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/entries/entry-1/versions/2');
  });

  it('restoreProjectContextEntryVersion POSTs /entries/{entryId}/restore-version', async () => {
    mockOkJson(entryMutationResponse());
    const client = new AdminClient('https://admin.example.com');
    await client.restoreProjectContextEntryVersion(TOKEN, SPACE, PROJECT, ENTRY, {
      expectedRevision: 4,
      version: 2,
    });
    const { url, init } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/entries/entry-1/restore-version');
    expect(init?.method).toBe('POST');
    expect(parseBody(init)).toEqual({ expectedRevision: 4, version: 2 });
  });

  it('archive / unarchive / restore POST the CAS body to their route dirs', async () => {
    mockOkJson(entryMutationResponse());
    const client = new AdminClient('https://admin.example.com');
    await client.archiveProjectContextEntry(TOKEN, SPACE, PROJECT, ENTRY, { expectedRevision: 5 });
    expect(lastCall().url.pathname).toBe('/api/project-context/space-1/entries/entry-1/archive');
    expect(parseBody(lastCall().init)).toEqual({ expectedRevision: 5 });
    await client.unarchiveProjectContextEntry(TOKEN, SPACE, PROJECT, ENTRY, { expectedRevision: 6 });
    expect(lastCall().url.pathname).toBe('/api/project-context/space-1/entries/entry-1/unarchive');
    await client.restoreProjectContextEntry(TOKEN, SPACE, PROJECT, ENTRY, { expectedRevision: 7 });
    expect(lastCall().url.pathname).toBe('/api/project-context/space-1/entries/entry-1/restore');
    expect(lastCall().init?.method).toBe('POST');
  });

  it('listRelatedProjectContextEntries POSTs /entries/related with the bounded request', async () => {
    mockOkJson({ related: [] });
    const client = new AdminClient('https://admin.example.com');
    await client.listRelatedProjectContextEntries(TOKEN, SPACE, PROJECT, {
      title: '结论',
      body: '',
      excludeEntryId: ENTRY,
    });
    const { url, init } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/entries/related');
    expect(init?.method).toBe('POST');
    expect(parseBody(init)).toEqual({ title: '结论', body: '', excludeEntryId: ENTRY });
  });
});

describe('AdminClient POO-261 reads (versions / facts / digest)', () => {
  it('getProjectContextAssetVersions GETs /assets/{assetId}/versions', async () => {
    mockOkJson({ currentVersion: 3, versions: [] });
    const client = new AdminClient('https://admin.example.com');
    await client.getProjectContextAssetVersions(TOKEN, SPACE, PROJECT, 'asset-1');
    const { url, init } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/assets/asset-1/versions');
    expect(init?.method).toBe('GET');
    expect(url.searchParams.get('projectId')).toBe(PROJECT);
  });

  it('listProjectContextFacts encodes only the defined filters and keeps one query mark', async () => {
    mockOkJson({ items: [] });
    const client = new AdminClient('https://admin.example.com');
    await client.listProjectContextFacts(TOKEN, SPACE, PROJECT, {
      view: 'trash',
      kind: 'entries',
      q: '定稿',
      limit: 50,
      cursor: 'c1',
    });
    const { url } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/facts');
    expect((url.toString().match(/\?/g) ?? []).length).toBe(1);
    expect(url.searchParams.get('view')).toBe('trash');
    expect(url.searchParams.get('kind')).toBe('entries');
    expect(url.searchParams.get('q')).toBe('定稿');
    expect(url.searchParams.get('limit')).toBe('50');
    expect(url.searchParams.get('cursor')).toBe('c1');
    expect(url.searchParams.get('projectId')).toBe(PROJECT);
  });

  it('listProjectContextFacts omits undefined filters', async () => {
    mockOkJson({ items: [] });
    const client = new AdminClient('https://admin.example.com');
    await client.listProjectContextFacts(TOKEN, SPACE, PROJECT, {});
    const { url } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/facts');
    expect([...url.searchParams.keys()].sort()).toEqual(['projectId']);
  });

  it('getProjectContextDigest GETs /digest', async () => {
    mockOkJson({
      ready: false,
      fileCount: 2,
      factFileCount: 1,
      factCount: 0,
      overview: '',
      fileNames: ['a.txt'],
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    const client = new AdminClient('https://admin.example.com');
    const digest = await client.getProjectContextDigest(TOKEN, SPACE, PROJECT);
    const { url } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/digest');
    expect(url.searchParams.get('projectId')).toBe(PROJECT);
    expect(digest.ready).toBe(false);
    expect(digest.fileNames).toEqual(['a.txt']);
  });
});

describe('AdminClient POO-261 passthrough fields on legacy methods', () => {
  it('listProjectContextAssets forwards factSource as a query param', async () => {
    mockOkJson({ assets: [], canManage: true });
    const client = new AdminClient('https://admin.example.com');
    await client.listProjectContextAssets(TOKEN, SPACE, PROJECT, { factSource: 'true' });
    const { url } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/assets');
    expect(url.searchParams.get('factSource')).toBe('true');
    expect((url.toString().match(/\?/g) ?? []).length).toBe(1);
  });

  it('absent factSource stays out of the list query', async () => {
    mockOkJson({ assets: [], canManage: true });
    const client = new AdminClient('https://admin.example.com');
    await client.listProjectContextAssets(TOKEN, SPACE, PROJECT, { view: 'active' });
    expect(lastCall().url.searchParams.has('factSource')).toBe(false);
  });

  it('getProjectContextRead forwards offset and parses the paged shape', async () => {
    mockOkJson({
      kind: 'text',
      version: 3,
      name: 'a.txt',
      layer: 'fact',
      content: '续读内容',
      nextOffset: 2048,
    });
    const client = new AdminClient('https://admin.example.com');
    const page = await client.getProjectContextRead(TOKEN, SPACE, PROJECT, 'asset-1', undefined, 1024);
    const { url } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/assets/asset-1/read');
    expect(url.searchParams.get('offset')).toBe('1024');
    expect('nextOffset' in page ? page.nextOffset : null).toBe(2048);
  });

  it('getProjectContextRead without offset keeps the frozen legacy parse', async () => {
    mockOkJson({ kind: 'text', version: 3, content: '全文', truncated: false });
    const client = new AdminClient('https://admin.example.com');
    const read = await client.getProjectContextRead(TOKEN, SPACE, PROJECT, 'asset-1');
    expect(lastCall().url.searchParams.has('offset')).toBe(false);
    expect('truncated' in read ? read.truncated : null).toBe(false);
  });

  it('searchProjectContextAssets forwards scope and parses the scoped shape', async () => {
    mockOkJson({
      degraded: false,
      scope: 'facts',
      hits: [
        {
          kind: 'entry',
          layer: 'fact',
          entryId: ENTRY,
          version: 3,
          title: '结论',
          body: '结论正文',
          score: 0.9,
        },
      ],
    });
    const client = new AdminClient('https://admin.example.com');
    const scoped = await client.searchProjectContextAssets(TOKEN, SPACE, PROJECT, {
      q: '结论',
      scope: 'facts',
    });
    const { url } = lastCall();
    expect(url.pathname).toBe('/api/project-context/space-1/search');
    expect(url.searchParams.get('scope')).toBe('facts');
    const hits = 'scope' in scoped ? scoped.hits : [];
    expect(hits[0]?.kind).toBe('entry');
  });

  it('searchProjectContextAssets without scope keeps the frozen legacy parse', async () => {
    mockOkJson({ degraded: false, hits: [] });
    const client = new AdminClient('https://admin.example.com');
    const legacy = await client.searchProjectContextAssets(TOKEN, SPACE, PROJECT, { q: '结论' });
    expect(lastCall().url.searchParams.has('scope')).toBe(false);
    expect('degraded' in legacy).toBe(true);
    expect('scope' in legacy).toBe(false);
  });
});
