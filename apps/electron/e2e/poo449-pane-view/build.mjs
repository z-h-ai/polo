/**
 * Builds the POO-449 pane-view E2E harness (cloned from
 * e2e/poo368-sidebar-ux/build.mjs, structure mirrors
 * e2e/poo265-browser-unify/build.mjs): the host page (production
 * RightSidebarPane + the file-preview surfaces over the fixture IPC), the
 * production renderer pages BrowserPaneManager/BrowserAreaManager load at
 * runtime (browser-area is the popout carrier's page; the other
 * three inputs keep parity with the proven POO-265 build), the fixture
 * preload, the production browser-toolbar / browser-overlay /
 * browser-file-tab preloads, and the harness main-process orchestrator.
 * Artifacts live under $POO449_BUILD_DIR (default:
 * /tmp/poo449-pane-view-<repo hash>) — never in the worktree.
 *
 * Build freshness (H0 r1 M1): every run rebuilds the host page and the
 * production renderer pages unconditionally — no "output exists → skip"
 * short-circuit, so a changed host page can never keep serving stale
 * artifacts. The source fingerprint (HEAD + dirty list) is informational
 * only: the old fingerprint file is deleted at the start of every build and
 * the fresh value is written for main.ts to record into runtime.json (m6).
 *
 * Worktree resolution (H0 r1 M2): the repo's node_modules is a symlink into
 * the dev worktree, so EVERY workspace package (@polo-ai/*, not just three)
 * would silently resolve there. The resolver below maps any resolution that
 * lands under the dev worktree's packages/ or apps/ back to the same path in
 * THIS worktree. Leak checks are positive assertions, not string greps:
 * - esbuild builds carry a metafile and fail if any input resolves under
 *   <dev>/packages/ or <dev>/apps/;
 * - Vite builds fail in generateBundle if any non-node_modules module id is
 *   not under this worktree.
 */
import { createRequire } from 'node:module'
import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join, dirname, basename, resolve, relative, sep } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync, accessSync, symlinkSync, rmSync, readdirSync, statSync, copyFileSync, cpSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
// N8: realpath of this worktree. Symlinked resolutions may compare against
// either spelling; assertions must accept both instead of false-reporting.
const repoReal = (() => { try { return realpathSync(repo) } catch { return repo } })()
const worktreeRoots = repoReal === repo ? [repo] : [repo, repoReal]
// R5: a relative POO449_BUILD_DIR used to resolve against the caller's cwd and
// write build artifacts into the worktree. Resolve first, then refuse any
// build dir inside the repo worktree — nothing below this guard creates or
// removes files (the fingerprint rm comes after).
const build = resolve(process.env.POO449_BUILD_DIR || `/tmp/poo449-pane-view-${createHash('sha256').update(repo).digest('hex').slice(0, 8)}`)
const buildRealPath = (() => {
  // The build dir itself may not exist yet (and /tmp is a symlink on macOS),
  // so realpath the closest existing ancestor and re-join the remainder.
  const parts = build.split(sep)
  for (let i = parts.length; i >= 1; i--) {
    const head = parts.slice(0, i).join(sep) || sep
    try { return join(realpathSync(head), ...parts.slice(i)) } catch { /* keep walking up */ }
  }
  return build
})()
if (worktreeRoots.some(root => build === root || build.startsWith(root + sep))
  || worktreeRoots.some(root => buildRealPath === root || buildRealPath.startsWith(root + sep))) {
  throw new Error(`poo449 build: refusing POO449_BUILD_DIR inside the repo worktree: ${build} (resolves to ${buildRealPath}). Build artifacts must stay out of the worktree.`)
}

// ── Source fingerprint (informational): HEAD + the working-tree change list.
// Recorded into runtime.json so evidence states exactly what was built. It no
// longer gates anything: every run rebuilds from source (M1).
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
const FINGERPRINT_FILE = join(build, 'build-fingerprint.txt')
rmSync(FINGERPRINT_FILE, { force: true }) // stale fingerprint must never survive a build
const fingerprint = sourceFingerprint()

