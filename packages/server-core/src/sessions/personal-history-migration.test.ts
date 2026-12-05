/**
 * POO-240 U2 — physical personal-history migration (P8): journal state
 * machine, K/R classification (token + tilde forms), per-step crash resume,
 * conflicts, target-exists guards, undo and the probe-cache invalidation.
 *
 * These tests drive ONLY the module's local file operations (steps 0, 3-7, 9
 * plus undo) against temp workspaces. The session-layer mutex (steps 1, 2, 8)
 * is covered in personal-history-migration-session.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import {
  projectSessionStoreRoot,
  probeSessionStoreRoot,
  invalidateSessionStoreProbeCache,
  readSessionHeader,
  loadSession,
} from '@polo-ai/shared/sessions'
import {
  POO240_CWD_KEEP_MARKER,
  listPersonalHistoryMigrationCandidates,
  classifySessionForHistoryMigration,
  migratePersonalHistorySessionFiles,
  finalizePersonalHistoryMigration,
  readPersonalHistoryMigrationJournal,
  undoPersonalHistoryMigration,
  type HistoryMigrationClassification,
  type PersonalHistoryMigrationTestHooks,
} from './personal-history-migration.ts'

const ACCOUNT_ID = 'acct_owner'
const SPACE_ID = 'ps_personal'
const PROJECT_ID = 'prj_default-1'

let wsRoot: string

beforeEach(() => {
  wsRoot = mkdtempSync(join(tmpdir(), 'poo240-migration-'))
  mkdirSync(join(wsRoot, 'sessions'), { recursive: true })
})

afterEach(() => {
  rmSync(wsRoot, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

interface SeedOptions {
  sdkSessionId?: string
  /** sdkCwd as it should appear in the RAW first line (token / tilde / absolute). */
  sdkCwd?: string
  accountId?: string | undefined
  productSpaceId?: string | undefined
  projectId?: string
  messages?: string[]
  extraFiles?: Record<string, string>
}

function oldSessionDir(sessionId: string): string {
  return join(wsRoot, 'sessions', sessionId)
}

function targetSessionDir(sessionId: string): string {
  return join(projectSessionStoreRoot(wsRoot, PROJECT_ID), 'sessions', sessionId)
}

function targetRecordPath(sessionId: string): string {
  return join(targetSessionDir(sessionId), 'session.jsonl')
}

/** Seed a personal session in the legacy root. sdkCwd defaults to the session dir (token form on disk). */
function seedSession(sessionId: string, options: SeedOptions = {}): { firstLine: string; tail: string } {
  const dir = oldSessionDir(sessionId)
  mkdirSync(dir, { recursive: true })
  const header: Record<string, unknown> = {
    id: sessionId,
    workspaceRootPath: wsRoot,
    createdAt: 1700000000000,
    lastUsedAt: 1700000000000,
    messageCount: options.messages?.length ?? 2,
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
  }
  if (options.sdkSessionId !== undefined) header.sdkSessionId = options.sdkSessionId
  if (options.sdkCwd !== undefined) header.sdkCwd = options.sdkCwd
  else header.sdkCwd = dir // absolute → first line carries the token form, mirroring the persistence queue
  if (options.accountId !== undefined) header.accountId = options.accountId
  else if (!('accountId' in options)) header.accountId = ACCOUNT_ID // explicit undefined → stamp omitted
  if (options.productSpaceId !== undefined) header.productSpaceId = options.productSpaceId
  else if (!('productSpaceId' in options)) header.productSpaceId = SPACE_ID
  if (options.projectId !== undefined) header.projectId = options.projectId

  const messages = options.messages ?? [
    JSON.stringify({ id: `${sessionId}-m1`, role: 'user', content: 'hello 中文 message', timestamp: 1 }),
    JSON.stringify({ id: `${sessionId}-m2`, role: 'assistant', content: 'hi there', timestamp: 2 }),
  ]
  const firstLine = JSON.stringify(header).replaceAll(dir, '{{SESSION_PATH}}')
  const tail = messages.map(l => l.replaceAll(dir, '{{SESSION_PATH}}')).join('\n') + '\n'
  writeFileSync(join(dir, 'session.jsonl'), `${firstLine}\n${tail}`, 'utf-8')
  for (const [name, content] of Object.entries(options.extraFiles ?? {})) {
    const path = join(dir, name)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content, 'utf-8')
  }
  return { firstLine, tail }
}

interface MigrateOptions {
  hooks?: PersonalHistoryMigrationTestHooks
}

/** Step 0 + steps 3-7. Throws (propagates hook errors) so tests can crash mid-run. */
function classifyAndMigrate(sessionId: string, options: MigrateOptions = {}): HistoryMigrationClassification {
  const classification = classifySessionForHistoryMigration({
    workspaceRootPath: wsRoot,
    sessionId,
    accountId: ACCOUNT_ID,
    productSpaceId: SPACE_ID,
    projectId: PROJECT_ID,
  })
  if (classification.kind !== 'migrate' && classification.kind !== 'residue') return classification
  const outcome = migratePersonalHistorySessionFiles({
    workspaceRootPath: wsRoot,
    classification,
    projectId: PROJECT_ID,
  }, options.hooks)
  if (outcome.outcome === 'skip') throw new Error(`migration skipped: ${outcome.reason}`)
  return classification
}

/** Full happy-path drive: classify → steps 3-7 → finalize (step 9). */
function migrateToCompletion(sessionId: string): HistoryMigrationClassification {
  const classification = classifyAndMigrate(sessionId)
  if (classification.kind !== 'migrate' && classification.kind !== 'residue') {
    throw new Error(`expected a migratable session, got ${classification.kind}:${'reason' in classification ? classification.reason : ''}`)
  }
  finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
  return classification
}

// ---------------------------------------------------------------------------
// predicate / classification
// ---------------------------------------------------------------------------

