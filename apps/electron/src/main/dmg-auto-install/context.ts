/**
 * POO-484 — DMG 双击自动安装：启动上下文检测（同步、纯 fs 字符串逻辑）。
 *
 * 从 process.execPath 反推 .app bundle 路径，识别 App Translocation（借用
 * 环境变量里的原始可执行路径兜底，找不到就退回当前路径）、解析 /Volumes 卷根、
 * 判断「已在 Applications」（/Applications 与 ~/Applications 都算）、检测
 * DMG 根的标记文件、以及只读卷（仅 EROFS 算只读，facts.md §2）。
 *
 * 本文件不 import electron：isPackaged 等由调用方作为参数传入，单测可以
 * 直接喂构造好的输入（真 fs + tmpdir 或纯字符串路径）。
 */

import { accessSync, existsSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { homedir } from 'node:os'
import { findDeepLinkArgument } from '../deep-link-argv'

/** DMG 根目录的安装标记文件（内容版本串由打包卡 POO-485 写入）。 */
export const MARKER_FILE_NAME = '.polo-dmg-auto-install'
/**
 * 自我重启场景传递「DMG 原始可执行路径」的环境变量（facts.md §3 的
 * TODAY_MAC_ORIGINAL_EXECUTABLE_PATH 对应物）。App Translocation 把真实
 * bundle 藏进只读影子目录，标记文件在那里不存在，需要靠它找回原始位置。
 */
export const ORIGINAL_EXECUTABLE_ENV = 'POLO_MAC_ORIGINAL_EXECUTABLE_PATH'

const MACOS_DIR_SEGMENT = '/Contents/MacOS/'
const TRANSLATION_SEGMENT = '/AppTranslocation/'

/** 检测输入；未给的字段用 process 现值（electron 依赖只在调用点，不在本文件）。 */
export interface LaunchContextInput {
  platform?: NodeJS.Platform
  isPackaged?: boolean
  execPath?: string
  argv?: readonly string[]
  env?: NodeJS.ProcessEnv
  homeDir?: string
  systemAppsDir?: string
  userAppsDir?: string
}

export interface ResolvedLaunchContext {
  /** 反推（或环境变量兜底）出的 .app bundle 路径；null = 不在 .app 里。 */
  bundlePath: string | null
  /** bundle 所在目录（DMG 卷根或 Applications 目录）。 */
  bundleDir: string | null
  translocated: boolean
  /** 恰好 /Volumes/<一级> 形式的卷根；否则 null。 */
  volumeRoot: string | null
  /** bundle 位于 /Applications 或 ~/Applications 之下。 */
  inApplications: boolean
  /** bundle 旁存在 `.polo-dmg-auto-install` 标记。 */
  markerPresent: boolean
  /** 卷只读（仅 EROFS）。 */
  readOnlyVolume: boolean
}

/**
 * 从可执行路径反推 .app bundle：找第一个 /Contents/MacOS/ 前缀（外层 bundle；
 * Helper 进程路径里会出现两次 Contents/MacOS，取第一个才能拿到主 .app）。
 */
export function bundlePathFromExecPath(execPath: string): string | null {
  const index = execPath.indexOf(MACOS_DIR_SEGMENT)
  if (index <= 0) return null
  return execPath.slice(0, index)
}

export function isTranslocatedPath(bundlePath: string): boolean {
  return bundlePath.includes(TRANSLATION_SEGMENT)
}

/**
 * bundle 路径 → 卷根。只接受「恰好 /Volumes/<一级>/…」：多级或非 /Volumes
 * 都返回 null（弹卷时同样以此把关，防止把非 DMG 路径喂给 hdiutil）。
 */
export function resolveVolumeRoot(bundlePath: string): string | null {
  const match = /^\/Volumes\/([^/]+)\//.exec(bundlePath)
  return match ? `/Volumes/${match[1]}` : null
}

/** 「已在 Applications」：/Applications 或 ~/Applications 之下都算（facts.md §2）。 */
export function isInsideApplications(
  bundlePath: string,
  options: { systemAppsDir?: string; userAppsDir?: string; homeDir?: string } = {},
): boolean {
  const systemDir = options.systemAppsDir ?? '/Applications'
  const userDir = options.userAppsDir ?? join(homedir(), 'Applications')
  return bundlePath.startsWith(systemDir + sep) || bundlePath.startsWith(userDir + sep)
}

/** bundle 旁的标记文件路径（DMG 根 = bundle 所在目录）。 */
export function markerPathForBundle(bundlePath: string): string {
  return join(dirname(bundlePath), MARKER_FILE_NAME)
}

/**
 * 聚焦候选解析（POO-484 复审修复）：knownPath 优先，其次按 bundle 名依次探测
 * 各 Applications 目录（`join(dir, name)` —— 必须拼到 bundle 级，目录本身永远
 * 存在，直接探测目录会 `open -a /Applications` 打开 Finder 而不是 Polo）。
 * 返回第一个存在的完整路径；全都不存在返回 null（调用方静默放弃）。
 * pathExists 可注入（单测）；默认 existsSync。
 */
export function resolveInstalledCopyPath(input: {
  knownPath?: string | null
  bundleName: string
  directories: readonly string[]
  pathExists?: (path: string) => boolean
}): string | null {
  const pathExists = input.pathExists ?? existsSync
  const candidates = [
    input.knownPath || null,
    ...input.directories.map(dir => join(dir, input.bundleName)),
  ].filter((path): path is string => typeof path === 'string')
  return candidates.find(path => pathExists(path)) ?? null
}

export function hasInstallMarker(bundlePath: string): boolean {
  return existsSync(markerPathForBundle(bundlePath))
}

/**
 * 卷只读判断：W_OK 探测里只有 EROFS 算只读（EACCES 是权限问题，不能当只读，
 * facts.md §2 明确「仅 EROFS 算只读」）。
 */
export function isPathReadOnly(dir: string): boolean {
  try {
    accessSync(dir, 2 /* W_OK */)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === 'EROFS'
  }
}

/**
 * POO-484 argv 豁免集合 —— 这些入口绝不触发安装：
 * - `--type` / `--type=<…>`：Chromium 辅助进程（facts.md §2）；
 * - `--version`、`--help`：命令行查询；
 * - `--polo-cli`：src/main/index.ts:274 的终端命令入口（spawnSync 后 exit）；
 * - `--polo-terminal-integration`：terminal-integration-command.ts:29 的
 *   install/repair/uninstall/status 入口（app.exit 结束）；
 * - deeplink 冷启动参数（poloai:// / polo:// / POLO_AI_DEEPLINK_SCHEME），
 *   复用 findDeepLinkArgument 与运行时同一套判定（deep-link-argv.ts:3）。
 */
export function hasNonInteractiveArgv(
  argv: readonly string[],
  configuredScheme?: string,
): boolean {
  for (const arg of argv) {
    if (arg === '--type' || arg.startsWith('--type=')) return true
    if (arg === '--version' || arg === '-v' || arg === '--help' || arg === '-h') return true
    if (arg === '--polo-cli') return true
    if (arg === '--polo-terminal-integration') return true
  }
  return findDeepLinkArgument(argv, configuredScheme) !== null
}

/**
 * 组合检测：macOS + 已打包 + 反推出的 bundle 不在 Applications + bundle 旁有
 * 标记。Translocation 时先用环境变量里的原始可执行路径找回真 bundle（标记
 * 检测才有效），找不到再退回当前（影子）路径 —— 此时多半走只读卷兜底。
 */
export function inspectLaunchContext(input: LaunchContextInput = {}): ResolvedLaunchContext {
  const platform = input.platform ?? process.platform
  const isPackaged = input.isPackaged ?? false
  const execPath = input.execPath ?? process.execPath
  const env = input.env ?? process.env
  const homeDir = input.homeDir ?? homedir()

  const empty: ResolvedLaunchContext = {
    bundlePath: null,
    bundleDir: null,
    translocated: false,
    volumeRoot: null,
    inApplications: false,
    markerPresent: false,
    readOnlyVolume: false,
  }
  if (platform !== 'darwin' || !isPackaged) return empty

  let bundlePath = bundlePathFromExecPath(execPath)
  if (!bundlePath) return empty

  const translocated = isTranslocatedPath(bundlePath)
  if (translocated) {
    const originalExecPath = env[ORIGINAL_EXECUTABLE_ENV]
    const originalBundle = originalExecPath ? bundlePathFromExecPath(originalExecPath) : null
    // 原始路径找回失败（没设 / 解析不出 / 指向的位置已不存在——例如卷已弹出
    // 或 DMG 换了挂载点）→ 退回当前影子路径，走只读卷兜底。
    bundlePath = originalBundle !== null && existsSync(originalBundle) ? originalBundle : bundlePath
  }

  const bundleDir = dirname(bundlePath)
  const volumeRoot = resolveVolumeRoot(bundlePath)
  const inApplications = isInsideApplications(bundlePath, {
    systemAppsDir: input.systemAppsDir,
    userAppsDir: input.userAppsDir,
    homeDir,
  })
  const markerPresent = inApplications ? false : hasInstallMarker(bundlePath)
  // 只读探测对象：DMG 卷根（读不到就退 bundle 目录）。
  const readOnlyVolume = isPathReadOnly(volumeRoot ?? bundleDir)

  return {
    bundlePath,
    bundleDir,
    translocated,
    volumeRoot,
    inApplications,
    markerPresent,
    readOnlyVolume,
  }
}

/**
 * 同步快速路径（几十微秒 existsSync 级）：三条件同时成立才触发自动安装
 * （spec「触发与豁免」）。非交互 argv 一票否决，放在最前面避免辅助进程做
 * 任何 fs 探测。
 */
export function needsStartupHandoff(input: LaunchContextInput = {}): boolean {
  const argv = input.argv ?? process.argv
  if (hasNonInteractiveArgv(argv, input.env?.POLO_AI_DEEPLINK_SCHEME)) return false

  const context = inspectLaunchContext(input)
  return (
    context.bundlePath !== null
    && !context.inApplications
    && context.markerPresent
  )
}

/**
 * 只读卷兜底的适用条件（DMG-A07，POO-484 审查收窄）：macOS + 已打包 +
 * 不在 Applications + 无标记，且满足以下之一：
 * - 处于 App Translocation（影子目录里没有标记文件，唯一线索就是 Translocation 本身）；
 * - 目录只读（EROFS）且**不在 /Volumes 挂载卷上** —— 无标记的回退 DMG
 *   （在 /Volumes 上、EROFS、未 Translocation）双击不弹框，保持老拖拽版
 *   行为（PKG-D-03/A06）。
 */
export function shouldPromptReadOnlyMove(input: LaunchContextInput = {}): boolean {
  const argv = input.argv ?? process.argv
  if (hasNonInteractiveArgv(argv, input.env?.POLO_AI_DEEPLINK_SCHEME)) return false

  const context = inspectLaunchContext(input)
  return readOnlyMoveDecision(context)
}

/**
 * 只读兜底判定的纯逻辑部分（不碰 fs）：给定已解析的上下文决定是否弹
 * 「移到应用程序？」。单测用它构造 EROFS 等 tmpdir 里造不出来的场景。
 */
export function readOnlyMoveDecision(context: ResolvedLaunchContext): boolean {
  if (context.bundlePath === null) return false
  if (context.inApplications || context.markerPresent) return false
  if (context.translocated) return true
  return context.readOnlyVolume && context.volumeRoot === null
}
