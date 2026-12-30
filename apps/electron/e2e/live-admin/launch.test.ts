// launch.ts 纯函数单测（不起客户端）。四组用例加 validateAdminUrl 硬检查组与审查修复的回归组。
// 运行：bun test apps/electron/e2e/live-admin/launch.test.ts
import { describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Script } from 'node:vm'
import {
  GUARD_PRELOAD_SOURCE,
  InstanceLedger,
  LiveAdminError,
  WRAPPER_SOURCE,
  assertOutsideRepo,
  attachStderrTail,
  buildChildEnv,
  buildInstanceLedger,
  classifyClientRow,
  commandLineOf,
  discoverInstances,
  extractDevToolsPort,
  instanceDirOfMarker,
  launchIsolatedClient,
  loadAccountProfile,
  parseCliArgs,
  pickEvidenceDir,
  processesWithMarker,
  readInstanceLedger,
  readOpenExternalCount,
  readProtocolHandler,
  resolveInstanceDir,
  seedAuthPartitionsForPlan,
  stopExitCode,
  stopIsolatedClient,
  terminateLaunched,
  toFailureResult,
  validateAdminUrl,
  validateInstanceRoot,
  validateViewerUrl,
  verifyAfterLaunch,
  writeInstanceLedger,
} from './launch.ts'
import { resolveLoginProfile } from './login.ts'
import { redactSecrets, sleep, type CdpSession } from './cdp.ts'
import { CONNECTOR_IDENTITIES_DIR_ENV } from './connector-identity-paths.ts'
import { resolveFixtureAuthPartitionDir, resolveInstanceAuthPartitionDir } from './connector-auth-partition.ts'
import type { SeedPlan } from './connector-identity-fixture.ts'
import { Database } from 'bun:sqlite'

const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..')

describe('buildChildEnv', () => {
  test('设了九个隔离键', () => {
    const env = buildChildEnv({}, '/tmp/base/instance-7', 7)
    expect(env.POLO_AI_CONFIG_DIR).toBe('/tmp/base/instance-7/config')
    expect(env.POLO_AI_SHARED_CREDENTIALS_DIR).toBe('/tmp/base/instance-7/credentials')
    expect(env.POLO_AI_INSTANCE).toBe('7')
    expect(env.POLO_AI_RUNTIME_DISCOVERY_FILE).toBe('/tmp/base/instance-7/runtime/electron.json')
    expect(env.HOME).toBe('/tmp/base/instance-7/home')
    expect(env.POLO_AI_TERMINAL_HOME).toBe('/tmp/base/instance-7/home')
    expect(env.POLO_AI_APP_NAME).toBe('Polo AI Acceptance 7')
    expect(env.POLO_LIVE_ADMIN_WRAPPER_CONFIG).toBe('/tmp/base/instance-7/run/wrapper-config.json')
    expect(env.ELECTRON_ENABLE_LOGGING).toBe('1')
  })

  test('删掉指定前缀与固定键', () => {
    const env = buildChildEnv({
      POLO_AI_CONFIG_DIR: '/real/user/config',
      POLO_AI_FOO: 'x',
      POO134_GOAL_FIXTURE_CONFIG: 'y',
      E2E_TOKEN: 'z',
      ZAIGE_E2E_LAUNCH_CONFIG: 'w',
      ELECTRON_RUN_AS_NODE: '1',
      VITE_DEV_SERVER_URL: 'http://x',
      NODE_ENV: 'development',
    }, '/tmp/base', 3)
    expect(env.POLO_AI_CONFIG_DIR).toBe('/tmp/base/config') // 被隔离值覆盖
    expect(env.POLO_AI_FOO).toBeUndefined()
    expect(env.POO134_GOAL_FIXTURE_CONFIG).toBeUndefined()
    expect(env.E2E_TOKEN).toBeUndefined()
    expect(env.ZAIGE_E2E_LAUNCH_CONFIG).toBeUndefined()
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(env.VITE_DEV_SERVER_URL).toBeUndefined()
    expect(env.NODE_ENV).toBeUndefined()
  })

  test('其余键保留', () => {
    const env = buildChildEnv({ PATH: '/usr/bin', LANG: 'zh_CN.UTF-8' }, '/tmp/base', 3)
    expect(env.PATH).toBe('/usr/bin')
    expect(env.LANG).toBe('zh_CN.UTF-8')
  })
})

describe('extractDevToolsPort', () => {
  const line = (port: number) => `DevTools listening on ws://127.0.0.1:${port}/devtools/browser/x\n`

  test('多字节字符之后也能取到端口（按字节偏移）', () => {
    const prefix = Buffer.from('2026-12-08 WARN 中文日志：主窗口就绪\n', 'utf8')
    const buffer = Buffer.concat([prefix, Buffer.from(line(52345), 'utf8')])
    expect(extractDevToolsPort(buffer, 0)).toBe(52345)
    expect(extractDevToolsPort(buffer, prefix.length)).toBe(52345)
  })

  test('偏移之前的内容不看', () => {
    const buffer = Buffer.concat([Buffer.from(line(11111), 'utf8'), Buffer.from(line(22222), 'utf8')])
    expect(extractDevToolsPort(buffer, 0)).toBe(11111)
    const firstLineBytes = Buffer.from(line(11111), 'utf8').length
    expect(extractDevToolsPort(buffer, firstLineBytes)).toBe(22222)
  })

  test('取不到返回 null', () => {
    expect(extractDevToolsPort(Buffer.from('没有任何端口信息\n'), 0)).toBeNull()
    expect(extractDevToolsPort(Buffer.from(''), 0)).toBeNull()
  })
})

describe('parseCliArgs', () => {
  test('launch 需要 --admin-url 与 --fake-admin 二选一', () => {
    expect(() => parseCliArgs([])).toThrow(LiveAdminError)
    expect(() => parseCliArgs(['--admin-url', 'https://staging.admin.z-h-ai.com/', '--fake-admin'])).toThrow(LiveAdminError)
  })

  test('实例号范围 1..99999', () => {
    expect(parseCliArgs(['--fake-admin', '--instance', '907']).options.instance).toBe(907)
    expect(() => parseCliArgs(['--fake-admin', '--instance', '0'])).toThrow(LiveAdminError)
    expect(() => parseCliArgs(['--fake-admin', '--instance', '100000'])).toThrow(LiveAdminError)
    expect(() => parseCliArgs(['--fake-admin', '--instance', 'abc'])).toThrow(LiveAdminError)
  })

  test('地址只收 http 与 https', () => {
    expect(() => parseCliArgs(['--admin-url', 'ftp://example.com/'])).toThrow(LiveAdminError)
    expect(() => parseCliArgs(['--admin-url', 'javascript:alert(1)'])).toThrow(LiveAdminError)
    const parsed = parseCliArgs(['--admin-url', 'https://staging.admin.z-h-ai.com/'])
    expect(parsed.command).toBe('launch')
  })

  test('stop 子命令与 --purge', () => {
    const parsed = parseCliArgs(['stop', '--purge', '--instance', '908'])
    expect(parsed.command).toBe('stop')
    expect((parsed.options as { purge: boolean }).purge).toBe(true)
    expect(() => parseCliArgs(['stop', '--admin-url', 'https://x/'])).toThrow(LiveAdminError)
  })

  test('--seed-connectors 布尔旗标进 launch options（POO-546）', () => {
    expect((parseCliArgs(['--fake-admin', '--seed-connectors']).options as { seedConnectors?: boolean }).seedConnectors).toBe(true)
    // 不带旗标是 false（不是 undefined）：结果 JSON 的 seeded_connectors 恒为数组。
    expect((parseCliArgs(['--fake-admin']).options as { seedConnectors?: boolean }).seedConnectors).toBe(false)
  })

  test('stop 不接受 --seed-connectors（POO-546）', () => {
    try {
      parseCliArgs(['stop', '--seed-connectors'])
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      expect((error as LiveAdminError).code).toBe('USAGE_ERROR')
      expect((error as LiveAdminError).exitCode).toBe(2)
    }
  })

  test('--viewer-url 只收回环 origin（POO-432）', () => {
    const parsed = parseCliArgs(['--fake-admin', '--viewer-url', 'http://127.0.0.1:8787'])
    expect((parsed.options as { viewerUrl?: string }).viewerUrl).toBe('http://127.0.0.1:8787')
    // options 是 LaunchOptions | StopOptions 的联合，viewerUrl 只在 launch 侧——
    // 比照相邻行先做类型收窄再取字段（strict 下联合直接取会报错）。
    expect((parseCliArgs(['--fake-admin', '--viewer-url=http://localhost:8787']).options as { viewerUrl?: string }).viewerUrl).toBe('http://localhost:8787')
    // 非回环 / 缺端口 / 带路径 / 无法解析：解析期即拒（退出码 2）
    for (const bad of ['https://app.polo.z-h-ai.com', 'http://10.0.0.5:8787', 'http://127.0.0.1', 'http://127.0.0.1:8787/s/api', 'not a url']) {
      try {
        parseCliArgs(['--fake-admin', '--viewer-url', bad])
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(LiveAdminError)
        expect((error as LiveAdminError).exitCode).toBe(2)
      }
    }
    // stop 不接受该参数
    expect(() => parseCliArgs(['stop', '--viewer-url', 'http://127.0.0.1:8787'])).toThrow(LiveAdminError)
    // 未提供时缺省
    expect((parseCliArgs(['--fake-admin']).options as { viewerUrl?: string }).viewerUrl).toBeUndefined()
  })
})

describe('validateViewerUrl（POO-432：只收回环 origin）', () => {
  test('三种回环写法带端口通过，返回规范 origin', () => {
    expect(validateViewerUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787')
    expect(validateViewerUrl('http://localhost:8787')).toBe('http://localhost:8787')
    expect(validateViewerUrl('http://[::1]:8787')).toBe('http://[::1]:8787')
    expect(validateViewerUrl(' http://127.0.0.1:8787/ ')).toBe('http://127.0.0.1:8787')
  })

  test('非回环地址拒绝', () => {
    for (const bad of ['https://app.polo.z-h-ai.com', 'http://10.0.0.5:8787', 'http://stub.lan:8787']) {
      try {
        validateViewerUrl(bad)
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(LiveAdminError)
        expect((error as LiveAdminError).code).toBe('USAGE_ERROR')
        expect((error as LiveAdminError).exitCode).toBe(2)
      }
    }
  })

  test('缺端口、带路径、非 http、无法解析的值都拒绝', () => {
    for (const bad of ['http://127.0.0.1', 'http://127.0.0.1:8787/s/api', 'https://127.0.0.1:8787', 'not a url']) {
      expect(() => validateViewerUrl(bad)).toThrow(LiveAdminError)
    }
  })

  test('未提供时返回 undefined', () => {
    expect(validateViewerUrl(undefined)).toBeUndefined()
    expect(validateViewerUrl('')).toBeUndefined()
    expect(validateViewerUrl('   ')).toBeUndefined()
  })
})

describe('redactSecrets', () => {
  test('遮掉 Bearer 令牌', () => {
    expect(redactSecrets('Authorization: Bearer abc.def.ghi')).toBe('Authorization: Bearer ***')
  })

  test('遮掉形如 JWT 的 eyJ 片段', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    expect(redactSecrets(`token=${jwt}`)).toBe('token=***')
  })

  test('遮掉传入的额外秘密', () => {
    expect(redactSecrets('password=hunter2!', ['hunter2!'])).toBe('password=***')
  })
})

describe('validateAdminUrl（生产地址永不作为验收目标）', () => {
  test('主机名等于仓库默认生产地址主机名时拒绝', () => {
    try {
      validateAdminUrl('https://polo-admin.z-h-ai.com/', REPO_ROOT)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      expect((error as LiveAdminError).code).toBe('ADMIN_URL_IS_PRODUCTION')
      expect((error as LiveAdminError).exitCode).toBe(2)
    }
  })

  test('staging、127.0.0.1、localhost 通过', () => {
    expect(validateAdminUrl('https://staging.admin.z-h-ai.com/', REPO_ROOT).host).toBe('staging.admin.z-h-ai.com')
    expect(validateAdminUrl('http://127.0.0.1:12345/', REPO_ROOT).host).toBe('127.0.0.1:12345')
    expect(validateAdminUrl('http://localhost:12345/', REPO_ROOT).host).toBe('localhost:12345')
  })

  test('主机名大小写不同也拒绝', () => {
    expect(() => validateAdminUrl('https://POLO-ADMIN.Z-H-AI.COM/', REPO_ROOT)).toThrow(LiveAdminError)
  })

  test('非 http、https 协议拒绝', () => {
    expect(() => validateAdminUrl('ftp://staging.admin.z-h-ai.com/', REPO_ROOT)).toThrow(LiveAdminError)
    expect(() => validateAdminUrl('file:///etc/passwd', REPO_ROOT)).toThrow(LiveAdminError)
  })

  test('带端口或路径变体的生产主机名同样拒绝', () => {
    expect(() => validateAdminUrl('https://polo-admin.z-h-ai.com:443/', REPO_ROOT)).toThrow(LiveAdminError)
    expect(() => validateAdminUrl('https://polo-admin.z-h-ai.com/api/', REPO_ROOT)).toThrow(LiveAdminError)
  })

  test('末尾带点的生产主机名被拒', () => {
    try {
      validateAdminUrl('https://polo-admin.z-h-ai.com./', REPO_ROOT)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      expect((error as LiveAdminError).code).toBe('ADMIN_URL_IS_PRODUCTION')
      expect((error as LiveAdminError).exitCode).toBe(2)
    }
  })

  test('生产主机名带非默认端口被拒', () => {
    try {
      validateAdminUrl('http://polo-admin.z-h-ai.com:8443/', REPO_ROOT)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      expect((error as LiveAdminError).code).toBe('ADMIN_URL_IS_PRODUCTION')
      expect((error as LiveAdminError).exitCode).toBe(2)
    }
  })

  test('末尾双点的生产主机名也被拒（去掉全部末尾点，不是只去一个）', () => {
    try {
      validateAdminUrl('https://polo-admin.z-h-ai.com../', REPO_ROOT)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      expect((error as LiveAdminError).code).toBe('ADMIN_URL_IS_PRODUCTION')
      expect((error as LiveAdminError).exitCode).toBe(2)
    }
  })

  test('parseCliArgs 解析出的地址走同一条硬检查也被拒', () => {
    const parsed = parseCliArgs(['--admin-url', 'https://polo-admin.z-h-ai.com./'])
    const adminUrl = (parsed.options as { adminUrl?: string }).adminUrl
    expect(typeof adminUrl).toBe('string')
    try {
      validateAdminUrl(adminUrl as string, REPO_ROOT)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      expect((error as LiveAdminError).code).toBe('ADMIN_URL_IS_PRODUCTION')
    }
  })
})

