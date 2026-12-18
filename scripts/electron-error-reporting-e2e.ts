/**
 * POO-222 K4 — automatic error reporting E2E runner (loopback only).
 *
 * Owns ONE loopback HTTP fixture on 127.0.0.1 that plays both roles:
 * - the polo-admin stand-in for the auth routes the desktop calls, and
 * - the error reporting ingest endpoint, recording every Sentry Envelope
 *   POST it receives (and refusing nothing silently).
 *
 * Modes, each a native Electron launch of apps/electron/e2e/error-reporting.
 * The host drives the production renderer through the production preload
 * (apps/electron/e2e/support-report is the model) and never opens an RPC
 * client of its own in the main process (POO-227 fix 4):
 * - `unconfigured`:  no ingest URL baked in. The diagnostic log says
 *                    `configured:false`, the app works as usual (login page,
 *                    a refused and an accepted sign-in) and the receiver must
 *                    end the run with a request count of exactly zero
 *                    (OBS-RPT-05).
 * - `reporting`:     DSN = this fixture. Asserts the received envelopes: the
 *                    status record says `configured:true`; a `console.error`
 *                    carrying labeled and unlabeled credentials arrives with
 *                    message, extra and breadcrumbs redacted (POO-227 P1);
 *                    abnormal previous exit, main + renderer uncaught
 *                    exceptions scrubbed and no session or attachment item;
 *                    the refused sign-in with its error code; the post-login
 *                    sync failure carrying the account hash (SHA-256 of the
 *                    fixture's UUID user id, POO-227 P2); a refused attempt
 *                    for another account while that one is still signed in,
 *                    whose failure event carries no account hash while the
 *                    event after it carries the signed-in account's
 *                    (POO-227, third round); and the settings toggle (off:
 *                    nothing is sent; on: reporting resumes) (OBS-RPT-01..04).
 *                    POO-343: the fixture also records `POST /api/client-errors`
 *                    (the polo-admin mirror) and asserts a compact, scrubbed
 *                    batch with the desktop identity header, no Bearer, the
 *                    tag allowlist plus account_hash, and the field caps
 *                    (CERR-01/02/04/05).
 * - `queue-stage`:   DSN = a port with no listener. One capture is queued
 *                    offline, then the toggle goes off (purge + gate).
 * - `queue-after`:   same config dir, DSN = the fixture again, toggle back on.
 *                    The purged queue must never arrive; a fresh capture must
 *                    (OBS-RPT-02 "已排队的不再发送").
 * - `early` (POO-420 PERF2A-04): three captures happen on the renderer's
 *                    LOGIN page — before the renderer Sentry chunk has loaded.
 *                    The ordering is constructive: one scripted evaluation
 *                    arms three sequential timers (POO-420 review item 2) and
 *                    the first capture triggers the chunk's load, whose
 *                    request the debugger's Fetch hold parks — matched to the
 *                    exact manifest chunk, and the parked count must be > 0:
 *                    an uncaught exception, an unhandled rejection and a
 *                    credential-carrying console.error. All three must arrive
 *                    scrubbed, each exactly once, with the global-handler
 *                    mechanisms; the console line must have printed exactly
 *                    once (the replay prints nothing). No capture-ORDER
 *                    assertion is made here — envelope arrival is transport
 *                    completion order — so the replay order is pinned by the
 *                    renderer unit tests
 *                    (`apps/electron/src/renderer/lib/__tests__/error-reporting.isolated.ts`).
 * - `boundary` (POO-420 item B): on a signed-in workbench a component under
 *                    no nested boundary is crashed (an always-throwing
 *                    `useState` updater dispatched on a fiber reached from a
 *                    stable `data-testid`). React logs the boundary-caught
 *                    error through `console.error` BEFORE the root boundary's
 *                    `componentDidCatch`, so exactly ONE event must arrive
 *                    for the crash — mechanism
 *                    `auto.function.react.error_boundary`, a react component
 *                    stack present — and no second console-mechanism event
 *                    for the same error.
 *
 * Every Electron launch is bounded by a watchdog here as well as in the host:
 * a hung run fails with what it printed, it never waits forever.
 *
 * Env: POLO_AI_E2E_SKIP_RENDERER_BUILD=1 reuses apps/electron/dist/renderer.
 */
import { randomBytes } from 'node:crypto'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { build, type Plugin } from 'esbuild'
import { resolveWorkspacePackage } from '../apps/electron/e2e/credential-recovery/workspace-packages'

const rootDirectory = join(import.meta.dir, '..')
const electronExecutable = require('electron') as string
const temporaryDirectory = mkdtempSync(join(tmpdir(), 'polo-error-reporting-e2e-'))
const bundleDirectory = join(rootDirectory, 'apps/electron/dist/e2e/error-reporting')
const mainOutput = join(bundleDirectory, 'main.cjs')
const preloadOutput = join(bundleDirectory, 'bootstrap-preload.cjs')
const rendererHtml = join(rootDirectory, 'apps/electron/dist/renderer/index.html')

const skipRendererBuild = process.env.POLO_AI_E2E_SKIP_RENDERER_BUILD === '1' && existsSync(rendererHtml)

/** What the fixture recorded for one envelope POST. */
interface RecordedEnvelope {
  path: string
  contentType: string | null
  /** Parsed event payloads (only JSON event items; screenshots would show as attachments). */
  events: Array<Record<string, unknown>>
  /** Item headers, so attachments/screenshots can be asserted absent. */
  itemTypes: string[]
}

/** What the fixture recorded for one `/api/client-errors` mirror POST (POO-343). */
interface RecordedClientErrorsPost {
  /** The desktop identity header the ingest contract requires. */
  poloClient: string | null
  /** Must be absent: the mirror is anonymous by contract. */
  authorization: string | null
  traceId: string | null
  body: { events?: unknown } | null
}

const state = {
  login: 'reject',
  sync: 'ok',
  loginCount: 0,
  loginRefusals: 0,
  envelopeRequests: 0,
  envelopes: [] as RecordedEnvelope[],
  clientErrorsPosts: [] as RecordedClientErrorsPost[],
}
let fixtureServer: ReturnType<typeof Bun.serve> | undefined
// POO-401: minted desktop-login flows (flowId → pollToken + whether its first
// refusal has been counted yet), so one refused flow counts exactly once.
const desktopFlows = new Map<string, { pollToken: string; refusals: number }>()
let fixturePort = 0
/**
 * The loopback DSN of the fixture. Set by `startFixture()`: the port is only
 * known once the server listens, so this must not be derived at module load
 * (it then reads `:0` and every envelope is refused, POO-227 fix 4).
 */
let fixtureDsn = ''

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try { return await request.json() as Record<string, unknown> } catch { return null }
}

/** Parse a Sentry Envelope body into its event payloads. */
function parseEnvelope(body: ArrayBuffer): { events: Array<Record<string, unknown>>; itemTypes: string[] } {
  const text = new TextDecoder().decode(body)
  const lines = text.split('\n')
  const itemTypes: string[] = []
  const events: Array<Record<string, unknown>> = []
  // Envelope: header line, then per item: header line (+ payload for JSON items).
  let index = 1
  while (index < lines.length) {
    let itemHeader: Record<string, unknown> = {}
    try { itemHeader = JSON.parse(lines[index]!) as Record<string, unknown> } catch { break }
    const type = typeof itemHeader.type === 'string' ? itemHeader.type : 'unknown'
    itemTypes.push(type)
    index += 1
    if (type === 'event' && index < lines.length) {
      try { events.push(JSON.parse(lines[index]!) as Record<string, unknown>) } catch { /* tolerate */ }
      index += 1
    }
  }
  return { events, itemTypes }
}

