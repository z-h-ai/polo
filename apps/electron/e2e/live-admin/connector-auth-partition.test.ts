// connector-auth-partition.ts 单测：授权窗登录态分区夹具的验活/播种/回采（POO-588，不起客户端）。
// Cookies 用 bun:sqlite 造受控库（真实 Chrome 纪元 1601 微秒），不读不造任何真实 cookie 值；
// 诱饵串 DECOY-COOKIE-… 只用来断言输出卫生（结果里绝不出现 cookie 名与值）。
// 运行：bun test apps/electron/e2e/live-admin/connector-auth-partition.test.ts
import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  inspectAuthPartition,
  inspectFixtureAuthPartition,
  recaptureAuthPartition,
  resolveFixtureAuthPartitionDir,
  resolveInstanceAuthPartitionDir,
  seedAuthPartition,
} from './connector-auth-partition.ts'
import { LiveAdminError } from './live-admin-error.ts'

const roots: string[] = []

const cleanup = (): void => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
}
process.on('exit', cleanup)

const rootOf = (label: string): string => {
  const root = mkdtempSync(join(tmpdir(), `poo588-authpart-${label}-`))
  roots.push(root)
  return root
}

const modeOf = (path: string): number => statSync(path).mode & 0o777

/** Chrome 纪元（1601-01-01）与 Unix 纪元的毫秒差（与实现同一常量口径）。 */
const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000

/** 绝对 Unix 毫秒 → Chrome Cookies 的 expires_utc 微秒（写死时刻，断言可精确到毫秒）。 */
const chromeMicrosAt = (atMs: number): number => (atMs + CHROME_EPOCH_OFFSET_MS) * 1000

/** 距现在 offsetMs 的绝对 Unix 毫秒。 */
const msFrom = (offsetMs: number): number => Date.now() + offsetMs

/** 受控 Cookies 库：真实表结构形状（只建实现会读的 host_key/expires_utc 两列 + 诱饵的名与值）。 */
function makeCookies(dir: string, rows: { host: string; atMs: number; session?: boolean }[]): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'Cookies')
  const db = new Database(file)
  try {
    db.exec('CREATE TABLE cookies (name TEXT NOT NULL, value TEXT NOT NULL, host_key TEXT NOT NULL, expires_utc INTEGER NOT NULL)')
    const insert = db.query('INSERT INTO cookies (name, value, host_key, expires_utc) VALUES (?, ?, ?, ?)')
    for (const row of rows) {
      // session: true 写真正的会话 cookie（expires_utc=0，无到期时间）；名与值都是诱饵串：
      // 实现只允许读 host_key/expires_utc，任何一列泄漏进输出都会被断言抓到。
      insert.run('DECOY-COOKIE-NAME-3f1', 'DECOY-COOKIE-VALUE-7d3', row.host, row.session ? 0 : chromeMicrosAt(row.atMs))
    }
  } finally {
    db.close()
  }
  return file
}

/** 造一个分区目录（带受控 Cookies 与诱饵 Local Storage，可选）。 */
function makePartition(root: string, options: { cookies?: { host: string; atMs: number; session?: boolean }[]; localStorage?: boolean } = {}): string {
  const dir = join(root, 'instance-907', 'user-data', 'session', 'Partitions', 'connector-auth')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (options.cookies) makeCookies(dir, options.cookies)
  if (options.localStorage) mkdirSync(join(dir, 'Local Storage'), { recursive: true, mode: 0o700 })
  return dir
}

const FUTURE = msFrom(3 * 24 * 3600_000)
const FUTURE_LATER = msFrom(6 * 24 * 3600_000)
const PAST = msFrom(-3600_000)

