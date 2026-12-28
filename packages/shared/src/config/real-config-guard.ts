/**
 * POO-579 U1 — 真实配置目录守卫（机器闸的判定与放行留痕核心）。
 *
 * 是什么：给「测试与发布检查不得碰真实配置目录」这一机器闸提供唯一的判定与
 * 留痕实现。三条链路都薄封装到本文件：
 *   1. scripts/test-support/isolate-config-dir.ts（bun test preload）——外部把
 *      `POLO_AI_CONFIG_DIR` 显式指到真实默认目录时拒绝（或放行留痕）；
 *   2. `packages/shared/src/config/paths.ts`——只在测试预载链路上
 *      （`POLO_AI_REAL_CONFIG_GUARD=1`，由 preload 设置）判定：测试进程解析到
 *      真实默认目录时立即抛错（放行则留痕）；
 *   3. 产品代码本身不调用本文件做任何强制——只被 1、2 在测试链路上拉起。
 *
 * 放行开关：`POLO_AI_ALLOW_REAL_CONFIG_DIR=1` 时判定命中不抛错，改为向
 * `<真实配置目录>/logs/config-guard-bypass.log` 追加一行 JSON 留痕（ISO 时间、
 * pid、argv0、reason）。留痕写在真实目录里是有意的：绕过闸就该在真实档案旁
 * 留下痕迹。
 *
 * 硬约束：本文件不得在模块顶层做任何 IO 或抛错——它会被 bun test preload
 * 拉进每个测试进程，也随 paths.ts 进产品包；顶层只有纯函数定义。
 *
 * 测试注入：对外函数的最后一个可选参数允许把「真实默认目录」「时间戳」等
 * 替换为替身（scripts/__tests__/isolate-config-dir.test.ts 用临时目录做判定
 * 单测，绝不真的指向本机 `~/.polo-ai`）。
 */
import { appendFileSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'

/** 放行开关：测试/验收确需用真实配置目录时显式设置（会留痕）。 */
export const ALLOW_REAL_CONFIG_DIR_ENV = 'POLO_AI_ALLOW_REAL_CONFIG_DIR'

/** preload 在测试进程 env 里设置的守卫标记；paths.ts 只在有标记时判定。 */
export const REAL_CONFIG_GUARD_ENV = 'POLO_AI_REAL_CONFIG_GUARD'

/** 留痕文件名：写在 `<真实配置目录>/logs/` 下。 */
export const BYPASS_LOG_FILE_NAME = 'config-guard-bypass.log'

/** 判定/留痕时允许注入替身的公共选项。 */
export interface GuardProbeOptions {
  /** 替身「真实默认配置目录」；默认 realDefaultConfigDir()。测试用临时目录。 */
  realDir?: string
  /** 替身环境（放行开关从这里读）；默认 process.env。测试用避免碰真实环境。 */
  env?: NodeJS.ProcessEnv
}

/** recordBypass 的注入选项。 */
export interface RecordBypassOptions extends GuardProbeOptions {
  /** 覆写留痕时间戳；默认 new Date()。 */
  timestamp?: Date
  /** 覆写留痕 pid；默认 process.pid。 */
  pid?: number
  /** 覆写留痕 argv0；默认 process.argv0。 */
  argv0?: string
}

/** preload/判定命中且未放行时抛出的错误；bootstrap 据此打印并 exit(1)。 */
export class RealConfigDirGuardError extends Error {}

/** 真实默认配置目录（与 paths.ts 同规则）：不读 POLO_AI_CONFIG_DIR。 */
export function realDefaultConfigDir(): string {
  return join(homedir(), '.polo-ai')
}

/**
 * 把路径归一化到「存在的最深祖先的 realpath + 其余字面段」：
 * - realpathSync 解析符号链接与 macOS 的 /var→/private/var；
 * - 路径本身不存在（典型：~/.polo-ai 还没建过）时逐级上溯到存在的祖先做
 *   realpath，再把剩下的段按原名拼回去，仍能对齐两种写法。
 */
function canonicalPath(path: string): string {
  let tail: string[] = []
  let current = path
  for (;;) {
    try {
      return join(realpathSync(current), ...tail)
    } catch {
      const parent = dirname(current)
      if (parent === current) {
        // 到根都不存在：退回字面路径（裸字符串比较兜底）。
        return join(path)
      }
      tail.unshift(basename(current))
      current = parent
    }
  }
}

/**
 * dir 是否命中真实默认配置目录：与 realDir（默认本机真实默认目录）realpath
 * 归一化后比较，命中目录本身或其内部都算（指到 `~/.polo-ai/x` 同样会碰真实
 * 档案）。
 */
export function isRealDefaultConfigDir(dir: string, options: GuardProbeOptions = {}): boolean {
  if (typeof dir !== 'string' || dir.length === 0) {
    return false
  }
  const realDir = options.realDir ?? realDefaultConfigDir()
  const dirCanonical = canonicalPath(dir)
  const realCanonical = canonicalPath(realDir)
  return dirCanonical === realCanonical || dirCanonical.startsWith(realCanonical + sep)
}

/** 放行开关判断：仅 `POLO_AI_ALLOW_REAL_CONFIG_DIR=1` 视为放行。 */
export function guardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ALLOW_REAL_CONFIG_DIR_ENV] === '1'
}

