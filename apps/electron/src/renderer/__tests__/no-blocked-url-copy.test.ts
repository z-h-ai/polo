/**
 * POO-304 U1 (FP-20) — the renderer never ships blocked-URL English prose.
 *
 * Source-scan: NO file under `apps/electron/src/renderer/**` may contain the
 * main-process classifier's English sentences (the "malformed and cannot be
 * parsed" prose) or its "blocked" URL prefix. Blocked-URL outcomes surface
 * through the localized `link.blocked.generic` copy; `formatBlockedUrlError`'s
 * English output belongs to main-process logs only (packages/server-core and
 * its tests are exempt from this scan by design).
 *
 * The scan INCLUDES test files — test doubles must not re-introduce the
 * strings either (they read as fixtures for the very behavior being removed).
 * The patterns below are assembled from fragments so this file does not
 * match itself.
 * Run per-file: `bun test ./apps/electron/src/renderer/__tests__/no-blocked-url-copy.test.ts`
 */

import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const RENDERER_DIR = join(import.meta.dir, '..')

// Assembled at runtime — a literal in this file would trip its own scan.
const FORBIDDEN_PATTERNS: Array<{ name: string; value: string }> = [
  { name: 'is-malformed-sentence fragment', value: ['is ', 'malformed'].join('') },
  { name: 'url-blocked-prefix', value: ['URL', ' blocked'].join('') },
]

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      walk(full, acc)
    } else if (/\.(ts|tsx)$/.test(entry)) {
      acc.push(full)
    }
  }
  return acc
}

describe('renderer source carries no blocked-URL English prose (POO-304 FP-20)', () => {
  it('scans every .ts/.tsx file under src/renderer for the forbidden fragments', () => {
    const files = walk(RENDERER_DIR)
    expect(files.length).toBeGreaterThan(100)

    const offenders: string[] = []
    for (const file of files) {
      const content = readFileSync(file, 'utf-8')
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (content.includes(pattern.value)) {
          offenders.push(`${relative(RENDERER_DIR, file)} :: ${pattern.name}`)
        }
      }
    }

    expect(offenders).toEqual([])
  })
})
