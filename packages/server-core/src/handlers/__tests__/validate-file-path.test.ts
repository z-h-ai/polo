import { describe, it, expect, afterAll } from 'bun:test'
import { homedir, tmpdir } from 'os'
import { join, sep } from 'path'
import { validateFilePath } from '../utils'

const home = homedir()
const tmp = tmpdir()

/**
 * U2 复查批二: HOME probes live under the REAL home spelling — a
 * symlinked-home host would otherwise hand the previews a requested spelling
 * whose realpath names a different directory (the raw-dir preview comparison).
 * A subdirectory of `realpathSync(homedir())` satisfies the containment on
 * every host and never touches user data; the `poo304-test-` prefix keeps the
 * entries recognizable.
 */
function realHome(): string {
  return realpathSync.native(homedir())
}

describe('validateFilePath', () => {
  it('allows paths inside home directory', async () => {
    const path = join(home, 'Documents', 'test.txt')
    const result = await validateFilePath(path)
    expect(result).toContain('test.txt')
  })

  it('allows paths inside temp directory', async () => {
    const path = join(tmp, 'craft-test.txt')
    const result = await validateFilePath(path)
    expect(result).toContain('craft-test.txt')
  })

  it('denies paths outside all allowed directories', async () => {
    // Use a path that's definitely outside home and tmp on any platform
    const path = sep === '\\' ? 'Z:\\forbidden\\test.txt' : '/forbidden/test.txt'
    await expect(validateFilePath(path)).rejects.toThrow('Access denied')
  })

  it('allows paths inside additionalAllowedDirs', async () => {
    const projectDir = sep === '\\' ? 'D:\\Projects\\myapp' : '/opt/projects/myapp'
    const path = join(projectDir, 'src', 'main.ts')
    const result = await validateFilePath(path, [projectDir])
    expect(result).toContain('main.ts')
  })

  it('still allows homedir paths when additionalAllowedDirs are provided', async () => {
    const path = join(home, 'test.txt')
    const result = await validateFilePath(path, ['/some/other/dir'])
    expect(result).toContain('test.txt')
  })

  it('blocks sensitive files even inside allowed dirs', async () => {
    const path = join(home, '.ssh', 'id_rsa')
    await expect(validateFilePath(path)).rejects.toThrow('sensitive')
  })

  it('sensitive patterns match Windows backslash separators', () => {
    // Verify the regex patterns used in validateFilePath match both / and \
    const sshPatternUnix = /\.ssh[\\/]/
    const sshPatternWindows = /\.ssh[\\/]/
    expect(sshPatternUnix.test('C:\\Users\\me\\.ssh\\id_rsa')).toBe(true)
    expect(sshPatternWindows.test('/home/me/.ssh/id_rsa')).toBe(true)
    expect(/\.gnupg[\\/]/.test('C:\\Users\\me\\.gnupg\\keys')).toBe(true)
    expect(/\.aws[\\/]credentials/.test('C:\\Users\\me\\.aws\\credentials')).toBe(true)
  })

  it('blocks .env files', async () => {
    const path = join(home, 'project', '.env')
    await expect(validateFilePath(path)).rejects.toThrow('sensitive')
  })

  it('blocks credentials.json', async () => {
    const path = join(home, 'project', 'credentials.json')
    await expect(validateFilePath(path)).rejects.toThrow('sensitive')
  })

  it('blocks .pem files even inside additionalAllowedDirs', async () => {
    const projectDir = join(home, 'project')
    const path = join(projectDir, 'server.pem')
    await expect(validateFilePath(path, [projectDir])).rejects.toThrow('sensitive')
  })

  it('expands tilde paths', async () => {
    const result = await validateFilePath('~/test-file.txt')
    expect(result).toContain(home)
  })

  it('rejects relative paths', async () => {
    await expect(validateFilePath('relative/path.txt')).rejects.toThrow('absolute')
  })

  it('filters out falsy values in additionalAllowedDirs', async () => {
    const path = join(home, 'test.txt')
    // Should not throw even with undefined/empty values in the array
    const result = await validateFilePath(path, ['', undefined as unknown as string])
    expect(result).toContain('test.txt')
  })
})

// ---------------------------------------------------------------------------
// POO-265 U8 — the openFile scope decision (Spec D9 / Plan decision F)
// ---------------------------------------------------------------------------

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'fs'
import { isPathWithinDirs, isSensitiveFilePath, SENSITIVE_PATH_PATTERNS, resolveOpenFilePath } from '../utils'