describe('用法错误与失败输出（退出码 2、stderrTail 字段）', () => {
  test('parseCliArgs 的用法错误都是退出码 2 的 USAGE_ERROR', () => {
    for (const argv of [
      [],
      ['--admin-url', 'https://staging.admin.z-h-ai.com/', '--fake-admin'],
      ['--fake-admin', '--instance', 'abc'],
      ['stop', '--admin-url', 'https://x/'],
    ]) {
      try {
        parseCliArgs(argv)
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(LiveAdminError)
        expect((error as LiveAdminError).code).toBe('USAGE_ERROR')
        expect((error as LiveAdminError).exitCode).toBe(2)
      }
    }
  })

  test('toFailureResult 带 stderrTail 字段（客户端起过的失败）', () => {
    const failure = toFailureResult(new LiveAdminError('CLIENT_EXITED_EARLY', '客户端退出', 1, undefined, '末尾日志'))
    expect(failure).toEqual({ ok: false, code: 'CLIENT_EXITED_EARLY', message: '客户端退出', stderrTail: '末尾日志' })
  })

  test('toFailureResult 保留 hint，没有 stderrTail 时缺省该字段', () => {
    const failure = toFailureResult(new LiveAdminError('USAGE_ERROR', '参数不对', 2, '看 README'))
    expect(failure).toEqual({ ok: false, code: 'USAGE_ERROR', message: '参数不对', hint: '看 README' })
    expect('stderrTail' in failure).toBe(false)
  })

  test('toFailureResult 把非 LiveAdminError 归为 INTERNAL_ERROR', () => {
    expect(toFailureResult(new Error('boom'))).toEqual({ ok: false, code: 'INTERNAL_ERROR', message: 'boom' })
  })
})

