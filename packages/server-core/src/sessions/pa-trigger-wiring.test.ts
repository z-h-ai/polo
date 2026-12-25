import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import type { StoredSession } from '@polo-ai/shared/sessions'
import { getSessionFilePath, writeSessionJsonl } from '@polo-ai/shared/sessions'
import { saveLabelConfig } from '@polo-ai/shared/labels/storage'
import { createManagedSession, SessionManager } from './SessionManager.ts'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../runtime/product-space-executions'

/**
 * POO-503 wiring pins (source-scan precedents: assistant-scope-persistence's
 * guard inventory, browser-read-text-wiring's cross-package scan).
 *
 * The PA trigger path is EDGE-triggered and wired at exactly FIVE in-memory
 * labels/status mutation points through `noteSessionMetadataTransition`. The
 * raw file-watch funnel (`onSessionMetadataChange`) must NEVER call the
 * scheduler: one atomic write fires fs.watch 2+ times, and every later header
 * rewrite would re-fire a level-triggered match. These are load-bearing
 * wiring facts a behavioral test alone cannot pin (the send-path machinery
 * around the mutation points is not drivable in isolation), so they are
 * scanned on the SessionManager source itself.
 */

const repoRoot = join(import.meta.dir, '../../../..')
const SESSION_MANAGER_SOURCE = 'packages/server-core/src/sessions/SessionManager.ts'

function readSessionManagerSource(): string {
  return readFileSync(join(repoRoot, SESSION_MANAGER_SOURCE), 'utf-8')
}

describe('POO-503: the five in-memory mutation points feed the PA trigger path (source scan)', () => {
  /** Each row: a unique anchor (the mutation WRITE) and what must follow
   * within the same mutation block. The regexes run on the FULL source text
   * read as utf-8 — anchors are exact source strings. */
  const MUTATION_POINTS: Array<{ name: string; anchor: string }> = [
    { name: 'external header edit — labels (applyExternalSessionMetadata)', anchor: 'managed.labels = header.labels' },
    { name: 'external header edit — session status (applyExternalSessionMetadata)', anchor: 'managed.sessionStatus = header.sessionStatus' },
    { name: 'setSessionStatus', anchor: 'managed.sessionStatus = sessionStatus' },
    { name: 'auto-label evaluation (sendMessage)', anchor: 'managed.labels = [...existingLabels, ...newEntries]' },
    { name: 'setSessionLabels', anchor: 'managed.labels = labels' },
  ]

  it('every mutation point is immediately followed by noteSessionMetadataTransition (table-driven)', () => {
    const source = readSessionManagerSource()
    for (const point of MUTATION_POINTS) {
      const at = source.indexOf(point.anchor)
      expect(at, `anchor missing for ${point.name}: ${point.anchor}`).toBeGreaterThanOrEqual(0)
      // Uniqueness: the anchor must pin exactly ONE site.
      expect(source.indexOf(point.anchor, at + 1), `anchor not unique for ${point.name}`).toBe(-1)
      // The transition note rides the same mutation block (the pre-mutation
      // snapshot is captured into `previous` right before the write).
      const window = source.slice(at, at + 400)
      expect(window.includes('noteSessionMetadataTransition('), `no trigger call after ${point.name}`).toBe(true)
    }
    // Exactly five funnel calls — a sixth mutation point (or a removed one)
    // must update this pin deliberately, not silently.
    const callCount = (source.match(/this\.noteSessionMetadataTransition\(managed, previous\)/g) ?? []).length
    expect(callCount).toBe(5)
  })

  it('the run settlement hook carries the full final text (POO-503 M2 wiring)', () => {
    const source = readSessionManagerSource()
    expect(source).toContain('buildRunFinalText(managed)')
    expect(source).toContain('RUN_FINAL_TEXT_MAX = 8000')
    expect(source).toContain('…（内容较长，完整结果在这次运行的对话里）')
    // The outcome handed to the scheduler includes the finalText field when
    // the turn is done — and an EMPTY text normalizes away (A7/N4).
    expect(source).toContain('...(paHasFinalText ? { finalText: paFinalText } : {})')
    expect(source).toContain('const paHasFinalText = !!paFinalText && paFinalText.trim().length > 0')
  })

  it('the kickoff fallback settles runs the settlement hook missed (POO-503 M5 + A2 wiring)', () => {
    const source = readSessionManagerSource()
    // The turn-end fallback lives in onProcessingStopped (A2: no longer hung
    // off the send promise's microtask order) and classifies with the
    // settlement's own user-stop fact.
    expect(source).toContain('managed.lastTurnUserStopped = wasUserStop')
    expect(source).toContain("status: 'skipped', reason: '这次运行被手动停止'")
    expect(source).toContain("reason: '这次运行没有跑完（没有留下结果）'")
    // Only a non-silent cancel is a user stop (A2): the marker is set by
    // cancelProcessing's silent gate.
    expect(source).toContain('if (!silent) {')
    expect(source).toContain('managed.userStopRequested = true')
    expect(source).toContain('const wasUserStop = wasStopRequested && managed.userStopRequested === true')
    // The last-resort send-side settle must never pre-empt a live turn or a
    // queued replay hand-off (A2-b).
    expect(source).toContain('if (managed?.isProcessing || (managed?.messageQueue.length ?? 0) > 0) return')
  })
})

