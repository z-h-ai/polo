/**
 * POO-318 — the REAL BUILT worker chunk, end to end.
 *
 * `files.extract-document-text.worker.test.ts` proves the real-thread
 * mechanics against a fixture worker; THIS file loads the actual esbuild
 * artifact (`apps/electron/dist/document-text-worker.cjs`, markitdown-js
 * bundled in) through the handler's `resolveScript` seam, so a green run here
 * means: the chunk exists, is loadable as a worker, its markitdown-js bundle
 * converts a real file, and the closed-status mapping receives the reply.
 *
 * It skips when the chunk has not been built yet — the production gate that
 * FAILS CLOSED on a missing chunk is
 * `scripts/assert-production-electron-output.ts` (run at the electron:build
 * tail via --require-output), not this suite.
 *
 * Run per-file:
 * `bun test ./packages/server-core/src/handlers/rpc/files.extract-document-text.worker-bundle.test.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { EXTRACT_DOCUMENT_TEXT_LIMITS, documentTextWorkerFactory } from './files'

const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..', '..')
const CHUNK_PATH = join(REPO_ROOT, 'apps', 'electron', 'dist', 'document-text-worker.cjs')
const chunkExists = existsSync(CHUNK_PATH)

// Register the handlers under test (same harness as the other suites).
const routes = new Map<string, (ctx: unknown, ...args: unknown[]) => Promise<unknown>>()
const fakeServer = { handle: (channel: string, handler: (ctx: unknown, ...args: unknown[]) => Promise<unknown>) => { routes.set(channel, handler) } } as unknown as RpcServer
const fakeDeps = {
  platform: { logger: { debug() {}, info() {}, warn() {}, error() {} } },
} as unknown as HandlerDeps

const { registerFilesHandlers } = await import('./files')
registerFilesHandlers(fakeServer, fakeDeps)
const handler = routes.get(RPC_CHANNELS.file.EXTRACT_DOCUMENT_TEXT)!
if (!handler) throw new Error('extractDocumentText handler not registered')

const ctx = { workspaceId: undefined, webContentsId: undefined }
const extract = (path: string) => handler(ctx, path) as Promise<{ status: string; text?: string; truncated?: boolean }>

// validateFilePath containment: the REAL home spelling (修复批五 pattern).
const dir = join(realpathSync.native(homedir()), `poo318-test-chunk-${process.pid}-${Date.now()}`)

const realResolveScript = documentTextWorkerFactory.resolveScript
const realTimeoutMs = EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs

beforeEach(() => {
  mkdirSync(dir, { recursive: true })
  documentTextWorkerFactory.resolveScript = () => CHUNK_PATH
  EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs = 20_000
})

afterEach(() => {
  documentTextWorkerFactory.resolveScript = realResolveScript
  EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs = realTimeoutMs
  rmSync(dir, { recursive: true, force: true })
})

describe('file:extract-document-text on the REAL built worker chunk', () => {
  it.skipIf(!chunkExists)('converts a small markdown file through the bundled markitdown-js', async () => {
    const path = join(dir, '需求说明.md')
    writeFileSync(path, '# POO-318\n\nworker 正文内容\n')
    const result = await extract(path)
    expect(result.status).toBe('ok')
    expect(result.text).toContain('worker 正文内容')
    expect(result.truncated).toBe(false)
  })

  it.skipIf(!chunkExists)('maps an EMPTY conversion result onto the closed status set', async () => {
    // Empirical markitdown-js 0.0.14 surfaces, probed against the REAL
    // library: an unsupported extension THROWS ('No suitable converter
    // found' → the worker answers { ok: false } → 'failed'), while a
    // supported extension with an EMPTY file answers '' — the main process
    // maps the empty body onto 'unsupported'.
    const path = join(dir, '空文件.txt')
    writeFileSync(path, '')
    const result = await extract(path)
    expect(result.status).toBe('unsupported')
    expect(result.text).toBeUndefined()
  })

  it.skipIf(!chunkExists)('maps a real converter throw onto failed — the raw error never leaves', async () => {
    const path = join(dir, '旧格式.doc')
    writeFileSync(path, 'legacy binary bytes that are not a real .doc')
    const result = await extract(path)
    expect(result.status).toBe('failed')
    expect(JSON.stringify(result)).not.toContain('No suitable converter')
  })

  it.skipIf(chunkExists)('fails explicitly when the chunk is missing (no silent in-process fallback)', async () => {
    // Without the built chunk the DEFAULT resolveScript in source context
    // throws the explicit path error — surfaced as 'failed', never as an
    // in-process conversion.
    documentTextWorkerFactory.resolveScript = realResolveScript
    const path = join(dir, '没有chunk.md')
    writeFileSync(path, 'body')
    const result = await extract(path)
    expect(result.status).toBe('failed')
  })
})
