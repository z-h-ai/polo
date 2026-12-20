// POO-432 (BUG-001) 验收 stub：本机分享服务 + 撤销控制面。
//
// 仅供开发与验收使用，不进打包产物（apps/electron 构建只含 src/，本文件在 e2e/ 下，
// 由 bun 直接运行）。复用生产分享服务的同一路由实现（apps/public-api 的
// createPublicApi），仓储换成进程内内存实现（过期在读取时判定，与 postgres 仓储一致），
// 另加四个测试控制端点：
//   POST /__ctl/offline     → /s/api* 全部返回 503（模拟断网；控制端点不受影响）
//   POST /__ctl/online      → 恢复
//   POST /__ctl/forget/:id  → 服务端忘掉该分享（下一次 DELETE 得 404）
//   GET  /__ctl/log         → 本次进程收到的请求日志（JSON 数组）
// 以及 POO-433 验收用的驱动页占位：
//   GET  /dlink.html        → 最小 HTML：按钮把 location.href 设成 poloai:// 链接，
//                             收到的 poloai:* 消息打印到页面（断言由 POO-433 做）。
//
// 日志纪律：/__ctl/log 与控制台只记方法、路径、状态码与「是否带令牌头」布尔值，
// 绝不记录令牌本身（验收场景 SHARE-RVK-05 会在实例目录里搜写令牌，要求 0 命中日志）。
//
// 用法：bun apps/electron/e2e/share-revoke-dlink/local-stub.ts --port 8787

import { createPublicApi } from '../../../public-api/src/app.ts'
import type { OAuthRelayState, ShareRepository, SharedSession } from '../../../public-api/src/types.ts'

interface StubLogEntry {
  at: string
  method: string
  path: string
  status: number
  /** 只记布尔：请求是否带 X-Polo-Share-Token 头（不含令牌值）。 */
  tokenHeader: boolean
}

/** 内存仓储：进程内 Map，过期在读取时判定（apps/public-api/src/postgres-repository.ts:50-52 同口径）。 */
class MemoryShareRepository implements ShareRepository {
  private readonly shares = new Map<string, SharedSession>()
  private readonly oauthStates = new Map<string, OAuthRelayState>()

  async initialize(): Promise<void> {}

  async create(session: SharedSession): Promise<void> {
    this.shares.set(session.id, session)
  }

  async getActive(id: string): Promise<SharedSession | null> {
    const share = this.shares.get(id)
    if (!share) return null
    if (share.expiresAt.getTime() <= Date.now()) return null
    return share
  }

  async update(id: string, payload: unknown): Promise<boolean> {
    const share = this.shares.get(id)
    if (!share) return false
    share.payload = payload
    return true
  }

  async delete(id: string): Promise<boolean> {
    return this.shares.delete(id)
  }

  async createOAuthRelayState(state: OAuthRelayState): Promise<void> {
    this.oauthStates.set(state.id, state)
  }

  async consumeOAuthRelayState(id: string, tokenHash: string): Promise<OAuthRelayState | null> {
    const state = this.oauthStates.get(id)
    if (!state || state.tokenHash !== tokenHash) return null
    this.oauthStates.delete(id)
    return state
  }

  async purgeExpired(): Promise<void> {
    for (const [id, share] of this.shares) {
      if (share.expiresAt.getTime() <= Date.now()) this.shares.delete(id)
    }
  }
}

