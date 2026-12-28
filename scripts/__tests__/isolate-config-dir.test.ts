import { afterEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import {
  ALLOW_REAL_CONFIG_DIR_ENV,
  RealConfigDirGuardError,
  assertNotRealConfigDir,
  assertTestProcessConfigDir,
  guardEnabled,
  isRealDefaultConfigDir,
  recordBypass,
  BYPASS_LOG_FILE_NAME,
} from '../../packages/shared/src/config/real-config-guard.ts'

// 先抓「本测试文件被加载时」的环境状态，再动态导入被测模块：静态导入会把模块
// 求值提到一切语句之前——子目录裸跑（没有 preload）时模块会在导入瞬间自己建
// 目录，「入口是否先生效」就永远测不真（审查意见 B）。
const configDirAtTestFileLoad = process.env.POLO_AI_CONFIG_DIR
const {
  isolateConfigDir,
  sweepStaleIsolatedConfigDirs,
  sweepStaleIsolatedConfigDirsIfDue,
  entryCreatedIsolatedDir,
} = await import('../test-support/isolate-config-dir')

const repoRoot = join(import.meta.dir, '..', '..')
const sourceConfigDefaults = join(repoRoot, 'apps', 'electron', 'resources', 'config-defaults.json')
const ISOLATED_PREFIX = 'polo-test-config-'
const OWNER_FILE_NAME = '.owner'
const SWEEP_STAMP_FILE_NAME = 'polo-test-config-sweep-stamp'
const HOUR_MS = 60 * 60 * 1000

/**
 * 仅当「外部显式设置了 POLO_AI_CONFIG_DIR、且那个目录不是本入口建的」（没有
 * .owner 属主文件）时跳过第一条；是不是入口建的目录看 .owner 存在与否，不靠目录名猜。
 */
const externallyConfigured = (() => {
  const configured = configDirAtTestFileLoad
  if (typeof configured !== 'string' || configured.length === 0) {
    return false
  }
  return !existsSync(join(configured, OWNER_FILE_NAME))
})()

const cleanupPaths: string[] = []

afterEach(() => {
  for (const path of cleanupPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true })
  }
})

function writeOwner(dir: string, pid: string | number): void {
  writeFileSync(join(dir, OWNER_FILE_NAME), String(pid))
}

/** 把目录 mtime 拨到 61 秒前——落在模块内「属主死亡 60 秒宽限」之外。 */
function setMtimeOutsideDeadOwnerGrace(dir: string, now: number): void {
  const outside = new Date(now - 61 * 1000)
  utimesSync(dir, outside, outside)
}