describe('分区路径解析（唯一口径：session，不是 instance-N）', () => {
  test('resolveInstanceAuthPartitionDir → <实例目录>/user-data/session/Partitions/connector-auth', () => {
    expect(resolveInstanceAuthPartitionDir('/tmp/base/instance-913')).toBe(
      '/tmp/base/instance-913/user-data/session/Partitions/connector-auth',
    )
    // 2026-12-29 实测修正：wrapper 显式 setPath('sessionData', <user-data>/session)，
    // 产品码追加的 instance-N 只改 userData 不改 sessionData——路径里不许出现 instance-N。
    expect(resolveInstanceAuthPartitionDir('/tmp/base/instance-913')).not.toContain('instance-913/user-data/instance')
  })

  test('resolveFixtureAuthPartitionDir → <夹具根>/<平台>/auth-partition（与 config/ 平级）', () => {
    expect(resolveFixtureAuthPartitionDir('/tmp/identities', 'feishu')).toBe('/tmp/identities/feishu/auth-partition')
  })
})

describe('inspectAuthPartition（离线验活四态）', () => {
  test('valid：有未过期的 feishu.cn cookie，报最早过期时间；非 feishu 域不参与判定', () => {
    const root = rootOf('inspect-valid')
    const dir = makePartition(root, {
      cookies: [
        { host: '.feishu.cn', atMs: FUTURE_LATER },
        { host: 'feishu.cn', atMs: FUTURE },
        { host: '.example.com', atMs: PAST }, // 其他域：既不算有效也不触发 expired
      ],
    })
    const verdict = inspectAuthPartition(dir)
    expect(verdict.status).toBe('valid')
    expect(verdict.detail).toContain('最早过期')
    expect(verdict.earliestExpiryIso).toBe(new Date(FUTURE).toISOString())
    expect(verdict.detail).toContain(new Date(FUTURE).toISOString())
    expect(verdict.detail).not.toContain('example.com')
  })

  test('expired：feishu.cn 持久 cookie 全部过期；Local Storage 目录在也一样（钉住「目录恒在 ⇒ 有效」的洞）', () => {
    const root = rootOf('inspect-expired')
    const dir = makePartition(root, { cookies: [{ host: '.feishu.cn', atMs: PAST }], localStorage: true })
    const verdict = inspectAuthPartition(dir)
    expect(verdict.status).toBe('expired')
    expect(verdict.detail).toContain('全部过期')
    expect(verdict.detail).not.toContain('有效')
    expect(verdict.earliestExpiryIso).toBeUndefined()
    // 同形态但没有 Local Storage 目录：同一个判定（目录不是判据）。
    const bare = makePartition(mkOut(root, 'bare'), { cookies: [{ host: '.feishu.cn', atMs: PAST }] })
    expect(inspectAuthPartition(bare).status).toBe('expired')
  })

  test('unknown：cookie 全是会话 cookie（expires_utc=0）→ 未读到可判定的持久 cookie，Local Storage 目录不作数', () => {
    const root = rootOf('inspect-session-only')
    // expires_utc=0（真会话 cookie，无到期时间）：没有持久 cookie，落 unknown（fail-safe）。
    const dir = makePartition(root, { cookies: [{ host: '.feishu.cn', atMs: PAST, session: true }], localStorage: true })
    const verdict = inspectAuthPartition(dir)
    expect(verdict.status).toBe('unknown')
    expect(verdict.detail).toContain('未读到可判定的持久 cookie')
    expect(verdict.detail).toContain('会话 cookie')
    expect(verdict.detail).toContain('Electron 版本差异')
    // 目录存在不再是有效判据，detail 不得把它当凭据。
    expect(verdict.detail).not.toContain('Local Storage')
    expect(verdict.earliestExpiryIso).toBeUndefined()
    // 混合形态：会话 cookie 之外还有一条已过期持久 cookie → expired（有过期凭据就报过期）。
    const mixed = makePartition(mkOut(root, 'mixed'), {
      cookies: [{ host: '.feishu.cn', atMs: PAST, session: true }, { host: '.feishu.cn', atMs: PAST }],
    })
    const mixedVerdict = inspectAuthPartition(mixed)
    expect(mixedVerdict.status).toBe('expired')
    expect(mixedVerdict.detail).toContain('另有 1 条会话 cookie 不作判据')
  })

  test('unknown：目录在但没有 Cookies 文件 / Cookies 是坏库 / 库里没有 feishu.cn cookie（fail-safe）', () => {
    const root = rootOf('inspect-unknown')
    const noCookies = makePartition(root)
    expect(inspectAuthPartition(noCookies).status).toBe('unknown')

    const corruptDir = makePartition(mkOut(root, 'corrupt'), { localStorage: true })
    writeFileSync(join(corruptDir, 'Cookies'), '这不是 SQLite 文件', { mode: 0o600 })
    const corrupt = inspectAuthPartition(corruptDir)
    expect(corrupt.status).toBe('unknown')
    expect(corrupt.detail).toContain('读不出')

    const noFeishu = makePartition(mkOut(root, 'no-feishu'), { cookies: [{ host: '.example.com', atMs: FUTURE }], localStorage: true })
    const verdict = inspectAuthPartition(noFeishu)
    expect(verdict.status).toBe('unknown')
    expect(verdict.detail).not.toContain('example.com')
  })

  test('missing：目录不存在', () => {
    expect(inspectAuthPartition(join(rootOf('inspect-missing'), 'no-such')).status).toBe('missing')
  })

  test('now 可注入并定死边界：expires_utc 恰好等于现在按过期，早 1ms 算有效', () => {
    const root = rootOf('inspect-now')
    const dir = makePartition(root, { cookies: [{ host: '.feishu.cn', atMs: FUTURE }] })
    expect(inspectAuthPartition(dir, { now: new Date(FUTURE) }).status).toBe('expired')
    expect(inspectAuthPartition(dir, { now: new Date(FUTURE - 1) }).status).toBe('valid')
  })

  test('输出卫生：detail 与整份 JSON 都不含 cookie 名与值（诱饵串不出现）', () => {
    const root = rootOf('inspect-hygiene')
    const dir = makePartition(root, { cookies: [{ host: '.feishu.cn', atMs: FUTURE }] })
    const verdict = inspectAuthPartition(dir)
    expect(JSON.stringify(verdict)).not.toContain('DECOY-COOKIE-VALUE-7d3')
    expect(JSON.stringify(verdict)).not.toContain('DECOY-COOKIE-NAME-3f1')
  })
})

