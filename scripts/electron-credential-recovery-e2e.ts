/**
 * POO-225 credential file self-recovery — native Electron E2E runner.
 *
 * Builds the real Vite renderer and esbuild-bundles the E2E main process plus
 * the production preload (into apps/electron/dist/e2e, removed afterwards), then
 * launches Electron twice against a throwaway POLO_AI_CONFIG_DIR (never ~/.polo-ai):
 * - `startup-check` (OBS-REC-02/03): an unreadable credentials.enc exists before launch.
 * - `login-failed` (OBS-REC-01): the file becomes unreadable after the startup probe.
 *
 * polo-admin is replaced by a loopback HTTP fixture that answers only the
 * auth routes plus the post-login compute-connection sync the sign-in chain
 * needs; everything else is a 404. No real account, network or credential is
 * involved.
 *
 * Env:
 * - POLO_AI_E2E_SCREENSHOT_DIR=<dir>  write before/after PNGs of the login page.
 * - POLO_AI_E2E_SHOW_WINDOW=1         show the window (default hidden).
 * - POLO_AI_E2E_SKIP_RENDERER_BUILD=1 reuse apps/electron/dist/renderer.
 * - POLO_AI_E2E_MODES=a,b             run a subset of the four modes.
 * - POLO_AI_E2E_LANG=zh-CN            Chromium locale of the E2E window (default
 *                                     zh-CN). It does NOT select the renderer
 *                                     language: the renderer pins i18n to zh-Hans
 *                                     (apps/electron/src/renderer/main.tsx) and
 *                                     the copy assertions are zh-Hans.
 * - POLO_AI_E2E_BASELINE_RENDERER=<index.html>  also run the `before-*` modes
 *   against a renderer built from the baseline commit (same login flows, no
 *   recovery entry expected) for before/after evidence. The fixture answers
 *   `/api/auth/config` with `browserLoginEnabled: false` while a baseline mode
 *   runs: the pre-POO-401 renderer then falls back to its password form, which
 *   the capture driver waits for (the current renderer has no password form
 *   and always gets `true`).
 *
 * Every screenshot is written with a `.capture.json` receipt (scene identity,
 * state checks, image hash) whose `source_ref` is the commit the renderer was
 * built from: this tree's HEAD, or the baseline worktree's for `before-*`.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { build, type Plugin } from 'esbuild'
import { resolveWorkspacePackage } from '../apps/electron/e2e/credential-recovery/workspace-packages'

const rootDirectory = join(import.meta.dir, '..')
const rendererHtml = join(rootDirectory, 'apps/electron/dist/renderer/index.html')
const electronExecutable = require('electron') as string
const temporaryDirectory = mkdtempSync(join(tmpdir(), 'polo-credential-recovery-e2e-'))
// Bundles live under apps/electron/dist (gitignored) like the production
// main.cjs so the externalized native dependency (koffi, used by the
// credential write lock) resolves from the repository node_modules at runtime.
const bundleDirectory = join(rootDirectory, 'apps/electron/dist/e2e/credential-recovery')
const mainOutput = join(bundleDirectory, 'main.cjs')
const preloadOutput = join(bundleDirectory, 'bootstrap-preload.cjs')
const screenshotDirectory = process.env.POLO_AI_E2E_SCREENSHOT_DIR?.trim() || undefined
const showWindow = process.env.POLO_AI_E2E_SHOW_WINDOW === '1'
// Chromium locale of the E2E window (`--lang`), default zh-CN to match the
// renderer. It does not select the renderer language (pinned to zh-Hans by
// apps/electron/src/renderer/main.tsx) and so not the copy the E2E asserts.
const rendererLanguage = process.env.POLO_AI_E2E_LANG?.trim() || 'zh-CN'
const baselineRendererHtml = process.env.POLO_AI_E2E_BASELINE_RENDERER?.trim() || undefined
const allModes = ['startup-check', 'login-failed', 'before-startup', 'before-login-failed'] as const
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
  if (baselineModes.length > 0) console.log(JSON.stringify({ event: 'credential_recovery_e2e_skip_baseline', modes: baselineModes }))
}
/** Valid size, wrong magic: the file backend reports it as unreadable. */
const UNREADABLE_BYTES = Buffer.alloc(256, 0x5a)
const e2eUser = {
  id: 'credential-recovery-e2e-user',
  username: 'credential-recovery-e2e',
  displayName: null,
  role: 'user',
  groupIds: [],
}
let adminServer: ReturnType<typeof Bun.serve> | undefined
// POO-401: minted desktop-login flows (flowId → pollToken), one-shot per poll.
const desktopFlows = new Map<string, string>()
let loginCount = 0
let validateCount = 0
let adminBaseUrl = ''
let passEvents = 0
// The mode whose Electron instance is up right now (modes run sequentially),
// so the one shared fixture can serve the baseline renderer differently.
let activeMode: Mode | undefined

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

