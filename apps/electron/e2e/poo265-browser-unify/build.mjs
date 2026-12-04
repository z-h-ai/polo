/**
 * Builds the POO-265 unified-browser E2E harness (mirrors
 * e2e/poo159-unified-browser/build.mjs): the host page (production
 * RightSidebarPane over the fixture IPC), the production renderer pages
 * BrowserPaneManager loads at runtime (canvas-popout / browser-toolbar /
 * browser-empty-state), the fixture preload, the production browser-toolbar
 * preload, the harness main-process orchestrator, and the fixture page
 * bundle served by the harness http server. Artifacts live under
 * $POO265_BUILD_DIR (default /tmp/poo265-browser-unify) — never in the
 * worktree.
 *
 * The build is invalidated by a source fingerprint (HEAD + dirty flag): when
 * production inputs change, the whole build dir is rebuilt. `@polo-ai/shared`
 * and `@polo-ai/ui` are aliased to THIS worktree's sources — the repo's
 * node_modules is a symlink into the dev worktree and would otherwise
 * resolve them there. The three @polo-ai/shared subpaths whose exports do not
 * follow the src/ layout get exact aliases. After building, the output is
 * scanned for leaked dev-worktree paths: any `/polo-dir/dev/` occurrence
 * fails the build.
 */
import { createRequire } from 'node:module'
import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join, dirname } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync, accessSync, symlinkSync, rmSync, readdirSync, statSync, copyFileSync, cpSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO265_BUILD_DIR || '/tmp/poo265-browser-unify'

