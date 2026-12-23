/**
 * Builds the poo486-connectors journey harness: the renderer host page (the
 * PRODUCTION TabShell + TopBar + TabContent stack, poo259-style), the fixture
 * preload (production WsRpcClient + buildClientApi over CHANNEL_MAP for the
 * connectors/wechat/openUrl/tab-browser RPC channels, fixture IPC for the
 * rest) and the main-process orchestrator (REAL connectors handler glue +
 * the REAL WsRpcServer; the WeChat messaging registry is a fixture double
 * publishing the REAL WECHAT_UI_EVENT broadcast shape). Idempotent; artifacts
 * under $POO486_BUILD_DIR (default /tmp/poo486-connectors/build). No caching:
 * the harness must always reflect the CURRENT source tree.
 *
 * The fake CLIs (fixtures/lark-cli, fixtures/dws) are copied to
 * <build>/resources/bin/<platformKey>/ with the exec bit; run.mjs points
 * POLO_TEST_LARK_CLI (the feishu driver's guarded E2E seam) and
 * POLO_AI_RESOURCES_BASE (the dingtalk staging source, the same injection the
 * handlers-level isolated tests use) at them.
 */
import { createRequire } from 'node:module'
import { join, dirname } from 'node:path'
import { chmodSync, copyFileSync, existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO486_BUILD_DIR || '/tmp/poo486-connectors/build'

mkdirSync(join(build, 'pages'), { recursive: true })
mkdirSync(join(build, 'config'), { recursive: true })
mkdirSync(join(build, 'credentials'), { recursive: true })

// Runtime resolution for externalized native deps (poo159/poo259 pattern): the
// compiled main.cjs lives in the build dir, so packages it externalizes
// (koffi) must be require-able from there. This links THIS tree's
// node_modules — never another worktree's.
if (!existsSync(join(build, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(build, 'node_modules'), 'dir')

const { build: viteBuild } = await import(join(repo, 'node_modules/vite/dist/node/index.js'))
const react = (await import(join(repo, 'node_modules/@vitejs/plugin-react/dist/index.js'))).default
const tailwind = (await import(join(repo, 'node_modules/@tailwindcss/vite/dist/index.mjs'))).default
const { build: esbuild } = require('esbuild')

const rendererDir = join(repo, 'apps/electron/src/renderer')
const repoNodeModules = join(repo, 'node_modules')

const alias = {
  '@': rendererDir,
  '@config': join(repo, 'packages/shared/src/config'),
  '@polo-ai/shared/product-spaces': join(repo, 'packages/shared/src/product-spaces/index.ts'),
  react: join(repoNodeModules, 'react'),
  'react-dom': join(repoNodeModules, 'react-dom'),
}
const dedupe = ['react', 'react-dom']

// 1. Harness host page — mounts the production TabShell (TopBar + TabContent,
//    whose connector branch lazy-mounts the PRODUCTION ConnectorMarketView).
await viteBuild({
  configFile: false,
  root: join(here, 'pages'),
  base: './',
  plugins: [react(), tailwind()],
  // POO-304's @extend-ai/react-xlsx ships code-split ESM; vite's default
  // iife worker format rejects split worker builds (same fix as the app
  // config and every other harness build since 8715e4cae).
  worker: { format: 'es' },
  resolve: { alias, dedupe },
  define: { global: 'globalThis' },
  build: {
    target: 'esnext',
    outDir: join(build, 'pages'),
    emptyOutDir: true,
    minify: false,
    rollupOptions: { input: { host: join(here, 'pages', 'host.html') } },
  },
})

// 2. Fixture preload — production WsRpcClient + buildClientApi + CHANNEL_MAP
//    for the RPC methods, fixture IPC for the rest. 'ws' is stubbed OUT (an
//    empty module): the production client's use of 'ws' sits inside a
//    try/catch and falls back to the global WebSocket (poo259 finding).
const wsStubPlugin = {
  name: 'ws-stub',
  setup(build) {
    build.onResolve({ filter: /^ws$/ }, () => ({ path: 'ws-stub', namespace: 'poo486-stub' }))
    build.onLoad({ filter: /.*/, namespace: 'poo486-stub' }, () => ({ contents: 'module.exports = {}', loader: 'js' }))
  },
}
await esbuild({
  entryPoints: [join(here, 'preload.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: join(build, 'preload.cjs'),
  external: ['electron'],
  plugins: [wsStubPlugin],
  nodePaths: [join(repoNodeModules)],
})

// 3. Main orchestrator — bundles the REAL connectors handler glue over a real
//    WsRpcServer (workspace-package subpaths resolve through node_modules,
//    poo159/poo259-style).
await esbuild({
  entryPoints: [join(here, 'main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: join(build, 'main.cjs'),
  external: ['electron', 'koffi', 'ws'],
  nodePaths: [join(repoNodeModules)],
})

// 4. Fake CLIs → <build>/resources/bin/<platformKey>/ (exec bit on). The
//    feishu driver runs this copy through its POLO_TEST_LARK_CLI seam; the
//    dingtalk driver finds it through POLO_AI_RESOURCES_BASE (and P1-2 stages
//    its own copy into the isolated dws-bin root before spawning).
const platformKey = `${process.platform}-${process.arch}`
const binDir = join(build, 'resources', 'bin', platformKey)
mkdirSync(binDir, { recursive: true })
for (const cli of ['lark-cli', 'dws']) {
  const dest = join(binDir, process.platform === 'win32' && cli === 'dws' ? 'dws.exe' : cli)
  copyFileSync(join(here, 'fixtures', cli), dest)
  chmodSync(dest, 0o755)
}

console.log(`[poo486-connectors] build complete → ${build} (fake CLIs in ${binDir})`)
