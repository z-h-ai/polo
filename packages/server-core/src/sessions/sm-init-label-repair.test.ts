import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionManager } from './SessionManager.ts'
import { readSessionHeader } from '@polo-ai/shared/sessions/jsonl.ts'
import { loadLabelConfig, loadLabelConfigReadOnly, saveLabelConfig } from '@polo-ai/shared/labels/storage'
import { generateLabelId } from '@polo-ai/shared/labels/id'

/**
 * POO-523: SessionManager.initialize() must run repairLegacyLabelIds for
 * every runtime workspace in the DEFAULT profile (after the POO-363
 * migration, before session restore), covering BOTH session stores — the
 * personal {workspace}/sessions/ root AND {workspace}/project-sessions/
 * {projectId}/sessions/ (the omission of the latter is what sank the POO-510
 * hot fix). In the 'cli-one-shot' profile a CLI execution consumes a
 * snapshot and must not touch the shared label config or session records.
 * Template: task-pubsub.test.ts's initialize test — a real initialize() with
 * the unrelated auth/watcher/scheduler services stubbed.
 */

let root: string
let workspace: { id: string; slug: string; name: string; rootPath: string; createdAt: number }
const PERSONAL_FILE = () => join(root, 'sessions', 'personal-1', 'session.jsonl')
const PROJECT_FILE = () => join(root, 'project-sessions', 'proj-1', 'sessions', 'project-1', 'session.jsonl')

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

function writeSessionFile(sessionFile: string, header: Record<string, unknown>, messageLines: string[]): void {
  mkdirSync(join(sessionFile, '..'), { recursive: true })
  writeFileSync(sessionFile, JSON.stringify(header) + '\n' + messageLines.join('\n') + '\n', 'utf-8')
}

/** Legacy workspace: one empty-id label, referenced from BOTH session stores. */
function seedLegacyWorkspace(): string {
  saveLabelConfig(root, {
    version: 1,
    labels: [
      { id: 'bug', name: 'Bug' },
      { id: '', name: '已完成' },
    ],
  })
  writeSessionFile(PERSONAL_FILE(), {
    id: 'personal-1',
    name: 'Personal',
    labels: ['', '::重要', 'bug'],
  }, [JSON.stringify({ type: 'user', content: 'hello' })])
  writeSessionFile(PROJECT_FILE(), {
    id: 'project-1',
    name: 'Project',
    labels: ['', 'bug'],
  }, [JSON.stringify({ type: 'user', content: 'world' })])
  return generateLabelId('已完成', new Set(['bug']))
}

test('initialize (default) repairs the empty label id across both session stores', async () => {
  const expectedId = seedLegacyWorkspace()
  expect(expectedId.startsWith('u-')).toBe(true)

  const sm = makeManager('default')
  try {
    await sm.initialize()

    const config = loadLabelConfigReadOnly(root)
    expect(config!.labels.find(l => l.name === '已完成')!.id).toBe(expectedId)
    expect(config!.labels.find(l => l.id === 'bug')).toBeDefined()

    expect(readSessionHeader(PERSONAL_FILE())!.labels).toEqual([expectedId, `${expectedId}::重要`, 'bug'])
    expect(readSessionHeader(PROJECT_FILE())!.labels).toEqual([expectedId, 'bug'])
  } finally {
    await disposeTaskManagers(sm)
  }
})

test('initialize (cli-one-shot) leaves the label config and session records untouched', async () => {
  seedLegacyWorkspace()
  const configPath = join(root, 'labels', 'config.json')
  const personalFile = PERSONAL_FILE()
  const projectFile = PROJECT_FILE()
  const before = new Map([
    [configPath, { content: readFileSync(configPath, 'utf-8'), mtimeMs: statSync(configPath).mtimeMs }],
    [personalFile, { content: readFileSync(personalFile, 'utf-8'), mtimeMs: statSync(personalFile).mtimeMs }],
    [projectFile, { content: readFileSync(projectFile, 'utf-8'), mtimeMs: statSync(projectFile).mtimeMs }],
  ])

  const sm = makeManager('cli-one-shot')
  try {
    await sm.initialize()

    for (const [path, snapshot] of before) {
      expect(readFileSync(path, 'utf-8')).toBe(snapshot.content)
      expect(statSync(path).mtimeMs).toBe(snapshot.mtimeMs)
    }
    expect(loadLabelConfig(root).labels.find(l => l.name === '已完成')!.id).toBe('')
  } finally {
    await disposeTaskManagers(sm)
  }
})
