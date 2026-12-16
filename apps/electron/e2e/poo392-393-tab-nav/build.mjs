/**
 * Builds the POO-392/393 tab-nav E2E harness (structure mirrors
 * e2e/poo368-sidebar-ux/build.mjs, same worktree-resolver + leak-assertion
 * discipline; the build is SMALLER because this harness does not mount the
 * BrowserPaneManager/BrowserAreaManager world — no production renderer pages,
 * no toolbar/overlay/file-tab preloads, no document-text worker):
 *
 * - the host page (production TabShell + AppShell + ClientPage surfaces over
 *   the fixture IPC), built with Vite into <build>/pages/host/;
 * - the fixture preload (contextBridge electronAPI union);
 * - the harness main-process orchestrator.
 *
 * Artifacts live under $POO392_BUILD_DIR (default:
 * /tmp/poo392-393-tab-nav-<repo hash>) — never in the worktree.
 *
 * Build freshness: every run rebuilds every artifact unconditionally — no
 * "output exists → skip" short-circuit. The source fingerprint (HEAD + dirty
 * list) is informational only and is written last.
 *
 * Worktree resolution: identical to poo368 (the repo's node_modules is a
 * symlink into the dev worktree; any resolution landing under the dev
 * worktree's packages/ or apps/ is rewritten back to THIS worktree, and both
 * the Vite and esbuild builds positively assert no dev-worktree leak).
 */
import { createRequire } from 'node:module'
import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join, dirname, basename, resolve, relative, sep } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync, accessSync, symlinkSync, rmSync, readdirSync, statSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const repoReal = (() => { try { return realpathSync(repo) } catch { return repo } })()
const worktreeRoots = repoReal === repo ? [repo] : [repo, repoReal]
const build = resolve(process.env.POO392_BUILD_DIR || `/tmp/poo392-393-tab-nav-${createHash('sha256').update(repo).digest('hex').slice(0, 8)}`)
const buildRealPath = (() => {
  const parts = build.split(sep)
  for (let i = parts.length; i >= 1; i--) {
    const head = parts.slice(0, i).join(sep) || sep
    try { return join(realpathSync(head), ...parts.slice(i)) } catch { /* keep walking up */ }
  }
  return build
})()
if (worktreeRoots.some(root => build === root || build.startsWith(root + sep))
  || worktreeRoots.some(root => buildRealPath === root || buildRealPath.startsWith(root + sep))) {
  throw new Error(`poo392 build: refusing POO392_BUILD_DIR inside the repo worktree: ${build} (resolves to ${buildRealPath}). Build artifacts must stay out of the worktree.`)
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
rmSync(FINGERPRINT_FILE, { force: true })
const fingerprint = sourceFingerprint()

// ── The dev worktree this repo's node_modules symlink points at. ──────────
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

const { build: viteBuild } = await import(join(repo, 'node_modules/vite/dist/node/index.js'))
const react = (await import(join(repo, 'node_modules/@vitejs/plugin-react/dist/index.js'))).default
const tailwind = (await import(join(repo, 'node_modules/@tailwindcss/vite/dist/index.mjs'))).default
const { build: esbuild } = require('esbuild')
// The host page pulls the whole chat surface (AppShell → ChatPage →
// OfficeXlsxContent), whose `new URL("./xlsx-worker.js", import.meta.url)`
// needs the same production rewrite the app build applies.
const { officeXlsxWorkerPlugin } = await import(join(repo, 'apps/electron/vite.office-xlsx-plugin.ts'))

const rendererDir = join(repo, 'apps/electron/src/renderer')

// ── Workspace packages: every package in the root workspaces globs. ───────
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

const exactAliases = {}
for (const { name, dir, pj } of packages) {
  for (const [key, target] of Object.entries(pj.exports ?? {})) {
    if (typeof target !== 'string' || !target.startsWith('./src/')) continue
    const sub = key === '.' ? '' : key.replace(/^\./, '')
    exactAliases[name + sub] = join(dir, target.replace(/^\./, ''))
  }
}
const rootAliases = {}
for (const { name, dir } of packages) rootAliases[name] = fsExists(join(dir, 'src')) ? join(dir, 'src') : dir
const rootAliasNames = Object.keys(rootAliases).sort((a, b) => b.length - a.length)

/** Probe a workspace-package subpath against this worktree's sources. */
function probeWorktreeSubpath(importee) {
  for (const pkgName of rootAliasNames) {
    if (importee === pkgName) break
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
    break
  }
  return null
}

function devToWorktree(resolvedAbs, importee) {
  if (resolvedAbs.includes(`${sep}node_modules${sep}`)) return null
  for (const leakRoot of devLeakRoots) {
    if (resolvedAbs === leakRoot || resolvedAbs.startsWith(leakRoot + sep)) {
      const worktreePath = join(repo, relative(devRoot, resolvedAbs))
      if (fsExists(worktreePath)) return worktreePath
      throw new Error(`poo392 worktree resolver: ${importee} resolves into the dev worktree (${resolvedAbs}) but ${worktreePath} does not exist in this worktree`)
    }
  }
  return null
}

let devRewrites = 0

function worktreeResolverVite() {
  return {
    name: 'poo392-worktree-resolver',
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
        if (String(error?.message ?? error).startsWith('poo392')) throw error
        return null
      }
      return null
    },
  }
}

