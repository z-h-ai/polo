/**
 * Builds the poo221-chat-layout evidence harness: the renderer host page
 * (production TabShell + AppShell over the fixture preload), the programmable
 * fixture preload and the main-process orchestrator. Idempotent; artifacts
 * under $POO221_BUILD_DIR (default /tmp/poo221-chat-layout/build). No caching:
 * the harness must always reflect the CURRENT source tree — the same harness
 * directory builds against whichever worktree it lives in (baseline "before"
 * tree or task "after" tree).
 */
import { createRequire } from 'node:module'
import { join, dirname } from 'node:path'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO221_BUILD_DIR || '/tmp/poo221-chat-layout/build'

mkdirSync(join(build, 'pages'), { recursive: true })

const { build: viteBuild } = await import(join(repo, 'node_modules/vite/dist/node/index.js'))
const react = (await import(join(repo, 'node_modules/@vitejs/plugin-react/dist/index.js'))).default
const tailwind = (await import(join(repo, 'node_modules/@tailwindcss/vite/dist/index.mjs'))).default
const { build: esbuild } = require('esbuild')

const rendererDir = join(repo, 'apps/electron/src/renderer')
const alias = {
  '@': rendererDir,
  '@config': join(repo, 'packages/shared/src/config'),
  // POO-108 parity (apps/electron/vite.config.ts): the product-spaces export
  // map routes browser builds to dist artifacts not in this repo — resolve
  // the sources directly like every other src-backed shared subpath.
  '@polo-ai/shared/product-spaces': join(repo, 'packages/shared/src/product-spaces/index.ts'),
  'fixture-data': join(here, 'fixture-data.ts'),
  react: join(repo, 'node_modules/react'),
  'react-dom': join(repo, 'node_modules/react-dom'),
}
const dedupe = ['react', 'react-dom']

// 1. Harness host page — mounts the production TabShell/AppShell stack over
//    the fixture preload.
await viteBuild({
  configFile: false,
  root: join(here, 'pages'),
  base: './',
  plugins: [react(), tailwind()],
  // POO-304's @extend-ai/react-xlsx ships code-split ESM; vite's default
  // iife worker format rejects split worker builds (same fix as the app
  // config and the design-material build since 8715e4cae).
  worker: { format: 'es' },
  resolve: { alias, dedupe },
  define: {
    global: 'globalThis',
  },
  build: {
    target: 'esnext',
    outDir: join(build, 'pages'),
    emptyOutDir: true,
    minify: false,
    rollupOptions: {
      input: { host: join(here, 'pages', 'host.html') },
    },
  },
})

// 2. Fixture preload + main orchestrator (fixture-data inlined into both).
await esbuild({
  entryPoints: [join(here, 'preload.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: join(build, 'preload.cjs'),
  external: ['electron'],
})
await esbuild({
  entryPoints: [join(here, 'main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: join(build, 'main.cjs'),
  external: ['electron'],
  nodePaths: [join(repo, 'node_modules')],
  alias: {
    '@polo-ai/shared/protocol': join(repo, 'packages/shared/src/protocol/index.ts'),
  },
})

console.log(`[poo221-chat-layout] build complete → ${build}`)
