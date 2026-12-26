#!/usr/bin/env bun
// POO-547 — 验收浏览器统一入口：解析、启动、关闭、巡检（sweep）、只报不动（list-unmanaged）
// Chrome for Testing；browser-login-real 等验收链路与各会话的临时浏览器用法都走这里。
//
// 规范：验收一律用 Chrome for Testing，一次性 user-data-dir，用完由入口正常关闭并删目录；
// 任何情况下不回退到 /Applications/Google Chrome.app，也不提供「指向任意浏览器」的选项。
// POLO_ACCEPTANCE_CHROME 可显式指定，但必须通过 bundle id 校验（com.google.chrome.for.testing
// 且可执行文件真实落在该 App 内），否则拒绝。
//
// 解析顺序（跟随 Chrome 正式版最新稳定版；取不到新版用上次缓存的）：
// POLO_ACCEPTANCE_CHROME → 查官方最新稳定版清单（缓存目录里 latest-stable.json 记录 24h 内
// 直接用，超龄或 resolve --refresh 才真查；查失败沿用记录版本号）→ 该版本缓存有就用、没有
// 就下载安装（mac-arm64）→ 清单查询或下载失败回落缓存里最新的一版 → 缓存也没有报错并给
// 手动安装命令。
//
// 关闭：CDP Browser.close 的地址一律从 /json/version 取（DevToolsActivePort 文件对固定端口
// 实例发关闭会 15 秒无响应的实测教训）；等最多 20s（159 实测 ~10.3s 退出）→ SIGTERM 5s →
// SIGKILL。发信号与关闭命令之前核对归属记录与进程身份（pid 正整数、命令行以记录 binary 开头
// 且带本次 --user-data-dir、调试端口监听者就是该 pid），核对不过只处理记录、绝不动进程与目录。
//
// CLI：
//   bun acceptance-browser.ts resolve [--refresh]          # 打印二进制与版本，缺则安装
//   bun acceptance-browser.ts start [--headed] [--port N]  # 起浏览器，打印一行 JSON
//   bun acceptance-browser.ts stop <归属记录路径>           # 按关闭流程收，打印回执 JSON
//   bun acceptance-browser.ts sweep                        # 巡检遗留（只动带归属记录的）
//   bun acceptance-browser.ts list-unmanaged               # 只报不动：非入口的正式版 Chrome
//                                                          #   （带调试端口）+ 失联的入口浏览器

import { spawn as nodeSpawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fetchBrowserWsUrl, sleep } from './cdp.ts'
import { commandLineOf, LiveAdminError } from './launch.ts'

// ------------------------------------------------------------------ 常量

/** 「是 Chrome for Testing」的唯一判定：App Info.plist 的 CFBundleIdentifier。 */
export const CF_TESTING_BUNDLE_ID = 'com.google.chrome.for.testing'

/** Chrome for Testing 可执行文件在 .app 内的固定相对路径。 */
export const CF_TESTING_BINARY_RELATIVE = join('Contents', 'MacOS', 'Google Chrome for Testing')
export const CF_TESTING_APP_NAME = 'Google Chrome for Testing.app'

/** 本机缓存根：`<root>/<版本>/Google Chrome for Testing.app`。 */
export const ACCEPTANCE_CACHE_ROOT = join(homedir(), 'Library', 'Caches', 'polo-acceptance', 'chrome-for-testing')

/** 归属记录文件名前缀（落在 os.tmpdir() 下）；sweep 只处理带此前缀的 .json。 */
export const OWNERSHIP_RECORD_PREFIX = 'polo-acceptance-browser-'

/** Chrome for Testing 官方最新稳定版清单（取 channels.Stable + mac-arm64 下载项）。 */
export const CF_TESTING_MANIFEST_URL =
  'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json'

export const MANIFEST_TIMEOUT_MS = 10_000
/** 下载请求：10 秒内没拿到响应头即放弃；正文分块之间闲置超过 10 秒视为挂死（150MB 级正文不做总时限）。 */
export const DOWNLOAD_CONNECT_TIMEOUT_MS = 10_000
export const DOWNLOAD_IDLE_TIMEOUT_MS = 10_000

/** 关闭三段的等待预算。20s 的依据：Chrome for Testing 159 headless 收到 Browser.close
 *  （58ms 内即确认）后进程约 10.3s 才真正退出，10s 预算会让正常路径总是落到 SIGTERM。 */
export const CLOSE_WAIT_MS = 20_000
export const TERM_WAIT_MS = 5_000
export const KILL_WAIT_MS = 5_000

export const SWEEP_STALE_AFTER_MS = 24 * 60 * 60 * 1000

export const LATEST_STABLE_RECORD_FILE = 'latest-stable.json'
export const LATEST_STABLE_REFRESH_AFTER_MS = 24 * 60 * 60 * 1000

/** 官方下载 URL 形态稳定可预测：24h 内记录命中但缓存缺该版本时，不打清单直接按此下载。 */
export function predictableZipUrl(version: string): string {
  return `https://storage.googleapis.com/chrome-for-testing-public/${version}/mac-arm64/chrome-mac-arm64.zip`
}

/** 安装成功后缓存里保留的版本数（每版 ~378MB，只留最近两个，旧的自愈式清理）。 */
export const CACHE_KEEP_VERSIONS = 2
/** .install- 残留的清理门槛：超过 1 天才动（正在进行的安装不碰）。 */
export const CACHE_STAGE_GARBAGE_AFTER_MS = 24 * 60 * 60 * 1000
/**
 * 新安装开始前清旧 .install-* 暂存的门槛：10 分钟没动静。进行中的安装安全的依据：
 * 下载阶段 zip 内容持续写入刷新 zip mtime；下载结束后新鲜的还有 zip mtime（下载结束
 * 时刻）与 extract/ mtime（解压开始时刻）——ditto 会把解出条目的 mtime 回写成归档里
 * 的旧值，靠不住；此后尾巴有硬上限（ditto 300s + PlistBuddy/xattr/ps 超时 ≈ 6 分钟）
 * 小于本门槛。调大 ditto 超时或在下载后加慢步骤时，必须重新对账这个阈值。
 */
export const INSTALL_STAGE_STALE_AFTER_MS = 10 * 60 * 1000

const VERSION_PATTERN = /^\d+(\.\d+)+$/

// ------------------------------------------------------------------ 类型

export interface ResolvedAcceptanceBrowser {
  binary: string
  appDir: string
  version: string
  bundleId: string
  source: 'env' | 'cache' | 'download'
  /** 解析过程里值得记录的一句话（如「清单查询失败…沿用上次版本 vX」）；resolve 输出与预检 detail 可见。 */
  note?: string
}

export interface LatestStableRecord {
  schema_version: 1
  version: string
  checked_at: string
}

export interface OwnershipRecord {
  schema_version: 1
  /** 正整数；非正整数视为非法记录，任何信号与删除都不会碰它。 */
  pid: number
  /** 0..65535；「启动中」的临时记录为 0。 */
  port: number
  /** 启动方（进程内调用入口的进程）pid；命令行 start 不带 → null。启动方退出后 sweep 立刻收。 */
  owner_pid: number | null
  /** 浏览器级调试地址；「启动中」的临时记录为空串。 */
  ws_url: string
  user_data_dir: string
  binary: string
  version: string
  bundle_id: string
  started_at: string
  launcher_cwd: string
}

export interface StartedBrowser {
  child: ChildProcess
  pid: number
  port: number
  wsUrl: string
  userDataDir: string
  binary: string
  version: string
  bundleId: string
  recordPath: string
  record: OwnershipRecord
}

/** 靠哪种方式关掉；invalid/pid-reused/unverifiable 表示身份未确认（绝不动那个进程）。 */
export type BrowserCloseVia = 'browser-close' | 'sigterm' | 'sigkill' | 'already-exited' | 'invalid' | 'pid-reused' | 'unverifiable'

export interface CloseReceipt {
  via: BrowserCloseVia
  elapsed_ms: number
  pid: number
  port: number
  exited: boolean
  /** 身份目录没删（不在 tmpdir 直下或前缀不符）时为 true。 */
  dir_skipped?: boolean
  /** SIGKILL 后仍未退出，保留归属记录与身份目录时为 true。 */
  record_kept?: boolean
}

export interface UnmanagedChromeProcess {
  pid: number
  profileDir: string | null
  port: number | null
  startedAt: string | null
}

/** 失联的入口浏览器（list-unmanaged 第二类 stranded）：pid、身份目录、调试端口、启动时间。 */
export interface StrandedChromeProcess {
  pid: number
  /** 进程命令行里的 --user-data-dir（本入口身份目录）。 */
  userDataDir: string
  /** 命令行 --remote-debugging-port= 的值；0=随机端口（实际值只写在记录里，已失联无从得知）。 */
  port: number | null
  startedAt: string | null
}

/** list-unmanaged 的两类清单（都只报不动）。 */
export interface UnmanagedChromeReport {
  /** 非入口启动的正式版 Chrome 主进程且带调试端口。 */
  unmanaged: UnmanagedChromeProcess[]
  /** 本入口启动但归属记录丢失的 Chrome for Testing（失联）。 */
  stranded: StrandedChromeProcess[]
}

export interface ManifestDownload {
  version: string
  zipUrl: string
}

export interface CachedBrowserInstall {
  version: string
  appDir: string
  binary: string
}

/**
 * 目录树内最近一次修改时间（含目录自身，限深）——判断安装暂存是否还在被写入。
 * 下载阶段 zip 内容持续写入刷新 zip mtime；ditto 会把解出条目的 mtime 回写成归档里的
 * 旧值（不能靠解出条目），下载结束后靠 zip（下载结束时刻）与 extract/（解压开始时刻）
 * 的新鲜 mtime 兜底，此后尾巴有硬上限（ditto 300s + PlistBuddy/xattr/ps 超时 ≈ 6 分钟）
 * 小于 INSTALL_STAGE_STALE_AFTER_MS（对账说明见该常量注释）。条目 stat 失败按「刚刚动过」
 * 处理（保守不删）。
 */
