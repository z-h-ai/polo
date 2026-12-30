/**
 * Builds the poo578-conversation journey harness: the renderer host page (the
 * PRODUCTION TabShell + TopBar + TabContent stack, poo486/poo259 recipe), the
 * fixture preload (production WsRpcClient + buildClientApi over CHANNEL_MAP
 * for the connectors RPC channels, fixture IPC for the rest) and the
 * main-process orchestrator (REAL connectors handler glue + REAL WsRpcServer +
 * REAL MessagingGateway + REAL front-desk coordinator/state store composed by
 * the harness). Idempotent; artifacts under $POO578_BUILD_DIR (default
 * /tmp/poo578-conversation/build). No caching: the harness must always
 * reflect the CURRENT source tree.
 *
 * The fake lark-cli (fixtures/lark-cli) is copied to
 * <build>/resources/bin/<platformKey>/ with the exec bit; run.mjs points
 * POLO_TEST_LARK_CLI (the feishu driver's guarded E2E seam) at it.
 */
import { createRequire } from 'node:module'
import { join, dirname } from 'node:path'
import { chmodSync, copyFileSync, existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO578_BUILD_DIR || '/tmp/poo578-conversation/build'

mkdirSync(join(build, 'pages'), { recursive: true })
mkdirSync(join(build, 'config'), { recursive: true })
mkdirSync(join(build, 'credentials'), { recursive: true })

// Runtime resolution for externalized native deps (poo159/poo259/poo486
// pattern): the compiled main.cjs lives in the build dir, so packages it
// externalizes (koffi) must be require-able from there. This links THIS
// tree's node_modules — never another worktree's.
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
    build.onResolve({ filter: /^ws$/ }, () => ({ path: 'ws-stub', namespace: 'poo578-stub' }))
    build.onLoad({ filter: /.*/, namespace: 'poo578-stub' }, () => ({ contents: 'module.exports = {}', loader: 'js' }))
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
//    WsRpcServer + the REAL messaging gateway + the REAL front desk modules
//    (relative source imports: the @polo-ai/server-core exports map does not
//    expose ./messaging-front-desk, and a bare subpath import degrades to a
//    runtime resolution failure — the poo486 V16 finding).
await esbuild({
  entryPoints: [join(here, 'main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: join(build, 'main.cjs'),
  external: ['electron', 'koffi', 'ws'],
  nodePaths: [join(repoNodeModules)],
})

// 4. Fake lark-cli → <build>/resources/bin/<platformKey>/ (exec bit on). The
//    feishu driver runs this copy through its POLO_TEST_LARK_CLI seam.
const platformKey = `${process.platform}-${process.arch}`
const binDir = join(build, 'resources', 'bin', platformKey)
mkdirSync(binDir, { recursive: true })
copyFileSync(join(here, 'fixtures', 'lark-cli'), join(binDir, 'lark-cli'))
chmodSync(join(binDir, 'lark-cli'), 0o755)

console.log(`[poo578-conversation] build complete → ${build} (fake lark-cli in ${binDir})`)
