/**
 * POO-226 one-click feedback + diagnostics — native Electron E2E runner.
 *
 * Builds the real Vite renderer and esbuild-bundles the E2E main process plus
 * the production preload (into apps/electron/dist/e2e, removed afterwards), then
 * launches Electron against a throwaway POLO_AI_CONFIG_DIR (never ~/.polo-ai):
 *
 * - `login-error` (OBS-FB-01..04): a refused sign-in leaves the error with the
 *   "报告问题" entry; the dialog previews the package, an anonymous submit gets
 *   a number, a refused one keeps the draft.
 * - `settings` (OBS-FB-01/05): after a successful sign-in the About card offers
 *   the same entry and the diagnostics page shows the device facts.
 * - `before-login-error` / `before-settings`: the same two flows against a
 *   renderer built from the baseline commit (no entry, no diagnostics page).
 *
 * polo-admin is replaced by a loopback HTTP fixture that answers the auth
 * routes, the post-login sync routes and `POST /api/support/reports`. The E2E
 * main process steers it through `/__e2e/control` and reads back what was
 * received through `/__e2e/reports`. No real account, network or credential is
 * involved.
 *
 * Env:
 * - POLO_AI_E2E_SCREENSHOT_DIR=<dir>  write PNGs of every scene.
 * - POLO_AI_E2E_SHOW_WINDOW=1         show the window (default hidden).
 * - POLO_AI_E2E_SKIP_RENDERER_BUILD=1 reuse apps/electron/dist/renderer.
 * - POLO_AI_E2E_MODES=a,b             run a subset of the four modes.
 * - POLO_AI_E2E_LANG=zh-CN            Chromium locale of the E2E window (default
 *                                     zh-CN). It does NOT select the renderer
 *                                     language: the renderer pins i18n to zh-Hans
 *                                     (apps/electron/src/renderer/main.tsx) and
 *                                     the copy assertions are zh-Hans.
 * - POLO_AI_E2E_BASELINE_RENDERER=<index.html>  also run the `before-*` modes
 *   against a renderer built from the baseline commit for before/after evidence.
 *
 * Every screenshot is written with a `.capture.json` receipt (scene identity,
 * state checks, image hash) whose `source_ref` is the commit the renderer was
 * built from: this tree's HEAD, or the baseline worktree's for `before-*`.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { build, type Plugin } from 'esbuild'
import { resolveWorkspacePackage } from '../apps/electron/e2e/credential-recovery/workspace-packages'

const rootDirectory = join(import.meta.dir, '..')
const rendererHtml = join(rootDirectory, 'apps/electron/dist/renderer/index.html')
const electronExecutable = require('electron') as string
const temporaryDirectory = mkdtempSync(join(tmpdir(), 'polo-support-report-e2e-'))
// Bundles live under apps/electron/dist (gitignored) like the production
// main.cjs so the externalized native dependency (koffi) resolves from the
// repository node_modules at runtime.
const bundleDirectory = join(rootDirectory, 'apps/electron/dist/e2e/support-report')
const mainOutput = join(bundleDirectory, 'main.cjs')
const preloadOutput = join(bundleDirectory, 'bootstrap-preload.cjs')
const screenshotDirectory = process.env.POLO_AI_E2E_SCREENSHOT_DIR?.trim() || undefined
const showWindow = process.env.POLO_AI_E2E_SHOW_WINDOW === '1'
// Chromium locale of the E2E window (`--lang`), default zh-CN to match the
// renderer. It does not select the renderer language (pinned to zh-Hans by
// apps/electron/src/renderer/main.tsx) and so not the copy the E2E asserts.
const rendererLanguage = process.env.POLO_AI_E2E_LANG?.trim() || 'zh-CN'
const baselineRendererHtml = process.env.POLO_AI_E2E_BASELINE_RENDERER?.trim() || undefined
const allModes = ['login-error', 'settings', 'before-login-error', 'before-settings'] as const
type Mode = (typeof allModes)[number]
const isMode = (value: string): value is Mode => (allModes as readonly string[]).includes(value)
const requestedModes = (process.env.POLO_AI_E2E_MODES ?? '').split(',').map(value => value.trim()).filter(Boolean)
const modes: Mode[] = requestedModes.length > 0 ? requestedModes.filter(isMode) : [...allModes]
for (const value of requestedModes) {
  if (!isMode(value)) throw new Error(`Unknown POLO_AI_E2E_MODES entry: ${value}`)
}
if (!baselineRendererHtml) {
  // Baseline captures need a renderer built from the baseline commit.
  const baselineModes = modes.filter(mode => mode.startsWith('before-'))
  for (const mode of baselineModes) modes.splice(modes.indexOf(mode), 1)
  if (baselineModes.length > 0) console.log(JSON.stringify({ event: 'support_report_e2e_skip_baseline', modes: baselineModes }))
}
const e2eUser = {
  id: 'support-report-e2e-user',
  username: 'support-report-e2e',
  displayName: null,
  role: 'user',
  groupIds: [],
}

/** What the fixture received on the support route: headers of interest and the body. */
interface RecordedReport {
  method: string
  path: string
  contentType: string | null
  authorization: 'anonymous' | 'bearer'
  poloClient: string | null
  userAgent: string | null
  traceId: string | null
  body: unknown
  status: number
}