function newestMtimeMs(dir: string, depth = 4): number {
  try {
    let newest = statSync(dir).mtimeMs
    if (depth > 0) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        let m: number
        try {
          m = entry.isDirectory() ? newestMtimeMs(full, depth - 1) : statSync(full).mtimeMs
        } catch {
          m = Date.now() // stat 不了：按刚动过（保守不删）
        }
        if (m > newest) newest = m
      }
    }
    return newest
  } catch {
    return Date.now() // 目录读不了：按刚动过（保守不删）
  }
}

// ------------------------------------------------------------------ 纯函数（单测钉形状）

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((part) => Number.parseInt(part, 10) || 0)
  const pb = b.split('.').map((part) => Number.parseInt(part, 10) || 0)
  const length = Math.max(pa.length, pb.length)
  for (let i = 0; i < length; i++) {
    const left = pa[i] ?? 0
    const right = pb[i] ?? 0
    if (left !== right) return left - right
  }
  return 0
}

/**
 * ps 的一行（pid=,lstart=,command=）拆 pid / 启动时间 / 命令。lstart 在 LC_ALL=C 下固定
 * 24 字符（如「Fri Dec 26 10:11:12 2026」），ps 调用统一带 LC_ALL=C（见 runPsCommandList）。
 */
export function parseChromeProcessLine(line: string): { pid: number; startedAt: string; command: string } | null {
  const match = /^\s*(\d+)\s+(.{24})\s+(.+)$/.exec(line.trimEnd())
  if (!match) return null
  // 正则 \d+ 保证是数字，parseInt 不会 NaN（y11 确认不可达，不设分支）。
  const pid = Number.parseInt(match[1] ?? '0', 10)
  return { pid, startedAt: (match[2] ?? '').trim(), command: match[3] ?? '' }
}

/**
 * 「正式版 Google Chrome 主进程且带调试端口」（list-unmanaged 判定）：argv[0] 以
 * `Google Chrome.app/Contents/MacOS/Google Chrome` 结尾，显式排除 for Testing 与 Helper；
 * 必须带 --remote-debugging-port=（用户日常 Chrome 不带，不会进清单）。
 */
export function parseStockChromeWithDebugPort(
  command: string,
): { profileDir: string | null; port: number } | null {
  const match = /^(.*Google Chrome\.app\/Contents\/MacOS\/Google Chrome)(?:\s+(.*))?$/.exec(command.trim())
  if (!match) return null
  const argv0 = match[1] ?? ''
  if (argv0.includes('Google Chrome for Testing')) return null
  const args = match[2] ?? ''
  if (args.startsWith('Helper')) return null
  const portMatch = /--remote-debugging-port=(\d+)/.exec(args)
  if (!portMatch) return null
  // 正则 \d+ 保证是数字，parseInt 不会 NaN。
  const port = Number.parseInt(portMatch[1] ?? '0', 10)
  const profileDir = /--user-data-dir=(\S+)/.exec(args)?.[1] ?? null
  return { profileDir, port }
}

export function parseUnmanagedChromeProcesses(psOutput: string): UnmanagedChromeProcess[] {
  const out: UnmanagedChromeProcess[] = []
  for (const line of psOutput.split('\n')) {
    const parsed = parseChromeProcessLine(line)
    if (!parsed) continue
    const verdict = parseStockChromeWithDebugPort(parsed.command)
    if (!verdict) continue
    out.push({ pid: parsed.pid, profileDir: verdict.profileDir, port: verdict.port, startedAt: parsed.startedAt || null })
  }
  return out
}

export function isOwnershipRecordFileName(name: string): boolean {
  return name.startsWith(OWNERSHIP_RECORD_PREFIX) && name.endsWith('.json')
}

/**
 * 读并校验一条归属记录。pid 必须是正整数、port 0..65535、user_data_dir/binary 非空——
 * 任何一项不过都抛 OWNERSHIP_RECORD_CORRUPT（sweep 标 invalid 不动；stop 报错退出），
 * 绝不让伪造的 pid/目录进入发信号或递归删除的路径。ws_url 允许空串（「启动中」的临时记录）。
 */
export function parseOwnershipRecordFile(path: string): OwnershipRecord {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new LiveAdminError('OWNERSHIP_RECORD_CORRUPT', `归属记录不可读：${path}（${error instanceof Error ? error.name : String(error)}）`, 1)
  }
  const record = parsed as Partial<OwnershipRecord>
  const bad = (why: string): LiveAdminError =>
    new LiveAdminError('OWNERSHIP_RECORD_CORRUPT', `归属记录形状不对（${why}）：${path}——不据此文件发信号或删除任何东西`, 1)
  if (record.schema_version !== 1) throw bad('schema_version≠1')
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) throw bad('pid 不是正整数')
  if (typeof record.port !== 'number' || !Number.isInteger(record.port) || record.port < 0 || record.port > 65535) throw bad('port 不在 0..65535')
  if (typeof record.user_data_dir !== 'string' || record.user_data_dir.length === 0) throw bad('user_data_dir 为空')
  if (typeof record.binary !== 'string' || record.binary.length === 0) throw bad('binary 为空')
  if (typeof record.started_at !== 'string' || !Number.isFinite(Date.parse(record.started_at))) throw bad('started_at 不是时间')
  if (typeof record.ws_url !== 'string') throw bad('ws_url 缺失')
  if (typeof record.bundle_id !== 'string' || typeof record.version !== 'string' || typeof record.launcher_cwd !== 'string') throw bad('缺 version/bundle_id/launcher_cwd')
  // owner_pid：新记录必有（number | null）；旧记录（加字段前）缺字段按 null（命令行启动口径）。
  if (record.owner_pid !== undefined && record.owner_pid !== null
    && (typeof record.owner_pid !== 'number' || !Number.isInteger(record.owner_pid) || record.owner_pid <= 0)) {
    throw bad('owner_pid 不是正整数或 null')
  }
  return { ...record, owner_pid: record.owner_pid ?? null } as OwnershipRecord
}

export interface AcceptanceBrowserCliArgs {
  command: 'resolve' | 'start' | 'stop' | 'sweep' | 'list-unmanaged'
  headed: boolean
  refresh: boolean
  port: number
  recordPath?: string
}

export function parseCliArgs(argv: string[]): AcceptanceBrowserCliArgs {
  const [commandArg, ...rest] = argv
  const command = commandArg ?? ''
  if (command !== 'resolve' && command !== 'start' && command !== 'stop' && command !== 'sweep' && command !== 'list-unmanaged') {
    throw new LiveAdminError(
      'USAGE_ERROR',
      `用法：acceptance-browser.ts <resolve|start|stop|sweep|list-unmanaged> [参数]；收到：${command || '(缺子命令)'}`,
      2,
    )
  }
  const parsed: AcceptanceBrowserCliArgs = { command, headed: false, refresh: false, port: 0 }
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] ?? ''
    if (token === '--headed') {
      if (command !== 'start') throw new LiveAdminError('USAGE_ERROR', '--headed 只属于 start 子命令', 2)
      parsed.headed = true
      continue
    }
    if (token === '--refresh') {
      if (command !== 'resolve') throw new LiveAdminError('USAGE_ERROR', '--refresh 只属于 resolve 子命令', 2)
      parsed.refresh = true
      continue
    }
    if (token === '--port') {
      if (command !== 'start') throw new LiveAdminError('USAGE_ERROR', '--port 只属于 start 子命令', 2)
      const raw = rest[i + 1]
      const port = Number.parseInt(raw ?? '', 10)
      if (raw === undefined || !Number.isFinite(port) || port < 0 || port > 65535) {
        throw new LiveAdminError('USAGE_ERROR', `--port 必须是 0..65535 的整数，收到：${raw ?? '(缺值)'}`, 2)
      }
      parsed.port = port
      i += 1
      continue
    }
    if (token.startsWith('--')) {
      throw new LiveAdminError('USAGE_ERROR', `未知参数：${token}`, 2)
    }
    if (command === 'stop' && parsed.recordPath === undefined) {
      parsed.recordPath = token
      continue
    }
    throw new LiveAdminError('USAGE_ERROR', `多余的位置参数：${token}（${command} 子命令不接受）`, 2)
  }
  if (command === 'stop' && parsed.recordPath === undefined) {
    throw new LiveAdminError('USAGE_ERROR', 'stop 需要归属记录路径：acceptance-browser.ts stop <polo-acceptance-browser-*.json>', 2)
  }
  return parsed
}

// ------------------------------------------------------------------ 校验（是 Chrome for Testing 吗）

export type AppBundleInspection =
  | { ok: true; appDir: string; binary: string; bundleId: string; version: string }
  | { ok: false; reason: string }

function plistValue(plist: string, key: string): string | null {
  const result = spawnSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plist], { encoding: 'utf8', timeout: 10_000 })
  if (result.status !== 0) return null
  const value = (result.stdout ?? '').trim()
  return value || null
}

function isInsideDir(dir: string, candidate: string): boolean {
  const base = dir.endsWith('/') ? dir : dir + '/'
  return candidate === dir || candidate.startsWith(base)
}

/**
 * 「是 Chrome for Testing」校验：接受 .app 目录或其可执行文件路径。四道：Info.plist 可读、
 * CFBundleIdentifier 恰为 com.google.chrome.for.testing、可执行文件存在且有执行位、
 * realpath(可执行文件) 真实落在 realpath(App) 内（仿冒 bundle id 的软链/外部二进制挡下）。
 */
