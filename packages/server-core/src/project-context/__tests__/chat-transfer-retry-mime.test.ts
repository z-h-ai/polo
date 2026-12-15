import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RequestContext, RpcServer } from '@polo-ai/server-core/transport'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import {
  resetProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextAdminForTests,
  setProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
} from '../service'
import { registerChatTransferJob, resetChatTransferRegistryForTests, resolveChatTransferJob, type ChatTransferItem } from '../chat-transfer-registry'
import { registerProjectContextHandlers } from '../../handlers/rpc/project-context'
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
 * POO-373 (CUF-08, review P2-2) — the chatTransfer RETRY channel (the RPC
 * retry seam, handlers/rpc/project-context.ts) passes NO mime per item, so
 * the upload request the fake admin receives must carry the SERVICE-INFERRED
 * mime (same table as the UI entry). Driven through the REAL channel
 * handler: a terminal job with a failed item is registered, RETRY starts the
 * detached pass, and the pass uploads through chatTransferUploadOneFile.
 */

const ACCOUNT_ID = 'account-retry-mime'
const SPACE_ID = 'space-retry-mime'
const PROJECT_ID = 'project-retry-mime'
const WORKSPACE_ID = 'ws-retry-mime'
const SESSION_ID = 'sess-retry-mime'
const JOB_ID = 'ct-retry-mime'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-retry-mime',
  name: 'Retry Mime Project',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-retry-mime' },
} as unknown as TrustedProductSpaceSummary

const CAPS_BASE = {
  featureEnabled: true,
  role: 'member',
  canManage: false,
  canShare: true,
  library: { status: 'ready' },
  limits: { maxUploadBytes: 5 * 1024 * 1024, downloadUrlTtlSeconds: 60 },
}

let createdInputs: Array<{ mode: 'create' | 'replace'; name?: string; mime?: string }> = []
let realFetch: typeof globalThis.fetch | null = null

function makeDeps(): HandlerDeps<ISessionManager> {
  return {
    sessionManager: {
      getSessions: () => [
        { id: SESSION_ID, name: 'retry session', accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID },
      ],
      getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: '/tmp', name: 'WS' }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>
}

function makeFakeAdmin(): unknown {
  return {
    capabilities: async () => ({ ...CAPS_BASE }),
    createAsset: (_space: string, _project: string, input: { name: string; sizeBytes: number; mime?: string }) => {
      createdInputs.push({ mode: 'create', name: input.name, mime: input.mime })
      return {
        assetId: `as-${input.name}`,
        uploadId: 'up-retry',
        version: 1,
        uploadUrl: 'https://put.invalid/upload',
        method: 'PUT',
        requiredHeaders: { 'content-length': String(input.sizeBytes) },
        expiresAt: new Date().toISOString(),
        asset: {},
      }
    },
    createUpload: (_space: string, _project: string, _assetId: string, input: { sizeBytes: number; mime?: string }) => {
      createdInputs.push({ mode: 'replace', mime: input.mime })
      return {
        assetId: 'as-replace',
        uploadId: 'up-replace',
        version: 2,
        uploadUrl: 'https://put.invalid/upload',
        method: 'PUT',
        requiredHeaders: { 'content-length': String(input.sizeBytes) },
        expiresAt: new Date().toISOString(),
        asset: {},
      }
    },
    completeUpload: (_space: string, _project: string, assetId: string) =>
      Promise.resolve({ published: true, asset: { id: assetId, name: assetId.replace(/^as-/, ''), currentVersion: 1 } }),
  }
}

async function waitFor(predicate: () => boolean, deadlineMs = 2000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > deadlineMs) throw new Error('waitFor: condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('chatTransfer RETRY channel carries the inferred mime (POO-373 review P2-2)', () => {
  let fixtureRoot: string
  let handlers: Map<string, (ctx: RequestContext, input: unknown) => Promise<unknown>>
  let filePath: string

  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(homedir(), '.polo-poo373-retry-'))
    createdInputs = []
    const bytes = 'retry-bytes'
    filePath = join(fixtureRoot, 'retry.md')
    writeFileSync(filePath, bytes)
    const now = Date.now()
    const item: ChatTransferItem = {
      id: 'it-1',
      sourcePath: filePath,
      name: 'retry.md',
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      status: 'failed',
      reason: 'service_unavailable',
      isUserAttachment: false,
    }
    registerChatTransferJob({
      jobId: JOB_ID,
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      sessionTitle: '重试核对面',
      items: [item],
      controller: new AbortController(),
      createdAt: now,
      expiresAt: now + 60_000,
      state: 'terminal',
    })
    // Fence + space + admin + a no-op broadcast server, then register the
    // REAL handlers and grab the RETRY channel handler.
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setProjectContextActiveProductSpaceReaderForTests((accountId, productSpaceId) => {
      if (accountId !== ACCOUNT_ID || productSpaceId !== SPACE_ID) return null
      return ENTERPRISE_SPACE
    })
    setProjectContextAdminForTests(makeFakeAdmin() as never)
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
    const mockServer: RpcServer = {
      handle(channel: string, handler: unknown) {
        handlers.set(channel, handler as (ctx: RequestContext, input: unknown) => Promise<unknown>)
      },
      push() {},
      async invokeClient() {},
      hasClientCapability() { return false },
      findClientsWithCapability() { return [] },
    }
    handlers = new Map()
    registerProjectContextHandlers(mockServer, makeDeps())
  })

  afterEach(() => {
    if (realFetch) globalThis.fetch = realFetch
    realFetch = null
    setProjectContextAdminForTests(null)
    resetProjectContextActiveProductSpaceReaderForTests()
    resetChatTransferRegistryForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    rmSync(fixtureRoot, { recursive: true, force: true })
  })

  it('the retry pass uploads the failed item with the SERVICE-INFERRED mime (caller passes none)', async () => {
    const retry = handlers.get(RPC_CHANNELS.chatTransfer.RETRY)
    expect(retry).toBeDefined()
    const ctx: RequestContext = { clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null }
    const outcome = await retry!(ctx, { sessionId: SESSION_ID, transferId: JOB_ID })
    expect(outcome).toEqual({ status: 'started' })

    // The detached pass uploads the item — wait for the fake admin call AND
    // for the item to land, so the pass is fully settled before afterEach
    // restores the real fetch (an in-flight PUT would otherwise race it).
    await waitFor(() => createdInputs.length > 0)
    await waitFor(() => {
      const item = resolveChatTransferJob(JOB_ID)?.items[0]
      return item !== undefined && item.status !== 'pending' && item.status !== 'uploading'
    })
    expect(createdInputs).toHaveLength(1)
    expect(createdInputs[0]).toMatchObject({ mode: 'create', name: 'retry.md', mime: 'text/markdown' })
  })
})
