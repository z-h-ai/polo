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
const failedPaths = new Set<string>()
const inFlight = new Map<string, Promise<string | null>>()
const MAX_CACHED_OBJECT_URLS = 200

async function resolveAvatarObjectUrl(path: string): Promise<string | null> {
  const cached = objectUrlCache.get(path)
  if (cached) return cached
  if (failedPaths.has(path)) return null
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
        failedPaths.add(path)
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
      failedPaths.add(path)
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

/** Test seam: drop every cached object URL (revokes the URLs). */
export function __resetAvatarImageCacheForTests(): void {
  for (const url of objectUrlCache.values()) URL.revokeObjectURL(url)
  objectUrlCache.clear()
  failedPaths.clear()
  inFlight.clear()
}