export function inspectAppBundle(appOrBinaryPath: string): AppBundleInspection {
  const path = appOrBinaryPath.trim()
  if (!path) return { ok: false, reason: '浏览器路径为空' }
  const appDir = path.endsWith('.app') ? path : dirname(dirname(dirname(path)))
  const plist = join(appDir, 'Contents', 'Info.plist')
  if (!existsSync(plist)) {
    return { ok: false, reason: `读不到 App 的 Info.plist（不是 .app 布局？）：${plist}` }
  }
  const bundleId = plistValue(plist, 'CFBundleIdentifier')
  if (!bundleId) {
    return { ok: false, reason: `Info.plist 缺 CFBundleIdentifier 或不可读：${plist}` }
  }
  if (bundleId !== CF_TESTING_BUNDLE_ID) {
    return { ok: false, reason: `bundle id 是「${bundleId}」，不是 Chrome for Testing（要求「${CF_TESTING_BUNDLE_ID}」）` }
  }
  const binary = join(appDir, CF_TESTING_BINARY_RELATIVE)
  if (!existsSync(binary)) {
    return { ok: false, reason: `Chrome for Testing 可执行文件不存在：${binary}` }
  }
  try {
    const stat = statSync(binary)
    if (!stat.isFile()) {
      return { ok: false, reason: `可执行文件位置不是普通文件：${binary}` }
    }
    if ((stat.mode & 0o111) === 0) {
      return { ok: false, reason: `可执行文件没有执行位：${binary}` }
    }
    const realBinary = realpathSync(binary)
    const realApp = realpathSync(appDir)
    if (!isInsideDir(realApp, realBinary)) {
      return { ok: false, reason: `可执行文件 realpath（${realBinary}）不在 App（${realApp}）内——bundle id 可能是仿冒的` }
    }
  } catch (error) {
    return { ok: false, reason: `可执行文件校验失败：${error instanceof Error ? error.message : String(error)}` }
  }
  const version = plistValue(plist, 'CFBundleShortVersionString') ?? ''
  return { ok: true, appDir, binary, bundleId, version }
}

// ------------------------------------------------------------------ 缓存与下载

export function scanCacheVersions(cacheRoot: string): CachedBrowserInstall[] {
  let entries: string[]
  try {
    entries = readdirSync(cacheRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
  const out: CachedBrowserInstall[] = []
  for (const name of entries) {
    if (!VERSION_PATTERN.test(name)) continue
    const appDir = join(cacheRoot, name, CF_TESTING_APP_NAME)
    const binary = join(appDir, CF_TESTING_BINARY_RELATIVE)
    if (!existsSync(binary)) continue
    out.push({ version: name, appDir, binary })
  }
  out.sort((a, b) => compareVersions(a.version, b.version))
  return out
}

export async function fetchLatestStableManifest(
  manifestUrl: string = CF_TESTING_MANIFEST_URL,
  timeoutMs: number = MANIFEST_TIMEOUT_MS,
): Promise<ManifestDownload> {
  const response = await fetch(manifestUrl, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
  if (!response.ok) throw new Error(`清单请求失败：HTTP ${response.status}`)
  const body = await response.json() as {
    channels?: { Stable?: { version?: string; downloads?: { chrome?: Array<{ platform?: string; url?: string }> } } }
  }
  const stable = body.channels?.Stable
  const version = stable?.version
  const entry = stable?.downloads?.chrome?.find((item) => item.platform === 'mac-arm64')
  // version 先过格式再进任何路径拼接，清单内容不可信。
  if (!version || !VERSION_PATTERN.test(version) || !entry?.url) {
    throw new Error('清单里没有 channels.Stable 的 mac-arm64 chrome 下载项（或版本号格式不对）')
  }
  return { version, zipUrl: entry.url }
}

export function manualInstallHint(cacheRoot: string): string {
  return [
    '自动解析 Chrome for Testing 失败且本机缓存为空。手动安装命令：',
    '  curl -f -o /tmp/chrome-mac-arm64.zip "https://storage.googleapis.com/chrome-for-testing-public/<最新稳定版>/mac-arm64/chrome-mac-arm64.zip"（最新稳定版号见 https://googlechromelabs.github.io/chrome-for-testing/ ）',
    '  ditto -x -k /tmp/chrome-mac-arm64.zip /tmp/chrome-for-testing-extract',
    `  mkdir -p "${cacheRoot}/<版本号>"`,
    `  # 若 <版本号> 下已有同名 App（坏的），先挪走再放新包，否则 mv 会把它挪进同名目录里：`,
    `  mv "${cacheRoot}/<版本号>/${CF_TESTING_APP_NAME}" "${cacheRoot}/.broken-<版本号>/" 2>/dev/null || true`,
    `  mv "/tmp/chrome-for-testing-extract/chrome-mac-arm64/${CF_TESTING_APP_NAME}" "${cacheRoot}/<版本号>/"`,
    `或设环境变量 POLO_ACCEPTANCE_CHROME 指向已安装的 Chrome for Testing 可执行文件（…/${CF_TESTING_APP_NAME}/Contents/MacOS/Google Chrome for Testing）。`,
  ].join('\n')
}

export function readLatestStableRecord(cacheRoot: string): { version: string; checkedAtMs: number } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(cacheRoot, LATEST_STABLE_RECORD_FILE), 'utf8'))
  } catch {
    return null
  }
  const record = parsed as Partial<LatestStableRecord>
  if (record.schema_version !== 1 || typeof record.version !== 'string' || typeof record.checked_at !== 'string') return null
  const checkedAtMs = Date.parse(record.checked_at)
  if (!Number.isFinite(checkedAtMs) || !VERSION_PATTERN.test(record.version)) return null
  return { version: record.version, checkedAtMs }
}

