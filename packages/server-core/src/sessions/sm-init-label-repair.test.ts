import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionManager } from './SessionManager.ts'
import { createSession, listSessions } from '@polo-ai/shared/sessions'
import { readSessionHeader } from '@polo-ai/shared/sessions/jsonl.ts'
import { loadLabelConfig, saveLabelConfig, isValidLabelIdFormat } from '@polo-ai/shared/labels/storage'
import { generateLabelId } from '@polo-ai/shared/labels/id'

/**
 * POO-510 存活 2: SessionManager.initialize() must run repairLegacyLabelIds
 * for every runtime workspace in the DEFAULT profile (before session
 * restore), and must NOT touch the shared label config or session records in
 * the 'cli-one-shot' profile (a CLI execution consumes a snapshot and must
 * not mutate shared defaults). Template: task-pubsub.test.ts's initialize
 * test — a real initialize() with the unrelated auth/watcher/scheduler
 * services stubbed.
 */

let root: string
let workspace: { id: string; slug: string; name: string; rootPath: string; createdAt: number }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sm-init-label-repair-'))
  workspace = { id: 'ws_init_repair', slug: 'init-repair', name: 'Init Repair', rootPath: root, createdAt: 0 }
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function makeManager(profile: 'default' | 'cli-one-shot'): SessionManager {
  const sm = new SessionManager({ workspace, profile }) as unknown as {
    reinitializeAuth: () => Promise<void>
    setupConfigWatcher: (rootPath: string, id: string) => void
    setupProjectAutomationScheduler: () => void
    loadSessionsFromDisk: () => void
    taskSubscriptionManagers: Map<string, { dispose(): void }>
    initialize(): Promise<void>
  }
  // Stub the services initialize() activates that this card's wiring does not
  // involve (same spirit as task-pubsub.test.ts line 169-176).
  sm.reinitializeAuth = async () => {}
  sm.setupConfigWatcher = () => {}
  sm.setupProjectAutomationScheduler = () => {}
  sm.loadSessionsFromDisk = () => {}
  return sm as unknown as SessionManager
}

async function disposeTaskManagers(sm: SessionManager): Promise<void> {
  const managers = (sm as unknown as { taskSubscriptionManagers?: Map<string, { dispose(): void }> }).taskSubscriptionManagers
  if (managers) for (const m of managers.values()) m.dispose()
}

async function seedLegacyWorkspace(): Promise<string> {
  saveLabelConfig(root, {
    version: 1,
    labels: [
      { id: 'bug', name: 'Bug' },
      { id: '', name: '已完成' },
    ],
  })
  await createSession(root, { name: 'legacy', labels: ['', '::重要', 'bug'] })
  return generateLabelId('已完成', new Set(['bug']))
}

test('initialize (default) repairs empty label ids and migrates session entries', async () => {
  const expectedId = await seedLegacyWorkspace()
  expect(expectedId.startsWith('u-')).toBe(true)
  expect(isValidLabelIdFormat(expectedId)).toBe(true)

  const sm = makeManager('default')
  try {
    await sm.initialize()

    const config = loadLabelConfig(root)
    expect(config.labels.find(l => l.name === '已完成')!.id).toBe(expectedId)
    expect(config.labels.find(l => l.id === 'bug')).toBeDefined()

    const session = listSessions(root)[0]!
    expect(session.labels).toEqual([expectedId, `${expectedId}::重要`, 'bug'])
    const header = readSessionHeader(join(root, 'sessions', session.id, 'session.jsonl'))
    expect(header!.labels).toEqual([expectedId, `${expectedId}::重要`, 'bug'])
  } finally {
    await disposeTaskManagers(sm)
  }
})

test('initialize (cli-one-shot) leaves the label config and session records untouched', async () => {
  await seedLegacyWorkspace()
  const configPath = join(root, 'labels/config.json')
  const session = listSessions(root)[0]!
  const sessionPath = join(root, 'sessions', session.id, 'session.jsonl')
  const configBefore = { content: readFileSync(configPath, 'utf-8'), mtimeMs: statSync(configPath).mtimeMs }
  const sessionBefore = { content: readFileSync(sessionPath, 'utf-8'), mtimeMs: statSync(sessionPath).mtimeMs }

  const sm = makeManager('cli-one-shot')
  try {
    await sm.initialize()

    expect(readFileSync(configPath, 'utf-8')).toBe(configBefore.content)
    expect(statSync(configPath).mtimeMs).toBe(configBefore.mtimeMs)
    expect(readFileSync(sessionPath, 'utf-8')).toBe(sessionBefore.content)
    expect(statSync(sessionPath).mtimeMs).toBe(sessionBefore.mtimeMs)
    expect(loadLabelConfig(root).labels.find(l => l.name === '已完成')!.id).toBe('')
  } finally {
    await disposeTaskManagers(sm)
  }
})
