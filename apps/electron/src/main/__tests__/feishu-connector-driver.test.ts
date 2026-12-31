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
import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ---------------------------------------------------------------------------
// POO-576 U3: pin a DEEP config dir BEFORE the driver module initializes its
// FEISHU_HOME_ROOT const (the imports below are dynamic on purpose). The
// FROOT tests need an instance home that cannot fit a 104-byte socket path —
// the same discipline as the *.isolated.ts lane (env pinned before import),
// applied inside this file. This also keeps every driver test off the real
// ~/.polo-ai.
// ---------------------------------------------------------------------------
const DEEP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo576-deep-config-'))
process.env.POLO_AI_CONFIG_DIR = join(DEEP_CONFIG_DIR, 'f'.repeat(60))

const {
  AUTH_POLL_INTERVAL_MS,
  FeishuConnectorDriver,
  classifyFeishuStepError,
  extractVerificationUrl,
  feishuHomeDirName,
  feishuStepClassToDetail,
  isAllowedFeishuAuthUrl,
  isFeishuEnvelopeOk,
  parseAuthStatusAuthorized,
  parseAuthStatusOwner,
  parseFetchEnvelope,
  parseSearchEnvelope,
  testInjectedLarkCliPath,
} = await import('../connectors/feishu-driver')
const { setLarkCliTmpRootForTests } = await import('../connectors/lark-cli-home')

