/**
 * POO-265 U4b r1 M5 — the conversation-link routing matrix.
 *
 * App.tsx's desktop split and failure toast had ZERO automated coverage; the
 * decision now lives in lib/chat-link-routing (shared with the E2E harness
 * host page) and this file owns the contract:
 * - three routes: area (desktop + selected conversation), external
 *   (non-http(s), and desktop with NO selected conversation — r1 m3: the
 *   legacy presenter was deleted), legacy (webui only);
 * - the opener executes each route through the right bridge and surfaces an
 *   area failure as the `browserArea.openUrl.failed` toast (Main created
 *   nothing — no external fallback);
 * - external/legacy failures propagate to the caller's outer handler.
 * Run per-file: `bun test ./apps/electron/src/renderer/lib/__tests__/chat-link-routing.test.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import type { BrowserAreaFileFallbackPayload } from '../../../shared/types'

const toastError = mock((_msg: string, _opts?: unknown) => {})
mock.module('sonner', () => ({
  toast: { success: mock(() => {}), error: toastError, warning: mock(() => {}), info: mock(() => {}) },
}))

const { routeChatLink, createChatLinkOpener, routeChatFileLink, createChatFileLinkOpener } = await import('../chat-link-routing')
const { createFileFallbackHandler } = await import('../file-fallback')

const consoleError = mock((_msg: string, _err?: unknown) => {})
console.error = consoleError as unknown as typeof console.error

afterEach(() => {
  toastError.mockClear()
  consoleError.mockClear()
})

describe('routeChatLink — the pure decision (U4b r1 M5)', () => {
  it('desktop + selected conversation → the area route with the session', () => {
    expect(routeChatLink({ url: 'https://example.com/guide', hasBrowserArea: true, sessionId: 'sess-1' }))
      .toEqual({ kind: 'area', url: 'https://example.com/guide', sessionId: 'sess-1' })
  })

  it('non-http(s) → external open, unchanged', () => {
    for (const url of ['ftp://example.com/file', 'poloai://deep/link', 'mailto:a@b.c', '/relative/path']) {
      expect(routeChatLink({ url, hasBrowserArea: true, sessionId: 'sess-1' })).toEqual({ kind: 'external', url })
      expect(routeChatLink({ url, hasBrowserArea: false, sessionId: null })).toEqual({ kind: 'external', url })
    }
  })

  it('desktop with NO selected conversation → external (m3: no legacy presenter exists anymore)', () => {
    expect(routeChatLink({ url: 'https://example.com/guide', hasBrowserArea: true, sessionId: null }))
      .toEqual({ kind: 'external', url: 'https://example.com/guide' })
    expect(routeChatLink({ url: 'https://example.com/guide', hasBrowserArea: true, sessionId: undefined }))
      .toEqual({ kind: 'external', url: 'https://example.com/guide' })
  })

  it('no area surface (webui) → the legacy open-browser-link path stays', () => {
    expect(routeChatLink({ url: 'https://example.com/guide', hasBrowserArea: false, sessionId: 'sess-1' }))
      .toEqual({ kind: 'legacy', url: 'https://example.com/guide' })
    expect(routeChatLink({ url: 'https://example.com/guide', hasBrowserArea: false, sessionId: null }))
      .toEqual({ kind: 'legacy', url: 'https://example.com/guide' })
  })

  it('http(s) matching is the same case-insensitive test the old inline branch used', () => {
    expect(routeChatLink({ url: 'HTTPS://EXAMPLE.COM', hasBrowserArea: true, sessionId: 's' }).kind).toBe('area')
    expect(routeChatLink({ url: 'Http://example.com/x', hasBrowserArea: false, sessionId: null }).kind).toBe('legacy')
  })
})

function makeBridges(areaError?: Error) {
  const calls = { area: [] as Array<{ sessionId: string; url: string }>, external: [] as string[], legacy: [] as string[] }
  const bridges = {
    area: {
      openUrl: mock(async (input: { sessionId: string; url: string }) => {
        calls.area.push(input)
        if (areaError) throw areaError
        return { info: 'created' }
      }),
    },
    openExternal: mock(async (url: string) => { calls.external.push(url) }),
  }
  const openLegacy = mock(async (url: string) => { calls.legacy.push(url) })
  return { calls, bridges, openLegacy }
}

type OpenerBridges = NonNullable<Parameters<typeof createChatLinkOpener>[0]['bridges']>

function makeOpener(bridges: OpenerBridges, openLegacy: (url: string) => Promise<unknown>, sessionId: string | null) {
  return createChatLinkOpener({
    getSessionId: () => sessionId,
    t: (key: string) => key,
    openLegacy,
    bridges,
  })
}

describe('createChatLinkOpener — execution and failure semantics', () => {
  it('routes an area link through browserArea.openUrl with the CURRENT session', async () => {
    const f = makeBridges()
    let selected: string | null = 'sess-a'
    const opener = createChatLinkOpener({
      getSessionId: () => selected,
      t: (key: string) => key,
      bridges: f.bridges,
    })
    await opener('https://example.com/one')
    selected = 'sess-b'
    await opener('https://example.com/two')
    expect(f.calls.area).toEqual([
      { sessionId: 'sess-a', url: 'https://example.com/one' },
      { sessionId: 'sess-b', url: 'https://example.com/two' },
    ])
    expect(f.calls.external).toEqual([])
    expect(toastError).not.toHaveBeenCalled()
  })

  it('POO-304 D1 (deliberate change): an area failure shows the browserArea.openUrl.failed toast with the LOCALIZED description — error.message never reaches the interface', async () => {
    const failure = new Error('browser-area:non-http-scheme')
    const f = makeBridges(failure)
    const opener = makeOpener(f.bridges, f.openLegacy, 'sess-1')
    await opener('https://example.com/guide')
    expect(f.calls.area).toEqual([{ sessionId: 'sess-1', url: 'https://example.com/guide' }])
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0]![0]).toBe('browserArea.openUrl.failed')
    // Was: the raw error.message. The locked POO-304 decision surfaces one
    // localized line (t('link.blocked.generic')) — Main-process English
    // prose stays in the log.
    expect((toastError.mock.calls[0]![1] as { description: string }).description).toBe('link.blocked.generic')
    expect(f.calls.external).toEqual([])
    expect(f.calls.legacy).toEqual([])
  })

  it('POO-304 D1 (deliberate change): an area failure with a non-Error rejection uses the same localized description', async () => {
    const f = makeBridges(new Error('wrapped'))
    // Rebuild with a throwing non-Error bridge.
    const bridges = {
      area: { openUrl: async () => { throw 'string-rejection' } },
      openExternal: f.bridges.openExternal,
    }
    const opener = makeOpener(bridges, f.openLegacy, 'sess-1')
    await opener('https://example.com/guide')
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0]![0]).toBe('browserArea.openUrl.failed')
    expect((toastError.mock.calls[0]![1] as { description: string }).description).toBe('link.blocked.generic')
  })

  it('external and legacy routes go through their own bridges; their failures propagate', async () => {
    const f = makeBridges()
    // Desktop (area bridge present) with NO selected conversation:
    // non-http(s) and http(s) alike take the external route (m3).
    const opener = makeOpener(f.bridges, f.openLegacy, null)
    await opener('ftp://example.com/f')
    await opener('https://example.com/d')
    expect(f.calls.external).toEqual(['ftp://example.com/f', 'https://example.com/d'])
    expect(f.calls.area).toEqual([])

    // Webui (no area bridge): http(s) → legacy.
    const webuiBridges = { area: null, openExternal: f.bridges.openExternal }
    const openerLegacy = makeOpener(webuiBridges, f.openLegacy, 'sess-1')
    await openerLegacy('https://example.com/w')
    expect(f.calls.legacy).toEqual(['https://example.com/w'])
    expect(toastError).not.toHaveBeenCalled()

    const throwingExternal = {
      area: null,
      openExternal: async () => { throw new Error('external open refused') },
    }
    const opener2 = makeOpener(throwingExternal, f.openLegacy, null)
    // The caller (App's outer handler) owns the generic toast for these.
    try {
      await opener2('ftp://example.com/f')
      throw new Error('expected the opener to reject')
    } catch (error) {
      expect((error as Error).message).toBe('external open refused')
    }
    expect(toastError).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// POO-265 U8b — the conversation FILE-link branch (Spec D9): desktop +
// selected conversation → browserArea.openFile; webui / no selection /
// Main-side fallback / coded failure → the legacy sandbox viewer path.
// ---------------------------------------------------------------------------

describe('routeChatFileLink — the pure file decision (U8b)', () => {
  it('desktop + selected conversation → the area-file route with the session', () => {
    expect(routeChatFileLink({ path: '/tmp/report.html', hasBrowserArea: true, sessionId: 'sess-1' }))
      .toEqual({ kind: 'area-file', path: '/tmp/report.html', sessionId: 'sess-1' })
  })

  it('no area surface (webui) → the legacy preview path stays (Spec D14 fallback)', () => {
    expect(routeChatFileLink({ path: '/tmp/report.html', hasBrowserArea: false, sessionId: 'sess-1' }))
      .toEqual({ kind: 'preview', path: '/tmp/report.html' })
    expect(routeChatFileLink({ path: '/tmp/report.html', hasBrowserArea: false, sessionId: null }))
      .toEqual({ kind: 'preview', path: '/tmp/report.html' })
  })

  it('desktop with NO selected conversation → preview (nothing owns the file tab)', () => {
    expect(routeChatFileLink({ path: '/tmp/report.html', hasBrowserArea: true, sessionId: null }))
      .toEqual({ kind: 'preview', path: '/tmp/report.html' })
  })
})

function makeFileBridges(result?: { status: string; reason?: string }, failure?: Error) {
  const calls: Array<{ sessionId: string; path: string; relativeToSession?: boolean; rawPath?: string }> = []
  const bridges = {
    area: {
      openFile: mock(async (input: { sessionId: string; path: string }) => {
        calls.push(input)
        if (failure) throw failure
        return result ?? { status: 'opened', tabId: 't1' }
      }),
    },
  }
  return { calls, bridges }
}

type FileOpenerBridges = NonNullable<Parameters<typeof createChatFileLinkOpener>[0]['bridges']>

describe('createChatFileLinkOpener — execution and fallback semantics (U8b)', () => {
  it('routes a file link through browserArea.openFile with the CURRENT session and reports opened', async () => {
    const f = makeFileBridges()
    let selected: string | null = 'sess-a'
    let outcome: string | null = null
    const opener = createChatFileLinkOpener({
      getSessionId: () => selected,
      bridges: f.bridges,
    })
    outcome = await opener('/ws/guide.html')
    expect(f.calls).toEqual([{ sessionId: 'sess-a', path: '/ws/guide.html' }])
    expect(outcome).toBe('opened')
    selected = 'sess-b'
    outcome = await opener('/ws/other.md')
    expect(f.calls[1]).toEqual({ sessionId: 'sess-b', path: '/ws/other.md' })
    expect(outcome).toBe('opened')
  })

  it('POO-366: the click opts (relativeToSession / rawPath) ride the openFile request; a bare click omits them', async () => {
    const f = makeFileBridges()
    const opener = createChatFileLinkOpener({
      getSessionId: () => 'sess-a',
      bridges: f.bridges,
    })
    await opener('data/a b.md', { relativeToSession: true, rawPath: 'data/a%20b.md' })
    expect(f.calls[0]).toEqual({
      sessionId: 'sess-a',
      path: 'data/a b.md',
      relativeToSession: true,
      rawPath: 'data/a%20b.md',
    })
    // Backward compatible: the legacy single-arg click carries neither field.
    await opener('/ws/plain.md')
    expect(f.calls[1]).toEqual({ sessionId: 'sess-a', path: '/ws/plain.md' })
    expect(f.calls[1]).not.toHaveProperty('rawPath')
    expect(f.calls[1]).not.toHaveProperty('relativeToSession')
  })

  it('a Main-side fallback result reports preview but does NOT run onPreview (F1: the broadcast consumer handles it once)', async () => {
    const f = makeFileBridges({ status: 'fallback' })
    const previews: string[] = []
    const opener = createChatFileLinkOpener({
      getSessionId: () => 'sess-1',
      onPreview: (path) => { previews.push(path) },
      bridges: f.bridges,
    })
    const outcome = await opener('/outside/secret.env')
    expect(f.calls).toEqual([{ sessionId: 'sess-1', path: '/outside/secret.env' }])
    expect(outcome).toBe('preview')
    expect(previews).toEqual([])
    expect(toastError).not.toHaveBeenCalled()
  })

  it('a coded bridge failure reports preview (Main created nothing) and does not throw', async () => {
    const consoleErr = mock((_msg: string, _err?: unknown) => {})
    const originalConsoleError = console.error
    console.error = consoleErr as unknown as typeof console.error
    try {
      const f = makeFileBridges(undefined, new Error('browser-area:ownership'))
      const opener = createChatFileLinkOpener({
        getSessionId: () => 'sess-1',
        bridges: f.bridges,
      })
      const outcome = await opener('/ws/broken.html')
      expect(outcome).toBe('preview')
      expect(toastError).not.toHaveBeenCalled()
      expect(consoleErr).toHaveBeenCalled()
    } finally {
      console.error = originalConsoleError
    }
  })

  it('webui (no bridge) and no-selection routes report preview without touching any bridge', async () => {
    const f = makeFileBridges()
    const webuiOpener = createChatFileLinkOpener({
      getSessionId: () => 'sess-1',
      bridges: { area: null },
    })
    expect(await webuiOpener('/ws/guide.html')).toBe('preview')
    const noSelectionOpener = createChatFileLinkOpener({
      getSessionId: () => null,
      bridges: f.bridges,
    })
    expect(await noSelectionOpener('/ws/guide.html')).toBe('preview')
    expect(f.calls).toEqual([])
  })
})

describe('createChatFileLinkOpener — the onPreview combination (U8 r2, F1)', () => {
  it('a Main-side fallback does NOT run onPreview while opened still ends the flow', async () => {
    const f = makeFileBridges({ status: 'fallback' })
    const previews: string[] = []
    const opener = createChatFileLinkOpener({
      getSessionId: () => 'sess-1',
      onPreview: (path) => { previews.push(path) },
      bridges: f.bridges,
    })
    expect(await opener('/outside/secret.env')).toBe('preview')
    expect(previews).toEqual([])

    // An 'opened' outcome ends the flow — no preview call either.
    const opened = makeFileBridges()
    const openedOpener = createChatFileLinkOpener({
      getSessionId: () => 'sess-1',
      onPreview: (path) => { previews.push(path) },
      bridges: opened.bridges,
    })
    expect(await openedOpener('/ws/guide.html')).toBe('opened')
    expect(previews).toEqual([])
  })

  it('runs onPreview for webui / no-selection routes and coded bridge failures', async () => {
    const previews: string[] = []
    const preview = (path: string) => { previews.push(path) }
    const consoleErr = mock((_msg: string, _err?: unknown) => {})
    const originalConsoleError = console.error
    console.error = consoleErr as unknown as typeof console.error
    try {
      const webui = createChatFileLinkOpener({ getSessionId: () => 'sess-1', onPreview: preview, bridges: { area: null } })
      expect(await webui('/ws/guide.html')).toBe('preview')
      const noSelection = createChatFileLinkOpener({ getSessionId: () => null, onPreview: preview, bridges: makeFileBridges().bridges })
      expect(await noSelection('/ws/guide.html')).toBe('preview')
      const failing = createChatFileLinkOpener({ getSessionId: () => 'sess-1', onPreview: preview, bridges: makeFileBridges(undefined, new Error('browser-area:ownership')).bridges })
      expect(await failing('/ws/broken.html')).toBe('preview')
      expect(previews).toEqual(['/ws/guide.html', '/ws/guide.html', '/ws/broken.html'])
    } finally {
      console.error = originalConsoleError
    }
  })
})

// ---------------------------------------------------------------------------
// Final review F1 — the RPC-fallback + broadcast combination. Main's openFile
// answers a rejection with `{status:'fallback'}` AND broadcasts FILE_FALLBACK
// (browser-area-manager.ts emitFileFallback), and App wires BOTH channels to
// the same sandbox-viewer opener (onPreview === useFileFallback's
// openInSandboxViewer === useLinkInterceptor.handleOpenFile). The opener must
// leave the whole fallback to the broadcast consumer — exactly one handling,
// and `sensitive` must never reach the sandbox viewer at all.
// ---------------------------------------------------------------------------

describe('createChatFileLinkOpener + createFileFallbackHandler — the fallback is handled ONCE (F1)', () => {
  const SESSION = 'sess-1'
  const WS = 'ws-a'
  // Mirrors Main's dual-channel rejection (openFile return + FILE_FALLBACK
  // broadcast) for one click, wired the way App wires them.
  async function clickWithBroadcast(reason: 'sensitive' | 'outside-scope' | 'missing') {
    const opened: string[] = []
    const openInSandboxViewer = (path: string) => { opened.push(path) }
    const f = makeFileBridges({ status: 'fallback', reason })
    const opener = createChatFileLinkOpener({
      getSessionId: () => SESSION,
      onPreview: openInSandboxViewer,
      bridges: f.bridges,
    })
    const outcome = await opener('/outside/secret.env')
    // Main's broadcast, same payload shape emitFileFallback sends.
    const broadcast: BrowserAreaFileFallbackPayload = {
      workspaceId: WS,
      remoteWorkspaceId: null,
      sessionId: SESSION,
      path: '/outside/secret.env',
      reason,
    }
    const handler = createFileFallbackHandler({
      getSessionId: () => SESSION,
      getWorkspaceIds: () => ({ activeWorkspaceId: WS, remoteWorkspaceId: null }),
      openInSandboxViewer,
      t: (key) => key,
    })
    handler(broadcast)
    return { outcome, opened }
  }

  it('sensitive: the RPC side opens nothing and the broadcast toasts only — the sandbox viewer never opens', async () => {
    const { outcome, opened } = await clickWithBroadcast('sensitive')
    expect(outcome).toBe('preview')
    expect(opened).toEqual([])
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0]![0]).toBe('browserArea.fileFallback.sensitive')
  })

  it('missing / outside-scope: the sandbox viewer opens exactly once (via the broadcast consumer)', async () => {
    const missing = await clickWithBroadcast('missing')
    expect(missing.outcome).toBe('preview')
    expect(missing.opened).toEqual(['/outside/secret.env'])

    toastError.mockClear()
    // POO-304 (D2 / FP-18): outside the PREVIEW scope nothing opens — the
    // broadcast consumer toasts ONLY (the sandbox viewer is gone from this
    // reason; the localized line rides toast.info).
    const outside = await clickWithBroadcast('outside-scope')
    expect(outside.outcome).toBe('preview')
    expect(outside.opened).toEqual([])
    expect(toastError).not.toHaveBeenCalled()
  })
})
