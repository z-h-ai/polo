/**
 * POO-484/POO-580 — DMG 双击自动安装：启动上下文检测（同步、纯 fs 字符串逻辑）。
 *
 * 从 process.execPath 反推 .app bundle 路径，识别 App Translocation（借用
 * 环境变量里的原始可执行路径兜底，找不到就退回当前路径）、解析 /Volumes 卷根、
 * 判断「已在 Applications」（/Applications 与 ~/Applications 都算）、检测
 * DMG 根的标记文件。只读探测 isPathReadOnly 仍导出（仅 EROFS 算只读，
 * facts.md §2）但不进启动语境 —— POO-580 判定矩阵不消费只读标志。
 *
 * POO-580：只读兜底确认框（shouldPromptReadOnlyMove/readOnlyMoveDecision）
 * 整体移除，触发判定收敛为「有标记或 translocated → 静默安装」；新增
 * recoverOriginalBundleFromVolumes（枚举 /Volumes 找回带标记的安装卷）与
 * resolveInstallSource（translocated 语境的安装源三级优先决策）。
 *
 * 本文件不 import electron：isPackaged 等由调用方作为参数传入，单测可以
 * 直接喂构造好的输入（真 fs + tmpdir 或纯字符串路径）。
 */

import { accessSync, existsSync, readdirSync, readFileSync } from 'node:fs'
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
 * 组合检测：macOS + 已打包 + 反推出的 bundle 路径与语境。Translocation 时先
 * 用环境变量里的原始可执行路径找回真 bundle（标记检测才有效），找不到再退回
 * 当前（影子）路径 —— 由 needsStartupHandoff 的 translocated 分支走静默安装
 * （POO-580），安装源见 resolveInstallSource。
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
  }
  if (platform !== 'darwin' || !isPackaged) return empty

  let bundlePath = bundlePathFromExecPath(execPath)
  if (!bundlePath) return empty

  const translocated = isTranslocatedPath(bundlePath)
  if (translocated) {
    const originalExecPath = env[ORIGINAL_EXECUTABLE_ENV]
    const originalBundle = originalExecPath ? bundlePathFromExecPath(originalExecPath) : null
    // 原始路径找回失败（没设 / 解析不出 / 指向的位置已不存在——例如卷已弹出
    // 或 DMG 换了挂载点）→ 退回当前影子路径，按 translocated 静默安装（POO-580）。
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

  return {
    bundlePath,
    bundleDir,
    translocated,
    volumeRoot,
    inApplications,
    markerPresent,
  }
}

/**
 * 同步快速路径（几十微秒 existsSync 级）：POO-580 判定矩阵 —— bundle 非空 +
 * 不在 Applications + （bundle 旁有标记 或 处于 App Translocation）才触发
 * 静默安装。Translocation 时影子目录里没有标记文件，唯一线索就是
 * Translocation 本身（浏览器下载的 DMG 被系统搬进影子目录）。其余语境一律
 * 正常启动：不弹框、不安装（含 /Volumes 只读无标记的老拖拽式 DMG）。注意
 * 「普通目录副本 → 正常启动」只对不带隔离属性或已经 Finder 移动过的副本
 * 成立；带隔离属性、未经 Finder 移动就启动的副本（如 zip 解压后直接双击）
 * 会被 App Translocation 搬进影子目录 → 落入 translocated 分支按矩阵静默
 * 安装。非交互 argv 一票否决，放在最前面避免辅助进程做任何 fs 探测。
 */
export function needsStartupHandoff(input: LaunchContextInput = {}): boolean {
  const argv = input.argv ?? process.argv
  if (hasNonInteractiveArgv(argv, input.env?.POLO_AI_DEEPLINK_SCHEME)) return false

  const context = inspectLaunchContext(input)
  return (
    context.bundlePath !== null
    && !context.inApplications
    && (context.markerPresent || context.translocated)
  )
}

/** bundle 版本对：Info.plist 里的两个版本键。 */
export interface BundleVersionPair {
  shortVersion: string
  version: string
}

