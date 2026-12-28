import { describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerCliExecutionHandlers } from '../cli-execution'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'

// POO-565 review P1-4: the CLI execution RPC gate is SERVER-side. The resume
// path (sessions:command setPermissionMode) and an explicit plan-state request
// on create (run --mode safe → sessions:create with planModePolicy 'require')
// both throw PLAN_MODE_BACKEND_UNSUPPORTED on a backend that cannot host the
// overlay, instead of silently degrading — the CLI client maps that code to
// the localized UsageError. The handlers run against a stub authority + stub
// session manager: this suite pins the HANDLER CONTRACT (what it throws and
// in which order state changes), not the manager internals (covered by
// plan-mode-backend-gate.test.ts).

function makeHarness(smOverrides: Record<string, unknown> = {}) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const server = { handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn) }
  const authority = {
    desktopManaged: false,
    bootstrap: {
      workspace: { id: 'global' },
      connection: { slug: 'owned-anthro', name: 'Owned Anthro', providerType: 'anthropic', authType: 'api_key', createdAt: 1 },
      origin: 'cli-exec' as const,
    },
    assertActive: () => {},
    assertClient: () => {},
    assertSession: () => {},
    assertModel: () => {},
    beginCreate: () => {},
    bindCreated: () => {},
  }
  const calls: Array<Record<string, unknown>> = []
  const sm = {
    assertCliSessionOwned: () => {},
    setSessionPermissionMode: (_sessionId: string, mode: string) => calls.push({ op: 'setSessionPermissionMode', mode }),
    setSessionPlanMode: (_sessionId: string, value: boolean) => {
      calls.push({ op: 'setSessionPlanMode', value })
      // The Claude-backend verdict: a plan-ON target is refused with the
      // coded reason (plan-mode-backend-gate.test.ts covers the manager).
      return value === true ? { ok: false, reason: 'backend_unsupported' as const } : { ok: true as const }
    },
    createSession: (_workspaceId: string, options: Record<string, unknown>) => {
      calls.push({ op: 'createSession', ...options })
      if (options.planModePolicy === 'require' && options.planMode === true) {
        throw new Error('PLAN_MODE_BACKEND_UNSUPPORTED')
      }
      return { id: 'sess-created' }
    },
    ...smOverrides,
  }
  registerCliExecutionHandlers(server as never, { sessionManager: sm } as never, authority as never)
  const ctx = { workspaceId: 'global', clientId: 'client-1' }
  return { handlers, calls, ctx }
}

describe('cli-execution plan gate (POO-565 review P1-4)', () => {
  it("setPermissionMode 'safe' on a Claude session throws PLAN_MODE_BACKEND_UNSUPPORTED BEFORE any state change (resume contract)", async () => {
    const { handlers, calls, ctx } = makeHarness()
    const commandHandler = handlers.get(RPC_CHANNELS.sessions.COMMAND)! as (ctx: unknown, sessionId: string, command: Record<string, unknown>) => Promise<unknown>
    let thrown: unknown
    try {
      await commandHandler(ctx, 'root-session', { type: 'setPermissionMode', mode: 'safe' })
    } catch (error) {
      thrown = error
    }
    expect((thrown as Error | undefined)?.message).toBe('PLAN_MODE_BACKEND_UNSUPPORTED')
    // Refusal happens BEFORE the base mode switch — no half-applied state.
    expect(calls).toEqual([{ op: 'setSessionPlanMode', value: true }])
  })

  it("setPermissionMode 'ask' on a Claude session applies both (plan OFF never gates)", async () => {
    const { handlers, calls, ctx } = makeHarness()
    const commandHandler = handlers.get(RPC_CHANNELS.sessions.COMMAND)! as (ctx: unknown, sessionId: string, command: Record<string, unknown>) => Promise<unknown>
    await commandHandler(ctx, 'root-session', { type: 'setPermissionMode', mode: 'ask' })
    expect(calls).toEqual([
      { op: 'setSessionPermissionMode', mode: 'ask' },
      { op: 'setSessionPlanMode', value: false },
    ])
  })

  it('sessions:create with planModePolicy require on a Claude connection throws (run --mode safe contract)', async () => {
    const { handlers, ctx } = makeHarness()
    const createHandler = handlers.get(RPC_CHANNELS.sessions.CREATE)! as (ctx: unknown, workspaceId: string, options: Record<string, unknown>) => Promise<unknown>
    const workingDirectory = mkdtempSync(join(tmpdir(), 'cli-plan-gate-'))
    let thrown: unknown
    try {
      await createHandler(ctx, 'global', {
        permissionMode: 'safe',
        planModePolicy: 'require',
        workingDirectory,
        origin: 'cli-exec',
        llmConnection: 'owned-anthro',
      })
    } catch (error) {
      thrown = error
    }
    expect((thrown as Error | undefined)?.message).toBe('PLAN_MODE_BACKEND_UNSUPPORTED')
  })

  it('sessions:create with an explicit ask bypasses the gate and creates', async () => {
    const { handlers, ctx } = makeHarness()
    const createHandler = handlers.get(RPC_CHANNELS.sessions.CREATE)! as (ctx: unknown, workspaceId: string, options: Record<string, unknown>) => Promise<unknown>
    const workingDirectory = mkdtempSync(join(tmpdir(), 'cli-plan-gate-'))
    const created = await createHandler(ctx, 'global', {
      permissionMode: 'ask',
      workingDirectory,
      origin: 'cli-exec',
      llmConnection: 'owned-anthro',
    })
    expect(created).toEqual({ id: 'sess-created' })
  })
})
