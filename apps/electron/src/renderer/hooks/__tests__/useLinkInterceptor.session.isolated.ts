import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()
mock.module('@polo-ai/ui', () => ({ classifyFile: () => ({ canPreview: true, type: 'text' }) }))
const { renderHook, act, cleanup } = await import('@testing-library/react')
const { useLinkInterceptor } = await import('../useLinkInterceptor')
const { createChatLinkOpener } = await import('../../lib/chat-link-routing')
afterEach(cleanup)

function routingOpener(calls: { area: unknown[]; external: string[]; legacy: string[] }, input: { areaSurface: boolean; sessionId: string | null }) {
  // The production callback App passes to useLinkInterceptor (U4b r1 M5:
  // lib/chat-link-routing), wired to captured bridges instead of
  // window.electronAPI.
  return createChatLinkOpener({
    getSessionId: () => input.sessionId,
    t: (key: string) => key,
    openLegacy: async (url: string) => { calls.legacy.push(url) },
    bridges: {
      area: input.areaSurface
        ? { openUrl: async (req: { sessionId: string; url: string }) => { calls.area.push(req); return null } }
        : null,
      openExternal: async (url: string) => { calls.external.push(url) },
    },
  })
}

it('seals content and pending reads to the selected session, including after switching back', async () => {
  let session = 'a'
  let resolve!: (s: string) => void
  const external = mock(async () => {})
  const calls = { area: [] as unknown[], external: [] as string[], legacy: [] as string[] }
  const hook = renderHook(() => useLinkInterceptor({ scopeKey: () => 'same-space', sessionId: () => session, readFile: () => new Promise<string>(r => { resolve = r }), openFileExternal: external, openUrl: routingOpener(calls, { areaSurface: true, sessionId: 'sess-1' }), showInFolder: external, readFileDataUrl: async () => '', readFileBinary: async () => new Uint8Array() } as any))
  act(() => { hook.result.current.handleOpenFile('/a/private.html') })
  expect(hook.result.current.previewState?.filePath).toBe('/a/private.html')
  session = 'b'; hook.rerender()
  expect(hook.result.current.previewState).toBeNull()
  expect(hook.result.current.previewVisible).toBe(false)
  await act(async () => { resolve('private A') })
  expect(hook.result.current.previewState).toBeNull()
  act(() => { hook.result.current.showPreview(); hook.result.current.openCurrentExternal() })
  expect(external).not.toHaveBeenCalled()
  session = 'a'; hook.rerender()
  expect(hook.result.current.previewState).toBeNull()
  act(() => { hook.result.current.handleOpenFile('/a/new.html') })
  await act(async () => { resolve('fresh') })
  expect(hook.result.current.previewState).toMatchObject({ content: 'fresh' })
})

describe('handleOpenUrl routes through the production desktop split (POO-265 U4b r1 M5)', () => {
  it('desktop + selected conversation → browserArea.openUrl; non-http(s) → external; webui → legacy', async () => {
    const calls = { area: [] as unknown[], external: [] as string[], legacy: [] as string[] }
    const external = mock(async () => {})
    const base = () => ({
      scopeKey: () => 'same-space',
      sessionId: () => 'sess-1',
      readFile: async () => '',
      openFileExternal: external,
      showInFolder: external,
      readFileDataUrl: async () => '',
      readFileBinary: async () => new Uint8Array(),
    })
    const desktop = renderHook(() => useLinkInterceptor({ ...base(), openUrl: routingOpener(calls, { areaSurface: true, sessionId: 'sess-1' }) } as any))
    await act(async () => { desktop.result.current.handleOpenUrl('https://example.com/guide') })
    await act(async () => { desktop.result.current.handleOpenUrl('ftp://example.com/f') })
    expect(calls.area).toEqual([{ sessionId: 'sess-1', url: 'https://example.com/guide' }])
    expect(calls.external).toEqual(['ftp://example.com/f'])

    // The webui fallback (no area surface): the legacy open-browser-link
    // callback is the route — the empty stub this file used to pass could
    // never distinguish these.
    const webui = renderHook(() => useLinkInterceptor({ ...base(), openUrl: routingOpener(calls, { areaSurface: false, sessionId: 'sess-1' }) } as any))
    await act(async () => { webui.result.current.handleOpenUrl('https://example.com/webui') })
    expect(calls.legacy).toEqual(['https://example.com/webui'])
    expect(calls.area).toHaveLength(1)
  })
})
