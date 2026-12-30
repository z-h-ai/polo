// connector-identity-recapture.ts 单测：收尾回采连接器身份（lark-cli 验活 → 原子换名回夹具）。
// lark-cli 不真跑：注入假 CliRunner 记下命令与环境（顺断言 HOME/XDG_CONFIG_HOME 指到
// 实例身份目录）。身份文件与 CLI 输出里埋诱饵串（DECOY-…），断言结果 detail 绝不透传
// 令牌与 CLI 原文。运行：bun test apps/electron/e2e/live-admin/connector-identity-recapture.test.ts
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { identityEnv, recaptureConnectors, type CliRunner } from './connector-identity-recapture.ts'

const roots: string[] = []
const cleanup = (): void => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
}
process.on('exit', cleanup)

const rootOf = (label: string): string => {
  const root = mkdtempSync(join(tmpdir(), `poo588-recapture-${label}-`))
  roots.push(root)
  return root
}

/** 实例里一份作用域身份（内容是诱饵，绝不许出现在结果 detail 里）。 */
function seedInstanceScope(instanceDir: string, scope: string, marker: string): string {
  const dir = join(instanceDir, 'config', 'connectors', 'feishu-home', scope)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ access_token: 'DECOY-LARK-ACCESS-TOKEN-9c1', marker }), { mode: 0o600 })
  return dir
}

/** 夹具里同一作用域的旧身份（marker 用于断言「被替换 / 保持原样」）。 */
function seedFixtureScope(identitiesDir: string, scope: string, marker: string): string {
  const dir = join(identitiesDir, 'feishu', 'config', 'connectors', 'feishu-home', scope)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ marker }), { mode: 0o600 })
  return dir
}

/** 一次假 CLI 调用的留痕。 */
interface Call {
  cmd: string[]
  env: Record<string, string>
  timeoutMs: number
}

type RunResult = { exitCode: number | null; stdout: string; stderrTail: string }

/** 假跑器：按 HOME（即实例身份目录）分流，把每次调用记进 calls。 */
function runnerFor(decide: (home: string) => RunResult, calls: Call[]): CliRunner {
  return (cmd, env, timeoutMs) => {
    calls.push({ cmd, env, timeoutMs })
    return decide(env.HOME ?? '')
  }
}

const okStatus = (user: Record<string, unknown>): RunResult => ({
  exitCode: 0,
  stdout: JSON.stringify({ identities: { user } }),
  stderrTail: '',
})

const NOW = new Date('2026-06-01T00:00:00.000Z')
const REFRESH_FUTURE = '2026-06-05T00:00:00.000Z'
const REFRESH_PAST = '2026-05-01T00:00:00.000Z'

