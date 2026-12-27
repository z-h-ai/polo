// Hermetic config root FIRST: CONFIG_DIR is captured at module load, and the
// machine's real ~/.polo-ai must not leak into this fixture — see
// ./__tests__/hermetic-config-root.ts.
import './__tests__/hermetic-config-root.ts'
import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveSession, type StoredSession } from '@polo-ai/shared/sessions'
import { projectSessionStoreRoot } from '@polo-ai/shared/sessions/session-storage.ts'
import { createManagedSession, SessionManager } from './SessionManager.ts'

/**
 * D1 regression (car-1 acceptance LIN-04, fixed in 7d01c4bde): the approved-plan
 * marker's SessionManager RPC path resolved the session file at the LEGACY
 * workspace root instead of the session's ACTUAL store root
 * (POO-205 C5). For a project-bound session the two differ, so the write was a
 * silent no-op (no session.jsonl at the legacy root → storage helper returned
 * early) and the marker never persisted — the plan was never reinjected.
 *
 * This test pins the POST-FIX contract at the SessionManager layer: with a
 * session whose storeRootForManaged ≠ workspace.rootPath, setApprovedPlan /
 * getApprovedPlan / clearApprovedPlan land on the PROJECT store root, and the
 * legacy workspace-root copy (when one exists) is left untouched.
 */

const PLAN_PATH = '/Users/wow/project/plans/d1-regression-plan.md'

function makeStoredSession(workspaceRootPath: string, id: string): StoredSession {
  return {
    id,
    workspaceRootPath,
    createdAt: 1000,
    lastUsedAt: 1000,
    messages: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
  } as unknown as StoredSession
}

function headerOf(root: string, id: string): Record<string, unknown> {
  const file = join(root, 'sessions', id, 'session.jsonl')
  return JSON.parse(readFileSync(file, 'utf8').split('\n')[0]) as Record<string, unknown>
}

describe('D1 regression: approvedPlan marker honors the project-session store root', () => {
  it('setApprovedPlan lands in the project store root, not the legacy workspace root', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'd1-approved-plan-'))
    const projectId = 'prj-d1-regression'
    const projectRoot = projectSessionStoreRoot(workspaceRoot, projectId)
    const sessionId = '261227-d1-regression'
    try {
      // Seed headers at BOTH roots (the shape where the legacy copy exists —
      // pre-C7b sessions can have one) so a wrong-root write would visibly
      // land somewhere instead of silently no-oping.
      mkdirSync(join(workspaceRoot, 'sessions', sessionId), { recursive: true })
      mkdirSync(join(projectRoot, 'sessions', sessionId), { recursive: true })
      await saveSession(makeStoredSession(workspaceRoot, sessionId))
      await saveSession(makeStoredSession(projectRoot, sessionId))

      const workspace = { id: 'ws-d1', name: 'D1 workspace', rootPath: workspaceRoot, createdAt: 1000 }
      const managed = createManagedSession(
        { id: sessionId, projectId } as never,
        workspace as never,
      )
      const sm = new SessionManager()
      // The manager publishes hydrated sessions through this private map; the
      // harness registers ours the same way (same cast style as initGate).
      ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)

      await sm.setApprovedPlan(sessionId, PLAN_PATH)

      // The marker is readable through the manager (post-fix reads the ACTUAL root).
      const viaManager = await sm.getApprovedPlan(sessionId)
      expect(viaManager?.planPath).toBe(PLAN_PATH)

      // The marker is on disk in the PROJECT store root's header.
      const projectHeader = headerOf(projectRoot, sessionId)
      expect((projectHeader.approvedPlan as { planPath: string } | undefined)?.planPath).toBe(PLAN_PATH)

      // The legacy workspace-root copy carries NO marker — a write there is
      // exactly the D1 defect shape.
      const legacyHeader = headerOf(workspaceRoot, sessionId)
      expect(legacyHeader.approvedPlan).toBeUndefined()
      // The seeded legacy header is otherwise intact (untouched by the write).
      expect(legacyHeader.id).toBe(sessionId)

      // clearApprovedPlan also goes through the ACTUAL root.
      await sm.clearApprovedPlan(sessionId)
      expect(await sm.getApprovedPlan(sessionId)).toBeNull()
      expect(headerOf(projectRoot, sessionId).approvedPlan).toBeUndefined()
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true })
    }
  })

  it('D1b: persistSession does NOT erase the marker set moments earlier (in-memory mirror)', async () => {
    // The accept-and-compact sequence is setApprovedPlan → /compact →
    // persistSession within ~0.2s. Pre-D1b the persist rewrote the header
    // from an in-memory snapshot that did not carry the marker, so the
    // marker appeared on disk and then vanished.
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'd1-approved-plan-'))
    const projectId = 'prj-d1-regression'
    const projectRoot = projectSessionStoreRoot(workspaceRoot, projectId)
    const sessionId = '261227-d1b-race'
    try {
      mkdirSync(join(workspaceRoot, 'sessions', sessionId), { recursive: true })
      mkdirSync(join(projectRoot, 'sessions', sessionId), { recursive: true })
      await saveSession(makeStoredSession(projectRoot, sessionId))

      const workspace = { id: 'ws-d1', name: 'D1 workspace', rootPath: workspaceRoot, createdAt: 1000 }
      const managed = createManagedSession(
        { id: sessionId, projectId } as never,
        workspace as never,
      )
      const sm = new SessionManager()
      ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)

      await sm.setApprovedPlan(sessionId, PLAN_PATH)
      expect((headerOf(projectRoot, sessionId).approvedPlan as { planPath: string } | undefined)?.planPath).toBe(PLAN_PATH)

      // The persist that immediately follows (same as the /compact path)
      // must carry the marker forward, not erase it.
      ;(sm as unknown as { persistSession: (m: unknown) => void }).persistSession(managed)
      await (sm as unknown as { flushSession: (id: string) => Promise<void> }).flushSession(sessionId)

      expect((headerOf(projectRoot, sessionId).approvedPlan as { planPath: string } | undefined)?.planPath).toBe(PLAN_PATH)
      expect(await sm.getApprovedPlan(sessionId)?.planPath).toBe(PLAN_PATH)
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true })
    }
  })
})
