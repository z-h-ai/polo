/**
 * POO-487 (协调点) — avatar image resolution: the path-style avatarUrl
 * (`/api/avatars/<id>?v=<sha>`) resolves to a local object URL through the
 * bearer-authenticated wrapper; one user+version fetches ONCE and is shared
 * by every surface; failures degrade to the initials block without refetch
 * storms.
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

// Register only when no window exists yet (a shared bun test process may
// have registered Happy DOM already — same guard as useOnboarding.test.ts).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}

const fetchCalls: string[] = []
let fetchResult: () => { success: boolean; bytes?: Uint8Array; mime?: string | null } = () => ({
  success: true,
  bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]),
  mime: 'image/png',
})

;(window as unknown as { electronAPI: unknown }).electronAPI = {
  adminFetchAvatarImage: async (path: string) => {
    fetchCalls.push(path)
    return fetchResult()
  },
}

const { renderHook, cleanup, act } = await import('@testing-library/react')
const avatarImage = await import('../avatar-image')
const { useAvatarImageSrc, clearAvatarImageCacheForAccountChange, __resetAvatarImageCacheForTests } = avatarImage

const PATH_A = '/api/avatars/user-a?v=aaaa01'
const PATH_B = '/api/avatars/user-b?v=bbbb02'

afterEach(() => {
  cleanup()
  __resetAvatarImageCacheForTests()
  fetchCalls.length = 0
  fetchResult = () => ({ success: true, bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]), mime: 'image/png' })
})

describe('review D1: negative-cache TTL + account-change clear', () => {
  it('a failed path retries after the 60s negative TTL (mocked clock)', async () => {
    fetchResult = () => ({ success: false })
    const { result } = renderHook(() => useAvatarImageSrc(PATH_A))
    await act(async () => { await Promise.resolve() })
    expect(result.current).toBeNull()
    expect(fetchCalls).toEqual([PATH_A])
    rerenderHookTwice()
    // Still inside the TTL: no retry.
    function rerenderHookTwice() {
      const again = renderHook(() => useAvatarImageSrc(PATH_A))
      void again
    }

    // Jump past the 60s window: a fresh mount retries the fetch.
    const realNow = Date.now
    Date.now = () => realNow() + 61_000
    try {
      fetchResult = () => ({ success: true, bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), mime: 'image/png' })
      const retry = renderHook(() => useAvatarImageSrc(PATH_A))
      await act(async () => { await Promise.resolve() })
      expect(retry.result.current).toMatch(/^blob:/)
      expect(fetchCalls).toEqual([PATH_A, PATH_A])
    } finally {
      Date.now = realNow
    }
  })

  it('clearAvatarImageCacheForAccountChange drops cached URLs, failures and in-flight state', async () => {
    const first = renderHook(() => useAvatarImageSrc(PATH_A))
    await act(async () => { await Promise.resolve() })
    expect(first.result.current).toMatch(/^blob:/)

    act(() => { clearAvatarImageCacheForAccountChange() })

    // The next mount refetches from scratch (the old object URL is gone).
    const second = renderHook(() => useAvatarImageSrc(PATH_A))
    await act(async () => { await Promise.resolve() })
    expect(second.result.current).toMatch(/^blob:/)
    expect(second.result.current).not.toBe(first.result.current)
    expect(fetchCalls).toEqual([PATH_A, PATH_A])
  })

  it('a negative-cached failure also dies with the account change (immediate retry)', async () => {
    fetchResult = () => ({ success: false })
    const failed = renderHook(() => useAvatarImageSrc(PATH_B))
    await act(async () => { await Promise.resolve() })
    expect(failed.result.current).toBeNull()
    expect(fetchCalls).toEqual([PATH_B])

    act(() => { clearAvatarImageCacheForAccountChange() })
    fetchResult = () => ({ success: true, bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9]), mime: 'image/png' })
    const retry = renderHook(() => useAvatarImageSrc(PATH_B))
    await act(async () => { await Promise.resolve() })
    expect(retry.result.current).toMatch(/^blob:/)
    expect(fetchCalls).toEqual([PATH_B, PATH_B])
  })
})

describe('useAvatarImageSrc (path-style avatarUrl → object URL)', () => {
  it('starts null and resolves to a blob: object URL after the fetch lands', async () => {
    const { result } = renderHook(() => useAvatarImageSrc(PATH_A))
    expect(result.current).toBeNull()
    await act(async () => { await Promise.resolve() })
    expect(result.current).toMatch(/^blob:/)
    expect(fetchCalls).toEqual([PATH_A])
  })

  it('caches per path — a second hook with the same path never refetches', async () => {
    const first = renderHook(() => useAvatarImageSrc(PATH_A))
    await act(async () => { await Promise.resolve() })
    const url = first.result.current
    expect(url).toMatch(/^blob:/)

    const second = renderHook(() => useAvatarImageSrc(PATH_A))
    await act(async () => { await Promise.resolve() })
    expect(second.result.current).toBe(url)
    expect(fetchCalls).toEqual([PATH_A])
  })

  it('different paths are different fetches (per-user content)', async () => {
    const a = renderHook(() => useAvatarImageSrc(PATH_A))
    const b = renderHook(() => useAvatarImageSrc(PATH_B))
    await act(async () => { await Promise.resolve() })
    expect(a.result.current).toMatch(/^blob:/)
    expect(b.result.current).toMatch(/^blob:/)
    expect(fetchCalls).toEqual([PATH_A, PATH_B])
    expect(a.result.current).not.toBe(b.result.current)
  })

  it('a failed fetch negative-caches — the hook stays null and no refetch storm follows', async () => {
    fetchResult = () => ({ success: false })
    const { result, rerender } = renderHook(() => useAvatarImageSrc(PATH_A))
    await act(async () => { await Promise.resolve() })
    expect(result.current).toBeNull()
    rerender()
    rerender()
    await act(async () => { await Promise.resolve() })
    expect(result.current).toBeNull()
    expect(fetchCalls).toEqual([PATH_A])
  })

  it('an absolute URL or a foreign path never reaches the bridge (same-origin guard)', async () => {
    const { result } = renderHook(() => useAvatarImageSrc('https://evil.example.com/api/avatars/x'))
    await act(async () => { await Promise.resolve() })
    expect(result.current).toBeNull()
    expect(fetchCalls).toEqual([])
  })

  it('null/undefined paths resolve to null without fetching', async () => {
    const { result } = renderHook(() => useAvatarImageSrc(null))
    await act(async () => { await Promise.resolve() })
    expect(result.current).toBeNull()
    expect(fetchCalls).toEqual([])
  })
})
