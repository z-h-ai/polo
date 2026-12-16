/**
 * POO-313 + POO-314 login persistence — native Electron E2E driver.
 *
 * Usage (repo root):
 *   bun apps/electron/scripts/electron-session-persistence-e2e.ts
 *   POLO_AI_E2E_SCENARIOS=s1-relaunch-stored-space,s5-revoked-session-kicked \
 *     bun apps/electron/scripts/electron-session-persistence-e2e.ts
 *
 * Modeled on scripts/electron-credential-recovery-e2e.ts: it builds the real
 * Vite renderer (same build step, through the E2E Vite config that keeps
 * workspace packages on this tree), esbuild-bundles the E2E main process
 * (apps/electron/e2e/session-persistence/main.ts) plus the production preload,
 * replaces polo-admin with a loopback Bun.serve fixture, and boots the real
 * Electron app against a throwaway POLO_AI_CONFIG_DIR (never ~/.polo-ai).
 *
 * Each scenario boots the app TWICE with the SAME config dir to simulate a
 * relaunch (POO-313/POO-314 are relaunch behaviors). The fixture controls
 * every wire answer, so scenarios stay deterministic and fast — no real
 * sleeps beyond boot waits:
 *
 * - S1 s1-relaunch-stored-space (SP-01): two available spaces (personal +
 *   enterprise SP-01「E2E空间A」); setup boot commits space A; the relaunch
 *   must enter Home directly — no space-select screen — with space A active.
 * - S2 s2-logout-relogin-memory (SP-03, LS-12): account-menu logout, sign in
 *   again → direct entry into space A without the gate;
 *   device-identity.json exists and its deviceId is stable across both boots
 *   (and across the fixture's x-polo-device-id observations).
 * - S3 s3-refresh-429-keeps-session (LS-06): setup login uses expiresIn=2 so
 *   the access token is expired at the relaunch; the fixture answers the
 *   first refresh with 429 + Retry-After, then 200 → still logged in, no
 *   login screen, credentials kept, later refresh recovers online.
 * - S4 s4-business-403-keeps-session (LS-07): /api/llm-connections answers a
 *   bare 403 (WAF-style HTML body) once at the relaunch → feature-level
 *   error only: Home entered, no login/kicked surface, no re-login.
 * - S5 s5-revoked-session-kicked (LS-09): validate answers 401 token_revoked
 *   after the relaunch → kicked screen「登录状态已失效」, credentials deleted
 *   (definite refusal), and signing in again works.
 * - S6 s6-idle-expired-message (LS-02): validate answers 401 token_expired →
 *   the login page opens carrying the「登录已过期」session-expired copy.
 * - S7 s7-offline-relaunch-direct (SP-08): the fixture is STOPPED for the
 *   relaunch (connection refused); the stored verified snapshot restores the
 *   last space directly as a read-only offline view (offline banner); when
 *   the fixture returns the view recovers through the production retry.
 *
 * Env:
 * - POLO_AI_E2E_SCENARIOS=a,b       run a subset of the seven scenarios.
 * - POLO_AI_E2E_SCREENSHOT_DIR=<dir> write milestone/failure PNGs.
 * - POLO_AI_E2E_SHOW_WINDOW=1       show the window (default hidden).
 * - POLO_AI_E2E_SKIP_RENDERER_BUILD=1  reuse apps/electron/dist/renderer.
 *
 * Prints one PASS/FAIL line per scenario and exits non-zero on any failure.
 *
 * Expected on THIS tree (POO-314 only, HEAD 040cf1a68): S1 fails (POO-313's
 * stored-space direct entry is not integrated here) and S5 fails on a POO-314
 * regression (the kicked screen passes its click event into
 * handleAdminRelogin's new loginMessage — React error #31; see
 * apps/electron/e2e/session-persistence/README.md). S2/S3/S4/S6/S7 pass.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { build, type Plugin } from 'esbuild'
import { resolveWorkspacePackage } from '../e2e/credential-recovery/workspace-packages'

// This driver lives at apps/electron/scripts/ — the repository root is three
// levels up (the older e2e drivers sit in the root scripts/ and use '../..').
const rootDirectory = join(import.meta.dir, '../../..')
const rendererHtml = join(rootDirectory, 'apps/electron/dist/renderer/index.html')
const electronExecutable = require('electron') as string
const temporaryDirectory = mkdtempSync(join(tmpdir(), 'polo-session-persistence-e2e-'))
// Bundles live under apps/electron/dist (gitignored) like the production
// main.cjs so the externalized native dependency (koffi) resolves from the
// repository node_modules at runtime.
const bundleDirectory = join(rootDirectory, 'apps/electron/dist/e2e/session-persistence')
const mainOutput = join(bundleDirectory, 'main.cjs')
const preloadOutput = join(bundleDirectory, 'bootstrap-preload.cjs')
const screenshotDirectory = process.env.POLO_AI_E2E_SCREENSHOT_DIR?.trim() || undefined
const showWindow = process.env.POLO_AI_E2E_SHOW_WINDOW === '1'

const allScenarios = [
  's1-relaunch-stored-space',
  's2-logout-relogin-memory',
  's3-refresh-429-keeps-session',
  's4-business-403-keeps-session',
  's5-revoked-session-kicked',
  's6-idle-expired-message',
  's7-offline-relaunch-direct',
] as const
type Scenario = (typeof allScenarios)[number]
const isScenario = (value: string): value is Scenario => (allScenarios as readonly string[]).includes(value)
const requested = (process.env.POLO_AI_E2E_SCENARIOS ?? '')
  .split(',').map(value => value.trim()).filter(Boolean)
for (const value of requested) {
  if (!isScenario(value)) throw new Error(`Unknown POLO_AI_E2E_SCENARIOS entry: ${value}`)
}
const scenarios: Scenario[] = requested.length > 0 ? requested.filter(isScenario) : [...allScenarios]

/** Space A of the two-space scenarios; the harness asserts this name. */
const SPACE_A = {
  id: 'SP-01',
  enterpriseId: 'ent-e2e-01',
  name: 'E2E空间A',
}
const PERSONAL_SPACE_ID = 'ps-session-persistence-e2e'
const e2eUser = {
  id: 'session-persistence-e2e-user',
  username: 'session-persistence-e2e',
  displayName: null,
  role: 'user',
  groupIds: [],
}
const CONTRACT_VERSION = 1

