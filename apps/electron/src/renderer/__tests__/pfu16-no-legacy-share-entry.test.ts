/**
 * POO-367 PFU-16 — the legacy「沉淀到项目文件」hover entry stays gone.
 *
 * Source-scan (the no-blocked-url-copy pattern): the S-01 chain — the
 * user-message hover button (pc-share-message), the S-01 share dialog
 * component, and the prop chain (the share flags/callback names) — was
 * removed because saving to project files now rides the conversation
 * entries the host wires through SaveToProjectProvider (turn footer /
 * preview card header / link context menu / right-pane tab menu). If any
 * of these identifiers reappear under the renderer tree, the old entry came
 * back and this goes red.
 *
 * The scan INCLUDES test files (test doubles would otherwise re-introduce
 * the strings) and EXCLUDES this file (patterns are assembled from
 * fragments) and the i18n locales (they are data, not code, and live
 * outside the renderer anyway).
 * Run per-file: `bun test ./apps/electron/src/renderer/__tests__/pfu16-no-legacy-share-entry.test.ts`
 */

import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const RENDERER_DIR = join(import.meta.dir, '..')

// Assembled at runtime — a literal in this file would trip its own scan.
const FORBIDDEN_TOKENS: Array<{ name: string; value: string }> = [
  { name: 'hover share testid fragment', value: ['pc-share', '-message'].join('') },
  { name: 'S-01 share dialog component', value: ['ShareToProject', 'Dialog'].join('') },
  { name: 'S-01 share prop flag', value: ['canShare', 'ToProject'].join('') },
  { name: 'S-01 share prop callback', value: ['onShare', 'ToProject'].join('') },
  { name: 'legacy share-gate prop', value: ['projectShare', 'Enabled'].join('') },
  { name: 'S-01 share i18n namespace', value: ['projectContext.share', '.'].join('') },
]

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    try {
      walk(full, acc)
      continue
    } catch {
      // not a directory — fall through to the file branch
    }
    if (/\.(ts|tsx)$/.test(entry)) {
      acc.push(full)
    }
  }
  return acc
}

describe('PFU-16: the legacy S-01 share entry never returns', () => {
  it('no renderer source (tests included) references the removed S-01 chain', () => {
    const offenders: string[] = []
    for (const file of walk(RENDERER_DIR)) {
      if (file.endsWith('pfu16-no-legacy-share-entry.test.ts')) continue
      const text = readFileSync(file, 'utf8')
      for (const pattern of FORBIDDEN_TOKENS) {
        if (text.includes(pattern.value)) {
          offenders.push(`${file} → ${pattern.name}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