describe('路径防护 assertOutsideRepo', () => {
  const expectInside = (path: string): void => {
    try {
      assertOutsideRepo(path, REPO_ROOT, '实例目录')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      expect((error as LiveAdminError).code).toBe('PATH_INSIDE_WORKTREE')
      expect((error as LiveAdminError).exitCode).toBe(2)
    }
  }

  test('仓库根下不存在的一级路径判为在内（拒绝）', () => {
    expectInside(join(REPO_ROOT, 'newdir'))
  })

  test('仓库根下不存在的两级路径判为在内（拒绝）', () => {
    expectInside(join(REPO_ROOT, 'newdir', 'a'))
  })

  test('仓库根下不存在的三级路径判为在内（拒绝）', () => {
    expectInside(join(REPO_ROOT, 'newdir', 'a', 'b'))
  })

  test('工作树外的目录（存在与否都放行）', () => {
    const outside = mkdtempSync(join(tmpdir(), 'polo-live-admin-outside-'))
    try {
      expect(() => assertOutsideRepo(outside, REPO_ROOT, '实例目录')).not.toThrow()
      expect(() => assertOutsideRepo(join(outside, 'missing', 'deeper'), REPO_ROOT, '实例目录')).not.toThrow()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('processesWithMarker（按标记路径判活，覆盖无会话文件的实例）', () => {
  test('能发现命令行带标记路径的进程', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'polo-live-admin-marker-'))
    const marker = join(outside, 'instance-1', 'run', 'launch-wrapper.cjs')
    // bun -e 的附加参数会原样出现在命令行里——充当「命令行带标记的活进程」（无会话文件）。
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', marker], { stdio: 'ignore' })
    try {
      await sleep(300)
      const rows = processesWithMarker(marker)
      expect(rows.some((r) => r.pid === child.pid)).toBe(true)
      expect(processesWithMarker(join(outside, 'instance-2', 'run', 'launch-wrapper.cjs')).some((r) => r.pid === child.pid)).toBe(false)
    } finally {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('terminateLaunched（标记纪律）', () => {
  test('marker 为空或不等于本实例包装入口路径时按会话损坏拒绝', async () => {
    const expected = '/tmp/polo-live-admin-t913/run/launch-wrapper.cjs'
    for (const marker of ['', '/tmp/somewhere/launch-wrapper.cjs', 'run/launch-wrapper.cjs']) {
      try {
        await terminateLaunched({ pid: 999999, marker, cdp_ws_url: '', debug_port: 0 }, expected)
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(LiveAdminError)
        expect((error as LiveAdminError).code).toBe('SESSION_CORRUPT')
      }
    }
  })

  test('以后缀结尾但不等于本实例包装入口路径的 marker 也拒绝（相对式、上跳、裸尾段）', async () => {
    const expected = '/tmp/polo-live-admin-suffix/run/launch-wrapper.cjs'
    for (const marker of [
      'instance-908/run/launch-wrapper.cjs', // 相对式：旧的后缀校验会放过它
      '../908/run/launch-wrapper.cjs', // 上跳：同样以后缀结尾
      '/run/launch-wrapper.cjs', // 裸尾段：没有实例目录
    ]) {
      try {
        await terminateLaunched({ pid: 999999, marker, cdp_ws_url: '', debug_port: 0 }, expected)
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(LiveAdminError)
        expect((error as LiveAdminError).code).toBe('SESSION_CORRUPT')
      }
    }
  })

  test('合法 marker 而进程不在时不抛，返回 not-running', async () => {
    const marker = '/tmp/polo-live-admin-none/run/launch-wrapper.cjs'
    const receipt = await terminateLaunched({ pid: 999999, marker, cdp_ws_url: '', debug_port: 0 }, marker)
    expect(receipt.quit_via).toBe('not-running')
    expect(receipt.no_residual_process).toBe(true)
  })

  test('命令行不带标记的进程不会被顺手杀掉', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
    try {
      await sleep(300)
      const marker = '/tmp/polo-live-admin-none-2/run/launch-wrapper.cjs'
      const receipt = await terminateLaunched({
        pid: 999999,
        marker,
        cdp_ws_url: '',
        debug_port: 0,
        fake_admin_pid: child.pid ?? 0,
        fake_admin_marker: '/tmp/polo-live-admin-none-2/run/fake-admin-state.json',
      }, marker)
      expect(receipt.quit_via).toBe('not-running')
      expect(receipt.signaled_pids).not.toContain(child.pid)
      let stillAlive = false
      try { process.kill(child.pid ?? 0, 0); stillAlive = true } catch { /* 已退出 */ }
      expect(stillAlive).toBe(true)
    } finally {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
    }
  })
})

describe('loadAccountProfile', () => {
  test('fake 档案是内置夹具', async () => {
    const profile = await loadAccountProfile('fake')
    expect(profile.identifier).toBe('fake-acceptance')
    expect(profile.password).toBe('fake-only-not-a-real-secret')
  })

  test('文件缺失报 ACCOUNT_FILE_MISSING', async () => {
    try {
      await loadAccountProfile('enterprise', join(tmpdir(), 'polo-live-admin-no-such-accounts.json'))
      expect.unreachable()
    } catch (error) {
      expect((error as LiveAdminError).code).toBe('ACCOUNT_FILE_MISSING')
    }
  })

  test('权限不是 0600 报 ACCOUNT_FILE_NOT_PRIVATE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'polo-live-admin-accounts-'))
    const file = join(dir, 'accounts.json')
    writeFileSync(file, JSON.stringify({ schema_version: 1, accounts: { enterprise: { identifier: 'e', password: 'p' } } }), { mode: 0o644 })
    try {
      await loadAccountProfile('enterprise', file)
      expect.unreachable()
    } catch (error) {
      expect((error as LiveAdminError).code).toBe('ACCOUNT_FILE_NOT_PRIVATE')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('坏 JSON 报 ACCOUNT_FILE_INVALID，message 不带解析器原文（不回显密码）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'polo-live-admin-accounts-'))
    const file = join(dir, 'accounts.json')
    writeFileSync(file, '{ "accounts": { "x": { "identifier": abc, "password": pw-secret-value } } }', { mode: 0o600 })
    try {
      await loadAccountProfile('x', file)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      expect((error as LiveAdminError).code).toBe('ACCOUNT_FILE_INVALID')
      const message = (error as LiveAdminError).message
      expect(message).toContain(file)
      expect(message).not.toContain('pw-secret-value')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('档案缺失报 ACCOUNT_PROFILE_MISSING；存在的档案返回字段', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'polo-live-admin-accounts-'))
    const file = join(dir, 'accounts.json')
    writeFileSync(file, JSON.stringify({ schema_version: 1, accounts: { enterprise: { identifier: 'ent-id', password: 'ent-pass' } } }), { mode: 0o600 })
    try {
      try {
        await loadAccountProfile('personal', file)
        expect.unreachable()
      } catch (error) {
        expect((error as LiveAdminError).code).toBe('ACCOUNT_PROFILE_MISSING')
      }
      const profile = await loadAccountProfile('enterprise', file)
      expect(profile.identifier).toBe('ent-id')
      expect(profile.password).toBe('ent-pass')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('pickEvidenceDir（环境变量兜底）', () => {
  test('--evidence-dir 优先于环境变量', () => {
    expect(pickEvidenceDir('/tmp/from-flag', { POLO_ACCEPTANCE_EVIDENCE_DIR: '/tmp/from-env' })).toBe('/tmp/from-flag')
  })

  test('没有 flag 时读环境变量', () => {
    expect(pickEvidenceDir(undefined, { POLO_ACCEPTANCE_EVIDENCE_DIR: '/tmp/from-env' })).toBe('/tmp/from-env')
  })

  test('两边都没有返回 null；空白值按没有算', () => {
    expect(pickEvidenceDir(undefined, {})).toBeNull()
    expect(pickEvidenceDir('   ', { POLO_ACCEPTANCE_EVIDENCE_DIR: '   ' })).toBeNull()
  })
})

describe('--instance-root（实例根目录）', () => {
  test('指定时实例目录是 <root>/instance-<N>；不指定时仍是 base/live-admin/<tag>/instance-<N>', () => {
    const root = '/Users/example/polo-acceptance-907'
    expect(resolveInstanceDir(REPO_ROOT, 907, root)).toBe(join(root, 'instance-907'))
    expect(resolveInstanceDir(REPO_ROOT, 908, `${root}/`)).toBe(join(root, 'instance-908')) // 尾斜杠归一
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    process.env.POLO_LIVE_ADMIN_BASE = '/tmp/polo-live-admin-base'
    try {
      const tag = createHash('sha256').update(realpathSync(REPO_ROOT)).digest('hex').slice(0, 8)
      expect(resolveInstanceDir(REPO_ROOT, 907)).toBe(join('/tmp/polo-live-admin-base', 'live-admin', tag, 'instance-907'))
    } finally {
      process.env.POLO_LIVE_ADMIN_BASE = savedBase
    }
  })

  test('--instance-root 指到 /var、/tmp、/private 开头（含拼写干净的软链祖先）报 INSTANCE_ROOT_UNSAFE（退出码 2）', () => {
    for (const root of ['/var', '/var/folders/xx', '/tmp/polo-root', '/private', '/private/var/root', tmpdir()]) {
      try {
        validateInstanceRoot(root)
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(LiveAdminError)
        expect((error as LiveAdminError).code).toBe('INSTANCE_ROOT_UNSAFE')
        expect((error as LiveAdminError).exitCode).toBe(2)
      }
    }
    // 拼写干净但软链指进 /var 的路径同样拒：产品侧 validateFilePath 按真实路径比对允许根，
    // 软链祖先下的实例 HOME 会被全判「允许范围外」（POO-330 动机）。家目录拼写不带这些前缀。
    const holder = mkdtempSync(join(homedir(), 'polo-live-admin-root-link-'))
    try {
      const link = join(holder, 'into-var')
      symlinkSync(tmpdir(), link)
      try {
        validateInstanceRoot(link)
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(LiveAdminError)
        expect((error as LiveAdminError).code).toBe('INSTANCE_ROOT_UNSAFE')
        expect((error as LiveAdminError).exitCode).toBe(2)
      }
    } finally {
      rmSync(holder, { recursive: true, force: true })
    }
  })

  test('真实目录放行（不存在也行，启动时才建）；launch 与 stop 的 parseCliArgs 都收 --instance-root', () => {
    // 合法根的夹具放家目录：macOS 的 tmpdir 在 /var(folders) 软链祖先下，正是要拒的那种路径。
    const base = mkdtempSync(join(homedir(), 'polo-live-admin-root-ok-'))
    try {
      const root = join(base, 'acceptance') // 不存在也放行：目录由启动时创建（mode 0700）
      expect(validateInstanceRoot(root)).toBe(resolve(root))
      const parsed = parseCliArgs(['--fake-admin', '--instance-root', root])
      const instanceRoot = (parsed.options as { instanceRoot?: string }).instanceRoot
      expect(instanceRoot).toBe(resolve(root))
      expect(resolveInstanceDir(REPO_ROOT, 907, instanceRoot)).toBe(join(resolve(root), 'instance-907'))
      const stop = parseCliArgs(['stop', '--purge', '--instance-root', root])
      expect((stop.options as { instanceRoot?: string }).instanceRoot).toBe(resolve(root))
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('resolveLoginProfile（缺档案名不缺省假账号）', () => {
  test('--account 优先', () => {
    expect(resolveLoginProfile('enterprise', { account_profile: 'personal', admin_url_source: 'argument' })).toBe('enterprise')
  })

  test('会话里记的档案名次之', () => {
    expect(resolveLoginProfile('', { account_profile: 'personal', admin_url_source: 'argument' })).toBe('personal')
  })

  test('都没有且是假服务模式：允许内置 fake', () => {
    expect(resolveLoginProfile('', { account_profile: '', admin_url_source: 'fake-admin' })).toBe('fake')
  })

  test('都不是且连真实地址：用法错误（退出码 2）', () => {
    try {
      resolveLoginProfile('', { account_profile: '', admin_url_source: 'argument' })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      expect((error as LiveAdminError).code).toBe('USAGE_ERROR')
      expect((error as LiveAdminError).exitCode).toBe(2)
    }
  })
})

describe('verifyAfterLaunch（七项核对，含 app_home 与 open-external guard 显形）', () => {
  const ADMIN_URL = 'http://127.0.0.1:9/'
  /** 第 7 项要的 guard 就位形态：主进程挂钩、IPC 通道、preload 注册全部就绪。 */
  const GUARD_DIAG_OK = { main_hooked: true, ipc_channel: true, preload_registered_sessions: 1 }

  async function makeInstanceDir(): Promise<string> {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-verify-'))
    const instanceDir = join(base, 'instance-911')
    for (const dir of ['config', 'credentials', 'home', join('user-data', 'instance-911'), 'logs', 'runtime', 'run']) {
      mkdirSync(join(instanceDir, dir), { recursive: true, mode: 0o700 })
    }
    writeFileSync(join(instanceDir, 'config', 'config.json'), `${JSON.stringify({ workspaces: [], adminUrl: ADMIN_URL })}\n`, { mode: 0o600 })
    writeFileSync(join(instanceDir, 'run', 'protocol-registrations-blocked.json'), `${JSON.stringify([{ scheme: 'poloai' }, { scheme: 'polo' }])}\n`, { mode: 0o600 })
    writeFileSync(join(instanceDir, 'runtime', 'electron.json'), '{}\n', { mode: 0o600 })
    writeFileSync(join(instanceDir, 'user-data', 'instance-911', 'written-by-client'), 'x', { mode: 0o600 })
    return instanceDir
  }

  async function makeSession(instanceDir: string) {
    return {
      schema_version: 1 as const,
      instance: 911,
      repo_root: instanceDir,
      head: 'deadbeef',
      main_bundle_sha256: 'x',
      admin_url: ADMIN_URL,
      admin_url_source: 'fake-admin' as const,
      account_profile: 'fake',
      pid: 1,
      debug_port: 0,
      cdp_ws_url: '',
      profile_dir: instanceDir,
      marker: join(instanceDir, 'run', 'launch-wrapper.cjs'),
      user_data_dir: join(instanceDir, 'user-data', 'instance-911'),
      fake_admin_pid: null,
      handler_before: await readProtocolHandler(),
      other_instances_at_launch: [],
      connector_identities_dir: null,
      started_at: new Date().toISOString(),
    }
  }

  test('诊断齐全（app_home 等于实例 home、guard 就位）时七项全过', async () => {
    const instanceDir = await makeInstanceDir()
    try {
      const home = join(instanceDir, 'home')
      writeFileSync(join(instanceDir, 'run', 'wrapper-diag.json'), `${JSON.stringify({ homedir: home, app_home: home, user_data: join(instanceDir, 'user-data'), logs: join(instanceDir, 'logs'), open_external_guard: GUARD_DIAG_OK })}\n`, { mode: 0o600 })
      const evidence = await verifyAfterLaunch(await makeSession(instanceDir), instanceDir, ADMIN_URL, null as unknown as CdpSession)
      expect(evidence).toEqual({
        homedir_applied: true,
        app_home_applied: true,
        admin_url_unchanged: true,
        protocol_registrations_blocked: ['poloai', 'polo'],
        runtime_discovery_in_profile: true,
        protocol_handler_changed: false,
        build_older_than_head: false,
        open_external_guard: GUARD_DIAG_OK,
      })
    } finally {
      rmSync(instanceDir, { recursive: true, force: true })
    }
  })

  test('app_home 不在实例 home 时不抛，evidence 里记 app_home_applied 为 false', async () => {
    const instanceDir = await makeInstanceDir()
    try {
      writeFileSync(join(instanceDir, 'run', 'wrapper-diag.json'), `${JSON.stringify({ homedir: join(instanceDir, 'home'), app_home: '/Users/someone', user_data: join(instanceDir, 'user-data'), logs: join(instanceDir, 'logs'), open_external_guard: GUARD_DIAG_OK })}\n`, { mode: 0o600 })
      // macOS 的 app.getPath('home') 不跟随 HOME（2026-12-08 假服务探针实测），按布尔记录，不按 HOME_NOT_APPLIED 终止。
      const evidence = await verifyAfterLaunch(await makeSession(instanceDir), instanceDir, ADMIN_URL, null as unknown as CdpSession)
      expect(evidence.app_home_applied).toBe(false)
      expect(evidence.homedir_applied).toBe(true)
      expect(evidence.admin_url_unchanged).toBe(true)
      expect(evidence.protocol_handler_changed).toBe(false)
    } finally {
      rmSync(instanceDir, { recursive: true, force: true })
    }
  })

  test('app_home 与实例 home 只差符号链接写法（/var 与 /private/var）时也算已生效', async () => {
    const instanceDir = await makeInstanceDir()
    try {
      const realHome = realpathSync(join(instanceDir, 'home'))
      writeFileSync(join(instanceDir, 'run', 'wrapper-diag.json'), `${JSON.stringify({ homedir: join(instanceDir, 'home'), app_home: realHome, user_data: join(instanceDir, 'user-data'), logs: join(instanceDir, 'logs'), open_external_guard: GUARD_DIAG_OK })}\n`, { mode: 0o600 })
      const evidence = await verifyAfterLaunch(await makeSession(instanceDir), instanceDir, ADMIN_URL, null as unknown as CdpSession)
      expect(evidence.app_home_applied).toBe(true)
    } finally {
      rmSync(instanceDir, { recursive: true, force: true })
    }
  })

  test('open_external_guard 未就位（静默无 guard）→ OPEN_EXTERNAL_GUARD_NOT_INSTALLED', async () => {
    for (const guard of [
      undefined,
      { main_hooked: true, ipc_channel: true, preload_registered_sessions: 0 }, // preload 注册没发生
      { main_hooked: false, ipc_channel: true, preload_registered_sessions: 1 }, // 主进程 patch 没挂上
    ]) {
      const instanceDir = await makeInstanceDir()
      try {
        const home = join(instanceDir, 'home')
        writeFileSync(join(instanceDir, 'run', 'wrapper-diag.json'), `${JSON.stringify({ homedir: home, app_home: home, user_data: join(instanceDir, 'user-data'), logs: join(instanceDir, 'logs'), ...(guard ? { open_external_guard: guard } : {}) })}\n`, { mode: 0o600 })
        try {
          // 短预算：负例只验证 fail-closed 本身，不等满 60 秒。
          await verifyAfterLaunch(await makeSession(instanceDir), instanceDir, ADMIN_URL, null as unknown as CdpSession, 600)
          expect.unreachable()
        } catch (error) {
          expect(error).toBeInstanceOf(LiveAdminError)
          expect((error as LiveAdminError).code).toBe('OPEN_EXTERNAL_GUARD_NOT_INSTALLED')
        }
      } finally {
        rmSync(instanceDir, { recursive: true, force: true })
      }
    }
  })
})

describe('stopIsolatedClient（收尾不要求构建产物存在）', () => {
  test('没有 main.cjs 的工作树也能收尾', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-emptyrepo-'))
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    process.env.POLO_LIVE_ADMIN_BASE = base
    try {
      const instanceDir = resolveInstanceDir(repoRoot, 908)
      mkdirSync(instanceDir, { recursive: true, mode: 0o700 })
      const session = {
        schema_version: 1,
        instance: 908,
        repo_root: repoRoot,
        head: 'deadbeef',
        main_bundle_sha256: 'x',
        admin_url: 'http://127.0.0.1:9/',
        admin_url_source: 'fake-admin',
        account_profile: 'fake',
        pid: 999999,
        debug_port: 0,
        cdp_ws_url: '',
        profile_dir: instanceDir,
        marker: join(instanceDir, 'run', 'launch-wrapper.cjs'),
        user_data_dir: join(instanceDir, 'user-data'),
        fake_admin_pid: null,
        handler_before: { supported: false, schemes: {} },
        other_instances_at_launch: [],
        started_at: new Date().toISOString(),
      }
      writeFileSync(join(instanceDir, 'session.json'), `${JSON.stringify(session)}\n`, { mode: 0o600 })
      const result = await stopIsolatedClient({ instance: 908, repoRoot, purge: true })
      expect(result.ok).toBe(true)
      expect(result.had_session).toBe(true)
      expect(result.purged).toBe(true)
      expect(result.no_residual_process).toBe(true)
      expect(result.protocol_handler_changed).toBe(false)
      expect(Array.isArray(result.other_instances_still_running)).toBe(true)
      expect(existsSync(instanceDir)).toBe(false)
    } finally {
      process.env.POLO_LIVE_ADMIN_BASE = savedBase
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })
})

describe('stopIsolatedClient（无会话文件也按标记收尾）', () => {
  test('没有会话文件但有带标记的进程时 stop 能收尾', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-nosession-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-emptyrepo-b-'))
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    process.env.POLO_LIVE_ADMIN_BASE = base
    try {
      const instanceDir = resolveInstanceDir(repoRoot, 909)
      mkdirSync(join(instanceDir, 'run'), { recursive: true, mode: 0o700 })
      const marker = join(instanceDir, 'run', 'launch-wrapper.cjs')
      // 命令行带本实例标记路径、形如客户端（含 electron 字样与启动器固定的调试端口参数）的
      // 活进程，没有会话文件——对应「启动在写会话前被打断」的现场。标记路径必须是最后一个参数。
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'electron-stand-in', '--remote-debugging-port=52345', marker], { stdio: 'ignore' })
      await sleep(300)
      const result = await stopIsolatedClient({ instance: 909, repoRoot, purge: true })
      expect(result.ok).toBe(true)
      expect(result.quit_via).not.toBe('not-running')
      expect(result.no_residual_process).toBe(true)
      expect(result.purged).toBe(true)
      expect(existsSync(instanceDir)).toBe(false)
      let stillAlive = false
      try { process.kill(child.pid ?? 0, 0); stillAlive = true } catch { /* 已退出 */ }
      expect(stillAlive).toBe(false)
    } finally {
      process.env.POLO_LIVE_ADMIN_BASE = savedBase
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('没有会话文件也没有带标记进程时报 not-running（不算失败，基线字段为 null）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-nosession-none-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-emptyrepo-c-'))
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    process.env.POLO_LIVE_ADMIN_BASE = base
    try {
      const result = await stopIsolatedClient({ instance: 910, repoRoot, purge: false })
      expect(result.ok).toBe(true)
      expect(result.had_session).toBe(false)
      expect(result.quit_via).toBe('not-running')
      expect(result.no_residual_process).toBe(true)
      expect(result.protocol_handler_changed).toBeNull()
      expect(result.other_instances_still_running).toBeNull()
      expect(result.purged).toBe(false)
    } finally {
      process.env.POLO_LIVE_ADMIN_BASE = savedBase
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('含标记但非客户端形态的常驻进程与其 --type=renderer 子进程 stop 后都存活，no_residual_process 如实为 true', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-nonclient-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-emptyrepo-d-'))
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    process.env.POLO_LIVE_ADMIN_BASE = base
    const pidFile = join(base, 'renderer-child.pid')
    try {
      const instanceDir = resolveInstanceDir(repoRoot, 911)
      mkdirSync(join(instanceDir, 'run'), { recursive: true, mode: 0o700 })
      const marker = join(instanceDir, 'run', 'launch-wrapper.cjs')
      // 常驻进程命令行含标记路径但不是客户端形态（反向复用 electron-stand-in 思路：不带任何
      // electron 字样），它带一个 --type=renderer 子进程——都不是收尾候选，stop 后必须都存活。
      const parent = spawn(process.execPath, ['-e',
        `const fs=require('node:fs');const {spawn:c}=require('node:child_process');const p=c('sh',['-c','sleep 30','--type=renderer'],{stdio:'ignore'});fs.writeFileSync(process.argv[1],String(p.pid));setTimeout(()=>{},30000)`,
        pidFile, marker], { stdio: 'ignore' })
      await sleep(300)
      const childPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
      const aliveOf = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
      expect(aliveOf(parent.pid ?? 0)).toBe(true)
      expect(aliveOf(childPid)).toBe(true)
      const result = await stopIsolatedClient({ instance: 911, repoRoot, purge: true })
      expect(result.ok).toBe(true)
      expect(result.had_session).toBe(false)
      expect(result.quit_via).toBe('not-running')
      expect(result.no_residual_process).toBe(true) // 客户端形态的残留如实为零
      expect(result.protocol_handler_changed).toBeNull()
      expect(result.other_instances_still_running).toBeNull()
      expect(existsSync(instanceDir)).toBe(false)
      expect(aliveOf(parent.pid ?? 0)).toBe(true)
      expect(aliveOf(childPid)).toBe(true)
    } finally {
      process.env.POLO_LIVE_ADMIN_BASE = savedBase
      try { process.kill(Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10), 'SIGKILL') } catch { /* 已退出 */ }
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('命令行带 MacOS/Electron 字样与标记路径但不带调试端口参数的进程 stop 后存活', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-decoy-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-emptyrepo-e-'))
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    process.env.POLO_LIVE_ADMIN_BASE = base
    let decoy: ReturnType<typeof spawn> | null = null
    try {
      const instanceDir = resolveInstanceDir(repoRoot, 912)
      mkdirSync(join(instanceDir, 'run'), { recursive: true, mode: 0o700 })
      const marker = join(instanceDir, 'run', 'launch-wrapper.cjs')
      // Electron 系编辑器形态：命令行含 MacOS/Electron 字样、以标记路径结尾，但没有启动器固定的
      // --remote-debugging-port= 参数——不是收尾候选，stop 后必须存活。
      decoy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', '/Applications/Polo Editor.app/Contents/MacOS/Electron', marker], { stdio: 'ignore' })
      await sleep(300)
      const aliveOf = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
      expect(aliveOf(decoy.pid ?? 0)).toBe(true)
      const result = await stopIsolatedClient({ instance: 912, repoRoot, purge: true })
      expect(result.ok).toBe(true)
      expect(result.had_session).toBe(false)
      expect(result.quit_via).toBe('not-running')
      expect(result.no_residual_process).toBe(true)
      expect(result.protocol_handler_changed).toBeNull()
      expect(result.other_instances_still_running).toBeNull()
      expect(aliveOf(decoy.pid ?? 0)).toBe(true)
    } finally {
      process.env.POLO_LIVE_ADMIN_BASE = savedBase
      if (decoy) { try { decoy.kill('SIGKILL') } catch { /* 已退出 */ } }
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })
})

describe('attachStderrTail（统一出口补 stderrTail）', () => {
  test('给缺 stderrTail 的失败补上脱敏日志末尾；读不到日志置空串', () => {
    const dir = mkdtempSync(join(tmpdir(), 'polo-live-admin-tail-'))
    const log = join(dir, 'client-stderr.log')
    writeFileSync(log, 'DevTools listening on ws://127.0.0.1:1/\nAuthorization: Bearer abc.def.ghi\n', { mode: 0o600 })
    try {
      const withTail = attachStderrTail(new LiveAdminError('ADMIN_URL_RESET', '地址被重置', 1, '看日志'), log) as LiveAdminError
      expect(withTail.code).toBe('ADMIN_URL_RESET')
      expect(withTail.message).toBe('地址被重置')
      expect(withTail.stderrTail).toContain('***')
      expect(withTail.stderrTail).not.toContain('abc.def.ghi')
      const missing = attachStderrTail(new LiveAdminError('HOME_NOT_APPLIED', 'x', 1), join(dir, 'no-such.log')) as LiveAdminError
      expect(missing.stderrTail).toBe('')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('已带 stderrTail 或客户端没起过（路径为空）的原样返回；原生错误包成 INTERNAL_ERROR 并附尾部', () => {
    const original = new LiveAdminError('CLIENT_EXITED_EARLY', 'x', 1, undefined, '已有尾部')
    expect(attachStderrTail(original, '/tmp/polo-live-admin-any.log')).toBe(original)
    const untouched = attachStderrTail(new LiveAdminError('USAGE_ERROR', '参数不对', 2), null) as LiveAdminError
    expect(untouched.stderrTail).toBeUndefined()
    const wrapped = attachStderrTail(new Error('boom'), null) as LiveAdminError
    expect(wrapped.code).toBe('INTERNAL_ERROR')
    expect(wrapped.message).toBe('boom')
    expect(wrapped.exitCode).toBe(1)
    expect(wrapped.stderrTail).toBe('')
  })

  test('日志读不到、日志为空、原生错误三种都带 stderrTail 键（读不到/为空置空串）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'polo-live-admin-tail2-'))
    try {
      const missing = attachStderrTail(new LiveAdminError('ADMIN_URL_RESET', 'x', 1), join(dir, 'no-such.log')) as LiveAdminError
      expect('stderrTail' in missing).toBe(true)
      expect(missing.stderrTail).toBe('')
      const emptyLog = join(dir, 'empty.log')
      writeFileSync(emptyLog, '', { mode: 0o600 })
      const blank = attachStderrTail(new LiveAdminError('HOME_NOT_APPLIED', 'x', 1), emptyLog) as LiveAdminError
      expect('stderrTail' in blank).toBe(true)
      expect(blank.stderrTail).toBe('')
      const log = join(dir, 'client-stderr.log')
      writeFileSync(log, 'Authorization: Bearer abc.def.ghi\n', { mode: 0o600 })
      const native = attachStderrTail(new Error('原生炸了'), log) as LiveAdminError
      expect(native.code).toBe('INTERNAL_ERROR')
      expect('stderrTail' in native).toBe(true)
      expect(native.stderrTail).toContain('***')
      expect(native.stderrTail).not.toContain('abc.def.ghi')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('attachStderrTail 串到 toFailureResult：失败输出恒带 stderrTail 键，空串保留', () => {
    const withEmpty = toFailureResult(new LiveAdminError('ADMIN_URL_RESET', 'x', 1, 'hint', ''))
    expect('stderrTail' in withEmpty).toBe(true)
    expect(withEmpty.stderrTail).toBe('')
    expect(withEmpty.hint).toBe('hint')
    const dir = mkdtempSync(join(tmpdir(), 'polo-live-admin-tail3-'))
    try {
      const log = join(dir, 'client-stderr.log')
      writeFileSync(log, 'DevTools listening on ws://127.0.0.1:1/\n', { mode: 0o600 })
      const failure = toFailureResult(attachStderrTail(new Error('boom'), log))
      expect(failure.code).toBe('INTERNAL_ERROR')
      expect('stderrTail' in failure).toBe(true)
      expect(failure.stderrTail).toContain('DevTools listening')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('commandLineOf', () => {
  test('能取到本进程命令行；不存在的进程返回空', () => {
    expect(commandLineOf(process.pid)).toContain('bun')
    expect(commandLineOf(999999)).toBe('')
  })
})

describe('launchIsolatedClient（程序化调用的用法校验）', () => {
  test('两个开关都不给直接拒绝（用法错误，退出码 2），不起客户端', async () => {
    try {
      await launchIsolatedClient({})
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      expect((error as LiveAdminError).code).toBe('USAGE_ERROR')
      expect((error as LiveAdminError).exitCode).toBe(2)
    }
  })
})

describe('launchIsolatedClient --seed-connectors（POO-546 审查 P3-1：夹具缺失要在清空实例目录之前失败）', () => {
  test('夹具根缺失 → SEED_CONNECTORS_MISSING（退出码 2），实例目录与标记文件原样保留', async () => {
    const savedIdentities = process.env[CONNECTOR_IDENTITIES_DIR_ENV]
    process.env[CONNECTOR_IDENTITIES_DIR_ENV] = '/nonexistent-poo546-f7-identities'
    const base = mkdtempSync(join(homedir(), 'polo-live-admin-seedorder-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-seedrepo-'))
    try {
      // 合成仓库根：走到播种预检只需要构建产物（resolveRepoRoot）与 Electron 可执行文件存在。
      mkdirSync(join(repoRoot, 'apps', 'electron', 'dist'), { recursive: true, mode: 0o700 })
      writeFileSync(join(repoRoot, 'apps', 'electron', 'dist', 'main.cjs'), 'console.log("main")\n', { mode: 0o644 })
      mkdirSync(join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS'), { recursive: true, mode: 0o700 })
      writeFileSync(join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron'), '#!/bin/sh\n', { mode: 0o755 })
      const instanceRoot = join(base, 'acceptance')
      const instanceDir = resolveInstanceDir(repoRoot, 913, instanceRoot)
      mkdirSync(instanceDir, { recursive: true, mode: 0o700 })
      // 标记文件：若实现在 rmSync 之后才发现夹具缺失，它会被整份抹掉。
      writeFileSync(join(instanceDir, 'marker-before-rmsync.txt'), 'keep-me', { mode: 0o600 })
      try {
        await launchIsolatedClient({ fakeAdmin: true, seedConnectors: true, instance: 913, instanceRoot, repoRoot })
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(LiveAdminError)
        expect((error as LiveAdminError).code).toBe('SEED_CONNECTORS_MISSING')
        expect((error as LiveAdminError).exitCode).toBe(2)
      }
      // 关键断言：失败发生在 rmSync 之前，实例目录与标记文件原样保留。
      expect(existsSync(instanceDir)).toBe(true)
      expect(readFileSync(join(instanceDir, 'marker-before-rmsync.txt'), 'utf8')).toBe('keep-me')
    } finally {
      if (savedIdentities === undefined) delete process.env[CONNECTOR_IDENTITIES_DIR_ENV]
      else process.env[CONNECTOR_IDENTITIES_DIR_ENV] = savedIdentities
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('夹具账号记录损坏 → SEED_CONNECTORS_INVALID（退出码 2）同样发生在清空实例目录之前（G4）', async () => {
    const base = mkdtempSync(join(homedir(), 'polo-live-admin-seedinvalid-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-seedrepo-b-'))
    const identitiesRoot = join(base, 'connector-identities')
    const savedIdentities = process.env[CONNECTOR_IDENTITIES_DIR_ENV]
    process.env[CONNECTOR_IDENTITIES_DIR_ENV] = identitiesRoot
    try {
      // 夹具存在、平台带 config/connectors，但账号记录不是合法 JSON——纯读解析要在清空前拦下。
      const connectorsDir = join(identitiesRoot, 'feishu', 'config', 'connectors')
      mkdirSync(join(connectorsDir, 'feishu-home', 'scope'), { recursive: true, mode: 0o700 })
      writeFileSync(join(connectorsDir, 'account-1.json'), '{ broken', { mode: 0o600 })
      mkdirSync(join(repoRoot, 'apps', 'electron', 'dist'), { recursive: true, mode: 0o700 })
      writeFileSync(join(repoRoot, 'apps', 'electron', 'dist', 'main.cjs'), 'console.log("main")\n', { mode: 0o644 })
      mkdirSync(join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS'), { recursive: true, mode: 0o700 })
      writeFileSync(join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron'), '#!/bin/sh\n', { mode: 0o755 })
      const instanceRoot = join(base, 'acceptance')
      const instanceDir = resolveInstanceDir(repoRoot, 914, instanceRoot)
      mkdirSync(instanceDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(instanceDir, 'marker-before-rmsync.txt'), 'keep-me', { mode: 0o600 })
      try {
        await launchIsolatedClient({ fakeAdmin: true, seedConnectors: true, instance: 914, instanceRoot, repoRoot })
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(LiveAdminError)
        expect((error as LiveAdminError).code).toBe('SEED_CONNECTORS_INVALID')
        expect((error as LiveAdminError).exitCode).toBe(2)
        expect((error as LiveAdminError).hint).toContain('重新采集夹具')
      }
      expect(existsSync(instanceDir)).toBe(true)
      expect(readFileSync(join(instanceDir, 'marker-before-rmsync.txt'), 'utf8')).toBe('keep-me')
    } finally {
      if (savedIdentities === undefined) delete process.env[CONNECTOR_IDENTITIES_DIR_ENV]
      else process.env[CONNECTOR_IDENTITIES_DIR_ENV] = savedIdentities
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })
})

describe('WRAPPER_SOURCE（open-external guard，POO-544）', () => {
  test('内嵌 shell.openExternal 拦截：录制进 open_external_log、返回已兑现 Promise、永不真开', () => {
    // 预检第 6 项（scripts/e2e-preflight.ts open-external-guard）静态识别的就是这些标记：
    // 钉真挂钩语句而非注释字面量（注释被改写后不应误报绿）。
    expect(WRAPPER_SOURCE).toContain('electron.shell.openExternal = function')
    expect(WRAPPER_SOURCE).toContain('config.open_external_log')
    expect(WRAPPER_SOURCE).toContain('return Promise.resolve();')
    expect(WRAPPER_SOURCE).toContain('open-external')
  })

  test('guard 显形：挂钩/IPC/preload 注册结果写进 wrapper-diag（open_external_guard 节）', () => {
    expect(WRAPPER_SOURCE).toContain('open_external_guard')
    expect(WRAPPER_SOURCE).toContain('main_hooked')
    expect(WRAPPER_SOURCE).toContain('ipc_channel')
    expect(WRAPPER_SOURCE).toContain('preload_registered_sessions')
    expect(WRAPPER_SOURCE).toContain('saveDiag();')
  })

  test('diag 晚写竞态防护（909 实证）：baseDiag 快照固化，saveDiag 不再实时 getPath', () => {
    // guard 注册（session-created / ready 都在产品主代码之后异步发生）每次 saveDiag 整份
    // 重写 diag；若 saveDiag 实时 getPath，产品追加的 instance-N 后缀 user_data 会被刷进
    // 快照，launch 核对误报 USERDATA_NOT_ISOLATED。saveDiag 必须只写 {...baseDiag} 快照。
    expect((WRAPPER_SOURCE.match(/const saveDiag = \(\) => \{/g) ?? []).length).toBe(1) // 早写与晚写合并成同一实现
    expect(WRAPPER_SOURCE).toContain('const baseDiag = { homedir: os.homedir()')
    expect(WRAPPER_SOURCE).toContain('{ ...baseDiag, open_external_guard: guardDiag }')
    const saveDiagBlock = /const saveDiag = \(\) => \{[\s\S]*?\n\};/.exec(WRAPPER_SOURCE)?.[0] ?? ''
    expect(saveDiagBlock).toContain('...baseDiag')
    expect(saveDiagBlock).not.toContain('getPath')
  })

  test('preload 侧接线：poo544 录制通道、guard-preload 按会话注册（主进程 patch 够不着 preload 世界）', () => {
    expect(WRAPPER_SOURCE).toContain('poo544:record-open-external')
    expect(WRAPPER_SOURCE).toContain("ipcMain.on('poo544:record-open-external'")
    expect(WRAPPER_SOURCE).toContain('registerPreloadScript')
    expect(WRAPPER_SOURCE).toContain("session-created")
    expect(WRAPPER_SOURCE).toContain("once('ready'")
    expect(WRAPPER_SOURCE).toContain('config.guard_preload_file')
  })

  test('launch.ts 主体有 wrapper config 的 open_external_log 接线（指向实例 run 目录）', () => {
    const source = readFileSync(join(import.meta.dir, 'launch.ts'), 'utf8')
    expect(source).toContain("open_external_log: join(runDir, 'open-external.jsonl')")
  })

  test('launch.ts 主体生成 guard-preload.cjs：config 接线 + 与 wrapper 同步写盘', () => {
    const source = readFileSync(join(import.meta.dir, 'launch.ts'), 'utf8')
    expect(source).toContain("guard_preload_file: join(runDir, 'guard-preload.cjs')")
    expect(source).toContain("writePrivate(join(runDir, 'guard-preload.cjs'), GUARD_PRELOAD_SOURCE)")
  })
})

describe('GUARD_PRELOAD_SOURCE（preload 世界拦截脚本，POO-544）', () => {
  test('patch preload 的 shell.openExternal：发 poo544 录制通道、返回已兑现 Promise、永不真开', () => {
    expect(GUARD_PRELOAD_SOURCE).toContain('ipcRenderer.send')
    expect(GUARD_PRELOAD_SOURCE).toContain('poo544:record-open-external')
    expect(GUARD_PRELOAD_SOURCE).toContain('return Promise.resolve();')
    expect(GUARD_PRELOAD_SOURCE).not.toContain('openExternal(') // 没有任何对真实 openExternal 的调用
  })

  test('preload 不许炸：全程 try/catch，shell 不存在时静默跳过', () => {
    expect(GUARD_PRELOAD_SOURCE.startsWith("'use strict';")).toBe(true)
    expect(GUARD_PRELOAD_SOURCE).toContain("typeof electron.shell.openExternal === 'function'")
    // 外层 catch 带注释（与内层 send 的裸 catch {} 区分）。注意 bun 转译会把 raw 模板里的
    // 中文注释改写成 \uXXXX 字面转义（只落在注释里，生成的 .cjs 功能不受影响），所以
    // 断言只钉 ASCII 结构标记，不钉中文原文。
    expect(GUARD_PRELOAD_SOURCE).toContain("} catch { /*")
  })

  test('两个内嵌脚本模板都能被 node:vm 编译（可加载性校验，防坏档静默注册）', () => {
    // wrapper 注册 preload 前跑的就是 vm.Script 编译校验——这里钉模板本身语法有效。
    expect(() => new Script(WRAPPER_SOURCE, { filename: 'launch-wrapper.cjs' })).not.toThrow()
    expect(() => new Script(GUARD_PRELOAD_SOURCE, { filename: 'guard-preload.cjs' })).not.toThrow()
  })
})

describe('readOpenExternalCount（open-external.jsonl 记录数）', () => {
  test('缺文件按 0（实例目录不存在也算）', () => {
    expect(readOpenExternalCount(join(tmpdir(), 'polo-live-admin-no-such-openext'))).toBe(0)
  })

  test('正常计数；空行与坏行不计', () => {
    const dir = mkdtempSync(join(tmpdir(), 'polo-live-admin-openext-'))
    try {
      mkdirSync(join(dir, 'run'), { recursive: true, mode: 0o700 })
      const log = join(dir, 'run', 'open-external.jsonl')
      writeFileSync(log, [
        JSON.stringify({ ts: '2026-12-25T00:00:00.000Z', url: 'https://staging.admin.z-h-ai.com/desktop-login?flow=a' }),
        '',
        '不是 JSON 的一行',
        JSON.stringify({ ts: '2026-12-25T00:00:01.000Z', url: 'https://staging.admin.z-h-ai.com/desktop-login?flow=b' }),
        '',
      ].join('\n'), { mode: 0o600 })
      expect(readOpenExternalCount(dir)).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ------------------------------------------------------------------ POO-588

/** 受控 Cookies 库（真实 Chrome 纪元 1601 微秒；名与值是诱饵串，只用来断言输出卫生）。 */
function makeCookiesFile(dir: string, atMs: number): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new Database(join(dir, 'Cookies'))
  try {
    db.exec('CREATE TABLE cookies (name TEXT NOT NULL, value TEXT NOT NULL, host_key TEXT NOT NULL, expires_utc INTEGER NOT NULL)')
    db.query('INSERT INTO cookies (name, value, host_key, expires_utc) VALUES (?, ?, ?, ?)')
      .run('DECOY-COOKIE-NAME-3f1', 'DECOY-COOKIE-VALUE-7d3', '.feishu.cn', (atMs + 11_644_473_600_000) * 1000)
  } finally {
    db.close()
  }
}

/** 造一份可收尾的合成会话现场（pid 999999 不存在，terminateLaunched 按 not-running 收）。 */
function makeSessionInstance(repoRoot: string, instance: number): string {
  const instanceDir = resolveInstanceDir(repoRoot, instance)
  mkdirSync(instanceDir, { recursive: true, mode: 0o700 })
  const session = {
    schema_version: 1,
    instance,
    repo_root: repoRoot,
    head: 'deadbeef',
    main_bundle_sha256: 'x',
    admin_url: 'http://127.0.0.1:9/',
    admin_url_source: 'fake-admin',
    account_profile: 'fake',
    pid: 999999,
    debug_port: 0,
    cdp_ws_url: '',
    profile_dir: instanceDir,
    marker: join(instanceDir, 'run', 'launch-wrapper.cjs'),
    user_data_dir: join(instanceDir, 'user-data'),
    fake_admin_pid: null,
    handler_before: { supported: false, schemes: {} },
    other_instances_at_launch: [],
    connector_identities_dir: null,
    started_at: new Date().toISOString(),
  }
  writeFileSync(join(instanceDir, 'session.json'), `${JSON.stringify(session)}\n`, { mode: 0o600 })
  return instanceDir
}

describe('seedAuthPartitionsForPlan（POO-588 步骤 4.6：分区播种，夹具缺失不阻塞）', () => {
  const planOf = (identitiesDir: string, platforms: string[]): SeedPlan => ({ identitiesDir, platforms, accountRecords: new Map() })

  test('夹具分区存在 → 整目录拷进实例分区（session 路径），记 seeded:true', () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-seedauth-'))
    try {
      const identitiesDir = join(base, 'identities')
      const fixturePartition = resolveFixtureAuthPartitionDir(identitiesDir, 'feishu')
      mkdirSync(fixturePartition, { recursive: true, mode: 0o700 })
      writeFileSync(join(fixturePartition, 'Cookies'), 'fixture-cookies', { mode: 0o600 })
      const instanceDir = join(base, 'instance-907')
      mkdirSync(instanceDir, { recursive: true, mode: 0o700 })

      const out = seedAuthPartitionsForPlan(instanceDir, planOf(identitiesDir, ['feishu', 'dingtalk']))

      // 只播支持平台（分区夹具只覆盖飞书）：dingtalk 不进结果也不播种。
      expect(out).toHaveLength(1)
      expect(out[0].platform).toBe('feishu')
      expect(out[0].seeded).toBe(true)
      expect(out[0].detail).toContain(fixturePartition)
      expect(readFileSync(join(resolveInstanceAuthPartitionDir(instanceDir), 'Cookies'), 'utf8')).toBe('fixture-cookies')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test('夹具分区缺失 → 记 seeded:false 与原因，不抛错也不建半截分区（D3）', () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-seedauth-miss-'))
    try {
      const instanceDir = join(base, 'instance-907')
      mkdirSync(instanceDir, { recursive: true, mode: 0o700 })
      const out = seedAuthPartitionsForPlan(instanceDir, planOf(join(base, 'identities'), ['feishu']))
      expect(out).toHaveLength(1)
      expect(out[0].seeded).toBe(false)
      expect(out[0].detail).toContain('授权窗登录态夹具不存在，先登录一次采集')
      expect(existsSync(resolveInstanceAuthPartitionDir(instanceDir))).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test('计划里没有支持平台 → 空结果（不读盘不报错）', () => {
    const out = seedAuthPartitionsForPlan('/no-such', planOf('/no-such-identities', ['dingtalk', 'wecom']))
    expect(out).toEqual([])
  })
})

describe('stopIsolatedClient 收尾回采（POO-588：rmSync 之前，与是否 --purge 无关）', () => {
  test('有会话分支：先回采分区进夹具再 purge 删除实例（夹具里有实例内容即证明顺序正确）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-auth-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-auth-repo-'))
    const identitiesDir = join(base, 'identities')
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    const savedIdentities = process.env[CONNECTOR_IDENTITIES_DIR_ENV]
    process.env.POLO_LIVE_ADMIN_BASE = base
    process.env[CONNECTOR_IDENTITIES_DIR_ENV] = identitiesDir
    try {
      const instanceDir = makeSessionInstance(repoRoot, 915)
      makeCookiesFile(resolveInstanceAuthPartitionDir(instanceDir), Date.now() + 3 * 24 * 3600_000)
      const result = await stopIsolatedClient({ instance: 915, repoRoot, purge: true })
      expect(result.ok).toBe(true)
      expect(result.had_session).toBe(true)
      expect(result.purged).toBe(true)
      // 实例目录已删，但夹具分区已拿到实例那份（回采发生在 rmSync 之前）。
      expect(existsSync(instanceDir)).toBe(false)
      const fixturePartition = resolveFixtureAuthPartitionDir(identitiesDir, 'feishu')
      expect(existsSync(join(fixturePartition, 'Cookies'))).toBe(true)
      expect(result.recaptured_auth_partition.status).toBe('recaptured')
      expect(result.recaptured_auth_partition.detail).toContain(fixturePartition)
      expect(result.recaptured_auth_partition.detail).not.toContain('DECOY-COOKIE')
      // 实例没有连接器身份：身份回采如实 skipped（也不真跑 lark-cli）。
      expect(result.recaptured_connectors.status).toBe('skipped')
      expect(result.recaptured_connectors.detail).toContain('实例里没有连接器身份')
    } finally {
      process.env.POLO_LIVE_ADMIN_BASE = savedBase
      if (savedIdentities === undefined) delete process.env[CONNECTOR_IDENTITIES_DIR_ENV]
      else process.env[CONNECTOR_IDENTITIES_DIR_ENV] = savedIdentities
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('有会话分支：实例分区过期 → 不覆盖夹具（kept-fixture 带原因），purge 照常', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-auth-exp-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-auth-exp-repo-'))
    const identitiesDir = join(base, 'identities')
    const fixturePartition = resolveFixtureAuthPartitionDir(identitiesDir, 'feishu')
    mkdirSync(fixturePartition, { recursive: true, mode: 0o700 })
    writeFileSync(join(fixturePartition, 'Cookies'), 'fixture-original', { mode: 0o600 })
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    const savedIdentities = process.env[CONNECTOR_IDENTITIES_DIR_ENV]
    process.env.POLO_LIVE_ADMIN_BASE = base
    process.env[CONNECTOR_IDENTITIES_DIR_ENV] = identitiesDir
    try {
      const instanceDir = makeSessionInstance(repoRoot, 916)
      makeCookiesFile(resolveInstanceAuthPartitionDir(instanceDir), Date.now() - 3600_000)
      const result = await stopIsolatedClient({ instance: 916, repoRoot, purge: true })
      expect(result.recaptured_auth_partition.status).toBe('kept-fixture')
      expect(result.recaptured_auth_partition.detail).toContain('验活不过')
      expect(result.recaptured_auth_partition.detail).toContain('已过期')
      expect(readFileSync(join(fixturePartition, 'Cookies'), 'utf8')).toBe('fixture-original')
      expect(existsSync(instanceDir)).toBe(false)
    } finally {
      process.env.POLO_LIVE_ADMIN_BASE = savedBase
      if (savedIdentities === undefined) delete process.env[CONNECTOR_IDENTITIES_DIR_ENV]
      else process.env[CONNECTOR_IDENTITIES_DIR_ENV] = savedIdentities
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('会话文件记录的夹具根优先于 stop 时刻的环境变量（播种根写进 session.json，回采不重解析）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-auth-root-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-auth-root-repo-'))
    // launch 播种用的根记在会话文件里；stop 时刻的环境变量指到另一个根。
    const seededRoot = join(base, 'identities-at-launch')
    const envRoot = join(base, 'identities-at-stop')
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    const savedIdentities = process.env[CONNECTOR_IDENTITIES_DIR_ENV]
    process.env.POLO_LIVE_ADMIN_BASE = base
    process.env[CONNECTOR_IDENTITIES_DIR_ENV] = envRoot
    try {
      const instanceDir = makeSessionInstance(repoRoot, 919)
      const sessionFile = join(instanceDir, 'session.json')
      const session = JSON.parse(readFileSync(sessionFile, 'utf8')) as Record<string, unknown>
      session.connector_identities_dir = seededRoot
      writeFileSync(sessionFile, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 })
      makeCookiesFile(resolveInstanceAuthPartitionDir(instanceDir), Date.now() + 3 * 24 * 3600_000)

      const result = await stopIsolatedClient({ instance: 919, repoRoot, purge: true })

      expect(result.recaptured_auth_partition.status).toBe('recaptured')
      // 回采落在会话记录的根（launch 播种那份），环境变量指到的根分毫未动。
      expect(existsSync(join(resolveFixtureAuthPartitionDir(seededRoot, 'feishu'), 'Cookies'))).toBe(true)
      expect(existsSync(envRoot)).toBe(false)
      expect(existsSync(instanceDir)).toBe(false)
    } finally {
      process.env.POLO_LIVE_ADMIN_BASE = savedBase
      if (savedIdentities === undefined) delete process.env[CONNECTOR_IDENTITIES_DIR_ENV]
      else process.env[CONNECTOR_IDENTITIES_DIR_ENV] = savedIdentities
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('无会话分支（not-running）同样先回采再 purge；purge=false 时实例目录保留', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-auth-nosess-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-auth-nosess-repo-'))
    const identitiesDir = join(base, 'identities')
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    const savedIdentities = process.env[CONNECTOR_IDENTITIES_DIR_ENV]
    process.env.POLO_LIVE_ADMIN_BASE = base
    process.env[CONNECTOR_IDENTITIES_DIR_ENV] = identitiesDir
    try {
      const instanceDir = resolveInstanceDir(repoRoot, 917)
      mkdirSync(instanceDir, { recursive: true, mode: 0o700 })
      makeCookiesFile(resolveInstanceAuthPartitionDir(instanceDir), Date.now() + 3 * 24 * 3600_000)

      const kept = await stopIsolatedClient({ instance: 917, repoRoot, purge: false })
      expect(kept.had_session).toBe(false)
      expect(kept.quit_via).toBe('not-running')
      expect(kept.recaptured_auth_partition.status).toBe('recaptured')
      expect(existsSync(join(resolveFixtureAuthPartitionDir(identitiesDir, 'feishu'), 'Cookies'))).toBe(true)
      expect(existsSync(instanceDir)).toBe(true) // 不 purge 就不删

      const purged = await stopIsolatedClient({ instance: 917, repoRoot, purge: true })
      expect(purged.recaptured_auth_partition.status).toBe('recaptured')
      expect(existsSync(instanceDir)).toBe(false)
    } finally {
      process.env.POLO_LIVE_ADMIN_BASE = savedBase
      if (savedIdentities === undefined) delete process.env[CONNECTOR_IDENTITIES_DIR_ENV]
      else process.env[CONNECTOR_IDENTITIES_DIR_ENV] = savedIdentities
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('ACR-04 基线：实例目录不在、无身份无分区时 stop 照常成功，两项回采如实 skipped', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-auth-base-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-stop-auth-base-repo-'))
    const identitiesDir = join(base, 'identities')
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    const savedIdentities = process.env[CONNECTOR_IDENTITIES_DIR_ENV]
    process.env.POLO_LIVE_ADMIN_BASE = base
    process.env[CONNECTOR_IDENTITIES_DIR_ENV] = identitiesDir
    try {
      const result = await stopIsolatedClient({ instance: 918, repoRoot, purge: true })
      expect(result.ok).toBe(true)
      expect(result.had_session).toBe(false)
      expect(result.quit_via).toBe('not-running')
      expect(result.no_residual_process).toBe(true)
      expect(result.protocol_handler_changed).toBeNull()
      expect(result.other_instances_still_running).toBeNull()
      expect(result.open_external_count).toBe(0)
      expect(result.recaptured_connectors).toEqual({ status: 'skipped', detail: '实例里没有连接器身份，未回采' })
      expect(result.recaptured_auth_partition).toEqual({ status: 'skipped', detail: '实例里没有授权窗登录态分区，未回采' })
      // 夹具根不该被凭空建出来（skipped 不写盘）。
      expect(existsSync(identitiesDir)).toBe(false)
    } finally {
      process.env.POLO_LIVE_ADMIN_BASE = savedBase
      if (savedIdentities === undefined) delete process.env[CONNECTOR_IDENTITIES_DIR_ENV]
      else process.env[CONNECTOR_IDENTITIES_DIR_ENV] = savedIdentities
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('接线钉源：两个 stop 分支都在 rmSync 之前回采，且回采不拦收尾（兜底压 kept-fixture）', () => {
    const source = readFileSync(join(import.meta.dir, 'launch.ts'), 'utf8')
    // 每个分支：readOpenExternalCount → recaptureForStop → rmSync 的顺序。
    const blocks = source.match(/const openExternalCount = readOpenExternalCount\(instanceDir\)[\s\S]*?rmSync\(instanceDir/g) ?? []
    expect(blocks).toHaveLength(2)
    for (const block of blocks) {
      expect(block.indexOf('recaptureForStop')).toBeGreaterThan(-1)
      expect(block.indexOf('recaptureForStop')).toBeLessThan(block.indexOf('rmSync(instanceDir'))
    }
    // 兜底：回采内部的意外错误只记类名，收尾与 purge 不被拦。
    expect(source).toContain('回采未完成（内部错误：')
    // 夹具根以 launch 播种时记进会话文件的为准：launch 写、stop 读（回采侧不按
    // stop 时刻的环境变量重解析，错根回采会顶掉用户真实夹具）。
    expect(source).toContain('connector_identities_dir: connectorIdentitiesDir,')
    expect(source).toContain('recaptureForStop(instanceDir, session.connector_identities_dir)')
    expect(source).toContain('resolveFixtureAuthPartitionDir(identitiesDir, platform)')
  })
})

// ------------------------------------------------------------------ POO-596（实例台账＋发现式收尾＋如实报告）

/** 行源变换接缝（R2）的测试用法：把发现面限定在测试临时根，不扫全机、不发错信号。 */
function rowsIn(root: string): (rows: { pid: number; command: string }[]) => { pid: number; command: string }[] {
  return (rows) => rows.filter((r) => r.command.includes(root))
}

function aliveOf(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

/** 找一个当前不存在的 pid（僵死模拟与 not-found 回执用）。 */
function vacantPid(): number {
  for (let pid = 5000; pid < 99999; pid += 1) {
    if (!aliveOf(pid)) return pid
  }
  return 99998
}

/** Electron 形态的 argv[0]（R12 首选：spawn argv0 覆盖；软链方案是回退）。 */
function electronArgv0(repoRoot: string): string {
  return join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
}

interface StandIn { pid: number; marker: string; kill: () => void }

/**
 * 起一个 30 秒后自然退出的 stand-in。markerSuffix 恒为最后一个参数（wrapper 兜底判据
 * 要求以标记路径结尾）；argv0 覆盖成 Electron 形态路径时 ps 原样显示该形态（R12）。
 */
function spawnStandIn(input: {
  instanceDir?: string
  markerSuffix?: string
  extraArgs?: string[]
  argv0?: string
  electronWordArg?: boolean
}): StandIn {
  const marker = input.markerSuffix ?? join(input.instanceDir ?? '/tmp/polo-live-admin-standin', 'run', 'launch-wrapper.cjs')
  const args = ['-e', 'setTimeout(() => {}, 30000)']
  if (input.electronWordArg !== false) args.push('electron-stand-in')
  args.push(...(input.extraArgs ?? []))
  args.push(marker)
  const options: Parameters<typeof spawn>[2] = { stdio: 'ignore' }
  if (input.argv0 !== undefined) options.argv0 = input.argv0
  const child = spawn(process.execPath, args, options)
  return { pid: child.pid ?? 0, marker, kill: () => { try { child.kill('SIGKILL') } catch { /* 已退出 */ } } }
}

/** 给实例目录写台账（测试便捷入口，走生产同一对 build/write）。 */
function writeLedger(input: {
  instanceDir: string
  instance: number
  pid: number
  repoRoot: string
  startedBy: InstanceLedger['started_by']
  debugPort?: number
}): void {
  writeInstanceLedger(buildInstanceLedger({
    startedBy: input.startedBy,
    instanceDir: input.instanceDir,
    marker: join(input.instanceDir, 'run', 'launch-wrapper.cjs'),
    pid: input.pid,
    debugPort: input.debugPort ?? 0,
    repoRoot: input.repoRoot,
    instance: input.instance,
  }))
}

/** 会话文件夹具（handler_before 用非 macOS 快照，绕开协议处理器比较）。 */
function writeSessionFixture(input: { instanceDir: string; instance: number; repoRoot: string; pid: number }): void {
  const session = {
    schema_version: 1,
    instance: input.instance,
    repo_root: input.repoRoot,
    head: 'deadbeef',
    main_bundle_sha256: 'x',
    admin_url: 'http://127.0.0.1:9/',
    admin_url_source: 'fake-admin',
    account_profile: 'fake',
    pid: input.pid,
    debug_port: 0,
    cdp_ws_url: '',
    profile_dir: input.instanceDir,
    marker: join(input.instanceDir, 'run', 'launch-wrapper.cjs'),
    user_data_dir: join(input.instanceDir, 'user-data'),
    fake_admin_pid: null,
    handler_before: { supported: false, schemes: {} },
    other_instances_at_launch: [] as number[],
    started_at: new Date().toISOString(),
  }
  writeFileSync(join(input.instanceDir, 'session.json'), `${JSON.stringify(session)}\n`, { mode: 0o600 })
}

describe('实例台账（POO-596 D1）', () => {
  const ledgerInput = (instanceDir: string, repoRoot: string) => ({
    startedBy: 'launch.ts' as const,
    instanceDir,
    marker: join(instanceDir, 'run', 'launch-wrapper.cjs'),
    pid: 4242,
    debugPort: 0,
    repoRoot,
    instance: 907,
  })

  test('T-LEDGER-1：合法输入字段齐全；marker 不等于本实例包装入口路径时拒绝（LEDGER_INVALID）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'polo-live-admin-ledger-'))
    try {
      const ledger = buildInstanceLedger(ledgerInput(dir, '/tmp/some-repo'))
      expect(ledger.schema_version).toBe(1)
      expect(ledger.started_by).toBe('launch.ts')
      expect(ledger.instance_dir).toBe(dir)
      expect(ledger.marker).toBe(join(dir, 'run', 'launch-wrapper.cjs'))
      expect(ledger.pid).toBe(4242)
      expect(ledger.debug_port).toBe(0)
      expect(ledger.repo_root).toBe('/tmp/some-repo')
      expect(ledger.instance).toBe(907)
      expect(Number.isNaN(new Date(ledger.started_at).getTime())).toBe(false)
      for (const marker of ['/tmp/elsewhere/run/launch-wrapper.cjs', 'instance-908/run/launch-wrapper.cjs', '']) {
        try {
          buildInstanceLedger({ ...ledgerInput(dir, '/tmp/some-repo'), marker })
          expect.unreachable()
        } catch (error) {
          expect(error).toBeInstanceOf(LiveAdminError)
          expect((error as LiveAdminError).code).toBe('LEDGER_INVALID')
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('T-LEDGER-2：写读往返（0600）；缺文件/坏 JSON/marker 不符 = missing/invalid；pid 不符 pid_matches:false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'polo-live-admin-ledger-io-'))
    try {
      mkdirSync(join(dir, 'run'), { recursive: true, mode: 0o700 })
      expect(readInstanceLedger(dir)).toEqual({ found: false, reason: 'missing' })
      const standIn = spawnStandIn({ instanceDir: dir })
      try {
        await sleep(300)
        writeLedger({ instanceDir: dir, instance: 907, pid: standIn.pid, repoRoot: dir, startedBy: 'launch.ts' })
        expect(statSync(join(dir, 'run', 'instance.json')).mode & 0o777).toBe(0o600)
        const read = readInstanceLedger(dir)
        expect(read.found).toBe(true)
        if (read.found) {
          expect(read.ledger.pid).toBe(standIn.pid)
          expect(read.ledger.started_by).toBe('launch.ts')
          expect(read.pid_matches).toBe(true)
        }
        writeLedger({ instanceDir: dir, instance: 907, pid: vacantPid(), repoRoot: dir, startedBy: 'launch.ts' })
        const stale = readInstanceLedger(dir)
        expect(stale.found).toBe(true)
        expect(stale.found ? stale.pid_matches : null).toBe(false)
      } finally {
        standIn.kill()
      }
      writeFileSync(join(dir, 'run', 'instance.json'), '{ broken', { mode: 0o600 })
      expect(readInstanceLedger(dir)).toEqual({ found: false, reason: 'invalid' })
      writeFileSync(join(dir, 'run', 'instance.json'), JSON.stringify({ schema_version: 1, started_by: 'launch.ts', instance_dir: dir, marker: '/tmp/other/run/launch-wrapper.cjs', pid: 1, debug_port: 0, repo_root: dir, instance: 1, started_at: 'x' }), { mode: 0o600 })
      expect(readInstanceLedger(dir)).toEqual({ found: false, reason: 'invalid' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('T-LEDGER-3：源码静态断言——launch.ts 与三个 journey lib 在各自 spawn 之后调用 writeInstanceLedger', () => {
    const launchSource = readFileSync(join(import.meta.dir, 'launch.ts'), 'utf8')
    expect((launchSource.match(/writeInstanceLedger\(buildInstanceLedger\(/g) ?? []).length).toBeGreaterThanOrEqual(2)
    for (const lib of ['apps-refactor-lib.ts', 'apps-refactor-tabs-lib.ts', 'apps-refactor-upgrade-lib.ts']) {
      const source = readFileSync(join(import.meta.dir, 'journeys', lib), 'utf8')
      expect((source.match(/writeInstanceLedger\(buildInstanceLedger\(/g) ?? []).length).toBeGreaterThanOrEqual(1)
    }
  })
})

describe('classifyClientRow（POO-596 ST-02：逐类真实命令行推演）', () => {
  test('T-CLASSIFY-1：决定 5 表样本逐条归类；ZCode/VS Code/Chrome for Testing 在候选之外', () => {
    expect(classifyClientRow('/Users/wow/proj/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --remote-debugging-port=0 /Users/wow/polo-acceptance-907/instance-907/run/launch-wrapper.cjs')).toBe('launch-wrapper')
    expect(classifyClientRow('/Users/wow/project/z-h-ai/polo-dir/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron apps/electron --remote-debugging-port=9222')).toBe('dev')
    expect(classifyClientRow('node /Users/wow/project/z-h-ai/polo-dir/node_modules/electron/cli.js apps/electron')).toBe('dev')
    expect(classifyClientRow('/Users/wow/project/z-h-ai/polo-dir/node_modules/.bin/electron apps/electron')).toBe('dev')
    expect(classifyClientRow('/Applications/Polo AI.app/Contents/MacOS/Polo AI')).toBe('packaged')
    expect(classifyClientRow('/Applications/Polo AI.app/Contents/MacOS/Polo AI --remote-debugging-port=9227')).toBe('packaged')
    expect(classifyClientRow('./Polo AI.app/Contents/MacOS/Polo AI --remote-debugging-port=9227')).toBe('packaged')
    expect(classifyClientRow('/Users/wow/project/z-h-ai/polo-dir/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /tmp/poo196-experience/build/main.cjs')).toBe('script-shell')
    expect(classifyClientRow('/Users/someone/other/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron .')).toBe('unknown')
    expect(classifyClientRow('/Users/someone/other/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /tmp/examples')).toBe('unknown')
    // 候选之外（argv[0] 不以任何候选形态开头；带调试端口也不变）
    expect(classifyClientRow('/Applications/ZCode.app/Contents/MacOS/ZCode --remote-debugging-port=9333')).toBeNull()
    expect(classifyClientRow('/Applications/Visual Studio Code.app/Contents/MacOS/Electron --vscode-window-id=2')).toBeNull()
    expect(classifyClientRow('/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --remote-debugging-port=9223')).toBeNull()
    expect(classifyClientRow('/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing Helper (Renderer).app/Contents/MacOS/Google Chrome for Testing Helper (Renderer) --type=renderer')).toBeNull()
    expect(classifyClientRow('/Users/wow/.zcode/service/node_modules/electron-sock/bin/electron-sock --pipewire')).toBeNull()
    // 正式 Polo 的 Helper：--type= 排除
    expect(classifyClientRow('/Applications/Polo AI.app/Contents/Frameworks/Polo AI Helper (Renderer).app/Contents/MacOS/Polo AI Helper (Renderer) --type=renderer --session-handle=1')).toBeNull()
  })

  test('T-CLASSIFY-2：正式 Polo（±调试端口、相对 argv[0]）归 packaged；packaged/dev 处置恒 report', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-classify-repo-'))
    try {
      const rows = [
        { pid: vacantPid(), command: './Polo AI.app/Contents/MacOS/Polo AI --remote-debugging-port=9227' },
        { pid: vacantPid(), command: '/Applications/Polo AI.app/Contents/MacOS/Polo AI' },
      ]
      const discovered = discoverInstances(repoRoot, rows)
      expect(discovered.map((d) => d.category)).toEqual(['packaged', 'packaged'])
      expect(discovered.every((d) => d.action === 'report')).toBe(true)
      expect(discovered.every((d) => d.attribution === 'n/a' && d.hint === 'protected-category')).toBe(true)
      // dev 同样恒 report
      const devOnly = discoverInstances(repoRoot, [{ pid: vacantPid(), command: `${electronArgv0(repoRoot)} apps/electron` }])
      expect(devOnly.map((d) => d.category)).toEqual(['dev'])
      expect(devOnly.every((d) => d.action === 'report' && d.hint === 'protected-category')).toBe(true)
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('instanceDirOfMarker：wrapper 行取最后一个词元里的实例目录；非 wrapper 尾段返回 null', () => {
    expect(instanceDirOfMarker('/tmp/base/instance-910/run/launch-wrapper.cjs')).toBe('/tmp/base/instance-910')
    expect(instanceDirOfMarker('/tmp/base/instance-910/run/other.cjs')).toBeNull()
    // 前面带着 argv[0] 与参数的完整命令行：只取最后一个词元的目录段，不把整段当目录。
    expect(instanceDirOfMarker('/Applications/X.app/Contents/MacOS/Electron --remote-debugging-port=0 /tmp/base/instance-910/run/launch-wrapper.cjs')).toBe('/tmp/base/instance-910')
    expect(instanceDirOfMarker('run/launch-wrapper.cjs')).toBeNull()
  })
})

describe('stopIsolatedClient --all（发现式收尾，POO-596）', () => {
  test('T-ALL-1：两个有台账的本工作树实例都被收，stopped=2、无残留、clean、退出码 0（ST-01）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-all-1-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-all-repo-1-'))
    const dirA = join(base, 'instance-920')
    const dirB = join(base, 'instance-921')
    mkdirSync(join(dirA, 'run'), { recursive: true, mode: 0o700 })
    mkdirSync(join(dirB, 'run'), { recursive: true, mode: 0o700 })
    const a = spawnStandIn({ instanceDir: dirA, argv0: electronArgv0(repoRoot), extraArgs: ['--remote-debugging-port=52321'] })
    const b = spawnStandIn({ instanceDir: dirB, argv0: electronArgv0(repoRoot), extraArgs: ['--remote-debugging-port=52322'] })
    try {
      await sleep(300)
      writeLedger({ instanceDir: dirA, instance: 920, pid: a.pid, repoRoot, startedBy: 'launch.ts' })
      writeLedger({ instanceDir: dirB, instance: 921, pid: b.pid, repoRoot, startedBy: 'apps-refactor.restart-preserve', debugPort: 52322 })
      const result = await stopIsolatedClient({ all: true, purge: false, repoRoot, discoverRowsOverride: rowsIn(base) })
      expect(result.scope).toBe('all')
      expect(result.dry_run).toBe(false)
      expect(result.stopped?.length).toBe(2)
      expect(result.stopped?.every((s) => s.quit_via !== undefined && s.quit_via !== 'not-running')).toBe(true)
      expect(result.stopped?.every((s) => s.category === 'launch-wrapper' && s.attribution === 'this-worktree')).toBe(true)
      expect(result.stopped?.every((s) => s.ledger.found && s.ledger.started_by !== undefined && s.ledger.pid_matches === true)).toBe(true)
      expect(result.residual_processes).toEqual([])
      expect(result.no_residual_process).toBe(true)
      expect(result.clean).toBe(true)
      expect(result.reported.length).toBe(0)
      expect(stopExitCode(result)).toBe(0)
      await sleep(200)
      expect(aliveOf(a.pid)).toBe(false)
      expect(aliveOf(b.pid)).toBe(false)
    } finally {
      a.kill()
      b.kill()
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('T-ALL-2：无台账、Electron 二进制在测试 repoRoot 下 → 二进制推断归属本工作树并被收（ST-01/ST-05）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-all-2-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-all-repo-2-'))
    const dir = join(base, 'instance-922')
    mkdirSync(join(dir, 'run'), { recursive: true, mode: 0o700 })
    const standIn = spawnStandIn({ instanceDir: dir, argv0: electronArgv0(repoRoot), extraArgs: ['--remote-debugging-port=52323'] })
    try {
      await sleep(300)
      const result = await stopIsolatedClient({ all: true, purge: false, repoRoot, discoverRowsOverride: rowsIn(base) })
      expect(result.stopped?.length).toBe(1)
      expect(result.stopped?.[0]?.ledger).toEqual({ found: false, reason: 'missing' })
      expect(result.stopped?.[0]?.attribution).toBe('this-worktree')
      expect(result.no_residual_process).toBe(true)
      expect(aliveOf(standIn.pid)).toBe(false)
    } finally {
      standIn.kill()
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('T-ALL-3：台账 repo_root 指向另一棵树 → 默认只报且存活；--include-other-worktrees 后被收（ST-02）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-all-3-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-all-repo-3-'))
    const otherTree = mkdtempSync(join(tmpdir(), 'polo-live-admin-all-other-3-'))
    const dir = join(base, 'instance-923')
    mkdirSync(join(dir, 'run'), { recursive: true, mode: 0o700 })
    const standIn = spawnStandIn({ instanceDir: dir, argv0: electronArgv0(repoRoot), extraArgs: ['--remote-debugging-port=52324'] })
    try {
      await sleep(300)
      // 台账优先于二进制推断：argv[0] 在当前树，台账记的是别的树 → other-worktree。
      writeLedger({ instanceDir: dir, instance: 923, pid: standIn.pid, repoRoot: otherTree, startedBy: 'launch.ts' })
      const reportOnly = await stopIsolatedClient({ all: true, purge: false, repoRoot, discoverRowsOverride: rowsIn(base) })
      expect(aliveOf(standIn.pid)).toBe(true)
      expect(reportOnly.stopped).toEqual([])
      const entry = reportOnly.reported.find((d) => d.pid === standIn.pid)
      expect(entry).toBeDefined()
      expect(entry?.attribution).toBe('other-worktree')
      expect(entry?.ledger.found).toBe(true)
      expect(entry?.ledger.repo_root).toBe(otherTree)
      expect(stopExitCode(reportOnly)).toBe(0)
      const withFlag = await stopIsolatedClient({ all: true, purge: false, includeOtherWorktrees: true, repoRoot, discoverRowsOverride: rowsIn(base) })
      expect(withFlag.stopped?.length).toBe(1)
      expect(withFlag.stopped?.[0]?.attribution).toBe('other-worktree')
      expect(withFlag.no_residual_process).toBe(true)
      expect(stopExitCode(withFlag)).toBe(0)
      expect(aliveOf(standIn.pid)).toBe(false)
    } finally {
      standIn.kill()
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
      rmSync(otherTree, { recursive: true, force: true })
    }
  })

  test('T-ALL-4：--dry-run 清单完整、action 全是 stop-planned、进程全部存活', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-all-4-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-all-repo-4-'))
    const dir = join(base, 'instance-924')
    mkdirSync(join(dir, 'run'), { recursive: true, mode: 0o700 })
    const standIn = spawnStandIn({ instanceDir: dir, argv0: electronArgv0(repoRoot), extraArgs: ['--remote-debugging-port=52325'] })
    try {
      await sleep(300)
      const result = await stopIsolatedClient({ all: true, purge: false, dryRun: true, repoRoot, discoverRowsOverride: rowsIn(base) })
      expect(result.dry_run).toBe(true)
      expect(result.stopped).toBeUndefined()
      const planned = result.reported.find((d) => d.pid === standIn.pid)
      expect(planned).toBeDefined()
      expect(planned?.action).toBe('stop-planned')
      expect(planned?.category).toBe('launch-wrapper')
      expect(result.residual_processes).toEqual([])
      expect(stopExitCode(result)).toBe(0)
      expect(aliveOf(standIn.pid)).toBe(true)
    } finally {
      standIn.kill()
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('T-ALL-5：--kill-pid 白名单（script-shell 收、dev/packaged 拒、未知 pid not-found；R8 dry-run 也拒）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-all-5-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-all-repo-5-'))
    const fixtureDir = join(base, 'fixture')
    mkdirSync(join(base, 'apps'), { recursive: true, mode: 0o700 })
    mkdirSync(fixtureDir, { recursive: true, mode: 0o700 })
    const scriptShellScript = join(fixtureDir, 'keepalive.cjs')
    writeFileSync(scriptShellScript, '#!/bin/sh\nsleep 30\n', { mode: 0o755 })
    const devScript = join(base, 'apps', 'electron')
    writeFileSync(devScript, '#!/bin/sh\nsleep 30\n', { mode: 0o755 })
    const scriptShellPid = spawn('/bin/sh', [scriptShellScript], { stdio: 'ignore', argv0: electronArgv0(repoRoot) }).pid ?? 0
    const devPid = spawn('/bin/sh', [devScript], { stdio: 'ignore', argv0: electronArgv0(repoRoot) }).pid ?? 0
    const packagedPid = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', '--remote-debugging-port=9227', join(base, 'packaged-standin')], { stdio: 'ignore', argv0: './Polo AI.app/Contents/MacOS/Polo AI' }).pid ?? 0
    const missing = vacantPid()
    try {
      await sleep(300)
      expect(aliveOf(scriptShellPid)).toBe(true)
      expect(aliveOf(devPid)).toBe(true)
      expect(aliveOf(packagedPid)).toBe(true)
      const result = await stopIsolatedClient({
        all: true,
        purge: false,
        killPids: [scriptShellPid, devPid, packagedPid, missing],
        repoRoot,
        discoverRowsOverride: rowsIn(base),
      })
      const receipts = result.kill_pids ?? []
      expect(receipts.map((r) => r.pid)).toEqual([scriptShellPid, devPid, packagedPid, missing])
      expect(receipts[0]?.action).toBe('stopped')
      expect(receipts[0]?.category).toBe('script-shell')
      expect(receipts[1]?.action).toBe('refused')
      expect(receipts[1]?.reason).toBe('protected-category')
      expect(receipts[2]?.action).toBe('refused')
      expect(receipts[2]?.reason).toBe('protected-category')
      expect(receipts[3]?.action).toBe('not-found')
      expect(result.residual_processes).toEqual([])
      expect(result.clean).toBe(true)
      expect(stopExitCode(result)).toBe(0)
      await sleep(200)
      expect(aliveOf(scriptShellPid)).toBe(false)
      expect(aliveOf(devPid)).toBe(true)
      expect(aliveOf(packagedPid)).toBe(true)
      // R8：dry-run 下 dev/packaged 照样 refused，且不发信号。
      const dryRunReceipts = await stopIsolatedClient({
        all: true,
        purge: false,
        dryRun: true,
        killPids: [devPid, packagedPid],
        repoRoot,
        discoverRowsOverride: rowsIn(base),
      })
      expect((dryRunReceipts.kill_pids ?? []).map((r) => r.action)).toEqual(['refused', 'refused'])
      expect(aliveOf(devPid)).toBe(true)
      expect(aliveOf(packagedPid)).toBe(true)
    } finally {
      try { process.kill(scriptShellPid, 'SIGKILL') } catch { /* 已退出 */ }
      try { process.kill(devPid, 'SIGKILL') } catch { /* 已退出 */ }
      try { process.kill(packagedPid, 'SIGKILL') } catch { /* 已退出 */ }
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('T-ALL-6：--all 互斥与旗标约束（USAGE_ERROR 退出码 2）；R7 环境变量不拦 --all', () => {
    for (const argv of [
      ['stop', '--all', '--purge'],
      ['stop', '--all', '--instance', '907'],
      ['stop', '--all', '--instance-root', '/Users/example/polo-acceptance-907'],
      ['stop', '--dry-run'],
      ['stop', '--include-other-worktrees'],
      ['stop', '--kill-pid', '1,2'],
    ]) {
      try {
        parseCliArgs(argv)
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(LiveAdminError)
        expect((error as LiveAdminError).code).toBe('USAGE_ERROR')
        expect((error as LiveAdminError).exitCode).toBe(2)
      }
    }
    const savedInstance = process.env.POLO_LIVE_ADMIN_INSTANCE
    process.env.POLO_LIVE_ADMIN_INSTANCE = '907'
    try {
      const parsed = parseCliArgs(['stop', '--all'])
      expect(parsed.command).toBe('stop')
      expect((parsed.options as { all?: boolean }).all).toBe(true)
      expect((parsed.options as { instance?: number }).instance).toBeUndefined()
      expect((parsed.options as { purge?: boolean }).purge).toBe(false)
      expect((parsed.options as { dryRun?: boolean }).dryRun).toBe(false)
      const withKills = parseCliArgs(['stop', '--all', '--kill-pid', '12,34'])
      expect((withKills.options as { killPids?: number[] }).killPids).toEqual([12, 34])
    } finally {
      if (savedInstance === undefined) delete process.env.POLO_LIVE_ADMIN_INSTANCE
      else process.env.POLO_LIVE_ADMIN_INSTANCE = savedInstance
    }
  })
})

describe('stopIsolatedClient 收不干净如实报告（POO-596 ST-03）', () => {
  test('T-RESID-1：同号实例在别的实例根下 → residual（退出码 1），单实例不越根收', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-resid-1-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-resid-repo-1-'))
    const otherRootDir = join(base, 'other-root', 'instance-910', 'run')
    mkdirSync(otherRootDir, { recursive: true, mode: 0o700 })
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    process.env.POLO_LIVE_ADMIN_BASE = base
    const standIn = spawnStandIn({ instanceDir: join(base, 'other-root', 'instance-910'), extraArgs: ['--remote-debugging-port=52341'] })
    try {
      await sleep(300)
      const result = await stopIsolatedClient({ instance: 910, repoRoot, purge: false, discoverRowsOverride: rowsIn(base) })
      expect(result.scope).toBe('instance')
      expect(result.had_session).toBe(false)
      expect(result.quit_via).toBe('not-running')
      expect(result.no_residual_process).toBe(false)
      // R1：按 instance_dir 用 find 断言，不依赖数组下标。
      const entry = result.residual_processes.find((d) => d.instance_dir === join(base, 'other-root', 'instance-910'))
      expect(entry).toBeDefined()
      expect(entry?.pid).toBe(standIn.pid)
      expect(entry?.category).toBe('launch-wrapper')
      expect(entry?.attribution).toBe('unattributed')
      expect(entry?.instance).toBe(910)
      expect(result.clean).toBe(false)
      expect(stopExitCode(result)).toBe(1)
      // R3：不双重报告——other 名单里没有 residual 成员。
      expect(result.reported.some((d) => d.pid === standIn.pid)).toBe(false)
      // 单实例不越根：stand-in 还活着。
      expect(aliveOf(standIn.pid)).toBe(true)
    } finally {
      standIn.kill()
      if (savedBase === undefined) delete process.env.POLO_LIVE_ADMIN_BASE
      else process.env.POLO_LIVE_ADMIN_BASE = savedBase
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('T-RESID-2：僵死模拟——复扫仍在清单的 wrapper 行如实进 residual（pid＋完整命令行＋类别＋归属）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-resid-2-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-resid-repo-2-'))
    const ghost = vacantPid()
    const fakeCommand = `${electronArgv0(repoRoot)} --remote-debugging-port=52342 ${join(base, 'instance-930', 'run', 'launch-wrapper.cjs')}`
    // 行源变换（R2）：每次发现（含复扫）都追加同一行——模拟「复扫仍见、进程实际已退」的僵死现场。
    const override = (rows: { pid: number; command: string }[]): { pid: number; command: string }[] =>
      rows.filter((r) => r.command.includes(base)).concat([{ pid: ghost, command: fakeCommand }])
    try {
      const result = await stopIsolatedClient({ all: true, purge: false, repoRoot, discoverRowsOverride: override })
      const entry = result.residual_processes.find((d) => d.pid === ghost)
      expect(entry).toBeDefined()
      expect(entry?.command).toBe(fakeCommand)
      expect(entry?.category).toBe('launch-wrapper')
      expect(entry?.attribution).toBe('this-worktree')
      expect(entry?.instance).toBe(930)
      expect(result.reported.some((d) => d.pid === ghost)).toBe(false)
      expect(result.no_residual_process).toBe(false)
      expect(result.clean).toBe(false)
      expect(stopExitCode(result)).toBe(1)
      expect(result.stopped).toEqual([])
    } finally {
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('T-RESID-3：session.pid 过期但 marker 进程在 → 收 stand-in，quit_via 不是 not-running（ST-01）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-resid-3-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-resid-repo-3-'))
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    process.env.POLO_LIVE_ADMIN_BASE = base
    // 会话目录走与 stop 同一条推导：POLO_LIVE_ADMIN_BASE 定 base，resolveInstanceDir 推回同一目录。
    const dir = resolveInstanceDir(repoRoot, 931)
    mkdirSync(join(dir, 'run'), { recursive: true, mode: 0o700 })
    const standIn = spawnStandIn({ instanceDir: dir, extraArgs: ['--remote-debugging-port=52343'] })
    try {
      await sleep(300)
      // 会话里记一个已退出的 pid（restart 的 spawn→确认窗口的过期现场）。
      writeSessionFixture({ instanceDir: dir, instance: 931, repoRoot, pid: vacantPid() })
      const result = await stopIsolatedClient({ instance: 931, repoRoot, purge: false, discoverRowsOverride: rowsIn(base) })
      expect(result.had_session).toBe(true)
      expect(result.quit_via).not.toBe('not-running')
      expect(result.no_residual_process).toBe(true)
      expect(result.residual_processes).toEqual([])
      expect(result.clean).toBe(true)
      expect(stopExitCode(result)).toBe(0)
      expect(aliveOf(standIn.pid)).toBe(false)
    } finally {
      standIn.kill()
      if (savedBase === undefined) delete process.env.POLO_LIVE_ADMIN_BASE
      else process.env.POLO_LIVE_ADMIN_BASE = savedBase
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('T-COMPAT-2：单实例（有会话）路径下旧字段取值与 POO-596 之前逐项一致', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-compat-2-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-compat-repo-2-'))
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    process.env.POLO_LIVE_ADMIN_BASE = base
    const dir = resolveInstanceDir(repoRoot, 932)
    mkdirSync(join(dir, 'run'), { recursive: true, mode: 0o700 })
    const standIn = spawnStandIn({ instanceDir: dir, extraArgs: ['--remote-debugging-port=52344'] })
    try {
      await sleep(300)
      writeSessionFixture({ instanceDir: dir, instance: 932, repoRoot, pid: vacantPid() })
      const result = await stopIsolatedClient({ instance: 932, repoRoot, purge: false, discoverRowsOverride: rowsIn(base) })
      expect(result.ok).toBe(true)
      expect(result.instance).toBe(932)
      expect(result.quit_via).toBe('SIGTERM')
      expect(result.had_session).toBe(true)
      expect(result.protocol_handler_changed).toBe(false)
      expect(result.no_residual_process).toBe(true)
      expect(result.other_instances_still_running).toEqual([])
      expect(result.purged).toBe(false)
      expect(result.profile_dir).toBe(dir)
      expect(result.open_external_count).toBe(0)
    } finally {
      standIn.kill()
      if (savedBase === undefined) delete process.env.POLO_LIVE_ADMIN_BASE
      else process.env.POLO_LIVE_ADMIN_BASE = savedBase
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('T-RESID-4：无会话 + 假服务 stand-in → 主进程与假服务一并退出（ST-01）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'polo-live-admin-resid-4-'))
    const repoRoot = mkdtempSync(join(tmpdir(), 'polo-live-admin-resid-repo-4-'))
    const savedBase = process.env.POLO_LIVE_ADMIN_BASE
    process.env.POLO_LIVE_ADMIN_BASE = base
    const dir = resolveInstanceDir(repoRoot, 933)
    mkdirSync(join(dir, 'run'), { recursive: true, mode: 0o700 })
    const stateFile = join(dir, 'run', 'fake-admin-state.json')
    const standIn = spawnStandIn({ instanceDir: dir, extraArgs: ['--remote-debugging-port=52345'] })
    const fakeAdmin = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'fake-admin-stand-in', stateFile], { stdio: 'ignore' })
    try {
      await sleep(300)
      const result = await stopIsolatedClient({ instance: 933, repoRoot, purge: false, discoverRowsOverride: rowsIn(base) })
      expect(result.had_session).toBe(false)
      expect(result.quit_via).toContain('fake-admin')
      expect(result.no_residual_process).toBe(true)
      await sleep(200)
      expect(aliveOf(standIn.pid)).toBe(false)
      expect(aliveOf(fakeAdmin.pid ?? 0)).toBe(false)
    } finally {
      standIn.kill()
      try { fakeAdmin.kill('SIGKILL') } catch { /* 已退出 */ }
      rmSync(base, { recursive: true, force: true })
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })
})
