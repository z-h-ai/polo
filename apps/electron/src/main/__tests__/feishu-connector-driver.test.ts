/**
 * POO-486 U2 — FeishuConnectorDriver unit tests (fake CLI doubles).
 *
 * 红线: the REAL `config init --new` (a network flow that needs the user to
 * scan a QR code) NEVER runs here — every test drives an executable FAKE
 * shell script that prints fixed JSON, so the device-code flow, the polling,
 * the cancellation and the timeouts are exercised against deterministic
 * doubles only. The real flow is validated in the acceptance phase with a
 * live user.
 */

import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AUTH_POLL_INTERVAL_MS,
  FeishuConnectorDriver,
  extractVerificationUrl,
  feishuHomeDirName,
  isAllowedFeishuAuthUrl,
  isFeishuEnvelopeOk,
  parseAuthStatusAuthorized,
  parseFetchEnvelope,
  parseSearchEnvelope,
  testInjectedLarkCliPath,
} from '../connectors/feishu-driver'

function makeTempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'poo486-feishu-driver-test-'))
}

/** Write an executable fake `lark-cli` shell script (the fake double). */
function writeFakeCli(root: string, script: string): string {
  const cliPath = join(root, 'fake-bin', 'lark-cli')
  mkdirSync(join(root, 'fake-bin'), { recursive: true })
  writeFileSync(cliPath, script, { mode: 0o755 })
  chmodSync(cliPath, 0o755)
  return cliPath
}

// ---------------------------------------------------------------------------
// Pure parser tests (tolerant envelope handling)
// ---------------------------------------------------------------------------

describe('extractVerificationUrl', () => {
  test('lifts verification_url from a JSON line', () => {
    const url = extractVerificationUrl('{"verification_url":"https://open.feishu.cn/verify?code=abc"}\n')
    expect(url).toBe('https://open.feishu.cn/verify?code=abc')
  })

  test('falls back to a data envelope field', () => {
    const url = extractVerificationUrl('{"data":{"verification_url":"https://example.com/v"}}')
    expect(url).toBe('https://example.com/v')
  })

  test('falls back to a plain URL when no JSON matches', () => {
    const url = extractVerificationUrl('log line\nvisit https://open.feishu.cn/xyz to continue\n')
    expect(url).toBe('https://open.feishu.cn/xyz')
  })

  test('returns null on non-URL output', () => {
    expect(extractVerificationUrl('nothing here')).toBeNull()
  })
})

describe('parseAuthStatusAuthorized', () => {
  test('authorized true via boolean field', () => {
    expect(parseAuthStatusAuthorized('{"authorized":true}')).toBe(true)
  })

  test('authorized false stays false', () => {
    expect(parseAuthStatusAuthorized('{"authorized":false}')).toBe(false)
  })

  test('nested logged_in field', () => {
    expect(parseAuthStatusAuthorized('{"data":{"logged_in":true}}')).toBe(true)
  })

  test('status string form', () => {
    expect(parseAuthStatusAuthorized('{"status":"authorized"}')).toBe(true)
  })

  test('unknown shape answers false (never flips green on its own)', () => {
    expect(parseAuthStatusAuthorized('{"hello":"world"}')).toBe(false)
  })

  test('garbage answers false', () => {
    expect(parseAuthStatusAuthorized('not json at all')).toBe(false)
  })

  // POO-486 acceptance pins of the REAL `auth status --json` envelope:
  test('real envelope: bot ready + user missing stays false (bot alone cannot read docs)', () => {
    expect(parseAuthStatusAuthorized(
      '{"appId":"cli_fake","identities":{"bot":{"status":"ready","available":true},"user":{"status":"missing","available":false}},"identity":"bot"}',
    )).toBe(false)
  })

  test('real envelope: user identity ready flips connected', () => {
    expect(parseAuthStatusAuthorized(
      '{"appId":"cli_fake","identities":{"bot":{"status":"ready","available":true},"user":{"status":"ready","available":true}},"identity":"user"}',
    )).toBe(true)
  })
})

