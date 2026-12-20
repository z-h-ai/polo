/**
 * POO-433 (BUG-002) — source contract: `origin: 'internal'` on
 * `window.electronAPI.openUrl(url, { origin: 'internal' })` is the one switch
 * that exempts a poloai:// URL from the protocol-source permission clamp in
 * main's handleDeepLink. It is only meaningful for URLs THE APP ITSELF
 * assembled (new-session links the renderer builds — today: the EditPopover
 * mode picker, the sidebar「新窗口新对话」, the playground sample prompt).
 * Externally given URLs passed through (markdown links, webview fallbacks,
 * OAuth/share/admin URLs) must stay unlabeled — the OPEN_URL handler treats a
 * missing/unknown origin as external and clamps mode=allow-all/execute to ask.
 *
 * This scan pins the EXACT set of internal call sites across the renderer and
 * packages/ui non-test sources. A new `origin: 'internal'` call site (or a
 * moved one) must update ALLOWED_INTERNAL_OPEN_URL_FILES here explicitly —
 * that review friction is the point: every new internal claim is a decision
 * to keep full access for some link, and it must be one the app assembled.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/__tests__/open-url-internal-origin-contract.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const RENDERER_DIR = join(import.meta.dir, '..')
const UI_DIR = join(import.meta.dir, '../../../../../packages/ui/src')

/** The app-assembled new-session dispatch points (see the header comment). */
const ALLOWED_INTERNAL_OPEN_URL_FILES = [
  'apps/electron/src/renderer/components/ui/EditPopover.tsx',
  'apps/electron/src/renderer/components/app-shell/SidebarMenu.tsx',
  'apps/electron/src/renderer/playground/registry/browser-ui.tsx',
].map(relative => join(import.meta.dir, '../../../../..', relative))

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    try {
      walk(full, acc)
      continue
    } catch {
      // not a directory — fall through to the file branch
    }
    if (!/\.(ts|tsx)$/.test(entry)) continue
    // Non-test sources only: the contract governs shipped call sites.
    if (/(^|[\\/])__tests__([\\/])|\.test\.|\.isolated\./.test(full)) continue
    acc.push(full)
  }
  return acc
}

/** Extract the argument text of every `openUrl(...)` call via paren balance. */
function openUrlArgumentSpans(source: string): string[] {
  const spans: string[] = []
  const callPattern = /\bopenUrl\s*\(/g
  for (const match of source.matchAll(callPattern)) {
    let depth = 1
    let index = match.index + match[0].length
    const start = index
    while (index < source.length && depth > 0) {
      const ch = source[index]
      if (ch === '(') depth += 1
      else if (ch === ')') depth -= 1
      index += 1
    }
    if (depth === 0) spans.push(source.slice(start, index - 1))
  }
  return spans
}

describe('POO-433: openUrl origin internal call sites (source contract)', () => {
  it('renderer + packages/ui declare origin internal in exactly the allowed files', () => {
    const offenders: string[] = []
    const internalFiles = new Set<string>()
    const repoRoot = join(import.meta.dir, '../../../../..')
    for (const file of [...walk(RENDERER_DIR), ...walk(UI_DIR)]) {
      const source = readFileSync(file, 'utf8')
      const internalCalls = openUrlArgumentSpans(source)
        .filter(args => /origin:\s*['"]internal['"]/.test(args))
      if (internalCalls.length === 0) continue
      internalFiles.add(file)
      if (!ALLOWED_INTERNAL_OPEN_URL_FILES.includes(file)) {
        offenders.push(`${file.replace(repoRoot, '')} (${internalCalls.length} internal openUrl call(s) not in the allow list)`)
      }
    }

    expect(offenders).toEqual([])

    // The allow list must also stay EXACT — a file that stopped dispatching
    // internal URLs is removed from the list in the same change.
    const missing = ALLOWED_INTERNAL_OPEN_URL_FILES.filter(expected => !internalFiles.has(expected))
    expect(missing).toEqual([])
    expect([...internalFiles].sort()).toEqual([...ALLOWED_INTERNAL_OPEN_URL_FILES].sort())
  })
})
