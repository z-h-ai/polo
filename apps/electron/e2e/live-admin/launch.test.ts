// launch.ts 纯函数单测（不起客户端）。四组用例加 validateAdminUrl 硬检查组。
// 运行：bun test apps/electron/e2e/live-admin/launch.test.ts
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  buildChildEnv,
  extractDevToolsPort,
  parseCliArgs,
  validateAdminUrl,
  LiveAdminError,
} from './launch.ts'
import { redactSecrets } from './cdp.ts'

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
})