interface FixtureState {
  loginExpiresIn: number
  /** Remaining 429 answers for /api/auth/refresh (then 200). */
  armedRefresh429: number
  /** Remaining bare-403 HTML answers for /api/llm-connections (then 200). */
  armedConnection403: number
  /** Sticky 401 code for /api/auth/validate until the next login disarms it. */
  validateFault: { code: string } | null
  productSpaces: unknown
  counts: {
    login: number
    validate: number
    refresh: number
    refresh429: number
    refreshOk: number
    connection403: number
    connectionOk: number
    logout: number
    catalog: number
  }
  deviceIdsSeen: Set<string>
}

const fixtureState: FixtureState = {
  loginExpiresIn: 3600,
  armedRefresh429: 0,
  armedConnection403: 0,
  validateFault: null,
  productSpaces: null,
  counts: {
    login: 0, validate: 0, refresh: 0, refresh429: 0, refreshOk: 0,
    connection403: 0, connectionOk: 0, logout: 0, catalog: 0,
  },
  deviceIdsSeen: new Set(),
}

/** Cumulative wire totals across all scenarios, for the final summary. */
const cumulativeCounts = { ...fixtureState.counts }

function resetFixtureState(scenario: Scenario): void {
  fixtureState.loginExpiresIn = scenario === 's3-refresh-429-keeps-session' ? 2 : 3600
  fixtureState.armedRefresh429 = 0
  fixtureState.armedConnection403 = 0
  fixtureState.validateFault = null
  fixtureState.counts = {
    login: 0, validate: 0, refresh: 0, refresh429: 0, refreshOk: 0,
    connection403: 0, connectionOk: 0, logout: 0, catalog: 0,
  }
  fixtureState.deviceIdsSeen = new Set()
  fixtureState.productSpaces = scenario === 's1-relaunch-stored-space' || scenario === 's2-logout-relogin-memory'
    ? {
        contractVersion: CONTRACT_VERSION,
        personalProductSpaceId: PERSONAL_SPACE_ID,
        productSpaces: [
          {
            id: PERSONAL_SPACE_ID,
            kind: 'personal',
            name: '我的空间',
            accessMode: 'active',
            payer: { kind: 'account' },
          },
          {
            id: SPACE_A.id,
            kind: 'enterprise',
            enterpriseId: SPACE_A.enterpriseId,
            name: SPACE_A.name,
            role: 'owner',
            accessMode: 'active',
            payer: { kind: 'enterprise', enterpriseId: SPACE_A.enterpriseId },
          },
        ],
      }
    : {
        contractVersion: CONTRACT_VERSION,
        personalProductSpaceId: PERSONAL_SPACE_ID,
        productSpaces: [{
          id: PERSONAL_SPACE_ID,
          kind: 'personal',
          name: '我的空间',
          accessMode: 'active',
          payer: { kind: 'account' },
        }],
      }
}