function writeLatestStableRecord(cacheRoot: string, version: string, checkedAtMs: number): void {
  const record: LatestStableRecord = {
    schema_version: 1,
    version,
    checked_at: new Date(checkedAtMs).toISOString(),
  }
  try {
    mkdirSync(cacheRoot, { recursive: true })
    writeFileSync(join(cacheRoot, LATEST_STABLE_RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  } catch { /* 记录写不进不影响解析（下次重查就是了） */ }
}

async function defaultDownloadZip(zipUrl: string, zipPath: string): Promise<void> {
  const controller = new AbortController()
  const connectTimer = setTimeout(
    () => controller.abort(new Error(`下载请求超时（${DOWNLOAD_CONNECT_TIMEOUT_MS}ms 没拿到响应头）`)),
    DOWNLOAD_CONNECT_TIMEOUT_MS,
  )
  let response: Response
  try {
    response = await fetch(zipUrl, { signal: controller.signal, redirect: 'error' })
  } finally {
    clearTimeout(connectTimer)
  }
  if (!response.ok || !response.body) throw new Error(`下载响应异常：HTTP ${response.status}`)
  const reader = response.body.getReader()
  const fd = openSync(zipPath, 'w')
  try {
    for (;;) {
      // 正文分块闲置看门狗：超时 abort 让下一个 read() 抛错（150MB 级正文不做总时限）。
      const idleTimer = setTimeout(
        () => controller.abort(new Error(`下载停滞（${DOWNLOAD_IDLE_TIMEOUT_MS}ms 没有新数据）`)),
        DOWNLOAD_IDLE_TIMEOUT_MS,
      )
      let chunk: Awaited<ReturnType<typeof reader.read>>
      try {
        chunk = await reader.read()
      } finally {
        clearTimeout(idleTimer)
      }
      if (chunk.done) break
      writeSync(fd, Buffer.from(chunk.value))
    }
  } finally {
    closeSync(fd)
  }
}

export interface DownloadInstallDeps {
  downloadZip?: (zipUrl: string, zipPath: string) => Promise<void>
  /** 全量进程命令行（版本裁剪的引用检查用，测试注入）；缺省 runPsCommandList。 */
  psCommandLines?: () => string
}

/** 安装成功后只保留最近 CACHE_KEEP_VERSIONS 个版本（每版 ~378MB）；刚装的这个必在保留集里。 */
function pruneOldCacheVersions(
  cacheRoot: string,
  keep: number = CACHE_KEEP_VERSIONS,
  psCommandLines: () => string = runPsCommandList,
): void {
  // 残留清理（y7）：.broken-* 一律清；.install-* 超过 1 天的清（正在进行的安装不碰）。
  try {
    for (const name of readdirSync(cacheRoot)) {
      const full = join(cacheRoot, name)
      try {
        if (name.startsWith('.broken-')) {
          rmSync(full, { recursive: true, force: true })
        } else if (name.startsWith('.install-') && Date.now() - statSync(full).mtimeMs > CACHE_STAGE_GARBAGE_AFTER_MS) {
          rmSync(full, { recursive: true, force: true })
        }
      } catch { /* 单个残留失败不挡 */ }
    }
  } catch { /* 缓存根读不了就算了 */ }
  const cached = scanCacheVersions(cacheRoot)
  if (cached.length <= keep) return
  let commandLines = ''
  let psOk = true
  try {
    commandLines = psCommandLines()
  } catch {
    psOk = false
  }
  if (!psOk) return // ps 不可用 → 无法确认引用，保守放弃版本裁剪
  for (const entry of cached.slice(0, cached.length - keep)) {
    if (commandLines.includes(join(cacheRoot, entry.version))) continue // 有进程引用（在跑的浏览器），跳过
    try { rmSync(join(cacheRoot, entry.version), { recursive: true, force: true }) } catch { /* 尽力删 */ }
  }
}

/**
 * 下载并安装进缓存：zip 与解压都落在缓存卷上的临时目录，解出 App 校验通过后原子 rename
 * 进 `<cacheRoot>/<版本>/`。目标已存在时：校验通过直接复用；校验不过挪到
 * `.broken-<版本>-<时间戳>`（同一次安装尾部的残留清理会把 .broken-* 一并清掉——按
 * 「只留最近两版、坏目录不保留」的口径）再装新的——坏目录能自愈。解出后去 quarantine。
 */
export async function downloadAndInstallChromeForTesting(
  download: ManifestDownload,
  cacheRoot: string,
  deps: DownloadInstallDeps = {},
): Promise<CachedBrowserInstall> {
  if (!VERSION_PATTERN.test(download.version)) {
    throw new Error(`版本号格式不对，拒绝拼缓存路径：${download.version}`)
  }
  // y8：只接受 https:，例外是本机回环主机允许 http:（测试与本地夹具用）。
  let zipHost = ''
  let zipProtocol = ''
  try {
    const zipUrl = new URL(download.zipUrl)
    zipHost = zipUrl.hostname
    zipProtocol = zipUrl.protocol
  } catch {
    throw new Error(`下载地址不是合法 URL：${download.zipUrl}`)
  }
  // URL.hostname 对 IPv6 带方括号（'[::1]'），两种形态都按回环放行。
  const loopback = zipHost === 'localhost' || zipHost === '127.0.0.1' || zipHost === '::1' || zipHost === '[::1]'
  if (zipProtocol !== 'https:' && !(zipProtocol === 'http:' && loopback)) {
    throw new Error(`下载地址只接受 https（本机回环允许 http）：${download.zipUrl}`)
  }

  const versionDir = join(cacheRoot, download.version)
  const targetApp = join(versionDir, CF_TESTING_APP_NAME)

  // x3：同版本目录在但校验不过（如丢了执行位）→ 先挪走坏的再装，让重装能自愈。
  const existing = scanCacheVersions(cacheRoot).find((entry) => entry.version === download.version)
  if (existing) {
    if (inspectAppBundle(existing.binary).ok) return existing
    try {
      renameSync(existing.appDir, join(cacheRoot, `.broken-${download.version}-${Date.now()}`))
    } catch {
      try { rmSync(existing.appDir, { recursive: true, force: true }) } catch { /* 挪不走删不掉就交给 rename 冲突路径 */ }
    }
  }

  mkdirSync(cacheRoot, { recursive: true })
  // 打断的安装留下半截 .install-* 暂存（真机实测：弱网下载 ~12.5 分钟，一次打断留 128MB，
  // 原口径要等 24h 残留清理）。开始新安装前先清掉 10 分钟没动静的旧暂存；进行中的安装
  // 靠 zip（下载结束时刻）与 extract/（解压开始时刻）的新鲜 mtime 兜底（ditto 会把解出
  // 条目的 mtime 回写成归档旧值，靠不住），尾巴硬上限 ≈ 6 分钟 < 门槛，对账说明见
  // INSTALL_STAGE_STALE_AFTER_MS。.broken-* 口径不变（仍由安装尾部的残留清理统一清）。
  let stageEntries: string[] = []
  try {
    stageEntries = readdirSync(cacheRoot)
  } catch { /* 缓存根读不了：旧暂存留给下次，新暂存照常建 */ }
  for (const name of stageEntries) {
    if (!name.startsWith('.install-')) continue
    const full = join(cacheRoot, name)
    // 逐条容错：删不掉的跳过，继续清下一个（同安装尾部残留清理口径），不整批放弃。
    try {
      if (Date.now() - newestMtimeMs(full) > INSTALL_STAGE_STALE_AFTER_MS) {
        rmSync(full, { recursive: true, force: true })
      }
    } catch { /* 单个暂存删除失败不挡后面的 */ }
  }
  const stageDir = mkdtempSync(join(cacheRoot, '.install-'))
  try {
    const extractDir = join(stageDir, 'extract')
    mkdirSync(extractDir, { recursive: true })
    const zipPath = join(stageDir, 'chrome-mac-arm64.zip')
    await (deps.downloadZip ?? defaultDownloadZip)(download.zipUrl, zipPath)
    const ditto = spawnSync('ditto', ['-x', '-k', zipPath, extractDir], { timeout: 300_000 })
    if (ditto.status !== 0) {
      throw new Error(`ditto 解压失败（exit ${ditto.status}）`)
    }
    const extractedApp = join(extractDir, 'chrome-mac-arm64', CF_TESTING_APP_NAME)
    const verdict = inspectAppBundle(extractedApp)
    if (!verdict.ok) throw new Error(`下载内容不是 Chrome for Testing：${verdict.reason}`)
    // 首次启动防 Gatekeeper 拦截：有 quarantine 属性就去掉（失败不挡流程）。
    spawnSync('xattr', ['-rd', 'com.apple.quarantine', extractedApp], { timeout: 30_000 })

    mkdirSync(versionDir, { recursive: true })
    let installed = false
    try {
      renameSync(extractedApp, targetApp)
      installed = true
    } catch {
      // 目标已存在（并发装同版本，或上次留下坏目录）。
      if (inspectAppBundle(targetApp).ok) {
        // 好的：复用现有，丢掉本次解出的。
      } else {
        // 坏的：挪到 .broken-<版本>-<时间戳>，再装新的（同次安装尾部的残留清理会清掉 .broken-*）。
        try {
          renameSync(targetApp, join(cacheRoot, `.broken-${download.version}-${Date.now()}`))
        } catch { /* 挪不走就直接覆盖试试 */ }
        renameSync(extractedApp, targetApp)
        installed = true
      }
    }
    const binary = join(targetApp, CF_TESTING_BINARY_RELATIVE)
    if (!existsSync(binary)) throw new Error(`安装后可执行文件缺失：${binary}`)
    if (installed) pruneOldCacheVersions(cacheRoot, CACHE_KEEP_VERSIONS, deps.psCommandLines)
    return { version: download.version, appDir: targetApp, binary }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

// ------------------------------------------------------------------ 归属身份核对（Blocker 四道）

export interface OwnershipIdentityDeps {
  /** 取 pid 命令行（测试注入）；缺省 launch.ts 的 commandLineOf。 */
  commandLineImpl?: (pid: number) => string | null
  /** 端口监听者 pid 集合（测试注入）；null=查不到（按不信任处理）；缺省 lsof。 */
  portListenerPidsImpl?: (port: number) => number[] | null
}

function defaultPortListenerPids(port: number): number[] | null {
  const result = spawnSync('lsof', ['-nP', '-iTCP:' + String(port), '-sTCP:LISTEN', '-Fp'], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, LC_ALL: 'C' },
  })
  if (result.error || result.status === null || result.status > 1) return null
  return [...(result.stdout ?? '').matchAll(/^p(\d+)$/gm)]
    .map((m) => Number.parseInt(m[1] ?? '', 10))
    .filter((pid) => Number.isInteger(pid))
}

export type IdentityVerdict =
  | { ok: true }
  | { ok: false; kind: 'unverifiable' | 'mismatch'; reason: string }

/**
 * 第二道：记录与进程身份核对。两类不过：
 * - mismatch（pid 非正整数、binary 不是 Chrome for Testing 布局、bundle_id 不对、命令行
 *   对不上）——记录很可能是伪造或 pid 已被复用，只删记录、绝不动进程与目录。x4 的两条
 *   廉价约束保证照抄目标命令行的伪造记录也过不了：binary 必须以 …/Contents/MacOS/
 *   Google Chrome for Testing 结尾（.app 目录名不限——POLO_ACCEPTANCE_CHROME 允许指向
 *   改名后的 App 目录），且 bundle_id 恰为 com.google.chrome.for.testing；正式版 Chrome
 *   的二进制以 …/Contents/MacOS/Google Chrome 结尾，仍被排除。
 * - unverifiable（y3：取不到命令行——ps 一时失败、僵尸等）——不能确认也不能否定，
 *   保留记录不发信号、不动目录。
 */
export function recordIdentityMatchesProcess(
  record: Pick<OwnershipRecord, 'pid' | 'binary' | 'user_data_dir' | 'bundle_id'>,
  deps: OwnershipIdentityDeps = {},
): IdentityVerdict {
  if (!Number.isInteger(record.pid) || record.pid <= 0) {
    return { ok: false, kind: 'mismatch', reason: `pid 不是正整数（${String(record.pid)}）` }
  }
  if (!record.binary.endsWith(`/${CF_TESTING_BINARY_RELATIVE}`)) {
    return {
      ok: false,
      kind: 'mismatch',
      reason: `binary 不是 Chrome for Testing 布局（…/${CF_TESTING_BINARY_RELATIVE}）：${record.binary}`,
    }
  }
  if (record.bundle_id !== CF_TESTING_BUNDLE_ID) {
    return { ok: false, kind: 'mismatch', reason: `bundle_id 不是 ${CF_TESTING_BUNDLE_ID}：${record.bundle_id}` }
  }
  const commandLine = (deps.commandLineImpl ?? commandLineOf)(record.pid)
  if (commandLine === null || commandLine.length === 0) {
    return { ok: false, kind: 'unverifiable', reason: `取不到 pid ${record.pid} 的命令行（ps 一时失败或进程为僵尸），无法核对身份` }
  }
  if (!commandLine.startsWith(record.binary)) {
    return { ok: false, kind: 'mismatch', reason: `pid ${record.pid} 的命令行不是记录里的二进制（${record.binary}）` }
  }
  if (!commandLine.includes(`--user-data-dir=${record.user_data_dir}`)) {
    return { ok: false, kind: 'mismatch', reason: `pid ${record.pid} 的命令行不带本次 --user-data-dir=${record.user_data_dir}` }
  }
  return { ok: true }
}

/**
 * 第三道：调试端口监听者必须恰为 record.pid（lsof -nP -iTCP:<port> -sTCP:LISTEN -Fp）。
 * lsof 缺失、出错、查不到或对不上 → false：不发 Browser.close（防止把关闭命令打到
 * 复用了该端口的别人进程上）。
 */
export function portOwnedByPid(
  port: number,
  pid: number,
  deps: OwnershipIdentityDeps = {},
): boolean {
  if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(pid) || pid <= 0) return false
  const listeners = (deps.portListenerPidsImpl ?? defaultPortListenerPids)(port)
  if (listeners === null) return false
  return listeners.length === 1 && listeners[0] === pid
}

/**
 * 第四道：身份目录删除的安全检查——realpath 后必须恰在 os.tmpdir() 直下、且基名以本入口
 * 前缀开头。不满足 → 不删（dir-skipped），只删归属记录。trustDir=true 仅限 start 自己清理
 * 刚 mkdtemp 出来的身份目录（所有权由构造保证，但仍要求前缀符合）。
 */
export function isSafeIdentityDir(userDataDir: string, trustDir = false): boolean {
  try {
    const real = realpathSync(userDataDir)
    if (!basename(real).startsWith(OWNERSHIP_RECORD_PREFIX)) return false
    if (trustDir) return true
    return dirname(real) === realpathSync(tmpdir())
  } catch {
    return false
  }
}

/** 清一次性现场：身份目录（过第四道检查才删）+ 归属记录（尽力删）。 */
function cleanupOwnership(
  userDataDir: string | undefined,
  recordPath: string | undefined,
  options: { trustDir?: boolean } = {},
): { dirRemoved: boolean; dirSkipped: boolean; recordRemoved: boolean } {
  let dirRemoved = false
  let dirSkipped = false
  let recordRemoved = false
  if (userDataDir) {
    if (!existsSync(userDataDir)) {
      // 没什么可删。
    } else if (isSafeIdentityDir(userDataDir, options.trustDir === true)) {
      try {
        rmSync(userDataDir, { recursive: true, force: true })
        dirRemoved = true
      } catch {
        dirSkipped = true
      }
    } else {
      dirSkipped = true
    }
  }
  if (recordPath) {
    try {
      unlinkSync(recordPath)
      recordRemoved = true
    } catch { /* 尽力删 */ }
  }
  return { dirRemoved, dirSkipped, recordRemoved }
}

// ------------------------------------------------------------------ 解析器

export interface ResolveAcceptanceBrowserDeps {
  cacheRoot?: string
  env?: Record<string, string | undefined>
  fetchManifest?: () => Promise<ManifestDownload>
  downloadInstall?: (download: ManifestDownload, cacheRoot: string) => Promise<CachedBrowserInstall>
  refresh?: boolean
  now?: () => number
}

/** 缓存里版本最新的一版（清单查询/下载失败时的最后防线）；空则报错给手动安装命令。 */
function fallbackToCache(cacheRoot: string, reason: string, note?: string): ResolvedAcceptanceBrowser {
  const cached = scanCacheVersions(cacheRoot)
  const latest = cached[cached.length - 1]
  if (!latest) {
    throw new LiveAdminError(
      'ACCEPTANCE_BROWSER_UNAVAILABLE',
      `没有可用的 Chrome for Testing（${reason}），缓存 ${cacheRoot} 也是空的。\n${manualInstallHint(cacheRoot)}`,
      1,
    )
  }
  const verdict = inspectAppBundle(latest.binary)
  if (!verdict.ok) {
    throw new LiveAdminError(
      'ACCEPTANCE_BROWSER_UNAVAILABLE',
      `缓存里的 Chrome for Testing 校验失败：${verdict.reason}。\n${manualInstallHint(cacheRoot)}`,
      1,
    )
  }
  const fullNote = `${note ? note + '；' : ''}${reason}，回落到缓存最新 ${latest.version}`
  return { binary: verdict.binary, appDir: verdict.appDir, version: latest.version, bundleId: verdict.bundleId, source: 'cache', note: fullNote }
}

/**
 * 解析测试专用浏览器：顺序见文件头。env 直指时 bundle id 校验不过直接拒绝、不回落。
 */
export async function resolveAcceptanceBrowser(
  deps: ResolveAcceptanceBrowserDeps = {},
): Promise<ResolvedAcceptanceBrowser> {
  const cacheRoot = deps.cacheRoot ?? ACCEPTANCE_CACHE_ROOT
  const env = deps.env ?? process.env
  const now = deps.now ?? Date.now
  const explicit = env.POLO_ACCEPTANCE_CHROME?.trim()
  if (explicit) {
    const verdict = inspectAppBundle(explicit)
    if (!verdict.ok) {
      throw new LiveAdminError(
        'ACCEPTANCE_BROWSER_NOT_FOR_TESTING',
        `POLO_ACCEPTANCE_CHROME 指向的不是 Chrome for Testing：${verdict.reason}（路径：${explicit}）。拒绝启动，不回退到其他浏览器。`,
        1,
      )
    }
    return { binary: verdict.binary, appDir: verdict.appDir, version: verdict.version, bundleId: verdict.bundleId, source: 'env' }
  }

  const record = readLatestStableRecord(cacheRoot)
  const recordFresh =
    record !== null
    && now() - record.checkedAtMs >= 0
    && now() - record.checkedAtMs < LATEST_STABLE_REFRESH_AFTER_MS
  const notes: string[] = []

  let target: { version: string; zipUrl?: string }
  if (deps.refresh === true || !recordFresh) {
    try {
      const manifest = await (deps.fetchManifest ?? (() => fetchLatestStableManifest()))()
      writeLatestStableRecord(cacheRoot, manifest.version, now())
      target = { version: manifest.version, zipUrl: manifest.zipUrl }
      if (deps.refresh === true) notes.push('--refresh 已强制重查清单')
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (record) {
        // 清单查询失败：沿用上次记录的版本号（24h 内外一致），失败再回落缓存。
        target = { version: record.version }
        notes.push(`清单查询失败（${reason}），沿用上次版本 ${record.version}`)
      } else {
        return fallbackToCache(cacheRoot, `查询最新稳定版失败（${reason}）`, deps.refresh === true ? 'resolve --refresh 也未能查询清单' : undefined)
      }
    }
  } else {
    // 24h 内记录命中：不打网络；缓存缺该版本时按可预测 URL 下载。
    target = { version: record.version }
  }

  try {
    const cached = scanCacheVersions(cacheRoot).find((entry) => entry.version === target.version)
    if (cached) {
      const verdict = inspectAppBundle(cached.binary)
      if (verdict.ok) {
        return {
          binary: verdict.binary,
          appDir: verdict.appDir,
          version: cached.version,
          bundleId: verdict.bundleId,
          source: 'cache',
          ...(notes.length > 0 ? { note: notes.join('；') } : {}),
        }
      }
      // x3：目录在但校验不过（如丢了执行位）——不直接回落别的版本，先对目标版本重装
      // （安装函数会把坏目录挪到 .broken- 再装）；装不上才走下面的回落。
      notes.push(`缓存版本 ${target.version} 校验不过（${verdict.reason}），重装`)
    }
    const downloadInstall = deps.downloadInstall ?? ((download: ManifestDownload) => downloadAndInstallChromeForTesting(download, cacheRoot))
    const install = await downloadInstall({ version: target.version, zipUrl: target.zipUrl ?? predictableZipUrl(target.version) }, cacheRoot)
    const verdict = inspectAppBundle(install.binary)
    if (!verdict.ok) {
      return fallbackToCache(cacheRoot, `版本 ${target.version} 的安装产物校验失败（${verdict.reason}）`, notes.join('；') || undefined)
    }
    return {
      binary: verdict.binary,
      appDir: verdict.appDir,
      version: install.version,
      bundleId: verdict.bundleId,
      source: 'download',
      ...(notes.length > 0 ? { note: notes.join('；') } : {}),
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return fallbackToCache(cacheRoot, `版本 ${target.version} 下载安装失败（${reason}）`, notes.join('；') || undefined)
  }
}

// ------------------------------------------------------------------ 启动

export interface StartAcceptanceBrowserOptions extends OwnershipIdentityDeps {
  headed?: boolean
  /** 固定调试端口；0（默认）= --remote-debugging-port=0 让 Chrome 自选。 */
  port?: number
  /** 额外参数，透传给浏览器（如 browser-login-real 传 --disable-gpu 保持视口等价）。 */
  extraArgs?: string[]
  /** 启动方（进程内调用并自己负责关闭的调用方，如 browser-login-real）进程号——写进归属
   *  记录 owner_pid，启动方退出后下一次 sweep 立刻收掉该浏览器；命令行 start 不传（打印完
   *  即退出，之后由 Agent 会话经调试地址使用浏览器，按 24 小时宽限口径巡检）。 */
  ownerPid?: number
  resolveBrowser?: () => Promise<ResolvedAcceptanceBrowser>
  spawnImpl?: (binary: string, args: string[]) => ChildProcess
  recordsDir?: string
  userDataDirRoot?: string
  startTimeoutMs?: number
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH'
  }
}

/** 连调试 WebSocket 发 Browser.close（发完即关连接；浏览器收到后自行退出）。
 *  不用 CdpClient：它的 send 以「收到响应」为成功，而浏览器对 Browser.close 的应答是
 *  直接断开连接——成功与失败无法区分；这里用裸 WS，发出即视为送达。 */
function requestBrowserCloseViaCdp(wsUrl: string, timeoutMs = 5000): Promise<void> {
  return new Promise((resolveSend, rejectSend) => {
    let ws: WebSocket
    try {
      ws = new WebSocket(wsUrl)
    } catch (error) {
      rejectSend(error instanceof Error ? error : new Error(String(error)))
      return
    }
    const timer = setTimeout(() => {
      try { ws.close() } catch { /* 已关 */ }
      rejectSend(new Error(`Browser.close 请求超时（${timeoutMs}ms）`))
    }, timeoutMs)
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
      clearTimeout(timer)
      try { ws.close() } catch { /* 已关 */ }
      resolveSend()
    })
    ws.addEventListener('error', () => {
      clearTimeout(timer)
      rejectSend(new Error('Browser.close 的 WebSocket 连接失败'))
    })
  })
}

