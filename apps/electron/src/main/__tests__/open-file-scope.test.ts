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

const { createOpenFileScopeResolver, createOpenFileSessionDirResolver } = await import('../open-file-scope')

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
    const resolve = createOpenFileScopeResolver(() => source)
    // The area lives in ws-a — the collision must resolve to NO scope
    // (sandbox viewer), never to ws-b's session directory.
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toBeNull()
  })

  it('scopes a session owned by the area workspace (session dir + allowed dirs)', () => {
    const source = makeSource(
      [{ id: 'sess-1', workspaceId: 'ws-a' }],
      { 'sess-1': '/data/sessions/sess-1' },
    )
    const resolve = createOpenFileScopeResolver(() => source)
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toEqual(['/data/sessions/sess-1'])
  })

  it('a locally UNKNOWN session resolves to no scope (remote workspace → viewer), as before', () => {
    const resolve = createOpenFileScopeResolver(() => makeSource([], {}))
    expect(resolve({ sessionId: 'remote-only-session', workspaceId: 'ws-a' })).toBeNull()
  })

  it('a null-workspace area never claims a session owned by a real workspace', () => {
    const source = makeSource(
      [{ id: 'sess-1', workspaceId: 'ws-a' }],
      { 'sess-1': '/data/sessions/sess-1' },
    )
    const resolve = createOpenFileScopeResolver(() => source)
    expect(resolve({ sessionId: 'sess-1', workspaceId: null })).toBeNull()
  })

  it('a resolver built without a session manager fails closed (no scope at all)', () => {
    const resolve = createOpenFileScopeResolver(() => null)
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toBeNull()
    expect(resolve({ sessionId: 'sess-1', workspaceId: null })).toBeNull()
  })

  it('late binding: a resolver built while the manager is still null resolves once bootstrap assigns it', () => {
    // main/index.ts wires the resolver during `whenReady`, long BEFORE the
    // server bootstrap assigns the module-level sessionManager. The factory
    // must read the manager through its getter on EVERY resolve — freezing
    // the value captured at wiring time (the pre-bootstrap `null`) kept the
    // real client's openFile scope unresolvable forever, falling every file
    // open back to the sandbox viewer.
    let source: ReturnType<typeof makeSource> | null = null
    const resolve = createOpenFileScopeResolver(() => source)
    // Before assignment — fails closed, as before.
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toBeNull()
    // Bootstrap swaps in the live manager; the SAME resolver must pick it up.
    source = makeSource(
      [{ id: 'sess-1', workspaceId: 'ws-a' }],
      { 'sess-1': '/data/sessions/sess-1' },
    )
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toEqual(['/data/sessions/sess-1'])
  })

  it('late binding: the getter is re-read per resolve (a later swap is honored, an unset does not stick)', () => {
    let source: ReturnType<typeof makeSource> | null = makeSource(
      [{ id: 'sess-1', workspaceId: 'ws-a' }],
      { 'sess-1': '/data/sessions/sess-1' },
    )
    const resolve = createOpenFileScopeResolver(() => source)
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toEqual(['/data/sessions/sess-1'])
    source = null
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// POO-304 U2 (review 测试缺口) — the D3 session-DIR resolver's OWNERSHIP
// proof, directly: the same rule as the scope resolver above, and the same
// late-binding shape. The dir feeds the same-name candidate lookup and the
// `relativeToSession` base — a cross-workspace leak here would search
// ANOTHER workspace's files for this area's clicks.
// ---------------------------------------------------------------------------
describe('openFile session dir resolver — session/workspace ownership (POO-304 D3)', () => {
  it('refuses a session that belongs to ANOTHER workspace when ids collide', () => {
    const source = makeSource(
      [{ id: 'sess-1', workspaceId: 'ws-b' }],
      { 'sess-1': '/data/workspaces/ws-b/sessions/sess-1' },
    )
    const resolve = createOpenFileSessionDirResolver(() => source)
    // The area lives in ws-a — no directory, so the D3 lookup is dead for it.
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toBeNull()
  })

  it('resolves the session dir for a session owned by the area workspace', () => {
    const source = makeSource(
      [{ id: 'sess-1', workspaceId: 'ws-a' }],
      { 'sess-1': '/data/sessions/sess-1' },
    )
    const resolve = createOpenFileSessionDirResolver(() => source)
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toBe('/data/sessions/sess-1')
  })

  it('a locally UNKNOWN session resolves to no directory (remote workspace)', () => {
    const resolve = createOpenFileSessionDirResolver(() => makeSource([], {}))
    expect(resolve({ sessionId: 'remote-only-session', workspaceId: 'ws-a' })).toBeNull()
  })

  it('a null-workspace area never claims a session owned by a real workspace', () => {
    const source = makeSource(
      [{ id: 'sess-1', workspaceId: 'ws-a' }],
      { 'sess-1': '/data/sessions/sess-1' },
    )
    const resolve = createOpenFileSessionDirResolver(() => source)
    expect(resolve({ sessionId: 'sess-1', workspaceId: null })).toBeNull()
  })

  it('a resolver built without a session manager fails closed', () => {
    const resolve = createOpenFileSessionDirResolver(() => null)
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toBeNull()
  })

  it('late binding: a resolver built before bootstrap picks the manager up on a later resolve', () => {
    let source: ReturnType<typeof makeSource> | null = null
    const resolve = createOpenFileSessionDirResolver(() => source)
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toBeNull()
    source = makeSource(
      [{ id: 'sess-1', workspaceId: 'ws-a' }],
      { 'sess-1': '/data/sessions/sess-1' },
    )
    expect(resolve({ sessionId: 'sess-1', workspaceId: 'ws-a' })).toBe('/data/sessions/sess-1')
  })
})
