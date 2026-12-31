/**
 * POO-450 (U2): the write pipeline — structured refusals, rev conflict,
 * atomicity, EOL/BOM round-trip, history hooks, grants. Isolated: mutates
 * POLO_AI_CONFIG_DIR and writes temp files.
 *
 * Run: bun test packages/server-core/src/file-edit/__tests__/write-pipeline.isolated.ts
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, chmodSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const configDir = mkdtempSync(join(tmpdir(), 'polo450-pipeline-'))
process.env.POLO_AI_CONFIG_DIR = configDir

const { writeTextFile, readTextFile, describeFile, listHistoryFor, restoreHistoryFor, checkWriteGrantFor, grantWriteFor } = await import('../write-pipeline')
const { resetWriteGrantsForTests, checkWriteGrant: _unused } = await import('../grants')
const { describe: bunDescribe, it, expect, beforeAll } = await import('bun:test')

// 工作区/会话领地必须与 POLO_AI_CONFIG_DIR 分离：POO-450 模型里 config 内部
// 一律 blocked（除 sessionDir），夹具若把 workspace 放进 configDir，被测的
// blocked 拒绝（write-pipeline 缺口修复）会把 own 写入一并拒掉。configDir
// 只留作 config-internal 沙盒（『blocks ~/.polo-ai internals』用例用）。
const workRoot = mkdtempSync(join(tmpdir(), 'polo450-work-'))
const WORK = join(workRoot, 'workspace')
const SESSION = join(workRoot, 'sessions', 's1')
const FILE = join(WORK, 'plan.md')
const ctx = { sessionDir: SESSION, workspaceDir: WORK, sessionId: 's1', workspaceId: 'w1' }

async function seed(text: string, eol: 'lf' | 'crlf' = 'lf', bom = false): Promise<string> {
  mkdirSync(WORK, { recursive: true })
  let body = text
  if (eol === 'crlf') body = body.replace(/\n/g, '\r\n')
  const head = bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0)
  writeFileSync(FILE, Buffer.concat([head, Buffer.from(body, 'utf-8')]))
  const read = await readTextFile(FILE, ctx)
  if (read.status !== 'ok') throw new Error('seed failed')
  return read.rev
}

bunDescribe('write pipeline (POO-450 U2)', () => {
  beforeAll(() => {
    mkdirSync(WORK, { recursive: true })
    mkdirSync(SESSION, { recursive: true })
  })

  it('writes a new file and returns written + history id', async () => {
    const result = await writeTextFile({ path: FILE, content: '# 计划\n\n第一段。\n', reason: 'self-save', origin: { kind: 'user' } }, ctx)
    expect(result.status).toBe('written')
    if (result.status !== 'written') return
    expect(result.historyId).not.toBeNull()
    expect(readFileSync(FILE, 'utf-8')).toBe('# 计划\n\n第一段。\n')
  })

  it('refuses missing paths and maps the closed refusal set', async () => {
    const missing = await writeTextFile({ path: join(WORK, 'nope.md'), content: 'x', baseRev: 'a'.repeat(64), reason: 'self-save' }, ctx)
    expect(missing.status).toBe('conflict') // baseRev with no file = conflict, currentRev empty
    const read = await readTextFile(join(WORK, 'nope.md'), ctx)
    expect(read.status).toBe('failed')
    if (read.status === 'failed') expect(read.reason).toBe('missing')
  })

  it('detects a rev conflict and does not write', async () => {
    const rev = await seed('base\n')
    const result = await writeTextFile({ path: FILE, content: 'evil\n', baseRev: 'f'.repeat(64), reason: 'ai-edit' }, ctx)
    expect(result.status).toBe('conflict')
    if (result.status === 'conflict') expect(result.currentRev).toBe(rev)
    expect(readFileSync(FILE, 'utf-8')).toBe('base\n')
  })

  // CNB runner（linux 容器）以 root 跑（-u root）：chmod 制造的不可写/不可读在 root 下失效，本用例的失败语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-76e-1kb47pr8l）。
  it.skipIf(process.getuid?.() === 0)('is atomic: a failing write leaves the target unchanged and history has the pre-change snapshot', async () => {
    const rev = await seed('before\n')
    // Make the target directory read-only so the temp write fails.
    chmodSync(WORK, 0o555)
    const result = await writeTextFile({ path: FILE, content: 'after\n', reason: 'ai-edit' }, ctx)
    chmodSync(WORK, 0o755)
    expect(result.status).toBe('io-error')
    expect(readFileSync(FILE, 'utf-8')).toBe('before\n')
    // No stray temp files.
    const strays = readdirSync(WORK).filter((n) => n.includes('.polo-tmp-'))
    expect(strays.length).toBe(0)
    // History recorded the pre-change snapshot.
    const history = listHistoryFor(FILE)
    expect(history.entries.length).toBeGreaterThan(0)
    expect(history.entries[history.entries.length - 1].savedAt).toBeGreaterThan(0)
    void rev
  })

  it('restores EOL and BOM on write', async () => {
    const rev = await seed('line1\nline2\r\nline3\n', 'lf', true)
    void rev
    const read = await readTextFile(FILE, ctx)
    if (read.status !== 'ok') throw new Error('read failed')
    expect(read.bom).toBe(true)
    expect(read.eol).toBe('lf')
    // The write restores CRLF + BOM from the caller's stored values.
    const result = await writeTextFile({ path: FILE, content: 'line1\nline9\n', reason: 'self-save', eol: 'crlf', bom: true }, ctx)
    expect(result.status).toBe('written')
    const raw = readFileSync(FILE)
    expect(raw[0]).toBe(0xef)
    expect(raw.includes(Buffer.from('line1\r\nline9\r\n', 'utf-8'))).toBe(true)
  })

  it('refuses writes above the 10MiB text cap', async () => {
    const big = 'x'.repeat(10 * 1024 * 1024 + 1)
    const result = await writeTextFile({ path: FILE, content: big, reason: 'self-save' }, ctx)
    expect(result.status).toBe('refused')
    if (result.status === 'refused') expect(result.reason).toBe('too-large')
  })

  // 真回归上报（POO-628 审查探针）：产品 write 管线缺 blocked 判定——
  // resolveWriteScope 判出 config-internal 后 writeTextFile/writeBinaryFile
  // 不再检查 scope，直接进 grant 门（POO-450 时代既有缺口，探针实证
  // remembered-grants.json 被改写）。产品已补 blocked 拒绝（write-pipeline
  // writeTextFile/writeBinaryFile），本用例全平台钉住该拒绝——不再依赖
  // darwin 符号链接 TMPDIR 下 validateFilePath 的形状错位「碰巧拒绝」。
  it('blocks ~/.polo-ai internals outside the session dir', async () => {
    const internal = join(configDir, 'remembered-grants.json')
    writeFileSync(internal, '{"version":1,"scopes":{}}')
    const result = await writeTextFile({ path: internal, content: 'evil', reason: 'ai-edit' }, ctx)
    expect(result.status).toBe('refused')
    if (result.status === 'refused') expect(result.reason).toBe('out-of-scope')
    // 拒绝必须落在写盘前：原内容原样，不得被 'evil' 覆盖。
    expect(readFileSync(internal, 'utf-8')).toBe('{"version":1,"scopes":{}}')
  })

  it('history: list + read + restore round-trip', async () => {
    const file = join(WORK, 'roundtrip.md')
    await writeTextFile({ path: file, content: 'one\n', reason: 'self-save', origin: { kind: 'user' } }, ctx)
    await writeTextFile({ path: file, content: 'two\n', reason: 'ai-edit', origin: { kind: 'assistant', toolUseId: 't1' } }, ctx)
    const history = listHistoryFor(file)
    expect(history.entries.length).toBe(2)
    const firstId = history.entries[0].id
    const read = await import('../write-pipeline').then((m) => m.readHistoryEntry(file, firstId))
    expect(read.status).toBe('ok')
    // Restore the first version (no baseRev → no conflict).
    const restored = await restoreHistoryFor(file, firstId, ctx)
    expect(restored.status).toBe('written')
    expect(readFileSync(file, 'utf-8')).toBe('one\n')
    // Reading a bogus id fails with a closed reason.
    const bad = await import('../write-pipeline').then((m) => m.readHistoryEntry(file, 'nope'))
    expect(bad.status).toBe('failed')
  })

  it('grant gate: assistant writes in ask mode need a grant; once grants are consumable', async () => {
    resetWriteGrantsForTests()
    const grants = await import('../grants')
    const externalPath = '/some/downloads/note.md'
    // external + renderer origin → required.
    expect(grants.externalGrantRequired({ writeScope: 'external', origin: { kind: 'user' } })).toBe(true)
    // external + assistant in allow-all → exempt; in ask → required.
    expect(grants.externalGrantRequired({ writeScope: 'external', origin: { kind: 'assistant' }, sessionPermissionMode: 'allow-all' })).toBe(false)
    expect(grants.externalGrantRequired({ writeScope: 'external', origin: { kind: 'assistant' }, sessionPermissionMode: 'ask' })).toBe(true)
    // own never requires.
    expect(grants.externalGrantRequired({ writeScope: 'own', origin: { kind: 'user' } })).toBe(false)
    // once grant flow.
    expect(grants.checkWriteGrant({ realPath: externalPath, writeScope: 'external', origin: { kind: 'user' } })).toEqual({ required: true, granted: false })
    grants.grantWrite({ realPath: externalPath, level: 'once' })
    expect(grants.checkWriteGrant({ realPath: externalPath, writeScope: 'external', origin: { kind: 'user' } }).granted).toBe(true)
    grants.consumeOnceGrant(externalPath)
    expect(grants.checkWriteGrant({ realPath: externalPath, writeScope: 'external', origin: { kind: 'user' } }).granted).toBe(false)
    // session grant flow.
    grants.grantWrite({ realPath: externalPath, level: 'session', sessionId: 's9' })
    expect(grants.checkWriteGrant({ realPath: externalPath, writeScope: 'external', origin: { kind: 'user' }, sessionId: 's9' }).granted).toBe(true)
    // persistent grant flow (project level → remembered grants store, workspace scope).
    grants.grantWrite({ realPath: externalPath, level: 'project', workspaceId: 'w-test' })
    expect(grants.checkWriteGrant({ realPath: externalPath, writeScope: 'external', origin: { kind: 'user' }, workspaceId: 'w-test' }).granted).toBe(true)
    // A different workspace does not inherit the grant.
    expect(grants.checkWriteGrant({ realPath: externalPath, writeScope: 'external', origin: { kind: 'user' }, workspaceId: 'w-other' }).granted).toBe(false)
    const viaApi = await checkWriteGrantFor(FILE, ctx)
    expect(viaApi.writeScope).toBe('own')
    expect(viaApi.required).toBe(false)
  })

  it('describe returns text metadata with rev', async () => {
    await seed('describe me\n')
    const d = await describeFile(FILE, ctx)
    expect(d.kind).toBe('text')
    expect(d.textEditable).toBe(true)
    expect(d.rev).toMatch(/^[0-9a-f]{64}$/)
  })

  it('identical content is a no-op write that keeps history stable', async () => {
    await seed('same\n')
    const before = listHistoryFor(FILE)
    const result = await writeTextFile({ path: FILE, content: 'same\n', reason: 'self-save' }, ctx)
    expect(result.status).toBe('written')
    const after = listHistoryFor(FILE)
    expect(after.entries.length).toBe(before.entries.length)
  })

  it('review P1-2: two SAME-baseRev concurrent writes resolve to exactly one written + one conflict', async () => {
    const rev = await seed('racy\n')
    // Both writers carry the SAME stale rev; the rev check runs INSIDE the
    // per-file lock now, so the second writer must re-read and conflict —
    // the old lock-external check answered `written` twice and the disk
    // ended up as "last writer wins" with the first edit silently lost.
    const [first, second] = await Promise.all([
      writeTextFile({ path: FILE, content: 'one\n', baseRev: rev, reason: 'ai-edit' }, ctx),
      writeTextFile({ path: FILE, content: 'two\n', baseRev: rev, reason: 'ai-edit' }, ctx),
    ])
    const statuses = [first.status, second.status].sort()
    expect(statuses).toEqual(['conflict', 'written'])
    // The disk holds EXACTLY ONE of the two edits — never a silent merge.
    const text = readFileSync(FILE, 'utf-8')
    expect(text === 'one\n' || text === 'two\n').toBe(true)
  })

  it('review P1-2: a read issued while a write races answers one side, never torn bytes', async () => {
    await seed('stable\n')
    const results = await Promise.all([
      writeTextFile({ path: FILE, content: 'next\n', reason: 'self-save' }, ctx),
      readTextFile(FILE, ctx),
    ])
    const write = results[0]
    const read = results[1]
    expect(write.status).toBe('written')
    expect(read.status).toBe('ok')
    if (read.status !== 'ok') return
    // The read rides the same lock: its rev matches either the old or the
    // new bytes — a consistent snapshot, never interleaved output.
    expect(read.content === 'stable\n' || read.content === 'next\n').toBe(true)
    if (read.content === 'next\n') expect(read.rev).toBe((write as { rev: string }).rev)
  })

  it('review P3: the write preserves the file mode (a 755 script keeps its bit)', async () => {
    const script = join(WORK, 'run.sh')
    mkdirSync(WORK, { recursive: true })
    writeFileSync(script, '#!/bin/sh\necho hi\n')
    chmodSync(script, 0o755)
    const result = await writeTextFile({ path: script, content: '#!/bin/sh\necho bye\n', reason: 'self-save' }, ctx)
    expect(result.status).toBe('written')
    expect(readFileSync(script, 'utf-8')).toBe('#!/bin/sh\necho bye\n')
    const { statSync: statOf } = await import('fs')
    expect(statOf(script).mode & 0o777).toBe(0o755)
  })

  it('review P3: the FIRST history snapshot is marked initial, later ones carry the write reason', async () => {
    const file = join(WORK, 'initials.md')
    mkdirSync(WORK, { recursive: true })
    writeFileSync(file, 'first\n', 'utf-8')
    await writeTextFile({ path: file, content: 'second\n', reason: 'ai-edit', origin: { kind: 'assistant', toolUseId: 't9' } }, ctx)
    await writeTextFile({ path: file, content: 'third\n', reason: 'self-save' }, ctx)
    const history = listHistoryFor(file)
    expect(history.entries.length).toBe(3)
    expect(history.entries[0].initial).toBe(true)
    expect(history.entries[0].reason).toBe('ai-edit') // the reason is preserved alongside the marker
    expect(history.entries[1].initial).toBeUndefined()
    expect(history.entries[2].initial).toBeUndefined()
  })

  it('review P1-11: a session grant recorded WITHOUT a sessionId keys on workspace+path', async () => {
    resetWriteGrantsForTests()
    const grants = await import('../grants')
    const external = '/some/downloads/p1-11.md'
    // The IPC path grants with no sessionId (the handler ctx has none) but
    // always with the workspace.
    grants.grantWrite({ realPath: external, level: 'session', workspaceId: 'w1' })
    // A handler-shaped check (sessionId absent, workspace present) finds it.
    expect(grants.checkWriteGrant({ realPath: external, writeScope: 'external', origin: { kind: 'user' }, workspaceId: 'w1' }).granted).toBe(true)
    // Another workspace does not inherit it.
    expect(grants.checkWriteGrant({ realPath: external, writeScope: 'external', origin: { kind: 'user' }, workspaceId: 'w2' }).granted).toBe(false)
    // A sessionId-keyed grant still answers per-session and not workspace-wide.
    grants.grantWrite({ realPath: external, level: 'session', sessionId: 's77' })
    expect(grants.checkWriteGrant({ realPath: external, writeScope: 'external', origin: { kind: 'user' }, sessionId: 's77' }).granted).toBe(true)
    // No workspace AND no sessionId in the query → the workspace-keyed grant
    // is out of reach (ask again).
    expect(grants.checkWriteGrant({ realPath: external, writeScope: 'external', origin: { kind: 'user' } }).granted).toBe(false)
    resetWriteGrantsForTests()
    expect(grants.checkWriteGrant({ realPath: external, writeScope: 'external', origin: { kind: 'user' }, workspaceId: 'w1' }).granted).toBe(false)
    // And a write carrying its own sessionId consults the session store.
    await seed('grant me\n')
    grants.grantWrite({ realPath: FILE, level: 'session', sessionId: 's1' })
    const viaApi = await checkWriteGrantFor(FILE, { ...ctx, sessionId: undefined }, 's1')
    expect(viaApi.required).toBe(false) // own scope never requires
    resetWriteGrantsForTests()
  })
})
