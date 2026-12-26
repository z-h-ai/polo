// connector-identity-fixture.ts 单测：连接器身份夹具播种（POO-546，不起客户端）。
// 运行：bun test apps/electron/e2e/live-admin/connector-identity-fixture.test.ts
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { LiveAdminError } from './launch.ts'
import {
  CONNECTOR_IDENTITIES_DIR_ENV,
  resolveConnectorIdentitiesDir,
  seedConnectorIdentities,
} from './connector-identity-fixture.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const rootOf = (label: string): string => {
  const root = mkdtempSync(join(tmpdir(), `poo546-${label}-`))
  roots.push(root)
  return root
}

const modeOf = (path: string): number => statSync(path).mode & 0o777

/**
 * 造共享夹具根：<共享根>/<平台>/config/connectors/（账号记录 + <平台>-home/<作用域>/.lark-cli），
 * 与真实夹具目录同构。返回共享根路径。
 */
function makeSharedRoot(root: string, platforms: string[]): string {
  const shared = join(root, 'connector-identities')
  for (const platform of platforms) {
    const connectorsDir = join(shared, platform, 'config', 'connectors')
    mkdirSync(join(connectorsDir, `${platform}-home`, 'acct%3A%3Aspace%3A%3Afeishu', '.lark-cli'), {
      recursive: true,
      mode: 0o700,
    })
    writeFileSync(
      join(connectorsDir, `${platform}-home`, 'acct%3A%3Aspace%3A%3Afeishu', '.lark-cli', 'config.json'),
      `{"appId":"cli_${platform}"}\n`,
      { mode: 0o600 },
    )
    writeFileSync(join(connectorsDir, 'account-1.json'), '{"account":1}\n', { mode: 0o600 })
  }
  return shared
}

function instanceOf(root: string): string {
  const instanceDir = join(root, 'instance-907')
  mkdirSync(join(instanceDir, 'config'), { recursive: true, mode: 0o700 })
  return instanceDir
}

describe('resolveConnectorIdentitiesDir', () => {
  test('环境变量优先，缺省 ~/.polo-acceptance/connector-identities', () => {
    expect(
      resolveConnectorIdentitiesDir({ [CONNECTOR_IDENTITIES_DIR_ENV]: '/tmp/identities-x' }),
    ).toBe('/tmp/identities-x')
    expect(resolveConnectorIdentitiesDir({})).toBe(
      join(homedir(), '.polo-acceptance', 'connector-identities'),
    )
    expect(resolveConnectorIdentitiesDir({ [CONNECTOR_IDENTITIES_DIR_ENV]: '   ' })).toBe(
      join(homedir(), '.polo-acceptance', 'connector-identities'),
    )
  })
})

describe('seedConnectorIdentities', () => {
  test('拷入账号记录与身份目录、目录 0700、文件保留源权限，返回平台名', () => {
    const root = rootOf('seed')
    const shared = makeSharedRoot(root, ['feishu'])
    const instanceDir = instanceOf(root)

    const seeded = seedConnectorIdentities({ instanceDir, identitiesDir: shared })

    expect(seeded).toEqual(['feishu'])
    const target = join(instanceDir, 'config', 'connectors')
    expect(readFileSync(join(target, 'account-1.json'), 'utf8')).toBe('{"account":1}\n')
    expect(modeOf(join(target, 'account-1.json'))).toBe(0o600)
    expect(
      readFileSync(join(target, 'feishu-home', 'acct%3A%3Aspace%3A%3Afeishu', '.lark-cli', 'config.json'), 'utf8'),
    ).toBe('{"appId":"cli_feishu"}\n')
    // 目录一律 0700：目标与每一层拷出的目录。
    expect(modeOf(target)).toBe(0o700)
    expect(modeOf(join(target, 'feishu-home'))).toBe(0o700)
    expect(modeOf(join(target, 'feishu-home', 'acct%3A%3Aspace%3A%3Afeishu'))).toBe(0o700)
    expect(modeOf(join(target, 'feishu-home', 'acct%3A%3Aspace%3A%3Afeishu', '.lark-cli'))).toBe(0o700)
  })

  test('软链不跟随：链接条目原样复制（不物化目标内容）', () => {
    const root = rootOf('symlink')
    const shared = makeSharedRoot(root, ['feishu'])
    const outside = join(root, 'outside-secret.txt')
    writeFileSync(outside, 'outside\n', { mode: 0o600 })
    symlinkSync(outside, join(shared, 'feishu', 'config', 'connectors', 'link.json'))
    const instanceDir = instanceOf(root)

    seedConnectorIdentities({ instanceDir, identitiesDir: shared })

    const copied = join(instanceDir, 'config', 'connectors', 'link.json')
    expect(lstatSync(copied).isSymbolicLink()).toBe(true)
    expect(readlinkSync(copied)).toBe(outside)
  })

  test('多平台合并进同一目标，返回按字典序的平台名', () => {
    const root = rootOf('multi')
    const shared = makeSharedRoot(root, ['feishu', 'dingtalk'])
    const instanceDir = instanceOf(root)

    const seeded = seedConnectorIdentities({ instanceDir, identitiesDir: shared })

    expect(seeded).toEqual(['dingtalk', 'feishu'])
    const target = join(instanceDir, 'config', 'connectors')
    expect(existsSync(join(target, 'account-1.json'))).toBe(true)
    expect(existsSync(join(target, 'dingtalk-home', 'acct%3A%3Aspace%3A%3Afeishu', '.lark-cli', 'config.json'))).toBe(true)
    expect(existsSync(join(target, 'feishu-home', 'acct%3A%3Aspace%3A%3Afeishu', '.lark-cli', 'config.json'))).toBe(true)
    expect(modeOf(target)).toBe(0o700)
  })

  test('缺夹具目录或没有任何平台的 config/connectors → SEED_CONNECTORS_MISSING（退出码 2，message 点名路径）', () => {
    const root = rootOf('missing')
    const instanceDir = instanceOf(root)
    // 存在但 feishu 目录下没有 config/connectors。
    const empty = join(root, 'empty-identities')
    mkdirSync(join(empty, 'feishu'), { recursive: true, mode: 0o700 })
    for (const identitiesDir of [join(root, 'no-such'), empty]) {
      try {
        seedConnectorIdentities({ instanceDir, identitiesDir })
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(LiveAdminError)
        const e = error as LiveAdminError
        expect(e.code).toBe('SEED_CONNECTORS_MISSING')
        expect(e.exitCode).toBe(2)
        expect(e.message).toContain(identitiesDir)
        expect(e.hint).toContain('真实授权')
      }
    }
  })

  test('目标已有时合并不清空：既有文件保留，夹具内容并入', () => {
    const root = rootOf('merge')
    const shared = makeSharedRoot(root, ['feishu'])
    const instanceDir = instanceOf(root)
    const target = join(instanceDir, 'config', 'connectors')
    mkdirSync(target, { recursive: true, mode: 0o700 })
    writeFileSync(join(target, 'existing.json'), '{"keep":true}\n', { mode: 0o600 })

    const seeded = seedConnectorIdentities({ instanceDir, identitiesDir: shared })

    expect(seeded).toEqual(['feishu'])
    expect(readFileSync(join(target, 'existing.json'), 'utf8')).toBe('{"keep":true}\n')
    expect(existsSync(join(target, 'account-1.json'))).toBe(true)
    expect(modeOf(target)).toBe(0o700)
  })
})