describe('recaptureConnectors（验活通过才写夹具）', () => {
  test('valid → 采回夹具该作用域（旧内容被整体替换），detail 报刷新凭据有效期', () => {
    const root = rootOf('recapture-valid')
    const instanceDir = join(root, 'instance-907')
    const identitiesDir = join(root, 'identities')
    const scopeDir = seedInstanceScope(instanceDir, '1%3Aacc%3Aspace%3Afeishu', 'instance-new')
    const fixtureScope = seedFixtureScope(identitiesDir, '1%3Aacc%3Aspace%3Afeishu', 'fixture-old')
    const calls: Call[] = []

    const outcome = recaptureConnectors(instanceDir, identitiesDir, {
      larkCli: '/fake/lark-cli',
      cliRunner: runnerFor(() => okStatus({ status: 'ok', tokenStatus: 'valid', refreshExpiresAt: REFRESH_FUTURE }), calls),
      now: NOW,
    })

    expect(outcome.status).toBe('recaptured')
    expect(outcome.detail).toContain('feishu/1%3Aacc%3Aspace%3Afeishu 已采')
    expect(outcome.detail).toContain(`刷新凭据有效至 ${new Date(REFRESH_FUTURE).toISOString()}`)
    // 夹具该作用域已是实例那份。
    expect(readFileSync(join(fixtureScope, 'credentials.json'), 'utf8')).toContain('instance-new')
    expect(readFileSync(join(fixtureScope, 'credentials.json'), 'utf8')).toContain('DECOY-LARK-ACCESS-TOKEN-9c1')
    // 命令与环境：随包 CLI、auth status --json、30s、HOME/XDG 指到实例身份目录。
    expect(calls).toHaveLength(1)
    expect(calls[0].cmd).toEqual(['/fake/lark-cli', 'auth', 'status', '--json'])
    expect(calls[0].timeoutMs).toBe(30_000)
    expect(calls[0].env.HOME).toBe(scopeDir)
    expect(calls[0].env.XDG_CONFIG_HOME).toBe(join(scopeDir, '.config'))
  })

  test('needs_refresh 且刷新凭据未过期 → 仍可采（工具下次用会自刷）', () => {
    const root = rootOf('recapture-needs-refresh')
    const instanceDir = join(root, 'instance-907')
    const identitiesDir = join(root, 'identities')
    seedInstanceScope(instanceDir, 'scope-a', 'instance-new')
    seedFixtureScope(identitiesDir, 'scope-a', 'fixture-old')

    const outcome = recaptureConnectors(instanceDir, identitiesDir, {
      larkCli: '/fake/lark-cli',
      cliRunner: runnerFor(() => okStatus({ status: 'ok', tokenStatus: 'needs_refresh', refreshExpiresAt: REFRESH_FUTURE }), []),
      now: NOW,
    })
    expect(outcome.status).toBe('recaptured')
  })

  test('刷新凭据已过期 → stale 不论 tokenStatus：夹具保持原样并写明原因', () => {
    const root = rootOf('recapture-stale')
    const instanceDir = join(root, 'instance-907')
    const identitiesDir = join(root, 'identities')
    seedInstanceScope(instanceDir, 'scope-a', 'instance-new')
    const fixtureScope = seedFixtureScope(identitiesDir, 'scope-a', 'fixture-old')

    for (const tokenStatus of ['valid', 'needs_refresh']) {
      const outcome = recaptureConnectors(instanceDir, identitiesDir, {
        larkCli: '/fake/lark-cli',
        cliRunner: runnerFor(() => okStatus({ status: 'ok', tokenStatus, refreshExpiresAt: REFRESH_PAST }), []),
        now: NOW,
      })
      expect(outcome.status).toBe('kept-fixture')
      expect(outcome.detail).toContain('身份已失效（刷新凭据已过期）')
      expect(readFileSync(join(fixtureScope, 'credentials.json'), 'utf8')).toContain('fixture-old')
    }
  })

  test('边界：刷新凭据恰好到 now 当作已过期（不采）', () => {
    const root = rootOf('recapture-boundary')
    const instanceDir = join(root, 'instance-907')
    const identitiesDir = join(root, 'identities')
    seedInstanceScope(instanceDir, 'scope-a', 'instance-new')
    seedFixtureScope(identitiesDir, 'scope-a', 'fixture-old')

    const outcome = recaptureConnectors(instanceDir, identitiesDir, {
      larkCli: '/fake/lark-cli',
      cliRunner: runnerFor(() => okStatus({ status: 'ok', tokenStatus: 'valid', refreshExpiresAt: '2026-06-01T00:00:00Z' }), []),
      now: NOW,
    })
    expect(outcome.status).toBe('kept-fixture')
  })

  test.each([
    ['读不出身份（工具报 missing）', okStatus({ status: 'missing', tokenStatus: 'valid' }), '工具读不出这份身份'],
    ['tokenStatus 不在白名单', okStatus({ status: 'ok', tokenStatus: 'weird' }), 'tokenStatus 不在白名单'],
    ['超时/无法执行', { exitCode: null, stdout: '', stderrTail: 'DECOY-CLI-STDERR-5f2' }, '状态查询超时或无法执行'],
    ['退出非 0', { exitCode: 3, stdout: '', stderrTail: 'DECOY-CLI-STDERR-5f2' }, '状态查询退出码 3'],
    ['输出不是 JSON', { exitCode: 0, stdout: 'DECOY-CLI-STDOUT-4a8', stderrTail: '' }, '状态查询输出无法解析'],
  ])('验活读不出（%s）→ 不采，夹具保持原样，CLI 原文不透传', (_label, run, expectedReason) => {
    const root = rootOf('recapture-unreadable')
    const instanceDir = join(root, 'instance-907')
    const identitiesDir = join(root, 'identities')
    seedInstanceScope(instanceDir, 'scope-a', 'instance-new')
    const fixtureScope = seedFixtureScope(identitiesDir, 'scope-a', 'fixture-old')

    const outcome = recaptureConnectors(instanceDir, identitiesDir, {
      larkCli: '/fake/lark-cli',
      cliRunner: runnerFor(() => run, []),
      now: NOW,
    })
    expect(outcome.status).toBe('kept-fixture')
    expect(outcome.detail).toContain(expectedReason)
    expect(readFileSync(join(fixtureScope, 'credentials.json'), 'utf8')).toContain('fixture-old')
    // CLI 的 stdout/stderr 原文（诱饵）不进结果。
    expect(JSON.stringify(outcome)).not.toContain('DECOY-CLI-STD')
  })

  test('多作用域混合：采回的列「已采」，没采成的列「未采（原因）」；账号记录一并回填，坏记录跳过', () => {
    const root = rootOf('recapture-mixed')
    const instanceDir = join(root, 'instance-907')
    const identitiesDir = join(root, 'identities')
    seedInstanceScope(instanceDir, 'scope-a', 'instance-new')
    seedInstanceScope(instanceDir, 'scope-b', 'instance-stale')
    seedFixtureScope(identitiesDir, 'scope-a', 'fixture-old')
    seedFixtureScope(identitiesDir, 'scope-b', 'fixture-old')
    const connectorsDir = join(instanceDir, 'config', 'connectors')
    writeFileSync(join(connectorsDir, '1209384.json'), JSON.stringify({ version: 1, spaces: {} }), { mode: 0o600 })
    writeFileSync(join(connectorsDir, 'broken.json'), '{ 不是 JSON', { mode: 0o600 })

    const scopeA = join(instanceDir, 'config', 'connectors', 'feishu-home', 'scope-a')
    const scopeB = join(instanceDir, 'config', 'connectors', 'feishu-home', 'scope-b')
    const outcome = recaptureConnectors(instanceDir, identitiesDir, {
      larkCli: '/fake/lark-cli',
      cliRunner: runnerFor((home) => (home === scopeA
        ? okStatus({ status: 'ok', tokenStatus: 'valid', refreshExpiresAt: REFRESH_FUTURE })
        : home === scopeB
          ? okStatus({ status: 'ok', tokenStatus: 'valid', refreshExpiresAt: REFRESH_PAST })
          : okStatus({ status: 'ok', tokenStatus: 'valid', refreshExpiresAt: REFRESH_FUTURE })), []),
      now: NOW,
    })

    expect(outcome.status).toBe('recaptured')
    expect(outcome.detail).toContain('scope-a 已采')
    expect(outcome.detail).toContain('scope-b 未采（身份已失效（刷新凭据已过期））')
    // scope-a 采回、scope-b 保持夹具原样。
    expect(readFileSync(join(identitiesDir, 'feishu', 'config', 'connectors', 'feishu-home', 'scope-a', 'credentials.json'), 'utf8')).toContain('instance-new')
    expect(readFileSync(join(identitiesDir, 'feishu', 'config', 'connectors', 'feishu-home', 'scope-b', 'credentials.json'), 'utf8')).toContain('fixture-old')
    // 账号记录：合法 JSON 的拷回夹具，坏记录不污染。
    expect(readFileSync(join(identitiesDir, 'feishu', 'config', 'connectors', '1209384.json'), 'utf8')).toContain('"spaces":{}')
    expect(existsSync(join(identitiesDir, 'feishu', 'config', 'connectors', 'broken.json'))).toBe(false)
  })

  test('结果 detail 不含实例身份文件里的诱饵令牌', () => {
    const root = rootOf('recapture-hygiene')
    const instanceDir = join(root, 'instance-907')
    const identitiesDir = join(root, 'identities')
    seedInstanceScope(instanceDir, 'scope-a', 'instance-new')
    seedFixtureScope(identitiesDir, 'scope-a', 'fixture-old')

    const outcome = recaptureConnectors(instanceDir, identitiesDir, {
      larkCli: '/fake/lark-cli',
      cliRunner: runnerFor(() => okStatus({ status: 'ok', tokenStatus: 'valid', refreshExpiresAt: REFRESH_FUTURE, note: 'DECOY-CLI-STDOUT-4a8' }), []),
      now: NOW,
    })
    expect(JSON.stringify(outcome)).not.toContain('DECOY-LARK-ACCESS-TOKEN-9c1')
    expect(JSON.stringify(outcome)).not.toContain('DECOY-CLI-STDOUT-4a8')
  })
})