/** 在 root 下再开一个隔离子目录（同一 cleanup 生命周期）。 */
function mkOut(root: string, name: string): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** 造一份夹具分区（内容可断言：一级 marker 文件 + 深层文件）。 */
function makeFixture(root: string, marker: string): string {
  const fixtureDir = resolveFixtureAuthPartitionDir(root, 'feishu')
  mkdirSync(join(fixtureDir, 'Network'), { recursive: true, mode: 0o700 })
  writeFileSync(join(fixtureDir, 'marker.txt'), marker, { mode: 0o600 })
  writeFileSync(join(fixtureDir, 'Network', 'Cookies'), `fixture=${marker}\n`, { mode: 0o600 })
  return fixtureDir
}

describe('seedAuthPartition（整目录拷进实例，copyIdentityTree 语义）', () => {
  test('夹具分区缺失 → AUTH_PARTITION_FIXTURE_MISSING（退出码 2，对齐 POO-546「夹具缺失=用法错误」）', () => {
    const root = rootOf('seed-missing')
    try {
      seedAuthPartition({ instanceDir: join(root, 'instance-907'), fixtureDir: join(root, 'no-such') })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(LiveAdminError)
      const e = error as LiveAdminError
      expect(e.code).toBe('AUTH_PARTITION_FIXTURE_MISSING')
      expect(e.exitCode).toBe(2)
    }
  })

  test('整目录拷入实例分区：目录 0700、文件保留源权限、软链不跟随、跳过 locks/ 与 *.tmp', () => {
    const root = rootOf('seed-copy')
    const fixtureDir = resolveFixtureAuthPartitionDir(root, 'feishu')
    mkdirSync(join(fixtureDir, 'Network', 'deep'), { recursive: true, mode: 0o700 })
    writeFileSync(join(fixtureDir, 'Cookies'), 'cookies-fixture', { mode: 0o600 })
    writeFileSync(join(fixtureDir, 'Network', 'deep', 'transport-security.json'), '{}', { mode: 0o640 })
    // 软链不跟随：链接条目原样复制，目标内容不物化。
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'outside\n', { mode: 0o600 })
    symlinkSync(outside, join(fixtureDir, 'link.json'))
    // 运行残渣不进实例。
    mkdirSync(join(fixtureDir, 'locks'), { recursive: true, mode: 0o700 })
    writeFileSync(join(fixtureDir, 'locks', 'Cookies.lock'), 'x', { mode: 0o600 })
    writeFileSync(join(fixtureDir, '.Cookies.907.e3b0.tmp'), 'partial', { mode: 0o600 })

    const instanceDir = join(root, 'instance-907')
    seedAuthPartition({ instanceDir, fixtureDir })

    const target = resolveInstanceAuthPartitionDir(instanceDir)
    expect(readFileSync(join(target, 'Cookies'), 'utf8')).toBe('cookies-fixture')
    expect(modeOf(target)).toBe(0o700)
    expect(modeOf(join(target, 'Network'))).toBe(0o700)
    expect(modeOf(join(target, 'Network', 'deep'))).toBe(0o700)
    expect(modeOf(join(target, 'Network', 'deep', 'transport-security.json'))).toBe(0o640)
    const copiedLink = join(target, 'link.json')
    expect(lstatSync(copiedLink).isSymbolicLink()).toBe(true)
    expect(readlinkSync(copiedLink)).toBe(outside)
    expect(existsSync(join(target, 'locks'))).toBe(false)
    expect(existsSync(join(target, '.Cookies.907.e3b0.tmp'))).toBe(false)
  })
})