let adminBaseUrl = ''
let fixturePort = 0
let adminServer: ReturnType<typeof Bun.serve> | undefined
// POO-401: minted desktop-login flows (flowId → pollToken), one-shot per poll.
const desktopFlows = new Map<string, string>()

/** Reserve a fixed loopback port once so S7 can stop and re-open the SAME URL. */
function reserveFixturePort(): void {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('reserved') })
  if (typeof probe.port !== 'number') throw new Error('Bun.serve did not report a port')
  fixturePort = probe.port
  probe.stop(true)
}

async function fixtureFetch(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const json = (status: number, body: unknown, headers?: Record<string, string>) => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  })
  // POO-314: login/refresh/validate declare the desktop identity headers.
  const deviceId = request.headers.get('x-polo-device-id')
  if (deviceId && (url.pathname === '/api/auth/login' || url.pathname === '/api/auth/refresh' || url.pathname === '/api/auth/validate')) {
    fixtureState.deviceIdsSeen.add(deviceId)
  }
  if (url.pathname === '/api/auth/config' && request.method === 'GET') {
    // POO-401: the login card offers the browser flow only.
    return json(200, { phoneAuthEnabled: false, browserLoginEnabled: true })
  }
  // === POO-401: the desktop-login flow (the only login path now). The poll
  // answers ready directly with the payload the login route used to issue —
  // the same token naming, expiresIn and the validate re-arm semantics the
  // refresh/validate assertions below rely on. The authorize page answers 204.
  if (url.pathname === '/api/auth/desktop-login/init' && request.method === 'POST') {
    const flowId = randomBytes(32).toString('base64url')
    const pollToken = randomBytes(32).toString('base64url')
    desktopFlows.set(flowId, pollToken)
    return json(200, {
      flowId,
      pollToken,
      authorizeUrl: `http://127.0.0.1:${adminServer?.port ?? 0}/desktop-login/authorize?flow=${flowId}`,
      pollIntervalMs: 500,
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    })
  }
  if (url.pathname === '/api/auth/desktop-login/poll' && request.method === 'POST') {
    const body = await request.json() as { flowId?: string; pollToken?: string }
    const flowToken = body.flowId ? desktopFlows.get(body.flowId) : undefined
    if (!flowToken || flowToken !== body.pollToken) {
      return json(403, { code: 'flow_invalid', message: 'E2E fixture: flow gone' })
    }
    desktopFlows.delete(body.flowId!)
    fixtureState.counts.login += 1
    // A fresh login re-arms the server: the sticky validate fault is gone.
    fixtureState.validateFault = null
    return json(200, {
      status: 'ready',
      accessToken: `e2e-access-${fixtureState.counts.login}-${Date.now()}`,
      refreshToken: `e2e-refresh-${fixtureState.counts.login}-${Date.now()}`,
      expiresIn: fixtureState.loginExpiresIn,
      user: e2eUser,
    })
  }
  if (url.pathname === '/desktop-login/authorize' && request.method === 'GET') {
    return new Response(null, { status: 204 })
  }
  if (url.pathname === '/api/auth/login' && request.method === 'POST') {
    fixtureState.counts.login += 1
    // A fresh login re-arms the server: the sticky validate fault is gone.
    fixtureState.validateFault = null
    return json(200, {
      accessToken: `e2e-access-${fixtureState.counts.login}-${Date.now()}`,
      refreshToken: `e2e-refresh-${fixtureState.counts.login}-${Date.now()}`,
      expiresIn: fixtureState.loginExpiresIn,
      user: e2eUser,
    })
  }
  if (url.pathname === '/api/auth/refresh' && request.method === 'POST') {
    fixtureState.counts.refresh += 1
    // S5/S6: a session the server refuses is refused at the refresh boundary
    // too (a revoked/expired grant never mints new tokens). Since POO-382 the
    // admin client auto-refreshes on a validate 401; answering 200 here would
    // rotate the stored tokens mid-flow and break the session-ending CAS, so
    // the definite validate refusal must ride the original 401 back.
    if (fixtureState.validateFault) {
      return json(401, { code: fixtureState.validateFault.code, message: 'E2E fixture: session refused' })
    }
    if (fixtureState.armedRefresh429 > 0) {
      fixtureState.armedRefresh429 -= 1
      fixtureState.counts.refresh429 += 1
      return json(429, { code: 'rate_limited', message: 'E2E fixture: rate limited once' }, { 'Retry-After': '30' })
    }
    fixtureState.counts.refreshOk += 1
    return json(200, {
      accessToken: `e2e-access-r${fixtureState.counts.refresh}-${Date.now()}`,
      refreshToken: `e2e-refresh-r${fixtureState.counts.refresh}-${Date.now()}`,
      // S3 keeps the whole window short-lived: the setup login used
      // expiresIn=2, so refreshed tokens must not silently outlive it and
      // skip the armed 429 at the relaunch.
      expiresIn: fixtureState.loginExpiresIn,
    })
  }
  if (url.pathname === '/api/auth/validate' && request.method === 'POST') {
    fixtureState.counts.validate += 1
    if (fixtureState.validateFault) {
      return json(401, { code: fixtureState.validateFault.code, message: 'E2E fixture: session refused' })
    }
    return json(200, { valid: true, user: e2eUser, configVersion: null })
  }
  if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
    fixtureState.counts.logout += 1
    return json(200, { success: true })
  }
  if (url.pathname === '/api/llm-connections' && request.method === 'GET') {
    if (fixtureState.armedConnection403 > 0) {
      fixtureState.armedConnection403 -= 1
      fixtureState.counts.connection403 += 1
      // Bare 403 with an HTML body (the WAF interstitial shape): no machine
      // code in the body, so it must stay a feature-level error (LS-07).
      return new Response('<html><body>E2E fixture WAF interstitial</body></html>', {
        status: 403,
        headers: { 'Content-Type': 'text/html' },
      })
    }
    fixtureState.counts.connectionOk += 1
    const productSpaceId = url.searchParams.get('productSpaceId')
    return json(200, {
      configVersion: 'session-persistence-e2e-1',
      connections: [],
      defaultConnection: null,
      ...(productSpaceId ? { productSpaceId } : {}),
    })
  }
  if (url.pathname === '/api/me/product-spaces' && request.method === 'GET') {
    return json(200, fixtureState.productSpaces)
  }
  const catalogMatch = /^\/api\/product-spaces\/([^/]+)\/catalog$/.exec(url.pathname)
  if (catalogMatch && request.method === 'GET') {
    fixtureState.counts.catalog += 1
    return json(200, {
      contractVersion: CONTRACT_VERSION,
      productSpaceId: decodeURIComponent(catalogMatch[1]!),
      catalogRevision: 'session-persistence-e2e-catalog-1',
      entries: [],
    })
  }
  return json(404, { error: { code: 'not_found', message: 'E2E fixture route' } })
}

