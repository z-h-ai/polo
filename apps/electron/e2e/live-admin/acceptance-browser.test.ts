// POO-547：acceptance-browser.ts 的单测。
// 审查修复（Blocker/M/m/n/d 系列）后重新对齐：
// - 归属记录四道校验（pid 正整数、命令行核对、lsof 监听核对、目录删前检查）——伪造记录
//   绝不导向发信号或递归删除；
// - 关闭三段升级（browser-close/sigterm/sigkill）、SIGKILL 未退保留记录；
// - 解析器 24h 记录三态、可预测 URL、回落缓存、--refresh；
// - 下载安装走真实 zip 夹具 + 本机回环服务（不出网）：坏版本目录自愈、只留最近两版；
// - start：随机/固定端口、spawn 失败、端口被占、「启动中」临时记录、race 计时器即时收敛；
// - list-unmanaged 解析（含 LC_ALL=C 下的真实 ps）、CLI 参数、stop 记录路径校验。
// 不真启动浏览器：进程一律用假 child；需要真进程的地方只起我们自己的 `sleep`。

import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { spawn as nodeSpawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import {
  CF_TESTING_BUNDLE_ID,
  OWNERSHIP_RECORD_PREFIX,
  assertStopRecordPath,
  closeAcceptanceBrowser,
  compareVersions,
  collectReferencedPids,
  downloadAndInstallChromeForTesting,
  inspectAppBundle,
  INSTALL_STAGE_STALE_AFTER_MS,
  isOwnershipRecordFileName,
  listUnmanagedAndStrandedChrome,
  listUnmanagedChrome,
  parseChromeProcessLine,
  parseCliArgs,
  parseEntryChromeForTestingProcess,
  parseOwnershipRecordFile,
  parseStockChromeWithDebugPort,
  parseStrandedChromeProcesses,
  parseUnmanagedChromeProcesses,
  portHasEstablishedConnections,
  recordIdentityMatchesProcess,
  portOwnedByPid,
  predictableZipUrl,
  readLatestStableRecord,
  resolveAcceptanceBrowser,
  runPsCommandList,
  startAcceptanceBrowser,
  sweepAcceptanceBrowsers,
  type CloseReceipt,
  type OwnershipRecord,
  type SweepDeps,
} from './acceptance-browser.ts'
import { sleep } from './cdp.ts'
import { LiveAdminError } from './launch.ts'

const roots: string[] = []
const servers: Array<{ stop(stopAll: boolean): void }> = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

afterAll(() => {
  for (const server of servers.splice(0)) server.stop(true)
})

function tempRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), 'poo547-' + label + '-'))
  roots.push(root)
  return root
}

// ------------------------------------------------------------------ 夹具

const PLIST_TEMPLATE = (bundleId: string, version: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>
`

/** 真实 .app 布局的假 App（plist 真实可读，可执行文件只是普通文件）。 */
function makeFakeApp(
  root: string,
  options: { bundleId?: string; version?: string; appName?: string; binaryName?: string; execBit?: boolean; binarySymlinkTo?: string } = {},
): { appDir: string; binary: string } {
  const appName = options.appName ?? 'Google Chrome for Testing.app'
  const binaryName = options.binaryName ?? 'Google Chrome for Testing'
  const bundleId = options.bundleId ?? CF_TESTING_BUNDLE_ID
  const version = options.version ?? '159.0.8154.112'
  const appDir = join(root, appName)
  const contents = join(appDir, 'Contents')
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  writeFileSync(join(contents, 'Info.plist'), PLIST_TEMPLATE(bundleId, version), { mode: 0o644 })
  const binary = join(contents, 'MacOS', binaryName)
  if (options.binarySymlinkTo !== undefined) {
    // 仿冒 bundle：plist 是 CfT 的，二进制是指向 App 外部的软链。
    writeFileSync(options.binarySymlinkTo, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    symlinkSync(options.binarySymlinkTo, binary)
    return { appDir, binary }
  }
    writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: options.execBit === false ? 0o644 : 0o755 })
    return { appDir, binary }
}

/** 建一个 .install-* 形状的暂存并把目录树回拨 ageMs（ageMs=0 保持当前时间）；返回其路径。 */
function makeStageDir(cacheRoot: string, name: string, ageMs: number): string {
  const full = join(cacheRoot, name)
  mkdirSync(join(full, 'extract'), { recursive: true })
  writeFileSync(join(full, 'chrome.zip'), 'half')
  if (ageMs > 0) {
    const stamp = (Date.now() - ageMs) / 1000
    utimesSync(join(full, 'chrome.zip'), stamp, stamp)
    utimesSync(join(full, 'extract'), stamp, stamp)
    utimesSync(full, stamp, stamp)
  }
  return full
}

/** 按缓存布局放一个假版本：<cacheRoot>/<version>/Google Chrome for Testing.app。 */
function makeCachedVersion(root: string, version: string): { binary: string } {
  const dir = join(root, version)
  mkdirSync(dir, { recursive: true })
  return makeFakeApp(dir)
}

/** 预写 latest-stable.json 记录（24h 有效期测试用）。 */
function writeLatestRecord(cacheRoot: string, version: string, checkedAtMs: number): void {
  mkdirSync(cacheRoot, { recursive: true })
  writeFileSync(
    join(cacheRoot, 'latest-stable.json'),
    `${JSON.stringify({ schema_version: 1, version, checked_at: new Date(checkedAtMs).toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  )
}

interface FakeChild extends ChildProcess {
  emitExit(code?: number): void
  emitStderr(text: string): void
  emitError(error: Error): void
}

/** 假进程：只实现 startAcceptanceBrowser 用到的面（pid/exit/error 事件/stderr/unref）。 */
function makeFakeChild(pid: number): FakeChild {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const stderrData: Array<(chunk: Buffer) => void> = []
  const child = {
    pid,
    exitCode: null as number | null,
    signalCode: null,
    spawnargs: [],
    stderr: {
      on(_event: string, cb: (chunk: Buffer) => void) {
        stderrData.push(cb)
      },
      unref() {},
      destroy() {},
    },
    on(event: string, cb: (...args: unknown[]) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), cb])
      return child
    },
    once(event: string, cb: (...args: unknown[]) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), cb])
      return child
    },
    kill() {
      return true
    },
    unref() {},
    emitExit(code = 0) {
      child.exitCode = code
      for (const cb of listeners.get('exit') ?? []) cb(code)
    },
    emitStderr(text: string) {
      for (const cb of stderrData) cb(Buffer.from(text))
    },
    emitError(error: Error) {
      for (const cb of listeners.get('error') ?? []) cb(error)
    },
  }
  return child as unknown as FakeChild
}

interface FakeEndpoint {
  port: number
  closeRequests(): number
  onCloseRequest(cb: () => void): void
}