/** The knobs the E2E main process turns through `/__e2e/control`. */
interface FixtureControl {
  /** `reject`: the login flow's poll answers 401 invalid_credentials; `accept`: poll answers ready. */
  login: 'reject' | 'accept'
  /** `accept`: /api/support/reports answers 201; `rate_limit`: the K6 429 (minute window, `Retry-After`). */
  report: 'accept' | 'rate_limit'
}

const control: FixtureControl = { login: 'reject', report: 'accept' }
const reports: RecordedReport[] = []
let reportSequence = 0
// The K6 receipt pattern is /^FB-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/ (no
// I, O, 0, 1): the counter is written base-27 in that alphabet, behind a
// fixed segment the E2E can recognise, so the number is what the client
// accepts from polo-admin.
const REPORT_NUMBER_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
function fixtureReportNumber(sequence: number): string {
  let digits = ''
  for (let place = 0; place < 4; place += 1) {
    digits = REPORT_NUMBER_ALPHABET[sequence % REPORT_NUMBER_ALPHABET.length] + digits
    sequence = Math.floor(sequence / REPORT_NUMBER_ALPHABET.length)
  }
  return `FB-E2EE-${digits}`
}
let adminServer: ReturnType<typeof Bun.serve> | undefined
// POO-401: minted desktop-login flows (flowId → pollToken), one-shot per poll.
const desktopFlows = new Map<string, string>()
let loginCount = 0
let loginRefusals = 0
let adminBaseUrl = ''
let passEvents = 0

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

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  })
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json()
  } catch {
    return null
  }
}

