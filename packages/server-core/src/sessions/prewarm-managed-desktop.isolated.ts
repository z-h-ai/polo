/**
 * POO-438: the prewarm spec MUST be produced by the SAME construction code a
 * real managed-desktop session's spawn uses — the review HIGH was exactly
 * that the first implementation hand-wrote a warm-only env list and missed
 * two keys every real session carries (POLO_AI_WORKSPACE_PATH,
 * ANTHROPIC_DEFAULT_HAIKU_MODEL), so no warm child was ever adoptable.
 *
 * Pinned here, over a temp config dir + a fake appRoot (so the REAL runtime
 * resolver feeds both sides) with real child processes:
 *   - the SessionManager-built spec for workspace A is CLAIMED by a real
 *     PiAgent.spawnSubprocess configured exactly like constructAgentUnlocked
 *     (env overrides built by the SHARED buildManagedSessionEnvOverrides,
 *     runtime paths from the SAME resolveBackendRuntimePaths mapping as the
 *     pi driver) — the SND-01 mechanism at the spec level;
 *   - a DIFFERENT project directory and a DIFFERENT connection (mini model)
 *     produce DIFFERENT fingerprints (never cross-adopt);
 *   - a Bedrock workspace default is REFUSED for prewarm outright
 *     (review low / Plan decision);
 *   - a USER custom endpoint (non-managed) is refused too — the production
 *     managed connection ITSELF carries a gateway customEndpoint (final
 *     arbitration), so `managedBy` — never `customEndpoint` — is the user
 *     signal, and every refusal NAMES its gate in the server log;
 *   - repeated triggers REUSE the slot's live child (kills M16) and a
 *     different project replaces it (single slot).
 *
 * Credentials are stubbed per agent instance: no store access, no network.
 * No user config is read: POLO_AI_CONFIG_DIR points at a temp dir set before
 * any storage module import.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DiagLogRecord } from '@polo-ai/shared/diagnostics/diag-log'
import type { WarmPiSpawnSpec } from '@polo-ai/shared/agent/pi-warm-process'
import { adminNewApiConnection } from '../../../shared/src/config/__fixtures__/admin-newapi'

const scratch = mkdtempSync(join(tmpdir(), 'prewarm-managed-'))
process.env.POLO_AI_CONFIG_DIR = join(scratch, 'config')

const PROJECT_A = join(scratch, 'project-a')
const PROJECT_B = join(scratch, 'project-b')
const PROJECT_BEDROCK = join(scratch, 'project-bedrock')
const PROJECT_USER_ENDPOINT = join(scratch, 'project-user-endpoint')
const WORKSPACE_A = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const WORKSPACE_B = '22222222-2222-4222-8222-bbbbbbbbbbbb'
const WORKSPACE_BEDROCK = '33333333-3333-4333-8333-cccccccccccc'
const WORKSPACE_USER_ENDPOINT = '44444444-4444-4444-8444-dddddddddddd'

// POO-438 final arbitration: the PRODUCTION-shaped managed connection — the
// Polo Admin wire sample (pi_compat + gateway customEndpoint
// openai-completions) put through the SAME transform the sync applies
// (managedBy 'admin' stamped, customEndpoint kept).
const managedUnitConnection = {
  ...adminNewApiConnection('unit', 'https://gateway.fixture.invalid/v1'),
  managedBy: 'admin' as const,
  createdAt: 1,
}
// The SAME wire shape WITHOUT managedBy — a USER custom endpoint. The
// negative case: it must never prewarm, and the refusal must name its gate.
const userEndpointConnection = {
  ...adminNewApiConnection('user-endpoint', 'https://user-endpoint.fixture.invalid/v1'),
  createdAt: 4,
}

mkdirSync(process.env.POLO_AI_CONFIG_DIR, { recursive: true })
for (const dir of [PROJECT_A, PROJECT_B, PROJECT_BEDROCK, PROJECT_USER_ENDPOINT]) mkdirSync(dir, { recursive: true })
// Workspace C defaults to the Bedrock connection — the trigger/spec must
// refuse it (AWS env can never match a non-Bedrock warm child).
writeFileSync(join(PROJECT_BEDROCK, 'config.json'), JSON.stringify({
  defaults: { defaultLlmConnection: 'bedrock-unit' },
}))
// Workspace D defaults to the USER custom endpoint — refused as non-managed
// (the gate log must say which gate, not stay silent).
writeFileSync(join(PROJECT_USER_ENDPOINT, 'config.json'), JSON.stringify({
  defaults: { defaultLlmConnection: userEndpointConnection.slug },
}))
writeFileSync(join(process.env.POLO_AI_CONFIG_DIR, 'config.json'), JSON.stringify({
  workspaces: [
    { id: WORKSPACE_A, name: 'Project A', rootPath: PROJECT_A, createdAt: 1 },
    { id: WORKSPACE_B, name: 'Project B', rootPath: PROJECT_B, createdAt: 2 },
    { id: WORKSPACE_BEDROCK, name: 'Bedrock Project', rootPath: PROJECT_BEDROCK, createdAt: 3 },
    { id: WORKSPACE_USER_ENDPOINT, name: 'User Endpoint Project', rootPath: PROJECT_USER_ENDPOINT, createdAt: 4 },
  ],
  activeWorkspaceId: WORKSPACE_A,
  activeSessionId: null,
  authType: 'api_key',
  llmConnections: [
    managedUnitConnection,
    {
      slug: 'bedrock-unit', name: 'Bedrock Unit', providerType: 'pi', authType: 'iam_credentials',
      piAuthProvider: 'amazon-bedrock', defaultModel: 'unit-bedrock-model',
      managedBy: 'admin', createdAt: 2,
    },
    userEndpointConnection,
  ],
  defaultLlmConnection: managedUnitConnection.slug,
}))
// loadConfigDefaults (context-on-demand etc.) requires the REAL fallback
// shape: top-level workspaceDefaults + a nested defaults object.
writeFileSync(join(process.env.POLO_AI_CONFIG_DIR, 'config-defaults.json'), JSON.stringify({
  version: '1.0',
  workspaceDefaults: {},
  defaults: { contextOnDemand: false },
}))

// Fake appRoot: the runtime resolver must find a pi server entry under it —
// a trivial JSONL stub stands in for pi-agent-server (init→ready).
const FAKE_APP_ROOT = join(scratch, 'approot')
const STUB_SERVER = join(scratch, 'packages', 'pi-agent-server', 'dist', 'index.js')
mkdirSync(join(scratch, 'packages', 'pi-agent-server', 'dist'), { recursive: true })
writeFileSync(STUB_SERVER, [
  'const rl = require("node:readline").createInterface({ input: process.stdin });',
  'rl.on("line", (line) => {',
  '  let msg; try { msg = JSON.parse(line); } catch { return; }',
  '  if (msg.type === "init") process.stdout.write(JSON.stringify({ type: "ready", sessionId: "warm-unit" }) + "\\n");',
  '  else if (msg.type === "set_auto_compaction") process.stdout.write(JSON.stringify({ type: "set_auto_compaction_result", id: msg.id, updated: true }) + "\\n");',
  '});',
].join('\n'))

const { SessionManager, setSessionPlatform } = await import('./SessionManager')
const { PiAgent, buildPiSubprocessEnvironment } = await import('@polo-ai/shared/agent/pi-agent')
const {
  acquirePiSubprocess,
  computeWarmPiFingerprint,
  disposeWarmPiSubprocess,
  hasWarmPiSubprocess,
  prewarmPiSubprocess,
} = await import('@polo-ai/shared/agent/pi-warm-process')
const { resolveBackendRuntimePaths } = await import('@polo-ai/shared/agent/backend')
const { getLlmConnection, getMiniModel } = await import('@polo-ai/shared/config')
const { disableDiagLog, enableDiagLog, onDiagEvent } = await import('@polo-ai/shared/diagnostics/diag-log')

// Capture the server-side session log: the de-silenced prewarm gates must
// NAME which gate rejected (final arbitration — no silent null paths).
const sessionLogLines: string[] = []
const captureLogLine = (...args: unknown[]) => { sessionLogLines.push(args.map(String).join(' ')) }
setSessionPlatform({
  appRootPath: FAKE_APP_ROOT,
  resourcesPath: FAKE_APP_ROOT,
  isPackaged: false,
  logger: { info: captureLogLine, warn: captureLogLine, error: captureLogLine, debug() {} },
} as never)

const diagRecords: DiagLogRecord[] = []
enableDiagLog({ filePath: join(scratch, 'diag.log') })
const offDiag = onDiagEvent(record => { diagRecords.push(record) })

// `any` on purpose: the suite drives PRIVATE spec/env-override builders
// (the single source of truth under test) through the instance.
const sm: any = new SessionManager()

const SESSION_DIR_A = join(PROJECT_A, 'sessions', 'sess-a')

function isExited(child: { exitCode: number | null; signalCode: string | null }): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

async function waitForExit(child: { exitCode: number | null; signalCode: string | null }): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!isExited(child)) {
    if (Date.now() > deadline) throw new Error('timed out waiting for child exit')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** The runtime paths BOTH sides share — the same resolver + the same
 *  path→runtime mapping the pi driver applies (buildRuntime). */
