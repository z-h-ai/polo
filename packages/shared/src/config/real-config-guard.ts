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
 * 留下痕迹。注意（POO-579 U1 复审）：放行开关只在门禁之外生效——发版门禁
 * （release-gate.sh）的沙箱是更强的闸，不读这个开关，沙箱内一律拒绝。
 *
 * 拒绝路径留痕（复审条目 4）：命中且未放行时，先向 stderr 打一行固定前缀
 * `POLO_CONFIG_GUARD_REJECT: <json>`（time、pid、argv0、dir、reason），若
 * preload 已建好一次性隔离目录（setRejectLogDir 注册），同内容追加一份到该
 * 目录的 guard-rejects.log——拒绝也要能事后追查。
 *
 * 硬约束：本文件不得在模块顶层做任何 IO 或抛错——它会被 bun test preload
 * 拉进每个测试进程，也随 paths.ts 进产品包；顶层只有纯函数定义。
 *
 * 测试注入：对外函数的最后一个可选参数允许把「真实默认目录」「时间戳」等
 * 替换为替身（scripts/__tests__/isolate-config-dir.test.ts 用临时目录做判定
 * 单测，绝不真的指向本机 `~/.polo-ai`）。
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'

/** 放行开关：测试/验收确需用真实配置目录时显式设置（会留痕）。 */
export const ALLOW_REAL_CONFIG_DIR_ENV = 'POLO_AI_ALLOW_REAL_CONFIG_DIR'

/** 拒绝路径的 stderr 固定前缀（POO-579 U1 复审：拒绝必须留痕，不静默）。 */
export const REJECT_STDERR_PREFIX = 'POLO_CONFIG_GUARD_REJECT:'

/** 放行留痕写失败时的 stderr 固定前缀（留痕失败也不静默丢）。 */
export const BYPASS_STDERR_PREFIX = 'POLO_CONFIG_GUARD_BYPASS:'

/** 隔离目录内拒绝留痕的文件名（一次性隔离目录已建好时同内容追加一份）。 */
export const REJECT_LOG_FILE_NAME = 'guard-rejects.log'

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

/**
 * passwd 数据库里的用户家目录（本进程内 memo 一次）。
 *
 * 为什么不直接用 os.homedir()/os.userInfo().homedir：两者在 Bun 1.3.14 上都
 * 跟随 `$HOME`（复审探针实测：`HOME=/tmp/fake bun -e` 时两者都返回
 * /tmp/fake；`env -u HOME` 才落回 passwd）——测试子进程被改写 HOME 时，
 * 以 $HOME 锚定的「真实目录」会把真实目录漏成替身（POO-579 U1 复审条目 1）。
 * 这里改锚 passwd 数据库：macOS 用 dscl，Linux 用 getent；都拿不到（Windows、
 * 命令缺失、异常）时退回 os.homedir()，语义退化为「跟随 $HOME」并接受。
 */
let cachedRealHome: { value: string } | null = null

function passwdHomeDir(): string {
  if (cachedRealHome) return cachedRealHome.value
  let home = ''
  try {
    if (process.platform === 'darwin') {
      const user = spawnSync('id', ['-un'], { encoding: 'utf8', timeout: 5000 })
      const name = user.status === 0 ? user.stdout.trim() : ''
      if (name.length > 0) {
        const read = spawnSync('dscl', ['.', '-read', `/Users/${name}`, 'NFSHomeDirectory'], { encoding: 'utf8', timeout: 5000 })
        const matched = read.status === 0 ? read.stdout.match(/NFSHomeDirectory:\s*(\S+)/) : null
        if (matched) home = matched[1] ?? ''
      }
    } else if (process.platform !== 'win32') {
      const uid = typeof process.getuid === 'function' ? process.getuid() : -1
      if (uid >= 0) {
        const read = spawnSync('getent', ['passwd', String(uid)], { encoding: 'utf8', timeout: 5000 })
        if (read.status === 0) {
          const fields = read.stdout.trim().split(':')
          home = fields[5] ?? ''
        }
      }
    }
  } catch {
    // 任何异常都走下面的回退。
  }
  if (home.length === 0) home = homedir()
  cachedRealHome = { value: home }
  return home
}

