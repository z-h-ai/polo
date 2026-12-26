#!/usr/bin/env bun
// POO-547 — 验收浏览器统一入口：解析、启动、关闭、巡检（sweep）、只报不动（list-unmanaged）
// Chrome for Testing；browser-login-real 等验收链路与各会话的临时浏览器用法都走这里。
//
// 规范（2026-12-26 拍板）：验收一律用 Chrome for Testing，一次性 user-data-dir，用完由
// 入口正常关闭并删目录；任何情况下不回退到 /Applications/Google Chrome.app（用户的
// Chrome 程序），也不提供「指向任意浏览器」的选项。POLO_ACCEPTANCE_CHROME 可以显式
// 指定 Chrome for Testing 可执行文件，但必须通过「是 Chrome for Testing」校验
// （Info.plist 的 CFBundleIdentifier === com.google.chrome.for.testing），否则拒绝。
//
// 解析顺序（POO-547 定案：跟随 Chrome 正式版最新稳定版；取不到新版用上次缓存的）：
// POLO_ACCEPTANCE_CHROME（校验不过直接拒绝，不回落）→ 查官方最新稳定版清单（缓存目录里的
// latest-stable.json 记录 24 小时内直接用该版本号，超龄或 resolve --refresh 才真查；查失败
// 沿用记录版本号）→ 该版本缓存里有就用、没有就下载安装（mac-arm64）；清单查询或下载失败
// 回落缓存里版本最新的一版；缓存也没有 → 明确报错并给手动安装命令。
//
// 关闭（POO-547 实测教训）：CDP Browser.close 的地址必须从 /json/version 的
// webSocketDebuggerUrl 取（身份目录里 DevToolsActivePort 文件对固定端口实例发关闭
// 会 15 秒无响应）。先 Browser.close 等最多 20s（159 实测约 10.3s 退出，留足余量）→
// 不退 SIGTERM 等最多 5s → 仍不退 SIGKILL；退出后删一次性身份目录与归属记录，回执带
// 关闭方式与耗时。
//
// CLI：
//   bun acceptance-browser.ts resolve                     # 打印二进制与版本，缺则安装
//   bun acceptance-browser.ts start [--headed] [--port N] # 起浏览器，打印一行 JSON
//   bun acceptance-browser.ts stop <归属记录路径>          # 按关闭流程收，打印回执 JSON
//   bun acceptance-browser.ts sweep                       # 巡检遗留（只动带归属记录的）
//   bun acceptance-browser.ts list-unmanaged              # 只报不动：正式版 Chrome 带调试端口

