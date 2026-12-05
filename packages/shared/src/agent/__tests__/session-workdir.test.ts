import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, mkdir, rm, symlink, writeFile, readFile, readdir, stat, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  SessionWorkdirError,
  openSessionWorkdir,
  resolveSessionWorkdirPath,
  readSessionWorkdirFile,
  writeSessionWorkdirFile,
  collectSessionWorkdirFiles,
  sessionWorkdirPathContains,
  type SessionWorkdir,
  type SessionWorkdirErrorCode,
} from '../session-workdir.ts';

let base: string;
let rootPath: string; // the RAW path handed to openSessionWorkdir
let workdir: SessionWorkdir;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'polo-session-workdir-'));
  rootPath = path.join(base, 'workdir');
  await mkdir(rootPath, { recursive: true });
  workdir = await openSessionWorkdir(rootPath);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const expectWorkdirError = async (promise: Promise<unknown>, code: SessionWorkdirErrorCode) => {
  let caught: unknown = undefined;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SessionWorkdirError);
  expect((caught as SessionWorkdirError | undefined)?.code).toBe(code);
};

describe('openSessionWorkdir', () => {
  it('rejects a missing root with working_directory_unavailable and creates nothing', async () => {
    const missing = path.join(base, 'does-not-exist');
    await expectWorkdirError(openSessionWorkdir(missing), 'working_directory_unavailable');
    // Fail-closed: opening never creates the directory.
    expect(existsSync(missing)).toBe(false);
  });

  it('rejects an empty and a null working directory', async () => {
    await expectWorkdirError(openSessionWorkdir(''), 'working_directory_unavailable');
    await expectWorkdirError(openSessionWorkdir(null), 'working_directory_unavailable');
    await expectWorkdirError(openSessionWorkdir(undefined), 'working_directory_unavailable');
  });

  it('rejects a root that is a file, not a directory', async () => {
    const filePath = path.join(base, 'not-a-dir');
    await writeFile(filePath, 'x');
    await expectWorkdirError(openSessionWorkdir(filePath), 'working_directory_unavailable');
  });

  it('realpaths the root (macOS /tmp → /private/tmp spelling is normalized)', async () => {
    // tmpdir() on macOS is itself reached through a symlink (/var → /private/var),
    // so this asserts the stored root is the real path.
    const realRoot = await realpath(rootPath);
    expect(workdir.root).toBe(realRoot);
  });
});

