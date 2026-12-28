/**
 * bun test 公共入口（由根目录 bunfig.toml 的 [test] preload 加载）。
 *
 * 是什么：给每个测试单元——`--isolate` 下是每个测试文件、否则是每个进程——
 * 在导入任何业务模块之前，准备一个一次性的配置目录（每个测试单元各得一个
 * 新目录，环境变量不在测试文件之间共享），预置一份 `config-defaults.json`，
 * 写入属主文件（`.owner`，内容为当前进程 pid），再通过 `POLO_AI_CONFIG_DIR`
 * 指过去。一次全量门禁会产生上千个这样的目录，由后续清扫按节流回收、
 * 数量有上界。
 *
 * 为什么需要：业务代码在模块加载时就把配置目录定死——
 * 1. `packages/shared/src/config/paths.ts` 顶部：
 *    `CONFIG_DIR = process.env.POLO_AI_CONFIG_DIR || join(homedir(), '.polo-ai')`；
 * 2. 环境变量没设时，会话层单测会落到开发者本机真实的 `~/.polo-ai`
 *    （`storage.ts` 的 `loadConfigDefaults()` 要求那里已有 `config-defaults.json`；
 *    `config.json` 里的平台托管连接会把测试带进托管分支），
 *    导致这批测试随本机真实档案的状态变红变绿。
 *
 * 生效范围：只对从仓库根目录起的 `bun test` 生效（`[test] preload`；发版门禁
 * scripts/run-test-lanes.sh、scripts/run-isolated-tests.sh 都从根目录跑；从
 * packages/shared 起跑的测试经该目录 bunfig.toml 的同款接线生效，POO-551）。
 * 测试进程派生且继承父进程环境的子进程，会经由 `POLO_AI_CONFIG_DIR` 用到
 * 父进程的同一个一次性目录，除非调用方显式过滤了该变量；产品代码已统一
 * 跟随配置目录（POO-551），仅凭据迁移的旧位置有意保留（secure-storage.ts
 * 的 DEFAULT_CREDENTIALS_DIR）。
 *
 * 不干预原则：测试代码或跑测试的人自己设了 `POLO_AI_CONFIG_DIR` 时不做任何事
 * ——但有一个例外（POO-579 U1 机器闸）：那个值指向真实默认配置目录
 * `~/.polo-ai`（realpath 归一化，含其内部）时是硬失败——未放行则打印明确错误
 * 并 `process.exit(1)`，拒绝跑测试；放行开关 `POLO_AI_ALLOW_REAL_CONFIG_DIR=1`
 * 打开时向真实目录的 `logs/config-guard-bypass.log` 写一行留痕后放行。判定与
 * 留痕实现在 packages/shared/src/config/real-config-guard.ts，本脚本薄封装。
 *
 * 生命周期：实测 `bun test` 结束时不发 `exit`/`beforeExit`，靠不住退出钩子清理；
 * 每个一次性目录带 `.owner`（pid），由后续测试单元启动时的清扫按「属主是否
 * 还活着」回收（属主死后有 60 秒宽限，另有 7 天硬上限兜底），没有属主且
 * 超过 24 小时的目录按时间兜底删除（见 sweepStaleIsolatedConfigDirs）。
 *
 * 静默原则与例外：本模块平时不打印任何东西；除真实配置目录闸外的任何异常
 * 都在顶层被吞掉并退回原状（环境变量保持原样），绝不因入口自身的问题让测试
 * 进程跑不起来。真实配置目录闸是刻意安排的硬失败：命中即向 stderr 打印明确
 * 错误（哪个进程、哪个目录、怎么放行）并退出——这不是入口自身的问题，
 * 是闸该拦的事。
 *
 * 子进程标记：preload 顶层在 bootstrap 之后设置
 * `POLO_AI_REAL_CONFIG_GUARD=1`（必须先于任何子进程创建；preload 先于一切
 * 测试代码执行，天然满足）。fork/spawn 继承环境的测试子进程由此带上标记，
 * paths.ts 的测试进程闸（「测试进程禁止解析到真实配置目录」）才能在
 * 手写子进程环境、隔离变量被过滤掉的场合兜底生效（POO-579 漏洞 ②）。
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RealConfigDirGuardError,
  enforceRealConfigDirGuard,
  setRejectLogDir,
  REAL_CONFIG_GUARD_ENV,
} from '../../packages/shared/src/config/real-config-guard.ts'

/** 一次性配置目录的前缀，也用于清扫识别。 */
const ISOLATED_CONFIG_DIR_PREFIX = 'polo-test-config-'

/** 一次性目录内的属主文件名：内容为创建该目录的进程 pid。 */
const OWNER_FILE_NAME = '.owner'

/** 无属主目录的兜底回收阈值：修改时间早于 24 小时。 */
const STALE_ISOLATED_CONFIG_DIR_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** 机器级清扫节流：同一个 tmpdir 距今不足 60 秒扫过就不再扫。 */
const SWEEP_THROTTLE_MS = 60 * 1000

