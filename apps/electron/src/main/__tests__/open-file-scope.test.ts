/**
 * POO-265 U8a r1 (Minor 4) — the openFile scope resolver's session/workspace
 * ownership proof.
 *
 * A session id is only unique WITHIN its workspace; `SessionManager.
 * getSessionPath` keys a global map by the bare id. The resolver must
 * refuse a locally known session parked under a DIFFERENT workspace than
 * the area's — otherwise two workspaces reusing one id would scope each
 * other's files (the trusted-click path has no requireCallerWorkspace
 * backstop like the RPC path does).
 */

import { describe, it, expect, mock } from 'bun:test'

mock.module('../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return { mainLog: stubLog, sessionLog: stubLog, handlerLog: stubLog, windowLog: stubLog, agentLog: stubLog, searchLog: stubLog, isDebugMode: false, getLogFilePath: () => '/tmp/main.log' }
})

const { createOpenFileScopeResolver } = await import('../open-file-scope')

type Source = Array<{ id: string; workspaceId: string }>

function makeSource(sessions: Source, paths: Record<string, string>) {
  return {
    getSessionPath: (sessionId: string) => paths[sessionId] ?? null,
    getSessions: () => sessions,
  }
}

describe('openFile scope resolver — session/workspace ownership (r1 Minor4)', () => {
  it('refuses a session that belongs to ANOTHER workspace when ids collide', () => {
    // Two workspaces reuse the bare session id; the global path map holds
    // only ONE of them (the last write wins — that is the hazard).
    const source = makeSource(
      [{ id: 'sess-1', workspaceId: 'ws-b' }],
      { 'sess-1': '/data/workspaces/ws-b/sessions/sess-1' },
    )
    const resolve = createOpenFileScopeResolver(source)
    // The area lives in ws-a — the collision must resolve to NO scope
    // (sandbox viewer), never to ws-b's session directory.
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toBeNull()
  })

  it('scopes a session owned by the area workspace (session dir + allowed dirs)', () => {
    const source = makeSource(
      [{ id: 'sess-1', workspaceId: 'ws-a' }],
      { 'sess-1': '/data/sessions/sess-1' },
    )
    const resolve = createOpenFileScopeResolver(source)
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toEqual(['/data/sessions/sess-1'])
  })

  it('a locally UNKNOWN session resolves to no scope (remote workspace → viewer), as before', () => {
    const resolve = createOpenFileScopeResolver(makeSource([], {}))
    expect(resolve({ sessionId: 'remote-only-session', workspaceId: 'ws-a' })).toBeNull()
  })

  it('a null-workspace area never claims a session owned by a real workspace', () => {
    const source = makeSource(
      [{ id: 'sess-1', workspaceId: 'ws-a' }],
      { 'sess-1': '/data/sessions/sess-1' },
    )
    const resolve = createOpenFileScopeResolver(source)
    expect(resolve({ sessionId: 'sess-1', workspaceId: null })).toBeNull()
  })

  it('a resolver built without a session manager fails closed (no scope at all)', () => {
    const resolve = createOpenFileScopeResolver(null)
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toBeNull()
    expect(resolve({ sessionId: 'sess-1', workspaceId: null })).toBeNull()
  })
})