describe('resolveSessionWorkdirPath', () => {
  it('resolves relative and in-root absolute paths identically', async () => {
    await mkdir(path.join(rootPath, 'assets'), { recursive: true });
    const viaRelative = await resolveSessionWorkdirPath(workdir, 'assets/img.png', { mustExist: false, kind: 'file' });
    const viaAbsolute = await resolveSessionWorkdirPath(workdir, path.join(rootPath, 'assets', 'img.png'), { mustExist: false, kind: 'file' });
    expect(viaRelative.absolutePath).toBe(viaAbsolute.absolutePath);
    expect(viaRelative.relativePath).toBe('assets/img.png');
    expect(viaRelative.absolutePath).toBe(path.join(workdir.root, 'assets', 'img.png'));
  });

  it('treats "." and "" as the workdir root for dir intent', async () => {
    const viaDot = await resolveSessionWorkdirPath(workdir, '.', { mustExist: true, kind: 'dir' });
    const viaEmpty = await resolveSessionWorkdirPath(workdir, '', { mustExist: true, kind: 'dir' });
    expect(viaDot.absolutePath).toBe(workdir.root);
    expect(viaEmpty.relativePath).toBe('');
  });

  it('rejects .. escapes, root-external absolute paths and ~ outside the root', async () => {
    await expectWorkdirError(
      resolveSessionWorkdirPath(workdir, 'assets/../../escape.txt', { mustExist: false, kind: 'file' }),
      'path_outside_working_directory',
    );
    await expectWorkdirError(
      resolveSessionWorkdirPath(workdir, path.join(base, 'sibling-escape.txt'), { mustExist: false, kind: 'file' }),
      'path_outside_working_directory',
    );
    await expectWorkdirError(
      resolveSessionWorkdirPath(workdir, '/etc/passwd', { mustExist: true, kind: 'file' }),
      'path_outside_working_directory',
    );
    // `~` expands to the home directory, which is outside the temp root.
    await expectWorkdirError(
      resolveSessionWorkdirPath(workdir, '~/polo-escape.txt', { mustExist: false, kind: 'file' }),
      'path_outside_working_directory',
    );
    await expectWorkdirError(
      resolveSessionWorkdirPath(workdir, '~', { mustExist: true, kind: 'dir' }),
      'path_outside_working_directory',
    );
  });

  it('rejects a sibling whose name merely shares a prefix (/a/b vs /a/bc)', async () => {
    const sibling = path.join(base, 'wkc'); // NOT the root (root = base/workdir)
    await mkdir(sibling, { recursive: true });
    await expectWorkdirError(
      resolveSessionWorkdirPath(workdir, path.join(sibling, 'steal.txt'), { mustExist: false, kind: 'file' }),
      'path_outside_working_directory',
    );
    await expectWorkdirError(
      resolveSessionWorkdirPath(workdir, '../wkc/steal.txt', { mustExist: false, kind: 'file' }),
      'path_outside_working_directory',
    );
  });

  it('accepts the same directory reached through a symlinked root spelling (/tmp → /private/tmp)', async () => {
    const aliasRoot = path.join(base, 'alias-to-workdir');
    await symlink(rootPath, aliasRoot);
    const viaAlias = await openSessionWorkdir(aliasRoot);
    const resolved = await resolveSessionWorkdirPath(viaAlias, path.join(aliasRoot, 'asset.png'), { mustExist: false, kind: 'file' });
    // The absolute result is anchored at the REAL root, not the alias spelling.
    expect(resolved.absolutePath).toBe(path.join(workdir.root, 'asset.png'));
    expect(resolved.relativePath).toBe('asset.png');
  });

  it('rejects reads and writes through a symlink pointing outside, allows symlinks inside', async () => {
    const outsideDir = path.join(base, 'outside');
    await mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await writeFile(outsideFile, 'secret');

    // File symlink → outside: read rejected.
    const fileLinkOutside = path.join(rootPath, 'bad-file-link');
    await symlink(outsideFile, fileLinkOutside);
    await expectWorkdirError(
      readSessionWorkdirFile(workdir, 'bad-file-link', 1024),
      'path_outside_working_directory',
    );

    // Dir symlink → outside: write into it rejected.
    const dirLinkOutside = path.join(rootPath, 'bad-dir-link');
    await symlink(outsideDir, dirLinkOutside);
    await expectWorkdirError(
      writeSessionWorkdirFile(workdir, path.join('bad-dir-link', 'payload.txt'), new Uint8Array([1])),
      'path_outside_working_directory',
    );

    // Dangling symlink (target cannot be proven inside) fails closed.
    const dangling = path.join(rootPath, 'dangling-link');
    await symlink(path.join(outsideDir, 'not-created.txt'), dangling);
    await expectWorkdirError(
      writeSessionWorkdirFile(workdir, 'dangling-link', new Uint8Array([1])),
      'path_outside_working_directory',
    );

    // Symlink pointing INSIDE the root: read allowed.
    const insideDir = path.join(rootPath, 'real-dir');
    await mkdir(insideDir, { recursive: true });
    const insideFile = path.join(insideDir, 'ok.txt');
    await writeFile(insideFile, 'inside');
    const dirLinkInside = path.join(rootPath, 'good-dir-link');
    await symlink(insideDir, dirLinkInside);
    const viaLink = await readSessionWorkdirFile(workdir, path.join('good-dir-link', 'ok.txt'), 1024);
    expect(new TextDecoder().decode(viaLink.data)).toBe('inside');
    expect(viaLink.bytes).toBe(6);
  });

  it('rejects writes whose intermediate directory is a symlink pointing outside', async () => {
    const outsideDir = path.join(base, 'outside-write');
    await mkdir(outsideDir, { recursive: true });
    const dirLink = path.join(rootPath, 'escape-dir');
    await symlink(outsideDir, dirLink);
    // Existing target file under the outside dir so the ancestor walk resolves the link.
    await writeFile(path.join(outsideDir, 'target.txt'), 'x');
    await expectWorkdirError(
      writeSessionWorkdirFile(workdir, path.join('escape-dir', 'target.txt'), new Uint8Array([1, 2, 3])),
      'path_outside_working_directory',
    );
    expect(existsSync(path.join(outsideDir, 'target.txt'))).toBe(true);
    expect(await readFile(path.join(outsideDir, 'target.txt'), 'utf8')).toBe('x');
  });

  it('reports path_not_found for missing mustExist paths and wrong kinds', async () => {
    await expectWorkdirError(
      resolveSessionWorkdirPath(workdir, 'missing.txt', { mustExist: true, kind: 'file' }),
      'path_not_found',
    );
    const filePath = path.join(rootPath, 'plain.txt');
    await writeFile(filePath, 'data');
    await expectWorkdirError(
      resolveSessionWorkdirPath(workdir, 'plain.txt', { mustExist: true, kind: 'dir' }),
      'path_not_found',
    );
    await expectWorkdirError(readSessionWorkdirFile(workdir, 'missing.txt', 1024), 'path_not_found');
  });

  it('still reads a final-component file symlink INSIDE the root (O_NOFOLLOW applies to the resolved path, not the user path)', async () => {
    // The read hardening (O_NOFOLLOW + fstat identity check, review P2-4) must
    // not break legitimate inside-root aliases: resolution rewrites the path
    // to the real target BEFORE the hardened open, so the final component the
    // syscall sees is a regular file.
    const target = path.join(rootPath, 'real.txt');
    await writeFile(target, 'via link', 'utf8');
    await symlink(target, path.join(rootPath, 'alias.txt'));
    const viaLink = await readSessionWorkdirFile(workdir, 'alias.txt', 1024);
    expect(new TextDecoder().decode(viaLink.data)).toBe('via link');
  });

  it('still writes through an aliased root spelling (the parent re-realpath check does not false-positive)', async () => {
    // macOS /tmp → /private/tmp style alias: opening through the alias and
    // writing must keep working now that the write re-realpaths the parent
    // before the temp write and the rename (review P2-4).
    const aliasRoot = path.join(base, 'alias-write-root');
    await symlink(rootPath, aliasRoot);
    const viaAlias = await openSessionWorkdir(aliasRoot);
    const result = await writeSessionWorkdirFile(viaAlias, path.join('nested', 'out.txt'), new TextEncoder().encode('ok'));
    expect(result.relativePath).toBe('nested/out.txt');
    expect(result.absolutePath).toBe(path.join(workdir.root, 'nested', 'out.txt'));
    expect(await readFile(path.join(rootPath, 'nested', 'out.txt'), 'utf8')).toBe('ok');
  });
});