/**
 * 放行留痕：向 `<真实配置目录>/logs/config-guard-bypass.log` 追加一行 JSON
 * （time=ISO、pid、argv0、reason），logs 目录不存在先 mkdir -p。best-effort：
 * 留痕失败只吞掉，不反噬调用方（守卫的强制力在抛错，留痕是审计线索）。
 */
export function recordBypass(reason: string, options: RecordBypassOptions = {}): void {
  try {
    const realDir = options.realDir ?? realDefaultConfigDir()
    const logsDir = join(realDir, 'logs')
    mkdirSync(logsDir, { recursive: true })
    const entry = {
      time: (options.timestamp ?? new Date()).toISOString(),
      pid: options.pid ?? process.pid,
      argv0: options.argv0 ?? process.argv0 ?? '',
      reason,
    }
    appendFileSync(join(logsDir, BYPASS_LOG_FILE_NAME), `${JSON.stringify(entry)}\n`)
  } catch {
    // 留痕失败忽略（见上）。
  }
}

/**
 * 判定核心（三条链路共用的薄核心）：dir 命中真实默认目录时——
 * - 放行开关开：recordBypass(bypassReason) 后返回（放行）；
 * - 未放行：抛 buildError(dir)。
 * 未命中时什么都不做。
 */
export function enforceRealConfigDirGuard(
  dir: string,
  bypassReason: string,
  buildError: (hitDir: string) => Error,
  options: RecordBypassOptions = {},
): void {
  if (!isRealDefaultConfigDir(dir, options)) {
    return
  }
  if (guardEnabled(options.env)) {
    recordBypass(bypassReason, options)
    return
  }
  throw buildError(dir)
}

/**
 * 命中即抛错（错误信息含 where 与目录、放行开关名）；放行开关打开时不抛错、
 * 以 `env:<where>` 为 reason 留痕。
 */
export function assertNotRealConfigDir(dir: string, where: string, options: RecordBypassOptions = {}): void {
  enforceRealConfigDirGuard(
    dir,
    `env:${where}`,
    hit => new Error(
      [
        `测试/预载环境禁止使用真实配置目录：${where} → ${hit}`,
        `放行方式：${ALLOW_REAL_CONFIG_DIR_ENV}=1（写入留痕后放行，见 logs/${BYPASS_LOG_FILE_NAME}）`,
      ].join('\n'),
    ),
    options,
  )
}

/**
 * 测试进程闸（paths.ts 在 POLO_AI_REAL_CONFIG_GUARD=1 时调用）：命中未放行即
 * 抛错，放行以 `paths:CONFIG_DIR` 为 reason 留痕。
 */
export function assertTestProcessConfigDir(dir: string, options: RecordBypassOptions = {}): void {
  enforceRealConfigDirGuard(
    dir,
    'paths:CONFIG_DIR',
    hit => new RealConfigDirGuardError(
      `测试进程禁止解析到真实配置目录：${hit}`
      + `（守卫标记 ${REAL_CONFIG_GUARD_ENV}=1；放行开关 ${ALLOW_REAL_CONFIG_DIR_ENV}=1，放行会留痕）`,
    ),
    options,
  )
}
