#!/usr/bin/env bun
/**
 * POO-304 (D8) — apply the vendored dependency patches to
 * `node_modules` after install (root `postinstall`).
 *
 * The three Office preview libraries are version-pinned
 * (`docx-preview@0.4.0`, `@aiden0z/pptx-renderer@1.2.4`,
 * `@extend-ai/react-xlsx@0.16.0`) and two of them need the ZCode (MIT)
 * patches carried verbatim under `patches/`:
 *
 * - `@aiden0z/pptx-renderer` — escapes the ECharts tooltip formatter fields
 *   (a hostile bubble-chart series name executed script on hover);
 * - `@extend-ai/react-xlsx` — routes external hyperlinks through the host's
 *   `onOpenLink` callback instead of a raw `window.open`.
 *
 * POO-399 adds a third, behavior patch for the pinned agent runtime
 * `@mariozechner/pi-coding-agent@0.73.1` (its exports hide the internal
 * modules, so the fix rides this same mechanism instead of a wrapper):
 *
 * - `dist/utils/photon.js` — prepend "the directory of this module itself"
 *   (`import.meta.url`) to the wasm fallback list, because the packaged
 *   bundle freezes the library's `__dirname` to the build machine;
 * - `dist/utils/image-resize.js` — when the library cannot load, ship the
 *   original image bytes while they fit the inline byte budget, and export
 *   an `isImageProcessorAvailable()` probe;
 * - `dist/core/tools/read.js` — report "the image processing component is
 *   unavailable in this installation" only when the probe says so, keeping
 *   the original message for genuinely unresizable images.
 *
 * One patch file, one atomic `git apply`; the marker lives in
 * `image-resize.js`, which both other files depend on (the probe export and
 * the honest-message import).
 *
 * POO-581 adds a fourth, behavior patch for the pinned DMG packer
 * `dmg-builder@26.4.0` (macOS 26.2+ Finder no longer renders the pBBk
 * background-bookmark record in `.DS_Store`, leaving the window blank; the
 * background shows via `icvp` alone — dmgbuild #273 / electron-builder #9072):
 *
 * - `vendor/dmgbuild/core.py` — guard the `d["."]["pBBk"] = background_bmk`
 *   write behind `if False and background_bmk:` so the record is never
 *   written, restoring the background and on-image guidance text on macOS 26
 *   while keeping 15.x behavior. The marker lives in the same file (the
 *   `POO-581_PBBK_DISABLED` comment the patch introduces).
 *
 * Why this shape (Plan D8 / Alternatives rejected): the repo has no
 * `patchedDependencies` precedent and the CI-pinned bun 1.3.10 does not
 * guarantee `bun patch`; `git apply` is tool-agnostic. Idempotent by
 * MARKER-FIRST: each target names a string only the patch introduces, the
 * patch is skipped when the marker is already present, and the marker is
 * verified AGAIN after applying — any miss exits non-zero so `bun install`
 * fails loudly instead of silently shipping unpatched renderers.
 *
 * Windows release blocker (Publish run 48466418686): a Windows runner
 * checks `patches/*.patch` out with CRLF while the `node_modules` dists
 * from the registry tarballs are LF, so handing git the on-disk patch
 * verbatim fails every hunk ("patch does not apply"; `.gitattributes`
 * now pins `patches/*.patch -text` for future checkouts). The applier
 * therefore stages an LF-normalized copy of each patch in a unique OS
 * temp dir, forces forward slashes in `git apply --directory` (Windows
 * backslash paths are undefined behavior there), and retries a failed
 * apply once with `--ignore-whitespace` — covering mixed EOL on the
 * target files — before declaring the context truly drifted.
 *
 * Two more leak-guards live elsewhere: the marker unit test
 * (`scripts/__tests__/apply-dependency-patches.test.ts`) goes red when
 * `node_modules` lacks the markers, and
 * `scripts/assert-production-electron-output.ts` asserts the markers in the
 * BUILT renderer chunks before a release ships.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export interface PatchTarget {
  /** Patch file (unified diff, a/ b/ prefixes), relative to the repo root. */
  patchFile: string
  /** npm package the patch modifies. */
  packageName: string
  /** File inside the package that carries the marker. */
  markerFile: string
  /** A string only the patched file contains; present ⇔ applied. */
  marker: string
}