describe('readSessionWorkdirFile / writeSessionWorkdirFile', () => {
  it('enforces the read byte limit with path_too_large', async () => {
    await writeFile(path.join(rootPath, 'big.bin'), Buffer.alloc(64, 7));
    await expectWorkdirError(readSessionWorkdirFile(workdir, 'big.bin', 63), 'path_too_large');
    const ok = await readSessionWorkdirFile(workdir, 'big.bin', 64);
    expect(ok.bytes).toBe(64);
  });

  it('enforces the write payload limit before touching the disk', async () => {
    await expectWorkdirError(
      writeSessionWorkdirFile(workdir, 'over.bin', new Uint8Array(10), { maxBytes: 9 }),
      'path_too_large',
    );
    expect(existsSync(path.join(rootPath, 'over.bin'))).toBe(false);
  });

  it('auto-creates missing parent directories and returns the workdir-relative path', async () => {
    const result = await writeSessionWorkdirFile(workdir, path.join('a', 'b', 'c.txt'), new TextEncoder().encode('hello'));
    expect(result.relativePath).toBe('a/b/c.txt');
    expect(result.bytes).toBe(5);
    expect(result.absolutePath).toBe(path.join(workdir.root, 'a', 'b', 'c.txt'));
    expect(await readFile(result.absolutePath, 'utf8')).toBe('hello');
  });

  it('replaces the target atomically (no temp files left behind)', async () => {
    const first = await writeSessionWorkdirFile(workdir, 'replace-me.txt', new TextEncoder().encode('first'));
    const second = await writeSessionWorkdirFile(workdir, 'replace-me.txt', new TextEncoder().encode('second-content'));
    expect(second.absolutePath).toBe(first.absolutePath);
    expect(await readFile(second.absolutePath, 'utf8')).toBe('second-content');
    const dirEntries = await readdir(rootPath);
    expect(dirEntries.filter(name => name.startsWith('replace-me.txt.tmp-'))).toEqual([]);
  });

  it('rejects writing the workdir root itself', async () => {
    await expectWorkdirError(
      writeSessionWorkdirFile(workdir, '', new Uint8Array([1])),
      'path_outside_working_directory',
    );
  });
});