function startAdminFixture(): void {
  adminServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      const url = new URL(request.url)
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      })
      if (url.pathname === '/api/auth/config' && request.method === 'GET') {
        // POO-401 review fix: the current renderer offers the browser flow
        // only. The baseline renderer (before-* modes, only scheduled with
        // POLO_AI_E2E_BASELINE_RENDERER) predates that — with the switch off
        // its login card falls back to the password form the capture driver
        // waits for, instead of timing out on a form that no longer exists.
        const browserLoginEnabled = !activeMode?.startsWith('before-')
        return json(200, { phoneAuthEnabled: false, browserLoginEnabled })
      }
      // === POO-401: the desktop-login flow (the only login path now). The
      // poll answers ready directly; the payload is the same body the login
      // route used to issue, so the completion chain and its local-save
      // failures (the login-failed mode) behave identically. The authorize
      // page answers 204 so a real browser open never leaves the machine.
      if (url.pathname === '/api/auth/desktop-login/init' && request.method === 'POST') {
        const flowId = randomBytes(32).toString('base64url')
        const pollToken = randomBytes(32).toString('base64url')
        desktopFlows.set(flowId, pollToken)
        return json(200, {
          flowId,
          pollToken,
          authorizeUrl: `${adminBaseUrl || `http://127.0.0.1:${adminServer?.port ?? 0}`}/desktop-login/authorize?flow=${flowId}`,
          pollIntervalMs: 500,
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        })
      }
      if (url.pathname === '/api/auth/desktop-login/poll' && request.method === 'POST') {
        const body = await request.json() as { flowId?: string; pollToken?: string }
        const flowToken = body.flowId ? desktopFlows.get(body.flowId) : undefined
        if (!flowToken || flowToken !== body.pollToken) {
          return json(403, { error: { code: 'flow_invalid', message: 'flow gone' } })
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
      if (url.pathname === '/desktop-login/authorize' && request.method === 'GET') {
        return new Response(null, { status: 204 })
      }
      if (url.pathname === '/api/auth/login' && request.method === 'POST') {
        loginCount += 1
        return json(200, {
          accessToken: `e2e-access-${randomBytes(12).toString('hex')}`,
          refreshToken: `e2e-refresh-${randomBytes(12).toString('hex')}`,
          expiresIn: 3600,
          user: e2eUser,
        })
      }
      if (url.pathname === '/api/auth/validate' && request.method === 'POST') {
        validateCount += 1
        return json(200, { valid: true, user: e2eUser, configVersion: null })
      }
      if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
        return json(200, { success: true })
      }
      if (url.pathname === '/api/llm-connections' && request.method === 'GET') {
        // The post-login compute-connection sync. A real polo-admin answers
        // it; a 404 here reads as a revoked scope and would end the session
        // the sign-in just created, so the fixture answers "no connections".
        return json(200, { configVersion: 'credential-recovery-e2e-1', connections: [], defaultConnection: null })
      }
      if (url.pathname === '/api/me/product-spaces' && request.method === 'GET') {
        // One personal space, the minimum the workbench needs after sign-in
        // (ListProductSpacesResponseSchema, contract version 1).
        return json(200, {
          contractVersion: 1,
          personalProductSpaceId: 'ps-credential-recovery-e2e',
          productSpaces: [{
            id: 'ps-credential-recovery-e2e',
            kind: 'personal',
            name: '我的空间',
            accessMode: 'active',
            payer: { kind: 'account' },
          }],
        })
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
  // Same externals as electron:build:main — koffi ships platform .node
  // binaries that esbuild cannot bundle; it is require()d at runtime.
  await Promise.all([
    build({
      absWorkingDir: rootDirectory,
      bundle: true,
      entryPoints: ['apps/electron/e2e/credential-recovery/main.ts'],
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
      id: 'credential-recovery-e2e-workspace',
      name: 'Credential Recovery E2E',
      slug: 'credential-recovery-e2e',
      rootPath: workspaceDirectory,
      createdAt: Date.now(),
    }],
    activeWorkspaceId: 'credential-recovery-e2e-workspace',
    activeSessionId: null,
    adminUrl: adminBaseUrl,
  }, null, 2))
  if (mode === 'startup-check' || mode === 'before-startup') {
    // The problem exists before the app starts (OBS-REC-02).
    writeFileSync(join(configDirectory, 'credentials.enc'), UNREADABLE_BYTES, { mode: 0o600 })
  }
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
  activeMode = mode
  const configDirectory = prepareConfigDirectory(mode)
  const renderer = rendererFor(mode)
  const sourceRef = sourceRefFor(mode)
  console.log(JSON.stringify({ event: 'credential_recovery_e2e_mode', mode, configDirectory, adminBaseUrl, renderer, sourceRef, language: rendererLanguage }))
  // POLO_AI_SHARED_CREDENTIALS_DIR would redirect the store under test away
  // from the throwaway directory; never forward it to the Electron process.
  const { POLO_AI_SHARED_CREDENTIALS_DIR: _sharedCredentialsDir, ...inheritedEnv } = process.env
  const electron = Bun.spawn([
    electronExecutable,
    mainOutput,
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
      if (line.includes('native_credential_recovery_e2e_pass')) passEvents += 1
      console.log(`[electron:${mode}] ${line}`)
    }),
    readStream(electron.stderr, line => console.error(`[electron:${mode}:stderr] ${line}`)),
  ])
  const exitCode = await electron.exited
  if (exitCode !== 0) {
    throw new Error(`Native Electron credential recovery E2E (${mode}) exited with ${exitCode}`)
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
    event: 'credential_recovery_e2e_complete',
    modes,
    adminFixture: { logins: loginCount, validates: validateCount },
    screenshotDirectory: screenshotDirectory ?? null,
  }))
}

try {
  await main()
} finally {
  adminServer?.stop(true)
  rmSync(temporaryDirectory, { force: true, recursive: true })
  rmSync(bundleDirectory, { force: true, recursive: true })
}
