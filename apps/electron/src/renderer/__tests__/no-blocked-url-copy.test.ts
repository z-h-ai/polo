/**
 * POO-304 U1 (FP-20) — the renderer never ships blocked-URL English prose.
 *
 * Source-scan: NO file under `apps/electron/src/renderer/**` or the shared
 * markdown components (`packages/ui/src/components/markdown/**` — 修复批
 * P2-9, the same tree renders chat links everywhere) may contain:
 * - the main-process classifier's English sentences ("malformed and cannot
 *   be parsed" prose) or its "blocked" URL prefix;
 * - the open-failure sentence prefixes Main attaches to bridge rejections
 *   (the two "Failed to open …" sentences — 修复批 P2-9, assembled below so
 *   this file does not match itself). Blocked-URL and open-failure outcomes
 *   surface through localized copy; the English originals belong to console
 *   logs only, phrased so they do not match ("File open rejected:", …).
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
const MARKDOWN_DIR = join(import.meta.dir, '../../../../../packages/ui/src/components/markdown')

// Assembled at runtime — a literal in this file would trip its own scan.
const FORBIDDEN_PATTERNS: Array<{ name: string; value: string }> = [
  { name: 'is-malformed-sentence fragment', value: ['is ', 'malformed'].join('') },
  { name: 'url-blocked-prefix', value: ['URL', ' blocked'].join('') },
  { name: 'open-url-failure-prefix', value: ['Failed to open', ' URL'].join('') },
  { name: 'open-file-failure-prefix', value: ['Failed to open', ' file'].join('') },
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
  it('scans every .ts/.tsx file under src/renderer and the markdown components for the forbidden fragments', () => {
    const files = [...walk(RENDERER_DIR), ...walk(MARKDOWN_DIR)]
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