describe('personal-history-migration classification (POO-240 P8 step 0)', () => {
  it('migrates a matching personal session (R class: sdkCwd points outside the old root)', () => {
    seedSession('240-r-basic', { sdkSessionId: 'sdk-1', sdkCwd: '/Users/someone/elsewhere' })
    const classification = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: '240-r-basic', accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
      })
    expect(classification.kind).toBe('migrate')
    if (classification.kind !== 'migrate') return
    expect(classification.cwdClass).toBe('rewrite')
    expect(classification.resumeNoticePending).toBe(true) // R class with sdkSessionId → one-shot lossy-resume notice
    expect(classification.fromDir).toBe(oldSessionDir('240-r-basic'))
    expect(classification.toDir).toBe(targetSessionDir('240-r-basic'))
    expect(classification.journalState).toBe('none')
  })

  it('treats a session without sdkSessionId as R class without the resume notice', () => {
    seedSession('240-r-nosid', { sdkCwd: '/Users/someone/elsewhere' })
    const classification = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: '240-r-nosid', accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
      })
    expect(classification.kind).toBe('migrate')
    if (classification.kind !== 'migrate') return
    expect(classification.cwdClass).toBe('rewrite')
    expect(classification.resumeNoticePending).toBe(false)
  })

  it('skips sessions stamped for another account or another product space, and sessions without a space stamp', () => {
    seedSession('240-skip-acct', { sdkCwd: '/x', accountId: 'acct_other' })
    seedSession('240-skip-space', { sdkCwd: '/x', productSpaceId: 'ps_other' })
    seedSession('240-skip-nostamp', { sdkCwd: '/x', accountId: undefined, productSpaceId: undefined })
    seedSession('240-skip-project', { sdkCwd: '/x', projectId: 'prj_already' })
    for (const [id, reason] of [
      ['240-skip-acct', 'account-mismatch'],
      ['240-skip-space', 'space-mismatch'],
      ['240-skip-nostamp', 'no-space-stamp'],
      ['240-skip-project', 'has-project'],
    ] as const) {
      const classification = classifySessionForHistoryMigration({
        workspaceRootPath: wsRoot, sessionId: id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
      })
      expect(classification.kind).toBe('skip')
      if (classification.kind === 'skip') expect(classification.reason).toBe(reason)
    }
  })

  it('skips a corrupted first line and still migrates a healthy sibling', () => {
    seedSession('240-corrupt', { sdkCwd: '/x' })
    writeFileSync(join(oldSessionDir('240-corrupt'), 'session.jsonl'), '{not json at all\n', 'utf-8')
    seedSession('240-healthy', { sdkCwd: '/x' })

    const corrupt = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: '240-corrupt', accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
      })
    expect(corrupt.kind).toBe('skip')
    if (corrupt.kind === 'skip') expect(corrupt.reason).toBe('corrupt-header')

    const healthy = migrateToCompletion('240-healthy')
    expect(healthy.kind).toBe('migrate')
    expect(existsSync(targetRecordPath('240-healthy'))).toBe(true)
  })

  it('skips a journal that is already done', () => {
    seedSession('240-done', { sdkCwd: '/x' })
    mkdirSync(join(wsRoot, '.migrations', 'personal-history-migration'), { recursive: true })
    writeFileSync(join(wsRoot, '.migrations', 'personal-history-migration', '240-done.json'), JSON.stringify({
      sessionId: '240-done', from: oldSessionDir('240-done'), to: targetSessionDir('240-done'),
      projectId: PROJECT_ID, cwdClass: 'rewrite', state: 'done', conflicts: [],
      originalHeaderLine: '{}', startedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }))
    const classification = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: '240-done', accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
      })
    expect(classification.kind).toBe('skip')
    if (classification.kind === 'skip') expect(classification.reason).toBe('journal-done')
  })

  it('classifies a conflict residue (old record gone, journal copied) for journal-driven recovery', () => {
    // A conflicting entry keeps the old dir alive through step 9; the record
    // itself was removed — the session is only reachable via the journal.
    seedSession('240-residue', { sdkCwd: '/x', extraFiles: { 'plans/stuck.md': '# conflict residue' } })
    mkdirSync(join(targetSessionDir('240-residue'), 'plans'), { recursive: true })
    writeFileSync(join(targetSessionDir('240-residue'), 'plans', 'stuck.md'), '# target copy', 'utf-8')
    const classification = classifyAndMigrate('240-residue')
    if (classification.kind !== 'migrate') throw new Error('expected migrate')
    finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    expect(existsSync(join(oldSessionDir('240-residue'), 'session.jsonl'))).toBe(false)

    const recovered = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: '240-residue', accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
      })
    expect(recovered.kind).toBe('residue')
    if (recovered.kind !== 'residue') return
    expect(recovered.cwdClass).toBe('rewrite')
    expect(recovered.journal.state).toBe('copied')
  })
})

// ---------------------------------------------------------------------------
// K class
// ---------------------------------------------------------------------------

describe('personal-history-migration K class (POO-240 P8)', () => {
  it('token-form sdkCwd classifies as keep and writes back the expanded absolute value', () => {
    const id = '240-k-token'
    seedSession(id, { sdkSessionId: 'sdk-k1' }) // sdkCwd = old root → raw line carries {{SESSION_PATH}}
    const classification = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    expect(classification.kind).toBe('migrate')
    if (classification.kind !== 'migrate') return
    expect(classification.cwdClass).toBe('keep')
    // The write-back value equals the value READ after token expansion — the old root dir itself.
    expect(classification.expandedSdkCwd).toBe(oldSessionDir(id))

    migrateToCompletion(id)

    const header = readSessionHeader(targetRecordPath(id))
    expect(header?.sdkCwd).toBe(oldSessionDir(id)) // expanded absolute value, NOT the token, NOT a realpath-normalized form
    expect(header?.historyMigration).toEqual({ class: 'keep' })
    expect(existsSync(join(oldSessionDir(id), POO240_CWD_KEEP_MARKER))).toBe(true)
    // K dir keeps the marker → kept in place even after the record moved.
    expect(existsSync(oldSessionDir(id))).toBe(true)
    expect(existsSync(join(oldSessionDir(id), 'session.jsonl'))).toBe(false)
    expect(existsSync(targetRecordPath(id))).toBe(true)
    // After K migration the session loads from the project store…
    const stored = loadSession(projectSessionStoreRoot(wsRoot, PROJECT_ID), id)
    expect(stored?.sdkCwd).toBe(oldSessionDir(id))
  })

  it('tilde-form sdkCwd classifies as keep and writes back the expanded value', () => {
    // The tilde form only exists for workspaces under $HOME (bun caches
    // os.homedir(), so $HOME cannot be swapped mid-process). Build the test
    // workspace under the REAL home — the production layout
    // (~/.polo-ai/workspaces) — inside a unique temp dir removed afterwards.
    const homeWsRoot = mkdtempSync(join(homedir(), '.poo240-home-test-'))
    try {
      const id = '240-k-tilde'
      const dir = join(homeWsRoot, 'sessions', id)
      mkdirSync(dir, { recursive: true })
      const portable = `~${dir.slice(homedir().length)}` // toPortablePath form
      const header = {
        id, workspaceRootPath: `~${homeWsRoot.slice(homedir().length)}`, createdAt: 1, lastUsedAt: 1,
        sdkSessionId: 'sdk-k2', sdkCwd: portable,
        accountId: ACCOUNT_ID, productSpaceId: SPACE_ID,
        messageCount: 1,
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      }
      const tail = JSON.stringify({ id: 'm1', role: 'user', content: 'x', timestamp: 1 }) + '\n'
      writeFileSync(join(dir, 'session.jsonl'), `${JSON.stringify(header)}\n${tail}`, 'utf-8')

      const classification = classifySessionForHistoryMigration({
        workspaceRootPath: homeWsRoot, sessionId: id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
      })
      expect(classification.kind).toBe('migrate')
      if (classification.kind !== 'migrate') return
      expect(classification.cwdClass).toBe('keep')
      expect(classification.expandedSdkCwd).toBe(dir) // read-expanded value (~/… → $HOME/…)
      const outcome = migratePersonalHistorySessionFiles({
        workspaceRootPath: homeWsRoot, classification, projectId: PROJECT_ID,
      })
      if (outcome.outcome === 'skip') throw new Error('unexpected skip')
      finalizePersonalHistoryMigration({ workspaceRootPath: homeWsRoot, classification })
      const migratedHeader = readSessionHeader(join(projectSessionStoreRoot(homeWsRoot, PROJECT_ID), 'sessions', id, 'session.jsonl'))
      expect(migratedHeader?.sdkCwd).toBe(dir)
      expect(migratedHeader?.historyMigration).toEqual({ class: 'keep' })
    } finally {
      rmSync(homeWsRoot, { recursive: true, force: true })
    }
  })

  it('a done K migration leaves no scan candidates behind (dir kept only for the marker)', () => {
    const id = '240-k-residue'
    seedSession(id, { sdkSessionId: 'sdk-k3' })
    migrateToCompletion(id)
    const journal = readPersonalHistoryMigrationJournal(wsRoot, id)
    expect(journal?.state).toBe('done')
    expect(journal?.cwdClass).toBe('keep')
    // Rescan: the done journal is not a source and the kept dir has no record.
    expect(listPersonalHistoryMigrationCandidates(wsRoot)).not.toContain(id)
  })
})

// ---------------------------------------------------------------------------
// physical copy (steps 3-7) + verification
// ---------------------------------------------------------------------------