function startAdminFixture(): void {
  adminServer = Bun.serve({
    hostname: '127.0.0.1',
    port: fixturePort,
    idleTimeout: 30,
    fetch: request => fixtureFetch(request),
  })
  adminBaseUrl = `http://127.0.0.1:${adminServer.port}`
}

function stopAdminFixture(): void {
  adminServer?.stop(true)
  adminServer = undefined
}

function runChecked(command: string[], cwd: string, env?: Record<string, string>): void {
  const result = Bun.spawnSync(command, {
    cwd,
    env: { ...process.env, ...env },
    stderr: 'inherit',
    stdout: 'inherit',
  })
  if (result.exitCode !== 0) {
    throw new Error(`Command failed (${result.exitCode}): ${command.join(' ')}`)
  }
}

/**
 * Keep the E2E bundles on this tree's workspace packages even when
 * node_modules is a symlink to another worktree (see workspace-packages.ts).
 */
const resolveWorkspacePackages: Plugin = {
  name: 'polo-workspace-packages-from-this-tree',
  setup(buildContext) {
    buildContext.onResolve({ filter: /^@polo-ai\// }, args => {
      const path = resolveWorkspacePackage(rootDirectory, args.path)
      return path ? { path } : undefined
    })
  },
}

function buildRenderer(): void {
  const rendererDirectory = join(rootDirectory, 'apps/electron/dist/renderer')
  if (existsSync(rendererDirectory)) rmSync(rendererDirectory, { force: true, recursive: true })
  // Same build as electron:build:renderer, through the E2E Vite config that
  // keeps workspace packages on this tree.
  runChecked(
    ['bun', 'run', 'vite', 'build', '--config', 'apps/electron/e2e/credential-recovery/vite.config.ts'],
    rootDirectory,
    { NODE_OPTIONS: '--max-old-space-size=4096' },
  )
}

