import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionManager, createManagedSession } from '../SessionManager.ts'
import { createSessionWithStorage } from '@polo-ai/shared/sessions/storage'
import { defaultWorkspaceSessionStorage } from '@polo-ai/shared/sessions/session-storage'
import { readSessionHeader, readSessionJsonl } from '@polo-ai/shared/sessions/jsonl'
import { cleanupModeState, getPermissionModeDiagnostics } from '@polo-ai/shared/agent/mode-manager'
import { setInvocationLlmConnections, clearInvocationLlmConnections } from '@polo-ai/shared/config'

// POO-565 U2 integration: the plan-mode overlay survives the storage round
// trip (create → header on disk → reload) and SessionManager.setSessionPlanMode
// keeps the header matching the codec encoding table.

describe('plan-mode state persistence (POO-565 U2)', () => {
  let tmpRoot: string
  let sm: SessionManager

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-plan-mode-'))
    sm = new SessionManager()
    // POO-565 U7: the fixtures are Pi-backend sessions (a deterministic
    // invocation-scope connection, no machine config leak). The U7 backend
    // gate refuses the overlay on a Claude (or unresolvable) backend — these
    // tests exercise the overlay mechanics, not the gate.
    setInvocationLlmConnections([
      { slug: 'pi-conn', name: 'Pi fixture', providerType: 'pi', authType: 'api_key', createdAt: 1 },
    ], 'pi-conn')
  })

  afterEach(() => {
    clearInvocationLlmConnections()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('a session created with planMode ON reloads with the overlay still on', async () => {
    const created = await createSessionWithStorage(tmpRoot, defaultWorkspaceSessionStorage, {
      name: 'plan-on',
      permissionMode: 'ask',
      planMode: true,
    })
    expect(created.planMode).toBe(true)

    // The reload path decodes the header back into the runtime gate.
    const reloaded = readSessionHeader(join(tmpRoot, 'sessions', created.id, 'session.jsonl'))
    expect(reloaded?.permissionMode).toBe('ask')
    expect(reloaded?.planMode).toBe(true)
  })

  it('the on-disk header matches the codec encoding table for all four gates', async () => {
    const rawHeaderLine = (id: string) =>
      JSON.parse(readFileSync(join(tmpRoot, 'sessions', id, 'session.jsonl'), 'utf-8').split('\n')[0]!) as Record<string, unknown>

    // ask + plan ON → legacy 'safe', NO planMode field.
    const askOn = await createSessionWithStorage(tmpRoot, defaultWorkspaceSessionStorage, { permissionMode: 'ask', planMode: true })
    expect(rawHeaderLine(askOn.id).permissionMode).toBe('safe')
    expect(rawHeaderLine(askOn.id)).not.toHaveProperty('planMode')

    // allow-all + plan ON → new-format pair.
    const allowOn = await createSessionWithStorage(tmpRoot, defaultWorkspaceSessionStorage, { permissionMode: 'allow-all', planMode: true })
    expect(rawHeaderLine(allowOn.id).permissionMode).toBe('allow-all')
    expect(rawHeaderLine(allowOn.id).planMode).toBe(true)

    // ask + plan OFF → bare 'ask'.
    const askOff = await createSessionWithStorage(tmpRoot, defaultWorkspaceSessionStorage, { permissionMode: 'ask', planMode: false })
    expect(rawHeaderLine(askOff.id).permissionMode).toBe('ask')
    expect(rawHeaderLine(askOff.id)).not.toHaveProperty('planMode')

    // allow-all + plan OFF → bare 'allow-all'.
    const allowOff = await createSessionWithStorage(tmpRoot, defaultWorkspaceSessionStorage, { permissionMode: 'allow-all', planMode: false })
    expect(rawHeaderLine(allowOff.id).permissionMode).toBe('allow-all')
    expect(rawHeaderLine(allowOff.id)).not.toHaveProperty('planMode')
  })

  it('setSessionPlanMode flips the managed mirror, emits plan_mode_changed, and REAL persistSession lands the table-shaped header on disk (review P1-5)', async () => {
    const sessionId = 'plan-toggle-1'
    const workspace = { id: 'ws_test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    const managed = createManagedSession(
      { id: sessionId, name: 'plan-toggle', permissionMode: 'allow-all' },
      workspace as never,
      { messagesLoaded: true },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    // The header write target needs the session dir to exist (the storage
    // layer normally creates it at session creation).
    mkdirSync(join(tmpRoot, 'sessions', sessionId), { recursive: true })

    const events: Array<{ type: string; planMode?: boolean }> = []
    ;(sm as unknown as { sendEvent: (event: unknown, workspaceId?: string) => void }).sendEvent = (event) => {
      events.push(event as { type: string; planMode?: boolean })
    }

    expect(managed.planMode).toBeUndefined()
    sm.setSessionPlanMode(sessionId, true)
    expect(managed.planMode).toBe(true)
    expect(events.some(e => e.type === 'plan_mode_changed' && e.planMode === true)).toBe(true)

    // Header persistence through the REAL persistSession (P1-5: no hand-rolled
    // writeSessionJsonl stand-in) — flush the queue, then read the disk.
    const sessionFile = join(tmpRoot, 'sessions', sessionId, 'session.jsonl')
    await sm.flushSession(sessionId)
    expect(readFileSync(sessionFile, 'utf-8').split('\n')[0]).toBeDefined()
    let header = JSON.parse(readFileSync(sessionFile, 'utf-8').split('\n')[0]!) as Record<string, unknown>
    expect(header.permissionMode).toBe('allow-all')
    expect(header.planMode).toBe(true)

    // Toggling OFF clears the overlay field again.
    sm.setSessionPlanMode(sessionId, false)
    expect(managed.planMode).toBe(false)
    await sm.flushSession(sessionId)
    header = JSON.parse(readFileSync(sessionFile, 'utf-8').split('\n')[0]!) as Record<string, unknown>
    expect(header.permissionMode).toBe('allow-all')
    expect(header).not.toHaveProperty('planMode')
  })

  it('setSessionPlanMode heals mirror/authority drift (mirror ON, authority OFF, value=false) instead of early-returning (review P1-1)', async () => {
    const sessionId = 'plan-drift-1'
    const workspace = { id: 'ws_test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    const managed = createManagedSession(
      // Mirror says the overlay is ON (e.g. reloaded from a 'safe' header)…
      { id: sessionId, name: 'plan-drift', permissionMode: 'allow-all', planMode: true },
      workspace as never,
      { messagesLoaded: true },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    mkdirSync(join(tmpRoot, 'sessions', sessionId), { recursive: true })

    // …while the authoritative mode-manager state was reset (app restart /
    // cleanupModeState): authority OFF.
    cleanupModeState(sessionId)
    expect(getPermissionModeDiagnostics(sessionId).planMode).toBe(false)
    expect(managed.planMode).toBe(true)

    const events: Array<{ type: string; planMode?: boolean }> = []
    ;(sm as unknown as { sendEvent: (event: unknown, workspaceId?: string) => void }).sendEvent = (event) => {
      events.push(event as { type: string; planMode?: boolean })
    }

    // The old first guard (`mirror === true && authority === value`) returned
    // here — mirror stuck ON, no event, no persistence. The fix flips the
    // mirror, emits the event, and persists.
    sm.setSessionPlanMode(sessionId, false)
    expect(managed.planMode).toBe(false)
    expect(events.some(e => e.type === 'plan_mode_changed' && e.planMode === false)).toBe(true)

    // Persistence through the real persistSession: the reloaded header shows
    // the overlay OFF.
    await sm.flushSession(sessionId)
    const sessionFile = join(tmpRoot, 'sessions', sessionId, 'session.jsonl')
    const reloaded = readSessionHeader(sessionFile)
    expect(reloaded?.permissionMode).toBe('allow-all')
    expect(reloaded?.planMode).toBe(false)
    expect(getPermissionModeDiagnostics(sessionId).planMode).toBe(false)
  })

  it('resolvePlanReview accept/discard persist through the REAL persistSession and the reloaded session shows the resolved state (PLAN-05, review P1-5)', async () => {
    const registerPlanPendingSession = (sessionId: string) => {
      const workspace = { id: 'ws_test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() }
      const managed = createManagedSession(
        { id: sessionId, name: 'plan-review', permissionMode: 'allow-all', planMode: true },
        workspace as never,
        { messagesLoaded: true },
      )
      managed.messages.push({ id: 'p1', role: 'plan', content: '# plan', planPath: '/tmp/p.md', timestamp: 1 } as never)
      managed.pendingPlanReview = { planPath: '/tmp/p.md', planMessageId: 'p1', submittedAt: 1 }
      ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
      mkdirSync(join(tmpRoot, 'sessions', sessionId), { recursive: true })
      ;(sm as unknown as { sendEvent: (event: unknown, workspaceId?: string) => void }).sendEvent = () => {}
      return managed
    }
    const reloadedMessage = (sessionId: string) => {
      const loaded = readSessionJsonl(join(tmpRoot, 'sessions', sessionId, 'session.jsonl'))
      return {
        header: loaded,
        planMessage: (loaded as unknown as { messages: Array<{ id: string; planReviewState?: string }> })?.messages.find(m => m.id === 'p1'),
      }
    }

    // ACCEPT: overlay off, plan accepted, pending cleared — all on disk.
    const acceptManaged = registerPlanPendingSession('plan-accept-1')
    await sm.resolvePlanReview('plan-accept-1', { action: 'accept', planPath: '/tmp/p.md' })
    expect(acceptManaged.planMode).toBe(false)
    await sm.flushSession('plan-accept-1')
    const accepted = reloadedMessage('plan-accept-1')
    expect(accepted.planMessage?.planReviewState).toBe('accepted')
    expect(accepted.header?.pendingPlanReview).toBeUndefined()
    expect(accepted.header?.planMode).toBe(false)

    // DISCARD: same, with the discarded marker.
    const discardManaged = registerPlanPendingSession('plan-discard-1')
    await sm.resolvePlanReview('plan-discard-1', { action: 'discard', planPath: '/tmp/p.md' })
    expect(discardManaged.planMode).toBe(false)
    await sm.flushSession('plan-discard-1')
    const discarded = reloadedMessage('plan-discard-1')
    expect(discarded.planMessage?.planReviewState).toBe('discarded')
    expect(discarded.header?.pendingPlanReview).toBeUndefined()
    expect(discarded.header?.planMode).toBe(false)
  })
})