describe('personal-history-migration physical copy (POO-240 P8 steps 3-7)', () => {
  it('moves a session byte-for-byte: header carries both stamps + project binding, tail is identical', () => {
    const id = '240-copy-bytes'
    const { firstLine, tail } = seedSession(id, {
      sdkSessionId: 'sdk-1',
      sdkCwd: '/Users/someone/elsewhere',
      messages: [
        JSON.stringify({ id: 'm1', role: 'user', content: '问题 one', timestamp: 1 }),
        JSON.stringify({ id: 'm2', role: 'assistant', content: '答 复', timestamp: 2 }),
        JSON.stringify({ id: 'm3', role: 'user', content: 'third', timestamp: 3 }),
      ],
      extraFiles: { 'plans/plan.md': '# plan', 'attachments/a.txt': 'att', 'data/tool.json': '{}' },
    })

    const classification = migrateToCompletion(id)
    expect(classification.kind).toBe('migrate')

    const targetText = readFileSync(targetRecordPath(id), 'utf-8')
    const targetFirstLine = targetText.slice(0, targetText.indexOf('\n'))
    const targetTail = targetText.slice(targetText.indexOf('\n') + 1)
    expect(targetTail).toBe(tail) // message bytes copied verbatim

    const header = JSON.parse(targetFirstLine) as Record<string, unknown>
    expect(header.projectId).toBe(PROJECT_ID)
    expect(header.productSpaceId).toBe(SPACE_ID)
    expect(header.accountId).toBe(ACCOUNT_ID)
    expect(header.historyMigration).toEqual({ class: 'rewrite', resumeNoticePending: true })
    expect(header.sdkCwd).toBe('{{SESSION_PATH}}') // R class: the token resolves to the project store on load

    const journal = readPersonalHistoryMigrationJournal(wsRoot, id)
    expect(journal?.state).toBe('done')
    expect(journal?.cwdClass).toBe('rewrite')
    expect(journal?.conflicts).toEqual([])
    expect(typeof journal?.newHeaderBytes).toBe('number')
    expect(typeof journal?.tailBytes).toBe('number')
    expect(typeof journal?.tailHash).toBe('string')
    expect(journal?.originalHeaderLine).toBe(firstLine)
    // Old dir removed (it was empty after the entry moves).
    expect(existsSync(oldSessionDir(id))).toBe(false)
  })

  it('loads the migrated R-class session with sdkCwd resolving to the project store dir', () => {
    const id = '240-r-load'
    seedSession(id, { sdkSessionId: 'sdk-1', sdkCwd: '/Users/someone/elsewhere' })
    migrateToCompletion(id)
    const stored = loadSession(projectSessionStoreRoot(wsRoot, PROJECT_ID), id)
    expect(stored).not.toBeNull()
    expect(stored?.sdkCwd).toBe(targetSessionDir(id)) // token expanded against the NEW dir
    expect(stored?.messages.map(m => m.id)).toEqual([`${id}-m1`, `${id}-m2`])
    expect(stored?.historyMigration).toEqual({ class: 'rewrite', resumeNoticePending: true })
  })

  it('moves the remaining entries (plans/attachments/data/…) into the project store', () => {
    const id = '240-entries'
    seedSession(id, { sdkCwd: '/x', extraFiles: {
      'plans/plan.md': '# plan',
      'attachments/a.txt': 'att',
      'data/tool.json': '{}',
      'downloads/d.bin': 'dl',
      'long_responses/lr.txt': 'lr',
      '.pi-sessions/turn-1.jsonl': '{"t":1}',
    } })
    migrateToCompletion(id)
    const to = targetSessionDir(id)
    expect(readFileSync(join(to, 'plans', 'plan.md'), 'utf-8')).toBe('# plan')
    expect(readFileSync(join(to, 'attachments', 'a.txt'), 'utf-8')).toBe('att')
    expect(readFileSync(join(to, 'data', 'tool.json'), 'utf-8')).toBe('{}')
    expect(readFileSync(join(to, 'downloads', 'd.bin'), 'utf-8')).toBe('dl')
    expect(readFileSync(join(to, 'long_responses', 'lr.txt'), 'utf-8')).toBe('lr')
    expect(readFileSync(join(to, '.pi-sessions', 'turn-1.jsonl'), 'utf-8')).toBe('{"t":1}')
    expect(existsSync(oldSessionDir(id))).toBe(false)
  })

  it('never touches workingDirectory / enabledSourceSlugs / branch fields (PDP-10 不改写)', () => {
    const id = '240-untouched'
    const dir = oldSessionDir(id)
    mkdirSync(dir, { recursive: true })
    const header = {
      id, workspaceRootPath: wsRoot, createdAt: 1, lastUsedAt: 1,
      sdkCwd: '/Users/someone/elsewhere', sdkSessionId: 'sdk-1',
      accountId: ACCOUNT_ID, productSpaceId: SPACE_ID,
      workingDirectory: '/Users/someone/custom-cwd',
      enabledSourceSlugs: ['src-a'],
      branchFromSdkSessionId: 'parent-sid',
      branchFromSdkCwd: '/Users/someone/parent-cwd',
      messageCount: 1,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    }
    writeFileSync(join(dir, 'session.jsonl'), `${JSON.stringify(header)}\n{"id":"m1","role":"user","content":"c","timestamp":1}\n`, 'utf-8')
    migrateToCompletion(id)
    const migrated = JSON.parse(readFileSync(targetRecordPath(id), 'utf-8').split('\n')[0]!) as Record<string, unknown>
    expect(migrated.workingDirectory).toBe('/Users/someone/custom-cwd')
    expect(migrated.enabledSourceSlugs).toEqual(['src-a'])
    expect(migrated.branchFromSdkSessionId).toBe('parent-sid')
    expect(migrated.branchFromSdkCwd).toBe('/Users/someone/parent-cwd')
  })
})

// ---------------------------------------------------------------------------
// crash resume (每一步之后崩溃再重跑)
// ---------------------------------------------------------------------------

