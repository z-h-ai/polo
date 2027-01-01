/**
 * POO-503 (PA-RUN 收尾) — the automations_* VISIBLE-FACE derivation chain:
 *
 *   host stamps getProjectAutomationsFn (the delegation facade)
 *     → sessionAllowsProjectAutomations(sessionId)
 *     → deriveSessionAllowProjectAutomations / cache key
 *     → getSessionScopedTools() (this file) and
 *       PiAgent.buildSessionToolDefs() (Pi describe below)
 *     → getSessionToolDefs({ allowProjectAutomations }) filter
 *
 * The Claude adapter's returned MCP server is opaque (the SDK re-registers
 * every tool per server instance, so cached-vs-rebuilt is not observable
 * through it) — hence the exported pure derivation + cache-key seams, and the
 * registered-tools presence check. The Pi assertions ride the plain proxy
 * defs buildSessionToolDefs returns (same approach as
 * pi-on-demand-tools.test.ts — a constructed agent, no subprocess).
 */
import { describe, expect, it, beforeEach } from 'bun:test'
import {
  deriveSessionAllowProjectAutomations,
  registerSessionScopedToolCallbacks,
  unregisterSessionScopedToolCallbacks,
  getSessionScopedTools,
} from '../session-scoped-tools.ts'
import { sessionScopedToolsCacheKey } from '../session-scoped-tools.ts'
import { createMockBackendConfig, createMockWorkspace } from './test-utils.ts'

const { PiAgent } = await import('../pi-agent.ts')

const AUTOMATIONS_TOOLS = ['automations_create', 'automations_update', 'automations_set_enabled'] as const
const PREFIXED_AUTOMATIONS_TOOLS = AUTOMATIONS_TOOLS.map((n) => `mcp__session__${n}`)
const OWNER = 'pa-visibility-owner'

/** The installed SDK version keeps the registered tools on
 * `instance._registeredTools` keyed by tool name (same seam as
 * assistant-host-tools-routing.test.ts). */
function registeredTools(server: unknown): Record<string, unknown> {
  const instance = (server as { instance?: { _registeredTools?: Record<string, unknown> } }).instance
  return instance?._registeredTools ?? {}
}

/** Fixed baseline parts — every key comparison below varies ONE field. */
function keyParts(overrides: Partial<Parameters<typeof sessionScopedToolsCacheKey>[0]> = {}): Parameters<typeof sessionScopedToolsCacheKey>[0] {
  return {
    sessionId: 'pa-visibility-claude',
    sessionPath: '/tmp/pa-visibility-ws/sessions/pa-visibility-claude',
    allowRequestUserInput: false,
    allowRenderUi: false,
    allowGenerateApp: false,
    allowGoalUpdate: false,
    allowProjectContext: false,
    allowFeishuConnectorTools: false,
    allowDingtalkConnectorTools: false,
    allowWecomConnectorTools: false,
    projectFilesWritable: true,
    allowFileEditAt: false,
    allowProjectAutomations: false,
    allowHostTools: false,
    allowDelegate: false,
    allowChatFileSend: false,
    allowPlanModeRequest: false,
    allowPoloCapabilities: false,
    allowMemoryTools: false,
    renderUiCatalogKey: 'stat-card',
    // POO-614: the roster key part (delegate unarmed in this fixture → '').
    officialSubAgentsKey: '',
    ...overrides,
  }
}