describe('isolate-config-dir test entry', () => {
  it.skipIf(externallyConfigured)(
    'preload 已在测试进程生效：env 在测试文件加载前就指向入口建的一次性目录，且预置了逐字节相同的 config-defaults.json',
    () => {
      // 入口必须先于本测试文件生效（preload 接线）：从子目录裸跑、或根
      // bunfig.toml 的 [test] preload 被删时，这里必须红。
      expect(
        configDirAtTestFileLoad,
        'bun test 公共入口没有先生效：应从仓库根目录跑，根 bunfig.toml 的 [test] preload',
      ).toBeTypeOf('string')
      expect(
        entryCreatedIsolatedDir,
        'bun test 公共入口没有先生效：应从仓库根目录跑，根 bunfig.toml 的 [test] preload',
      ).toBe(true)

      const configured = configDirAtTestFileLoad as string
      expect(existsSync(join(configured, OWNER_FILE_NAME))).toBe(true)

      expect(existsSync(configured)).toBe(true)
      const realDir = realpathSync(configured)

      // 在 tmpdir 的真实路径之下，且目录名带一次性前缀（macOS 的 tmpdir 可能带 /private 前缀，比 realpath）。
      const realTmp = realpathSync(tmpdir())
      expect(realDir.startsWith(realTmp + sep)).toBe(true)
      expect(basename(realDir).startsWith(ISOLATED_PREFIX)).toBe(true)

      // 与 apps/electron/resources/config-defaults.json 逐字节相同。
      const copied = readFileSync(join(configured, 'config-defaults.json'))
      const source = readFileSync(sourceConfigDefaults)
      expect(copied.equals(source)).toBe(true)

      // 不是本机真实 ~/.polo-ai，也不在它之下（只拿路径做比较，不访问其内容）。
      const realPoloAi = join(homedir(), '.polo-ai')
      expect(realDir === realPoloAi || realDir.startsWith(realPoloAi + sep)).toBe(false)
    },
  )

  it('packages/shared/bunfig.toml 的 [test] preload 静态接线到公共入口（从这个目录起跑也经过隔离）', () => {
    // POO-551：validate:dev / test:shared:* 等从 packages/shared 起跑的测试也要
    // 经过仓库根同款测试入口，否则会读本机真实的 ~/.polo-ai。静态断言接线存在。
    const sharedBunfigPath = join(repoRoot, 'packages', 'shared', 'bunfig.toml')
    expect(existsSync(sharedBunfigPath), 'packages/shared/bunfig.toml 不存在').toBe(true)
    const bunfig = readFileSync(sharedBunfigPath, 'utf8')
    expect(bunfig).toContain('[test]')
    expect(
      bunfig.includes('preload = ["../../scripts/test-support/isolate-config-dir.ts"]'),
      'packages/shared/bunfig.toml 的 [test] preload 没有指向 ../../scripts/test-support/isolate-config-dir.ts',
    ).toBe(true)
  })

  it('env.POLO_AI_CONFIG_DIR 已有非空值时不干预：值不变，私有沙箱 parentDir 里不新建任何目录', () => {
    // 用私有沙箱作 parentDir，避免发版泳道并行起多个 bun test 进程时
    // 扫真实 tmpdir 误把别的进程的一次性目录算到自己头上（并发假红）。
    const sandbox = mkdtempSync(join(tmpdir(), 'polo-isolate-sandbox-'))
    cleanupPaths.push(sandbox)
    const presetDir = mkdtempSync(join(tmpdir(), 'polo-isolate-preset-'))
    cleanupPaths.push(presetDir)
    const fakeEnv: NodeJS.ProcessEnv = { POLO_AI_CONFIG_DIR: presetDir }

    isolateConfigDir(fakeEnv, { parentDir: sandbox })

    expect(fakeEnv.POLO_AI_CONFIG_DIR).toBe(presetDir)
    expect(readdirSync(sandbox)).toEqual([])
  })

  it('env 未设时在私有沙箱 parentDir 下创建一次性目录（带 .owner 属主文件）并预置逐字节相同的 config-defaults.json', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'polo-isolate-sandbox-'))
    cleanupPaths.push(sandbox)
    const fakeEnv: NodeJS.ProcessEnv = {}

    isolateConfigDir(fakeEnv, { parentDir: sandbox })

    const created = fakeEnv.POLO_AI_CONFIG_DIR
    expect(typeof created === 'string' && created.length > 0).toBe(true)
    expect(existsSync(created!)).toBe(true)
    expect(dirname(created!)).toBe(sandbox)
    expect(basename(created!).startsWith(ISOLATED_PREFIX)).toBe(true)
    expect(existsSync(join(created!, OWNER_FILE_NAME))).toBe(true)
    expect(readFileSync(join(created!, OWNER_FILE_NAME), 'utf8')).toBe(String(process.pid))

    const copied = readFileSync(join(created!, 'config-defaults.json'))
    const source = readFileSync(sourceConfigDefaults)
    expect(copied.equals(source)).toBe(true)
  })

  it('预置失败（源缺失）退回原状：env 保持未设，不留任何目录', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'polo-isolate-nosource-'))
    cleanupPaths.push(sandbox)
    const fakeEnv: NodeJS.ProcessEnv = {}

    isolateConfigDir(fakeEnv, {
      parentDir: sandbox,
      configDefaultsSourcePath: join(sandbox, 'missing-config-defaults.json'),
    })

    expect(fakeEnv.POLO_AI_CONFIG_DIR).toBeUndefined()
    expect(readdirSync(sandbox)).toEqual([])
  })

  it('清扫：无属主按 24 小时兜底，符号链接与不带前缀的一概不碰', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'polo-sweep-sandbox-'))
    cleanupPaths.push(sandbox)

    const staleTime = new Date(Date.now() - 25 * HOUR_MS)
    const stalePrefixed = join(sandbox, `${ISOLATED_PREFIX}stale`)
    const freshPrefixed = join(sandbox, `${ISOLATED_PREFIX}fresh`)
    const staleOther = join(sandbox, 'polo-other-stale')
    for (const dir of [stalePrefixed, freshPrefixed, staleOther]) {
      mkdirSync(dir)
    }
    utimesSync(stalePrefixed, staleTime, staleTime)
    utimesSync(staleOther, staleTime, staleTime)

    // 名字带前缀、mtime 也拨到 25 小时前的符号链接，指向沙箱外的真实目录：
    // 清扫不跟随符号链接，链接与目标都必须原样保留。
    const outsideTarget = mkdtempSync(join(tmpdir(), 'polo-sweep-target-'))
    cleanupPaths.push(outsideTarget)
    const staleSymlink = join(sandbox, `${ISOLATED_PREFIX}stale-link`)
    symlinkSync(outsideTarget, staleSymlink, 'dir')
    lutimesSync(staleSymlink, staleTime, staleTime)

    sweepStaleIsolatedConfigDirs(Date.now(), sandbox)

    expect(existsSync(stalePrefixed)).toBe(false)
    expect(existsSync(freshPrefixed)).toBe(true)
    expect(existsSync(staleOther)).toBe(true)
    expect(lstatSync(staleSymlink).isSymbolicLink()).toBe(true)
    expect(realpathSync(staleSymlink)).toBe(realpathSync(outsideTarget))
    expect(existsSync(outsideTarget)).toBe(true)
  })

  it('清扫：有属主按属主是否存活回收（默认谓词走真实 kill(pid, 0)）', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'polo-sweep-owner-'))
    cleanupPaths.push(sandbox)

    const deadPidDir = join(sandbox, `${ISOLATED_PREFIX}dead-pid`)
    const alivePidDir = join(sandbox, `${ISOLATED_PREFIX}alive-pid`)
    mkdirSync(deadPidDir)
    mkdirSync(alivePidDir)
    // 超出任何真实 pid 上限的编号，默认谓词下必然 ESRCH（进程不存在）。
    writeOwner(deadPidDir, 999_999_999)
    writeOwner(alivePidDir, process.pid)
    // mtime 拨到 60 秒属主死亡宽限之外：属主已死仍会被回收。
    setMtimeOutsideDeadOwnerGrace(deadPidDir, Date.now())

    sweepStaleIsolatedConfigDirs(Date.now(), sandbox)

    expect(existsSync(deadPidDir)).toBe(false)
    expect(existsSync(alivePidDir)).toBe(true)
  })

  it('清扫：属主存活优先于目录年龄；属主死后有 60 秒宽限；属主解析失败按无属主兜底', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'polo-sweep-owner2-'))
    cleanupPaths.push(sandbox)

    const staleTime = new Date(Date.now() - 25 * HOUR_MS)
    const aliveLong = join(sandbox, `${ISOLATED_PREFIX}alive-long`)
    const deadFresh = join(sandbox, `${ISOLATED_PREFIX}dead-fresh`)
    const garbageOwner = join(sandbox, `${ISOLATED_PREFIX}garbage-owner`)
    for (const dir of [aliveLong, deadFresh, garbageOwner]) {
      mkdirSync(dir)
    }
    writeOwner(aliveLong, 1)
    writeOwner(deadFresh, 2)
    writeOwner(garbageOwner, 'not-a-pid')
    utimesSync(aliveLong, staleTime, staleTime)

    // 属主存活 → 即使目录已 25 小时也保留（可能是在跑的测试进程，或 pid 被复用）。
    sweepStaleIsolatedConfigDirs(Date.now(), sandbox, () => true)
    expect(existsSync(aliveLong)).toBe(true)

    // 属主不存活但目录刚建（mtime 不足 60 秒宽限）→ 留：测试派生的子进程
    // 可能继承父进程的这个目录、又比父进程活得久，给一点缓冲。
    sweepStaleIsolatedConfigDirs(Date.now(), sandbox, () => false)
    expect(existsSync(deadFresh)).toBe(true)

    // 宽限之外（mtime 拨到 61 秒前）→ 属主死 → 删。
    setMtimeOutsideDeadOwnerGrace(deadFresh, Date.now())
    sweepStaleIsolatedConfigDirs(Date.now(), sandbox, () => false)
    expect(existsSync(deadFresh)).toBe(false)

    // 属主文件解析不出正整数 → 按无属主走时间兜底 → 未满 24 小时 → 留。
    expect(existsSync(garbageOwner)).toBe(true)
  })

  it('清扫：7 天硬上限——属主存活但目录修改时间在 8 天前也删', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'polo-sweep-hardcap-'))
    cleanupPaths.push(sandbox)

    const aliveEightDays = join(sandbox, `${ISOLATED_PREFIX}alive-8d`)
    mkdirSync(aliveEightDays)
    writeOwner(aliveEightDays, 1)
    // mtime 拨到 8 天前：防止某些平台 kill(pid, 0) 对不存在的 pid 不返回
    // ESRCH、或 pid 被常驻进程复用导致存活误判、目录永远不被回收。
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * HOUR_MS)
    utimesSync(aliveEightDays, eightDaysAgo, eightDaysAgo)

    sweepStaleIsolatedConfigDirs(Date.now(), sandbox, () => true)

    expect(existsSync(aliveEightDays)).toBe(false)
  })

  it('清扫节流：stamp 距今不足 60 秒就跳过，stamp 缺失时恢复清扫并补写 stamp', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'polo-sweep-throttle-'))
    cleanupPaths.push(sandbox)

    const now = Date.now()
    const deadOwned = join(sandbox, `${ISOLATED_PREFIX}dead-owned`)
    mkdirSync(deadOwned)
    writeOwner(deadOwned, 999_999_999)
    // mtime 拨到 60 秒属主死亡宽限之外，恢复清扫后才能按「属主死」删掉它。
    setMtimeOutsideDeadOwnerGrace(deadOwned, now)
    const stampPath = join(sandbox, SWEEP_STAMP_FILE_NAME)
    writeFileSync(stampPath, String(now))

    expect(sweepStaleIsolatedConfigDirsIfDue(now, sandbox)).toBe(false)
    expect(existsSync(deadOwned)).toBe(true)
    expect(existsSync(stampPath)).toBe(true)

    rmSync(stampPath)
    expect(sweepStaleIsolatedConfigDirsIfDue(now, sandbox)).toBe(true)
    expect(existsSync(deadOwned)).toBe(false)
    expect(readFileSync(stampPath, 'utf8')).toBe(String(now))
  })

  it('preload 设置了子进程守卫标记 POLO_AI_REAL_CONFIG_GUARD=1（先于测试代码，继承环境的 fork/spawn 子进程会带上）', () => {
    // POO-579 U1：paths.ts 的测试进程闸只认这个标记；preload 顶层在 bootstrap
    // 之后、任何子进程创建之前设置。
    expect(process.env.POLO_AI_REAL_CONFIG_GUARD).toBe('1')
  })
})