describe('personal-history-migration crash resume (POO-240 P8)', () => {
  function crashAfterStep(step: number): PersonalHistoryMigrationTestHooks {
    return { afterStep: reached => { if (reached === step) throw new Error('CRASH') } }
  }

  function seedRich(id: string): void {
    seedSession(id, {
      sdkSessionId: 'sdk-1',
      sdkCwd: '/Users/someone/elsewhere',
      // Fixed message ids so the crash-run and the reference run have byte-identical tails.
      messages: [
        JSON.stringify({ id: 'm1', role: 'user', content: 'hello 中文 message', timestamp: 1 }),
        JSON.stringify({ id: 'm2', role: 'assistant', content: 'hi there', timestamp: 2 }),
      ],
      extraFiles: {
        'plans/plan.md': '# plan', 'attachments/a.txt': 'att',
      },
    })
  }

  function snapshot(id: string): { header: Record<string, unknown>; tail: string; files: string[] } {
    const text = readFileSync(targetRecordPath(id), 'utf-8')
    return {
      header: JSON.parse(text.slice(0, text.indexOf('\n'))) as Record<string, unknown>,
      tail: text.slice(text.indexOf('\n') + 1),
      files: readdirSync(targetSessionDir(id)).sort(),
    }
  }

  function finish(classification: HistoryMigrationClassification): void {
    if (classification.kind === 'skip') throw new Error('unexpected skip classification')
    finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
  }

  for (const step of [3, 4.5, 5, 6, 7]) {
    it(`converges to the one-shot result when interrupted after step ${step}`, () => {
      const id = `240-crash-${String(step).replace('.', '-')}`
      const refId = `240-crash-ref-${String(step).replace('.', '-')}`
      seedRich(id)
      // First attempt: crash right after the given step.
      expect(() => classifyAndMigrate(id, { hooks: crashAfterStep(step) })).toThrow('CRASH')

      // One-shot reference run on an identical session.
      seedRich(refId)
      migrateToCompletion(refId)
      const reference = snapshot(refId)

      // Rerun without the hook: converge to exactly the reference result.
      const outcome = classifyAndMigrate(id)
      if (outcome.kind !== 'migrate' && outcome.kind !== 'residue') throw new Error('unexpected classification')
      finish(outcome)

      const result = snapshot(id)
      expect(result.tail).toBe(reference.tail)
      expect(result.header.id).toBe(id) // the resumed copy is THIS session's record
      expect(result.header.projectId).toBe(reference.header.projectId)
      expect(result.header.historyMigration).toEqual(reference.header.historyMigration)
      expect(result.header.sdkCwd).toBe(reference.header.sdkCwd)
      expect(result.files).toEqual(reference.files)
      const journal = readPersonalHistoryMigrationJournal(wsRoot, id)
      expect(journal?.state).toBe('done')
      expect(existsSync(oldSessionDir(id))).toBe(false)
      rmSync(targetSessionDir(refId), { recursive: true, force: true })
      rmSync(oldSessionDir(refId), { recursive: true, force: true })
    })
  }

  it('resumes a planned journal whose target copy already exists (recomputed against the old root)', () => {
    const id = '240-resume-planned'
    seedRich(id)
    const classification = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    if (classification.kind !== 'migrate') throw new Error('expected migrate')
    // Crash AFTER step 5: the copy landed but the journal is still `planned`.
    expect(() => migratePersonalHistorySessionFiles(
      { workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID }, crashAfterStep(5),
    )).toThrow('CRASH')
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('planned')
    expect(existsSync(targetRecordPath(id))).toBe(true)

    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('already-copied') // verified against the old root, not rewritten
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('copied')
    finish(classification)
    const journal = readPersonalHistoryMigrationJournal(wsRoot, id)
    expect(journal?.state).toBe('done')
    expect(existsSync(oldSessionDir(id))).toBe(false)
  })

  it('deletes an UNPARSEABLE corrupt planned-journal target and rewrites it from the old root', () => {
    const id = '240-resume-corrupt'
    seedRich(id)
    const classification = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    if (classification.kind !== 'migrate') throw new Error('expected migrate')
    expect(() => migratePersonalHistorySessionFiles(
      { workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID }, crashAfterStep(3),
    )).toThrow('CRASH')
    // A truncated "copy" landed before the crash: its first line is NOT valid
    // JSON — the one case the review allows to delete-and-rewrite.
    mkdirSync(targetSessionDir(id), { recursive: true })
    writeFileSync(targetRecordPath(id), 'not json at all\n{"partial"\n')

    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('copied')
    finish(classification)
    const header = readSessionHeader(targetRecordPath(id))
    expect(header?.id).toBe(id)
    expect((JSON.parse(readFileSync(targetRecordPath(id), 'utf-8').split('\n')[0]!) as Record<string, unknown>).projectId).toBe(PROJECT_ID)
    const stored = loadSession(projectSessionStoreRoot(wsRoot, PROJECT_ID), id)
    expect(stored?.messages.map(m => m.id)).toEqual(['m1', 'm2'])
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('done')
  })

  it('KEEPS a parseable but message-losing target: divergence keeps both copies and touches no file (U2 review B1)', () => {
    const id = '240-resume-diverged'
    seedRich(id)
    const classification = classifyAndMigrate(id) // steps 3-7 complete; finalize NOT run
    if (classification.kind !== 'migrate') throw new Error('expected migrate')
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('copied')

    // A parseable first line + a TRUNCATED message list after the copy was
    // stamped: unequal (m2 vanished), but not "corrupt" — the review forbids
    // deleting it.
    const targetBefore = readFileSync(targetRecordPath(id), 'utf-8')
    const legacyBefore = readFileSync(join(oldSessionDir(id), 'session.jsonl'), 'utf-8')
    const targetFirstLine = targetBefore.slice(0, targetBefore.indexOf('\n'))
    writeFileSync(targetRecordPath(id), `${targetFirstLine}\n{"id":"m1","role":"user","content":"only m1 survives","timestamp":1}\n`, 'utf-8')

    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('skip')
    expect(outcome.reason).toBe('diverged-kept-for-human')
    // Both copies preserved exactly; the journal untouched.
    expect(readFileSync(targetRecordPath(id), 'utf-8')).toBe(`${targetFirstLine}\n{"id":"m1","role":"user","content":"only m1 survives","timestamp":1}\n`)
    expect(readFileSync(join(oldSessionDir(id), 'session.jsonl'), 'utf-8')).toBe(legacyBefore)
    const journal = readPersonalHistoryMigrationJournal(wsRoot, id)
    expect(journal?.state).toBe('copied')
    expect(journal?.tailHash).toBe(journal?.baselineTailHash)
  })

  it('treats a vanished source during the copy as a skip for this round', () => {
    const id = '240-vanished'
    seedSession(id, { sdkCwd: '/x' })
    const classification = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    if (classification.kind !== 'migrate') throw new Error('expected migrate')
    const hooks: PersonalHistoryMigrationTestHooks = {
      afterStep: step => {
        if (step === 4.5) rmSync(join(oldSessionDir(id), 'session.jsonl'))
      },
    }
    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID }, hooks)
    expect(outcome.outcome).toBe('skip')
    expect(outcome.reason).toBe('source-vanished')
    expect(existsSync(targetRecordPath(id))).toBe(false)
  })

  it('uses a temp file name that never collides with session.jsonl.tmp', () => {
    const id = '240-tmpname'
    seedSession(id, { sdkCwd: '/x' })
    migrateToCompletion(id)
    expect(existsSync(oldSessionDir(id))).toBe(false)
    for (const name of readdirSync(targetSessionDir(id))) {
      expect(name).not.toBe('session.jsonl.tmp')
    }
  })
})

// ---------------------------------------------------------------------------
// target-exists guard + conflicts
// ---------------------------------------------------------------------------

describe('personal-history-migration guards and conflicts (POO-240 P8 steps 4/7/9)', () => {
  it('never overwrites a target that exists without a journal', () => {
    const id = '240-target-exists'
    seedSession(id, { sdkCwd: '/x' })
    mkdirSync(targetSessionDir(id), { recursive: true })
    writeFileSync(targetRecordPath(id), '{"foreign":true}\n', 'utf-8')

    const classification = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    expect(classification.kind).toBe('migrate')
    if (classification.kind !== 'migrate') return
    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('skip')
    expect(outcome.reason).toBe('target-exists-no-journal')
    expect(readFileSync(targetRecordPath(id), 'utf-8')).toBe('{"foreign":true}\n')
    // The legacy record was not touched either, and no journal was written.
    expect(existsSync(join(oldSessionDir(id), 'session.jsonl'))).toBe(true)
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)).toBeNull()
  })

  it('keeps conflicting files in the old dir, keeps the journal copied, and converges to done after the conflict clears', () => {
    const id = '240-conflict'
    seedSession(id, { sdkCwd: '/x', extraFiles: { 'plans/plan.md': '# old copy' } })
    mkdirSync(join(targetSessionDir(id), 'plans'), { recursive: true })
    writeFileSync(join(targetSessionDir(id), 'plans', 'plan.md'), '# target copy', 'utf-8')

    const classification = classifyAndMigrate(id)
    if (classification.kind !== 'migrate') throw new Error('expected migrate')
    finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    // Conflict residue: old dir alive, journal NOT done, record copied anyway.
    expect(existsSync(join(oldSessionDir(id), 'plans', 'plan.md'))).toBe(true)
    let journal = readPersonalHistoryMigrationJournal(wsRoot, id)
    expect(journal?.state).toBe('copied')
    expect(journal?.conflicts.length).toBe(1)
    expect(existsSync(targetRecordPath(id))).toBe(true)

    // Rescan finds the session through the copied journal (the legacy root no
    // longer lists it — session.jsonl was removed in step 9).
    expect(listPersonalHistoryMigrationCandidates(wsRoot)).toContain(id)
    const recovered = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    expect(recovered.kind).toBe('residue')
    if (recovered.kind !== 'residue') throw new Error('expected residue')

    // Conflict resolved (the stray old copy is removed by hand / by a human).
    rmSync(join(oldSessionDir(id), 'plans', 'plan.md'))
    const secondOutcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification: recovered, projectId: PROJECT_ID })
    expect(secondOutcome.outcome).toBe('already-copied')
    expect(secondOutcome.conflicts.length).toBe(0)
    finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification: recovered })
    journal = readPersonalHistoryMigrationJournal(wsRoot, id)
    expect(journal?.state).toBe('done')
    expect(existsSync(oldSessionDir(id))).toBe(false)
    expect(readFileSync(join(targetSessionDir(id), 'plans', 'plan.md'), 'utf-8')).toBe('# target copy')
  })
})

// ---------------------------------------------------------------------------
// scanning, probe cache, undo, verification basis
// ---------------------------------------------------------------------------