/** Bun.serve 假调试端点：/json/version 给 webSocketDebuggerUrl，WS 收 Browser.close 回调。 */
function makeFakeEndpoint(): FakeEndpoint {
  let closeCount = 0
  let closeCb: (() => void) | null = null
  const server = Bun.serve({
    port: 0,
    fetch(req, server) {
      const url = new URL(req.url)
      if (url.pathname.startsWith('/devtools/browser/')) {
        const upgraded = server.upgrade(req)
        if (upgraded) return undefined
        return new Response('upgrade failed', { status: 400 })
      }
      if (url.pathname === '/json/version') {
        return Response.json({
          Browser: 'Chrome/159.0.8154.112',
          webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/fake-id`,
        })
      }
      return new Response('not found', { status: 404 })
    },
    websocket: {
      open() {},
      message(_ws, message) {
        if (String(message).includes('Browser.close')) {
          closeCount += 1
          closeCb?.()
          try {
            _ws.close()
          } catch {
            /* 已关 */
          }
        }
      },
      close() {},
    },
  })
  servers.push(server)
  const boundPort = server.port ?? 0 // 已启动的 server 端口必然存在
  return {
    port: boundPort,
    closeRequests: () => closeCount,
    onCloseRequest: (cb) => {
      closeCb = cb
    },
  }
}

/** 本入口形状的身份目录：os.tmpdir() 直下 + 前缀符合（第四道删除检查会放行）。 */
function makeIdentityDir(): string {
  const dir = mkdtempSync(join(tmpdir(), OWNERSHIP_RECORD_PREFIX))
  roots.push(dir)
  return dir
}

function writeRecordFile(dir: string, name: string, record: Partial<OwnershipRecord>): string {
  const path = join(dir, name)
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  return path
}

const baseRecord = (overrides: Partial<OwnershipRecord> = {}): Partial<OwnershipRecord> => ({
  schema_version: 1,
  pid: 1,
  port: 0,
  owner_pid: null,
  ws_url: 'ws://127.0.0.1:1/devtools/browser/x',
  user_data_dir: join(tmpdir(), 'poo547-no-such-dir'),
  binary: CFT_LAYOUT_BINARY,
  version: '1.0.0.0',
  bundle_id: CF_TESTING_BUNDLE_ID,
  started_at: new Date().toISOString(),
  launcher_cwd: tmpdir(),
  ...overrides,
})

/** 假浏览器命令行（身份核对注入用）：与真实 Chrome 命令行同构。 */
/** 入口布局的可执行文件路径（x4 廉价约束要求 record.binary 以它结尾）。 */
const CFT_LAYOUT_BINARY = '/fake/cache/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'

const fakeCommandLine = (binary: string, userDataDir: string): string =>
  `${binary} --headless=new --no-first-run --user-data-dir=${userDataDir} --remote-debugging-port=0 about:blank`

/** close 的目标：binary/bundleId 现为必填（x1）。 */
const closeTarget = (overrides: Partial<{ pid: number; port: number; userDataDir: string; recordPath: string; binary: string; bundleId: string }> = {}): {
  pid: number; port: number; userDataDir?: string; recordPath?: string; binary: string; bundleId: string
} => ({ pid: 99, port: 1, binary: CFT_LAYOUT_BINARY, bundleId: CF_TESTING_BUNDLE_ID, ...overrides })

// ------------------------------------------------------------------ 校验

describe('inspectAppBundle（是 Chrome for Testing 吗，真 PlistBuddy）', () => {
  it('CfT 夹具（.app 目录与可执行文件两种入参）通过并给出 bundle id 与版本', () => {
    const root = tempRoot('inspect-ok')
    const { appDir, binary } = makeFakeApp(root)
    for (const input of [appDir, binary]) {
      const verdict = inspectAppBundle(input)
      expect(verdict.ok).toBe(true)
      if (verdict.ok) {
        expect(verdict.bundleId).toBe(CF_TESTING_BUNDLE_ID)
        expect(verdict.version).toBe('159.0.8154.112')
        expect(verdict.binary).toBe(binary)
      }
    }
  })

  it('正式版 Chrome 的 bundle id（com.google.Chrome）被拒', () => {
    const root = tempRoot('inspect-stock')
    const { binary } = makeFakeApp(root, { bundleId: 'com.google.Chrome', appName: 'Google Chrome.app', binaryName: 'Google Chrome' })
    const verdict = inspectAppBundle(binary)
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toContain('com.google.Chrome')
  })

  it('可执行文件位置是目录 → 拒（y9）', () => {
    const root = tempRoot('inspect-dirbinary')
    const appDir = join(root, 'DirBinary.app')
    mkdirSync(join(appDir, 'Contents', 'MacOS', 'Google Chrome for Testing'), { recursive: true })
    writeFileSync(join(appDir, 'Contents', 'Info.plist'), PLIST_TEMPLATE(CF_TESTING_BUNDLE_ID, '1.0.0.0'), { mode: 0o644 })
    const verdict = inspectAppBundle(appDir)
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toContain('普通文件')
  })

  it('仿冒 bundle（plist 是 CfT、二进制软链到 App 外）被拒（m3）', () => {
    const root = tempRoot('inspect-forged')
    const outside = join(root, 'outside-binary')
    const { binary } = makeFakeApp(join(root, 'Forged.app'), { binarySymlinkTo: outside })
    const verdict = inspectAppBundle(binary)
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toContain('不在 App')
  })

  it('缺执行位 / 缺 Info.plist / 缺可执行文件都拒绝（m1）', () => {
    const root = tempRoot('inspect-bad')
    const noExec = makeFakeApp(join(root, 'NoExec.app'), { execBit: false })
    const verdictNoExec = inspectAppBundle(noExec.binary)
    expect(verdictNoExec.ok).toBe(false)
    if (!verdictNoExec.ok) expect(verdictNoExec.reason).toContain('执行位')

    const brokenApp = join(root, 'Broken.app')
    mkdirSync(join(brokenApp, 'Contents'), { recursive: true })
    writeFileSync(join(brokenApp, 'Contents', 'Info.plist'), PLIST_TEMPLATE(CF_TESTING_BUNDLE_ID, '1.0.0.0'))
    const verdict = inspectAppBundle(brokenApp)
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toContain('可执行文件不存在')
    expect(inspectAppBundle(join(root, 'no-such.app')).ok).toBe(false)
  })
})

// ------------------------------------------------------------------ 解析器

describe('resolveAcceptanceBrowser（解析顺序与不回退）', () => {
  it('POLO_ACCEPTANCE_CHROME 指向正式版 Chrome → 拒绝且不回落（ABT-03）', async () => {
    const root = tempRoot('resolve-env-bad')
    const cacheRoot = join(root, 'cache')
    const { binary } = makeFakeApp(join(root, 'stock'), { bundleId: 'com.google.Chrome', appName: 'Google Chrome.app', binaryName: 'Google Chrome' })
    makeCachedVersion(cacheRoot, '122.0.0.1')
    let manifestCalls = 0
    try {
      await resolveAcceptanceBrowser({
        cacheRoot,
        env: { POLO_ACCEPTANCE_CHROME: binary },
        fetchManifest: async () => {
          manifestCalls += 1
          return { version: '159.0.8154.112', zipUrl: 'https://example.invalid/x.zip' }
        },
      })
      throw new Error('应当拒绝')
    } catch (error) {
      expect((error as Error).message).toContain('POLO_ACCEPTANCE_CHROME')
      expect((error as Error).message).toContain('com.google.Chrome')
    }
    expect(manifestCalls).toBe(0)
  })

  it('POLO_ACCEPTANCE_CHROME 指向合法 CfT → 直接用（source=env）', async () => {
    const root = tempRoot('resolve-env-ok')
    const { binary } = makeFakeApp(root)
    const resolved = await resolveAcceptanceBrowser({ cacheRoot: join(root, 'cache'), env: { POLO_ACCEPTANCE_CHROME: binary } })
    expect(resolved.source).toBe('env')
    expect(resolved.binary).toBe(binary)
    expect(resolved.version).toBe('159.0.8154.112')
  })

  it('无记录时查清单：版本已在缓存 → 直接用（source=cache，不下载），并落 latest-stable 记录', async () => {
    const root = tempRoot('resolve-cache')
    const cacheRoot = join(root, 'cache')
    makeCachedVersion(cacheRoot, '100.0.1.2')
    const newest = makeCachedVersion(cacheRoot, '122.0.5.1')
    let downloadCalls = 0
    const resolved = await resolveAcceptanceBrowser({
      cacheRoot,
      env: {},
      fetchManifest: async () => ({ version: '122.0.5.1', zipUrl: 'https://example.invalid/chrome.zip' }),
      downloadInstall: async () => {
        downloadCalls += 1
        throw new Error('缓存命中时不应下载')
      },
    })
    expect(resolved.source).toBe('cache')
    expect(resolved.version).toBe('122.0.5.1')
    expect(resolved.binary).toBe(newest.binary)
    expect(downloadCalls).toBe(0)
    expect(readLatestStableRecord(cacheRoot)?.version).toBe('122.0.5.1')
  })

  it('24h 内记录命中 → 不查清单，直接用记录版本（缓存命中）', async () => {
    const root = tempRoot('resolve-fresh')
    const cacheRoot = join(root, 'cache')
    const app = makeCachedVersion(cacheRoot, '122.0.5.1')
    writeLatestRecord(cacheRoot, '122.0.5.1', Date.now() - 60_000)
    const resolved = await resolveAcceptanceBrowser({
      cacheRoot,
      env: {},
      fetchManifest: async () => {
        throw new Error('24h 内不应查清单')
      },
      downloadInstall: async () => {
        throw new Error('缓存命中时不应下载')
      },
    })
    expect(resolved.source).toBe('cache')
    expect(resolved.version).toBe('122.0.5.1')
    expect(resolved.binary).toBe(app.binary)
    expect(resolved.note).toBeUndefined()
  })

  it('24h 内记录命中但缓存缺该版本 → 打可预测 URL 下载，不打清单', async () => {
    const root = tempRoot('resolve-fresh-download')
    const cacheRoot = join(root, 'cache')
    writeLatestRecord(cacheRoot, '123.0.0.1', Date.now() - 60_000)
    const seenZipUrls: string[] = []
    const resolved = await resolveAcceptanceBrowser({
      cacheRoot,
      env: {},
      fetchManifest: async () => {
        throw new Error('24h 内不应查清单')
      },
      downloadInstall: async (download) => {
        seenZipUrls.push(download.zipUrl)
        const app = makeCachedVersion(cacheRoot, download.version)
        return { version: download.version, appDir: join(cacheRoot, download.version), binary: app.binary }
      },
    })
    expect(resolved.source).toBe('download')
    expect(resolved.version).toBe('123.0.0.1')
    expect(seenZipUrls).toEqual([predictableZipUrl('123.0.0.1')])
  })

  it('记录超过 24h → 重查清单并更新记录，清单版本在缓存则直接用', async () => {
    const root = tempRoot('resolve-stale')
    const cacheRoot = join(root, 'cache')
    const app = makeCachedVersion(cacheRoot, '122.0.5.1')
    writeLatestRecord(cacheRoot, '100.0.1.2', Date.now() - 25 * 60 * 60 * 1000)
    let manifestCalls = 0
    const resolved = await resolveAcceptanceBrowser({
      cacheRoot,
      env: {},
      fetchManifest: async () => {
        manifestCalls += 1
        return { version: '122.0.5.1', zipUrl: 'https://example.invalid/chrome.zip' }
      },
      downloadInstall: async () => {
        throw new Error('缓存命中时不应下载')
      },
    })
    expect(manifestCalls).toBe(1)
    expect(resolved.source).toBe('cache')
    expect(resolved.binary).toBe(app.binary)
    expect(readLatestStableRecord(cacheRoot)?.version).toBe('122.0.5.1')
  })

  it('查清单失败 + 有记录 → 沿用上次版本号（note 说明），缓存命中该版本', async () => {
    const root = tempRoot('resolve-stale-fallback')
    const cacheRoot = join(root, 'cache')
    const app = makeCachedVersion(cacheRoot, '100.0.1.2')
    writeLatestRecord(cacheRoot, '100.0.1.2', Date.now() - 25 * 60 * 60 * 1000)
    const resolved = await resolveAcceptanceBrowser({
      cacheRoot,
      env: {},
      fetchManifest: async () => {
        throw new Error('清单超时')
      },
      downloadInstall: async () => {
        throw new Error('沿用版本已在缓存，不应下载')
      },
    })
    expect(resolved.source).toBe('cache')
    expect(resolved.version).toBe('100.0.1.2')
    expect(resolved.binary).toBe(app.binary)
    expect(resolved.note).toContain('清单查询失败')
    expect(resolved.note).toContain('沿用上次版本 100.0.1.2')
  })

  it('查清单失败 + 无记录 → 回落缓存里最新的一版（不下载）', async () => {
    const root = tempRoot('resolve-fallback')
    const cacheRoot = join(root, 'cache')
    const cached = makeCachedVersion(cacheRoot, '100.0.4896.1')
    const resolved = await resolveAcceptanceBrowser({
      cacheRoot,
      env: {},
      fetchManifest: async () => {
        throw new Error('清单超时')
      },
      downloadInstall: async () => {
        throw new Error('查询失败时不应走到下载')
      },
    })
    expect(resolved.source).toBe('cache')
    expect(resolved.binary).toBe(cached.binary)
    expect(resolved.note).toContain('回落到缓存最新 100.0.4896.1')
  })

  it('缓存也没有且查询失败 → 明确报错并给手动安装命令，绝不回退正式版 Chrome', async () => {
    const root = tempRoot('resolve-none')
    try {
      await resolveAcceptanceBrowser({
        cacheRoot: join(root, 'cache'),
        env: {},
        fetchManifest: async () => {
          throw new Error('网络不可达')
        },
      })
      throw new Error('应当报错')
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain('手动安装')
      expect(message).toContain('POLO_ACCEPTANCE_CHROME')
      expect(message).toContain('curl')
      expect(message).not.toContain('/Applications/Google Chrome.app')
    }
  })

  it('缓存为空、清单可用 → 下载安装并用（source=download）', async () => {
    const root = tempRoot('resolve-download')
    const cacheRoot = join(root, 'cache')
    let installedAt = ''
    const resolved = await resolveAcceptanceBrowser({
      cacheRoot,
      env: {},
      fetchManifest: async () => ({ version: '158.0.1.1', zipUrl: 'https://example.invalid/chrome.zip' }),
      downloadInstall: async (download, targetRoot) => {
        expect(targetRoot).toBe(cacheRoot)
        expect(download.version).toBe('158.0.1.1')
        expect(download.zipUrl).toBe('https://example.invalid/chrome.zip')
        const app = makeCachedVersion(cacheRoot, download.version)
        installedAt = app.binary
        return { version: download.version, appDir: join(cacheRoot, download.version), binary: app.binary }
      },
    })
    expect(resolved.source).toBe('download')
    expect(resolved.version).toBe('158.0.1.1')
    expect(resolved.binary).toBe(installedAt)
  })

  it('x3：缓存目录在但校验不过（丢执行位）→ 对目标版本重装而不是直接回落', async () => {
    const root = tempRoot('resolve-corrupt')
    const cacheRoot = join(root, 'cache')
    makeFakeApp(join(cacheRoot, '164.0.0.1'), { execBit: false }) // 坏目录：binary 在但没执行位
    let downloadCalls = 0
    const resolved = await resolveAcceptanceBrowser({
      cacheRoot,
      env: {},
      fetchManifest: async () => ({ version: '164.0.0.1', zipUrl: 'https://example.invalid/chrome.zip' }),
      downloadInstall: async (download) => {
        downloadCalls += 1
        const app = makeCachedVersion(cacheRoot, download.version)
        // 重写已存在的文件不会改 mode（writeFileSync 的 mode 只在创建时生效）——补执行位。
        chmodSync(app.binary, 0o755)
        return { version: download.version, appDir: join(cacheRoot, download.version), binary: app.binary }
      },
    })
    expect(downloadCalls).toBe(1) // 触发了重装
    expect(resolved.source).toBe('download')
    expect(resolved.version).toBe('164.0.0.1')
    expect(resolved.note).toContain('重装')
  })

  it('resolve --refresh → 24h 内也强制重查清单并更新记录', async () => {
    const root = tempRoot('resolve-refresh')
    const cacheRoot = join(root, 'cache')
    const app = makeCachedVersion(cacheRoot, '123.0.9.9')
    writeLatestRecord(cacheRoot, '100.0.1.2', Date.now() - 60_000)
    let manifestCalls = 0
    const resolved = await resolveAcceptanceBrowser({
      cacheRoot,
      env: {},
      refresh: true,
      fetchManifest: async () => {
        manifestCalls += 1
        return { version: '123.0.9.9', zipUrl: 'https://example.invalid/chrome.zip' }
      },
      downloadInstall: async () => {
        throw new Error('缓存命中时不应下载')
      },
    })
    expect(manifestCalls).toBe(1)
    expect(resolved.source).toBe('cache')
    expect(resolved.binary).toBe(app.binary)
    expect(readLatestStableRecord(cacheRoot)?.version).toBe('123.0.9.9')
  })

  it('清单返回的 version 格式不对 → 不进任何路径拼接，走回落/报错（n2）', async () => {
    const root = tempRoot('resolve-badversion')
    const cacheRoot = join(root, 'cache')
    const cached = makeCachedVersion(cacheRoot, '100.0.1.2')
    const resolved = await resolveAcceptanceBrowser({
      cacheRoot,
      env: {},
      fetchManifest: async () => ({ version: '../../etc', zipUrl: 'https://example.invalid/x.zip' }),
    })
    expect(resolved.version).toBe('100.0.1.2')
    expect(resolved.binary).toBe(cached.binary)
    expect(readdirSync(cacheRoot).some((name) => name.includes('..'))).toBe(false)
  })
})

// ------------------------------------------------------------------ 下载安装（真实 zip + 回环服务，不出网）

function makeCfTZip(root: string, version: string): string {
  const staging = join(root, 'zipstage')
  const appRoot = join(staging, 'chrome-mac-arm64', 'Google Chrome for Testing.app')
  mkdirSync(join(appRoot, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(join(appRoot, 'Contents', 'Info.plist'), PLIST_TEMPLATE(CF_TESTING_BUNDLE_ID, version), { mode: 0o644 })
  writeFileSync(join(appRoot, 'Contents', 'MacOS', 'Google Chrome for Testing'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const zipPath = join(root, `chrome-mac-arm64-${version}.zip`)
  const zip = spawnSync('zip', ['-r', '-q', zipPath, 'chrome-mac-arm64'], { cwd: staging })
  if (zip.status !== 0) throw new Error(`fixture zip 失败：exit ${zip.status}`)
  return zipPath
}

describe('downloadAndInstallChromeForTesting（真实 ditto + 回环下载）', () => {
  it('回环 zip → 原子装进缓存，布局与校验通过（不出网）', async () => {
    const root = tempRoot('install-ok')
    const cacheRoot = join(root, 'cache')
    const zipPath = makeCfTZip(root, '160.0.0.1')
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response(Bun.file(zipPath)),
    })
    servers.push(server)
    const install = await downloadAndInstallChromeForTesting(
      { version: '160.0.0.1', zipUrl: `http://127.0.0.1:${server.port}/chrome.zip` },
      cacheRoot,
    )
    expect(install.version).toBe('160.0.0.1')
    expect(inspectAppBundle(install.binary).ok).toBe(true)
    expect(install.appDir).toBe(join(cacheRoot, '160.0.0.1', 'Google Chrome for Testing.app'))
    // 同版本再装：直接复用，不再走下载。
    const again = await downloadAndInstallChromeForTesting(
      { version: '160.0.0.1', zipUrl: `http://127.0.0.1:${server.port}/chrome.zip` },
      cacheRoot,
    )
    expect(again.binary).toBe(install.binary)
  })

  it('目标版本目录坏了 → 挪到 .broken-<版本>-<时间戳> 再装新的（m6）', async () => {
    const root = tempRoot('install-broken')
    const cacheRoot = join(root, 'cache')
    const zipPath = makeCfTZip(root, '161.0.0.1')
    const server = Bun.serve({ port: 0, fetch: () => new Response(Bun.file(zipPath)) })
    servers.push(server)
    // 预放坏目录：占着版本位但没有合法 App。
    mkdirSync(join(cacheRoot, '161.0.0.1', 'Google Chrome for Testing.app'), { recursive: true })
    writeFileSync(join(cacheRoot, '161.0.0.1', 'Google Chrome for Testing.app', 'junk'), 'x')
    const install = await downloadAndInstallChromeForTesting(
      { version: '161.0.0.1', zipUrl: `http://127.0.0.1:${server.port}/chrome.zip` },
      cacheRoot,
    )
    expect(inspectAppBundle(install.binary).ok).toBe(true)
    // y7：坏目录挪到 .broken-* 后会被安装尾部的残留清理当场清掉——版本目录里只剩新装的
    // 合法 App（junk 不复存在），这就是自愈后的状态。
    const entries = readdirSync(cacheRoot)
    expect(entries).toContain('161.0.0.1')
    expect(entries.some((name) => name.startsWith('.broken-'))).toBe(false)
    const appDir = join(cacheRoot, '161.0.0.1', 'Google Chrome for Testing.app')
    expect(existsSync(join(appDir, 'Contents', 'Info.plist'))).toBe(true)
    expect(existsSync(join(appDir, 'junk'))).toBe(false)
  })

  it('安装成功后只保留最近两个版本（m10）', async () => {
    const root = tempRoot('install-prune')
    const cacheRoot = join(root, 'cache')
    makeCachedVersion(cacheRoot, '150.0.0.1')
    makeCachedVersion(cacheRoot, '151.0.0.1')
    const zipPath = makeCfTZip(root, '160.0.0.1')
    const server = Bun.serve({ port: 0, fetch: () => new Response(Bun.file(zipPath)) })
    servers.push(server)
    await downloadAndInstallChromeForTesting(
      { version: '160.0.0.1', zipUrl: `http://127.0.0.1:${server.port}/chrome.zip` },
      cacheRoot,
    )
    const versions = readdirSync(cacheRoot).filter((name) => /^\d+(\.\d+)+$/.test(name)).sort()
    expect(versions).toEqual(['151.0.0.1', '160.0.0.1'])
  })

  it('y7：版本裁剪跳过被进程命令行引用的版本目录；ps 不可用时不裁剪', async () => {
    const root = tempRoot('install-prune-ref')
    const cacheRoot = join(root, 'cache')
    makeCachedVersion(cacheRoot, '150.0.0.1')
    makeCachedVersion(cacheRoot, '151.0.0.1')
    const zipPath = makeCfTZip(root, '160.0.0.1')
    const server = Bun.serve({ port: 0, fetch: () => new Response(Bun.file(zipPath)) })
    servers.push(server)
    // 150 正被一个进程引用（命令行含其版本目录）——裁剪要跳过它，删的是次旧的 151。
    const referenced = `${CFT_LAYOUT_BINARY} --user-data-dir=${join(cacheRoot, '150.0.0.1')}`
    await downloadAndInstallChromeForTesting(
      { version: '160.0.0.1', zipUrl: `http://127.0.0.1:${server.port}/chrome.zip` },
      cacheRoot,
      { psCommandLines: () => referenced },
    )
    let versions = readdirSync(cacheRoot).filter((name) => /^\d+(\.\d+)+$/.test(name)).sort()
    expect(versions).toEqual(['150.0.0.1', '151.0.0.1', '160.0.0.1'])
    // ps 挂了 → 无法确认引用 → 保守放弃版本裁剪（残留清理照做）。
    await downloadAndInstallChromeForTesting(
      { version: '161.0.0.1', zipUrl: 'https://example.invalid/chrome-161.zip' },
      cacheRoot,
      { downloadZip: async (_url, dest) => { writeFileSync(dest, readFileSync(zipPath)) }, psCommandLines: () => { throw new Error('ps 不可用') } },
    )
    versions = readdirSync(cacheRoot).filter((name) => /^\d+(\.\d+)+$/.test(name)).sort()
    expect(versions).toEqual(['150.0.0.1', '151.0.0.1', '160.0.0.1', '161.0.0.1'])
  })

  it('开始新安装前清掉 10 分钟没动静的 .install-* 旧暂存；新鲜暂存不动（打断安装残留）', async () => {
    const root = tempRoot('install-stale-stage')
    const cacheRoot = join(root, 'cache')
    // 旧暂存（被打断的安装）：目录与条目都停在 10 分钟前。
    mkdirSync(join(cacheRoot, '.install-old', 'extract'), { recursive: true })
    writeFileSync(join(cacheRoot, '.install-old', 'chrome.zip'), 'half')
    const staleStamp = (Date.now() - INSTALL_STAGE_STALE_AFTER_MS - 60_000) / 1000
    utimesSync(join(cacheRoot, '.install-old', 'chrome.zip'), staleStamp, staleStamp)
    utimesSync(join(cacheRoot, '.install-old', 'extract'), staleStamp, staleStamp)
    utimesSync(join(cacheRoot, '.install-old'), staleStamp, staleStamp)
    // 新鲜暂存（进行中的并发安装）：保留。
    mkdirSync(join(cacheRoot, '.install-live'), { recursive: true })

    const zipPath = makeCfTZip(root, '163.0.0.1')
    const server = Bun.serve({ port: 0, fetch: () => new Response(Bun.file(zipPath)) })
    servers.push(server)
    await downloadAndInstallChromeForTesting(
      { version: '163.0.0.1', zipUrl: `http://127.0.0.1:${server.port}/chrome.zip` },
      cacheRoot,
    )
    expect(existsSync(join(cacheRoot, '.install-old'))).toBe(false)
    expect(existsSync(join(cacheRoot, '.install-live'))).toBe(true)
    expect(inspectAppBundle(join(cacheRoot, '163.0.0.1', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')).ok).toBe(true)
  })

  it('暂存新鲜度取目录树内最近 mtime：zip 仍新（目录与 extract 回拨 30 分钟）保留；9分59秒保留、10分01秒清除', async () => {
    const root = tempRoot('install-stage-freshness')
    const cacheRoot = join(root, 'cache')
    // 实测 ditto 会把解出条目的 mtime 回写成归档旧值，进行中的安装靠 zip（下载结束）与
    // extract/（解压开始）兜底——退回成只看目录自身 mtime 的实现会让本用例失败。
    const zipFresh = makeStageDir(cacheRoot, '.install-zipfresh', 0)
    const deepStamp = (Date.now() - 30 * 60_000) / 1000
    utimesSync(join(zipFresh, 'extract'), deepStamp, deepStamp)
    utimesSync(zipFresh, deepStamp, deepStamp)
    makeStageDir(cacheRoot, '.install-edge-kept', INSTALL_STAGE_STALE_AFTER_MS - 1000) // 9 分 59 秒
    makeStageDir(cacheRoot, '.install-edge-clean', INSTALL_STAGE_STALE_AFTER_MS + 1000) // 10 分 01 秒

    const zipPath = makeCfTZip(root, '164.0.0.1')
    const server = Bun.serve({ port: 0, fetch: () => new Response(Bun.file(zipPath)) })
    servers.push(server)
    await downloadAndInstallChromeForTesting(
      { version: '164.0.0.1', zipUrl: `http://127.0.0.1:${server.port}/chrome.zip` },
      cacheRoot,
    )
    expect(existsSync(zipFresh)).toBe(true)
    expect(existsSync(join(cacheRoot, '.install-edge-kept'))).toBe(true)
    expect(existsSync(join(cacheRoot, '.install-edge-clean'))).toBe(false)
  })

  it('旧暂存逐条容错：中间那个删不掉，前后两个仍被清掉（不整批放弃）', async () => {
    const root = tempRoot('install-stage-partial')
    const cacheRoot = join(root, 'cache')
    makeStageDir(cacheRoot, '.install-a', INSTALL_STAGE_STALE_AFTER_MS + 60_000)
    makeStageDir(cacheRoot, '.install-c', INSTALL_STAGE_STALE_AFTER_MS + 60_000)
    // 中间的：0o500（无写位）子目录里有文件，rmSync 递归删除在 unlink 时抛 EACCES。
    const midLocked = join(cacheRoot, '.install-mid', 'locked')
    mkdirSync(midLocked, { recursive: true })
    writeFileSync(join(midLocked, 'busy'), 'x')
    const staleStamp = (Date.now() - INSTALL_STAGE_STALE_AFTER_MS - 60_000) / 1000
    utimesSync(join(midLocked, 'busy'), staleStamp, staleStamp)
    utimesSync(midLocked, staleStamp, staleStamp)
    utimesSync(join(cacheRoot, '.install-mid'), staleStamp, staleStamp)
    chmodSync(midLocked, 0o500)

    const zipPath = makeCfTZip(root, '165.0.0.1')
    const server = Bun.serve({ port: 0, fetch: () => new Response(Bun.file(zipPath)) })
    servers.push(server)
    await downloadAndInstallChromeForTesting(
      { version: '165.0.0.1', zipUrl: `http://127.0.0.1:${server.port}/chrome.zip` },
      cacheRoot,
    )
    expect(existsSync(join(cacheRoot, '.install-a'))).toBe(false)
    expect(existsSync(join(cacheRoot, '.install-c'))).toBe(false)
    expect(existsSync(join(cacheRoot, '.install-mid'))).toBe(true)
    // 恢复权限，让 afterEach 的 rmSync 能清场。
    chmodSync(midLocked, 0o700)
  })

  it('y8：非回环的 http 下载地址拒绝，回环 http 放行（协议校验）', async () => {
    const root = tempRoot('install-https')
    const cacheRoot = join(root, 'cache')
    try {
      await downloadAndInstallChromeForTesting({ version: '162.0.0.1', zipUrl: 'http://example.invalid/chrome.zip' }, cacheRoot)
      throw new Error('应当拒绝')
    } catch (error) {
      expect((error as Error).message).toContain('只接受 https')
    }
    // 回环 http 走到下载阶段（这里给个坏 zip 让它在 ditto 处失败即可，协议已放行）。
    const badZip = join(root, 'bad.zip')
    writeFileSync(badZip, 'not a zip')
    await expect(downloadAndInstallChromeForTesting(
      { version: '162.0.0.1', zipUrl: 'http://127.0.0.1:1/chrome.zip' },
      cacheRoot,
      { downloadZip: async (_url, dest) => { writeFileSync(dest, readFileSync(badZip)) } },
    )).rejects.toThrow('ditto')
    // IPv6 回环同样放行（URL.hostname 是带方括号的 '[::1]'，两种形态都算回环）。
    await expect(downloadAndInstallChromeForTesting(
      { version: '162.0.0.1', zipUrl: 'http://[::1]:1/chrome.zip' },
      cacheRoot,
      { downloadZip: async (_url, dest) => { writeFileSync(dest, readFileSync(badZip)) } },
    )).rejects.toThrow('ditto')
  })
})

// ------------------------------------------------------------------ 启动（假进程 + 假端点）

function startBaseOptions(root: string, child: FakeChild, endpointPort: number, portMode: 'random' | number) {
  return {
    resolveBrowser: async () => {
      const app = makeFakeApp(join(root, 'resolved'))
      return { binary: app.binary, appDir: app.appDir, version: '159.0.8154.112', bundleId: CF_TESTING_BUNDLE_ID, source: 'cache' as const }
    },
    spawnImpl: () => {
      if (portMode === 'random') {
        setTimeout(() => child.emitStderr(`DevTools listening on ws://127.0.0.1:${endpointPort}/devtools/browser/abc`), 15)
      }
      return child
    },
    recordsDir: root,
    userDataDirRoot: root,
    startTimeoutMs: 5000,
    // 固定端口时，假端点的监听者只能是本测试进程；注入成假 child 的 pid 让校验放行。
    portListenerPidsImpl: () => [child.pid ?? -1],
    ...(typeof portMode === 'number' ? { port: portMode } : {}),
  }
}

describe('startAcceptanceBrowser（假进程 + 假调试端点）', () => {
  it('随机端口：从 stderr 拿实际端口，再从 /json/version 取 ws 地址，写归属记录', async () => {
    const root = tempRoot('start-random')
    const endpoint = makeFakeEndpoint()
    const child = makeFakeChild(424242)
    const started = await startAcceptanceBrowser(startBaseOptions(root, child, endpoint.port, 'random'))
    expect(started.pid).toBe(424242)
    expect(started.port).toBe(endpoint.port)
    expect(started.wsUrl).toContain('/devtools/browser/')
    const record = JSON.parse(readFileSync(started.recordPath, 'utf8')) as OwnershipRecord
    expect(record.schema_version).toBe(1)
    expect(record.pid).toBe(424242)
    expect(record.port).toBe(endpoint.port)
    expect(record.owner_pid).toBeNull() // 命令行口径：不带 ownerPid → null（按 24 小时宽限巡检）
    expect(record.user_data_dir).toBe(started.userDataDir)
    expect(record.bundle_id).toBe(CF_TESTING_BUNDLE_ID)
  })

  it('ownerPid：进程内调用方（browser-login-real）传入 → 写进归属记录 owner_pid', async () => {
    const root = tempRoot('start-ownerpid')
    const endpoint = makeFakeEndpoint()
    const child = makeFakeChild(424252)
    const started = await startAcceptanceBrowser({
      ...startBaseOptions(root, child, endpoint.port, 'random'),
      ownerPid: process.pid,
    })
    const record = JSON.parse(readFileSync(started.recordPath, 'utf8')) as OwnershipRecord
    expect(record.owner_pid).toBe(process.pid)
  })

  it('默认参数带 --window-size=1440,900，extraArgs 透传（M3）', async () => {
    const root = tempRoot('start-args')
    const endpoint = makeFakeEndpoint()
    const child = makeFakeChild(424250)
    const seenArgs: string[] = []
    const base = startBaseOptions(root, child, endpoint.port, endpoint.port)
    await startAcceptanceBrowser({
      ...base,
      extraArgs: ['--disable-gpu'],
      spawnImpl: (_binary, args) => {
        seenArgs.push(...args)
        return child
      },
    })
    expect(seenArgs).toContain('--window-size=1440,900')
    expect(seenArgs).toContain('--disable-gpu')
    expect(seenArgs[seenArgs.length - 1]).toBe('about:blank')
  })

  it('默认参数带 --incognito（真机实测 CfT 159 持久身份导航挂起，隐身正常）；extraArgs 重复时不双传', async () => {
    const root = tempRoot('start-incognito')
    const endpoint = makeFakeEndpoint()
    // 默认：恰好一个 --incognito，位置在 --no-first-run 附近。
    const defaultArgs: string[] = []
    const child1 = makeFakeChild(424253)
    await startAcceptanceBrowser({
      ...startBaseOptions(root, child1, endpoint.port, endpoint.port),
      spawnImpl: (_binary, args) => {
        defaultArgs.push(...args)
        return child1
      },
    })
    expect(defaultArgs.filter((arg) => arg === '--incognito')).toHaveLength(1)
    expect(defaultArgs.indexOf('--incognito')).toBeLessThan(defaultArgs.indexOf('--no-first-run'))
    // 调用方 extraArgs 已带 --incognito：幂等去重，不双传。
    const dedupArgs: string[] = []
    const child2 = makeFakeChild(424254)
    await startAcceptanceBrowser({
      ...startBaseOptions(root, child2, endpoint.port, endpoint.port),
      extraArgs: ['--disable-gpu', '--incognito'],
      spawnImpl: (_binary, args) => {
        dedupArgs.push(...args)
        return child2
      },
    })
    expect(dedupArgs.filter((arg) => arg === '--incognito')).toHaveLength(1)
    expect(dedupArgs).toContain('--disable-gpu')
  })

  it('默认参数带 --use-mock-keychain（用户实报：CfT 读「Chromium Safe Storage」每实例弹系统钥匙串框）', async () => {
    const root = tempRoot('start-mock-keychain')
    const endpoint = makeFakeEndpoint()
    const args: string[] = []
    const child = makeFakeChild(424255)
    await startAcceptanceBrowser({
      ...startBaseOptions(root, child, endpoint.port, endpoint.port),
      spawnImpl: (_binary, seen) => {
        args.push(...seen)
        return child
      },
    })
    expect(args.filter((arg) => arg === '--use-mock-keychain')).toHaveLength(1)
    // 与 --incognito 同段（一次性身份语义），都在 --no-first-run 附近。
    expect(args.indexOf('--use-mock-keychain')).toBeGreaterThan(args.indexOf('--incognito'))
    expect(args.indexOf('--use-mock-keychain')).toBeLessThan(args.indexOf('--no-first-run'))
  })

  it('固定端口：不依赖 stderr，直接轮询 /json/version，监听者核对放行（M2）', async () => {
    const root = tempRoot('start-fixed')
    const endpoint = makeFakeEndpoint()
    const child = makeFakeChild(424243)
    const started = await startAcceptanceBrowser(startBaseOptions(root, child, endpoint.port, endpoint.port))
    expect(started.port).toBe(endpoint.port)
    expect(started.wsUrl).toContain(String(endpoint.port))
  })

  it('固定端口被别人占 → PORT_OCCUPIED 启动失败，不写记录、删身份目录（M2）', async () => {
    const root = tempRoot('start-occupied')
    const endpoint = makeFakeEndpoint()
    const child = makeFakeChild(424244)
    const startedPromise = startAcceptanceBrowser({
      ...startBaseOptions(root, child, endpoint.port, endpoint.port),
      portListenerPidsImpl: () => [99999], // 别的进程占着端口
    })
    try {
      await startedPromise
      throw new Error('应当启动失败')
    } catch (error) {
      expect((error as LiveAdminError).code).toBe('PORT_OCCUPIED')
      expect((error as Error).message).toContain('99999')
      expect((error as Error).message).toContain('424244')
    }
    // 「启动中」记录与身份目录都被 failStart 清掉。
    expect(readdirSync(root).filter((name) => isOwnershipRecordFileName(name))).toEqual([])
    expect(readdirSync(root).filter((name) => name.startsWith(OWNERSHIP_RECORD_PREFIX))).toEqual([])
  })

  it('解析出的不是 Chrome for Testing → 拒绝启动（第二道防线）', async () => {
    const root = tempRoot('start-refuse')
    const stock = makeFakeApp(join(root, 'stock'), { bundleId: 'com.google.Chrome', appName: 'Google Chrome.app', binaryName: 'Google Chrome' })
    let spawned = false
    try {
      await startAcceptanceBrowser({
        resolveBrowser: async () => ({ binary: stock.binary, appDir: stock.appDir, version: '1', bundleId: 'com.google.Chrome', source: 'env' }),
        spawnImpl: () => {
          spawned = true
          return makeFakeChild(1)
        },
        recordsDir: root,
        userDataDirRoot: root,
      })
      throw new Error('应当拒绝启动')
    } catch (error) {
      expect((error as Error).message).toContain('不是 Chrome for Testing')
    }
    expect(spawned).toBe(false)
  })

  it('spawn 失败（error 事件）→ CHROME_LAUNCH_FAILED 且文案带上原因，现场清干净（m1）', async () => {
    const root = tempRoot('start-spawnfail')
    const child = makeFakeChild(424245)
    const promise = startAcceptanceBrowser({
      ...startBaseOptions(root, child, 59999, 59999), // 无人监听的端口，/json/version 永远不就绪
      spawnImpl: () => {
        setTimeout(() => child.emitError(new Error('EACCES: permission denied')), 15)
        return child
      },
    })
    try {
      await promise
      throw new Error('应当启动失败')
    } catch (error) {
      expect((error as LiveAdminError).code).toBe('CHROME_LAUNCH_FAILED')
      expect((error as Error).message).toContain('EACCES')
    }
    expect(readdirSync(root).filter((name) => isOwnershipRecordFileName(name))).toEqual([])
    expect(readdirSync(root).filter((name) => name.startsWith(OWNERSHIP_RECORD_PREFIX))).toEqual([])
  })

  it('spawn 后先写「启动中」临时记录，拿到调试地址后再更新（m9）', async () => {
    const root = tempRoot('start-starting-record')
    const endpoint = makeFakeEndpoint()
    const child = makeFakeChild(424246)
    const startedPromise = startAcceptanceBrowser({
      ...startBaseOptions(root, child, endpoint.port, 'random'),
      spawnImpl: () => {
        // 拖 250ms 再发 stderr：中间窗口足够观察「启动中」记录。
        setTimeout(() => child.emitStderr(`DevTools listening on ws://127.0.0.1:${endpoint.port}/devtools/browser/abc`), 250)
        return child
      },
    })
    await sleep(80)
    const pending = readdirSync(root).filter((name) => isOwnershipRecordFileName(name))
    expect(pending).toHaveLength(1)
    const startingRecord = JSON.parse(readFileSync(join(root, pending[0] ?? ''), 'utf8')) as OwnershipRecord
    expect(startingRecord.pid).toBe(424246)
    expect(startingRecord.ws_url).toBe('')
    expect(startingRecord.port).toBe(0)
    const started = await startedPromise
    const finalRecord = JSON.parse(readFileSync(started.recordPath, 'utf8')) as OwnershipRecord
    expect(finalRecord.ws_url).toBe(started.wsUrl)
    expect(finalRecord.port).toBe(endpoint.port)
  })

  it('spawn 同步抛错（如 ENOEXEC）→ CHROME_LAUNCH_FAILED 且身份目录删净（x5）', async () => {
    const root = tempRoot('start-sync-throw')
    const child = makeFakeChild(424248)
    try {
      await startAcceptanceBrowser({
        ...startBaseOptions(root, child, 59999, 59999),
        spawnImpl: () => {
          throw new Error('spawn ENOEXEC')
        },
      })
      throw new Error('应当启动失败')
    } catch (error) {
      expect((error as LiveAdminError).code).toBe('CHROME_LAUNCH_FAILED')
      expect((error as Error).message).toContain('ENOEXEC')
    }
    expect(readdirSync(root).filter((name) => isOwnershipRecordFileName(name))).toEqual([])
    expect(readdirSync(root).filter((name) => name.startsWith(OWNERSHIP_RECORD_PREFIX))).toEqual([])
  })

  it('z1/M1 进程级钉子：start 完成后事件循环自然排空（driver 子进程短超时内退出）', () => {
    const driver = join(import.meta.dir, 'start-driver.fixture.ts')
    const began = Date.now()
    // driver 不调用 process.exit：若 race 计时器没清/unref，它会挂满注入的 60s 才退。
    const proc = spawnSync('bun', [driver, '60000'], { encoding: 'utf8', timeout: 8000 })
    const elapsed = Date.now() - began
    expect(proc.status).toBe(0) // 超时被杀时 status 为 null
    expect(elapsed).toBeLessThan(7000)
    expect((proc.stdout ?? '')).toContain('"port"')
  })
})

// ------------------------------------------------------------------ 关闭（身份核对 + 三段升级）

describe('closeAcceptanceBrowser（身份四道 + 关闭升级）', () => {
  const identityDeps = (binary: string, userDataDir: string, pid: number) => ({
    commandLineImpl: (pid2: number) => (pid2 === pid ? fakeCommandLine(binary, userDataDir) : ''),
    portListenerPidsImpl: (port: number) => (port > 0 ? [pid] : []),
  })

  it('正常关闭：身份核对通过 → Browser.close 生效 → via=browser-close，现场清干净', async () => {
    const root = tempRoot('close-normal')
    const endpoint = makeFakeEndpoint()
    const userDataDir = makeIdentityDir()
    const recordPath = writeRecordFile(root, 'polo-acceptance-browser-a.json', baseRecord({ pid: 99, port: endpoint.port }))
    let exited = false
    endpoint.onCloseRequest(() => {
      exited = true
    })
    const binary = CFT_LAYOUT_BINARY
    const signals: string[] = []
    const receipt = await closeAcceptanceBrowser(
      closeTarget({ pid: 99, port: endpoint.port, userDataDir, recordPath, binary }),
      {
        ...identityDeps(binary, userDataDir, 99),
        isAlive: () => !exited,
        signal: (_pid, sig) => signals.push(sig),
        closeWaitMs: 2000,
        termWaitMs: 200,
        killWaitMs: 200,
      },
    )
    expect(endpoint.closeRequests()).toBe(1)
    expect(receipt.via).toBe('browser-close')
    expect(receipt.exited).toBe(true)
    expect(signals).toEqual([])
    expect(existsSync(userDataDir)).toBe(false)
    expect(existsSync(recordPath)).toBe(false)
  })

  it('伪造记录（pid 指向别人）→ via=pid-reused：只删记录，进程与目录不动（Blocker）', async () => {
    const root = tempRoot('close-pidreused')
    const endpoint = makeFakeEndpoint()
    const userDataDir = makeIdentityDir()
    const recordPath = writeRecordFile(root, 'polo-acceptance-browser-tampered.json', baseRecord({ pid: 77, port: endpoint.port }))
    const binary = CFT_LAYOUT_BINARY
    const signals: string[] = []
    const receipt = await closeAcceptanceBrowser(
      closeTarget({ pid: 77, port: endpoint.port, userDataDir, recordPath, binary }),
      {
        // 命令行对不上：pid 77 实际是个无辜进程。
        commandLineImpl: () => '/bin/zsh -c echo innocent',
        portListenerPidsImpl: () => [77],
        isAlive: () => true,
        signal: (_pid, sig) => signals.push(sig),
        requestCloseImpl: async () => {
          throw new Error('不该发 Browser.close')
        },
        closeWaitMs: 200,
        termWaitMs: 200,
        killWaitMs: 200,
      },
    )
    expect(receipt.via).toBe('pid-reused')
    expect(receipt.exited).toBe(false)
    expect(signals).toEqual([])
    expect(endpoint.closeRequests()).toBe(0)
    expect(existsSync(recordPath)).toBe(false) // 记录删了
    expect(existsSync(userDataDir)).toBe(true) // 目录不动
  })

  it('负数/零 pid → via=invalid：不发信号、不清任何东西（Blocker）', async () => {
    const root = tempRoot('close-invalid')
    for (const badPid of [-1, 0, 1.5]) {
      const userDataDir = makeIdentityDir()
      const recordPath = writeRecordFile(root, `polo-acceptance-browser-bad-${badPid}.json`, baseRecord({ pid: badPid }))
      let signaled = false
      const receipt = await closeAcceptanceBrowser(
        closeTarget({ pid: badPid, port: 1, userDataDir, recordPath }),
        { isAlive: () => true, signal: () => { signaled = true } },
      )
      expect(receipt.via).toBe('invalid')
      expect(receipt.exited).toBe(false)
      expect(signaled).toBe(false)
      expect(existsSync(recordPath)).toBe(true)
    }
  })

  it('调试端口监听者不是本 pid → 不发 Browser.close，但身份已核对过 → 仍走 SIGTERM（Blocker 第三道）', async () => {
    const root = tempRoot('close-portmismatch')
    const endpoint = makeFakeEndpoint()
    let exited = false
    const binary = CFT_LAYOUT_BINARY
    const receipt = await closeAcceptanceBrowser(
      closeTarget({ pid: 104, port: endpoint.port, binary }),
      {
        commandLineImpl: (pid) => (pid === 104 ? fakeCommandLine(binary, '/tmp/polo-acceptance-browser-whatever') : ''),
        portListenerPidsImpl: () => [5555], // 端口实际是别人的
        isAlive: () => !exited,
        signal: (_pid, sig) => {
          if (sig === 'SIGTERM') exited = true
        },
        requestCloseImpl: async () => {
          throw new Error('不该发 Browser.close')
        },
        closeWaitMs: 150,
        termWaitMs: 1000,
        killWaitMs: 200,
      },
    )
    expect(endpoint.closeRequests()).toBe(0)
    expect(receipt.via).toBe('sigterm')
    expect(receipt.exited).toBe(true)
  })

  it('关闭无响应 → 升级 SIGTERM → via=sigterm', async () => {
    const endpoint = makeFakeEndpoint() // 不挂 onCloseRequest：Browser.close 无响应
    let exited = false
    const signals: string[] = []
    const receipt = await closeAcceptanceBrowser(
      closeTarget({ pid: 100, port: endpoint.port }),
      {
        commandLineImpl: (pid) => (pid === 100 ? fakeCommandLine(CFT_LAYOUT_BINARY, '') : ''),
        portListenerPidsImpl: () => [100],
        isAlive: () => !exited,
        signal: (_pid, sig) => {
          signals.push(sig)
          if (sig === 'SIGTERM') exited = true
        },
        closeWaitMs: 200,
        termWaitMs: 1000,
        killWaitMs: 200,
      },
    )
    expect(receipt.via).toBe('sigterm')
    expect(receipt.exited).toBe(true)
    expect(signals).toEqual(['SIGTERM'])
  })

  it('进程在旧预算线（10s）之后、新预算（20s）之内退出 → via 记 browser-close 不升级', async () => {
    // 真实情形 1:10 缩放注入：预算 2s，进程在预算过半（~1.0s，等效真实 ~10.3s）才退出。
    let polls = 0
    const receipt = await closeAcceptanceBrowser(
      closeTarget({ pid: 103, port: 1 }),
      {
        commandLineImpl: (pid) => (pid === 103 ? fakeCommandLine(CFT_LAYOUT_BINARY, '') : ''),
        portListenerPidsImpl: () => [103],
        fetchWsUrlImpl: async () => 'ws://127.0.0.1:1/devtools/browser/x',
        requestCloseImpl: async () => { /* 假端点已收下 Browser.close */ },
        isAlive: () => {
          polls += 1
          return polls <= 10
        },
        signal: () => {
          throw new Error('预算内退出，不该升级信号')
        },
        closeWaitMs: 2000,
        termWaitMs: 200,
        killWaitMs: 200,
      },
    )
    expect(receipt.via).toBe('browser-close')
    expect(receipt.exited).toBe(true)
    expect(receipt.elapsed_ms).toBeGreaterThanOrEqual(800)
    expect(receipt.elapsed_ms).toBeLessThan(2000)
  })

  it('对 SIGTERM 也不退 → 升级 SIGKILL → via=sigkill', async () => {
    const endpoint = makeFakeEndpoint()
    let exited = false
    const signals: string[] = []
    const receipt = await closeAcceptanceBrowser(
      closeTarget({ pid: 101, port: endpoint.port }),
      {
        commandLineImpl: (pid) => (pid === 101 ? fakeCommandLine(CFT_LAYOUT_BINARY, '') : ''),
        portListenerPidsImpl: () => [101],
        isAlive: () => !exited,
        signal: (_pid, sig) => {
          signals.push(sig)
          if (sig === 'SIGKILL') exited = true
        },
        closeWaitMs: 150,
        termWaitMs: 150,
        killWaitMs: 1000,
      },
    )
    expect(receipt.via).toBe('sigkill')
    expect(receipt.exited).toBe(true)
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
  })

  it('SIGKILL 后仍未退出 → 保留归属记录与身份目录，回执 record_kept（m7）', async () => {
    const root = tempRoot('close-unyielding')
    const userDataDir = makeIdentityDir()
    const recordPath = writeRecordFile(root, 'polo-acceptance-browser-keep.json', baseRecord({ pid: 105 }))
    const receipt = await closeAcceptanceBrowser(
      closeTarget({ pid: 105, port: 2, userDataDir, recordPath }),
      {
        ...identityDeps(CFT_LAYOUT_BINARY, userDataDir, 105),
        portListenerPidsImpl: () => [105],
        fetchWsUrlImpl: async () => 'ws://127.0.0.1:2/devtools/browser/x',
        requestCloseImpl: async () => {},
        isAlive: () => true,
        signal: () => { /* 无视一切信号 */ },
        closeWaitMs: 100,
        termWaitMs: 100,
        killWaitMs: 100,
      },
    )
    expect(receipt.via).toBe('sigkill')
    expect(receipt.exited).toBe(false)
    expect(receipt.record_kept).toBe(true)
    expect(existsSync(recordPath)).toBe(true)
    expect(existsSync(userDataDir)).toBe(true)
  })

  it('关闭前进程已不在 → via=already-exited，仍清现场', async () => {
    const root = tempRoot('close-gone')
    const userDataDir = makeIdentityDir()
    const recordPath = writeRecordFile(root, 'polo-acceptance-browser-b.json', baseRecord({ pid: 102 }))
    const receipt = await closeAcceptanceBrowser(
      closeTarget({ pid: 102, port: 1, userDataDir, recordPath }),
      {
        isAlive: () => false,
        signal: () => {
          throw new Error('不该发信号')
        },
      },
    )
    expect(receipt.via).toBe('already-exited')
    expect(receipt.exited).toBe(true)
    expect(existsSync(userDataDir)).toBe(false)
    expect(existsSync(recordPath)).toBe(false)
  })

  it('身份目录不在 tmpdir 直下 → 不删目录只删记录，回执 dir_skipped（Blocker 第四道）', async () => {
    const root = tempRoot('close-dirskipped')
    const decoy = join(root, 'decoy-identity')
    mkdirSync(decoy, { recursive: true })
    const recordPath = writeRecordFile(root, 'polo-acceptance-browser-c.json', baseRecord({ pid: 106 }))
    const receipt = await closeAcceptanceBrowser(
      closeTarget({ pid: 106, port: 1, userDataDir: decoy, recordPath }),
      { isAlive: () => false },
    )
    expect(receipt.via).toBe('already-exited')
    expect(receipt.dir_skipped).toBe(true)
    expect(existsSync(decoy)).toBe(true)
    expect(existsSync(recordPath)).toBe(false)
  })

  it('portOwnedByPid：lsof 未知/多监听者/不匹配 → false（注入）', () => {
    expect(portOwnedByPid(9222, 7, { portListenerPidsImpl: () => null })).toBe(false)
    expect(portOwnedByPid(9222, 7, { portListenerPidsImpl: () => [7, 8] })).toBe(false)
    expect(portOwnedByPid(9222, 7, { portListenerPidsImpl: () => [8] })).toBe(false)
    expect(portOwnedByPid(9222, 7, { portListenerPidsImpl: () => [7] })).toBe(true)
    expect(portOwnedByPid(0, 7, { portListenerPidsImpl: () => [7] })).toBe(false)
  })

  it('x1：不传 binary/bundleId → 无核对材料，不发任何信号，按身份核对不过处理', async () => {
    const root = tempRoot('close-nobinary')
    const userDataDir = makeIdentityDir()
    const recordPath = writeRecordFile(root, 'polo-acceptance-browser-nobin.json', baseRecord({ pid: 107 }))
    let signaled = false
    const receipt = await closeAcceptanceBrowser(
      { pid: 107, port: 1, userDataDir, recordPath } as Parameters<typeof closeAcceptanceBrowser>[0],
      {
        portListenerPidsImpl: () => [107],
        isAlive: () => true,
        signal: () => { signaled = true },
        requestCloseImpl: async () => {
          throw new Error('不该发 Browser.close')
        },
        closeWaitMs: 100,
        termWaitMs: 100,
        killWaitMs: 100,
      },
    )
    expect(signaled).toBe(false)
    expect(receipt.exited).toBe(false)
    expect(receipt.via).toBe('pid-reused') // 身份核对不过：只删记录
    expect(existsSync(recordPath)).toBe(false)
    expect(existsSync(userDataDir)).toBe(true)
  })

  it('x4：binary 不是入口布局 / bundle_id 不对 → 照抄命令行也判 pid-reused', async () => {
    const userDataDir = makeIdentityDir()
    // binary 与命令行完全一致，但不是入口布局 → 拒。
    const v1 = recordIdentityMatchesProcess(
      { pid: 108, binary: '/bin/echo', user_data_dir: userDataDir, bundle_id: CF_TESTING_BUNDLE_ID },
      { commandLineImpl: (pid) => (pid === 108 ? fakeCommandLine('/bin/echo', userDataDir) : '') },
    )
    expect(v1.ok).toBe(false)
    if (!v1.ok) expect(v1.kind).toBe('mismatch')
    // 布局对但 bundle_id 冒充 → 拒。
    const v2 = recordIdentityMatchesProcess(
      { pid: 108, binary: CFT_LAYOUT_BINARY, user_data_dir: userDataDir, bundle_id: 'com.google.Chrome' },
      { commandLineImpl: (pid) => (pid === 108 ? fakeCommandLine(CFT_LAYOUT_BINARY, userDataDir) : '') },
    )
    expect(v2.ok).toBe(false)
    if (!v2.ok) expect(v2.kind).toBe('mismatch')
    // 正式版 Chrome 的二进制（…/Contents/MacOS/Google Chrome，结尾没有 for Testing）→ 仍拒。
    const v3 = recordIdentityMatchesProcess(
      { pid: 108, binary: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', user_data_dir: userDataDir, bundle_id: CF_TESTING_BUNDLE_ID },
      { commandLineImpl: (pid) => (pid === 108 ? fakeCommandLine('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', userDataDir) : '') },
    )
    expect(v3.ok).toBe(false)
    if (!v3.ok) expect(v3.kind).toBe('mismatch')
  })

  it('POLO_ACCEPTANCE_CHROME 指向改名 App 目录（Link.app）→ 启动后关闭走 browser-close，不判 pid-reused（x4 放宽）', async () => {
    const root = tempRoot('close-renamed-app')
    // 改名 .app（Link.app）但 bundle id 与二进制布局合法（PlistBuddy 真读）：纯函数先钉住放行。
    const renamed = makeFakeApp(join(root, 'renamed'), { appName: 'Link.app' })
    expect(renamed.binary.endsWith('/Link.app/Contents/MacOS/Google Chrome for Testing')).toBe(true)
    const identityDir = makeIdentityDir()
    const verdict = recordIdentityMatchesProcess(
      { pid: 111, binary: renamed.binary, user_data_dir: identityDir, bundle_id: CF_TESTING_BUNDLE_ID },
      { commandLineImpl: (pid) => (pid === 111 ? fakeCommandLine(renamed.binary, identityDir) : '') },
    )
    expect(verdict.ok).toBe(true)

    // 真走 POLO_ACCEPTANCE_CHROME 环境变量解析（inspectAppBundle 对改名 App 的四道校验），
    // 解析结果交给入口启动——不注伪造的 resolveBrowser。
    const resolved = await resolveAcceptanceBrowser({
      cacheRoot: join(root, 'cache'),
      env: { POLO_ACCEPTANCE_CHROME: renamed.binary },
    })
    expect(resolved.source).toBe('env')
    expect(resolved.binary).toBe(renamed.binary)

    // 启动：校验通过、正常起、写归属记录。
    const endpoint = makeFakeEndpoint()
    const child = makeFakeChild(424251)
    const started = await startAcceptanceBrowser({
      resolveBrowser: async () => resolved,
      spawnImpl: () => {
        setTimeout(() => child.emitStderr(`DevTools listening on ws://127.0.0.1:${endpoint.port}/devtools/browser/abc`), 15)
        return child
      },
      recordsDir: root,
      startTimeoutMs: 5000,
      portListenerPidsImpl: () => [child.pid ?? -1],
    })
    // 修复前这里会因 binary 不以 …/Google Chrome for Testing.app/… 结尾被判 pid-reused。
    expect(started.record.binary).toBe(renamed.binary)
    expect(started.record.bundle_id).toBe(CF_TESTING_BUNDLE_ID)

    // 按记录关闭：走正常关闭（Browser.close 生效），进程收掉、记录与身份目录删净。
    let exited = false
    endpoint.onCloseRequest(() => {
      exited = true
    })
    const signals: string[] = []
    const receipt = await closeAcceptanceBrowser(
      { pid: started.pid, port: started.port, userDataDir: started.userDataDir, recordPath: started.recordPath, binary: started.record.binary, bundleId: started.record.bundle_id },
      {
        commandLineImpl: (pid) => (pid === started.pid ? fakeCommandLine(renamed.binary, started.userDataDir) : ''),
        portListenerPidsImpl: (port) => (port === started.port ? [started.pid] : []),
        isAlive: () => !exited,
        signal: (_pid, sig) => signals.push(sig),
        closeWaitMs: 2000,
        termWaitMs: 200,
        killWaitMs: 200,
      },
    )
    expect(receipt.via).toBe('browser-close')
    expect(receipt.exited).toBe(true)
    expect(signals).toEqual([])
    expect(endpoint.closeRequests()).toBe(1)
    expect(existsSync(started.recordPath)).toBe(false)
    expect(existsSync(started.userDataDir)).toBe(false)
  })

  it('y3：取不到命令行（ps 一时失败）→ via=unverifiable：保留记录不发信号', async () => {
    const root = tempRoot('close-unverifiable')
    const userDataDir = makeIdentityDir()
    const recordPath = writeRecordFile(root, 'polo-acceptance-browser-unk.json', baseRecord({ pid: 109 }))
    let signaled = false
    const receipt = await closeAcceptanceBrowser(
      closeTarget({ pid: 109, port: 1, userDataDir, recordPath }),
      {
        commandLineImpl: () => null, // ps 一时失败
        portListenerPidsImpl: () => [109],
        isAlive: () => true,
        signal: () => { signaled = true },
        closeWaitMs: 100,
        termWaitMs: 100,
        killWaitMs: 100,
      },
    )
    expect(signaled).toBe(false)
    expect(receipt.via).toBe('unverifiable')
    expect(receipt.exited).toBe(false)
    expect(existsSync(recordPath)).toBe(true) // 记录保留
    expect(existsSync(userDataDir)).toBe(true) // 目录不动
  })

  it('y2：Browser.close 被第三道拦下而进程在宽限内自己退出 → 如实记 already-exited', async () => {
    const endpoint = makeFakeEndpoint()
    let polls = 0
    const receipt = await closeAcceptanceBrowser(
      closeTarget({ pid: 110, port: endpoint.port }),
      {
        commandLineImpl: (pid) => (pid === 110 ? fakeCommandLine(CFT_LAYOUT_BINARY, '') : ''),
        portListenerPidsImpl: () => [5555], // 端口是别人的 → 不发 Browser.close
        isAlive: () => {
          polls += 1
          return polls <= 2 // 宽限期内自己退出
        },
        signal: () => {
          throw new Error('宽限内已退出，不该升级')
        },
        closeWaitMs: 1000,
        termWaitMs: 200,
        killWaitMs: 200,
      },
    )
    expect(endpoint.closeRequests()).toBe(0)
    expect(receipt.via).toBe('already-exited')
    expect(receipt.exited).toBe(true)
  })
})

// ------------------------------------------------------------------ sweep

describe('sweepAcceptanceBrowsers（巡检：invalid / cleaned-dead / pid-reused / closed-stale / kept）', () => {
  it('合法记录各情形照旧；伪造 pid 指向无辜进程 → 只删记录不动手（Blocker）', async () => {
    const root = tempRoot('sweep-guard')
    const recordsDir = join(root, 'records')
    mkdirSync(recordsDir, { recursive: true })

    // 无辜进程：我们自己起的 sleep（审查要求的「不动它」证据）。
    const sleepProc = nodeSpawn('sleep', ['30'])
    try {
      // 伪造记录：pid 指向 sleep、binary 是 /bin/sleep、user_data_dir 指向诱饵目录。
      const decoy = join(root, 'decoy-target')
      mkdirSync(decoy, { recursive: true })
      const tamperedPath = writeRecordFile(recordsDir, 'polo-acceptance-browser-tampered.json', baseRecord({
        pid: sleepProc.pid ?? 1,
        port: 1,
        binary: '/bin/sleep',
        user_data_dir: decoy,
      }))
      // 伪造一个真端口监听也无法误导：sweep 的身份核对先于端口核对。

      const result = await sweepAcceptanceBrowsers({ recordsDir }) // 真实 commandLineOf（ps）
      expect(result.pidReused).toBe(1)
      const entry = result.entries.find((e) => e.action === 'pid-reused')
      expect(entry?.detail).toContain('身份核对不过')
      expect(existsSync(tamperedPath)).toBe(false) // 记录删了
      expect(existsSync(decoy)).toBe(true) // 诱饵目录不动
      let sleepAlive = true
      try { process.kill(sleepProc.pid ?? 1, 0) } catch { sleepAlive = false }
      expect(sleepAlive).toBe(true) // 无辜进程毫发无损
    } finally {
      try { sleepProc.kill('SIGKILL') } catch { /* 已退 */ }
    }
  })

  it('pid 非正整数的记录 → invalid 只报不动（Blocker 第一道）', async () => {
    const root = tempRoot('sweep-invalid')
    const recordsDir = join(root, 'records')
    mkdirSync(recordsDir, { recursive: true })
    const bad = writeRecordFile(recordsDir, 'polo-acceptance-browser-neg.json', baseRecord({ pid: -9 }))
    const result = await sweepAcceptanceBrowsers({ recordsDir })
    expect(result.invalid).toBe(1)
    expect(existsSync(bad)).toBe(true)
    expect(result.entries[0]?.detail).toContain('pid 不是正整数')
  })

  it('死进程 + 诱饵身份目录（前缀不符）→ 记录删、目录保留并写 dir-skipped（Blocker 第四道）', async () => {
    const root = tempRoot('sweep-dirskipped')
    const recordsDir = join(root, 'records')
    mkdirSync(recordsDir, { recursive: true })
    const decoy = join(root, 'someone-elses-dir')
    mkdirSync(decoy, { recursive: true })
    const path = writeRecordFile(recordsDir, 'polo-acceptance-browser-dead-decoy.json', baseRecord({ pid: 211, user_data_dir: decoy }))
    const result = await sweepAcceptanceBrowsers({ recordsDir, isAlive: () => false })
    expect(result.cleaned).toBe(1)
    expect(result.entries[0]?.detail).toContain('dir-skipped')
    expect(existsSync(decoy)).toBe(true)
    expect(existsSync(path)).toBe(false)
  })

  it('合法记录：dead 清现场；陈旧无连接关掉；有连接或未到期不动；坏记录只报', async () => {
    const root = tempRoot('sweep')
    const recordsDir = join(root, 'records')
    mkdirSync(recordsDir, { recursive: true })

    const deadDir = makeIdentityDir()
    writeRecordFile(recordsDir, 'polo-acceptance-browser-dead.json', baseRecord({ pid: 111, user_data_dir: deadDir }))

    const staleDir = makeIdentityDir()
    const staleRecordPath = writeRecordFile(recordsDir, 'polo-acceptance-browser-stale.json', baseRecord({
      pid: 112,
      port: 7777,
      user_data_dir: staleDir,
      started_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    }))

    writeRecordFile(recordsDir, 'polo-acceptance-browser-busy.json', baseRecord({
      pid: 113,
      port: 7778,
      started_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    }))
    writeRecordFile(recordsDir, 'polo-acceptance-browser-fresh.json', baseRecord({ pid: 114, port: 7779 }))
    writeFileSync(join(recordsDir, 'unrelated.json'), '{}')
    writeFileSync(join(recordsDir, 'polo-acceptance-browser-broken.json'), '{ 不是 JSON')

    const dirsByPid: Record<number, string> = {
      112: staleDir,
      113: join(tmpdir(), 'poo547-no-such-dir'),
      114: join(tmpdir(), 'poo547-no-such-dir'),
    }
    const closeCalls: Array<{ pid: number; port: number; recordPath?: string }> = []
    const result = await sweepAcceptanceBrowsers({
      recordsDir,
      isAlive: (pid) => pid !== 111,
      commandLineImpl: (pid) => (dirsByPid[pid] === undefined ? '' : `${CFT_LAYOUT_BINARY} --headless=new --user-data-dir=${dirsByPid[pid] ?? ''}`),
      hasActiveConnections: (port) => port === 7778,
      closeImpl: async (target) => {
        closeCalls.push({ pid: target.pid, port: target.port, recordPath: target.recordPath })
        rmSync(target.userDataDir ?? '', { recursive: true, force: true })
        if (target.recordPath) rmSync(target.recordPath, { force: true })
        const receipt: CloseReceipt = { via: 'browser-close', elapsed_ms: 5, pid: target.pid, port: target.port, exited: true }
        return receipt
      },
    })

    expect(result.cleaned).toBe(1)
    expect(result.closed).toBe(1)
    expect(result.kept).toBe(2)
    expect(result.invalid).toBe(1)
    const actions = Object.fromEntries(result.entries.map((entry) => [entry.action, entry]))
    expect(actions['closed-stale']?.receipt?.via).toBe('browser-close')
    expect(closeCalls).toEqual([{ pid: 112, port: 7777, recordPath: staleRecordPath }])
    expect(existsSync(deadDir)).toBe(false)
    expect(existsSync(staleRecordPath)).toBe(false)
    expect(existsSync(join(recordsDir, 'polo-acceptance-browser-busy.json'))).toBe(true)
    expect(existsSync(join(recordsDir, 'polo-acceptance-browser-fresh.json'))).toBe(true)
    expect(existsSync(join(recordsDir, 'polo-acceptance-browser-broken.json'))).toBe(true)
    const busyEntry = result.entries.find((entry) => entry.pid === 113)
    expect(busyEntry?.action).toBe('kept')
    expect(busyEntry?.detail).toContain('有已建立连接')
  })

  it('x2：「启动中」记录（port 0、身份核对通过）超过 24h → 走关闭流程收掉', async () => {
    const root = tempRoot('sweep-starting')
    const recordsDir = join(root, 'records')
    mkdirSync(recordsDir, { recursive: true })
    const startingDir = makeIdentityDir()
    writeRecordFile(recordsDir, 'polo-acceptance-browser-starting.json', baseRecord({
      pid: 121,
      port: 0,
      ws_url: '',
      user_data_dir: startingDir,
      started_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    }))
    const closeCalls: Array<{ pid: number; port: number }> = []
    const result = await sweepAcceptanceBrowsers({
      recordsDir,
      isAlive: () => true,
      commandLineImpl: (pid) => (pid === 121 ? `${CFT_LAYOUT_BINARY} --user-data-dir=${startingDir}` : ''),
      closeImpl: async (target) => {
        closeCalls.push({ pid: target.pid, port: target.port })
        rmSync(target.userDataDir ?? '', { recursive: true, force: true })
        if (target.recordPath) rmSync(target.recordPath, { force: true })
        return { via: 'sigterm', elapsed_ms: 5, pid: target.pid, port: target.port, exited: true }
      },
    })
    expect(result.closed).toBe(1)
    expect(closeCalls).toEqual([{ pid: 121, port: 0 }])
    const entry = result.entries.find((e) => e.action === 'closed-stale')
    expect(entry?.detail).toContain('启动中记录')
    expect(existsSync(startingDir)).toBe(false)
  })

  it('y3：sweep 取不到命令行 → kept，保留记录不动（不删不发信号）', async () => {
    const root = tempRoot('sweep-unverifiable')
    const recordsDir = join(root, 'records')
    mkdirSync(recordsDir, { recursive: true })
    const path = writeRecordFile(recordsDir, 'polo-acceptance-browser-unk.json', baseRecord({
      pid: 122,
      started_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    }))
    const result = await sweepAcceptanceBrowsers({
      recordsDir,
      isAlive: () => true,
      commandLineImpl: () => '', // ps 一时失败
    })
    expect(result.pidReused).toBe(0)
    expect(result.kept).toBe(1)
    const entry = result.entries.find((e) => e.action === 'kept')
    expect(entry?.detail).toContain('身份无法核对')
    expect(existsSync(path)).toBe(true)
  })

  it('y6：关闭未成功（exited=false）→ 不计 closed、动作记 kept 且详情写明记录保留', async () => {
    const root = tempRoot('sweep-unclosed')
    const recordsDir = join(root, 'records')
    mkdirSync(recordsDir, { recursive: true })
    const dir = makeIdentityDir()
    writeRecordFile(recordsDir, 'polo-acceptance-browser-stubborn.json', baseRecord({
      pid: 123,
      port: 7790,
      user_data_dir: dir,
      started_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    }))
    const result = await sweepAcceptanceBrowsers({
      recordsDir,
      isAlive: () => true,
      commandLineImpl: (pid) => (pid === 123 ? `${CFT_LAYOUT_BINARY} --user-data-dir=${dir}` : ''),
      hasActiveConnections: () => false,
      closeImpl: async (target) => ({ via: 'sigkill', elapsed_ms: 5, pid: target.pid, port: target.port, exited: false, record_kept: true }),
    })
    expect(result.closed).toBe(0)
    expect(result.kept).toBe(1)
    const entry = result.entries.find((e) => e.action === 'kept')
    expect(entry?.detail).toContain('关闭未成功')
    expect(entry?.detail).toContain('记录保留')
    expect(entry?.receipt?.exited).toBe(false)
  })
})

// ------------------------------------------------------------------ 启动方孤儿回收（closed-orphaned）

describe('sweepAcceptanceBrowsers 启动方孤儿回收（会话被掐断 → 下一次巡检立刻收，POO-547）', () => {
  const BROWSER_PID = 300
  const OWNER_PID = 5000

  /** 夹具：一条 10 分钟前启动（未满 24h）、身份核对可过的记录；启动方存活可注入（不依赖真实 pid）。 */
  async function runOrphanSweep(recordOverrides: Partial<OwnershipRecord>, depsOverrides: Partial<SweepDeps> = {}) {
    const root = tempRoot('orphan-sweep')
    const recordsDir = join(root, 'records')
    mkdirSync(recordsDir, { recursive: true })
    const identityDir = makeIdentityDir()
    const recordPath = writeRecordFile(recordsDir, 'polo-acceptance-browser-orphan.json', baseRecord({
      pid: BROWSER_PID,
      port: 7788,
      owner_pid: OWNER_PID,
      user_data_dir: identityDir,
      started_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      ...recordOverrides,
    }))
    const closeCalls: Array<{ pid: number; port: number; recordPath?: string }> = []
    const result = await sweepAcceptanceBrowsers({
      recordsDir,
      // 默认：浏览器活着、命令行与记录一致（带夹具真实身份目录）、启动方活着、无已建立连接；各项按用例覆盖。
      isAlive: (pid) => (pid === BROWSER_PID ? true : pid === OWNER_PID),
      commandLineImpl: (pid) => (pid === BROWSER_PID ? `${CFT_LAYOUT_BINARY} --headless=new --user-data-dir=${identityDir}` : ''),
      hasActiveConnections: () => false,
      closeImpl: async (target) => {
        closeCalls.push({ pid: target.pid, port: target.port, recordPath: target.recordPath })
        rmSync(target.userDataDir ?? '', { recursive: true, force: true })
        if (target.recordPath) rmSync(target.recordPath, { force: true })
        return { via: 'browser-close', elapsed_ms: 5, pid: target.pid, port: target.port, exited: true }
      },
      ...depsOverrides,
    })
    return { result, closeCalls, identityDir, recordPath }
  }

  it('启动方在、无连接、未满 24 小时 → 不动（宽限期内）', async () => {
    const { result, closeCalls, identityDir, recordPath } = await runOrphanSweep({})
    expect(result.closedOrphaned).toBe(0)
    expect(result.closed).toBe(0)
    expect(result.kept).toBe(1)
    expect(closeCalls).toEqual([])
    expect(existsSync(recordPath)).toBe(true)
    expect(existsSync(identityDir)).toBe(true)
    expect(typeof result.entries[0]?.startedAt).toBe('string') // kept 条目带 startedAt 供预检日志列 pid 与启动时间
  })

  it('启动方已不在、无连接 → 立刻收：closed-orphaned（不看启动时间），现场清净', async () => {
    const { result, closeCalls, identityDir, recordPath } = await runOrphanSweep({}, {
      isAlive: (pid) => pid === BROWSER_PID, // 启动方 5000 已不在
    })
    expect(result.closedOrphaned).toBe(1)
    expect(result.closed).toBe(0) // 互斥口径：closed 只计陈旧关闭，孤儿只计 closedOrphaned（预检按两者求和）
    expect(result.kept).toBe(0)
    const entry = result.entries.find((e) => e.action === 'closed-orphaned')
    expect(entry?.detail).toContain('启动方已退出')
    expect(closeCalls).toEqual([{ pid: BROWSER_PID, port: 7788, recordPath }])
    expect(existsSync(recordPath)).toBe(false)
    expect(existsSync(identityDir)).toBe(false)
  })

  it('启动方已不在、但调试端口有已建立连接 → 不动（有人在用）', async () => {
    const { result, closeCalls, identityDir, recordPath } = await runOrphanSweep({}, {
      isAlive: (pid) => pid === BROWSER_PID,
      hasActiveConnections: () => true,
    })
    expect(result.closedOrphaned).toBe(0)
    expect(result.kept).toBe(1)
    expect(closeCalls).toEqual([])
    expect(existsSync(recordPath)).toBe(true)
    expect(existsSync(identityDir)).toBe(true)
    expect(result.entries[0]?.detail).toContain('有人在用')
  })

  it('没有 owner_pid（命令行启动）且未满 24 小时 → 不动（按 24 小时宽限口径）', async () => {
    const { result, closeCalls, identityDir, recordPath } = await runOrphanSweep({ owner_pid: null }, {
      isAlive: (pid) => pid === BROWSER_PID, // 除浏览器 pid 外一律算不在：没 owner_pid 也不触发孤儿回收
    })
    expect(result.closedOrphaned).toBe(0)
    expect(result.kept).toBe(1)
    expect(closeCalls).toEqual([])
    expect(existsSync(recordPath)).toBe(true)
    expect(existsSync(identityDir)).toBe(true)
  })

  it('port 0（启动中记录）且启动方已不在 → 立刻收 closed-orphaned', async () => {
    const { result, closeCalls, identityDir, recordPath } = await runOrphanSweep({ port: 0, ws_url: '' }, {
      isAlive: (pid) => pid === BROWSER_PID,
    })
    expect(result.closedOrphaned).toBe(1)
    const entry = result.entries.find((e) => e.action === 'closed-orphaned')
    expect(entry?.detail).toContain('启动方已退出')
    expect(entry?.detail).toContain('启动中记录')
    expect(closeCalls).toEqual([{ pid: BROWSER_PID, port: 0, recordPath }])
    expect(existsSync(recordPath)).toBe(false)
    expect(existsSync(identityDir)).toBe(false)
  })
})

// ------------------------------------------------------------------ list-unmanaged

describe('parseUnmanagedChromeProcesses / listUnmanagedChrome（只报不动的清单解析）', () => {
  const PS_OUTPUT = [
    '  201 Fri Dec 26 09:00:00 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222',
    '  202 Fri Dec 26 09:01:00 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=0 --user-data-dir=/tmp/one-off-profile',
    '  203 Fri Dec 26 09:02:00 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper (Renderer) --type=renderer',
    '  204 Fri Dec 26 09:03:00 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '  205 Fri Dec 26 09:04:00 2026 /Users/wow/.cache/puppeteer/chrome/mac_arm-153.0.8010.36/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --headless=new --remote-debugging-port=0 --user-data-dir=/tmp/cft',
    '  206 Fri Dec 26 09:05:00 2026 /Applications/Safari.app/Contents/MacOS/Safari',
    '  207 Fri Dec 26 09:06:00 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9333 --user-data-dir=/Users/wow/pool417-profile',
  ].join('\n')

  it('只列正式版 Chrome 主进程且带调试端口；排除 Helper / for Testing / 无端口 / 他家进程', () => {
    const listed = parseUnmanagedChromeProcesses(PS_OUTPUT)
    expect(listed.map((p) => p.pid)).toEqual([201, 202, 207])
    expect(listed[0]?.port).toBe(9222)
    expect(listed[0]?.profileDir).toBeNull()
    expect(listed[0]?.startedAt).toBe('Fri Dec 26 09:00:00 2026')
    expect(listed[1]?.profileDir).toBe('/tmp/one-off-profile')
    expect(listed[2]?.port).toBe(9333)
  })

  it('用户自己日常开着的 Chrome（不带调试端口）不列', () => {
    const dailyChrome = [
      '  301 Sat Dec 26 08:00:00 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '  302 Sat Dec 26 08:00:01 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/wow/Library/Application Support/Google/Chrome --restore-last-session=true',
    ].join('\n')
    expect(parseUnmanagedChromeProcesses(dailyChrome)).toEqual([])
  })

  it('parseStockChromeWithDebugPort 的边界：for Testing 与 Helper 明确排除', () => {
    expect(parseStockChromeWithDebugPort('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=1')).toEqual({ profileDir: null, port: 1 })
    expect(parseStockChromeWithDebugPort('/x/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --remote-debugging-port=1')).toBeNull()
    expect(parseStockChromeWithDebugPort('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper --remote-debugging-port=1')).toBeNull()
    expect(parseStockChromeWithDebugPort('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')).toBeNull()
    expect(parseStockChromeWithDebugPort('/bin/zsh --remote-debugging-port=1')).toBeNull()
  })

  it('listUnmanagedChrome 可注入 ps 输出（不真跑 ps）', () => {
    expect(listUnmanagedChrome(() => PS_OUTPUT)).toHaveLength(3)
    expect(listUnmanagedChrome(() => '')).toEqual([])
  })

  it('runPsCommandList 统一 LC_ALL=C：真实 ps 输出每一行都能按 C 格式解析（m5）', () => {
    const out = runPsCommandList()
    expect(out.length).toBeGreaterThan(0)
    const lines = out.split('\n').filter((line) => line.trim().length > 0)
    expect(lines.length).toBeGreaterThan(5)
    for (const line of lines) {
      const parsed = parseChromeProcessLine(line)
      if (parsed === null) {
        throw new Error(`ps 行不符合 LC_ALL=C 固定格式：${line.slice(0, 80)}`)
      }
    }
  })
})

// ------------------------------------------------------------------ 失联的入口浏览器（stranded）

describe('parseEntryChromeForTestingProcess / parseStrandedChromeProcesses / listUnmanagedAndStrandedChrome（第二类只报不动）', () => {
  const STRANDED_PS = [
    // 失联：标准缓存布局，身份目录前缀符合。
    '  401 Fri Dec 26 10:00:00 2026 /Users/wow/Library/Caches/polo-acceptance/chrome-for-testing/159.0.8154.112/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --headless=new --no-first-run --user-data-dir=/tmp/polo-acceptance-browser-aaa --remote-debugging-port=0 about:blank',
    // 失联：改名 App 目录（Link.app，POLO_ACCEPTANCE_CHROME 场景）也算。
    '  402 Fri Dec 26 10:01:00 2026 /tmp/x/Link.app/Contents/MacOS/Google Chrome for Testing --headless=new --user-data-dir=/tmp/polo-acceptance-browser-bbb --remote-debugging-port=9223 about:blank',
    // 有归属记录引用的入口浏览器：不列（归 sweep/stop 管）。
    '  403 Fri Dec 26 10:02:00 2026 /Users/wow/Library/Caches/polo-acceptance/chrome-for-testing/159.0.8154.112/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --headless=new --user-data-dir=/tmp/polo-acceptance-browser-ccc --remote-debugging-port=0 about:blank',
    // 身份目录前缀不符的 for Testing（puppeteer 等别的工具的）：不列。
    '  404 Fri Dec 26 10:03:00 2026 /Users/wow/.cache/puppeteer/chrome/mac_arm-153.0.8010.36/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --headless=new --remote-debugging-port=0 --user-data-dir=/tmp/cft',
    // Helper：不列。
    '  405 Fri Dec 26 10:04:00 2026 /Users/wow/Library/Caches/polo-acceptance/chrome-for-testing/159.0.8154.112/Google Chrome for Testing Helper (Renderer).app/Contents/MacOS/Google Chrome for Testing Helper (Renderer) --type=renderer --user-data-dir=/tmp/polo-acceptance-browser-ddd',
    // 非入口的正式版 Chrome 带调试端口：不属 stranded（第一类管）。
    '  207 Fri Dec 26 09:06:00 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9333 --user-data-dir=/tmp/polo-acceptance-browser-eee',
  ].join('\n')

  it('失联进程被列出（含改名 App 布局），带 pid/身份目录/调试端口/启动时间', () => {
    const listed = parseStrandedChromeProcesses(STRANDED_PS, new Set([403]))
    expect(listed.map((p) => p.pid)).toEqual([401, 402])
    expect(listed[0]?.userDataDir).toBe('/tmp/polo-acceptance-browser-aaa')
    expect(listed[0]?.port).toBe(0) // 随机端口：命令行里就是 0
    expect(listed[0]?.startedAt).toBe('Fri Dec 26 10:00:00 2026')
    expect(listed[1]?.userDataDir).toBe('/tmp/polo-acceptance-browser-bbb')
    expect(listed[1]?.port).toBe(9223)
  })

  it('有归属记录引用的 pid 不列；前缀不符的 for Testing、Helper、正式版 Chrome 不列', () => {
    const listed = parseStrandedChromeProcesses(STRANDED_PS, new Set([401, 403]))
    expect(listed.map((p) => p.pid)).toEqual([402])
  })

  it('parseEntryChromeForTestingProcess 边界：无 --user-data-dir → null', () => {
    expect(parseEntryChromeForTestingProcess('/x/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --headless=new')).toBeNull()
  })

  it('listUnmanagedAndStrandedChrome：两类齐全，被记录引用的 pid 只在 stranded 里隐藏（注入 ps + 真记录目录）', () => {
    const recordsDir = tempRoot('stranded-records')
    // 403 有归属记录：stranded 不报它；记录目录里没有别的 pid。
    writeRecordFile(recordsDir, 'polo-acceptance-browser-live.json', baseRecord({ pid: 403, port: 0, ws_url: '' }))
    const report = listUnmanagedAndStrandedChrome(() => STRANDED_PS, recordsDir)
    expect(report.stranded.map((p) => p.pid)).toEqual([401, 402])
    // 第一类照旧：正式版 Chrome 带调试端口（207），与 stranded 互不混入。
    expect(report.unmanaged.map((p) => p.pid)).toEqual([207])
    expect(report.unmanaged.map((p) => p.profileDir)).toEqual(['/tmp/polo-acceptance-browser-eee'])
  })

  it('collectReferencedPids：合法记录收 pid，非法记录跳过，目录不存在给空集', () => {
    const recordsDir = tempRoot('stranded-pids')
    writeRecordFile(recordsDir, 'polo-acceptance-browser-ok.json', baseRecord({ pid: 501 }))
    writeFileSync(join(recordsDir, 'polo-acceptance-browser-bad.json'), '{ 不是 JSON')
    writeFileSync(join(recordsDir, 'polo-acceptance-browser-negpid.json'), `${JSON.stringify(baseRecord({ pid: -7 }), null, 2)}\n`)
    expect(collectReferencedPids(recordsDir)).toEqual(new Set([501]))
    expect(collectReferencedPids(join(recordsDir, 'no-such-dir'))).toEqual(new Set())
  })

  // 「只报不动」由结构保证：list-unmanaged 全链路（parseStrandedChromeProcesses →
  // listUnmanagedAndStrandedChrome → CLI main）是纯读（ps 文本 + 记录目录），不持有任何
  // 信号/删除路径；真实机验证见预检第 8 项与验收报告的 list-unmanaged 实跑输出。
})

// ------------------------------------------------------------------ 端口连接探测

describe('portHasEstablishedConnections（真实本机回环连接）', () => {
  it('有 ESTABLISHED 连接 → true；没有 → false', async () => {
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open() {},
        data() {},
        close() {},
        error() {},
      },
    })
    const client = await Bun.connect({
      hostname: '127.0.0.1',
      port: server.port,
      socket: { data() {} },
    })
    try {
      let saw = false
      for (let i = 0; i < 20 && !saw; i++) {
        saw = portHasEstablishedConnections(server.port)
        if (!saw) await sleep(100)
      }
      expect(saw).toBe(true)
    } finally {
      client.end()
      server.stop(true)
    }
    await sleep(300) // 让连接状态翻过去（TIME_WAIT 不是 ESTABLISHED）
    expect(portHasEstablishedConnections(server.port)).toBe(false)
  })
})

// ------------------------------------------------------------------ 杂项纯函数与 CLI

describe('compareVersions / 归属记录文件与形状 / stop 路径校验', () => {
  it('版本比较按段数值比', () => {
    expect(compareVersions('122.0.5.1', '100.0.1.2')).toBeGreaterThan(0)
    expect(compareVersions('122.0', '122.0.0')).toBe(0)
    expect(compareVersions('9.0.0.0', '10.0.0.0')).toBeLessThan(0)
  })

  it('归属记录文件名口径：polo-acceptance-browser-*.json，别的都不算', () => {
    expect(isOwnershipRecordFileName('polo-acceptance-browser-abc.json')).toBe(true)
    expect(isOwnershipRecordFileName('polo-acceptance-browser-abc')).toBe(false)
    expect(isOwnershipRecordFileName('browser-login-real-chrome-x')).toBe(false)
    expect(isOwnershipRecordFileName('polo-acceptance-browser-x.jsonl')).toBe(false)
  })

  it('归属记录形状校验：pid 非正整数等直接拒（Blocker），ws_url 允许空串（启动中）', () => {
    const root = tempRoot('record-shape')
    const ok = writeRecordFile(root, 'polo-acceptance-browser-ok.json', baseRecord())
    expect(parseOwnershipRecordFile(ok).pid).toBe(1)
    const starting = writeRecordFile(root, 'polo-acceptance-browser-starting.json', baseRecord({ ws_url: '', port: 0 }))
    expect(parseOwnershipRecordFile(starting).ws_url).toBe('')
    // 旧记录（owner_pid 字段出现前）：缺字段按 null 解析（命令行启动口径），不判非法。
    const legacy = JSON.parse(JSON.stringify(baseRecord())) as Record<string, unknown>
    delete legacy.owner_pid
    const legacyPath = writeRecordFile(root, 'polo-acceptance-browser-legacy.json', legacy as Partial<OwnershipRecord>)
    expect(parseOwnershipRecordFile(legacyPath).owner_pid).toBeNull()

    const cases: Array<[string, Partial<OwnershipRecord>, string]> = [
      ['neg-pid', baseRecord({ pid: -3 }), 'pid 不是正整数'],
      ['zero-pid', baseRecord({ pid: 0 }), 'pid 不是正整数'],
      ['frac-pid', baseRecord({ pid: 1.5 }), 'pid 不是正整数'],
      ['bad-port', baseRecord({ port: 70000 }), 'port'],
      ['empty-dir', baseRecord({ user_data_dir: '' }), 'user_data_dir'],
      ['bad-time', baseRecord({ started_at: 'not-a-time' }), 'started_at'],
      ['bad-owner-pid', baseRecord({ owner_pid: 0 }), 'owner_pid'],
      ['neg-owner-pid', baseRecord({ owner_pid: -2 }), 'owner_pid'],
    ]
    for (const [name, record, why] of cases) {
      const path = writeRecordFile(root, `polo-acceptance-browser-${name}.json`, record)
      try {
        parseOwnershipRecordFile(path)
        throw new Error(`${name} 应当被拒`)
      } catch (error) {
        expect((error as Error).message).toContain(why)
      }
    }
    expect(() => parseOwnershipRecordFile(join(root, 'polo-acceptance-browser-nope.json'))).toThrow('不可读')
  })

  it('stop 的记录路径必须是 tmpdir 直下的本入口记录文件（Blocker 补充）', () => {
    const root = tempRoot('stop-path')
    const good = writeRecordFile(tmpdir(), `polo-acceptance-browser-stop-ok-${Date.now()}.json`, baseRecord())
    // 嵌套在 tmpdir 之下的同名记录：路径不符合「tmpdir 直下」→ 不合法。
    const nestedDir = join(root, 'nested')
    mkdirSync(nestedDir, { recursive: true })
    const nested = writeRecordFile(nestedDir, 'polo-acceptance-browser-x.json', baseRecord())
    // y1：经软链路径 stop——返回值是 realpath，后续读写删除都落在真实记录上。
    const link = join(root, 'link-to-record')
    symlinkSync(good, link)
    try {
      expect(assertStopRecordPath(good)).toBe(realpathSync(good))
      expect(assertStopRecordPath(link)).toBe(realpathSync(good))
      expect(() => assertStopRecordPath(nested)).toThrow('不合法')
      const wrongName = writeRecordFile(root, 'not-our-name.json', baseRecord())
      expect(() => assertStopRecordPath(wrongName)).toThrow('不合法')
      expect(() => assertStopRecordPath(join(tmpdir(), 'polo-acceptance-browser-missing.json'))).toThrow('不存在')
    } finally {
      rmSync(good, { force: true })
      rmSync(link, { force: true })
    }
  })

  it('parseCliArgs（start/stop/resolve 参数）', () => {
    expect(parseCliArgs(['start'])).toEqual({ command: 'start', headed: false, refresh: false, port: 0 })
    expect(parseCliArgs(['start', '--headed', '--port', '9222'])).toEqual({ command: 'start', headed: true, refresh: false, port: 9222 })
    expect(parseCliArgs(['resolve'])).toEqual({ command: 'resolve', headed: false, refresh: false, port: 0 })
    expect(parseCliArgs(['resolve', '--refresh'])).toEqual({ command: 'resolve', headed: false, refresh: true, port: 0 })
    expect(parseCliArgs(['stop', '/tmp/polo-acceptance-browser-x.json'])).toEqual({
      command: 'stop',
      headed: false,
      refresh: false,
      port: 0,
      recordPath: '/tmp/polo-acceptance-browser-x.json',
    })
    expect(() => parseCliArgs([])).toThrow('缺子命令')
    expect(() => parseCliArgs(['bogus'])).toThrow('resolve|start|stop|sweep|list-unmanaged')
    expect(() => parseCliArgs(['stop'])).toThrow('stop 需要归属记录路径')
    expect(() => parseCliArgs(['stop', '/tmp/a.json', '/tmp/b.json'])).toThrow('多余的位置参数')
    expect(() => parseCliArgs(['start', '--nope'])).toThrow('未知参数')
    expect(() => parseCliArgs(['resolve', '--headed'])).toThrow('只属于 start')
    expect(() => parseCliArgs(['start', '--refresh'])).toThrow('--refresh 只属于 resolve')
    expect(() => parseCliArgs(['sweep', '--port', '3'])).toThrow('只属于 start')
    expect(() => parseCliArgs(['start', '--port', 'x'])).toThrow('0..65535')
    expect(() => parseCliArgs(['start', '--port', '99999'])).toThrow('0..65535')
  })
})