/**
 * 属主死亡后的宽限期：属主 pid 已不存活时，目录修改时间距 now 超过该值才删。
 * 测试派生的子进程可能继承父进程的这个目录、又比父进程活得久，给它一点缓冲；
 * 目录 mtime 在目录内增删条目时会更新，刚还在动的目录不会落进宽限之外。
 */
const DEAD_OWNER_ISOLATED_CONFIG_DIR_GRACE_MS = 60 * 1000

/**
 * 硬上限：不论属主是否存活，目录修改时间早于该值一律删。防止某些平台
 * kill(pid, 0) 对不存在的 pid 不返回 ESRCH、或 pid 被常驻进程复用，
 * 使存活判断永远报「存活」、目录永远不被回收。
 */
const ISOLATED_CONFIG_DIR_HARD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** 清扫节流的时间戳文件名，写在被清扫的目录（默认 tmpdir）根下；普通文件，清扫自己会跳过。 */
const SWEEP_STAMP_FILE_NAME = 'polo-test-config-sweep-stamp'

export interface IsolateConfigDirOptions {
  /** config-defaults.json 源文件路径；默认按本文件位置定位仓库根下的 apps/electron/resources/config-defaults.json。 */
  configDefaultsSourcePath?: string
  /** mkdtemp 的父目录；默认 os.tmpdir()。 */
  parentDir?: string
  /** 测试注入的替身「真实默认配置目录」；真实配置目录闸用它与 env 值比对，默认本机真实默认目录。 */
  realConfigDirProbe?: string
}

/** 本文件在 scripts/test-support/ 下，仓库根是上两级。 */
function repoRoot(): string {
  return join(import.meta.dir, '..', '..')
}

/** 默认的「pid 是否存活」判断：kill(pid, 0)；ESRCH 视为不存活，其它错误按存活处理（保守不删）。 */
function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH'
  }
}

/** 读取目录的属主 pid；文件缺失、不可读或内容不是正整数时返回 null。 */
function readOwnerPid(dir: string): number | null {
  try {
    const pid = Number(readFileSync(join(dir, OWNER_FILE_NAME), 'utf8').trim())
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/**
 * 给 env 设置一个一次性的测试配置目录，返回是否真的新建了目录。
 * - env.POLO_AI_CONFIG_DIR 已有非空值：真实配置目录闸放行（未命中或
 *   POLO_AI_ALLOW_REAL_CONFIG_DIR=1 放行留痕）后什么都不做返回 false；命中且
 *   未放行时抛 RealConfigDirGuardError（preload 顶层据此打印并 exit(1)）；
 * - 否则 mkdtemp 一个 `polo-test-config-` 目录、写入 `.owner`（当前 pid）、
 *   拷入 `config-defaults.json`，再把 env 指过去，返回 true；
 * - 预置失败（源缺失或不可读）：删掉刚建的目录并返回 false，环境变量保持原样
 *   （退回「和原来一样」的行为，不把测试指向一个空配置目录）。
 */
export function isolateConfigDir(env: NodeJS.ProcessEnv, options: IsolateConfigDirOptions = {}): boolean {
  const existing = env.POLO_AI_CONFIG_DIR
  if (typeof existing === 'string' && existing.length > 0) {
    // POO-579 U1：外部显式把 POLO_AI_CONFIG_DIR 指到真实默认目录（如
    // boot01/boot04 那样的用法）时由机器闸拒绝；放行则写留痕后照旧不干预。
    enforceRealConfigDirGuard(
      existing,
      'preload-explicit',
      hit => new RealConfigDirGuardError(
        `测试进程的 POLO_AI_CONFIG_DIR 指向真实配置目录：${hit}`
        + `（进程 pid=${process.pid} argv0=${process.argv0 ?? ''}；`
        + `放行方式：POLO_AI_ALLOW_REAL_CONFIG_DIR=1，放行会留痕）`,
      ),
      { realDir: options.realConfigDirProbe },
    )
    return false
  }

  const dir = mkdtempSync(join(options.parentDir ?? tmpdir(), ISOLATED_CONFIG_DIR_PREFIX))

  try {
    writeFileSync(join(dir, OWNER_FILE_NAME), String(process.pid))
  } catch {
    // 属主文件写失败：目录照常使用，清扫会按「无属主 + 24 小时」兜底回收。
  }

  const source = options.configDefaultsSourcePath
    ?? join(repoRoot(), 'apps', 'electron', 'resources', 'config-defaults.json')
  let preset = false
  try {
    if (existsSync(source) && statSync(source).isFile()) {
      copyFileSync(source, join(dir, 'config-defaults.json'))
      preset = true
    }
  } catch {
    // 源不可读等拷贝失败：与源缺失同样处理（见下）。
  }
  if (!preset) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 删失败留给清扫兜底；环境变量无论如何不动。
    }
    return false
  }

  env.POLO_AI_CONFIG_DIR = dir
  return true
}