describe('personal-history-migration scanning, probe cache and undo (POO-240 P8/P9)', () => {
  it('dedups the two scan sources by sessionId and only picks copied journals', () => {
    const idA = '240-scan-a'
    seedSession(idA, { sdkCwd: '/x', extraFiles: { 'plans/stuck.md': '# old' } })
    mkdirSync(join(targetSessionDir(idA), 'plans'), { recursive: true })
    writeFileSync(join(targetSessionDir(idA), 'plans', 'stuck.md'), '# target', 'utf-8')
    const classification = classifyAndMigrate(idA)
    if (classification.kind !== 'migrate') throw new Error('expected migrate')
    finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    // Conflict kept the dir; the record is gone → idA is reachable ONLY via the copied journal.
    expect(existsSync(join(oldSessionDir(idA), 'session.jsonl'))).toBe(false)

    // A planned journal and a done journal are NOT scan sources.
    seedSession('240-scan-planned', { sdkCwd: '/x' }) // legacy candidate
    const journalDir = join(wsRoot, '.migrations', 'personal-history-migration')
    mkdirSync(journalDir, { recursive: true })
    writeFileSync(join(journalDir, '240-scan-planned.json'), JSON.stringify({
      sessionId: '240-scan-planned', from: oldSessionDir('240-scan-planned'), to: targetSessionDir('240-scan-planned'),
      projectId: PROJECT_ID, cwdClass: 'rewrite', state: 'planned', conflicts: [], originalHeaderLine: '{}',
      startedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }))
    writeFileSync(join(journalDir, '240-scan-done.json'), JSON.stringify({
      sessionId: '240-scan-done', from: '/x', to: '/y', projectId: PROJECT_ID, cwdClass: 'rewrite',
      state: 'done', conflicts: [], originalHeaderLine: '{}',
      startedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }))

    const candidates = listPersonalHistoryMigrationCandidates(wsRoot)
    expect(candidates.filter(candidateId => candidateId === idA).length).toBe(1) // deduped journal source
    expect(candidates.filter(candidateId => candidateId === '240-scan-planned').length).toBe(1) // via the legacy root only
    expect(candidates).not.toContain('240-scan-done')
  })

  it('probe → migrate → invalidate → probe resolves the project store the second time', () => {
    const id = '240-probe'
    seedSession(id, { sdkCwd: '/x' })
    // Warm the cache with the legacy answer.
    expect(probeSessionStoreRoot(wsRoot, id)?.storeKind).toBe('legacy')
    const classification = migrateToCompletion(id)
    expect(classification.kind).toBe('migrate')
    // Without invalidation the memoized legacy answer would persist.
    invalidateSessionStoreProbeCache(wsRoot, id)
    const probed = probeSessionStoreRoot(wsRoot, id)
    expect(probed?.storeKind).toBe('project')
    expect(probed?.projectId).toBe(PROJECT_ID)
  })

  it('undo restores the old directory with the original first line and the full message tail', () => {
    const id = '240-undo'
    const { firstLine, tail } = seedSession(id, { sdkSessionId: 'sdk-1', sdkCwd: '/Users/someone/elsewhere' })
    migrateToCompletion(id)
    expect(existsSync(targetRecordPath(id))).toBe(true)

    expect(undoPersonalHistoryMigration(wsRoot, id)).toBe(true)

    const restored = readFileSync(join(oldSessionDir(id), 'session.jsonl'), 'utf-8')
    const restoredFirstLine = restored.slice(0, restored.indexOf('\n'))
    const restoredTail = restored.slice(restored.indexOf('\n') + 1)
    expect(restoredFirstLine).toBe(firstLine) // original header line byte-for-byte (original sdkCwd included)
    expect(restoredTail).toBe(tail)
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)).toBeNull()
  })

  it('records the verification basis: target bytes equal new header + tail and the tail hash matches', async () => {
    const id = '240-verify-basis'
    const { tail } = seedSession(id, { sdkCwd: '/x' })
    const classification = classifyAndMigrate(id)
    if (classification.kind !== 'migrate') throw new Error('expected migrate')
    const journal = readPersonalHistoryMigrationJournal(wsRoot, id)
    expect(journal?.state).toBe('copied')
    const targetBytes = statSync(targetRecordPath(id)).size
    expect(targetBytes).toBe((journal?.newHeaderBytes ?? 0) + 1 + (journal?.tailBytes ?? 0))
    expect(journal?.tailHash).toBe(createHash('sha256').update(tail, 'utf8').digest('hex'))
    finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
  })
})

// ---------------------------------------------------------------------------
// U2 review B1 repros — crash between step 6 and step 9, then a rescan.
// Ported from the reviewer's scratch repro-module.test.ts / header-bytes.test.ts.
// ---------------------------------------------------------------------------