import { spawn as nodeSpawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { sleep } from './cdp.ts'
import { LiveAdminError } from './launch.ts'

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

/** 官方清单请求超时（10 秒，失败一律回落缓存）。 */
export const MANIFEST_TIMEOUT_MS = 10_000
/** 下载请求：10 秒内没拿到响应头即放弃；正文分块之间闲置超过 10 秒视为挂死（150MB 级正文不做总时限）。 */
export const DOWNLOAD_CONNECT_TIMEOUT_MS = 10_000
export const DOWNLOAD_IDLE_TIMEOUT_MS = 10_000

/** 关闭三段的默认等待预算：Browser.close 20s → SIGTERM 5s → SIGKILL 5s。
 *  20s 的依据：Chrome for Testing 159 headless 实测收到 Browser.close（58ms 内即确认）
 *  后进程约 10.3s 才真正退出，10s 预算会让正常路径总是落到 SIGTERM（POO-547 定案放宽）。 */
export const CLOSE_WAIT_MS = 20_000
export const TERM_WAIT_MS = 5_000
export const KILL_WAIT_MS = 5_000

/** sweep 认定为「会话掐断遗留」的存活门槛：启动超过 24 小时且调试端口无已建立连接。 */
export const SWEEP_STALE_AFTER_MS = 24 * 60 * 60 * 1000

/** latest-stable.json：上次查到的最新稳定版号与查询时间，落缓存目录省得每次验收都打网络。 */
export const LATEST_STABLE_RECORD_FILE = 'latest-stable.json'
/** 记录超过这个年龄（24 小时）才重新查清单；查失败沿用记录里的版本号。 */
export const LATEST_STABLE_REFRESH_AFTER_MS = 24 * 60 * 60 * 1000

/** 官方下载 URL 形态稳定可预测：24h 内记录命中但缓存缺该版本时，不打清单直接按此下载。 */
export function predictableZipUrl(version: string): string {
  return `https://storage.googleapis.com/chrome-for-testing-public/${version}/mac-arm64/chrome-mac-arm64.zip`
}

// ------------------------------------------------------------------ 类型

export interface ResolvedAcceptanceBrowser {
  binary: string
  appDir: string
  version: string
  bundleId: string
  source: 'env' | 'cache' | 'download'
  /** 解析过程里值得记录的一句话（如「清单查询失败，沿用上次版本 vX」）；resolve 输出与预检 detail 可见。 */
  note?: string
}

export interface LatestStableRecord {
  schema_version: 1
  version: string
  checked_at: string
}

/** 读上次查询记录（<cacheRoot>/latest-stable.json）；文件不存在/形状不对/过期字段按无记录处理。 */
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
  if (!Number.isFinite(checkedAtMs) || !/^\d+(\.\d+)+$/.test(record.version)) return null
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

export interface OwnershipRecord {
  schema_version: 1
  pid: number
  port: number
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

/** 靠哪种方式关掉：browser-close（CDP 正常关闭通道）/ sigterm / sigkill；already-exited 表示关闭前进程已经不在。 */
export type BrowserCloseVia = 'browser-close' | 'sigterm' | 'sigkill' | 'already-exited'

export interface CloseReceipt {
  via: BrowserCloseVia
  /** 整个关闭流程（从进函数到确认退出）耗时毫秒。 */
  elapsed_ms: number
  pid: number
  port: number
  exited: boolean
}

export interface UnmanagedChromeProcess {
  pid: number
  /** --user-data-dir= 值；用户日常 Chrome 不带该参数时为 null。 */
  profileDir: string | null
  /** --remote-debugging-port= 值（列本表的前提，不会是 null，字段留作协议稳定）。 */
  port: number | null
  /** ps lstart 原文（如「Fri Dec 26 10:11:12 2026」）。 */
  startedAt: string | null
}

// ------------------------------------------------------------------ 纯函数（单测钉形状）

/** 版本号比较：按 '.' 分段数值比，缺段当 0；非数字段当 0。 */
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
 * ps 的一行（pid=,lstart=,command=）拆 pid / 启动时间 / 命令；不匹配返回 null。
 * lstart 固定 24 字符（如「Fri Dec 26 10:11:12 2026」），据此切分 command。
 */
export function parseChromeProcessLine(line: string): { pid: number; startedAt: string; command: string } | null {
  const match = /^\s*(\d+)\s+(.{24})\s+(.+)$/.exec(line.trimEnd())
  if (!match) return null
  const pid = Number.parseInt(match[1] ?? '', 10)
  if (!Number.isFinite(pid)) return null
  return { pid, startedAt: (match[2] ?? '').trim(), command: match[3] ?? '' }
}

/**
 * 是否是「正式版 Google Chrome 主进程且带调试端口」（list-unmanaged 的判定，POO-547）：
 * argv[0] 以 `Google Chrome.app/Contents/MacOS/Google Chrome` 结尾（其后是空白或行尾），
 * 显式排除 `Google Chrome for Testing.app` 与 Helper 子进程；命令行必须带
 * --remote-debugging-port=。匹配返回 profile 目录与端口，否则 null。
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
  const port = Number.parseInt(portMatch[1] ?? '', 10)
  if (!Number.isFinite(port)) return null
  const profileDir = /--user-data-dir=(\S+)/.exec(args)?.[1] ?? null
  return { profileDir, port }
}

/** 解析 ps 全量输出里的「非入口启动的验收浏览器」（正式版 Chrome 主进程 + 调试端口）。 */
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

/** 归属记录文件名是否归本入口管（sweep 的 glob 口径：<前缀>*.json）。 */
export function isOwnershipRecordFileName(name: string): boolean {
  return name.startsWith(OWNERSHIP_RECORD_PREFIX) && name.endsWith('.json')
}

/** 读并校验一条归属记录；形状不对抛 LiveAdminError（sweep 按不动处理）。 */
export function parseOwnershipRecordFile(path: string): OwnershipRecord {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new LiveAdminError('OWNERSHIP_RECORD_CORRUPT', `归属记录不可读：${path}（${error instanceof Error ? error.name : String(error)}）`, 1)
  }
  const record = parsed as Partial<OwnershipRecord>
  if (record.schema_version !== 1 || typeof record.pid !== 'number' || typeof record.port !== 'number'
    || typeof record.user_data_dir !== 'string' || typeof record.started_at !== 'string') {
    throw new LiveAdminError('OWNERSHIP_RECORD_CORRUPT', `归属记录形状不对（缺 pid/port/user_data_dir/started_at 或 schema_version≠1）：${path}`, 1)
  }
  return record as OwnershipRecord
}

/** CLI 参数解析（单测覆盖）：resolve / start / stop / sweep / list-unmanaged。 */
export interface AcceptanceBrowserCliArgs {
  command: 'resolve' | 'start' | 'stop' | 'sweep' | 'list-unmanaged'
  headed: boolean
  /** resolve --refresh：跳过 24h 记录有效期强制重查清单（人工排查用）。 */
  refresh: boolean
  /** 0 = 随机调试端口（--remote-debugging-port=0，Chrome 自选）。 */
  port: number
  /** stop 子命令的归属记录路径（位置参数）。 */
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

/**
 * 「是 Chrome for Testing」校验：接受 .app 目录或其可执行文件路径；读 Contents/Info.plist
 * 的 CFBundleIdentifier，必须恰为 com.google.chrome.for.testing（不是就拒绝启动，任何
 * 情况下不回退到 /Applications/Google Chrome.app）。ok 时附可执行文件路径与 plist 版本。
 */
export function inspectAppBundle(appOrBinaryPath: string): AppBundleInspection {
  const path = appOrBinaryPath.trim()
  if (!path) return { ok: false, reason: '浏览器路径为空' }
  // 可执行文件 → MacOS → Contents → .app（三级 dirname）。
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
  const version = plistValue(plist, 'CFBundleShortVersionString') ?? ''
  return { ok: true, appDir, binary, bundleId, version }
}

// ------------------------------------------------------------------ 缓存与下载

export interface CachedBrowserInstall {
  version: string
  appDir: string
  binary: string
}

/** 扫缓存目录：`<root>/<版本>/Google Chrome for Testing.app`，按版本升序返回（最新在末尾）。 */
export function scanCacheVersions(cacheRoot: string): CachedBrowserInstall[] {
  let entries: string[]
  try {
    entries = readdirSync(cacheRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
  const out: CachedBrowserInstall[] = []
  for (const name of entries) {
    if (!/^\d+(\.\d+)+$/.test(name)) continue
    const appDir = join(cacheRoot, name, CF_TESTING_APP_NAME)
    const binary = join(appDir, CF_TESTING_BINARY_RELATIVE)
    if (!existsSync(binary)) continue
    out.push({ version: name, appDir, binary })
  }
  out.sort((a, b) => compareVersions(a.version, b.version))
  return out
}

export interface ManifestDownload {
  version: string
  zipUrl: string
}

/**
 * 查官方最新稳定版（channels.Stable）与 mac-arm64 的 chrome 下载地址；10 秒超时，
 * 失败由调用方回落缓存。
 */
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
  if (!version || !entry?.url) throw new Error('清单里没有 channels.Stable 的 mac-arm64 chrome 下载项')
  return { version, zipUrl: entry.url }
}

/** 手动安装命令（解析失败且缓存为空时报错文本里给出）。 */
export function manualInstallHint(cacheRoot: string, zipUrl?: string): string {
  const url = zipUrl
    ?? 'https://storage.googleapis.com/chrome-for-testing-public/<最新稳定版>/mac-arm64/chrome-mac-arm64.zip（最新稳定版号见 https://googlechromelabs.github.io/chrome-for-testing/）'
  return [
    '自动解析 Chrome for Testing 失败且本机缓存为空。手动安装命令：',
    `  curl -f -o /tmp/chrome-mac-arm64.zip "${url}"`,
    '  ditto -x -k /tmp/chrome-mac-arm64.zip /tmp/chrome-for-testing-extract',
    `  mkdir -p "${cacheRoot}/<版本号>"`,
    `  mv "/tmp/chrome-for-testing-extract/chrome-mac-arm64/${CF_TESTING_APP_NAME}" "${cacheRoot}/<版本号>/"`,
    `或设环境变量 POLO_ACCEPTANCE_CHROME 指向已安装的 Chrome for Testing 可执行文件（…/${CF_TESTING_APP_NAME}/Contents/MacOS/Google Chrome for Testing）。`,
  ].join('\n')
}

export interface DownloadInstallDeps {
  /** 下载 zip 到 <tmp>/chrome-mac-arm64.zip（测试注入假下载）。 */
  downloadZip?: (zipUrl: string, zipPath: string) => Promise<void>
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

/**
 * 下载并安装进缓存：zip 与解压都落在缓存卷上的临时目录，解出 App 校验通过后原子
 * rename 进 `<cacheRoot>/<版本>/`；同版本已存在直接复用。解出后去掉 quarantine 属性。
 */
export async function downloadAndInstallChromeForTesting(
  download: ManifestDownload,
  cacheRoot: string,
  deps: DownloadInstallDeps = {},
): Promise<CachedBrowserInstall> {
  const existing = scanCacheVersions(cacheRoot).find((entry) => entry.version === download.version)
  if (existing) return existing

  mkdirSync(cacheRoot, { recursive: true })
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

    const versionDir = join(cacheRoot, download.version)
    mkdirSync(versionDir, { recursive: true })
    const targetApp = join(versionDir, CF_TESTING_APP_NAME)
    try {
      renameSync(extractedApp, targetApp) // 同卷 rename，原子进缓存
    } catch {
      // 并发装同版本时目标已存在：复用现有，丢掉本次解出的。
    }
    const binary = join(targetApp, CF_TESTING_BINARY_RELATIVE)
    if (!existsSync(binary)) throw new Error(`安装后可执行文件缺失：${binary}`)
    return { version: download.version, appDir: targetApp, binary }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

// ------------------------------------------------------------------ 解析器

export interface ResolveAcceptanceBrowserDeps {
  cacheRoot?: string
  /** 环境变量源（测试注入）；缺省 process.env。 */
  env?: Record<string, string | undefined>
  /** 最新稳定版查询（测试注入假实现）；缺省 fetchLatestStableManifest。 */
  fetchManifest?: () => Promise<ManifestDownload>
  /** 下载安装（测试注入假实现）；缺省 downloadAndInstallChromeForTesting。 */
  downloadInstall?: (download: ManifestDownload, cacheRoot: string) => Promise<CachedBrowserInstall>
  /** 显式刷新：跳过 24h 记录有效期强制重查清单（resolve --refresh）。 */
  refresh?: boolean
  /** 时钟（测试注入）；缺省 Date.now。 */
  now?: () => number
}

/**
 * 解析测试专用浏览器（POO-547 定案：跟随 Chrome 正式版最新稳定版；取不到新版用上次缓存的）：
 * 环境变量 POLO_ACCEPTANCE_CHROME（校验不过直接拒绝，不回落）→ 查官方最新稳定版
 * （latest-stable.json 记录 24 小时内直接用，超龄或 --refresh 才真查；查失败沿用记录版本）
 * → 该版本缓存里有就用、没有就下载 → 清单查询或下载失败回落缓存里最新的一版
 * → 缓存也没有才报错并给手动安装命令。任何路径不返回 /Applications/Google Chrome.app。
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
    return {
      binary: verdict.binary,
      appDir: verdict.appDir,
      version: verdict.version,
      bundleId: verdict.bundleId,
      source: 'env',
    }
  }

  // 回落：缓存里版本最新的一版（清单查询/下载失败、或安装产物校验失败时的最后防线）。
  const useCache = (reason: string, note?: string): ResolvedAcceptanceBrowser => {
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
    const fullNote = note
      ? `${note}；${reason}，回落到缓存最新 ${latest.version}`
      : `${reason}，回落到缓存最新 ${latest.version}`
    return { binary: verdict.binary, appDir: verdict.appDir, version: latest.version, bundleId: verdict.bundleId, source: 'cache', note: fullNote }
  }

  // 目标版本下载/复用：缓存里有该版本直接用（fromCache），没有就按给定 zipUrl（或可预测
  // URL）下载安装。任何失败交由调用方回落。
  const ensureVersionInstalled = async (version: string, zipUrl: string | undefined): Promise<{ install: CachedBrowserInstall; fromCache: boolean }> => {
    const cached = scanCacheVersions(cacheRoot).find((entry) => entry.version === version)
    if (cached) return { install: cached, fromCache: true }
    const downloadInstall = deps.downloadInstall ?? ((download: ManifestDownload) => downloadAndInstallChromeForTesting(download, cacheRoot))
    const install = await downloadInstall({ version, zipUrl: zipUrl ?? predictableZipUrl(version) }, cacheRoot)
    return { install, fromCache: false }
  }

  const record = readLatestStableRecord(cacheRoot)
  const recordFresh =
    record !== null
    && now() - record.checkedAtMs < LATEST_STABLE_REFRESH_AFTER_MS
    && now() - record.checkedAtMs >= 0
  const noteParts: string[] = []

  let targetVersion: string | null = null
  let targetZipUrl: string | undefined
  let queryFailed = false
  if (deps.refresh === true || !recordFresh) {
    try {
      const manifest = await (deps.fetchManifest ?? (() => fetchLatestStableManifest()))()
      writeLatestStableRecord(cacheRoot, manifest.version, now())
      targetVersion = manifest.version
      targetZipUrl = manifest.zipUrl
      if (deps.refresh === true) noteParts.push(`--refresh 已强制重查清单`)
    } catch (error) {
      queryFailed = true
      const reason = error instanceof Error ? error.message : String(error)
      if (record) {
        // 清单查询失败：沿用上次记录的版本号（24h 内外一致），照常下载/复用，失败再回落缓存。
        targetVersion = record.version
        noteParts.push(`清单查询失败（${reason}），沿用上次版本 ${record.version}`)
      } else {
        return useCache(`查询最新稳定版失败（${reason}）`, deps.refresh === true ? 'resolve --refresh 也未能查询清单' : undefined)
      }
    }
  } else {
    // 24h 内记录命中：不打网络，直接用记录里的版本号（缓存有就用，没有就按可预测 URL 下载）。
    targetVersion = record.version
  }

  if (targetVersion === null) {
    // 不可达（上面每个分支都给出 targetVersion 或提前 return/useCache）；类型收窄兜底。
    return useCache('未能确定目标版本')
  }
  try {
    const { install, fromCache } = await ensureVersionInstalled(targetVersion, targetZipUrl)
    const verdict = inspectAppBundle(install.binary)
    if (!verdict.ok) {
      return useCache(`版本 ${targetVersion} 的安装产物校验失败（${verdict.reason}）`, noteParts.join('；') || undefined)
    }
    const finalNote = noteParts.length > 0 ? noteParts.join('；') : undefined
    return {
      binary: verdict.binary,
      appDir: verdict.appDir,
      // 版本以安装目标（缓存目录名/清单版本）为准——latest-stable 记录、缓存查找与下载
      // URL 都键在这个版本上；plist 的 ShortVersion 仅用于 env 直指时的展示。
      version: install.version,
      bundleId: verdict.bundleId,
      source: fromCache ? 'cache' : 'download',
      ...(finalNote ? { note: finalNote } : {}),
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return useCache(`版本 ${targetVersion} 下载安装失败（${reason}）`, noteParts.join('；') || undefined)
  }
}

// ------------------------------------------------------------------ 启动

export interface StartAcceptanceBrowserOptions {
  /** 带窗口（默认无头 --headless=new）。 */
  headed?: boolean
  /** 固定调试端口；0（默认）= --remote-debugging-port=0 让 Chrome 自选。 */
  port?: number
  /** 测试/调用方注入：解析浏览器（缺省 resolveAcceptanceBrowser()）。 */
  resolveBrowser?: () => Promise<ResolvedAcceptanceBrowser>
  /** 测试注入：spawn 假进程；缺省 node child_process spawn。 */
  spawnImpl?: (binary: string, args: string[]) => ChildProcess
  /** 测试注入：归属记录目录；缺省 os.tmpdir()。 */
  recordsDir?: string
  /** 测试注入：一次性身份目录的父目录；缺省 os.tmpdir()。 */
  userDataDirRoot?: string
  /** 等调试端点就绪的预算；缺省 20s。 */
  startTimeoutMs?: number
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // ESRCH = 不存在；EPERM = 存在但没权限（按存活处理）。
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH'
  }
}

/** GET /json/version 取浏览器级 webSocketDebuggerUrl（关闭地址的唯一取法，POO-547 教训）。 */
export async function fetchBrowserVersionWsUrl(port: number, timeoutMs = 5000): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`/json/version HTTP ${response.status}`)
  const body = await response.json() as { webSocketDebuggerUrl?: string }
  const wsUrl = body.webSocketDebuggerUrl
  if (!wsUrl) throw new Error('/json/version 缺 webSocketDebuggerUrl')
  return wsUrl
}

/** 连调试 WebSocket 发 Browser.close（发完即关连接；浏览器收到后自行退出）。 */
function requestBrowserClose(wsUrl: string, timeoutMs = 5000): Promise<void> {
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

/** 轮询等进程退出；预算内退了返回 true。 */
async function waitUntilDead(pid: number, timeoutMs: number, isAlive: (pid: number) => boolean): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true
    await sleep(Math.min(200, Math.max(25, Math.floor(timeoutMs / 20))))
  }
  return !isAlive(pid)
}

