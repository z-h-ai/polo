/**
 * POO-486 U1 — FolderConnectorDriver unit tests (temp-dir fixtures, fake probes).
 *
 * 红线: the REAL macOS TCC authorization dialog NEVER runs here — the probe
 * is injected, so the deny (EPERM) and timeout branches run against
 * deterministic doubles, and everything else rides REAL temp directories.
 * The real TCC journey is validated in the acceptance phase on a real user
 * folder.
 */

import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FOLDER_DRIVER_BOUNDS,
  FolderConnectorDriver,
  classifyProbeFailure,
} from '../connectors/folder-driver'

function makeTempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'poo486-folder-driver-test-'))
}

/** A driver whose "system folders" are temp dirs (no electron, no TCC). */
function makeDriver(root: string, extra: Partial<ConstructorParameters<typeof FolderConnectorDriver>[0]> = {}): FolderConnectorDriver {
  return new FolderConnectorDriver({
    getPath: (name) => {
      if (name === 'downloads') return join(root, 'system-downloads')
      if (name === 'desktop') return join(root, 'system-desktop')
      return join(root, 'system-documents')
    },
    ...extra,
  })
}

async function outcomeOf(session: { done: Promise<unknown> }): Promise<any> {
  return session.done
}

// ---------------------------------------------------------------------------
// Connect probe
// ---------------------------------------------------------------------------