// The dynamic import binds the class VALUE — type positions go through this
// alias (the ~20 `FeishuSessionHandle` below).
type FeishuDriverInstance = InstanceType<typeof FeishuConnectorDriver>
type FeishuSessionHandle = ReturnType<FeishuDriverInstance['startConnect']>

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
    let session: FeishuSessionHandle | null = null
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
    let session: FeishuSessionHandle | null = null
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
      // POO-663 U3 (acceptance 1): the host hook fires BETWEEN the create
      // page and the login page — the swap happens before the new window's
      // URL arrives.
      const events: string[] = []
      session = driver.startConnect('acc-chain', 'space-chain', {
        onVerificationUrl: (url) => {
          urls.push(url)
          events.push('url')
        },
        onCreateStageDone: () => events.push('swap'),
      })
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')
      // Page 1 (create) and page 2 (user-scope authorize) both opened, in order.
      expect(urls).toEqual([
        'https://open.feishu.cn/page/cli?code=fake-create',
        'https://accounts.feishu.cn/oauth/v1/device/verify?code=fake-auth',
      ])
      // Event order: url:create → swap → url:login.
      expect(events).toEqual(['url', 'swap', 'url'])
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
    let session: FeishuSessionHandle | null = null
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
    let session: FeishuSessionHandle | null = null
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
      // POO-663 U3 (acceptance 2): the state-probe path (init non-zero but
      // app configured) swaps the auth window too, BEFORE the login URL.
      const events: string[] = []
      session = driver.startConnect('acc-unclean', 'space-unclean', {
        onVerificationUrl: (url) => {
          urls.push(url)
          events.push('url')
        },
        onCreateStageDone: () => events.push('swap'),
      })
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')
      // Page 1 opened, the unclean init exit still chained page 2.
      expect(urls).toEqual([
        'https://open.feishu.cn/page/cli?code=create-1',
        'https://open.feishu.cn/page/cli?code=login-2',
      ])
      expect(events).toEqual(['url', 'swap', 'url'])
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
    let session: FeishuSessionHandle | null = null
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

  // POO-577 U4-E（错误分类表·无法判定）: a non-zero exit with NO recognizable
  // receipt no longer fails on the spot (the old 4-round cap is gone) — it
  // retries with backoff and fails after 5 CONSECUTIVE unclassified rounds
  // with the tool bucket.
  test('无法判定（非零退出无可识别回执）：退避重试，连续 5 轮后 failed cli_error detail tool_error', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      // 复审 7: exit 3 is the tool's explicit login refusal (not_confirmed,
      // see the dedicated case below) — this unclassifiable case uses exit 7.
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo '{"verification_url":"https://open.feishu.cn/verify?code=retry-x"}'
exit 7
`)
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, retryBackoffInitialMs: 10 })
      const urls: string[] = []
      session = driver.startConnect('acc-4', 'space-4', { onVerificationUrl: (url) => urls.push(url) })
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'cli_error', detail: 'tool_error' })
      // Each round re-issued its own page before giving up (1 + 4 retries).
      expect(urls.length).toBeGreaterThanOrEqual(5)
    } finally {
      session?.cancel()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('复审 7：L1 exit 3 = 工具明确拒绝 → 立即 failed cli_error detail not_confirmed（不重发）', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo '{"verification_url":"https://open.feishu.cn/verify?code=refused"}'
exit 3
`)
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, retryBackoffInitialMs: 10 })
      const startedAt = Date.now()
      session = driver.startConnect('acc-u4-exit3', 'space-u4')
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'cli_error', detail: 'not_confirmed' })
      if (outcome.outcome === 'failed') expect(outcome.message).toContain('exited 3')
      // 立即失败: no re-issue ladder before the verdict.
      expect(Date.now() - startedAt).toBeLessThan(5_000)
    } finally {
      session?.cancel()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('二轮 1：建应用阶段网络退出 → 立即 failed cli_exit detail network（撤回重试，建应用只跑一次）', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const callLog = join(root, 'init-calls.log')
      process.env.FAKE_CALL_LOG = callLog
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "called: $1 $2 $3" >> "$FAKE_CALL_LOG"
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=net-init"}'
    touch "$FAKE_INIT_FILE"
    echo 'fetch app_access_token failed: dial tcp: i/o timeout' >&2
    exit 2
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured"}}'
    else
      echo '{"identities":{"user":{"status":"missing","available":false}}}'
    fi
    ;;
esac
`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath })
      // POO-663 U3 (acceptance 3): a failed create stage NEVER swaps — the
      // hook stays silent on this path.
      let swapCalls = 0
      session = driver.startConnect('acc-u4-netinit', 'space-u4', {
        onCreateStageDone: () => {
          swapCalls += 1
        },
      })
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'cli_exit', detail: 'network' })
      expect(swapCalls).toBe(0)
      // The retry variant is WITHDRAWN: the create stage ran exactly once.
      const initCalls = readFileSync(callLog, 'utf-8').split('\n').filter(l => l.includes('config init')).length
      expect(initCalls).toBe(1)
    } finally {
      session?.cancel()
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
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
    let session: FeishuSessionHandle | null = null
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

// ===========================================================================
// POO-513 U5 — the message channel (preflight / consumer / owner parse /
// health / sendBotText / the connect flow's message stage)
// ===========================================================================

const {
  FeishuMessageConsumer,
  classifyConsumerExit,
  classifyPreflight,
  mapConsumeLine,
  parseEventStatusConsumers,
  sendBotText,
  startChannelHealthProbe,
} = await import('../connectors/feishu-message-channel')

/**
 * Poll until `check()` passes (POO-513 U5 tests run on a LOADED machine —
 * fixed sleeps flake; every child-process observation is polled instead).
 */
async function eventuallyU5(check: () => boolean, timeoutMs = 8_000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    // A throwing check (file not created yet, etc.) counts as "not yet".
    let ok = false
    try { ok = check() } catch { ok = false }
    if (ok) return
    if (Date.now() > deadline) throw new Error('eventuallyU5: condition not met in time')
    await Bun.sleep(stepMs)
  }
}

describe('parseAuthStatusOwner (POO-513 U5 主人身份解析)', () => {
  test('reads open_id and user_id from identities.user', () => {
    expect(parseAuthStatusOwner('{"identities":{"bot":{"status":"ready"},"user":{"status":"ready","open_id":"ou_1","user_id":"uid_9"}}}'))
      .toEqual({ openId: 'ou_1', userId: 'uid_9' })
  })

  test('open_id only', () => {
    expect(parseAuthStatusOwner('{"identities":{"user":{"open_id":"ou_2"}}}')).toEqual({ openId: 'ou_2' })
  })

  test('missing user block / empty fields → null (never throws)', () => {
    expect(parseAuthStatusOwner('{"identities":{"bot":{"status":"ready"}}}')).toBeNull()
    expect(parseAuthStatusOwner('{"identities":{"user":{}}}')).toBeNull()
    expect(parseAuthStatusOwner('garbage')).toBeNull()
  })
})

describe('parseAuthStatusOwner (POO-663 U1 驼峰真实形状)', () => {
  // The REAL lark-cli ≥1.0.98 envelope (本机亲跑): camelCase openId +
  // userName under identities.user. This is the shape the two e2e fixtures
  // (poo486/poo578) now mirror.
  test('real camelCase envelope: openId + userName → { openId }', () => {
    expect(parseAuthStatusOwner('{"ok":true,"appId":"cli_real","identities":{"bot":{"status":"ready","available":true},"user":{"status":"ready","available":true,"openId":"ou_real_1","userName":"悟知"}},"identity":"user"}'))
      .toEqual({ openId: 'ou_real_1' })
  })

  test('camelCase openId + userId → both ids', () => {
    expect(parseAuthStatusOwner('{"identities":{"user":{"status":"ready","openId":"ou_c","userId":"uid_c"}}}'))
      .toEqual({ openId: 'ou_c', userId: 'uid_c' })
  })

  test('mixed spellings: camelCase wins per field, the other field still read from snake', () => {
    expect(parseAuthStatusOwner('{"identities":{"user":{"openId":"ou_camel","user_id":"uid_snake"}}}'))
      .toEqual({ openId: 'ou_camel', userId: 'uid_snake' })
    expect(parseAuthStatusOwner('{"identities":{"user":{"open_id":"ou_snake","userId":"uid_camel"}}}'))
      .toEqual({ openId: 'ou_snake', userId: 'uid_camel' })
  })

  test('only the BOT identity carries openId → null (no deep search — the bot is never the owner)', () => {
    expect(parseAuthStatusOwner('{"ok":true,"identities":{"bot":{"status":"ready","available":true,"openId":"ou_bot_1"},"user":{"status":"missing","available":false}},"identity":"bot"}'))
      .toBeNull()
  })

  test('user ready/available but NO id fields → null (FCONN-06 pairing fallback)', () => {
    expect(parseAuthStatusOwner('{"identities":{"bot":{"status":"ready"},"user":{"status":"ready","available":true,"userName":"悟知"}}}'))
      .toBeNull()
  })

  test('camelCase whitespace-only ids → null', () => {
    expect(parseAuthStatusOwner('{"identities":{"user":{"openId":"   ","userId":"uid_x"}}}'))
      .toEqual({ userId: 'uid_x' })
  })
})

describe('classifyPreflight (dry-run 三态分类)', () => {
  test('ok → proceed', () => {
    expect(classifyPreflight(true, '{"ok":true}')).toEqual({ kind: 'ok' })
    expect(classifyPreflight(true, 'log noise\n{"ok":true,"data":{}}')).toEqual({ kind: 'ok' })
  })

  test('explicit ok:false envelope fails even with exit 0', () => {
    const verdict = classifyPreflight(true, '{"ok":false,"error":{"message":"denied"}}')
    expect(verdict.kind).not.toBe('ok')
  })

  test('missing permission + whitelisted link → missing_permission with the URL', () => {
    const verdict = classifyPreflight(false, '{"ok":false,"error":{"message":"permission denied; open https://open.feishu.cn/grant?code=1"}}')
    expect(verdict).toEqual({ kind: 'missing_permission', url: 'https://open.feishu.cn/grant?code=1' })
  })

  test('missing permission without a link → missing_permission with null url', () => {
    expect(classifyPreflight(false, 'im:message:receive permission denied')).toEqual({
      kind: 'missing_permission',
      url: null,
    })
  })

  test('a foreign-domain link is NOT lifted (授权域白名单)', () => {
    const verdict = classifyPreflight(false, 'permission denied; open https://evil.example.com/grant')
    expect(verdict).toEqual({ kind: 'missing_permission', url: null })
  })

  test('N7-①: Go 转义的 \\u0026 还原为 & 再取链接（真实 CLI 的 JSON 转义）', () => {
    // The real CLI (Go encoding/json) HTML-escapes '&' inside JSON strings.
    const pretty = [
      '{', '  "ok": false,', '  "error": {', '    "type": "permission",', '    "subtype": "missing_scope",',
      '    "message": "missing scopes: [im:message.p2p_msg:readonly]",',
      '    "hint": "open https://open.feishu.cn/page/launcher?clientID=cli_a1b2c3\\u0026addons=W10%3D to add the scopes"',
      '  }', '}',
    ].join('\n')
    const verdict = classifyPreflight(false, pretty)
    expect(verdict.kind).toBe('missing_permission')
    if (verdict.kind === 'missing_permission') {
      expect(verdict.url).toBe('https://open.feishu.cn/page/launcher?clientID=cli_a1b2c3&addons=W10%3D')
    }
  })

  test('other failures → other with a trimmed message', () => {
    const verdict = classifyPreflight(false, 'segmentation fault (core dumped)')
    expect(verdict.kind).toBe('other')
    if (verdict.kind === 'other') expect(verdict.message).toContain('segmentation fault')
  })

  test('POO-576 复审: 网络特征优先——输出含网络词+permission 词 → other（不再误判 missing_permission 删行）', () => {
    // The offline-boot repro: the dry run names a permission check but the
    // real cause is the network. A missing_permission verdict here would
    // make the boot-restore path IRREVERSIBLY delete a connected row.
    const netPerm = 'check permission failed: dial tcp: i/o timeout'
    expect(classifyPreflight(false, netPerm)).toEqual({
      kind: 'other',
      message: netPerm,
    })
    expect(classifyPreflight(false, 'permission denied while fetching app token: ECONNRESET').kind).toBe('other')
    // Without a network marker the permission branch still wins.
    expect(classifyPreflight(false, 'check permission failed').kind).toBe('missing_permission')
  })
})

describe('mapConsumeLine (入站映射：reply_to/root_id、非单聊丢、自发丢、去重)', () => {
  const seen = new Set<string>()

  test('maps a p2p text event: channelId=sender_id, text from JSON content', () => {
    const event = mapConsumeLine(JSON.stringify({
      data: {
        message_id: 'om-1',
        sender_id: 'ou_owner',
        chat_type: 'p2p',
        sender_type: 'user',
        content: JSON.stringify({ text: '你好 Polo' }),
        create_time: 1_700_000_000,
      },
    }), seen)
    expect(event).toMatchObject({ channelId: 'ou_owner', messageId: 'om-1', senderId: 'ou_owner', text: '你好 Polo', timestamp: 1_700_000_000_000 })
    expect('replyToMessageId' in event!).toBe(false)
  })

  test('reply_to wins; root_id is the fallback', () => {
    expect(mapConsumeLine(JSON.stringify({ message_id: 'a', sender_id: 'u', chat_type: 'p2p', reply_to: 'om-9', root_id: 'om-1' }), new Set())?.replyToMessageId).toBe('om-9')
    expect(mapConsumeLine(JSON.stringify({ message_id: 'a', sender_id: 'u', chat_type: 'p2p', root_id: 'om-1' }), new Set())?.replyToMessageId).toBe('om-1')
  })

  test('non-p2p chats are dropped; a MISSING chat_type passes (tolerant until U0 pins)', () => {
    expect(mapConsumeLine(JSON.stringify({ message_id: 'g1', sender_id: 'u', chat_type: 'group' }), new Set())).toBeNull()
    expect(mapConsumeLine(JSON.stringify({ message_id: 'd1', sender_id: 'u' }), new Set())).not.toBeNull()
  })

  test('the bot\'s own traffic is dropped', () => {
    expect(mapConsumeLine(JSON.stringify({ message_id: 'b1', sender_id: 'ou_bot', sender_type: 'bot', chat_type: 'p2p' }), new Set())).toBeNull()
  })

  test('duplicate message_id is dropped (内存去重)', () => {
    const local = new Set<string>()
    expect(mapConsumeLine(JSON.stringify({ message_id: 'dup', sender_id: 'u', chat_type: 'p2p' }), local)).not.toBeNull()
    expect(mapConsumeLine(JSON.stringify({ message_id: 'dup', sender_id: 'u', chat_type: 'p2p' }), local)).toBeNull()
  })

  test('non-JSON lines and id-less events are dropped', () => {
    expect(mapConsumeLine('chatty log line', new Set())).toBeNull()
    expect(mapConsumeLine(JSON.stringify({ sender_id: 'u', chat_type: 'p2p' }), new Set())).toBeNull()
  })
})

describe('parseEventStatusConsumers / classifyConsumerExit', () => {
  test('deep-finds the active consumer count; unparsable → null', () => {
    expect(parseEventStatusConsumers('{"ok":true,"data":{"consumers":1}}')).toBe(1)
    expect(parseEventStatusConsumers('{"active_consumers":2}')).toBe(2)
    expect(parseEventStatusConsumers('not json')).toBeNull()
  })

  test('P2-2: status 解析兼容字符串数字与数组形态（读不出的形态仍 null）', () => {
    expect(parseEventStatusConsumers('{"ok":true,"data":{"consumers":"1"}}')).toBe(1)
    expect(parseEventStatusConsumers('{"ok":true,"data":{"consumers":[{"id":"c-1"},{"id":"c-2"}]}}')).toBe(2)
    expect(parseEventStatusConsumers('{"ok":true,"data":{"consumer_count":"0"}}')).toBe(0)
    // Unreadable shapes stay null — never a fake readiness.
    expect(parseEventStatusConsumers('{"ok":true,"data":{"consumers":"many"}}')).toBeNull()
    // N7-②: an EMPTY consumers array keeps scanning the other fields.
    expect(parseEventStatusConsumers('{"ok":true,"data":{"consumers":[],"active_consumers":1}}')).toBe(1)
  })

  test('exit classification: exit 3 → revoked；error.type 认证类 → revoked；其余 → transient', () => {
    // N3: the exit CODE is the contract signal — even with no readable tail.
    expect(classifyConsumerExit('', 3)).toBe('revoked')
    expect(classifyConsumerExit('garbage noise', 3)).toBe('revoked')
    // error.TYPE authentication-shaped (message text is irrelevant now).
    expect(classifyConsumerExit('{"ok":false,"error":{"type":"auth","message":"token expired"}}')).toBe('revoked')
    expect(classifyConsumerExit('segmentation fault (core dumped)')).toBe('transient')
    expect(classifyConsumerExit('')).toBe('transient')
    // N3: free-text wording alone NO LONGER revokes — only structured
    // evidence (exit 3 / error.type) does (message/hint 正则已删).
    expect(classifyConsumerExit('...revoked...')).toBe('transient')
    expect(classifyConsumerExit('unauthorized request')).toBe('transient')
  })

  test('N3: 多行美化信封整段解析（真实 CLI 的 stderr 格式）+ message/hint 不参与判定', () => {
    // The REAL lark-cli prints envelopes PRETTY-PRINTED (multi-line) — the
    // old per-line scan never parsed it. error.type is the ONLY text signal.
    const pretty = (o: unknown): string => JSON.stringify(o, null, 2)
    expect(classifyConsumerExit(pretty({ ok: false, error: { type: 'auth', subtype: 'missing_token', message: 'no app credentials' } }))).toBe('revoked')
    // Network/internal whose MESSAGE names the token endpoint → transient.
    expect(classifyConsumerExit(pretty({ ok: false, error: { type: 'internal', message: 'bus handshake failed: fetch app_access_token: dial tcp: i/o timeout' } }))).toBe('transient')
    // HINT mentions the auth command → transient (hint never matches).
    expect(classifyConsumerExit(pretty({ ok: false, error: { type: 'network', message: 'bus dial: connection refused', hint: 'check the network, then `lark-cli auth status`' } }))).toBe('transient')
    // not_configured (type=config) → transient.
    expect(classifyConsumerExit('{\n  "ok": false,\n  "error": {\n    "type": "config",\n    "subtype": "not_configured",\n    "message": "not configured"\n  }\n}')).toBe('transient')
    // The envelope may ride with stderr noise around it (outermost span).
    expect(classifyConsumerExit('some cli chatter\n{"ok":false,"error":{"type":"auth","message":"x"}}\nmore chatter')).toBe('revoked')
    // Normal lifecycle markers → transient.
    expect(classifyConsumerExit('[event] ready event_key=im.message.receive_v1\n[event] exited — received 12 event(s) in 3600s (reason: signal)')).toBe('transient')
  })

  test('P1-2: 退出判定只认 stderr 自由文本 + 结构化认证信封', () => {
    // A structured envelope whose error family is NOT auth-shaped stays
    // transient — a bare ok:false no longer kills the connection (P2-2 同根).
    expect(classifyConsumerExit('{"ok":false,"error":{"type":"internal","message":"internal dry-run error"}}')).toBe('transient')
    // The consumer's tail never contains normal stdout event lines, so a
    // user text mentioning auth words cannot classify.
    expect(classifyConsumerExit('consume: connection reset by peer')).toBe('transient')
  })

  test('POO-576 审查: 网络特征优先——tail 同时含网络特征与 bus daemon 报错 → transient（不误判 permanent）', () => {
    // The reviewer's ordering case: the tool's bus-daemon signature AND a
    // network failure marker in the SAME tail. The network signature wins —
    // a permanent verdict used to be unrecoverable (row deletion), so one
    // flaky network drop must never classify as permanent.
    const combined = 'failed to start event bus daemon: bus did not become ready within 3s (dial tcp: read ECONNRESET)'
    expect(classifyConsumerExit(combined, 5)).toBe('transient')
    // The same ordering for the auth shapes: network wording beats exit 3
    // and the auth envelope too.
    expect(classifyConsumerExit('{"ok":false,"error":{"type":"auth","message":"token expired"}}\nfetch failed: ETIMEDOUT', 3)).toBe('transient')
    // WITHOUT a network marker the classifications are unchanged.
    expect(classifyConsumerExit('failed to start event bus daemon: bus did not become ready within 3s', 5)).toBe('permanent')
    expect(classifyConsumerExit('{"ok":false,"error":{"type":"auth","message":"token expired"}}', 3)).toBe('revoked')
  })
})

describe('sendBotText (按 open_id 回发，正文走 stdin)', () => {
  test('writes the body to stdin and deep-finds message_id', async () => {
    const root = makeTempRoot()
    try {
      const stdinFile = join(root, 'send-stdin.txt')
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1" = "im" ]; then
  cat > "$FAKE_SEND_STDIN"
  echo '{"ok":true,"data":{"message_id":"om-42"}}'
  exit 0
fi
echo "unexpected: $*" >&2
exit 9
`)
      process.env.FAKE_SEND_STDIN = stdinFile
      const result = await sendBotText(
        { cliPath, home: root, env: { ...process.env } },
        'ou_owner',
        '你好，我是 Polo。以后可以直接在这里交代事情。',
      )
      expect(result.messageId).toBe('om-42')
      expect(readFileSync(stdinFile, 'utf-8')).toBe('你好，我是 Polo。以后可以直接在这里交代事情。')
    } finally {
      delete process.env.FAKE_SEND_STDIN
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('R2 B3: rich (markdown link in the text) → --markdown; plain text → --text', async () => {
    const root = makeTempRoot()
    try {
      const argsFile = join(root, 'send-args.txt')
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1" = "im" ]; then
  echo "$*" >> "$FAKE_SEND_ARGS"
  cat > /dev/null
  echo '{"ok":true,"data":{"message_id":"om-rich"}}'
  exit 0
fi
exit 9
`)
      process.env.FAKE_SEND_ARGS = argsFile
      await sendBotText(
        { cliPath, home: root, env: { ...process.env } },
        'ou_owner',
        '[部署上线 › 报价单运费](poloai://workspace/ws/project/p/session/s)\n\n正文',
        { rich: true },
      )
      await sendBotText(
        { cliPath, home: root, env: { ...process.env } },
        'ou_owner',
        '纯文本回复，没有任何链接标记。',
      )
      const args = readFileSync(argsFile, 'utf-8').trim().split('\n')
      console.log('[sendBotText] args lines:', JSON.stringify(args))
      expect(args[0]).toContain('--markdown')
      expect(args[0]).not.toContain('--text')
      expect(args[1]).toContain('--text')
      expect(args[1]).not.toContain('--markdown')
    } finally {
      delete process.env.FAKE_SEND_ARGS
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a non-zero exit throws (caller logs and continues)', async () => {
    const root = makeTempRoot()
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1" = "im" ]; then
  cat > /dev/null
  echo '{"ok":false,"error":{"message":"send rejected"}}' >&2
  exit 4
fi
exit 9
`)
      expect(sendBotText({ cliPath, home: root, env: { ...process.env } }, 'ou_x', 'hi')).rejects.toThrow('sendBotText failed')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('startChannelHealthProbe (解析成功且未授权 → 判撤销)', () => {
  test('unauthorized fires onRevoked once and stops itself; unknown never fires', async () => {
    const root = makeTempRoot()
    let revoked = 0
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1 $2" = "auth status" ]; then
  if [ -f "$FAKE_AUTH_UNKNOWN" ]; then
    echo '{"weird":"shape"}'
  else
    echo '{"identities":{"bot":{"status":"missing","available":false},"user":{"status":"missing","available":false}}}'
  fi
  exit 0
fi
exit 9
`)
      const handle = startChannelHealthProbe({
        ctx: { cliPath, home: root, env: { ...process.env } },
        onRevoked: () => { revoked += 1 },
        intervalMs: 40,
      })
      await eventuallyU5(() => revoked === 1)
      handle.stop()
      expect(revoked).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('POO-576 复审: ensureCtx 返回 null → 该拍探测跳过（零 CLI 调用）；恢复提供 ctx 后探测照常触发', async () => {
    const root = makeTempRoot()
    let revoked = 0
    try {
      const probeLog = join(root, 'probe-calls.log')
      process.env.FAKE_PROBE_LOG = probeLog
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1 $2" = "auth status" ]; then
  echo probe >> "$FAKE_PROBE_LOG"
  echo '{"identities":{"user":{"status":"missing","available":false}}}'
  exit 0
fi
exit 1
`)
      const ctx = { cliPath, home: root, env: { ...process.env } }
      let provideCtx = false
      const probeCalls = (): number =>
        existsSync(probeLog) ? readFileSync(probeLog, 'utf-8').trim().split('\n').filter(Boolean).length : 0
      const handle = startChannelHealthProbe({
        ctx,
        onRevoked: () => { revoked += 1 },
        ensureCtx: () => (provideCtx ? ctx : null),
        intervalMs: 40,
      })
      // Several ticks with ensureCtx → null: the probe NEVER runs (no CLI
      // process against the ctx), no revoke, and the cadence survives.
      await Bun.sleep(300)
      expect(probeCalls()).toBe(0)
      expect(revoked).toBe(0)
      // Providing the ctx resumes probing — the unauthorized answer fires
      // onRevoked exactly once and the probe stops itself.
      provideCtx = true
      await eventuallyU5(() => revoked === 1, 8_000)
      handle.stop()
      expect(probeCalls()).toBeGreaterThanOrEqual(1)
    } finally {
      delete process.env.FAKE_PROBE_LOG
      rmSync(root, { recursive: true, force: true })
    }
  }, 15_000)
})

describe('FeishuMessageConsumer (NDJSON / 退出分类 / 退避重拉 / 停机顺序)', () => {
  test('incremental NDJSON: events map; the stdin pipe stays open until stop() closes it, then event stop runs (and --force after a failed first stop)', async () => {
    const root = makeTempRoot()
    try {
      const callLog = join(root, 'calls.log')
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "args: $*" >> "$FAKE_CALL_LOG"
case "$1 $2" in
  "event consume")
    echo '{"data":{"message_id":"ok-1","sender_id":"ou_owner","chat_type":"p2p","content":"{\\\"text\\\":\\\"first\\\"}"}}'
    echo 'not json at all'
    echo '{"data":{"message_id":"ok-1","sender_id":"ou_owner","chat_type":"p2p"}}'
    echo '{"data":{"message_id":"grp-1","sender_id":"ou_x","chat_type":"group"}}'
    echo '{"data":{"message_id":"bot-1","sender_id":"ou_bot","sender_type":"bot","chat_type":"p2p"}}'
    # Block on stdin — the consumer's stdin must stay OPEN until stop().
    if read _; then :; fi
    echo "stdin-eof" >> "$FAKE_CALL_LOG"
    exit 0
    ;;
  "event status")
    echo '{"ok":true,"data":{"consumers":1}}'
    exit 0
    ;;
  "event stop")
    echo "event-stop args: $*" >> "$FAKE_CALL_LOG"
    if [ -f "$FAKE_STOP_FAIL" ]; then exit 4; fi
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`)
      process.env.FAKE_CALL_LOG = callLog
      // The ctx env is snapshotted at construction — stop-failure marker
      // must exist (as a FILE, the fake checks -f) BEFORE that.
      writeFileSync(join(root, 'stop-fail'), '')
      process.env.FAKE_STOP_FAIL = join(root, 'stop-fail')
      const events: Array<{ messageId: string }> = []
      const exits: string[] = []
      const states: string[] = []
      const consumer = new FeishuMessageConsumer({
        ctx: { cliPath, home: root, env: { ...process.env } },
        onEvent: (event) => { events.push({ messageId: event.messageId }) },
        onState: (state) => { states.push(state) },
        onExit: (kind) => { exits.push(kind) },
        backoffBaseMs: 20,
      })
      consumer.start()
      // Only the ONE routable event arrived (duplicate/group/bot/garbage dropped).
      await eventuallyU5(() => events.length === 1)
      expect(events).toEqual([{ messageId: 'ok-1' }])
      expect(exits).toHaveLength(0)
      expect(consumer.revoked).toBe(false)

      // Stop: stdin closes first (the fake logs 'stdin-eof'), then event stop;
      // with FAKE_STOP_FAIL the first event stop fails and --force follows.
      process.env.FAKE_STOP_FAIL = '1'
      await consumer.stop()
      const lines = readFileSync(callLog, 'utf-8').trim().split('\n')
      expect(lines.some((l) => l.startsWith('args: event consume im.message.receive_v1 --as bot'))).toBe(true)
      const eofAt = lines.findIndex((l) => l === 'stdin-eof')
      const stopAt = lines.findIndex((l) => l.startsWith('event-stop args: event stop'))
      const forceAt = lines.findIndex((l) => l.startsWith('event-stop args: event stop --force'))
      expect(eofAt).toBeGreaterThan(-1)
      expect(stopAt).toBeGreaterThan(eofAt)
      expect(forceAt).toBeGreaterThan(stopAt)
      // The transient exit during stopping never reported unavailable.
      // POO-664 U5 行为变更: the consumer NOW reports readiness once per
      // process (markReady → onState('ready')) — the state trail may carry
      // 'ready', but a stop-time transient exit must NEVER add
      // 'unavailable' (the row keeps its honest state).
      expect(states.some((s) => s === 'unavailable')).toBe(false)
    } finally {
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_STOP_FAIL
      rmSync(root, { recursive: true, force: true })
    }
  }, 20_000)

  test('a transient exit backs off and re-pulls; a revoked exit does not restart', async () => {
    const root = makeTempRoot()
    try {
      const callLog = join(root, 'calls.log')
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "args: $*" >> "$FAKE_CALL_LOG"
case "$1 $2" in
  "event consume")
    if [ ! -f "$FAKE_CONSUME_AUTH" ]; then
      exit 1   # plain crash → transient → re-pull after the backoff
    fi
    echo '{"ok":false,"error":{"type":"auth","message":"token expired"}}'
    exit 3   # auth-shaped → revoked, no restart
    ;;
  *)
    exit 0
    ;;
esac
`)
      process.env.FAKE_CALL_LOG = callLog
      // The auth-crash marker is a FILE (the fake checks -f) — flipping
      // mid-test writes the file, visible to any future spawn regardless of
      // the consumer's construction-time env snapshot.
      const authMarker = join(root, 'consume-auth')
      rmSync(authMarker, { force: true })
      // The PATH rides the (snapshotted) env; presence is the FILE — flips
      // write/remove the file, visible to every spawn.
      process.env.FAKE_CONSUME_AUTH = authMarker
      const exits: string[] = []
      const states: string[] = []
      const consumer = new FeishuMessageConsumer({
        ctx: { cliPath, home: root, env: { ...process.env } },
        onEvent: () => {},
        onState: (state) => { states.push(state) },
        onExit: (kind) => { exits.push(kind) },
        backoffBaseMs: 20,
      })
      consumer.start()
      // Transient re-pull happened (two consume spawns) and the state dipped.
      const consumeCallCount = (): number =>
        readFileSync(callLog, 'utf-8').split('\n').filter((l) => l.startsWith('args: event consume')).length
      await eventuallyU5(() => consumeCallCount() >= 2)
      expect(states).toContain('unavailable')
      expect(exits).toHaveLength(0)

      // Now flip the fake to the auth-shaped exit → revoked, no more restarts.
      writeFileSync(authMarker, '')
      await eventuallyU5(() => exits.length === 1)
      expect(exits).toEqual(['revoked'])
      expect(consumer.revoked).toBe(true)
      const callsAfterRevoked = consumeCallCount()
      await Bun.sleep(200)
      expect(consumeCallCount()).toBe(callsAfterRevoked)
      await consumer.stop()
    } finally {
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_CONSUME_AUTH
      rmSync(root, { recursive: true, force: true })
    }
  }, 20_000)

  test('POO-576 审查: 入口被删后消费者重启仍能拿有效 HOME——ensureEnv 在每次 spawn 前重建入口', async () => {
    const root = makeTempRoot()
    const entryRoot = mkdtempSync(join('/tmp', 'poo576-entry-root-'))
    let consumer: InstanceType<typeof FeishuMessageConsumer> | null = null
    try {
      setLarkCliTmpRootForTests(entryRoot)
      const { ensureLarkCliHome, resolveLarkCliHome, disposeLarkCliHome } = await import('../connectors/lark-cli-home')
      const { instanceCliEnv } = await import('../connectors/feishu-driver')
      // Deep real home + seeded tmp root → the alias branch.
      const realHome = join(root, 'a'.repeat(60))
      mkdirSync(realHome, { recursive: true })
      const plan = resolveLarkCliHome(realHome)
      const aliasDir = plan.aliasDir!

      // First consume spawn exits transiently (schedules the restart);
      // every later spawn announces readiness and blocks on stdin.
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "home: $HOME" >> "$FAKE_HOME_LOG"
if [ "$1 $2" = "event consume" ]; then
  if [ ! -f "$FAKE_FIRST_DONE" ]; then
    touch "$FAKE_FIRST_DONE"
    exit 1
  fi
  echo '[event] ready event_key=im.message.receive_v1' >&2
  if read _; then :; fi
  exit 0
fi
exit 0
`)
      const homeLog = join(root, 'homes.log')
      process.env.FAKE_HOME_LOG = homeLog
      const firstDone = join(root, 'first-done')
      rmSync(firstDone, { force: true })
      process.env.FAKE_FIRST_DONE = firstDone

      consumer = new FeishuMessageConsumer({
        ctx: {
          cliPath,
          home: plan.home,
          env: instanceCliEnv(plan.home),
          ensureEnv: () => {
            // The orchestrator's wiring: rebuild the entry before every spawn.
            ensureLarkCliHome(plan)
            return instanceCliEnv(plan.home)
          },
        },
        onEvent: () => {},
        // POO-576 复审: 300ms backoff — at 20ms the restart could fire
        // between the home-log poll ticks (25ms) and the deletion below,
        // racing the very ordering this case pins.
        backoffBaseMs: 300,
      })
      consumer.start()
      // Wait for the FIRST spawn's home line, then delete the whole entry
      // (the temp cleaner's heaviest sweep).
      await eventuallyU5(() => existsSync(homeLog) && readFileSync(homeLog, 'utf-8').trim().split('\n').length >= 1)
      rmSync(aliasDir, { recursive: true, force: true })
      expect(existsSync(aliasDir)).toBe(false)

      // The restart backoff fires → start() → ensureEnv REBUILDS the entry
      // at the same stable path → the second spawn still runs under a LIVE
      // entry HOME (not a dangling symlink).
      await eventuallyU5(() => readFileSync(homeLog, 'utf-8').trim().split('\n').length >= 2)
      expect(existsSync(aliasDir)).toBe(true)
      const homes = readFileSync(homeLog, 'utf-8').trim().split('\n')
      expect(homes[0]).toBe(`home: ${plan.home}`)
      expect(homes[1]).toBe(`home: ${plan.home}`)
      // The rebuilt entry still resolves INTO the real home.
      expect(existsSync(join(plan.home, 'probe'))).toBe(false)
      writeFileSync(join(realHome, 'probe'), 'x')
      expect(existsSync(join(plan.home, 'probe'))).toBe(true)

      await consumer.stop()
      disposeLarkCliHome(plan)
    } finally {
      consumer?.stop().catch(() => {})
      setLarkCliTmpRootForTests(null)
      delete process.env.FAKE_HOME_LOG
      delete process.env.FAKE_FIRST_DONE
      rmSync(root, { recursive: true, force: true })
      rmSync(entryRoot, { recursive: true, force: true })
    }
  }, 20_000)

  test('P1-2: 正文含 auth 词汇的事件行不毒化退出分类（瞬断仍 transient）；stderr 认证信封仍 revoked', async () => {
    const root = makeTempRoot()
    try {
      const callLog = join(root, 'calls.log')
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "args: $*" >> "$FAKE_CALL_LOG"
case "$1 $2" in
  "event consume")
    if [ ! -f "$FAKE_CONSUME_AUTH" ]; then
      # The reviewer's repro: the OWNER's text mentions auth words — a
      # NORMAL event line on stdout — then the process dies the way a
      # transient network drop does (stderr complaint, exit 1, NO envelope).
      echo '{"message_id":"om_1","chat_id":"oc_1","chat_type":"p2p","sender_id":"ou_owner","sender_type":"user","content":"{\\\"text\\\":\\\"帮我看下这个 OAuth token 报错\\\"}","create_time":"1712345678901"}'
      echo 'consume: connection reset by peer' >&2
      exit 1
    fi
    # stderr structured auth envelope → revoked.
    echo '{"ok":false,"error":{"type":"auth","message":"token expired"}}' >&2
    exit 3
    ;;
  *)
    exit 0
    ;;
esac
`)
      process.env.FAKE_CALL_LOG = callLog
      const authMarker = join(root, 'consume-auth')
      rmSync(authMarker, { force: true })
      process.env.FAKE_CONSUME_AUTH = authMarker
      const events: string[] = []
      const exits: string[] = []
      const states: string[] = []
      const consumer = new FeishuMessageConsumer({
        ctx: { cliPath, home: root, env: { ...process.env } },
        onEvent: (event) => { events.push(`${event.senderId}:${event.text}`) },
        onState: (state) => { states.push(state) },
        onExit: (kind) => { exits.push(kind) },
        backoffBaseMs: 20,
      })
      consumer.start()
      // The event DELIVERED despite its auth-flavored user text…
      await eventuallyU5(() => events.length === 1)
      expect(events[0]).toBe('ou_owner:帮我看下这个 OAuth token 报错')
      // …and the exit is TRANSIENT (re-pull), not a revoked mis-kill.
      const consumeCallCount = (): number =>
        readFileSync(callLog, 'utf-8').split('\n').filter((l) => l.startsWith('args: event consume')).length
      await eventuallyU5(() => consumeCallCount() >= 2)
      expect(exits).toHaveLength(0)
      expect(states).toContain('unavailable')

      // Now the structured auth envelope on stderr → revoked, no restart.
      writeFileSync(authMarker, '')
      await eventuallyU5(() => exits.length === 1)
      expect(exits).toEqual(['revoked'])
      expect(consumer.revoked).toBe(true)
      const callsAfterRevoked = consumeCallCount()
      await Bun.sleep(150)
      expect(consumeCallCount()).toBe(callsAfterRevoked)
      await consumer.stop()
    } finally {
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_CONSUME_AUTH
      rmSync(root, { recursive: true, force: true })
    }
  }, 20_000)
})

