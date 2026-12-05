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

const toastError = mock((_msg: string, _opts?: unknown) => {})
mock.module('sonner', () => ({
  toast: { success: mock(() => {}), error: toastError, warning: mock(() => {}), info: mock(() => {}) },
}))

const { routeChatLink, createChatLinkOpener } = await import('../chat-link-routing')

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

  it('an area failure shows the browserArea.openUrl.failed toast and does NOT fall through', async () => {
    const failure = new Error('browser-area:non-http-scheme')
    const f = makeBridges(failure)
    const opener = makeOpener(f.bridges, f.openLegacy, 'sess-1')
    await opener('https://example.com/guide')
    expect(f.calls.area).toEqual([{ sessionId: 'sess-1', url: 'https://example.com/guide' }])
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0]![0]).toBe('browserArea.openUrl.failed')
    expect((toastError.mock.calls[0]![1] as { description: string }).description).toBe('browser-area:non-http-scheme')
    expect(f.calls.external).toEqual([])
    expect(f.calls.legacy).toEqual([])
  })

  it('an area failure with a non-Error rejection uses the generic unknown-error message', async () => {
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
    expect((toastError.mock.calls[0]![1] as { description: string }).description).toBe('chat.unknownError')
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
      openExternal: async () => { throw new Error('URL blocked') },
    }
    const opener2 = makeOpener(throwingExternal, f.openLegacy, null)
    // The caller (App's outer handler) owns the generic toast for these.
    try {
      await opener2('ftp://example.com/f')
      throw new Error('expected the opener to reject')
    } catch (error) {
      expect((error as Error).message).toBe('URL blocked')
    }
    expect(toastError).not.toHaveBeenCalled()
  })
})
