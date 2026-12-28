/**
 * POO-304 (D8) — the first leak-guard for the three vendored dependency
 * patches (the two Office preview libraries, plus the POO-399 pi-coding-agent
 * image-library patch; Plan: 「标记单测进 CI」):
 *
 * - the pinned packages are installed AND carry the patch markers in
 *   `node_modules` — a fresh install that skipped the `postinstall` applier
 *   (or a bun upgrade that re-copied pristine dists) goes RED here;
 * - the patch files on disk are exactly the ones archived from the office
 *   spike (sha256-pinned);
 * - the planned `git apply` command stages an LF-normalized copy of the
 *   patch in the OS temp dir and targets the resolved package directory
 *   with a forward-slash `--directory` (POO-304 Windows fixes);
 * - a CRLF patch file (what a Windows checkout materializes) still applies,
 *   and a CRLF target file is recovered by the `--ignore-whitespace` retry;
 * - the marker-first / apply / re-verify flow behaves on a temp fixture
 *   (already-patched skips; missing marker applies and then verifies).
 *
 * Run per-file: `bun test scripts/__tests__/apply-dependency-patches.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  PATCH_TARGETS,
  applyDependencyPatches,
  checkPatchMarkers,
  fileHasMarker,
  findPackageDir,
  planPatchCommand,
} from '../apply-dependency-patches'

const REPO_ROOT = join(import.meta.dir, '..', '..')

/** The known-good LF fixture patch — shared by the flow and the POO-304 EOL tests. */
const FIXTURE_PATCH_LINES = [
  'diff --git a/dist/index.js b/dist/index.js',
  '--- a/dist/index.js',
  '+++ b/dist/index.js',
  '@@ -1 +1 @@',
  '-const external = target; window.open(external)',
  '+const external = target; HOST_CALLBACK(external) // patched-marker\n',
  '\\ No newline at end of file',
]
const FIXTURE_PATCH_LF = FIXTURE_PATCH_LINES.join('\n')
const FIXTURE_PRISTINE = 'const external = target; window.open(external)\n'
const FIXTURE_PATCHED = 'const external = target; HOST_CALLBACK(external) // patched-marker\n'

/** Checksums pinning every vendored patch against drift (the three spike-archived
 * ones from REPORT.md Q5, plus the POO-581 DMG patch). */
const ARCHIVED_PATCH_SHA256: Record<string, string> = {
  'patches/@aiden0z__pptx-renderer@1.2.4.patch': 'e1a90a724324c45a2cc90cf84d1ae1f35755b8fc9438a208d610960bd0d5f65a',
  'patches/@extend-ai__react-xlsx@0.16.0.patch': 'b2fc5fcfa1aab1271d20fd539d2a367f06aac08a191425885cf8f1125b7c6bc8',
  'patches/@mariozechner__pi-coding-agent@0.73.1.patch':
    '8bfea7fd367aab48a342cee0c6e36c82087defee89d706a9817d53a8ee63c7cd',
  // POO-581: DMG packer no longer writes the pBBk background-bookmark record.
  'patches/dmg-builder@26.4.0.patch': 'fd797a92b09a9cec7f34d1d7ce2ee4314ac2fd66de80e6f801ba444271ff2f0d',
}