describe('collectSessionWorkdirFiles', () => {
  it('skips dotfiles and symlinks (counted, not followed) and honors includeDir at the top level only', async () => {
    const proj = path.join(rootPath, 'proj');
    await mkdir(path.join(proj, 'design'), { recursive: true });
    await mkdir(path.join(proj, 'deep', 'nested'), { recursive: true });
    await mkdir(path.join(proj, 'sub'), { recursive: true });
    await mkdir(path.join(proj, 'node_modules'), { recursive: true });
    await writeFile(path.join(proj, 'a.txt'), 'a');
    await writeFile(path.join(proj, '.hidden.txt'), 'h');
    await writeFile(path.join(proj, 'design', 'd.txt'), 'd');
    await writeFile(path.join(proj, 'deep', 'nested', 'b.txt'), 'b');
    await writeFile(path.join(proj, 'sub', 'c.txt'), 'c');
    await writeFile(path.join(proj, 'node_modules', 'dep.txt'), 'n');
    await symlink(path.join(proj, 'a.txt'), path.join(proj, 'link-file.txt'));
    await symlink(path.join(proj, 'sub'), path.join(proj, 'link-dir'));

    const includeDirCalls: Array<{ relativeDir: string; isTopLevel: boolean }> = [];
    const result = await collectSessionWorkdirFiles(workdir, 'proj', {
      includeDir: (relativeDir, isTopLevel) => {
        includeDirCalls.push({ relativeDir, isTopLevel });
        // Skip lists only apply to TOP-LEVEL directory names (plan D12).
        if (!isTopLevel) return true;
        return !['design', 'verify', 'node_modules'].includes(relativeDir);
      },
      maxFiles: 500,
      maxFileBytes: 20 * 1024 * 1024,
      maxTotalBytes: 50 * 1024 * 1024,
    });

    const relativePaths = result.files.map(f => f.relativePath).sort();
    expect(relativePaths).toEqual(['proj/a.txt', 'proj/deep/nested/b.txt', 'proj/sub/c.txt']);
    // Symlinks counted, never followed (link-file AND link-dir).
    expect(result.skippedSymlinks).toBe(2);
    // includeDir is consulted per directory with its top-level flag.
    expect(includeDirCalls).toContainEqual({ relativeDir: '', isTopLevel: true });
    expect(includeDirCalls).toContainEqual({ relativeDir: 'design', isTopLevel: true });
    expect(includeDirCalls).toContainEqual({ relativeDir: 'deep', isTopLevel: true });
    expect(includeDirCalls).toContainEqual({ relativeDir: 'deep/nested', isTopLevel: false });
    expect(result.files.every(f => f.absolutePath.startsWith(workdir.root))).toBe(true);
  });

  it('reports an empty directory as zero files without throwing', async () => {
    await mkdir(path.join(rootPath, 'empty-proj'), { recursive: true });
    const result = await collectSessionWorkdirFiles(workdir, 'empty-proj', {
      includeDir: () => true,
      maxFiles: 10,
      maxFileBytes: 10,
      maxTotalBytes: 10,
    });
    expect(result.files).toEqual([]);
    expect(result.skippedSymlinks).toBe(0);
  });

  it('enforces maxFiles, maxFileBytes and maxTotalBytes independently', async () => {
    const proj = path.join(rootPath, 'limited');
    await mkdir(proj, { recursive: true });
    await writeFile(path.join(proj, 'one.txt'), '123456'); // 6 bytes
    await writeFile(path.join(proj, 'two.txt'), '123456'); // 6 bytes

    await expectWorkdirError(
      collectSessionWorkdirFiles(workdir, 'limited', {
        includeDir: () => true,
        maxFiles: 1,
        maxFileBytes: 100,
        maxTotalBytes: 100,
      }),
      'path_too_large',
    );
    await expectWorkdirError(
      collectSessionWorkdirFiles(workdir, 'limited', {
        includeDir: () => true,
        maxFiles: 10,
        maxFileBytes: 5,
        maxTotalBytes: 100,
      }),
      'path_too_large',
    );
    await expectWorkdirError(
      collectSessionWorkdirFiles(workdir, 'limited', {
        includeDir: () => true,
        maxFiles: 10,
        maxFileBytes: 100,
        maxTotalBytes: 10,
      }),
      'path_too_large',
    );

    const ok = await collectSessionWorkdirFiles(workdir, 'limited', {
      includeDir: () => true,
      maxFiles: 2,
      maxFileBytes: 6,
      maxTotalBytes: 12,
    });
    expect(ok.files).toHaveLength(2);
    expect(ok.files.reduce((sum, f) => sum + f.bytes, 0)).toBe(12);
  });

  it('rejects a collection root outside the workdir', async () => {
    await expectWorkdirError(
      collectSessionWorkdirFiles(workdir, '..', {
        includeDir: () => true,
        maxFiles: 10,
        maxFileBytes: 10,
        maxTotalBytes: 10,
      }),
      'path_outside_working_directory',
    );
  });
});

