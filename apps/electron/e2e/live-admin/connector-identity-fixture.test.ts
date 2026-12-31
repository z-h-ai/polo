// connector-identity-fixture.ts 单测：连接器身份夹具播种（POO-546，不起客户端）。
// 运行：bun test apps/electron/e2e/live-admin/connector-identity-fixture.test.ts
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
// 故意从 launch.ts 引 LiveAdminError：钉住审查修复 P3-5 的「launch.ts 原样再导出」承诺。
import { LiveAdminError } from './launch.ts'
import {
  assertSeedableIdentities,
  CONNECTOR_IDENTITIES_DIR_ENV,
  replaceIdentityTreeAtomically,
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
 * 与真实夹具目录同构；账号记录与产品同构（packages/shared/src/connectors/storage.ts：
 * `{ version, spaces: { <spaceId>: 连接行[] } }`）。飞书平台的记录里夹带一条 wechat 行
 * （真机冒烟踩到的形态：飞书夹具的记录混着 wechat 的 connected 行），断言播种后不被带入。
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
    const rows: Array<Record<string, string>> = [
      { connectorId: platform, status: 'connected', connectedAt: '2026-12-25T00:00:00.000Z' },
    ]
    if (platform === 'feishu') rows.push({ connectorId: 'wechat', status: 'connected' })
    writeFileSync(
      join(connectorsDir, 'account-1.json'),
      `${JSON.stringify({ version: 1, spaces: { 'space-1': rows } }, null, 2)}\n`,
      { mode: 0o600 },
    )
  }
  return shared
}

/** 实例账号记录的期望形状（写盘后读回断言用）。 */
const recordOf = (...rows: Array<Record<string, string>>) => ({
  version: 1,
  spaces: { 'space-1': rows },
})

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