describe('连接流程消息阶段 (identity ready → message stage)', () => {
  /**
   * The shared fake CLI for the message-stage flow tests: the legacy
   * three-stage identity flow (marker files) PLUS the U5 subcommands
   * (dry-run preflight, long consume, event status, event stop). The dry-run
   * verdict is scriptable via marker files.
   */
  function writeMessageStageCli(root: string): string {
    return writeFakeCli(root, `#!/bin/sh
echo "args: $*" >> "$FAKE_CALL_LOG"
if [ "$1 $2 $3" = "auth status --json" ]; then
  if [ ! -f "$FAKE_INIT_FILE" ]; then
    echo '{"error":{"type":"config","subtype":"not_configured"}}'
  elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
    echo '{"identities":{"bot":{"status":"missing","available":false},"user":{"status":"missing","available":false}}}'
  else
    echo '{"identities":{"bot":{"status":"ready"},"user":{"status":"ready","available":true,"openId":"ou_owner","userId":"uid_1","userName":"Polo 主人"}},"identity":"user"}'
  fi
  exit 0
fi
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=fake-create"}'
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth login --domain")
    echo '{"verification_url":"https://accounts.feishu.cn/verify?code=fake-auth","device_code":"fake-dc"}'
    exit 0
    ;;
  "auth login --device-code")
    touch "$FAKE_LOGIN_FILE"
    exit 0
    ;;
esac
if [ "$1" = "event" ] && [ "$2" = "consume" ]; then
  echo "consume-args: $*" >> "$FAKE_CALL_LOG"
  if [ "$6" = "--dry-run" ]; then
    if [ -f "$FAKE_DRYRUN_NETWORK" ]; then
      echo 'fetch app_access_token failed: dial tcp: i/o timeout' >&2
      exit 9
    fi
    if [ -f "$FAKE_DRYRUN_OK" ]; then
      echo '{"ok":true}'
      exit 0
    elif [ -f "$FAKE_DRYRUN_DENY" ]; then
      echo '{"ok":false,"error":{"message":"permission denied; open https://open.feishu.cn/grant?code=im-1 to continue"}}'
      exit 5
    elif [ -f "$FAKE_DRYRUN_DENY_NOLINK" ]; then
      echo '{"ok":false,"error":{"message":"permission denied"}}'
      exit 5
    fi
    echo '{"ok":false,"error":{"message":"internal dry-run error"}}'
    exit 7
  fi
  # Long consume: an auth-crash mode exits IMMEDIATELY (revoked during
  # startup); otherwise it blocks on stdin — the consumer's stdin must stay
  # OPEN until stop() — and exits cleanly on EOF.
  if [ "$FAKE_CONSUME_MODE" = "auth-crash" ]; then
    echo '{"ok":false,"error":{"type":"auth","message":"token expired"}}'
    exit 3
  fi
  # 二轮 2: every consume invocation dies a NETWORK death — the re-arm guard
  # (dead + restartPending + network tail) must NOT keep re-arming forever.
  if [ "$FAKE_CONSUME_MODE" = "net-crash" ]; then
    echo 'fetch app_access_token: dial tcp: i/o timeout' >&2
    exit 1
  fi
  # N2（修复轮 2）: the CLI's documented readiness line on stderr — when the
  # marker is set, announce readiness BEFORE blocking on stdin.
  if [ -f "$FAKE_CONSUME_READY" ]; then
    echo '[event] ready event_key=im.message.receive_v1' >&2
  fi
  if read _; then :; fi
  echo "stdin-eof" >> "$FAKE_CALL_LOG"
  exit 0
fi
if [ "$1 $2" = "event status" ]; then
  if [ -f "$FAKE_STATUS_READY" ]; then
    echo '{"ok":true,"data":{"consumers":1}}'
  else
    echo '{"ok":true,"data":{"consumers":0}}'
  fi
  exit 0
fi
if [ "$1 $2" = "event stop" ]; then
  echo "event-stop" >> "$FAKE_CALL_LOG"
  exit 0
fi
echo "unknown: $*" >&2
exit 1
`)
  }

  test('身份就绪进消息阶段：预检过才落 connected 且带主人与 channel；消费者以 stdin 打开拉起', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      // The fake checks these with -f — the FILES must exist.
      writeFileSync(join(root, 'dryrun-ok'), '')
      writeFileSync(join(root, 'status-ready'), '')
      process.env.FAKE_DRYRUN_OK = join(root, 'dryrun-ok')
      process.env.FAKE_STATUS_READY = join(root, 'status-ready')

      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 60 })
      const urls: string[] = []
      const channelStates: string[] = []
      session = driver.startConnect('acc-u5', 'space-u5', {
        onVerificationUrl: (url) => urls.push(url),
        onChannelState: (state) => channelStates.push(state),
      })
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')
      if (outcome.outcome === 'connected') {
        // Owner identity rides the connected outcome (轻量形状).
        expect(outcome.owner).toEqual({ ids: ['ou_owner', 'uid_1'], source: 'connect_identity' })
        expect(outcome.channel).toEqual({ state: 'ready' })
      }
      expect(channelStates).toEqual(['starting', 'ready'])
      // The pairing pages opened exactly as in the legacy flow.
      expect(urls).toEqual([
        'https://open.feishu.cn/verify?code=fake-create',
        'https://accounts.feishu.cn/verify?code=fake-auth',
      ])
      const calls = readFileSync(process.env.FAKE_CALL_LOG, 'utf-8')
      // The dry-run ran BEFORE the long consume, with the exact args.
      const dryRunAt = calls.indexOf('args: event consume im.message.receive_v1 --as bot --dry-run')
      const consumeArgsAt = calls.indexOf('consume-args: event consume im.message.receive_v1 --as bot\n')
      const consumeAt = consumeArgsAt !== -1
        ? consumeArgsAt
        : calls.indexOf('args: event consume im.message.receive_v1 --as bot\n')
      expect(dryRunAt).toBeGreaterThan(-1)
      expect(consumeAt).toBeGreaterThan(dryRunAt)
      // event status readiness was consulted before connected.
      expect(calls.includes('args: event status --current --json')).toBe(true)

      // Stop the session: the consumer's stdin closes (EOF marker), then
      // event stop — polled, the stop is asynchronous to the outcome.
      session.cancel()
      await session.done
      await eventuallyU5(() => {
        const lines = readFileSync(process.env.FAKE_CALL_LOG!, 'utf-8').trim().split('\n')
        return lines.includes('stdin-eof') && lines.includes('event-stop')
          && lines.indexOf('stdin-eof') < lines.indexOf('event-stop')
      })
      const lines = readFileSync(process.env.FAKE_CALL_LOG!, 'utf-8').trim().split('\n')
      expect(lines).toContain('stdin-eof')
      expect(lines.indexOf('stdin-eof')).toBeLessThan(lines.findIndex((l) => l === 'event-stop'))
    } finally {
      session?.cancel()
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.FAKE_DRYRUN_OK
      delete process.env.FAKE_STATUS_READY
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('缺权限 → onVerificationUrl 收白名单链接、卡保持 connecting、翻转后落 connected', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      writeFileSync(join(root, 'dryrun-deny'), '')
      process.env.FAKE_DRYRUN_DENY = join(root, 'dryrun-deny')

      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 60 })
      const grantUrls: string[] = []
      session = driver.startConnect('acc-u5-deny', 'space-u5', {
        onVerificationUrl: (url) => grantUrls.push(url),
        onChannelState: () => {},
      })
      // The grant page URL arrives through the same hook (polled — the
      // stage's re-check cadence is 2.5s-ish under load).
      await eventuallyU5(() => grantUrls.includes('https://open.feishu.cn/grant?code=im-1'), 15_000)
      // While denied, the connect is NOT finished yet (卡保持 connecting).
      const settled = await Promise.race([
        session!.done.then(() => true),
        Bun.sleep(150).then(() => false),
      ])
      expect(settled).toBe(false)

      // The user finishes the grant → the dry-run flips ok → connected.
      // The fake reads the MARKER PATHS FROM THE ENV (spawn env is rebuilt
      // per call) — the vars must be set together with the files.
      writeFileSync(join(root, 'dryrun-ok'), '')
      writeFileSync(join(root, 'status-ready'), '')
      process.env.FAKE_DRYRUN_OK = join(root, 'dryrun-ok')
      process.env.FAKE_STATUS_READY = join(root, 'status-ready')
      rmSync(join(root, 'dryrun-deny'), { force: true })
      const outcome = await session!.done
      if (outcome.outcome !== 'connected') console.error('[deny-test] outcome:', JSON.stringify(outcome))
      expect(outcome.outcome).toBe('connected')
      if (outcome.outcome === 'connected') {
        expect(outcome.owner?.ids).toContain('ou_owner')
        expect(outcome.channel).toEqual({ state: 'ready' })
      }
    } finally {
      session?.cancel()
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.FAKE_DRYRUN_DENY
      delete process.env.FAKE_DRYRUN_OK
      delete process.env.FAKE_STATUS_READY
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('取消（缺权限等待中）→ user_cancelled', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      writeFileSync(join(root, 'dryrun-deny'), '')
      process.env.FAKE_DRYRUN_DENY = join(root, 'dryrun-deny')

      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 60 })
      session = driver.startConnect('acc-u5-cancel', 'space-u5', {
        onVerificationUrl: () => {},
        onChannelState: () => {},
      })
      await eventuallyU5(() => {
        const log = readFileSync(process.env.FAKE_CALL_LOG!, 'utf-8')
        return log.includes('--dry-run')
      }, 15_000)
      session.cancel()
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'cancelled', reason: 'user_cancelled' })
      // Cancel killed the preflight children and stopped the consumer.
      await eventuallyU5(() => {
        const log = readFileSync(process.env.FAKE_CALL_LOG!, 'utf-8')
        return log.includes('stdin-eof') || log.includes('event-stop')
      })
    } finally {
      session?.cancel()
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.FAKE_DRYRUN_DENY
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('其他失败 → messaging_unavailable', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      // No DRYRUN_OK / DRYRUN_DENY markers → the third branch (internal error).

      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 60 })
      session = driver.startConnect('acc-u5-err', 'space-u5', {
        onVerificationUrl: () => {},
        onChannelState: () => {},
      })
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'messaging_unavailable' })
    } finally {
      session?.cancel()
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('P2-2: 缺权限但无白名单链接 → 快速 messaging_unavailable（不空转到 45 分钟）', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      writeFileSync(join(root, 'dryrun-deny-nolink'), '')
      process.env.FAKE_DRYRUN_DENY_NOLINK = join(root, 'dryrun-deny-nolink')

      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 60 })
      const grantUrls: string[] = []
      session = driver.startConnect('acc-u5-nolink', 'space-u5', {
        onVerificationUrl: (url) => grantUrls.push(url),
        onChannelState: () => {},
      })
      const startedAt = Date.now()
      const outcome = await session.done
      // Fail FAST (well under any deadline) with the honest reason, and no
      // 补开页 was ever opened (there was no link to open). The legacy
      // pairing pages (create + login) still ride the same hook.
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'messaging_unavailable' })
      expect(Date.now() - startedAt).toBeLessThan(15_000)
      expect(grantUrls.some((url) => url.includes('/grant'))).toBe(false)
    } finally {
      session?.cancel()
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.FAKE_DRYRUN_DENY_NOLINK
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('P2-1+P2-2: 就绪等待短超时（可注入）且失败结算先停完消费者（event-stop 已落日志）', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      process.env.FAKE_DRYRUN_OK = join(root, 'dryrun-ok')
      // Status NEVER reports a consumer → the readiness loop spins until the
      // (injected, SHORT) readiness deadline.
      writeFileSync(join(root, 'dryrun-ok'), '')

      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 60,
        messageReadinessTimeoutMs: 400,
      })
      session = driver.startConnect('acc-u5-ready-timeout', 'space-u5', {
        onVerificationUrl: () => {},
        onChannelState: () => {},
      })
      const startedAt = Date.now()
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'messaging_unavailable' })
      // The readiness wait died on ITS OWN deadline (seconds), not the
      // 45-minute session deadline.
      expect(Date.now() - startedAt).toBeLessThan(15_000)
      // P2-1: the settlement happened AFTER the live consumer's stop
      // completed — stdin EOF then the daemon one-shot, both already in the
      // log when the outcome resolved (the handler's home burn can never
      // race the stop again).
      const lines = readFileSync(process.env.FAKE_CALL_LOG!, 'utf-8').trim().split('\n')
      expect(lines).toContain('stdin-eof')
      expect(lines).toContain('event-stop')
      expect(lines.indexOf('stdin-eof')).toBeLessThan(lines.length - 1)
    } finally {
      session?.cancel()
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.FAKE_DRYRUN_OK
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('二轮 2：就绪到点时消费者死亡且重启挂起（网络尾）→ 不无限重臂，按就绪超时失败', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      writeFileSync(join(root, 'dryrun-ok'), '')
      process.env.FAKE_DRYRUN_OK = join(root, 'dryrun-ok')
      // Every consume dies a NETWORK death → the restart keeps it dead with
      // a pending restart at each deadline tick. The old re-arm (network
      // tail alone) would NEVER settle; the guard (dead + restartPending)
      // fails on the injected short deadline.
      process.env.FAKE_CONSUME_MODE = 'net-crash'

      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 60,
        messageReadinessTimeoutMs: 400,
      })
      session = driver.startConnect('acc-u4-rearm', 'space-u4', {
        onVerificationUrl: () => {},
        onChannelState: () => {},
      })
      const startedAt = Date.now()
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'messaging_unavailable' })
      expect(Date.now() - startedAt).toBeLessThan(15_000)
    } finally {
      session?.cancel()
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.FAKE_DRYRUN_OK
      delete process.env.FAKE_CONSUME_MODE
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('N2: 补开耗时超过就绪预算 → 仍能 connected（就绪窗口锚在 consumer.start 之后，探测≥1 次）', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      writeFileSync(join(root, 'dryrun-deny'), '')
      process.env.FAKE_DRYRUN_DENY = join(root, 'dryrun-deny')

      // The injected clock: the grant callback jumps it +90s (a human grant
      // that took longer than the 60s readiness budget). The OLD anchor
      // (message-stage start) failed on the FIRST readiness iteration with
      // ZERO probes; the new anchor (consumer.start) reads the clock AFTER
      // the grant and gives the loop a full window.
      let fakeNow = 1_700_000_000_000
      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 60,
        now: () => fakeNow,
      })
      session = driver.startConnect('acc-u5-grant-90s', 'space-u5', {
        onVerificationUrl: (url) => {
          if (!url.includes('/grant')) return
          fakeNow += 90_000
          writeFileSync(join(root, 'dryrun-ok'), '')
          writeFileSync(join(root, 'status-ready'), '')
          process.env.FAKE_DRYRUN_OK = join(root, 'dryrun-ok')
          process.env.FAKE_STATUS_READY = join(root, 'status-ready')
          rmSync(join(root, 'dryrun-deny'), { force: true })
        },
        onChannelState: () => {},
      })
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')
      // The readiness loop ACTUALLY probed (≥1 `event status` roundtrip) —
      // it did not die on a pre-consumed window.
      const probes = readFileSync(process.env.FAKE_CALL_LOG!, 'utf-8')
        .split('\n').filter((l) => l.includes('event status')).length
      expect(probes).toBeGreaterThanOrEqual(1)
    } finally {
      session?.cancel()
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.FAKE_DRYRUN_DENY
      delete process.env.FAKE_DRYRUN_OK
      delete process.env.FAKE_STATUS_READY
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('N2: stderr [event] ready 行 → 秒级就绪（event status 恒 0 也能 connected）', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      process.env.FAKE_DRYRUN_OK = join(root, 'dryrun-ok')
      writeFileSync(join(root, 'dryrun-ok'), '')
      // The fake announces readiness on stderr; `event status` ALWAYS
      // answers 0 consumers — the connected outcome can ONLY come from the
      // primary ready-line signal.
      writeFileSync(join(root, 'consume-ready'), '')
      process.env.FAKE_CONSUME_READY = join(root, 'consume-ready')

      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 60,
        messageReadinessTimeoutMs: 8_000,
      })
      const states: string[] = []
      session = driver.startConnect('acc-u5-ready-line', 'space-u5', {
        onVerificationUrl: () => {},
        onChannelState: (state) => { states.push(state) },
      })
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')
      // A readiness window bounded by the injected timeout, and the status
      // fallback (0 consumers forever) was never the deciding signal.
      const probes = readFileSync(process.env.FAKE_CALL_LOG!, 'utf-8')
        .split('\n').filter((l) => l.includes('event status')).length
      expect(probes).toBeLessThan(5)
      expect(states).toContain('ready')
    } finally {
      session?.cancel()
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.FAKE_DRYRUN_OK
      delete process.env.FAKE_CONSUME_READY
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('消费者启动期撤销 → messaging_unavailable', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      process.env.FAKE_DRYRUN_OK = join(root, 'dryrun-ok')
      // The consumer crashes with an auth-shaped envelope IMMEDIATELY; the
      // status probe answers 0 consumers until then, so the readiness loop
      // observes the revoked classification deterministically.
      process.env.FAKE_CONSUME_MODE = 'auth-crash'

      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 60 })
      session = driver.startConnect('acc-u5-revoked', 'space-u5', {
        onVerificationUrl: () => {},
        onChannelState: () => {},
      })
      const outcome = await session.done
      // The consumer's auth-shaped exit during startup is a revoked outcome.
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'messaging_unavailable' })
    } finally {
      session?.cancel()
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.FAKE_DRYRUN_OK
      delete process.env.FAKE_CONSUME_MODE
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})