async function waitUntilDead(pid: number, timeoutMs: number, isAlive: (pid: number) => boolean): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true
    await sleep(Math.min(200, Math.max(25, Math.floor(timeoutMs / 20))))
  }
  return !isAlive(pid)
}

export async function startAcceptanceBrowser(
  options: StartAcceptanceBrowserOptions = {},
): Promise<StartedBrowser> {
  const resolved = await (options.resolveBrowser ?? (() => resolveAcceptanceBrowser()))()
  const verdict = inspectAppBundle(resolved.binary)
  if (!verdict.ok) {
    throw new LiveAdminError(
      'ACCEPTANCE_BROWSER_NOT_FOR_TESTING',
      `解析出的浏览器不是 Chrome for Testing，拒绝启动：${verdict.reason}`,
      1,
    )
  }

  const spawnImpl = options.spawnImpl ?? ((binary, args) => nodeSpawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] }))
  const recordsDir = options.recordsDir ?? tmpdir()
  const userDataDirRoot = options.userDataDirRoot ?? tmpdir()
  const startTimeoutMs = options.startTimeoutMs ?? 20_000
  const requestedPort = options.port ?? 0

  const userDataDir = mkdtempSync(join(userDataDirRoot, OWNERSHIP_RECORD_PREFIX))
  const recordPath = join(recordsDir, `${OWNERSHIP_RECORD_PREFIX}${randomUUID()}.json`)

  // extraArgs 已带 --incognito 时不重复加（幂等去重：调用方意图与本默认一致，不算静默忽略）。
  const wantsIncognito = !(options.extraArgs ?? []).includes('--incognito')
  const args = [
    ...(options.headed ? [] : ['--headless=new']),
    // 真机实测（POO-547 验收 2026-12-26）：Chrome for Testing 159 以持久身份启动时
    // Page.navigate 挂起（网络日志停在 URL_REQUEST_START_JOB，无代理/建连记录），
    // 隐身身份 0.25s 返回 200；隐身也正合「一次性身份、什么都不留下」的语义。勿删。
    ...(wantsIncognito ? ['--incognito'] : []),
    // 用户实报（2026-12-26）：CfT 读钥匙串「Chromium Safe Storage」加密 cookie，与用户
    // 正式版是不同程序，macOS 每个实例都弹系统授权框（无头也弹）。--use-mock-keychain
    // 改用固定假钥匙、完全不碰真实钥匙串（Puppeteer/Playwright 同款通行做法）——一次性
    // 身份本就不需要真实钥匙串保护。勿删。
    '--use-mock-keychain',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1440,900',
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${requestedPort}`,
    ...(options.extraArgs ?? []),
    'about:blank',
  ]
  // x5：spawnImpl 同步抛错（如 ENOEXEC）也要清掉身份目录，并以 CHROME_LAUNCH_FAILED 报出。
  let child: ChildProcess
  try {
    child = spawnImpl(verdict.binary, args)
  } catch (error) {
    cleanupOwnership(userDataDir, recordPath, { trustDir: true })
    throw new LiveAdminError('CHROME_LAUNCH_FAILED', `spawn 失败：${error instanceof Error ? error.message : String(error)}`, 1)
  }
  const pid = child.pid ?? -1

  // spawn 失败（ENOENT/EACCES 等）不触发 exit 事件，必须单独接 error；失败信号并入
  // discovery 的 race（x5），不等满启动超时。
  let spawnFailed: Error | null = null
  child.on('error', (error: Error) => {
    spawnFailed = error
  })

  /** 启动失败时的快速收尾：杀进程（pid 合法才发信号）、删身份目录、删「启动中」记录。 */
  const failStart = async (code: string, message: string, hint?: string): Promise<never> => {
    if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) {
      try { process.kill(pid, 'SIGTERM') } catch { /* 已退 */ }
      const deadline = Date.now() + 2000
      while (Date.now() < deadline && processAlive(pid)) await sleep(100)
      try {
        if (processAlive(pid)) process.kill(pid, 'SIGKILL')
      } catch { /* 已退 */ }
    }
    cleanupOwnership(userDataDir, recordPath, { trustDir: true })
    throw new LiveAdminError(code, message, 1, hint)
  }

  // pid 非正整数绝不进任何信号路径。
  if (!Number.isInteger(pid) || pid <= 0) {
    cleanupOwnership(userDataDir, recordPath, { trustDir: true })
    throw new LiveAdminError('CHROME_LAUNCH_FAILED', `spawn 没返回有效 pid（${String(child.pid)}），拒绝继续`, 1)
  }

  // m9：spawn 一成功就先写「启动中」临时记录（ws_url 空、port 0）——启动方在中间被掐断，
  // sweep 也能看见这个浏览器。拿到调试地址后再更新同一份记录。
  const writeRecord = (wsUrl: string, port: number): void => {
    const record: OwnershipRecord = {
      schema_version: 1,
      pid,
      port,
      owner_pid: typeof options.ownerPid === 'number' && Number.isInteger(options.ownerPid) && options.ownerPid > 0 ? options.ownerPid : null,
      ws_url: wsUrl,
      user_data_dir: userDataDir,
      binary: verdict.binary,
      version: verdict.version || resolved.version,
      bundle_id: verdict.bundleId,
      started_at: new Date().toISOString(),
      launcher_cwd: process.cwd(),
    }
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  }
  writeRecord('', 0)

  // —— 发现调试端口。固定端口直接轮询 /json/version；随机端口从 stderr 的 DevTools
  //    listening 行取实际端口（分块可能截断行，先累积再匹配）。拿到地址后一律再核对
  //    固定端口的监听者就是本进程（M2：端口被别人占时绝不把别人的地址写进记录）。
  const discoverEndpoint = async (): Promise<{ port: number; wsUrl: string }> => {
    const deadline = Date.now() + startTimeoutMs
    let actualPort: number
    if (requestedPort > 0) {
      actualPort = requestedPort
    } else {
      let stderrText = ''
      const portFromStderr = new Promise<number>((resolvePort) => {
        child.stderr?.on('data', (chunk: Buffer) => {
          stderrText = (stderrText + String(chunk)).slice(-64 * 1024)
          const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrText)
          if (match) resolvePort(Number.parseInt(match[1] ?? '', 10))
        })
      })
      portFromStderr.catch(() => {})
      const exitedEarly = new Promise<null>((resolveExit) => {
        child.once('exit', () => resolveExit(null))
      })
      exitedEarly.catch(() => {})
      // x5：spawn 异步失败（EACCES 等）也立即收，不等满启动超时。
      const spawnFailedEarly = new Promise<null>((resolveFail) => {
        child.on('error', () => resolveFail(null))
      })
      spawnFailedEarly.catch(() => {})
      // 计时器 unref + race 出结果即清：CLI start 打完 JSON 要能立刻退出。
      let startTimer: ReturnType<typeof setTimeout> | null = null
      const timeout = new Promise<null>((resolveTimer) => {
        startTimer = setTimeout(() => resolveTimer(null), startTimeoutMs)
        startTimer?.unref?.()
      })
      const race = await Promise.race([portFromStderr.catch(() => null), exitedEarly, spawnFailedEarly, timeout])
      if (startTimer) clearTimeout(startTimer)
      if (race === null) {
        const early = child.exitCode !== null || child.signalCode !== null
        return await failStart(
          'CHROME_LAUNCH_FAILED',
          early
            ? `Chrome for Testing 提前退出（没等到 DevTools 监听端口就退了）${spawnFailed ? `：${String(spawnFailed)}` : ''}`
            : `${startTimeoutMs}ms 内没等到 Chrome for Testing 的 DevTools 监听端口（stderr 没出现 DevTools listening 行）`,
          '确认缓存里的 Chrome for Testing 可用：bun apps/electron/e2e/live-admin/acceptance-browser.ts resolve',
        )
      }
      actualPort = race
    }

    let wsUrl: string | null = null
    while (Date.now() < deadline && wsUrl === null) {
      if (child.exitCode !== null || child.signalCode !== null || spawnFailed !== null) break
      wsUrl = await fetchBrowserWsUrl(actualPort, 2000).catch(() => null)
      if (wsUrl === null) await sleep(300)
    }
    if (wsUrl === null) {
      return await failStart(
        'CHROME_LAUNCH_FAILED',
        spawnFailed !== null
          ? `spawn 失败：${String(spawnFailed)}`
          : `${startTimeoutMs}ms 内没从 /json/version 拿到浏览器级调试地址（端口 ${actualPort}）`,
        '确认 Chrome for Testing 能起：bun apps/electron/e2e/live-admin/acceptance-browser.ts resolve && bun acceptance-browser.ts start',
      )
    }
    if (requestedPort > 0) {
      // 端口被别人占：Chrome 起不来或根本没监听这个端口，/json/version 返回的是别人的——
      // 绝不把别人的调试地址写进记录。
      const listeners = (options.portListenerPidsImpl ?? defaultPortListenerPids)(actualPort)
      if (listeners === null || !(listeners.length === 1 && listeners[0] === pid)) {
        return await failStart(
          'PORT_OCCUPIED',
          `调试端口 ${requestedPort} 没有被本进程（pid ${pid}）监听（lsof 查到的监听者：${listeners === null ? '未知' : listeners.join('、') || '无'}）——换 --port 或用随机端口（默认）`,
        )
      }
    }
    return { port: actualPort, wsUrl }
  }

  const { port: browserPort, wsUrl } = await discoverEndpoint()
  writeRecord(wsUrl, browserPort)

  // CLI start 要退出而浏览器留下：unref 子进程与 stderr 管道（不 destroy，避免 SIGPIPE）。
  try { (child as unknown as { unref?: () => void }).unref?.() } catch { /* 不支持就不 unref */ }
  try { (child.stderr as unknown as { unref?: () => void } | null)?.unref?.() } catch { /* 同上 */ }

  return {
    child,
    pid,
    port: browserPort,
    wsUrl,
    userDataDir,
    binary: verdict.binary,
    version: verdict.version || resolved.version,
    bundleId: verdict.bundleId,
    recordPath,
    record: parseOwnershipRecordFile(recordPath),
  }
}

// ------------------------------------------------------------------ 关闭

export interface CloseAcceptanceBrowserOptions extends OwnershipIdentityDeps {
  closeWaitMs?: number
  termWaitMs?: number
  killWaitMs?: number
  isAlive?: (pid: number) => boolean
  signal?: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void
  /** /json/version 取 ws 地址（测试注入假端点）；缺省 cdp.ts 的 fetchBrowserWsUrl。 */
  fetchWsUrlImpl?: (port: number) => Promise<string>
  /** 发 Browser.close（测试注入）；缺省裸 WebSocket 版 requestBrowserCloseViaCdp（发出即视为送达）。 */
  requestCloseImpl?: (wsUrl: string) => Promise<void>
  cleanup?: boolean
}

/**
 * 关闭流程：身份核对（pid 正整数；binary 必填且须为 Chrome for Testing 布局（…/Contents/
 * MacOS/Google Chrome for Testing，.app 目录名不限）+ bundle_id 正确；命令行以
 * 记录 binary 开头且带本次 --user-data-dir）→ 第三道端口监听核对过了才发 CDP
 * Browser.close（地址一律取 /json/version）等最多 20s → SIGTERM 5s → SIGKILL。
 * mismatch（含 binary/bundleId 缺省）只删记录、绝不动进程与目录；unverifiable（取不到
 * 命令行）保留记录不发信号；SIGKILL 后仍未退出则保留记录与目录（record_kept）。
 * 正常退出删身份目录（过第四道检查）与归属记录。
 */
export async function closeAcceptanceBrowser(
  target: { pid: number; port: number; userDataDir?: string; recordPath?: string; binary: string; bundleId: string },
  options: CloseAcceptanceBrowserOptions = {},
): Promise<CloseReceipt> {
  const startedAt = Date.now()
  const closeWaitMs = options.closeWaitMs ?? CLOSE_WAIT_MS
  const termWaitMs = options.termWaitMs ?? TERM_WAIT_MS
  const killWaitMs = options.killWaitMs ?? KILL_WAIT_MS
  const isAlive = options.isAlive ?? processAlive
  const signal = options.signal ?? ((pid, sig) => { try { process.kill(pid, sig) } catch { /* 已退 */ } })
  const fetchWs = options.fetchWsUrlImpl ?? ((port) => fetchBrowserWsUrl(port, 3000))
  const requestClose = options.requestCloseImpl ?? requestBrowserCloseViaCdp

  const finish = (via: BrowserCloseVia, exited: boolean, extra: Partial<CloseReceipt> = {}): CloseReceipt => ({
    via,
    elapsed_ms: Date.now() - startedAt,
    pid: target.pid,
    port: target.port,
    exited,
    ...extra,
  })
  /** 身份核对不过（mismatch）：只删记录，进程与目录都不动。 */
  const finishMismatch = (via: BrowserCloseVia): CloseReceipt => {
    if (target.recordPath && options.cleanup !== false) {
      try { unlinkSync(target.recordPath) } catch { /* 尽力删 */ }
    }
    return finish(via, false)
  }

  // 第一道：pid 必须是正整数——负 pid 会按进程组发信号（-1 = 本用户全部进程），绝不放行。
  if (!Number.isInteger(target.pid) || target.pid <= 0) {
    return finish('invalid', false)
  }

  // 已经不在：只清现场（目录过第四道检查）。
  if (!isAlive(target.pid)) {
    const cleanupResult = options.cleanup !== false ? cleanupOwnership(target.userDataDir, target.recordPath) : { dirRemoved: false, dirSkipped: false, recordRemoved: false }
    return finish('already-exited', true, cleanupResult.dirSkipped ? { dir_skipped: true } : {})
  }

  // 第二道：进程身份核对。binary/bundleId 缺省时没有核对材料，同样按身份核对不过处理
  // （x1：绝不发任何信号）；取不到命令行（unverifiable）保留记录不动。
  const identity = recordIdentityMatchesProcess(
    { pid: target.pid, binary: typeof target.binary === 'string' ? target.binary : '', user_data_dir: target.userDataDir ?? '', bundle_id: typeof target.bundleId === 'string' ? target.bundleId : '' },
    options,
  )
  if (!identity.ok) {
    if (identity.kind === 'unverifiable') {
      return finish('unverifiable', false)
    }
    return finishMismatch('pid-reused')
  }

  // 第三道：端口监听者恰为本 pid 才发 Browser.close（防止端口复用把关闭命令打给别人）。
  const maySendBrowserClose = portOwnedByPid(target.port, target.pid, options)
  let sent = false
  if (maySendBrowserClose) {
    try {
      const wsUrl = await fetchWs(target.port)
      await requestClose(wsUrl)
      sent = true
    } catch { /* 端点不响应 → 升级 */ }
  }
  if (await waitUntilDead(target.pid, sent ? closeWaitMs : 300, isAlive)) {
    // y2：Browser.close 实际没发出（第三道拦下/端点不可达），进程是自己退的——按实情记，
    // 不冒领 browser-close。
    const via: BrowserCloseVia = sent ? 'browser-close' : 'already-exited'
    const cleanupResult = options.cleanup !== false ? cleanupOwnership(target.userDataDir, target.recordPath) : { dirRemoved: false, dirSkipped: false, recordRemoved: false }
    return finish(via, true, cleanupResult.dirSkipped ? { dir_skipped: true } : {})
  }

  // SIGTERM。
  signal(target.pid, 'SIGTERM')
  if (await waitUntilDead(target.pid, termWaitMs, isAlive)) {
    const cleanupResult = options.cleanup !== false ? cleanupOwnership(target.userDataDir, target.recordPath) : { dirRemoved: false, dirSkipped: false, recordRemoved: false }
    return finish('sigterm', true, cleanupResult.dirSkipped ? { dir_skipped: true } : {})
  }

  // SIGKILL；仍未退出则保留记录与目录（回执如实写 record_kept）。
  signal(target.pid, 'SIGKILL')
  const exited = await waitUntilDead(target.pid, killWaitMs, isAlive)
  if (!exited) {
    return finish('sigkill', false, { record_kept: true })
  }
  const cleanupResult = options.cleanup !== false ? cleanupOwnership(target.userDataDir, target.recordPath) : { dirRemoved: false, dirSkipped: false, recordRemoved: false }
  return finish('sigkill', true, cleanupResult.dirSkipped ? { dir_skipped: true } : {})
}

// ------------------------------------------------------------------ sweep（巡检遗留）

export type SweepAction = 'cleaned-dead' | 'closed-stale' | 'closed-orphaned' | 'kept' | 'invalid' | 'pid-reused'

export interface SweepEntry {
  recordPath: string
  pid: number
  port: number | null
  action: SweepAction
  detail: string
  /** 记录的 started_at（invalid 记录没有）；预检日志行列 kept 条目用。 */
  startedAt?: string | null
  receipt?: CloseReceipt
}

export interface SweepResult {
  entries: SweepEntry[]
  cleaned: number
  /** 陈旧（>24h 且无连接）按关闭流程收掉的条数。 */
  closed: number
  /** 启动方已退出且无连接、立刻按关闭流程收掉的条数（不看启动时间）。 */
  closedOrphaned: number
  kept: number
  /** 归属记录形状/字段非法：只报不动。 */
  invalid: number
  /** 记录与进程身份对不上（pid 被复用或伪造）：只删记录，进程与目录不动。 */
  pidReused: number
}

export interface SweepDeps extends OwnershipIdentityDeps {
  recordsDir?: string
  now?: () => number
  isAlive?: (pid: number) => boolean
  hasActiveConnections?: (port: number) => boolean
  closeImpl?: typeof closeAcceptanceBrowser
  staleAfterMs?: number
}

/** lsof 查调试端口有没有 ESTABLISHED 连接；lsof 不可用/查不到结果时按「有连接」处理（不动）。 */
export function portHasEstablishedConnections(port: number): boolean {
  const result = spawnSync('lsof', ['-iTCP:' + String(port), '-sTCP:ESTABLISHED', '-Fp'], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, LC_ALL: 'C' },
  })
  if (result.error || result.status === null || result.status > 1) return true
  return /^p\d+/m.test(result.stdout ?? '')
}

/**
 * sweep：逐条归属记录处理。pid/形状非法 → invalid 不动；进程已不在 → 清现场（目录过
 * 第四道检查）；进程还在但身份核对不过 → pid-reused 只删记录；核对过后——记录带 owner_pid
 * 且启动方已退出且调试端口无已建立连接 → 立刻按关闭流程收掉（closed-orphaned，不看启动
 * 时间，会话被掐断后的遗留在下一次巡检即清）；否则陈旧（>24h）且无连接 → closed-stale；
 * 其余不动。只动带本入口归属记录的浏览器。
 */
export async function sweepAcceptanceBrowsers(deps: SweepDeps = {}): Promise<SweepResult> {
  const recordsDir = deps.recordsDir ?? tmpdir()
  const now = deps.now ?? Date.now
  const isAlive = deps.isAlive ?? processAlive
  const hasActiveConnections = deps.hasActiveConnections ?? portHasEstablishedConnections
  const closeImpl = deps.closeImpl ?? closeAcceptanceBrowser
  const staleAfterMs = deps.staleAfterMs ?? SWEEP_STALE_AFTER_MS

  let files: string[] = []
  try {
    files = readdirSync(recordsDir).filter(isOwnershipRecordFileName).sort()
  } catch {
    return { entries: [], cleaned: 0, closed: 0, closedOrphaned: 0, kept: 0, invalid: 0, pidReused: 0 }
  }

  const entries: SweepEntry[] = []
  const counts = { cleaned: 0, closed: 0, closedOrphaned: 0, kept: 0, invalid: 0, pidReused: 0 }
  for (const name of files) {
    const recordPath = join(recordsDir, name)
    let record: OwnershipRecord
    try {
      record = parseOwnershipRecordFile(recordPath)
    } catch (error) {
      counts.invalid += 1
      entries.push({
        recordPath,
        pid: 0,
        port: null,
        action: 'invalid',
        detail: `归属记录非法，不动：${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    }
    if (!isAlive(record.pid)) {
      const { dirSkipped } = cleanupOwnership(record.user_data_dir, recordPath)
      counts.cleaned += 1
      entries.push({
        recordPath,
        pid: record.pid,
        port: record.port,
        action: 'cleaned-dead',
        startedAt: record.started_at,
        detail: `进程 ${record.pid} 已不在：删身份目录与归属记录${dirSkipped ? '（身份目录不在 tmpdir 直下/前缀不符，未删：dir-skipped）' : ''}`,
      })
      continue
    }
    const identity = recordIdentityMatchesProcess(record, deps)
    if (!identity.ok) {
      if (identity.kind === 'unverifiable') {
        // y3：取不到命令行 ≠ 确认对不上——保留记录不动，不删也不发信号。
        counts.kept += 1
        entries.push({
          recordPath,
          pid: record.pid,
          port: record.port,
          action: 'kept',
          startedAt: record.started_at,
          detail: `身份无法核对（${identity.reason}）：保留归属记录，不发信号不动目录`,
        })
        continue
      }
      // pid 被复用或记录被伪造：只删记录，绝不动进程与目录。
      try { unlinkSync(recordPath) } catch { /* 尽力删 */ }
      counts.pidReused += 1
      entries.push({
        recordPath,
        pid: record.pid,
        port: record.port,
        action: 'pid-reused',
        startedAt: record.started_at,
        detail: `身份核对不过（${identity.reason}）：只删归属记录，进程与目录不动`,
      })
      continue
    }
    const age = now() - Date.parse(record.started_at)
    const stale = Number.isFinite(age) && age > staleAfterMs
    // x2：port 0 是「启动中」的临时记录（身份核对已通过，说明是本入口的浏览器）——
    // 不当 busy，让它走关闭流程（没有 CDP 端口，会落到 SIGTERM，这是预期）。
    const busy = record.port > 0 ? hasActiveConnections(record.port) : false
    // 启动方孤儿：记录带 owner_pid、启动方已退出、且调试端口无已建立连接 → 立刻收，
    // 不看启动时间（会话被掐断杀掉启动方后，下一次开跑前的自检巡检即清）。
    const ownerPid = record.owner_pid
    const ownerGone = ownerPid !== null && !isAlive(ownerPid)
    const orphaned = ownerGone && !busy
    if (orphaned || (stale && !busy)) {
      const receipt = await closeImpl(
        { pid: record.pid, port: record.port, userDataDir: record.user_data_dir, recordPath, binary: record.binary, bundleId: record.bundle_id },
        { isAlive, commandLineImpl: deps.commandLineImpl, portListenerPidsImpl: deps.portListenerPidsImpl },
      )
      if (!receipt.exited) {
        // y6：关闭未成功（如 SIGKILL 后仍在）——不算 closed，记录保留，如实写。
        counts.kept += 1
        entries.push({
          recordPath,
          pid: record.pid,
          port: record.port,
          action: 'kept',
          startedAt: record.started_at,
          detail: `关闭未成功（via=${receipt.via}，进程未退，归属记录保留），下次 sweep 再处理`,
          receipt,
        })
        continue
      }
      counts.closed += orphaned ? 0 : 1 // 互斥：closed 只计陈旧关闭，孤儿单独计 closedOrphaned（重复计数会让预检把 1 条写成 2 条）
      if (orphaned) counts.closedOrphaned += 1
      entries.push({
        recordPath,
        pid: record.pid,
        port: record.port,
        action: orphaned ? 'closed-orphaned' : 'closed-stale',
        startedAt: record.started_at,
        detail: orphaned
          ? `启动方已退出（owner pid ${ownerPid}）${record.port === 0 ? '，启动中记录（未写调试端口）' : '，调试端口无已建立连接'}：按关闭流程收掉（via=${receipt.via}，${receipt.elapsed_ms}ms${receipt.record_kept ? '，进程未退，记录保留' : ''}）`
          : `${record.port === 0 ? '启动中记录（未写调试端口）' : '启动超过 24 小时且调试端口无连接'}：按关闭流程收掉（via=${receipt.via}，${receipt.elapsed_ms}ms${receipt.record_kept ? '，进程未退，记录保留' : ''}）`,
        receipt,
      })
      continue
    }
    counts.kept += 1
    entries.push({
      recordPath,
      pid: record.pid,
      port: record.port,
      action: 'kept',
      startedAt: record.started_at,
      detail: ownerGone && busy
        ? '启动方已退出但调试端口有已建立连接（有人在用），不动'
        : stale
          ? '启动超过 24 小时但调试端口有已建立连接，不动'
          : `启动 ${Math.max(0, Math.floor((now() - Date.parse(record.started_at)) / 60000))} 分钟，不到 24 小时，不动`,
    })
  }
  return { entries, ...counts }
}

