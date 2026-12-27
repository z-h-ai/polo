import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StoredSession } from '../types.ts'
import {
  clearApprovedPlan,
  getApprovedPlan,
  saveSession,
  setApprovedPlan,
  SESSION_PERSISTENT_FIELDS,
} from '../index.ts'

/**
 * POO-569 B2 — the approved-plan marker's storage contract (D6):
 * set → read → persist → clear. The marker is INDEPENDENT of
 * pendingPlanExecution (that one is cleared at execution dispatch and cannot
 * cover a mid-execution auto compaction), so its round-trip is pinned here.
 */

function makeTmpDir(): string {
  const dir = join(tmpdir(), `approved-plan-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function makeStoredSession(workspaceRootPath: string, id = 'session-1'): StoredSession {
  return {
    id,
    workspaceRootPath,
    createdAt: 1000,
    lastUsedAt: 1000,
    messages: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
  } as unknown as StoredSession
}

describe('POO-569 B2 approvedPlan storage', () => {
  it('the field is a declared persistent field', () => {
    expect(SESSION_PERSISTENT_FIELDS).toContain('approvedPlan')
  })

  it('set → get → clear round-trip; a second accept overwrites', async () => {
    const root = makeTmpDir()
    try {
      await saveSession(makeStoredSession(root, 's1'))
      expect(getApprovedPlan(root, 's1')).toBeNull()

      await setApprovedPlan(root, 's1', '/Users/wow/project/plans/plan-a.md')
      const first = getApprovedPlan(root, 's1')
      expect(first?.planPath).toBe('/Users/wow/project/plans/plan-a.md')
      expect(typeof first?.approvedAt).toBe('number')

      // A later accept overwrites the marker (new plan wins).
      await setApprovedPlan(root, 's1', '/Users/wow/project/plans/plan-b.md')
      expect(getApprovedPlan(root, 's1')?.planPath).toBe('/Users/wow/project/plans/plan-b.md')

      // The cleared marker stays cleared across a re-read.
      await clearApprovedPlan(root, 's1')
      expect(getApprovedPlan(root, 's1')).toBeNull()
      expect(getApprovedPlan(root, 's1')).toBeNull()

      // Clearing a session without a marker is a no-op, not a crash.
      await clearApprovedPlan(root, 's1')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('the marker persists to disk (a fresh read sees it — restart proof)', async () => {
    const root = makeTmpDir()
    try {
      await saveSession(makeStoredSession(root, 's2'))
      await setApprovedPlan(root, 's2', '/Users/wow/project/plans/persist.md')
      // The session file's header carries the field — the restart proof.
      const sessionFile = join(root, 'sessions', 's2', 'session.jsonl')
      expect(existsSync(sessionFile)).toBe(true)
      const header = JSON.parse(readFileSync(sessionFile, 'utf8').split('\n')[0]!)
      expect(header.approvedPlan).toEqual({ planPath: '/Users/wow/project/plans/persist.md', approvedAt: expect.any(Number) })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a session without the marker reads null; unknown sessions are no-ops', async () => {
    const root = makeTmpDir()
    try {
      await saveSession(makeStoredSession(root, 's3'))
      expect(getApprovedPlan(root, 's3')).toBeNull()
      await setApprovedPlan(root, 'missing', '/x.md')
      await clearApprovedPlan(root, 'missing')
      expect(getApprovedPlan(root, 'missing')).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