// ── Source fingerprint: HEAD + the working-tree change list. Any production
// change (new commit or a different set of dirty files) invalidates the build.
function sourceFingerprint() {
  let head = 'unknown'
  try { head = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() } catch {}
  let changes = 'clean'
  try {
    const porcelain = execSync('git status --porcelain', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString()
    changes = porcelain.trim() ? createHash('sha256').update(porcelain).digest('hex').slice(0, 16) : 'clean'
  } catch {}
  return `${head}+${changes}`
}
const FINGERPRINT_FILE = join(build, '.poo265-fingerprint')
const fingerprint = sourceFingerprint()
let previous = ''
try { previous = readFileSync(FINGERPRINT_FILE, 'utf8').trim() } catch {}
if (previous && previous !== fingerprint) {
  console.log(`[poo265-browser-unify] source fingerprint changed (${previous} → ${fingerprint}); rebuilding`)
  rmSync(build, { recursive: true, force: true })
}

mkdirSync(join(build, 'pages'), { recursive: true })
if (!fsExists(join(build, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(build, 'node_modules'), 'dir')
mkdirSync(join(build, 'renderer'), { recursive: true })
mkdirSync(join(build, 'fixture-bundle'), { recursive: true })
mkdirSync(join(build, 'fixtures'), { recursive: true })

const { build: viteBuild } = await import(join(repo, 'node_modules/vite/dist/node/index.js'))
const react = (await import(join(repo, 'node_modules/@vitejs/plugin-react/dist/index.js'))).default
const tailwind = (await import(join(repo, 'node_modules/@tailwindcss/vite/dist/index.mjs'))).default
const { build: esbuild } = require('esbuild')

const rendererDir = join(repo, 'apps/electron/src/renderer')
const sharedSrc = join(repo, 'packages/shared/src')
const uiSrc = join(repo, 'packages/ui/src')
const serverCoreSrc = join(repo, 'packages/server-core/src')

// Exact aliases generated from each workspace package's exports map: every
// src-backed subpath (including the ones that do NOT follow the naive
// src/<subpath> layout, e.g. @polo-ai/shared/interceptor →
// interceptor-common.ts or @polo-ai/ui/ui/option-select →
// components/ui/OptionSelect.tsx) resolves to THIS worktree's source instead
// of the dev worktree the node_modules symlink points at.
function exportsAliases(pkgDir, pkgName) {
  const pj = JSON.parse(readFileSync(join(repo, pkgDir, 'package.json'), 'utf8'))
  const out = {}
  for (const [key, target] of Object.entries(pj.exports ?? {})) {
    if (typeof target !== 'string' || !target.startsWith('./src/')) continue
    const sub = key === '.' ? '' : key.replace(/^\./, '') // './ui/option-select' → '/ui/option-select'
    out[pkgName + sub] = join(repo, pkgDir, target.replace(/^\.\//, ''))
  }
  return out
}
const exactAliases = {
  ...exportsAliases('packages/shared', '@polo-ai/shared'),
  ...exportsAliases('packages/ui', '@polo-ai/ui'),
  ...exportsAliases('packages/server-core', '@polo-ai/server-core'),
}
// Prefix aliases for anything without an exports entry (import '@polo-ai/x'
// bare or a deeper path): esbuild resolves alias matches longest-key-first,
// so the exact entries above win over these.
const rootAliases = {
  '@polo-ai/shared': sharedSrc,
  '@polo-ai/ui': uiSrc,
  '@polo-ai/server-core': serverCoreSrc,
}

// Vite (rollup) alias matching is ordered prefix substitution — exact file
// keys would shadow subpaths (e.g. './chat' before './chat/SessionViewer').
// So the vite builds use a resolveId plugin instead: exact exports-map hits
// first, then naive src/<subpath> probing, then fall through to default
// resolution.
function poloLocalResolver() {
  return {
    name: 'poo265-polo-local-alias',
    enforce: 'pre',
    resolveId(importee) {
      for (const [key, target] of Object.entries(exactAliases)) {
        if (importee === key) return target
      }
      for (const [pkgName, srcDir] of Object.entries(rootAliases)) {
        if (importee.startsWith(pkgName + '/')) {
          const sub = importee.slice(pkgName.length + 1)
          for (const ext of ['', '.ts', '.tsx', '.mts', '.mjs', '.css', '.json']) {
            const candidate = join(srcDir, sub + ext)
            if (fsExists(candidate)) return candidate
          }
          return null
        }
      }
      return null
    },
  }
}
const poloResolver = poloLocalResolver()

// esbuild's alias behaves like ordered prefix substitution too (a file-valued
// key shadows its subpaths), so the esbuild builds get the same resolution as
// an onResolve plugin.
function poloLocalEsbuildPlugin() {
  return {
    name: 'poo265-polo-local-alias',
    setup(buildApi) {
      buildApi.onResolve({ filter: /^@polo-ai\// }, args => {
        const importee = args.path
        for (const [key, target] of Object.entries(exactAliases)) {
          if (importee === key) return { path: target }
        }
        for (const [pkgName, srcDir] of Object.entries(rootAliases)) {
          if (importee.startsWith(pkgName + '/')) {
            const sub = importee.slice(pkgName.length + 1)
            for (const ext of ['', '.ts', '.tsx', '.mts', '.mjs', '.json', '.cjs']) {
              const candidate = join(srcDir, sub + ext)
              if (fsExists(candidate)) return { path: candidate }
            }
            return { path: importee, external: false, errors: [{ text: `poo265 local alias: cannot resolve ${importee} under ${srcDir}` }] }
          }
        }
        return null
      })
    },
  }
}
const poloEsbuildPlugin = poloLocalEsbuildPlugin()

const alias = {
  '@': rendererDir,
  '@config': join(sharedSrc, 'config'),
  react: join(repo, 'node_modules/react'),
  'react-dom': join(repo, 'node_modules/react-dom'),
}
const dedupe = ['react', 'react-dom']

// 1. Host page: production RightSidebarPane + useSidebarBrowserSync +
//    open-browser-link over the IPC fixture, with production styles.
if (!fsExists(join(build, 'pages', 'host', 'host.html'))) {
  await viteBuild({
    configFile: false,
    root: join(here, 'pages'),
    base: './',
    plugins: [
      poloResolver,
      react(),
      tailwind(),
    ],
    resolve: { alias, dedupe },
    build: {
      target: 'esnext',
      outDir: join(build, 'pages', 'host'),
      emptyOutDir: true,
      minify: false,
      rollupOptions: { input: join(here, 'pages', 'host.html'), output: { inlineDynamicImports: true } },
    },
  })
}

// 2. Production renderer pages consumed by BrowserPaneManager / the canvas
//    popup manager via join(__dirname,'renderer/…') at runtime.
if (!fsExists(join(build, 'renderer', 'browser-toolbar.html'))) {
  await viteBuild({
    configFile: false,
    root: rendererDir,
    base: './',
    plugins: [poloResolver, react(), tailwind()],
    resolve: { alias, dedupe },
    build: {
      target: 'esnext',
      outDir: join(build, 'renderer'),
      emptyOutDir: true,
      minify: false,
      rollupOptions: {
        input: {
          'canvas-popout': join(rendererDir, 'canvas-popout.html'),
          'browser-toolbar': join(rendererDir, 'browser-toolbar.html'),
          'browser-empty-state': join(rendererDir, 'browser-empty-state.html'),
        },
      },
    },
  })
}

// 3. Fixture preload + production browser-toolbar preload + harness main.
await esbuild({
  entryPoints: [join(here, 'preload.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: join(build, 'preload.cjs'),
  external: ['electron'],
})
await esbuild({
  entryPoints: [join(repo, 'apps/electron/src/preload/browser-toolbar.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: join(build, 'browser-toolbar-preload.cjs'),
  external: ['electron'],
  nodePaths: [join(repo, 'node_modules')],
  plugins: [poloEsbuildPlugin],
})
await esbuild({
  entryPoints: [join(here, 'main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: join(build, 'main.cjs'),
  external: ['electron', 'koffi'],
  nodePaths: [join(repo, 'node_modules')],
  // Exact exports-map resolution + prefix probing against THIS worktree's
  // sources, not the dev worktree the node_modules symlink points at.
  plugins: [poloEsbuildPlugin],
})

// 4. Fixture pages served by the harness http server (fixtures/local-html is
//    additionally copied into the isolated workspace at runtime). The canvas
//    bundle fixture is the card's indexPath target.
const fixturesFrom = join(here, 'fixtures')
for (const name of readdirSync(fixturesFrom)) {
  const src = join(fixturesFrom, name)
  const dest = join(build, 'fixtures', name)
  if (name === 'canvas-bundle') continue // becomes fixture-bundle/index.html below
  if (statSync(src).isDirectory()) {
    mkdirSync(dest, { recursive: true })
    cpSync(src, dest, { recursive: true })
  } else {
    copyFileSync(src, dest)
  }
}
copyFileSync(join(fixturesFrom, 'canvas-bundle', 'index.html'), join(build, 'fixture-bundle', 'index.html'))

// 5. Leak check: no dev-worktree path may survive into any build artifact.
const artifacts = [
  join(build, 'main.cjs'),
  join(build, 'preload.cjs'),
  join(build, 'browser-toolbar-preload.cjs'),
  ...collectFiles(join(build, 'pages')),
  ...collectFiles(join(build, 'renderer')),
]
const LEAK = '/polo-dir/dev/'
for (const file of artifacts) {
  const text = readFileSync(file, 'utf8')
  const hits = text.split(LEAK).length - 1
  if (hits > 0) throw new Error(`[poo265-browser-unify] build leak check failed: ${file} references the dev worktree ${hits} time(s) ("${LEAK}"). @polo-ai aliases must point at this worktree's sources.`)
}

writeFileSync(FINGERPRINT_FILE, fingerprint + '\n')
console.log(`[poo265-browser-unify] build complete → ${build} (${fingerprint})`)

function fsExists(p) {
  try {
    accessSync(p)
    return true
  } catch {
    return false
  }
}

function collectFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...collectFiles(full))
    else out.push(full)
  }
  return out
}
