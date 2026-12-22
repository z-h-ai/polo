/**
 * Builds the POO-450 universal-editor E2E harness (cloned from
 * e2e/poo449-pane-view/build.mjs, structure mirrors
 * e2e/poo368-sidebar-ux/build.mjs): the host page (production TabShell +
 * AppShell + the file-preview/file-editor surfaces over the fixture IPC), the
 * production renderer pages the area manager loads at runtime (browser-area is
 * the popout carrier's page), the fixture preload, the production
 * browser-toolbar / browser-overlay / browser-file-tab preloads, the
 * document-text worker chunk, and the harness main-process orchestrator.
 * Artifacts live under $POO450_BUILD_DIR (default:
 * /tmp/poo450-universal-editor-<repo hash>) — never in the worktree.
 *
 * Build freshness (poo449 M1 discipline): every run rebuilds the host page and
 * the production renderer pages unconditionally — no "output exists → skip"
 * short-circuit. The source fingerprint (HEAD + dirty list) is informational
 * only and is written for main.ts to record into runtime.json.
 *
 * Worktree resolution (poo449 M2 discipline): the repo's node_modules is a
 * symlink into the dev worktree, so EVERY workspace package would silently
 * resolve there. The resolver maps any resolution landing under the dev
 * worktree's packages/ or apps/ back to the same path in THIS worktree. Leak
 * checks are positive assertions (esbuild metafile + Vite generateBundle).
 *
 * POO-450 U14 fixture note: the small text fixtures this harness authored live
 * in fixtures/ (committed). The BINARY document fixtures (pptx/pdf/doc/xls)
 * are REUSED from e2e/poo449-pane-view/fixtures/ by reference — they are
 * copied in below, never duplicated in git.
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
// realpath of this worktree. Symlinked resolutions may compare against either
// spelling; assertions must accept both instead of false-reporting.
const repoReal = (() => { try { return realpathSync(repo) } catch { return repo } })()
const worktreeRoots = repoReal === repo ? [repo] : [repo, repoReal]
// A relative POO450_BUILD_DIR would resolve against the caller's cwd and write
// build artifacts into the worktree. Resolve first, then refuse any build dir
// inside the repo worktree — nothing below this guard creates or removes files.
const build = resolve(process.env.POO450_BUILD_DIR || `/tmp/poo450-universal-editor-${createHash('sha256').update(repo).digest('hex').slice(0, 8)}`)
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
  throw new Error(`poo450 build: refusing POO450_BUILD_DIR inside the repo worktree: ${build} (resolves to ${buildRealPath}). Build artifacts must stay out of the worktree.`)
}

// ── Source fingerprint (informational): HEAD + the working-tree change list.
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
// worktree; third-party deps under <dev>/node_modules are left alone.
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
// The renderer build MUST carry the production office-xlsx worker plugin
// (poo368 D8 discipline — react-xlsx's worker rewrite + self-contained
// assets/xlsx-worker.js emission). Without it every xlsx render fails at
// Worker construction.
const { officeXlsxWorkerPlugin } = await import(join(repo, 'apps/electron/vite.office-xlsx-plugin.ts'))

const rendererDir = join(repo, 'apps/electron/src/renderer')

// ── Workspace packages: every package in the root workspaces globs. Package
// names and exports maps come from THIS worktree's package directories.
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

// Exact aliases from each workspace package's exports map.
const exactAliases = {}
for (const { name, dir, pj } of packages) {
  for (const [key, target] of Object.entries(pj.exports ?? {})) {
    if (typeof target !== 'string' || !target.startsWith('./src/')) continue
    const sub = key === '.' ? '' : key.replace(/^\./, '')
    exactAliases[name + sub] = join(dir, target.replace(/^\./, ''))
  }
}
// Prefix probing for anything without an exact exports entry.
const rootAliases = {}
for (const { name, dir } of packages) rootAliases[name] = fsExists(join(dir, 'src')) ? join(dir, 'src') : dir
const rootAliasNames = Object.keys(rootAliases).sort((a, b) => b.length - a.length)

/** Probe a workspace-package subpath against this worktree's sources. */
function probeWorktreeSubpath(importee) {
  // Candidates must be FILES (poo449 U5 — `src/<sub>` alone matched the
  // DIRECTORY before the index probe could run).
  for (const pkgName of rootAliasNames) {
    if (importee === pkgName) break // bare root import: not probeable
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

/** Rewrite a dev-worktree resolution back into this worktree. */
function devToWorktree(resolvedAbs, importee) {
  if (resolvedAbs.includes(`${sep}node_modules${sep}`)) return null // third-party dep (incl. nested)
  for (const leakRoot of devLeakRoots) {
    if (resolvedAbs === leakRoot || resolvedAbs.startsWith(leakRoot + sep)) {
      const worktreePath = join(repo, relative(devRoot, resolvedAbs))
      if (fsExists(worktreePath)) return worktreePath
      throw new Error(`poo450 worktree resolver: ${importee} resolves into the dev worktree (${resolvedAbs}) but ${worktreePath} does not exist in this worktree`)
    }
  }
  return null
}

let devRewrites = 0

function worktreeResolverVite() {
  return {
    name: 'poo450-worktree-resolver',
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
        const queryAt = resolved.id.indexOf('?')
        const idPath = queryAt === -1 ? resolved.id : resolved.id.slice(0, queryAt)
        const querySuffix = queryAt === -1 ? '' : resolved.id.slice(queryAt)
        const rewritten = devToWorktree(idPath, importee)
        if (rewritten) { devRewrites++; return rewritten + querySuffix }
      } catch (error) {
        if (String(error?.message ?? error).startsWith('poo450')) throw error
        return null
      }
      return null
    },
  }
}