function startAdminFixture(): void {
  adminServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      const url = new URL(request.url)
      const method = request.method
      if (url.pathname === '/__e2e/control' && method === 'POST') {
        const next = await readJson(request) as Partial<FixtureControl> | null
        if (next && (next.login === 'reject' || next.login === 'accept')) control.login = next.login
        if (next && (next.report === 'accept' || next.report === 'rate_limit')) control.report = next.report
        return json(200, { ok: true, control })
      }
      if (url.pathname === '/__e2e/reports' && method === 'GET') {
        return json(200, { reports })
      }
      if (url.pathname === '/api/auth/config' && method === 'GET') {
        // Also the public request the diagnostics connectivity probe sends.
        // POO-401: the login card offers the browser flow only.
        return json(200, { phoneAuthEnabled: false, browserLoginEnabled: true })
      }
      // === POO-401: the desktop-login flow (the only login path now). Under
      // login=accept the first poll answers ready with the payload the login
      // route used to issue; under login=reject every poll answers the same
      // 401 (with the pinned x-request-id) the login route used to answer, so
      // the diagnostic tail and the report preview keep their anchors. The
      // authorize page answers 204 — a real browser open stays local.
      if (url.pathname === '/api/auth/desktop-login/init' && method === 'POST') {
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
      if (url.pathname === '/api/auth/desktop-login/poll' && method === 'POST') {
        const body = await request.json() as { flowId?: string; pollToken?: string }
        const flowToken = body.flowId ? desktopFlows.get(body.flowId) : undefined
        if (!flowToken || flowToken !== body.pollToken) {
          return json(403, { error: { code: 'flow_invalid', message: 'flow gone' } })
        }
        if (control.login === 'reject') {
          loginRefusals += 1
          return json(
            401,
            { error: { code: 'invalid_credentials', message: 'Invalid username or password' } },
            { 'x-request-id': 'req_login_401' },
          )
        }
        desktopFlows.delete(body.flowId!)
        loginCount += 1
        return json(200, {
          status: 'ready',
          accessToken: `e2e-access-${randomBytes(12).toString('hex')}`,
          refreshToken: `e2e-refresh-${randomBytes(12).toString('hex')}`,
          expiresIn: 3600,
          user: e2eUser,
        })
      }
      if (url.pathname === '/desktop-login/authorize' && method === 'GET') {
        return new Response(null, { status: 204 })
      }
      if (url.pathname === '/api/auth/login' && method === 'POST') {
        loginCount += 1
        if (control.login === 'accept') {
          return json(200, {
            accessToken: `e2e-access-${randomBytes(12).toString('hex')}`,
            refreshToken: `e2e-refresh-${randomBytes(12).toString('hex')}`,
            expiresIn: 3600,
            user: e2eUser,
          })
        }
        loginRefusals += 1
        return json(401, { error: { code: 'invalid_credentials', message: 'Invalid username or password' } }, { 'x-request-id': 'req_login_401' })
      }
      if (url.pathname === '/api/auth/validate' && method === 'POST') {
        return json(200, { valid: true, user: e2eUser, configVersion: null })
      }
      if (url.pathname === '/api/auth/logout' && method === 'POST') {
        return json(200, { success: true })
      }
      if (url.pathname === '/api/llm-connections' && method === 'GET') {
        // The post-login compute-connection sync. A real polo-admin answers
        // it; a 404 here reads as a revoked scope and would end the session
        // the sign-in just created, so the fixture answers "no connections".
        return json(200, { configVersion: 'support-report-e2e-1', connections: [], defaultConnection: null })
      }
      if (url.pathname === '/api/me/product-spaces' && method === 'GET') {
        // One personal space, the minimum the workbench needs after sign-in
        // (ListProductSpacesResponseSchema, contract version 1).
        return json(200, {
          contractVersion: 1,
          personalProductSpaceId: 'ps-support-report-e2e',
          productSpaces: [{
            id: 'ps-support-report-e2e',
            kind: 'personal',
            name: '我的空间',
            accessMode: 'active',
            payer: { kind: 'account' },
          }],
        })
      }
      if (url.pathname === '/api/support/reports' && method === 'POST') {
        // The K6 route (POL-294): 201 with a receipt, or the one refusal the
        // dialog's copy branches on with a retry hint and a request id.
        const body = await readJson(request)
        const authorization = request.headers.get('authorization')
        const status = control.report === 'rate_limit' ? 429 : 201
        reportSequence += 1
        reports.push({
          method,
          path: url.pathname,
          contentType: request.headers.get('content-type'),
          authorization: authorization ? 'bearer' : 'anonymous',
          poloClient: request.headers.get('x-polo-client'),
          userAgent: request.headers.get('user-agent'),
          traceId: request.headers.get('x-polo-trace-id'),
          body,
          status,
        })
        if (status === 429) {
          // The K6 burst refusal (POL-294 `route.ts`): the flat error envelope
          // with `details.retryAfter` / `details.window` plus `Retry-After`.
          return json(429, {
            error: 'rate_limited',
            message: '提交过于频繁，请稍后再试。',
            requestId: 'req_e2e_429',
            details: { retryAfter: 90, window: 'minute' },
          }, { 'x-request-id': 'req_e2e_429', 'Retry-After': '90' })
        }
        return json(201, { reportNumber: fixtureReportNumber(reportSequence), receivedAt: new Date().toISOString() }, { 'x-request-id': `req_e2e_report_${reportSequence}` })
      }
      return json(404, { error: { code: 'not_found', message: 'E2E fixture route' } })
    },
  })
  adminBaseUrl = `http://127.0.0.1:${adminServer.port}`
}

