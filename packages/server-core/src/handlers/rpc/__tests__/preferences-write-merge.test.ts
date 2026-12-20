/**
 * POO-391 review-A H2 · preferences.WRITE merge semantics.
 *
 * The write handler must MERGE the payload into the stored preferences file:
 * keys absent from the payload keep their stored value (a narrow writer —
 * diff viewer settings, the profile page's five fields — can no longer erase
 * device-local state like productSpaceContextStorage or defaultProjectEntry).
 * The only deletions are user preference fields the writer explicitly
 * cleared (name/timezone/notes as '' or null, an all-empty location). A
 * payload key that IS present overwrites as usual, and non-object JSON
 * still fails the write.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { join } from 'path'
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

// Point POLO_AI_CONFIG_DIR at a scratch dir BEFORE any app module loads —
// CONFIG_DIR is computed at module-load time (packages/shared/src/config/
// paths.ts), so every import below must stay dynamic. A minimal valid
// config.json must exist BEFORE the first write: updateStoredConfig is a
// no-op when the file is absent.
const scratchRoot = mkdtempSync(join(tmpdir(), 'polo-review-a-prefs-merge-'))
const scratchConfigDir = join(scratchRoot, 'private-config')
process.env.POLO_AI_CONFIG_DIR = scratchConfigDir

const { registerSettingsHandlers } = await import('../settings')
const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')

import type { RpcServer } from '@polo-ai/server-core/transport'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../../handler-deps'

interface FakeServerState {
  handlers: Map<string, (ctx: RequestContext, ...args: never[]) => Promise<unknown> | unknown>
}

function makeFakeServer(): FakeServerState & RpcServer {
  const state: FakeServerState = { handlers: new Map() }
  const server = {
    handle(channel: string, handler: (ctx: RequestContext, ...args: never[]) => Promise<unknown> | unknown) {
      state.handlers.set(channel, handler)
    },
    push() {},
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  } as unknown as RpcServer
  return Object.assign(server, { handlers: state.handlers })
}

const preferencesPath = join(scratchConfigDir, 'preferences.json')

/** Seed the stored file directly (what a previous write would have left). */
function seedPreferences(content: Record<string, unknown>): void {
  writeFileSync(preferencesPath, JSON.stringify(content, null, 2), 'utf-8')
}

function storedPreferences(): Record<string, unknown> {
  return JSON.parse(readFileSync(preferencesPath, 'utf-8'))
}