// ===========================================================================
// POO-576 U3 — lark-cli 短入口（FROOT-04～08 的驱动侧机制）。
// 本文件进程已 pin 深配置目录（文件头部）——真实实例目录必然放不下 104 字节
// socket 路径，larkCliHomeCheck 打开后入口分支必然生效。全部假 CLI，零真实网络。
// ===========================================================================

describe('POO-576 U3 — lark-cli 短入口（FROOT 驱动侧）', () => {
  /**
   * The fake CLI: identity ready from the FIRST probe (no init/login stages
   * — the flow enters the message stage directly) + the message-stage
   * subcommands. Consume behavior rides FAKE_CONSUME_MODE:
   *   (unset)    → ready line + block on stdin
   *   permanent  → the REAL too-long-HOME bus signature (exit 5)
   *   crash      → a plain non-network crash (exit 1)
   *   network    → an ECONNRESET-shaped transient exit (exit 1)
   * Every spawn logs its $HOME (the FROOT-04 assertion reads it).
   */
  function writeFrootMessageStageCli(root: string): string {
    return writeFakeCli(root, `#!/bin/sh
echo "args: $*" >> "$FAKE_CALL_LOG"
echo "home: $HOME" >> "$FAKE_HOME_LOG"
if [ "$1 $2 $3" = "auth status --json" ]; then
  echo '{"identities":{"bot":{"status":"ready"},"user":{"status":"ready","available":true,"open_id":"ou_owner","user_id":"uid_1"}},"identity":"user"}'
  exit 0
fi
if [ "$1" = "event" ] && [ "$2" = "consume" ]; then
  if [ "$6" = "--dry-run" ]; then
    echo '{"ok":true}'
    exit 0
  fi
  if [ "$FAKE_CONSUME_MODE" = "permanent" ]; then
    echo 'failed to start event bus daemon: bus did not become ready within 3s' >&2
    exit 5
  fi
  if [ "$FAKE_CONSUME_MODE" = "crash" ]; then
    echo 'boom: segmentation' >&2
    exit 1
  fi
  if [ "$FAKE_CONSUME_MODE" = "network" ]; then
    echo 'consume: read ECONNRESET' >&2
    exit 1
  fi
  echo '[event] ready event_key=im.message.receive_v1' >&2
  if read _; then :; fi
  exit 0
fi
  if [ "$1 $2" = "event status" ]; then
    echo '{"ok":true,"data":{"consumers":0}}'
    exit 0
  fi
  if [ "$1 $2" = "event stop" ]; then
    # POO-576 复审: record whether $HOME (the entry) was ALIVE when the
    # daemon stop ran — alive=yes pins that dispose happens AFTER the stop
    # (the old ordering deleted the entry first).
    echo "event-stop home-alive=$([ -d "$HOME" ] && echo yes || echo no)" >> "$FAKE_CALL_LOG"
    exit 0
  fi
  exit 0
`)
  }

  test('短入口（会话内）: larkCliHomeCheck + 深目录 → 连接走到消息阶段且假 CLI 收到的 HOME 是入口路径；入口在消费者停完后清理', async () => {
    // 用例名修正（审查轮）: 原名误标 FROOT-04（那是启动恢复盖 ready 的问题）；
    // 这里钉的是短入口的会话内机制本身。
    const root = makeTempRoot()
    const entryRoot = mkdtempSync(join('/tmp', 'poo576-entry-root-'))
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFrootMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      const homeLog = join(root, 'homes.log')
      process.env.FAKE_HOME_LOG = homeLog
      setLarkCliTmpRootForTests(entryRoot)

      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 60,
        larkCliHomeCheck: true,
      })
      const realHome = driver.instanceHomeDir('acc-froot1', 'space-froot1')
      // Premise: the deep config dir really cannot fit a bus socket path.
      expect(Buffer.byteLength(realHome) + 47).toBeGreaterThan(104)

      session = driver.startConnect('acc-froot1', 'space-froot1', {
        onChannelState: () => {},
      })
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')

      // EVERY spawn ran under a SHORT alias entry — never the real home.
      const homes = readFileSync(homeLog, 'utf-8').trim().split('\n')
      expect(homes.length).toBeGreaterThan(0)
      for (const line of homes) {
        expect(line).toMatch(/^home: .*\/polo-lark-[^/]+\/h$/)
        expect(line.endsWith(realHome)).toBe(false)
      }
      // The entry is disposed AFTER the consumer stop completed (POO-576
      // review: dispose must follow consumer.stop() so `event stop` runs
      // against a live entry) — the fake CLI records whether $HOME was a
      // live directory AT STOP TIME (`home-alive=yes`), the discriminating
      // evidence for the ordering. Then nothing is left in the seeded root.
      await eventuallyU5(() => readdirSync(entryRoot).length === 0, 10_000)
      expect(readdirSync(entryRoot)).toEqual([])
      const stopLines = readFileSync(process.env.FAKE_CALL_LOG!, 'utf-8')
        .split('\n').filter((l) => l.startsWith('event-stop home-alive='))
      expect(stopLines.length).toBeGreaterThan(0)
      expect(stopLines.every((l) => l.endsWith('alive=yes'))).toBe(true)
    } finally {
      session?.cancel()
      setLarkCliTmpRootForTests(null)
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_HOME_LOG
      rmSync(root, { recursive: true, force: true })
      rmSync(entryRoot, { recursive: true, force: true })
    }
  }, 30_000)

  test('注入假 CLI 且不带 larkCliHomeCheck → 不建入口，假 CLI 仍用真实目录', async () => {
    const root = makeTempRoot()
    const entryRoot = mkdtempSync(join('/tmp', 'poo576-entry-root-'))
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "home: $HOME" >> "$FAKE_HOME_LOG"
if [ "$1 $2 $3" = "auth status --json" ]; then
  echo '{"error":{"type":"config","subtype":"not_configured","message":"not configured"}}'
  exit 0
fi
if [ "$1 $2" = "config init" ]; then
  exec sleep 30
fi
exit 0
`)
      const homeLog = join(root, 'homes.log')
      process.env.FAKE_HOME_LOG = homeLog
      setLarkCliTmpRootForTests(entryRoot)

      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 200 })
      const realHome = driver.instanceHomeDir('acc-froot2', 'space-froot2')
      session = driver.startConnect('acc-froot2', 'space-froot2')
      // Poll for the first spawn (a fixed sleep flaked on a loaded machine).
      await eventuallyU5(() => existsSync(homeLog) && readFileSync(homeLog, 'utf-8').trim().length > 0)
      // Legacy fake-CLI runs NEVER build an entry: every spawn used the
      // real instance home, and the seeded tmp root stayed empty.
      const homes = readFileSync(homeLog, 'utf-8').trim().split('\n')
      expect(homes.length).toBeGreaterThan(0)
      for (const line of homes) expect(line).toBe(`home: ${realHome}`)
      expect(readdirSync(entryRoot)).toEqual([])
    } finally {
      session?.cancel()
      await session?.done
      setLarkCliTmpRootForTests(null)
      delete process.env.FAKE_HOME_LOG
      rmSync(root, { recursive: true, force: true })
      rmSync(entryRoot, { recursive: true, force: true })
    }
  }, 30_000)

// CNB runner（linux 容器）以 root 跑（-u root）：chmod 权限位对 root 不生效，本用例的「权限位失效→仍可写」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  test.skipIf(process.getuid?.() === 0)('FROOT-06: larkCliHomeCheck + 只读临时根 → 立即 failed messaging_unavailable detail tool_error（不可写≠长度问题；不空等 60s）', async () => {
    const root = makeTempRoot()
    const readOnly = mkdtempSync(join('/tmp', 'poo576-readonly-'))
    chmodSync(readOnly, 0o500)
    try {
      const cliPath = writeFakeCli(root, '#!/bin/sh\nexit 0\n')
      setLarkCliTmpRootForTests(readOnly)
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, larkCliHomeCheck: true })
      const startedAt = Date.now()
      const session = driver.startConnect('acc-froot3', 'space-froot3')
      const outcome = await session.done
      expect(Date.now() - startedAt).toBeLessThan(5_000)
      expect(outcome).toMatchObject({
        outcome: 'failed',
        reason: 'messaging_unavailable',
        detail: 'tool_error',
      })
    } finally {
      chmodSync(readOnly, 0o700)
      setLarkCliTmpRootForTests(null)
      rmSync(root, { recursive: true, force: true })
      rmSync(readOnly, { recursive: true, force: true })
    }
  }, 15_000)

  test('FROOT-06: larkCliHomeCheck + 超长临时根 → detail path_too_long（长度问题才是 path_too_long）', async () => {
    const root = makeTempRoot()
    // A writable but OVERLONG tmp root: 48-byte padded root (same shape as
    // the resolver unit test) — the entry is created then REFUSED by the
    // length self-check → detail path_too_long (kind-mapped).
    const base = mkdtempSync(join('/tmp', 'poo576-longroot-'))
    const pad = 'y'.repeat(48 - Buffer.byteLength(base) - 1)
    const longRoot = join(base, pad)
    expect(Buffer.byteLength(longRoot)).toBe(48)
    mkdirSync(longRoot)
    setLarkCliTmpRootForTests(longRoot)
    try {
      const cliPath = writeFakeCli(root, '#!/bin/sh\nexit 0\n')
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, larkCliHomeCheck: true })
      const session = driver.startConnect('acc-froot-long', 'space-froot-long')
      const outcome = await session.done
      expect(outcome).toMatchObject({
        outcome: 'failed',
        reason: 'messaging_unavailable',
        detail: 'path_too_long',
      })
      // No half-built entry left in the long root.
      expect(readdirSync(longRoot)).toEqual([])
    } finally {
      setLarkCliTmpRootForTests(null)
      rmSync(root, { recursive: true, force: true })
      rmSync(base, { recursive: true, force: true })
    }
  }, 15_000)

  test('FROOT-06 机制: event bus daemon 启动失败 → permanent → 快速 failed detail tool_error，不重启不空等', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFrootMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_HOME_LOG = join(root, 'homes.log')
      process.env.FAKE_CONSUME_MODE = 'permanent'

      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 60 })
      const startedAt = Date.now()
      session = driver.startConnect('acc-froot4', 'space-froot4', {
        onChannelState: () => {},
      })
      const outcome = await session.done
      expect(Date.now() - startedAt).toBeLessThan(15_000)
      expect(outcome).toMatchObject({
        outcome: 'failed',
        reason: 'messaging_unavailable',
        detail: 'tool_error',
      })
      // Exactly ONE consumer spawn — a permanent exit never schedules a
      // restart (the preflight dry-run line carries --dry-run and is not
      // counted).
      const consumeSpawns = readFileSync(process.env.FAKE_CALL_LOG!, 'utf-8')
        .split('\n')
        .filter((l) => l === 'args: event consume im.message.receive_v1 --as bot')
      expect(consumeSpawns).toHaveLength(1)
    } finally {
      session?.cancel()
      setLarkCliTmpRootForTests(null)
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_HOME_LOG
      delete process.env.FAKE_CONSUME_MODE
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('FROOT-07: 每轮非网络类退出 → 连续第 8 轮 failed detail tool_error', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFrootMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_HOME_LOG = join(root, 'homes.log')
      process.env.FAKE_CONSUME_MODE = 'crash'

      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 60 })
      const startedAt = Date.now()
      session = driver.startConnect('acc-froot5', 'space-froot5', {
        onChannelState: () => {},
      })
      const outcome = await session.done
      expect(Date.now() - startedAt).toBeLessThan(15_000)
      expect(outcome).toMatchObject({
        outcome: 'failed',
        reason: 'messaging_unavailable',
        detail: 'tool_error',
      })
      if (outcome.outcome === 'failed') expect(outcome.message).toContain('keeps exiting')
    } finally {
      session?.cancel()
      setLarkCliTmpRootForTests(null)
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_HOME_LOG
      delete process.env.FAKE_CONSUME_MODE
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('FROOT-07 机制: 网络类特征退出不计入——8 轮以上仍不失败（退避继续），取消收尾', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFrootMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_HOME_LOG = join(root, 'homes.log')
      process.env.FAKE_CONSUME_MODE = 'network'

      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 60 })
      session = driver.startConnect('acc-froot6', 'space-froot6', {
        onChannelState: () => {},
      })
      // Well past 8 readiness rounds (each round probes `event status`)…
      await eventuallyU5(() => {
        const probes = readFileSync(process.env.FAKE_CALL_LOG!, 'utf-8')
          .split('\n')
          .filter((l) => l.includes('event status'))
        return probes.length >= 12
      }, 15_000)
      // …the session is STILL live: network-shaped exits reset the counter.
      const settled = await Promise.race([
        session.done.then(() => true),
        Bun.sleep(300).then(() => false),
      ])
      expect(settled).toBe(false)
      session.cancel()
      const outcome = await session.done
      expect(outcome.outcome).toBe('cancelled')
    } finally {
      session?.cancel()
      setLarkCliTmpRootForTests(null)
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_HOME_LOG
      delete process.env.FAKE_CONSUME_MODE
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('审查轮: 交接后入口随会话保留（orchestrator 负责 dispose）——会话结束不删入口，交接方停完消费者后才消失', async () => {
    const root = makeTempRoot()
    const entryRoot = mkdtempSync(join('/tmp', 'poo576-entry-root-'))
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFrootMessageStageCli(root)
      process.env.FAKE_CALL_LOG = join(root, 'calls.log')
      process.env.FAKE_HOME_LOG = join(root, 'homes.log')
      setLarkCliTmpRootForTests(entryRoot)

      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 60,
        larkCliHomeCheck: true,
      })
      let handedOff: { consumer: InstanceType<typeof FeishuMessageConsumer>; homePlan: { aliasDir?: string } } | null = null
      session = driver.startConnect('acc-froot-handoff', 'space-froot-handoff', {
        onChannelState: () => {},
        onChannelConsumer: (consumer, homePlan) => { handedOff = { consumer, homePlan: homePlan as { aliasDir?: string } } },
      })
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')
      expect(handedOff).not.toBeNull()

      // The entry SURVIVES the session finish — ownership moved to the
      // receiver (the orchestrator), so the session must not dispose it.
      const handedOffPlan = handedOff!.homePlan
      const handedOffConsumer = handedOff!.consumer
      expect(handedOffPlan.aliasDir).toBeTruthy()
      const aliasDir = handedOffPlan.aliasDir!
      expect(readdirSync(entryRoot)).not.toEqual([])
      expect(existsSync(aliasDir)).toBe(true)
      await Bun.sleep(150)
      expect(existsSync(aliasDir)).toBe(true)

      // The receiver's own teardown: consumer stop FIRST, dispose after —
      // only then does the entry disappear.
      await handedOffConsumer.stop()
      const { disposeLarkCliHome } = await import('../connectors/lark-cli-home')
      disposeLarkCliHome(handedOffPlan as never)
      expect(existsSync(aliasDir)).toBe(false)
    } finally {
      session?.cancel()
      setLarkCliTmpRootForTests(null)
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_HOME_LOG
      rmSync(root, { recursive: true, force: true })
      rmSync(entryRoot, { recursive: true, force: true })
    }
  }, 30_000)

  test('审查轮: onTick 刷入口 atime——健康探测每个 tick 都能续命（防 3 天清理）', async () => {
    const root = makeTempRoot()
    const entryRoot = mkdtempSync(join('/tmp', 'poo576-entry-root-'))
    try {
      setLarkCliTmpRootForTests(entryRoot)
      const { ensureLarkCliHome, resolveLarkCliHome, disposeLarkCliHome } = await import('../connectors/lark-cli-home')
      // A deep real home + seeded tmp root → the alias branch (the wiring the
      // orchestrator's probe uses: onTick → ensureLarkCliHome).
      const realHome = join(root, 'a'.repeat(60))
      mkdirSync(realHome, { recursive: true })
      const plan = resolveLarkCliHome(realHome)
      const aliasDir = plan.aliasDir!
      const link = join(aliasDir, 'h')
      // Age the entry past the 3-day cleaner's threshold.
      const old = new Date(Date.now() - 4 * 24 * 60 * 60 * 1_000)
      utimesSync(aliasDir, old, old)
      lutimesSync(link, old, old)

      // The fake CLI answers auth status authorized → the probe never revokes;
      // the test observes the TICKS via the access times.
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1 $2" = "auth status" ]; then
  echo '{"identities":{"user":{"status":"ready","available":true}}}'
  exit 0
fi
exit 1
`)
      let ticks = 0
      const handle = startChannelHealthProbe({
        ctx: { cliPath, home: plan.home, env: { ...process.env } },
        onRevoked: () => {},
        onTick: () => {
          ticks += 1
          try {
            ensureLarkCliHome(plan)
          } catch {
            // Best-effort — same as the orchestrator's wiring.
          }
        },
        intervalMs: 60,
      })
      await eventuallyU5(() => ticks >= 2, 8_000)
      handle.stop()
      expect(lstatSync(aliasDir).atimeMs).toBeGreaterThan(old.getTime() + 24 * 60 * 60 * 1_000)
      expect(lstatSync(link).atimeMs).toBeGreaterThan(old.getTime() + 24 * 60 * 60 * 1_000)
      disposeLarkCliHome(plan)
    } finally {
      setLarkCliTmpRootForTests(null)
      rmSync(root, { recursive: true, force: true })
      rmSync(entryRoot, { recursive: true, force: true })
    }
  }, 20_000)
})