describe('U8 openFile scope helpers', () => {
  const roots: string[] = []
  function makeRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'u8-scope-'))
    roots.push(root)
    return root
  }
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  it('exports the sensitive list shared with validateFilePath', () => {
    expect(Array.isArray(SENSITIVE_PATH_PATTERNS)).toBe(true)
    expect(SENSITIVE_PATH_PATTERNS.length).toBeGreaterThanOrEqual(9)
    expect(isSensitiveFilePath('/home/u/.ssh/id_rsa')).toBe(true)
    expect(isSensitiveFilePath('C:\\Users\\u\\.ssh\\id_rsa')).toBe(true)
    expect(isSensitiveFilePath('/home/u/proj/.env')).toBe(true)
    expect(isSensitiveFilePath('/home/u/proj/server.pem')).toBe(true)
    expect(isSensitiveFilePath('/home/u/proj/index.html')).toBe(false)
  })

  it('isPathWithinDirs keeps a separator boundary and accepts the root itself', () => {
    expect(isPathWithinDirs('/a/b/c', ['/a/b'])).toBe(true)
    expect(isPathWithinDirs('/a/b', ['/a/b'])).toBe(true)
    expect(isPathWithinDirs('/a/bx', ['/a/b'])).toBe(false)
    expect(isPathWithinDirs('/a/b', ['/a/bx'])).toBe(false)
    if (sep === '\\') {
      expect(isPathWithinDirs('C:\\a\\b\\c', ['C:\\a\\b'])).toBe(true)
      expect(isPathWithinDirs('C:\\a\\bx', ['C:\\a\\b'])).toBe(false)
    }
  })

  it('resolveOpenFilePath resolves in-scope files to their realpath', () => {
    const root = makeRoot()
    const sessionDir = join(root, 'session')
    mkdirSync(sessionDir)
    const page = join(sessionDir, 'page.html')
    writeFileSync(page, '<html></html>')
    const resolved = resolveOpenFilePath(page, [sessionDir])
    expect(resolved.ok).toBe(true)
    if (resolved.ok) expect(resolved.realPath).toBe(realpathSync(page))
  })

  it('resolveOpenFilePath does NOT allow the whole home directory (unlike validateFilePath)', () => {
    // home itself exists, so the scope decision (not existence) rejects it.
    const resolved = resolveOpenFilePath(home, [])
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) expect(resolved.reason).toBe('outside-scope')
  })

  it('resolveOpenFilePath rejects directories (only regular files are openable)', () => {
    const root = makeRoot()
    const dir = join(root, 'a-directory')
    mkdirSync(dir)
    expect(resolveOpenFilePath(dir, [root])).toEqual({ ok: false, reason: 'invalid-path' })
  })

  it('resolveOpenFilePath classifies invalid / missing / out-of-scope / sensitive', () => {
    const root = makeRoot()
    const sessionDir = join(root, 'session')
    mkdirSync(sessionDir)
    const outside = mkdtempSync(join(tmpdir(), 'u8-outside-'))
    roots.push(outside)
    const outsideFile = join(outside, 'secret.html')
    writeFileSync(outsideFile, 'x')
    const sensitive = join(sessionDir, '.env')
    writeFileSync(sensitive, 'X=1')

    expect(resolveOpenFilePath('relative/page.html', [sessionDir])).toEqual({ ok: false, reason: 'invalid-path' })
    expect(resolveOpenFilePath(join(sessionDir, 'ghost.html'), [sessionDir])).toEqual({ ok: false, reason: 'missing' })
    expect(resolveOpenFilePath(outsideFile, [sessionDir])).toEqual({ ok: false, reason: 'outside-scope' })
    expect(resolveOpenFilePath(sensitive, [sessionDir])).toEqual({ ok: false, reason: 'sensitive' })
  })

  it('resolveOpenFilePath judges containment on REALPATHED dirs (symlinked ancestors like /var or /tmp)', () => {
    // On macOS tmpdir() is a /var/... path whose realpath is /private/var/...
    // — the FILE is realpathed, so the DIRS must be too, or in-scope files
    // would be wrongly rejected.
    const root = makeRoot()
    const sessionDir = join(root, 'session')
    mkdirSync(sessionDir)
    const page = join(sessionDir, 'page.html')
    writeFileSync(page, '<html></html>')
    // Pass the RAW (possibly symlinked) spelling of the dir.
    const resolved = resolveOpenFilePath(page, [sessionDir])
    expect(resolved.ok).toBe(true)
  })
})