// Positive assertion: every non-node_modules module in the Vite output must
// come from this worktree — a dev-worktree source leaking into the bundle
// fails the build instead of silently testing stale code.
function worktreeOnlyAssertionVite() {
  return {
    name: 'poo450-worktree-only',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue
        const ids = Object.keys(chunk.modules ?? {})
        if (chunk.facadeModuleId) ids.push(chunk.facadeModuleId)
        for (const raw of ids) {
          const id = raw.split('?')[0]
          if (!id.startsWith('/')) continue
          if (id.includes('/node_modules/')) continue
          const insideWorktree = worktreeRoots.some(root => id === root || id.startsWith(root + sep))
          if (!insideWorktree) {
            this.error(`poo450 build leak: module ${id} is not from this worktree (${repo}) — workspace packages must resolve to this worktree's sources`)
          }
        }
      }
    },
  }
}

function worktreeResolverEsbuild() {
  return {
    name: 'poo450-worktree-resolver',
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
          let real = resolved
          try { real = realpathSync(resolved) } catch {}
          if (real.includes(`${sep}node_modules${sep}`)) return null
          if (worktreeRoots.some(root => real === root || real.startsWith(root + sep))) return { path: real }
          const rewritten = devToWorktree(real, importee)
          if (rewritten) { devRewrites++; return { path: rewritten } }
        }
        for (const pkgName of rootAliasNames) {
          if (importee === pkgName || importee.startsWith(pkgName + '/')) {
            return { external: false, errors: [{ text: `poo450 worktree resolver: cannot resolve workspace import "${importee}" to this worktree's sources (probed exports map, src/ layout and node resolution)` }] }
          }
        }
        return null
      })
    },
  }
}
const poloEsbuildPlugin = worktreeResolverEsbuild()
const poloResolver = worktreeResolverVite()