/** Info.plist（XML 形态）里取一个键的单次出现值；恰好一次且值非空才算。 */
function extractSinglePlistString(plistXml: string, key: string): string | null {
  // plist dict 形态：<key>KEY</key> 紧随 <string>值</string>，键值可跨行。
  const matches = [
    ...plistXml.matchAll(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`, 'g')),
  ]
  if (matches.length !== 1) return null
  const value = matches[0]![1]!
  return value.length > 0 ? value : null
}

/**
 * 读 bundle 的 Contents/Info.plist 版本对（CFBundleShortVersionString 与
 * CFBundleVersion 两键）。任一键缺失/重复出现、值为空、文件读不出（缺失、
 * 二进制形态、IO 错误）都返回 null —— 调用方把 null 当「读不出」保守处理。
 * 纯 fs 函数；readFile 可注入（单测），默认 readFileSync utf8。
 */
export function readBundleVersionPair(
  bundlePath: string,
  readFile: (path: string) => string = path => readFileSync(path, 'utf8'),
): BundleVersionPair | null {
  let plistXml: string
  try {
    plistXml = readFile(join(bundlePath, 'Contents', 'Info.plist'))
  } catch {
    return null
  }
  const shortVersion = extractSinglePlistString(plistXml, 'CFBundleShortVersionString')
  const version = extractSinglePlistString(plistXml, 'CFBundleVersion')
  return shortVersion !== null && version !== null ? { shortVersion, version } : null
}

/** 卷扫描命中：候选卷上的安装源 bundle 与其卷根（弹卷用）。 */
export interface RecoveredVolumeBundle {
  bundlePath: string
  volumeRoot: string
}

/**
 * POO-580 — 卷扫描恢复安装源：App Translocation 且 env 找回失败时，枚举
 * /Volumes 下每个卷根里的 bundleName（形如 /Volumes/<卷>/<bundleName>），
 * bundle 存在且旁有 `.polo-dmg-auto-install` 标记即候选（按枚举序取第一个
 * 命中）；找不到或卷枚举失败返回 null（调用方静默退回影子副本，不报错）。
 * fs 可注入（readDir/pathExists/readFile）供单测。
 *
 * 版本比对（审查修复，防静默降级）：给 shadowBundlePath（被双击的影子副本，
 * 生产经 resolveInstallSource 恒传入 context.bundlePath）时，命中候选必须与
 * 影子副本的版本对两键完全一致才采用 —— 枚举序靠前的旧版安装卷不许把升级
 * 静默打回降级。任一侧版本读不出或两键任一不一致 → 该候选视为未命中，
 * 继续扫下一卷；全卷都不一致 → null（落回影子副本）。未传 shadowBundlePath
 * （仅单测直调的形态）退化为不比对。
 */
export function recoverOriginalBundleFromVolumes(input: {
  bundleName: string
  /** 卷根父目录，默认 /Volumes（测试注入 tmpdir 形态）。 */
  volumesDir?: string
  readDir?: (path: string) => string[]
  pathExists?: (path: string) => boolean
  /** 被双击的影子 bundle 路径；见上「版本比对」。 */
  shadowBundlePath?: string
  readFile?: (path: string) => string
}): RecoveredVolumeBundle | null {
  const volumesDir = input.volumesDir ?? '/Volumes'
  const readDir = input.readDir ?? readdirSync
  const pathExists = input.pathExists ?? existsSync
  const readFile = input.readFile ?? (path => readFileSync(path, 'utf8'))
  const compareVersions = input.shadowBundlePath !== undefined
  // 影子副本版本只读一次；读不出（null）时所有候选都过不了比对 → 落回影子副本。
  const shadowVersions = input.shadowBundlePath !== undefined
    ? readBundleVersionPair(input.shadowBundlePath, readFile)
    : null
  let entries: string[]
  try {
    entries = readDir(volumesDir)
  } catch {
    // /Volumes 枚举失败（极端形态）→ 视为无候选，静默放弃。
    return null
  }
  for (const entry of entries) {
    const volumeRoot = join(volumesDir, entry)
    const bundlePath = join(volumeRoot, input.bundleName)
    if (!pathExists(bundlePath)) continue
    // 标记在 bundle 旁（= DMG 卷根），与启动检测 hasInstallMarker 同一判据。
    if (!pathExists(markerPathForBundle(bundlePath))) continue
    if (compareVersions) {
      const candidateVersions = readBundleVersionPair(bundlePath, readFile)
      if (
        candidateVersions === null
        || shadowVersions === null
        || candidateVersions.shortVersion !== shadowVersions.shortVersion
        || candidateVersions.version !== shadowVersions.version
      ) continue
    }
    return { bundlePath, volumeRoot }
  }
  return null
}

/** 静默安装的源解析结果：ditto 源 bundle 与安装成功后的延时弹卷卷根。 */
export interface InstallSourceResolution {
  sourceAppPath: string
  volumeRootToEject: string | null
}

/**
 * POO-580 — 静默安装源决策（translocated 语境的三级优先，纯逻辑不碰 fs，
 * 卷扫描经 volumeScan 注入）：
 * 1. env `POLO_MAC_ORIGINAL_EXECUTABLE_PATH` 找回的真包 —— inspectLaunchContext
 *    已把 bundlePath 换到原包，判据是 bundlePath 不再处于 AppTranslocation 之下；
 *    一级仅在外部启动器显式设置 POLO_MAC_ORIGINAL_EXECUTABLE_PATH 时可达，
 *    生产无赋值点（审查校正）。
 * 2. 卷扫描命中（生产注入 recoverOriginalBundleFromVolumes）→ 安装源与弹卷
 *    卷根都用命中卷。本函数把被双击的影子路径（context.bundlePath）传给
 *    volumeScan，扫描侧对命中候选做版本比对（一致才采用，防静默降级，
 *    审查修复）；
 * 3. 影子副本兜底（bundlePath 本身；Today 实证影子副本永远挂载可读）。
 *    弹卷卷根取扫描命中卷，取不到为 null（静默跳过不弹卷）。
 * 非 translocated 语境：源即 bundlePath，弹卷沿用 context.volumeRoot。
 */
export function resolveInstallSource(input: {
  context: ResolvedLaunchContext
  /** 卷扫描入参是被双击的影子 bundle 路径（context.bundlePath，供版本比对）。 */
  volumeScan: (shadowBundlePath: string) => RecoveredVolumeBundle | null
}): InstallSourceResolution {
  const { context, volumeScan } = input
  const bundlePath = context.bundlePath
  // 触发条件保证 bundlePath 非空；防御性空源由调用方直通正常启动。
  if (!bundlePath) return { sourceAppPath: '', volumeRootToEject: null }
  if (!context.translocated || !isTranslocatedPath(bundlePath)) {
    // 非 translocated，或 env 已找回真包（bundlePath 已不在影子目录）。
    return { sourceAppPath: bundlePath, volumeRootToEject: context.volumeRoot }
  }
  const scanned = volumeScan(bundlePath)
  if (scanned) {
    return { sourceAppPath: scanned.bundlePath, volumeRootToEject: scanned.volumeRoot }
  }
  // 影子副本兜底：影子路径不在 /Volumes 之下，context.volumeRoot 为 null → 不弹卷。
  return { sourceAppPath: bundlePath, volumeRootToEject: context.volumeRoot }
}