// ── The dev worktree this repo's node_modules symlink points at. Resolutions
// that land under <dev>/packages or <dev>/apps are rewritten back into this
// worktree (M2); third-party deps under <dev>/node_modules are left alone.
const repoNodeModules = join(repo, 'node_modules')
const devRoot = (() => {
  try {
    const real = realpathSync(repoNodeModules)
    return real !== repoNodeModules && real.endsWith(`${sep}node_modules`) ? real.slice(0, -'node_modules'.length - 1) : null
  } catch { return null }
})()
const devLeakRoots = devRoot ? [join(devRoot, 'packages'), join(devRoot, 'apps')] : []

mkdirSync(join(build, 'pages'), { recursive: true })
if (!fsExists(join(build, 'node_modules'))) symlinkSync(repoNodeModules, join(build, 'node_modules'), 'dir')
mkdirSync(join(build, 'renderer'), { recursive: true })
mkdirSync(join(build, 'fixtures'), { recursive: true })

const { build: viteBuild } = await import(join(repo, 'node_modules/vite/dist/node/index.js'))
const react = (await import(join(repo, 'node_modules/@vitejs/plugin-react/dist/index.js'))).default
const tailwind = (await import(join(repo, 'node_modules/@tailwindcss/vite/dist/index.mjs'))).default
const { build: esbuild } = require('esbuild')
// POO-368 (D8): the renderer build MUST carry the production office-xlsx
// worker plugin — react-xlsx's `new URL("./xlsx-worker.js", import.meta.url)`
// rewrite + the self-contained `assets/xlsx-worker.js` emission. Without it
// every OFFICE-02/TAB-04 xlsx render would fail at Worker construction.
const { officeXlsxWorkerPlugin } = await import(join(repo, 'apps/electron/vite.office-xlsx-plugin.ts'))

const rendererDir = join(repo, 'apps/electron/src/renderer')

// ── Workspace packages: every package in the root workspaces globs, not just
// three. Package names and exports maps come from THIS worktree's package
// directories.
function workspacePackages() {
  const rootPj = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
  const globs = Array.isArray(rootPj.workspaces) ? rootPj.workspaces : rootPj.workspaces?.packages ?? []
  const negatives = globs.filter(g => g.startsWith('!')).map(g => join(repo, g.slice(1)))
  const dirs = new Set()
  for (const glob of globs.filter(g => !g.startsWith('!'))) {
    const parent = dirname(join(repo, glob))
    const leaf = basename(join(repo, glob))
    let names = []
    try { names = readdirSync(parent) } catch { continue }
    for (const name of names) {
      if (leaf !== '*' && name !== leaf) continue
      const full = join(parent, name)
      if (fsExists(join(full, 'package.json'))) dirs.add(full)
    }
  }
  for (const neg of negatives) dirs.delete(neg)
  const out = []
  for (const dir of dirs) {
    try {
      const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (typeof pj.name === 'string') out.push({ name: pj.name, dir, pj })
    } catch {}
  }
  return out
}
const packages = workspacePackages()

// Exact aliases from each workspace package's exports map: every src-backed
// subpath (including the ones that do NOT follow the naive src/<subpath>
// layout, e.g. @polo-ai/shared/interceptor → interceptor-common.ts or
// @polo-ai/ui/ui/option-select → components/ui/OptionSelect.tsx) resolves to
// THIS worktree's source.
const exactAliases = {}
for (const { name, dir, pj } of packages) {
  for (const [key, target] of Object.entries(pj.exports ?? {})) {
    if (typeof target !== 'string' || !target.startsWith('./src/')) continue
    const sub = key === '.' ? '' : key.replace(/^\./, '') // './ui/option-select' → '/ui/option-select'
    exactAliases[name + sub] = join(dir, target.replace(/^\./, ''))
  }
}
// Prefix probing for anything without an exact exports entry: <pkg>/src/<sub>
// (or <pkg>/<sub> for packages without src/), longest package name first so
// '@polo-ai/shared-x' never matches the '@polo-ai/shared' entry.
const rootAliases = {}
for (const { name, dir } of packages) rootAliases[name] = fsExists(join(dir, 'src')) ? join(dir, 'src') : dir
const rootAliasNames = Object.keys(rootAliases).sort((a, b) => b.length - a.length)

