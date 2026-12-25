import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createManagedSession, SessionManager } from './SessionManager.ts'
import type { SessionHeader } from '@polo-ai/shared/sessions'
import {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../handlers/rpc/trusted-product-space-account'

/**
 * POO-503 (变化才触发): project-automation `labelAdd` / `sessionStatus`
 * triggers fire on the TRANSITION of a session's in-memory labels/status.
 * The five in-memory mutation points funnel through
 * `noteSessionMetadataTransition` with the PRE-mutation snapshot — the raw
 * file-watch funnel never calls the scheduler (one atomic write fires
 * fs.watch 2+ times, and later header rewrites would re-fire a level-
 * triggered match). The scheduler is an in-memory stub: this file pins what
 * the SessionManager hands it, not how it dispatches.
 */

const accountA = 'account-a'
const enterpriseSpaceId = 'space-ent'
const workspaceId = 'ws_meta'

type ManagedRecord = ReturnType<typeof createManagedSession>

interface TransitionCall {
  sessionId: string
  change: { addedLabelIds?: string[]; sessionStatus?: string }
}

describe('session metadata transitions feed the PA trigger path (POO-503)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }
  let calls: TransitionCall[]

  function seedManaged(input: { id: string; projectId?: string; labels?: string[]; sessionStatus?: string }): ManagedRecord {
    const managed = createManagedSession({
      id: input.id,
      workspaceRootPath: tmpRoot,
      name: input.id,
      sessionStatus: input.sessionStatus ?? 'todo',
      labels: input.labels ?? [],
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      productSpaceId: enterpriseSpaceId,
      accountId: accountA,
      projectId: input.projectId,
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as never, workspace as never, { messagesLoaded: true, messages: [] as never })
    ;(sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.set(input.id, managed)
    return managed
  }

  const managedById = (id: string): ManagedRecord => {
    const managed = (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.get(id)
    if (!managed) throw new Error(`seed missing: ${id}`)
    return managed
  }

  /** Swap in the in-memory scheduler stub (the real one is started only in
   * hosts that run the scheduler). */
  function stubScheduler(): void {
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = {
      onSessionMetadataTransition: async (sessionId: string, change: TransitionCall['change']) => {
        calls.push({ sessionId, change })
      },
    }
  }

  const note = (managed: ManagedRecord, previous: { labels?: string[]; sessionStatus?: string }): void => {
    ;(sm as unknown as {
      noteSessionMetadataTransition(m: ManagedRecord, previous: { labels?: string[]; sessionStatus?: string }): void
    }).noteSessionMetadataTransition(managed, previous)
  }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pa-trg-'))
    resetProductSpaceExecutionRegistryForTests()
    setTrustedProductSpaceAccountProvider(async () => accountA)
    setSyncTrustedProductSpaceAccountId(accountA)
    setRuntimeActiveProductSpaceAccount(accountA)
    setRuntimeActiveProductSpace(enterpriseSpaceId, 'enterprise')
    workspace = { id: workspaceId, name: 'Trigger Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    calls = []
    stubScheduler()
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
    resetProductSpaceExecutionRegistryForTests()
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(null)
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
  })

  describe('the diff (noteSessionMetadataTransition)', () => {
    it('a newly added label id is reported once, with the pre-mutation snapshot semantics', () => {
      const managed = seedManaged({ id: 'diff-1', projectId: 'proj-a', labels: [] })
      managed.labels = ['lbl-a']
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toEqual([{ sessionId: 'diff-1', change: { addedLabelIds: ['lbl-a'] } }])
    })

    it('a label merely remaining (reorder/removal) is NOT a change', () => {
      const managed = seedManaged({ id: 'diff-2', projectId: 'proj-a', labels: ['lbl-a', 'lbl-b'] })
      note(managed, { labels: ['lbl-b', 'lbl-a'], sessionStatus: 'todo' })
      note(managed, { labels: ['lbl-a', 'lbl-b', 'lbl-c'], sessionStatus: 'todo' })
      expect(calls).toEqual([])
    })

    it('a status transition is reported; no change reports nothing', () => {
      const managed = seedManaged({ id: 'diff-3', projectId: 'proj-a', sessionStatus: 'todo' })
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toEqual([])
      managed.sessionStatus = 'done'
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toEqual([{ sessionId: 'diff-3', change: { sessionStatus: 'done' } }])
    })

    it('labels and status changing together ride ONE call with both fields', () => {
      const managed = seedManaged({ id: 'diff-4', projectId: 'proj-a', labels: [], sessionStatus: 'todo' })
      managed.labels = ['lbl-x']
      managed.sessionStatus = 'done'
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toEqual([{ sessionId: 'diff-4', change: { addedLabelIds: ['lbl-x'], sessionStatus: 'done' } }])
    })
  })

  // POO-524: sessions carry valued entries (「priority::3」) but triggers store
  // BASE ids, so the transition payload reports newly-carried BASE ids — a
  // valued add fires a base-id trigger; a value-only change is not a new label.
  describe('the valued-entry → base-id mapping (POO-524)', () => {
    it('a valued entry added from nothing reports the BASE id once', () => {
      const managed = seedManaged({ id: 'v-1', projectId: 'proj-a', labels: [] })
      managed.labels = ['priority::3']
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toEqual([{ sessionId: 'v-1', change: { addedLabelIds: ['priority'] } }])
    })

    it('a value-only change (priority::3 → priority::5) is NOT a new label', () => {
      const managed = seedManaged({ id: 'v-2', projectId: 'proj-a', labels: ['priority::3'] })
      managed.labels = ['priority::5']
      note(managed, { labels: ['priority::3'], sessionStatus: 'todo' })
      expect(calls).toEqual([])
    })

    it('a plain id gained alongside a kept valued entry is the only addition', () => {
      const managed = seedManaged({ id: 'v-3', projectId: 'proj-a', labels: ['priority::3'] })
      managed.labels = ['priority::3', 'bug']
      note(managed, { labels: ['priority::3'], sessionStatus: 'todo' })
      expect(calls).toEqual([{ sessionId: 'v-3', change: { addedLabelIds: ['bug'] } }])
    })

    it('a valued entry gained alongside a kept plain id of the SAME label is not an addition', () => {
      // bug kept, priority switches from boolean to valued — priority is not new.
      const managed = seedManaged({ id: 'v-4', projectId: 'proj-a', labels: ['bug', 'priority'] })
      managed.labels = ['bug', 'priority::3']
      note(managed, { labels: ['bug', 'priority'], sessionStatus: 'todo' })
      expect(calls).toEqual([])
    })

    it('a boolean entry gained while a valued entry of the same label is kept is not an addition', () => {
      // bug::1 kept, bug (boolean) joins — bug is not a NEW label (POO-524).
      const managed = seedManaged({ id: 'v-4b', projectId: 'proj-a', labels: ['bug::1'] })
      managed.labels = ['bug::1', 'bug']
      note(managed, { labels: ['bug::1'], sessionStatus: 'todo' })
      expect(calls).toEqual([])
    })

    it('mixed valued/boolean additions of one label dedupe into a single base id', () => {
      const managed = seedManaged({ id: 'v-5', projectId: 'proj-a', labels: [] })
      managed.labels = ['priority::3', 'priority::5', 'priority']
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toEqual([{ sessionId: 'v-5', change: { addedLabelIds: ['priority'] } }])
    })

    it('mixed labels map each to its base id, order preserved', () => {
      const managed = seedManaged({ id: 'v-6', projectId: 'proj-a', labels: [] })
      managed.labels = ['bug', 'priority::3', 'due::2026-01-30']
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toEqual([
        { sessionId: 'v-6', change: { addedLabelIds: ['bug', 'priority', 'due'] } },
      ])
    })
  })

  describe('the real mutation points', () => {
    it('setSessionLabels: an additive write fires once; rewriting the same labels does not', async () => {
      const managed = seedManaged({ id: 'w-labels', projectId: 'proj-a', labels: [] })
      await sm.setSessionLabels('w-labels', ['lbl-a', 'lbl-b'])
      expect(calls).toEqual([{ sessionId: 'w-labels', change: { addedLabelIds: ['lbl-a', 'lbl-b'] } }])

      calls = []
      await sm.setSessionLabels('w-labels', ['lbl-a', 'lbl-b'])
      expect(calls).toEqual([])
    })

    it('setSessionStatus: only the transition into another status fires', async () => {
      seedManaged({ id: 'w-status', projectId: 'proj-a', sessionStatus: 'todo' })
      await sm.setSessionStatus('w-status', 'doing' as never)
      expect(calls).toEqual([{ sessionId: 'w-status', change: { sessionStatus: 'doing' } }])

      calls = []
      await sm.setSessionStatus('w-status', 'doing' as never)
      expect(calls).toEqual([])
    })

    it('an external header edit (applyExternalSessionMetadata) fires through the same funnel', () => {
      const managed = seedManaged({ id: 'w-ext', projectId: 'proj-a', labels: [], sessionStatus: 'todo' })
      const header = { labels: ['lbl-ext'], sessionStatus: 'done' } as unknown as SessionHeader
      ;(sm as unknown as {
        applyExternalSessionMetadata(m: ManagedRecord, header: SessionHeader): boolean
      }).applyExternalSessionMetadata(managed, header)
      // The two mutation points (:4947 labels, :4965 status) each report their
      // own transition — two genuine transitions, one call each.
      expect(calls).toEqual([
        { sessionId: 'w-ext', change: { addedLabelIds: ['lbl-ext'] } },
        { sessionId: 'w-ext', change: { sessionStatus: 'done' } },
      ])
    })

    it('without a scheduler wired, a transition is silently dropped (no crash)', async () => {
      ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
      seedManaged({ id: 'w-none', projectId: 'proj-a', labels: [] })
      await expect(sm.setSessionLabels('w-none', ['lbl-a'])).resolves.toBeUndefined()
      expect(calls).toEqual([])
    })
  })
})
