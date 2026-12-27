import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionManager, createManagedSession } from '../SessionManager.ts'
import { createSessionWithStorage } from '@polo-ai/shared/sessions/storage'
import { defaultWorkspaceSessionStorage } from '@polo-ai/shared/sessions/session-storage'
import { readSessionHeader, writeSessionJsonl } from '@polo-ai/shared/sessions/jsonl'

// POO-565 U2 integration: the plan-mode overlay survives the storage round
// trip (create → header on disk → reload) and SessionManager.setSessionPlanMode
// keeps the header matching the codec encoding table.

describe('plan-mode state persistence (POO-565 U2)', () => {
  let tmpRoot: string
  let sm: SessionManager

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-plan-mode-'))
    sm = new SessionManager()
  })

  afterEach(() => {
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

  it('setSessionPlanMode flips the managed mirror, emits plan_mode_changed, and persists the table-shaped header', () => {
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

    // Header persistence: allow-all + plan ON → the new-format pair.
    const sessionFile = join(tmpRoot, 'sessions', sessionId, 'session.jsonl')
    writeSessionJsonl(sessionFile, {
      ...managed,
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
    } as never)
    const header = JSON.parse(readFileSync(sessionFile, 'utf-8').split('\n')[0]!) as Record<string, unknown>
    expect(header.permissionMode).toBe('allow-all')
    expect(header.planMode).toBe(true)

    // Toggling OFF clears the overlay field again.
    sm.setSessionPlanMode(sessionId, false)
    expect(managed.planMode).toBe(false)
    writeSessionJsonl(sessionFile, {
      ...managed,
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
    } as never)
    const headerOff = JSON.parse(readFileSync(sessionFile, 'utf-8').split('\n')[0]!) as Record<string, unknown>
    expect(headerOff.permissionMode).toBe('allow-all')
    expect(headerOff).not.toHaveProperty('planMode')
  })
})