describe('preferences.WRITE merge semantics (POO-391 review-A H2)', () => {
  const server = makeFakeServer()
  const ctx = {
    clientId: 'prefs-merge-test-client',
    workspaceId: 'prefs-merge-ws',
    webContentsId: null,
    signal: new AbortController().signal,
  } as RequestContext

  const write = async (payload: unknown) => {
    const handler = server.handlers.get(RPC_CHANNELS.preferences.WRITE)
    expect(handler).toBeTruthy()
    return await handler!(ctx, JSON.stringify(payload) as never) as { success: boolean; error?: string }
  }

  beforeAll(() => {
    mkdirSync(scratchConfigDir, { recursive: true })
    writeFileSync(join(scratchConfigDir, 'config.json'), JSON.stringify({ workspaces: [] }))
    registerSettingsHandlers(server, { sessionManager: {}, platform: { appRootPath: scratchRoot, resourcesPath: scratchRoot, isPackaged: false } } as unknown as HandlerDeps)
  })

  beforeEach(() => {
    if (existsSync(preferencesPath)) rmSync(preferencesPath)
  })

  it('a payload carrying only diffViewer preserves every other stored key', async () => {
    seedPreferences({
      name: '王工',
      timezone: 'Asia/Shanghai',
      location: { city: '深圳', country: '中国' },
      notes: 'keep me',
      diffViewer: { wrap: false },
      productSpaceContextStorage: { 'acc-1': { lastSpaceId: 'space-9' } },
      defaultProjectEntry: 'project-7',
      homeRecentApps: [{ id: 'a', kind: 'builtin', openedAt: 1 }],
      homeQuickAccess: [{ id: 'b', kind: 'builtin', openedAt: 2 }],
      organizationContextStorage: { 'org-1': { id: 'org-1' } },
      updatedAt: 1000,
    })

    const result = await write({ diffViewer: { wrap: true }, updatedAt: 2000 })
    expect(result.success).toBe(true)

    const stored = storedPreferences()
    expect(stored.diffViewer).toEqual({ wrap: true })
    expect(stored.name).toBe('王工')
    expect(stored.timezone).toBe('Asia/Shanghai')
    expect(stored.location).toEqual({ city: '深圳', country: '中国' })
    expect(stored.notes).toBe('keep me')
    expect(stored.productSpaceContextStorage).toEqual({ 'acc-1': { lastSpaceId: 'space-9' } })
    expect(stored.defaultProjectEntry).toBe('project-7')
    expect(stored.homeRecentApps).toEqual([{ id: 'a', kind: 'builtin', openedAt: 1 }])
    expect(stored.homeQuickAccess).toEqual([{ id: 'b', kind: 'builtin', openedAt: 2 }])
    expect(stored.organizationContextStorage).toEqual({ 'org-1': { id: 'org-1' } })
    // updatedAt follows the payload's value.
    expect(stored.updatedAt).toBe(2000)
  })

  it('an empty timezone deletes the timezone key but keeps the rest', async () => {
    seedPreferences({ name: 'Tester', timezone: 'Mars/Olympus', notes: 'n', updatedAt: 1 })

    const result = await write({ name: 'Tester', timezone: '', notes: 'n', updatedAt: 2 })
    expect(result.success).toBe(true)

    const stored = storedPreferences()
    expect('timezone' in stored).toBe(false)
    expect(stored.name).toBe('Tester')
    expect(stored.notes).toBe('n')
  })

  it('a location whose parts are all empty deletes the location key', async () => {
    seedPreferences({ name: 'Tester', location: { city: '深圳', country: '中国' }, updatedAt: 1 })

    const result = await write({ name: 'Tester', location: { city: '', country: '' }, updatedAt: 2 })
    expect(result.success).toBe(true)
    expect('location' in storedPreferences()).toBe(false)
  })

  it('null name/notes clear their keys; a non-preference key overrides as usual', async () => {
    seedPreferences({ name: 'Tester', notes: 'old', organizationContextStorage: { org: 1 }, updatedAt: 1 })

    const result = await write({ name: null, notes: null, organizationContextStorage: { org2: 2 }, updatedAt: 3 })
    expect(result.success).toBe(true)

    const stored = storedPreferences()
    expect('name' in stored).toBe(false)
    expect('notes' in stored).toBe(false)
    // Present non-preference keys still overwrite (merge, not append-only).
    expect(stored.organizationContextStorage).toEqual({ org2: 2 })
    expect(stored.updatedAt).toBe(3)
  })

  it('a non-object payload still fails the write and touches nothing', async () => {
    seedPreferences({ name: 'Tester', updatedAt: 1 })

    const result = await handlerFails('["not", "an", "object"]')
    expect(result.success).toBe(false)
    expect(storedPreferences()).toEqual({ name: 'Tester', updatedAt: 1 })
  })

  it('malformed JSON fails the write', async () => {
    const result = await handlerFails('{not json')
    expect(result.success).toBe(false)
    expect(result.error).toBeTruthy()
  })

  it('a CORRUPT stored file refuses the merge write instead of replacing it (review-C)', async () => {
    // loadPreferences() alone would swallow this as {} and let the merge
    // degrade into a whole-file replacement of the garbage — the handler must
    // fail the write and leave the file untouched instead.
    writeFileSync(preferencesPath, '{ this is not json at all', 'utf-8')

    const result = await write({ name: '王工', updatedAt: 42 })
    expect(result.success).toBe(false)
    expect(result.error).toContain('unreadable or corrupt')

    // The corrupt file was NOT overwritten with the merged object.
    expect(readFileSync(preferencesPath, 'utf-8')).toBe('{ this is not json at all')
  })

  /** Call the handler with a RAW string payload (bypassing write()'s JSON.stringify). */
  async function handlerFails(raw: string): Promise<{ success: boolean; error?: string }> {
    const handler = server.handlers.get(RPC_CHANNELS.preferences.WRITE)
    expect(handler).toBeTruthy()
    return await handler!(ctx, raw as never) as { success: boolean; error?: string }
  }
})
