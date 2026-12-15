import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager, createManagedSession } from '../SessionManager.ts'

/**
 * POO-373 F1 — `getSessionArtifactRoots`: the confirm-exemption boundary
 * must judge EVERY directory the Agent may write artifacts into. Release
 * evidence (F1): real project sessions write into the PROJECT STORAGE dir
 * (`{ws}/project-sessions/{projectId}/sessions/{id}` — session.jsonl,
 * attachments, downloads) while the backend, when it never learns that dir,
 * routes the agent's data/plans to the LEGACY layout
 * `{ws}/sessions/{id}`. One root alone always misses half the writes.
 */

const WORKSPACE_ID = 'ws-artifact-roots'
const PROJECT_ID = 'prj-artifact-roots'
const SESSION_ID = 'sess-artifact-roots'

function seed(sm: SessionManager, tmpRoot: string, sessionFields: Record<string, unknown>): void {
  const managed = createManagedSession(
    { id: SESSION_ID, name: 'artifact roots session', createdAt: Date.now(), ...sessionFields },
    { id: WORKSPACE_ID, name: 'WS', rootPath: tmpRoot, createdAt: Date.now() } as never,
  )
  ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
}

describe('getSessionArtifactRoots (POO-373 F1)', () => {
  const tmpRoots: string[] = []
  afterEach(() => {
    for (const root of tmpRoots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it('a PROJECT session reports TWO roots: the storage dir and the legacy layout dir', () => {
    const sm = new SessionManager()
    const tmpRoot = mkdtempSync(join(tmpdir(), 'sm-artifact-roots-'))
    tmpRoots.push(tmpRoot)
    try {
      seed(sm, tmpRoot, { productSpaceId: 'space-x', projectId: PROJECT_ID })
      const roots = sm.getSessionArtifactRoots(SESSION_ID)
      expect(roots).toHaveLength(2)
      // The project STORAGE dir (getSessionPath spelling).
      expect(roots).toContain(join(tmpRoot, 'project-sessions', PROJECT_ID, 'sessions', SESSION_ID))
      // The LEGACY layout dir the backend falls back to.
      expect(roots).toContain(join(tmpRoot, 'sessions', SESSION_ID))
    } finally {
      void tmpRoot
    }
  })

  it('a LEGACY session (no project binding) has both layouts identical — ONE deduped root', () => {
    const sm = new SessionManager()
    const tmpRoot = mkdtempSync(join(tmpdir(), 'sm-artifact-roots-legacy-'))
    tmpRoots.push(tmpRoot)
    try {
      seed(sm, tmpRoot, {})
      const roots = sm.getSessionArtifactRoots(SESSION_ID)
      expect(roots).toEqual([join(tmpRoot, 'sessions', SESSION_ID)])
    } finally {
      void tmpRoot
    }
  })

  it('an UNKNOWN session returns an empty list (fail closed)', () => {
    const sm = new SessionManager()
    expect(sm.getSessionArtifactRoots('sess-does-not-exist')).toEqual([])
  })
})