/** 清一次性现场：身份目录 + 归属记录（都尽力删，失败不抛）。 */
function cleanupOwnership(userDataDir: string | undefined, recordPath: string | undefined): void {
  if (userDataDir) {
    try { rmSync(userDataDir, { recursive: true, force: true }) } catch { /* 尽力删 */ }
  }
  if (recordPath) {
    try { unlinkSync(recordPath) } catch { /* 尽力删 */ }
  }
}

export async function startAcceptanceBrowser(
  options: StartAcceptanceBrowserOptions = {},
): Promise<StartedBrowser> {
  const resolved = await (options.resolveBrowser ?? (() => resolveAcceptanceBrowser()))()
  // 防线：解析产物再校验一次（env 注入的路径也过这道），不是 Chrome for Testing 拒绝启动。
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
  const args = [
    ...(options.headed ? [] : ['--headless=new']),
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${requestedPort}`,
    'about:blank',
  ]
  const child = spawnImpl(verdict.binary, args)
  const pid = child.pid ?? -1

  const failStart = async (message: string, hint?: string): Promise<never> => {
    // 起动失败：快速收掉进程（SIGTERM → 2s → SIGKILL）并删一次性目录，归属记录还没写过。
    try {
      process.kill(pid, 'SIGTERM')
    } catch { /* 已退 */ }
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && processAlive(pid)) await sleep(100)
    try {
      if (processAlive(pid)) process.kill(pid, 'SIGKILL')
    } catch { /* 已退 */ }
    cleanupOwnership(userDataDir, undefined)
    throw new LiveAdminError('CHROME_LAUNCH_FAILED', message, 1, hint)
  }

  // —— 发现调试端口：固定端口直接轮询 /json/version；随机端口从 stderr 的
  //    DevTools listening 行取实际端口，随后一律再从 /json/version 取浏览器级 ws 地址。
  const deadline = Date.now() + startTimeoutMs
  let actualPort: number | null = null
  if (requestedPort > 0) {
    actualPort = requestedPort
  } else {
    const portFromStderr = new Promise<number>((resolvePort) => {
      child.stderr?.on('data', (chunk: Buffer) => {
        const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(String(chunk))
        if (match) resolvePort(Number.parseInt(match[1] ?? '', 10))
      })
    })
    portFromStderr.catch(() => {})
    const exitedEarly = new Promise<null>((resolveExit) => {
      child.once('exit', () => resolveExit(null))
    })
    exitedEarly.catch(() => {})
    const race = await Promise.race([
      portFromStderr.catch(() => null),
      exitedEarly,
      sleep(startTimeoutMs).then(() => null),
    ])
    if (race === null) {
      const early = child.exitCode !== null || child.signalCode !== null
      await failStart(
        early
          ? 'Chrome for Testing 提前退出（没等到 DevTools 监听端口就退了）'
          : `${startTimeoutMs}ms 内没等到 Chrome for Testing 的 DevTools 监听端口（stderr 没出现 DevTools listening 行）`,
        '确认缓存里的 Chrome for Testing 可用：bun apps/electron/e2e/live-admin/acceptance-browser.ts resolve',
      )
    }
    actualPort = race
  }

  let wsUrl: string | null = null
  while (Date.now() < deadline && !wsUrl) {
    if (child.exitCode !== null || child.signalCode !== null) break
    wsUrl = await fetchBrowserVersionWsUrl(actualPort ?? 0, 2000).catch(() => null)
    if (!wsUrl) await sleep(300)
  }
  if (!wsUrl || actualPort === null) {
    await failStart(
      `${startTimeoutMs}ms 内没从 /json/version 拿到浏览器级调试地址（端口 ${actualPort ?? requestedPort}）`,
      '确认 Chrome for Testing 能起：bun apps/electron/e2e/live-admin/acceptance-browser.ts resolve && bun acceptance-browser.ts start',
    )
  }
  // failStart 必然抛出（收尾后 throw），下面的 ?? 兜底只为类型收窄、运行时不可达。
  const browserPort: number = actualPort ?? requestedPort
  const browserWsUrl: string = wsUrl ?? ''

  const now = new Date()
  const record: OwnershipRecord = {
    schema_version: 1,
    pid,
    port: browserPort,
    ws_url: browserWsUrl,
    user_data_dir: userDataDir,
    binary: verdict.binary,
    version: verdict.version || resolved.version,
    bundle_id: verdict.bundleId,
    started_at: now.toISOString(),
    launcher_cwd: process.cwd(),
  }
  const recordPath = join(recordsDir, `${OWNERSHIP_RECORD_PREFIX}${randomUUID()}.json`)
  writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })

  // CLI start 要退出而浏览器留下：unref 子进程与 stderr 管道（不 destroy，避免浏览器
  // 写 stderr 时 SIGPIPE）；journey 进程内使用不受影响（事件循环本来就忙）。
  try { (child as unknown as { unref?: () => void }).unref?.() } catch { /* 不支持就不 unref */ }
  try { (child.stderr as unknown as { unref?: () => void } | null)?.unref?.() } catch { /* 同上 */ }

  return {
    child,
    pid,
    port: browserPort,
    wsUrl: browserWsUrl,
    userDataDir,
    binary: verdict.binary,
    version: verdict.version || resolved.version,
    bundleId: verdict.bundleId,
    recordPath,
    record,
  }
}

// ------------------------------------------------------------------ 关闭

export interface CloseAcceptanceBrowserOptions {
  closeWaitMs?: number
  termWaitMs?: number
  killWaitMs?: number
  /** 存活探测（测试注入假进程）；缺省 process.kill(pid, 0)。 */
  isAlive?: (pid: number) => boolean
  /** 发信号（测试注入）；缺省 process.kill。 */
  signal?: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void
  /** /json/version 取 ws 地址（测试注入假端点）；缺省 fetchBrowserVersionWsUrl。 */
  fetchVersionWsUrlImpl?: (port: number) => Promise<string>
  /** 发 Browser.close（测试注入）；缺省 requestBrowserClose。 */
  requestCloseImpl?: (wsUrl: string) => Promise<void>
  /** 关完是否清身份目录与归属记录；缺省 true。 */
  cleanup?: boolean
}

/**
 * 关闭流程（POO-547）：CDP Browser.close（地址一律取 /json/version）等最多 20s →
 * SIGTERM 等最多 5s → 仍不退 SIGKILL。退出后删一次性身份目录与归属记录，回执带
 * 「靠哪种方式关闭」与耗时。
 */
export async function closeAcceptanceBrowser(
  target: { pid: number; port: number; userDataDir?: string; recordPath?: string },
  options: CloseAcceptanceBrowserOptions = {},
): Promise<CloseReceipt> {
  const startedAt = Date.now()
  const closeWaitMs = options.closeWaitMs ?? CLOSE_WAIT_MS
  const termWaitMs = options.termWaitMs ?? TERM_WAIT_MS
  const killWaitMs = options.killWaitMs ?? KILL_WAIT_MS
  const isAlive = options.isAlive ?? processAlive
  const signal = options.signal ?? ((pid, sig) => { try { process.kill(pid, sig) } catch { /* 已退 */ } })
  const fetchWs = options.fetchVersionWsUrlImpl ?? ((port) => fetchBrowserVersionWsUrl(port, 3000))
  const requestClose = options.requestCloseImpl ?? ((wsUrl) => requestBrowserClose(wsUrl))
  const finish = (via: BrowserCloseVia, exited: boolean): CloseReceipt => ({
    via,
    elapsed_ms: Date.now() - startedAt,
    pid: target.pid,
    port: target.port,
    exited,
  })

  // 已经不在：只清现场（sweep 的 dead 分支与此同口径）。
  if (!isAlive(target.pid)) {
    if (options.cleanup !== false) cleanupOwnership(target.userDataDir, target.recordPath)
    return finish('already-exited', true)
  }

  // 第 1 段：CDP Browser.close。发不出（端点已不响应/连不上）就不白等 10s，短暂宽限后升级。
  let sent = false
  try {
    const wsUrl = await fetchWs(target.port)
    await requestClose(wsUrl)
    sent = true
  } catch { /* 端点不响应 → 升级 */ }
  if (await waitUntilDead(target.pid, sent ? closeWaitMs : 300, isAlive)) {
    if (options.cleanup !== false) cleanupOwnership(target.userDataDir, target.recordPath)
    return finish('browser-close', true)
  }

  // 第 2 段：SIGTERM。
  signal(target.pid, 'SIGTERM')
  if (await waitUntilDead(target.pid, termWaitMs, isAlive)) {
    if (options.cleanup !== false) cleanupOwnership(target.userDataDir, target.recordPath)
    return finish('sigterm', true)
  }

  // 第 3 段：SIGKILL。
  signal(target.pid, 'SIGKILL')
  const exited = await waitUntilDead(target.pid, killWaitMs, isAlive)
  if (options.cleanup !== false) cleanupOwnership(target.userDataDir, target.recordPath)
  return finish('sigkill', exited)
}

// ------------------------------------------------------------------ sweep（巡检遗留）

export type SweepAction = 'cleaned-dead' | 'closed-stale' | 'kept' | 'invalid'

export interface SweepEntry {
  recordPath: string
  pid: number
  port: number | null
  action: SweepAction
  detail: string
  receipt?: CloseReceipt
}

export interface SweepResult {
  entries: SweepEntry[]
  /** 进程已不在、只清现场的条数。 */
  cleaned: number
  /** 按关闭流程关掉的条数。 */
  closed: number
  /** 不动的条数。 */
  kept: number
}

export interface SweepDeps {
  recordsDir?: string
  now?: () => number
  isAlive?: (pid: number) => boolean
  /** 调试端口有没有已建立的 TCP 连接（true/不确定 = 不动，宁可错放不可误杀）。 */
  hasActiveConnections?: (port: number) => boolean
  closeImpl?: typeof closeAcceptanceBrowser
  staleAfterMs?: number
}

/** lsof 查调试端口有没有 ESTABLISHED 连接；lsof 不可用/查不到结果时按「有连接」处理（不动）。 */
export function portHasEstablishedConnections(port: number): boolean {
  const result = spawnSync('lsof', ['-iTCP:' + String(port), '-sTCP:ESTABLISHED', '-Fp'], { encoding: 'utf8', timeout: 10_000 })
  if (result.error || result.status === null || result.status > 1) return true
  return /^p\d+/m.test(result.stdout ?? '')
}

/**
 * sweep（POO-547）：逐条归属记录处理——进程已不在：删身份目录与记录；进程还在、调试
 * 端口没有任何已建立连接、启动超过 24 小时：按关闭流程关掉（留处理清单）；其余不动。
 * 只动带本入口归属记录（tmpdir 下 polo-acceptance-browser-*.json）的浏览器。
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
    return { entries: [], cleaned: 0, closed: 0, kept: 0 }
  }

  const entries: SweepEntry[] = []
  let cleaned = 0
  let closed = 0
  let kept = 0
  for (const name of files) {
    const recordPath = join(recordsDir, name)
    let record: OwnershipRecord
    try {
      record = parseOwnershipRecordFile(recordPath)
    } catch (error) {
      entries.push({
        recordPath,
        pid: 0,
        port: null,
        action: 'invalid',
        detail: `归属记录读不了，不动：${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    }
    if (!isAlive(record.pid)) {
      cleanupOwnership(record.user_data_dir, recordPath)
      cleaned += 1
      entries.push({ recordPath, pid: record.pid, port: record.port, action: 'cleaned-dead', detail: `进程 ${record.pid} 已不在：删身份目录与归属记录` })
      continue
    }
    const age = now() - Date.parse(record.started_at)
    const stale = Number.isFinite(age) && age > staleAfterMs
    const busy = hasActiveConnections(record.port)
    if (stale && !busy) {
      const receipt = await closeImpl(
        { pid: record.pid, port: record.port, userDataDir: record.user_data_dir, recordPath },
        { isAlive },
      )
      closed += 1
      entries.push({
        recordPath,
        pid: record.pid,
        port: record.port,
        action: 'closed-stale',
        detail: `启动超过 24 小时且调试端口无连接：按关闭流程收掉（via=${receipt.via}，${receipt.elapsed_ms}ms）`,
        receipt,
      })
      continue
    }
    kept += 1
    entries.push({
      recordPath,
      pid: record.pid,
      port: record.port,
      action: 'kept',
      detail: stale ? `启动超过 24 小时但调试端口有已建立连接，不动` : `启动 ${Math.max(0, Math.floor(age / 60000))} 分钟，不到 24 小时，不动`,
    })
  }
  return { entries, cleaned, closed, kept }
}