/**
 * 清扫一次性配置目录：
 * - 只处理 listDir（默认 tmpdir）下名字以 `polo-test-config-` 开头的条目，
 *   类型判断用 lstatSync（不跟随符号链接），符号链接、普通文件一律跳过；
 * - 硬上限：修改时间早于 7 天的一律删，不论属主是否存活（见
 *   ISOLATED_CONFIG_DIR_HARD_MAX_AGE_MS）；
 * - 有 `.owner` 且能解析出正整数 pid：属主已不存活 → 修改时间距 now 已超过
 *   60 秒才删（见 DEAD_OWNER_ISOLATED_CONFIG_DIR_GRACE_MS）；存活 → 留
 *   （可能是正在跑的其它测试进程，或 pid 被复用）；
 * - 没有 `.owner`（缺失/不可读/解析不出）：修改时间不足 24 小时 → 留
 *   （可能是正在创建中的目录）；超过 24 小时 → 兜底删；
 * - 任何一项失败只跳过那一项；别的名字一概不碰。
 */
export function sweepStaleIsolatedConfigDirs(
  now: number,
  listDir: string = tmpdir(),
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): void {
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
      // 硬上限先判：即使存活判断失灵，目录最迟 7 天也会被回收。
      if (now - stat.mtimeMs >= ISOLATED_CONFIG_DIR_HARD_MAX_AGE_MS) {
        rmSync(fullPath, { recursive: true, force: true })
        continue
      }
      const ownerPid = readOwnerPid(fullPath)
      if (ownerPid !== null) {
        if (!isPidAlive(ownerPid) && now - stat.mtimeMs > DEAD_OWNER_ISOLATED_CONFIG_DIR_GRACE_MS) {
          rmSync(fullPath, { recursive: true, force: true })
        }
        continue
      }
      if (now - stat.mtimeMs >= STALE_ISOLATED_CONFIG_DIR_MAX_AGE_MS) {
        rmSync(fullPath, { recursive: true, force: true })
      }
    } catch {
      // 单项失败只跳过那一项。
    }
  }
}

/**
 * 带机器级节流的清扫入口（preload 顶层用）：同一个 tmpdir 距今不足 60 秒扫过
 * 就跳过——tmpdir 常有数万条目，一次 readdirSync 要几十到两百毫秒，全量门禁
 * 会起上千个测试单元。stamp 是普通文件，清扫按 lstat 跳过，不会误删自己；
 * 读写失败一律忽略（节流失灵只是多扫/少扫几次，不影响正确性）。
 * 返回本次是否真的扫了。
 */
export function sweepStaleIsolatedConfigDirsIfDue(now: number, listDir: string = tmpdir()): boolean {
  const stampPath = join(listDir, SWEEP_STAMP_FILE_NAME)
  try {
    const last = Number(readFileSync(stampPath, 'utf8').trim())
    if (Number.isFinite(last) && last >= 0 && now - last < SWEEP_THROTTLE_MS) {
      return false
    }
  } catch {
    // stamp 不可读（通常是不存在）：正常清扫。
  }
  sweepStaleIsolatedConfigDirs(now, listDir)
  try {
    writeFileSync(stampPath, String(now))
  } catch {
    // 写 stamp 失败忽略：只是下次多扫一次。
  }
  return true
}

/**
 * preload 顶层入口：只有真的新建了目录才触发节流清扫；除真实配置目录闸外的
 * 任何异常都吞掉，兜底后环境变量保持原样（退回「和原来一样」的行为）。
 * 真实配置目录闸（RealConfigDirGuardError）是刻意安排的硬失败：打印明确错误
 * 并退出，绝不退回「拿真实目录跑测试」的原状。
 */
function bootstrap(): boolean {
  let created = false
  try {
    created = isolateConfigDir(process.env)
    if (created) {
      sweepStaleIsolatedConfigDirsIfDue(Date.now())
      // POO-579 U1 复审条目 4：一次性目录建好后注册为拒绝留痕目标——此后本
      // 进程内任何真实目录拒绝（如测试中途的 assertNotRealConfigDir）除 stderr
      // 前缀行外，同内容追加一份到该目录的 guard-rejects.log。
      const dir = process.env.POLO_AI_CONFIG_DIR
      if (typeof dir === 'string' && dir.length > 0) {
        setRejectLogDir(dir)
      }
    }
  } catch (error) {
    if (error instanceof RealConfigDirGuardError) {
      // POO-579 U1：闸命中——说明哪个进程、哪个目录、怎么放行，然后拒绝跑。
      console.error(`[real-config-guard] 拒绝启动测试：${(error as Error).message}`)
      process.exit(1)
    }
    // 其余异常：隔离失败，环境变量保持原样。
  }
  return created
}

/** 仅当本模块顶层这次调用真的新建了一次性目录（即 preload 接线生效）时为 true。 */
export const entryCreatedIsolatedDir: boolean = bootstrap()

/**
 * POO-579 U1：子进程守卫标记。设置在 preload 顶层（先于任何测试代码与子进程
 * 创建），fork/spawn 继承环境的测试子进程由此带上标记，paths.ts 的测试进程
 * 闸才能在「手写子进程环境、隔离变量被过滤掉」的场合兜底生效。
 */
process.env[REAL_CONFIG_GUARD_ENV] = '1'
