/**
 * 能力直通（POO-669 C2）— Polo 未运行三态（补丁 22）。
 *
 * 仅 pair、cap、unpair 三条命令适用（既有命令保持今日报错）：
 * 读不到 discovery → stderr 明说 → resolveAppLaunchCommand 拉起 →
 * 轮询 discovery 最多 45s；--no-launch 跳过。退出码 4，error.code 区分：
 * - POLO_NOT_RUNNING：无 discovery 且未拉起（含 --no-launch）
 * - POLO_STARTING：已拉起 45s 未就绪（「仍在启动中」）
 * - LAUNCH_UNAVAILABLE：resolveAppLaunchCommand 抛错（Windows 无
 *   POLO_AI_DESKTOP_EXECUTABLE / Linux 非 AppImage），或 darwin `open`
 *   同步调用非零退出（审查 P2-3，与代码一致）
 * 版本不兼容沿用 VERSION_INCOMPATIBLE 等，同样退出 4。
 *
 * 进度只写 stderr 纯文本，--quiet 抑制；永不进 stdout。
 * 平台事实照旧：Linux 仅 AppImage、Windows 需 POLO_AI_DESKTOP_EXECUTABLE。
 */

import { spawn, spawnSync } from 'node:child_process'
import { i18n } from '@polo-ai/shared/i18n'
import {
  readElectronRuntimeDiscovery,
  type ElectronRuntimeDiscovery,
} from '@polo-ai/shared/runtime-discovery'
import { PoloUnavailableError } from './exit-codes.ts'

/** 拉起后就绪等待上限（补丁 22：45s）。可用环境变量在验收时收窄。 */
export const LAUNCH_READY_TIMEOUT_MS = 45_000
const LAUNCH_POLL_INTERVAL_MS = 1_000

export interface ProgressOptions {
  quiet?: boolean
}

/** 进度只写 stderr 纯文本；--quiet 抑制；永不进 stdout。 */
export function writeProgress(message: string, options?: ProgressOptions): void {
  if (options?.quiet) return
  process.stderr.write(`${message}\n`)
}

export interface PoloEndpoint {
  url: string
  token: string
  /** true = 地址与 token 来自 discovery（应做版本兼容握手）。 */
  fromDiscovery: boolean
  /** discovery 摘要（unpair 需要判断「Polo 在不在跑」之外的用途可忽略）。 */
  discovery?: ElectronRuntimeDiscovery
}

export interface EnsurePoloOptions {
  noLaunch?: boolean
  quiet?: boolean
  /** 测试注入；生产默认 45s（POLO_AI_LAUNCH_READY_MS 可覆盖，验收旋钮）。 */
  launchReadyTimeoutMs?: number
  pollIntervalMs?: number
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** 测试注入的拉起器；默认按平台 spawn（不等待、不进 stdout/stderr）。 */
  launch?: (command: string[]) => void
}

interface EndpointArgs {
  url: string
  token: string
  explicitToken: boolean
}

interface DiscoveryRead {
  status: 'available' | 'missing' | 'stale' | 'invalid' | 'incompatible'
  record?: ElectronRuntimeDiscovery
  message?: string
}

function readDiscovery(expectedVersion: string): DiscoveryRead {
  const result = readElectronRuntimeDiscovery({ expectedVersion, cleanupStale: true })
  switch (result.status) {
    case 'available':
      return { status: 'available', record: result.record }
    case 'missing':
    case 'stale':
    case 'invalid':
      return { status: result.status }
    case 'incompatible':
      return {
        status: 'incompatible',
        record: result.record,
        message: `Polo CLI ${expectedVersion} is not compatible with Polo App ${result.record.version}`,
      }
  }
}

