import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RequestContext, RpcServer } from '@polo-ai/server-core/transport'

import { resetPcUploadEngineForTests } from '../../../project-context/upload-engine'
import { registerProjectContextHandlers } from '../project-context'

/**
 * POO-385 review F3 — the `pc:prepareUpload` path fence. The handler runs
 * `validateFilePath` (the POO-330 read boundary: containment home ∪ temp +
 * the sensitive list, realpath resolved) BEFORE the streamed hash reads the
 * first byte, and a refusal answers the stable `pc_validation_error` with the
 * fence's own wording — never `pc_file_unreadable` (an unreadable SOURCE is a
 * different sentence) and never `pc_forbidden` (that means a share-capability
 * invalidation, PFC-09, in the renderer).
 */

type RpcHandler = (ctx: RequestContext, input: unknown) => Promise<unknown>

function createMockRpcServer() {
  const handlers = new Map<string, RpcHandler>()
  const server: RpcServer = {
    handle(channel: string, handler: unknown) {
      handlers.set(channel, handler as RpcHandler)
    },
    push() {},
    async invokeClient() {},
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  return { server, handlers }
}

const ctx = (): RequestContext => ({ clientId: 'c1', workspaceId: 'ws-1', webContentsId: null })

let tempDir: string

afterEach(async () => {
  resetPcUploadEngineForTests()
  if (tempDir) await rm(tempDir, { recursive: true, force: true })
})

async function prepare(rawInput: unknown): Promise<unknown> {
  const { server, handlers } = createMockRpcServer()
  registerProjectContextHandlers(server, {} as Parameters<typeof registerProjectContextHandlers>[1])
  const handler = handlers.get(RPC_CHANNELS.projectContext.PREPARE_UPLOAD)
  expect(handler).toBeDefined()
  return handler!(ctx(), rawInput)
}

describe('pc:prepareUpload path fence (POO-385 review F3)', () => {
  it('a path outside allowed directories (home ∪ temp) is refused with pc_validation_error BEFORE hashing', async () => {
    // Exists on macOS/Linux, realpath-resolves OUTSIDE home and tmpdir —
    // the containment check refuses it before any byte is read.
    const error = await prepare({ filePath: '/etc/hosts' }).then(
      () => null,
      (e: unknown) => e as { code?: string; message?: string },
    )
    expect(error).not.toBeNull()
    expect(error!.code).toBe('pc_validation_error')
    expect(error!.message).toContain('outside allowed directories')
  })

  it('a sensitive-list path (.env inside temp) is refused with pc_validation_error even though it is contained', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'pc-prepare-fence-'))
    const envPath = path.join(tempDir, '.env')
    await writeFile(envPath, 'SECRET=1', 'utf8')
    const error = await prepare({ filePath: envPath }).then(
      () => null,
      (e: unknown) => e as { code?: string; message?: string },
    )
    expect(error).not.toBeNull()
    expect(error!.code).toBe('pc_validation_error')
    expect(error!.message).toContain('sensitive files')
  })

  it('an ordinary file inside temp passes the fence and the streamed prepare still answers', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'pc-prepare-fence-'))
    const filePath = path.join(tempDir, 'report.md')
    await writeFile(filePath, '# ok', 'utf8')
    const prepared = (await prepare({ filePath })) as { sizeBytes: number; checksumSha256: string }
    expect(prepared.sizeBytes).toBe(4)
    expect(prepared.checksumSha256).toMatch(/^[0-9a-f]{64}$/)
  })
})
