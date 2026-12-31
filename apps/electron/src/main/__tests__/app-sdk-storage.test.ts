import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AppSdkStorage, AppSdkStorageError, detectImageMimeType, STORAGE_MAX_PAYLOAD_CHARS, STORAGE_MAX_TOTAL_BYTES,
  STORAGE_MAX_WRITE_BYTES, type AppSdkStorageOptions, type StorageIo,
} from '../app-sdk-storage'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const sandbox = (dir: string, options: Partial<AppSdkStorageOptions> = {}) => {
  const root = join(realpathSync(dir), 'data', 'sdk-storage')
  return new AppSdkStorage({ root, ...options })
}
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'polo-sdk-storage-')); roots.push(dir); return dir }
const code = async (call: Promise<unknown>) => {
  try { await call; return 'resolved' } catch (error) { expect(error).toBeInstanceOf(AppSdkStorageError); return (error as AppSdkStorageError).code }
}

describe('app-sdk-storage: UTF-8 text sandbox', () => {
  test('write/read round-trips CJK and emoji, creates directories, and reports usage and limits', async () => {
    const dir = temp()
    const storage = sandbox(dir)
    expect(await storage.info()).toEqual({ usedBytes: 0, fileCount: 0, limits: { maxWriteBytes: STORAGE_MAX_WRITE_BYTES, maxTotalBytes: STORAGE_MAX_TOTAL_BYTES } })
    const text = '你好，世界 😀 \u{1F680}\nline2 ¼ \\"quoted\\" <tag>'
    const written = await storage.write('saves/slot-1/notes.txt', text)
    expect(written).toEqual({ path: 'saves/slot-1/notes.txt', bytes: Buffer.byteLength(text, 'utf8'), modifiedAt: expect.any(Number) })
    expect(existsSync(join(dir, 'data', 'sdk-storage', 'saves', 'slot-1', 'notes.txt'))).toBe(true)
    expect(await storage.read('saves/slot-1/notes.txt')).toEqual({ text, modifiedAt: written.modifiedAt, bytes: Buffer.byteLength(text, 'utf8') })
    expect(await storage.info()).toEqual({ usedBytes: Buffer.byteLength(text, 'utf8'), fileCount: 1, limits: { maxWriteBytes: STORAGE_MAX_WRITE_BYTES, maxTotalBytes: STORAGE_MAX_TOTAL_BYTES } })
    // An empty file is valid text.
    expect(await storage.write('empty.txt', '')).toMatchObject({ bytes: 0 })
    expect(await storage.read('empty.txt')).toEqual({ text: '', modifiedAt: expect.any(Number), bytes: 0 })
    // Overwrite keeps one file.
    await storage.write('saves/slot-1/notes.txt', '短')
    expect(await storage.read('saves/slot-1/notes.txt')).toMatchObject({ text: '短', bytes: 3 })
    expect(await storage.info()).toMatchObject({ usedBytes: 3, fileCount: 2 })
    // A byte-order mark added by an external editor is not part of the text.
    writeFileSync(join(dir, 'data', 'sdk-storage', 'bom.txt'), '\ufeffhi')
    expect(await storage.read('bom.txt')).toEqual({ text: 'hi', modifiedAt: expect.any(Number), bytes: 5 })
  })

  test('list returns direct children sorted by path, with directories at zero bytes and temp files hidden', async () => {
    const dir = temp()
    const storage = sandbox(dir)
    expect(await storage.list('')).toEqual({ entries: [] })
    await storage.write('zeta.txt', 'zz')
    await storage.write('Alpha/one.txt', 'a')
    await storage.write('alpha.txt', 'a')
    await storage.write('中文 目录/文件.json', '{"你好":1}')
    await storage.write('a/b/c/d/e/f/g/deep.txt', 'x')
    expect((await storage.list('')).entries.map(entry => entry.path)).toEqual(['Alpha', 'a', 'alpha.txt', 'zeta.txt', '中文 目录'])
    expect(await storage.list('Alpha')).toEqual({ entries: [{ path: 'one.txt', kind: 'file', bytes: 1, modifiedAt: expect.any(Number) }] })
    expect(await storage.list('中文 目录')).toEqual({ entries: [{ path: '文件.json', kind: 'file', bytes: Buffer.byteLength('{"你好":1}'), modifiedAt: expect.any(Number) }] })
    expect(await storage.list('a/b/c/d/e/f/g')).toEqual({ entries: [{ path: 'deep.txt', kind: 'file', bytes: 1, modifiedAt: expect.any(Number) }] })
    const root = await storage.list('')
    expect(root.entries.find(entry => entry.path === 'Alpha')).toMatchObject({ kind: 'dir', bytes: 0 })
    expect(root.entries.find(entry => entry.path === 'zeta.txt')).toMatchObject({ kind: 'file', bytes: 2 })
    // A stranded temp file and a stray dot file are invisible to the App.
    writeFileSync(join(dir, 'data', 'sdk-storage', '.polo-tmp-stranded'), 'pending')
    writeFileSync(join(dir, 'data', 'sdk-storage', '.DS_Store'), 'junk')
    expect((await storage.list('')).entries.map(entry => entry.path)).not.toContain('.polo-tmp-stranded')
    expect((await storage.info())).toMatchObject({ usedBytes: 5 + Buffer.byteLength('{"你好":1}'), fileCount: 5 })
  })

  test('remove deletes files and non-empty directories; the root and missing paths are not removable', async () => {
    const dir = temp()
    const storage = sandbox(dir)
    await storage.write('a/b.txt', 'x'); await storage.write('a/c/d.txt', 'yy'); await storage.write('keep.txt', 'z')
    expect(await storage.remove('a/b.txt')).toEqual({ path: 'a/b.txt' })
    expect(await storage.remove('a/c')).toEqual({ path: 'a/c' })
    expect(existsSync(join(dir, 'data', 'sdk-storage', 'a', 'c'))).toBe(false)
    expect(await storage.remove('a')).toEqual({ path: 'a' })
    expect((await storage.list('')).entries.map(entry => entry.path)).toEqual(['keep.txt'])
    expect(await code(storage.remove('a'))).toBe('storage_not_found')
    expect(await code(storage.remove('missing.txt'))).toBe('storage_not_found')
    for (const path of ['', '.', '/']) expect(await code(storage.remove(path as string))).toBe('storage_path_invalid')
    expect(await storage.read('keep.txt')).toMatchObject({ text: 'z' })
  })

  test('a failed write keeps the previous content and leaves no debris behind', async () => {
    const dir = temp()
    let failRename = false, failOpen = false, failAfterWrite = false
    const io: Partial<StorageIo> = {
      rename: async (from, to) => {
        if (failRename) { failRename = false; throw Object.assign(new Error('EIO'), { code: 'EIO' }) }
        return (await import('node:fs/promises')).rename(from, to)
      },
      open: async (path, flags, mode) => {
        if (failOpen) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        const handle = await (await import('node:fs/promises')).open(path, flags, mode)
        if (failAfterWrite && typeof flags === 'string' && flags.includes('x')) {
          return { readFile: () => handle.readFile(), sync: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }) }, writeFile: data => handle.writeFile(data), close: () => handle.close() }
        }
        return handle
      },
    }
    const storage = sandbox(dir, { io })
    await storage.write('state.json', '{"version":1}')
    // 1. The rename fails after the temp file was fully written.
    failRename = true
    expect(await code(storage.write('state.json', '{"version":2}'))).toBe('storage_io_failed')
    expect(await storage.read('state.json')).toMatchObject({ text: '{"version":1}' })
    expect(readdirSync(join(dir, 'data', 'sdk-storage'))).toEqual(['state.json'])
    // 2. The temp file cannot be created.
    failOpen = true
    expect(await code(storage.write('state.json', '{"version":3}'))).toBe('storage_io_failed')
    failOpen = false
    expect(await storage.read('state.json')).toMatchObject({ text: '{"version":1}' })
    // 3. The temp write itself fails mid-way.
    failAfterWrite = true
    expect(await code(storage.write('state.json', '{"version":4}'))).toBe('storage_io_failed')
    failAfterWrite = false
    expect(await storage.read('state.json')).toMatchObject({ text: '{"version":1}' })
    expect(readdirSync(join(dir, 'data', 'sdk-storage'))).toEqual(['state.json'])
    // The next healthy write succeeds and replaces the content in one step.
    await storage.write('state.json', '{"version":5}')
    expect(await storage.read('state.json')).toMatchObject({ text: '{"version":5}' })
  })

  test('path traversal, absolute, backslash, dotted and malformed paths are rejected before any file is touched', async () => {
    const dir = temp()
    const storage = sandbox(dir)
    await storage.write('inside.txt', 'i')
    writeFileSync(join(dir, 'outside.txt'), 'outside')
    const bad = ['..', '../outside.txt', 'a/../../outside.txt', '/etc/hosts', `${dir}/outside.txt`, '..\\outside.txt', 'a\\..\\..\\outside.txt', '.', './inside.txt',
      'a/./b', 'a//b', 'a/', '/a', '', '.hidden', 'a/.env', 'C:/x', 'c:', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\u0000b', 'a\u001fb', 'a\u007fb',
      'x'.repeat(129), ['1', '2', '3', '4', '5', '6', '7', '8', '9'].join('/'), 'x'.repeat(513), 42 as unknown as string, null as unknown as string]
    for (const path of bad) {
      expect(await code(storage.read(path))).toBe('storage_path_invalid')
      expect(await code(storage.write(path, 'x'))).toBe('storage_path_invalid')
      expect(await code(storage.remove(path))).toBe('storage_path_invalid')
      expect(await code(storage.reveal(path, () => {}))).toBe('storage_path_invalid')
    }
    // The boundary of the rule itself: 8 segments and 512 characters are accepted, one more is not.
    expect(await storage.write('1/2/3/4/5/6/7/8', 'x')).toMatchObject({ bytes: 1 })
    expect(await code(storage.write('1/2/3/4/5/6/7/8/9', 'x'))).toBe('storage_path_invalid')
    const edge = ['x'.repeat(128), 'x'.repeat(128), 'x'.repeat(128), 'x'.repeat(125)].join('/')
    expect(await storage.write(edge, 'x')).toMatchObject({ path: edge })
    expect(await code(storage.write(edge + 'x', 'x'))).toBe('storage_path_invalid')
    expect(await code(storage.list('..'))).toBe('storage_path_invalid')
    expect(await code(storage.list('a/./b'))).toBe('storage_path_invalid')
    expect(readFileSync(join(dir, 'outside.txt'), 'utf8')).toBe('outside')
    expect(readdirSync(dir).sort()).toEqual(['data', 'outside.txt'])
    // A file where a directory is needed is reported, never followed into.
    expect(await code(storage.read('inside.txt/child'))).toBe('storage_not_found')
    expect(await code(storage.list('inside.txt'))).toBe('storage_not_found')
    expect(await code(storage.write('inside.txt/child', 'x'))).toBe('storage_path_invalid')
    expect(await code(storage.read('missing/deeper/file.txt'))).toBe('storage_not_found')
  })

  test('a symlink anywhere in a path is refused, even when it points back inside the sandbox or would escape it', async () => {
    const dir = temp(), outside = temp()
    writeFileSync(join(outside, 'secret.txt'), 'SECRET')
    mkdirSync(join(outside, 'vault'), { recursive: true })
    writeFileSync(join(outside, 'vault', 'token.txt'), 'TOKEN')
    const storage = sandbox(dir)
    const root = join(dir, 'data', 'sdk-storage')
    await storage.write('real.txt', 'inside')
    symlinkSync(join(outside, 'secret.txt'), join(root, 'escape-file'))
    symlinkSync(join(outside, 'vault'), join(root, 'escape-dir'))
    symlinkSync(join(root, 'real.txt'), join(root, 'inside-link'))
    mkdirSync(join(root, 'dir'))
    symlinkSync(join(outside, 'vault'), join(root, 'dir', 'nested-escape'))
    for (const path of ['escape-file', 'escape-dir', 'escape-dir/token.txt', 'inside-link', 'dir/nested-escape', 'dir/nested-escape/token.txt']) {
      expect(await code(storage.read(path))).toBe('storage_path_invalid')
      expect(await code(storage.write(path, 'overwritten'))).toBe('storage_path_invalid')
      expect(await code(storage.remove(path))).toBe('storage_path_invalid')
      expect(await code(storage.reveal(path, () => {}))).toBe('storage_path_invalid')
    }
    // Nothing outside was read, written or deleted; links are invisible to list and usage.
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('SECRET')
    expect(existsSync(join(outside, 'vault', 'token.txt'))).toBe(true)
    expect((await storage.list('')).entries.map(entry => entry.path)).toEqual(['dir', 'real.txt'])
    expect((await storage.list('dir')).entries).toEqual([])
    expect(await storage.info()).toMatchObject({ usedBytes: 6, fileCount: 1 })
    expect(await storage.read('real.txt')).toMatchObject({ text: 'inside' })
    // The sandbox root itself must be a real directory, not a link planted in the App data dir.
    rmSync(root, { recursive: true, force: true })
    symlinkSync(join(outside, 'vault'), root)
    expect(await code(storage.read('x'))).toBe('storage_unavailable')
    expect(await code(storage.write('token.txt', 'x'))).toBe('storage_unavailable')
    expect(readFileSync(join(outside, 'vault', 'token.txt'), 'utf8')).toBe('TOKEN')
    // Ancestors of the sandbox may be symlinks (macOS /var, relocated user data).
    const linked = temp(), target = temp()
    symlinkSync(target, join(linked, 'alias'))
    const viaLink = new AppSdkStorage({ root: join(linked, 'alias', 'sdk-storage') })
    await viaLink.write('ok.txt', 'through an ancestor link')
    expect(readFileSync(join(target, 'sdk-storage', 'ok.txt'), 'utf8')).toBe('through an ancestor link')
  })

  test('the single-write limit and the IPC payload guard reject oversize content before it reaches the disk', async () => {
    const dir = temp()
    const storage = sandbox(dir, { limits: { maxWriteBytes: 100, maxPayloadChars: 60 } })
    expect(await storage.write('ok.txt', '好'.repeat(33))).toMatchObject({ bytes: 99 })
    expect(await code(storage.write('big.txt', 'x'.repeat(101)))).toBe('storage_too_large')
    // 61 characters is over the payload guard even though its UTF-8 size would be measured next.
    expect(await code(storage.write('payload.txt', 'x'.repeat(61)))).toBe('storage_too_large')
    // UTF-8 bytes decide the limit, not JavaScript characters: 34 CJK characters are 102 bytes.
    expect(await code(storage.write('cjk.txt', '好'.repeat(34)))).toBe('storage_too_large')
    expect((await storage.list('')).entries.map(entry => entry.path)).toEqual(['ok.txt'])
    // The production guard never measures a string that cannot fit anyway.
    const huge = sandbox(dir, { io: { open: async () => { throw new Error('must not open') } } })
    expect(await code(huge.write('huge.txt', 'x'.repeat(STORAGE_MAX_PAYLOAD_CHARS + 1)))).toBe('storage_too_large')
    expect(await code(huge.write('huge.txt', 'x'.repeat(STORAGE_MAX_WRITE_BYTES + 1)))).toBe('storage_too_large')
    // A file larger than the read limit (placed externally) is refused instead of buffered.
    writeFileSync(join(dir, 'data', 'sdk-storage', 'external.txt'), 'x'.repeat(101))
    expect(await code(storage.read('external.txt'))).toBe('storage_too_large')
    // Content must be a JS string that encodes losslessly to UTF-8.
    for (const content of ['lone \ud800', 'lone \udc00', 42 as unknown as string, null as unknown as string, undefined as unknown as string]) {
      expect(await code(storage.write('bad.txt', content))).toBe('invalid_request')
    }
  })

  test('the total limit counts the sum of file sizes, is recomputed on every write and is freed by shrinking or removal', async () => {
    const dir = temp()
    const storage = sandbox(dir, { limits: { maxTotalBytes: 100 } })
    await storage.write('a.txt', 'x'.repeat(60))
    await storage.write('nested/b.txt', 'x'.repeat(40))
    expect(await storage.info()).toMatchObject({ usedBytes: 100, fileCount: 2 })
    // Exactly at the limit: replacing a.txt with content of the same size does not count it twice.
    await storage.write('a.txt', 'y'.repeat(60))
    expect(await storage.read('a.txt')).toMatchObject({ text: 'y'.repeat(60) })
    // One byte over fails and keeps the previous content.
    expect(await code(storage.write('a.txt', 'z'.repeat(61)))).toBe('storage_limit_exceeded')
    expect(await storage.read('a.txt')).toMatchObject({ text: 'y'.repeat(60) })
    expect(await code(storage.write('new/c.txt', 'x'))).toBe('storage_limit_exceeded')
    expect(existsSync(join(dir, 'data', 'sdk-storage', 'new', 'c.txt'))).toBe(false)
    expect(await code(storage.write('nested/b.txt', 'x'.repeat(41)))).toBe('storage_limit_exceeded')
    // Shrinking frees quota for another file.
    await storage.write('a.txt', 'y'.repeat(50))
    await storage.write('new/c.txt', 'x')
    expect(await storage.info()).toMatchObject({ usedBytes: 91, fileCount: 3 })
    await storage.remove('nested')
    await storage.write('d.txt', 'x'.repeat(40))
    expect(await storage.info()).toMatchObject({ usedBytes: 91, fileCount: 3 })
    // Temp files and dot files are not App data and never count.
    writeFileSync(join(dir, 'data', 'sdk-storage', '.polo-tmp-x'), 'x'.repeat(1000))
    expect(await storage.info()).toMatchObject({ usedBytes: 91, fileCount: 3 })
    // A full disk is a limit, not an arbitrary I/O failure.
    const full = sandbox(dir, { io: { open: async () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }) } } })
    expect(await code(full.write('a.txt', 'x'))).toBe('storage_limit_exceeded')
  })

  test('errors map to stable codes, and messages never leak an absolute path', async () => {
    const dir = temp()
    const messages: string[] = []
    const collect = async (call: Promise<unknown>) => { try { await call } catch (error) { messages.push(String((error as Error).message)); return (error as AppSdkStorageError).code } return 'resolved' }
    const storage = sandbox(dir)
    await storage.write('dir/file.txt', 'x')
    await storage.write('plain.txt', 'x')
    mkdirSync(join(dir, 'data', 'sdk-storage', 'dir', 'empty'))
    writeFileSync(join(dir, 'data', 'sdk-storage', 'binary.bin'), Buffer.from([0xff, 0xfe, 0xfd, 0x00, 0x80]))
    expect(await collect(storage.read('missing.txt'))).toBe('storage_not_found')
    expect(await collect(storage.read('dir'))).toBe('storage_not_found')
    expect(await collect(storage.list('missing'))).toBe('storage_not_found')
    expect(await collect(storage.reveal('missing', () => {}))).toBe('storage_not_found')
    expect(await collect(storage.write('dir', 'x'))).toBe('storage_path_invalid')
    expect(await collect(storage.write('dir/empty', 'x'))).toBe('storage_path_invalid')
    expect(await collect(storage.read('binary.bin'))).toBe('storage_io_failed')
    expect(await collect(storage.reveal('dir/empty', () => {}))).toBe('resolved')
    // Arbitrary I/O failures（注入 io 错误，平台中立）。
    const broken = sandbox(dir, { io: { readdir: async () => { throw Object.assign(new Error(`/private/${dir}/secret`), { code: 'EIO' }) } } })
    expect(await collect(broken.info())).toBe('storage_io_failed')
    const denied = sandbox(dir, { io: { open: async () => { throw Object.assign(new Error(`open ${dir}/x`), { code: 'EACCES' }) } } })
    expect(await collect(denied.read('plain.txt'))).toBe('storage_io_failed')
    const vanished = sandbox(dir, { io: { rename: async () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }) } } })
    expect(await collect(vanished.write('plain.txt', 'y'))).toBe('storage_not_found')
    for (const message of messages) {
      expect(message).not.toContain(dir)
      expect(message).not.toContain(tmpdir())
      expect(message).not.toContain('/Users')
    }
    expect(messages[0]).toBe('storage_not_found: ENOENT [missing.txt]')
  })

  // CNB runner（linux 容器）以 root 跑（-u root）：chmod 0o500 对 root 不生效，「不可写根→storage_unavailable」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  test.skipIf(process.getuid?.() === 0)('unavailable root (chmod 0o500) → storage_unavailable', async () => {
    const blocked = temp()
    chmodSync(blocked, 0o500)
    try {
      const call = sandbox(blocked).info()
      try { await call; throw new Error('resolved') } catch (error) { expect((error as AppSdkStorageError).code).toBe('storage_unavailable') }
    } finally { chmodSync(blocked, 0o700) }
  })

  test('reveal hands the verified physical path to the file manager', async () => {
    const dir = temp()
    const shown: string[] = []
    const storage = sandbox(dir)
    await storage.write('a/b.txt', 'x')
    expect(await storage.reveal('a/b.txt', path => shown.push(path))).toEqual({ path: 'a/b.txt' })
    await storage.reveal('a', path => shown.push(path))
    expect(shown).toEqual([join(realpathSync(dir), 'data', 'sdk-storage', 'a', 'b.txt'), join(realpathSync(dir), 'data', 'sdk-storage', 'a')])
    expect(await code(storage.reveal('gone', () => { throw new Error('must not be called') }))).toBe('storage_not_found')
  })

  test('info reuses the total within one document generation and recomputes after a write or a new generation', async () => {
    const dir = temp()
    let walks = 0
    const real = (await import('node:fs/promises')).readdir
    const storage = sandbox(dir, { io: { readdir: ((...args: Parameters<typeof real>) => { walks++; return real(...args) }) as typeof real } })
    await storage.info('doc:0'); expect(walks).toBe(1)
    await storage.info('doc:0'); expect(walks).toBe(1)
    await storage.info('doc:1'); expect(walks).toBe(2)
    await storage.info(); expect(walks).toBe(3)
    await storage.write('a.txt', 'x')
    await storage.info('doc:0'); expect(walks).toBeGreaterThan(4)
    expect(await storage.info('doc:0')).toMatchObject({ usedBytes: 1, fileCount: 1 })
    await storage.remove('a.txt')
    expect(await storage.info('doc:0')).toMatchObject({ usedBytes: 0, fileCount: 0 })
  })

  test('a sandbox removed on disk is recreated, stranded temp files are swept once old, and Windows reserved names are refused only on Windows', async () => {
    const dir = temp()
    let now = Date.now()
    const storage = sandbox(dir, { now: () => now })
    await storage.write('a.txt', 'first')
    rmSync(join(dir, 'data'), { recursive: true, force: true })
    await storage.write('b.txt', 'second')
    expect(await storage.read('b.txt')).toMatchObject({ text: 'second' })
    expect(await code(storage.read('a.txt'))).toBe('storage_not_found')
    const root = join(dir, 'data', 'sdk-storage')
    writeFileSync(join(root, '.polo-tmp-fresh'), 'x')
    const old = new Date(now - 25 * 60 * 60 * 1000)
    writeFileSync(join(root, '.polo-tmp-stale'), 'x')
    const { utimesSync } = await import('node:fs')
    utimesSync(join(root, '.polo-tmp-stale'), old, old)
    await storage.info()
    expect(existsSync(join(root, '.polo-tmp-stale'))).toBe(false)
    expect(existsSync(join(root, '.polo-tmp-fresh'))).toBe(true)
    const darwin = sandbox(dir, { platform: 'darwin' }), win32 = sandbox(dir, { platform: 'win32' })
    expect(await darwin.write('nul/aux/con.txt', 'x')).toMatchObject({ bytes: 1 })
    expect(await code(win32.write('NUL', 'x'))).toBe('storage_path_invalid')
    expect(await code(win32.write('aux.txt', 'x'))).toBe('storage_path_invalid')
    expect(await code(win32.write('com1/COM9/lpt9/prn', 'x'))).toBe('storage_path_invalid')
    expect(await code(win32.write('trailing.', 'x'))).toBe('storage_path_invalid')
    expect(await code(win32.write('trailing ', 'x'))).toBe('storage_path_invalid')
    expect(await code(win32.read('console.txt'))).toBe('storage_not_found')
  })

  test('POO-250: writeBytes/readBytes round-trip atomically, detect MIME by magic bytes, enforce limits and symlink guards', async () => {
    const dir = temp()
    const storage = sandbox(dir, { limits: { maxTotalBytes: 2048 } })
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const gif = new TextEncoder().encode('GIF89a\x01\x00')
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50])
    const svg = new TextEncoder().encode('  <svg xmlns="http://www.w3.org/2000/svg"></svg>')
    const unknown = new Uint8Array([0x01, 0x02, 0x03, 0x04])

    expect(detectImageMimeType(png)).toBe('image/png')
    expect(detectImageMimeType(jpeg)).toBe('image/jpeg')
    expect(detectImageMimeType(gif)).toBe('image/gif')
    expect(detectImageMimeType(webp)).toBe('image/webp')
    expect(detectImageMimeType(svg)).toBe('image/svg+xml')
    expect(detectImageMimeType(unknown)).toBeUndefined()

    // Write & read PNG with wrong extension: MIME comes strictly from magic bytes.
    const written = await storage.writeBytes('assets/cover.bin', png)
    expect(written).toMatchObject({ path: 'assets/cover.bin', bytes: png.byteLength })
    const readPng = await storage.readBytes('assets/cover.bin')
    expect(readPng).toMatchObject({
      base64: png.toString('base64'),
      mimeType: 'image/png',
      bytes: png.byteLength,
    })

    // Unknown magic bytes omit mimeType.
    await storage.writeBytes('assets/raw.dat', unknown)
    const readUnknown = await storage.readBytes('assets/raw.dat')
    expect(readUnknown.mimeType).toBeUndefined()
    expect(readUnknown.bytes).toBe(4)

    // Quota accounted for binary files.
    expect((await storage.info()).usedBytes).toBe(png.byteLength + 4)
    expect(await code(storage.writeBytes('assets/too-big-quota.png', new Uint8Array(2048)))).toBe('storage_limit_exceeded')

    // 8 MiB single binary limit enforced.
    const bigStorage = sandbox(temp())
    expect(await code(bigStorage.writeBytes('assets/over8m.png', new Uint8Array(8 * 1024 * 1024 + 1)))).toBe('storage_too_large')

    // Path traversal and symlinks refused.
    expect(await code(storage.writeBytes('../escape.png', png))).toBe('storage_path_invalid')
    const outside = join(dir, 'outside.png')
    writeFileSync(outside, png)
    symlinkSync(outside, join(dir, 'data', 'sdk-storage', 'assets', 'link.png'))
    expect(await code(storage.readBytes('assets/link.png'))).toBe('storage_path_invalid')

    // requireImageMagic enforces magic-byte image whitelist and declared MIME consistency.
    expect(await code(storage.writeBytes('assets/bad.png', unknown, { requireImageMagic: true }))).toBe('invalid_request')
    expect(await code(storage.writeBytes('assets/forged.jpg', png, { requireImageMagic: true, expectedMimeType: 'image/jpeg' }))).toBe('invalid_request')
    expect(await storage.writeBytes('assets/ok.jpg', jpeg, { requireImageMagic: true, expectedMimeType: 'image/jpg' })).toMatchObject({ path: 'assets/ok.jpg', bytes: jpeg.byteLength })
    expect(await storage.writeBytes('assets/ok.svg', svg, { requireImageMagic: true, expectedMimeType: 'image/svg+xml' })).toMatchObject({ path: 'assets/ok.svg', bytes: svg.byteLength })
  })
})