/**
 * POO-579 U1：真实配置目录守卫（real-config-guard.ts）单测。
 * 一律用临时目录替身当「真实默认目录」（realDir 注入），绝不真的指向本机
 * `~/.polo-ai`；放行开关用注入 env 或有界还原的 process.env 改写。
 */
describe('real-config-guard (POO-579 U1)', () => {
  /** 替身「真实默认目录」：临时目录本身 + 其下的 .polo-ai 形态各测一次。 */
  function makeFakeRealDir(): string {
    const fake = mkdtempSync(join(tmpdir(), 'polo-real-config-guard-'))
    cleanupPaths.push(fake)
    return fake
  }

  it('isRealDefaultConfigDir：命中替身真实目录本身与其内部；无关目录、空值不命中', () => {
    const fakeReal = makeFakeRealDir()

    expect(isRealDefaultConfigDir(fakeReal, { realDir: fakeReal })).toBe(true)
    expect(isRealDefaultConfigDir(join(fakeReal, 'workspaces', 'a'), { realDir: fakeReal })).toBe(true)
    // 不存在也会被建出来的内部路径同样命中（判路径，不判存在）。
    expect(isRealDefaultConfigDir(join(fakeReal, 'not-created-yet'), { realDir: fakeReal })).toBe(true)

    const other = mkdtempSync(join(tmpdir(), 'polo-real-config-guard-other-'))
    cleanupPaths.push(other)
    expect(isRealDefaultConfigDir(other, { realDir: fakeReal })).toBe(false)
    expect(isRealDefaultConfigDir(join(tmpdir(), 'polo-test-config-somewhere'), { realDir: fakeReal })).toBe(false)
    expect(isRealDefaultConfigDir('', { realDir: fakeReal })).toBe(false)
  })

  it('isRealDefaultConfigDir：符号链接与 /var→/private/var 形态经 realpath 归一后仍命中', () => {
    const fakeReal = mkdtempSync(join(tmpdir(), 'polo-real-config-guard-symlink-'))
    cleanupPaths.push(fakeReal)
    // 直接在尚不存在的路径上建目录符号链接（mkdtemp 出来的空目录再 rmSync
    // 在 bun 上有 EFAULT 的坑，绕开）。
    const linked = join(tmpdir(), `polo-real-config-guard-link-${crypto.randomUUID()}`)
    symlinkSync(fakeReal, linked, 'dir')
    cleanupPaths.push(linked)

    expect(isRealDefaultConfigDir(linked, { realDir: fakeReal })).toBe(true)

    // macOS 的 mkdtemp 返回 /var/... 而 realpath 解析成 /private/var/...：
    // 两种形态必须判为同一目录（若本机 tmpdir 无符号链接、两种形态字面相等，
    // 上面 linked 用例已覆盖等价归一，这里跳过形态差断言）。
    const rawForm = mkdtempSync(join(tmpdir(), 'polo-real-config-guard-varform-'))
    cleanupPaths.push(rawForm)
    const realForm = realpathSync(rawForm)
    if (rawForm !== realForm) {
      expect(isRealDefaultConfigDir(rawForm, { realDir: realForm })).toBe(true)
    }
  })

  it('guardEnabled：仅 POLO_AI_ALLOW_REAL_CONFIG_DIR=1 视为放行；默认读 process.env', () => {
    expect(guardEnabled({})).toBe(false)
    expect(guardEnabled({ [ALLOW_REAL_CONFIG_DIR_ENV]: '0' })).toBe(false)
    expect(guardEnabled({ [ALLOW_REAL_CONFIG_DIR_ENV]: 'true' })).toBe(false)
    expect(guardEnabled({ [ALLOW_REAL_CONFIG_DIR_ENV]: '1' })).toBe(true)

    const previous = process.env[ALLOW_REAL_CONFIG_DIR_ENV]
    try {
      delete process.env[ALLOW_REAL_CONFIG_DIR_ENV]
      expect(guardEnabled()).toBe(false)
      process.env[ALLOW_REAL_CONFIG_DIR_ENV] = '1'
      expect(guardEnabled()).toBe(true)
    } finally {
      if (previous === undefined) delete process.env[ALLOW_REAL_CONFIG_DIR_ENV]
      else process.env[ALLOW_REAL_CONFIG_DIR_ENV] = previous
    }
  })

  it('assertTestProcessConfigDir：命中且未放行即抛错，错误信息含目录与放行开关名', () => {
    const fakeReal = makeFakeRealDir()
    const candidate = join(fakeReal, 'workspaces')

    expect(() => assertTestProcessConfigDir(candidate, { realDir: fakeReal, env: {} }))
      .toThrow(RealConfigDirGuardError)
    try {
      assertTestProcessConfigDir(candidate, { realDir: fakeReal, env: {} })
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain(candidate)
      expect(message).toContain('测试进程禁止解析到真实配置目录')
      expect(message).toContain(ALLOW_REAL_CONFIG_DIR_ENV)
    }

    // 未命中：不抛。
    expect(() => assertTestProcessConfigDir(join(tmpdir(), 'elsewhere'), { realDir: fakeReal, env: {} }))
      .not.toThrow()
  })

  it('assertTestProcessConfigDir：放行开关打开时不抛错，且 recordBypass 落到替身目录的 logs/', () => {
    const fakeReal = makeFakeRealDir()
    const bypassLog = join(fakeReal, 'logs', BYPASS_LOG_FILE_NAME)

    assertTestProcessConfigDir(fakeReal, { realDir: fakeReal, env: { [ALLOW_REAL_CONFIG_DIR_ENV]: '1' } })

    const lines = readFileSync(bypassLog, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(1)
    const entry = JSON.parse(lines[0]!) as { reason: string; time: string; pid: number; argv0: string }
    expect(entry.reason).toBe('paths:CONFIG_DIR')
    expect(entry.pid).toBe(process.pid)
    expect(Number.isNaN(Date.parse(entry.time))).toBe(false)
    expect(typeof entry.argv0).toBe('string')
  })

  it('assertNotRealConfigDir：命中未放行抛错（含 where 与目录）；放行时留痕 reason=env:<where>', () => {
    const fakeReal = makeFakeRealDir()

    expect(() => assertNotRealConfigDir(fakeReal, 'unit-where', { realDir: fakeReal, env: {} }))
      .toThrow(/unit-where/)
    try {
      assertNotRealConfigDir(fakeReal, 'unit-where', { realDir: fakeReal, env: {} })
    } catch (error) {
      expect((error as Error).message).toContain(fakeReal)
    }

    assertNotRealConfigDir(fakeReal, 'unit-where', {
      realDir: fakeReal,
      env: { [ALLOW_REAL_CONFIG_DIR_ENV]: '1' },
      timestamp: new Date(0),
      pid: 4242,
      argv0: 'guard-test',
    })
    const lines = readFileSync(join(fakeReal, 'logs', BYPASS_LOG_FILE_NAME), 'utf8').trim().split('\n')
    const entry = JSON.parse(lines[lines.length - 1]!) as { reason: string; time: string; pid: number; argv0: string }
    expect(entry.reason).toBe('env:unit-where')
    expect(entry.pid).toBe(4242)
    expect(entry.argv0).toBe('guard-test')
    expect(entry.time).toBe(new Date(0).toISOString())
  })

  it('recordBypass：多次放行各追加一行，不覆盖既有留痕', () => {
    const fakeReal = makeFakeRealDir()
    const bypassLog = join(fakeReal, 'logs', BYPASS_LOG_FILE_NAME)

    recordBypass('first', { realDir: fakeReal, pid: 1, argv0: 'a' })
    recordBypass('second', { realDir: fakeReal, pid: 2, argv0: 'b' })

    const lines = readFileSync(bypassLog, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect((JSON.parse(lines[0]!) as { reason: string }).reason).toBe('first')
    expect((JSON.parse(lines[1]!) as { reason: string }).reason).toBe('second')
  })

  it('isolateConfigDir：外部把 POLO_AI_CONFIG_DIR 预设为（替身）真实默认目录 → RealConfigDirGuardError，env 保持原值', () => {
    const fakeReal = makeFakeRealDir()
    const presetDir = join(fakeReal, 'workspaces')
    const sandbox = mkdtempSync(join(tmpdir(), 'polo-isolate-sandbox-'))
    cleanupPaths.push(sandbox)
    const fakeEnv: NodeJS.ProcessEnv = { POLO_AI_CONFIG_DIR: presetDir }
    // 放行开关必须在关的状态下测拒绝路径（机器上若已显式放行，这里临时关掉）。
    const previous = process.env[ALLOW_REAL_CONFIG_DIR_ENV]
    try {
      delete process.env[ALLOW_REAL_CONFIG_DIR_ENV]
      expect(() => isolateConfigDir(fakeEnv, { parentDir: sandbox, realConfigDirProbe: fakeReal }))
        .toThrow(RealConfigDirGuardError)
    } finally {
      if (previous === undefined) delete process.env[ALLOW_REAL_CONFIG_DIR_ENV]
      else process.env[ALLOW_REAL_CONFIG_DIR_ENV] = previous
    }
    // 拒绝路径不动 env、不建任何目录。
    expect(fakeEnv.POLO_AI_CONFIG_DIR).toBe(presetDir)
    expect(readdirSync(sandbox)).toEqual([])
    // 未放行：不留痕。
    expect(existsSync(join(fakeReal, 'logs', BYPASS_LOG_FILE_NAME))).toBe(false)
  })

  it('isolateConfigDir：放行开关打开 → 放行（返回 false、env 不变）且 recordBypass 以 preload-explicit 落到替身目录', () => {
    const fakeReal = makeFakeRealDir()
    const sandbox = mkdtempSync(join(tmpdir(), 'polo-isolate-sandbox-'))
    cleanupPaths.push(sandbox)
    const fakeEnv: NodeJS.ProcessEnv = { POLO_AI_CONFIG_DIR: fakeReal }
    const previous = process.env[ALLOW_REAL_CONFIG_DIR_ENV]
    try {
      process.env[ALLOW_REAL_CONFIG_DIR_ENV] = '1'
      const created = isolateConfigDir(fakeEnv, { parentDir: sandbox, realConfigDirProbe: fakeReal })
      expect(created).toBe(false)
      expect(fakeEnv.POLO_AI_CONFIG_DIR).toBe(fakeReal)
    } finally {
      if (previous === undefined) delete process.env[ALLOW_REAL_CONFIG_DIR_ENV]
      else process.env[ALLOW_REAL_CONFIG_DIR_ENV] = previous
    }

    const lines = readFileSync(join(fakeReal, 'logs', BYPASS_LOG_FILE_NAME), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(1)
    expect((JSON.parse(lines[0]!) as { reason: string }).reason).toBe('preload-explicit')
    expect(readdirSync(sandbox)).toEqual([])
  })
})
