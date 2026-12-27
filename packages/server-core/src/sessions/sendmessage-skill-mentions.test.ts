import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// ---- Module seams (installed BEFORE SessionManager is imported) ----
// The catalog loader is stubbed at the module boundary; everything else in the
// projection module stays real. resolveCanonicalSkillContext always reports an
// active space so the session's trusted scope resolves in this harness.
const catalogBehavior: {
  catalog: unknown | null
  throwError: boolean
  hang: boolean
  /** One-shot-free artificial load latency (ms); 0 = immediate (patch A4). */
  delayMs: number
  calls: number
} = { catalog: null, throwError: false, hang: false, delayMs: 0, calls: 0 }

const actualCanonicalSkills = await import('../runtime/canonical-skills')
mock.module('../runtime/canonical-skills', () => ({
  ...actualCanonicalSkills,
  resolveCanonicalSkillContext: async () => ({ kind: 'personal', accessMode: 'active' }) as never,
}))

const actualProjection = await import('../project-skills/projection')
mock.module('../project-skills/projection', () => ({
  ...actualProjection,
  loadEnterpriseProjectSkillCatalog: async () => {
    catalogBehavior.calls += 1
    if (catalogBehavior.throwError) throw new Error('catalog exploded (injected)')
    if (catalogBehavior.hang) return new Promise(() => { /* never settles */ })
    if (catalogBehavior.delayMs > 0) await new Promise(resolve => setTimeout(resolve, catalogBehavior.delayMs))
    return catalogBehavior.catalog
  },
}))

// ---- App-bundled skills seam ----
// The bundled tier is stubbed at the module boundary so a test controls
// exactly which app-builtin skills exist; every other export of the module
// stays real. Empty by default (= no bundled skills shipped).
let bundledSkillSlugs: string[] = []
// POO-293: the bundled catalog is re-read from disk on every call, so the
// resolution must only touch it when the message actually names a skill.
let bundledSkillLoadCalls = 0
const actualSharedSkills = await import('@polo-ai/shared/skills')
mock.module('@polo-ai/shared/skills', () => ({
  ...actualSharedSkills,
  loadBundledSkills: () => {
    bundledSkillLoadCalls += 1
    return bundledSkillSlugs.map(slug => ({
      slug,
      metadata: { name: slug, description: `${slug} bundled skill` },
      content: `bundled body of ${slug}`,
      path: `/bundled/${slug}`,
      source: 'bundled' as const,
    }))
  },
}))

const { SessionManager, createManagedSession, loadTurnSkillsConsumingHandoff } = await import('./SessionManager.ts')
const { getSessionFilePath } = await import('@polo-ai/shared/sessions/storage')
const { projectSessionStoreRoot } = await import('@polo-ai/shared/sessions')
const { readSessionMessages } = await import('@polo-ai/shared/sessions/jsonl')
const { storedToMessage } = await import('@polo-ai/core/types')
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../handlers/rpc/trusted-product-space-account')
import type { LoadedSkill } from '@polo-ai/shared/skills'
import type { AgentEvent } from '@polo-ai/core/types'

const TEST_ACCOUNT_ID = 'account-a'
const TEST_SPACE_ID = 'space-personal'
const PROJECT_ID = 'prj_22222222-2222-4222-8222-222222222222'

function projectSkillFixture(slug: string, name: string): LoadedSkill {
  return {
    slug,
    metadata: { name, description: `${name} description` },
    content: `INSTRUCTIONS FOR ${name}\nFollow them exactly.`,
    path: `/proj/${slug}`,
    source: 'project',
    projectSkill: { id: `id-${slug}`, projectId: PROJECT_ID, checksum: 'sha256:' + 'a'.repeat(64) },
  }
}