describe('personal-history-migration resume vs. post-crash writes (POO-240 U2 review B1)', () => {
  const legacyIds = (id: string): string[] => [`${id}-m1`, `${id}-m2`]
  const NEW_LINE = JSON.stringify({ id: 'm3', role: 'user', content: 'SENT AFTER THE CRASH, BEFORE THE RESCAN', timestamp: 3 }) + '\n'

  function crashAfterStep(step: number): PersonalHistoryMigrationTestHooks {
    return { afterStep: reached => { if (reached === step) throw new Error('CRASH') } }
  }

  function seedRClass(id: string): void {
    seedSession(id, { sdkSessionId: 'sdk-1', sdkCwd: '/Users/someone/elsewhere' })
  }

  function messageIds(recordPath: string): string[] {
    return readFileSync(recordPath, 'utf-8').split('\n').filter(Boolean).slice(1).map(line => (JSON.parse(line) as { id: string }).id)
  }

  function classifyMigratable(id: string): Extract<HistoryMigrationClassification, { kind: 'migrate' }> {
    const classification = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    if (classification.kind !== 'migrate') throw new Error(`expected migrate, got ${classification.kind}`)
    return classification
  }

  it('A. journal copied + the target grew (restart hydrated the project store) -> the rescan KEEPS the newer target', () => {
    const id = '240-b1-copied-grew'
    seedRClass(id)
    const classification = classifyMigratable(id)
    migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID }) // steps 3-7, crash before 9
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('copied')

    // The restart hydrates the PROJECT record (dedup winner); the user chats.
    appendFileSync(targetRecordPath(id), NEW_LINE, 'utf-8')
    expect(messageIds(targetRecordPath(id))).toEqual([...legacyIds(id), 'm3'])

    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('already-copied') // accepted, NOT rewritten
    finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    expect(messageIds(targetRecordPath(id))).toEqual([...legacyIds(id), 'm3']) // the post-crash message survives
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('done')
    expect(existsSync(join(oldSessionDir(id), 'session.jsonl'))).toBe(false)
  })

  it('B. journal planned (crash after step 5) + the target grew -> the rescan KEEPS the newer target', () => {
    const id = '240-b1-planned-grew'
    seedRClass(id)
    const classification = classifyMigratable(id)
    expect(() => migratePersonalHistorySessionFiles(
      { workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID }, crashAfterStep(5),
    )).toThrow('CRASH')
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('planned')

    appendFileSync(targetRecordPath(id), NEW_LINE, 'utf-8')
    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('already-copied')
    finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    expect(messageIds(targetRecordPath(id))).toEqual([...legacyIds(id), 'm3'])
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('done')
  })

  it('C. mirror: the LEGACY grew (the old record was live) -> re-copy from the old root, nothing lost', () => {
    const id = '240-b1-legacy-grew'
    seedRClass(id)
    const classification = classifyMigratable(id)
    migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    // The legacy record was live between the rounds (step 8 threw, the user chatted).
    appendFileSync(join(oldSessionDir(id), 'session.jsonl'), NEW_LINE, 'utf-8')

    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('copied') // re-copied from the authoritative old root
    finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    // The message that existed ONLY in the legacy record is in the target.
    expect(messageIds(targetRecordPath(id))).toEqual([...legacyIds(id), 'm3'])
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('done')
    expect(existsSync(join(oldSessionDir(id), 'session.jsonl'))).toBe(false)
  })

  it('D. both sides grew DIFFERENT messages -> both copies kept, journal untouched, nothing deleted', () => {
    const id = '240-b1-diverged'
    seedRClass(id)
    const classification = classifyMigratable(id)
    migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    // Each side gained a message the OTHER side does not have — a genuine
    // fork no rule can resolve mechanically.
    appendFileSync(targetRecordPath(id), NEW_LINE, 'utf-8')
    appendFileSync(join(oldSessionDir(id), 'session.jsonl'),
      JSON.stringify({ id: 'm4', role: 'user', content: 'WRITTEN INTO THE OLD ROOT ONLY', timestamp: 4 }) + '\n', 'utf-8')

    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('skip')
    expect(outcome.reason).toBe('diverged-kept-for-human')
    expect(messageIds(targetRecordPath(id))).toEqual([...legacyIds(id), 'm3'])
    expect(messageIds(join(oldSessionDir(id), 'session.jsonl'))).toEqual([...legacyIds(id), 'm4'])
    const journal = readPersonalHistoryMigrationJournal(wsRoot, id)
    expect(journal?.state).toBe('copied')
  })

  it('D2. both sides grew but the target SUPERSET the old root -> accept the target (lossless), converge', () => {
    const id = '240-b1-superset'
    seedRClass(id)
    const classification = classifyMigratable(id)
    migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    // The same crash-window sequence as repro-session: the user chatted into
    // the old root (memory still held it), THEN the restart hydrated the
    // target and the user chatted there again. Every legacy message survives
    // in the target — accepting it loses nothing.
    appendFileSync(join(oldSessionDir(id), 'session.jsonl'), NEW_LINE, 'utf-8')
    appendFileSync(targetRecordPath(id), NEW_LINE, 'utf-8')
    appendFileSync(targetRecordPath(id),
      JSON.stringify({ id: 'm4', role: 'assistant', content: 'answered after the restart', timestamp: 4 }) + '\n', 'utf-8')

    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('already-copied')
    finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    expect(messageIds(targetRecordPath(id))).toEqual([...legacyIds(id), 'm3', 'm4'])
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('done')
    expect(existsSync(join(oldSessionDir(id), 'session.jsonl'))).toBe(false)
  })

  it('E. step 9 refuses to delete a legacy record that grew after the copy, then the next scan converges', () => {
    const id = '240-b1-finalize-guard'
    seedRClass(id)
    const classification = classifyMigratable(id)
    migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    // The user kept chatting into the OLD root before step 9 ran.
    appendFileSync(join(oldSessionDir(id), 'session.jsonl'), NEW_LINE, 'utf-8')

    const finalize = finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    expect(finalize.oldRecordRemoved).toBe(false) // NOT deleted
    expect(finalize.dirKept).toBe(true)
    expect(finalize.journalDone).toBe(false)
    expect(finalize.conflicts).toContain('session.jsonl')
    expect(existsSync(join(oldSessionDir(id), 'session.jsonl'))).toBe(true)
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('copied')

    // The next scan re-copies from the old root (authoritative) with a
    // refreshed baseline, then step 9 deletes and reaches done.
    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('copied')
    const final = finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    expect(final.oldRecordRemoved).toBe(true)
    expect(final.journalDone).toBe(true)
    expect(messageIds(targetRecordPath(id))).toEqual([...legacyIds(id), 'm3'])
    expect(existsSync(join(oldSessionDir(id), 'session.jsonl'))).toBe(false)
  })

  it('records the step-3 baseline in the journal (the resume-comparison basis)', () => {
    const id = '240-b1-baseline'
    seedRClass(id)
    const classification = classifyMigratable(id)
    expect(() => migratePersonalHistorySessionFiles(
      { workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID }, crashAfterStep(3),
    )).toThrow('CRASH')
    const journal = readPersonalHistoryMigrationJournal(wsRoot, id)
    expect(journal?.state).toBe('planned')
    expect(typeof journal?.baselineTailBytes).toBe('number')
    expect(typeof journal?.baselineTailHash).toBe('string')
    // The baseline equals the CURRENT legacy tail (unchanged since step 3).
    const legacy = readFileSync(join(oldSessionDir(id), 'session.jsonl'), 'utf-8')
    const legacyTail = legacy.slice(legacy.indexOf('\n') + 1)
    expect(journal?.baselineTailHash).toBe(createHash('sha256').update(legacyTail, 'utf8').digest('hex'))
  })
})

// ---------------------------------------------------------------------------
// U2 review round 3 — N1: the planned→copied accept stamp must keep the id
// baseline; N2: a legacy root whose id sequence diverged from the baseline is
// NEW CONTENT — both copies are kept, never deleted.
// ---------------------------------------------------------------------------