/** Probe a workspace-package subpath against this worktree's sources. */
function probeWorktreeSubpath(importee) {
  // U5: candidates must be FILES. `src/<sub>` alone matched the DIRECTORY
  // before the index probe could run, and esbuild then failed with "Cannot
  // read file ... is a directory" the moment a module graph grew a subpath
  // whose src dir has no index at the bare path (app-sdk-bridge →
  // @polo-ai/shared/product-spaces, reached via webview-security in the U5
  // canvas world).
  for (const pkgName of rootAliasNames) {
    if (importee === pkgName) break // bare root import: not probeable, caller decides
    if (!importee.startsWith(pkgName + '/')) continue
    const srcDir = rootAliases[pkgName]
    const pkgDir = srcDir.endsWith(`${sep}src`) ? dirname(srcDir) : srcDir
    const sub = importee.slice(pkgName.length + 1)
    const bases = [srcDir, pkgDir]
    for (const base of bases) {
      for (const ext of ['', '.ts', '.tsx', '.mts', '.mjs', '.cjs', '.css', '.json']) {
        const candidate = join(base, sub + ext)
        if (isFile(candidate)) return candidate
      }
      const indexCandidate = join(base, sub, `index.ts`)
      if (isFile(indexCandidate)) return indexCandidate
    }
    break // matched this package; do not try shorter prefixes
  }
  return null
}

/**
 * Rewrite a dev-worktree resolution back into this worktree. Returns the
 * rewritten path, or null when the resolution is not a workspace-source leak
 * (third-party deps under node_modules stay as resolved). Throws when the
 * dev path has no counterpart here — that worktree is missing a package this
 * build needs.
 */
function devToWorktree(resolvedAbs, importee) {
  if (resolvedAbs.includes(`${sep}node_modules${sep}`)) return null // third-party dep (incl. nested)
  for (const leakRoot of devLeakRoots) {
    if (resolvedAbs === leakRoot || resolvedAbs.startsWith(leakRoot + sep)) {
      const worktreePath = join(repo, relative(devRoot, resolvedAbs))
      if (fsExists(worktreePath)) return worktreePath
      throw new Error(`poo449 worktree resolver: ${importee} resolves into the dev worktree (${resolvedAbs}) but ${worktreePath} does not exist in this worktree`)
    }
  }
  return null
}

let devRewrites = 0

// Vite (rollup) plugin: exact exports-map hits first, then src probing, then
// default resolution (skipSelf) with a dev→worktree rewrite.
function worktreeResolverVite() {
  return {
    name: 'poo449-worktree-resolver',
    enforce: 'pre',
    async resolveId(importee, importer, options) {
      if (!importee || importee.startsWith('.') || importee.startsWith('/') || importee.startsWith('\0')
        || importee.startsWith('node:') || importee.startsWith('bun:') || importee.startsWith('virtual:')) return null
      const exact = exactAliases[importee]
      if (exact && fsExists(exact)) return exact
      const probed = probeWorktreeSubpath(importee)
      if (probed) return probed
      try {
        const resolved = await this.resolve(importee, importer, { ...options, skipSelf: true })
        if (!resolved) return null
        // N8: keep any URL query suffix (e.g. ?raw) — rollup resolves
        // id+query together and dropping the suffix silently changed the
        // module's load semantics.
        const queryAt = resolved.id.indexOf('?')
        const idPath = queryAt === -1 ? resolved.id : resolved.id.slice(0, queryAt)
        const querySuffix = queryAt === -1 ? '' : resolved.id.slice(queryAt)
        const rewritten = devToWorktree(idPath, importee)
        if (rewritten) { devRewrites++; return rewritten + querySuffix }
      } catch (error) {
        if (String(error?.message ?? error).startsWith('poo265')) throw error
        return null
      }
      return null
    },
  }
}

// Positive assertion (M2): every non-node_modules module in the Vite output
// must come from this worktree — a dev-worktree source leaking into the
// bundle fails the build instead of silently testing stale code.
function worktreeOnlyAssertionVite() {
  return {
    name: 'poo449-worktree-only',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue
        const ids = Object.keys(chunk.modules ?? {})
        if (chunk.facadeModuleId) ids.push(chunk.facadeModuleId)
        for (const raw of ids) {
          const id = raw.split('?')[0]
          if (!id.startsWith('/')) continue // virtual / plugin-generated module
          if (id.includes('/node_modules/')) continue // third-party dep
          // N8: accept either spelling of this worktree (repo or its realpath).
          const insideWorktree = worktreeRoots.some(root => id === root || id.startsWith(root + sep))
          if (!insideWorktree) {
            this.error(`poo449 build leak: module ${id} is not from this worktree (${repo}) — workspace packages must resolve to this worktree's sources`)
          }
        }
      }
    },
  }
}