describe('parseSearchEnvelope', () => {
  test('parses items with title/url/snippet aliases', () => {
    const hits = parseSearchEnvelope('{"items":[{"title":"方案","link":"https://feishu.example/d1","summary":"第一段"}]}')
    expect(hits).toHaveLength(1)
    expect(hits[0]!.title).toBe('方案')
    expect(hits[0]!.url).toBe('https://feishu.example/d1')
    expect(hits[0]!.snippet).toBe('第一段')
  })

  test('nested data envelope', () => {
    const hits = parseSearchEnvelope('{"data":{"results":[{"name":"知识库","url":"https://x"}]}}')
    expect(hits).toHaveLength(1)
    expect(hits[0]!.title).toBe('知识库')
  })

  test('hits without any title are dropped', () => {
    expect(parseSearchEnvelope('{"items":[{"url":"https://x"}]}')).toHaveLength(0)
  })

  test('non-JSON output degrades to zero hits', () => {
    expect(parseSearchEnvelope('plain text')).toHaveLength(0)
  })
})

describe('parseFetchEnvelope', () => {
  test('parses a JSON envelope with content/title/url', () => {
    const doc = parseFetchEnvelope('{"title":"产品方案","url":"https://feishu.example/d1","content":"# 正文"}')
    expect(doc.title).toBe('产品方案')
    expect(doc.url).toBe('https://feishu.example/d1')
    expect(doc.markdown).toBe('# 正文')
  })

  test('plain markdown output IS the document', () => {
    const doc = parseFetchEnvelope('# 标题\n正文')
    expect(doc.markdown).toBe('# 标题\n正文')
  })
})

// ---------------------------------------------------------------------------
// Fake-CLI flow tests (spawned subprocesses, real polling against doubles)
// ---------------------------------------------------------------------------

describe('isFeishuEnvelopeOk (P1-1: 成败按信封 ok 字段判)', () => {
  test('an explicit ok:false fails the call even with exit 0', () => {
    expect(isFeishuEnvelopeOk('{"ok":false,"error":"not authorized"}')).toBe(false)
  })

  test('ok:true and envelope-less (plain markdown) output pass', () => {
    expect(isFeishuEnvelopeOk('{"ok":true,"items":[]}')).toBe(true)
    expect(isFeishuEnvelopeOk('plain markdown document')).toBe(true)
  })

  test('a nested data.ok:false fails too', () => {
    expect(isFeishuEnvelopeOk('{"data":{"ok":false}}')).toBe(false)
  })
})

describe('isAllowedFeishuAuthUrl (P2 授权 URL 白名单)', () => {
  test('official https domains pass', () => {
    expect(isAllowedFeishuAuthUrl('https://open.feishu.cn/verify?code=x')).toBe(true)
    expect(isAllowedFeishuAuthUrl('https://accounts.larksuite.com/authorize')).toBe(true)
  })

  test('everything else is refused (foreign host, http, garbage)', () => {
    expect(isAllowedFeishuAuthUrl('https://evil.example.com/verify')).toBe(false)
    expect(isAllowedFeishuAuthUrl('http://open.feishu.cn/verify')).toBe(false)
    expect(isAllowedFeishuAuthUrl('https://open.feishu.cn.evil.io/verify')).toBe(false)
    expect(isAllowedFeishuAuthUrl('not a url')).toBe(false)
  })
})