function buildRenderer(): void {
  const rendererDirectory = join(rootDirectory, 'apps/electron/dist/renderer')
  if (existsSync(rendererDirectory)) rmSync(rendererDirectory, { force: true, recursive: true })
  // Same build as electron:build:renderer, through the E2E Vite config that
  // keeps workspace packages on this tree (see workspace-packages.ts).
  runChecked(
    ['bun', 'run', 'vite', 'build', '--config', 'apps/electron/e2e/credential-recovery/vite.config.ts'],
    rootDirectory,
    { NODE_OPTIONS: '--max-old-space-size=4096' },
  )
}

async function buildElectronFixture(): Promise<void> {
  const needsCurrentRenderer = modes.some(mode => rendererFor(mode) === rendererHtml)
  const skipRenderer = process.env.POLO_AI_E2E_SKIP_RENDERER_BUILD === '1' && existsSync(rendererHtml)
  if (needsCurrentRenderer && !skipRenderer) {
    buildRenderer()
  }
  if (needsCurrentRenderer && !existsSync(rendererHtml)) {
    throw new Error(`Production Renderer build is missing: ${rendererHtml}`)
  }
  for (const mode of modes) {
    const renderer = rendererFor(mode)
    if (!existsSync(renderer)) throw new Error(`Renderer build for mode ${mode} is missing: ${renderer}`)
  }

  mkdirSync(bundleDirectory, { recursive: true })
  // App-directory launch (see the version-consistency E2E): Electron reads the
  // app identity from this package.json, so `app.getVersion()` is the shipped
  // version — the value the diagnostics page and the feedback package carry —
  // instead of the Electron runtime's.
  const appPackage = JSON.parse(readFileSync(join(rootDirectory, 'apps/electron/package.json'), 'utf8')) as { version: string }
  writeFileSync(join(bundleDirectory, 'package.json'), `${JSON.stringify({
    name: 'polo-ai-support-report-e2e',
    productName: 'Polo AI',
    version: appPackage.version,
    main: 'main.cjs',
  }, null, 2)}\n`)
  // Same externals as electron:build:main — koffi ships platform .node
  // binaries that esbuild cannot bundle; it is require()d at runtime.
  await Promise.all([
    build({
      absWorkingDir: rootDirectory,
      bundle: true,
      entryPoints: ['apps/electron/e2e/support-report/main.ts'],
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

function prepareConfigDirectory(mode: Mode): string {
  const configDirectory = join(temporaryDirectory, `config-${mode}`)
  const workspaceDirectory = join(configDirectory, 'workspace')
  mkdirSync(workspaceDirectory, { recursive: true })
  writeFileSync(join(configDirectory, 'config.json'), JSON.stringify({
    workspaces: [{
      id: 'support-report-e2e-workspace',
      name: 'Support Report E2E',
      slug: 'support-report-e2e',
      rootPath: workspaceDirectory,
      createdAt: Date.now(),
    }],
    activeWorkspaceId: 'support-report-e2e-workspace',
    activeSessionId: null,
    adminUrl: adminBaseUrl,
  }, null, 2))
  return configDirectory
}

function rendererFor(mode: Mode): string {
  return mode.startsWith('before-') && baselineRendererHtml ? baselineRendererHtml : rendererHtml
}

/** Commit the renderer of `mode` was built from, for the screenshot receipts. */
function sourceRefFor(mode: Mode): string {
  const renderer = rendererFor(mode)
  // <repo>/apps/electron/dist/renderer/index.html → <repo>
  const repository = renderer === rendererHtml ? rootDirectory : resolve(dirname(renderer), '../../../..')
  const git = (args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: repository, stdout: 'pipe', stderr: 'pipe' })
    if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed in ${repository}`)
    return new TextDecoder().decode(result.stdout).trim()
  }
  const head = git(['rev-parse', 'HEAD'])
  const dirty = repository === rootDirectory && git(['status', '--porcelain']).length > 0
  return dirty ? `${head} (working tree with uncommitted changes)` : head
}

async function runMode(mode: Mode): Promise<void> {
  const configDirectory = prepareConfigDirectory(mode)
  const renderer = rendererFor(mode)
  const sourceRef = sourceRefFor(mode)
  console.log(JSON.stringify({ event: 'support_report_e2e_mode', mode, configDirectory, adminBaseUrl, renderer, sourceRef, language: rendererLanguage }))
  // POLO_AI_SHARED_CREDENTIALS_DIR would redirect the store under test away
  // from the throwaway directory; never forward it to the Electron process.
  const { POLO_AI_SHARED_CREDENTIALS_DIR: _sharedCredentialsDir, ...inheritedEnv } = process.env
  const electron = Bun.spawn([
    electronExecutable,
    bundleDirectory,
    preloadOutput,
    renderer,
    adminBaseUrl,
    mode,
  ], {
    cwd: rootDirectory,
    env: {
      ...inheritedEnv,
      NODE_ENV: 'development',
      POLO_AI_CONFIG_DIR: configDirectory,
      POLO_AI_E2E_SCREENSHOT_DIR: screenshotDirectory ?? '',
      POLO_AI_E2E_SHOW_WINDOW: showWindow ? '1' : '0',
      POLO_AI_E2E_LANG: rendererLanguage,
      POLO_AI_E2E_SOURCE_REF: sourceRef,
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    },
    stderr: 'pipe',
    stdout: 'pipe',
  })
  const decoder = new TextDecoder()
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
      if (line.includes('native_support_report_e2e_pass')) passEvents += 1
      console.log(`[electron:${mode}] ${line}`)
    }),
    readStream(electron.stderr, line => console.error(`[electron:${mode}:stderr] ${line}`)),
  ])
  const exitCode = await electron.exited
  if (exitCode !== 0) {
    throw new Error(`Native Electron support report E2E (${mode}) exited with ${exitCode}`)
  }
}

async function main(): Promise<void> {
  startAdminFixture()
  await buildElectronFixture()
  for (const mode of modes) {
    await runMode(mode)
  }
  if (passEvents !== modes.length) {
    throw new Error(`Expected ${modes.length} pass events, received ${passEvents}`)
  }
  console.log(JSON.stringify({
    event: 'support_report_e2e_complete',
    modes,
    adminFixture: {
      logins: loginCount,
      loginRefusals,
      reports: reports.map(record => ({
        status: record.status,
        authorization: record.authorization,
        poloClient: record.poloClient,
        attachments: attachmentsOf(record.body),
        message: messageOf(record.body),
      })),
    },
    screenshotDirectory: screenshotDirectory ?? null,
  }))
}

function attachmentsOf(body: unknown): string[] {
  const list = body && typeof body === 'object' ? (body as { attachments?: unknown }).attachments : null
  return Array.isArray(list) ? list.map(item => (item as { name?: string })?.name ?? '?') : []
}

function messageOf(body: unknown): string | null {
  return body && typeof body === 'object' ? ((body as { message?: unknown }).message as string | undefined) ?? null : null
}

try {
  await main()
} finally {
  adminServer?.stop(true)
  rmSync(temporaryDirectory, { force: true, recursive: true })
  rmSync(bundleDirectory, { force: true, recursive: true })
}
