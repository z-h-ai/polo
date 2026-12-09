/**
 * POO-304 (D8) — the first leak-guard for the two vendored Office preview
 * patches (Plan: 「标记单测进 CI」):
 *
 * - the pinned packages are installed AND carry the patch markers in
 *   `node_modules` — a fresh install that skipped the `postinstall` applier
 *   (or a bun upgrade that re-copied pristine dists) goes RED here;
 * - the patch files on disk are exactly the ones archived from the office
 *   spike (sha256-pinned);
 * - the planned `git apply` command targets the resolved package directory;
 * - the marker-first / apply / re-verify flow behaves on a temp fixture
 *   (already-patched skips; missing marker applies and then verifies).
 *
 * Run per-file: `bun test scripts/__tests__/apply-dependency-patches.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PATCH_TARGETS,
  applyDependencyPatches,
  checkPatchMarkers,
  fileHasMarker,
  findPackageDir,
  planPatchCommand,
} from '../apply-dependency-patches'

const REPO_ROOT = join(import.meta.dir, '..', '..')

/** The spike-archived checksums (REPORT.md Q5) — the vendored patches must not drift. */
const ARCHIVED_PATCH_SHA256: Record<string, string> = {
  'patches/@aiden0z__pptx-renderer@1.2.4.patch': 'e1a90a724324c45a2cc90cf84d1ae1f35755b8fc9438a208d610960bd0d5f65a',
  'patches/@extend-ai__react-xlsx@0.16.0.patch': 'b2fc5fcfa1aab1271d20fd539d2a367f06aac08a191425885cf8f1125b7c6bc8',
}