/** 真实默认配置目录（与 paths.ts 的守卫分支同源）：不读 POLO_AI_CONFIG_DIR，不跟随 $HOME。 */
export function realDefaultConfigDir(): string {
  return join(passwdHomeDir(), '.polo-ai')
}

interface CanonicalPathDetail {
  canonical: string
  /** realpathSync 对路径本身一次成功（未走上溯回退）时为 true。 */
  fullyResolved: boolean
  /** 解析过程中出现过 EPERM/EACCES（典型：沙箱 deny）时为 true。 */
  denied: boolean
}

/**
 * 把路径归一化到「存在的最深祖先的 realpath + 其余字面段」：
 * - realpathSync 解析符号链接与 macOS 的 /var→/private/var；
 * - 路径本身不存在或不可读（典型：~/.polo-ai 还没建过、或沙箱 deny）时逐级
 *   上溯到可读的祖先做 realpath，再把剩下的段按原名拼回去，仍能对齐两种写法；
 * - 附带解析质量标记（fullyResolved/denied），供命中判定决定是否需要回退到
 *   全量解析真实目录（见 isRealDefaultConfigDir）。
 */
function canonicalPathDetail(path: string): CanonicalPathDetail {
  let tail: string[] = []
  let current = path
  let denied = false
  for (;;) {
    try {
      return { canonical: join(realpathSync(current), ...tail), fullyResolved: tail.length === 0, denied }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'EPERM' || code === 'EACCES') denied = true
      const parent = dirname(current)
      if (parent === current) {
        // 到根都不存在：退回字面路径（裸字符串比较兜底）。
        return { canonical: join(path), fullyResolved: false, denied }
      }
      tail.unshift(basename(current))
      current = parent
    }
  }
}

/**
 * dir 是否命中真实默认配置目录：与 realDir（默认本机真实默认目录）归一化后
 * 比较，命中目录本身或其内部都算（指到 `~/.polo-ai/x` 同样会碰真实档案）。
 *
 * 判定顺序刻意安排为「沙箱内零触碰」：发版门禁把三步跑在 deny 读写真实目录
 * 的 sandbox-exec 里，而 log show 审计要求门禁窗口内零 deny 条目——守卫自身
 * 的判定绝不能为了比较去打开真实目录（否则每个测试进程都会留下一条 deny，
 * 审计永远红）。因此分四步：
 * 1. 字面命中先行：候选与真实目录（或其字面内部路径）逐字符串比较即命中时
 *    直接返回 true——最常见形态（候选就是 realDefaultConfigDir() 或其字面子
 *    路径）全程零系统调用，连候选侧的 realpath 都不做（候选恰为真实目录时，
 *    对它做 realpath 就是访问真实目录，会在沙箱里留下 deny）。
 * 2. 快路径归一：真实侧只用「家目录 realpath + 字面 .polo-ai 尾段」（家目录
 *    本身可读，不碰 .polo-ai）；候选侧此时才做全量 realpath 归一并比较。
 * 3. 快路径未命中且候选侧 realpath 一次成功（未被拦过）→ 未命中是决定性的，
 *    直接返回 false，不产生任何对真实目录的触碰。
 * 4. 仅当候选侧解析曾被 EPERM/EACCES 拦下、且仍未命中时，才回退到全量解析
 *    真实侧比对（此时本进程已经产生过涉候选路径的 deny，多这一次不改变审计
 *    结论——候选经符号链接绕进真实目录本来就该让门禁变红）。
 *
 * 已知盲区（有意接受，发版门禁的 deny 层与审计兜底）：本机 `~/.polo-ai`
 * 本身是符号链接时，真实侧不解析链接本体；指向解析目标的候选在守卫层漏判，
 * 但 release-gate.sh 的 deny profile 用 pwd -P 解析后的目标构造，真实访问
 * 仍会被沙箱拦下并进审计。
 */
