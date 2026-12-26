import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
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

function listPrefixedConfigDirs(): string[] {
  return readdirSync(tmpdir())
    .filter((name) => name.startsWith(ISOLATED_PREFIX))
    .sort()
}

describe('isolate-config-dir test entry', () => {
  it('preload 已在测试进程生效：process.env 指向一次性目录并预置了逐字节相同的 config-defaults.json', () => {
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
  })

  it('env.POLO_AI_CONFIG_DIR 已有非空值时不干预：值不变，tmpdir 下也不新建一次性目录', () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'polo-isolate-keep-'))
    cleanupPaths.push(fakeDir)
    const fakeEnv: NodeJS.ProcessEnv = { POLO_AI_CONFIG_DIR: fakeDir }

    const before = listPrefixedConfigDirs()
    isolateConfigDir(fakeEnv)
    const after = listPrefixedConfigDirs()

    expect(fakeEnv.POLO_AI_CONFIG_DIR).toBe(fakeDir)
    expect(after).toEqual(before)
  })

  it('env 未设时创建一次性目录并预置逐字节相同的 config-defaults.json', () => {
    const fakeEnv: NodeJS.ProcessEnv = {}
    isolateConfigDir(fakeEnv)

    const created = fakeEnv.POLO_AI_CONFIG_DIR
    expect(typeof created === 'string' && created.length > 0).toBe(true)
    cleanupPaths.push(created!)

    expect(existsSync(created!)).toBe(true)
    const copied = readFileSync(join(created!, 'config-defaults.json'))
    const source = readFileSync(sourceConfigDefaults)
    expect(copied.equals(source)).toBe(true)
  })

  it('清扫只删 24 小时前带前缀的目录，其余一概不碰', () => {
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

    sweepStaleIsolatedConfigDirs(Date.now(), sandbox)

    expect(existsSync(stalePrefixed)).toBe(false)
    expect(existsSync(freshPrefixed)).toBe(true)
    expect(existsSync(staleOther)).toBe(true)
  })
})