export const PATCH_TARGETS: readonly PatchTarget[] = [
  {
    patchFile: 'patches/@aiden0z__pptx-renderer@1.2.4.patch',
    packageName: '@aiden0z/pptx-renderer',
    markerFile: 'dist/aiden0z-pptx-renderer.browser.es.js',
    marker: 'text(k.seriesName)',
  },
  {
    patchFile: 'patches/@extend-ai__react-xlsx@0.16.0.patch',
    packageName: '@extend-ai/react-xlsx',
    markerFile: 'dist/index.js',
    marker: 'onOpenLink',
  },
  // POO-399: agent runtime image-library fix (wasm fallback + honest
  // unavailable message). Marker lives in image-resize.js — the export both
  // patched consumers depend on.
  {
    patchFile: 'patches/@mariozechner__pi-coding-agent@0.73.1.patch',
    packageName: '@mariozechner/pi-coding-agent',
    markerFile: 'dist/utils/image-resize.js',
    marker: 'isImageProcessorAvailable',
  },
  // POO-581: DMG packer stops writing the pBBk background-bookmark record
  // (macOS 26.2+ Finder regression — blank window). Marker is the disabling
  // comment the patch introduces in the vendored Python source.
  {
    patchFile: 'patches/dmg-builder@26.4.0.patch',
    packageName: 'dmg-builder',
    markerFile: 'vendor/dmgbuild/core.py',
    marker: 'POO-581_PBBK_DISABLED',
  },
]

/** True when `filePath` exists and contains `marker`. */
export function fileHasMarker(filePath: string, marker: string): boolean {
  if (!existsSync(filePath)) return false
  return readFileSync(filePath, 'utf8').includes(marker)
}

/**
 * Locate an installed package directory under `rootDir` (bun hoists
 * workspace deps to the root `node_modules`). Resolution goes through
 * `require.resolve` on the package entry, then walks up to the directory
 * whose package.json declares the name — robust against exports-map indirection.
 */
export function findPackageDir(rootDir: string, packageName: string): string | null {
  const resolvedRoot = resolve(rootDir)
  const require = createRequire(join(resolvedRoot, 'package.json'))
  let entry: string
  try {
    entry = require.resolve(packageName)
  } catch {
    // Fall back to the conventional hoisted layout for packages whose
    // exports map does not resolve from this root.
    const conventional = join(resolvedRoot, 'node_modules', ...packageName.split('/'))
    return existsSync(join(conventional, 'package.json')) ? conventional : null
  }
  let dir = dirname(entry)
  for (let i = 0; i < 10; i++) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        if (JSON.parse(readFileSync(manifest, 'utf8')).name === packageName) return dir
      } catch {
        // A malformed intermediate manifest keeps the walk going.
      }
    }
    const parent = dirname(dir)
    if (parent === dir || !dir.startsWith(resolvedRoot)) return null
    dir = parent
  }
  return null
}

/**
 * The exact `git apply` invocation for one target (exported for tests).
 * `patchFile` is the staged, LF-normalized patch copy (see
 * `stageNormalizedPatch`) — never the raw on-disk file, whose EOL depends
 * on the checking-out platform. The `--directory` value is forced to
 * forward slashes: on Windows `path.relative` yields backslashes and git
 * treats backslash directory values unpredictably (POO-304 root cause 2).
 */
export function planPatchCommand(
  rootDir: string,
  target: PatchTarget,
  packageDir: string,
  patchFile: string,
): {
  cmd: string
  args: string[]
} {
  return {
    cmd: 'git',
    args: [
      'apply',
      `--directory=${relative(resolve(rootDir), resolve(packageDir)).split(sep).join('/')}`,
      patchFile,
    ],
  }
}

/**
 * Stage an LF-normalized copy of the patch in a unique OS temp directory
 * and return that directory plus the staged patch path. Windows runners
 * materialize the checked-in (LF) patches with CRLF, and `git apply` then
 * fails every hunk against the LF sources inside the registry tarballs —
 * normalizing before git sees the bytes removes that dependency. Reading
 * and writing as `latin1` keeps the staging byte-exact apart from the
 * CRLF → LF rewrite. The caller removes the directory when done.
 */
function stageNormalizedPatch(sourcePatchPath: string): { dir: string; patchPath: string } {
  const text = readFileSync(sourcePatchPath, 'latin1')
  const dir = mkdtempSync(join(tmpdir(), 'poo304-patch-'))
  const patchPath = join(dir, basename(sourcePatchPath))
  writeFileSync(patchPath, text.replace(/\r\n/g, '\n'), 'latin1')
  return { dir, patchPath }
}

export interface PatchOutcome {
  packageName: string
  status: 'already-applied' | 'applied' | 'failed'
  detail?: string
}

/** Marker file of one target, resolved against the package dir. */
function markerPath(rootDir: string, target: PatchTarget, packageDir: string): string {
  void rootDir
  return join(packageDir, target.markerFile)
}

/**
 * Apply every target marker-first. `runCommand` is injectable so tests can
 * observe the planned invocation without touching `node_modules`.
 */
