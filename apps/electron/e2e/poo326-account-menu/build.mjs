/**
 * Builds the poo326-account-menu U8 harness: the renderer host page (the
 * PRODUCTION TabShell + TopBar + TabContent stack, poo259 recipe), the
 * fixture preload (production WsRpcClient + buildClientApi over CHANNEL_MAP —
 * including the POO-326 admin:listAdminEntries / admin:consoleHandoff
 * channels — for the RPC methods, fixture IPC for the rest) and the
 * main-process orchestrator (production webview gate + payment AND admin
 * console policies + harness-owned RPC handlers on a real WsRpcServer).
 * Idempotent; artifacts under $POO326_BUILD_DIR (default
 * /tmp/poo326-account-menu/build). No caching: the harness must always
 * reflect the CURRENT source tree.
 */
import { createRequire } from 'node:module'
import { join, dirname } from 'node:path'
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO326_BUILD_DIR || '/tmp/poo326-account-menu/build'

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

// TEMP TRACE (remove): find who pulls node-only shared utils into the graph.
const tracePlugin = {
  name: 'trace-node-utils',
  enforce: 'pre',
  resolveId(source, importer) {
    if (source.includes('utils/files') || source.includes('device-identity') || source.includes('runtime-discovery')) {
      console.log('[trace]', source, '\n  <- importer:', importer ?? '(entry)')
    }
    return null
  },
}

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

// 1. Harness host page — mounts the production TabShell (TopBar with the
//    account menu + the three console entries + tab strip + nav controls).
//    The host keeps poo259's own CSP (loopback http img-src for the stub
//    favicon mask).
await viteBuild({
  configFile: false,
  root: join(here, 'pages'),
  base: './',
  plugins: [tracePlugin, react(), tailwind()],
  // The app/harness configs ship code-split ESM workers; vite's default iife
  // worker format rejects split worker builds (POO-327 fix, all harnesses).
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

// 2. Fixture preload — same recipe as poo259 ('ws' stubbed OUT: a sandboxed
//    preload has no Node require; the production client falls back to the
//    global WebSocket when the destructured import is undefined).
const wsStubPlugin = {
  name: 'ws-stub',
  setup(build) {
    build.onResolve({ filter: /^ws$/ }, () => ({ path: 'ws-stub', namespace: 'poo326-stub' }))
    build.onLoad({ filter: /.*/, namespace: 'poo326-stub' }, () => ({ contents: 'module.exports = {}', loader: 'js' }))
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

// 3. Main orchestrator — production webview gate + payment/admin-console
//    policies + harness-owned RPC glue.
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
    // The console-handoff module is not (yet) in server-core's export map
    // (admin.ts consumes it relatively); the harness aliases the SOURCE like
    // poo259's payment seam aliases its production module.
    '@polo-ai/server-core/handlers/rpc/console-handoff': join(repo, 'packages/server-core/src/handlers/rpc/console-handoff.ts'),
  },
})

console.log(`[poo326-account-menu] build complete → ${build}`)