describe('personal-history-migration round-3 review (N1 stamp / N2 diverged legacy)', () => {
  const crashAfterStep = (step: number): PersonalHistoryMigrationTestHooks => ({
    afterStep: reached => { if (reached === step) throw new Error('CRASH') },
  })

  function seedRClass(id: string): void {
    seedSession(id, { sdkSessionId: 'sdk-1', sdkCwd: '/Users/someone/elsewhere' })
  }

  function legacyRecordPath(id: string): string {
    return join(oldSessionDir(id), 'session.jsonl')
  }

  function messageIds(recordPath: string): string[] {
    return readFileSync(recordPath, 'utf-8').split('\n').filter(Boolean).slice(1).map(line => (JSON.parse(line) as { id: string }).id)
  }

  function classifyMigratable(id: string): Extract<HistoryMigrationClassification, { kind: 'migrate' }> {
    const classification = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    if (classification.kind !== 'migrate') throw new Error(`expected migrate, got ${classification.kind}`)
    return classification
  }

  /**
   * Simulate the app RE-SERIALIZING the record after a restart (byte form
   * changes, message ids survive) and the user sending one more message.
   */
  function reserializeTargetAndAppend(id: string, appendedId: string): void {
    const text = readFileSync(targetRecordPath(id), 'utf-8')
    const firstNewline = text.indexOf('\n')
    const reSerialized = text.slice(firstNewline + 1).trimEnd().split('\n')
      .map(line => JSON.stringify({ ...JSON.parse(line) as Record<string, unknown>, sender: 'app-reserialized' }))
      .join('\n') + '\n'
      + JSON.stringify({ id: appendedId, role: 'user', content: 'SENT AFTER THE SECOND RESTART', timestamp: 3 }) + '\n'
    writeFileSync(targetRecordPath(id), text.slice(0, firstNewline + 1) + reSerialized, 'utf-8')
  }

  /** Replace the legacy tail with ONE brand-new message (conversation cleared + re-asked). */
  function clearLegacyAndReask(id: string, newId: string): void {
    const raw = readFileSync(legacyRecordPath(id), 'utf-8')
    const firstNewline = raw.indexOf('\n')
    writeFileSync(
      legacyRecordPath(id),
      raw.slice(0, firstNewline + 1)
        + JSON.stringify({ id: newId, role: 'user', content: 'A BRAND NEW QUESTION WRITTEN ONLY INTO THE OLD ROOT', timestamp: 9 }) + '\n',
      'utf-8',
    )
  }

  it('N1a. after the planned→copied accept stamp the journal still carries baselineMessageIds', () => {
    const id = '240-n1-stamp'
    seedRClass(id)
    const classification = classifyMigratable(id)
    expect(() => migratePersonalHistorySessionFiles(
      { workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID }, crashAfterStep(5),
    )).toThrow('CRASH')
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('planned')
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.baselineMessageIds).toEqual([`${id}-m1`, `${id}-m2`]) // recorded at step 3

    // Resume: accept-target → the `copied` stamp. The id baseline MUST survive it.
    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('already-copied')
    const stamped = readPersonalHistoryMigrationJournal(wsRoot, id)
    expect(stamped?.state).toBe('copied')
    expect(stamped?.baselineMessageIds).toEqual([`${id}-m1`, `${id}-m2`])
  })

  it('N1b. crash after 5 → resume (stamped) → interrupted again before step 9 → restart, the user chats → rescan converges to done', () => {
    const id = '240-n1-second-crash'
    seedRClass(id)
    const classification = classifyMigratable(id)
    expect(() => migratePersonalHistorySessionFiles(
      { workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID }, crashAfterStep(5),
    )).toThrow('CRASH')

    // Resume round: accept-target, journal stamped `copied` — then the process
    // dies again before step 9.
    expect(() => migratePersonalHistorySessionFiles(
      { workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID }, crashAfterStep(7),
    )).toThrow('CRASH')
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('copied')

    // Restart: the project store wins; the app RE-SERIALIZES the record and
    // the user sends one message. The legitimate extension must be accepted.
    reserializeTargetAndAppend(id, 'm3')
    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('already-copied')
    finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    expect(messageIds(targetRecordPath(id))).toEqual([`${id}-m1`, `${id}-m2`, 'm3'])
    expect(existsSync(legacyRecordPath(id))).toBe(false)
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('done')
  })

  it('N2a. rescan: a legacy root whose id sequence DIVERGED (cleared + re-asked) is new content — both copies kept', () => {
    const id = '240-n2-rescan'
    seedRClass(id)
    const classification = classifyMigratable(id)
    migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID }) // copied
    // The old record stayed live (in-process abort before the swap); the user
    // cleared the conversation and asked anew — the id sequence is NOT an
    // extension of the baseline anymore.
    clearLegacyAndReask(id, 'n1')

    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('skip')
    expect(outcome.reason).toBe('diverged-kept-for-human')
    const fin = finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    expect(fin.oldRecordRemoved).toBe(false)
    // 任何首行可解析的副本都不得因「不相等」被删除: the re-asked record survives…
    expect(existsSync(legacyRecordPath(id))).toBe(true)
    expect(messageIds(legacyRecordPath(id))).toEqual(['n1'])
    // …and so does the verified copy; the journal stays `copied` for a human.
    expect(existsSync(targetRecordPath(id))).toBe(true)
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('copied')
    expect(fin.conflicts).toContain('session.jsonl')
  })

  it('N2b. finalize only: step 9 refuses to delete a legacy record that diverged between step 7 and step 9', () => {
    const id = '240-n2-finalize'
    seedRClass(id)
    const classification = classifyMigratable(id)
    migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    clearLegacyAndReask(id, 'n1')

    const fin = finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    expect(fin.oldRecordRemoved).toBe(false)
    expect(fin.dirKept).toBe(true)
    expect(fin.journalDone).toBe(false)
    expect(fin.conflicts).toContain('session.jsonl')
    expect(existsSync(legacyRecordPath(id))).toBe(true)
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('copied')
  })

  it('N2c. cross-crash: a stale SHORTER snapshot re-materialized in the old root is an ordered prefix of the baseline — the target wins and step 9 converges it away (U2 review R3a)', () => {
    const id = '240-n2-shorter-prefix'
    seedRClass(id)
    const classification = classifyMigratable(id)
    // Crash after step 5: journal planned, the target copy is on disk.
    expect(() => migratePersonalHistorySessionFiles(
      { workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID }, crashAfterStep(5),
    )).toThrow('CRASH')

    // Restart: a drained IN-FLIGHT write (built from a pre-m2 memory state)
    // re-materializes the old root as a SHORTER stale snapshot — strictly
    // fewer messages than the baseline recorded at step 3.
    const raw = readFileSync(legacyRecordPath(id), 'utf-8')
    const firstNewline = raw.indexOf('\n')
    writeFileSync(
      legacyRecordPath(id),
      raw.slice(0, firstNewline + 1)
        + JSON.stringify({ id: `${id}-m1`, role: 'user', content: 'stale re-materialized snapshot', timestamp: 1 }) + '\n',
      'utf-8',
    )

    // The rescan accepts the baseline-backed target (the stale legacy holds
    // nothing the copy lacks) and never overwrites the target with the
    // shorter snapshot.
    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })
    expect(outcome.outcome).toBe('already-copied')
    expect(messageIds(targetRecordPath(id))).toEqual([`${id}-m1`, `${id}-m2`])

    // Step 9: the shorter prefix converges away — deleted, journal done.
    const fin = finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    expect(fin.oldRecordRemoved).toBe(true)
    expect(fin.journalDone).toBe(true)
    expect(existsSync(legacyRecordPath(id))).toBe(false)
    expect(messageIds(targetRecordPath(id))).toEqual([`${id}-m1`, `${id}-m2`])
  })

  it('undo keeps BOTH records when the legacy record changed in a way ids cannot vouch for (N2 family)', () => {
    const id = '240-n2-undo'
    seedSession(id, { sdkCwd: '/x' })
    const classification = classifyAndMigrate(id)
    if (classification.kind !== 'migrate') throw new Error('expected migrate')
    // The legacy record was CLEARED and re-asked — not an extension, not
    // byte-identical: undo must not overwrite it with the copy.
    clearLegacyAndReask(id, 'n1')
    const legacyBefore = readFileSync(legacyRecordPath(id), 'utf-8')

    expect(undoPersonalHistoryMigration(wsRoot, id)).toBe(true)
    expect(readFileSync(legacyRecordPath(id), 'utf-8')).toBe(legacyBefore) // untouched
    expect(existsSync(targetRecordPath(id))).toBe(true) // both copies stay
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)).not.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// POO-240 U4a (U2 review R2) — a journal whose recorded target belongs to a
// DIFFERENT round must not let this round's copy/run touch that other
// project's store: skip, journal untouched, other round proceeds.
// ---------------------------------------------------------------------------

describe('personal-history-migration journal-target guard (POO-240 U4a, U2 review R2)', () => {
  function seedRClass(id: string): void {
    seedSession(id, { sdkSessionId: 'sdk-1', sdkCwd: '/Users/someone/elsewhere' })
  }

  function classifyFor(projectId: string): Extract<HistoryMigrationClassification, { kind: 'migrate' }> {
    const classification = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: '240-r2-target-mismatch', accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId,
    })
    if (classification.kind !== 'migrate') throw new Error(`expected migrate, got ${classification.kind}`)
    return classification
  }

  it('a journal targeting another round\'s project skips this round untouched; that other round still runs', () => {
    const id = '240-r2-target-mismatch'
    const otherProject = 'prj_other-round'
    seedRClass(id)

    // An earlier round targeted the OTHER project: its step 3 wrote the
    // journal, then it crashed before the copy (planned, baseline recorded).
    const otherClassification = classifyFor(otherProject)
    expect(() => migratePersonalHistorySessionFiles(
      { workspaceRootPath: wsRoot, classification: otherClassification, projectId: otherProject },
      { afterStep: reached => { if (reached === 3) throw new Error('CRASH') } },
    )).toThrow('CRASH')
    const otherStoreDir = join(projectSessionStoreRoot(wsRoot, otherProject), 'sessions', id)
    const journalAfterCrash = readPersonalHistoryMigrationJournal(wsRoot, id)
    expect(journalAfterCrash?.state).toBe('planned')
    expect(journalAfterCrash?.to).toBe(otherStoreDir)

    // THIS round targets the default project: the journal's target differs →
    // skip, and the journal (the other round's baseline) is untouched.
    const outcome = migratePersonalHistorySessionFiles({
      workspaceRootPath: wsRoot,
      classification: classifyFor(PROJECT_ID),
      projectId: PROJECT_ID,
    })
    expect(outcome).toEqual({ outcome: 'skip', conflicts: [], reason: 'journal-target-mismatch' })
    const journalAfterSkip = readPersonalHistoryMigrationJournal(wsRoot, id)
    expect(journalAfterSkip?.state).toBe('planned')
    expect(journalAfterSkip?.to).toBe(otherStoreDir)
    // Nothing was copied into THIS round's target, and the legacy record stays.
    expect(existsSync(join(projectSessionStoreRoot(wsRoot, PROJECT_ID), 'sessions', id, 'session.jsonl'))).toBe(false)
    expect(existsSync(join(oldSessionDir(id), 'session.jsonl'))).toBe(true)

    // The journal's own round still proceeds: copy + verify against ITS target.
    const otherOutcome = migratePersonalHistorySessionFiles({
      workspaceRootPath: wsRoot,
      classification: otherClassification,
      projectId: otherProject,
    })
    expect(otherOutcome.outcome).toBe('copied')
    expect(existsSync(join(otherStoreDir, 'session.jsonl'))).toBe(true)
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)?.state).toBe('copied')
  })
})