// ---------------------------------------------------------------------------
// POO-577 U4-E — the wait strategy: no 45-minute deadline, the error
// classification table, the official-flow lapse re-issue, and the session's
// OWN authorization signal (the close guard's verdict input).
// ---------------------------------------------------------------------------

describe('classifyFeishuStepError (错误分类表逐行)', () => {
  test('spawn errno：ENOENT/ENOEXEC → tool_broken；EACCES/EPERM/ENOSPC/EROFS → access；EAGAIN/EMFILE/ENFILE → transient_resource', () => {
    expect(classifyFeishuStepError({ spawnErrorCode: 'ENOENT' })).toBe('tool_broken')
    expect(classifyFeishuStepError({ spawnErrorCode: 'ENOEXEC' })).toBe('tool_broken')
    expect(classifyFeishuStepError({ spawnErrorCode: 'EACCES' })).toBe('access')
    expect(classifyFeishuStepError({ spawnErrorCode: 'EPERM' })).toBe('access')
    expect(classifyFeishuStepError({ spawnErrorCode: 'ENOSPC' })).toBe('access')
    expect(classifyFeishuStepError({ spawnErrorCode: 'EROFS' })).toBe('access')
    expect(classifyFeishuStepError({ spawnErrorCode: 'EAGAIN' })).toBe('transient_resource')
    expect(classifyFeishuStepError({ spawnErrorCode: 'EMFILE' })).toBe('transient_resource')
    expect(classifyFeishuStepError({ spawnErrorCode: 'ENFILE' })).toBe('transient_resource')
    // detail 映射：立即失败的三类 → tool_error / tool_error / not_confirmed。
    expect(feishuStepClassToDetail('tool_broken')).toBe('tool_error')
    expect(feishuStepClassToDetail('access')).toBe('tool_error')
    expect(feishuStepClassToDetail('auth_invalid')).toBe('not_confirmed')
  })

  test('output：网络特征 → network（共享 NETWORK_EXIT_TAIL_RE 一处识别）', () => {
    expect(classifyFeishuStepError({ exitCode: 9, output: 'fetch failed: dial tcp: i/o timeout' })).toBe('network')
    expect(classifyFeishuStepError({ exitCode: 1, output: 'read ECONNRESET' })).toBe('network')
    expect(classifyFeishuStepError({ exitCode: 1, output: 'lookup open.feishu.cn: no such host ENOTFOUND' })).toBe('network')
  })

  test('output：EAGAIN 族（工具打印的系统调用失败）→ transient_resource', () => {
    expect(classifyFeishuStepError({ exitCode: 1, output: 'fork: resource temporarily unavailable' })).toBe('transient_resource')
    expect(classifyFeishuStepError({ exitCode: 1, output: 'open: too many open files' })).toBe('transient_resource')
  })

  test('output：工具明确回执（ok:false + auth 类 error.type）→ auth_invalid；裸 exit 3 不算', () => {
    expect(classifyFeishuStepError({
      exitCode: 3,
      output: '{"ok":false,"error":{"type":"auth_revoked","message":"the app authorization was revoked"}}',
    })).toBe('auth_invalid')
    expect(classifyFeishuStepError({
      exitCode: 3,
      output: '{"error":{"type":"config","subtype":"not_configured"}}',
    })).toBe('indeterminate')
    expect(classifyFeishuStepError({ exitCode: 3, output: '' })).toBe('indeterminate')
  })

  test('其余一律 indeterminate', () => {
    expect(classifyFeishuStepError({ exitCode: 2, output: 'some chatty log line' })).toBe('indeterminate')
    expect(classifyFeishuStepError({ exitCode: null, output: '' })).toBe('indeterminate')
  })
})

