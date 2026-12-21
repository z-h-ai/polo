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

const scratch = mkdtempSync(join(tmpdir(), 'prewarm-managed-'))
process.env.POLO_AI_CONFIG_DIR = join(scratch, 'config')

const PROJECT_A = join(scratch, 'project-a')
const PROJECT_B = join(scratch, 'project-b')
const PROJECT_BEDROCK = join(scratch, 'project-bedrock')
const WORKSPACE_A = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const WORKSPACE_B = '22222222-2222-4222-8222-bbbbbbbbbbbb'
const WORKSPACE_BEDROCK = '33333333-3333-4333-8333-cccccccccccc'
// POO-438 acceptance fix: the future session's spawn cwd as a PROJECT
// directory INSIDE the workspace root (the trigger payload contract) — plus a
// second one for the fingerprint-mismatch leg.
const PROJECT_DIR_A = join(PROJECT_A, 'project-dir-a')
const PROJECT_DIR_A_OTHER = join(PROJECT_A, 'project-dir-a-other')

mkdirSync(process.env.POLO_AI_CONFIG_DIR, { recursive: true })
for (const dir of [PROJECT_A, PROJECT_B, PROJECT_BEDROCK, PROJECT_DIR_A, PROJECT_DIR_A_OTHER]) mkdirSync(dir, { recursive: true })
// Workspace C defaults to the Bedrock connection — the trigger/spec must
// refuse it (AWS env can never match a non-Bedrock warm child).
writeFileSync(join(PROJECT_BEDROCK, 'config.json'), JSON.stringify({
  defaults: { defaultLlmConnection: 'bedrock-unit' },
}))
writeFileSync(join(process.env.POLO_AI_CONFIG_DIR, 'config.json'), JSON.stringify({
  workspaces: [
    { id: WORKSPACE_A, name: 'Project A', rootPath: PROJECT_A, createdAt: 1 },
    { id: WORKSPACE_B, name: 'Project B', rootPath: PROJECT_B, createdAt: 2 },
    { id: WORKSPACE_BEDROCK, name: 'Bedrock Project', rootPath: PROJECT_BEDROCK, createdAt: 3 },
  ],
  activeWorkspaceId: WORKSPACE_A,
  activeSessionId: null,
  authType: 'api_key',
  llmConnections: [
    {
      slug: 'managed-unit', name: 'Managed Unit', providerType: 'pi', authType: 'api_key',
      piAuthProvider: 'anthropic', defaultModel: 'unit-main-model',
      managedBy: 'admin', createdAt: 1,
    },
    {
      slug: 'bedrock-unit', name: 'Bedrock Unit', providerType: 'pi', authType: 'iam_credentials',
      piAuthProvider: 'amazon-bedrock', defaultModel: 'unit-bedrock-model',
      managedBy: 'admin', createdAt: 2,
    },
  ],
  defaultLlmConnection: 'managed-unit',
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

setSessionPlatform({
  appRootPath: FAKE_APP_ROOT,
  resourcesPath: FAKE_APP_ROOT,
  isPackaged: false,
  logger: { info() {}, warn() {}, error() {}, debug() {} },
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

function makeSessionAgent(workspaceRoot: string, sessionDir: string, workingDirectory?: string): any {
  // envOverrides come from the SAME shared helper constructAgentUnlocked uses.
  const envOverrides = sm.buildManagedSessionEnvOverrides({
    workspaceRootPath: workspaceRoot,
    sessionDir,
    miniModel: miniModelOf('managed-unit'),
  }) as Record<string, string>
  const paths = sharedRuntimePaths()
  const agent = new (PiAgent as any)({
    provider: 'pi',
    workspace: { id: 'ws-unit', name: 'Unit', rootPath: workspaceRoot } as never,
    // The session config MIRRORS constructAgentUnlocked's sessionConfig
    // (workingDirectory rides it verbatim; projectId does NOT ride it —
    // SessionManager builds the backend config without it), so resolvedCwd()
    // resolves exactly like a real managed-desktop session's spawn.
    session: { id: 'sess-unit', workspaceRootPath: workspaceRoot, createdAt: Date.now(), lastUsedAt: Date.now(), ...(workingDirectory !== undefined ? { workingDirectory } : {}) } as never,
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

beforeEach(() => {
  disposeWarmPiSubprocess()
})

afterAll(() => {
  offDiag()
  disableDiagLog()
  rmSync(scratch, { recursive: true, force: true })
})

describe('POO-438: the managed-desktop warm spec is built by the real construction code', () => {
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

// ============================================================================
// POO-438 acceptance fix (POO-440 finding 1): the prewarm spec cwd must be
// the SAME directory the future session's subprocess spawns in. The trigger
// now carries the future session's working directory (the renderer passes the
// directory a session created from that page will get); the spec builder must
// spec THAT cwd — not unconditionally the workspace root — or the fingerprint
// (which includes cwd on purpose) can never match and every such session
// cold-starts.
// ============================================================================
describe('POO-438 acceptance fix: the spec cwd follows the future session working directory', () => {
  it('prewarm triggered WITH the project directory adopts a session created for THAT directory', async () => {
    // The trigger payload: the directory a session created from that page
    // will spawn in (inside the caller's workspace root).
    const spec = sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_A, PROJECT_DIR_A) as WarmPiSpawnSpec
    // THE fix: the spec cwd is the passed directory, not the workspace root.
    expect(spec.cwd).toBe(PROJECT_DIR_A)

    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    // A session created FOR that directory (createSession persists the
    // workingDirectory option; PiAgent spawns there) claims the child.
    const agent = makeSessionAgent(PROJECT_A, SESSION_DIR_A, PROJECT_DIR_A)
    try {
      await (agent as unknown as { spawnSubprocess(): Promise<void> }).spawnSubprocess()
      expect((agent as unknown as { subprocess: unknown }).subprocess).toBe(warmChild)
      expectWarmAdopted(true)
      expect(hasWarmPiSubprocess(spec)).toBe(false)
    } finally {
      agent.destroy()
    }
  })

  it('a session for a DIFFERENT project directory does NOT adopt (fingerprint mismatch) and cold-starts', async () => {
    const spec = sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_A, PROJECT_DIR_A) as WarmPiSpawnSpec
    expect(spec.cwd).toBe(PROJECT_DIR_A)
    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    // A different directory → different spawn cwd → different fingerprint.
    const agent = makeSessionAgent(PROJECT_A, SESSION_DIR_A, PROJECT_DIR_A_OTHER)
    try {
      await (agent as unknown as { spawnSubprocess(): Promise<void> }).spawnSubprocess()
      const subprocess = (agent as unknown as { subprocess: unknown }).subprocess
      expect(subprocess).not.toBe(warmChild)
      // The cold spawn is a fresh child, NOT the prewarmed one.
      expect(subprocess).not.toBeNull()
      expectWarmAdopted(false)
      // The mismatched child STAYS in the slot for its own shape.
      expect(hasWarmPiSubprocess(spec)).toBe(true)
    } finally {
      agent.destroy()
      warmChild!.kill()
    }
  })

  it('a NON-project session (workspace-root cwd) still adopts when the trigger carries the workspace root', async () => {
    // The renderer contract for a workspace-root session: payload = the root.
    const spec = sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_A, PROJECT_A) as WarmPiSpawnSpec
    expect(spec.cwd).toBe(PROJECT_A)

    const warmChild = prewarmPiSubprocess(spec)
    expect(warmChild).not.toBeNull()

    const agent = makeSessionAgent(PROJECT_A, SESSION_DIR_A)
    try {
      await (agent as unknown as { spawnSubprocess(): Promise<void> }).spawnSubprocess()
      expect((agent as unknown as { subprocess: unknown }).subprocess).toBe(warmChild)
      expectWarmAdopted(true)
    } finally {
      agent.destroy()
    }
  })

  it('OLD payload shape (no directory) degrades to today workspace-root spec — no error', () => {
    const spec = sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_A) as WarmPiSpawnSpec
    expect(spec).not.toBeNull()
    expect(spec.cwd).toBe(PROJECT_A)
  })

  it('a payload OUTSIDE the caller workspace is ignored — Main-owned workspace root wins', () => {
    // Trust boundary: a renderer-supplied directory may only narrow INTO the
    // workspace it already names, never point the spawn elsewhere. PROJECT_B
    // (workspace B's root) is outside workspace A.
    const spec = sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_A, PROJECT_B) as WarmPiSpawnSpec
    expect(spec).not.toBeNull()
    expect(spec.cwd).toBe(PROJECT_A)
  })

  it('a payload that is not an existing directory is ignored (honest degrade, never an error)', () => {
    const spec = sm.buildManagedDesktopWarmSpawnSpec(WORKSPACE_A, join(PROJECT_A, 'does-not-exist')) as WarmPiSpawnSpec
    expect(spec).not.toBeNull()
    expect(spec.cwd).toBe(PROJECT_A)
  })
})