describe('folder connect probe (POO-486 U1)', () => {
  test('a reachable fixed folder connects with its OS root', async () => {
    const root = makeTempRoot()
    try {
      mkdirSync(join(root, 'system-downloads'), { recursive: true })
      const driver = makeDriver(root)
      const outcome = await outcomeOf(driver.startConnect('acc', 'space-1', 'folder-downloads'))
      expect(outcome.outcome).toBe('connected')
      expect(outcome.rootPath).toBe(join(root, 'system-downloads'))
      expect(typeof outcome.durationMs).toBe('number')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('folder-custom connects the user-chosen directory (absolute, resolved)', async () => {
    const root = makeTempRoot()
    try {
      const chosen = join(root, 'my-stuff')
      mkdirSync(chosen, { recursive: true })
      const driver = makeDriver(root)
      const outcome = await outcomeOf(driver.startConnect('acc', 'space-1', 'folder-custom', chosen))
      expect(outcome.outcome).toBe('connected')
      expect(outcome.rootPath).toBe(chosen)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('P1-7: the DEFAULT probe OPENS the directory (opendir+read), so a FILE root is not a folder', async () => {
    const root = makeTempRoot()
    try {
      // The behavioral pin: `stat` on an existing FILE would SUCCEED (old
      // probe form connected a non-directory); `opendir` on a file rejects
      // with ENOTDIR → path_missing. A real file therefore distinguishes the
      // two probe forms without any fs spying.
      writeFileSync(join(root, 'actually-a-file.txt'), 'data')
      const driver = makeDriver(root)
      const outcome = await outcomeOf(driver.startConnect('acc', 'space-file', 'folder-custom', join(root, 'actually-a-file.txt')))
      expect(outcome.outcome).toBe('failed')
      expect(outcome.reason).toBe('path_missing')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('P1-7: the DEFAULT probe reads one entry, so an EMPTY directory still connects', async () => {
    const root = makeTempRoot()
    try {
      const empty = join(root, 'empty-folder')
      mkdirSync(empty, { recursive: true })
      const driver = makeDriver(root)
      const outcome = await outcomeOf(driver.startConnect('acc', 'space-empty', 'folder-custom', empty))
      expect(outcome.outcome).toBe('connected')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('folder-custom without a chosen path fails as path_missing (never probes)', async () => {
    const root = makeTempRoot()
    try {
      const driver = makeDriver(root)
      const outcome = await outcomeOf(driver.startConnect('acc', 'space-1', 'folder-custom'))
      expect(outcome.outcome).toBe('failed')
      expect(outcome.reason).toBe('path_missing')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a vanished directory fails as path_missing (ENOENT family)', async () => {
    const root = makeTempRoot()
    try {
      mkdirSync(join(root, 'system-desktop'), { recursive: true })
      const driver = makeDriver(root)
      // downloads maps to a directory we never create.
      const outcome = await outcomeOf(driver.startConnect('acc', 'space-1', 'folder-downloads'))
      expect(outcome.outcome).toBe('failed')
      expect(outcome.reason).toBe('path_missing')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a denied probe (EPERM — the TCC refusal shape) fails as user_denied', async () => {
    const root = makeTempRoot()
    try {
      mkdirSync(join(root, 'system-documents'), { recursive: true })
      const driver = makeDriver(root, {
        probe: async () => {
          throw Object.assign(new Error('permission denied'), { code: 'EPERM' })
        },
      })
      const outcome = await outcomeOf(driver.startConnect('acc', 'space-1', 'folder-documents'))
      expect(outcome.outcome).toBe('failed')
      expect(outcome.reason).toBe('user_denied')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('an unanswered probe runs out the budget and fails as timeout (the open TCC dialog)', async () => {
    const root = makeTempRoot()
    try {
      mkdirSync(join(root, 'system-downloads'), { recursive: true })
      let probeSettled = false
      const driver = makeDriver(root, {
        probeTimeoutMs: 30,
        probe: () => new Promise<void>((resolve) => {
          setTimeout(() => {
            probeSettled = true
            resolve()
          }, 400)
        }),
      })
      const outcome = await outcomeOf(driver.startConnect('acc', 'space-1', 'folder-downloads'))
      expect(outcome.outcome).toBe('failed')
      expect(outcome.reason).toBe('timeout')
      // The late allow must NOT flip anything: the session is already closed.
      await new Promise(resolve => setTimeout(resolve, 500))
      expect(probeSettled).toBe(true)
      expect(driver.hasActiveSession('acc', 'space-1', 'folder-downloads')).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('cancel settles as cancelled and frees the whitelist slot (取消回退)', async () => {
    const root = makeTempRoot()
    try {
      mkdirSync(join(root, 'system-downloads'), { recursive: true })
      const driver = makeDriver(root, {
        probe: () => new Promise<void>(() => {}), // never settles
      })
      const session = driver.startConnect('acc', 'space-1', 'folder-downloads')
      expect(driver.hasActiveSession('acc', 'space-1', 'folder-downloads')).toBe(true)
      session.cancel()
      const outcome = await outcomeOf(session)
      expect(outcome.outcome).toBe('cancelled')
      expect(driver.hasActiveSession('acc', 'space-1', 'folder-downloads')).toBe(false)
      // The slot is free again — a fresh connect is allowed.
      const second = driver.startConnect('acc', 'space-1', 'folder-downloads')
      expect(second).toBeDefined()
      second.cancel()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('发起白名单: a second connect while one is live fails closed', () => {
    const root = makeTempRoot()
    try {
      mkdirSync(join(root, 'system-downloads'), { recursive: true })
      const driver = makeDriver(root, {
        probe: () => new Promise<void>(() => {}),
      })
      const first = driver.startConnect('acc', 'space-1', 'folder-downloads')
      expect(() => driver.startConnect('acc', 'space-1', 'folder-downloads')).toThrow('CONNECT_FOLDER_SESSION_EXISTS')
      // A different instance is not blocked by the whitelist.
      expect(() => driver.startConnect('acc', 'space-2', 'folder-downloads')).not.toThrow()
      first.cancel()
      driver.cancelActiveSession('acc', 'space-2', 'folder-downloads')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('an unresolvable OS root fails as path_missing (no fabricated green)', async () => {
    const driver = new FolderConnectorDriver({ getPath: () => '' })
    const outcome = await outcomeOf(driver.startConnect('acc', 'space-1', 'folder-desktop'))
    expect(outcome.outcome).toBe('failed')
    expect(outcome.reason).toBe('path_missing')
  })
})

describe('classifyProbeFailure', () => {
  test('EPERM/EACCES read user_denied', () => {
    expect(classifyProbeFailure({ code: 'EPERM' })).toBe('user_denied')
    expect(classifyProbeFailure({ code: 'EACCES' })).toBe('user_denied')
  })

  test('ENOENT and unknown codes read path_missing', () => {
    expect(classifyProbeFailure({ code: 'ENOENT' })).toBe('path_missing')
    expect(classifyProbeFailure({ code: 'EIO' })).toBe('path_missing')
    expect(classifyProbeFailure(new Error('x'))).toBe('path_missing')
  })
})

// ---------------------------------------------------------------------------
// Root resolution + connected roots
// ---------------------------------------------------------------------------

describe('resolveRoot / connectedRoots', () => {
  test('fixed ids map onto the OS system folders', () => {
    const root = makeTempRoot()
    try {
      const driver = makeDriver(root)
      expect(driver.resolveRoot('folder-downloads')).toBe(join(root, 'system-downloads'))
      expect(driver.resolveRoot('folder-desktop')).toBe(join(root, 'system-desktop'))
      expect(driver.resolveRoot('folder-documents')).toBe(join(root, 'system-documents'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('folder-custom demands a non-empty user path', () => {
    const driver = makeDriver(makeTempRoot())
    expect(() => driver.resolveRoot('folder-custom')).toThrow('FOLDER_PATH_REQUIRED')
    expect(() => driver.resolveRoot('folder-custom', '   ')).toThrow('FOLDER_PATH_REQUIRED')
    expect(driver.resolveRoot('folder-custom', '/tmp/anywhere')).toBe('/tmp/anywhere')
  })

  test('connectedRoots: fixed prefer the CURRENT OS path, custom only the stored path, in fixed order', () => {
    const root = makeTempRoot()
    try {
      mkdirSync(join(root, 'system-downloads'), { recursive: true })
      const driver = makeDriver(root)
      const roots = driver.connectedRoots([
        { connectorId: 'folder-custom', status: 'connected', path: '/Users/x/项目资料' },
        { connectorId: 'folder-documents', status: 'connected', path: '/some/stale/documents' },
        { connectorId: 'folder-downloads', status: 'connected' }, // OS-derived root, no stored path
        { connectorId: 'folder-desktop', status: 'connecting' }, // not connected — skipped
        { connectorId: 'feishu', status: 'connected' }, // non-folder — skipped
      ])
      expect(roots.map(root => root.connectorId)).toEqual(['folder-downloads', 'folder-documents', 'folder-custom'])
      expect(roots[0]!.root).toBe(join(root, 'system-downloads'))
      // The stale stored path loses to the CURRENT OS path...
      expect(roots[1]!.root).toBe(join(root, 'system-documents'))
      // ...while the custom root IS the stored path (and its dir name).
      expect(roots[2]!.root).toBe('/Users/x/项目资料')
      expect(roots[2]!.dirName).toBe('项目资料')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('connectedRoots: a fixed folder with a dead OS resolver falls back to the stored row path', () => {
    const driver = new FolderConnectorDriver({ getPath: () => '' })
    const roots = driver.connectedRoots([
      { connectorId: 'folder-desktop', status: 'connected', path: '/Users/x/Desktop' },
    ])
    expect(roots).toHaveLength(1)
    expect(roots[0]!.root).toBe('/Users/x/Desktop')
  })
})

// ---------------------------------------------------------------------------
// Containment (the tool path boundary)
// ---------------------------------------------------------------------------

describe('containment', () => {
  test('absolute paths inside a connected root resolve; the root itself resolves (listing)', () => {
    const driver = makeDriver(makeTempRoot())
    const roots = driver.connectedRoots([{ connectorId: 'folder-documents', status: 'connected' }])
    const inside = join(roots[0]!.root, 'notes', '计划.md')
    expect(driver.resolveWithinRoots(roots, inside)?.absolutePath).toBe(inside)
    expect(driver.resolveWithinRoots(roots, roots[0]!.root)?.absolutePath).toBe(roots[0]!.root)
  })

  test('`..` folds before the check — escapes read 越界, never slip through lexically', () => {
    const driver = makeDriver(makeTempRoot())
    const roots = driver.connectedRoots([{ connectorId: 'folder-documents', status: 'connected' }])
    const escape = join(roots[0]!.root, '..', 'Desktop', 'secret.txt')
    expect(driver.resolveWithinRoots(roots, escape)).toBeNull()
  })

  test('paths inside ANOTHER user directory read 越界', () => {
    const driver = makeDriver(makeTempRoot())
    const roots = driver.connectedRoots([{ connectorId: 'folder-downloads', status: 'connected' }])
    expect(driver.resolveWithinRoots(roots, '/Users/x/Documents/other.md')).toBeNull()
    expect(driver.resolveWithinRoots(roots, '/etc/passwd')).toBeNull()
  })

  test('relative paths resolve against the FIRST connected root', () => {
    const root = makeTempRoot()
    try {
      const driver = makeDriver(root)
      const roots = driver.connectedRoots([
        { connectorId: 'folder-downloads', status: 'connected' },
        { connectorId: 'folder-desktop', status: 'connected' },
      ])
      const resolved = driver.resolveWithinRoots(roots, 'sub/a.txt')
      expect(resolved?.root.connectorId).toBe('folder-downloads')
      expect(resolved?.absolutePath).toBe(join(root, 'system-downloads', 'sub', 'a.txt'))
      // An omitted path IS the first root.
      expect(driver.resolveWithinRoots(roots, undefined)?.absolutePath).toBe(join(root, 'system-downloads'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('no connected roots → nothing resolves', () => {
    const driver = makeDriver(makeTempRoot())
    expect(driver.resolveWithinRoots([], '/tmp/x')).toBeNull()
    expect(driver.resolveWithinRoots([], undefined)).toBeNull()
  })

  test('a symlink planted inside the folder pointing OUTSIDE re-checks to 越界 (realpath)', () => {
    const root = makeTempRoot()
    try {
      const outside = join(root, 'outside-secret.txt')
      writeFileSync(outside, 'top secret')
      mkdirSync(join(root, 'system-downloads'), { recursive: true })
      const link = join(root, 'system-downloads', 'innocent-name')
      symlinkSync(outside, link)
      const driver = makeDriver(root)
      const folderRoot = join(root, 'system-downloads')
      expect(driver.realpathContained(link, folderRoot)).toBeNull()
      // A legit inside file passes — the REAL path comes back (on macOS the
      // tmp prefix itself rides /var → /private/var, so the real form is the
      // canonical one).
      const insideFile = join(folderRoot, 'real.txt')
      writeFileSync(insideFile, 'fine')
      expect(driver.realpathContained(insideFile, folderRoot)).toBe(realpathSync(insideFile))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// Read / search surface (temp-dir fixtures)
// ---------------------------------------------------------------------------

describe('folder read surface', () => {
  test('listDirectory lists entries with types and file sizes', () => {
    const root = makeTempRoot()
    try {
      const dir = join(root, 'system-downloads')
      mkdirSync(dir, { recursive: true })
      mkdirSync(join(dir, '子目录'))
      writeFileSync(join(dir, 'a.txt'), 'hello')
      const driver = makeDriver(root)
      const { entries, truncated } = driver.listDirectory(dir)
      expect(truncated).toBe(false)
      const names = entries.map(e => e.name)
      expect(names).toContain('子目录')
      expect(names).toContain('a.txt')
      const aTxt = entries.find(e => e.name === 'a.txt')!
      expect(aTxt.type).toBe('file')
      expect(aTxt.sizeBytes).toBe(5)
      expect(entries.find(e => e.name === '子目录')!.type).toBe('directory')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('readFile returns text for text files and flags binary content (null-byte sniff)', () => {
    const root = makeTempRoot()
    try {
      const dir = join(root, 'system-documents')
      mkdirSync(dir, { recursive: true })
      const textPath = join(dir, 'notes.md')
      writeFileSync(textPath, '# 计划\n正文', 'utf-8')
      const pngPath = join(dir, 'logo.png')
      writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      const binPath = join(dir, 'data.dat')
      writeFileSync(binPath, Buffer.from([0x68, 0x69, 0x00, 0x01])) // text-looking head with NUL
      const driver = makeDriver(root)
      const text = driver.readFile(textPath)
      expect(text.kind).toBe('text')
      expect(text.kind === 'text' && text.content).toBe('# 计划\n正文')
      expect(driver.readFile(pngPath).kind).toBe('binary')
      expect(driver.readFile(binPath).kind).toBe('binary')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('readFile refuses files over the 50MB ceiling as too_large (never reads them)', () => {
    const root = makeTempRoot()
    try {
      const dir = join(root, 'system-documents')
      mkdirSync(dir, { recursive: true })
      const big = join(dir, 'huge.txt')
      // ASCII 'a' so it WOULD be readable text if the ceiling were ignored.
      writeFileSync(big, Buffer.alloc(50 * 1024 * 1024 + 1, 0x61))
      const driver = makeDriver(root)
      const result = driver.readFile(big)
      expect(result.kind).toBe('too_large')
      expect(result.kind === 'too_large' && result.sizeBytes).toBe(50 * 1024 * 1024 + 1)
      expect(FOLDER_DRIVER_BOUNDS.readMaxBytes).toBe(50 * 1024 * 1024)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('folder search surface', () => {
  function buildTree(root: string): string {
    const dir = join(root, 'system-documents')
    mkdirSync(join(dir, '工作'), { recursive: true })
    mkdirSync(join(dir, '.hidden'), { recursive: true })
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    writeFileSync(join(dir, 'readme.md'), '普通说明文档', 'utf-8')
    writeFileSync(join(dir, '工作', '计划.md'), '第一行\n这里提到 launch 计划\n第三行', 'utf-8')
    writeFileSync(join(dir, '.hidden', 'secret.txt'), 'launch in hidden', 'utf-8')
    writeFileSync(join(dir, 'node_modules', 'dep.txt'), 'launch in deps', 'utf-8')
    writeFileSync(join(dir, 'logo.png'), Buffer.from([0x89, 0x50]))
    return dir
  }

  test('matches file names case-insensitively and text content with snippets', () => {
    const root = makeTempRoot()
    try {
      const dir = buildTree(root)
      const driver = makeDriver(root)
      const anchor = driver.connectedRoots([{ connectorId: 'folder-documents', status: 'connected' }])[0]!
      const hits = driver.searchSubtree(anchor, dir, '计划')
      expect(hits.map(h => h.relativePath)).toContain(join('工作', '计划.md'))
      const contentHits = driver.searchSubtree(anchor, dir, 'LAUNCH')
      const plan = contentHits.find(h => h.name === '计划.md')
      expect(plan?.matchKind).toBe('content')
      expect(plan?.snippet).toContain('launch 计划')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('skips dot-directories, node_modules and binary files', () => {
    const root = makeTempRoot()
    try {
      const dir = buildTree(root)
      const driver = makeDriver(root)
      const anchor = driver.connectedRoots([{ connectorId: 'folder-documents', status: 'connected' }])[0]!
      const hits = driver.searchSubtree(anchor, dir, 'launch')
      expect(hits.map(h => h.relativePath)).not.toContain(join('.hidden', 'secret.txt'))
      expect(hits.map(h => h.relativePath)).not.toContain(join('node_modules', 'dep.txt'))
      // PNG with no name/content match stays out.
      expect(hits.every(h => h.name !== 'logo.png')).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('honors the hit cap', () => {
    const root = makeTempRoot()
    try {
      const dir = join(root, 'system-downloads')
      mkdirSync(dir, { recursive: true })
      for (let i = 0; i < 30; i++) writeFileSync(join(dir, `launch-${i}.txt`), 'x')
      const driver = makeDriver(root)
      const anchor = driver.connectedRoots([{ connectorId: 'folder-downloads', status: 'connected' }])[0]!
      const hits = driver.searchSubtree(anchor, dir, 'launch')
      expect(hits).toHaveLength(FOLDER_DRIVER_BOUNDS.searchMaxHits)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a vanished subtree degrades to zero hits (never throws)', () => {
    const root = makeTempRoot()
    try {
      const driver = makeDriver(root)
      const anchor = driver.connectedRoots([{ connectorId: 'folder-downloads', status: 'connected' }])[0]!
      expect(driver.searchSubtree(anchor, join(anchor.root, 'gone'), 'x')).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