function sharedRuntimePaths() {
  const resolved = resolveBackendRuntimePaths({
    appRootPath: FAKE_APP_ROOT,
    resourcesPath: FAKE_APP_ROOT,
    isPackaged: false,
  } as never) as { piServerPath?: string; interceptorBundlePath?: string; nodeRuntimePath: string }
  return {
    node: resolved.nodeRuntimePath,
    piServer: resolved.piServerPath,
    interceptor: resolved.interceptorBundlePath,
  }
}

function miniModelOf(slug: string): string | undefined {
  const connection = getLlmConnection(slug) as { defaultModel?: string } | null
  return connection ? ((getMiniModel(connection as never) as string | null) ?? connection.defaultModel) : undefined
}

function makeSessionAgent(workspaceRoot: string, sessionDir: string): any {
  // envOverrides come from the SAME shared helper constructAgentUnlocked uses.
  const envOverrides = sm.buildManagedSessionEnvOverrides({
    workspaceRootPath: workspaceRoot,
    sessionDir,
    miniModel: miniModelOf(managedUnitConnection.slug),
  }) as Record<string, string>
  const paths = sharedRuntimePaths()
  const agent = new (PiAgent as any)({
    provider: 'pi',
    workspace: { id: 'ws-unit', name: 'Unit', rootPath: workspaceRoot } as never,
    session: { id: 'sess-unit', workspaceRootPath: workspaceRoot, createdAt: Date.now(), lastUsedAt: Date.now() } as never,
    sessionDir,
    envOverrides,
    managedBilling: {} as never,
    mayAdoptWarmPiSubprocess: true,
    isHeadless: true,
    runtime: { paths },
  } as never)
  const self = agent as unknown as Record<string, unknown>
  self.getPiAuth = async () => null
  self.getApiKey = async () => null
  self.configureInvocationCredentialProxy = async () => ({ apiKey: '', piAuth: null })
  return agent
}

