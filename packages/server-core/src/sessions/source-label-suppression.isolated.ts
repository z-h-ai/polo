import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import type { StoredSession } from '@polo-ai/shared/sessions'
import { findLabelBySourceTag, SOURCE_LABEL_PRESETS } from '@polo-ai/shared/labels'
import { loadLabelConfig } from '@polo-ai/shared/labels/storage'
import { getSessionFilePath, writeSessionJsonl } from '@polo-ai/shared/sessions'
import { createManagedSession, SessionManager } from './SessionManager.ts'
import {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../handlers/rpc/trusted-product-space-account'

// POO-514 V4 (ROUTE-13): the four protected SOURCE presets stamp onto
// sessions that receive messaging traffic (ensureSourceLabel), the user can
// still remove them (setSessionLabels keeps its replace semantics), and a
// removed source label is RECORDED as a suppression so the front desk never
// auto-restamps it on that session — until the user explicitly re-adds it.
// ROUTE-13's project assertion: the sidebar's label view lists the stamped
// session within its project, and never another project's.

const accountA = 'account-a'
const enterpriseSpaceId = 'space-ent'
const workspaceId = 'ws_source_label'

type ManagedRecord = ReturnType<typeof createManagedSession>

describe('source label stamping + suppression (POO-514 V4, ROUTE-13)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }

  const feishuLabelId = (): string => {
    const label = findLabelBySourceTag(loadLabelConfig(tmpRoot).labels, 'feishu')
    if (!label) throw new Error('feishu preset missing — seeding failed')
    return label.id
  }

  const userLabelId = (): string => {
    // An ordinary (non-source) label the test controls directly.
    const config = loadLabelConfig(tmpRoot)
    let label = config.labels.find(l => l.id === 'bugs')
    if (!label) {
      config.labels.push({ id: 'bugs', name: 'Bugs' })
      label = config.labels.find(l => l.id === 'bugs')!
      // Direct file write via the same store (bypasses createLabel to keep
      // the label tree hand-controlled).
      const { saveLabelConfig } = require('@polo-ai/shared/labels/storage') as typeof import('@polo-ai/shared/labels/storage')
      saveLabelConfig(tmpRoot, config)
    }
    return label.id
  }

  function seedManaged(input: { id: string; labels?: string[]; projectId?: string }): ManagedRecord {
    const stored = {
      id: input.id,
      workspaceRootPath: input.projectId ? join(tmpRoot, 'projects', input.projectId) : tmpRoot,
      name: input.id,
      sessionStatus: 'todo',
      labels: input.labels ?? [],
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      productSpaceId: enterpriseSpaceId,
      accountId: accountA,
      projectId: input.projectId,
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
    } as unknown as StoredSession
    const managed = createManagedSession(stored as never, workspace as never, {
      messagesLoaded: true,
      messages: [] as never,
    })
    ;(sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.set(input.id, managed)
    return managed
  }

  function managedById(id: string): ManagedRecord {
    const managed = (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.get(id)
    if (!managed) throw new Error(`seed missing: ${id}`)
    return managed
  }

  function persistedHeader(id: string): Record<string, unknown> {
    const path = getSessionFilePath(tmpRoot, id)
    expect(existsSync(path)).toBe(true)
    const lines = readFileSync(path, 'utf-8').split('\n').filter(Boolean)
    return JSON.parse(lines[0]!) as Record<string, unknown>
  }

  function toolCallbacks(sourceId: string): Record<string, (...args: unknown[]) => unknown> {
    return (sm as unknown as {
      buildManagedSessionToolCallbacks(m: ManagedRecord): Record<string, (...args: unknown[]) => unknown>
    }).buildManagedSessionToolCallbacks(managedById(sourceId))
  }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-source-label-'))
    resetProductSpaceExecutionRegistryForTests()
    setTrustedProductSpaceAccountProvider(async () => accountA)
    setSyncTrustedProductSpaceAccountId(accountA)
    setRuntimeActiveProductSpaceAccount(accountA)
    setRuntimeActiveProductSpace(enterpriseSpaceId, 'enterprise')
    workspace = { id: workspaceId, name: 'SourceLabel Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    // First load seeds the four source presets (V3) into the temp workspace.
    loadLabelConfig(tmpRoot)
    expect(SOURCE_LABEL_PRESETS.every(preset => findLabelBySourceTag(loadLabelConfig(tmpRoot).labels, preset.sourceTag))).toBe(true)
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
    resetProductSpaceExecutionRegistryForTests()
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(null)
  })

  it('ensureSourceLabel stamps the preset label; removing it records the suppression and blocks re-stamping', async () => {
    const session = seedManaged({ id: 's1' })
    const feishu = feishuLabelId()

    // 消息进会话 → 打「飞书」.
    await sm.ensureSourceLabel('s1', 'feishu')
    expect(managedById('s1').labels).toEqual([feishu])

    // 手动摘掉（整体替换语义）→ 记入抑制，同源不再自动补上。
    await sm.setSessionLabels('s1', [])
    expect(managedById('s1').labels).toEqual([])
    expect(managedById('s1').sourceLabelSuppressed).toEqual(['feishu'])

    await sm.ensureSourceLabel('s1', 'feishu')
    expect(managedById('s1').labels).toEqual([])
    expect(managedById('s1').sourceLabelSuppressed).toEqual(['feishu'])
  })

  it('re-adding the source label lifts the suppression (explicit intent wins)', async () => {
    const session = seedManaged({ id: 's2' })
    const feishu = feishuLabelId()

    await sm.ensureSourceLabel('s2', 'feishu')
    await sm.setSessionLabels('s2', [])
    expect(managedById('s2').sourceLabelSuppressed).toEqual(['feishu'])

    // Explicitly re-adding lifts the suppression…
    await sm.setSessionLabels('s2', [feishu])
    expect(managedById('s2').sourceLabelSuppressed).toEqual([])
    expect(managedById('s2').labels).toEqual([feishu])
    // …and later removals re-suppress (each manual removal is intent).
    await sm.setSessionLabels('s2', [])
    await sm.ensureSourceLabel('s2', 'feishu')
    expect(managedById('s2').labels).toEqual([])
    expect(managedById('s2').sourceLabelSuppressed).toEqual(['feishu'])
  })

  it('removing an ordinary label records NO suppression; ensureSourceLabel still works', async () => {
    const session = seedManaged({ id: 's3', labels: [userLabelId()] })
    const feishu = feishuLabelId()

    await sm.setSessionLabels('s3', [])
    expect(managedById('s3').sourceLabelSuppressed ?? []).toEqual([])

    await sm.ensureSourceLabel('s3', 'feishu')
    expect(managedById('s3').labels).toEqual([feishu])
  })

  it('each source suppresses independently (微信摘掉不影响飞书补标)', async () => {
    const session = seedManaged({ id: 's4' })
    const feishu = feishuLabelId()
    const wechat = findLabelBySourceTag(loadLabelConfig(tmpRoot).labels, 'wechat')!.id

    await sm.ensureSourceLabel('s4', 'feishu')
    await sm.ensureSourceLabel('s4', 'wechat')
    expect(managedById('s4').labels).toEqual([feishu, wechat])

    await sm.setSessionLabels('s4', [feishu])
    expect(managedById('s4').sourceLabelSuppressed).toEqual(['wechat'])

    // feishu unaffected by the wechat suppression.
    await sm.ensureSourceLabel('s4', 'feishu')
    expect(managedById('s4').labels).toEqual([feishu])
    // wechat stays blocked.
    await sm.ensureSourceLabel('s4', 'wechat')
    expect(managedById('s4').labels).toEqual([feishu])
  })

  it('ensureSourceLabel is idempotent and no-ops on unknown tags or missing sessions', async () => {
    seedManaged({ id: 's5' })
    const feishu = feishuLabelId()

    await sm.ensureSourceLabel('s5', 'feishu')
    await sm.ensureSourceLabel('s5', 'feishu')
    expect(managedById('s5').labels).toEqual([feishu])

    // Unknown source tag (not one of the four presets) — honest no-op.
    await sm.ensureSourceLabel('s5', 'telegram')
    expect(managedById('s5').labels).toEqual([feishu])

    // Missing session — no throw.
    await expect(sm.ensureSourceLabel('no-such-session', 'feishu')).resolves.toBeUndefined()
  })

  it('the suppression rides the persisted session header', async () => {
    seedManaged({ id: 's6', labels: [feishuLabelId()] })
    // Give the header a file so flushSession has something to rewrite.
    mkdirSync(dirname(getSessionFilePath(tmpRoot, 's6')), { recursive: true })
    writeSessionJsonl(getSessionFilePath(tmpRoot, 's6'), {
      id: 's6',
      workspaceRootPath: tmpRoot,
      name: 's6',
      labels: [feishuLabelId()],
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      productSpaceId: enterpriseSpaceId,
      accountId: accountA,
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
    } as unknown as StoredSession)

    await sm.setSessionLabels('s6', [])
    const header = persistedHeader('s6')
    expect(header.sourceLabelSuppressed).toEqual(['feishu'])
  })

  it('ROUTE-13 项目视图过滤断言: the stamped session lists under the source label inside its project; other projects do not leak', async () => {
    seedManaged({ id: 'pa-1', projectId: 'proj-a' })
    seedManaged({ id: 'pa-2', projectId: 'proj-a' })
    seedManaged({ id: 'pb-1', projectId: 'proj-b' })
    const feishu = feishuLabelId()

    await sm.ensureSourceLabel('pa-1', 'feishu')
    await sm.ensureSourceLabel('pb-1', 'feishu')

    // From a proj-a session: the label view lists ONLY its own project's
    // stamped session.
    const listing = toolCallbacks('pa-2').listSessionsFn({ label: feishu }) as {
      total: number
      sessions: Array<{ id: string }>
    }
    expect(listing.sessions.map(s => s.id)).toEqual(['pa-1'])

    // Same from proj-b.
    const fromB = toolCallbacks('pb-1').listSessionsFn({ label: feishu }) as {
      total: number
      sessions: Array<{ id: string }>
    }
    expect(fromB.sessions.map(s => s.id)).toEqual(['pb-1'])

    // A user label filter behaves identically (the mechanism is generic).
    const bugs = userLabelId()
    await sm.setSessionLabels('pa-2', [bugs])
    const byUserLabel = toolCallbacks('pa-1').listSessionsFn({ label: bugs }) as {
      sessions: Array<{ id: string }>
    }
    expect(byUserLabel.sessions.map(s => s.id)).toEqual(['pa-2'])
  })

  it('the labels_changed event fires for stamp writes too', async () => {
    seedManaged({ id: 's7' })
    const events: Array<{ type: string; sessionId?: string; labels?: string[] }> = []
    ;(sm as unknown as { sendEvent: (event: unknown, workspaceId: string) => void }).sendEvent = (event) => {
      events.push(event as { type: string })
    }

    await sm.ensureSourceLabel('s7', 'feishu')
    expect(events.some(e => e.type === 'labels_changed' && e.sessionId === 's7')).toBe(true)
  })
})