// esbuild plugin: same resolution as the Vite plugin; the default-resolution
// fallback uses require.resolve (which realpaths symlinks) instead of
// buildApi.resolve (esbuild has no reentrant resolve for onResolve plugins).
function worktreeResolverEsbuild() {
  return {
    name: 'poo449-worktree-resolver',
    setup(buildApi) {
      const resolveBare = (importee, importer) => {
        try { return require.resolve(importee, { paths: [importer ? dirname(importer) : repo] }) } catch { return null }
      }
      buildApi.onResolve({ filter: /.*/ }, args => {
        const importee = args.path
        if (!importee || importee.startsWith('.') || importee.startsWith('/') || importee.startsWith('#')
          || importee.startsWith('node:') || importee.startsWith('bun:')) return null
        const exact = exactAliases[importee]
        if (exact && fsExists(exact)) return { path: exact }
        const probed = probeWorktreeSubpath(importee)
        if (probed) return { path: probed }
        const resolved = resolveBare(importee, args.importer)
        if (resolved) {
          // N3: require.resolve realpaths symlinks, so a resolution through
          // the repo's node_modules symlink can land directly in THIS
          // worktree. realpath first and accept anything inside this worktree
          // instead of misreporting "cannot resolve workspace import".
          let real = resolved
          try { real = realpathSync(resolved) } catch {}
          // Third-party deps (incl. nested) are never rewritten as worktree
          // paths: a package that physically lives under THIS worktree's
          // node_modules (not a symlink into dev) must still go through
          // esbuild's own resolution so the build's `external` list applies
          // (otherwise `koffi` gets bundled and its `.node` requires fail).
          if (real.includes(`${sep}node_modules${sep}`)) return null
          if (worktreeRoots.some(root => real === root || real.startsWith(root + sep))) return { path: real }
          const rewritten = devToWorktree(real, importee)
          if (rewritten) { devRewrites++; return { path: rewritten } }
        }
        // Unresolved bare import of a workspace package: refusing is safer
        // than letting esbuild default-resolve it into the dev worktree.
        for (const pkgName of rootAliasNames) {
          if (importee === pkgName || importee.startsWith(pkgName + '/')) {
            return { external: false, errors: [{ text: `poo449 worktree resolver: cannot resolve workspace import "${importee}" to this worktree's sources (probed exports map, src/ layout and node resolution)` }] }
          }
        }
        return null
      })
    },
  }
}
const poloEsbuildPlugin = worktreeResolverEsbuild()
const poloResolver = worktreeResolverVite()

// Positive assertion for esbuild (M2): no bundled input may come from the dev
// worktree's packages/ or apps/ (third-party deps under node_modules allowed).
function assertEsbuildInputs(metafile, label) {
  const inputs = Object.keys(metafile?.inputs ?? {})
  for (const key of inputs) {
    const abs = resolve(repo, key)
    if (abs.includes(`${sep}node_modules${sep}`)) continue // third-party dep (incl. nested)
    for (const leakRoot of devLeakRoots) {
      if (abs === leakRoot || abs.startsWith(leakRoot + sep)) {
        throw new Error(`[poo449-pane-view] build leak (${label}): input "${key}" resolved into the dev worktree (${abs}). Workspace packages must resolve to this worktree's sources (${repo}).`)
      }
    }
  }
  return inputs.length
}

const alias = {
  '@': rendererDir,
  '@config': join(repo, 'packages/shared/src/config'),
  react: join(repo, 'node_modules/react'),
  'react-dom': join(repo, 'node_modules/react-dom'),
}
const dedupe = ['react', 'react-dom']

// POO449_REACT_DEV=1 builds the host/renderer pages against React's
// DEVELOPMENT build (process.env.NODE_ENV="development"): thrown errors carry
// component names and full messages instead of "Minified React error #N" —
// the diagnostic lane for real-bug hunts (the #185 strip oscillation, diag
// 2026-12-05, was pinned this way). Default OFF: production semantics.
const reactDevDefine = process.env.POO449_REACT_DEV === '1' ? { 'process.env.NODE_ENV': '"development"' } : {}