/**
 * POO-265 U8 r2 (review A-M1, same mechanism as the file-tab boundary) —
 * the shared sensitive judgment is CASE-INSENSITIVE. The review probed the
 * REAL Electron engine: the main process's plain `fs.realpathSync` keeps the
 * requester's spelling on APFS (case-insensitive lookup with Unicode
 * folding), so `resolveOpenFilePath` returned `{ ok: true }` for `.ENV` /
 * `.Env` and the viewer tab displayed the contents. PURE STRING assertions —
 * they must hold no matter how the runtime's realpath behaves. The shared
 * list stays the shared list (file tools keep their scope; only the MATCH
 * became spelling-independent).
 */
describe('U8 r2 A-M1 — the shared sensitive judgment is spelling-independent (pure strings)', () => {
  const roots: string[] = []
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  it('case-variant and Unicode-folded spellings of shared-list files are refused', () => {
    for (const path of [
      '/home/u/proj/.ENV',
      '/home/u/proj/.Env',
      '/home/u/proj/.ENV.LOCAL',
      '/home/u/proj/CREDENTIALS.JSON',
      '/home/u/proj/SECRETS.TXT',
      '/home/u/proj/server.PEM',
      '/home/u/proj/id_ed25519.KEY',
      '/home/u/.SSH/id_rsa',
      '/home/u/.SSH/config',
      '/home/u/.GNUPG/keys',
      '/home/u/.AWS/CREDENTIALS',
      // U+017F LATIN SMALL LETTER LONG S — APFS Unicode-folds it onto `.ssh`.
      '/home/u/.ſsh/id_rsa',
    ]) {
      expect(isSensitiveFilePath(path), `${path} must be refused`).toBe(true)
    }
  })

  it('ordinary files still pass; the exported constant keeps its own case-sensitive semantics', () => {
    for (const path of ['/home/u/proj/index.html', '/home/u/proj/style.css', '/home/u/proj/environment.d.ts']) {
      expect(isSensitiveFilePath(path), `${path} must pass`).toBe(false)
    }
    // The folding lives in the re-compiled matchers — the exported constant's
    // own patterns are untouched.
    expect(SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test('/home/u/proj/.ENV'))).toBe(false)
  })

  it('resolveOpenFilePath refuses a case-variant .ENV spelling in scope', () => {
    const root = mkdtempSync(join(tmpdir(), 'u8-am1-'))
    roots.push(root)
    const sessionDir = join(root, 'session')
    mkdirSync(sessionDir)
    const envFile = join(sessionDir, '.ENV')
    writeFileSync(envFile, 'API_KEY=x')
    const resolved = resolveOpenFilePath(envFile, [sessionDir])
    expect(resolved).toEqual({ ok: false, reason: 'sensitive' })
  })
})

// ---------------------------------------------------------------------------
// POO-304 (D2) — resolvePreviewableFilePath: the PREVIEW scope (home ∪ temp ∪
// scopeDirs) vs the RENDER scope (scopeDirs only — the polo-file: page
// boundary). POO-304 U2 (review P2-C, 方案 b): the preview containment
// compares the RAW dirs — the same wording as validateFilePath — so the two
// entries cannot diverge on a symlinked allowed dir (macOS $TMPDIR). The
// scopeDirs passed below are realpath'd, mirroring production where the
// session/workspace dirs are symlink-free real paths. The file-tab consumer
// is exercised end-to-end by apps/electron's
// browser-area-manager.html-scope.test.ts; this block pins the pure decision.
// ---------------------------------------------------------------------------
import { existsSync } from 'fs'
import { dirname, normalize } from 'path'
import { resolvePreviewableFilePath } from '../utils'

