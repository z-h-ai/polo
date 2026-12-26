// POO-547 z1 钉子夹具（不是测试文件，bun test 不会挑它）：start 完成后事件循环必须
// 自然排空——race 计时器已清/unref，本进程不调用 process.exit 也要能自己退出。
// 若回归（计时器挂着），本进程会等到计时器触发才退，外层 spawnSync 超时判负。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { CF_TESTING_BUNDLE_ID, startAcceptanceBrowser } from './acceptance-browser.ts'

const startTimeoutMs = Number(process.argv[2] ?? '60000')

function makeFakeChild(pid: number): { child: ChildProcess; emitStderr(text: string): void } {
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
    on() {
      return child
    },
    once() {
      return child
    },
    kill() {
      return true
    },
    unref() {},
  }
  const withEmit = child as unknown as ChildProcess & { emitStderr(text: string): void }
  withEmit.emitStderr = (text: string) => {
    for (const cb of stderrData) cb(Buffer.from(text))
  }
  return { child: withEmit, emitStderr: (text: string) => withEmit.emitStderr(text) }
}

const root = mkdtempSync(join(tmpdir(), 'poo547-driver-'))
const appRoot = join(root, 'Google Chrome for Testing.app')
mkdirSync(join(appRoot, 'Contents', 'MacOS'), { recursive: true })
writeFileSync(
  join(appRoot, 'Contents', 'Info.plist'),
  `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${CF_TESTING_BUNDLE_ID}</string><key>CFBundleShortVersionString</key><string>159.0.8154.112</string></dict></plist>`,
  { mode: 0o644 },
)
const binary = join(appRoot, 'Contents', 'MacOS', 'Google Chrome for Testing')
writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

const server = Bun.serve({
  port: 0,
  fetch(req, server) {
    const url = new URL(req.url)
    if (url.pathname.startsWith('/devtools/browser/')) {
      return server.upgrade(req) ? undefined : new Response('upgrade failed', { status: 400 })
    }
    if (url.pathname === '/json/version') {
      return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/driver-id` })
    }
    return new Response('not found', { status: 404 })
  },
  websocket: {
    open() {},
    message() {},
    close() {},
  },
})

const { child, emitStderr } = makeFakeChild(60001)
const started = await startAcceptanceBrowser({
  resolveBrowser: async () => ({
    binary,
    appDir: appRoot,
    version: '159.0.8154.112',
    bundleId: CF_TESTING_BUNDLE_ID,
    source: 'env',
  }),
  spawnImpl: () => {
    setTimeout(() => emitStderr(`DevTools listening on ws://127.0.0.1:${server.port}/devtools/browser/driver-id`), 15)
    return child
  },
  recordsDir: root,
  userDataDirRoot: root,
  startTimeoutMs,
  portListenerPidsImpl: () => [60001],
})

console.log(JSON.stringify({ port: started.port, pid: started.pid }))
// 清理自己起的现场（不 process.exit：留给事件循环自然排空来证明计时器已清）。
rmSync(started.recordPath, { force: true })
rmSync(started.userDataDir, { recursive: true, force: true })
rmSync(root, { recursive: true, force: true })
server.stop(true)