describe('recaptureConnectors（没有可采物与不可采前置）', () => {
  test('实例没有 config/connectors → skipped', () => {
    const root = rootOf('skipped-no-connectors')
    const outcome = recaptureConnectors(join(root, 'instance-907'), join(root, 'identities'), { larkCli: '/fake/lark-cli', cliRunner: runnerFor(() => okStatus({ status: 'ok', tokenStatus: 'valid' }), []) })
    expect(outcome.status).toBe('skipped')
    expect(outcome.detail).toBe('实例里没有连接器身份，未回采')
  })

  test('只有 feishu-home 但里面没有作用域目录 / 只有其他平台 → skipped（不采不报错）', () => {
    const root = rootOf('skipped-no-scopes')
    const instanceDir = join(root, 'instance-907')
    mkdirSync(join(instanceDir, 'config', 'connectors', 'feishu-home'), { recursive: true, mode: 0o700 })
    mkdirSync(join(instanceDir, 'config', 'connectors', 'dingtalk-home', 'scope-a'), { recursive: true, mode: 0o700 })
    const calls: Call[] = []
    const outcome = recaptureConnectors(instanceDir, join(root, 'identities'), {
      larkCli: '/fake/lark-cli',
      cliRunner: runnerFor(() => okStatus({ status: 'ok', tokenStatus: 'valid' }), calls),
    })
    expect(outcome.status).toBe('skipped')
    expect(calls).toHaveLength(0)
  })

  test('随包 lark-cli 未安装 → kept-fixture（不回落 PATH），detail 给候选路径', () => {
    const root = rootOf('cli-missing')
    const instanceDir = join(root, 'instance-907')
    seedInstanceScope(instanceDir, 'scope-a', 'instance-new')
    const calls: Call[] = []
    const outcome = recaptureConnectors(instanceDir, join(root, 'identities'), {
      larkCli: null,
      worktree: '/definitely-not-a-worktree',
      cliRunner: runnerFor(() => okStatus({ status: 'ok', tokenStatus: 'valid' }), calls),
    })
    expect(outcome.status).toBe('kept-fixture')
    expect(outcome.detail).toContain('随包 lark-cli 未安装')
    expect(outcome.detail).toContain(join('/definitely-not-a-worktree', 'apps', 'electron', 'resources', 'bin', `${process.platform}-${process.arch}`, 'lark-cli'))
    expect(calls).toHaveLength(0)
  })
})

describe('identityEnv（实例身份目录专用环境）', () => {
  test('HOME 与 XDG_CONFIG_HOME 指到身份目录，其余环境继承', () => {
    const env = identityEnv('/tmp/instance-907/config/connectors/feishu-home/scope-a')
    expect(env.HOME).toBe('/tmp/instance-907/config/connectors/feishu-home/scope-a')
    expect(env.XDG_CONFIG_HOME).toBe('/tmp/instance-907/config/connectors/feishu-home/scope-a/.config')
    expect(env.PATH).toBe(process.env.PATH)
  })
})