function expectWarmAdopted(adopted: boolean): void {
  const records = diagRecords.filter(record => record.event === 'agent_warm_adopted')
  const last = records[records.length - 1]
  expect(last).toBeDefined()
  expect(last?.adopted).toBe(adopted)
}

/** A TRUE adoption carries no `reason` — the reason enum is refusal-only
 *  (final arbitration). Pinned on the record itself, fields and all. */
function expectLastWarmAdoptedRecord(adopted: boolean, reason?: string): void {
  const records = diagRecords.filter(record => record.event === 'agent_warm_adopted')
  const last = records[records.length - 1]
  expect(last).toEqual(reason === undefined
    ? { ts: expect.any(String), event: 'agent_warm_adopted', adopted }
    : { ts: expect.any(String), event: 'agent_warm_adopted', adopted, reason })
}

beforeEach(() => {
  disposeWarmPiSubprocess()
})

afterAll(() => {
  offDiag()
  disableDiagLog()
  rmSync(scratch, { recursive: true, force: true })
})

describe('POO-438: the managed-desktop warm spec is built by the real construction code', () => {
  it('the PRODUCTION-shaped managed connection (gateway customEndpoint) gets a spawn spec and a visible prewarm', () => {
    const logCursor = sessionLogLines.length
    // Before the final-arbitration fix this returned null: the spec builder
    // treated "has customEndpoint" as "user custom endpoint" even though the
    // connection is admin-managed — the production shape never prewarmed.
    const spec = sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_A) as WarmPiSpawnSpec
    expect(spec).not.toBeNull()
    expect(spec.cwd).toBe(PROJECT_A)

    sm.prewarmManagedDesktopAssistant(WORKSPACE_A)
    expect(hasWarmPiSubprocess(spec)).toBe(true)
    // De-silenced: the positive outcome is logged.
    expect(sessionLogLines.slice(logCursor).some(line => line.includes('Prewarmed managed-desktop assistant subprocess'))).toBe(true)
  })

  it('a REAL managed-desktop session spawn claims the SessionManager-prewarmed child', async () => {
    const spec = sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_A) as WarmPiSpawnSpec
    // The spec shape mirrors a real session's spawn in THIS project.
    const paths = sharedRuntimePaths()
    expect(spec.cwd).toBe(PROJECT_A)
    expect(spec.nodePath).toBe(paths.node)
    expect(spec.args).toEqual([paths.piServer!])

    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    const agent = makeSessionAgent(PROJECT_A, SESSION_DIR_A)
    try {
      await (agent as unknown as { spawnSubprocess(): Promise<void> }).spawnSubprocess()
      // ADOPTED — the fingerprints matched through the REAL constructors.
      expect((agent as unknown as { subprocess: unknown }).subprocess).toBe(warmChild)
      expectWarmAdopted(true)
      // True adoptions carry NO reason (the enum is refusal-only).
      expectLastWarmAdoptedRecord(true)
      expect(hasWarmPiSubprocess(spec)).toBe(false)
    } finally {
      agent.destroy()
    }
  })

  it('a different project directory and a different connection split the fingerprint', () => {
    const specA = sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_A) as WarmPiSpawnSpec
    const specB = sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_B) as WarmPiSpawnSpec
    expect(specB.cwd).toBe(PROJECT_B)
    expect((specB.env as Record<string, string>).POLO_AI_WORKSPACE_PATH).toBe(PROJECT_B)
    expect(computeWarmPiFingerprint(specB)).not.toBe(computeWarmPiFingerprint(specA))

    // Same project, different connection → different ANTHROPIC_DEFAULT_HAIKU_MODEL.
    const debug = process.argv.includes('--debug') || process.env.POLO_AI_DEBUG === '1'
    const otherConnectionEnv = buildPiSubprocessEnvironment({
      invocationScoped: false,
      envOverrides: sm.buildManagedSessionEnvOverrides({
        workspaceRootPath: PROJECT_A,
        miniModel: 'some-other-mini-model',
      }) as Record<string, string>,
      awsEnv: {},
      debug,
      stripCredentialEnv: true,
    })
    expect(computeWarmPiFingerprint({ ...specA, env: otherConnectionEnv }))
      .not.toBe(computeWarmPiFingerprint(specA))
  })

  it('a Bedrock workspace default is refused for prewarm (spec is null)', () => {
    expect(sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_BEDROCK)).toBeNull()
  })

  // Final arbitration: a USER custom endpoint (non-managed) stays excluded —
  // through `managedBy`, NOT through a has-customEndpoint gate (the production
  // managed connection itself carries one) — and the refusal NAMES its gate.
  it('a USER custom endpoint is refused (non-managed) and the gate is named in the log', () => {
    const logCursor = sessionLogLines.length
    expect(sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_USER_ENDPOINT)).toBeNull()
    expect(sm.buildManagedDesktopWarmSpawnSpec('no-such-workspace-id')).toBeNull()
    const logged = sessionLogLines.slice(logCursor)
    expect(logged.some(line => line.includes('Prewarm skipped: connection not admin-managed'))).toBe(true)
    expect(logged.some(line => line.includes('Prewarm skipped: caller workspace not found'))).toBe(true)
    // No gate may fall back to a custom-endpoint-shaped excuse: the user
    // endpoint's refusal is the admin-managed gate, by slug-independent text.
    expect(logged.some(line => line.includes('custom user endpoint'))).toBe(false)
  })

  // Kills M16: a repeated trigger must REUSE the live slot child; a
  // different project's trigger replaces it (single slot).
  it('repeated triggers reuse the live warm child; a different project replaces it', async () => {
    const specA = sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_A) as WarmPiSpawnSpec
    const childA = prewarmPiSubprocess(specA)
    expect(childA).not.toBeNull()

    sm.prewarmManagedDesktopAssistant(WORKSPACE_A)
    // The repeat trigger REUSED the slot child — pinned as a synchronous
    // identity check (the M16 mutant respawns and hands back a DIFFERENT
    // child). Acquire also clears the slot: the child is owned here now.
    expect(acquirePiSubprocess(specA)).toBe(childA)
    // Retire the acquired child so the replacement leg below starts from the
    // observed state (an acquired child is no longer the pool's to kill).
    childA!.kill()
    await waitForExit(childA!)

    sm.prewarmManagedDesktopAssistant(WORKSPACE_B)
    // The pool filled the slot with a child for the OTHER project's spec.
    const specB = sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_B) as WarmPiSpawnSpec
    expect(hasWarmPiSubprocess(specB)).toBe(true)
    expect(hasWarmPiSubprocess(specA)).toBe(false)
  })
})
