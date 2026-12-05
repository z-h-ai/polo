import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()
mock.module('@polo-ai/ui', () => ({ classifyFile: (path: string) => path.endsWith('.zip') ? { canPreview: false, type: null } : { canPreview: true, type: 'text' } }))
const { renderHook, act, cleanup } = await import('@testing-library/react')
const { useLinkInterceptor } = await import('../useLinkInterceptor')
const { createChatLinkOpener } = await import('../../lib/chat-link-routing')
afterEach(cleanup)
function deferred() { let resolve!: (text: string) => void; const promise = new Promise<string>(r => { resolve = r }); return { promise, resolve } }

// U4b r1 M5: the openUrl callback is the PRODUCTION chat-link opener
// (lib/chat-link-routing) wired to captured bridges — the empty stub this
// file used to pass made the URL channel invisible to the tests.
const urlCalls = { area: [] as unknown[], external: [] as string[], legacy: [] as string[] }
const openUrl = createChatLinkOpener({
  getSessionId: () => 'sess-1',
  t: (key: string) => key,
  openLegacy: async (url: string) => { urlCalls.legacy.push(url) },
  bridges: {
    area: { openUrl: async (req: { sessionId: string; url: string }) => { urlCalls.area.push(req); return null } },
    openExternal: async (url: string) => { urlCalls.external.push(url) },
  },
})

function setup() {
  let scope = 'a'
  const reads = new Map<string, ReturnType<typeof deferred>>()
  const external = mock(async () => {})
  const hook = renderHook(() => useLinkInterceptor({ scopeKey: () => scope, openFileExternal: external, openUrl, showInFolder: async () => {}, readFile: path => { const d = deferred(); reads.set(path, d); return d.promise }, readFileDataUrl: async () => '', readFileBinary: async () => new Uint8Array() }))
  return { hook, reads, external, scope: (s: string) => { scope = s } }
}
describe('unified file preview concurrency and lifecycle', () => {
  it('HTML opens a loading surface immediately; the later file wins over a slow read', async () => {
    const { hook, reads } = setup()
    act(() => { hook.result.current.handleOpenFile('slow.html') })
    expect(hook.result.current.previewState).toMatchObject({ type: 'html', content: null })
    expect(hook.result.current.previewVisible).toBe(true)
    act(() => { hook.result.current.handleOpenFile('new.txt') })
    await act(async () => { reads.get('new.txt')!.resolve('new') })
    await act(async () => { reads.get('slow.html')!.resolve('old') })
    expect(hook.result.current.previewState).toMatchObject({ filePath: 'new.txt', content: 'new' })
  })
  it('closed or previous-scope reads never resurrect a preview', async () => {
    const { hook, reads, scope } = setup()
    act(() => { hook.result.current.handleOpenFile('closed.html'); hook.result.current.closePreview() })
    await act(async () => { reads.get('closed.html')!.resolve('late') })
    expect(hook.result.current.previewState).toBeNull()
    act(() => { hook.result.current.handleOpenFile('other.html') })
    scope('b')
    await act(async () => { reads.get('other.html')!.resolve('private-a') })
    expect(hook.result.current.previewState).toMatchObject({ content: null, scopeKey: 'a' })
  })
  it('hide retains content, and opening an external-only file does not restore it', async () => {
    const { hook, reads, external } = setup()
    act(() => { hook.result.current.handleOpenFile('guide.html') })
    await act(async () => { reads.get('guide.html')!.resolve('<input>') })
    act(() => { hook.result.current.hidePreview(); hook.result.current.handleOpenFile('archive.zip') })
    expect(hook.result.current.previewVisible).toBe(false)
    expect(hook.result.current.previewState).toMatchObject({ content: '<input>' })
    expect(external).toHaveBeenCalledWith('archive.zip')
    act(() => hook.result.current.showPreview())
    expect(hook.result.current.previewVisible).toBe(true)
  })
})

describe('handleOpenUrl reaches the production chat-link split (POO-265 U4b r1 M5)', () => {
  it('desktop http(s) → browserArea.openUrl; non-http(s) → external; the legacy route stays webui-only', async () => {
    const { hook } = setup()
    await act(async () => { hook.result.current.handleOpenUrl('https://example.com/guide') })
    expect(urlCalls.area).toEqual([{ sessionId: 'sess-1', url: 'https://example.com/guide' }])
    await act(async () => { hook.result.current.handleOpenUrl('poloai://deep') })
    expect(urlCalls.external).toEqual(['poloai://deep'])
    // The pure decision keeps the legacy route out of desktop reach.
    const { routeChatLink } = await import('../../lib/chat-link-routing')
    expect(routeChatLink({ url: 'https://example.com/x', hasBrowserArea: true, sessionId: null }).kind).toBe('external')
    expect(routeChatLink({ url: 'https://example.com/x', hasBrowserArea: false, sessionId: 'sess-1' }).kind).toBe('legacy')
  })
})