async function buildElectronFixture(): Promise<void> {
  const skipRenderer = process.env.POLO_AI_E2E_SKIP_RENDERER_BUILD === '1'
  if (!skipRenderer) {
    buildRenderer()
  }
  if (!existsSync(rendererHtml)) {
    throw new Error(`Production Renderer build is missing: ${rendererHtml}`)
  }
  mkdirSync(bundleDirectory, { recursive: true })
  // Same externals as electron:build:main — koffi ships platform .node
  // binaries that esbuild cannot bundle; it is require()d at runtime.
  await Promise.all([
    build({
      absWorkingDir: rootDirectory,
      bundle: true,
      entryPoints: ['apps/electron/e2e/session-persistence/main.ts'],
      external: ['electron', 'koffi'],
      format: 'cjs',
      outfile: mainOutput,
      platform: 'node',
      plugins: [resolveWorkspacePackages],
      target: 'node20',
    }),
    build({
      absWorkingDir: rootDirectory,
      bundle: true,
      entryPoints: ['apps/electron/src/preload/bootstrap.ts'],
      external: ['electron', 'koffi'],
      format: 'cjs',
      outfile: preloadOutput,
      platform: 'node',
      plugins: [resolveWorkspacePackages],
      target: 'node20',
    }),
  ])
}

function prepareConfigDirectory(scenario: Scenario): string {
  const configDirectory = join(temporaryDirectory, `config-${scenario}`)
  const workspaceDirectory = join(configDirectory, 'workspace')
  mkdirSync(workspaceDirectory, { recursive: true })
  writeFileSync(join(configDirectory, 'config.json'), JSON.stringify({
    workspaces: [{
      id: 'session-persistence-e2e-workspace',
      name: 'Session Persistence E2E',
      slug: 'session-persistence-e2e',
      rootPath: workspaceDirectory,
      createdAt: Date.now(),
    }],
    activeWorkspaceId: 'session-persistence-e2e-workspace',
    activeSessionId: null,
    adminUrl: adminBaseUrl,
  }, null, 2))
  return configDirectory
}

interface BootResult {
  exitCode: number
  phases: string[]
  passed: boolean
}

