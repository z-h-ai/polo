/**
 * Builds the poo259-payment-center U7 harness: the renderer host page (the
 * PRODUCTION TabShell + TopBar + TabContent stack, poo221-style), the fixture
 * preload (production WsRpcClient + buildClientApi over CHANNEL_MAP for the
 * payment/admin/shell RPC channels, fixture IPC for the rest) and the
 * main-process orchestrator (production webview gate + payment policy + the
 * REAL payment-center RPC handlers on a real WsRpcServer, poo159-style
 * node_modules link). Idempotent; artifacts under $POO259_BUILD_DIR (default
 * /tmp/poo259-payment-center/build). No caching: the harness must always
 * reflect the CURRENT source tree.
 *
 * Before/after trees: the SAME harness directory builds against the baseline
 * tree (949e1b473, POO259_RUN_MODE=before) and the task tree (after). The
 * baseline lacks `src/main/payment-center.ts`, `src/main/handlers/payment-center.ts`
 * and `src/renderer/lib/payment-center-session.ts`, so the main-process
 * payment imports go through ONE seam module (`payment-center-prod.ts`) that
 * build.mjs swaps for the no-op `payment-center-compat.ts` when the real
 * modules are absent. Everything else (transport, webview gate, tab browser
 * shared code) exists in both trees.
 */
import { createRequire } from 'node:module'
import { join, dirname } from 'node:path'
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO259_BUILD_DIR || '/tmp/poo259-payment-center/build'

mkdirSync(join(build, 'pages'), { recursive: true })
mkdirSync(join(build, 'config'), { recursive: true })
mkdirSync(join(build, 'credentials'), { recursive: true })

// Runtime resolution for externalized native deps (poo159 pattern): the
// compiled main.cjs lives in the build dir, so packages it externalizes
// (koffi) must be require-able from there. This links THIS tree's
// node_modules — never another worktree's.
if (!existsSync(join(build, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(build, 'node_modules'), 'dir')

const { build: viteBuild } = await import(join(repo, 'node_modules/vite/dist/node/index.js'))
const react = (await import(join(repo, 'node_modules/@vitejs/plugin-react/dist/index.js'))).default
const tailwind = (await import(join(repo, 'node_modules/@tailwindcss/vite/dist/index.mjs'))).default
const { build: esbuild } = require('esbuild')

const rendererDir = join(repo, 'apps/electron/src/renderer')
const electronSrc = join(repo, 'apps/electron/src')
const prodPayment = existsSync(join(electronSrc, 'main/payment-center.ts'))
  && existsSync(join(electronSrc, 'main/handlers/payment-center.ts'))
  && existsSync(join(rendererDir, 'lib/payment-center-session.ts'))

const alias = {
  '@': rendererDir,
  '@config': join(repo, 'packages/shared/src/config'),
  // POO-108 parity (apps/electron/vite.config.ts): the product-spaces export
  // map routes browser builds to dist artifacts not in this repo — resolve
  // the sources directly like every other src-backed shared subpath.
  '@polo-ai/shared/product-spaces': join(repo, 'packages/shared/src/product-spaces/index.ts'),
  react: join(repo, 'node_modules/react'),
  'react-dom': join(repo, 'node_modules/react-dom'),
}
const dedupe = ['react', 'react-dom']

// 1. Harness host page — mounts the production TabShell (TopBar + TabContent)
//    over the fixture electronAPI. The host keeps U1's own CSP: the production
//    renderer CSP has no loopback http img-src (spike 6), and the payment
//    favicon CSS mask needs to load the stub's /icon.svg from the host side.
await viteBuild({
  configFile: false,
  root: join(here, 'pages'),
  base: './',
  plugins: [react(), tailwind()],
  // POO-304's @extend-ai/react-xlsx ships code-split ESM; vite's default
  // iife worker format rejects split worker builds (same fix as the app
  // config and the design-material build since 8715e4cae; the poo261 /
  // poo196 / poo221 harness builds got the same line in POO-327).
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
//    empty module): some module in the bundled graph imports it at TOP level,
//    and a sandboxed preload has no Node require — a top-level require('ws')
//    would kill the whole preload. The production client's use of 'ws' sits
//    inside a try/catch and falls back to the global WebSocket when the
//    destructured import is undefined (server-core transport/client.ts).
const wsStubPlugin = {
  name: 'ws-stub',
  setup(build) {
    build.onResolve({ filter: /^ws$/ }, () => ({ path: 'ws-stub', namespace: 'poo259-stub' }))
    build.onLoad({ filter: /.*/, namespace: 'poo259-stub' }, () => ({ contents: 'module.exports = {}', loader: 'js' }))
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
  nodePaths: [join(repo, 'node_modules')],
})

// 3. Main orchestrator — bundles the production webview gate + payment center
//    + REAL RPC handler glue (workspace-package subpaths resolve through
//    node_modules, poo159-style). On the baseline tree the payment seam module
//    is swapped for the no-op compat one (see file headers).
await esbuild({
  entryPoints: [join(here, 'main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: join(build, 'main.cjs'),
  external: ['electron', 'koffi', 'ws'],
  nodePaths: [join(repo, 'node_modules')],
  alias: {
    '@polo-ai/shared/utils/url-safety': join(repo, 'packages/shared/src/utils/url-safety.ts'),
    // The payment seam (see file headers): real modules on the task tree,
    // no-op compat module on the baseline tree.
    'poo259-payment-seam': prodPayment
      ? join(here, 'payment-center-prod.ts')
      : join(here, 'payment-center-compat.ts'),
  },
})

console.log(`[poo259-payment-center] build complete → ${build} (payment modules: ${prodPayment ? 'PRODUCTION' : 'compat (baseline tree)'})`)