describe('recaptureAuthPartition（先验活再写；原子换名）', () => {
  test('实例没有分区 → skipped，夹具分毫未动（ACR-04：与现状一致）', () => {
    const root = rootOf('recapture-skipped')
    const fixtureDir = makeFixture(root, 'fixture-original')
    const outcome = recaptureAuthPartition(join(root, 'instance-empty'), fixtureDir)
    expect(outcome.status).toBe('skipped')
    expect(outcome.detail).toContain('没有授权窗登录态分区')
    expect(readFileSync(join(fixtureDir, 'marker.txt'), 'utf8')).toBe('fixture-original')
  })

  test('实例分区过期 → kept-fixture 不覆盖夹具并写明原因（ACR-02）', () => {
    const root = rootOf('recapture-expired')
    const fixtureDir = makeFixture(root, 'fixture-original')
    makePartition(root, { cookies: [{ host: '.feishu.cn', atMs: PAST }] })
    const outcome = recaptureAuthPartition(join(root, 'instance-907'), fixtureDir)
    expect(outcome.status).toBe('kept-fixture')
    expect(outcome.detail).toContain('验活不过')
    expect(outcome.detail).toContain('已过期')
    expect(readFileSync(join(fixtureDir, 'marker.txt'), 'utf8')).toBe('fixture-original')
  })

  test('实例分区读不出（没有 Cookies 文件）→ kept-fixture（fail-safe 不写夹具）', () => {
    const root = rootOf('recapture-unknown')
    const fixtureDir = makeFixture(root, 'fixture-original')
    makePartition(root, { localStorage: true })
    const outcome = recaptureAuthPartition(join(root, 'instance-907'), fixtureDir)
    expect(outcome.status).toBe('kept-fixture')
    expect(outcome.detail).toContain('未读到可判定的持久 cookie')
    expect(outcome.detail).not.toContain('Local Storage')
    expect(readFileSync(join(fixtureDir, 'marker.txt'), 'utf8')).toBe('fixture-original')
  })

  test('带 Local Storage 目录的全过期分区 → expired：回采 kept-fixture，夹具原样、无 .tmp 残留（审查实证的洞）', () => {
    const root = rootOf('recapture-expired-with-ls')
    const fixtureDir = makeFixture(root, 'fixture-original')
    makePartition(root, { cookies: [{ host: '.feishu.cn', atMs: PAST }], localStorage: true })
    const outcome = recaptureAuthPartition(join(root, 'instance-907'), fixtureDir)
    expect(outcome.status).toBe('kept-fixture')
    expect(outcome.detail).toContain('验活不过')
    expect(outcome.detail).toContain('已过期')
    expect(readFileSync(join(fixtureDir, 'marker.txt'), 'utf8')).toBe('fixture-original')
    for (const entry of readdirSync(join(fixtureDir, '..'))) {
      expect(entry.includes('.tmp')).toBe(false)
    }
  })

  test('全会话 cookie（expires_utc=0）→ unknown：不覆盖夹具，Local Storage 目录在也不采', () => {
    const root = rootOf('recapture-session-only')
    const fixtureDir = makeFixture(root, 'fixture-original')
    makePartition(root, { cookies: [{ host: '.feishu.cn', atMs: PAST, session: true }], localStorage: true })
    const outcome = recaptureAuthPartition(join(root, 'instance-907'), fixtureDir)
    expect(outcome.status).toBe('kept-fixture')
    expect(outcome.detail).toContain('验活不过')
    expect(outcome.detail).toContain('未读到可判定的持久 cookie')
    expect(readFileSync(join(fixtureDir, 'marker.txt'), 'utf8')).toBe('fixture-original')
  })

  test('valid → 整体替换夹具分区（旧内容消失、新内容就位、无 .tmp 残留）；夹具原本不存在也建出（首次采集入口）', () => {
    const root = rootOf('recapture-valid')
    const fixtureDir = makeFixture(root, 'fixture-old')
    makePartition(root, {
      cookies: [{ host: '.feishu.cn', atMs: FUTURE }],
      localStorage: true,
    })
    const instancePartitionDir = resolveInstanceAuthPartitionDir(join(root, 'instance-907'))
    writeFileSync(join(instancePartitionDir, 'marker.txt'), 'instance-new', { mode: 0o600 })

    const outcome = recaptureAuthPartition(join(root, 'instance-907'), fixtureDir)
    expect(outcome.status).toBe('recaptured')
    expect(outcome.detail).toContain('最早过期')
    expect(readFileSync(join(fixtureDir, 'marker.txt'), 'utf8')).toBe('instance-new')
    // 新夹具保留整树内容（Local Storage 目录跟着拷过来，但它不是验活判据，只是分区的一部分）。
    expect(existsSync(join(fixtureDir, 'Local Storage'))).toBe(true)
    // 旧内容整体消失，夹具同层没有临时目录残留。
    expect(existsSync(join(fixtureDir, 'Network', 'Cookies'))).toBe(false)
    for (const entry of readdirSync(join(fixtureDir, '..'))) {
      expect(entry.includes('.tmp')).toBe(false)
    }
  })

  test('换名失败不破坏夹具现状：补位 rename 抛错时旧夹具换回原位、临时目录清掉', () => {
    const root = rootOf('recapture-rename-fails')
    const fixtureDir = makeFixture(root, 'fixture-original')
    makePartition(root, { cookies: [{ host: '.feishu.cn', atMs: FUTURE }] })
    const instancePartitionDir = resolveInstanceAuthPartitionDir(join(root, 'instance-907'))
    writeFileSync(join(instancePartitionDir, 'marker.txt'), 'instance-new', { mode: 0o600 })

    // 只让「临时目录补位」这一步失败（源名带 -new-），让位与回退走真 renameSync。
    const breakingRename = (from: string, to: string): void => {
      if (from.includes('-new-')) throw new Error('rename failed on purpose')
      renameSync(from, to)
    }
    try {
      recaptureAuthPartition(join(root, 'instance-907'), fixtureDir, { rename: breakingRename })
      expect.unreachable()
    } catch (error) {
      expect((error as Error).message).toBe('rename failed on purpose')
    }
    // 夹具维持调用前的现状，且没有 .tmp 残留。
    expect(readFileSync(join(fixtureDir, 'marker.txt'), 'utf8')).toBe('fixture-original')
    expect(readFileSync(join(fixtureDir, 'Network', 'Cookies'), 'utf8')).toBe('fixture=fixture-original\n')
    for (const entry of readdirSync(join(fixtureDir, '..'))) {
      expect(entry.includes('.tmp')).toBe(false)
    }
  })

  test('回采结果 JSON 不含 cookie 名与值（输出卫生）', () => {
    const root = rootOf('recapture-hygiene')
    const fixtureDir = makeFixture(root, 'fixture-original')
    makePartition(root, { cookies: [{ host: '.feishu.cn', atMs: FUTURE }] })
    const outcomes = [
      recaptureAuthPartition(join(root, 'instance-907'), fixtureDir),
      recaptureAuthPartition(join(root, 'instance-907'), fixtureDir),
    ]
    expect(JSON.stringify(outcomes)).not.toContain('DECOY-COOKIE-VALUE-7d3')
    expect(JSON.stringify(outcomes)).not.toContain('DECOY-COOKIE-NAME-3f1')
  })
})

