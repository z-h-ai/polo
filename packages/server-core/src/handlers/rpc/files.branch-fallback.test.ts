/**
 * POO-359 — the `file:read` handler's legacy-branch fallback (the glue in
 * `validateFilePathWithBranchFallback`).
 *
 * Covered:
 *  - a branch file that exists reads directly (no fallback involved);
 *  - a branch file MISSING locally but present on the ancestor session
 *    (via `branchFromSessionPath`) reads the ancestor's content;
 *  - missing everywhere still fails with the original ENOENT wording;
 *  - a sensitive ancestor candidate (.env) is refused — ENOENT, not the
 *    secret.
 *
 * Run per-file:
 * `bun test ./packages/server-core/src/handlers/rpc/files.branch-fallback.test.ts`
 */

import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

const routes = new Map<string, (ctx: unknown, ...args: unknown[]) => Promise<unknown>>()
const fakeServer = { handle: (channel: string, handler: (ctx: unknown, ...args: unknown[]) => Promise<unknown>) => { routes.set(channel, handler) } } as unknown as RpcServer
const fakeDeps = {
  platform: { logger: { debug() {}, info() {}, warn() {}, error() {} } },
} as unknown as HandlerDeps

const { registerFilesHandlers } = await import('./files')
registerFilesHandlers(fakeServer, fakeDeps)
const readHandler = routes.get(RPC_CHANNELS.file.READ)!
if (!readHandler) throw new Error('file:read handler not registered')

const ctx = { workspaceId: undefined, webContentsId: undefined }
const read = (path: string) => readHandler(ctx, path) as Promise<string>

// Fixture under the REAL home spelling (POO-304 pattern): allowedDirs here is
// [] (no windowManager), so containment is home ∪ temp — and a raw macOS
// /var/… spelling would reject realpaths under /private/var/….
const fixtureRoot = join(realpathSync.native(homedir()), `poo359-test-read-${process.pid}-${Date.now()}`)
const parentSessionDir = join(fixtureRoot, 'sessions', 'sess-parent')
const branchSessionDir = join(fixtureRoot, 'sessions', 'sess-branch')

// Fix 8a fixture: an OUT-of-scope ancestor behind an in-scope symlink. The
// fallback's raw-spelling containment sees `<fixtureRoot>/link-out` (inside
// home ∪ temp) and follows it; the final gate must reject the REAL target
// outside home ∪ temp. /Users/Shared is outside both on macOS.
const externalGateRoot = join('/Users/Shared', `poo359-gate-${process.pid}`)
const externalAncestorDir = join(externalGateRoot, 'sessions', 's0')

beforeEach(() => {
  mkdirSync(join(branchSessionDir, 'data'), { recursive: true })
  writeFileSync(join(branchSessionDir, 'session.jsonl'), `${JSON.stringify({ id: 'sess-branch', branchFromSessionPath: parentSessionDir })}\n`)
  mkdirSync(join(parentSessionDir, 'data'), { recursive: true })
  writeFileSync(join(parentSessionDir, 'session.jsonl'), `${JSON.stringify({ id: 'sess-parent' })}\n`)
})

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true })
  // Fix 8a cleanup: the out-of-scope fixture lives OUTSIDE the home fixture
  // root and needs its own removal.
  if (process.platform !== 'win32') rmSync(externalGateRoot, { recursive: true, force: true })
})

describe('file:read legacy-branch fallback (POO-359)', () => {
  it('reads an existing branch file directly (BRF-01)', async () => {
    writeFileSync(join(branchSessionDir, 'data/mine.md'), 'mine')
    expect(await read(join(branchSessionDir, 'data/mine.md'))).toBe('mine')
  })

  it('reads the ancestor file when the branch copy is missing (BRF-05)', async () => {
    writeFileSync(join(parentSessionDir, 'data/md_1219_策划.md'), '# 祖先的策划')
    expect(await read(join(branchSessionDir, 'data/md_1219_策划.md'))).toBe('# 祖先的策划')
  })

  it('keeps the original ENOENT failure when no ancestor holds the file (BRF-05)', async () => {
    await expect(read(join(branchSessionDir, 'data/gone.md')))
      .rejects.toThrow(/Failed to read file: .*ENOENT/)
  })

  it('refuses a sensitive ancestor candidate instead of serving it (BRF-06)', async () => {
    writeFileSync(join(parentSessionDir, 'data/.env'), 'SECRET=1')
    // The gate's sensitive check is SPELLING-level and runs before the
    // existence check — a `.env`-spelled path is refused whether or not any
    // ancestor holds a real file (pre-existing validateFilePath behavior,
    // and exactly the "sensitive never falls back" boundary).
    await expect(read(join(branchSessionDir, 'data/.env')))
      .rejects.toThrow('Failed to read file: Access denied: cannot read sensitive files')
  })

  it('the real-path gate rejects a fallback candidate reached through an in-scope symlink (fix 8a)', async () => {
    if (process.platform === 'win32') return // /Users/Shared is the POSIX fixture location
    // Ancestor OUTSIDE home ∪ temp, reached through a symlink that IS inside
    // the allowed dirs: the fallback pre-check passes on the raw spelling,
    // then validateFilePath re-runs on the candidate's REAL path and must
    // refuse — the fallback widens what resolves, never what is authorized.
    try {
      mkdirSync(join(externalAncestorDir, 'data'), { recursive: true })
    } catch {
      return // no writable out-of-home location on this machine
    }
    writeFileSync(join(externalAncestorDir, 'session.jsonl'), `${JSON.stringify({ id: 's0' })}\n`)
    writeFileSync(join(externalAncestorDir, 'data/a.md'), 'outside gate')
    const linkOut = join(fixtureRoot, 'link-out')
    symlinkSync(externalAncestorDir, linkOut)
    writeFileSync(join(branchSessionDir, 'session.jsonl'), `${JSON.stringify({ id: 'sess-branch', branchFromSessionPath: linkOut })}\n`)

    await expect(read(join(branchSessionDir, 'data/a.md')))
      .rejects.toThrow('Access denied')
  })
})
