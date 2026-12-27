/**
 * POO-516 修复轮（P1-11 生产装配 smoke）— the reviewer's root cause:
 * 「单元测试手工接了生产胶水、生产零接线」. The V6–V16 modules existed and
 * their unit tests wired the glue by hand, while index.ts (the ONLY
 * production boot path) never called them — the reviewer proved it by
 * importing the wecom orchestrator in its never-configured state.
 *
 * This file is a TRIPWIRE over the boot path, honestly labeled as such: it
 * reads the REAL production sources and pins the wiring lines that this
 * branch is about. It cannot prove runtime behavior (that's the e2e
 * journey's job — poo486-connectors now actually runs); it proves the
 * opposite of the reviewer's finding: the configure calls EXIST in index.ts,
 * in the right boot order, and the handler glue imports what it claims.
 *
 * Isolated lane: reads source text only, no POLO_AI_CONFIG_DIR needed — but
 * kept .isolated to stay out of shared-process config-dir lanes entirely.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..', '..', '..', '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf-8')

describe('production assembly smoke (P1-11 修复轮)', () => {
  const indexTs = read('apps/electron/src/main/index.ts')

  test('index.ts configures the WECOM channel orchestrator (P1-2)', () => {
    expect(indexTs).toContain('import { configureWecomChannelOrchestrator, getWecomChannelOrchestrator }')
    expect(indexTs).toContain('configureWecomChannelOrchestrator({')
    // resolveCredentials wired — the boot restore's orphan check needs it.
    expect(indexTs).toContain('resolveCredentials: readWecomCredentials')
  })

  test('index.ts restores the WECOM channels per workspace after initializeWorkspaces (P1-2)', () => {
    expect(indexTs).toContain('.restoreChannelsForActiveSpace(workspaceId, wecomScope, credentials)')
    // Boot order: both orchestrator configure points sit AFTER
    // initializeWorkspaces (POO-486 P1-6 顺序: learn → initialize → configure
    // → restore). The configure text must come later in the file than the
    // initialize call.
    const initAt = indexTs.indexOf('messagingHandle.initializeWorkspaces(localWorkspaceIds)')
    const configureAt = indexTs.indexOf('configureWecomChannelOrchestrator({')
    const feishuConfigureAt = indexTs.indexOf('configureFeishuChannelOrchestrator({')
    expect(initAt).toBeGreaterThan(-1)
    expect(configureAt).toBeGreaterThan(initAt)
    expect(feishuConfigureAt).toBeGreaterThan(initAt)
  })

  test('index.ts configures the FEISHU orchestrator with outboundLinks (P1-9)', () => {
    const orch = read('apps/electron/src/main/connectors/feishu-channel-orchestrator.ts')
    // The bridged adapter declares the deep-link capability — without it the
    // V9 linkUrl is dropped forever (the renderer gates the link form on it).
    expect(orch).toContain('outboundLinks: true')
  })

  test('registry mirrors external adapter registration into the runtime table (P1-7)', () => {
    const registry = read('packages/messaging-gateway/src/registry.ts')
    expect(registry).toContain('setPlatformRuntime(workspaceId, state, adapter.platform, {')
    expect(registry).toContain("state: 'disconnected',")
  })

  test('front-desk handler glue is registered by the GUI handler set (V7/V8)', () => {
    const handlersIndex = read('apps/electron/src/main/handlers/index.ts')
    expect(handlersIndex).toContain('registerFirstRunHandlers(server, deps)')
    expect(handlersIndex).toContain('registerFrontDeskHandlers(server, deps)')
  })

  test('insight:start rides the real engine + scope billing + candidate ids (P1-3/5b/6)', () => {
    const firstRun = read('apps/electron/src/main/handlers/first-run.ts')
    expect(firstRun).toContain('startFirstInsightRun({')
    expect(firstRun).toContain('billingScope: scopeArg')
    expect(firstRun).toContain('candidateProjects: async () => {')
    expect(firstRun).toContain('createFeishuConnectorDataPlane()')
    expect(firstRun).not.toContain('void loadPreferences')
  })

  test('the ipc snapshot covers the front-desk channels (P1-11)', () => {
    const channels = read('packages/shared/src/protocol/channels.ts')
    for (const channel of [
      'preferences:dismissInsight',
      'messaging:pinConnectorChannel',
      'insight:start',
    ]) {
      expect(channels).toContain(`'${channel}'`)
    }
  })
})
