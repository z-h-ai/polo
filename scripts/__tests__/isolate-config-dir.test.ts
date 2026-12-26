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
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { isolateConfigDir, sweepStaleIsolatedConfigDirs } from '../test-support/isolate-config-dir'

const repoRoot = join(import.meta.dir, '..', '..')
const sourceConfigDefaults = join(repoRoot, 'apps', 'electron', 'resources', 'config-defaults.json')
const ISOLATED_PREFIX = 'polo-test-config-'
const HOUR_MS = 60 * 60 * 1000

const cleanupPaths: string[] = []

afterEach(() => {
  for (const path of cleanupPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true })
  }
})

/**
 * 入口对「别人显式设置的 POLO_AI_CONFIG_DIR」明确不干预；此时「由本入口创建」的
 * 断言不适用，第一条用例应跳过而不是误红。判定依据：当前值是存在目录、且真实
 * 路径的目录名带一次性前缀（即确实由 preload 创建）。
 */
const preloadedIsolatedConfigDir = (() => {
  const configured = process.env.POLO_AI_CONFIG_DIR
  if (typeof configured !== 'string' || configured.length === 0 || !existsSync(configured)) {
    return false
  }
  try {
    return basename(realpathSync(configured)).startsWith(ISOLATED_PREFIX)
  } catch {
    return false
  }
})()

describe('isolate-config-dir test entry', () => {
  it.skipIf(!preloadedIsolatedConfigDir)(
    'preload 已在测试进程生效：process.env 指向一次性目录并预置了逐字节相同的 config-defaults.json',
    () => {
      const configured = process.env.POLO_AI_CONFIG_DIR
      expect(typeof configured === 'string' && configured.length > 0).toBe(true)

      expect(existsSync(configured!)).toBe(true)
      const realDir = realpathSync(configured!)

      // 在 tmpdir 的真实路径之下，且目录名带一次性前缀（macOS 的 tmpdir 可能带 /private 前缀，比 realpath）。
      const realTmp = realpathSync(tmpdir())
      expect(realDir.startsWith(realTmp + sep)).toBe(true)
      expect(basename(realDir).startsWith(ISOLATED_PREFIX)).toBe(true)

      // 与 apps/electron/resources/config-defaults.json 逐字节相同。
      const copied = readFileSync(join(configured!, 'config-defaults.json'))
      const source = readFileSync(sourceConfigDefaults)
      expect(copied.equals(source)).toBe(true)

      // 不是本机真实 ~/.polo-ai，也不在它之下（只拿路径做比较，不访问其内容）。
      const realPoloAi = join(homedir(), '.polo-ai')
      expect(realDir === realPoloAi || realDir.startsWith(realPoloAi + sep)).toBe(false)
    },
  )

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

  it('env 未设时在私有沙箱 parentDir 下创建一次性目录并预置逐字节相同的 config-defaults.json', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'polo-isolate-sandbox-'))
    cleanupPaths.push(sandbox)
    const fakeEnv: NodeJS.ProcessEnv = {}

    isolateConfigDir(fakeEnv, { parentDir: sandbox })

    const created = fakeEnv.POLO_AI_CONFIG_DIR
    expect(typeof created === 'string' && created.length > 0).toBe(true)
    expect(existsSync(created!)).toBe(true)
    expect(dirname(created!)).toBe(sandbox)
    expect(basename(created!).startsWith(ISOLATED_PREFIX)).toBe(true)

    const copied = readFileSync(join(created!, 'config-defaults.json'))
    const source = readFileSync(sourceConfigDefaults)
    expect(copied.equals(source)).toBe(true)
  })

  it('清扫只删 24 小时前带前缀的真实目录，符号链接与不带前缀的一概不碰', () => {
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
})
