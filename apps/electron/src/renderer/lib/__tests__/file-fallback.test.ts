/**
 * POO-265 U8 r2 (review B-M3) — the FILE_FALLBACK consumer's contract.
 *
 * The broadcast previously had ZERO production consumers (only the harness
 * host page recorded it); the shared handler (lib/file-fallback, mounted by
 * hooks/use-file-fallback in App and the harness host page) owns:
 * - the current-conversation filter (session + window workspace match, the
 *   resolveSessionArea matching; other sessions' payloads are ignored);
 * - `sensitive` → toast ONLY (never re-opened anywhere);
 * - `outside-scope` → a localized toast ONLY (POO-304 D2: outside the
 *   preview scope nothing opens — no tab, no sandbox viewer);
 * - `invalid-path` → a localized toast ONLY (POO-304 D2, same reasoning);
 * - `missing` → the sandbox viewer's error face, no toast (POO-304 D3 turned
 *   the LOCAL missing case into a 「找不到文件」 tab in Main — this reason
 *   now only arrives for remote / unresolvable sessions).
 * Run per-file: `bun test ./apps/electron/src/renderer/lib/__tests__/file-fallback.test.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import type { BrowserAreaFileFallbackPayload } from '../../../shared/types'

const toastError = mock((_msg: string, _opts?: unknown) => {})
const toastInfo = mock((_msg: string, _opts?: unknown) => {})
mock.module('sonner', () => ({
  toast: { success: mock(() => {}), error: toastError, warning: mock(() => {}), info: toastInfo },
}))

const { createFileFallbackHandler } = await import('../file-fallback')

const WS = 'ws-a'
const REMOTE_WS = 'remote-ws-a'
const SESSION = 'sess-1'

function payload(overrides: Partial<BrowserAreaFileFallbackPayload> = {}): BrowserAreaFileFallbackPayload {
  return {
    workspaceId: WS,
    remoteWorkspaceId: null,
    sessionId: SESSION,
    path: '/tmp/secret.txt',
    reason: 'missing',
    ...overrides,
  }
}

/** A handler wired to the current conversation (ws-a / sess-1) with call recorders. */
function currentHandler() {
  const opened: string[] = []
  return {
    opened,
    handler: createFileFallbackHandler({
      getSessionId: () => SESSION,
      getWorkspaceIds: () => ({ activeWorkspaceId: WS, remoteWorkspaceId: null }),
      openInSandboxViewer: (path) => { opened.push(path) },
      t: (key) => key,
    }),
  }
}

afterEach(() => {
  toastError.mockClear()
  toastInfo.mockClear()
})

describe('createFileFallbackHandler — the current-conversation filter', () => {
  it('ignores payloads for another session', () => {
    const { opened, handler } = currentHandler()
    handler(payload({ sessionId: 'sess-other' }))
    handler(payload({ sessionId: 'sess-other', reason: 'sensitive' }))
    expect(opened).toEqual([])
    expect(toastError).not.toHaveBeenCalled()
    expect(toastInfo).not.toHaveBeenCalled()
  })

  it('ignores payloads for another workspace (local id mismatch)', () => {
    const { opened, handler } = currentHandler()
    handler(payload({ workspaceId: 'ws-other', remoteWorkspaceId: null }))
    expect(opened).toEqual([])
    expect(toastInfo).not.toHaveBeenCalled()
  })

  it('matches the remote workspace id on either side (resolveSessionArea matching)', () => {
    const remote: string[] = []
    const handler = createFileFallbackHandler({
      getSessionId: () => SESSION,
      getWorkspaceIds: () => ({ activeWorkspaceId: 'ws-local', remoteWorkspaceId: REMOTE_WS }),
      openInSandboxViewer: (path) => { remote.push(path) },
      t: (key) => key,
    })
    handler(payload({ workspaceId: null, remoteWorkspaceId: REMOTE_WS, reason: 'missing' }))
    handler(payload({ workspaceId: REMOTE_WS, remoteWorkspaceId: null, reason: 'missing' }))
    expect(remote).toEqual(['/tmp/secret.txt', '/tmp/secret.txt'])
  })
})

describe('createFileFallbackHandler — the per-reason split', () => {
  it('sensitive → toast ONLY, never opens the viewer', () => {
    const { opened, handler } = currentHandler()
    handler(payload({ reason: 'sensitive' }))
    expect(opened).toEqual([])
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0][0]).toBe('browserArea.fileFallback.sensitive')
    expect(toastInfo).not.toHaveBeenCalled()
  })

  it('outside-scope → localized toast ONLY, nothing opens (POO-304 D2 / FP-18)', () => {
    const { opened, handler } = currentHandler()
    handler(payload({ reason: 'outside-scope', path: '/workspace/../outside.txt' }))
    expect(opened).toEqual([])
    expect(toastInfo).toHaveBeenCalledTimes(1)
    expect(toastInfo.mock.calls[0][0]).toBe('browserArea.fileFallback.outsideScope')
    expect(toastError).not.toHaveBeenCalled()
  })

  it('missing → sandbox viewer (its error face), no toast', () => {
    const { opened, handler } = currentHandler()
    handler(payload({ reason: 'missing' }))
    expect(opened).toEqual(['/tmp/secret.txt'])
    expect(toastInfo).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })

  it('invalid-path → localized toast ONLY, nothing opens (POO-304 D2)', () => {
    const { opened, handler } = currentHandler()
    handler(payload({ reason: 'invalid-path', path: '' }))
    expect(opened).toEqual([])
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0][0]).toBe('browserArea.fileFallback.invalidPath')
    expect(toastInfo).not.toHaveBeenCalled()
  })
})