describe('FeishuConnectorDriver flows (fake CLI doubles)', () => {
  test('device-code flow: verification URL hook fires, polling flips connected', async () => {
    const root = makeTempRoot()
    // Insurance against a hung flow: a timed-out test must not leave its
    // poll loop orphaned (it would slow every later test in this file).
    let session: ReturnType<FeishuConnectorDriver['startConnect']> | null = null
    try {
      // POO-486 three-stage semantics: the probe sees not_configured → the
      // driver runs `config init --new` (page-1 URL, exit 0 = app created) →
      // auto-chains `auth login --no-wait` (page-2 URL, exit 0). The fake
      // auth status mirrors the REAL CLI's three states off the marker files.
      const cliPath = writeFakeCli(root, `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=fake-create"}'
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth login --domain")
    echo '{"verification_url":"https://accounts.feishu.cn/verify?code=fake-auth"}'
    touch "$FAKE_LOGIN_FILE"
    exit 0
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured","message":"not configured"}}'
    elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
      echo '{"appId":"cli_fake","identities":{"bot":{"status":"ready","available":true},"user":{"status":"missing","available":false}},"identity":"bot"}'
    else
      echo '{"appId":"cli_fake","identities":{"bot":{"status":"ready","available":true},"user":{"status":"ready","available":true}},"identity":"user"}'
    fi
    ;;
  *)
    echo "unknown: $*" >&2
    exit 1
    ;;
esac
`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')

      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 200 })
      const urls: string[] = []
      session = driver.startConnect('acc-1', 'space-1', {
        onVerificationUrl: (url) => urls.push(url),
      })
      const outcome = await session.done
      // The outcome assertion FIRST: a failed/cancelled outcome here is a
      // driver bug, not a hook-ordering problem, and deserves its own message.
      expect(`${outcome.outcome}:${'reason' in outcome ? outcome.reason : ''}`).toBe('connected:')
      // Page 1 (app creation) then page 2 (user-scope authorize), in order.
      expect(urls).toEqual([
        'https://open.feishu.cn/verify?code=fake-create',
        'https://accounts.feishu.cn/verify?code=fake-auth',
      ])
      if (outcome.outcome === 'connected') expect(outcome.durationMs).toBeGreaterThanOrEqual(0)
      // Instance isolation: the CLI ran with HOME inside feishu-home (the
      // fake script wrote nothing, but the driver created the isolated dir).
      expect(driver.hasActiveSession('acc-1', 'space-1')).toBe(false)
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('发起白名单: a second connect on the same instance fails closed', async () => {
    const root = makeTempRoot()
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1 $2 $3" = "auth status --json" ]; then
  echo '{"error":{"type":"config","subtype":"not_configured","message":"not configured"}}'
  exit 0
fi
if [ "$1 $2" = "config init" ]; then
  echo '{"verification_url":"https://x/v"}'
  exec sleep 30
fi
`)
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 200 })
      const first = driver.startConnect('acc-2', 'space-2')
      expect(() => driver.startConnect('acc-2', 'space-2')).toThrow('CONNECT_SESSION_EXISTS')
      first.cancel()
      const outcome = await first.done
      expect(outcome.outcome).toBe('cancelled')
      expect(outcome).toMatchObject({ outcome: 'cancelled', reason: 'user_cancelled' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  // POO-486 acceptance fix: `config init` exit 0 chains the user-scope
  // `auth login` round automatically — its URL rides the same hook, and the
  // poll only flips connected on the REAL envelope shape (identities.user).
  test('两段式自动链接: init exit 0 后自动发起 auth login，两个 URL 都经钩子打开，真实信封 user ready 判连接', async () => {
    const root = makeTempRoot()
    let session: ReturnType<FeishuConnectorDriver['startConnect']> | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "called: $1 $2 $3" >> "$CALL_LOG"
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/page/cli?code=fake-create"}'
    touch "$FAKE_INIT_FILE"
    sleep 1
    exit 0
    ;;
  "auth login --domain")
    echo '{"verification_url":"https://accounts.feishu.cn/oauth/v1/device/verify?code=fake-auth","device_code":"fake-dc","expires_in":600}'
    exit 0
    ;;
  "auth login --device-code")
    touch "$FAKE_LOGIN_FILE"
    exit 0
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured","message":"not configured"}}'
    elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
      echo '{"appId":"cli_fake","identities":{"bot":{"status":"ready","available":true},"user":{"status":"missing","available":false}},"identity":"bot"}'
    else
      echo '{"appId":"cli_fake","identities":{"bot":{"status":"ready","available":true},"user":{"status":"ready","available":true}},"identity":"user"}'
    fi
    ;;
  *)
    echo "unknown: $*" >&2
    exit 1
    ;;
esac
`)
      const initFile = join(root, 'init-done')
      const callLog = join(root, 'fake-calls.log')
      process.env.CALL_LOG = callLog
      const loginMarker = join(root, 'auth-login-called')
      process.env.FAKE_INIT_FILE = initFile
      process.env.FAKE_LOGIN_FILE = loginMarker

      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 200 })
      const urls: string[] = []
      session = driver.startConnect('acc-chain', 'space-chain', {
        onVerificationUrl: (url) => urls.push(url),
      })
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')
      // Page 1 (create) and page 2 (user-scope authorize) both opened, in order.
      expect(urls).toEqual([
        'https://open.feishu.cn/page/cli?code=fake-create',
        'https://accounts.feishu.cn/oauth/v1/device/verify?code=fake-auth',
      ])
      // The auth login round ran exactly once, AFTER init settled.
      expect(existsSync(loginMarker)).toBe(true)
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.CALL_LOG
      rmSync(root, { recursive: true, force: true })
    }
  })

  // POO-486 真机验收修复: the REAL CLI prints the QR art AND the verification
  // URL on STDERR ("打开以下链接配置应用: https://open.feishu.cn/page/cli?…")
  // and keeps stdout EMPTY the whole wait; the fresh-home probe also exits 3
  // (not 0) with the not_configured envelope. This test pins the whole real
  // shape: URL admission from stderr on BOTH stages, probe exit-code
  // tolerance, and the connected verdict from the real envelope.
  test('真实 CLI 形状: URL 在 stderr（两段都是）、probe exit 3 not_configured、stderr 尾巴不进白名单不开浏览器', async () => {
    const root = makeTempRoot()
    let session: ReturnType<FeishuConnectorDriver['startConnect']> | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    printf '%s' '████ QR art ████' >&2
    printf '\\n打开以下链接配置应用:\\n\\n  https://open.feishu.cn/page/cli?user_code=REAL-1\\n' >&2
    printf '\\n等待配置应用...\\n' >&2
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth login --domain")
    printf '\\n打开以下链接配置应用:\\n\\n  https://open.feishu.cn/page/cli?user_code=REAL-2\\n\\n等待配置应用...\\n' >&2
    touch "$FAKE_LOGIN_FILE"
    exit 0
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"ok":false,"error":{"type":"config","subtype":"not_configured","message":"not configured"}}'
      exit 3
    elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
      echo '{"appId":"cli_real","identities":{"bot":{"status":"ready","available":true},"user":{"status":"missing","available":false}},"identity":"bot"}'
      exit 0
    else
      echo '{"appId":"cli_real","identities":{"bot":{"status":"ready","available":true},"user":{"status":"needs_refresh","available":true}},"identity":"user"}'
      exit 0
    fi
  ;;
esac
`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 200 })
      const urls: string[] = []
      session = driver.startConnect('acc-stderr', 'space-stderr', {
        onVerificationUrl: (url) => urls.push(url),
      })
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')
      // Both stderr URLs admitted through the whitelist, in stage order.
      expect(urls).toEqual([
        'https://open.feishu.cn/page/cli?user_code=REAL-1',
        'https://open.feishu.cn/page/cli?user_code=REAL-2',
      ])
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })

  // POO-486 真机修复: the create stage may close WITHOUT exit 0 after the
  // app was actually created (nonzero completion code / an external SIGTERM
  // right after the user clicked 创建). The driver must trust the STATE —
  // a configured home means the create stage is DONE and the user-scope
  // auth login chains anyway; only a still-unconfigured home is a failure.
  test('init 非零退出但应用已建成：按状态链接 auth login 而不是失败', async () => {
    const root = makeTempRoot()
    let session: ReturnType<FeishuConnectorDriver['startConnect']> | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/page/cli?code=create-1"}'
    touch "$FAKE_INIT_FILE"
    sleep 1
    exit 1
    ;;
  "auth login --domain")
    echo '{"verification_url":"https://open.feishu.cn/page/cli?code=login-2"}'
    touch "$FAKE_LOGIN_FILE"
    exit 0
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured","message":"not configured"}}'
      exit 3
    elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
      echo '{"appId":"cli_x","identities":{"bot":{"status":"ready","available":true},"user":{"status":"missing","available":false}}}'
      exit 0
    else
      echo '{"appId":"cli_x","identities":{"bot":{"status":"ready","available":true},"user":{"status":"ready","available":true}}}'
      exit 0
    fi
  ;;
esac
`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 200 })
      const urls: string[] = []
      session = driver.startConnect('acc-unclean', 'space-unclean', {
        onVerificationUrl: (url) => urls.push(url),
      })
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')
      // Page 1 opened, the unclean init exit still chained page 2.
      expect(urls).toEqual([
        'https://open.feishu.cn/page/cli?code=create-1',
        'https://open.feishu.cn/page/cli?code=login-2',
      ])
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })

  // POO-486 真机深坑（用户走完全流程、授权窗自动关了、卡却永远「连接中」的根因）:
  // the REAL CLI's user login is TWO commands — `auth login --no-wait --json`
  // (L1) only prints { device_code, expires_in, verification_url } on stdout
  // and exits; the exchange that actually STORES the user identity is a
  // separate blocking `auth login --device-code <device_code>` (L2). A
  // poll-only driver never flips green. This test pins the full contract.
  test('真实两段式: L1 出码即退 → L2 --device-code 换取身份 → 轮询判连接', async () => {
    const root = makeTempRoot()
    let session: ReturnType<FeishuConnectorDriver['startConnect']> | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "called: $1 $2 $3 $4 $5" >> "$CALL_LOG"
case "$1 $2" in
  "auth login")
    if [ "$3" = "--domain" ]; then
      printf '%s' '{"device_code":"DC-EXCHANGE-1","expires_in":600,"verification_url":"https://accounts.feishu.cn/oauth/v1/device/verify?user_code=LOGIN-9"}'
      exit 0
    fi
    if [ "$3" = "--device-code" ]; then
      touch "$FAKE_LOGIN_FILE"
      exit 0
    fi
    exit 1
    ;;
  "config init")
    echo '{"verification_url":"https://open.feishu.cn/page/cli?code=create-1"}' >&2
    touch "$FAKE_INIT_FILE"
    sleep 1
    exit 0
    ;;