describe('automations visibility derivation (POO-503, Claude adapter seam)', () => {
  const sessionId = 'pa-visibility-claude'

  beforeEach(() => {
    unregisterSessionScopedToolCallbacks(sessionId)
  })

  it('an unstamped session derives false (an automation-run conversation, no facade)', () => {
    expect(deriveSessionAllowProjectAutomations(undefined, sessionId)).toBe(false)
    expect(deriveSessionAllowProjectAutomations(undefined, 'never-registered-session')).toBe(false)
  })

  it('a session the host stamped a facade on derives true', () => {
    registerSessionScopedToolCallbacks(sessionId, { getProjectAutomationsFn: () => null }, OWNER)
    expect(deriveSessionAllowProjectAutomations(undefined, sessionId)).toBe(true)
  })

  it('an explicit allowProjectAutomations option overrides the derivation', () => {
    registerSessionScopedToolCallbacks(sessionId, { getProjectAutomationsFn: () => null }, OWNER)
    // Stamped, explicit false — the option wins over the registry.
    expect(deriveSessionAllowProjectAutomations(false, sessionId)).toBe(false)
    // Unstamped, explicit true — same.
    expect(deriveSessionAllowProjectAutomations(true, 'never-registered-session')).toBe(true)
  })

  it('unstamped vs stamped builds of the SAME session compute different cache keys', () => {
    // The derivation rides the key (pa-0/pa-1 segment): a facade stamped
    // between two builds must never share the pre-stamp toolset bucket.
    const unstamped = deriveSessionAllowProjectAutomations(undefined, sessionId)
    registerSessionScopedToolCallbacks(sessionId, { getProjectAutomationsFn: () => null }, OWNER)
    const stamped = deriveSessionAllowProjectAutomations(undefined, sessionId)
    expect(stamped).toBe(true)

    const unstampedKey = sessionScopedToolsCacheKey(keyParts({ allowProjectAutomations: unstamped }))
    const stampedKey = sessionScopedToolsCacheKey(keyParts({ allowProjectAutomations: stamped }))
    expect(unstampedKey).toContain('::pa-0::')
    expect(stampedKey).toContain('::pa-1::')
    expect(unstampedKey).not.toBe(stampedKey)
  })

  it('identical parts compute an identical cache key (the derivation is the only pa flip)', () => {
    const a = sessionScopedToolsCacheKey(keyParts())
    const b = sessionScopedToolsCacheKey(keyParts())
    expect(a).toBe(b)
  })

  it('the toolset assembled for a stamped session registers all three automations tools', () => {
    registerSessionScopedToolCallbacks(sessionId, { getProjectAutomationsFn: () => null }, OWNER)
    const tools = registeredTools(getSessionScopedTools(sessionId, '/tmp/pa-visibility-ws', 'pa-visibility-ws'))
    for (const name of AUTOMATIONS_TOOLS) {
      expect(tools[name]).toBeDefined()
    }
  })

  it('an UNSTAMPED session registers NO automations tools in the Claude adapter toolset (POO-503 review fix)', () => {
    // Regression guard: the backend-executed registration loop used to push
    // the three defs unconditionally (they are `handler: null` in the
    // registry, so the def-list filter never excluded them). The registered
    // tools are the observable face of the returned MCP server.
    const tools = registeredTools(getSessionScopedTools(sessionId, '/tmp/pa-visibility-ws', 'pa-visibility-ws'))
    for (const name of AUTOMATIONS_TOOLS) {
      expect(tools[name]).toBeUndefined()
    }
  })
})

describe('Pi backend: buildSessionToolDefs omits automations_* without the facade (POO-503)', () => {
  const sessionId = 'pa-visibility-pi'

  beforeEach(() => {
    unregisterSessionScopedToolCallbacks(sessionId)
  })

  function makeAgent(): { buildSessionToolDefs: () => Array<{ name: string }> } {
    const config = createMockBackendConfig({
      provider: 'pi' as any,
      model: '',
      isHeadless: true,
      workspace: createMockWorkspace({ rootPath: '/tmp/pi-pa-visibility' }),
      session: {
        id: sessionId,
        workspaceRootPath: '/tmp/pi-pa-visibility',
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      } as any,
    })
    const agent = new PiAgent(config)
    return agent as unknown as { buildSessionToolDefs: () => Array<{ name: string }> }
  }

  it('an unstamped session (an automation-run conversation) gets NO automations tools', () => {
    const names = new Set(makeAgent().buildSessionToolDefs().map((d) => d.name))
    for (const name of PREFIXED_AUTOMATIONS_TOOLS) {
      expect(names.has(name)).toBe(false)
    }
  })

  it('a stamped session keeps all three automations tools', () => {
    registerSessionScopedToolCallbacks(sessionId, { getProjectAutomationsFn: () => null }, OWNER)
    const names = new Set(makeAgent().buildSessionToolDefs().map((d) => d.name))
    for (const name of PREFIXED_AUTOMATIONS_TOOLS) {
      expect(names.has(name)).toBe(true)
    }
  })

  it('stamping the facade flips the visible face WITHOUT rebuilding the agent', () => {
    // The registry is read per buildSessionToolDefs call, so a facade stamped
    // after agent construction is picked up by the next registration.
    const agent = makeAgent()
    expect(new Set(agent.buildSessionToolDefs().map((d) => d.name)).has('mcp__session__automations_create')).toBe(false)
    registerSessionScopedToolCallbacks(sessionId, { getProjectAutomationsFn: () => null }, OWNER)
    expect(new Set(agent.buildSessionToolDefs().map((d) => d.name)).has('mcp__session__automations_create')).toBe(true)
  })
})