describe('POO-577 U4-E 流程行为 (fake CLI doubles)', () => {
  test('登录轮无 4 轮上限：L2 等待到期连退 6 轮后成功（官方流程失效自动重发，不弹失败）', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=create"}'
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth login --domain")
    echo '{"verification_url":"https://accounts.feishu.cn/verify?code=login","device_code":"dc-1","expires_in":600}'
    exit 0
    ;;
  "auth login --device-code")
    n=$(cat "$FAKE_ROUND_FILE" 2>/dev/null || echo 0)
    n=$((n+1))
    echo "$n" > "$FAKE_ROUND_FILE"
    if [ "$n" -ge 6 ]; then
      touch "$FAKE_LOGIN_FILE"
      exit 0
    fi
    exit 7
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured"}}'
    elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
      echo '{"identities":{"bot":{"status":"ready"},"user":{"status":"missing","available":false}}}'
    else
      echo '{"identities":{"bot":{"status":"ready"},"user":{"status":"ready","available":true}}}'
    fi
    ;;
esac
`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      process.env.FAKE_ROUND_FILE = join(root, 'round-count')

      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 25,
        retryBackoffInitialMs: 20,
      })
      const urls: string[] = []
      session = driver.startConnect('acc-u4-rounds', 'space-u4', { onVerificationUrl: (url) => urls.push(url) })
      const outcome = await session.done
      // The outcome assertion FIRST: a failed outcome here is a driver bug —
      // the official-flow lapse must re-issue, never fail.
      expect(outcome.outcome).toBe('connected')
      // The create page once, then a FRESH login page per round (6 rounds).
      expect(urls[0]).toContain('code=create')
      expect(urls.filter(url => url.includes('code=login'))).toHaveLength(6)
      expect(driver.hasActiveSession('acc-u4-rounds', 'space-u4')).toBe(false)
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.FAKE_ROUND_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('45 分钟总上限不存在：巨大的 now() 注入不触发 timeout，等待继续直到取消', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=create"}'
    touch "$FAKE_INIT_FILE"
    exec sleep 5
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured"}}'
    else
      echo '{"identities":{"user":{"status":"missing","available":false}}}'
    fi
    ;;
esac
`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      // now() rides far into the future from the start — the old hard
      // deadline fired `timeout` purely from elapsed time; nothing may.
      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 50,
        now: (() => {
          const offset = 3_000_000_000_000 - Date.now()
          return () => Date.now() + offset
        })(),
      })
      session = driver.startConnect('acc-u4-nodeadline', 'space-u4')
      await new Promise((resolve) => setTimeout(resolve, 700))
      expect(session.finished).toBe(false)
      session.cancel()
      const outcome = await session.done
      expect(outcome.outcome).toBe('cancelled')
      if (outcome.outcome === 'cancelled') expect(outcome.reason).toBe('user_cancelled')
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('工具缺失（spawn ENOENT，CLI 中途消失）→ 立即 failed spawn_failed detail tool_error', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      // The `auth status` probe DELETES the CLI on its way out — the next
      // spawn (config init, the create stage) fails with ENOENT: the tool
      // vanished mid-flow. (The keychain-downgrade best-effort call runs
      // first and exits 0 untouched.)
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1 $2" = "auth status" ]; then
  rm -f "$0"
  echo '{"error":{"type":"config","subtype":"not_configured"}}'
  exit 3
fi
exit 0
`)
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath })
      session = driver.startConnect('acc-u4-enoent', 'space-u4')
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'spawn_failed', detail: 'tool_error' })
    } finally {
      session?.cancel()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('权限类（EACCES，CLI 不可执行）→ 立即 failed cli_error detail tool_error', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo '{"verification_url":"https://open.feishu.cn/verify?code=eacces"}'
exit 0
`)
      chmodSync(cliPath, 0o644) // exists (startConnect passes) but NOT executable
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath })
      const startedAt = Date.now()
      session = driver.startConnect('acc-u4-eacces', 'space-u4')
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'cli_error', detail: 'tool_error' })
      // 立即失败: no retry ladder before the verdict.
      expect(Date.now() - startedAt).toBeLessThan(5_000)
    } finally {
      session?.cancel()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('网络类退出：退避重试不失败直到用户取消', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo "called: $1 $2 $3" >> "$FAKE_CALL_LOG"
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=net"}'
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured"}}'
    else
      echo '{"identities":{"user":{"status":"missing","available":false}}}'
    fi
    ;;
  *)
    echo 'fetch app_access_token failed: dial tcp: i/o timeout' >&2
    exit 9
    ;;
esac
`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      const callLog = join(root, 'calls.log')
      process.env.FAKE_CALL_LOG = callLog
      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 25,
        retryBackoffInitialMs: 20,
      })
      session = driver.startConnect('acc-u4-net', 'space-u4')
      // Far past the old failure points (4-round cap / 5-cap): network lapses
      // keep retrying without failing — the L1 round re-issues repeatedly.
      await new Promise((resolve) => setTimeout(resolve, 1_200))
      expect(session.finished).toBe(false)
      const loginCalls = readFileSync(callLog, 'utf-8').split('\n').filter(line => line.includes('auth login --domain')).length
      expect(loginCalls).toBeGreaterThanOrEqual(3)
      session.cancel()
      const outcome = await session.done
      expect(outcome.outcome).toBe('cancelled')
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_CALL_LOG
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('本机资源临时不足（EAGAIN 特征输出）：退避重试，连续 5 轮后 failed detail tool_error', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
echo '{"verification_url":"https://open.feishu.cn/verify?code=eagain"}'
echo 'fork: resource temporarily unavailable' >&2
exit 1
`)
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, retryBackoffInitialMs: 10 })
      session = driver.startConnect('acc-u4-eagain', 'space-u4')
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'cli_error', detail: 'tool_error' })
    } finally {
      session?.cancel()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('isSessionAuthorized：无会话 false；L2 干净退出（tokens 落库）即为 true；会话结束后 false', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth login --domain")
    echo '{"verification_url":"https://accounts.feishu.cn/verify?code=login","device_code":"dc-9"}'
    exit 0
    ;;
  "auth login --device-code")
    touch "$FAKE_LOGIN_FILE"
    exit 0
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured"}}'
    elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
      echo '{"identities":{"user":{"status":"missing","available":false}}}'
    else
      echo '{"identities":{"user":{"status":"ready","available":true}}}'
    fi
    ;;
esac
`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      // The status poll is deliberately SLOW: the L2 clean exit (tokens
      // stored) must surface the authorization signal BEFORE any poll.
      const driver = new FeishuConnectorDriver({ resourcesBase: root, cliPathOverride: cliPath, authPollIntervalMs: 10_000 })
      expect(driver.isSessionAuthorized('acc-u4-signal', 'space-u4')).toBe(false)
      session = driver.startConnect('acc-u4-signal', 'space-u4')
      const loginMarker = join(root, 'login-done')
      let exchanged = false
      for (let i = 0; i < 200 && !exchanged; i++) {
        exchanged = existsSync(loginMarker)
        if (!exchanged) await new Promise((resolve) => setTimeout(resolve, 25))
      }
      expect(exchanged).toBe(true)
      // The L2 exit-0 note — the close guard's verdict input, no poll needed.
      expect(driver.isSessionAuthorized('acc-u4-signal', 'space-u4')).toBe(true)
      expect(driver.hasActiveSession('acc-u4-signal', 'space-u4')).toBe(true)
      session.cancel()
      await session.done
      expect(driver.isSessionAuthorized('acc-u4-signal', 'space-u4')).toBe(false)
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ===========================================================================
// POO-663 U3 — the auth-window swap hook (onCreateStageDone) and the login
// page swap deadline: the visible-failure fallback (兜底 30s), the ladder
// exemption with its re-arm, and the no-hook byte-identical behavior.
// ===========================================================================

describe('POO-663 U3: 换窗兜底（登录页 30s 计时）', () => {
  /**
   * The swap-deadline workhorse CLI: the create stage settles clean (URL +
   * exit 0), the login rounds are SCRIPTED per case (quiet exit / network
   * lapse / hang), auth status stays not-ready so only the deadline can end
   * the session.
   */
  function writeSwapDeadlineCli(
    root: string,
    loginRoundBody: string,
  ): string {
    return writeFakeCli(root, `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/page/cli?code=create-swap"}'
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth login --domain")
${loginRoundBody}
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured"}}'
      exit 3
    fi
    echo '{"identities":{"bot":{"status":"ready","available":true},"user":{"status":"missing","available":false}}}'
    ;;
esac
`)
  }

  test('验收4：hook 在、L1 exit 0 无输出 → 计时到期结算 failed/cli_error/tool_error（不再静默悬挂）', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      // L1 exits 0 with NO output: no URL, no device_code → the round makes
      // no progress → the deadline settles the session visibly.
      const cliPath = writeSwapDeadlineCli(root, `    exit 0`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 200,
        swapLoginPageDeadlineMs: 300,
      })
      const startedAt = Date.now()
      let swapCalls = 0
      session = driver.startConnect('acc-swap-deadline', 'space-swap', {
        onCreateStageDone: () => {
          swapCalls += 1
        },
      })
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'cli_error', detail: 'tool_error' })
      if (outcome.outcome === 'failed') expect(outcome.message).toContain('auth window swap deadline')
      // The hook fired exactly once, and the verdict arrived with the
      // deadline (not after the CLI_RUN_TIMEOUT or a poll cycle).
      expect(swapCalls).toBe(1)
      expect(Date.now() - startedAt).toBeLessThan(8_000)
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('验收4b：首轮 L1 网络退出 → 到期豁免（梯子接管）→ 第二轮悬挂 → 第二个计时到期结算（计时重武装）', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const round2Marker = join(root, 'round-2')
      const cliPath = writeFakeCli(root, `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/page/cli?code=create-rearm"}'
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth login --domain")
    if [ -f "$ROUND2_MARKER" ]; then
      sleep 30
      exit 0
    fi
    touch "$ROUND2_MARKER"
    echo 'dial tcp: i/o timeout' >&2
    exit 1
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured"}}'
      exit 3
    fi
    echo '{"identities":{"user":{"status":"missing","available":false}}}'
    ;;
esac
`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.ROUND2_MARKER = round2Marker
      // Backoff 400ms > deadline 300ms: the FIRST deadline expiry lands
      // while the ladder owns the wait (exempt), the re-arm at the second
      // round's start produces the SECOND deadline that actually settles.
      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 5_000,
        retryBackoffInitialMs: 400,
        swapLoginPageDeadlineMs: 300,
      })
      const startedAt = Date.now()
      session = driver.startConnect('acc-swap-rearm', 'space-swap', {
        onCreateStageDone: () => {},
      })
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'cli_error', detail: 'tool_error' })
      // ≈ backoff(400) + deadline(300): the exemption did NOT settle early,
      // the re-armed deadline did.
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(600)
      expect(Date.now() - startedAt).toBeLessThan(10_000)
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      delete process.env.ROUND2_MARKER
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('验收5：L1 网络类失败（梯子不限次）时到期不结算，会话仍活（直到用户取消）', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeSwapDeadlineCli(root, `    echo 'dial tcp: connect timeout' >&2
    exit 1`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 5_000,
        // The ladder's first delay (30s) outlives the deadline many times
        // over: every expiry lands in the ladder-exempt branch.
        retryBackoffInitialMs: 30_000,
        swapLoginPageDeadlineMs: 300,
      })
      session = driver.startConnect('acc-swap-net', 'space-swap', {
        onCreateStageDone: () => {},
      })
      // Far past the deadline: the network policy (POO-577, unlimited until
      // cancel) must NOT be cut short by the swap deadline.
      await new Promise((resolve) => setTimeout(resolve, 900))
      expect(session.finished).toBe(false)
      session.cancel()
      const outcome = await session.done
      expect(outcome.outcome).toBe('cancelled')
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('验收6：L1 悬挂（sleep）时到期结算，且 L1 进程已死', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const l1PidFile = join(root, 'l1-pid')
      const cliPath = writeFakeCli(root, `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/page/cli?code=create-hang"}'
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth login --domain")
    echo $$ > "$L1_PID_FILE"
    sleep 30
    exit 0
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured"}}'
      exit 3
    fi
    echo '{"identities":{"user":{"status":"missing","available":false}}}'
    ;;
esac
`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.L1_PID_FILE = l1PidFile
      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 5_000,
        swapLoginPageDeadlineMs: 300,
      })
      session = driver.startConnect('acc-swap-hang', 'space-swap', {
        onCreateStageDone: () => {},
      })
      const outcome = await session.done
      expect(outcome).toMatchObject({ outcome: 'failed', reason: 'cli_error', detail: 'tool_error' })
      // The hung L1 was SIGTERM'd before the settle — the pid goes away.
      let l1Dead = false
      for (let i = 0; i < 100 && !l1Dead; i++) {
        try {
          const pid = Number.parseInt(readFileSync(l1PidFile, 'utf-8').trim(), 10)
          process.kill(pid, 0)
        } catch {
          l1Dead = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(l1Dead).toBe(true)
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      delete process.env.L1_PID_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('验收7：不提供 hook 时，同一夹具不因兜底结束（旧行为字节级不变）', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeSwapDeadlineCli(root, `    exit 0`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 200,
        swapLoginPageDeadlineMs: 300,
      })
      session = driver.startConnect('acc-swap-nohook', 'space-swap')
      // Far past the deadline: no host hook → NO deadline at all.
      await new Promise((resolve) => setTimeout(resolve, 900))
      expect(session.finished).toBe(false)
      session.cancel()
      const outcome = await session.done
      expect(outcome.outcome).toBe('cancelled')
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ===========================================================================
// POO-663 U1/FCONN-06 (flow level) — the camelCase real envelope rides the
// message stage; a user block WITHOUT id fields keeps the outcome ownerless
// (the pairing fallback stays reachable).
// ===========================================================================

describe('POO-663 U1 (flow): 驼峰信封进 connected owner', () => {
  test('驼峰 user ready 但无 id 字段 → connected 且 outcome 无 owner（FCONN-06 配对码兜底可达）', async () => {
    const root = makeTempRoot()
    let session: FeishuSessionHandle | null = null
    try {
      const cliPath = writeFakeCli(root, `#!/bin/sh
if [ "$1 $2 $3" = "auth status --json" ]; then
  if [ ! -f "$FAKE_INIT_FILE" ]; then
    echo '{"error":{"type":"config","subtype":"not_configured"}}'
  elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
    echo '{"identities":{"bot":{"status":"missing"},"user":{"status":"missing","available":false}}}'
  else
    echo '{"identities":{"bot":{"status":"ready"},"user":{"status":"ready","available":true,"userName":"悟知"}},"identity":"user"}'
  fi
  exit 0
fi
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=camel-noid"}'
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth login --domain")
    echo '{"verification_url":"https://accounts.feishu.cn/verify?code=camel-noid-login","device_code":"dc-camel"}'
    exit 0
    ;;
  "auth login --device-code")
    touch "$FAKE_LOGIN_FILE"
    exit 0
    ;;
