/**
 * POO-179 permission presentation metadata — server-core side.
 *
 * Proves the REAL guarded `agent.onPermissionRequest` wiring (guard inventory +
 * trusted-scope assert) forwards the agent-originated `canRememberForSession`
 * presentation metadata to the renderer event verbatim for true/false/missing,
 * that a stale origin publishes nothing, and that the response path validates
 * the POO-425 `persistent` option before the agent ever sees it.
 *
 * POO-425 (rule 05, plan design point a): `options.persistent === true` is
 * honored ONLY on a request whose registered `grant.project === true` —
 * anything else degrades to a session-level answer (`persistent` stripped
 * before forwarding). `publish_confirm` / `browser_action` cards reject the
 * persistent answer outright. Also covers the second unattended defense line
 * (rule 12: the three asking card types) and the pure
 * `deriveRememberedGrantScope` matrix.
 */
import { afterEach, afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../../handlers/rpc/trusted-product-space-account')
const { SessionManager, createManagedSession, deriveRememberedGrantScope } = await import('../SessionManager.ts')

const TEST_ACCOUNT_ID = 'account-poo179'
const TEST_SPACE_ID = 'space-poo179'

type PermissionRequestPayload = {
  requestId: string
  toolName: string
  command?: string
  description: string
  type?: 'bash' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval' | 'browser_action' | 'local_folder_access' | 'computer_search' | 'catastrophic_command'
  canRememberForSession?: boolean
  grant?: { session: boolean; project: boolean }
  [key: string]: unknown
}

describe('POO-179 permission presentation metadata (server-core side)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('../SessionManager').SessionManager>
  let events: Array<Record<string, unknown>>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-poo179-perm-'))
    sm = new SessionManager()
    events = []
    setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpace(TEST_SPACE_ID)
    setTrustedProductSpaceAccountProvider(async () => TEST_ACCOUNT_ID)
    sm.setEventSink(((_channel: string, _target: unknown, event: Record<string, unknown>) => {
      events.push(event)
    }) as never)
  })

  afterEach(() => {
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  afterAll(() => {
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
  })

  function buildWorkspace() {
    return {
      id: 'ws_poo179',
      name: 'Poo179 Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    } as never
  }

  function seedManaged(sessionId: string, agent?: {
    respondToPermission: (requestId: string, allowed: boolean, alwaysAllow: boolean, options?: Record<string, unknown>) => void
  }) {
    const managed = createManagedSession(
      { id: sessionId, name: 'poo179 perm session', createdAt: Date.now() },
      buildWorkspace(),
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    if (agent) {
      ;(managed as unknown as { agent: unknown }).agent = agent
    }
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    return managed
  }

  /** Install the SAME guarded wiring production uses (guard inventory + scope assert). */
  function installGuardedPermissionHandler(managed: ReturnType<typeof createManagedSession>) {
    const handler = (request: PermissionRequestPayload) => {
      ;(sm as unknown as {
        handleAgentPermissionRequest: (managed: unknown, request: PermissionRequestPayload) => void
      }).handleAgentPermissionRequest(managed, request)
    }
    return (sm as unknown as {
      guardManagedCallback: (managed: unknown, name: string, fn: (request: PermissionRequestPayload) => void) => (request: PermissionRequestPayload) => void
    }).guardManagedCallback(managed, 'agent.onPermissionRequest', handler)
  }

  function publishedPermissionRequests(): PermissionRequestPayload[] {
    return events
      .filter((event) => event.type === 'permission_request')
      .map((event) => event.request as PermissionRequestPayload)
  }

  it('forwards canRememberForSession true/false/missing verbatim and keeps every other request field intact', () => {
    const managed = seedManaged('poo179-perm-forward')
    const guarded = installGuardedPermissionHandler(managed)

    const baseRequest = {
      requestId: 'perm-poo179-1',
      toolName: 'Bash',
      command: 'npm run build',
      description: 'Execute: npm run build',
      type: 'bash' as const,
    }
    guarded({ ...baseRequest, canRememberForSession: true })
    guarded({ ...baseRequest, requestId: 'perm-poo179-2', canRememberForSession: false })
    guarded({ ...baseRequest, requestId: 'perm-poo179-3' })

    const published = publishedPermissionRequests()
    expect(published).toHaveLength(3)
    expect(published[0]!.canRememberForSession).toBe(true)
    expect(published[1]!.canRememberForSession).toBe(false)
    expect('canRememberForSession' in published[2]!).toBe(false)

    // Payload invariance: the spread adds only the session id, never rewrites
    // or drops agent-originated fields — including the POO-425 grant/subject.
    const { canRememberForSession, ...rest } = published[0]!
    expect(canRememberForSession).toBe(true)
    expect(rest).toEqual({ ...baseRequest, sessionId: managed.id })
    expect(published[2]!.sessionId).toBe(managed.id)
  })

  it('forwards subject and grant verbatim and registers the grant on the pending request', () => {
    const managed = seedManaged('poo179-perm-grant')
    // Attended session — the folder card must reach the renderer.
    ;(managed as unknown as { activeTurnSource: string }).activeTurnSource = 'desktop'
    const guarded = installGuardedPermissionHandler(managed)

    guarded({
      requestId: 'perm-poo425-grant-1',
      toolName: 'Read',
      command: '/Users/x/Library/Containers/com.tencent.xinWeChat',
      description: 'Access folder: 微信',
      type: 'local_folder_access',
      subject: { kind: 'app_folder', app: '微信' },
      grant: { session: true, project: true },
    })

    const published = publishedPermissionRequests()
    expect(published).toHaveLength(1)
    expect(published[0]!.subject).toEqual({ kind: 'app_folder', app: '微信' })
    expect(published[0]!.grant).toEqual({ session: true, project: true })

    const pending = (sm as unknown as {
      pendingPermissionRequests: Map<string, { grant?: { session: boolean; project: boolean } }>
    }).pendingPermissionRequests.get('perm-poo425-grant-1')
    expect(pending?.grant).toEqual({ session: true, project: true })
  })

  it('a stale/out-of-trust origin publishes nothing and registers no pending request', () => {
    const managed = seedManaged('poo179-perm-stale')
    const guarded = installGuardedPermissionHandler(managed)

    // Drop the trusted runtime scope: the guard must fail closed before the
    // handler body runs (no event, no pending entry).
    setRuntimeActiveProductSpace(null)
    try {
      expect(() =>
        guarded({ requestId: 'perm-poo179-stale', toolName: 'Bash', description: 'x', canRememberForSession: true }),
      ).toThrow()
    } finally {
      setRuntimeActiveProductSpace(TEST_SPACE_ID)
    }

    expect(publishedPermissionRequests()).toHaveLength(0)
    expect(
      (sm as unknown as { pendingPermissionRequests: Map<string, unknown> }).pendingPermissionRequests.has('perm-poo179-stale'),
    ).toBe(false)
  })

  // ----------------------------------------------------------
  // POO-425: the host-side persistent validation (rule 05, design point a)
  // ----------------------------------------------------------
  describe('POO-425 respond validation (persistent)', () => {
    it('keeps persistent on a card whose grant offered the project level', () => {
      const calls: Array<[string, boolean, boolean, Record<string, unknown> | undefined]> = []
      const managed = seedManaged('poo425-perm-keep', {
        respondToPermission: (requestId, allowed, alwaysAllow, options) => {
          calls.push([requestId, allowed, alwaysAllow, options])
        },
      })
      // Attended session — the folder card must reach the renderer.
      ;(managed as unknown as { activeTurnSource: string }).activeTurnSource = 'desktop'
      const guarded = installGuardedPermissionHandler(managed)
      guarded({
        requestId: 'perm-poo425-keep',
        toolName: 'Read',
        description: 'Access folder: 微信',
        type: 'local_folder_access',
        grant: { session: true, project: true },
      })
      expect(publishedPermissionRequests()).toHaveLength(1)

      const delivered = sm.respondToPermission(managed.id, 'perm-poo425-keep', true, true, { persistent: true })
      expect(delivered).toBe(true)
      expect(calls).toHaveLength(1)
      expect(calls[0]![2]).toBe(true)
      // The project-offering card keeps the persistent answer intact.
      expect(calls[0]![3]?.persistent).toBe(true)
    })

    it('strips persistent when the card never offered the project level (degrades to session)', () => {
      const calls: Array<[string, boolean, boolean, Record<string, unknown> | undefined]> = []
      const managed = seedManaged('poo425-perm-drop', {
        respondToPermission: (requestId, allowed, alwaysAllow, options) => {
          calls.push([requestId, allowed, alwaysAllow, options])
        },
      })
      const guarded = installGuardedPermissionHandler(managed)
      guarded({
        requestId: 'perm-poo425-drop',
        toolName: 'Bash',
        command: 'python scripts/x.py',
        description: 'Execute: python scripts/x.py',
        type: 'bash',
        grant: { session: false, project: false },
      })

      const delivered = sm.respondToPermission(managed.id, 'perm-poo425-drop', true, true, { persistent: true })
      expect(delivered).toBe(true)
      expect(calls).toHaveLength(1)
      expect(calls[0]![3]?.persistent).toBeUndefined()
    })

    it('strips persistent when the request carries no grant metadata at all (legacy shape)', () => {
      const calls: Array<[string, boolean, boolean, Record<string, unknown> | undefined]> = []
      const managed = seedManaged('poo425-perm-legacy', {
        respondToPermission: (requestId, allowed, alwaysAllow, options) => {
          calls.push([requestId, allowed, alwaysAllow, options])
        },
      })
      const guarded = installGuardedPermissionHandler(managed)
      guarded({
        requestId: 'perm-poo425-legacy',
        toolName: 'Bash',
        command: 'npm run build',
        description: 'Execute: npm run build',
        type: 'bash',
        canRememberForSession: true,
      })

      const delivered = sm.respondToPermission(managed.id, 'perm-poo425-legacy', true, true, { persistent: true })
      expect(delivered).toBe(true)
      expect(calls[0]![3]?.persistent).toBeUndefined()
    })

    it('admin approval never honors persistent (its remember window is the broker rememberForMinutes)', () => {
      const calls: Array<[string, boolean, boolean, Record<string, unknown> | undefined]> = []
      const managed = seedManaged('poo425-perm-admin', {
        respondToPermission: (requestId, allowed, alwaysAllow, options) => {
          calls.push([requestId, allowed, alwaysAllow, options])
        },
      })
      const guarded = installGuardedPermissionHandler(managed)
      guarded({
        requestId: 'perm-poo425-admin',
        toolName: 'Bash',
        command: 'brew install --cask something',
        description: 'Admin approval required for cask install: something',
        type: 'admin_approval',
        commandHash: 'hash-poo425-admin',
        approvalTtlSeconds: 120,
      })

      const delivered = sm.respondToPermission(managed.id, 'perm-poo425-admin', true, true, { persistent: true })
      expect(delivered).toBe(true)
      // The broker accepted (its own hash resolution); the CONTRACT under
      // test is that the admin card never carries a persistent answer —
      // the agent sees the options with `persistent` stripped.
      expect(calls).toHaveLength(1)
      expect(calls[0]![2]).toBe(true)
      expect(calls[0]![3]?.persistent).toBeUndefined()
    })

    it('rejects a persistent answer on a publish_confirm card outright', () => {
      const managed = seedManaged('poo425-perm-publish')
      ;(sm as unknown as {
        assistantPublishConfirmations: Map<string, { register: (requestId: string) => unknown; resolve: (requestId: string, allowed: boolean) => boolean }>
      }).assistantPublishConfirmations.set(managed.id, {
        register: (requestId: string) => requestId,
        resolve: (_requestId: string, _allowed: boolean) => true,
      } as never)
      ;(sm as unknown as {
        pendingPermissionRequests: Map<string, { sessionId: string; type: string }>
      }).pendingPermissionRequests.set('perm-poo425-publish', { sessionId: managed.id, type: 'publish_confirm' })

      const delivered = sm.respondToPermission(managed.id, 'perm-poo425-publish', true, false, { persistent: true })
      expect(delivered).toBe(false)
    })
  })

  // ----------------------------------------------------------
  // POO-425 rule 12: the second unattended defense line covers all three
  // asking card types
  // ----------------------------------------------------------
  describe('POO-425 second defense line (unattended auto-deny)', () => {
    function autoDenyCase(requestId: string, type: PermissionRequestPayload['type']) {
      const respondCalls: Array<[string, boolean, boolean]> = []
      const managed = seedManaged(`poo425-defense-${requestId}`, {
        respondToPermission: (id, allowed, alwaysAllow) => {
          respondCalls.push([id, allowed, alwaysAllow])
        },
      })
      // An unattended session: activeTurnSource unset (not desktop), not
      // hidden, not mini — eligibility is false.
      const guarded = installGuardedPermissionHandler(managed)
      guarded({
        requestId,
        toolName: 'Bash',
        command: 'rm -rf ~/Downloads',
        description: 'x',
        type,
      })
      expect(publishedPermissionRequests()).toHaveLength(0)
      expect(respondCalls).toEqual([[requestId, false, false]])
      expect(
        (sm as unknown as { pendingPermissionRequests: Map<string, unknown> }).pendingPermissionRequests.has(requestId),
      ).toBe(false)
    }

    it('auto-denies a local_folder_access card', () => {
      autoDenyCase('perm-poo425-def-folder', 'local_folder_access')
    })

    it('auto-denies a computer_search card', () => {
      autoDenyCase('perm-poo425-def-search', 'computer_search')
    })

    it('auto-denies a catastrophic_command card', () => {
      autoDenyCase('perm-poo425-def-catastrophic', 'catastrophic_command')
    })

    it('still publishes an ordinary bash card for the same unattended session (defense is type-scoped)', () => {
      const respondCalls: Array<[string, boolean, boolean]> = []
      const managed = seedManaged('poo425-defense-ordinary', {
        respondToPermission: (id, allowed, alwaysAllow) => {
          respondCalls.push([id, allowed, alwaysAllow])
        },
      })
      const guarded = installGuardedPermissionHandler(managed)
      guarded({
        requestId: 'perm-poo425-def-bash',
        toolName: 'Bash',
        command: 'npm run build',
        description: 'Execute: npm run build',
        type: 'bash',
      })
      expect(publishedPermissionRequests()).toHaveLength(1)
      expect(respondCalls).toHaveLength(0)
    })
  })

  // ----------------------------------------------------------
  // POO-425 rule 05: the pure remembered-grant scope derivation
  // ----------------------------------------------------------
  describe('deriveRememberedGrantScope', () => {
    it('project space + project id → project scope labeled from the project context', () => {
      expect(deriveRememberedGrantScope({
        workspace: { id: 'ws-1', name: 'WS One' },
        productSpaceId: 'space-1',
        projectId: 'proj-1',
        projectContext: { name: '预算项目' },
      })).toEqual({
        kind: 'project',
        productSpaceId: 'space-1',
        projectId: 'proj-1',
        label: '预算项目',
      })
    })

    it('project space + project id without a project context name → projectId as the label', () => {
      expect(deriveRememberedGrantScope({
        workspace: { id: 'ws-1', name: 'WS One' },
        productSpaceId: 'space-1',
        projectId: 'proj-9',
      })).toEqual({
        kind: 'project',
        productSpaceId: 'space-1',
        projectId: 'proj-9',
        label: 'proj-9',
      })
    })

    it('missing project binding → workspace scope', () => {
      expect(deriveRememberedGrantScope({
        workspace: { id: 'ws-2', name: 'WS Two' },
        productSpaceId: 'space-1',
      })).toEqual({ kind: 'workspace', workspaceId: 'ws-2', label: 'WS Two' })
      expect(deriveRememberedGrantScope({
        workspace: { id: 'ws-2', name: 'WS Two' },
        projectId: 'proj-1',
      })).toEqual({ kind: 'workspace', workspaceId: 'ws-2', label: 'WS Two' })
    })
  })
})