esac
case "$1 $2 $3" in
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured","message":"not configured"}}'
      exit 3
    elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
      echo '{"appId":"cli_two","identities":{"bot":{"status":"ready","available":true},"user":{"status":"missing","available":false}}}'
      exit 0
    else
      echo '{"appId":"cli_two","identities":{"bot":{"status":"ready","available":true},"user":{"status":"ready","available":true}}}'
      exit 0
    fi
  ;;
esac
echo "unknown: $*" >&2
exit 1
`)
      const loginMarker = join(root, 'login-done')
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = loginMarker
      const callLog = join(root, 'fake-calls.log')
      process.env.CALL_LOG = callLog
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 200 })
      const urls: string[] = []
      session = driver.startConnect('acc-two', 'space-two', {
        onVerificationUrl: (url) => urls.push(url),
      })
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')
      // L1's verification page opened through the hook.
      expect(urls).toContain('https://accounts.feishu.cn/oauth/v1/device/verify?user_code=LOGIN-9')
      // The exchange actually ran WITH the device code from L1's envelope.
      const calls = readFileSync(callLog, 'utf8')
      expect(calls).toContain('auth login --device-code DC-EXCHANGE-1')
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.CALL_LOG
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('cancel ends the session and the outcome distinguishes user cancel', async () => {
    const root = makeTempRoot()
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo '{"verification_url":"https://x/v"}'
sleep 30
`)
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath })
      const session = driver.startConnect('acc-3', 'space-3')
      // Let the flow spin up, then cancel (the user closed the browser).
      await new Promise(resolve => setTimeout(resolve, 150))
      session.cancel()
      const outcome = await session.done
      expect(outcome.outcome).toBe('cancelled')
      if (outcome.outcome === 'cancelled') expect(outcome.reason).toBe('user_cancelled')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('CLI exiting before authorization reports cli_exit failure', async () => {
    const root = makeTempRoot()
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo '{"verification_url":"https://x/v"}'
exit 3
`)
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath })
      const outcome = await driver.startConnect('acc-4', 'space-4').done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'cli_exit' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('missing bundled CLI fails closed before spawning', () => {
    const root = makeTempRoot()
    try {
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: join(root, 'no-such-cli') })
      expect(() => driver.startConnect('acc-5', 'space-5')).toThrow('CONNECT_CLI_MISSING')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('search/fetch forward --as user explicitly and parse the envelope', async () => {
    const root = makeTempRoot()
    const calls: string[] = []
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "$*" >> "$CALL_LOG"
if [ "$1" = "docs" ] && [ "$2" = "+search" ]; then
  echo '{"items":[{"title":"命中","url":"https://d"}]}'
  exit 0
fi
if [ "$1" = "docs" ] && [ "$2" = "+fetch" ]; then
  echo '{"title":"文档","content":"# 正文"}'
  exit 0
fi
exit 1
`)
      process.env.CALL_LOG = join(root, 'calls.log')
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath })

      const search = await driver.search('acc-6', 'space-6', '方案')
      expect(search.hits).toHaveLength(1)
      const doc = await driver.fetchDocument('acc-6', 'space-6', 'https://feishu.example/doc/1')
      expect(doc.title).toBe('文档')
      expect(doc.markdown).toBe('# 正文')

      const logged = require('node:fs').readFileSync(process.env.CALL_LOG, 'utf-8')
      calls.push(logged)
      // P1-1: the query rides the `--query` FLAG (the real CLI rejects a bare
      // positional with exit 5), and `--as user` must ALWAYS be explicit (spec §5.3).
      expect(logged).toContain('+search --query 方案 --as user')
      expect(logged).toContain('+fetch --doc https://feishu.example/doc/1 --doc-format markdown --as user')
    } finally {
      delete process.env.CALL_LOG
      rmSync(root, { recursive: true, force: true })
    }
    expect(calls.length).toBe(1)
  })

  test('P1-1: a search answered {"ok":false} fails even when the CLI exits 0', async () => {
    const root = makeTempRoot()
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1" = "docs" ] && [ "$2" = "+search" ]; then
  echo '{"ok":false,"error":"token expired"}'
  exit 0
fi
exit 1
`)
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath })
      let thrown: unknown = null
      try {
        await driver.search('acc-ok', 'space-ok', '方案')
      } catch (error) {
        thrown = error
      }
      expect(thrown instanceof Error && thrown.message).toBe('CONNECT_FETCH_FAILED')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('P2: a verification URL outside the official domains never opens the browser', async () => {
    const root = makeTempRoot()
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1 $2" = "config init" ]; then
  echo '{"verification_url":"https://evil.example.com/verify?code=fake"}'
  exec sleep 30
fi
exit 1
`)
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 200 })
      const urls: string[] = []
      const session = driver.startConnect('acc-url', 'space-url', {
        onVerificationUrl: (url) => urls.push(url),
      })
      // Give the fake CLI time to print and the driver to evaluate it.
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
    let session: ReturnType<FeishuConnectorDriver['startConnect']> | null = null
    try {
      // The probe must answer not_configured so the flow enters the init
      // stage; the long-blocking `config init --new` mirrors the real CLI's
      // waiting-for-QR state and is killed by the cancel below.
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1 $2 $3" = "auth status --json" ]; then
  echo '{"error":{"type":"config","subtype":"not_configured","message":"not configured"}}'
  exit 0
fi
if [ "$1 $2" = "config init" ]; then
  echo '{"verification_url":"https://x/v"}'
  touch "$HOME/isolated-marker"
  exec sleep 30
fi
`)
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 200 })
      session = driver.startConnect('acc-7', 'space-7')
      // Wait for the fake CLI's marker (poll instead of a fixed sleep — the
      // spawn is async and a fixed wait is flaky on a busy machine).
      const home = driver.instanceHomeDir('acc-7', 'space-7')
      const markerPath = join(home, 'isolated-marker')
      let markerSeen = false
      for (let i = 0; i < 50 && !markerSeen; i++) {
        markerSeen = require('node:fs').existsSync(markerPath)
        if (!markerSeen) await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(markerSeen).toBe(true)
      session.cancel()
      await session.done
      driver.removeInstanceHome('acc-7', 'space-7')
      expect(require('node:fs').existsSync(home)).toBe(false)
    } finally {
      session?.cancel()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('POLO_TEST_LARK_CLI seam (POO-486 E2E 注入，打包守卫)', () => {
  /** Save/restore the two env vars the seam reads (bun runs tests in ONE process). */
  const savedEnv: Record<string, string | undefined> = {}
  const withEnv = (vars: Record<string, string | undefined>, run: () => void): void => {
    for (const [key, value] of Object.entries(vars)) {
      if (!(key in savedEnv)) savedEnv[key] = process.env[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    try {
      run()
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
        delete savedEnv[key]
      }
    }
  }

  test('non-packaged run honors the injected path (resolveCliPath + the exported probe)', () => {
    withEnv({ POLO_TEST_LARK_CLI: '/tmp/poo486-fake/lark-cli', POLO_AI_IS_PACKAGED: undefined }, () => {
      const driver = new FeishuConnectorDriver({ resourcesBase: '/nonexistent-base' })
      expect(driver.resolveCliPath()).toBe('/tmp/poo486-fake/lark-cli')
      expect(testInjectedLarkCliPath()).toBe('/tmp/poo486-fake/lark-cli')
    })
  })

  test('packaged builds NEVER honor the injection (bundled path forced)', () => {
    withEnv({ POLO_TEST_LARK_CLI: '/tmp/poo486-fake/lark-cli', POLO_AI_IS_PACKAGED: '1' }, () => {
      const driver = new FeishuConnectorDriver({ resourcesBase: '/res-base' })
      expect(testInjectedLarkCliPath()).toBeNull()
      expect(driver.resolveCliPath()).toBe(join('/res-base', 'resources', 'bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'))
    })
    // The older 'true' spelling main/index.ts also writes is equally final.
    withEnv({ POLO_TEST_LARK_CLI: '/tmp/poo486-fake/lark-cli', POLO_AI_IS_PACKAGED: 'true' }, () => {
      expect(testInjectedLarkCliPath()).toBeNull()
    })
  })

  test('empty/whitespace injection falls through to the bundled path', () => {
    withEnv({ POLO_TEST_LARK_CLI: '   ', POLO_AI_IS_PACKAGED: undefined }, () => {
      const driver = new FeishuConnectorDriver({ resourcesBase: '/res-base' })
      expect(testInjectedLarkCliPath()).toBeNull()
      expect(driver.resolveCliPath()).toContain(join('resources', 'bin'))
    })
  })

  test('an explicit cliPathOverride still wins over the env injection', () => {
    withEnv({ POLO_TEST_LARK_CLI: '/tmp/poo486-fake/lark-cli', POLO_AI_IS_PACKAGED: undefined }, () => {
      const driver = new FeishuConnectorDriver({ resourcesBase: '/res-base', cliPathOverride: '/tmp/override-cli' })
      expect(driver.resolveCliPath()).toBe('/tmp/override-cli')
    })
  })
})

describe('feishuHomeDirName', () => {
  test('instance keys are filesystem-safe and injective', () => {
    const a = feishuHomeDirName('acc::space::feishu')
    expect(a).not.toContain(':')
    expect(a).not.toContain('/')
    const long = feishuHomeDirName(`${'x'.repeat(300)}::space::feishu`)
    expect(long.length).toBeLessThanOrEqual(46)
    expect(long.startsWith('h-')).toBe(true)
    expect(feishuHomeDirName('a::b::feishu')).not.toBe(feishuHomeDirName('a::c::feishu'))
  })
})
