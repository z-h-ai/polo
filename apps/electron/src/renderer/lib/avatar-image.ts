/**
 * Avatar image resolution (POO-487).
 *
 * `avatarUrl` is a PATH-style URL (`/api/avatars/<userId>?v=<content sha>`)
 * that only reads with the SESSION bearer — the desktop holds a bearer
 * token, not the server's cookie, so the string can never ride a plain
 * <img src>. This module fetches the BYTES through the server-core wrapper
 * (`adminFetchAvatarImage`, bearer-authenticated) and hands out local
 * object URLs.
 *
 * Cache: keyed by the FULL avatarUrl string — the `?v=sha` sentinel makes it
 * content-addressed, so one user+version is fetched once per session and
 * shared by every surface (TopBar, menu, panels, directory). Failures are
 * negative-cached so a broken image degrades to the initials block without
 * refetch storms.
 */

import { useEffect, useState } from 'react'
import { isAvatarImagePath } from '@polo-ai/shared/admin/me-profile'

const objectUrlCache = new Map<string, string>()
/** POO-487 review D1: failures are negative-cached with a short TTL — the
 * initials block shows without refetch storms, but a path that failed during
 * a transient outage (or before sign-in completed) retries after the window. */
const failedPaths = new Map<string, number>()
const FAILED_PATH_TTL_MS = 60_000
const inFlight = new Map<string, Promise<string | null>>()
const MAX_CACHED_OBJECT_URLS = 200

function isNegativelyCached(path: string): boolean {
  const failedAt = failedPaths.get(path)
  if (failedAt === undefined) return false
  if (Date.now() - failedAt >= FAILED_PATH_TTL_MS) {
    failedPaths.delete(path)
    return false
  }
  return true
}

async function resolveAvatarObjectUrl(path: string): Promise<string | null> {
  const cached = objectUrlCache.get(path)
  if (cached) return cached
  if (isNegativelyCached(path)) return null
  const pending = inFlight.get(path)
  if (pending) return pending

  const promise = (async () => {
    try {
      const api = (globalThis as unknown as { electronAPI?: { adminFetchAvatarImage?: unknown } }).electronAPI
      if (typeof api?.adminFetchAvatarImage !== 'function') return null
      if (!isAvatarImagePath(path)) return null
      const result = await (api as unknown as {
        adminFetchAvatarImage: (path: string) => Promise<{ success: boolean; bytes?: Uint8Array; mime?: string | null }>
      }).adminFetchAvatarImage(path)
      if (!result.success || !result.bytes || result.bytes.byteLength === 0) {
        failedPaths.set(path, Date.now())
        return null
      }
      // Copy into a plain ArrayBuffer-backed view (≤4MB) — BlobPart-compatible.
      const blob = new Blob([Uint8Array.from(result.bytes)], { type: result.mime ?? 'image/png' })
      const url = URL.createObjectURL(blob)
      if (objectUrlCache.size >= MAX_CACHED_OBJECT_URLS) {
        const oldest = objectUrlCache.keys().next().value
        if (oldest !== undefined) {
          const stale = objectUrlCache.get(oldest)
          if (stale) URL.revokeObjectURL(stale)
          objectUrlCache.delete(oldest)
        }
      }
      objectUrlCache.set(path, url)
      return url
    } catch {
      failedPaths.set(path, Date.now())
      return null
    } finally {
      inFlight.delete(path)
    }
  })()
  inFlight.set(path, promise)
  return promise
}

/**
 * Hook: path-style avatarUrl → local object URL (null until loaded, or
 * permanently on failure → the caller's initials block shows).
 */
export function useAvatarImageSrc(path: string | null | undefined): string | null {
  const [src, setSrc] = useState<string | null>(() => (path ? objectUrlCache.get(path) ?? null : null))

  useEffect(() => {
    if (!path) {
      setSrc(null)
      return
    }
    const cached = objectUrlCache.get(path)
    if (cached) {
      setSrc(cached)
      return
    }
    let alive = true
    void resolveAvatarObjectUrl(path).then(url => {
      if (alive) setSrc(url)
    })
    return () => {
      alive = false
    }
  }, [path])

  return src
}

/** POO-487 review D1: the cached bytes were read under the PREVIOUS account's
 * session bearer — on any account session change (login/logout/kick) the
 * whole avatar cache is dropped so no old-account image can survive into the
 * next account's surfaces. */
export function clearAvatarImageCacheForAccountChange(): void {
  for (const url of objectUrlCache.values()) URL.revokeObjectURL(url)
  objectUrlCache.clear()
  failedPaths.clear()
  inFlight.clear()
}

/** Test seam: drop every cached object URL (revokes the URLs). */
export function __resetAvatarImageCacheForTests(): void {
  clearAvatarImageCacheForAccountChange()
}