// 57d94dbe0 (UEV-11 宿主窗口 ⌘F 通路) 让 useAreaFindBar 在 renderer 里直接读
// `process.platform`。宿主/carrier 页运行的窗口主世界没有 `process`（sandbox
// renderer 没有；非 sandbox + contextIsolation 的主世界也没有——本机探针双
// 向实测），宿主页面加载即整页崩溃（ReferenceError: process is not defined，
// 首次 UEV-11 复跑日志为证）。harness 侧对齐仓库既有 build-time define 纪律
// （build:main 的 esbuild --define:process.env.*）：把 build 时平台烘进页面
// bundle——本机 darwin 编译出 darwin 语义，与产品同机运行时意图一致；产品
// 代码不动（生产 renderer bundle 的同一引用是否需要产品侧跟进，见 EVIDENCE）。
const rendererDefine = { ...reactDevDefine, 'process.platform': JSON.stringify(process.platform) }

// 1. Host page: production RightSidebarPane + useBrowserAreaSync +
//    useBrowserPaneEvents + the shared chat-link openers
//    (lib/chat-link-routing) + the POO-368 reference row
//    (production ProjectReferencesRow over the production parseProjectRefs)
//    over the IPC fixture, with production styles.
//    Rebuilt on EVERY run (M1): a stale host page is what later units would
//    test without noticing.
await viteBuild({
  configFile: false,
  root: join(here, 'pages'),
  base: './',
  // See the renderer build below — the host page pulls @extend-ai/react-xlsx
  // in through the chat surface, so the ES worker format applies here too.
  worker: { format: 'es' },
  plugins: [poloResolver, react(), tailwind(), worktreeOnlyAssertionVite()],
  resolve: { alias, dedupe },
  define: rendererDefine,
  build: {
    target: 'esnext',
    outDir: join(build, 'pages', 'host'),
    emptyOutDir: true,
    minify: false,
    rollupOptions: { input: join(here, 'pages', 'host.html'), output: { inlineDynamicImports: true } },
  },
})

// 2. Production renderer pages consumed by BrowserPaneManager / the area
//    manager via join(__dirname,'renderer/…') at runtime. Rebuilt on
//    every run (M1). `browser-area` is the POO-368 U6 popout carrier page —
//    TAB-04 renders the office viewers inside it; the other three inputs
//    keep parity with the proven POO-265 build layout.
await viteBuild({
  configFile: false,
  root: rendererDir,
  base: './',
  // This build keeps poo265's `inlineDynamicImports: true` output shape, which
  // makes Vite treat the worker chunk as code-split — the default iife worker
  // format is then refused by rollup, so pin the ES worker format.
  worker: { format: 'es' },
  plugins: [poloResolver, react(), tailwind(), officeXlsxWorkerPlugin(), worktreeOnlyAssertionVite()],
  resolve: { alias, dedupe },
  define: rendererDefine,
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
        // POO-265 U6: the standalone-window carrier for a popped-out area —
        // the area manager loads join(__dirname,'renderer/browser-area.html').
        'browser-area': join(rendererDir, 'browser-area.html'),
      },
    },
  },
})

// 2b. POO-368 harness layout patch: OfficeXlsxContent fetches its self-
//     contained worker page-relative (`./assets/xlsx-worker.js` — production
//     pages live next to `dist/renderer/assets/`). The harness host page is
//     built into `pages/host/`, so the renderer build's worker asset is
//     mirrored next to it. Without this every xlsx render falls back to the
//     text version at the engine-preparation step.
mkdirSync(join(build, 'pages', 'host', 'assets'), { recursive: true })
copyFileSync(join(build, 'renderer', 'assets', 'xlsx-worker.js'), join(build, 'pages', 'host', 'assets', 'xlsx-worker.js'))