/** 导出仅供测试断言 darwin `open` 失败路径；生产路径走 ensurePoloEndpoint。 */
export function defaultLaunch(command: string[]): void {
  // 与 cmdApp 同款：darwin `open` 用同步调用并检查退出码（审查 P2-3）——
  // 应用未安装等失败立即抛 LAUNCH_UNAVAILABLE，不再空等 45s 就绪窗口后
  // 误报 POLO_STARTING；其余平台后台派生（不等待）。
  const isDarwinOpen = process.platform === 'darwin' && command[0] === 'open'
  if (isDarwinOpen) {
    const result = spawnSync(command[0]!, command.slice(1), {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    if (result.error || result.status !== 0) {
      const detail = result.error?.message
        ?? `open exited with status ${result.status}`
          + (result.stderr.length > 0 ? `: ${result.stderr.toString().trim()}` : '')
      throw new PoloUnavailableError(
        'LAUNCH_UNAVAILABLE',
        `${i18n.t('cli.externalAccess.launchUnavailable')} ${detail}`,
      )
    }
    // open 返回即已提交给 launchd；不等待应用真正起来（轮询 discovery 负责）。
    return
  }
  const child = spawn(command[0]!, command.slice(1), {
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true,
  })
  child.unref()
}

/**
 * 测试注入点：runExternalAccessCommand 的命令函数不逐层透传 launch 选项，
 * 进程内夹具测试设置本覆盖，避免真实拉起 Polo（产品路径不触碰）。
 */
let testLaunchOverride: ((command: string[]) => void) | null = null

export function setTestLaunchOverride(override: ((command: string[]) => void) | null): void {
  testLaunchOverride = override
}

/**
 * 解析 pair/cap/unpair 的连接端点；Polo 不可用时按补丁 22 明说、拉起、
 * 等待。显式/env URL 直连（跳过 discovery 与拉起逻辑，与今日语义一致）。
 */
export async function ensurePoloEndpoint(
  args: EndpointArgs,
  options: EnsurePoloOptions = {},
): Promise<PoloEndpoint> {
  // --token 需要搭配 --url（与 applyRuntimeDiscovery 既有规则一致）。
  if (args.explicitToken && !args.url) {
    throw new PoloUnavailableError('POLO_NOT_RUNNING', '--token requires --url; Polo did not fall back to another server')
  }
  // 显式 --url（或 env POLO_AI_SERVER_URL）直连：跳过 discovery 与拉起逻辑。
  if (args.url) {
    return { url: args.url, token: args.token, fromDiscovery: false }
  }

  const { resolveAppLaunchCommand } = await import('../index.ts')
  const expectedVersion = (await import('../../package.json')).version as string
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const launch = options.launch ?? testLaunchOverride ?? defaultLaunch
  const launchReadyTimeoutMs = options.launchReadyTimeoutMs
    ?? (process.env.POLO_AI_LAUNCH_READY_MS ? Number(process.env.POLO_AI_LAUNCH_READY_MS) : LAUNCH_READY_TIMEOUT_MS)
  const pollIntervalMs = options.pollIntervalMs ?? LAUNCH_POLL_INTERVAL_MS

  // 不兼容 = App 在跑但版本对不上：明说，退出码 4。
  const first = readDiscovery(expectedVersion)
  if (first.status === 'available' && first.record) {
    return { url: first.record.url, token: first.record.token, fromDiscovery: true, discovery: first.record }
  }
  if (first.status === 'incompatible') {
    throw new PoloUnavailableError('VERSION_INCOMPATIBLE', first.message ?? 'Polo App version is incompatible')
  }

  // 读不到可用 discovery：先明说（补丁 22）。
  writeProgress(i18n.t('cli.externalAccess.notRunning'), options)

  if (options.noLaunch) {
    throw new PoloUnavailableError('POLO_NOT_RUNNING', i18n.t('cli.externalAccess.notRunning'))
  }

  let launchCommand: string[]
  try {
    launchCommand = resolveAppLaunchCommand(platform, env)
  } catch (error) {
    throw new PoloUnavailableError(
      'LAUNCH_UNAVAILABLE',
      `${i18n.t('cli.externalAccess.launchUnavailable')} ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  writeProgress(i18n.t('cli.externalAccess.launching'), options)
  launch(launchCommand)

  const deadline = Date.now() + launchReadyTimeoutMs
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
    const poll = readDiscovery(expectedVersion)
    if (poll.status === 'available' && poll.record) {
      return { url: poll.record.url, token: poll.record.token, fromDiscovery: true, discovery: poll.record }
    }
    if (poll.status === 'incompatible') {
      throw new PoloUnavailableError('VERSION_INCOMPATIBLE', poll.message ?? 'Polo App version is incompatible')
    }
  }

  throw new PoloUnavailableError('POLO_STARTING', i18n.t('cli.externalAccess.starting'))
}