describe('POO-503: the raw file-watch funnel never calls the scheduler (source scan)', () => {
  it('onSessionMetadataChange is only the ConfigWatcher callback — no direct call site', () => {
    const source = readSessionManagerSource()
    // The funnel callback exists (the ConfigWatcher wires it)…
    expect(source).toContain('onSessionMetadataChange: (sessionId, header) => {')
    // …but nothing CALLS it (the old direct-call funnel is gone)…
    expect(source).not.toContain('this.onSessionMetadataChange(')
    // …and its body never reaches the scheduler — external edits reach the
    // trigger path ONLY through applyExternalSessionMetadata's mutation points.
    const funnelStart = source.indexOf('onSessionMetadataChange: (sessionId, header) => {')
    const funnelBody = source.slice(funnelStart, funnelStart + 6000)
    expect(funnelBody.includes('noteSessionMetadataTransition')).toBe(false)
    expect(funnelBody.includes('onSessionMetadataTransition')).toBe(false)
  })
})

describe('POO-503: the auto-label mutation point fires the trigger (behavioral)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }
  let transitions: Array<{ sessionId: string; change: { addedLabelIds?: string[]; sessionStatus?: string } }>
  const seededSessionIds = new Set<string>()

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pa-autolabel-'))
    setTrustedProductSpaceAccountProvider(async () => 'account-a')
    setSyncTrustedProductSpaceAccountId('account-a')
    setRuntimeActiveProductSpace('space-ent', 'enterprise')
    setRuntimeActiveProductSpaceAccount('account-a')
    workspace = { id: 'ws_auto', name: 'AutoLabel Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    sm.setEventSink((() => {}) as never)
    // The send needs a live pre-chat preparation to reach the auto-label
    // block (it runs AFTER agent construction). A Proxy agent satisfies the
    // arbitrary pre-chat surface; its chat iterator yields nothing so the
    // turn ends immediately after the block under test.
    ;(sm as unknown as { getOrCreateAgent: (m: unknown) => Promise<unknown> }).getOrCreateAgent =
      async () => new Proxy({}, {
        get: (_target, prop) => {
          if (prop === 'chat') return async function* () {}
          if (prop === 'supportsBranching') return false
          if (prop === 'then') return undefined
          return (..._args: unknown[]) => undefined
        },
      })
    transitions = []
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = {
      onSessionMetadataTransition: async (sessionId: string, change: { addedLabelIds?: string[]; sessionStatus?: string }) => {
        transitions.push({ sessionId, change })
      },
    }
  })

  afterEach(() => {
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
    for (const id of seededSessionIds) {
      const path = getSessionFilePath(tmpRoot, id)
      if (existsSync(path)) rmSync(dirname(path), { recursive: true, force: true })
    }
    seededSessionIds.clear()
    rmSync(tmpRoot, { recursive: true, force: true })
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(null)
  })

  function seedSession(id: string): void {
    const filePath = getSessionFilePath(tmpRoot, id)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id,
      workspaceRootPath: tmpRoot,
      name: id,
      sessionStatus: 'todo',
      labels: [],
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession
    writeSessionJsonl(filePath, stored)
    const managed = createManagedSession(
      { id, createdAt: stored.createdAt } as never,
      workspace as never,
      { productSpaceId: 'space-ent', accountId: 'account-a', messagesLoaded: true, messages: [] as never },
    )
    ;(managed as unknown as { messageQueue: unknown[] }).messageQueue = []
    ;(managed as unknown as { processingGeneration: number }).processingGeneration = 1
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, managed)
    seededSessionIds.add(id)
  }

  it('a message matching an autoRule appends the label AND reports the transition once', async () => {
    saveLabelConfig(tmpRoot, {
      version: 1,
      labels: [
        { id: 'lbl-po', name: 'PO号', autoRules: [{ pattern: 'PO-(\\d{4})', valueTemplate: '$1' }] },
      ],
    })
    seedSession('auto-label-1')

    // The real send path — the send itself fails later (no agent in this
    // harness); the auto-label block runs BEFORE any of that.
    const sending = sm
      .sendMessage('auto-label-1', '请跟踪 PO-4321 的进展', undefined, undefined, undefined, undefined, undefined, () => {})
      .catch(() => { /* expected post-ack agent-init failure in this minimal harness */ })

    const managed = (sm as unknown as { sessions: Map<string, unknown> }).sessions.get('auto-label-1') as { labels?: string[] }
    for (let i = 0; i < 5000 && (managed.labels ?? []).length === 0; i += 1) await new Promise((r) => setTimeout(r, 1))

    // The mutation: the label entry joined the session…
    expect(managed.labels).toContain('lbl-po::4321')
    // …and the trigger path saw the EDGE (one call, only the ADDED ids).
    // POO-524: the payload carries the BASE id — valued entries and their
    // base id are the same label for trigger matching.
    expect(transitions).toEqual([
      { sessionId: 'auto-label-1', change: { addedLabelIds: ['lbl-po'] } },
    ])
    await sending
  })

  it('a message matching nothing writes no labels and reports no transition', async () => {
    saveLabelConfig(tmpRoot, {
      version: 1,
      labels: [
        { id: 'lbl-po', name: 'PO号', autoRules: [{ pattern: 'PO-(\\d{4})', valueTemplate: '$1' }] },
      ],
    })
    seedSession('auto-label-2')

    const sending = sm
      .sendMessage('auto-label-2', '天气不错，什么都不用做', undefined, undefined, undefined, undefined, undefined, () => {})
      .catch(() => { /* expected post-ack agent-init failure in this minimal harness */ })

    await sending
    const managed = (sm as unknown as { sessions: Map<string, unknown> }).sessions.get('auto-label-2') as { labels?: string[] }
    expect(managed.labels ?? []).toEqual([])
    expect(transitions).toEqual([])
  })
})