function worktreeOnlyAssertionVite() {
  return {
    name: 'poo392-worktree-only',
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
            this.error(`poo392 build leak: module ${id} is not from this worktree (${repo}) — workspace packages must resolve to this worktree's sources`)
          }
        }
      }
    },
  }
}

function worktreeResolverEsbuild() {
  return {
    name: 'poo392-worktree-resolver',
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
            return { external: false, errors: [{ text: `poo392 worktree resolver: cannot resolve workspace import "${importee}" to this worktree's sources (probed exports map, src/ layout and node resolution)` }] }
          }
        }
        return null
      })
    },
  }
}
const poloEsbuildPlugin = worktreeResolverEsbuild()
const poloResolver = worktreeResolverVite()

function assertEsbuildInputs(metafile, label) {
  const inputs = Object.keys(metafile?.inputs ?? {})
  for (const key of inputs) {
    const abs = resolve(repo, key)
    if (abs.includes(`${sep}node_modules${sep}`)) continue
    for (const leakRoot of devLeakRoots) {
      if (abs === leakRoot || abs.startsWith(leakRoot + sep)) {
        throw new Error(`[poo392-393-tab-nav] build leak (${label}): input "${key}" resolved into the dev worktree (${abs}). Workspace packages must resolve to this worktree's sources (${repo}).`)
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

const reactDevDefine = process.env.POO392_REACT_DEV === '1' ? { 'process.env.NODE_ENV': '"development"' } : {}

// 1. Host page: production TabShell + AppShell + ClientPage home surfaces over
//    the fixture IPC, with production styles. Rebuilt on EVERY run.
await viteBuild({
  configFile: false,
  root: join(here, 'pages'),
  base: './',
  worker: { format: 'es' },
  plugins: [poloResolver, react(), tailwind(), worktreeOnlyAssertionVite()],
  resolve: { alias, dedupe },
  define: reactDevDefine,
  build: {
    target: 'esnext',
    outDir: join(build, 'pages', 'host'),
    emptyOutDir: true,
    minify: false,
    rollupOptions: { input: join(here, 'pages', 'host.html'), output: { inlineDynamicImports: true } },
  },
})

// 2. Fixture preload + harness main. Also rebuilt every run; metafile feeds
//    the leak assertion. Built with write:false and only written AFTER the
//    leak assertion passed.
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
const esbuildMain = await esbuildAssertAndWrite({
  entryPoints: [join(here, 'main.ts')],
  external: ['electron', 'koffi'],
  outfile: join(build, 'main.cjs'),
  plugins: [poloEsbuildPlugin],
}, 'main.cjs')
writeFileSync(join(build, 'main-inputs.json'), JSON.stringify({ fingerprint, inputs: Object.keys(esbuildMain.metafile.inputs).sort() }, null, 2))

// 3. Fresh fingerprint for runtime.json — written last, after every artifact
//    above was rebuilt from source.
writeFileSync(FINGERPRINT_FILE, fingerprint + '\n')
console.log(`[poo392-393-tab-nav] build complete → ${build} (fingerprint ${fingerprint}; dev→worktree rewrites: ${devRewrites})`)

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