describe('inspectFixtureAuthPartition（预检第 7 项共用；只报状态，永不阻塞）', () => {
  test('missing → 固定文案提示先采集；valid → 报最早过期时间；expired → 提示处置；unknown → 写明可能原因', () => {
    const root = rootOf('fixture-inspect')
    const missing = inspectFixtureAuthPartition({ identitiesDir: join(root, 'no-such') })
    expect(missing.status).toBe('missing')
    expect(missing.detail).toBe('无授权窗登录态夹具（首次使用先登录一次采集）')

    const validRoot = join(root, 'identities-valid')
    mkdirSync(resolveFixtureAuthPartitionDir(validRoot, 'feishu'), { recursive: true, mode: 0o700 })
    makeCookies(resolveFixtureAuthPartitionDir(validRoot, 'feishu'), [{ host: '.feishu.cn', atMs: FUTURE }])
    const valid = inspectFixtureAuthPartition({ identitiesDir: validRoot })
    expect(valid.status).toBe('valid')
    expect(valid.detail).toContain('最早过期')
    expect(valid.detail).toContain(new Date(FUTURE).toISOString())

    const expiredRoot = join(root, 'identities-expired')
    mkdirSync(resolveFixtureAuthPartitionDir(expiredRoot, 'feishu'), { recursive: true, mode: 0o700 })
    makeCookies(resolveFixtureAuthPartitionDir(expiredRoot, 'feishu'), [{ host: '.feishu.cn', atMs: PAST }])
    const expired = inspectFixtureAuthPartition({ identitiesDir: expiredRoot })
    expect(expired.status).toBe('expired')
    expect(expired.detail).toContain('已过期')
    expect(expired.detail).toContain('重新登录一次')
    expect(expired.detail).toContain('只影响需要授权窗登录态的旅程')

    const unknownRoot = join(root, 'identities-unknown')
    mkdirSync(resolveFixtureAuthPartitionDir(unknownRoot, 'feishu'), { recursive: true, mode: 0o700 })
    const unknown = inspectFixtureAuthPartition({ identitiesDir: unknownRoot })
    expect(unknown.status).toBe('unknown')
    expect(unknown.detail).toContain('读不出判据')
    expect(unknown.detail).toContain('Electron 版本差异')
    expect(unknown.detail).toContain('分区为空')
    // 夹具是普通目录没人占用，「分区正被占用」不再是可能原因（审查修正）。
    expect(unknown.detail).not.toContain('占用')

    for (const inspection of [missing, valid, expired, unknown]) {
      expect(JSON.stringify(inspection)).not.toContain('DECOY-COOKIE-VALUE-7d3')
      expect(inspection.notes.join('\n')).not.toContain('DECOY-COOKIE-NAME-3f1')
    }
  })
})
