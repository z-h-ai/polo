// POO-547：acceptance-browser.ts 的单测——解析器（env 指向非测试专用版被拒、缓存命中选
// 最新、查询失败回落缓存、缓存也没有报错且不回退）、启动与关闭的状态推进（假进程 +
// Bun.serve 假调试端点，不真启动浏览器）、sweep 三种情形、list-unmanaged 的进程清单
// 解析、CLI 参数解析、版本比较与归属记录解析。
//
// 「是 Chrome for Testing」校验走真的 PlistBuddy：夹具用真实 XML plist，不 mock 校验本体。

import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import {
  CLOSE_WAIT_MS,
  CF_TESTING_BUNDLE_ID,
  closeAcceptanceBrowser,
  compareVersions,
  inspectAppBundle,
  isOwnershipRecordFileName,
  LATEST_STABLE_RECORD_FILE,
  listUnmanagedChrome,
  parseCliArgs,
  parseOwnershipRecordFile,
  parseStockChromeWithDebugPort,
  parseUnmanagedChromeProcesses,
  predictableZipUrl,
  readLatestStableRecord,
  resolveAcceptanceBrowser,
  startAcceptanceBrowser,
  sweepAcceptanceBrowsers,
  type CloseReceipt,
  type OwnershipRecord,
} from './acceptance-browser.ts'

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
  options: { bundleId?: string; version?: string; appName?: string; binaryName?: string } = {},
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
  writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  return { appDir, binary }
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
    join(cacheRoot, LATEST_STABLE_RECORD_FILE),
    `${JSON.stringify({ schema_version: 1, version, checked_at: new Date(checkedAtMs).toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  )
}

interface FakeChild extends ChildProcess {
  emitExit(code?: number): void
  emitStderr(text: string): void
}

/** 假进程：只实现 startAcceptanceBrowser 用到的面（pid/exit 事件/stderr/unref）。 */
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
  }
  return child as unknown as FakeChild
}

interface FakeEndpoint {
  port: number
  stop(): void
  /** Browser.close 收到次数。 */
  closeRequests(): number
  /** 设置收到 Browser.close 时的回调（模拟浏览器退出）。 */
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
  return {
    port: server.port as number,
    stop: () => server.stop(true),
    closeRequests: () => closeCount,
    onCloseRequest: (cb) => {
      closeCb = cb
    },
  }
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
  ws_url: 'ws://127.0.0.1:1/devtools/browser/x',
  user_data_dir: join(tmpdir(), 'poo547-no-such-dir'),
  binary: '/bin/echo',
  version: '1.0.0.0',
  bundle_id: CF_TESTING_BUNDLE_ID,
  started_at: new Date().toISOString(),
  launcher_cwd: tmpdir(),
  ...overrides,
})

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

  it('缺 Info.plist / 缺可执行文件都拒绝', () => {
    const root = tempRoot('inspect-bad')
    const brokenApp = join(root, 'Broken.app')
    mkdirSync(join(brokenApp, 'Contents'), { recursive: true })
    writeFileSync(join(brokenApp, 'Contents', 'Info.plist'), PLIST_TEMPLATE(CF_TESTING_BUNDLE_ID, '1.0.0.0'))
    const verdict = inspectAppBundle(brokenApp)
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toContain('可执行文件不存在')
    // 完全不存在的路径也拒绝（读不到 Info.plist）
    expect(inspectAppBundle(join(root, 'no-such.app')).ok).toBe(false)
  })
})

// ------------------------------------------------------------------ 解析器

describe('resolveAcceptanceBrowser（解析顺序与不回退）', () => {
  it('POLO_ACCEPTANCE_CHROME 指向正式版 Chrome → 拒绝且不回落（ABT-03）', async () => {
    const root = tempRoot('resolve-env-bad')
    const cacheRoot = join(root, 'cache')
    const { binary } = makeFakeApp(join(root, 'stock'), { bundleId: 'com.google.Chrome', appName: 'Google Chrome.app', binaryName: 'Google Chrome' })
    // 缓存里故意放一个合法 CfT——证明 env 校验失败不会回落到缓存。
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
      expect((error as Error).message).toContain(CF_TESTING_BUNDLE_ID)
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
      now: () => Date.now(),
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
    expect(seenZipUrls[0]).toContain('/123.0.0.1/mac-arm64/chrome-mac-arm64.zip')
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
    const resolvedPromise = resolveAcceptanceBrowser({
      cacheRoot: join(root, 'cache'),
      env: {},
      fetchManifest: async () => {
        throw new Error('网络不可达')
      },
    })
    try {
      await resolvedPromise
      throw new Error('应当报错')
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain('手动安装')
      expect(message).toContain('POLO_ACCEPTANCE_CHROME')
      expect(message).toContain('curl')
      // 解析失败是抛错而不是返回某个浏览器——尤其不是 /Applications/Google Chrome.app。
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
})

// ------------------------------------------------------------------ 启动与关闭（假进程 + 假端点）

function startOptions(root: string, child: FakeChild, endpointPort: number, portMode: 'random' | number) {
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
    ...(typeof portMode === 'number' ? { port: portMode } : {}),
  }
}

describe('startAcceptanceBrowser（假进程 + 假调试端点）', () => {
  it('随机端口：从 stderr 拿实际端口，再从 /json/version 取 ws 地址，写归属记录', async () => {
    const root = tempRoot('start-random')
    const endpoint = makeFakeEndpoint()
    const child = makeFakeChild(424242)
    const started = await startAcceptanceBrowser(startOptions(root, child, endpoint.port, 'random'))
    expect(started.pid).toBe(424242)
    expect(started.port).toBe(endpoint.port)
    expect(started.wsUrl).toContain(`/devtools/browser/`)
    expect(started.userDataDir.startsWith(join(root, 'polo-acceptance-browser-'))).toBe(true)
    const record = JSON.parse(readFileSync(started.recordPath, 'utf8')) as OwnershipRecord
    expect(record.schema_version).toBe(1)
    expect(record.pid).toBe(424242)
    expect(record.port).toBe(endpoint.port)
    expect(record.user_data_dir).toBe(started.userDataDir)
    expect(record.bundle_id).toBe(CF_TESTING_BUNDLE_ID)
    expect(typeof record.started_at).toBe('string')
    expect(typeof record.launcher_cwd).toBe('string')
  })

  it('固定端口：不依赖 stderr，直接轮询 /json/version', async () => {
    const root = tempRoot('start-fixed')
    const endpoint = makeFakeEndpoint()
    const child = makeFakeChild(424243)
    const started = await startAcceptanceBrowser(startOptions(root, child, endpoint.port, endpoint.port))
    expect(started.port).toBe(endpoint.port)
    expect(started.wsUrl).toContain(String(endpoint.port))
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
})

describe('closeAcceptanceBrowser（关闭三段升级，假进程/假端点/假存活探测）', () => {
  it('正常关闭：Browser.close 生效 → via=browser-close，不升级信号，现场清干净', async () => {
    const root = tempRoot('close-normal')
    const endpoint = makeFakeEndpoint()
    const userDataDir = join(root, 'identity')
    mkdirSync(userDataDir, { recursive: true })
    const recordPath = writeRecordFile(root, 'polo-acceptance-browser-a.json', baseRecord({ pid: 99, port: endpoint.port }))
    let exited = false
    endpoint.onCloseRequest(() => {
      exited = true
    })
    const signals: string[] = []
    const receipt = await closeAcceptanceBrowser(
      { pid: 99, port: endpoint.port, userDataDir, recordPath },
      {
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
    expect(receipt.elapsed_ms).toBeLessThan(2000)
    expect(signals).toEqual([])
    expect(existsSync(userDataDir)).toBe(false)
    expect(existsSync(recordPath)).toBe(false)
  })

  it('关闭无响应 → 升级 SIGTERM → via=sigterm', async () => {
    const root = tempRoot('close-term')
    const endpoint = makeFakeEndpoint() // 不挂 onCloseRequest：Browser.close 无响应
    let exited = false
    const signals: string[] = []
    const receipt = await closeAcceptanceBrowser(
      { pid: 100, port: endpoint.port, userDataDir: join(root, 'id2'), recordPath: join(root, 'p2.json') },
      {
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
    expect(endpoint.closeRequests()).toBe(1)
    expect(receipt.via).toBe('sigterm')
    expect(receipt.exited).toBe(true)
    expect(signals).toEqual(['SIGTERM'])
  })

  it('对 SIGTERM 也不退 → 升级 SIGKILL → via=sigkill', async () => {
    const root = tempRoot('close-kill')
    const endpoint = makeFakeEndpoint()
    let exited = false
    const signals: string[] = []
    const receipt = await closeAcceptanceBrowser(
      { pid: 101, port: endpoint.port },
      {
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

  it('关闭前进程已不在 → via=already-exited，仍清现场', async () => {
    const root = tempRoot('close-gone')
    const userDataDir = join(root, 'id3')
    mkdirSync(userDataDir, { recursive: true })
    const recordPath = writeRecordFile(root, 'polo-acceptance-browser-b.json', baseRecord({ pid: 102 }))
    const receipt = await closeAcceptanceBrowser(
      { pid: 102, port: 1, userDataDir, recordPath },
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

  it('Browser.close 后的等待预算是 20s（定案 2；159 实测 ~10.3s 退出，留足余量）', () => {
    expect(CLOSE_WAIT_MS).toBe(20_000)
  })

  it('进程在旧预算线（10s）之后、新预算（20s）之内退出 → via 记 browser-close 不升级', async () => {
    // 真实情形 1:10 缩放注入：预算 2s，进程在预算过半（~1.0s，等效真实 ~10.3s）才退出。
    // 若等待上限还是旧的 10s 语义，这条会升级到 SIGTERM 而不是 browser-close。
    let polls = 0
    const receipt = await closeAcceptanceBrowser(
      { pid: 103, port: 1 },
      {
        fetchVersionWsUrlImpl: async () => 'ws://127.0.0.1:1/devtools/browser/x',
        requestCloseImpl: async () => { /* 假端点已收下 Browser.close */ },
        isAlive: () => {
          polls += 1
          return polls <= 10 // 第 11 次探测起视为已退出（每轮 ~100ms，≈ 预算 50%+）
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
})

// ------------------------------------------------------------------ sweep

describe('sweepAcceptanceBrowsers（巡检三种情形）', () => {
  it('进程已不在 → 清目录与记录；陈旧且无连接 → 关掉；其余不动；坏记录只报', async () => {
    const root = tempRoot('sweep')
    const recordsDir = join(root, 'records')
    mkdirSync(recordsDir, { recursive: true })

    const deadDir = join(root, 'dead-identity')
    mkdirSync(deadDir, { recursive: true })
    writeRecordFile(recordsDir, 'polo-acceptance-browser-dead.json', baseRecord({ pid: 111, user_data_dir: deadDir }))

    const staleDir = join(root, 'stale-identity')
    mkdirSync(staleDir, { recursive: true })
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

    // 不归本入口管的名字：sweep 不看。
    writeFileSync(join(recordsDir, 'unrelated.json'), '{}')

    // 坏记录：只报不动。
    writeFileSync(join(recordsDir, 'polo-acceptance-browser-broken.json'), '{ 不是 JSON')

    const closeCalls: Array<{ pid: number; port: number; recordPath?: string }> = []
    const result = await sweepAcceptanceBrowsers({
      recordsDir,
      isAlive: (pid) => pid !== 111,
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
    const actions = Object.fromEntries(result.entries.map((entry) => [entry.action, entry]))
    expect(actions['cleaned-dead']).toBeDefined()
    expect(actions['closed-stale']?.receipt?.via).toBe('browser-close')
    expect(closeCalls).toEqual([{ pid: 112, port: 7777, recordPath: staleRecordPath }])
    expect(actions['kept']?.detail).toContain('不动')
    expect(actions['invalid']?.detail).toContain('不动')
    // 现场核对
    expect(existsSync(deadDir)).toBe(false)
    expect(existsSync(staleDir)).toBe(false)
    expect(existsSync(staleRecordPath)).toBe(false)
    expect(existsSync(join(recordsDir, 'polo-acceptance-browser-busy.json'))).toBe(true)
    expect(existsSync(join(recordsDir, 'polo-acceptance-browser-fresh.json'))).toBe(true)
    expect(existsSync(join(recordsDir, 'polo-acceptance-browser-broken.json'))).toBe(true)
    expect(existsSync(join(recordsDir, 'unrelated.json'))).toBe(true)
    // busy 的详情点出「有连接不动」
    const busyEntry = result.entries.find((entry) => entry.pid === 113)
    expect(busyEntry?.action).toBe('kept')
    expect(busyEntry?.detail).toContain('有已建立连接')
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
    '  这是ps表头的一行 噢不是',
  ].join('\n')

  it('只列正式版 Chrome 主进程且带调试端口；排除 Helper / for Testing / 无端口 / 他家进程', () => {
    const listed = parseUnmanagedChromeProcesses(PS_OUTPUT)
    expect(listed.map((p) => p.pid)).toEqual([201, 202, 207])
    expect(listed[0]?.port).toBe(9222)
    expect(listed[0]?.profileDir).toBeNull()
    expect(listed[0]?.startedAt).toBe('Fri Dec 26 09:00:00 2026')
    expect(listed[1]?.profileDir).toBe('/tmp/one-off-profile')
    expect(listed[2]?.port).toBe(9333)
    expect(listed[2]?.profileDir).toBe('/Users/wow/pool417-profile')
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

  it('用户自己日常开着的 Chrome（不带调试端口）不列（顺带确认 2 钉子）', () => {
    const dailyChrome = [
      // 日常 Chrome 主进程：无参数、或带常规参数但没有任何 --remote-debugging-port=。
      '  301 Sat Dec 26 08:00:00 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '  302 Sat Dec 26 08:00:01 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/wow/Library/Application Support/Google/Chrome --restore-last-session=true',
    ].join('\n')
    expect(parseUnmanagedChromeProcesses(dailyChrome)).toEqual([])
    expect(parseStockChromeWithDebugPort('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222')).not.toBeNull()
    expect(parseStockChromeWithDebugPort('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --restore-last-session=true')).toBeNull()
  })
})

// ------------------------------------------------------------------ 杂项纯函数与 CLI

describe('compareVersions / 归属记录文件名 / parseOwnershipRecordFile', () => {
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

  it('归属记录形状校验：缺关键字段报 OWNERSHIP_RECORD_CORRUPT', () => {
    const root = tempRoot('record-shape')
    const ok = writeRecordFile(root, 'polo-acceptance-browser-ok.json', baseRecord())
    expect(parseOwnershipRecordFile(ok).pid).toBe(1)
    const bad = join(root, 'polo-acceptance-browser-bad.json')
    writeFileSync(bad, JSON.stringify({ schema_version: 2, pid: 1 }))
    expect(() => parseOwnershipRecordFile(bad)).toThrow('schema_version')
    const unreadable = join(root, 'polo-acceptance-browser-nope.json')
    expect(() => parseOwnershipRecordFile(unreadable)).toThrow('不可读')
  })
})

describe('parseCliArgs（命令行参数解析）', () => {
  it('start 默认无头随机端口；--headed/--port 生效', () => {
    expect(parseCliArgs(['start'])).toEqual({ command: 'start', headed: false, refresh: false, port: 0 })
    expect(parseCliArgs(['start', '--headed', '--port', '9222'])).toEqual({ command: 'start', headed: true, refresh: false, port: 9222 })
  })

  it('resolve --refresh 生效；--refresh 放别的子命令报用法错', () => {
    expect(parseCliArgs(['resolve'])).toEqual({ command: 'resolve', headed: false, refresh: false, port: 0 })
    expect(parseCliArgs(['resolve', '--refresh'])).toEqual({ command: 'resolve', headed: false, refresh: true, port: 0 })
    expect(() => parseCliArgs(['start', '--refresh'])).toThrow('--refresh 只属于 resolve')
    expect(() => parseCliArgs(['sweep', '--refresh'])).toThrow('--refresh 只属于 resolve')
  })

  it('stop 取位置参数；缺了报用法错', () => {
    expect(parseCliArgs(['stop', '/tmp/polo-acceptance-browser-x.json'])).toEqual({
      command: 'stop',
      headed: false,
      refresh: false,
      port: 0,
      recordPath: '/tmp/polo-acceptance-browser-x.json',
    })
    expect(() => parseCliArgs(['stop'])).toThrow('stop 需要归属记录路径')
    expect(() => parseCliArgs(['stop', '/tmp/a.json', '/tmp/b.json'])).toThrow('多余的位置参数')
  })

  it('未知子命令 / 未知参数 / 参数放错子命令都报用法错', () => {
    expect(() => parseCliArgs([])).toThrow('缺子命令')
    expect(() => parseCliArgs(['bogus'])).toThrow('resolve|start|stop|sweep|list-unmanaged')
    expect(() => parseCliArgs(['start', '--nope'])).toThrow('未知参数')
    expect(() => parseCliArgs(['resolve', '--headed'])).toThrow('只属于 start')
    expect(() => parseCliArgs(['sweep', '--port', '3'])).toThrow('只属于 start')
    expect(() => parseCliArgs(['start', '--port', 'x'])).toThrow('0..65535')
    expect(() => parseCliArgs(['start', '--port', '99999'])).toThrow('0..65535')
  })
})
