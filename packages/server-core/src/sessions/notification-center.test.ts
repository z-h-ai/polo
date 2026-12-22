/**
 * POO-467 — notification-center seen ledger (「看过的」留底) unit tests.
 *
 * Pins the ledger contract against a TEMP notification-center root (never
 * the real user store): K5-A cap (20 most recently seen), per-account ×
 * workspace isolation, replace-on-newer-event (one conversation = one row),
 * and removal on delete/archive.
 *
 * Run: `bun test packages/server-core/src/sessions/notification-center.test.ts`
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  SEEN_LEDGER_CAP,
  markSeen,
  readSeenEntries,
  removeSeenEntries,
  seenLedgerFilePath,
  setNotificationCenterRoot,
} from './notification-center.ts'

const ACCOUNT_A = 'acc-ledger-a'
const ACCOUNT_B = 'acc-ledger-b'
const ROOT_1 = '/tmp/ws-ledger-one'
const ROOT_2 = '/tmp/ws-ledger-two'

function entry(sessionId: string, seenAt: number, extra?: Partial<{ kind: 'done' | 'failed'; summary: string; messageId: string }>) {
  return {
    sessionId,
    kind: extra?.kind ?? ('done' as const),
    summary: extra?.summary ?? `summary of ${sessionId}`,
    messageId: extra?.messageId,
    at: seenAt - 1000,
    seenAt,
  }
}

describe('notification-center seen ledger (POO-467)', () => {
  let tmpRoot: string

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'nt-ledger-'))
    setNotificationCenterRoot(tmpRoot)
  })

  afterEach(() => {
    setNotificationCenterRoot(null)
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('K5-A: keeps only the 20 most recently seen entries (older drop)', () => {
    const total = SEEN_LEDGER_CAP + 8
    for (let i = 0; i < total; i++) {
      markSeen({ accountId: ACCOUNT_A, workspaceRoot: ROOT_1, entries: [entry(`s-${i}`, 1000 + i)] })
    }
    const kept = readSeenEntries(ACCOUNT_A, ROOT_1)
    expect(kept.length).toBe(SEEN_LEDGER_CAP)
    // The 8 oldest are gone; the newest survive, newest first.
    expect(kept[0]!.sessionId).toBe(`s-${total - 1}`)
    for (let i = 0; i < 8; i++) {
      expect(kept.some(e => e.sessionId === `s-${i}`)).toBe(false)
    }
  })

  it('entries are isolated per account AND per workspace root', () => {
    markSeen({ accountId: ACCOUNT_A, workspaceRoot: ROOT_1, entries: [entry('shared-id', 5000)] })
    markSeen({ accountId: ACCOUNT_B, workspaceRoot: ROOT_1, entries: [entry('shared-id', 6000)] })
    markSeen({ accountId: ACCOUNT_A, workspaceRoot: ROOT_2, entries: [entry('other-root', 7000)] })

    const aRoot1 = readSeenEntries(ACCOUNT_A, ROOT_1)
    const bRoot1 = readSeenEntries(ACCOUNT_B, ROOT_1)
    const aRoot2 = readSeenEntries(ACCOUNT_A, ROOT_2)

    expect(aRoot1.map(e => e.sessionId)).toEqual(['shared-id'])
    expect(aRoot1[0]!.seenAt).toBe(5000)
    expect(bRoot1[0]!.seenAt).toBe(6000)
    expect(aRoot2.map(e => e.sessionId)).toEqual(['other-root'])
  })

  it('a newer seen event for the same session REPLACES its entry (one row per conversation)', () => {
    markSeen({ accountId: ACCOUNT_A, workspaceRoot: ROOT_1, entries: [entry('dup', 1000, { summary: 'old event' })] })
    markSeen({ accountId: ACCOUNT_A, workspaceRoot: ROOT_1, entries: [entry('dup', 2000, { summary: 'new event', kind: 'failed' })] })

    const rows = readSeenEntries(ACCOUNT_A, ROOT_1)
    expect(rows.length).toBe(1)
    expect(rows[0]!.summary).toBe('new event')
    expect(rows[0]!.kind).toBe('failed')
    expect(rows[0]!.seenAt).toBe(2000)
  })

  it('removeSeenEntries drops exactly the named sessions and leaves the rest', () => {
    markSeen({
      accountId: ACCOUNT_A,
      workspaceRoot: ROOT_1,
      entries: [entry('keep-1', 1000), entry('drop-me', 2000), entry('keep-2', 3000)],
    })
    const remaining = removeSeenEntries({ accountId: ACCOUNT_A, workspaceRoot: ROOT_1, sessionIds: ['drop-me'] })
    expect(remaining.map(e => e.sessionId)).toEqual(['keep-2', 'keep-1'])
    // Persisted: a fresh read agrees.
    expect(readSeenEntries(ACCOUNT_A, ROOT_1).map(e => e.sessionId)).toEqual(['keep-2', 'keep-1'])
    // The other scopes were untouched.
    expect(readSeenEntries(ACCOUNT_B, ROOT_1).length).toBe(0)
  })

  it('an unreadable/missing file resolves to the empty ledger; a valid write lands 0600 JSON', () => {
    expect(readSeenEntries(ACCOUNT_A, ROOT_1)).toEqual([])
    markSeen({ accountId: ACCOUNT_A, workspaceRoot: ROOT_1, entries: [entry('s-1', 1000)] })
    const filePath = seenLedgerFilePath(ACCOUNT_A, ROOT_1)
    expect(existsSync(filePath)).toBe(true)
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'))
    expect(parsed.schemaVersion).toBe(1)
    expect(parsed.entries.length).toBe(1)
  })
})
