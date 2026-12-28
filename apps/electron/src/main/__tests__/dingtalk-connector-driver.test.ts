/**
 * POO-486 U3 — DingtalkConnectorDriver unit tests (fake CLI doubles).
 *
 * 红线: the REAL `auth login --device` (a network flow that needs the user
 * to confirm in DingTalk) NEVER runs here — every test drives an executable
 * FAKE shell script that prints fixed output, so the device-code flow, the
 * 审批卡住态, the polling, the cancellation and the timeouts are exercised
 * against deterministic doubles only. The real flow is validated in the
 * acceptance phase with a live user.
 */

import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DINGTALK_AUTH_POLL_INTERVAL_MS,
  DingtalkConnectorDriver,
  dingtalkHomeDirName,
  extractDingtalkAdminPending,
  extractDingtalkVerificationUrl,
  hasDingtalkJsonEnvelope,
  isAllowedDingtalkAuthUrl,
  parseDingtalkAuthStatusAuthorized,
  parseDingtalkFetchEnvelope,
  parseDingtalkSearchEnvelope,
} from '../connectors/dingtalk-driver'

function makeTempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'poo486-dingtalk-driver-test-'))
}

/** Write an executable fake `dws` shell script (the fake double). */
function writeFakeCli(root: string, script: string): string {
  const cliPath = join(root, 'fake-bin', 'dws')
  mkdirSync(join(root, 'fake-bin'), { recursive: true })
  writeFileSync(cliPath, script, { mode: 0o755 })
  chmodSync(cliPath, 0o755)
  return cliPath
}

// ---------------------------------------------------------------------------
// Pure parser tests (tolerant envelope handling)
// ---------------------------------------------------------------------------

describe('extractDingtalkVerificationUrl', () => {
  test('lifts verification_url from a JSON line', () => {
    const url = extractDingtalkVerificationUrl('{"verification_url":"https://login.dingtalk.com/device?code=abc"}\n')
    expect(url).toBe('https://login.dingtalk.com/device?code=abc')
  })

  test('falls back to a login_url field', () => {
    expect(extractDingtalkVerificationUrl('{"login_url":"https://login.dingtalk.com/v"}')).toBe('https://login.dingtalk.com/v')
  })

  test('falls back to a plain URL when no JSON matches', () => {
    const url = extractDingtalkVerificationUrl('log line\nvisit https://login.dingtalk.com/xyz to continue\n')
    expect(url).toBe('https://login.dingtalk.com/xyz')
  })

  test('returns null on non-URL output', () => {
    expect(extractDingtalkVerificationUrl('nothing here')).toBeNull()
  })
})

describe('extractDingtalkAdminPending (审批卡住态识别)', () => {
  test('matches the pending-admin keyword in plain stream text (English)', () => {
    expect(extractDingtalkAdminPending('Access request pending admin approval. Ask your admin to approve.')).toBe(true)
  })

  test('matches the Chinese wording (待管理员审批)', () => {
    expect(extractDingtalkAdminPending('您的申请已提交，待管理员审批后即可使用。')).toBe(true)
  })

  test('matches a JSON status field', () => {
    expect(extractDingtalkAdminPending('{"status":"admin_approval_pending"}')).toBe(true)
  })

  test('does NOT fire on ordinary connect output', () => {
    expect(extractDingtalkAdminPending('{"verification_url":"https://login.dingtalk.com/v"}')).toBe(false)
    expect(extractDingtalkAdminPending('scan the code to authorize')).toBe(false)
  })
})

describe('parseDingtalkAuthStatusAuthorized (readonly semantics)', () => {
  test('authenticated true with no reason is authorized', () => {
    expect(parseDingtalkAuthStatusAuthorized('{"authenticated":true}')).toBe(true)
  })

  test('authenticated false stays false', () => {
    expect(parseDingtalkAuthStatusAuthorized('{"authenticated":false}')).toBe(false)
  })

  test('an INCONCLUSIVE readonly result (non-empty reason) never flips green', () => {
    expect(parseDingtalkAuthStatusAuthorized('{"authenticated":true,"reason":"local_state_unreadable"}')).toBe(false)
  })

  test('nested data envelope', () => {
    expect(parseDingtalkAuthStatusAuthorized('{"data":{"authenticated":true}}')).toBe(true)
  })

  test('unknown shape answers false (never flips green on its own)', () => {
    expect(parseDingtalkAuthStatusAuthorized('{"hello":"world"}')).toBe(false)
  })

  test('garbage answers false', () => {
    expect(parseDingtalkAuthStatusAuthorized('not json at all')).toBe(false)
  })
})