// ------------------------------------------------------------------ list-unmanaged（只报不动）

/** ps 取全量进程行；统一 LC_ALL=C（lstart 才是可解析的固定格式），错误与退出码不吞。 */
export function runPsCommandList(): string {
  const result = spawnSync('ps', ['-axo', 'pid=,lstart=,command='], {
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...process.env, LC_ALL: 'C' },
  })
  if (result.error) {
    throw new LiveAdminError('PS_FAILED', `ps 不可用：${String(result.error)}`, 1)
  }
  if (result.status !== 0) {
    throw new LiveAdminError('PS_FAILED', `ps 退出码 ${result.status ?? '未知'}`, 1)
  }
  return result.stdout ?? ''
}

export function listUnmanagedChrome(runPs: () => string = runPsCommandList): UnmanagedChromeProcess[] {
  return parseUnmanagedChromeProcesses(runPs())
}

/**
 * 「本入口失联候选」的进程判定：argv[0] 以 …/Contents/MacOS/Google Chrome for Testing 结尾
 * （.app 目录名不限——POLO_ACCEPTANCE_CHROME 允许改名 App），必须带 --user-data-dir= 且其
 * 基名以本入口身份目录前缀开头。Helper 的路径里也含这段布局（捕获组会在 Help 前 (Renderer)
 * 前截住、让 args 以 Helper 开头），与 parseStockChromeWithDebugPort 同法排除。
 */
