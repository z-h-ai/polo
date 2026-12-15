import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import {
  chatTransferUploadOneFile,
  resetProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextAdminForTests,
  setProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
} from '../service'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'

/**
 * POO-373 — the chat-transfer upload's MIME inference. The tool path's three
 * callers (upload facade, RPC retry, session app-decision upload) pass NO
 * mime, so `chatTransferUploadOneFile` derives it from the asset name with
 * the SAME table the UI entry points use (`@polo-ai/shared/protocol`) —
 * otherwise the backend classifies the import `unsupported` and the file
 * page shows「仅存储」. Pinned here at the service seam (fake admin records
 * the createAsset/createUpload input) for:
 * - the table agreement with the UI (.md/.txt/.csv/.json/.pdf/.docx/.png),
 * - the unknown-extension default,
 * - an explicit caller mime winning verbatim,
 * - the replace (createUpload) mode carrying the same inference.
 */

const ACCOUNT_ID = 'account-mime'
const SPACE_ID = 'space-mime'
const PROJECT_ID = 'project-mime'
const WORKSPACE_ID = 'ws-mime'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-mime',
  name: 'Mime Project',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-mime' },
} as unknown as TrustedProductSpaceSummary

function makeDeps(): HandlerDeps<ISessionManager> {
  return {
    sessionManager: {
      getWorkspaces: () => [{ id: WORKSPACE_ID }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>
}

const ctx = (): RequestContext => ({ clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null })

const CAPS_BASE = {
  featureEnabled: true,
  role: 'member',
  canManage: false,
  canShare: true,
  library: { status: 'ready' },
  limits: { maxUploadBytes: 5 * 1024 * 1024, downloadUrlTtlSeconds: 60 },
}

/** The createAsset / createUpload inputs the fake admin received, in order. */
let createdInputs: Array<{ mode: 'create' | 'replace'; name?: string; mime?: string }> = []
let realFetch: typeof globalThis.fetch | null = null

function makeFakeAdmin(): unknown {
  const grant = (input: { sizeBytes: number; assetId: string }) => ({
    assetId: input.assetId,
    uploadId: 'up-mime',
    version: 1,
    uploadUrl: 'https://put.invalid/upload',
    method: 'PUT',
    requiredHeaders: { 'content-length': String(input.sizeBytes) },
    expiresAt: new Date().toISOString(),
    asset: {},
  })
  return {
    capabilities: async () => ({ ...CAPS_BASE }),
    createAsset: (_space: string, _project: string, input: { name: string; sizeBytes: number; mime?: string }) => {
      createdInputs.push({ mode: 'create', name: input.name, mime: input.mime })
      return grant({ sizeBytes: input.sizeBytes, assetId: `as-${input.name}` })
    },
    createUpload: (_space: string, _project: string, _assetId: string, input: { sizeBytes: number; mime?: string }) => {
      createdInputs.push({ mode: 'replace', mime: input.mime })
      return grant({ sizeBytes: input.sizeBytes, assetId: 'as-replace' })
    },
    completeUpload: (_space: string, _project: string, assetId: string) =>
      Promise.resolve({ published: true, asset: { id: assetId, name: assetId.replace(/^as-/, ''), currentVersion: 1 } }),
  }
}

function installFakePut(): void {
  realFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
    // Drain the request body like the facade suite's fake fetch — an
    // undrained stream leaves the PUT pipeline orphaned and it ENOENTs on
    // the fixture after afterEach removes it, poisoning the next test.
    if (init?.body && typeof (init.body as ReadableStream).getReader === 'function') {
      const reader = (init.body as ReadableStream<Uint8Array>).getReader()
      for (;;) {
        const { done } = await reader.read()
        if (done) break
      }
    }
    return { ok: true, status: 200, body: { cancel: async () => {} } }
  }) as unknown as typeof globalThis.fetch
}

function restorePut(): void {
  if (realFetch) globalThis.fetch = realFetch
  realFetch = null
}

async function uploadOne(fixtureRoot: string, name: string, overrides: { mime?: string; mode?: 'create' | 'replace' } = {}) {
  const bytes = 'content-bytes'
  const filePath = join(fixtureRoot, name)
  writeFileSync(filePath, bytes)
  const result = await chatTransferUploadOneFile(makeDeps(), ctx(), {
    workspaceId: WORKSPACE_ID,
    productSpaceId: SPACE_ID,
    projectId: PROJECT_ID,
    filePath,
    name,
    sizeBytes: bytes.length,
    checksumSha256: createHash('sha256').update(bytes).digest('hex'),
    mode: overrides.mode ?? 'create',
    // replace rides the CAS guard (createUpload requires expectedRevision ≥ 1).
    ...(overrides.mode === 'replace' ? { assetId: 'as-replace', expectedRevision: 3 } : {}),
    ...(overrides.mime !== undefined ? { mime: overrides.mime } : {}),
  })
  // The PUT is faked ok, so the call must complete — a refusal would mean
  // the mime assertions below inspect a grant that never reached the admin.
  expect(result.ok).toBe(true)
  return result
}

beforeEach(() => {
  createdInputs = []
  setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectContextActiveProductSpaceReaderForTests((accountId, productSpaceId) => {
    if (accountId !== ACCOUNT_ID || productSpaceId !== SPACE_ID) return null
    return ENTERPRISE_SPACE
  })
  setProjectContextAdminForTests(makeFakeAdmin() as never)
  installFakePut()
})

afterEach(() => {
  restorePut()
  setProjectContextAdminForTests(null)
  resetProjectContextActiveProductSpaceReaderForTests()
  setRuntimeActiveProductSpace(null)
  setRuntimeActiveProductSpaceAccount(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
})

describe('chatTransferUploadOneFile mime inference (POO-373)', () => {
  let fixtureRoot: string

  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(homedir(), '.polo-poo373-mime-'))
  })

  afterEach(() => {
    rmSync(fixtureRoot, { recursive: true, force: true })
  })

  it('a markdown plan infers mime=text/markdown — the「仅存储」defect case', async () => {
    await uploadOne(fixtureRoot, '方案R1.md')
    expect(createdInputs).toHaveLength(1)
    expect(createdInputs[0]).toMatchObject({ mode: 'create', name: '方案R1.md', mime: 'text/markdown' })
  })

  it('the table agrees with the UI entry points for common types', async () => {
    const expected: Array<[string, string]> = [
      ['notes.txt', 'text/plain'],
      ['table.csv', 'text/csv'],
      ['data.json', 'application/json'],
      ['spec.pdf', 'application/pdf'],
      ['合同.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['chart.png', 'image/png'],
    ]
    for (const [name, mime] of expected) {
      createdInputs = []
      await uploadOne(fixtureRoot, name)
      expect(createdInputs[0]).toMatchObject({ mode: 'create', name, mime })
    }
  })

  it('an unknown extension falls back to application/octet-stream', async () => {
    await uploadOne(fixtureRoot, 'artifact.weird')
    expect(createdInputs[0]).toMatchObject({ mode: 'create', mime: 'application/octet-stream' })
  })

  it('an explicit caller mime is used verbatim (never re-derived)', async () => {
    await uploadOne(fixtureRoot, 'explicit.md', { mime: 'application/x-custom' })
    expect(createdInputs[0]).toMatchObject({ mode: 'create', mime: 'application/x-custom' })
  })

  it('replace mode (createUpload) carries the same inferred mime', async () => {
    await uploadOne(fixtureRoot, 'replaced.md', { mode: 'replace' })
    expect(createdInputs).toHaveLength(1)
    expect(createdInputs[0]).toMatchObject({ mode: 'replace', mime: 'text/markdown' })
  })
})