// ------------------------------------------------------------------ list-unmanaged（只报不动）

/** 默认 ps 取全量进程行（pid / lstart / command）。 */
function runPsCommandList(): string {
  const result = spawnSync('ps', ['-axo', 'pid=,lstart=,command='], { encoding: 'utf8', timeout: 15_000 })
  return result.stdout ?? ''
}

/**
 * list-unmanaged（POO-547，只报不动）：列出本机「正式版 Google Chrome 且带
 * --remote-debugging-port=」的主进程（排除 Google Chrome for Testing 与 Helper）。
 * 供预检与证据展示，不关闭、不发信号。
 */
export function listUnmanagedChrome(runPs: () => string = runPsCommandList): UnmanagedChromeProcess[] {
  return parseUnmanagedChromeProcesses(runPs())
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
      const recordPath = parsed.recordPath ?? ''
      const record = parseOwnershipRecordFile(recordPath)
      const receipt = await closeAcceptanceBrowser({
        pid: record.pid,
        port: record.port,
        userDataDir: record.user_data_dir,
        recordPath,
      })
      console.log(JSON.stringify(receipt))
      process.exitCode = receipt.exited ? 0 : 1
      return
    }
    if (parsed.command === 'sweep') {
      console.log(JSON.stringify(await sweepAcceptanceBrowsers(), null, 2))
      return
    }
    console.log(JSON.stringify(listUnmanagedChrome(), null, 2))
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