function startFixture(): void {
  fixtureServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/__e2e/control' && request.method === 'POST') {
        const next = await readJson(request)
        if (next?.login === 'reject' || next?.login === 'accept') state.login = next.login
        if (next?.sync === 'ok' || next?.sync === 'fail') state.sync = next.sync
        return json(200, { ok: true, state: { login: state.login, sync: state.sync } })
      }
      if (url.pathname === '/__e2e/envelopes' && request.method === 'GET') {
        return json(200, { requestCount: state.envelopeRequests, envelopes: state.envelopes })
      }
      // POO-343: the second recorder — the polo-admin mirror ingest.
      if (url.pathname === '/api/client-errors' && request.method === 'POST') {
        state.clientErrorsPosts.push({
          poloClient: request.headers.get('x-polo-client'),
          authorization: request.headers.get('authorization'),
          traceId: request.headers.get('x-polo-trace-id'),
          body: await readJson(request),
        })
        return json(202, { accepted: 1, rejected: 0 })
      }
      if (url.pathname === '/__e2e/client-errors' && request.method === 'GET') {
        return json(200, { posts: state.clientErrorsPosts })
      }
      // Admin auth routes (the shape the desktop's public admin client expects).
      if (url.pathname === '/api/auth/config' && request.method === 'GET') {
        // POO-401: the login card offers the browser flow only.
        return json(200, { phoneAuthEnabled: false, browserLoginEnabled: true })
      }
      // === POO-401: the desktop-login flow (the only login path now). Under
      // login=accept the first poll answers ready with the same payload the
      // login route used to issue; under login=reject every poll answers 401
      // invalid_credentials (the refusal counter ticks once per flow so the
      // one-refused-one-accepted invariant below survives the retry budget).
      // The authorize page answers 204 — a real browser open stays local.
      if (url.pathname === '/api/auth/desktop-login/init' && request.method === 'POST') {
        const flowId = randomBytes(32).toString('base64url')
        const pollToken = randomBytes(32).toString('base64url')
        desktopFlows.set(flowId, { pollToken, refusals: 0 })
        return json(200, {
          flowId,
          pollToken,
          authorizeUrl: `http://127.0.0.1:${fixtureServer?.port ?? 0}/desktop-login/authorize?flow=${flowId}`,
          pollIntervalMs: 500,
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        })
      }
      if (url.pathname === '/api/auth/desktop-login/poll' && request.method === 'POST') {
        const body = await request.json() as { flowId?: string; pollToken?: string }
        const flow = body.flowId ? desktopFlows.get(body.flowId) : undefined
        if (!flow || flow.pollToken !== body.pollToken) {
          return json(403, { error: { code: 'flow_invalid', message: 'flow gone' } })
        }
        if (state.login === 'reject') {
          flow.refusals += 1
          if (flow.refusals === 1) state.loginRefusals += 1
          return json(401, { error: { code: 'invalid_credentials', message: 'Invalid username or password' } })
        }
        desktopFlows.delete(body.flowId!)
        state.loginCount += 1
        return json(200, {
          status: 'ready',
          accessToken: `e2e-access-${randomBytes(12).toString('hex')}`,
          refreshToken: `e2e-refresh-${randomBytes(12).toString('hex')}`,
          expiresIn: 3600,
          user: {
            id: '550e8400-e29b-41d4-a716-446655440000',
            username: 'error-reporting-e2e',
            displayName: null,
            role: 'user',
            groupIds: [],
          },
        })
      }
      if (url.pathname === '/desktop-login/authorize' && request.method === 'GET') {
        return new Response(null, { status: 204 })
      }
      if (url.pathname === '/api/auth/login' && request.method === 'POST') {
        state.loginCount += 1
        if (state.login === 'accept') {
          return json(200, {
            accessToken: `e2e-access-${randomBytes(12).toString('hex')}`,
            refreshToken: `e2e-refresh-${randomBytes(12).toString('hex')}`,
            expiresIn: 3600,
            user: {
              id: '550e8400-e29b-41d4-a716-446655440000',
              username: 'error-reporting-e2e',
              displayName: null,
              role: 'user',
              groupIds: [],
            },
          })
        }
        state.loginRefusals += 1
        return json(401, { error: { code: 'invalid_credentials', message: 'Invalid username or password' } })
      }
      if (url.pathname === '/api/auth/validate' && request.method === 'POST') {
        return json(200, { valid: true, user: { id: '550e8400-e29b-41d4-a716-446655440000', username: 'error-reporting-e2e', displayName: null, role: 'user', groupIds: [] } })
      }
      if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
        return json(200, { success: true })
      }
      if (url.pathname === '/api/llm-connections' && request.method === 'GET') {
        if (state.sync === 'fail') return json(500, { error: { code: 'internal_error', message: 'fixture sync failure' } })
        return json(200, { configVersion: 'error-reporting-e2e-1', connections: [], defaultConnection: null })
      }
      if (url.pathname === '/api/me/product-spaces' && request.method === 'GET') {
        return json(200, {
          contractVersion: 1,
          personalProductSpaceId: 'ps-error-reporting-e2e',
          productSpaces: [{
            id: 'ps-error-reporting-e2e',
            kind: 'personal',
            name: '我的空间',
            accessMode: 'active',
            payer: { kind: 'account' },
          }],
        })
      }
      // The ingest endpoint: POST .../api/1/envelope/ — recorded, never lost.
      if (url.pathname.endsWith('/envelope') || url.pathname.endsWith('/envelope/')) {
        state.envelopeRequests += 1
        const body = await request.arrayBuffer()
        const parsed = parseEnvelope(body)
        state.envelopes.push({ path: url.pathname, contentType: request.headers.get('content-type'), events: parsed.events, itemTypes: parsed.itemTypes })
        return json(200, { ok: true })
      }
      return json(404, { error: { code: 'not_found', message: 'E2E fixture route' } })
    },
  })
  if (typeof fixtureServer.port !== 'number') throw new Error('The fixture did not report its port')
  fixturePort = fixtureServer.port
  fixtureDsn = `http://e2ekey@127.0.0.1:${fixturePort}/1`
}
/** The account hash the reporting mode must observe (SHA-256 of the UUID). */
const expectedAccountHash = createHash('sha256').update('550e8400-e29b-41d4-a716-446655440000').digest('hex').slice(0, 32)

const e2eUserSecrets = {
  mainUncaught: 'Hunter2MainSecret',
  rendererUncaught: 'Hunter2RendererSecret',
  verificationCode: '739104',
  wrongPassword: 'error-reporting-wrong-password',
  password: 'error-reporting-password',
} as const

/**
 * POO-227 P1: the fragments of the host's `console.error` line that must
 * arrive redacted in the message, in `extra` and in the breadcrumbs alike.
 */
const consoleLineSecrets = [
  'e2e-fake-token-0123456789abcdef',
  'hunter2-console',
  'eyJhbGciOiJIUzI1NiJ9',
  'c2lnbmF0dXJlLWZha2U',
  '13900000000',
] as const
/** The console line's own marker, which must arrive (redacted around it). */
const CONSOLE_MARKER = 'e2e console marker'
/** What the toggle-off captures carry: neither may ever arrive. */
const TOGGLE_OFF_SECRET = 'Hunter2ToggleSecret'
/**
 * POO-227 (third round), the host's markers for the refused attempt at
 * another account while the fixture's account is signed in: the failure
 * event's error code, and the uncaught exception captured right after it.
 */
const REFUSED_SWITCH_ERROR_CODE = 'E2E_SWITCH_REFUSED'
const AFTER_SWITCH_MARKER = 'uncaught after the refused account switch'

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

/** Keep workspace packages on this tree even when node_modules is a symlink. */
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
  runChecked(
    ['bun', 'run', 'vite', 'build', '--config', 'apps/electron/e2e/credential-recovery/vite.config.ts'],
    rootDirectory,
    { NODE_OPTIONS: '--max-old-space-size=4096' },
  )
}