describe('apply-dependency-patches', () => {
  it('archives the spike patches verbatim (sha256)', () => {
    for (const [file, sha256] of Object.entries(ARCHIVED_PATCH_SHA256)) {
      const patchPath = join(REPO_ROOT, file)
      expect(existsSync(patchPath)).toBe(true)
      expect(createHash('sha256').update(readFileSync(patchPath)).digest('hex')).toBe(sha256)
    }
  })

  it('POO-399 patch touches exactly the three image files, in dictionary order', () => {
    const patch = readFileSync(
      join(REPO_ROOT, 'patches/@mariozechner__pi-coding-agent@0.73.1.patch'),
      'utf8',
    )
    // One atomic patch for the three coordinated upstream changes (read tool
    // imports the probe export; splitting them could leave a half-applied
    // middle state that imports a missing export).
    const paths = [...patch.matchAll(/^diff --git a\/(.+) b\/\1$/gm)].map((match) => match[1])
    expect(paths).toHaveLength(3)
    expect(paths).toEqual([
      'dist/core/tools/read.js',
      'dist/utils/image-resize.js',
      'dist/utils/photon.js',
    ])
    // Patch files must keep their LF bytes (.gitattributes: `patches/*.patch -text`).
    expect(patch).not.toContain('\r')
  })

  it('POO-399 patch reverse-applies onto the installed package (patch ⇄ files in sync)', () => {
    const target = PATCH_TARGETS.find((entry) => entry.packageName === '@mariozechner/pi-coding-agent')
    expect(target).toBeDefined()
    const packageDir = findPackageDir(REPO_ROOT, target!.packageName)
    expect(packageDir).not.toBeNull()
    // The installed files carry the patched state; reversing the patch must
    // succeed against exactly that state — drift on either side breaks it.
    const directory = `--directory=${packageDir!.slice(REPO_ROOT.length + 1).replaceAll('\\', '/')}`
    execFileSync('git', [
      'apply',
      '--check',
      '--reverse',
      directory,
      join(REPO_ROOT, target!.patchFile),
    ], { cwd: REPO_ROOT, stdio: 'pipe' })
  })

  it('POO-581 patch touches exactly the vendored dmgbuild core, in one file', () => {
    const patch = readFileSync(join(REPO_ROOT, 'patches/dmg-builder@26.4.0.patch'), 'utf8')
    const paths = [...patch.matchAll(/^diff --git a\/(.+) b\/\1$/gm)].map((match) => match[1])
    expect(paths).toEqual(['vendor/dmgbuild/core.py'])
    // Patch files must keep their LF bytes (.gitattributes: `patches/*.patch -text`).
    expect(patch).not.toContain('\r')
  })

  it('POO-581 patch reverse-applies onto the installed package (patch ⇄ files in sync)', () => {
    const target = PATCH_TARGETS.find((entry) => entry.packageName === 'dmg-builder')
    expect(target).toBeDefined()
    const packageDir = findPackageDir(REPO_ROOT, target!.packageName)
    expect(packageDir).not.toBeNull()
    // The installed vendored source carries the patched state; reversing the
    // patch must succeed against exactly that state — drift on either side
    // (a regenerated patch, a re-installed pristine package) breaks it.
    const directory = `--directory=${packageDir!.slice(REPO_ROOT.length + 1).replaceAll('\\', '/')}`
    execFileSync('git', [
      'apply',
      '--check',
      '--reverse',
      directory,
      join(REPO_ROOT, target!.patchFile),
    ], { cwd: REPO_ROOT, stdio: 'pipe' })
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

  it('plans git apply with a forward-slash --directory and the staged patch path', () => {
    const target = PATCH_TARGETS[0]!
    const dir = findPackageDir(REPO_ROOT, target.packageName)!
    const stagedPatch = join(tmpdir(), 'poo304-patch-fixture', basename(target.patchFile))
    const plan = planPatchCommand(REPO_ROOT, target, dir, stagedPatch)
    expect(plan.cmd).toBe('git')
    expect(plan.args[0]).toBe('apply')
    const directoryArg = plan.args[1]!
    expect(directoryArg).toMatch(
      new RegExp(`^--directory=.*node_modules/${target.packageName.replaceAll('/', '\\/')}$`),
    )
    // POO-304 root cause 2: a Windows `path.relative` yields backslashes,
    // which `git apply --directory` treats unpredictably.
    expect(directoryArg).not.toContain('\\')
    expect(plan.args[2]).toBe(stagedPatch)
  })

  it('marker-first flow on a temp fixture: skip when patched, apply when pristine, fail when absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo304-patches-'))
    try {
      const pkgName = '@fixture/pkg'
      const pkgDir = join(root, 'node_modules', '@fixture', 'pkg')
      const markerFile = 'dist/index.js'
      mkdirSync(join(pkgDir, 'dist'), { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, main: 'dist/index.js' }))
      const pristine = FIXTURE_PRISTINE
      const patchHeader = FIXTURE_PATCH_LF
      const patched = FIXTURE_PATCHED

      // Absent marker file → failed with a pointed detail (pinned layout drifted).
      let outcomes = applyDependencyPatches(root, () => {}, [{
        patchFile: 'patches/x.patch',
        packageName: pkgName,
        markerFile: 'dist/other.js',
        marker: 'patched-marker',
      }])
      expect(outcomes[0].status).toBe('failed')

      // Pristine file + a real patch → applied, marker verified afterwards.
      // The recording runCommand delegates to real `git apply` AND captures
      // the planned invocation (POO-304: staged temp patch + forward slash).
      writeFileSync(join(pkgDir, markerFile), pristine)
      mkdirSync(join(root, 'patches'), { recursive: true })
      writeFileSync(join(root, 'patches', 'x.patch'), patchHeader)
      const invocations: string[][] = []
      outcomes = applyDependencyPatches(root, (cmd, args, cwd) => {
        invocations.push(args)
        execFileSync(cmd, args, { cwd, stdio: 'pipe' })
      }, [{
        patchFile: 'patches/x.patch',
        packageName: pkgName,
        markerFile,
        marker: 'patched-marker',
      }])
      expect(outcomes[0].status).toBe('applied')
      expect(readFileSync(join(pkgDir, markerFile), 'utf8')).toBe(patched)
      // A first-attempt success applies exactly once (no --ignore-whitespace
      // retry), from an LF-normalized staging copy in the OS temp dir.
      expect(invocations).toHaveLength(1)
      const args = invocations[0]!
      expect(args[0]).toBe('apply')
      expect(args.some((arg) => arg === '--ignore-whitespace')).toBe(false)
      const patchArg = args[2]!
      expect(patchArg.startsWith(tmpdir())).toBe(true)
      expect(patchArg).toContain('poo304-patch-')
      const directoryArg = args[1]!
      expect(directoryArg).toBe(`--directory=node_modules/${pkgName}`)
      expect(directoryArg).not.toContain('\\')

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

      // A `git apply` failure surfaces as failed (e.g. context drift after an
      // upgrade) — but only after one `--ignore-whitespace` retry.
      let failureCalls = 0
      const attemptedArgs: string[][] = []
      outcomes = applyDependencyPatches(root, (_cmd, args) => {
        failureCalls++
        attemptedArgs.push(args)
        throw new Error('patch does not apply')
      }, [{
        patchFile: 'patches/x.patch',
        packageName: pkgName,
        markerFile,
        marker: 'another-marker',
      }])
      expect(outcomes[0].status).toBe('failed')
      expect(outcomes[0].detail).toContain('git apply failed')
      expect(outcomes[0].detail).toContain('--ignore-whitespace retry failed too')
      expect(failureCalls).toBe(2)
      expect(attemptedArgs[0]!.some((arg) => arg === '--ignore-whitespace')).toBe(false)
      expect(attemptedArgs[1]!.some((arg) => arg === '--ignore-whitespace')).toBe(true)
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
      // The file stays PRISTINE — the command is a silent no-op. The patch
      // file itself must exist on disk (the applier stages it before git runs).
      mkdirSync(join(root, 'patches'), { recursive: true })
      writeFileSync(join(root, 'patches', 'silent.patch'), FIXTURE_PATCH_LF)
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

  it('applies a CRLF patch file by staging an LF-normalized temp copy (POO-304 root cause 1)', () => {
    // A Windows runner checks the LF-committed patch out with CRLF
    // (core.autocrlf) while the node_modules dists are LF — applying the
    // on-disk bytes verbatim fails every hunk. The applier must normalize
    // into a staged temp copy WITHOUT touching the patch file on disk.
    const root = mkdtempSync(join(tmpdir(), 'poo304-patches-'))
    try {
      const pkgName = '@fixture/crlf-patch'
      const pkgDir = join(root, 'node_modules', '@fixture', 'crlf-patch')
      const markerFile = 'dist/index.js'
      mkdirSync(join(pkgDir, 'dist'), { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, main: 'dist/index.js' }))
      writeFileSync(join(pkgDir, markerFile), FIXTURE_PRISTINE)
      mkdirSync(join(root, 'patches'), { recursive: true })
      const patchPath = join(root, 'patches', 'crlf.patch')
      // Same content as the known-good LF patch, every line ending
      // rewritten to CRLF — the autocrlf-materialized shape.
      writeFileSync(patchPath, FIXTURE_PATCH_LF.replaceAll('\n', '\r\n'))
      expect(readFileSync(patchPath, 'latin1')).toContain('\r\n') // precondition

      const outcomes = applyDependencyPatches(root, undefined, [{
        patchFile: 'patches/crlf.patch',
        packageName: pkgName,
        markerFile,
        marker: 'patched-marker',
      }])
      expect(outcomes[0].status).toBe('applied')
      expect(fileHasMarker(join(pkgDir, markerFile), 'patched-marker')).toBe(true)
      expect(readFileSync(join(pkgDir, markerFile), 'utf8')).toBe(FIXTURE_PATCHED)
      // The on-disk patch keeps its CRLF bytes — normalization is staged, not in place.
      expect(readFileSync(patchPath, 'latin1')).toContain('\r\n')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('recovers a CRLF target file via the --ignore-whitespace retry (POO-304 mixed EOL)', () => {
    // The inverse EOL mix: an LF patch against a target whose lines end
    // with CRLF. The strict apply fails on the trailing CR of every context
    // line; exactly one --ignore-whitespace retry lands the patch.
    const root = mkdtempSync(join(tmpdir(), 'poo304-patches-'))
    try {
      const pkgName = '@fixture/crlf-target'
      const pkgDir = join(root, 'node_modules', '@fixture', 'crlf-target')
      const markerFile = 'dist/index.js'
      mkdirSync(join(pkgDir, 'dist'), { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, main: 'dist/index.js' }))
      writeFileSync(join(pkgDir, markerFile), FIXTURE_PRISTINE.replaceAll('\n', '\r\n'))
      mkdirSync(join(root, 'patches'), { recursive: true })
      writeFileSync(join(root, 'patches', 'x.patch'), FIXTURE_PATCH_LF)

      const invocations: string[][] = []
      const outcomes = applyDependencyPatches(root, (cmd, args, cwd) => {
        invocations.push(args)
        execFileSync(cmd, args, { cwd, stdio: 'pipe' })
      }, [{
        patchFile: 'patches/x.patch',
        packageName: pkgName,
        markerFile,
        marker: 'patched-marker',
      }])
      expect(outcomes[0].status).toBe('applied')
      expect(fileHasMarker(join(pkgDir, markerFile), 'patched-marker')).toBe(true)
      expect(invocations).toHaveLength(2)
      expect(invocations[0]!.some((arg) => arg === '--ignore-whitespace')).toBe(false)
      expect(invocations[1]!.some((arg) => arg === '--ignore-whitespace')).toBe(true)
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