// ---------------------------------------------------------------------------
// U2 review minor 6/7/11 — target-dir mode, undo manifest, mid-write temp name
// ---------------------------------------------------------------------------

describe('personal-history-migration hardening (POO-240 U2 review minors)', () => {
  it('the target directory is created 0o700 (session-dir convention, review minor 6)', () => {
    const id = '240-dir-mode'
    seedSession(id, { sdkCwd: '/x' })
    migrateToCompletion(id)
    if (process.platform === 'win32') return
    // eslint-disable-next-line no-bitwise
    const mode = statSync(targetSessionDir(id)).mode & 0o777
    expect(mode).toBe(0o700)
  })

  it('the temp record name is observable on disk mid-write and never collides with session.jsonl.tmp (review minor 11)', () => {
    const id = '240-tmpname-live'
    seedSession(id, { sdkCwd: '/x' })
    const observed: Array<{ dir: string; name: string }> = []
    const classification = classifySessionForHistoryMigration({
      workspaceRootPath: wsRoot, sessionId: id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    if (classification.kind !== 'migrate') throw new Error('expected migrate')
    const outcome = migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID }, {
      beforeRecordRename: (dir, name) => {
        observed.push({ dir, name })
        // The temp file EXISTS on disk between fsync and rename…
        expect(existsSync(join(dir, name))).toBe(true)
        // …carries the pid+uuid form…
        expect(name).toMatch(/^session\.jsonl\.\d+\.[0-9a-f-]{36}\.tmp$/i)
        // …and never the generic listable name.
        expect(name).not.toBe('session.jsonl.tmp')
      },
    })
    expect(outcome.outcome).toBe('copied')
    expect(observed.length).toBe(1)
    finalizePersonalHistoryMigration({ workspaceRootPath: wsRoot, classification })
    // After the run no temp file survives.
    for (const name of readdirSync(targetSessionDir(id))) {
      expect(name.endsWith('.tmp')).toBe(false)
    }
  })

  it('undo brings back the entries step 7 moved (the journal manifest, review minor 7)', () => {
    const id = '240-undo-entries'
    seedSession(id, {
      sdkCwd: '/x',
      extraFiles: {
        'plans/plan.md': '# plan',
        'attachments/a.txt': 'att',
        'data/tool.json': '{}',
      },
    })
    migrateToCompletion(id)
    expect(existsSync(join(targetSessionDir(id), 'plans', 'plan.md'))).toBe(true)
    expect(existsSync(oldSessionDir(id))).toBe(false)

    expect(undoPersonalHistoryMigration(wsRoot, id)).toBe(true)
    // The moved entries are back in the old root…
    expect(readFileSync(join(oldSessionDir(id), 'plans', 'plan.md'), 'utf-8')).toBe('# plan')
    expect(readFileSync(join(oldSessionDir(id), 'attachments', 'a.txt'), 'utf-8')).toBe('att')
    expect(readFileSync(join(oldSessionDir(id), 'data', 'tool.json'), 'utf-8')).toBe('{}')
    // …and gone from the project store.
    expect(existsSync(join(targetSessionDir(id), 'plans', 'plan.md'))).toBe(false)
    expect(existsSync(targetRecordPath(id))).toBe(false)
  })

  it('undo keeps BOTH records when the legacy record grew past the baseline (review minor 7)', () => {
    const id = '240-undo-grown'
    seedSession(id, { sdkCwd: '/x' })
    const classification = classifyAndMigrate(id)
    if (classification.kind !== 'migrate') throw new Error('expected migrate')
    // The legacy record gained content between the copy and the undo.
    const legacyBefore = readFileSync(join(oldSessionDir(id), 'session.jsonl'), 'utf-8')
    appendFileSync(join(oldSessionDir(id), 'session.jsonl'), '{"id":"m3","role":"user","content":"new","timestamp":3}\n', 'utf-8')

    expect(undoPersonalHistoryMigration(wsRoot, id)).toBe(true)
    // The grown legacy record was NOT overwritten…
    expect(readFileSync(join(oldSessionDir(id), 'session.jsonl'), 'utf-8').startsWith(legacyBefore)).toBe(true)
    expect(existsSync(join(oldSessionDir(id), 'session.jsonl'))).toBe(true)
    // …and the target copy was kept too (conflict: both copies stay).
    expect(existsSync(targetRecordPath(id))).toBe(true)
    // The journal survives for a later attempt / human decision.
    expect(readPersonalHistoryMigrationJournal(wsRoot, id)).not.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// U2 review minor 11 port — header byte minimality (from header-bytes.test.ts)
// ---------------------------------------------------------------------------

describe('personal-history-migration header minimality (POO-240 U2 review port)', () => {
  const CHANGED = new Set(['projectId', 'projectContext', 'sdkCwd', 'historyMigration'])

  for (const [label, extra] of [
    ['R with sdkCwd', { sdkCwd: '/Users/someone/elsewhere' }],
    ['R without sdkCwd', {}],
    ['K token', { sdkCwd: '__TOKEN__' }],
  ] as const) {
    it(`only the migration fields change in the first line (${label})`, () => {
      const id = `240-hdr-${label.toLowerCase().replace(/[^a-z]+/g, '-')}`
      const dir = oldSessionDir(id)
      mkdirSync(dir, { recursive: true })
      const firstLine = JSON.stringify({
        id, workspaceRootPath: wsRoot, createdAt: 1700000000000, lastUsedAt: 1700000000000.5, messageCount: 1,
        name: '中文 name 🚀 with "quotes" and \\ backslash', labels: ['a', 'b'], isFlagged: true, permissionMode: 'ask',
        model: 'claude-x', thinkingLevel: 'high',
        tokenUsage: { inputTokens: 12, outputTokens: 3e21, totalTokens: 0, contextTokens: 0, costUsd: 0.1 },
        pendingQuestion: { requestId: 'q1', question: '路径 ' + dir, options: [{ label: 'x', description: dir }], invocationSource: 'desktop' },
        goal: { id: 'g1', objective: 'obj', status: 'paused', todos: [], criteria: ['c'] },
        sdkSessionId: 'sdk-1', accountId: ACCOUNT_ID, productSpaceId: SPACE_ID,
        workingDirectory: '/Users/someone/custom-cwd', enabledSourceSlugs: ['src-a'],
        branchFromSdkSessionId: 'parent-sid', branchFromSdkCwd: '/Users/someone/parent-cwd',
        ...extra,
      }).replaceAll(dir, '{{SESSION_PATH}}')
      writeFileSync(join(dir, 'session.jsonl'), `${firstLine}\n{"id":"m1","role":"user","content":"c","timestamp":1}\n`, 'utf-8')

      const classification = classifySessionForHistoryMigration({
        workspaceRootPath: wsRoot, sessionId: id, accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
      })
      if (classification.kind !== 'migrate') throw new Error('expected migrate')
      migratePersonalHistorySessionFiles({ workspaceRootPath: wsRoot, classification, projectId: PROJECT_ID })

      const out = readFileSync(targetRecordPath(id), 'utf-8')
      const outFirst = out.slice(0, out.indexOf('\n'))
      const orig = JSON.parse(firstLine) as Record<string, unknown>
      const migrated = JSON.parse(outFirst) as Record<string, unknown>
      const changedKeys: string[] = []
      for (const key of Object.keys(orig)) {
        if (JSON.stringify(orig[key]) !== JSON.stringify(migrated[key])) changedKeys.push(key)
      }
      const added = Object.keys(migrated).filter(k => !(k in orig))
      for (const k of changedKeys) expect(CHANGED.has(k)).toBe(true)
      for (const k of added) expect(CHANGED.has(k)).toBe(true)
      expect(Object.keys(orig).filter(k => k in migrated)).toEqual(Object.keys(migrated).filter(k => k in orig)) // key order preserved
    })
  }
})