const DLINK_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Polo dlink driver (POO-433 acceptance placeholder)</title>
<style>
  body { font-family: monospace; margin: 2rem; background: #111; color: #eee; }
  input { width: 24rem; }
  button { margin-left: .5rem; }
  #log { white-space: pre-wrap; margin-top: 1rem; border-top: 1px solid #444; padding-top: 1rem; }
</style>
</head>
<body>
<h1>poloai:// dlink driver</h1>
<p>开发/验收占位页：点击按钮把 location.href 设成 poloai:// 链接；收到的 poloai:* 消息会打印到下方日志区。</p>
<div>
  <input id="link" value="poloai://probe" aria-label="poloai link">
  <button id="go" type="button">Open poloai:// link</button>
</div>
<div id="log"></div>
<script>
  const log = document.getElementById('log');
  const input = document.getElementById('link');
  const print = (text) => { log.textContent += '[' + new Date().toISOString() + '] ' + text + '\\n'; };
  document.getElementById('go').addEventListener('click', () => {
    const target = input.value;
    print('navigate -> ' + target);
    window.location.href = target;
  });
  // 收到的 poloai:* 消息（postMessage 或 location.hash 上的协议回跳）打印到页面。
  window.addEventListener('message', (event) => {
    if (typeof event.data === 'string' && event.data.startsWith('poloai:')) print('message  <- ' + event.data);
  });
  window.addEventListener('hashchange', () => {
    if (window.location.hash.startsWith('#poloai:')) print('hash     <- ' + window.location.hash.slice(1));
  });
  window.poloaiMessage = (message) => { print('manual   <- ' + String(message)); };
  print('driver ready');
</script>
</body>
</html>
`

function parsePort(argv: string[]): number {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (arg === '--port') {
      const value = Number(argv[i + 1])
      if (!Number.isInteger(value) || value < 1 || value > 65535) {
        console.error(`[share-revoke-stub] --port 需要一个 1..65535 的整数，收到：${argv[i + 1] ?? '(缺)'}`)
        process.exit(2)
      }
      return value
    }
    if (arg.startsWith('--port=')) {
      const value = Number(arg.slice('--port='.length))
      if (!Number.isInteger(value) || value < 1 || value > 65535) {
        console.error(`[share-revoke-stub] --port 需要一个 1..65535 的整数，收到：${arg.slice('--port='.length)}`)
        process.exit(2)
      }
      return value
    }
  }
  return 0 // 缺省：系统分配，启动后打印 origin
}

const port = parsePort(process.argv.slice(2))
const repository = new MemoryShareRepository()
const publicApi = createPublicApi({
  repository,
  allowedCallbacks: new Set<string>(),
  allowLoopbackCallbacks: true,
})

let offline = false
const log: StubLogEntry[] = []

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  async fetch(request): Promise<Response> {
    const url = new URL(request.url)
    const { pathname } = url
    const method = request.method.toUpperCase()

    if (pathname === '/__ctl/offline' && method === 'POST') {
      offline = true
      return Response.json({ ok: true, offline })
    }
    if (pathname === '/__ctl/online' && method === 'POST') {
      offline = false
      return Response.json({ ok: true, offline })
    }
    const forget = pathname.match(/^\/__ctl\/forget\/([A-Za-z0-9_-]+)$/)
    if (forget && method === 'POST') {
      const removed = await repository.delete(forget[1]!)
      return Response.json({ ok: true, shareId: forget[1], removed })
    }
    if (pathname === '/__ctl/log' && method === 'GET') {
      return Response.json(log)
    }
    if (pathname === '/dlink.html' && method === 'GET') {
      return new Response(DLINK_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    }

    // 分享服务本体：断网时全部 503（控制端点不受影响）
    if (offline && (pathname === '/s/api' || pathname.startsWith('/s/api/'))) {
      log.push({ at: new Date().toISOString(), method, path: pathname, status: 503, tokenHeader: request.headers.has('x-polo-share-token') })
      console.log(`[share-revoke-stub] ${method} ${pathname} -> 503 (offline)`)
      return new Response(null, { status: 503 })
    }

    const response = await publicApi.fetch(request)
    if (pathname === '/s/api' || pathname.startsWith('/s/api/')) {
      log.push({
        at: new Date().toISOString(),
        method,
        path: pathname,
        status: response.status,
        tokenHeader: request.headers.has('x-polo-share-token'),
      })
      console.log(`[share-revoke-stub] ${method} ${pathname} -> ${response.status}`)
    }
    return response
  },
})

console.log(`[share-revoke-stub] listening on ${server.url.origin} (viewer override: --viewer-url ${server.url.origin})`)
console.log('[share-revoke-stub] ctl: POST /__ctl/offline, POST /__ctl/online, POST /__ctl/forget/:id, GET /__ctl/log, GET /dlink.html')
