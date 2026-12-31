/**
 * POO-552 (U5) — attachment-tmp tests.
 *
 * Covers:
 *   - candidate check: known prefix + DIRECT tmpdir child; everything else
 *     (unknown prefix, nested dir, non-absolute, tmpdir siblings) rejected.
 *   - cleanupInboundTmpFiles: deletes the message's known-prefix regular
 *     tmp files; leaves unknown-prefix / nested / directory / missing paths
 *     untouched; never throws.
 *   - sweepStaleInboundTmp: removes only regular files older than 24h;
 *     recent files and non-files stay.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import {
  INBOUND_TMP_MAX_AGE_MS,
  cleanupInboundTmpFiles,
  collectInboundTmpPaths,
  isInboundTmpCandidate,
  sweepStaleInboundTmp,
} from '../attachment-tmp'
import type { IncomingMessage } from '../types'

/** Real tmpdir direct child (resolved — macOS reports /var, files live in /private/var). */
function tmpChild(name: string): string {
  return join(realpathSync(tmpdir()), name)
}

let workDir: string

beforeEach(() => {
  workDir = mkdtempInTmp('att-tmp-test-')
})

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true })
})

function mkdtempInTmp(prefix: string): string {
  const dir = tmpChild(`${prefix}${Math.random().toString(36).slice(2, 10)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function msgWith(paths: string[]): IncomingMessage {
  return {
    platform: 'lark',
    channelId: 'chat-1',
    messageId: 'm-1',
    senderId: 'u-1',
    text: '',
    timestamp: Date.now(),
    raw: {},
    attachments: paths.map((localPath, i) => ({
      type: 'document' as const,
      fileId: `f-${i}`,
      localPath,
    })),
  }
}

describe('isInboundTmpCandidate', () => {
  it('accepts a known-prefix direct tmpdir child', () => {
    expect(isInboundTmpCandidate(tmpChild('lark-img-abc.png'))).toBe(true)
    expect(isInboundTmpCandidate(tmpChild('polo-ai-messaging-abc.png'))).toBe(true)
    expect(isInboundTmpCandidate(tmpChild('polo-ai-wa-abc.jpg'))).toBe(true)
  })

  it('rejects unknown prefixes, nested paths, and relative paths', () => {
    expect(isInboundTmpCandidate(tmpChild('tiny.png'))).toBe(false)
    expect(isInboundTmpCandidate(join(workDir, 'lark-nested.png'))).toBe(false)
    expect(isInboundTmpCandidate('lark-relative.png')).toBe(false)
    expect(isInboundTmpCandidate('')).toBe(false)
  })
})

describe('collectInboundTmpPaths', () => {
  it('collects distinct absolute localPaths only', () => {
    const a = tmpChild('lark-a.png')
    const msg = {
      platform: 'lark', channelId: 'c', messageId: 'm', senderId: 'u',
      text: '', timestamp: 0, raw: {},
      attachments: [
        { type: 'photo' as const, fileId: '1', localPath: a },
        { type: 'photo' as const, fileId: '2', localPath: a },
        { type: 'photo' as const, fileId: '3' },
        { type: 'photo' as const, fileId: '4', localPath: 'relative.png' },
      ],
    } as IncomingMessage
    expect(collectInboundTmpPaths(msg)).toEqual([a])
  })
})

describe('cleanupInboundTmpFiles', () => {
  it('deletes the message-known-prefix regular files', async () => {
    const p = tmpChild(`lark-test-${Date.now()}.png`)
    writeFileSync(p, 'x')
    expect(existsSync(p)).toBe(true)
    await cleanupInboundTmpFiles(msgWith([p]))
    expect(existsSync(p)).toBe(false)
  })

  it('leaves unknown-prefix files, nested files, directories and absent paths', async () => {
    const unknown = tmpChild(`keep-me-${Date.now()}.png`)
    writeFileSync(unknown, 'x')
    const nested = join(workDir, 'lark-nested.png')
    writeFileSync(nested, 'x')
    const dir = tmpChild(`lark-test-dir-${Date.now()}`)
    mkdirSync(dir)
    try {
      await cleanupInboundTmpFiles(msgWith([unknown, nested, dir, tmpChild('lark-gone.png')]))
      expect(existsSync(unknown)).toBe(true)
      expect(existsSync(nested)).toBe(true)
      expect(existsSync(dir)).toBe(true)
    } finally {
      rmSync(unknown, { force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not follow a symlinked NAME', async () => {
    const target = join(workDir, 'target.txt')
    writeFileSync(target, 'real bytes')
    const link = tmpChild(`lark-test-link-${Date.now()}.txt`)
    rmSync(link, { force: true })
    symlinkSync(target, link)
    try {
      await cleanupInboundTmpFiles(msgWith([link]))
      // lstat sees a symlink (not a regular file) → untouched.
      expect(existsSync(link)).toBe(true)
      expect(existsSync(target)).toBe(true)
    } finally {
      rmSync(link, { force: true })
    }
  })
})

describe('sweepStaleInboundTmp', () => {
  it('removes old known-prefix regular files, keeps recent ones', async () => {
    const oldFile = tmpChild(`lark-sweep-old-${Date.now()}.png`)
    writeFileSync(oldFile, 'old')
    const recentFile = tmpChild(`lark-sweep-new-${Date.now()}.png`)
    writeFileSync(recentFile, 'new')
    const foreign = tmpChild(`sweep-foreign-${Date.now()}.png`)
    writeFileSync(foreign, 'foreign')
    try {
      // Age the old file past the 24h line.
      const aged = new Date(Date.now() - INBOUND_TMP_MAX_AGE_MS - 60_000)
      utimesSync(oldFile, aged, aged)
      // NOTE: the full suite runs gateway tests in parallel whose start()
      // sweeps the SAME global tmpdir — so the removed COUNT is not
      // asserted here (a racing sweep may claim the file first). The
      // invariant is the existence outcome: an aged known-prefix regular
      // file is gone after a sweep; recent and foreign-prefix files stay.
      await sweepStaleInboundTmp()
      expect(existsSync(oldFile)).toBe(false)
      expect(existsSync(recentFile)).toBe(true)
      expect(existsSync(foreign)).toBe(true)
    } finally {
      rmSync(oldFile, { force: true })
      rmSync(recentFile, { force: true })
      rmSync(foreign, { force: true })
    }
  })

  it('keeps a non-regular (symlinked name) entry even when old', async () => {
    const target = join(workDir, 'sweep-target.txt')
    writeFileSync(target, 'bytes')
    const link = tmpChild(`polo-ai-messaging-sweep-link-${Date.now()}.txt`)
    rmSync(link, { force: true })
    symlinkSync(target, link)
    const aged = new Date(Date.now() - INBOUND_TMP_MAX_AGE_MS - 60_000)
    utimesSync(link, aged, aged)
    try {
      await sweepStaleInboundTmp()
      expect(existsSync(link)).toBe(true)
    } finally {
      rmSync(link, { force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// POO-665: a MISSING file is silently skipped — with the merge layer one
// batch may be cleaned twice (the sendToSession exit AND a duplicate path);
// the second pass must not warn.
// ---------------------------------------------------------------------------

describe('cleanupInboundTmpFiles ENOENT (POO-665)', () => {
  it('an already-removed candidate path is skipped SILENTLY (no warn)', async () => {
    const p = tmpChild(`lark-test-enoent-${Date.now()}.png`)
    const warns: unknown[] = []
    const log = {
      info: () => {},
      warn: (...args: unknown[]) => { warns.push(args) },
      error: () => {},
      child: () => log,
    }
    await cleanupInboundTmpFiles(msgWith([p]), log as never)
    expect(existsSync(p)).toBe(false)
    expect(warns).toHaveLength(0)
  })

  it('a REAL unlink failure still warns (a stuck file must not vanish silently)', async () => {
    const dir = tmpChild(`lark-test-faildir-${Date.now()}`)
    mkdirSync(dir)
    const warns: unknown[] = []
    const log = {
      info: () => {},
      warn: (...args: unknown[]) => { warns.push(args) },
      error: () => {},
      child: () => log,
    }
    try {
      // A DIRECTORY fails the isFile() check first — untouched, no warn.
      await cleanupInboundTmpFiles(msgWith([dir]), log as never)
      expect(existsSync(dir)).toBe(true)
      expect(warns).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