/** One electron boot; resolves when the process exits. */
async function runBoot(scenario: Scenario, boot: 'setup' | 'assert', configDirectory: string, onEvent?: (phase: string) => void): Promise<BootResult> {
  // POLO_AI_SHARED_CREDENTIALS_DIR would redirect the store under test away
  // from the throwaway directory; never forward it to the Electron process.
  const { POLO_AI_SHARED_CREDENTIALS_DIR: _sharedCredentialsDir, ...inheritedEnv } = process.env
  const electron = Bun.spawn([
    electronExecutable,
    mainOutput,
    preloadOutput,
    rendererHtml,
    adminBaseUrl,
    scenario,
    boot,
  ], {
    cwd: rootDirectory,
    env: {
      ...inheritedEnv,
      NODE_ENV: 'development',
      POLO_AI_CONFIG_DIR: configDirectory,
      POLO_AI_E2E_SCREENSHOT_DIR: screenshotDirectory ?? '',
      POLO_AI_E2E_SHOW_WINDOW: showWindow ? '1' : '0',
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    },
    stderr: 'pipe',
    stdout: 'pipe',
  })
  const decoder = new TextDecoder()
  const phases: string[] = []
  let passed = false
  const readStream = async (stream: ReadableStream<Uint8Array>, sink: (line: string) => void) => {
    const reader = stream.getReader()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        sink(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
      }
    }
    if (buffer) sink(buffer)
  }
  await Promise.all([
    readStream(electron.stdout, line => {
      try {
        const parsed = JSON.parse(line) as { event?: string; phase?: string }
        if (parsed.event === 'session_persistence_e2e' && typeof parsed.phase === 'string') {
          phases.push(parsed.phase)
          onEvent?.(parsed.phase)
        }
        if (parsed.event === 'session_persistence_e2e_pass') passed = true
      } catch {
        /* not a harness event line */
      }
      console.log(`[electron:${scenario}:${boot}] ${line}`)
    }),
    readStream(electron.stderr, line => console.error(`[electron:${scenario}:${boot}:stderr] ${line}`)),
  ])
  const exitCode = await electron.exited
  return { exitCode, phases, passed }
}

function readStoredDeviceId(configDirectory: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(configDirectory, 'device-identity.json'), 'utf8')) as { deviceId?: string }
    return typeof parsed.deviceId === 'string' ? parsed.deviceId : null
  } catch {
    return null
  }
}

interface ScenarioOutcome {
  scenario: Scenario
  ok: boolean
  detail: string
}

