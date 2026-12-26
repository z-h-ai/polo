/**
 * bun test 公共入口（由根目录 bunfig.toml 的 [test] preload 加载）。
 *
 * 是什么：给每个测试进程在导入任何业务模块之前，准备一个一次性的配置目录，
 * 并预置一份 `config-defaults.json`，然后通过 `POLO_AI_CONFIG_DIR` 指过去。
 *
 * 为什么需要：业务代码在模块加载时就把配置目录定死——
 * 1. `packages/shared/src/config/paths.ts` 顶部：
 *    `CONFIG_DIR = process.env.POLO_AI_CONFIG_DIR || join(homedir(), '.polo-ai')`；
 * 2. 环境变量没设时，会话层单测会落到开发者本机真实的 `~/.polo-ai`
 *    （`storage.ts` 的 `loadConfigDefaults()` 要求那里已有 `config-defaults.json`；
 *    `config.json` 里的平台托管连接会把测试带进托管分支），
 *    导致这批测试随本机真实档案的状态变红变绿。
 *
 * 生效范围：只对从仓库根目录起的 `bun test` 生效（`[test] preload`；
 * 发版门禁 scripts/run-test-lanes.sh、scripts/run-isolated-tests.sh 都从根目录跑）。
 * 其他入口（`bun run` 脚本、生产代码、仓库外 cwd 的子进程）不受影响。
 *
 * 不干预原则：测试代码或跑测试的人自己设了 `POLO_AI_CONFIG_DIR` 时不做任何事。
 *
 * 本模块必须静默：不打印任何东西；任何异常都在顶层被吞掉并退回原状
 * （环境变量保持原样），绝不因入口自身的问题让测试进程跑不起来。
 */
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 一次性配置目录的前缀，也用于过期清扫。 */
const ISOLATED_CONFIG_DIR_PREFIX = 'polo-test-config-'

/** 清扫阈值：修改时间早于 24 小时的一次性目录才算过期。 */
const STALE_ISOLATED_CONFIG_DIR_MAX_AGE_MS = 24 * 60 * 60 * 1000

export interface IsolateConfigDirOptions {
  /** config-defaults.json 源文件路径；默认按本文件位置定位仓库根下的 apps/electron/resources/config-defaults.json。 */
  configDefaultsSourcePath?: string
  /** mkdtemp 的父目录；默认 os.tmpdir()。 */
  parentDir?: string
}

/** 本文件在 scripts/test-support/ 下，仓库根是上两级。 */
function repoRoot(): string {
  return join(import.meta.dir, '..', '..')
}

/**
 * 给 env 设置一个一次性的测试配置目录。
 * - env.POLO_AI_CONFIG_DIR 已有非空值：什么都不做；
 * - 否则 mkdtemp 一个 `polo-test-config-` 目录，源文件存在时拷入 `config-defaults.json`
 *   （源缺失不抛错：照样设环境变量，只是不拷贝），再把 env 指过去，
 *   并登记进程退出时删除该目录（同步 rmSync，失败忽略）。
 */
export function isolateConfigDir(env: NodeJS.ProcessEnv, options: IsolateConfigDirOptions = {}): void {
  const existing = env.POLO_AI_CONFIG_DIR
  if (typeof existing === 'string' && existing.length > 0) {
    return
  }

  const dir = mkdtempSync(join(options.parentDir ?? tmpdir(), ISOLATED_CONFIG_DIR_PREFIX))

  const source = options.configDefaultsSourcePath
    ?? join(repoRoot(), 'apps', 'electron', 'resources', 'config-defaults.json')
  try {
    if (existsSync(source) && statSync(source).isFile()) {
      copyFileSync(source, join(dir, 'config-defaults.json'))
    }
  } catch {
    // 源不可读等拷贝失败：不致命，退化为「空的一次性配置目录」，环境变量照常生效。
  }

  try {
    process.once('exit', () => {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // 失败忽略：过期清扫会兜底删掉遗留目录。
      }
    })
  } catch {
    // 登记退出钩子失败忽略：目录留给清扫兜底。
  }

  env.POLO_AI_CONFIG_DIR = dir
}

/**
 * 清扫过期的一次性配置目录：只处理 listDir（默认 tmpdir）下名字以
 * `polo-test-config-` 开头、且修改时间早于 24 小时的目录，逐个删；
 * 类型判断用 lstatSync（不跟随符号链接），符号链接、普通文件一律跳过；
 * 任何一项失败只跳过那一项；别的名字一概不碰。
 */
export function sweepStaleIsolatedConfigDirs(now: number, listDir: string = tmpdir()): void {
  let entries: string[]
  try {
    entries = readdirSync(listDir)
  } catch {
    return
  }
  for (const name of entries) {
    if (!name.startsWith(ISOLATED_CONFIG_DIR_PREFIX)) {
      continue
    }
    const fullPath = join(listDir, name)
    try {
      const stat = lstatSync(fullPath)
      if (!stat.isDirectory()) {
        continue
      }
      if (now - stat.mtimeMs < STALE_ISOLATED_CONFIG_DIR_MAX_AGE_MS) {
        continue
      }
      rmSync(fullPath, { recursive: true, force: true })
    } catch {
      // 单项失败只跳过那一项。
    }
  }
}

// 模块顶层各执行一次；异常兜底，兜底后保持环境变量原样。
try {
  isolateConfigDir(process.env)
} catch {
  // 隔离失败：退回「和原来一样」的行为（环境变量保持原样）。
}
try {
  sweepStaleIsolatedConfigDirs(Date.now())
} catch {
  // 清扫失败忽略。
}
