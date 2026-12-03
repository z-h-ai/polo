/**
 * Builds the poo259-payment-center U1 harness: the renderer host page (regular
 * webapp tab + webview event/probe machinery), the fixture preload and the
 * main-process orchestrator (which bundles the PRODUCTION webview gate and its
 * seams, poo159-style). Idempotent; artifacts under $POO259_BUILD_DIR
 * (default /tmp/poo259-payment-center/build). No caching: the harness must
 * always reflect the CURRENT source tree.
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
const { build: esbuild } = require('esbuild')

// 1. Harness host page (own CSP — spike 6: loopback http img-src allowed).
await viteBuild({
  configFile: false,
  root: join(here, 'pages'),
  base: './',
  plugins: [react()],
  resolve: {
    alias: { react: join(repo, 'node_modules/react'), 'react-dom': join(repo, 'node_modules/react-dom') },
    dedupe: ['react', 'react-dom'],
  },
  define: { global: 'globalThis' },
  build: {
    target: 'esnext',
    outDir: join(build, 'pages'),
    emptyOutDir: true,
    minify: false,
    rollupOptions: { input: { host: join(here, 'pages', 'host.html') } },
  },
})

// 2. Fixture preload.
await esbuild({
  entryPoints: [join(here, 'preload.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: join(build, 'preload.cjs'),
  external: ['electron'],
})

// 3. Main orchestrator — bundles the production webview gate + seams
//    (workspace-package subpaths resolve through node_modules, poo159-style).
await esbuild({
  entryPoints: [join(here, 'main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: join(build, 'main.cjs'),
  external: ['electron', 'koffi'],
  nodePaths: [join(repo, 'node_modules')],
  alias: {
    '@polo-ai/shared/utils/url-safety': join(repo, 'packages/shared/src/utils/url-safety.ts'),
  },
})

console.log(`[poo259-payment-center] build complete → ${build}`)