export function parseEntryChromeForTestingProcess(
  command: string,
): { userDataDir: string; port: number | null } | null {
  const match = /^(.*\/Contents\/MacOS\/Google Chrome for Testing)(?:\s+(.*))?$/.exec(command.trim())
  if (!match) return null
  const args = match[2] ?? ''
  if (args.startsWith('Helper')) return null
  const userDataDir = /--user-data-dir=(\S+)/.exec(args)?.[1]
  if (userDataDir === undefined || !basename(userDataDir).startsWith(OWNERSHIP_RECORD_PREFIX)) return null
  const portMatch = /--remote-debugging-port=(\d+)/.exec(args)
  return { userDataDir, port: portMatch ? Number.parseInt(portMatch[1] ?? '0', 10) : null }
}

/**
 * 失联的入口浏览器（stranded）：本入口布局的 Chrome for Testing 主进程，且临时目录下没有
 * 任何归属记录引用该 pid（有记录的归 sweep/stop 管，不在这里重复报）。
 */
export function parseStrandedChromeProcesses(
  psOutput: string,
  referencedPids: ReadonlySet<number>,
): StrandedChromeProcess[] {
  const out: StrandedChromeProcess[] = []
  for (const line of psOutput.split('\n')) {
    const parsed = parseChromeProcessLine(line)
    if (!parsed) continue
    if (referencedPids.has(parsed.pid)) continue
    const verdict = parseEntryChromeForTestingProcess(parsed.command)
    if (!verdict) continue
    out.push({ pid: parsed.pid, userDataDir: verdict.userDataDir, port: verdict.port, startedAt: parsed.startedAt || null })
  }
  return out
}

