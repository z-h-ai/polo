import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { getSessionFilePath, writeSessionJsonl, type StoredSession } from '@polo-ai/shared/sessions'

// SessionManager's import graph reads the stored config at module load.
// Redirect POLO_AI_CONFIG_DIR to a throwaway dir BEFORE the dynamic imports
// below so these tests never touch the user's real configuration (same
// pattern as project-model-context.acceptance.test.ts).
const configRoot = mkdtempSync(join(tmpdir(), 'poos435-managed-session-config-'))
copyFileSync(
  join(import.meta.dir, '..', '..', '..', '..', 'apps', 'electron', 'resources', 'config-defaults.json'),
  join(configRoot, 'config-defaults.json'),
)
// updateStoredConfig (setAdminThinkingPolicy) needs an existing config.json
// with a workspaces array — seed the minimal shape ensureConfigDir would
// produce on first run.
writeFileSync(join(configRoot, 'config.json'), JSON.stringify({ workspaces: [] }))
process.env.POLO_AI_CONFIG_DIR = configRoot

const { createManagedSession, SessionManager } = await import('./SessionManager.ts')
const { setAdminThinkingPolicy } = await import('@polo-ai/shared/config')

const workspaceRoot = mkdtempSync(join(tmpdir(), 'poos435-managed-session-ws-'))
const workspace = {
  id: 'ws_test',
  name: 'Test Workspace',
  rootPath: workspaceRoot,
  createdAt: Date.now(),
}

describe('createManagedSession', () => {
  afterEach(() => {
    setAdminThinkingPolicy(undefined)
  })

  it('discards the legacy default (stored think → medium without origin) on restore', () => {
    // Review M3: the pre-POO-435 behavior asserted that the normalized
    // 'medium' SURVIVED the load. 'medium' was the old built-in default and
    // no UI could set it deliberately (POL-48), so it now counts as
    // "unspecified" and is dropped — the first agent build re-resolves it
    // under the current rules.
    const managed = createManagedSession({
      id: 'session_legacy',
      thinkingLevel: 'think' as any,
    }, workspace as any)

    expect(managed.thinkingLevel).toBeUndefined()
  })

  it('discards a stored legacy medium without origin (old-version record)', () => {
    const managed = createManagedSession({
      id: 'session_legacy_medium',
      thinkingLevel: 'medium',
    }, workspace as any)

    expect(managed.thinkingLevel).toBeUndefined()
  })

  it('keeps a caller-owned record (origin caller + override) exactly as stored', () => {
    // Review M1 (a): a record written by this version with a caller override
    // restores as caller-owned — the stored level is kept, the override is
    // restored, and the level does NOT re-resolve.
    const managed = createManagedSession({
      id: 'session_caller',
      thinkingLevel: 'high',
      thinkingLevelOverride: 'high',
      thinkingLevelOrigin: 'caller',
    }, workspace as any)

    expect(managed.thinkingLevel).toBe('high')
    expect(managed.thinkingLevelOverride).toBe('high')
    expect(managed.thinkingLevelOrigin).toBe('caller')
    expect(managed.thinkingLevelDerivedFromPolicy).toBe(false)
  })

  it('marks a policy-origin record for re-resolution instead of freezing it', () => {
    // Review M1 (b): a policy-derived record restores as re-resolvable —
    // the stored level stays until the rules recompute it (policy change or
    // agent build), but the session is NOT frozen as legacy.
    const managed = createManagedSession({
      id: 'session_policy',
      thinkingLevel: 'xhigh',
      thinkingLevelOrigin: 'policy',
    }, workspace as any)

    expect(managed.thinkingLevel).toBe('xhigh')
    expect(managed.thinkingLevelDerivedFromPolicy).toBe(true)
  })

  it('drops invalid thinking levels together with their origin and override', () => {
    const managed = createManagedSession({
      id: 'session_invalid',
      thinkingLevel: 'ultra' as any,
      thinkingLevelOrigin: 'policy',
      thinkingLevelOverride: 'ultra' as any,
    }, workspace as any)

    expect(managed.thinkingLevel).toBeUndefined()
    expect(managed.thinkingLevelOrigin).toBeUndefined()
    expect(managed.thinkingLevelOverride).toBeUndefined()
  })
})

/**
 * Review M1/M3 restart loop: sessions hydrated from disk (the pre-fix bug
 * froze every hydrated session as legacy) must follow a backend policy
 * change according to the PERSISTED origin of their stored level.
 */