esac
if [ "$1" = "event" ] && [ "$2" = "consume" ]; then
  if [ "$6" = "--dry-run" ]; then echo '{"ok":true}'; exit 0; fi
  echo '[event] ready event_key=camel-noid' >&2
  if read _; then :; fi
  exit 0
fi
if [ "$1 $2" = "event status" ]; then echo '{"ok":true,"data":{"consumers":1}}'; exit 0; fi
if [ "$1 $2" = "event stop" ]; then exit 0; fi
exit 1
`)
      process.env.FAKE_INIT_FILE = join(root, 'init-done')
      process.env.FAKE_LOGIN_FILE = join(root, 'login-done')
      const driver = new FeishuConnectorDriver({
        resourcesBase: root,
        cliPathOverride: cliPath,
        authPollIntervalMs: 60,
      })
      session = driver.startConnect('acc-camel-noid', 'space-camel', {
        onChannelState: () => {},
      })
      const outcome = await session.done
      expect(outcome.outcome).toBe('connected')
      // NO owner: the identity block carries no openId/userId — the pairing
      // fallback (PAIR 语义) stays reachable, never a fake owner.
      expect(outcome.outcome === 'connected' && 'owner' in outcome).toBe(false)
    } finally {
      session?.cancel()
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// POO-665 U5 — media parsing: image/file keys from the three content shapes,
// unsupported kinds (voice/video/sticker/unknown), and the quote-field
// fallbacks (parent_id / upper_message_id).
// ---------------------------------------------------------------------------

describe('mapConsumeLine media (POO-665 U5)', () => {
  const seen = new Set<string>()

  test('JSON content shape: image_key → photo attachment, empty text', () => {
    const event = mapConsumeLine(JSON.stringify({
      message_id: 'om-img-1', sender_id: 'ou_owner', chat_type: 'p2p',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_v2_abc' }),
    }), seen)
    expect(event?.text).toBe('')
    expect(event?.attachments).toEqual([{ type: 'photo', fileId: 'img_v2_abc' }])
    expect(event?.unsupported).toBeUndefined()
  })

  test('JSON content shape: file_key + file_name → document attachment', () => {
    const event = mapConsumeLine(JSON.stringify({
      message_id: 'om-file-1', sender_id: 'ou_owner', chat_type: 'p2p',
      message_type: 'file',
      content: JSON.stringify({ file_key: 'file_v2_xyz', file_name: '报告.xlsx' }),
    }), seen)
    expect(event?.text).toBe('')
    expect(event?.attachments).toEqual([{ type: 'document', fileId: 'file_v2_xyz', fileName: '报告.xlsx' }])
  })

  test('rendered marker shape: <image key="…"/> / <file key="…" name="…"/>', () => {
    const img = mapConsumeLine(JSON.stringify({
      message_id: 'om-img-2', sender_id: 'ou_owner', chat_type: 'p2p',
      message_type: 'image', content: '<image key=\"img_v2_mark\"/>',
    }), seen)
    expect(img?.attachments).toEqual([{ type: 'photo', fileId: 'img_v2_mark' }])

    const file = mapConsumeLine(JSON.stringify({
      message_id: 'om-file-2', sender_id: 'ou_owner', chat_type: 'p2p',
      message_type: 'file', content: '<file key=\"file_v2_mark\" name=\"清单.xlsx\"/>',
    }), seen)
    expect(file?.attachments).toEqual([{ type: 'document', fileId: 'file_v2_mark', fileName: '清单.xlsx' }])
  })

  test('bare key shape (message_type missing → inferred from content)', () => {
    const event = mapConsumeLine(JSON.stringify({
      message_id: 'om-img-3', sender_id: 'ou_owner', chat_type: 'p2p',
      content: 'img_v2_bare',
    }), seen)
    expect(event?.text).toBe('')
    expect(event?.attachments).toEqual([{ type: 'photo', fileId: 'img_v2_bare' }])
    // A text message WITHOUT any key keeps today's text behavior.
    const text = mapConsumeLine(JSON.stringify({
      message_id: 'om-text-3', sender_id: 'ou_owner', chat_type: 'p2p',
      content: JSON.stringify({ text: '普通的一句话' }),
    }), seen)
    expect(text?.text).toBe('普通的一句话')
    expect(text?.attachments).toBeUndefined()
  })

  test('voice / video / sticker map to their unsupported kinds; an unknown declared type → other', () => {
    expect(mapConsumeLine(JSON.stringify({
      message_id: 'om-au', sender_id: 'u', chat_type: 'p2p', message_type: 'audio', content: '{}',
    }), seen)?.unsupported).toEqual(['voice'])
    expect(mapConsumeLine(JSON.stringify({
      message_id: 'om-me', sender_id: 'u', chat_type: 'p2p', message_type: 'media', content: '{}',
    }), seen)?.unsupported).toEqual(['video'])
    expect(mapConsumeLine(JSON.stringify({
      message_id: 'om-st', sender_id: 'u', chat_type: 'p2p', message_type: 'sticker', content: '{}',
    }), seen)?.unsupported).toEqual(['sticker'])
    expect(mapConsumeLine(JSON.stringify({
      message_id: 'om-unk', sender_id: 'u', chat_type: 'p2p', message_type: 'share_chat', content: '{}',
    }), seen)?.unsupported).toEqual(['other'])
    // text/post/interactive never count as unsupported.
    expect(mapConsumeLine(JSON.stringify({
      message_id: 'om-po', sender_id: 'u', chat_type: 'p2p', message_type: 'post', content: '{}',
    }), seen)?.unsupported).toBeUndefined()
  })

  test('quote fields: reply_to > root_id > parent_id > upper_message_id', () => {
    expect(mapConsumeLine(JSON.stringify({ message_id: 'q1', sender_id: 'u', chat_type: 'p2p', reply_to: 'om-r', root_id: 'om-root', parent_id: 'om-p', upper_message_id: 'om-u' }), new Set())?.replyToMessageId).toBe('om-r')
    expect(mapConsumeLine(JSON.stringify({ message_id: 'q2', sender_id: 'u', chat_type: 'p2p', root_id: 'om-root', parent_id: 'om-p' }), new Set())?.replyToMessageId).toBe('om-root')
    expect(mapConsumeLine(JSON.stringify({ message_id: 'q3', sender_id: 'u', chat_type: 'p2p', parent_id: 'om-p', upper_message_id: 'om-u' }), new Set())?.replyToMessageId).toBe('om-p')
    expect(mapConsumeLine(JSON.stringify({ message_id: 'q4', sender_id: 'u', chat_type: 'p2p', upper_message_id: 'om-u' }), new Set())?.replyToMessageId).toBe('om-u')
  })
})
