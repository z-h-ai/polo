import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createManagedSession, SessionManager } from './SessionManager.ts'
import { getSessionFilePath, projectSessionStoreRoot, type SessionHeader } from '@polo-ai/shared/sessions'
import { saveLabelConfig } from '@polo-ai/shared/labels/storage'
import { saveStatusConfig } from '@polo-ai/shared/statuses/storage'
import type { AutomationTriggerSource } from '../project-automations/trigger-source'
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
  /** POO-530: the plain-data source assembled alongside the change. */
  triggerSource: AutomationTriggerSource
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
   * hosts that run the scheduler). POO-530: it records the THIRD argument too
   * — the assembled trigger source. */
  function stubScheduler(): void {
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = {
      onSessionMetadataTransition: async (
        sessionId: string,
        change: TransitionCall['change'],
        triggerSource: AutomationTriggerSource,
      ) => {
        calls.push({ sessionId, change, triggerSource })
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
      expect(calls.map(({ sessionId, change }) => ({ sessionId, change }))).toEqual([{ sessionId: 'diff-1', change: { addedLabelIds: ['lbl-a'] } }])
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
      expect(calls.map(({ sessionId, change }) => ({ sessionId, change }))).toEqual([{ sessionId: 'diff-3', change: { sessionStatus: 'done' } }])
    })

    it('labels and status changing together ride ONE call with both fields', () => {
      const managed = seedManaged({ id: 'diff-4', projectId: 'proj-a', labels: [], sessionStatus: 'todo' })
      managed.labels = ['lbl-x']
      managed.sessionStatus = 'done'
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls.map(({ sessionId, change }) => ({ sessionId, change }))).toEqual([{ sessionId: 'diff-4', change: { addedLabelIds: ['lbl-x'], sessionStatus: 'done' } }])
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
      expect(calls.map(({ sessionId, change }) => ({ sessionId, change }))).toEqual([{ sessionId: 'v-1', change: { addedLabelIds: ['priority'] } }])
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
      expect(calls.map(({ sessionId, change }) => ({ sessionId, change }))).toEqual([{ sessionId: 'v-3', change: { addedLabelIds: ['bug'] } }])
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
      expect(calls.map(({ sessionId, change }) => ({ sessionId, change }))).toEqual([{ sessionId: 'v-5', change: { addedLabelIds: ['priority'] } }])
    })

    it('mixed labels map each to its base id, order preserved', () => {
      const managed = seedManaged({ id: 'v-6', projectId: 'proj-a', labels: [] })
      managed.labels = ['bug', 'priority::3', 'due::2026-01-30']
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls.map(({ sessionId, change }) => ({ sessionId, change }))).toEqual([
        { sessionId: 'v-6', change: { addedLabelIds: ['bug', 'priority', 'due'] } },
      ])
    })
  })

  describe('the real mutation points', () => {
    it('setSessionLabels: an additive write fires once; rewriting the same labels does not', async () => {
      const managed = seedManaged({ id: 'w-labels', projectId: 'proj-a', labels: [] })
      await sm.setSessionLabels('w-labels', ['lbl-a', 'lbl-b'])
      expect(calls.map(({ sessionId, change }) => ({ sessionId, change }))).toEqual([{ sessionId: 'w-labels', change: { addedLabelIds: ['lbl-a', 'lbl-b'] } }])

      calls = []
      await sm.setSessionLabels('w-labels', ['lbl-a', 'lbl-b'])
      expect(calls).toEqual([])
    })

    it('setSessionStatus: only the transition into another status fires', async () => {
      seedManaged({ id: 'w-status', projectId: 'proj-a', sessionStatus: 'todo' })
      await sm.setSessionStatus('w-status', 'doing' as never)
      expect(calls.map(({ sessionId, change }) => ({ sessionId, change }))).toEqual([{ sessionId: 'w-status', change: { sessionStatus: 'doing' } }])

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
      expect(calls.map(({ sessionId, change }) => ({ sessionId, change }))).toEqual([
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

  // POO-530: every transition now carries an assembled trigger SOURCE —
  // which session, what happened, where its record file lives. These cases
  // pin the full plain-data shape the scheduler (and the run session) gets;
  // the earlier describes keep pinning the change payload with toMatchObject.
  describe('the assembled trigger source (POO-530)', () => {
    it('a project session hands the scheduler the complete source, record path included', () => {
      saveLabelConfig(tmpRoot, {
        version: 1,
        labels: [{ id: 'lbl-po', name: 'PO号' }],
      })
      // Custom statuses with explicit labels (a renamed todo + a custom one)
      // keep the display-name assertions locale-independent.
      saveStatusConfig(tmpRoot, {
        version: 1,
        statuses: [
          { id: 'todo', label: '待办中', category: 'open', isFixed: true, isDefault: false, order: 1 },
          { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 2 },
          { id: 'cancelled', label: 'Cancelled', category: 'closed', isFixed: true, isDefault: false, order: 3 },
          { id: 'shipped', label: '已发货', category: 'closed', isFixed: false, isDefault: false, order: 4 },
        ],
        defaultStatusId: 'todo',
      })
      const managed = seedManaged({ id: 'src-1', projectId: 'proj-a', labels: [], sessionStatus: 'todo' })
      managed.name = '评审纪要 12-25'
      managed.labels = ['lbl-po::4321']
      managed.sessionStatus = 'shipped'
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toHaveLength(1)
      const { triggerSource } = calls[0]!
      // The full plain-data source — path computed the SAME way the
      // SessionManager computes it (project store root for a project session).
      expect(triggerSource).toEqual({
        sessionId: 'src-1',
        sessionName: '评审纪要 12-25',
        triggeredAt: expect.any(String),
        sessionFilePath: getSessionFilePath(projectSessionStoreRoot(tmpRoot, 'proj-a'), 'src-1'),
        projectId: 'proj-a',
        addedLabels: [{ id: 'lbl-po', name: 'PO号', value: '4321' }],
        statusChange: { from: 'todo', fromName: '待办中', to: 'shipped', toName: '已发货' },
      })
      // The trigger time rides the scheduler's Asia/Shanghai wall clock.
      expect(triggerSource.triggeredAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
      // POO-530 (审查): the assembled source IS the plain data — a wholesale
      // JSON round-trip (what the cold-window overflow log does to a dropped
      // entry) preserves it exactly.
      expect(JSON.parse(JSON.stringify(triggerSource))).toEqual(triggerSource)
    })

    it('a workspace session (no project) resolves its path in the legacy root', () => {
      saveLabelConfig(tmpRoot, { version: 1, labels: [{ id: 'lbl-ws', name: '工作区标签' }] })
      const managed = seedManaged({ id: 'src-2', labels: [] })
      managed.labels = ['lbl-ws']
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toHaveLength(1)
      expect(calls[0]!.triggerSource).toMatchObject({
        sessionId: 'src-2',
        sessionFilePath: getSessionFilePath(tmpRoot, 'src-2'),
        addedLabels: [{ id: 'lbl-ws', name: '工作区标签' }],
      })
      expect(calls[0]!.triggerSource.projectId).toBeUndefined()
    })

    it('a failing config read degrades that field only — the source and the CALL still happen', () => {
      // Make the label-config read throw for real: `labels` exists as a plain
      // FILE, so loadLabelConfig's seeding write (labels/config.json under a
      // non-directory) fails with ENOTDIR and propagates.
      writeFileSync(join(tmpRoot, 'labels'), 'not a directory')
      try {
        saveStatusConfig(tmpRoot, {
          version: 1,
          statuses: [
            { id: 'todo', label: '待办中', category: 'open', isFixed: true, isDefault: false, order: 1 },
            { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 2 },
            { id: 'cancelled', label: 'Cancelled', category: 'closed', isFixed: true, isDefault: false, order: 3 },
            { id: 'shipped', label: '已发货', category: 'closed', isFixed: false, isDefault: false, order: 4 },
          ],
          defaultStatusId: 'todo',
        })
        const managed = seedManaged({ id: 'src-fault', projectId: 'proj-a', labels: [], sessionStatus: 'todo' })
        managed.labels = ['lbl-po::4321']
        managed.sessionStatus = 'shipped'
        note(managed, { labels: [], sessionStatus: 'todo' })
        // The trigger is NOT lost.
        expect(calls).toHaveLength(1)
        const { triggerSource, change } = calls[0]!
        expect(change).toEqual({ addedLabelIds: ['lbl-po'], sessionStatus: 'shipped' })
        // The failing field degrades to ids (+ the entry's own value)…
        expect(triggerSource.addedLabels).toEqual([{ id: 'lbl-po', value: '4321' }])
        // …the healthy field keeps its display names…
        expect(triggerSource.statusChange).toEqual({
          from: 'todo', fromName: '待办中', to: 'shipped', toName: '已发货',
        })
        // …and the path / timestamp still come through.
        expect(triggerSource.sessionFilePath).toBe(getSessionFilePath(projectSessionStoreRoot(tmpRoot, 'proj-a'), 'src-fault'))
        expect(triggerSource.triggeredAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
      } finally {
        rmSync(join(tmpRoot, 'labels'), { force: true })
      }
    })

    it('a non-string session name neither throws nor lands in the source — the call still happens', () => {
      saveLabelConfig(tmpRoot, { version: 1, labels: [{ id: 'lbl-po', name: 'PO号' }] })
      const managed = seedManaged({ id: 'src-name', projectId: 'proj-a', labels: [] })
      ;(managed as unknown as { name: unknown }).name = 123
      managed.labels = ['lbl-po::4321']
      expect(() => note(managed, { labels: [], sessionStatus: 'todo' })).not.toThrow()
      expect(calls).toHaveLength(1)
      const { triggerSource } = calls[0]!
      expect(triggerSource).toBeDefined()
      expect(triggerSource.sessionName).toBeUndefined()
      // Everything else about the source is untouched.
      expect(triggerSource.addedLabels).toEqual([{ id: 'lbl-po', name: 'PO号', value: '4321' }])
      expect(triggerSource.sessionFilePath).toBe(getSessionFilePath(projectSessionStoreRoot(tmpRoot, 'proj-a'), 'src-name'))
    })

    it('the same base label added twice (valued + boolean) is listed ONCE', () => {
      saveLabelConfig(tmpRoot, { version: 1, labels: [{ id: 'priority', name: '优先级' }] })
      const managed = seedManaged({ id: 'src-dedupe', projectId: 'proj-a', labels: [] })
      managed.labels = ['priority::3', 'priority']
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toHaveLength(1)
      // One entry per base id — the unvalued echo is not a second 「优先级」
      // row, and the valued entry keeps the value the user set.
      expect(calls[0]!.triggerSource.addedLabels).toEqual([{ id: 'priority', name: '优先级', value: '3' }])
      expect(calls[0]!.change).toEqual({ addedLabelIds: ['priority'] })
    })

    it('a boolean echo listed BEFORE the valued entry does not drop the value', () => {
      saveLabelConfig(tmpRoot, { version: 1, labels: [{ id: 'priority', name: '优先级' }] })
      const managed = seedManaged({ id: 'src-dedupe-rev', projectId: 'proj-a', labels: [] })
      managed.labels = ['priority', 'priority::3']
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toHaveLength(1)
      // POO-530 (审查): the LATER valued entry replaces the boolean one —
      // 「第一条胜出」 would have thrown the value away.
      expect(calls[0]!.triggerSource.addedLabels).toEqual([{ id: 'priority', name: '优先级', value: '3' }])
      expect(calls[0]!.change).toEqual({ addedLabelIds: ['priority'] })
    })

    it('a broken config (non-string label/status name) degrades to ids and raw values', () => {
      // labels/config.json with 「name: 123」 and a status labelled 123: the
      // assembly must not smuggle numbers into the source — the ref carries
      // only the id and the statusChange falls back to raw values.
      saveLabelConfig(tmpRoot, { version: 1, labels: [{ id: 'lbl-num', name: 123 as never }] })
      saveStatusConfig(tmpRoot, {
        version: 1,
        statuses: [
          { id: 'todo', label: '待办中', category: 'open', isFixed: true, isDefault: false, order: 1 },
          { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 2 },
          { id: 'cancelled', label: 'Cancelled', category: 'closed', isFixed: true, isDefault: false, order: 3 },
          { id: 'shipped', label: 123 as never, category: 'closed', isFixed: false, isDefault: false, order: 4 },
        ],
        defaultStatusId: 'todo',
      })
      const managed = seedManaged({ id: 'src-num', projectId: 'proj-a', labels: [], sessionStatus: 'todo' })
      managed.labels = ['lbl-num::7']
      managed.sessionStatus = 'shipped'
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toHaveLength(1)
      const { triggerSource } = calls[0]!
      expect(triggerSource.addedLabels).toEqual([{ id: 'lbl-num', value: '7' }])
      expect(triggerSource.statusChange).toEqual({ from: 'todo', fromName: '待办中', to: 'shipped' })
    })

    it('a numeric status label leaves NO display names in the assembled source itself', () => {
      // POO-530 (审查复跑补钉): this pins the ASSEMBLY-side guard — the plain-
      // data source handed to the scheduler must never carry a non-string
      // fromName/toName when the status config labels them with numbers (the
      // RENDER-side fallback is pinned separately in trigger-source.test.ts;
      // without this case, dropping the assembly guard stays green). Both
      // endpoints carry numeric labels in the config.
      saveStatusConfig(tmpRoot, {
        version: 1,
        statuses: [
          { id: 'todo', label: 123 as never, category: 'open', isFixed: true, isDefault: false, order: 1 },
          { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 2 },
          { id: 'cancelled', label: 'Cancelled', category: 'closed', isFixed: true, isDefault: false, order: 3 },
          { id: 'shipped', label: 123 as never, category: 'closed', isFixed: false, isDefault: false, order: 4 },
        ],
        defaultStatusId: 'todo',
      })
      const managed = seedManaged({ id: 'src-num-labels', projectId: 'proj-a', labels: [], sessionStatus: 'todo' })
      managed.sessionStatus = 'shipped'
      note(managed, { labels: [], sessionStatus: 'todo' })
      expect(calls).toHaveLength(1)
      // statusChange is optional on the type — the assertions below pin the
      // exact shape, so a non-null local keeps the strict tsc run happy.
      const statusChange = calls[0]!.triggerSource.statusChange!
      // The raw ids survive…
      expect(statusChange.from).toBe('todo')
      expect(statusChange.to).toBe('shipped')
      // …and the display names are ABSENT from the source object — a number
      // from the config must not leak into the plain-data source.
      expect(statusChange.fromName).toBeUndefined()
      expect(statusChange.toName).toBeUndefined()
      expect(statusChange).toEqual({ from: 'todo', to: 'shipped' })
    })

    it('anything else throwing during assembly degrades the source to undefined — the CALL still happens', () => {
      // A synthetic barrier drill: a corrupt managed session makes the
      // store-root resolution throw INSIDE the assembly (past the per-field
      // catches). The mutation point must see neither a throw nor a lost
      // trigger — just a bare change.
      const managed = seedManaged({ id: 'src-barrier', projectId: 'proj-a', labels: [] })
      ;(managed as unknown as { workspace: unknown }).workspace = null
      managed.labels = ['lbl-po::4321']
      expect(() => note(managed, { labels: [], sessionStatus: 'todo' })).not.toThrow()
      expect(calls).toHaveLength(1)
      expect(calls[0]!.sessionId).toBe('src-barrier')
      expect(calls[0]!.change).toEqual({ addedLabelIds: ['lbl-po'] })
      expect(calls[0]!.triggerSource).toBeUndefined()
    })
  })
})
