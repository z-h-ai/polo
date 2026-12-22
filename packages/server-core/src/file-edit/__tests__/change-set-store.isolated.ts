/**
 * POO-450 (U6): the change-set store — record/list/undone semantics, the
 * per-path cap, the JSON mirror under `CONFIG_DIR/file-edit/change-sets/`,
 * corrupt-mirror tolerance, and the `file:edit { op: 'changeSets' }` wiring.
 *
 * Run: bun test ./packages/server-core/src/file-edit/__tests__/change-set-store.isolated.ts
 */

import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// Config-dir closure BEFORE the first shared-config import (the journal/
// file-history convention: follow an already-set dir from another suite).
process.env.POLO_AI_CONFIG_DIR ??= mkdtempSync(join(tmpdir(), 'polo450-change-set-store-'))

const {
  recordChangeSet,
  listChangeSetsFor,
  changeSetByToolUseId,
  markChangeSetRecordsUndone,
  resetChangeSetStoreForTests,
  changeSetMirrorPathForTests,
  CHANGE_SET_STORE_LIMITS,
} = await import('../change-set-store')
const { dispatchFileEdit } = await import('../write-pipeline')
const { CONFIG_DIR: configDir } = await import('@polo-ai/shared/config')
const { describe, expect, it, afterAll } = await import('bun:test')
import type { FileEditChangeRecord } from '@polo-ai/shared/protocol'

function record(id: string): FileEditChangeRecord {
  return { id, anchor: { kind: 'text', line: 1, col: 1 }, before: 'a', after: 'b', op: 'replace-text', locate: { line: 1 } }
}

const P = '/tmp/w/change-set-store/report.md'

function set(overrides: { toolUseId?: string; records?: FileEditChangeRecord[]; note?: string; needsReply?: boolean; undoneIds?: string[] } = {}) {
  return {
    realPath: P,
    toolUseId: overrides.toolUseId ?? 'fe-1',
    records: overrides.records ?? [record('k:1')],
    ...(overrides.note !== undefined ? { note: overrides.note } : {}),
    ...(overrides.needsReply !== undefined ? { needsReply: overrides.needsReply } : {}),
    ...(overrides.undoneIds !== undefined ? { undoneIds: overrides.undoneIds } : {}),
  }
}

afterAll(() => {
  // Keep the machine clean when this suite owns the sandbox dir.
  if (configDir.startsWith(tmpdir())) rmSync(configDir, { recursive: true, force: true })
})