describe('parseDingtalkSearchEnvelope', () => {
  test('parses items with title/url/snippet aliases', () => {
    const hits = parseDingtalkSearchEnvelope('{"items":[{"title":"方案","link":"https://alidocs.example/d1","summary":"第一段"}]}')
    expect(hits).toHaveLength(1)
    expect(hits[0]!.title).toBe('方案')
    expect(hits[0]!.url).toBe('https://alidocs.example/d1')
    expect(hits[0]!.snippet).toBe('第一段')
  })

  test('nested data envelope with list alias', () => {
    const hits = parseDingtalkSearchEnvelope('{"data":{"list":[{"name":"知识库","node_url":"https://x"}]}}')
    expect(hits).toHaveLength(1)
    expect(hits[0]!.title).toBe('知识库')
    expect(hits[0]!.url).toBe('https://x')
  })

  test('hits without any title are dropped', () => {
    expect(parseDingtalkSearchEnvelope('{"items":[{"url":"https://x"}]}')).toHaveLength(0)
  })

  test('non-JSON output degrades to zero hits', () => {
    expect(parseDingtalkSearchEnvelope('plain text')).toHaveLength(0)
  })
})

describe('parseDingtalkFetchEnvelope', () => {
  test('parses a JSON envelope with content/title/url', () => {
    const doc = parseDingtalkFetchEnvelope('{"title":"产品方案","url":"https://alidocs.example/d1","content":"# 正文"}')
    expect(doc.title).toBe('产品方案')
    expect(doc.url).toBe('https://alidocs.example/d1')
    expect(doc.markdown).toBe('# 正文')
  })

  test('parser-level: bare text still degrades to the markdown body (the CALLER owns the JSON contract)', () => {
    const doc = parseDingtalkFetchEnvelope('# 标题\n正文')
    expect(doc.markdown).toBe('# 标题\n正文')
  })
})

// ---------------------------------------------------------------------------
// Fake-CLI flow tests (spawned subprocesses, real polling against doubles)
// ---------------------------------------------------------------------------

describe('hasDingtalkJsonEnvelope (P1-1: --format json 契约)', () => {
  test('JSON present / absent', () => {
    expect(hasDingtalkJsonEnvelope('{"items":[]}')).toBe(true)
    expect(hasDingtalkJsonEnvelope('log line {"a":1} tail')).toBe(true)
    expect(hasDingtalkJsonEnvelope('dws: 文档读取失败')).toBe(false)
  })
})

describe('isAllowedDingtalkAuthUrl (P2 授权 URL 白名单)', () => {
  test('official https domains pass', () => {
    expect(isAllowedDingtalkAuthUrl('https://login.dingtalk.com/device?code=x')).toBe(true)
    expect(isAllowedDingtalkAuthUrl('https://oapi.dingtalk.cn/confirm')).toBe(true)
  })

  test('everything else is refused (foreign host, http, garbage)', () => {
    expect(isAllowedDingtalkAuthUrl('https://evil.example.com/device')).toBe(false)
    expect(isAllowedDingtalkAuthUrl('http://login.dingtalk.com/device')).toBe(false)
    expect(isAllowedDingtalkAuthUrl('https://login.dingtalk.com.evil.io/device')).toBe(false)
    expect(isAllowedDingtalkAuthUrl('not a url')).toBe(false)
  })
})