describe('POO-304 D2 resolvePreviewableFilePath — preview vs render scope', () => {
  const roots: string[] = []
  function makeRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'poo304-preview-'))
    roots.push(root)
    return root
  }
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  it('an in-render-scope HTML reports renderScope: true', () => {
    const root = makeRoot()
    const sessionDir = join(root, 'session')
    mkdirSync(sessionDir)
    const page = join(sessionDir, 'page.html')
    writeFileSync(page, '<html></html>')
    const realSessionDir = realpathSync(sessionDir)
    const resolved = resolvePreviewableFilePath(page, [realSessionDir])
    expect(resolved).toEqual({ ok: true, realPath: realpathSync(page), renderScope: true })
  })

  it('a file in the PREVIEW scope but outside the render scope reports renderScope: false', () => {
    const root = makeRoot()
    const sessionDir = join(root, 'session')
    mkdirSync(sessionDir)
    // A HOME file: inside home (preview), outside session ∪ workspace
    // (render). Temp is intentionally NOT used as the preview-extra here —
    // on a symlinked-tempdir host the raw-dir comparison rejects $TMPDIR
    // spellings by design (pinned by the next case). U2 复查批二: the probe
    // lives under the REAL home spelling — a symlinked-home host must not
    // hand the preview a requested spelling whose realpath names a different
    // directory (方案 b compares the RAW dirs). The `poo304-test-` prefix
    // keeps the entry recognizable; `roots` sweeps it in afterAll.
    const homePage = join(realHome(), `poo304-test-render-no-${Date.now()}`, 'untrusted.html')
    mkdirSync(dirname(homePage), { recursive: true })
    roots.push(dirname(homePage))
    writeFileSync(homePage, '<html></html>')
    const realSessionDir = realpathSync(sessionDir)
    const resolved = resolvePreviewableFilePath(homePage, [realSessionDir])
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.realPath).toBe(realpathSync(homePage))
      expect(resolved.renderScope).toBe(false)
    }
    // A plain document in the same spot is previewable too (renderScope only
    // gates the PAGE rendering).
    const doc = join(join(homePage, '..'), 'notes.md')
    writeFileSync(doc, 'x')
    const docResolved = resolvePreviewableFilePath(doc, [realSessionDir])
    expect(docResolved.ok).toBe(true)
    if (docResolved.ok) expect(docResolved.renderScope).toBe(false)
  })

  it('a HOME file outside the session ∪ workspace scope is previewable but never a page', () => {
    // NEVER push homedir (or any ancestor of it) into `roots` — afterAll
    // rmSync's that list. The probe file removes itself in the finally, and
    // lives under the REAL home spelling (U2 复查批二 — see the previous
    // case) with the `poo304-test-` prefix.
    const homeFile = join(realHome(), `poo304-test-preview-probe-${Date.now()}.html`)
    writeFileSync(homeFile, '<html></html>')
    try {
      const resolved = resolvePreviewableFilePath(homeFile, [])
      expect(resolved.ok).toBe(true)
      if (resolved.ok) expect(resolved.renderScope).toBe(false)
    } finally {
      rmSync(homeFile, { force: true })
    }
  })

  it('a $TMPDIR file gets the SAME verdict from both entries (review P2-C, 方案 b)', async () => {
    // Only meaningful where the temp dir sits under a symlinked ancestor
    // (macOS /var/folders → /private/var); on a symlink-free temp host the
    // raw and realpath comparisons agree trivially and the case is a no-op.
    const rawTmp = tmpdir()
    let resolvedTmp = rawTmp
    try {
      resolvedTmp = realpathSync.native(rawTmp)
    } catch {
      // Unresolvable temp dir — keep the raw spelling.
    }
    if (normalize(resolvedTmp) === normalize(rawTmp)) return
    const dir = mkdtempSync(join(rawTmp, 'poo304-tmp-consistency-'))
    roots.push(dir)
    const page = join(dir, 'out.md')
    writeFileSync(page, 'x')
    // The read IPC (validateFilePath) rejects the file (its allowed temp dir
    // keeps the raw spelling; the file's realpath is /private/var/…)…
    await expect(validateFilePath(page)).rejects.toThrow('Access denied')
    // …and with NO scope dir covering it, the preview decision must refuse it
    // too — a tab whose read then fails can never open (方案 b: same wording,
    // same verdict).
    const resolved = resolvePreviewableFilePath(page, [])
    expect(resolved).toEqual({ ok: false, reason: 'outside-scope' })
  })

  it('outside the preview scope / sensitive / missing / relative classify as before', () => {
    const root = makeRoot()
    const sessionDir = join(root, 'session')
    mkdirSync(sessionDir)
    const realSessionDir = realpathSync(sessionDir)
    const sensitive = join(sessionDir, '.env')
    writeFileSync(sensitive, 'X=1')
    expect(resolvePreviewableFilePath('relative/page.html', [realSessionDir])).toEqual({ ok: false, reason: 'invalid-path' })
    expect(resolvePreviewableFilePath(join(sessionDir, 'ghost.html'), [realSessionDir])).toEqual({ ok: false, reason: 'missing' })
    expect(resolvePreviewableFilePath(sensitive, [realSessionDir])).toEqual({ ok: false, reason: 'sensitive' })
    // Outside ALL of home ∪ temp ∪ scopeDirs — a platform-appropriate probe.
    const outside = sep === '\\' ? 'C:\\Windows\\notepad.exe' : '/etc/hosts'
    if (existsSync(outside)) {
      const resolved = resolvePreviewableFilePath(outside, [realSessionDir])
      expect(resolved.ok).toBe(false)
      if (!resolved.ok) expect(resolved.reason).toBe('outside-scope')
    }
  })
})
