import { describe, expect, it, beforeAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve as resolvePath } from 'path'
import { searchSessions, setSearchPlatform } from '../search'
import type { PlatformServices } from '../../runtime/platform'

// POO-254: searchSessions must scan EVERY authoritative session root — the
// legacy `{workspace}/sessions` root AND the per-project stores
// `{workspace}/project-sessions/{projectId}/sessions` — and support an
// authoritative-directory allowlist plus a real maxSessions cap.

// rg discovery walks upwards from appRootPath looking for the vendored
// @vscode/ripgrep binary; the worktree root (5 levels up from __tests__)
// hosts the node_modules symlink that carries it.
const repoRoot = resolvePath(import.meta.dir, '../../../../..')

let workspaceRoot: string
let legacyRoot: string
let projectStoreRoot: string
let projectSessionsRoot: string

function writeSessionJsonl(sessionDir: string, keywords: string[]): void {
  mkdirSync(sessionDir, { recursive: true })
  const lines = [
    JSON.stringify({ id: 'hdr', type: 'summary', title: 'header line' }),
    ...keywords.map((keyword, index) =>
      JSON.stringify({
        id: `m-${index}`,
        type: 'user',
        content: `asked about ${keyword} in turn ${index}`,
      }),
    ),
  ]
  writeFileSync(join(sessionDir, 'session.jsonl'), lines.join('\n') + '\n')
}

describe('searchSessions multi-root scanning (POO-254)', () => {
  beforeAll(() => {
    setSearchPlatform({
      appRootPath: repoRoot,
      resourcesPath: '',
      isPackaged: false,
      appVersion: 'test',
      imageProcessor: {} as never,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    } as unknown as PlatformServices)
  })

  // Fresh fixture per test — each test below spawns its own rg.
  const setupFixture = () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'poo254-search-'))
    legacyRoot = join(workspaceRoot, 'sessions')
    projectStoreRoot = join(workspaceRoot, 'project-sessions', 'proj-1')
    projectSessionsRoot = join(projectStoreRoot, 'sessions')
    mkdirSync(legacyRoot, { recursive: true })
    mkdirSync(projectSessionsRoot, { recursive: true })
  }

  const teardownFixture = () => {
    rmSync(workspaceRoot, { recursive: true, force: true })
  }

  it('returns hits from BOTH the legacy root and a project store when both dirs are given', async () => {
    setupFixture()
    try {
      writeSessionJsonl(join(legacyRoot, 'sess-legacy'), ['poo254alpha'])
      writeSessionJsonl(join(projectSessionsRoot, 'sess-project'), ['poo254alpha'])

      const results = await searchSessions('poo254alpha', [legacyRoot, projectSessionsRoot])
      const ids = results.map(r => r.sessionId).sort()
      expect(ids).toEqual(['sess-legacy', 'sess-project'])
    } finally {
      teardownFixture()
    }
  })

  it('project-root-only scan returns the authoritative copy without double counting, and acceptSessionDir excludes the stale legacy dir', async () => {
    setupFixture()
    try {
      // Stale pre-project-store copy of the SAME session id in the legacy root.
      writeSessionJsonl(join(legacyRoot, 'sess-dup'), ['poo254beta'])
      writeSessionJsonl(join(projectSessionsRoot, 'sess-dup'), ['poo254beta'])

      // Authoritative set contains ONLY the project store dir.
      const projectOnly = await searchSessions('poo254beta', [projectSessionsRoot])
      expect(projectOnly).toHaveLength(1)
      expect(projectOnly[0].sessionId).toBe('sess-dup')

      // Both roots scanned, but the allowlist rejects the stale legacy dir:
      // the hit count must match the project-only scan (no double counting).
      const staleLegacyDir = resolvePath(join(legacyRoot, 'sess-dup'))
      const filtered = await searchSessions('poo254beta', [legacyRoot, projectSessionsRoot], {
        acceptSessionDir: dir => dir !== staleLegacyDir,
      })
      expect(filtered).toHaveLength(1)
      expect(filtered[0].sessionId).toBe('sess-dup')
      expect(filtered[0].matchCount).toBe(projectOnly[0].matchCount)

      // An allowlist rejecting everything yields no results at all.
      const none = await searchSessions('poo254beta', [legacyRoot, projectSessionsRoot], {
        acceptSessionDir: () => false,
      })
      expect(none).toEqual([])
    } finally {
      teardownFixture()
    }
  })

  it('returns [] when none of the dirs exist, and scans only the existing ones otherwise', async () => {
    setupFixture()
    try {
      const missingA = join(workspaceRoot, 'missing-a')
      const missingB = join(workspaceRoot, 'missing-b')
      expect(existsSync(missingA)).toBe(false)

      const none = await searchSessions('poo254gamma', [missingA, missingB])
      expect(none).toEqual([])

      writeSessionJsonl(join(projectSessionsRoot, 'sess-partial'), ['poo254delta'])
      const partial = await searchSessions('poo254delta', [missingA, projectSessionsRoot])
      expect(partial).toHaveLength(1)
      expect(partial[0].sessionId).toBe('sess-partial')
    } finally {
      teardownFixture()
    }
  })

  it('caps returned sessions at maxSessions with the highest matchCount first', async () => {
    setupFixture()
    try {
      writeSessionJsonl(join(legacyRoot, 'sess-a'), ['poo254epsilon', 'poo254epsilon', 'poo254epsilon'])
      writeSessionJsonl(join(legacyRoot, 'sess-b'), ['poo254epsilon', 'poo254epsilon'])
      writeSessionJsonl(join(legacyRoot, 'sess-c'), ['poo254epsilon'])

      const results = await searchSessions('poo254epsilon', [legacyRoot], { maxSessions: 2 })
      expect(results).toHaveLength(2)
      expect(results[0].sessionId).toBe('sess-a')
      expect(results[1].sessionId).toBe('sess-b')
      expect(results[0].matchCount).toBeGreaterThanOrEqual(results[1].matchCount)
    } finally {
      teardownFixture()
    }
  })

  it('scanning a whole store root, acceptSessionDir keeps only the allowed session dir of the two present', async () => {
    setupFixture()
    try {
      writeSessionJsonl(join(legacyRoot, 'sess-allow'), ['poo254theta'])
      writeSessionJsonl(join(legacyRoot, 'sess-deny'), ['poo254theta'])

      // Both session dirs live under the scanned root, but the allowlist
      // admits only one — the other must not surface (nor eat the
      // maxSessions budget, the filter runs before the cap).
      const allowedDir = resolvePath(join(legacyRoot, 'sess-allow'))
      const results = await searchSessions('poo254theta', legacyRoot, {
        acceptSessionDir: dir => dir === allowedDir,
      })
      expect(results).toHaveLength(1)
      expect(results[0].sessionId).toBe('sess-allow')
    } finally {
      teardownFixture()
    }
  })

  it('a single directory string stays supported (backward compatible)', async () => {
    setupFixture()
    try {
      writeSessionJsonl(join(legacyRoot, 'sess-legacy'), ['poo254zeta'])
      writeSessionJsonl(join(projectSessionsRoot, 'sess-project'), ['poo254zeta'])

      const results = await searchSessions('poo254zeta', legacyRoot)
      expect(results).toHaveLength(1)
      expect(results[0].sessionId).toBe('sess-legacy')

      // Non-existent single dir keeps the legacy behavior: [] instead of throw.
      const missing = await searchSessions('poo254zeta', join(workspaceRoot, 'missing-root'))
      expect(missing).toEqual([])
    } finally {
      teardownFixture()
    }
  })
})