describe('DingtalkConnectorDriver flows (fake CLI doubles)', () => {
  test('device flow: verification URL hook fires, polling flips connected', async () => {
    const root = makeTempRoot()
    try {
    const stagedRoot = join(root, 'dws-bin')
      // The fake login prints the verification URL (plus an ordinary line to
      // prove the admin-pending scan does NOT fire on it) then idles; the
      // fake auth status flips to authenticated only after the URL landed.
      const cliPath = writeFakeCli(root, `#!/bin/sh
case "$1 $2" in
  "auth login")
    echo 'dws: starting device authorization'
    echo '{"verification_url":"https://login.dingtalk.com/device?code=fake"}'
    exec sleep 30
    ;;
  "auth status")
    if [ -f "$FAKE_AUTH_FILE" ]; then
      echo '{"authenticated":true}'
    else
      echo '{"authenticated":false}'
    fi
    ;;
  *)
    echo "unknown: $*" >&2
    exit 1
    ;;
esac
`)
      const flagFile = join(root, 'auth-flag')
      setTimeout(() => writeFileSync(flagFile, '1'), 1_500)
      process.env.FAKE_AUTH_FILE = flagFile

      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot, authPollIntervalMs: 200 })
      const urls: string[] = []
      let adminPendingFired = 0
      const session = driver.startConnect('acc-1', 'space-1', {
        onVerificationUrl: (url) => urls.push(url),
        onAdminPending: () => {
          adminPendingFired += 1
        },
      })
      const outcome = await session.done
      // The outcome assertion FIRST: a failed/cancelled outcome here is a
      // driver bug, not a hook-ordering problem, and deserves its own message.
      expect(`${outcome.outcome}:${'reason' in outcome ? outcome.reason : ''}`).toBe('connected:')
      expect(urls).toEqual(['https://login.dingtalk.com/device?code=fake'])
      expect(adminPendingFired).toBe(0)
      expect(driver.hasActiveSession('acc-1', 'space-1')).toBe(false)
    } finally {
      delete process.env.FAKE_AUTH_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('审批卡住态: pending-admin text fires the hook once, then approval flips green', async () => {
    const root = makeTempRoot()
    try {
    const stagedRoot = join(root, 'dws-bin')
      const cliPath = writeFakeCli(root, `#!/bin/sh
case "$1 $2" in
  "auth login")
    echo '{"verification_url":"https://login.dingtalk.com/device?code=fake"}'
    echo '您的申请已提交，待管理员审批后即可使用。'
    exec sleep 30
    ;;
  "auth status")
    if [ -f "$FAKE_AUTH_FILE" ]; then
      echo '{"authenticated":true}'
    else
      echo '{"authenticated":false}'
    fi
    ;;
esac
`)
      const flagFile = join(root, 'auth-flag')
      // Admin approves at 1s — the SAME polling must flip the card green
      // with no further user action (the spec's 自动翻绿).
      setTimeout(() => writeFileSync(flagFile, '1'), 1_000)
      process.env.FAKE_AUTH_FILE = flagFile

      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot, authPollIntervalMs: 200 })
      let adminPendingFired = 0
      const session = driver.startConnect('acc-2', 'space-2', {
        onAdminPending: () => {
          adminPendingFired += 1
        },
      })
      const outcome = await session.done
      expect(`${outcome.outcome}:${'reason' in outcome ? outcome.reason : ''}`).toBe('connected:')
      expect(adminPendingFired).toBe(1)
    } finally {
      delete process.env.FAKE_AUTH_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('审批卡住 + CLI exits before approval → outcome failed admin_pending', async () => {
    const root = makeTempRoot()
    try {
    const stagedRoot = join(root, 'dws-bin')
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo '{"verification_url":"https://login.dingtalk.com/device?code=fake"}'
echo '{"status":"admin_approval_pending"}'
exit 4
`)
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot, authPollIntervalMs: 200 })
      const outcome = await driver.startConnect('acc-3', 'space-3').done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'admin_pending' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('发起白名单: a second connect on the same instance fails closed', async () => {
    const root = makeTempRoot()
    try {
    const stagedRoot = join(root, 'dws-bin')
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1 $2" = "auth login" ]; then
  echo '{"verification_url":"https://x/v"}'
  exec sleep 30
fi
`)
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot, authPollIntervalMs: 200 })
      const first = driver.startConnect('acc-4', 'space-4')
      expect(() => driver.startConnect('acc-4', 'space-4')).toThrow('CONNECT_SESSION_EXISTS')
      first.cancel()
      const outcome = await first.done
      expect(outcome).toMatchObject({ outcome: 'cancelled', reason: 'user_cancelled' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('cancel ends the session and the outcome distinguishes user cancel', async () => {
    const root = makeTempRoot()
    try {
    const stagedRoot = join(root, 'dws-bin')
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo '{"verification_url":"https://x/v"}'
sleep 30
`)
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot, authPollIntervalMs: 200 })
      const session = driver.startConnect('acc-5', 'space-5')
      await new Promise(resolve => setTimeout(resolve, 150))
      session.cancel()
      const outcome = await session.done
      expect(outcome.outcome).toBe('cancelled')
      if (outcome.outcome === 'cancelled') expect(outcome.reason).toBe('user_cancelled')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('CLI exiting without admin pending reports cli_error', async () => {
    const root = makeTempRoot()
    try {
    const stagedRoot = join(root, 'dws-bin')
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo '{"verification_url":"https://x/v"}'
exit 3
`)
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot, authPollIntervalMs: 200 })
      const outcome = await driver.startConnect('acc-6', 'space-6').done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'cli_error' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('missing bundled CLI fails closed before spawning', () => {
    const root = makeTempRoot()
    try {
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: join(root, 'no-such-cli') })
      expect(() => driver.startConnect('acc-7', 'space-7')).toThrow('CONNECT_CLI_MISSING')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('search/fetch carry the documented dws arguments and parse the envelope', async () => {
    const root = makeTempRoot()
    try {
    const stagedRoot = join(root, 'dws-bin')
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "$*" >> "$CALL_LOG"
if [ "$1" = "doc" ] && [ "$2" = "search" ]; then
  echo '{"items":[{"title":"命中","url":"https://d"}]}'
  exit 0
fi
if [ "$1" = "doc" ] && [ "$2" = "read" ]; then
  echo '{"title":"文档","content":"# 正文"}'
  exit 0
fi
exit 1
`)
      process.env.CALL_LOG = join(root, 'calls.log')
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot })

      const search = await driver.search('acc-8', 'space-8', '方案')
      expect(search.hits).toHaveLength(1)
      const doc = await driver.fetchDocument('acc-8', 'space-8', 'https://alidocs.example/doc/1')
      expect(doc.title).toBe('文档')
      expect(doc.markdown).toBe('# 正文')

      const logged = require('node:fs').readFileSync(process.env.CALL_LOG, 'utf-8')
      // The documented one-shot command forms (--format json).
      expect(logged).toContain('doc search --query 方案 --format json')
      expect(logged).toContain('doc read --node https://alidocs.example/doc/1 --format json')
    } finally {
      delete process.env.CALL_LOG
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('P1-1: fetchDocument refuses non-JSON stdout (a --format json answer IS JSON)', async () => {
    const root = makeTempRoot()
    const stagedRoot = join(root, 'dws-bin')
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1" = "doc" ] && [ "$2" = "read" ]; then
  echo 'dws: 文档读取失败（权限不足）'
  exit 0
fi
exit 1
`)
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot })
      let thrown: unknown = null
      try {
        await driver.fetchDocument('acc-fetch', 'space-fetch', 'https://alidocs.example/doc/9')
      } catch (error) {
        thrown = error
      }
      expect(thrown instanceof Error && thrown.message).toBe('CONNECT_FETCH_FAILED')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('P1-2: every spawn runs the STAGED copy; the bundle dir gains nothing and residue is swept', async () => {
    const root = makeTempRoot()
    const stagedRoot = join(root, 'dws-bin')
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "$0" >> "$CALL_LOG"
if [ "$1 $2" = "doc search" ]; then
  echo '{"items":[{"title":"命中","url":"https://d"}]}'
  exit 0
fi
exit 1
`)
      // Plant the residue shape an OLD (pre-staging) Polo left INSIDE the
      // binary's own directory (实测: dws drops its runtime dylib + skt.bin
      // next to itself): skt.bin, a runtime dylib and dws's bookkeeping files.
      const bundleDir = join(root, 'fake-bin')
      writeFileSync(join(bundleDir, 'skt.bin'), 'residue')
      writeFileSync(join(bundleDir, 'x7k2m9p4q1w8.dylib'), 'residue')
      writeFileSync(join(bundleDir, '.dws-runtime.lock'), '')
      writeFileSync(join(bundleDir, '.dws-runtime-manifest.json'), '{}')

      process.env.CALL_LOG = join(root, 'calls.log')
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot })
      const search = await driver.search('acc-stage', 'space-stage', '方案')
      expect(search.hits).toHaveLength(1)

      const executed = require('node:fs').readFileSync(process.env.CALL_LOG, 'utf-8').trim()
      // The executed path IS the staged copy under the injected run root.
      expect(executed).toBe(join(stagedRoot, 'dws'))
      expect(existsSync(join(stagedRoot, 'dws'))).toBe(true)
      expect(existsSync(join(stagedRoot, 'dws.sha256'))).toBe(true)
      // The bundle directory: residue swept, the fake CLI itself untouched,
      // and NOTHING new appeared next to it.
      expect(existsSync(join(bundleDir, 'skt.bin'))).toBe(false)
      expect(existsSync(join(bundleDir, 'x7k2m9p4q1w8.dylib'))).toBe(false)
      expect(existsSync(join(bundleDir, '.dws-runtime.lock'))).toBe(false)
      expect(existsSync(join(bundleDir, '.dws-runtime-manifest.json'))).toBe(false)
      expect(existsSync(join(bundleDir, 'dws'))).toBe(true)
      expect(require('node:fs').readdirSync(bundleDir).sort()).toEqual(['dws'])
    } finally {
      delete process.env.CALL_LOG
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('P1-2: the sha256 cache reuses the staged copy (no re-copy while the source is unchanged)', async () => {
    const root = makeTempRoot()
    const stagedRoot = join(root, 'dws-bin')
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo 'ran' >> "$CALL_LOG"
exit 0
`)
      process.env.CALL_LOG = join(root, 'calls.log')
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot })
      await driver.search('acc-cache', 'space-cache', 'a')
      const staged = join(stagedRoot, 'dws')
      const firstCopy = require('node:fs').statSync(staged).ino
      await driver.search('acc-cache', 'space-cache', 'b')
      // Same file object (memoized staged path; no second copy cycle).
      expect(require('node:fs').statSync(staged).ino).toBe(firstCopy)
      expect(require('node:fs').readFileSync(process.env.CALL_LOG, 'utf-8').trim().split('\n')).toHaveLength(2)
    } finally {
      delete process.env.CALL_LOG
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('P1-3: spawns carry DWS_DISABLE_KEYCHAIN=1 (secrets stay inside the isolated home)', async () => {
    const root = makeTempRoot()
    const stagedRoot = join(root, 'dws-bin')
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "$DWS_DISABLE_KEYCHAIN" >> "$CALL_LOG"
exit 0
`)
      process.env.CALL_LOG = join(root, 'calls.log')
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot })
      await driver.search('acc-env', 'space-env', 'x')
      expect(require('node:fs').readFileSync(process.env.CALL_LOG, 'utf-8').trim()).toBe('1')
    } finally {
      delete process.env.CALL_LOG
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('P1-3: logoutInstance runs `auth logout` against the isolated home (best-effort)', async () => {
    const root = makeTempRoot()
    const stagedRoot = join(root, 'dws-bin')
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "$*|$HOME" >> "$CALL_LOG"
exit 0
`)
      process.env.CALL_LOG = join(root, 'calls.log')
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot })
      // No live session, no config dir yet — logout must neither throw nor
      // create anything outside the instance home.
      await driver.logoutInstance('acc-out', 'space-out')
      const logged = require('node:fs').readFileSync(process.env.CALL_LOG, 'utf-8').trim()
      expect(logged.startsWith('auth logout|')).toBe(true)
      expect(logged.endsWith(driver.instanceHomeDir('acc-out', 'space-out'))).toBe(true)
    } finally {
      delete process.env.CALL_LOG
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('P2: a verification URL outside the official domains never opens the browser', async () => {
    const root = makeTempRoot()
    const stagedRoot = join(root, 'dws-bin')
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1 $2" = "auth login" ]; then
  echo '{"verification_url":"https://evil.example.com/device?code=fake"}'
  exec sleep 30
fi
exit 1
`)
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot, authPollIntervalMs: 200 })
      const urls: string[] = []
      const session = driver.startConnect('acc-url', 'space-url', {
        onVerificationUrl: (url) => urls.push(url),
      })
      await new Promise((resolve) => setTimeout(resolve, 700))
      expect(urls).toEqual([])
      session.cancel()
      await session.done
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('removeInstanceHome clears the isolated config directory', async () => {
    const root = makeTempRoot()
    try {
    const stagedRoot = join(root, 'dws-bin')
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1 $2" = "auth login" ]; then
  echo '{"verification_url":"https://x/v"}'
  touch "$HOME/isolated-marker"
  exec sleep 30
fi
`)
      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot, authPollIntervalMs: 200 })
      const session = driver.startConnect('acc-9', 'space-9')
      const home = driver.instanceHomeDir('acc-9', 'space-9')
      const markerPath = join(home, 'isolated-marker')
      let markerSeen = false
      for (let i = 0; i < 50 && !markerSeen; i++) {
        markerSeen = existsSync(markerPath)
        if (!markerSeen) await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(markerSeen).toBe(true)
      session.cancel()
      await session.done
      driver.removeInstanceHome('acc-9', 'space-9')
      expect(existsSync(home)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('dingtalkHomeDirName', () => {
  test('instance keys are filesystem-safe and injective', () => {
    const a = dingtalkHomeDirName('acc::space::dingtalk')
    expect(a).not.toContain(':')
    expect(a).not.toContain('/')
    const long = dingtalkHomeDirName(`${'x'.repeat(300)}::space::dingtalk`)
    expect(long.length).toBeLessThanOrEqual(46)
    expect(long.startsWith('h-')).toBe(true)
    expect(dingtalkHomeDirName('a::b::dingtalk')).not.toBe(dingtalkHomeDirName('a::c::dingtalk'))
  })
})

// ---------------------------------------------------------------------------
// POO-577 U4-B — the session's OWN authorization signal (the close guard's
// verdict input). 按 2B：等待逻辑不动，只补信号。钉钉的确认与结算同拍（轮询
// 确认 → 立即 settle connected），所以外部能观察到的窗口是「等待中一直
// false、结算后会话已撤」——authorized 真正起作用的路径在处理端关窗判定的
// 结算兜底（connectors-handler.isolated.ts）。
// ---------------------------------------------------------------------------

describe('POO-577 U4-B isSessionAuthorized (关窗判定信号)', () => {
  test('无会话 false；等待中（活会话未授权）false；connected 结算后 false', async () => {
    const root = makeTempRoot()
    let session: ReturnType<DingtalkConnectorDriver['startConnect']> | null = null
    try {
      const stagedRoot = join(root, 'dws-bin')
      const cliPath = writeFakeCli(root, `#!/bin/sh
case "$1 $2" in
  "auth login")
    echo '{"verification_url":"https://login.dingtalk.com/device?code=fake"}'
    exec sleep 30
    ;;
  "auth status")
    if [ -f "$FAKE_AUTH_FILE" ]; then
      echo '{"authenticated":true}'
    else
      echo '{"authenticated":false}'
    fi
    ;;
esac
`)
      // The grant lands ~300ms in — the status poll confirms and settles.
      const flagFile = join(root, 'auth-flag')
      setTimeout(() => writeFileSync(flagFile, '1'), 300)
      process.env.FAKE_AUTH_FILE = flagFile

      const driver = new DingtalkConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, runRootDir: stagedRoot, authPollIntervalMs: 100 })
      expect(driver.isSessionAuthorized('acc-u4-signal', 'space-u4')).toBe(false)
      session = driver.startConnect('acc-u4-signal', 'space-u4')
      // While the session is live and un-authorized, the signal stays false.
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(driver.hasActiveSession('acc-u4-signal', 'space-u4')).toBe(true)
      expect(driver.isSessionAuthorized('acc-u4-signal', 'space-u4')).toBe(false)
      // The poll confirms → connected settle (信号与结算同拍).
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')
      expect(driver.hasActiveSession('acc-u4-signal', 'space-u4')).toBe(false)
      expect(driver.isSessionAuthorized('acc-u4-signal', 'space-u4')).toBe(false)
    } finally {
      session?.cancel()
      delete process.env.FAKE_AUTH_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// Silence the unused-constant lint: the poll cadence export is part of the
// driver's public contract; assert it stays at the documented 2.5s.
describe('poll cadence contract', () => {
  test('production cadence stays 2.5s', () => {
    expect(DINGTALK_AUTH_POLL_INTERVAL_MS).toBe(2_500)
  })
})