describe('assertSeedableIdentities（POO-546 审查 P3-1/G4：清空前的纯读预检 + 记录解析）', () => {
  test('夹具可播种 → 返回播种计划（平台字典序 + 已解析的本平台行）；根缺失 / 无平台带 config/connectors → SEED_CONNECTORS_MISSING', () => {
    const root = rootOf('assert')
    const shared = makeSharedRoot(root, ['feishu', 'dingtalk'])
    const plan = assertSeedableIdentities(shared)
    expect(plan.identitiesDir).toBe(shared)
    expect(plan.platforms).toEqual(['dingtalk', 'feishu'])
    // 账号记录解析进了计划：只收本平台行，wechat 行不进来（清空之后不再读夹具）。
    const rows = plan.accountRecords.get('account-1.json')?.get('space-1')
    expect(rows?.has('dingtalk')).toBe(true)
    expect(rows?.has('feishu')).toBe(true)
    expect(rows?.has('wechat')).toBe(false)

    try {
      assertSeedableIdentities(join(root, 'no-such'))
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      expect((error as LiveAdminError).code).toBe('SEED_CONNECTORS_MISSING')
      expect((error as LiveAdminError).exitCode).toBe(2)
    }
    const empty = join(root, 'empty-identities')
    mkdirSync(join(empty, 'feishu'), { recursive: true, mode: 0o700 })
    try {
      assertSeedableIdentities(empty)
      expect.unreachable()
    } catch (error) {
      expect((error as LiveAdminError).code).toBe('SEED_CONNECTORS_MISSING')
    }
  })

  test('夹具账号记录损坏 → 预检本身抛 SEED_CONNECTORS_INVALID（G4：纯读在清空前完成，提示重新采集）', () => {
    const root = rootOf('assert-invalid')
    const shared = makeSharedRoot(root, ['feishu'])
    writeFileSync(join(shared, 'feishu', 'config', 'connectors', 'account-2.json'), '{ broken', { mode: 0o600 })
    try {
      assertSeedableIdentities(shared)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      const e = error as LiveAdminError
      expect(e.code).toBe('SEED_CONNECTORS_INVALID')
      expect(e.exitCode).toBe(2)
      expect(e.hint).toContain('重新采集夹具')
      expect(e.hint).not.toContain('真实授权')
    }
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

  test('账号记录只带本平台行（审查 P1-3/ACI-12）：飞书夹具里的 wechat 行不进实例', () => {
    const root = rootOf('platform-filter')
    const shared = makeSharedRoot(root, ['feishu'])
    const instanceDir = instanceOf(root)

    seedConnectorIdentities({ instanceDir, identitiesDir: shared })

    const seeded = JSON.parse(readFileSync(join(instanceDir, 'config', 'connectors', 'account-1.json'), 'utf8'))
    // 内容断言（不只是文件存在）：只有飞书行，wechat 行被过滤。
    expect(seeded).toEqual(
      recordOf({ connectorId: 'feishu', status: 'connected', connectedAt: '2026-12-25T00:00:00.000Z' }),
    )
    expect(JSON.stringify(seeded)).not.toContain('wechat')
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
    // 凭据目录权限钉（审查 P1-1）：无账号记录布局下 target 由入口 mkdir 建，
    // 必须是 0700（0700→0755 曾是本修复的回归）。
    expect(modeOf(join(instanceDir, 'config', 'connectors'))).toBe(0o700)
  })

  test('readdir 顺序无关：connectors 下只有 symlink 条目（无账号记录布局）也照样落且凭据目录 0700（POO-628：CNB run cnb-2bo-1kb41jlt4 上 Linux readdir 把链接排前，父目录未建即 ENOENT symlink；审查 P1-1 权限回归钉）', () => {
    const root = rootOf('symlink-order')
    const shared = join(root, 'connector-identities')
    const connectorsDir = join(shared, 'feishu', 'config', 'connectors')
    mkdirSync(connectorsDir, { recursive: true, mode: 0o700 })
    const outside = join(root, 'outside-secret.txt')
    writeFileSync(outside, 'outside\n', { mode: 0o600 })
    symlinkSync(outside, join(connectorsDir, 'link.json'))
    const instanceDir = instanceOf(root)

    seedConnectorIdentities({ instanceDir, identitiesDir: shared })

    const copied = join(instanceDir, 'config', 'connectors', 'link.json')
    expect(lstatSync(copied).isSymbolicLink()).toBe(true)
    expect(readlinkSync(copied)).toBe(outside)
    // 凭据目录权限钉（审查 P1-1）：无账号记录布局下 target 由入口 mkdir 建出，
    // 固定 0700（recursive 的 mode 会被 umask 影响，产品侧显式 chmod 兜住）。
    expect(statSync(join(instanceDir, 'config', 'connectors')).mode & 0o777).toBe(0o700)
  })

  test('多平台同名账号记录按 space+connectorId 并集合并（审查 P3-3），内容断言、不后写覆盖先写', () => {
    const root = rootOf('multi')
    const shared = makeSharedRoot(root, ['feishu', 'dingtalk'])
    const instanceDir = instanceOf(root)

    const seeded = seedConnectorIdentities({ instanceDir, identitiesDir: shared })

    expect(seeded).toEqual(['dingtalk', 'feishu'])
    const target = join(instanceDir, 'config', 'connectors')
    // 合并后的账号记录同时含两平台各自的行（后写的飞书不覆盖先写的钉钉），
    // wechat 行（只在飞书夹具里）不出现。
    expect(readFileSync(join(target, 'account-1.json'), 'utf8')).toBeTruthy()
    const merged = JSON.parse(readFileSync(join(target, 'account-1.json'), 'utf8'))
    expect(merged).toEqual(
      recordOf(
        { connectorId: 'dingtalk', status: 'connected', connectedAt: '2026-12-25T00:00:00.000Z' },
        { connectorId: 'feishu', status: 'connected', connectedAt: '2026-12-25T00:00:00.000Z' },
      ),
    )
    expect(JSON.stringify(merged)).not.toContain('wechat')
    expect(existsSync(join(target, 'dingtalk-home', 'acct%3A%3Aspace%3A%3Afeishu', '.lark-cli', 'config.json'))).toBe(true)
    expect(existsSync(join(target, 'feishu-home', 'acct%3A%3Aspace%3A%3Afeishu', '.lark-cli', 'config.json'))).toBe(true)
    expect(modeOf(target)).toBe(0o700)
  })

  test('实例已有同名账号记录时同样合并不清空：既有行（含其他平台、其他空间）保留，夹具行补缺', () => {
    const root = rootOf('merge-existing')
    const shared = makeSharedRoot(root, ['feishu'])
    const instanceDir = instanceOf(root)
    const target = join(instanceDir, 'config', 'connectors')
    mkdirSync(target, { recursive: true, mode: 0o700 })
    writeFileSync(
      join(target, 'account-1.json'),
      `${JSON.stringify({
        version: 1,
        spaces: {
          'space-1': [{ connectorId: 'folder', status: 'connected' }],
          'space-2': [{ connectorId: 'folder', status: 'connected' }],
        },
      }, null, 2)}\n`,
      { mode: 0o600 },
    )

    const seeded = seedConnectorIdentities({ instanceDir, identitiesDir: shared })

    expect(seeded).toEqual(['feishu'])
    const merged = JSON.parse(readFileSync(join(target, 'account-1.json'), 'utf8'))
    expect(merged).toEqual({
      version: 1,
      spaces: {
        'space-1': [
          { connectorId: 'folder', status: 'connected' },
          { connectorId: 'feishu', status: 'connected', connectedAt: '2026-12-25T00:00:00.000Z' },
        ],
        // 夹具没碰到的空间原样保留，不清空。
        'space-2': [{ connectorId: 'folder', status: 'connected' }],
      },
    })
    expect(modeOf(target)).toBe(0o700)
  })

  test('拷贝跳过 locks/ 目录与临时文件（审查 P3-2/G5：含产品原子写的 .<文件名>.<pid>.<uuid>.tmp 形态，任意层级）', () => {
    const root = rootOf('locks-tmp')
    const shared = makeSharedRoot(root, ['feishu'])
    const connectorsDir = join(shared, 'feishu', 'config', 'connectors')
    mkdirSync(join(connectorsDir, 'locks'), { recursive: true, mode: 0o700 })
    writeFileSync(join(connectorsDir, 'locks', 'account-1.json.lock'), 'x', { mode: 0o600 })
    // 产品原子写的临时文件名（packages/shared/src/utils/files.ts）：以 .tmp 结尾，中间没有 .tmp.
    writeFileSync(join(connectorsDir, '.account-1.json.907.e3b0c44298fc1c14.tmp'), 'partial write', { mode: 0o600 })
    // 旧的 *.tmp.* 中段形态也继续跳过
    writeFileSync(join(connectorsDir, 'scratch.tmp.123'), 'partial write', { mode: 0o600 })
    writeFileSync(
      join(connectorsDir, 'feishu-home', 'acct%3A%3Aspace%3A%3Afeishu', '.lark-cli', '.config.json.908.b1946ac9249.tmp'),
      'runtime residue',
      { mode: 0o600 },
    )
    const instanceDir = instanceOf(root)

    seedConnectorIdentities({ instanceDir, identitiesDir: shared })

    const target = join(instanceDir, 'config', 'connectors')
    expect(existsSync(join(target, 'locks'))).toBe(false)
    expect(existsSync(join(target, '.account-1.json.907.e3b0c44298fc1c14.tmp'))).toBe(false)
    expect(existsSync(join(target, 'scratch.tmp.123'))).toBe(false)
    expect(
      existsSync(join(target, 'feishu-home', 'acct%3A%3Aspace%3A%3Afeishu', '.lark-cli', '.config.json.908.b1946ac9249.tmp')),
    ).toBe(false)
    // 正常内容不受影响。
    expect(existsSync(join(target, 'feishu-home', 'acct%3A%3Aspace%3A%3Afeishu', '.lark-cli', 'config.json'))).toBe(true)
  })

  test('账号记录不是合法 JSON → SEED_CONNECTORS_INVALID（退出码 2，提示重新采集夹具）', () => {
    const root = rootOf('bad-record')
    const shared = makeSharedRoot(root, ['feishu'])
    writeFileSync(join(shared, 'feishu', 'config', 'connectors', 'account-2.json'), '{ broken', { mode: 0o600 })
    const instanceDir = instanceOf(root)

    try {
      seedConnectorIdentities({ instanceDir, identitiesDir: shared })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      const e = error as LiveAdminError
      expect(e.code).toBe('SEED_CONNECTORS_INVALID')
      expect(e.exitCode).toBe(2)
      expect(e.message).toContain('account-2.json')
      expect(e.hint).toContain('重新采集夹具')
    }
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

describe('replaceIdentityTreeAtomically（POO-588 回采用；任何失败路径都不留 .tmp、不破坏目标）', () => {
  /** 目标目录（内容可断言：marker 文件）。 */
  function makeDest(root: string, marker: string): string {
    const dir = join(root, 'dest')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'marker.txt'), marker, { mode: 0o600 })
    return dir
  }

  /** 目标同层没有任何临时目录残留。 */
  function expectNoTmpResidue(parent: string): void {
    for (const entry of readdirSync(parent)) {
      expect(entry.includes('.tmp')).toBe(false)
    }
  }

// CNB runner（linux 容器）以 root 跑（-u root）：chmod 权限位对 root 不生效，本用例的「权限位失效→仍可写/可读」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  test.skipIf(process.getuid?.() === 0)('copy 中途抛错：暂存目录清掉、目标内容不变、无 .tmp 残留（整份凭据副本不再遗在夹具同层）', () => {
    const root = rootOf('replace-copy-fails')
    const dest = makeDest(root, 'dest-original')
    const src = join(root, 'src-tree')
    const locked = join(src, 'locked')
    mkdirSync(locked, { recursive: true, mode: 0o700 })
    writeFileSync(join(locked, 'secret.json'), '{"k":"v"}', { mode: 0o600 })
    // 源里放一个不可读目录：暂存目录已建出之后拷到一半失败（失败点在 copy 内部）。
    chmodSync(locked, 0o000)
    try {
      try {
        replaceIdentityTreeAtomically(src, dest)
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(Error)
      }
      expect(readFileSync(join(dest, 'marker.txt'), 'utf8')).toBe('dest-original')
      expectNoTmpResidue(root)
    } finally {
      chmodSync(locked, 0o700) // 还原权限，afterEach 才清得掉临时根
    }
  })

  test('让位 rename 抛错：旧目标留在原位、暂存目录清掉、无 .tmp 残留', () => {
    const root = rootOf('replace-aside-fails')
    const dest = makeDest(root, 'dest-original')
    const src = join(root, 'src-tree')
    mkdirSync(src, { recursive: true, mode: 0o700 })
    writeFileSync(join(src, 'marker.txt'), 'src-new', { mode: 0o600 })

    // 只让「旧目标让位」这一步失败（让位的目标名带 -old-），补位与回退走真 renameSync。
    const breakingRename = (from: string, to: string): void => {
      if (to.includes('-old-')) throw new Error('move-aside failed on purpose')
      renameSync(from, to)
    }
    try {
      replaceIdentityTreeAtomically(src, dest, breakingRename)
      expect.unreachable()
    } catch (error) {
      expect((error as Error).message).toBe('move-aside failed on purpose')
    }
    expect(readFileSync(join(dest, 'marker.txt'), 'utf8')).toBe('dest-original')
    expectNoTmpResidue(root)
  })
})