// 3. Fixture preload + production browser-toolbar preload + harness main.
//    Also rebuilt every run; metafile feeds the leak assertion (M2).
const esbuildCommon = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  metafile: true,
  absWorkingDir: repo,
  external: ['electron'],
  nodePaths: [repoNodeModules],
}
// Other observation (r2): build with write:false and only write AFTER the
// leak assertion passed — a failing assertion must not leave a leaking
// artifact (main.cjs) on disk that a later direct run could pick up.
async function esbuildAssertAndWrite(options, label) {
  const outfile = options.outfile
  const result = await esbuild({ ...esbuildCommon, write: false, ...options })
  assertEsbuildInputs(result.metafile, label)
  writeFileSync(outfile, result.outputFiles[0].contents)
  return result
}
const esbuildPreload = await esbuildAssertAndWrite({
  entryPoints: [join(here, 'preload.ts')],
  outfile: join(build, 'preload.cjs'),
}, 'preload.cjs')
const esbuildToolbarPreload = await esbuildAssertAndWrite({
  entryPoints: [join(repo, 'apps/electron/src/preload/browser-toolbar.ts')],
  outfile: join(build, 'browser-toolbar-preload.cjs'),
  plugins: [poloEsbuildPlugin],
}, 'browser-toolbar-preload.cjs')
// U3b follow-up: BPM allocates the agent-tab overlay with `join(__dirname,
// 'browser-overlay-preload.cjs')` (browser-pane-manager.ts:1014/4322) — the
// same convention as the toolbar preload. Without it the overlay load errors
// as a production-surface console error and fails every scenario that embeds
// an assistant tab.
const esbuildOverlayPreload = await esbuildAssertAndWrite({
  entryPoints: [join(repo, 'apps/electron/src/preload/browser-overlay.ts')],
  outfile: join(build, 'browser-overlay-preload.cjs'),
  plugins: [poloEsbuildPlugin],
}, 'browser-overlay-preload.cjs')
const esbuildFileTabPreload = await esbuildAssertAndWrite({
  entryPoints: [join(repo, 'apps/electron/src/preload/browser-file-tab.ts')],
  outfile: join(build, 'browser-file-tab-preload.cjs'),
  plugins: [poloEsbuildPlugin],
}, 'browser-file-tab-preload.cjs')
const esbuildMain = await esbuildAssertAndWrite({
  entryPoints: [join(here, 'main.ts')],
  external: ['electron', 'koffi'],
  outfile: join(build, 'main.cjs'),
  plugins: [poloEsbuildPlugin],
}, 'main.cjs')
// POO-318 WT-01: the document-text worker chunk, built exactly like
// apps/electron's `build:main` SECOND esbuild command (same entry, same
// options). It must sit NEXT to main.cjs: the production
// `documentTextWorkerFactory.resolveScript()` — bundled INTO main.cjs by the
// step above — resolves `join(__dirname, 'document-text-worker.cjs')`, and
// __dirname inside the bundled main is this build dir. Without the chunk the
// fixture-file extractDocumentText answers 'failed' (production has
// deliberately NO in-process fallback — that refusal IS the point of
// POO-318) and WT-01 could never exercise a real conversion on this machine.
await esbuildAssertAndWrite({
  entryPoints: [join(repo, 'packages/server-core/src/handlers/rpc/document-text-worker.ts')],
  outfile: join(build, 'document-text-worker.cjs'),
  target: 'node20',
}, 'document-text-worker.cjs')
// Input-graph manifest (paths relative to the repo root): makes the leak
// assertion auditable — every workspace input here must be a worktree path.
writeFileSync(join(build, 'main-inputs.json'), JSON.stringify({ fingerprint, inputs: Object.keys(esbuildMain.metafile.inputs).sort() }, null, 2))

// 3b. Canvas bundle: NOT used by this harness (no canvas-app scenarios in
//     POO-449) — the poo368 fixture-bundle copy step was dropped on purpose.

// 4. Probe fixtures (committed under e2e/poo449-pane-view/fixtures/):
//    copied into the build dir; main.ts lays them into the isolated workspace
//    at runtime (the real client only ever reads files under the REAL home).
const fixturesFrom = join(here, 'fixtures')
for (const name of readdirSync(fixturesFrom)) {
  const src = join(fixturesFrom, name)
  const dest = join(build, 'fixtures', name)
  if (statSync(src).isDirectory()) {
    mkdirSync(dest, { recursive: true })
    cpSync(src, dest, { recursive: true })
  } else {
    copyFileSync(src, dest)
  }
}

// 5. Fresh fingerprint for runtime.json (m6) — written last, after every
//    artifact above was rebuilt from source.
writeFileSync(FINGERPRINT_FILE, fingerprint + '\n')
console.log(`[poo449-pane-view] build complete → ${build} (fingerprint ${fingerprint}; dev→worktree rewrites: ${devRewrites})`)

function fsExists(p) {
  try {
    accessSync(p)
    return true
  } catch {
    return false
  }
}
function isFile(p) {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}