async function runScenario(scenario: Scenario): Promise<ScenarioOutcome> {
  resetFixtureState(scenario)
  const configDirectory = prepareConfigDirectory(scenario)
  console.log(JSON.stringify({ event: 'session_persistence_e2e_scenario_start', scenario, configDirectory, adminBaseUrl }))

  try {
    // Boot 1 — sign in, commit the space, quit.
    const setup = await runBoot(scenario, 'setup', configDirectory)
    if (!setup.passed || setup.exitCode !== 0) {
      return { scenario, ok: false, detail: `setup boot failed (exit ${setup.exitCode}, pass=${setup.passed}, phases=${JSON.stringify(setup.phases)})` }
    }
    const deviceIdAfterSetup = readStoredDeviceId(configDirectory)
    if (!deviceIdAfterSetup) {
      return { scenario, ok: false, detail: 'device-identity.json missing after the setup boot' }
    }

    // Per-scenario inter-boot arming.
    if (scenario === 's3-refresh-429-keeps-session') {
      fixtureState.armedRefresh429 = 1
      // The token from the setup login (expiresIn=2) is already expired by now.
      await new Promise(resolve => setTimeout(resolve, 2_300))
    } else if (scenario === 's4-business-403-keeps-session') {
      fixtureState.armedConnection403 = 1
    } else if (scenario === 's5-revoked-session-kicked') {
      fixtureState.validateFault = { code: 'token_revoked' }
    } else if (scenario === 's6-idle-expired-message') {
      fixtureState.validateFault = { code: 'token_expired' }
    } else if (scenario === 's7-offline-relaunch-direct') {
      stopAdminFixture()
      console.log(JSON.stringify({ event: 'session_persistence_e2e_fixture_stopped', scenario }))
    }

    // Boot 2 — the relaunch against the SAME config dir.
    const assert = await runBoot(scenario, 'assert', configDirectory, phase => {
      // S7: bring the fixture back once the offline view is up, so the
      // scenario can prove recovery through the production retry.
      if (scenario === 's7-offline-relaunch-direct' && phase === 'offline_view_reached' && !adminServer) {
        startAdminFixture()
        console.log(JSON.stringify({ event: 'session_persistence_e2e_fixture_restarted', scenario }))
      }
    })
    if (!assert.passed || assert.exitCode !== 0) {
      return { scenario, ok: false, detail: `assert boot failed (exit ${assert.exitCode}, pass=${assert.passed}, phases=${JSON.stringify(assert.phases)})` }
    }

    // Driver-side evidence checks (fixture counters + identity stability).
    const deviceIdAfterAssert = readStoredDeviceId(configDirectory)
    const checks: Array<[string, boolean]> = []
    if (scenario === 's2-logout-relogin-memory') {
      checks.push(['deviceId stable across the two boots', deviceIdAfterAssert === deviceIdAfterSetup])
      checks.push(['fixture saw exactly one login per boot', fixtureState.counts.login === 2])
      checks.push(['fixture saw the same x-polo-device-id across boots', fixtureState.deviceIdsSeen.has(deviceIdAfterSetup)])
    }
    if (scenario === 's3-refresh-429-keeps-session') {
      checks.push(['refresh answered 429 exactly once', fixtureState.counts.refresh429 === 1])
      checks.push(['a later refresh succeeded', fixtureState.counts.refreshOk >= 1])
      checks.push(['no re-login was needed', fixtureState.counts.login === 1])
    }
    if (scenario === 's4-business-403-keeps-session') {
      checks.push(['/api/llm-connections answered a bare 403 exactly once', fixtureState.counts.connection403 === 1])
      checks.push(['no re-login and no logout happened', fixtureState.counts.login === 1 && fixtureState.counts.logout === 0])
    }
    if (scenario === 's5-revoked-session-kicked') {
      checks.push(['re-login after the kick succeeded', fixtureState.counts.login === 2])
      // POO-401 follow-up: since POO-382 the client answers the boot validate
      // 401 with ONE refused refresh (the fixture refuses it too) and ends the
      // session — one definite refusal is the whole wire story now.
      checks.push(['validate refused with the definite 401', fixtureState.counts.validate >= 1])
    }
    if (scenario === 's6-idle-expired-message') {
      checks.push(['validate refused with 401 token_expired', fixtureState.validateFault?.code === 'token_expired' && fixtureState.counts.validate >= 1])
      checks.push(['no re-login happened', fixtureState.counts.login === 1])
    }
    if (scenario === 's7-offline-relaunch-direct') {
      checks.push(['deviceId stable across the two boots', deviceIdAfterAssert === deviceIdAfterSetup])
      checks.push(['offline boot never re-logged-in', fixtureState.counts.login === 1])
    }
    const failed = checks.filter(([, ok]) => !ok)
    for (const key of Object.keys(cumulativeCounts) as Array<keyof typeof cumulativeCounts>) {
      cumulativeCounts[key] += fixtureState.counts[key]
    }
    if (failed.length > 0) {
      return { scenario, ok: false, detail: `fixture evidence failed: ${failed.map(([label]) => label).join('; ')}` }
    }
    return { scenario, ok: true, detail: 'all boots passed, fixture evidence consistent' }
  } catch (error) {
    return { scenario, ok: false, detail: `driver error: ${String(error)}` }
  }
}

async function main(): Promise<void> {
  reserveFixturePort()
  startAdminFixture()
  await buildElectronFixture()
  const outcomes: ScenarioOutcome[] = []
  for (const scenario of scenarios) {
    outcomes.push(await runScenario(scenario))
  }
  console.log('')
  for (const outcome of outcomes) {
    console.log(`${outcome.ok ? 'PASS' : 'FAIL'} ${outcome.scenario} — ${outcome.detail}`)
  }
  console.log(JSON.stringify({
    event: 'session_persistence_e2e_complete',
    scenarios,
    fixture: {
      adminFixtureUrl: adminBaseUrl,
      totals: {
        logins: cumulativeCounts.login,
        validates: cumulativeCounts.validate,
        refreshes: cumulativeCounts.refresh,
      },
    },
    screenshotDirectory: screenshotDirectory ?? null,
  }))
  if (outcomes.some(outcome => !outcome.ok)) {
    throw new Error(`Session persistence E2E failed: ${outcomes.filter(outcome => !outcome.ok).map(outcome => outcome.scenario).join(', ')}`)
  }
}

try {
  await main()
} finally {
  stopAdminFixture()
  rmSync(temporaryDirectory, { force: true, recursive: true })
  rmSync(bundleDirectory, { force: true, recursive: true })
}