/** 归属记录（recordsDir 直下）引用的 pid 集；非法/不可读记录不引用任何 pid，跳过。 */
export function collectReferencedPids(recordsDir: string): Set<number> {
  const out = new Set<number>()
  let names: string[]
  try {
    names = readdirSync(recordsDir).filter(isOwnershipRecordFileName)
  } catch {
    return out
  }
  for (const name of names) {
    try {
      out.add(parseOwnershipRecordFile(join(recordsDir, name)).pid)
    } catch { /* 记录非法：不引用任何 pid */ }
  }
  return out
}

/**
 * list-unmanaged 全量两类：unmanaged（非入口的正式版 Chrome 带调试端口）+ stranded（本入口
 * 启动但归属记录丢失的 Chrome for Testing）。只报不动——本函数纯读（ps 文本 + 归属记录
 * 目录），不发任何信号、不删任何东西。
 */
export function listUnmanagedAndStrandedChrome(
  runPs: () => string = runPsCommandList,
  recordsDir: string = tmpdir(),
): UnmanagedChromeReport {
  const psOutput = runPs()
  const referencedPids = collectReferencedPids(recordsDir)
  return {
    unmanaged: parseUnmanagedChromeProcesses(psOutput),
    stranded: parseStrandedChromeProcesses(psOutput, referencedPids),
  }
}

// ------------------------------------------------------------------ CLI

function outputFailure(error: LiveAdminError): void {
  const failure = {
    ok: false,
    code: error.code,
    message: error.message,
    ...(error.hint ? { hint: error.hint } : {}),
  }
  console.log(JSON.stringify(failure, null, 2))
}

/** stop 的记录路径必须在 os.tmpdir() 直下且符合本入口记录文件命名——别的路径一律用法错误。
 *  返回 realpath（y1：调用方读写与删除都用真实路径，避免只删掉软链）。 */
export function assertStopRecordPath(recordPath: string): string {
  let real: string
  try {
    real = realpathSync(recordPath)
  } catch {
    throw new LiveAdminError('USAGE_ERROR', `归属记录不存在：${recordPath}`, 2)
  }
  if (dirname(real) !== realpathSync(tmpdir()) || !isOwnershipRecordFileName(basename(real))) {
    throw new LiveAdminError(
      'USAGE_ERROR',
      `归属记录路径不合法（须是 ${tmpdir()} 直下的 ${OWNERSHIP_RECORD_PREFIX}*.json）：${recordPath}`,
      2,
    )
  }
  return real
}

async function main(argv: string[]): Promise<void> {
  let parsed: AcceptanceBrowserCliArgs
  try {
    parsed = parseCliArgs(argv)
  } catch (error) {
    if (error instanceof LiveAdminError) {
      outputFailure(error)
      process.exitCode = error.exitCode
      return
    }
    throw error
  }

  try {
    if (parsed.command === 'resolve') {
      const resolved = await resolveAcceptanceBrowser({ refresh: parsed.refresh })
      console.log(JSON.stringify({
        binary: resolved.binary,
        version: resolved.version,
        bundle_id: resolved.bundleId,
        source: resolved.source,
        ...(resolved.note ? { note: resolved.note } : {}),
      }))
      return
    }
    if (parsed.command === 'start') {
      const started = await startAcceptanceBrowser({ headed: parsed.headed, port: parsed.port })
      console.log(JSON.stringify({
        ws_url: started.wsUrl,
        port: started.port,
        pid: started.pid,
        record_path: started.recordPath,
        binary: started.binary,
        version: started.version,
      }))
      return
    }
    if (parsed.command === 'stop') {
      // y1：校验放行后读与删都用 realpath——经软链路径 stop 时删的是真实记录而不是软链。
      const realRecordPath = assertStopRecordPath(parsed.recordPath ?? '')
      const record = parseOwnershipRecordFile(realRecordPath)
      const receipt = await closeAcceptanceBrowser({
        pid: record.pid,
        port: record.port,
        userDataDir: record.user_data_dir,
        recordPath: realRecordPath,
        binary: record.binary,
        bundleId: record.bundle_id,
      })
      console.log(JSON.stringify(receipt))
      process.exitCode = receipt.exited ? 0 : 1
      return
    }
    if (parsed.command === 'sweep') {
      console.log(JSON.stringify(await sweepAcceptanceBrowsers(), null, 2))
      return
    }
    console.log(JSON.stringify(listUnmanagedAndStrandedChrome(), null, 2))
  } catch (error) {
    if (error instanceof LiveAdminError) {
      outputFailure(error)
      process.exitCode = error.exitCode
      return
    }
    outputFailure(new LiveAdminError('INTERNAL_ERROR', error instanceof Error ? error.message : String(error), 1))
    process.exitCode = 1
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2))
}
