/**
 * POO-433 (BUG-002) — source contract for the protocol-source permission
 * clamp. `origin: 'internal'` is the one switch that exempts a poloai:// URL
 * from the clamp in main's handleDeepLink, so every way it can reach the
 * handler is pinned here:
 *
 *   1. `origin: 'internal'` literals anywhere in non-test code (not just
 *      openUrl(...) call sites — an options object built in a variable, an
 *      aliased helper, anything) must sit in the allow list;
 *   2. direct references to `RPC_CHANNELS.shell.OPEN_URL` (a hand-rolled
 *      `client.invoke(...)` could smuggle `{ origin: 'internal' }` past the
 *      renderer) must sit in the allow list;
 *   3. `handleDeepLink(...)` calls under apps/electron/src/main whose
 *      argument list names `origin` must sit in the allow list.
 *
 * Allow list: the app-assembled new-session dispatch points (EditPopover,
 * SidebarMenu「新窗口新对话」, the playground sample prompt), the OPEN_URL RPC
 * handler (the only code allowed to FORWARD the renderer's flag), plus the
 * two structural exceptions documented below (the transport channel-map entry
 * that IS the sanctioned proxy mapping, and handleDeepLink's own declaration).
 * A new entry must update this test explicitly — that review friction is the
 * point: every new internal claim is a decision to keep full access for some
 * link, and it must be one the app assembled.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/__tests__/open-url-internal-origin-contract.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO_ROOT = join(import.meta.dir, '../../../../..')
const SCAN_DIRS = [
  join(REPO_ROOT, 'apps/electron/src'),
  join(REPO_ROOT, 'packages/ui/src'),
]

const EDIT_POPOVER = join(REPO_ROOT, 'apps/electron/src/renderer/components/ui/EditPopover.tsx')
const SIDEBAR_MENU = join(REPO_ROOT, 'apps/electron/src/renderer/components/app-shell/SidebarMenu.tsx')
const BROWSER_UI = join(REPO_ROOT, 'apps/electron/src/renderer/playground/registry/browser-ui.tsx')
const OPEN_URL_HANDLER = join(REPO_ROOT, 'apps/electron/src/main/handlers/system.ts')
/** Structural exception: the transport entry that IS the sanctioned proxy mapping. */
const OPEN_URL_CHANNEL_MAP = join(REPO_ROOT, 'apps/electron/src/transport/channel-map.ts')
/** Structural exception: handleDeepLink's own declaration names `origin` in its signature. */
const DEEP_LINK_MODULE = join(REPO_ROOT, 'apps/electron/src/main/deep-link.ts')

const ALLOWED_INTERNAL_ORIGIN_FILES = [EDIT_POPOVER, SIDEBAR_MENU, BROWSER_UI, OPEN_URL_HANDLER]
const ALLOWED_OPEN_URL_CHANNEL_FILES = [OPEN_URL_CHANNEL_MAP, OPEN_URL_HANDLER]
// The handler forwards a `deepLinkOrigin` VARIABLE (already vetted by the
// literal scan above) — an inline `origin` in a handleDeepLink call anywhere
// else is flagged.
const ALLOWED_HANDLE_DEEP_LINK_ORIGIN_FILES = [DEEP_LINK_MODULE]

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

/**
 * Strip comments so a doc comment MENTIONING `origin: 'internal'` is not
 * mistaken for a claim. Heuristic (documented): block comments go first;
 * line comments start at a `//` NOT preceded by `:` (so `https://…` in a
 * string survives).
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/([^:])\/\/[^\n]*/g, '$1')
}

/** Argument text of every `name(...)` call/declaration via paren balance. */
function callArgumentSpans(source: string, name: string): string[] {
  const spans: string[] = []
  const callPattern = new RegExp(`\\b${name}\\s*\\(`, 'g')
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

interface Violation {
  file: string
  kind: string
}

function scan(): Violation[] {
  const violations: Violation[] = []
  for (const file of SCAN_DIRS.flatMap(dir => walk(dir))) {
    const code = stripComments(readFileSync(file, 'utf8'))

    if (/\borigin:\s*['"]internal['"]/.test(code) && !ALLOWED_INTERNAL_ORIGIN_FILES.includes(file)) {
      violations.push({ file, kind: 'origin: \'internal\' literal outside the allow list' })
    }

    if (/RPC_CHANNELS\.shell\.OPEN_URL\b/.test(code) && !ALLOWED_OPEN_URL_CHANNEL_FILES.includes(file)) {
      violations.push({ file, kind: 'direct shell.OPEN_URL reference outside the allow list' })
    }

    if (
      file.startsWith(join(REPO_ROOT, 'apps/electron/src/main'))
      && callArgumentSpans(code, 'handleDeepLink').some(args => /\borigin\b/.test(args))
      && !ALLOWED_HANDLE_DEEP_LINK_ORIGIN_FILES.includes(file)
    ) {
      violations.push({ file, kind: 'handleDeepLink call passing an origin outside the allow list' })
    }
  }
  return violations
}

function expectAllowListExact(actual: Set<string>, expected: string[], label: string): string[] {
  // The allow list must also stay EXACT — a file that stopped making the
  // claim is removed from the list in the same change.
  const missing = expected.filter(path => !actual.has(path))
  if (missing.length > 0) {
    return [`${label}: allow-list entries no longer making the claim → ${missing.map(p => p.replace(REPO_ROOT, '')).join(', ')}`]
  }
  return []
}

describe('POO-433: internal-origin claims are pinned to the allow list (source contract)', () => {
  it('origin literals, shell.OPEN_URL references and handleDeepLink origins all sit in the allow lists', () => {
    const violations = scan()
    expect(violations.map(v => `${v.file.replace(REPO_ROOT, '')} → ${v.kind}`)).toEqual([])

    // Exactness checks (only meaningful when there are no violations above).
    const internalOriginFiles = new Set<string>()
    const openUrlChannelFiles = new Set<string>()
    const handleDeepLinkOriginFiles = new Set<string>()
    for (const file of SCAN_DIRS.flatMap(dir => walk(dir))) {
      const code = stripComments(readFileSync(file, 'utf8'))
      if (/\borigin:\s*['"]internal['"]/.test(code)) internalOriginFiles.add(file)
      if (/RPC_CHANNELS\.shell\.OPEN_URL\b/.test(code)) openUrlChannelFiles.add(file)
      if (
        file.startsWith(join(REPO_ROOT, 'apps/electron/src/main'))
        && callArgumentSpans(code, 'handleDeepLink').some(args => /\borigin\b/.test(args))
      ) handleDeepLinkOriginFiles.add(file)
    }
    const exactness = [
      ...expectAllowListExact(internalOriginFiles, ALLOWED_INTERNAL_ORIGIN_FILES, 'origin literals'),
      ...expectAllowListExact(openUrlChannelFiles, ALLOWED_OPEN_URL_CHANNEL_FILES, 'shell.OPEN_URL references'),
      ...expectAllowListExact(handleDeepLinkOriginFiles, ALLOWED_HANDLE_DEEP_LINK_ORIGIN_FILES, 'handleDeepLink origins'),
    ]
    expect(exactness).toEqual([])
  })
})