describe('applyThinkingPolicyChange across a restart', () => {
  let sm: InstanceType<typeof SessionManager>

  beforeEach(() => {
    sm = new SessionManager()
  })

  afterEach(async () => {
    setAdminThinkingPolicy(undefined)
    await sm.flushAllSessions().catch(() => {})
    rmSync(join(workspaceRoot, 'sessions'), { recursive: true, force: true })
  })

  /** Seed a session JSONL as a previous app run wrote it, then register it
   *  in the SessionManager exactly like the restart hydration does. */
  function seedHydratedSession(
    sessionId: string,
    headerFields: Partial<StoredSession>,
  ) {
    const filePath = getSessionFilePath(workspaceRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored: StoredSession = {
      id: sessionId,
      workspaceRootPath: workspaceRoot,
      name: 'seeded',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [],
      ...headerFields,
    } as StoredSession
    writeSessionJsonl(filePath, stored)

    const managed = createManagedSession(
      {
        id: sessionId,
        name: stored.name,
        thinkingLevel: stored.thinkingLevel,
        thinkingLevelOverride: stored.thinkingLevelOverride,
        thinkingLevelOrigin: stored.thinkingLevelOrigin,
      },
      workspace as any,
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    return managed
  }

  function readDiskHeader(sessionId: string): Record<string, unknown> {
    const path = getSessionFilePath(workspaceRoot, sessionId)
    if (!existsSync(path)) return {}
    return JSON.parse(readFileSync(path, 'utf-8').split('\n')[0]!)
  }

  it('(a) a caller-owned record keeps its level while the policy still allows the override', () => {
    setAdminThinkingPolicy({ version: 1, defaultLevel: 'low', callerOverride: 'allowed', callerAllowedLevels: ['high'] })
    const managed = seedHydratedSession('restart-caller', {
      thinkingLevel: 'high',
      thinkingLevelOverride: 'high',
      thinkingLevelOrigin: 'caller',
    })

    // The policy changed (different default) but still allows the caller's
    // level — the override keeps its caller-owned semantics (never silently
    // downgraded here).
    setAdminThinkingPolicy({ version: 1, defaultLevel: 'xhigh', callerOverride: 'allowed', callerAllowedLevels: ['high'] })
    sm.applyThinkingPolicyChange()

    expect(managed.thinkingLevel).toBe('high')
    expect(managed.thinkingLevelOverride).toBe('high')
    expect(managed.thinkingLevelOrigin).toBe('caller')
  })

  it('(b) a policy-derived record is recomputed from the new policy', async () => {
    setAdminThinkingPolicy({ version: 1, defaultLevel: 'xhigh' })
    const managed = seedHydratedSession('restart-policy', {
      thinkingLevel: 'xhigh',
      thinkingLevelOrigin: 'policy',
    })

    // The backend policy changed while the app was down (or while the
    // session sat open after a restart) — the hydrated session must follow.
    setAdminThinkingPolicy({ version: 1, defaultLevel: 'low' })
    sm.applyThinkingPolicyChange()
    await sm.flushAllSessions()

    expect(managed.thinkingLevel).toBe('low')
    expect(managed.thinkingLevelOrigin).toBe('policy')
    // The recomputed level AND its origin are persisted for the next restart.
    const header = readDiskHeader('restart-policy')
    expect(header.thinkingLevel).toBe('low')
    expect(header.thinkingLevelOrigin).toBe('policy')
  })

  it('(c) an old-version record (stored medium, no origin) re-resolves as legacy default', async () => {
    setAdminThinkingPolicy({ version: 1, defaultLevel: 'low' })
    const managed = seedHydratedSession('restart-legacy', {
      thinkingLevel: 'medium',
    })

    sm.applyThinkingPolicyChange()
    await sm.flushAllSessions()

    expect(managed.thinkingLevel).toBe('low')
    const header = readDiskHeader('restart-legacy')
    expect(header.thinkingLevel).toBe('low')
  })

  it('a legacy non-medium stored level without origin stays frozen (plan decision)', () => {
    setAdminThinkingPolicy({ version: 1, defaultLevel: 'low' })
    const managed = seedHydratedSession('restart-legacy-off', {
      thinkingLevel: 'off',
    })

    sm.applyThinkingPolicyChange()

    // Only 'medium' counts as the old default; a deliberately stored legacy
    // level (e.g. 'off') is preserved as-is per the card plan.
    expect(managed.thinkingLevel).toBe('off')
  })

  it('setSessionThinkingLevel does NOT record a denied override (review L2)', () => {
    // Default policy: callerOverride denied. The requested level must not
    // flip the session to caller-owned (frozen) — the effective level stays
    // the policy's.
    setAdminThinkingPolicy({ version: 1, defaultLevel: 'low' })
    const managed = seedHydratedSession('override-denied', {
      thinkingLevel: 'low',
      thinkingLevelOrigin: 'policy',
    })

    sm.setSessionThinkingLevel('override-denied', 'xhigh')

    expect(managed.thinkingLevelOverride).toBeUndefined()
    expect(managed.thinkingLevel).toBe('low')
    expect(managed.thinkingLevelOrigin).toBe('policy')
    expect(managed.thinkingLevelDerivedFromPolicy).toBe(true)
  })

  it('setSessionThinkingLevel records an allowed override as caller-owned (review L2)', () => {
    setAdminThinkingPolicy({
      version: 1,
      defaultLevel: 'low',
      callerOverride: 'allowed',
      callerAllowedLevels: ['xhigh'],
    })
    const managed = seedHydratedSession('override-allowed', {
      thinkingLevel: 'low',
      thinkingLevelOrigin: 'policy',
    })

    sm.setSessionThinkingLevel('override-allowed', 'xhigh')

    expect(managed.thinkingLevelOverride).toBe('xhigh')
    expect(managed.thinkingLevel).toBe('xhigh')
    expect(managed.thinkingLevelOrigin).toBe('caller')
    expect(managed.thinkingLevelDerivedFromPolicy).toBe(false)
  })

  it('an override the new policy DISALLOWS is dropped and the session follows the policy (review R10)', async () => {
    // Recorded under an earlier policy that allowed 'high'; the narrowed
    // policy no longer does. The stale override must not freeze the session.
    setAdminThinkingPolicy({ version: 1, defaultLevel: 'max', callerOverride: 'allowed', callerAllowedLevels: ['high', 'xhigh'] })
    const managed = seedHydratedSession('restart-stale-override', {
      thinkingLevel: 'high',
      thinkingLevelOverride: 'high',
      thinkingLevelOrigin: 'caller',
    })

    setAdminThinkingPolicy({ version: 1, defaultLevel: 'max', callerAllowedLevels: ['low'] })
    sm.applyThinkingPolicyChange()
    await sm.flushAllSessions()

    expect(managed.thinkingLevelOverride).toBeUndefined()
    expect(managed.thinkingLevel).toBe('max')
    expect(managed.thinkingLevelOrigin).toBe('policy')
    expect(managed.thinkingLevelDerivedFromPolicy).toBe(true)
    const header = readDiskHeader('restart-stale-override')
    expect(header.thinkingLevel).toBe('max')
    expect(header.thinkingLevelOrigin).toBe('policy')
    expect(header.thinkingLevelOverride).toBeUndefined()

    // A later agent-build recompute must NOT resurrect the stale override.
    const next = (sm as unknown as { resolveSessionThinkingLevelForAgent: (m: unknown, modelId: string) => string })
      .resolveSessionThinkingLevelForAgent(managed, 'deepseek-flash')
    expect(next).toBe('max')
    expect(managed.thinkingLevelOverride).toBeUndefined()
    expect(managed.thinkingLevelOrigin).toBe('policy')
  })

  it('a fresh agent build drops an override the CURRENT policy disallows (policy changed while the app was down, review F4)', () => {
    // Hydration runs under the OLD policy, so the override restores as
    // caller-owned; the narrowed policy only reaches the session through the
    // FIRST agent build — which must re-resolve instead of keeping the
    // stale stored level.
    setAdminThinkingPolicy({ version: 1, defaultLevel: 'max', callerOverride: 'allowed', callerAllowedLevels: ['high', 'xhigh'] })
    const managed = seedHydratedSession('restart-agent-build-stale-override', {
      thinkingLevel: 'high',
      thinkingLevelOverride: 'high',
      thinkingLevelOrigin: 'caller',
    })

    setAdminThinkingPolicy({ version: 1, defaultLevel: 'max', callerAllowedLevels: ['low'] })
    const next = (sm as unknown as { resolveSessionThinkingLevelForAgent: (m: unknown, modelId: string) => string })
      .resolveSessionThinkingLevelForAgent(managed, 'deepseek-flash')

    expect(next).toBe('max')
    expect(managed.thinkingLevelOverride).toBeUndefined()
    expect(managed.thinkingLevelOrigin).toBe('policy')
  })

  it('an override the new policy still allows keeps its caller-owned level (review R10 guard)', () => {
    setAdminThinkingPolicy({ version: 1, defaultLevel: 'low', callerOverride: 'allowed', callerAllowedLevels: ['high'] })
    const managed = seedHydratedSession('restart-allowed-override', {
      thinkingLevel: 'high',
      thinkingLevelOverride: 'high',
      thinkingLevelOrigin: 'caller',
    })

    setAdminThinkingPolicy({ version: 1, defaultLevel: 'xhigh', callerOverride: 'allowed', callerAllowedLevels: ['high'] })
    sm.applyThinkingPolicyChange()

    expect(managed.thinkingLevel).toBe('high')
    expect(managed.thinkingLevelOverride).toBe('high')
    expect(managed.thinkingLevelOrigin).toBe('caller')
  })
})