async function buildHostBundle(): Promise<void> {
  mkdirSync(bundleDirectory, { recursive: true })
  // App-directory launch: app.getVersion() reads this package.json.
  const appPackage = JSON.parse(readFileSync(join(rootDirectory, 'apps/electron/package.json'), 'utf8')) as { version: string }
  writeFileSync(join(bundleDirectory, 'package.json'), `${JSON.stringify({
    name: 'polo-ai-error-reporting-e2e',
    productName: 'Polo AI',
    version: appPackage.version,
    main: 'main.cjs',
  }, null, 2)}\n`)
  await Promise.all([
    build({
      absWorkingDir: rootDirectory,
      bundle: true,
      entryPoints: ['apps/electron/e2e/error-reporting/main.ts'],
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

function prepareConfigDirectory(name: string): string {
  const configDirectory = join(temporaryDirectory, `config-${name}`)
  const workspaceDirectory = join(configDirectory, 'workspace')
  mkdirSync(workspaceDirectory, { recursive: true })
  writeFileSync(join(configDirectory, 'config.json'), JSON.stringify({
    workspaces: [{
      id: 'error-reporting-e2e-workspace',
      name: 'Error Reporting E2E',
      slug: 'error-reporting-e2e',
      rootPath: workspaceDirectory,
      createdAt: Date.now(),
    }],
    activeWorkspaceId: 'error-reporting-e2e-workspace',
    activeSessionId: null,
    adminUrl: `http://127.0.0.1:${fixturePort}`,
  }, null, 2))
  return configDirectory
}

/** Pre-seed the run marker so the next start reports an abnormal previous exit. */
function seedAbnormalExitMarker(configDirectory: string): void {
  const logsDirectory = join(configDirectory, 'logs')
  mkdirSync(logsDirectory, { recursive: true })
  // Same location the diagnostic log writer uses: <logs>/.diag-running.
  writeFileSync(join(logsDirectory, '.diag-running'), `${JSON.stringify({ pid: 0, startedAt: '2026-11-01T00:00:00.000Z' })}\n`)
}

async function readFixtureEnvelopes(): Promise<{ requestCount: number; envelopes: RecordedEnvelope[] }> {
  const response = await fetch(`http://127.0.0.1:${fixturePort}/__e2e/envelopes`)
  if (!response.ok) throw new Error(`Envelope read refused: ${response.status}`)
  return await response.json() as { requestCount: number; envelopes: RecordedEnvelope[] }
}

/** What the fixture's second recorder has received so far (POO-343). */
async function readClientErrorsPosts(): Promise<RecordedClientErrorsPost[]> {
  const response = await fetch(`http://127.0.0.1:${fixturePort}/__e2e/client-errors`)
  if (!response.ok) throw new Error(`Client-errors read refused: ${response.status}`)
  const body = await response.json() as { posts: RecordedClientErrorsPost[] }
  return body.posts
}

async function waitForCondition(description: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for ${description}`)
}

interface RunResult {
  exitCode: number
  passEvent: boolean
  /** The host's own JSON event lines (`{"event":"error_reporting_e2e_…"`), in
   * print order — the early mode's held-request count is asserted from them. */
  hostEvents: Array<Record<string, unknown>>
}

/** One host launch may not take longer than this; a hung one is killed and named.
 * (POO-343 review P2-4: the reporting mode's toggle-off hold is 11.5 s, so the
 * watchdog stays above the host's own 120 s timeout.) */
const HOST_TIMEOUT_MS = 150_000
/** Grace after the watchdog's SIGTERM before it escalates to SIGKILL. */
const WATCHDOG_GRACE_MS = 2_000

async function runElectron(mode: string, configDirectory: string, dsn: string, needsRenderer: boolean): Promise<RunResult> {
  if (needsRenderer && !existsSync(rendererHtml)) {
    throw new Error(`Renderer build is missing: ${rendererHtml}`)
  }
  console.log(JSON.stringify({ event: 'error_reporting_e2e_mode', mode, configDirectory, dsn: dsn === fixtureDsn ? 'fixture' : dsn.replace(/:[0-9]+\//, ':<port>/') }))
  // POLO_AI_SHARED_CREDENTIALS_DIR would redirect the store under test; never
  // forward it to the Electron process.
  const { POLO_AI_SHARED_CREDENTIALS_DIR: _sharedCredentialsDir, ...inheritedEnv } = process.env
  const electron = Bun.spawn([
    electronExecutable,
    bundleDirectory,
    preloadOutput,
    rendererHtml,
    `http://127.0.0.1:${fixturePort}`,
    mode,
    dsn,
  ], {
    cwd: rootDirectory,
    env: {
      ...inheritedEnv,
      NODE_ENV: 'development',
      POLO_AI_CONFIG_DIR: configDirectory,
      // POO-343 review (P3): the mirror sink only runs in a packaged build
      // (the same signal logger.ts uses for debug mode). The host mirrors the
      // production wiring, so the runner launches it as "packaged" — without
      // this the sink would be dev-gated off and every mirror assertion below
      // would fail.
      POLO_AI_IS_PACKAGED: 'true',
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    },
    stderr: 'pipe',
    stdout: 'pipe',
  })
  let passEvent = false
  const hostEvents: Array<Record<string, unknown>> = []
  /** The host's output, for the failure message of a run that never finished. */
  const outputLines: string[] = []
  let timedOut = false
  /** The escalation timer armed by the watchdog; cleared once the host is gone. */
  let graceKill: ReturnType<typeof setTimeout> | undefined
  // The host bounds every one of its waits and carries its own watchdog; this
  // one is for the case where its main thread is blocked for good (that is
  // what a WsRpcClient in the main process used to do, POO-227 fix 4). A
  // blocked main thread does not run Electron's SIGTERM handling either, so
  // the term signal gets a grace period and is then escalated to SIGKILL.
  const watchdog = setTimeout(() => {
    timedOut = true
    console.error(JSON.stringify({ event: 'error_reporting_e2e_host_timeout', mode, timeoutMs: HOST_TIMEOUT_MS }))
    electron.kill()
    graceKill = setTimeout(() => {
      if (electron.exitCode === null) electron.kill('SIGKILL')
    }, WATCHDOG_GRACE_MS)
    graceKill.unref?.()
  }, HOST_TIMEOUT_MS)
  const readStream = async (stream: ReadableStream<Uint8Array>, isError: boolean): Promise<void> => {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const emit = (line: string): void => {
      if (line.includes(`error_reporting_e2e_pass_${mode}`)) passEvent = true
      if (line.includes('"event":"error_reporting_e2e_')) {
        try { hostEvents.push(JSON.parse(line) as Record<string, unknown>) } catch { /* not a JSON event line */ }
      }
      outputLines.push(line)
      if (isError) console.error(`[electron:${mode}:stderr] ${line}`)
      else console.log(`[electron:${mode}] ${line}`)
    }
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let newline = buffer.indexOf('\n')
        while (newline !== -1) {
          emit(buffer.slice(0, newline))
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf('\n')
        }
      }
      if (buffer) emit(buffer)
    } catch (error) {
      // The reader may be torn down when the watchdog kills the process.
      if (!timedOut) throw error
    }
  }
  try {
    await Promise.all([
      readStream(electron.stdout, false),
      readStream(electron.stderr, true),
    ])
    const exitCode = await electron.exited
    if (timedOut) {
      throw new Error(`Host "${mode}" did not finish within ${HOST_TIMEOUT_MS}ms and was killed. Last output:\n${outputLines.slice(-40).join('\n')}`)
    }
    return { exitCode, passEvent, hostEvents }
  } finally {
    clearTimeout(watchdog)
    if (graceKill !== undefined) clearTimeout(graceKill)
  }
}

/** A run that did not pass: say why, with the host's own error and the receiver's view when it left one. */
function assertPassed(result: RunResult, mode: string, configDirectory: string): void {
  if (result.exitCode === 0 && result.passEvent) return
  const errorFile = join(configDirectory, 'e2e-run-error')
  const hostError = existsSync(errorFile) ? readFileSync(errorFile, 'utf8').trim() : null
  const seen = state.envelopes.map(envelope => ({ itemTypes: envelope.itemTypes, messages: envelope.events.map(event => event.message) }))
  throw new Error([
    `${mode} run failed: ${JSON.stringify(result)}`,
    hostError ? `host error: ${hostError}` : null,
    `receiver so far: ${state.envelopeRequests} request(s) ${JSON.stringify(seen).slice(0, 2000)}`,
  ].filter(Boolean).join('; '))
}

/** The startup status record as the diagnostic log on disk states it. */
function assertStatusRecord(configDirectory: string, configured: boolean): void {
  const expected = `"configured":${configured}`
  const tail = readFileSync(join(configDirectory, 'logs', 'diag.log'), 'utf8')
  if (!tail.includes('error_reporting_status') || !tail.includes(expected)) {
    throw new Error(`The diagnostic log lacks the error_reporting_status record with ${expected}`)
  }
}

/**
 * Each launch starts from the fixture's default knobs: the knobs live in
 * this process, so without the reset an earlier mode's "accept" would turn
 * the next mode's refused sign-in into an accepted one.
 */
function resetFixtureControl(): void {
  state.login = 'reject'
  state.sync = 'ok'
}

function allText(envelopes: RecordedEnvelope[]): string {
  return JSON.stringify(envelopes)
}

/** The events whose flattened JSON contains the fragment. */
function eventsWith(envelopes: RecordedEnvelope[], fragment: string): Array<Record<string, unknown>> {
  const found: Array<Record<string, unknown>> = []
  for (const envelope of envelopes) {
    for (const event of envelope.events) {
      if (JSON.stringify(event).includes(fragment)) found.push(event)
    }
  }
  return found
}

function tagsOf(event: Record<string, unknown>): Record<string, string> {
  return (event.tags ?? {}) as Record<string, string>
}

/**
 * PERF2A-04 (POO-420 A2) — the early-error scenario's receiver-side view.
 * The markers/secrets here mirror the host's `runEarly` (kept in sync by the
 * shared e2e conventions; they live on both sides like the reporting ones).
 * Asserted: each of the three pre-load captures arrived EXACTLY ONCE,
 * scrubbed, with the global-handler mechanisms
 * (`auto.browser.global_handlers.onerror` /
 * `auto.browser.global_handlers.onunhandledrejection`, `handled:false`) and
 * the console capture as a `console`-logger event, and every event carries a
 * numeric timestamp.
 * (POO-420 review item 5: NO capture-ORDER assertion lives here anymore —
 * see the block comment below `assertEarlyEnvelopes` for why the previous
 * timestamp comparison proved nothing — the replay ORDER is pinned
 * deterministically by the renderer unit tests
 * `apps/electron/src/renderer/lib/__tests__/error-reporting.isolated.ts`.)
 */
const EARLY_UNCAUGHT_MARKER = 'e2e early uncaught'
const EARLY_REJECTION_MARKER = 'e2e early rejection'
const EARLY_CONSOLE_MARKER = 'e2e early console marker'
const EARLY_UNCAUGHT_SECRET = 'e2e-early-token-0fedcba987654321'
const EARLY_REJECTION_SECRET = 'e2e-early-password-hunter2-early'
const EARLY_CONSOLE_SECRET = 'e2e-early-console-token-fedcba9876543210'

/** The boundary mode's crash marker (host's runBoundary), kept in sync. */
const BOUNDARY_CRASH_MARKER = 'e2e root boundary crash'

/** The first exception value's mechanism of an event. */
function firstMechanism(event: Record<string, unknown>): { type?: string; handled?: boolean } {
  return ((event.exception as { values?: Array<{ mechanism?: { type?: string; handled?: boolean } }> } | undefined)
    ?.values?.[0]?.mechanism) ?? {}
}

function assertEarlyEnvelopes(envelopes: RecordedEnvelope[]): void {
  if (envelopes.length === 0) throw new Error('No envelopes arrived for the early-error scenario')
  const flattened = allText(envelopes)
  for (const secret of [EARLY_UNCAUGHT_SECRET, EARLY_REJECTION_SECRET, EARLY_CONSOLE_SECRET]) {
    if (flattened.includes(secret)) throw new Error(`An early-scenario secret leaked into reporting: ${secret}`)
  }

  const events = envelopes.flatMap(envelope => envelope.events)
  // Each early marker must arrive EXACTLY ONCE, on the event whose OWN
  // capture payload carries it (message / exception values / console
  // arguments — never breadcrumbs; a whole-event JSON search would wrongly
  // match events whose breadcrumbs reference an earlier capture). A second
  // report of the same capture (a replay bug, a double enqueue) fails here.
  const uncaught = events.filter(event => exceptionValues(event).includes(EARLY_UNCAUGHT_MARKER))
  const rejection = events.filter(event => exceptionValues(event).includes(EARLY_REJECTION_MARKER))
  const consoleEvents = events.filter(event =>
    JSON.stringify((event.extra as { arguments?: unknown } | undefined)?.arguments ?? '').includes(EARLY_CONSOLE_MARKER))
  if (uncaught.length !== 1) throw new Error(`Expected EXACTLY ONE early uncaught exception (${EARLY_UNCAUGHT_MARKER}), got ${uncaught.length}`)
  if (rejection.length !== 1) throw new Error(`Expected EXACTLY ONE early unhandled rejection (${EARLY_REJECTION_MARKER}), got ${rejection.length}`)
  if (consoleEvents.length !== 1) throw new Error(`Expected EXACTLY ONE early console.error (${EARLY_CONSOLE_MARKER}), got ${consoleEvents.length}`)

  // Every early event carries a numeric (seconds) timestamp — the SDK always
  // stamps events; a non-numeric one means a malformed event must fail the
  // step, not slip through (review item 5: no silent fallback to 0).
  for (const event of [...uncaught, ...rejection, ...consoleEvents]) {
    if (typeof event.timestamp !== 'number' || !Number.isFinite(event.timestamp)) {
      throw new Error(`An early-scenario event carries a non-numeric timestamp: ${JSON.stringify(event.timestamp)}`)
    }
  }

  // Scrubbed: the free text went through the same beforeSend redaction.
  for (const event of [...uncaught, ...rejection]) {
    if (!exceptionValues(event).includes('[REDACTED]')) throw new Error(`The early exception was not scrubbed: ${exceptionValues(event).slice(0, 200)}`)
  }
  const consoleMessage = typeof consoleEvents[0]!.message === 'string' ? consoleEvents[0]!.message as string : ''
  if (!consoleMessage.includes(EARLY_CONSOLE_MARKER) || !consoleMessage.includes('[REDACTED]')) {
    throw new Error(`The early console event message is not the redacted line: ${JSON.stringify(consoleMessage)}`)
  }

  // The mechanisms: what the SDK's own global handlers would have used.
  for (const event of uncaught) {
    const mechanism = firstMechanism(event)
    if (mechanism.type !== 'auto.browser.global_handlers.onerror' || mechanism.handled !== false) {
      throw new Error(`The early uncaught exception has mechanism ${JSON.stringify(mechanism)}, expected auto.browser.global_handlers.onerror/handled:false`)
    }
  }
  for (const event of rejection) {
    const mechanism = firstMechanism(event)
    if (mechanism.type !== 'auto.browser.global_handlers.onunhandledrejection' || mechanism.handled !== false) {
      throw new Error(`The early rejection has mechanism ${JSON.stringify(mechanism)}, expected auto.browser.global_handlers.onunhandledrejection/handled:false`)
    }
  }
  // The console capture went through the console integration (a console event).
  if (consoleEvents[0]!.logger !== 'console') {
    throw new Error(`The early console event is not a console capture: logger=${JSON.stringify(consoleEvents[0]!.logger)}`)
  }

  // POO-420 review item 5 — NO capture-order assertion here. The previous
  // ordering proof compared per-event timestamps, which proves nothing: the
  // replayed EXCEPTION events carry their ORIGINAL capture time (the replay
  // path pre-builds each event and stamps `event.timestamp` with the queued
  // record's time — `sentry-lazy.ts`), while the replayed console capture
  // carries the REPLAY time (the console integration builds its own event), so
  // the compared set mixes two clocks; and either way `<=` at millisecond
  // granularity is trivially true on ties (2 of 3 runs had the first two
  // events in the same millisecond). The claimed alternative order evidence
  // does not exist either: the comment below claimed the main process attaches
  // a `sentry.event` breadcrumb to every forwarded event, but no
  // `sentry.event` breadcrumb is produced anywhere in this SDK set (the string
  // appears in no installed @sentry/* package — @sentry/browser/@sentry/core
  // 10.x, @sentry/electron 7.x — nor in the app source; the only such
  // breadcrumbs are the renderer SDK's own internal integration records, and
  // they are not reproducible from the host side). Envelope POST arrival
  // order is transport completion order anyway. The replay ORDER is therefore
  // pinned where it is deterministic: the renderer unit tests in
  // `apps/electron/src/renderer/lib/__tests__/error-reporting.isolated.ts`
  // assert the queue replays in capture order against the facade.
}

/**
 * PERF2A-06 (POO-420 item B) — the boundary-crash scenario's receiver-side
 * view. React logs a boundary-caught error through `console.error` BEFORE
 * the root boundary's `componentDidCatch`, so the console integration's
 * capture would ship an UNTAGGED console-mechanism event and the boundary's
 * own tagged capture would be deduped away — the item-B `beforeSend` merge
 * is what turns the single delivered event into the root boundary's report.
 * Asserted: exactly ONE event carries the crash marker (its exception
 * values or message — never breadcrumbs), its mechanism is the root
 * boundary's `auto.function.react.error_boundary` (handled: the fallback IS
 * the handling), a react component stack is present, and NO console-mechanism
 * event carries the same error.
 */
function assertBoundaryEnvelopes(envelopes: RecordedEnvelope[]): void {
  if (envelopes.length === 0) throw new Error('No envelopes arrived for the boundary-crash scenario')

  const events = envelopes.flatMap(envelope => envelope.events)
  const crashEvents = events.filter(event => exceptionValues(event).includes(BOUNDARY_CRASH_MARKER)
    || event.message === BOUNDARY_CRASH_MARKER
    || String(event.message ?? '').includes(BOUNDARY_CRASH_MARKER))
  if (crashEvents.length !== 1) {
    throw new Error(`Expected EXACTLY ONE event for the boundary crash (${BOUNDARY_CRASH_MARKER}), got ${crashEvents.length}`)
  }
  const crashEvent = crashEvents[0]!

  const mechanism = firstMechanism(crashEvent)
  if (mechanism.type !== 'auto.function.react.error_boundary' || mechanism.handled !== true) {
    throw new Error(`The boundary crash event has mechanism ${JSON.stringify(mechanism)}, expected auto.function.react.error_boundary/handled:true`)
  }

  const componentStack = ((crashEvent.contexts as Record<string, Record<string, unknown>> | undefined)?.react ?? {}) as Record<string, unknown>
  const stack = componentStack.componentStack
  if (typeof stack !== 'string' || stack.length === 0 || !stack.includes('at ')) {
    throw new Error(`The boundary crash event carries no react component stack: ${JSON.stringify(stack)}`)
  }

  // No second, console-mechanism event for the same error: any OTHER event
  // whose own capture payload (message / exception values / console
  // arguments) carries the marker is a duplicate report of this crash.
  const consoleMechanismDuplicates = events.filter(event => event !== crashEvent && (
    exceptionValues(event).includes(BOUNDARY_CRASH_MARKER)
    || event.message === BOUNDARY_CRASH_MARKER
    || String(event.message ?? '').includes(BOUNDARY_CRASH_MARKER)
    || JSON.stringify((event.extra as { arguments?: unknown } | undefined)?.arguments ?? '').includes(BOUNDARY_CRASH_MARKER)
  ))
  if (consoleMechanismDuplicates.length > 0) {
    const mechanisms = consoleMechanismDuplicates.map(event => JSON.stringify(firstMechanism(event)))
    throw new Error(`A second event reported the same boundary crash: ${mechanisms.join(', ')}`)
  }
}

/**
 * POO-343 (CERR-01..06): the mirror posts' shape, scrubbing and identity —
 * the second recorder's view of the same run the envelopes came from.
 */
function assertClientErrorsMirror(posts: RecordedClientErrorsPost[]): void {
  if (posts.length === 0) throw new Error('No /api/client-errors mirror POST reached the recorder')

  const flattened = JSON.stringify(posts)
  for (const secret of [...Object.values(e2eUserSecrets), ...consoleLineSecrets, TOGGLE_OFF_SECRET, 'e2e-access-', 'e2e-refresh-']) {
    if (flattened.includes(secret)) throw new Error(`A secret leaked into the client-errors mirror: ${secret}`)
  }

  // POO-343 review (P2-4, CERR-03): the batch queued while the toggle was on
  // and every capture made while it was off must never reach the recorder.
  for (const marker of ['mirror queued just before toggle off', 'captured while toggle off', 'renderer console while toggle off']) {
    if (flattened.includes(marker)) throw new Error(`An off-window capture reached the client-errors recorder: ${marker}`)
  }

  for (const post of posts) {
    // CERR-01: the desktop identity header, an anonymous post with a trace id.
    if (!post.poloClient || !post.poloClient.startsWith('desktop/')) {
      throw new Error(`The mirror POST lacks the x-polo-client identity header: ${JSON.stringify(post.poloClient)}`)
    }
    if (post.authorization !== null) throw new Error('The mirror POST carried an Authorization header; it must be anonymous')
    if (post.traceId === null) throw new Error('The mirror POST lacks the x-polo-trace-id header')
    const events = post.body?.events
    if (!Array.isArray(events) || events.length === 0 || events.length > 20) {
      throw new Error(`The mirror POST carries an out-of-contract events array: ${JSON.stringify(events).slice(0, 200)}`)
    }
    for (const raw of events) {
      const event = raw as Record<string, unknown>
      // The compact shape only: no path, no breadcrumbs, no extra payload.
      const keys = Object.keys(event)
      for (const key of keys) {
        if (!['occurredAt', 'level', 'kind', 'name', 'message', 'stack', 'requestId', 'tags'].includes(key)) {
          throw new Error(`The mirror event carries a field outside the compact shape: ${key}`)
        }
      }
      if (typeof event.occurredAt !== 'string' || Number.isNaN(Date.parse(event.occurredAt))) {
        throw new Error(`The mirror event has no ISO occurredAt: ${JSON.stringify(event.occurredAt)}`)
      }
      if (event.level !== 'error' && event.level !== 'fatal') throw new Error(`The mirror event level is ${JSON.stringify(event.level)}`)
      if (typeof event.kind !== 'string' || event.kind.length === 0) throw new Error('The mirror event has no kind')
      const message = typeof event.message === 'string' ? event.message : ''
      if (message.length === 0 || message.length > 301) throw new Error(`The mirror message length is out of contract: ${message.length}`)
      if (event.stack !== undefined && (typeof event.stack !== 'string' || (event.stack as string).length > 601)) {
        throw new Error(`The mirror stack length is out of contract: ${JSON.stringify(event.stack).length}`)
      }
      // CERR-05: the tag allowlist is closed; RUM-only tags never ride.
      const tags = (event.tags ?? {}) as Record<string, unknown>
      for (const [key, value] of Object.entries(tags)) {
        if (!['error_code', 'auth_stage', 'issue_types', 'signal', 'status', 'request_id', 'account_hash'].includes(key)) {
          throw new Error(`The mirror event carries a tag outside the allowlist: ${key}`)
        }
        if (typeof value !== 'string' || (value as string).length > 201) {
          throw new Error(`The mirror tag ${key} is not a bounded string`)
        }
      }
    }
  }

  // CERR-02: the injected main uncaught exception is in the mirror, scrubbed,
  // as an uncaught_exception with the platform-independent compact fields.
  const uncaught = posts.flatMap(post => (post.body?.events ?? []) as Array<Record<string, unknown>>)
    .filter(event => typeof event.message === 'string' && (event.message as string).includes('main uncaught'))
  if (uncaught.length === 0) throw new Error('The main uncaught exception never reached the mirror recorder')
  for (const event of uncaught) {
    if (event.kind !== 'uncaught_exception') throw new Error(`The mirrored uncaught exception has kind ${JSON.stringify(event.kind)}`)
    const message = event.message as string
    if (!message.includes('[REDACTED]')) throw new Error('The mirrored uncaught exception was not scrubbed')
    if (JSON.stringify(event).includes(e2eUserSecrets.mainUncaught)) throw new Error('The mirrored exception carried the injected secret')
  }

  // The forwarded business failures keep their tags in the mirror.
  const loginFailures = posts.flatMap(post => (post.body?.events ?? []) as Array<Record<string, unknown>>)
    .filter(event => event.message === 'Login failed (server check)')
  if (loginFailures.length === 0) throw new Error('The refused sign-in never reached the mirror recorder')
  const loginTags = tagsOf(loginFailures[0]!)
  if (loginTags.auth_stage !== 'server') throw new Error(`The mirrored login failure stage differs: ${JSON.stringify(loginTags)}`)
  if (!loginTags.error_code) throw new Error('The mirrored login failure lacks its error code')
  if ('account_hash' in loginTags) throw new Error(`The refused sign-in was mirrored with an account hash although nobody was signed in: ${JSON.stringify(loginTags)}`)

  const syncFailures = posts.flatMap(post => (post.body?.events ?? []) as Array<Record<string, unknown>>)
    .filter(event => event.message === 'Post-login sync failed')
  if (syncFailures.length === 0) throw new Error('The post-login sync failure never reached the mirror recorder')
  if (tagsOf(syncFailures[0]!).account_hash !== expectedAccountHash) {
    throw Error(`The mirrored post-login sync failure lacks the account hash: ${JSON.stringify(tagsOf(syncFailures[0]))} != ${expectedAccountHash}`)
  }
}

/** The exception values of an event, joined. */
function exceptionValues(event: Record<string, unknown>): string {
  return ((event.exception as { values?: Array<{ value?: string }> } | undefined)?.values ?? [])
    .map(value => value.value ?? '')
    .join('\n')
}

function assertReportingEnvelopes(envelopes: RecordedEnvelope[]): void {
  // OBS-RPT-03 / POO-227 P1: no fixture value may ride along, in any envelope.
  const flattened = allText(envelopes)
  const secrets: ReadonlyArray<string> = [
    ...Object.values(e2eUserSecrets),
    ...consoleLineSecrets,
    TOGGLE_OFF_SECRET,
    // The tokens the fixture issues on the accepted sign-in.
    'e2e-access-',
    'e2e-refresh-',
  ]
  for (const secret of secrets) {
    if (flattened.includes(secret)) throw new Error(`A secret leaked into reporting: ${secret}`)
  }

  // No sessions and no attachments (screenshots, minidumps) anywhere
  // (OBS-RPT-03/04, POO-227): an envelope carries event items only.
  for (const envelope of envelopes) {
    for (const type of envelope.itemTypes) {
      if (type !== 'event') throw new Error(`Unexpected envelope item type "${type}": only events may be sent`)
    }
  }

  // OBS-RPT-04: the abnormal previous exit, as its own plain event.
  if (eventsWith(envelopes, 'Previous run exited abnormally').length === 0) {
    throw new Error('Missing the abnormal-exit event')
  }

  // POO-227 P1: the console.error event. Message, extra and breadcrumbs each
  // carry the line; none may carry the values in it. The events that merely
  // carry the console breadcrumb (every later exception does) are covered by
  // the flattened scan above — the console capture itself is told by its
  // `extra.arguments`.
  const consoleArguments = (event: Record<string, unknown>): unknown[] | null => {
    const extraArguments = (event.extra as { arguments?: unknown } | undefined)?.arguments
    return Array.isArray(extraArguments) ? extraArguments : null
  }
  const consoleCaptures = eventsWith(envelopes, CONSOLE_MARKER)
    .filter(event => JSON.stringify(consoleArguments(event) ?? null).includes(CONSOLE_MARKER))
  if (consoleCaptures.length === 0) throw new Error(`Missing the console.error event (${CONSOLE_MARKER})`)
  for (const event of consoleCaptures) {
    for (const field of ['message', 'extra', 'breadcrumbs'] as const) {
      const text = JSON.stringify(event[field] ?? null)
      for (const secret of consoleLineSecrets) {
        if (text.includes(secret)) throw new Error(`console.error ${field} carried a secret: ${secret}`)
      }
    }
    // Not vacuous: the line is really there, redacted around its marker.
    const message = typeof event.message === 'string' ? event.message : ''
    if (!message.includes(CONSOLE_MARKER) || !message.includes('[REDACTED]')) {
      throw new Error(`console.error message is not the redacted line: ${JSON.stringify(message)}`)
    }
    const extraText = JSON.stringify(consoleArguments(event))
    if (!extraText.includes('[REDACTED]')) {
      throw new Error(`console.error extra.arguments is not the redacted line: ${extraText}`)
    }
    const consoleCrumbs = ((event.breadcrumbs ?? []) as Array<Record<string, unknown>>)
      .filter(crumb => JSON.stringify(crumb).includes(CONSOLE_MARKER))
    if (consoleCrumbs.length === 0) throw new Error('console.error event carries no console breadcrumb')
    for (const crumb of consoleCrumbs) {
      const crumbText = JSON.stringify(crumb)
      if (!crumbText.includes('[REDACTED]')) throw new Error(`console breadcrumb was not redacted: ${crumbText}`)
    }
  }

  // OBS-RPT-01 (main): the uncaught exception arrived, scrubbed, with the
  // fixed tags. Selected by its exception value: the line the production
  // handler logs is also a breadcrumb on every later event.
  const allEvents = envelopes.flatMap(envelope => envelope.events)
  const mainEvents = allEvents.filter(event => exceptionValues(event).includes('main uncaught'))
  if (mainEvents.length === 0) throw new Error('Missing the main-process uncaught exception')
  for (const event of mainEvents) {
    const values = exceptionValues(event)
    if (!values.includes('[REDACTED]')) throw new Error('Main exception was not scrubbed')
    // Fixed tags: platform pair and the build provenance.
    const tags = tagsOf(event)
    if (tags.os !== process.platform || tags.arch !== process.arch) throw new Error(`Platform tags missing: ${JSON.stringify(tags)}`)
    if (tags.build !== 'e2e-build') throw new Error(`Build tag missing: ${JSON.stringify(tags)}`)
  }

  // OBS-RPT-01 (renderer): the production renderer bundle captured it.
  const rendererEvents = allEvents.filter(event => exceptionValues(event).includes('renderer uncaught'))
  if (rendererEvents.length === 0) throw new Error('Missing the renderer uncaught exception')
  for (const event of rendererEvents) {
    if (!exceptionValues(event).includes('[REDACTED]')) throw new Error('Renderer exception was not scrubbed')
  }
  // POO-227: the renderer's console breadcrumbs keep warnings and errors
  // only — the `console.log` line the host printed right before the throw
  // must not ride along, the `console.warn` line must.
  const rendererCrumbs = JSON.stringify(rendererEvents[0]!.breadcrumbs ?? [])
  if (rendererCrumbs.includes('renderer log crumb probe')) throw new Error('A renderer console.log line rode along as a breadcrumb')
  if (!rendererCrumbs.includes('renderer warn crumb probe')) throw new Error('The renderer console.warn breadcrumb is missing')

  // OBS-RPT-01 (credential check): issue types only.
  const credentialEvents = eventsWith(envelopes, 'Credential check failed')
  if (credentialEvents.length === 0) throw new Error('Missing the credential check failure')
  const credentialTags = tagsOf(credentialEvents[0]!)
  if (credentialTags.issue_types !== 'unreadable') throw new Error(`Credential check tags differ: ${JSON.stringify(credentialTags)}`)

  // OBS-RPT-01 (login failure): stage + error code. Two events share the
  // message: the UI's refused sign-in from before anybody was signed in,
  // and the host's refused account switch from after — told apart by the
  // error code the host gave the latter.
  const loginEvents = eventsWith(envelopes, 'Login failed (server check)')
    .filter(event => event.message === 'Login failed (server check)')
  if (loginEvents.length === 0) throw new Error('Missing the refused sign-in event')
  const isSwitchRefusal = (event: Record<string, unknown>): boolean => tagsOf(event).error_code === REFUSED_SWITCH_ERROR_CODE
  const refusedSignIns = loginEvents.filter(event => !isSwitchRefusal(event))
  const refusedSwitches = loginEvents.filter(isSwitchRefusal)
  if (refusedSignIns.length === 0) throw new Error(`Missing the UI's refused sign-in event: ${JSON.stringify(loginEvents.map(event => tagsOf(event)))}`)
  for (const event of refusedSignIns) {
    const loginTags = tagsOf(event)
    if (loginTags.auth_stage !== 'server') throw new Error(`Login stage differs: ${JSON.stringify(loginTags)}`)
    if (!loginTags.error_code || loginTags.error_code === 'unknown') throw new Error('Login failure lacks the error code')
    // POO-401: the UI's sign-in rides the browser flow — the refused poll is
    // the server check, so the diag method is 'browser' (the password method
    // below belongs to the host-side account switch only).
    if (loginTags.method !== 'browser') throw new Error(`Login method differs: ${JSON.stringify(loginTags)}`)
    // Nobody was signed in for that attempt.
    if ('account_hash' in loginTags) throw new Error(`The refused sign-in carried an account hash although nobody was signed in: ${JSON.stringify(loginTags)}`)
  }

  // POO-227, third round: the refused attempt at another account while the
  // fixture's account is signed in — the handler's record order, with that
  // account still in the store throughout. In the bundled build the account
  // re-read after the failure finished before `beforeSend` read the value,
  // and the event went out with the stored account's hash. It belongs to no
  // account, whatever the value is by then; the event captured right after
  // it is the signed-in account's again.
  if (refusedSwitches.length === 0) throw new Error(`Missing the refused account switch event (${REFUSED_SWITCH_ERROR_CODE})`)
  for (const event of refusedSwitches) {
    const switchTags = tagsOf(event)
    if (switchTags.auth_stage !== 'server' || switchTags.method !== 'password') throw new Error(`Refused switch tags differ: ${JSON.stringify(switchTags)}`)
    if ('account_hash' in switchTags) {
      throw new Error(`The refused account switch carried the stored account's hash: ${JSON.stringify(switchTags)}`)
    }
  }
  const afterSwitchEvents = allEvents.filter(event => exceptionValues(event).includes(AFTER_SWITCH_MARKER))
  if (afterSwitchEvents.length === 0) throw new Error(`Missing the event captured after the refused account switch (${AFTER_SWITCH_MARKER})`)
  for (const event of afterSwitchEvents) {
    const afterTags = tagsOf(event)
    if (afterTags.account_hash !== expectedAccountHash) {
      throw new Error(`The event after the refused account switch lacks the signed-in account's hash: ${JSON.stringify(afterTags.account_hash)} != ${expectedAccountHash}`)
    }
  }

  // OBS-RPT-01 + POO-227 P2: the post-login sync failure — and it is this
  // event that must carry the account hash (it is written before
  // `admin_login_finished`, which used to be the first refresh).
  const syncEvents = eventsWith(envelopes, 'Post-login sync failed')
  if (syncEvents.length === 0) throw new Error('Missing the post-login sync failure')
  const syncTags = tagsOf(syncEvents[0]!)
  if (syncTags.auth_stage !== 'post_login_sync') throw new Error(`Sync stage differs: ${JSON.stringify(syncTags)}`)
  if (!syncTags.error_code || syncTags.error_code === 'unknown') throw new Error('Sync failure lacks the error code')
  if (syncTags.account_hash !== expectedAccountHash) {
    throw new Error(`The post-login sync failure lacks the account hash: ${JSON.stringify(syncTags.account_hash)} != ${expectedAccountHash}`)
  }

  // OBS-RPT-02: neither capture made while the toggle was off became an
  // event. (A renderer console call while off still lands in the scope's
  // breadcrumbs, so the next event after re-enabling carries it — redacted,
  // as the flattened scan above requires — which is not an envelope of its own.)
  const ownText = (event: Record<string, unknown>): string => JSON.stringify([event.message ?? null, exceptionValues(event)])
  for (const marker of ['captured while toggle off', 'renderer console while toggle off']) {
    if (allEvents.some(event => ownText(event).includes(marker))) {
      throw new Error(`An event was sent for a capture made while the toggle was off: ${marker}`)
    }
  }
  if (!allEvents.some(event => ownText(event).includes('sent after toggle on'))) {
    throw new Error('Reporting did not resume after re-enabling')
  }
}

async function main(): Promise<void> {
  startFixture()
  await buildHostBundle()
  const needsRenderer = true
  if (!skipRendererBuild) {
    console.log(JSON.stringify({ event: 'error_reporting_e2e_renderer_build_start' }))
    buildRenderer()
  }

  // 1. unconfigured (OBS-RPT-05): configured:false on disk, the app works as
  //    usual, and zero requests end to end.
  {
    const configDirectory = prepareConfigDirectory('unconfigured')
    resetFixtureControl()
    const result = await runElectron('unconfigured', configDirectory, '', needsRenderer)
    assertPassed(result, 'unconfigured', configDirectory)
    assertStatusRecord(configDirectory, false)
    const { requestCount } = await readFixtureEnvelopes()
    if (requestCount !== 0) throw new Error(`Unconfigured build made ${requestCount} request(s)`)
    // POO-343: no ingest URL ⇒ no mirror sink ⇒ the second recorder saw nothing.
    const unconfiguredPosts = await readClientErrorsPosts()
    if (unconfiguredPosts.length !== 0) throw new Error(`The unconfigured build posted ${unconfiguredPosts.length} client-errors batch(es)`)
    console.log(JSON.stringify({ event: 'error_reporting_e2e_unconfigured_verified', requestCount }))
  }

  // 2. reporting: every signal, scrubbed, tagged, toggleable (OBS-RPT-01..04, POO-227).
  {
    const configDirectory = prepareConfigDirectory('reporting')
    seedAbnormalExitMarker(configDirectory)
    resetFixtureControl()
    const loginsBefore = state.loginCount
    const refusalsBefore = state.loginRefusals
    const result = await runElectron('reporting', configDirectory, fixtureDsn, needsRenderer)
    assertPassed(result, 'reporting', configDirectory)
    assertStatusRecord(configDirectory, true)
    await waitForCondition('all reporting envelopes', async () => {
      const { envelopes } = await readFixtureEnvelopes()
      return eventsWith(envelopes, 'sent after toggle on').length > 0
    }, 30_000)
    const { envelopes } = await readFixtureEnvelopes()
    assertReportingEnvelopes(envelopes)
    // POO-343: the same run's mirror batches on the second recorder.
    await waitForCondition('the client-errors mirror batches', async () => {
      const posts = await readClientErrorsPosts()
      return JSON.stringify(posts).includes('main uncaught')
    }, 30_000)
    assertClientErrorsMirror(await readClientErrorsPosts())
    // One refused sign-in and one accepted one, both through the production UI.
    // POO-401: under the desktop-login flow the poll fixture counts an
    // accepted poll in `loginCount` and a refused FLOW in `loginRefusals`
    // (once, however many poll retries it took) — the password route's
    // unconditional attempt counter no longer applies, so the invariant is
    // 1 accepted + 1 refused.
    const logins = state.loginCount - loginsBefore
    const refusals = state.loginRefusals - refusalsBefore
    if (logins !== 1 || refusals !== 1) {
      throw new Error(`Expected one refused and one accepted sign-in, got ${JSON.stringify({ logins, refusals })}`)
    }
    console.log(JSON.stringify({ event: 'error_reporting_e2e_reporting_verified', envelopeRequests: state.envelopeRequests, expectedAccountHash }))
  }

  // 3. queue-stage + queue-after: the queued envelope is purged, not sent
  //    (OBS-RPT-02 "已排队的不再发送"). Both halves assert where the fact
  //    lives — on disk, and on the receiver — instead of inferring it.
  {
    // Reserve a port, then close it, so the DSN points at a connection refusal.
    const temporaryServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') })
    const closedPort = temporaryServer.port
    temporaryServer.stop(true)
    const configDirectory = prepareConfigDirectory('queue')
    resetFixtureControl()
    const queueDirectory = join(configDirectory, 'user-data', 'sentry', 'queue')
    // queue-stage: the host has already asserted a queue formed and the
    // toggle removed it; the runner confirms the removal outlived the host.
    const staged = await runElectron('queue-stage', configDirectory, `http://e2ekey@127.0.0.1:${closedPort}/1`, needsRenderer)
    assertPassed(staged, 'queue-stage', configDirectory)
    if (existsSync(queueDirectory) && readdirSync(queueDirectory).length > 0) {
      throw new Error(`The offline queue is still on disk after the toggle-off: ${JSON.stringify(readdirSync(queueDirectory))}`)
    }
    const receivedBefore = (await readFixtureEnvelopes()).requestCount
    // queue-after: the host checks nothing of the queue survived on disk,
    // then re-enables and stays alive past the offline transport's startup
    // retry (5 s) and post-send drain, so a surviving envelope would have
    // been sent. The verdict is the receiver's, read after the host exits —
    // the former 9 s wait here ran after the host was already gone.
    const after = await runElectron('queue-after', configDirectory, fixtureDsn, needsRenderer)
    assertPassed(after, 'queue-after', configDirectory)
    // A short grace for a request already in flight when the host exited.
    await new Promise(resolve => setTimeout(resolve, 1_000))
    const { envelopes } = await readFixtureEnvelopes()
    if (eventsWith(envelopes, 'queue-stage-marker').length !== 0) {
      throw new Error('The purged offline queue was sent after re-enabling')
    }
    if (eventsWith(envelopes, 'queue-after fresh').length === 0) {
      throw new Error('The fresh capture after re-enabling never arrived')
    }
    const receivedAfter = (await readFixtureEnvelopes()).requestCount
    if (receivedAfter <= receivedBefore) throw new Error('The fresh capture did not reach the receiver')
    console.log(JSON.stringify({ event: 'error_reporting_e2e_queue_verified', receivedBefore, receivedAfter }))
  }

  // 4. early (POO-420 PERF2A-04): three captures made on the login page —
  //    before the renderer Sentry chunk has loaded — arrive scrubbed, with
  //    the right mechanisms, in capture order. No sign-in happens in this
  //    mode, so the app never reaches the ready state that schedules the
  //    idle load: the queued captures themselves had to trigger it. The host
  //    prints the number of chunk requests its Fetch hold parked, and that
  //    count participates here (review item 2): zero held requests means the
  //    "before the load" premise was never established.
  {
    const configDirectory = prepareConfigDirectory('early')
    resetFixtureControl()
    const envelopesBeforeEarly = state.envelopes.length
    const result = await runElectron('early', configDirectory, fixtureDsn, needsRenderer)
    assertPassed(result, 'early', configDirectory)
    const hostVerified = result.hostEvents.find(event => event.event === 'error_reporting_e2e_early_host_verified')
    const heldChunkRequests = typeof hostVerified?.heldChunkRequests === 'number' ? hostVerified.heldChunkRequests : 0
    if (heldChunkRequests < 1) {
      throw new Error(`The early run parked no Sentry chunk request (heldChunkRequests=${heldChunkRequests}); the captures were not proven to predate the SDK load: ${JSON.stringify(result.hostEvents)}`)
    }
    const earlyEnvelopes = state.envelopes.slice(envelopesBeforeEarly)
    assertEarlyEnvelopes(earlyEnvelopes)
    console.log(JSON.stringify({ event: 'error_reporting_e2e_early_verified', earlyEnvelopeCount: earlyEnvelopes.length, heldChunkRequests }))
  }

  // 5. boundary (POO-420 item B): a workbench component outside any nested
  //    boundary crashes; the root boundary's fallback renders and exactly one
  //    well-formed event arrives — the root boundary's mechanism and component
  //    stack, no second console-mechanism event for the same error.
  {
    const configDirectory = prepareConfigDirectory('boundary')
    resetFixtureControl()
    const envelopesBeforeBoundary = state.envelopes.length
    const result = await runElectron('boundary', configDirectory, fixtureDsn, needsRenderer)
    assertPassed(result, 'boundary', configDirectory)
    const hostVerified = result.hostEvents.find(event => event.event === 'error_reporting_e2e_boundary_host_verified')
    if (!hostVerified) {
      throw new Error(`The boundary host never verified its scenario: ${JSON.stringify(result.hostEvents)}`)
    }
    await waitForCondition('the boundary crash event', async () => {
      const { envelopes } = await readFixtureEnvelopes()
      return eventsWith(envelopes, BOUNDARY_CRASH_MARKER).length > 0
    }, 30_000)
    const boundaryEnvelopes = state.envelopes.slice(envelopesBeforeBoundary)
    assertBoundaryEnvelopes(boundaryEnvelopes)
    console.log(JSON.stringify({ event: 'error_reporting_e2e_boundary_verified', boundaryEnvelopeCount: boundaryEnvelopes.length }))
  }

  console.log(JSON.stringify({
    event: 'error_reporting_e2e_complete',
    fixture: { logins: state.loginCount, loginRefusals: state.loginRefusals, envelopeRequests: state.envelopeRequests, clientErrorsPosts: state.clientErrorsPosts.length },
    expectedAccountHash,
    rendererBuild: skipRendererBuild ? 'reused' : 'fresh',
  }))
}

try {
  await main()
} finally {
  fixtureServer?.stop(true)
  rmSync(temporaryDirectory, { force: true, recursive: true })
  rmSync(bundleDirectory, { force: true, recursive: true })
}