describe('sessionWorkdirPathContains (pure containment, win32 coverage)', () => {
  it('is case-insensitive on win32 and separator-aware', () => {
    expect(sessionWorkdirPathContains('C:\\Work\\wk', 'c:\\work\\wk\\a.png', { platform: 'win32' })).toBe(true);
    expect(sessionWorkdirPathContains('C:\\Work\\wk', 'C:\\Work\\wk', { platform: 'win32' })).toBe(true);
    // Sibling sharing a prefix must not pass.
    expect(sessionWorkdirPathContains('C:\\Work\\wk', 'C:\\Work\\wkc\\a.png', { platform: 'win32' })).toBe(false);
    expect(sessionWorkdirPathContains('C:\\Work\\wk', 'C:\\Work\\wk-other', { platform: 'win32' })).toBe(false);
    expect(sessionWorkdirPathContains('C:\\Work\\wk', 'C:\\other\\a.png', { platform: 'win32' })).toBe(false);
  });

  it('is case-sensitive on posix and never confused by prefix sharing', () => {
    expect(sessionWorkdirPathContains('/a/b', '/a/b/x')).toBe(true);
    expect(sessionWorkdirPathContains('/a/b', '/a/b')).toBe(true);
    expect(sessionWorkdirPathContains('/a/b', '/a/bc')).toBe(false);
    expect(sessionWorkdirPathContains('/a/b', '/a/bc/x')).toBe(false);
    expect(sessionWorkdirPathContains('/a/b', '/a/B/x')).toBe(false);
    expect(sessionWorkdirPathContains('/tmp/wk', '/private/tmp/wk/x')).toBe(false);
  });
});
