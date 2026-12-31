/**
 * POO-576 U3 — the lark-cli home SHORT ENTRY unit tests.
 *
 * Everything here is pure filesystem work against temp dirs — no CLI, no
 * network. The tmp-root seam points the resolver at per-test directories so
 * the alias entries are observable and disposable.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LARK_CLI_SOCKET_SUFFIX_BYTES,
  LarkCliHomeError,
  disposeLarkCliHome,
  ensureLarkCliHome,
  larkCliAliasDirName,
  platformSocketPathLimit,
  resolveLarkCliHome,
  setLarkCliTmpRootForTests,
  type LarkCliHomePlan,
} from '../connectors/lark-cli-home'

function makeTestRoot(): string {
  // POO-576 审查轮: seeded roots live under the SHORT /tmp root (the
  // production default) and stay SHORT themselves — an entry under a deep
  // root would fail the resolver's length self-check (same verdict the
  // 48-byte-root case below pins).
  return mkdtempSync(join('/tmp', 'poo576-lh-'))
}

afterEach(() => {
  setLarkCliTmpRootForTests(null)
})

describe('platformSocketPathLimit (POO-576 U3 + 审查轮：上限-1 保守取值)', () => {
  test('darwin 103 / linux 106（sun_path 预留 NUL）/ 其余视为无限制', () => {
    expect(platformSocketPathLimit('darwin')).toBe(103)
    expect(platformSocketPathLimit('linux')).toBe(106)
    expect(platformSocketPathLimit('win32')).toBe(Number.POSITIVE_INFINITY)
    expect(platformSocketPathLimit('freebsd')).toBe(Number.POSITIVE_INFINITY)
  })

  test('the socket suffix length is pinned (the CLI appends a fixed 47-byte path)', () => {
    expect(LARK_CLI_SOCKET_SUFFIX_BYTES).toBe(47)
  })
})

describe('resolveLarkCliHome', () => {
  test('路径放得下 → 直接用真实目录，不建入口', () => {
    const realHome = '/Users/someone/.polo-ai/connectors/feishu-home/x'
    expect(Buffer.byteLength(realHome) + LARK_CLI_SOCKET_SUFFIX_BYTES).toBeLessThanOrEqual(104)
    const plan = resolveLarkCliHome(realHome)
    expect(plan).toEqual({ home: realHome, usedAlias: false, realHome })
  })

  test('路径放不下 → 建入口：链接指向真实目录、目录属主是当前用户、0700 私有', () => {
    const root = makeTestRoot()
    try {
      setLarkCliTmpRootForTests(root)
      // 60-byte real home: 60 + 47 = 107 > 104 → the alias branch.
      const realHome = join(root, 'a'.repeat(60))
      mkdirSync(realHome, { recursive: true })
      expect(Buffer.byteLength(realHome) + LARK_CLI_SOCKET_SUFFIX_BYTES).toBeGreaterThan(104)
      const plan = resolveLarkCliHome(realHome)
      expect(plan.usedAlias).toBe(true)
      expect(plan.aliasDir).toBeTruthy()
      expect(plan.realHome).toBe(realHome)
      const aliasDir = plan.aliasDir!
      expect(aliasDir.startsWith(join(root, 'polo-lark-'))).toBe(true)
      expect(plan.home).toBe(join(aliasDir, 'h'))
      // The link points at the REAL directory.
      expect(lstatSync(plan.home).isSymbolicLink()).toBe(true)
      expect(readlinkSync(plan.home)).toBe(realHome)
      // Ownership + private mode.
      const stat = lstatSync(aliasDir)
      expect(stat.isDirectory()).toBe(true)
      if (typeof process.getuid === 'function') expect(stat.uid).toBe(process.getuid())
      expect(stat.mode & 0o777).toBe(0o700)
      // The link resolves INTO the real home (the CLI's files land there).
      expect(existsSync(join(plan.home, 'probe-file'))).toBe(false)
      const marker = join(realHome, 'probe-file')
      const { writeFileSync } = require('node:fs') as typeof import('node:fs')
      writeFileSync(marker, 'x')
      expect(existsSync(join(plan.home, 'probe-file'))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('字节长度判定：多字节字符按字节算（字符串短也可能放不下）', () => {
    const root = makeTestRoot()
    try {
      setLarkCliTmpRootForTests(root)
      // 20 CJK chars = 60 BYTES for the segment — the BYTE length decides
      // (20 chars look "short", their bytes push the path over the cap).
      const realHome = join(root, '深'.repeat(20))
      expect(realHome.length).toBeLessThan(Buffer.byteLength(realHome))
      expect(Buffer.byteLength(realHome) + LARK_CLI_SOCKET_SUFFIX_BYTES).toBeGreaterThan(104)
      const plan = resolveLarkCliHome(realHome, { limitBytes: 104 })
      expect(plan.usedAlias).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('limitBytes Infinity（win32 语义）→ 深目录也不建入口', () => {
    const realHome = join('/', 'deep', 'p'.repeat(200))
    const plan = resolveLarkCliHome(realHome, { limitBytes: Number.POSITIVE_INFINITY })
    expect(plan).toEqual({ home: realHome, usedAlias: false, realHome })
  })

// CNB runner（linux 容器）以 root 跑（-u root）：chmod 权限位对 root 不生效，本用例的「权限位失效→仍可写/可读」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  test.skipIf(process.getuid?.() === 0)('临时根不可写 → LarkCliHomeError（code alias_unavailable）且不留半成品', () => {
    const root = makeTestRoot()
    const readOnly = join(root, 'read-only')
    mkdirSync(readOnly)
    chmodSync(readOnly, 0o500)
    setLarkCliTmpRootForTests(readOnly)
    try {
      const realHome = join(root, 'a'.repeat(60))
      let thrown: unknown = null
      try {
        resolveLarkCliHome(realHome)
      } catch (error) {
        thrown = error
      }
      expect(thrown instanceof LarkCliHomeError).toBe(true)
      expect((thrown as LarkCliHomeError).code).toBe('alias_unavailable')
      // Nothing was half-built inside the read-only root.
      expect(readdirSync(readOnly)).toEqual([])
    } finally {
      chmodSync(readOnly, 0o700)
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('POO-576 审查（FROOT-06）: 48 字节临时根 → 入口路径套接字超限，抛 LarkCliHomeError 且不留残渣', () => {
    const base = mkdtempSync(join('/tmp', 'poo576-short-root-'))
    // Pad the ROOT itself to exactly 48 bytes: entry = root + '/polo-lark-<12hex>'
    // (22) + '/h' → link 73 bytes; 73 + 47 = 120 > 103 (darwin budget) — the
    // entry path SELF-CHECK must fail it.
    const pad = 'x'.repeat(48 - Buffer.byteLength(base) - 1)
    const root = join(base, pad)
    expect(Buffer.byteLength(root)).toBe(48)
    mkdirSync(root)
    setLarkCliTmpRootForTests(root)
    try {
      const realHome = join(base, 'h'.repeat(60))
      mkdirSync(realHome, { recursive: true })
      let thrown: unknown = null
      try {
        resolveLarkCliHome(realHome)
      } catch (error) {
        thrown = error
      }
      expect(thrown instanceof LarkCliHomeError).toBe(true)
      expect((thrown as LarkCliHomeError).code).toBe('alias_unavailable')
      // Length problems are THE path_too_long bucket (kind-mapped to the
      // connect failure's detail).
      expect((thrown as LarkCliHomeError).kind).toBe('path_too_long')
      // No half-built entry left behind.
      expect(readdirSync(root)).toEqual([])
    } finally {
      setLarkCliTmpRootForTests(null)
      rmSync(base, { recursive: true, force: true })
    }
  })

  test('POO-576 复审: 默认临时根（不注入 seam）在 darwin/linux 生效——deep realHome 落到 /tmp 且入口长度合规', () => {
    // NO setLarkCliTmpRootForTests — the PRODUCTION root selection runs.
    // darwin's /tmp is a SYMLINK to /private/tmp; the old lstat check
    // misclassified it as "not a directory" and fell back to the deep
    // os.tmpdir() (48-byte TMPDIR → 119-byte entry → self-check throw →
    // EVERY darwin connect failed). This case pins the discriminator the
    // last round missed.
    if (process.platform !== 'darwin' && process.platform !== 'linux') return
    // A deep FICTIONAL real home forces the alias branch (resolve never
    // requires the real home to exist — it only builds a symlink to it).
    const realHome = `/${'d'.repeat(120)}`
    const plan = resolveLarkCliHome(realHome)
    try {
      expect(plan.usedAlias).toBe(true)
      expect(plan.aliasDir).toBeDefined()
      // The default root won: /tmp (short), NOT the deep os.tmpdir().
      expect(plan.aliasDir!.startsWith('/tmp/polo-lark-')).toBe(true)
      // And the entry leaves room for the socket suffix on THIS platform.
      expect(Buffer.byteLength(plan.home) + LARK_CLI_SOCKET_SUFFIX_BYTES)
        .toBeLessThanOrEqual(platformSocketPathLimit())
      expect(readlinkSync(plan.home)).toBe(realHome)
    } finally {
      disposeLarkCliHome(plan)
    }
  })

  test('POO-576 复审: 预置目录属主不符（stub getuid）→ fail-closed 抛错且不动别人的目录', () => {
    const root = makeTestRoot()
    const realGetuid = process.getuid
    try {
      setLarkCliTmpRootForTests(root)
      const realHome = join(root, 'a'.repeat(60))
      mkdirSync(realHome, { recursive: true })
      // A pre-existing dir at the stable path owned by "someone else" —
      // stubbed: the dir was created by the CURRENT user, the CHECK runs as
      // a different uid.
      const planted = join(root, larkCliAliasDirName(realHome))
      mkdirSync(planted, { mode: 0o700 })
      symlinkSync(realHome, join(planted, 'h'), 'dir')
      const foreignMarker = join(planted, 'theirs')
      const { writeFileSync } = require('node:fs') as typeof import('node:fs')
      writeFileSync(foreignMarker, 'theirs')
      ;(process as { getuid?: () => number }).getuid = () => (realGetuid ? realGetuid() + 4242 : 4242)

      let thrown: unknown = null
      try {
        resolveLarkCliHome(realHome)
      } catch (error) {
        thrown = error
      }
      expect(thrown instanceof LarkCliHomeError).toBe(true)
      // Owner mismatch is the tool bucket, NOT a length problem.
      expect((thrown as LarkCliHomeError).kind).toBe('tool_error')
      // The planted directory was NOT taken over nor deleted.
      expect(existsSync(planted)).toBe(true)
      expect(existsSync(foreignMarker)).toBe(true)
    } finally {
      ;(process as { getuid?: () => number }).getuid = realGetuid
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('POO-576 审查（FROOT-11）: 同一 realHome 两次解析 → 同一入口路径（稳定名）', () => {
    const root = makeTestRoot()
    try {
      setLarkCliTmpRootForTests(root)
      const realHome = join(root, 'a'.repeat(60))
      mkdirSync(realHome, { recursive: true })
      const plan1 = resolveLarkCliHome(realHome)
      const plan2 = resolveLarkCliHome(realHome)
      expect(plan2.aliasDir).toBe(plan1.aliasDir)
      expect(plan2.home).toBe(plan1.home)
      expect(plan2.aliasDir).toBe(join(root, larkCliAliasDirName(realHome)))
      // The first plan's disposal does not break the second resolution —
      // the entry is recreated at the SAME stable path.
      disposeLarkCliHome(plan1)
      const plan3 = resolveLarkCliHome(realHome)
      expect(plan3.aliasDir).toBe(plan1.aliasDir)
      expect(readlinkSync(join(plan3.aliasDir!, 'h'))).toBe(realHome)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('POO-576 审查（FROOT-11）: 预置他人目录/链接指向不符 → fail-closed 抛错且不动别人的目录', () => {
    const root = makeTestRoot()
    try {
      setLarkCliTmpRootForTests(root)
      const realHome = join(root, 'a'.repeat(60))
      mkdirSync(realHome, { recursive: true })
      const otherTarget = join(root, 'other-target')
      mkdirSync(otherTarget, { recursive: true })
      // A pre-planted dir at the stable path with a BOGUS link target.
      const planted = join(root, larkCliAliasDirName(realHome))
      mkdirSync(planted, { mode: 0o700 })
      symlinkSync(otherTarget, join(planted, 'h'), 'dir')
      const foreignMarker = join(planted, 'foreign-file')
      const { writeFileSync } = require('node:fs') as typeof import('node:fs')
      writeFileSync(foreignMarker, 'not ours')

      let thrown: unknown = null
      try {
        resolveLarkCliHome(realHome)
      } catch (error) {
        thrown = error
      }
      expect(thrown instanceof LarkCliHomeError).toBe(true)
      // The planted directory was NOT taken over nor deleted.
      expect(existsSync(planted)).toBe(true)
      expect(existsSync(foreignMarker)).toBe(true)
      expect(readlinkSync(join(planted, 'h'))).toBe(otherTarget)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('ensureLarkCliHome', () => {
  test('入口目录被删后 ensure 重建（同一路径、同一指向）', () => {
    const root = makeTestRoot()
    try {
      setLarkCliTmpRootForTests(root)
      const realHome = join(root, 'a'.repeat(60))
      mkdirSync(realHome, { recursive: true })
      const plan = resolveLarkCliHome(realHome)
      const aliasDir = plan.aliasDir!
      expect(plan.home).toBe(join(aliasDir, 'h'))
      rmSync(aliasDir, { recursive: true, force: true })
      expect(existsSync(aliasDir)).toBe(false)

      ensureLarkCliHome(plan)
      // Same path, same link target — plan.home stays valid.
      expect(existsSync(aliasDir)).toBe(true)
      expect(readlinkSync(join(aliasDir, 'h'))).toBe(realHome)
      expect(plan.home).toBe(join(aliasDir, 'h'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('链接被改指/删除后 ensure 按同指向重建', () => {
    const root = makeTestRoot()
    try {
      setLarkCliTmpRootForTests(root)
      const realHome = join(root, 'a'.repeat(60))
      mkdirSync(realHome, { recursive: true })
      const other = join(root, 'other-target')
      mkdirSync(other, { recursive: true })
      const plan = resolveLarkCliHome(realHome)
      const link = join(plan.aliasDir!, 'h')
      // A tampered link pointing somewhere else.
      unlinkSync(link)
      symlinkSync(other, link)
      ensureLarkCliHome(plan)
      expect(readlinkSync(link)).toBe(realHome)

      // A missing link is rebuilt too.
      unlinkSync(link)
      ensureLarkCliHome(plan)
      expect(readlinkSync(link)).toBe(realHome)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('ensure 刷新入口目录与链接的访问时间（防 3 天清理；链接用 lutimes 准备——utimes 会跟随链接）', () => {
    const root = makeTestRoot()
    try {
      setLarkCliTmpRootForTests(root)
      const realHome = join(root, 'a'.repeat(60))
      mkdirSync(realHome, { recursive: true })
      const plan = resolveLarkCliHome(realHome)
      const aliasDir = plan.aliasDir!
      const link = join(aliasDir, 'h')
      // Age both entries to a fixed old date, then let ensure refresh. The
      // LINK must be aged with lutimesSync — utimesSync FOLLOWS the symlink
      // (it would stamp the real home and leave the link's own atime fresh,
      // making the assertion below vacuous).
      const old = new Date(Date.now() - 4 * 24 * 60 * 60 * 1_000)
      utimesSync(aliasDir, old, old)
      lutimesSync(link, old, old)
      expect(lstatSync(link).atimeMs).toBeLessThan(old.getTime() + 24 * 60 * 60 * 1_000)
      ensureLarkCliHome(plan)
      expect(lstatSync(aliasDir).atimeMs).toBeGreaterThan(old.getTime() + 24 * 60 * 60 * 1_000)
      expect(lstatSync(link).atimeMs).toBeGreaterThan(old.getTime() + 24 * 60 * 60 * 1_000)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('普通文件占住入口路径 → LarkCliHomeError（不悄悄回收）', () => {
    const root = makeTestRoot()
    try {
      setLarkCliTmpRootForTests(root)
      const realHome = join(root, 'a'.repeat(60))
      mkdirSync(realHome, { recursive: true })
      const plan = resolveLarkCliHome(realHome)
      const aliasDir = plan.aliasDir!
      // Replace the alias DIR with a plain FILE.
      rmSync(aliasDir, { recursive: true, force: true })
      const { writeFileSync } = require('node:fs') as typeof import('node:fs')
      writeFileSync(aliasDir, 'not a directory')
      let thrown: unknown = null
      try {
        ensureLarkCliHome(plan)
      } catch (error) {
        thrown = error
      }
      expect(thrown instanceof LarkCliHomeError).toBe(true)
      expect((thrown as LarkCliHomeError).code).toBe('alias_unavailable')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('非入口 plan（usedAlias false）→ ensure/dispose 都是空操作', () => {
    const plan: LarkCliHomePlan = { home: '/real/home', usedAlias: false, realHome: '/real/home' }
    expect(() => ensureLarkCliHome(plan)).not.toThrow()
    expect(() => disposeLarkCliHome(plan)).not.toThrow()
  })
})

describe('disposeLarkCliHome', () => {
  test('只删入口，绝不动真实目录', () => {
    const root = makeTestRoot()
    try {
      setLarkCliTmpRootForTests(root)
      const realHome = join(root, 'a'.repeat(60))
      mkdirSync(realHome, { recursive: true })
      const { writeFileSync } = require('node:fs') as typeof import('node:fs')
      writeFileSync(join(realHome, 'login-state'), 'keep')
      const plan = resolveLarkCliHome(realHome)
      expect(existsSync(plan.aliasDir!)).toBe(true)

      disposeLarkCliHome(plan)
      expect(existsSync(plan.aliasDir!)).toBe(false)
      // The real home (login state) is untouched.
      expect(existsSync(realHome)).toBe(true)
      expect(existsSync(join(realHome, 'login-state'))).toBe(true)
      // Idempotent.
      expect(() => disposeLarkCliHome(plan)).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