// Positive assertion for esbuild: no bundled input may come from the dev
// worktree's packages/ or apps/.
function assertEsbuildInputs(metafile, label) {
  const inputs = Object.keys(metafile?.inputs ?? {})
  for (const key of inputs) {
    const abs = resolve(repo, key)
    if (abs.includes(`${sep}node_modules${sep}`)) continue
    for (const leakRoot of devLeakRoots) {
      if (abs === leakRoot || abs.startsWith(leakRoot + sep)) {
        throw new Error(`[poo450-universal-editor] build leak (${label}): input "${key}" resolved into the dev worktree (${abs}). Workspace packages must resolve to this worktree's sources (${repo}).`)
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

// POO450_REACT_DEV=1 builds against React's DEVELOPMENT build (diagnostics
// lane; poo449 parity). Default OFF: production semantics.
const reactDevDefine = process.env.POO450_REACT_DEV === '1' ? { 'process.env.NODE_ENV': '"development"' } : {}

// 57d94dbe0（POO-449 UEV-11）让 useAreaFindBar 在 renderer 里直接读
// `process.platform`——本 harness 的宿主页面也挂 RightSidebarPane，主世界无
// `process`（sandbox 窗口；非 sandbox + contextIsolation 主世界同样没有，
// 本机探针双向实测），页面加载即整页崩溃。对齐仓库 build-time define 纪律
// （build:main 的 esbuild --define:process.env.*）：build 时平台烘进 bundle，
// 产品代码不动（生产 renderer bundle 的同一引用是否需要产品侧跟进，见
// poo449 EVIDENCE 的记录）。
const rendererDefine = { ...reactDevDefine, 'process.platform': JSON.stringify(process.platform) }

// 1. Host page: production TabShell + AppShell + the file preview/editor
//    surfaces over the IPC fixture, with production styles. Rebuilt on EVERY
//    run — a stale host page is what later scenarios would test unnoticed.
await viteBuild({
  configFile: false,
  root: join(here, 'pages'),
  base: './',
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

// 2. Production renderer pages consumed by the area manager at runtime.
//    `browser-area` is the popout carrier page (POO-450 UEE-35 drives the
//    editor inside it); the other three inputs keep parity with the proven
//    poo265/poo449 build layout.
await viteBuild({
  configFile: false,
  root: rendererDir,
  base: './',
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
        'browser-area': join(rendererDir, 'browser-area.html'),
      },
    },
  },
})

// 2b. OfficeXlsxContent fetches its worker page-relative; the host page lives
//     in pages/host/ — mirror the worker asset next to it (poo368 discipline).
mkdirSync(join(build, 'pages', 'host', 'assets'), { recursive: true })
copyFileSync(join(build, 'renderer', 'assets', 'xlsx-worker.js'), join(build, 'pages', 'host', 'assets', 'xlsx-worker.js'))

// 3. Fixture preload + production browser preloads + harness main. Built with
//    write:false and only written AFTER the leak assertion passed.
const esbuildCommon = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  metafile: true,
  absWorkingDir: repo,
  external: ['electron'],
  nodePaths: [repoNodeModules],
}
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
// The document-text worker chunk, built exactly like apps/electron's
// `build:main` SECOND esbuild command (poo318 WT-01 discipline): production
// extractDocumentText resolves join(__dirname,'document-text-worker.cjs').
await esbuildAssertAndWrite({
  entryPoints: [join(repo, 'packages/server-core/src/handlers/rpc/document-text-worker.ts')],
  outfile: join(build, 'document-text-worker.cjs'),
  target: 'node20',
}, 'document-text-worker.cjs')
// Input-graph manifest: makes the leak assertion auditable.
writeFileSync(join(build, 'main-inputs.json'), JSON.stringify({ fingerprint, inputs: Object.keys(esbuildMain.metafile.inputs).sort() }, null, 2))

// 4. Fixtures. (a) This harness's own committed fixtures (small synthetic
//    text files); (b) the BINARY document fixtures reused from
//    poo449-pane-view/fixtures by reference — copied, never duplicated.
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
const reusedFrom = join(here, '..', 'poo449-pane-view', 'fixtures')
const reusedNames = [
  'deck-budget-12.pptx',
  'guide-60p.pdf',
  'guide-toc.pdf',
  'legacy-report.doc',
  'legacy-sheet.xls',
  'web-fixture.html',
]
const missingReused = []
for (const name of reusedNames) {
  const src = join(reusedFrom, name)
  if (!fsExists(src)) { missingReused.push(name); continue }
  copyFileSync(src, join(build, 'fixtures', name))
}
if (missingReused.length > 0) {
  console.warn(`[poo450-universal-editor] reused fixtures missing on this machine (recorded, not fatal): ${missingReused.join(', ')}`)
}

// 5. Fresh fingerprint for runtime.json — written last, after every artifact
//    above was rebuilt from source.
writeFileSync(FINGERPRINT_FILE, fingerprint + '\n')
console.log(`[poo450-universal-editor] build complete → ${build} (fingerprint ${fingerprint}; dev→worktree rewrites: ${devRewrites}; reused fixtures missing: ${missingReused.length})`)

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