export function isRealDefaultConfigDir(dir: string, options: GuardProbeOptions = {}): boolean {
  if (typeof dir !== 'string' || dir.length === 0) {
    return false
  }
  const realDir = options.realDir ?? realDefaultConfigDir()
  // 1. 字面命中先行（零触碰）：覆盖候选就是真实目录或其字面内部路径的形态。
  if (dir === realDir || dir.startsWith(realDir + sep)) {
    return true
  }
  // 2. 快路径归一：真实侧不碰 .polo-ai 本体，候选侧全量 realpath。
  const realCanonical = join(canonicalPathDetail(dirname(realDir)).canonical, basename(realDir))
  const dirDetail = canonicalPathDetail(dir)
  if (dirDetail.canonical === realCanonical || dirDetail.canonical.startsWith(realCanonical + sep)) {
    return true
  }
  // 3. 候选侧完整解析（未被沙箱/权限拦过）→ 未命中是决定性的。
  if (dirDetail.fullyResolved && !dirDetail.denied) {
    return false
  }
  // 4. 候选侧解析被拒：退回全量解析真实侧比对。
  const realFull = canonicalPathDetail(realDir).canonical
  return realFull === dirDetail.canonical || dirDetail.canonical.startsWith(realFull + sep)
}

/** 放行开关判断：仅 `POLO_AI_ALLOW_REAL_CONFIG_DIR=1` 视为放行。 */
export function guardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ALLOW_REAL_CONFIG_DIR_ENV] === '1'
}

/**
 * 放行留痕：向 `<真实配置目录>/logs/config-guard-bypass.log` 追加一行 JSON
 * （time=ISO、pid、argv0、reason），logs 目录不存在先 mkdir -p。写失败不静默
 * 丢：同一行 JSON 以固定前缀 `POLO_CONFIG_GUARD_BYPASS:` 打到 stderr 留痕
 * （POO-579 U1 复审条目 3）。best-effort：留痕失败不反噬调用方（守卫的强制力
 * 在抛错，留痕是审计线索）。
 */
export function recordBypass(reason: string, options: RecordBypassOptions = {}): void {
  const entry = {
    time: (options.timestamp ?? new Date()).toISOString(),
    pid: options.pid ?? process.pid,
    argv0: options.argv0 ?? process.argv0 ?? '',
    reason,
  }
  const line = JSON.stringify(entry)
  try {
    const realDir = options.realDir ?? realDefaultConfigDir()
    const logsDir = join(realDir, 'logs')
    mkdirSync(logsDir, { recursive: true })
    appendFileSync(join(logsDir, BYPASS_LOG_FILE_NAME), `${line}\n`)
  } catch {
    try {
      console.error(`${BYPASS_STDERR_PREFIX} ${line}`)
    } catch {
      // stderr 也不可用：放弃留痕（守卫的强制力不在留痕）。
    }
  }
}

/**
 * 一次性隔离目录内的拒绝留痕目标（POO-579 U1 复审条目 4）：preload 顶层建好
 * 一次性目录后注册；拒绝路径在 stderr 之外把同内容 JSON 追加一份到这里的
 * guard-rejects.log。只放内存引用，不参与判定。
 */
let rejectLogDir: string | null = null

/** preload（isolate-config-dir bootstrap）建好一次性目录后调用；测试可传 null 复位。 */
export function setRejectLogDir(dir: string | null): void {
  rejectLogDir = dir
}

/** 拒绝留痕：stderr 固定前缀一行 JSON；隔离目录已建好时同内容追加一份。 */
function recordReject(hitDir: string, reason: string): void {
  const entry = {
    time: new Date().toISOString(),
    pid: process.pid,
    argv0: process.argv0 ?? '',
    dir: hitDir,
    reason,
  }
  const line = JSON.stringify(entry)
  try {
    console.error(`${REJECT_STDERR_PREFIX} ${line}`)
  } catch {
    // stderr 不可用时继续走隔离目录留痕与抛错。
  }
  if (rejectLogDir) {
    try {
      appendFileSync(join(rejectLogDir, REJECT_LOG_FILE_NAME), `${line}\n`)
    } catch {
      // 隔离目录留痕失败：stderr 已有痕迹，不再反噬。
    }
  }
}

/**
 * 判定核心（三条链路共用的薄核心）：dir 命中真实默认目录时——
 * - 放行开关开：recordBypass(bypassReason) 后返回（放行）；
 * - 未放行：先 recordReject 留痕，再抛 buildError(dir)。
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
  recordReject(dir, bypassReason)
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