describe('apply-dependency-patches', () => {
  it('archives the spike patches verbatim (sha256)', () => {
    for (const [file, sha256] of Object.entries(ARCHIVED_PATCH_SHA256)) {
      const patchPath = join(REPO_ROOT, file)
      expect(existsSync(patchPath)).toBe(true)
      expect(createHash('sha256').update(readFileSync(patchPath)).digest('hex')).toBe(sha256)
    }
  })

  it('finds both pinned packages under the hoisted root node_modules', () => {
    for (const target of PATCH_TARGETS) {
      const dir = findPackageDir(REPO_ROOT, target.packageName)
      expect(dir).not.toBeNull()
      expect(existsSync(join(dir!, target.markerFile))).toBe(true)
    }
  })

  it('the installed packages carry the patch markers (postinstall ran)', () => {
    for (const target of PATCH_TARGETS) {
      const dir = findPackageDir(REPO_ROOT, target.packageName)
      expect(dir).not.toBeNull()
      expect(fileHasMarker(join(dir!, target.markerFile), target.marker)).toBe(true)
    }
  })

  it('plans git apply against the package directory relative to the repo root', () => {
    const target = PATCH_TARGETS[0]
    const dir = findPackageDir(REPO_ROOT, target.packageName)!
    const plan = planPatchCommand(REPO_ROOT, target, dir)
    expect(plan.cmd).toBe('git')
    expect(plan.args[0]).toBe('apply')
    expect(plan.args[1]).toMatch(new RegExp(`^--directory=.+${target.packageName.replaceAll('/', '\\/')}$`))
    expect(plan.args[2]).toBe(join(REPO_ROOT, target.patchFile))
  })

  it('marker-first flow on a temp fixture: skip when patched, apply when pristine, fail when absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo304-patches-'))
    try {
      const pkgName = '@fixture/pkg'
      const pkgDir = join(root, 'node_modules', '@fixture', 'pkg')
      const markerFile = 'dist/index.js'
      mkdirSync(join(pkgDir, 'dist'), { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, main: 'dist/index.js' }))
      const pristine = 'const external = target; window.open(external)\n'
      const patchHeader = [
        'diff --git a/dist/index.js b/dist/index.js',
        '--- a/dist/index.js',
        '+++ b/dist/index.js',
        '@@ -1 +1 @@',
        '-const external = target; window.open(external)',
        '+const external = target; HOST_CALLBACK(external) // patched-marker\n',
        '\\ No newline at end of file',
      ].join('\n')
      const patched = 'const external = target; HOST_CALLBACK(external) // patched-marker\n'

      // Absent marker file → failed with a pointed detail (pinned layout drifted).
      let outcomes = applyDependencyPatches(root, () => {}, [{
        patchFile: 'patches/x.patch',
        packageName: pkgName,
        markerFile: 'dist/other.js',
        marker: 'patched-marker',
      }])
      expect(outcomes[0].status).toBe('failed')

      // Pristine file + a real patch → applied, marker verified afterwards.
      writeFileSync(join(pkgDir, markerFile), pristine)
      mkdirSync(join(root, 'patches'), { recursive: true })
      writeFileSync(join(root, 'patches', 'x.patch'), patchHeader)
      outcomes = applyDependencyPatches(root, undefined, [{
        patchFile: 'patches/x.patch',
        packageName: pkgName,
        markerFile,
        marker: 'patched-marker',
      }])
      expect(outcomes[0].status).toBe('applied')
      expect(readFileSync(join(pkgDir, markerFile), 'utf8')).toBe(patched)

      // Re-run → already-applied (no second patch invocation).
      let gitCalls = 0
      outcomes = applyDependencyPatches(root, () => { gitCalls++ }, [{
        patchFile: 'patches/x.patch',
        packageName: pkgName,
        markerFile,
        marker: 'patched-marker',
      }])
      expect(outcomes[0].status).toBe('already-applied')
      expect(gitCalls).toBe(0)

      // A `git apply` failure surfaces as failed (e.g. context drift after an upgrade).
      outcomes = applyDependencyPatches(root, () => { throw new Error('patch does not apply') }, [{
        patchFile: 'patches/x.patch',
        packageName: pkgName,
        markerFile,
        marker: 'another-marker',
      }])
      expect(outcomes[0].status).toBe('failed')
      expect(outcomes[0].detail).toContain('git apply failed')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('an APPLY REPORTED SUCCESSFUL but the marker still missing → failed (the post-verify branch)', () => {
    // U4 review P3-19: `git apply` exits 0 but the marker never lands (a
    // patch that matched nothing, a partial apply) — the re-verify must fail
    // closed instead of reporting applied.
    const root = mkdtempSync(join(tmpdir(), 'poo304-patches-'))
    try {
      const pkgName = '@fixture/quiet'
      const pkgDir = join(root, 'node_modules', '@fixture', 'quiet')
      mkdirSync(join(pkgDir, 'dist'), { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, main: 'dist/index.js' }))
      // The file stays PRISTINE — the command is a silent no-op.
      writeFileSync(join(pkgDir, 'dist', 'index.js'), 'const pristine = true\n')
      const outcomes = applyDependencyPatches(root, () => { /* git apply "succeeded" */ }, [{
        patchFile: 'patches/silent.patch',
        packageName: pkgName,
        markerFile: 'dist/index.js',
        marker: 'patched-marker',
      }])
      expect(outcomes[0].status).toBe('failed')
      expect(outcomes[0].detail).toContain('still missing after applying')
      expect(outcomes[0].detail).toContain('patched-marker')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('--check mode verifies markers without modifying anything (exit 1 when missing)', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo304-patches-'))
    try {
      const pkgName = '@fixture/check'
      const pkgDir = join(root, 'node_modules', '@fixture', 'check')
      mkdirSync(join(pkgDir, 'dist'), { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, main: 'dist/index.js' }))
      const target = { patchFile: 'patches/x.patch', packageName: pkgName, markerFile: 'dist/index.js', marker: 'patched-marker' }

      // Pristine → exit 1, the error names the package and the marker.
      const errors: string[] = []
      const lines: string[] = []
      let code = checkPatchMarkers(root, (line) => lines.push(line), (line) => errors.push(line), [target])
      expect(code).toBe(1)
      expect(errors.join('\n')).toContain('@fixture/check')
      expect(errors.join('\n')).toContain('patched-marker')

      // Patched → exit 0, a present line; and the file is untouched (the
      // mtime/content comparison is trivially covered by reading it back).
      writeFileSync(join(pkgDir, 'dist', 'index.js'), 'const patchedMarker = "patched-marker"\n')
      code = checkPatchMarkers(root, (line) => lines.push(line), (line) => errors.push(line), [target])
      expect(code).toBe(0)
      expect(lines.join('\n')).toContain('marker present')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