export function applyDependencyPatches(
  rootDir: string,
  runCommand: (cmd: string, args: string[], cwd: string) => void = (cmd, args, cwd) =>
    execFileSync(cmd, args, { cwd, stdio: 'pipe' }),
  targets: readonly PatchTarget[] = PATCH_TARGETS,
): PatchOutcome[] {
  const outcomes: PatchOutcome[] = []
  for (const target of targets) {
    const packageDir = findPackageDir(rootDir, target.packageName)
    if (!packageDir) {
      outcomes.push({
        packageName: target.packageName,
        status: 'failed',
        detail: `package not installed (expected under ${join(rootDir, 'node_modules')})`,
      })
      continue
    }
    const targetFile = markerPath(rootDir, target, packageDir)
    if (!existsSync(targetFile)) {
      outcomes.push({
        packageName: target.packageName,
        status: 'failed',
        detail: `patch target missing: ${join(target.packageName, target.markerFile)} — the pinned version changed?`,
      })
      continue
    }
    if (fileHasMarker(targetFile, target.marker)) {
      outcomes.push({ packageName: target.packageName, status: 'already-applied' })
      continue
    }
    let stagedDir: string | null = null
    try {
      const staged = stageNormalizedPatch(join(resolve(rootDir), target.patchFile))
      stagedDir = staged.dir
      const { cmd, args } = planPatchCommand(rootDir, target, packageDir, staged.patchPath)
      try {
        runCommand(cmd, args, resolve(rootDir))
      } catch (firstError) {
        // POO-304: a strict failure can be mere line-ending drift (CRLF
        // target files from a Windows checkout against the LF staged
        // patch), so retry once with `--ignore-whitespace` before calling
        // it a real context drift. `git apply` is atomic — nothing was
        // written by the failed attempt. When the retry fails too, surface
        // the ORIGINAL error as the primary signal, annotated with the
        // retry outcome.
        try {
          runCommand(cmd, args.toSpliced(1, 0, '--ignore-whitespace'), resolve(rootDir))
        } catch (retryError) {
          throw new Error(
            `${firstError instanceof Error ? firstError.message : String(firstError)}`
              + ` (--ignore-whitespace retry failed too: ${retryError instanceof Error ? retryError.message : String(retryError)})`,
          )
        }
      }
    } catch (error) {
      outcomes.push({
        packageName: target.packageName,
        status: 'failed',
        detail: `git apply failed: ${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    } finally {
      if (stagedDir !== null) rmSync(stagedDir, { recursive: true, force: true })
    }
    if (!fileHasMarker(targetFile, target.marker)) {
      outcomes.push({
        packageName: target.packageName,
        status: 'failed',
        detail: `marker "${target.marker}" still missing after applying ${target.patchFile}`,
      })
      continue
    }
    outcomes.push({ packageName: target.packageName, status: 'applied' })
  }
  return outcomes
}

/**
 * `--check` mode: verify every target's marker WITHOUT modifying anything
 * (exit 1 when a marker is missing). U4 review (P0): wired into
 * `electron:build` BEFORE and AFTER the renderer build — a pristine
 * `node_modules` (skipped postinstall, a bun upgrade re-copying dists) fails
 * the build instead of shipping, and the tail re-check catches a pristine
 * copy that appeared mid-build. The built-chunk structural assertion
 * (scripts/assert-production-electron-output.ts) remains the last gate for
 * whatever actually got bundled.
 */
export function checkPatchMarkers(
  rootDir: string,
  log: (line: string) => void = (line) => console.log(line),
  logError: (line: string) => void = (line) => console.error(line),
  targets: readonly PatchTarget[] = PATCH_TARGETS,
): number {
  let missing = 0
  for (const target of targets) {
    const packageDir = findPackageDir(rootDir, target.packageName)
    const patched = packageDir !== null && fileHasMarker(join(packageDir, target.markerFile), target.marker)
    if (patched) {
      log(`[apply-dependency-patches] ${target.packageName}: marker present`)
    } else {
      missing += 1
      logError(
        `[apply-dependency-patches] ${target.packageName}: MARKER MISSING — ${join(target.packageName, target.markerFile)} lacks "${target.marker}" (${target.patchFile}); run the postinstall applier before building.`,
      )
    }
  }
  return missing > 0 ? 1 : 0
}

function main(): number {
  // Repo root = the directory containing this script's parent (`scripts/`).
  const rootDir = resolve(import.meta.dir, '..')
  if (!isAbsolute(rootDir)) return 1
  if (process.argv.includes('--check')) {
    return checkPatchMarkers(rootDir)
  }
  const outcomes = applyDependencyPatches(rootDir)
  let failed = 0
  for (const outcome of outcomes) {
    if (outcome.status === 'failed') {
      failed++
      console.error(`[apply-dependency-patches] ${outcome.packageName}: FAILED — ${outcome.detail}`)
    } else {
      console.log(`[apply-dependency-patches] ${outcome.packageName}: ${outcome.status}`)
    }
  }
  return failed > 0 ? 1 : 0
}

if (import.meta.main) {
  process.exitCode = main()
}
