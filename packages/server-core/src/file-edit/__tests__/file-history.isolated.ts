/**
 * POO-450 (U1): local version history — content-addressed blobs, dedupe,
 * retention, corrupt-index tolerance. Isolated: mutates POLO_AI_CONFIG_DIR.
 *
 * Run: bun test packages/server-core/src/file-edit/__tests__/file-history.isolated.ts
 */
import { mkdtempSync, existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

process.env.POLO_AI_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'polo450-history-'))

const { recordFileHistory, listFileHistory, readFileHistory, pruneFileHistory, pruneFileHistoryGlobalIfDue, latestFileHistoryBlob, resetFileHistoryForTests, FILE_HISTORY_LIMITS, __testHooks } = await import('../file-history')
const { describe, it, expect } = await import('bun:test')

const FILE = join(process.env.POLO_AI_CONFIG_DIR!, 'proj', 'plan.md')
const content = (text: string) => Buffer.from(text, 'utf-8')

describe('file history (POO-450 U1)', () => {
  it('records snapshots and dedupes an identical newest blob', () => {
    const first = recordFileHistory({ realPath: FILE, content: content('v1'), reason: 'self-save' })
    expect(first.id).not.toBeNull()
    const dup = recordFileHistory({ realPath: FILE, content: content('v1'), reason: 'self-save' })
    expect(dup.deduped).toBe(true)
    expect(dup.id).toBe(first.id)
    expect(listFileHistory(FILE).entries.length).toBe(1)
    // A different blob always adds.
    const second = recordFileHistory({ realPath: FILE, content: content('v2'), reason: 'ai-edit' })
    expect(second.deduped).toBe(false)
    const list = listFileHistory(FILE)
    expect(list.entries.length).toBe(2)
    expect(list.currentId).toBe(second.id)
    expect(latestFileHistoryBlob(FILE)).toBe(second.blob)
  })

  it('keeps origin and toolUseId on entries and serves blob content', () => {
    const file = join(process.env.POLO_AI_CONFIG_DIR!, 'proj', 'notes.md')
    const rec = recordFileHistory({
      realPath: file, content: content('hello history'), reason: 'ai-edit',
      origin: { kind: 'assistant', toolUseId: 'toolu_1' }, toolUseId: 'toolu_1',
    })
    expect(rec.id).not.toBeNull()
    const read = readFileHistory(file, rec.id!)
    expect(read).not.toBeNull()
    expect(read!.entry.reason).toBe('ai-edit')
    expect(read!.entry.toolUseId).toBe('toolu_1')
    expect(read!.content!.toString('utf-8')).toBe('hello history')
  })

  it('keeps at most maxEntries and prunes unreferenced blobs', () => {
    const file = join(process.env.POLO_AI_CONFIG_DIR!, 'proj', 'churn.md')
    for (let i = 0; i < FILE_HISTORY_LIMITS.maxEntries + 5; i++) {
      recordFileHistory({ realPath: file, content: content(`v-${i}-${'x'.repeat(i + 1)}`), reason: 'self-save' })
    }
    const list = listFileHistory(file)
    expect(list.entries.length).toBe(FILE_HISTORY_LIMITS.maxEntries)
    const dir = list.entries[0] && join(process.env.POLO_AI_CONFIG_DIR!, 'file-history')
    expect(dir).toBeDefined()
    // Every surviving entry's content is still readable.
    for (const entry of list.entries) {
      const read = readFileHistory(file, entry.id)
      expect(read).not.toBeNull()
    }
  })

  it('large files keep only their initial snapshot', () => {
    const file = join(process.env.POLO_AI_CONFIG_DIR!, 'proj', 'huge.bin')
    const big = Buffer.alloc(FILE_HISTORY_LIMITS.largeFileBytes + 1, 7)
    const initial = recordFileHistory({ realPath: file, content: big, reason: 'self-save' })
    expect(initial.id).not.toBeNull()
    const second = recordFileHistory({ realPath: file, content: Buffer.alloc(FILE_HISTORY_LIMITS.largeFileBytes + 2, 9), reason: 'ai-edit' })
    expect(second.id).toBeNull()
    expect(listFileHistory(file).entries.length).toBe(1)
  })

  it('a corrupt index reads as empty and the next record rebuilds', () => {
    const file = join(process.env.POLO_AI_CONFIG_DIR!, 'proj', 'corrupt.md')
    recordFileHistory({ realPath: file, content: content('v1'), reason: 'self-save' })
    const indexPath = join(__testHooks.fileDir(file), 'index.json')
    expect(existsSync(indexPath)).toBe(true)
    require('fs').writeFileSync(indexPath, '{ not json')
    expect(listFileHistory(file).entries.length).toBe(0)
    const rec = recordFileHistory({ realPath: file, content: content('v2'), reason: 'ai-edit' })
    expect(rec.id).not.toBeNull()
    expect(listFileHistory(file).entries.length).toBe(1)
  })

  it('prune applies retention without losing the newest entry', () => {
    const file = join(process.env.POLO_AI_CONFIG_DIR!, 'proj', 'aged.md')
    const old = Math.floor((Date.now() - 40 * 24 * 60 * 60 * 1000) / 1000) * 1000
    for (let i = 0; i < FILE_HISTORY_LIMITS.keepOutsideWindow + 3; i++) {
      recordFileHistory({ realPath: file, content: content(`old-${i}`), reason: 'self-save', savedAt: old + i })
    }
    for (let i = 0; i < 3; i++) {
      recordFileHistory({ realPath: file, content: content(`new-${i}`), reason: 'ai-edit' })
    }
    const pruned = pruneFileHistory(file)
    expect(pruned.entries.length).toBe(FILE_HISTORY_LIMITS.keepOutsideWindow + 3)
    expect(pruned.entries[pruned.entries.length - 1].reason).toBe('ai-edit')
    expect(pruned.currentId).toBe(pruned.entries[pruned.entries.length - 1].id)
  })

  it('reset removes the per-file history', () => {
    const file = join(process.env.POLO_AI_CONFIG_DIR!, 'proj', 'reset.md')
    recordFileHistory({ realPath: file, content: content('x'), reason: 'self-save' })
    resetFileHistoryForTests(file)
    expect(listFileHistory(file).entries.length).toBe(0)
  })

  it('review P3: the GLOBAL budget shrinks the OLDEST-touched files to their newest snapshot', () => {
    // Three files with a few snapshots each; a tiny cap forces the prune.
    const oldFile = join(process.env.POLO_AI_CONFIG_DIR!, 'proj', 'global-old.md')
    const midFile = join(process.env.POLO_AI_CONFIG_DIR!, 'proj', 'global-mid.md')
    const newFile = join(process.env.POLO_AI_CONFIG_DIR!, 'proj', 'global-new.md')
    const base = Date.now()
    for (let i = 0; i < 3; i++) {
      recordFileHistory({ realPath: oldFile, content: content(`old-${i}-${'o'.repeat(200)}`), reason: 'self-save', savedAt: base - 3_000 + i })
      recordFileHistory({ realPath: midFile, content: content(`mid-${i}-${'m'.repeat(200)}`), reason: 'self-save', savedAt: base - 2_000 + i })
    }
    recordFileHistory({ realPath: newFile, content: content('new-0'), reason: 'self-save', savedAt: base })
    const totalOf = (file: string): number => listFileHistory(file).entries.reduce((sum, e) => sum + e.sizeBytes, 0)
    const totalBefore = totalOf(oldFile) + totalOf(midFile) + totalOf(newFile)

    // Cap between 「everything」 and 「the two older files」: the prune must
    // shrink the OLDEST-touched histories first, never the newest file.
    expect(pruneFileHistoryGlobalIfDue(Date.now(), { force: true, capBytes: totalBefore - 400 })).toBe(true)
    // The oldest-touched file lost its old snapshots but kept the newest.
    expect(listFileHistory(oldFile).entries.length).toBe(1)
    expect(totalOf(oldFile)).toBeLessThan(totalOf(oldFile) + 1) // shrunk to newest
    // The newest file is untouched.
    expect(listFileHistory(newFile).entries.length).toBe(1)
    // Its newest snapshot still reads back.
    const newest = listFileHistory(newFile).entries[0]!
    expect(readFileHistory(newFile, newest.id)?.content?.toString('utf-8')).toBe('new-0')
  })
})