describe('sendMessage skill mention resolution (POO-293)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof SessionManager>
  let events: Array<Record<string, unknown>>
  // options is a free-form ChatOptions bag in these pins; typed loosely so
  // key existence assertions (options?.satisfiedSkillSlugs) typecheck.
  let chatCalls: Array<{ message: string; attachments: unknown; options: Record<string, unknown> | undefined }>
  // Patch A3: the fake agent records every redirect() text; `redirectSteers`
  // flips the return value (default false = today's queue-after-failed-steer
  // behavior the earlier tests rely on).
  let redirectCalls: string[]
  let redirectSteers: boolean

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-skill-mentions-'))
    sm = new SessionManager()
    events = []
    chatCalls = []
    redirectCalls = []
    redirectSteers = false
    catalogBehavior.catalog = null
    catalogBehavior.throwError = false
    catalogBehavior.hang = false
    catalogBehavior.delayMs = 0
    catalogBehavior.calls = 0
    bundledSkillSlugs = []
    bundledSkillLoadCalls = 0
    setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpace(TEST_SPACE_ID)
    setTrustedProductSpaceAccountProvider(async () => TEST_ACCOUNT_ID)
    // POO-293 patch B7 (review P1-A): the sink records a DEEP-COPIED snapshot
    // of each event. Events used to be collected by reference, so any field
    // the server mutated AFTER sendEvent (e.g. the `steered` stamp) leaked
    // into the recorded event and made line-time assertions pass vacuously.
    sm.setEventSink(((_channel: string, _target: unknown, event: Record<string, unknown>) => {
      events.push(JSON.parse(JSON.stringify(event)) as Record<string, unknown>)
    }) as never)
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  afterAll(() => {
    // The runtime ProductSpace fence is intentionally left in place across
    // tests (see request-user-input-faults.test.ts for the reasoning).
  })

  function seedProjectSession(sessionId: string, overrides: { isProcessing?: boolean } = {}) {
    const workspace = {
      id: 'ws_test',
      name: 'Test Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    }
    const managed = createManagedSession(
      { id: sessionId, name: 'skill mentions test' },
      workspace as never,
      {
        productSpaceId: TEST_SPACE_ID,
        accountId: TEST_ACCOUNT_ID,
        projectId: PROJECT_ID,
        messagesLoaded: true,
        isProcessing: overrides.isProcessing ?? false,
      },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    return managed
  }

  /** Stub getOrCreateAgent: the fake agent records chat args and redirect
   *  texts and yields the given events. Returns the fake agent so a test can
   *  also attach it to a managed session (a live steer needs managed.agent). */
  function installAgent(yields: AgentEvent[] = [{ type: 'complete' as const }]) {
    const fakeAgent = {
      allowRequestUserInput: false,
      allowRenderUi: false,
      allowGenerateApp: false,
      allowGoalUpdate: false,
      // POO-365 seam (release test alignment): the real agent records the
      // per-turn invocation source; doubles only need to accept the call.
      setCurrentTurnInvocationSource(_source: unknown) {},
      allowProjectContext: false,
      // POO-486 P1-4: the connector tools' PER-FAMILY per-turn flags (fail closed).
      allowFeishuConnectorTools: false,
      allowDingtalkConnectorTools: false,
      allowWecomConnectorTools: false,
      getModel: () => 'fake-model',
      getSessionId: () => null,
      isProcessing: () => false,
      supportsBranching: true,
      setAllSources: () => {},
      setSourceServers: async () => {},
      getSummarizeCallback: () => undefined,
      dispose: () => {},
      interruptForHandoff: () => {},
      forceAbort: () => {},
      respondToPermission: () => {},
      setSessionTurnGeneration: () => {},
      redirect: (text: string) => {
        redirectCalls.push(text)
        return redirectSteers
      },
      chat: async function* (message: string, attachments: unknown, options: unknown) {
        chatCalls.push({ message, attachments, options: options as Record<string, unknown> | undefined })
        for (const event of yields) yield event
      },
    }
    ;(sm as unknown as { getOrCreateAgent: () => Promise<unknown> }).getOrCreateAgent = async () => fakeAgent
    return fakeAgent
  }

  /** POO-205 C5: a project-bound session's JSONL lives under the project store root. */
  function persistedMessages(sessionId: string): Array<Record<string, unknown>> {
    const path = getSessionFilePath(projectSessionStoreRoot(tmpRoot, PROJECT_ID), sessionId)
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf-8').trim().split('\n').slice(1).map(line => JSON.parse(line))
  }

  function persistedUserMessage(sessionId: string): Record<string, unknown> {
    const found = persistedMessages(sessionId).find(m => m.type === 'user' || m.role === 'user')
    expect(found).toBeDefined()
    return found!
  }

  it('direct send with mentions: snapshot with three states on the user message, invoked_skills at the end of the agent message, satisfiedSkillSlugs passed to chat', async () => {
    installAgent()
    catalogBehavior.catalog = {
      callable: [projectSkillFixture('alpha', 'Alpha')],
      unavailable: [{ slug: 'turned-off', name: 'Turned Off', source: 'project', state: 'disabled' }],
    }
    const managed = seedProjectSession('sm-mention-direct')

    await sm.sendMessage('sm-mention-direct', 'check [skill:alpha] plus [skill:turned-off] and [skill:ghost]')

    // Snapshot on the in-memory user message
    const userMessage = managed.messages.find(m => m.role === 'user')
    expect(userMessage).toBeDefined()
    expect(userMessage!.skillMentions).toEqual([
      { slug: 'alpha', state: 'resolved', source: 'project', name: 'Alpha', skillId: 'id-alpha' },
      { slug: 'turned-off', state: 'disabled', source: 'project', name: 'Turned Off' },
      { slug: 'ghost', state: 'not_found' },
    ])

    // The agent received the invoked_skills block via options (patch A3) —
    // never inside the message text itself.
    expect(chatCalls).toHaveLength(1)
    expect(chatCalls[0]!.message).not.toContain('<invoked_skills>')
    const context = (chatCalls[0]!.options as { invokedSkillsContext?: string } | undefined)?.invokedSkillsContext
    expect(context).toBeDefined()
    expect(context).toContain('<skill slug="alpha" name="Alpha" dir="/proj/alpha">')
    expect(context).toContain('INSTRUCTIONS FOR Alpha')
    expect(context!.trimEnd().endsWith('</system-reminder>')).toBe(true)
    expect(context).toContain('"turned-off" (disabled)')
    expect(context).toContain('"ghost" (not_found)')
    // The disabled / not_found mentions ride along so the agent does not fail
    // the turn for slugs the server already explained inside the context.
    expect(chatCalls[0]!.options).toEqual({
      satisfiedSkillSlugs: ['alpha'],
      unavailableSkillSlugs: ['turned-off', 'ghost'],
      invokedSkillsContext: context,
    })

    // Staged fields were consumed
    expect((managed as unknown as { pendingSkillMentionContext?: string }).pendingSkillMentionContext).toBeUndefined()
    expect((managed as unknown as { pendingSatisfiedSkillSlugs?: string[] }).pendingSatisfiedSkillSlugs).toBeUndefined()
  })

  it('the persisted snapshot survives write + read-back', async () => {
    installAgent()
    catalogBehavior.catalog = {
      callable: [projectSkillFixture('alpha', 'Alpha')],
      unavailable: [{ slug: 'turned-off', name: 'Turned Off', source: 'project', state: 'disabled' }],
    }
    seedProjectSession('sm-mention-persist')

    await sm.sendMessage('sm-mention-persist', 'use [skill:alpha] and [skill:turned-off] and [skill:ghost]')

    // Raw JSONL line carries the snapshot
    const storedUser = persistedUserMessage('sm-mention-persist')
    expect(storedUser.skillMentions).toEqual([
      { slug: 'alpha', state: 'resolved', source: 'project', name: 'Alpha', skillId: 'id-alpha' },
      { slug: 'turned-off', state: 'disabled', source: 'project', name: 'Turned Off' },
      { slug: 'ghost', state: 'not_found' },
    ])

    // And the runtime read path (readSessionMessages + storedToMessage) keeps it
    const reloaded = readSessionMessages(getSessionFilePath(projectSessionStoreRoot(tmpRoot, PROJECT_ID), 'sm-mention-persist')).map(storedToMessage)
    expect(reloaded.find(m => m.role === 'user')?.skillMentions?.map(m => m.slug)).toEqual(['alpha', 'turned-off', 'ghost'])
  })

  it('a message without mentions never loads the catalog and passes no chat options', async () => {
    installAgent()
    seedProjectSession('sm-mention-plain')

    await sm.sendMessage('sm-mention-plain', 'plain hello, no mentions here')

    expect(catalogBehavior.calls).toBe(0)
    // No mention syntax in the message: the bundled catalog (a disk re-read
    // on every call) must not be consulted either.
    expect(bundledSkillLoadCalls).toBe(0)
    expect(chatCalls).toHaveLength(1)
    expect(chatCalls[0]!.message).not.toContain('<invoked_skills>')
    expect(chatCalls[0]!.options).toBeUndefined()
    const userMessage = persistedUserMessage('sm-mention-plain')
    expect(userMessage.skillMentions).toBeUndefined()
  })

  it('only unavailable mentions: the reminder reaches the model and chat gets unavailableSkillSlugs without the satisfied key', async () => {
    installAgent()
    catalogBehavior.catalog = {
      callable: [],
      unavailable: [{ slug: 'turned-off', name: 'Turned Off', source: 'project', state: 'disabled' }],
    }
    const managed = seedProjectSession('sm-mention-unavailable')

    await sm.sendMessage('sm-mention-unavailable', 'check [skill:turned-off] and [skill:ghost]')

    const userMessage = managed.messages.find(m => m.role === 'user')
    expect(userMessage!.skillMentions).toEqual([
      { slug: 'turned-off', state: 'disabled', source: 'project', name: 'Turned Off' },
      { slug: 'ghost', state: 'not_found' },
    ])
    expect(chatCalls).toHaveLength(1)
    // The turn RUNS ON (Plan D2): the model receives the reminder in the
    // context part…
    const context = (chatCalls[0]!.options as { invokedSkillsContext?: string } | undefined)?.invokedSkillsContext
    expect(context!.trimEnd().endsWith('</system-reminder>')).toBe(true)
    expect(context).toContain('"turned-off" (disabled)')
    expect(context).toContain('"ghost" (not_found)')
    expect(context).not.toContain('<invoked_skills>')
    expect(chatCalls[0]!.message).not.toContain('<system-reminder>')
    // …and the agent is told these slugs are the server's business, in
    // mention order and without the satisfiedSkillSlugs key.
    expect(chatCalls[0]!.options).toEqual({ unavailableSkillSlugs: ['turned-off', 'ghost'], invokedSkillsContext: context })
    expect((managed as unknown as { pendingUnavailableSkillSlugs?: string[] }).pendingUnavailableSkillSlugs).toBeUndefined()
  })

  it('a resolvable mention alongside an unavailable one passes both lists to chat', async () => {
    installAgent()
    catalogBehavior.catalog = {
      callable: [projectSkillFixture('alpha', 'Alpha')],
      unavailable: [{ slug: 'turned-off', name: 'Turned Off', source: 'project', state: 'disabled' }],
    }
    seedProjectSession('sm-mention-mixed')

    await sm.sendMessage('sm-mention-mixed', 'check [skill:alpha] and [skill:turned-off]')

    expect(chatCalls).toHaveLength(1)
    expect((chatCalls[0]!.options as { invokedSkillsContext?: string }).invokedSkillsContext).toContain('<invoked_skills>')
    expect((chatCalls[0]!.options as { invokedSkillsContext?: string }).invokedSkillsContext).toContain('"turned-off" (disabled)')
    expect(chatCalls[0]!.message).not.toContain('<invoked_skills>')
    expect(chatCalls[0]!.options).toEqual({
      satisfiedSkillSlugs: ['alpha'],
      unavailableSkillSlugs: ['turned-off'],
      invokedSkillsContext: (chatCalls[0]!.options as { invokedSkillsContext?: string }).invokedSkillsContext,
    })
  })

  it('catalog failure: the message is still sent and the snapshot is empty', async () => {
    installAgent()
    catalogBehavior.throwError = true
    const managed = seedProjectSession('sm-mention-error')

    await sm.sendMessage('sm-mention-error', 'check [skill:alpha] please')

    expect(chatCalls).toHaveLength(1)
    expect(chatCalls[0]!.message).not.toContain('<invoked_skills>')
    expect(chatCalls[0]!.options).toBeUndefined()
    const userMessage = managed.messages.find(m => m.role === 'user')
    expect(userMessage!.skillMentions).toBeUndefined()
    expect(managed.messages.some(m => m.role === 'assistant' || (m.role === 'user' && m.isError))).toBe(false)
  })

  it('catalog timeout: the message is still sent without a snapshot (3s budget)', async () => {
    installAgent()
    catalogBehavior.hang = true
    const managed = seedProjectSession('sm-mention-timeout')

    await sm.sendMessage('sm-mention-timeout', 'check [skill:alpha] please')

    expect(chatCalls).toHaveLength(1)
    expect(chatCalls[0]!.options).toBeUndefined()
    const userMessage = managed.messages.find(m => m.role === 'user')
    expect(userMessage!.skillMentions).toBeUndefined()
  }, 20_000)

  it('project skill list unavailable: no snapshot, no chat options — a real project skill is never judged not_found (patch A3)', async () => {
    installAgent()
    // The catalog LOAD succeeded but its project list RPC failed: the catalog
    // holds only space skills. A real project skill named here must not be
    // classified not_found and snapshotted onto the message forever.
    catalogBehavior.catalog = {
      callable: [],
      unavailable: [],
      projectListUnavailable: true,
    }
    const managed = seedProjectSession('sm-mention-list-down')

    await sm.sendMessage('sm-mention-list-down', 'check [skill:alpha] please')

    expect(chatCalls).toHaveLength(1)
    expect(chatCalls[0]!.options).toBeUndefined()
    expect(chatCalls[0]!.message).not.toContain('<invoked_skills>')
    expect(chatCalls[0]!.message).not.toContain('not available')
    const userMessage = managed.messages.find(m => m.role === 'user')
    expect(userMessage!.skillMentions).toBeUndefined()
  })

  it('queued (mid-stream) message: snapshot only — no staged context, no injection on the following send', async () => {
    seedProjectSession('sm-mention-queued', { isProcessing: true })
    catalogBehavior.catalog = {
      callable: [projectSkillFixture('alpha', 'Alpha')],
      unavailable: [],
    }
    installAgent()

    // Mid-stream send: agent is null so redirect fails and the message queues.
    await sm.sendMessage('sm-mention-queued', 'queued [skill:alpha] message')
    const managed = (sm as unknown as { sessions: Map<string, unknown> }).sessions.get('sm-mention-queued') as never as {
      messageQueue: unknown[]
      pendingSkillMentionContext?: string
      pendingSatisfiedSkillSlugs?: string[]
    }
    expect(managed.messageQueue.length).toBe(1)
    expect(managed.pendingSkillMentionContext).toBeUndefined()
    expect(managed.pendingSatisfiedSkillSlugs).toBeUndefined()

    // The queued user message itself carries the snapshot (persisted).
    // Patch B6: and NO `steered` stamp — only steered admissions get one, so
    // the queued drain signal stays falsy on the persisted row.
    expect(persistedUserMessage('sm-mention-queued').steered).toBeFalsy()
    expect(persistedUserMessage('sm-mention-queued').skillMentions).toEqual([
      { slug: 'alpha', state: 'resolved', source: 'project', name: 'Alpha', skillId: 'id-alpha' },
    ])

    // A later ordinary send injects nothing (nothing was staged).
    ;(managed as unknown as { isProcessing: boolean }).isProcessing = false
    await sm.sendMessage('sm-mention-queued', 'follow-up without mentions')
    expect(chatCalls).toHaveLength(1)
    expect(chatCalls[0]!.message).not.toContain('<invoked_skills>')
    // POO-570 review P1-7: options may now legitimately carry rawUserText
    // (hidden frames rode this send — the interruption reminder); the pin
    // here is NO SKILL STAGING, so the skill keys are what's asserted.
    expect(chatCalls[0]!.options?.satisfiedSkillSlugs).toBeUndefined()
    expect(chatCalls[0]!.options?.unavailableSkillSlugs).toBeUndefined()
    expect(chatCalls[0]!.options?.invokedSkillsContext).toBeUndefined()
    // The follow-up turn's completion drained the FIFO: the queued message
    // replays asynchronously through sendMessage(existingMessageId), and
    // since patch A3 that replay DOES assemble from the snapshot (covered by
    // the dedicated replay tests below). Let it finish here and reset the
    // recorder so nothing leaks into the next test's chatCalls.
    for (let i = 0; i < 500 && chatCalls.length < 2; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(chatCalls.length).toBeGreaterThanOrEqual(2)
    chatCalls.length = 0
  })

  it('queued message REPLAY re-assembles the context and slug lists from the persisted snapshot (patch A3)', async () => {
    seedProjectSession('sm-mention-replay', { isProcessing: true })
    catalogBehavior.catalog = { callable: [projectSkillFixture('alpha', 'Alpha')], unavailable: [] }
    installAgent()

    // Mid-stream: agent is null so redirect fails and the message queues,
    // snapshot-only.
    await sm.sendMessage('sm-mention-replay', 'queued [skill:alpha] message')
    const managed = (sm as unknown as { sessions: Map<string, unknown> }).sessions.get('sm-mention-replay') as never as {
      messageQueue: Array<{ messageId?: string }>
      isProcessing: boolean
    }
    expect(managed.messageQueue.length).toBe(1)
    expect(chatCalls).toHaveLength(0)
    expect(persistedUserMessage('sm-mention-replay').skillMentions).toEqual([
      { slug: 'alpha', state: 'resolved', source: 'project', name: 'Alpha', skillId: 'id-alpha' },
    ])

    // Drain the queue through the REAL FIFO replay path
    // (processNextQueuedMessage → sendMessage(existingMessageId)).
    ;(managed as unknown as { isProcessing: boolean }).isProcessing = false
    ;(sm as unknown as { processNextQueuedMessage: (sessionId: string) => void }).processNextQueuedMessage('sm-mention-replay')
    for (let i = 0; i < 500 && chatCalls.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(chatCalls).toHaveLength(1)
    // The model input keeps the raw message; the context rides the options…
    expect(chatCalls[0]!.message).not.toContain('<invoked_skills>')
    const options = chatCalls[0]!.options as { satisfiedSkillSlugs?: string[]; unavailableSkillSlugs?: string[]; invokedSkillsContext?: string }
    expect(options.satisfiedSkillSlugs).toEqual(['alpha'])
    expect(options.invokedSkillsContext).toContain('<skill slug="alpha" name="Alpha"')
    expect(options.invokedSkillsContext).toContain('INSTRUCTIONS FOR Alpha')
    // …and the persisted snapshot was NOT rewritten by the replay.
    expect(persistedUserMessage('sm-mention-replay').skillMentions).toEqual([
      { slug: 'alpha', state: 'resolved', source: 'project', name: 'Alpha', skillId: 'id-alpha' },
    ])
  }, 20_000)

  it('replay of a message naming only unavailable skills carries unavailableSkillSlugs instead of failing (patch A3)', async () => {
    seedProjectSession('sm-mention-replay-off', { isProcessing: true })
    catalogBehavior.catalog = {
      callable: [],
      unavailable: [{ slug: 'turned-off', name: 'Turned Off', source: 'project', state: 'disabled' }],
    }
    installAgent()

    await sm.sendMessage('sm-mention-replay-off', 'queued [skill:turned-off] and [skill:ghost] message')
    const managed = (sm as unknown as { sessions: Map<string, unknown> }).sessions.get('sm-mention-replay-off') as never as {
      messageQueue: unknown[]
      isProcessing: boolean
    }
    expect(managed.messageQueue.length).toBe(1)

    ;(managed as unknown as { isProcessing: boolean }).isProcessing = false
    ;(sm as unknown as { processNextQueuedMessage: (sessionId: string) => void }).processNextQueuedMessage('sm-mention-replay-off')
    for (let i = 0; i < 500 && chatCalls.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(chatCalls).toHaveLength(1)
    const options = chatCalls[0]!.options as { satisfiedSkillSlugs?: string[]; unavailableSkillSlugs?: string[]; invokedSkillsContext?: string }
    // Same classification as a direct send: the turn runs on (Plan D2) with
    // the unavailable slugs and the reminder, no satisfied key.
    expect(options.unavailableSkillSlugs).toEqual(['turned-off', 'ghost'])
    expect(options.satisfiedSkillSlugs).toBeUndefined()
    expect(options.invokedSkillsContext).toContain('"turned-off" (disabled)')
    expect(options.invokedSkillsContext).toContain('"ghost" (not_found)')
    // The unavailable-mention explanation rides the context part only — the
    // message text (which also carries the pre-existing interruption
    // reminder of a queued-while-processing message) never explains them.
    expect(chatCalls[0]!.message).not.toContain('"turned-off" (disabled)')
  }, 20_000)

  it('one catalog load per mention message: the resolution stages a handoff for the turn load (patch A3)', async () => {
    installAgent()
    catalogBehavior.catalog = { callable: [projectSkillFixture('alpha', 'Alpha')], unavailable: [] }
    const managed = seedProjectSession('sm-mention-handoff')

    await sm.sendMessage('sm-mention-handoff', 'check [skill:alpha] please')

    // The catalog load ran exactly ONCE — the resolution's load. Fixture
    // note: the fake agent never invokes canonicalSkills.load (that callback
    // lives in the real backend config, which this fixture never builds), so
    // the consume step is asserted at unit level below instead of
    // end-to-end.
    expect(catalogBehavior.calls).toBe(1)
    expect((chatCalls[0]!.options as { satisfiedSkillSlugs?: string[] }).satisfiedSkillSlugs).toEqual(['alpha'])
    // Attach: nothing consumed the handoff in this fixture, so it is still
    // staged after the send…
    const handoff = (managed as unknown as { pendingSkillCatalogHandoff?: Promise<unknown> }).pendingSkillCatalogHandoff
    expect(handoff).toBeInstanceOf(Promise)
    // …and a later direct send (a turn start) clears it on entry.
    await sm.sendMessage('sm-mention-handoff', 'follow-up without mentions')
    expect((managed as unknown as { pendingSkillCatalogHandoff?: Promise<unknown> }).pendingSkillCatalogHandoff).toBeUndefined()
    expect(catalogBehavior.calls).toBe(1)
  })

  it('handoff consume/fallback: consume-once, graceful rejection, plain fallback (patch A3)', async () => {
    const callable = [projectSkillFixture('alpha', 'Alpha')]
    const catalog = { callable, unavailable: [] as never[], projectListUnavailable: false as const }
    let fallbackCalls = 0
    const fallback = async () => {
      fallbackCalls += 1
      return callable
    }

    // Consume: the handoff wins, the fallback never runs, the slot clears.
    const holder: { pendingSkillCatalogHandoff?: Promise<typeof catalog> } = {
      pendingSkillCatalogHandoff: Promise.resolve(catalog),
    }
    expect(await loadTurnSkillsConsumingHandoff(holder, fallback)).toEqual(callable)
    expect(fallbackCalls).toBe(0)
    expect(holder.pendingSkillCatalogHandoff).toBeUndefined()

    // Rejected handoff: cleared BEFORE awaiting (a later turn can never pick
    // it up), the regular loader takes over.
    const rejected: { pendingSkillCatalogHandoff?: Promise<typeof catalog> } = {
      pendingSkillCatalogHandoff: Promise.reject(new Error('scope changed')),
    }
    expect(await loadTurnSkillsConsumingHandoff(rejected, fallback)).toEqual(callable)
    expect(fallbackCalls).toBe(1)
    expect(rejected.pendingSkillCatalogHandoff).toBeUndefined()

    // No handoff at all: straight to the regular loader.
    expect(await loadTurnSkillsConsumingHandoff({}, fallback)).toEqual(callable)
    expect(fallbackCalls).toBe(2)
  })

  it('steered message: the redirect text already carries the context, the stored content stays original (patch A3)', async () => {
    catalogBehavior.catalog = { callable: [projectSkillFixture('alpha', 'Alpha')], unavailable: [] }
    redirectSteers = true
    const fakeAgent = installAgent()
    const managed = seedProjectSession('sm-mention-steer', { isProcessing: true }) as never as { agent?: unknown; messageQueue: unknown[] }
    // A steer needs a live agent on the session (a redirect-less agent queues).
    managed.agent = fakeAgent

    await sm.sendMessage('sm-mention-steer', 'steered [skill:alpha] message')

    // The live turn got message + inlined bodies in ONE redirect text.
    expect(redirectCalls).toHaveLength(1)
    expect(redirectCalls[0]!.startsWith('steered [skill:alpha] message')).toBe(true)
    expect(redirectCalls[0]!.trimEnd().endsWith('</invoked_skills>')).toBe(true)
    expect(redirectCalls[0]).toContain('<skill slug="alpha" name="Alpha"')
    // The steer never started a new turn…
    expect(chatCalls).toHaveLength(0)
    expect(managed.messageQueue.length).toBe(0)
    // …and the stored user message keeps the ORIGINAL content, with the
    // persisted snapshot attached (nothing staged on the session). Patch B6:
    // admission also stamps the persisted `steered` drain signal on it.
    // Patch B7 (review P1-A): the stamp is applied BEFORE the user_message
    // event, so the LINE-TIME snapshot (deep-copied by the sink) already
    // carries it — the live renderer can drain the steered head without
    // waiting for a reload. The queued-drain signal stays OFF at event time:
    // the `isQueued` flip still happens after sendEvent, so the snapshot has
    // no isQueued key. Patch B9 correction: the drain reads `steered`, not
    // `isQueued` — the assertion below only proves the snapshot was taken
    // before the assignment.
    const steerAdmission = events.find(e => e.type === 'user_message') as
      | { message: { steered?: boolean; isQueued?: boolean; content: string } }
      | undefined
    expect(steerAdmission).toBeDefined()
    expect(steerAdmission!.message.content).toBe('steered [skill:alpha] message')
    expect(steerAdmission!.message.steered).toBe(true)
    expect(Object.hasOwn(steerAdmission!.message, 'isQueued')).toBe(false)
    const reloaded = readSessionMessages(getSessionFilePath(projectSessionStoreRoot(tmpRoot, PROJECT_ID), 'sm-mention-steer')).map(storedToMessage)
    const storedUser = reloaded.find(m => m.role === 'user')
    expect(storedUser!.content).not.toContain('<invoked_skills>')
    expect(storedUser!.content).toBe('steered [skill:alpha] message')
    expect(storedUser!.steered).toBe(true)
    expect(storedUser!.skillMentions).toEqual([
      { slug: 'alpha', state: 'resolved', source: 'project', name: 'Alpha', skillId: 'id-alpha' },
    ])
    // Steer/queue admission never stages a catalog handoff: no turn starts
    // from here (patch A3).
    expect((managed as unknown as { pendingSkillCatalogHandoff?: Promise<unknown> }).pendingSkillCatalogHandoff).toBeUndefined()
  })

  it('project list unavailable: neither replay nor steer assembles anything (patch A3)', async () => {
    catalogBehavior.catalog = { callable: [], unavailable: [], projectListUnavailable: true }

    // Steer variant: bare redirect text, no snapshot, no options.
    redirectSteers = true
    const fakeAgent = installAgent()
    const steerManaged = seedProjectSession('sm-mention-off-steer', { isProcessing: true }) as never as { agent?: unknown; messageQueue: unknown[] }
    steerManaged.agent = fakeAgent
    await sm.sendMessage('sm-mention-off-steer', 'steered [skill:alpha] message while the list is down')
    expect(redirectCalls).toEqual(['steered [skill:alpha] message while the list is down'])
    expect(persistedUserMessage('sm-mention-off-steer').skillMentions).toBeUndefined()

    // Replay variant: no snapshot at admission → the replay assembles nothing.
    seedProjectSession('sm-mention-off-replay', { isProcessing: true })
    await sm.sendMessage('sm-mention-off-replay', 'queued [skill:alpha] message while the list is down')
    const managed = (sm as unknown as { sessions: Map<string, unknown> }).sessions.get('sm-mention-off-replay') as never as {
      messageQueue: unknown[]
      isProcessing: boolean
    }
    expect(managed.messageQueue.length).toBe(1)
    expect(persistedUserMessage('sm-mention-off-replay').skillMentions).toBeUndefined()
    ;(managed as unknown as { isProcessing: boolean }).isProcessing = false
    ;(sm as unknown as { processNextQueuedMessage: (sessionId: string) => void }).processNextQueuedMessage('sm-mention-off-replay')
    for (let i = 0; i < 500 && chatCalls.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(chatCalls).toHaveLength(1)
    // POO-570 review P1-7: rawUserText may ride (frames on the replay);
    // the pin is NO SKILL STAGING — assert the skill keys.
    expect(chatCalls[0]!.options?.satisfiedSkillSlugs).toBeUndefined()
    expect(chatCalls[0]!.options?.unavailableSkillSlugs).toBeUndefined()
    expect(chatCalls[0]!.options?.invokedSkillsContext).toBeUndefined()
    expect(chatCalls[0]!.message).not.toContain('<invoked_skills>')
  }, 20_000)

  it('tool_start: reads inside a turn skill directory are tagged; other paths and sub-agent events are not', async () => {
    installAgent([
      { type: 'tool_start', toolName: 'Read', toolUseId: 't-hit', input: { file_path: '/proj/alpha/SKILL.md' } },
      { type: 'tool_start', toolName: 'Read', toolUseId: 't-miss', input: { file_path: '/other/file.md' } },
      { type: 'tool_start', toolName: 'Read', toolUseId: 't-sub', input: { file_path: '/proj/alpha/SKILL.md' }, parentToolUseId: 'parent-1' },
      { type: 'tool_start', toolName: 'Bash', toolUseId: 't-bash-ls', input: { command: 'ls /proj/alpha' } },
      { type: 'tool_start', toolName: 'Bash', toolUseId: 't-bash-cat', input: { command: 'cat /proj/alpha/SKILL.md' } },
      { type: 'complete' as const },
    ])
    const managed = seedProjectSession('sm-mention-tools') as unknown as {
      messages: Array<{ toolUseId?: string; toolDisplayMeta?: { category?: string; skill?: { slug: string; name: string; source: string; skillId?: string } } }>
    }
    ;(managed as unknown as { turnSkillIndex?: unknown }).turnSkillIndex = [
      { slug: 'alpha', name: 'Alpha', source: 'project', dir: '/proj/alpha', skillId: 'id-alpha' },
    ]

    await sm.sendMessage('sm-mention-tools', 'plain turn, tools do the reading')

    const metaFor = (toolUseId: string) => managed.messages.find(m => m.toolUseId === toolUseId)?.toolDisplayMeta
    // Patch A3 (review P3): the read marker only ADDS `skill` — the native
    // displayName/category from resolveToolDisplayMeta stay intact, so the
    // renderer's "native tool uses the model-provided display name" branch
    // still hits for reads inside skill directories.
    expect(metaFor('t-hit')).toMatchObject({ displayName: 'Read', category: 'native', skill: { slug: 'alpha', name: 'Alpha', source: 'project', skillId: 'id-alpha' } })
    expect(metaFor('t-miss')?.skill).toBeUndefined()
    expect(metaFor('t-sub')?.skill).toBeUndefined()
    expect(metaFor('t-bash-ls')?.skill).toBeUndefined()
    expect(metaFor('t-bash-cat')).toMatchObject({ category: 'native', skill: { slug: 'alpha' } })

    // The emitted tool_start events carry the same metadata as the persisted messages.
    const emitted = (toolUseId: string) =>
      events.find(e => e.type === 'tool_start' && e.toolUseId === toolUseId)?.toolDisplayMeta as
        | { category?: string; skill?: { slug: string } }
        | undefined
    expect(emitted('t-hit')?.skill?.slug).toBe('alpha')
    expect(emitted('t-bash-ls')?.skill).toBeUndefined()
  })

  it('SDK dual tool_start (empty input first): the empty event is not tagged and does not throw, the complete event is (patch A3)', async () => {
    installAgent([
      { type: 'tool_start', toolName: 'Read', toolUseId: 't-dual', input: {} },
      { type: 'tool_start', toolName: 'Read', toolUseId: 't-dual', input: { file_path: '/proj/alpha/SKILL.md' } },
      { type: 'complete' as const },
    ])
    const managed = seedProjectSession('sm-mention-tools-dual') as unknown as {
      messages: Array<{ toolUseId?: string; toolDisplayMeta?: { displayName?: string; category?: string; skill?: { slug: string } } }>
    }
    ;(managed as unknown as { turnSkillIndex?: unknown }).turnSkillIndex = [
      { slug: 'alpha', name: 'Alpha', source: 'project', dir: '/proj/alpha', skillId: 'id-alpha' },
    ]

    await sm.sendMessage('sm-mention-tools-dual', 'plain turn, tools do the reading')

    const events1 = events.filter(e => e.type === 'tool_start' && e.toolUseId === 't-dual')
    expect(events1).toHaveLength(2)
    // First (empty-input) event: no skill tag was possible, no error thrown —
    // the persisted message gains no meta at that point.
    const stored = managed.messages.find(m => m.toolUseId === 't-dual')
    expect(stored).toBeDefined()
    // Second (complete-input) event tags the SAME message: skill added, the
    // resolved displayName/category preserved untouched.
    expect(stored!.toolDisplayMeta).toMatchObject({ displayName: 'Read', category: 'native', skill: { slug: 'alpha', name: 'Alpha', source: 'project' } })
    // The last emitted event carries the same combined meta.
    const lastEmitted = events1[1]!.toolDisplayMeta as { displayName?: string; category?: string; skill?: { slug: string } } | undefined
    expect(lastEmitted?.skill?.slug).toBe('alpha')
    expect(lastEmitted?.category).toBe('native')
    expect(lastEmitted?.displayName).toBe('Read')
  })

  it('staged residue from an earlier failed send never reaches a later turn (entry clears the three staged fields)', async () => {
    installAgent()
    const managed = seedProjectSession('sm-mention-residue') as unknown as {
      pendingSkillMentionContext?: string
      pendingSatisfiedSkillSlugs?: string[]
      pendingUnavailableSkillSlugs?: string[]
    }
    // Simulate a previous direct send that staged its blocks and died before
    // the injection/consumption point (prep failure, deleted-before-chat…).
    managed.pendingSkillMentionContext = '<invoked_skills>\nstale alpha body\n</invoked_skills>'
    managed.pendingSatisfiedSkillSlugs = ['alpha']
    managed.pendingUnavailableSkillSlugs = ['ghost']

    await sm.sendMessage('sm-mention-residue', 'plain message, no mentions')

    expect(chatCalls).toHaveLength(1)
    expect(chatCalls[0]!.options).toBeUndefined()
    expect(chatCalls[0]!.message).not.toContain('stale alpha body')

    // A later named send stages and passes only its own content.
    catalogBehavior.catalog = { callable: [projectSkillFixture('beta', 'Beta')], unavailable: [] }
    await sm.sendMessage('sm-mention-residue', 'check [skill:beta] now')
    expect(chatCalls).toHaveLength(2)
    const secondContext = (chatCalls[1]!.options as { invokedSkillsContext?: string }).invokedSkillsContext
    expect(secondContext).toContain('<skill slug="beta" name="Beta"')
    expect(secondContext).not.toContain('stale alpha body')
    expect(chatCalls[1]!.message).not.toContain('<invoked_skills>')
    expect(chatCalls[1]!.options).toEqual({ satisfiedSkillSlugs: ['beta'], invokedSkillsContext: secondContext })
  })

  it('a message naming only app-bundled skills still resolves agent-side: one catalog load, no snapshot, no chat options (patch A4 P3)', async () => {
    installAgent()
    bundledSkillSlugs = ['polo-upload-app']
    // The catalog does NOT expose the bundled slug, so the per-slug filter
    // (the single exclusion point since patch A4) judges nothing.
    catalogBehavior.catalog = { callable: [], unavailable: [] }
    const managed = seedProjectSession('sm-mention-bundled-only')

    await sm.sendMessage('sm-mention-bundled-only', 'use [skill:polo-upload-app] please')

    // Patch A4 (adjudicated): the parse no longer early-returns on
    // bundled-only mentions, so ONE catalog load is paid — and the verdict is
    // still "nothing to judge here": no snapshot, no chat options, the
    // bundled slug stays resolvable agent-side.
    expect(catalogBehavior.calls).toBe(1)
    // Patch A5: the load succeeded, so the handoff is staged for the turn's
    // canonicalSkills.load even though judgment filtered down to nothing —
    // the turn reuses this load instead of paying a second full one.
    expect((managed as unknown as { pendingSkillCatalogHandoff?: Promise<unknown> }).pendingSkillCatalogHandoff).toBeInstanceOf(Promise)
    expect(bundledSkillLoadCalls).toBeGreaterThan(0)
    expect(chatCalls).toHaveLength(1)
    expect(chatCalls[0]!.options).toBeUndefined()
    expect(chatCalls[0]!.message).not.toContain('<system-reminder>')
    const userMessage = persistedUserMessage('sm-mention-bundled-only')
    expect(userMessage.skillMentions).toBeUndefined()
  })

  it('single mention of a project skill sharing a bundled slug is judged like any mixed mention (patch A4 P3)', async () => {
    installAgent()
    bundledSkillSlugs = ['polo-upload-app']
    catalogBehavior.catalog = { callable: [projectSkillFixture('polo-upload-app', 'Upload App')], unavailable: [] }
    seedProjectSession('sm-mention-same-slug-single')

    await sm.sendMessage('sm-mention-same-slug-single', 'use [skill:polo-upload-app] please')

    // The old "only bundled slugs named → skip" early return made this single
    // same-slug mention behave differently from a mixed mention. Uniform
    // judgment now: resolved, body inlined, satisfied list passed.
    expect(catalogBehavior.calls).toBe(1)
    const userMessage = persistedUserMessage('sm-mention-same-slug-single')
    expect(userMessage.skillMentions).toEqual([
      { slug: 'polo-upload-app', state: 'resolved', source: 'project', name: 'Upload App', skillId: 'id-polo-upload-app' },
    ])
    const context = (chatCalls[0]!.options as { invokedSkillsContext?: string }).invokedSkillsContext
    expect(context).toContain('<skill slug="polo-upload-app" name="Upload App"')
    expect(chatCalls[0]!.options).toEqual({ satisfiedSkillSlugs: ['polo-upload-app'], invokedSkillsContext: context })
    expect(chatCalls[0]!.message).not.toContain('<invoked_skills>')
  })

  it('bundled + project mentions: only the project skill is classified, snapshotted and passed', async () => {
    installAgent()
    bundledSkillSlugs = ['polo-upload-app', 'task-chain-pubsub']
    catalogBehavior.catalog = { callable: [projectSkillFixture('alpha', 'Alpha')], unavailable: [] }
    seedProjectSession('sm-mention-bundled-mixed')

    await sm.sendMessage('sm-mention-bundled-mixed', 'use [skill:polo-upload-app] and [skill:alpha]')

    expect(catalogBehavior.calls).toBe(1)
    const userMessage = persistedUserMessage('sm-mention-bundled-mixed')
    expect(userMessage.skillMentions).toEqual([
      { slug: 'alpha', state: 'resolved', source: 'project', name: 'Alpha', skillId: 'id-alpha' },
    ])
    const context = (chatCalls[0]!.options as { invokedSkillsContext?: string }).invokedSkillsContext
    expect(chatCalls[0]!.options).toEqual({ satisfiedSkillSlugs: ['alpha'], invokedSkillsContext: context })
    expect(context).toContain('<skill slug="alpha" name="Alpha"')
    expect(context).not.toContain('"polo-upload-app"')
    expect(chatCalls[0]!.message).not.toContain('<invoked_skills>')
  })

  it('a bundled slug the project catalog ALSO exposes is judged server-side, not excluded (patch A3 small item)', async () => {
    installAgent()
    bundledSkillSlugs = ['polo-upload-app']
    catalogBehavior.catalog = {
      callable: [projectSkillFixture('polo-upload-app', 'Upload App'), projectSkillFixture('alpha', 'Alpha')],
      unavailable: [],
    }
    seedProjectSession('sm-mention-bundled-shadowed')

    await sm.sendMessage('sm-mention-bundled-shadowed', 'use [skill:polo-upload-app] and [skill:alpha]')

    expect(catalogBehavior.calls).toBe(1)
    const userMessage = persistedUserMessage('sm-mention-bundled-shadowed')
    // The same-slug mention is judged against the PROJECT skill…
    expect(userMessage.skillMentions).toEqual([
      { slug: 'polo-upload-app', state: 'resolved', source: 'project', name: 'Upload App', skillId: 'id-polo-upload-app' },
      { slug: 'alpha', state: 'resolved', source: 'project', name: 'Alpha', skillId: 'id-alpha' },
    ])
    // …and its body is inlined like any other resolved skill.
    const context = (chatCalls[0]!.options as { invokedSkillsContext?: string }).invokedSkillsContext
    expect(context).toContain('<skill slug="polo-upload-app" name="Upload App"')
    expect(chatCalls[0]!.options).toEqual({ satisfiedSkillSlugs: ['polo-upload-app', 'alpha'], invokedSkillsContext: context })
  })

  // ---- patch A4 (review P1): the resolution window vs. turn end ----
  // Harness for the P1 window: turn 1 runs until the test releases `gate`;
  // the catalog load takes `delayMs`. A mention send admitted mid-stream
  // awaits the catalog INSIDE the question-state lock, so turn 1's
  // onProcessingStopped can run in that window while the message is not yet
  // pushed — the exact bug shape.
  function installGatedTurnAgent(): { gate: Promise<void>; releaseTurn: () => void; fakeAgent: unknown } {
    let releaseTurn: () => void = () => {}
    const gate = new Promise<void>(resolve => { releaseTurn = resolve })
    const fakeAgent = installAgent()
    ;(fakeAgent as unknown as { chat: unknown }).chat = async function* (message: string, attachments: unknown, options: unknown) {
      chatCalls.push({ message, attachments, options: options as Record<string, unknown> | undefined })
      if (chatCalls.length === 1) await gate
      for (const event of [{ type: 'complete' as const }]) yield event
    }
    return { gate, releaseTurn, fakeAgent }
  }

  async function waitUntil(predicate: () => boolean, limit = 500): Promise<void> {
    for (let i = 0; i < limit && !predicate(); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  it('turn ends inside the resolution window: the queued message is still replayed with its bodies (steer mode, patch A4 P1)', async () => {
    catalogBehavior.catalog = { callable: [projectSkillFixture('alpha', 'Alpha')], unavailable: [] }
    catalogBehavior.delayMs = 300
    const { gate, releaseTurn, fakeAgent } = installGatedTurnAgent()
    const managed = seedProjectSession('sm-mention-window-steer', { isProcessing: false }) as never as {
      agent?: unknown
      isProcessing: boolean
      messageQueue: Array<{ messageId?: string }>
    }
    managed.agent = fakeAgent

    const first = sm.sendMessage('sm-mention-window-steer', 'first message, no mentions')
    await waitUntil(() => chatCalls.length === 1)
    expect(chatCalls).toHaveLength(1)
    expect(managed.isProcessing).toBe(true)

    // Mid-stream mention send: admission resolves the catalog for 300ms…
    const second = sm.sendMessage('sm-mention-window-steer', 'check [skill:alpha] while running')
    // …and 40ms into that window turn 1 ends: onProcessingStopped finds the
    // queue EMPTY (the mention send has not pushed yet) and completes the
    // session — the bug's losing race.
    await new Promise(resolve => setTimeout(resolve, 40))
    releaseTurn()
    await Promise.all([first, second])

    // Patch A5: the redirect is NOT attempted — the turn already ended
    // inside the resolution window, and steering a dead turn (Pi
    // forceAbort(Redirect) / Claude lastAbortReason=Redirect) is exactly what
    // the post-await isProcessing re-check prevents. The message queues
    // instead.
    expect(redirectCalls).toHaveLength(0)
    // The A4 fallback must drain the queue: the replay runs as its own turn…
    await waitUntil(() => chatCalls.length === 2)
    expect(chatCalls).toHaveLength(2)
    expect(chatCalls[1]!.message).toBe('check [skill:alpha] while running')
    const options = chatCalls[1]!.options as { satisfiedSkillSlugs?: string[]; invokedSkillsContext?: string }
    expect(options.satisfiedSkillSlugs).toEqual(['alpha'])
    expect(options.invokedSkillsContext).toContain('<skill slug="alpha" name="Alpha"')
    expect(options.invokedSkillsContext).toContain('INSTRUCTIONS FOR Alpha')
    // …and nothing is stuck in the queue.
    expect(managed.messageQueue).toHaveLength(0)
  }, 20_000)

  it('turn ends inside the resolution window: forceQueue replays too (queue mode, patch A4 P1)', async () => {
    catalogBehavior.catalog = { callable: [projectSkillFixture('alpha', 'Alpha')], unavailable: [] }
    catalogBehavior.delayMs = 300
    const { gate, releaseTurn, fakeAgent } = installGatedTurnAgent()
    const managed = seedProjectSession('sm-mention-window-queue', { isProcessing: false }) as never as {
      agent?: unknown
      isProcessing: boolean
      messageQueue: Array<{ messageId?: string }>
    }
    managed.agent = fakeAgent

    const first = sm.sendMessage('sm-mention-window-queue', 'first message, no mentions')
    await waitUntil(() => chatCalls.length === 1)
    expect(managed.isProcessing).toBe(true)

    // Queue mode: no redirect is attempted at all; the message waits for the
    // FIFO replay — with the same losing race against turn 1's completion.
    const second = sm.sendMessage(
      'sm-mention-window-queue',
      'check [skill:alpha] while running',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { forceQueue: true },
    )
    await new Promise(resolve => setTimeout(resolve, 40))
    releaseTurn()
    await Promise.all([first, second])

    expect(redirectCalls).toHaveLength(0)
    await waitUntil(() => chatCalls.length === 2)
    expect(chatCalls).toHaveLength(2)
    expect(chatCalls[1]!.message).toBe('check [skill:alpha] while running')
    const options = chatCalls[1]!.options as { satisfiedSkillSlugs?: string[]; invokedSkillsContext?: string }
    expect(options.satisfiedSkillSlugs).toEqual(['alpha'])
    expect(options.invokedSkillsContext).toContain('<skill slug="alpha" name="Alpha"')
    expect(managed.messageQueue).toHaveLength(0)
  }, 20_000)

  it('a pending plan review blocks the post-resolution queue kick until the handoff resolves (patch A5 P3)', async () => {
    catalogBehavior.catalog = { callable: [projectSkillFixture('alpha', 'Alpha')], unavailable: [] }
    catalogBehavior.delayMs = 300
    const { gate, releaseTurn, fakeAgent } = installGatedTurnAgent()
    const managed = seedProjectSession('sm-mention-window-pending', { isProcessing: false }) as never as {
      agent?: unknown
      isProcessing: boolean
      messageQueue: Array<{ messageId?: string }>
      goalPlanReviewPending?: boolean
    }
    managed.agent = fakeAgent
    // The plan_submitted path stops processing WITHOUT the
    // onProcessingStopped queue drain and marks the handoff with
    // goalPlanReviewPending. Kicking the FIFO drain here would start a turn
    // whose entry clears the stored pending plan execution — losing the plan
    // awaiting review (an auth request / pending question is preempted the
    // same way).
    managed.goalPlanReviewPending = true

    const first = sm.sendMessage('sm-mention-window-pending', 'first message, no mentions')
    await waitUntil(() => chatCalls.length === 1)
    expect(managed.isProcessing).toBe(true)

    // Mid-stream mention send whose resolution window outlives turn 1 —
    // the same losing race as the A4 P1 tests above.
    const second = sm.sendMessage('sm-mention-window-pending', 'check [skill:alpha] while running')
    await new Promise(resolve => setTimeout(resolve, 40))
    releaseTurn()
    await Promise.all([first, second])

    // The pending handoff must win over the kick: no new turn starts, the
    // entry simply waits queued.
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(chatCalls).toHaveLength(1)
    expect(managed.isProcessing).toBe(false)
    expect(managed.messageQueue).toHaveLength(1)

    // Once the handoff clears, the ordinary drain replays the entry (here:
    // a fresh send claims the reservation, its onProcessingStopped drains).
    managed.goalPlanReviewPending = undefined
    await sm.sendMessage('sm-mention-window-pending', 'follow-up without mentions')
    await waitUntil(() => managed.messageQueue.length === 0 && chatCalls.length === 3, 2000)
    expect(chatCalls.some(call => call!.message === 'check [skill:alpha] while running')).toBe(true)
    expect(chatCalls.some(call => call!.message === 'follow-up without mentions')).toBe(true)
    expect(managed.messageQueue).toHaveLength(0)
  }, 20_000)

  it('control: the same window WITHOUT mentions keeps the pre-existing replay path (no double trigger, patch A4 P1)', async () => {
    const { gate, releaseTurn, fakeAgent } = installGatedTurnAgent()
    const managed = seedProjectSession('sm-mention-window-control', { isProcessing: false }) as never as {
      agent?: unknown
      isProcessing: boolean
      messageQueue: Array<{ messageId?: string }>
    }
    managed.agent = fakeAgent

    const first = sm.sendMessage('sm-mention-window-control', 'first message, no mentions')
    await waitUntil(() => chatCalls.length === 1)
    expect(managed.isProcessing).toBe(true)

    // No mentions: admission resolves nothing and pushes within milliseconds —
    // the queue entry lands WHILE turn 1 is still processing, so the existing
    // onProcessingStopped drain must remain the only trigger.
    const second = sm.sendMessage('sm-mention-window-control', 'follow-up without mentions')
    await second
    expect(managed.isProcessing).toBe(true)
    expect(managed.messageQueue).toHaveLength(1)

    releaseTurn()
    await first
    await waitUntil(() => chatCalls.length === 2)
    // Exactly one replay — the fallback must NOT have double-started a turn.
    expect(chatCalls).toHaveLength(2)
    expect(chatCalls[1]!.message).toContain('follow-up without mentions')
    // POO-570 review P1-7: rawUserText may ride (frames on this send); the
    // pin is NO SKILL STAGING — assert the skill keys.
    expect(chatCalls[1]!.options?.satisfiedSkillSlugs).toBeUndefined()
    expect(chatCalls[1]!.options?.unavailableSkillSlugs).toBeUndefined()
    expect(chatCalls[1]!.options?.invokedSkillsContext).toBeUndefined()
    expect(managed.messageQueue).toHaveLength(0)
  }, 20_000)

  it('Claude-style undelivered steer: re-queued by message id — no body-block user message is persisted, bodies reach the model once (patch A4 P2)', async () => {
    catalogBehavior.catalog = { callable: [projectSkillFixture('alpha', 'Alpha')], unavailable: [] }
    const fakeAgent = installAgent()
    // Claude-style redirect: stores the text, reports success…
    let pendingSteer: string | null = null
    ;(fakeAgent as unknown as { redirect: (text: string) => boolean }).redirect = (text: string) => {
      redirectCalls.push(text)
      pendingSteer = text
      return true
    }
    // …and when no tool call consumed the steer before the turn ended, the
    // query's finally hands it back (steer_undelivered, text only).
    let releaseControl: () => void = () => {}
    const turnGate = new Promise<void>(resolve => { releaseControl = resolve })
    ;(fakeAgent as unknown as { chat: unknown }).chat = async function* (message: string, attachments: unknown, options: unknown) {
      chatCalls.push({ message, attachments, options: options as Record<string, unknown> | undefined })
      if (chatCalls.length === 1) await turnGate
      if (pendingSteer !== null) {
        const text = pendingSteer
        pendingSteer = null
        yield { type: 'steer_undelivered' as const, message: text }
      }
      for (const event of [{ type: 'complete' as const }]) yield event
    }
    const managed = seedProjectSession('sm-mention-steer-undelivered', { isProcessing: false }) as never as {
      agent?: unknown
      isProcessing: boolean
      messageQueue: Array<{ messageId?: string }>
      steeredUserMessageId?: string
      messages: Array<{ id: string; role: string; content: string }>
    }
    managed.agent = fakeAgent

    const first = sm.sendMessage('sm-mention-steer-undelivered', 'first message')
    await waitUntil(() => chatCalls.length === 1)
    expect(managed.isProcessing).toBe(true)

    // Steer a mention message into the live turn: redirect succeeds, the
    // session records WHICH user message the steer carried.
    const second = sm.sendMessage('sm-mention-steer-undelivered', 'check [skill:alpha] steered mid-turn')
    await second
    const steeredId = managed.messages.find(m => m.role === 'user' && m.content.startsWith('check [skill:alpha]'))!.id
    expect(managed.steeredUserMessageId).toBe(steeredId)
    expect(redirectCalls[0]).toContain('<invoked_skills>')

    // The turn ends with no tool call: the steer is reported undelivered and
    // must be re-queued BY ID (the replay re-assembles from the snapshot).
    releaseControl()
    await first
    await waitUntil(() => chatCalls.length === 2)
    expect(chatCalls).toHaveLength(2)
    // The slot was consumed and the queue drained.
    expect(managed.steeredUserMessageId).toBeUndefined()
    expect(managed.messageQueue).toHaveLength(0)
    // The replay ran on the SAME message id: no NEW user message was created,
    // and the persisted content is still the original (no SKILL.md bodies).
    // Patch B7: the persist queue debounces, so flush it before reading the
    // durable rows — the steer_undelivered persist (stamp cleared) must have
    // landed for the assertion below to observe the final state.
    await (sm as unknown as { flushSession: (id: string) => Promise<void> }).flushSession('sm-mention-steer-undelivered')
    const storedUsers = persistedMessages('sm-mention-steer-undelivered').filter(m => m.role === 'user' || m.type === 'user')
    expect(storedUsers).toHaveLength(2)
    expect(String(storedUsers[1]!.id)).toBe(steeredId)
    expect(storedUsers[1]!.content).toBe('check [skill:alpha] steered mid-turn')
    // Patch B7: steer_undelivered cleared the admission stamp — the row now
    // replays as its OWN queued turn and must not carry a `steered` flag the
    // UI's drain could misread on a foreign turn's final reply.
    expect(storedUsers[1]!.steered).toBeFalsy()
    for (const stored of storedUsers) {
      expect(stored.content).not.toContain('<invoked_skills>')
      expect(stored.content).not.toContain('INSTRUCTIONS FOR Alpha')
    }
    // The replayed turn got the ORIGINAL text (plus the pre-existing
    // wasInterrupted reminder of an undelivered steer — set by the
    // steer_undelivered handler, unchanged) and the bodies exactly once —
    // via the snapshot-assembled options, never inside the message text.
    expect(chatCalls[1]!.message).toContain('check [skill:alpha] steered mid-turn')
    expect(chatCalls[1]!.message).not.toContain('<invoked_skills>')
    expect(chatCalls[1]!.message).not.toContain('INSTRUCTIONS FOR Alpha')
    const options = chatCalls[1]!.options as { satisfiedSkillSlugs?: string[]; invokedSkillsContext?: string }
    expect(options.satisfiedSkillSlugs).toEqual(['alpha'])
    expect(options.invokedSkillsContext).toContain('<skill slug="alpha" name="Alpha"')
    expect(options.invokedSkillsContext).toContain('INSTRUCTIONS FOR Alpha')
    expect(JSON.stringify(chatCalls[1]).split('INSTRUCTIONS FOR Alpha')).toHaveLength(2)
  }, 20_000)

  it('POO-502: an ack-reported undelivered steer re-queues the FULL original send shape — original bubble text, options, attachments, ids preserved', async () => {
    catalogBehavior.catalog = { callable: [projectSkillFixture('alpha', 'Alpha')], unavailable: [] }
    const fakeAgent = installAgent()
    // Ack-style redirect: success on the wire, and the turn reports the steer
    // undelivered by the EXACT text it handed to redirect() (the Pi wrapper's
    // steer_ack{accepted:false} / turn-end fallback shape).
    let pendingSteer: string | null = null
    ;(fakeAgent as unknown as { redirect: (text: string) => boolean }).redirect = (text: string) => {
      redirectCalls.push(text)
      pendingSteer = text
      return true
    }
    let releaseControl: () => void = () => {}
    const turnGate = new Promise<void>(resolve => { releaseControl = resolve })
    const invocationSources: Array<string | undefined> = []
    ;(fakeAgent as unknown as { setCurrentTurnInvocationSource: (source: unknown) => void }).setCurrentTurnInvocationSource = (source: unknown) => {
      invocationSources.push(source as string | undefined)
    }
    ;(fakeAgent as unknown as { chat: unknown }).chat = async function* (message: string, attachments: unknown, options: unknown) {
      chatCalls.push({ message, attachments, options: options as Record<string, unknown> | undefined })
      if (chatCalls.length === 1) await turnGate
      if (pendingSteer !== null) {
        const text = pendingSteer
        pendingSteer = null
        yield { type: 'steer_undelivered' as const, message: text }
      }
      for (const event of [{ type: 'complete' as const }]) yield event
    }
    const managed = seedProjectSession('sm-ack-steer-undelivered', { isProcessing: false }) as never as {
      agent?: unknown
      isProcessing: boolean
      messageQueue: Array<Record<string, unknown>>
      pendingSteerSends?: Array<Record<string, unknown>>
      messages: Array<{ id: string; role: string; content: string }>
    }
    managed.agent = fakeAgent

    const first = sm.sendMessage('sm-ack-steer-undelivered', 'first message')
    await waitUntil(() => chatCalls.length === 1)
    expect(managed.isProcessing).toBe(true)

    // Steer a mention message WITH the full send shape into the live turn.
    const sendOptions = {
      invocationSource: 'desktop' as const,
      fileEdit: { target: { path: '/tmp/report.md', fileName: 'report.md' } },
      optimisticMessageId: 'optimistic-1',
    }
    const attachments = [{ type: 'text' as const, path: '/tmp/notes.txt', name: 'notes.txt', mimeType: 'text/plain', size: 12 }]
    const storedAttachments = [{ id: 'att-1', type: 'text', name: 'notes.txt', mimeType: 'text/plain', size: 12, storedPath: '/tmp/stored/notes.txt' }]
    const second = sm.sendMessage(
      'sm-ack-steer-undelivered',
      'check [skill:alpha] steered mid-turn',
      attachments as never,
      storedAttachments as never,
      sendOptions as never,
    )
    await second
    const steeredId = managed.messages.find(m => m.role === 'user' && m.content.startsWith('check [skill:alpha]'))!.id

    // The runtime record keeps the assembled redirect text AND the original
    // bubble text side by side.
    expect(managed.pendingSteerSends).toHaveLength(1)
    const record = managed.pendingSteerSends![0]!
    expect(redirectCalls[0]).toContain('<invoked_skills>')
    expect(record.text).toBe(redirectCalls[0])
    expect(record.message).toBe('check [skill:alpha] steered mid-turn')
    expect(record.messageId).toBe(steeredId)
    expect(record.options).toEqual(sendOptions)
    expect(record.attachments).toEqual(attachments)
    expect(record.storedAttachments).toEqual(storedAttachments)
    expect(record.optimisticMessageId).toBe('optimistic-1')

    // The turn ends with the steer undelivered: the report pairs to the
    // record and re-queues the FULL original shape (the ordinary queue-entry
    // field set), never the skill-assembled text.
    releaseControl()
    await first
    await waitUntil(() => chatCalls.length === 2)
    expect(managed.messageQueue).toHaveLength(0)
    expect(managed.pendingSteerSends).toHaveLength(0)
    // The replay ran on the SAME message id with the user bubble's ORIGINAL
    // text (plus the turn's own context blocks — the wasInterrupted reminder
    // and the recorded fileEdit target — but never the skill-assembled body);
    // the bodies reached the model exactly once via the replay-assembled
    // options.
    expect(chatCalls[1]!.message).toContain('check [skill:alpha] steered mid-turn')
    expect(chatCalls[1]!.message).not.toContain('<invoked_skills>')
    expect(chatCalls[1]!.message).not.toContain('INSTRUCTIONS FOR Alpha')
    // POO-502 r3 (review P2): the recorded path does NOT stamp
    // wasInterrupted — the replay's previous turn ended completely, so the
    // "previous response was cut short" context note (built on a false fact)
    // must be absent.
    expect(chatCalls[1]!.message).not.toContain('previous assistant response was interrupted')
    const replayOptions = chatCalls[1]!.options as { satisfiedSkillSlugs?: string[] }
    expect(replayOptions.satisfiedSkillSlugs).toEqual(['alpha'])
    // The recorded send options survive the re-queue: the replayed turn binds
    // the recorded invocationSource and rides the recorded fileEdit target.
    expect(invocationSources.at(-1)).toBe('desktop')
    expect(chatCalls[1]!.message).toContain('<file_edit_target>')
  }, 20_000)

  it('POO-502: a delivered steer leaves no stale record — a later same-text undelivered steer re-queues its OWN message id', async () => {
    // 「继续」is the everyday repeated short text: if turn 1's DELIVERED
    // steer record lingered past its turn, turn 2's undelivered report would
    // pair to the stale record and re-queue turn 1's message id — the new
    // bubble would sit at「已转交」with no reply. The turn boundary sweeps
    // the records at the NEXT turn's start (r4 P1-1: not at the previous
    // turn's end — the handoff exits must keep the records alive until their
    // steer_undelivered report is consumed); steer_undelivered events are all
    // consumed before that point.
    const fakeAgent = installAgent()
    // Ack-style redirect: success on the wire, records ride pendingSteerSends.
    ;(fakeAgent as unknown as { redirect: (text: string) => boolean }).redirect = (text: string) => {
      redirectCalls.push(text)
      return true
    }
    let releaseTurn1: () => void = () => {}
    const turnGate1 = new Promise<void>(resolve => { releaseTurn1 = resolve })
    let releaseTurn2: () => void = () => {}
    const turnGate2 = new Promise<void>(resolve => { releaseTurn2 = resolve })
    let pendingSteer2: string | null = null
    ;(fakeAgent as unknown as { chat: unknown }).chat = async function* (message: string, attachments: unknown, options: unknown) {
      chatCalls.push({ message, attachments, options: options as Record<string, unknown> | undefined })
      if (chatCalls.length === 1) await turnGate1
      if (chatCalls.length === 2) {
        await turnGate2
        // Turn 2's steer is reported undelivered by the exact text handed to
        // redirect(); turn 1's steer was DELIVERED and reports nothing.
        if (pendingSteer2 !== null) {
          const text = pendingSteer2
          pendingSteer2 = null
          yield { type: 'steer_undelivered' as const, message: text }
        }
      }
      for (const event of [{ type: 'complete' as const }]) yield event
    }
    const managed = seedProjectSession('sm-ack-steer-stale-record', { isProcessing: false }) as never as {
      agent?: unknown
      isProcessing: boolean
      messageQueue: Array<{ messageId?: string }>
      pendingSteerSends?: Array<{ text: string; messageId: string; message: string }>
      messages: Array<{ id: string; role: string; content: string }>
    }
    managed.agent = fakeAgent

    // Turn 1: steer「继续」into the live turn — the base delivers it, so NO
    // undelivered report ever comes back.
    const first = sm.sendMessage('sm-ack-steer-stale-record', 'first message')
    await waitUntil(() => chatCalls.length === 1)
    expect(managed.isProcessing).toBe(true)
    const steer1 = sm.sendMessage('sm-ack-steer-stale-record', '继续')
    await steer1
    const steerBubbles1 = managed.messages.filter(m => m.role === 'user' && m.content === '继续')
    expect(steerBubbles1).toHaveLength(1)
    const steer1Id = steerBubbles1[0]!.id
    expect(managed.pendingSteerSends).toHaveLength(1)
    expect(managed.pendingSteerSends![0]!.messageId).toBe(steer1Id)

    // Turn 1 ends: the record LINGERS past the boundary (r4 P1-1 — a handoff
    // exit may still owe the report its record) …
    releaseTurn1()
    await first
    await waitUntil(() => managed.isProcessing === false)
    expect(managed.pendingSteerSends).toHaveLength(1)

    // Turn 2: the SAME text steered into a NEW turn — and this time NOT
    // delivered. The sweep fires at the NEXT turn's start, before turn 2
    // records anything of its own.
    const second = sm.sendMessage('sm-ack-steer-stale-record', 'second message')
    await waitUntil(() => chatCalls.length === 2)
    // The next turn's start swept turn 1's record.
    expect(managed.pendingSteerSends).toHaveLength(0)
    const steer2 = sm.sendMessage('sm-ack-steer-stale-record', '继续')
    await steer2
    const steerBubbles2 = managed.messages.filter(m => m.role === 'user' && m.content === '继续')
    expect(steerBubbles2).toHaveLength(2)
    const steer2Id = steerBubbles2[1]!.id
    expect(managed.pendingSteerSends).toHaveLength(1)
    expect(managed.pendingSteerSends![0]!.messageId).toBe(steer2Id)

    releaseTurn2()
    pendingSteer2 = '继续'
    await second
    // The report pairs to turn 2's record: the replay runs on turn 2's
    // message id (observable through the replay's user_message event — the
    // existingMessageId path emits the EXISTING bubble, no new one).
    await waitUntil(() => chatCalls.length === 3)
    expect(managed.messageQueue).toHaveLength(0)
    expect(managed.pendingSteerSends).toHaveLength(0)
    const processingEvents = events.filter(e => e.type === 'user_message' && (e as { status?: string }).status === 'processing') as Array<{ message: { id: string } }>
    expect(processingEvents.length).toBeGreaterThanOrEqual(1)
    expect(processingEvents.at(-1)!.message.id).toBe(steer2Id)
    // No duplicate bubble: still exactly two「继续」bubbles.
    expect(managed.messages.filter(m => m.role === 'user' && m.content === '继续')).toHaveLength(2)
    // The replayed turn got the original text.
    expect(chatCalls[2]!.message).toContain('继续')
  }, 20_000)

  it('POO-502 r3: a user stop restores the undelivered-steer text to the input box — no report, no auto new turn', async () => {
    const fakeAgent = installAgent()
    // Ack-style redirect: success on the wire. The engine clears its ack
    // registry SILENTLY on a user stop (pi-agent.ts r3 — "stopping means do
    // not start new turns"), so NO steer_undelivered event arrives and the
    // session layer must restore the record itself.
    ;(fakeAgent as unknown as { redirect: (text: string) => boolean }).redirect = (text: string) => {
      redirectCalls.push(text)
      return true
    }
    const teardownLatches: number[] = []
    ;(fakeAgent as unknown as { beginStopTeardown?: () => void }).beginStopTeardown = () => {
      teardownLatches.push(1)
    }
    let releaseControl: () => void = () => {}
    const turnGate = new Promise<void>(resolve => { releaseControl = resolve })
    ;(fakeAgent as unknown as { chat: unknown }).chat = async function* (message: string, attachments: unknown, options: unknown) {
      chatCalls.push({ message, attachments, options: options as Record<string, unknown> | undefined })
      if (chatCalls.length === 1) await turnGate
      for (const event of [{ type: 'complete' as const }]) yield event
    }
    const managed = seedProjectSession('sm-ack-steer-userstop', { isProcessing: false }) as never as {
      agent?: unknown
      isProcessing: boolean
      messageQueue: Array<Record<string, unknown>>
      pendingSteerSends?: Array<{ text: string; messageId: string; message: string }>
      messages: Array<{ id: string; role: string; content: string }>
    }
    managed.agent = fakeAgent

    const first = sm.sendMessage('sm-ack-steer-userstop', 'first message')
    await waitUntil(() => chatCalls.length === 1)
    expect(managed.isProcessing).toBe(true)

    // Steer「继续」into the live turn: recorded; no ack comes back before
    // the user stops.
    const steer = sm.sendMessage('sm-ack-steer-userstop', '继续')
    await steer
    expect(managed.pendingSteerSends).toHaveLength(1)
    expect(managed.messageQueue).toHaveLength(0)
    const steerBubbleId = managed.messages.find(m => m.role === 'user' && m.content === '继续')!.id

    // The user stops: the record body rides the queued-texts restoration, the
    // engine latch is armed BEFORE any await window (r4 P2), and the steered
    // bubble goes away exactly like the queued ones (r4 P1-2 — the renderer
    // only drops isQueued bubbles, so the server must remove this one).
    await sm.cancelProcessing('sm-ack-steer-userstop')
    const interrupted = events.find(e => e.type === 'interrupted') as { queuedMessages?: string[] } | undefined
    expect(interrupted).toBeDefined()
    expect(interrupted!.queuedMessages).toContain('继续')
    expect(managed.messageQueue).toHaveLength(0)
    expect(managed.pendingSteerSends).toHaveLength(0)
    expect(teardownLatches).toHaveLength(1)
    expect(managed.messages.some(m => m.id === steerBubbleId)).toBe(false)

    // The turn's own exit finds an empty queue: nothing auto-replays.
    releaseControl()
    await first
    await waitUntil(() => managed.isProcessing === false)
    expect(chatCalls).toHaveLength(1)
    expect(managed.messageQueue).toHaveLength(0)
  }, 20_000)

  it('POO-502 r4: a handoff boundary keeps the records until the report is consumed — the re-queue keeps the full send shape', async () => {
    // The plan-submission / auth-request / question exits run
    // interruptForHandoff → setProcessing(false) SYNCHRONOUSLY while the
    // engine's steer_undelivered report is still queued (Pi reports on
    // handoff reasons). The records must survive that boundary — a sweep at
    // the end would drop them before the report is consumed and the re-queue
    // would fall back to the legacy single-slot shape.
    catalogBehavior.catalog = { callable: [projectSkillFixture('alpha', 'Alpha')], unavailable: [] }
    const fakeAgent = installAgent()
    // Ack-style redirect: success on the wire; the engine's report (simulated
    // below through processEvent) carries the assembled text.
    ;(fakeAgent as unknown as { redirect: (text: string) => boolean }).redirect = (text: string) => {
      redirectCalls.push(text)
      return true
    }
    let releaseControl: () => void = () => {}
    const turnGate = new Promise<void>(resolve => { releaseControl = resolve })
    ;(fakeAgent as unknown as { chat: unknown }).chat = async function* (message: string, attachments: unknown, options: unknown) {
      chatCalls.push({ message, attachments, options: options as Record<string, unknown> | undefined })
      if (chatCalls.length === 1) await turnGate
      for (const event of [{ type: 'complete' as const }]) yield event
    }
    const managed = seedProjectSession('sm-ack-steer-handoff', { isProcessing: false }) as never as {
      agent?: unknown
      isProcessing: boolean
      messageQueue: Array<Record<string, unknown>>
      pendingSteerSends?: Array<{ text: string; messageId: string; message: string }>
      steeredUserMessageId?: string
      messages: Array<{ id: string; role: string; content: string; steered?: boolean }>
    }
    managed.agent = fakeAgent

    // A live turn with a mention message steered into it: the record carries
    // the assembled redirect text AND the original bubble text.
    const first = sm.sendMessage('sm-ack-steer-handoff', 'first message')
    await waitUntil(() => chatCalls.length === 1)
    expect(managed.isProcessing).toBe(true)
    const steer = sm.sendMessage('sm-ack-steer-handoff', 'check [skill:alpha] steered mid-turn')
    await steer
    expect(managed.pendingSteerSends).toHaveLength(1)
    const record = managed.pendingSteerSends![0]!
    expect(record.text).toBe(redirectCalls[0])
    const steeredBubbleId = record.messageId
    expect(managed.steeredUserMessageId).toBe(steeredBubbleId)

    // The handoff boundary: interruptForHandoff (the engine's report is
    // queued behind it) then setProcessing(false) — the records MUST still be
    // there afterwards.
    ;(fakeAgent as unknown as { interruptForHandoff: (reason: unknown) => void }).interruptForHandoff = () => {}
    ;(sm as unknown as { setProcessing: (m: unknown, processing: boolean) => void }).setProcessing(managed, false)
    expect(managed.pendingSteerSends).toHaveLength(1)

    // The event loop now consumes the engine's report (simulated with the
    // exact text the engine was handed): it must hit the record and re-queue
    // the FULL original shape.
    await sm['processEvent'](managed as never, { type: 'steer_undelivered' as const, message: record.text })
    expect(managed.messageQueue).toHaveLength(1)
    const entry = managed.messageQueue[0] as Record<string, unknown>
    expect(entry.message).toBe('check [skill:alpha] steered mid-turn')
    expect(entry.messageId).toBe(steeredBubbleId)
    expect(managed.pendingSteerSends).toHaveLength(0)
    expect(managed.steeredUserMessageId).toBeUndefined()
    const bubble = managed.messages.find(m => m.id === steeredBubbleId) as { steered?: boolean } | undefined
    expect(bubble).toBeDefined()
    expect(bubble!.steered).toBeFalsy()
    releaseControl()
    await first
  }, 20_000)

  it('POO-502 r4: a silent teardown with the queue cleared drops the steer exactly like the queued messages', async () => {
    // cancelAllProcessing / goal pause / goal end run the SILENT cancel with
    // the queue cleared: the renderer neither restores queued texts nor drops
    // queued bubbles on a message-less interrupted event. The steered records
    // follow the SAME fate — bubble removed (server-side), text dropped, no
    // auto replay.
    const fakeAgent = installAgent()
    ;(fakeAgent as unknown as { redirect: (text: string) => boolean }).redirect = (text: string) => {
      redirectCalls.push(text)
      return true
    }
    let releaseControl: () => void = () => {}
    const turnGate = new Promise<void>(resolve => { releaseControl = resolve })
    ;(fakeAgent as unknown as { chat: unknown }).chat = async function* (message: string, attachments: unknown, options: unknown) {
      chatCalls.push({ message, attachments, options: options as Record<string, unknown> | undefined })
      if (chatCalls.length === 1) await turnGate
      for (const event of [{ type: 'complete' as const }]) yield event
    }
    const managed = seedProjectSession('sm-ack-steer-silent', { isProcessing: false }) as never as {
      agent?: unknown
      isProcessing: boolean
      messageQueue: Array<Record<string, unknown>>
      pendingSteerSends?: Array<{ text: string; messageId: string; message: string }>
      messages: Array<{ id: string; role: string; content: string }>
    }
    managed.agent = fakeAgent

    const first = sm.sendMessage('sm-ack-steer-silent', 'first message')
    await waitUntil(() => chatCalls.length === 1)
    const steer = sm.sendMessage('sm-ack-steer-silent', '继续')
    await steer
    expect(managed.pendingSteerSends).toHaveLength(1)
    const steerBubbleId = managed.messages.find(m => m.role === 'user' && m.content === '继续')!.id

    await sm.cancelProcessing('sm-ack-steer-silent', true)
    const interrupted = events.filter(e => e.type === 'interrupted').at(-1) as { message?: unknown; queuedMessages?: string[] } | undefined
    expect(interrupted).toBeDefined()
    expect(interrupted!.message).toBeUndefined()
    expect(interrupted!.queuedMessages).toContain('继续')
    // Bubble removed server-side; nothing left to auto-replay.
    expect(managed.messages.some(m => m.id === steerBubbleId)).toBe(false)
    expect(managed.messageQueue).toHaveLength(0)
    expect(managed.pendingSteerSends).toHaveLength(0)

    releaseControl()
    await first
    await waitUntil(() => managed.isProcessing === false)
    expect(chatCalls).toHaveLength(1)
    expect(managed.messageQueue).toHaveLength(0)
  }, 20_000)

  it('a replayed message steered into ANOTHER live turn gets its snapshot bodies in the redirect; storage untouched (patch A4 P3)', async () => {
    catalogBehavior.catalog = { callable: [projectSkillFixture('alpha', 'Alpha')], unavailable: [] }
    redirectSteers = true
    const fakeAgent = installAgent()
    const managed = seedProjectSession('sm-mention-replay-steer', { isProcessing: true }) as never as {
      agent?: unknown
      messageQueue: Array<{ messageId?: string }>
      messages: Array<Record<string, unknown>>
      pendingSkillCatalogHandoff?: Promise<unknown>
    }
    managed.agent = fakeAgent

    // The replayed message: persisted earlier with a `resolved` snapshot,
    // exactly as a queued mid-stream send would have left it.
    const replayedMessage = {
      id: 'msg-replay-steer-1',
      role: 'user',
      content: 'queued [skill:alpha] message',
      timestamp: 1,
      isQueued: true,
      skillMentions: [{ slug: 'alpha', state: 'resolved', source: 'project', name: 'Alpha', skillId: 'id-alpha' }],
    }
    managed.messages.push(replayedMessage)
    const smInternal = sm as unknown as { persistSession: (m: unknown) => void; flushSession: (id: string) => Promise<void> }
    smInternal.persistSession(managed)
    await smInternal.flushSession('sm-mention-replay-steer')

    // The replay races a live turn on a steer connection: it is redirected
    // into THAT turn — with the bodies, not the bare mention.
    await sm.sendMessage('sm-mention-replay-steer', 'queued [skill:alpha] message', undefined, undefined, undefined, 'msg-replay-steer-1')

    expect(redirectCalls).toHaveLength(1)
    expect(redirectCalls[0]!.startsWith('queued [skill:alpha] message')).toBe(true)
    expect(redirectCalls[0]!.trimEnd().endsWith('</invoked_skills>')).toBe(true)
    expect(redirectCalls[0]).toContain('<skill slug="alpha" name="Alpha"')
    expect(redirectCalls[0]).toContain('INSTRUCTIONS FOR Alpha')
    // Steered: no new turn, nothing queued. The catalog load stays a plain
    // resolution — no handoff (a steer never starts a turn).
    expect(chatCalls).toHaveLength(0)
    expect(managed.messageQueue).toHaveLength(0)
    expect(catalogBehavior.calls).toBe(1)
    expect(managed.pendingSkillCatalogHandoff).toBeUndefined()
    // Storage untouched: the stored content and the snapshot are exactly as
    // they were before the steered replay.
    const stored = persistedMessages('sm-mention-replay-steer').find(m => (m.role ?? m.type) === 'user' && m.id === 'msg-replay-steer-1')
    expect(stored).toBeDefined()
    expect(stored!.content).toBe('queued [skill:alpha] message')
    expect(stored!.skillMentions).toEqual([
      { slug: 'alpha', state: 'resolved', source: 'project', name: 'Alpha', skillId: 'id-alpha' },
    ])

    // A replayed message WITHOUT a snapshot (task wakes, answer resumes):
    // bare redirect text, no catalog load, unchanged.
    managed.messages.push({ id: 'msg-replay-wake', role: 'user', content: 'wake without snapshot', timestamp: 2 })
    smInternal.persistSession(managed)
    await smInternal.flushSession('sm-mention-replay-steer')
    await sm.sendMessage('sm-mention-replay-steer', 'wake without snapshot', undefined, undefined, undefined, 'msg-replay-wake')
    expect(redirectCalls).toHaveLength(2)
    expect(redirectCalls[1]).toBe('wake without snapshot')
    expect(catalogBehavior.calls).toBe(1)
  }, 20_000)
})