describe('change-set store (POO-450 U6)', () => {
  it('limits follow the list op schema', () => {
    expect(CHANGE_SET_STORE_LIMITS.setsPerPath).toBe(100)
  });

  it('records, lists NEWEST first, and indexes by toolUseId', () => {
    resetChangeSetStoreForTests()
    recordChangeSet(set({ toolUseId: 'fe-1', note: '第一轮' }))
    recordChangeSet(set({ toolUseId: 'fe-2', records: [record('j:1'), record('j:2')] }))
    const sets = listChangeSetsFor(P)
    expect(sets.map(s => s.toolUseId)).toEqual(['fe-2', 'fe-1'])
    expect(sets[0]!.records).toHaveLength(2)
    expect(changeSetByToolUseId('fe-1')?.note).toBe('第一轮')
    expect(changeSetByToolUseId('missing')).toBeNull()
    // The set id is deterministic per path+toolUseId and carries the schema id cap.
    expect(sets[0]!.id).toMatch(/^cs-[0-9a-f]{16}$/)
    expect(listChangeSetsFor('/tmp/w/other.md')).toHaveLength(0)
  });

  it('re-recording the same toolUseId REPLACES its set (no duplicate stacking)', () => {
    resetChangeSetStoreForTests()
    recordChangeSet(set({ toolUseId: 'fe-1' }))
    recordChangeSet(set({ toolUseId: 'fe-1', records: [record('k:1'), record('k:2')] }))
    expect(listChangeSetsFor(P)).toHaveLength(1)
    expect(changeSetByToolUseId('fe-1')!.records).toHaveLength(2)
  });

  it('markUndone merges ids and keeps the newest-first order', () => {
    resetChangeSetStoreForTests()
    recordChangeSet(set({ toolUseId: 'fe-1' }))
    recordChangeSet(set({ toolUseId: 'fe-2' }))
    const updated = markChangeSetRecordsUndone(P, 'fe-1', ['k:1'])
    expect(updated!.undoneIds).toEqual(['k:1'])
    expect(markChangeSetRecordsUndone(P, 'fe-1', ['k:1', 'ghost'])!.undoneIds).toEqual(['k:1'])
    expect(markChangeSetRecordsUndone(P, 'missing', ['k:1'])).toBeNull()
    expect(listChangeSetsFor(P).map(s => s.toolUseId)).toEqual(['fe-2', 'fe-1'])
  });

  it('caps per path at 100 sets, dropping the OLDEST', () => {
    resetChangeSetStoreForTests()
    for (let i = 0; i < CHANGE_SET_STORE_LIMITS.setsPerPath + 5; i++) {
      recordChangeSet(set({ toolUseId: `fe-${i}` }))
    }
    const sets = listChangeSetsFor(P)
    expect(sets).toHaveLength(CHANGE_SET_STORE_LIMITS.setsPerPath)
    expect(sets[0]!.toolUseId).toBe(`fe-${CHANGE_SET_STORE_LIMITS.setsPerPath + 4}`)
    expect(changeSetByToolUseId('fe-0')).toBeNull()
    expect(changeSetByToolUseId(`fe-${CHANGE_SET_STORE_LIMITS.setsPerPath + 4}`)).not.toBeNull()
  });

  it('mirrors to CONFIG_DIR/file-edit/change-sets/<sha(realPath)>.json and reads back in a FRESH memory', async () => {
    resetChangeSetStoreForTests()
    recordChangeSet(set({ toolUseId: 'fe-mirror', note: '镜像' }))
    const mirror = changeSetMirrorPathForTests(P)
    expect(mirror.startsWith(join(configDir, 'file-edit', 'change-sets'))).toBe(true)
    expect(existsSync(mirror)).toBe(true)
    const parsed = JSON.parse(readFileSync(mirror, 'utf-8'))
    expect(parsed.version).toBe(1)
    expect(parsed.sets).toHaveLength(1)
    expect(parsed.sets[0].toolUseId).toBe('fe-mirror')

    // A fresh module instance (a restarted client) reads the mirror back.
    const mod = await import(`../change-set-store?restart=${Date.now()}`)
    const sets = mod.listChangeSetsFor(P)
    expect(sets).toHaveLength(1)
    expect(sets[0].toolUseId).toBe('fe-mirror')
    expect(mod.changeSetByToolUseId('fe-mirror')).not.toBeNull()
  });

  it('a corrupt mirror degrades to memory alone (never fails a read)', async () => {
    resetChangeSetStoreForTests()
    const other = '/tmp/w/change-set-store/corrupt.md'
    const mirror = changeSetMirrorPathForTests(other)
    recordChangeSet({ realPath: other, toolUseId: 'fe-c', records: [record('c:1')] })
    expect(listChangeSetsFor(other)).toHaveLength(1)
    // The mirror on disk becomes garbage (crashed write, hand edit…).
    writeFileSync(mirror, '{not json at all', 'utf-8')
    // A fresh module instance reads it back as empty — no throw, no guessing.
    const mod = await import(`../change-set-store?corrupt=${Date.now()}`)
    expect(mod.listChangeSetsFor(other)).toHaveLength(0)
    // And the authoritative memory state still answers.
    expect(listChangeSetsFor(other)).toHaveLength(1)
  });

  it('file:edit changeSets list op reads THIS store (U2 placeholder wired)', async () => {
    resetChangeSetStoreForTests()
    recordChangeSet(set({ toolUseId: 'fe-wired' }))
    const response = await dispatchFileEdit({ op: 'changeSets', action: 'list', path: P }, {})
    expect(response.op).toBe('changeSets')
    const result = response.result as { sets: Array<{ toolUseId: string }> }
    expect(result.sets.map(s => s.toolUseId)).toEqual(['fe-wired'])
  });
});
